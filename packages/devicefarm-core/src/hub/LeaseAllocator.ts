import {
  type LeaseOptions,
  parseDeviceKind,
  parsePlatform,
} from "@onicode/devicefarm-contracts/domain";
import {
  FarmBadGateway,
  FarmBadRequest,
  FarmConflict,
  FarmLimitReached,
  FarmNoneFree,
} from "@onicode/devicefarm-contracts/errors";
import type {
  LeaseRequest,
  QueueEntry,
  QueueView,
  ReleaseRunResponse,
} from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { AgentRegistry, parseLeaseOptions } from "./AgentRegistry.ts";
import { Audit } from "./Audit.ts";
import { choose, refusalReason, TOMBSTONE_SECS, validateLeaseId } from "./Choose.ts";
import { DispatchWake } from "./DispatchWake.ts";
import { EventBus } from "./EventBus.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HubConfig } from "./HubConfig.ts";
import { Idempotency } from "./Idempotency.ts";
import { LeaseLifecycle } from "./LeaseLifecycle.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { clampMinutes, limitsFor } from "./Limits.ts";
import type { DevEntry, LeaseRow, Principal } from "./model.ts";
import { nowSeconds, shortId } from "./util.ts";

export type AllocFailure = FarmBadRequest | FarmConflict | FarmLimitReached | FarmNoneFree;

export type CreateLeaseFailure = AllocFailure | FarmBadGateway;

const PREPARE_READY_TIMEOUT = Duration.seconds(120);
const PREPARE_STOPPED_TIMEOUT = Duration.seconds(480);
const MAX_WAIT_SECONDS = 3600;
const BASELINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface Waiter {
  readonly ticket: number;
  readonly id: string;
  readonly queuedAt: number;
  readonly waitSeconds: number;
  readonly principal: Principal;
  readonly req: LeaseRequest;
  readonly deferred: Deferred.Deferred<string, FarmConflict | FarmNoneFree>;
}

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const optionsFromRequest = (req: LeaseRequest): LeaseOptions => ({
  agent_device: req.agent_device,
  ...(req.mode !== null ? { mode: req.mode } : {}),
  except: req.except,
  ...(req.baseline !== null ? { baseline: req.baseline } : {}),
  ...(req.image_tag !== null ? { image_tag: req.image_tag } : {}),
  ephemeral: req.ephemeral,
  ...(req.run_id !== undefined && req.run_id !== null ? { run_id: req.run_id } : {}),
  ...(req.label !== undefined && req.label !== null ? { label: req.label } : {}),
  ...(req.requester !== undefined && req.requester !== null ? { requester: req.requester } : {}),
});

const encodeLeaseOptions = (req: LeaseRequest): string => JSON.stringify(optionsFromRequest(req));

const encodeCreateAuditDetail = (req: LeaseRequest, lease: LeaseRow): string =>
  JSON.stringify({
    request: req,
    sticky_hit: lease.sticky_hit !== 0,
    minutes: Math.floor((lease.expires_at - lease.created_at) / 60),
  });

/**
 * Serialized device allocation, FIFO waiter queue with single scoped `Dispatcher`, cancel-safe
 * agent preparation, and idempotent lease creation.
 */
export class LeaseAllocator extends Context.Service<
  LeaseAllocator,
  {
    /** Allocates a matching device now or waits up to `req.wait`s; does not run agent prepare. */
    readonly allocate: (
      principal: Principal,
      req: LeaseRequest,
    ) => Effect.Effect<LeaseRow, AllocFailure>;
    /** Allocates and runs agent `LeaseStart`/`LeaseReady` preparation with cancel-safe rollback. */
    readonly createAndPrepare: (
      principal: Principal,
      req: LeaseRequest,
    ) => Effect.Effect<LeaseRow, CreateLeaseFailure>;
    /** Idempotent wrapper around `createAndPrepare` using `Idempotency-Key` when present. */
    readonly createLease: (
      principal: Principal,
      req: LeaseRequest,
      idemKey: string | undefined,
    ) => Effect.Effect<LeaseRow, CreateLeaseFailure>;
    readonly dispatchNow: Effect.Effect<void>;
    readonly cancelWaitersForRun: (principal: Principal, runId: string) => Effect.Effect<number>;
    readonly releaseRun: (
      principal: Principal,
      runId: string,
      stop: boolean,
    ) => Effect.Effect<ReleaseRunResponse>;
    readonly queueView: Effect.Effect<QueueView>;
    readonly queueLen: Effect.Effect<number>;
    /** Probe for cancellation tests: true iff `allocLock` is free right now. */
    readonly lockAvailable: Effect.Effect<boolean>;
  }
>()("@onicode/devicefarm-core/hub/LeaseAllocator") {
  static readonly layer = Layer.effect(
    LeaseAllocator,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const leases = yield* LeaseStore;
      const signals = yield* LeaseSignals;
      const registry = yield* AgentRegistry;
      const lifecycle = yield* LeaseLifecycle;
      const idempotency = yield* Idempotency;
      const audit = yield* Audit;
      const events = yield* EventBus;
      const metrics = yield* FarmMetrics;
      const dispatchWake = yield* DispatchWake;

      const allocLock = yield* Semaphore.make(1);
      const waiters: Array<Waiter> = [];
      let nextTicket = 1;

      const freeMatching = Effect.fn("LeaseAllocator.freeMatching")(function* (req: LeaseRequest) {
        const busy = yield* leases.activeHolders;
        const agentCaps = yield* registry.agentCapabilitiesMap;
        const drained = yield* registry.drainedAgentIds;
        const devices = yield* registry.snapshotDevices;
        const free: Array<string> = [];
        for (const [id, entry] of devices) {
          if (refusalReason(entry, agentCaps.get(entry.agent), drained, busy, req) === undefined) {
            free.push(id);
          }
        }
        return free;
      });

      const pick = Effect.fn("LeaseAllocator.pick")(function* (
        principal: Principal,
        req: LeaseRequest,
      ) {
        const free = yield* freeMatching(req);
        if (free.length === 0) return undefined;
        const now = yield* nowSeconds;
        const horizon = now - config.stickyDays * 86400;
        const history = yield* leases.affinitySince(horizon);
        return choose(free, history, principal.name, req.sticky ?? true);
      });

      const checkCustomLeaseId = Effect.fn("LeaseAllocator.checkCustomLeaseId")(function* (
        id: string,
      ): Effect.fn.Return<void, FarmConflict> {
        const existing = yield* leases.endedAt(id);
        if (existing === undefined) return;
        if (existing.endedAt === null) {
          return yield* new FarmConflict({
            error: `lease id ${id} is already active`,
            code: "LEASE_ID_IN_USE",
          });
        }
        const now = yield* nowSeconds;
        const error =
          now - existing.endedAt < TOMBSTONE_SECS
            ? `lease id ${id} has already ended (24h tombstone)`
            : `lease id ${id} has already ended`;
        return yield* new FarmConflict({ error, code: "LEASE_ENDED" });
      });

      const insertLease = Effect.fn("LeaseAllocator.insertLease")(function* (
        principal: Principal,
        req: LeaseRequest,
        deviceId: string,
        stickyHit: boolean,
      ): Effect.fn.Return<LeaseRow, FarmConflict> {
        const id =
          req.lease_id !== null
            ? (yield* checkCustomLeaseId(req.lease_id), req.lease_id)
            : shortId();
        const now = yield* nowSeconds;
        const minutes = clampMinutes(config, principal, req.minutes);
        const row: LeaseRow = {
          id,
          device_id: deviceId,
          principal: principal.name,
          principal_kind: principal.kind,
          node_id: principal.nodeId ?? null,
          node_name: principal.nodeName ?? null,
          bound_ip: principal.ip,
          purpose: req.purpose,
          options: encodeLeaseOptions(req),
          agent_device_token: null,
          sticky_hit: stickyHit ? 1 : 0,
          created_at: now,
          expires_at: now + minutes * 60,
          ended_at: null,
          end_reason: null,
        };
        yield* leases.insert(row);
        yield* signals.open(row.id);
        return row;
      });

      const removeWaiterAndAbandonIfDelivered = Effect.fn("LeaseAllocator.cleanupWaiter")(
        function* (waiter: Waiter) {
          const unreadLeaseId = yield* allocLock.withPermit(
            Effect.gen(function* () {
              const idx = waiters.findIndex((candidate) => candidate.ticket === waiter.ticket);
              if (idx >= 0) {
                waiters.splice(idx, 1);
                yield* events.emit({ type: "queue_changed", waiting: waiters.length });
              }
              const polled = yield* Deferred.poll(waiter.deferred);
              if (Option.isNone(polled)) return undefined;
              return yield* polled.value.pipe(Effect.orElseSucceed(() => undefined));
            }),
          );
          if (unreadLeaseId !== undefined) {
            const lease = yield* leases.get(unreadLeaseId);
            if (lease !== undefined) {
              yield* lifecycle.endLease(lease, "abandoned", undefined, false);
            }
          }
        },
      );

      type AllocStep =
        | { readonly _tag: "Allocated"; readonly lease: LeaseRow }
        | { readonly _tag: "Queued"; readonly waiter: Waiter };

      const dispatchWaitersInner = Effect.fn("LeaseAllocator.dispatchWaitersInner")(function* () {
        const before = waiters.length;
        if (before === 0) return;
        const pending = waiters.splice(0, waiters.length);
        const keep: Array<Waiter> = [];
        for (const waiter of pending) {
          const alreadyDone = yield* Deferred.poll(waiter.deferred);
          if (Option.isSome(alreadyDone)) continue;

          // Re-check quota at dispatch (F9) so concurrent waiters cannot exceed max_leases.
          const active = yield* leases.activeCount(waiter.principal.name);
          const limit = limitsFor(config, waiter.principal).max_leases;
          if (active >= limit) {
            keep.push(waiter);
            continue;
          }

          const picked = yield* pick(waiter.principal, waiter.req);
          if (picked === undefined) {
            keep.push(waiter);
            continue;
          }

          const inserted = yield* Effect.result(
            insertLease(waiter.principal, waiter.req, picked[0], picked[1]),
          );
          if (inserted._tag === "Failure") {
            Deferred.doneUnsafe(waiter.deferred, Effect.fail(inserted.failure));
            continue;
          }
          const delivered = Deferred.doneUnsafe(
            waiter.deferred,
            Effect.succeed(inserted.success.id),
          );
          if (!delivered) {
            yield* lifecycle.endLease(inserted.success, "abandoned", undefined, false);
          }
        }
        waiters.push(...keep);
        if (before !== waiters.length) {
          yield* events.emit({ type: "queue_changed", waiting: waiters.length });
        }
      });

      const allocateWithRestore = Effect.fn("LeaseAllocator.allocateWithRestore")(function* (
        principal: Principal,
        req: LeaseRequest,
        restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      ): Effect.fn.Return<LeaseRow, AllocFailure> {
        if (req.platform !== null && parsePlatform(req.platform) === undefined) {
          return yield* new FarmBadRequest({
            error: `unknown platform ${req.platform}`,
            code: "INVALID_REQUEST",
          });
        }
        if (req.kind !== null && parseDeviceKind(req.kind) === undefined) {
          return yield* new FarmBadRequest({
            error: `unknown kind ${req.kind}`,
            code: "INVALID_REQUEST",
          });
        }
        if (
          req.baseline !== null &&
          req.baseline !== "" &&
          (!BASELINE_NAME_RE.test(req.baseline) || req.baseline.includes(".."))
        ) {
          return yield* new FarmBadRequest({
            error: "invalid baseline name",
            code: "INVALID_REQUEST",
          });
        }
        if (req.lease_id !== null) {
          const problem = validateLeaseId(req.lease_id);
          if (problem !== undefined) {
            return yield* new FarmBadRequest({ error: problem, code: "INVALID_REQUEST" });
          }
        }

        const step: AllocStep = yield* allocLock.withPermit(
          Effect.gen(function* () {
            // Serve queued FIFO waiters before letting a new arrival barge in.
            yield* dispatchWaitersInner();
            if (req.lease_id !== null) {
              yield* checkCustomLeaseId(req.lease_id);
            }
            const active = yield* leases.activeCount(principal.name);
            const limit = limitsFor(config, principal).max_leases;
            if (active >= limit) {
              return yield* new FarmLimitReached({
                error: `${principal.name} already holds ${active} lease(s) (limit ${limit})`,
                code: "LIMIT_REACHED",
                hint: "release an existing lease with `farm release <id>` before creating another",
              });
            }
            const picked = yield* pick(principal, req);
            if (picked !== undefined) {
              const lease = yield* insertLease(principal, req, picked[0], picked[1]);
              return { _tag: "Allocated", lease } as const;
            }
            const wait = Math.min(req.wait ?? 0, MAX_WAIT_SECONDS);
            if (wait === 0) {
              return yield* new FarmNoneFree({
                error: "no matching device is free",
                code: "NONE_FREE",
                hint: "retry with `wait` or inspect active leases via `GET /v1/devices`",
              });
            }
            const ticket = nextTicket++;
            const waiter: Waiter = {
              ticket,
              id: `q-${ticket}`,
              queuedAt: yield* nowSeconds,
              waitSeconds: wait,
              principal,
              req,
              deferred: Deferred.makeUnsafe<string, FarmConflict | FarmNoneFree>(),
            };
            waiters.push(waiter);
            yield* events.emit({ type: "queue_changed", waiting: waiters.length });
            return { _tag: "Queued", waiter } as const;
          }),
        );

        if (step._tag === "Allocated") {
          return step.lease;
        }

        const { waiter } = step;
        const waited = yield* restore(
          Deferred.await(waiter.deferred).pipe(
            Effect.timeoutOption(Duration.seconds(waiter.waitSeconds)),
          ),
        ).pipe(Effect.onInterrupt(() => removeWaiterAndAbandonIfDelivered(waiter)));

        if (Option.isNone(waited)) {
          yield* removeWaiterAndAbandonIfDelivered(waiter);
          return yield* new FarmNoneFree({
            error: `no matching device became free within ${waiter.waitSeconds}s`,
            code: "NONE_FREE",
            hint: "retry with `wait` or inspect active leases via `GET /v1/devices`",
          });
        }

        const lease = yield* leases.get(waited.value);
        if (lease === undefined) {
          return yield* new FarmNoneFree({
            error: "lease vanished",
            code: "NONE_FREE",
          });
        }
        return lease;
      });

      const allocate = Effect.fn("LeaseAllocator.allocate")(function* (
        principal: Principal,
        req: LeaseRequest,
      ): Effect.fn.Return<LeaseRow, AllocFailure> {
        return yield* Effect.uninterruptibleMask((restore) =>
          allocateWithRestore(principal, req, restore),
        );
      });

      const createAndPrepare = Effect.fn("LeaseAllocator.createAndPrepare")(function* (
        principal: Principal,
        req: LeaseRequest,
      ): Effect.fn.Return<LeaseRow, CreateLeaseFailure> {
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const lease = yield* allocateWithRestore(principal, req, restore);

            yield* audit.record(
              principal,
              "lease.create",
              lease.device_id,
              lease.id,
              encodeCreateAuditDetail(req, lease),
            );

            const device = yield* registry.getDevice(lease.device_id);
            const virtualStopped = device?.info.state === "stopped";
            const timeout = virtualStopped ? PREPARE_STOPPED_TIMEOUT : PREPARE_READY_TIMEOUT;
            const timeoutSecs = virtualStopped ? 480 : 120;

            const outcome:
              | { readonly ok: true; readonly agentDeviceToken: string | null }
              | { readonly ok: false; readonly error: string } = yield* Effect.scoped(
              Effect.gen(function* () {
                const readyDeferred = yield* registry.acquirePendingReady(lease.id, device?.agent);
                const sent = yield* registry.sendToDeviceAgent(lease.device_id, {
                  type: "lease_start",
                  lease_id: lease.id,
                  device_id: lease.device_id,
                  holder: principal.name,
                  options: parseLeaseOptions(lease.options),
                });
                if (!sent) {
                  return { ok: false, error: "the device's agent is offline" } as const;
                }
                const maybeReady = yield* restore(
                  Deferred.await(readyDeferred).pipe(Effect.timeoutOption(timeout)),
                );
                if (Option.isNone(maybeReady)) {
                  return {
                    ok: false,
                    error: `agent did not prepare the device within ${timeoutSecs}s`,
                  } as const;
                }
                const ready = maybeReady.value;
                return ready.ok
                  ? ({ ok: true, agentDeviceToken: ready.agent_device_token } as const)
                  : ({ ok: false, error: ready.error ?? "agent failed" } as const);
              }),
            ).pipe(
              Effect.onInterrupt(() =>
                lifecycle.endLease(lease, "prepare-cancelled", undefined, false),
              ),
            );

            const latestDev = yield* registry.getDevice(lease.device_id);
            if (outcome.ok) {
              const active = yield* leases.commitPrepared(lease.id, outcome.agentDeviceToken);
              if (active === undefined) {
                yield* registry.clearLeaseTarget(lease.id);
                yield* registry.sendLeaseEnd(lease.device_id, {
                  type: "lease_end",
                  lease_id: lease.id,
                  device_id: lease.device_id,
                  reason: "prepare-expired",
                  stop: false,
                });
                return yield* new FarmBadGateway({
                  error: `${lease.device_id}: lease ended while preparing`,
                  code: "PREPARE_FAILED",
                });
              }
              if (latestDev !== undefined) {
                yield* metrics.leaseCreated(latestDev.info.platform, latestDev.info.kind);
              }
              yield* events.emit({
                type: "lease_changed",
                lease_id: lease.id,
                device_id: lease.device_id,
                action: "created",
              });
              return active;
            }

            if (latestDev !== undefined) {
              yield* metrics.prepareFailure(
                latestDev.agent,
                latestDev.info.platform,
                latestDev.info.kind,
              );
            }
            yield* lifecycle.endLease(lease, "prepare-failed", undefined, false);
            return yield* new FarmBadGateway({
              error: `${lease.device_id}: ${outcome.error}`,
              code: "PREPARE_FAILED",
            });
          }),
        );
      });

      const createLease = Effect.fn("LeaseAllocator.createLease")(function* (
        principal: Principal,
        req: LeaseRequest,
        idemKey: string | undefined,
      ): Effect.fn.Return<LeaseRow, CreateLeaseFailure> {
        const work = createAndPrepare(principal, req);
        return idemKey === undefined ? yield* work : yield* idempotency.run(idemKey, work);
      });

      const dispatchWaiters = Effect.fn("LeaseAllocator.dispatchWaiters")(function* () {
        yield* Effect.uninterruptible(allocLock.withPermit(dispatchWaitersInner()));
      });

      yield* Effect.forever(
        Effect.andThen(
          dispatchWake.take,
          dispatchWaiters().pipe(
            Effect.catchCause((cause) => Effect.logError("dispatcher failed", cause)),
          ),
        ),
      ).pipe(Effect.forkScoped);

      const cancelWaitersForRun = Effect.fn("LeaseAllocator.cancelWaitersForRun")(function* (
        principal: Principal,
        runId: string,
      ) {
        return yield* Effect.uninterruptible(
          allocLock.withPermit(
            Effect.gen(function* () {
              const before = waiters.length;
              const keep: Array<Waiter> = [];
              let cancelled = 0;
              for (const waiter of waiters) {
                const matchesRun = waiter.req.run_id === runId;
                const allowed = principal.admin || waiter.principal.name === principal.name;
                if (matchesRun && allowed) {
                  cancelled += 1;
                  Deferred.doneUnsafe(
                    waiter.deferred,
                    Effect.fail(
                      new FarmNoneFree({
                        error: `run ${runId} cancelled`,
                        code: "NONE_FREE",
                      }),
                    ),
                  );
                } else {
                  keep.push(waiter);
                }
              }
              waiters.splice(0, waiters.length, ...keep);
              if (before !== waiters.length) {
                yield* events.emit({ type: "queue_changed", waiting: waiters.length });
              }
              return cancelled;
            }),
          ),
        );
      });

      const releaseRun = Effect.fn("LeaseAllocator.releaseRun")(function* (
        principal: Principal,
        runId: string,
        stop: boolean,
      ): Effect.fn.Return<ReleaseRunResponse> {
        const cancelledWaiters = yield* cancelWaitersForRun(principal, runId);
        const active = yield* leases.activeByRun(runId, principal.admin ? null : principal.name);
        const released: Array<string> = [];
        for (const lease of active) {
          const reason = principal.name === lease.principal ? "released" : "revoked";
          if (yield* lifecycle.endLease(lease, reason, principal, stop)) {
            released.push(lease.id);
          }
        }
        return {
          run_id: runId,
          released_leases: released,
          cancelled_waiters: cancelledWaiters,
        };
      });

      const queueView = Effect.fn("LeaseAllocator.queueView")(
        function* (): Effect.fn.Return<QueueView> {
          const busy = yield* leases.activeHolders;
          const agentCaps = yield* registry.agentCapabilitiesMap;
          const drained = yield* registry.drainedAgentIds;
          const devices = yield* registry.snapshotDevices;
          const sortedDevs: Array<DevEntry> = [...devices.values()].sort((left, right) =>
            compareStrings(left.info.id, right.info.id),
          );
          const snapshot = [...waiters];
          const waiting: Array<QueueEntry> = [];
          for (const waiter of snapshot) {
            const done = yield* Deferred.poll(waiter.deferred);
            if (Option.isSome(done)) continue;
            const reasons: Array<string> = [];
            if (sortedDevs.length === 0) {
              reasons.push("no devices registered");
            } else {
              for (const dev of sortedDevs) {
                const why = refusalReason(dev, agentCaps.get(dev.agent), drained, busy, waiter.req);
                if (why !== undefined) {
                  reasons.push(`${dev.info.id}: ${why}`);
                }
              }
            }
            waiting.push({
              id: waiter.id,
              principal: waiter.principal.name,
              queued_at: waiter.queuedAt,
              wait_seconds: waiter.waitSeconds,
              ...(waiter.req.platform !== null ? { platform: waiter.req.platform } : {}),
              ...(waiter.req.device !== null ? { device: waiter.req.device } : {}),
              ...(waiter.req.model !== null ? { model: waiter.req.model } : {}),
              ...(waiter.req.run_id !== null ? { run_id: waiter.req.run_id } : {}),
              ...(waiter.req.purpose !== null ? { purpose: waiter.req.purpose } : {}),
              reasons,
            });
          }
          return { waiting };
        },
      );

      return LeaseAllocator.of({
        allocate,
        createAndPrepare,
        createLease,
        dispatchNow: dispatchWaiters(),
        cancelWaitersForRun,
        releaseRun,
        queueView: queueView(),
        queueLen: Effect.sync(() => waiters.length),
        lockAvailable: Effect.map(allocLock.withPermitsIfAvailable(1)(Effect.void), Option.isSome),
      });
    }),
  );
}
