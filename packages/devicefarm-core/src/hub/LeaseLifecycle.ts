import { FarmForbidden, FarmGone, FarmNotFound } from "@onicode/devicefarm-contracts/errors";
import type { HandoverResponse, LeaseView } from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { AgentRegistry, parseLeaseOptions } from "./AgentRegistry.ts";
import { Audit } from "./Audit.ts";
import { DispatchWake } from "./DispatchWake.ts";
import { EventBus } from "./EventBus.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HandoverTokens } from "./HandoverTokens.ts";
import { HubConfig } from "./HubConfig.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { clampMinutes, mayUse } from "./Limits.ts";
import type { LeaseRow, Principal } from "./model.ts";
import { buildAccess } from "./PublicUrl.ts";
import { UnifiedSessions } from "./UnifiedSessions.ts";
import { nowSeconds } from "./util.ts";

/**
 * Atomic lease state transitions (`endLease`, `renew`, `handover`, `expireLeases`) and view
 * projection. Kept separate from `LeaseAllocator` so there are no dependency cycles.
 */
export class LeaseLifecycle extends Context.Service<
  LeaseLifecycle,
  {
    /**
     * Ends an active lease atomically (DB update, affinity upsert, handover drop, audit row in one
     * transaction), then tears down live streams/ADB fibers, notifies the agent, and wakes the
     * dispatcher. Returns `true` iff this call transitioned the lease from active to ended.
     */
    readonly endLease: (
      lease: LeaseRow,
      reason: string,
      actor: Principal | undefined,
      stop: boolean,
    ) => Effect.Effect<boolean>;
    readonly expireLeases: Effect.Effect<number>;
    readonly renewRow: (
      principal: Principal,
      lease: LeaseRow,
      minutes: number | null | undefined,
    ) => Effect.Effect<LeaseRow, FarmGone | FarmForbidden>;
    readonly renew: (
      principal: Principal,
      leaseId: string,
      minutes: number | null | undefined,
      baseUrl: string | undefined,
    ) => Effect.Effect<LeaseView, FarmNotFound | FarmGone | FarmForbidden>;
    readonly handover: (
      principal: Principal,
      leaseId: string,
      minutes: number | null | undefined,
      baseUrl: string | undefined,
    ) => Effect.Effect<HandoverResponse, FarmNotFound | FarmGone | FarmForbidden>;
    readonly release: (
      principal: Principal,
      leaseId: string,
      stop: boolean,
    ) => Effect.Effect<void, FarmNotFound | FarmForbidden>;
    readonly leaseView: (lease: LeaseRow, baseUrl: string | undefined) => Effect.Effect<LeaseView>;
  }
>()("@onicode/devicefarm-core/hub/LeaseLifecycle") {
  static readonly layer = Layer.effect(
    LeaseLifecycle,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const sql = yield* SqlClient.SqlClient;
      const leases = yield* LeaseStore;
      const signals = yield* LeaseSignals;
      const handovers = yield* HandoverTokens;
      const unifiedSessions = yield* UnifiedSessions;
      const registry = yield* AgentRegistry;
      const audit = yield* Audit;
      const events = yield* EventBus;
      const metrics = yield* FarmMetrics;
      const dispatchWake = yield* DispatchWake;

      const leaseView = Effect.fn("LeaseLifecycle.leaseView")(function* (
        lease: LeaseRow,
        baseUrl: string | undefined,
      ): Effect.fn.Return<LeaseView> {
        const opts = parseLeaseOptions(lease.options);
        const device = yield* registry.getDevice(lease.device_id);
        const agentCaps =
          device === undefined ? undefined : yield* registry.agentCapabilities(device.agent);
        const access =
          lease.ended_at === null && baseUrl !== undefined
            ? buildAccess({
                baseUrl,
                lease,
                leaseOptions: opts,
                device,
                agentCapabilities: agentCaps,
              })
            : null;
        return {
          id: lease.id,
          device_id: lease.device_id,
          platform: device?.info.platform ?? "android",
          device_name: device?.info.name ?? "",
          principal: lease.principal,
          purpose: lease.purpose,
          ...(opts.run_id !== undefined ? { run_id: opts.run_id } : {}),
          ...(opts.label !== undefined ? { label: opts.label } : {}),
          created_at: lease.created_at,
          expires_at: lease.expires_at,
          ended_at: lease.ended_at,
          end_reason: lease.end_reason,
          sticky_hit: lease.sticky_hit !== 0,
          access,
        };
      });

      const endLease = Effect.fn("LeaseLifecycle.endLease")(function* (
        lease: LeaseRow,
        reason: string,
        actor: Principal | undefined,
        stop: boolean,
      ) {
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const now = yield* nowSeconds;
            const held = Math.max(now - lease.created_at, 0);
            const detail = `${reason}; held ${now - lease.created_at}s`;
            const auditAction = actor !== undefined ? "lease.release" : `lease.${reason}`;

            const committed = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const updated = yield* sql<{ readonly id: string }>`
                    UPDATE leases SET ended_at = ${now}, end_reason = ${reason}
                    WHERE id = ${lease.id} AND ended_at IS NULL
                    RETURNING id
                  `;
                  if (updated.length === 0) return undefined;

                  yield* sql`
                    INSERT INTO affinity (principal, device_id, last_used, uses, seconds)
                    VALUES (${lease.principal}, ${lease.device_id}, ${now}, 1, ${held})
                    ON CONFLICT(principal, device_id) DO UPDATE SET
                      last_used = excluded.last_used,
                      uses = uses + 1,
                      seconds = seconds + excluded.seconds
                  `;

                  yield* sql`DELETE FROM handover_tokens WHERE lease_id = ${lease.id}`;

                  const auditRows = yield* sql<{ readonly id: number }>`
                    INSERT INTO audit ${sql.insert({
                      ts: now,
                      principal: actor?.name ?? "system",
                      node: actor?.nodeName ?? null,
                      src_ip: actor?.ip ?? null,
                      action: auditAction,
                      device_id: lease.device_id,
                      lease_id: lease.id,
                      detail,
                    })}
                    RETURNING id
                  `;
                  return { auditId: auditRows[0]?.id };
                }),
              )
              .pipe(Effect.orDie);

            if (committed === undefined) return false;

            yield* metrics.leaseEnded(reason);
            yield* signals.end(lease.id, reason);
            yield* unifiedSessions.dropLease(lease.id);
            yield* registry.clearLeaseTarget(lease.id);
            if (committed.auditId !== undefined) {
              yield* events.emit({
                type: "audit_added",
                id: Number(committed.auditId),
                action: auditAction,
              });
            }
            yield* events.emit({
              type: "lease_changed",
              lease_id: lease.id,
              device_id: lease.device_id,
              action: reason,
            });
            yield* registry.sendLeaseEnd(lease.device_id, {
              type: "lease_end",
              lease_id: lease.id,
              device_id: lease.device_id,
              reason,
              stop,
            });
            yield* dispatchWake.wake;
            return true;
          }),
        );
      });

      const expireLeases = Effect.fn("LeaseLifecycle.expireLeases")(function* () {
        const now = yield* nowSeconds;
        const due = yield* leases.due(now);
        let ended = 0;
        for (const lease of due) {
          if (yield* endLease(lease, "expired", undefined, false)) {
            ended += 1;
          }
        }
        return ended;
      });

      const renewRow = Effect.fn("LeaseLifecycle.renewRow")(function* (
        principal: Principal,
        lease: LeaseRow,
        minutes: number | null | undefined,
      ): Effect.fn.Return<LeaseRow, FarmGone | FarmForbidden> {
        if (lease.ended_at !== null) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        if (!mayUse(lease, principal)) {
          return yield* new FarmForbidden({
            error: `lease ${lease.id} belongs to ${lease.principal}`,
            code: "FORBIDDEN",
          });
        }
        const mins = clampMinutes(config, principal, minutes);
        const now = yield* nowSeconds;
        const expiresAt = now + mins * 60;
        yield* leases.setExpiry(lease.id, expiresAt);
        yield* audit.record(principal, "lease.renew", lease.device_id, lease.id, `+${mins}m`);
        yield* events.emit({
          type: "lease_changed",
          lease_id: lease.id,
          device_id: lease.device_id,
          action: "renewed",
        });
        return (yield* leases.get(lease.id)) ?? { ...lease, expires_at: expiresAt };
      });

      const renew = Effect.fn("LeaseLifecycle.renew")(function* (
        principal: Principal,
        leaseId: string,
        minutes: number | null | undefined,
        baseUrl: string | undefined,
      ): Effect.fn.Return<LeaseView, FarmNotFound | FarmGone | FarmForbidden> {
        const lease = yield* leases.get(leaseId);
        if (lease === undefined) {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        const updated = yield* renewRow(principal, lease, minutes);
        return yield* leaseView(updated, baseUrl);
      });

      const handover = Effect.fn("LeaseLifecycle.handover")(function* (
        principal: Principal,
        leaseId: string,
        minutes: number | null | undefined,
        baseUrl: string | undefined,
      ): Effect.fn.Return<HandoverResponse, FarmNotFound | FarmGone | FarmForbidden> {
        const now = yield* nowSeconds;
        const minted = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<LeaseRow>`SELECT * FROM leases WHERE id = ${leaseId}`;
              const lease = rows[0];
              if (lease === undefined) {
                return { _tag: "NotFound" as const };
              }
              if (lease.ended_at !== null) {
                return { _tag: "Gone" as const };
              }
              if (!mayUse(lease, principal)) {
                return { _tag: "Forbidden" as const, holder: lease.principal };
              }
              const expiresAt =
                minutes === null || minutes === undefined
                  ? lease.expires_at
                  : Math.min(now + Math.max(minutes, 1) * 60, lease.expires_at);
              const token = yield* handovers.mint(lease.id, lease.principal, expiresAt);
              return { _tag: "Ok" as const, lease, expiresAt, token };
            }),
          )
          .pipe(Effect.orDie);

        if (minted._tag === "NotFound") {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        if (minted._tag === "Gone") {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        if (minted._tag === "Forbidden") {
          return yield* new FarmForbidden({
            error: `lease ${leaseId} belongs to ${minted.holder}`,
            code: "FORBIDDEN",
          });
        }
        const { lease, expiresAt, token } = minted;
        yield* audit.record(
          principal,
          "lease.handover",
          lease.device_id,
          lease.id,
          `expires_at=${expiresAt}`,
        );
        const view = yield* leaseView(lease, baseUrl);
        const access = view.access;
        return {
          lease_id: lease.id,
          token,
          expires_at: expiresAt,
          ...(access?.agent_device_url != null
            ? { agent_device_url: access.agent_device_url }
            : {}),
          ...(access?.stream_url !== undefined ? { stream_url: access.stream_url } : {}),
          ...(access?.mjpeg_url !== undefined ? { mjpeg_url: access.mjpeg_url } : {}),
          ...(access?.input_ws_url !== undefined ? { input_ws_url: access.input_ws_url } : {}),
        };
      });

      const release = Effect.fn("LeaseLifecycle.release")(function* (
        principal: Principal,
        leaseId: string,
        stop: boolean,
      ): Effect.fn.Return<void, FarmNotFound | FarmForbidden> {
        const lease = yield* leases.get(leaseId);
        if (lease === undefined) {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        if (!mayUse(lease, principal)) {
          return yield* new FarmForbidden({
            error: `lease ${leaseId} belongs to ${lease.principal}`,
            code: "FORBIDDEN",
          });
        }
        const reason = principal.name === lease.principal ? "released" : "revoked";
        yield* endLease(lease, reason, principal, stop);
      });

      return LeaseLifecycle.of({
        endLease,
        expireLeases: expireLeases(),
        renewRow,
        renew,
        handover,
        release,
        leaseView,
      });
    }),
  );

  /** Periodic expiry sweeper; kept as a separate layer so DST tests drive `expireLeases` directly. */
  static readonly sweeperLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const lifecycle = yield* LeaseLifecycle;
      const interval = Duration.seconds(Math.max(config.expireEverySecs, 1));
      yield* Effect.forever(
        Effect.andThen(
          Effect.sleep(interval),
          lifecycle.expireLeases.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => Effect.logError("expiry sweeper", cause)),
          ),
        ),
      ).pipe(Effect.forkScoped);
    }),
  );
}
