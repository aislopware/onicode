import type { HubMsg } from "@onicode/devicefarm-contracts/agentProtocol";
import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";
import { TailscaleWhoisCache } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { AgentRegistry } from "../../src/hub/AgentRegistry.ts";
import { choose, refusalReason } from "../../src/hub/Choose.ts";
import * as FarmDb from "../../src/hub/FarmDb.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { LeaseAllocator } from "../../src/hub/LeaseAllocator.ts";
import { LeaseLifecycle } from "../../src/hub/LeaseLifecycle.ts";
import { LeaseSignals } from "../../src/hub/LeaseSignals.ts";
import { LeaseStore } from "../../src/hub/LeaseStore.ts";
import { limitsFor } from "../../src/hub/Limits.ts";
import type { DevEntry, Principal } from "../../src/hub/model.ts";
import * as Stats from "../../src/hub/Stats.ts";
import { nowSeconds } from "../../src/hub/util.ts";

const START_EPOCH = 1_700_000_000;

const emptyWhoisLayer = Layer.succeed(TailscaleWhoisCache, {
  whois: () => Effect.succeedNone,
  invalidate: () => Effect.void,
  invalidateAll: Effect.void,
});

const defaultReq = (overrides?: Partial<LeaseRequest>): LeaseRequest => ({
  platform: null,
  kind: null,
  class: null,
  model: null,
  min_os: null,
  os: null,
  device: null,
  minutes: null,
  sticky: null,
  wait: null,
  purpose: null,
  agent_device: false,
  mode: null,
  except: [],
  baseline: null,
  image_tag: null,
  requires: [],
  ephemeral: false,
  run_id: null,
  label: null,
  lease_id: null,
  requester: null,
  exclude_devices: [],
  ...overrides,
});

const makePrincipal = (name: string, admin = false): Principal => ({
  name,
  kind: admin ? "local" : "user",
  tags: [],
  ip: "127.0.0.1",
  admin,
});

const makeDeviceInfo = (
  id: string,
  platform: "android" | "ios",
  kind: "real" | "virtual" = "real",
  state: "ready" | "stopped" = "ready",
): DeviceInfo => ({
  id,
  platform,
  kind,
  driver: platform === "android" ? "android-usb" : "ios-simulator",
  serial: `SER-${id}`,
  model: platform === "android" ? "Pixel 9" : "iPhone 16",
  name: id,
  os_version: platform === "android" ? "15.0" : "18.5",
  state,
  tags: [],
  capabilities: {
    adb: platform === "android",
    agent_device: true,
    stream: true,
    mjpeg: true,
    screenshot: true,
  },
  props: {},
});

const makeCoreTestLayer = (overrides?: Partial<HubConfig.HubConfig["Service"]>) => {
  const cfg: HubConfig.HubConfig["Service"] = {
    ...HubConfig.defaults("0.99.0-dst"),
    db: ":memory:",
    maxLeasesUser: 2,
    maxMinutesUser: 120,
    defaultMinutes: 10,
    stickyDays: 14,
    agents: [
      { id: "agent-a", tokenSha256: "a".repeat(64) },
      { id: "agent-b", tokenSha256: "b".repeat(64) },
    ],
    ...overrides,
  };
  return Hub.coreLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhoisLayer),
    ),
  );
};

interface RefLease {
  readonly id: string;
  readonly deviceId: string;
  readonly principal: string;
  readonly createdAt: number;
  expiresAt: number;
  endedAt: number | null;
  endReason: string | null;
}

class ReferenceFarm {
  readonly devices = new Map<string, DevEntry>();
  readonly drained = new Set<string>();
  readonly leases = new Map<string, RefLease>();
  readonly affinity = new Map<string, { lastUsed: number; uses: number }>();

  activeForPrincipal(principal: string): number {
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.endedAt === null && lease.principal === principal) count += 1;
    }
    return count;
  }

  activeHolders(): Map<string, string> {
    const map = new Map<string, string>();
    for (const lease of this.leases.values()) {
      if (lease.endedAt === null) map.set(lease.deviceId, lease.principal);
    }
    return map;
  }

  pick(
    principal: string,
    req: LeaseRequest,
    now: number,
    stickyDays: number,
  ): readonly [string, boolean] | undefined {
    const busy = this.activeHolders();
    const free: Array<string> = [];
    for (const [id, entry] of this.devices) {
      if (refusalReason(entry, undefined, this.drained, busy, req) === undefined) {
        free.push(id);
      }
    }
    if (free.length === 0) return undefined;
    const horizon = now - stickyDays * 86400;
    const history = [...this.affinity.entries()]
      .filter(([, val]) => val.lastUsed >= horizon)
      .map(([k, val]) => {
        const [p = "", d = ""] = k.split("\u0000");
        return { principal: p, device_id: d, last_used: val.lastUsed, uses: val.uses };
      });
    return choose(free, history, principal, req.sticky ?? true);
  }

  endLease(leaseId: string, now: number, reason: string): boolean {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.endedAt !== null) return false;
    lease.endedAt = now;
    lease.endReason = reason;
    const key = `${lease.principal}\u0000${lease.deviceId}`;
    const prev = this.affinity.get(key);
    this.affinity.set(key, { lastUsed: now, uses: (prev?.uses ?? 0) + 1 });
    return true;
  }
}

type DstOp =
  | {
      readonly _tag: "Allocate";
      readonly who: number;
      readonly platform: "android" | "ios" | null;
      readonly excludeIdx: number | null;
      readonly minutes: number;
      readonly sticky: boolean;
    }
  | { readonly _tag: "Renew"; readonly idx: number; readonly minutes: number }
  | { readonly _tag: "Release"; readonly idx: number }
  | { readonly _tag: "AdvanceExpire"; readonly secs: number }
  | { readonly _tag: "SetDisabled"; readonly devIdx: number; readonly disabled: boolean }
  | { readonly _tag: "Drain"; readonly agentIdx: number; readonly drained: boolean }
  | { readonly _tag: "AgentOnline"; readonly agentIdx: number; readonly online: boolean };

const intRange = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const allocateOpArb = Arbitrary.schema(
  Schema.TaggedStruct("Allocate", {
    who: intRange(0, 2),
    platform: Schema.NullOr(Schema.Literals(["android", "ios"])),
    excludeIdx: Schema.NullOr(Schema.Literals([0, 1, 2])),
    minutes: intRange(1, 20),
    sticky: Schema.Boolean,
  }),
);
const renewOpArb = Arbitrary.schema(
  Schema.TaggedStruct("Renew", {
    idx: intRange(0, 10),
    minutes: intRange(1, 20),
  }),
);
const releaseOpArb = Arbitrary.schema(
  Schema.TaggedStruct("Release", {
    idx: intRange(0, 10),
  }),
);
const advanceExpireOpArb = Arbitrary.schema(
  Schema.TaggedStruct("AdvanceExpire", {
    secs: intRange(10, 400),
  }),
);
const setDisabledOpArb = Arbitrary.schema(
  Schema.TaggedStruct("SetDisabled", {
    devIdx: intRange(0, 3),
    disabled: Schema.Boolean,
  }),
);
const drainOpArb = Arbitrary.schema(
  Schema.TaggedStruct("Drain", {
    agentIdx: intRange(0, 1),
    drained: Schema.Boolean,
  }),
);
const agentOnlineOpArb = Arbitrary.schema(
  Schema.TaggedStruct("AgentOnline", {
    agentIdx: intRange(0, 1),
    online: Schema.Boolean,
  }),
);

const dstOpArb: Arbitrary.Arbitrary<DstOp> = Arbitrary.flatMap(
  Arbitrary.schema(intRange(0, 15)),
  (bucket): Arbitrary.Arbitrary<DstOp> => {
    if (bucket < 5) return allocateOpArb;
    if (bucket < 7) return renewOpArb;
    if (bucket < 10) return releaseOpArb;
    if (bucket < 13) return advanceExpireOpArb;
    if (bucket < 14) return setDisabledOpArb;
    if (bucket < 15) return drainOpArb;
    return agentOnlineOpArb;
  },
);
const dstOpsArb = Arbitrary.array(dstOpArb, { minLength: 12, maxLength: 35 });

describe("LeaseAllocator differential DST oracle", () => {
  const principals = [
    makePrincipal("alice"),
    makePrincipal("bob"),
    makePrincipal("admin", true),
  ] as const;
  const admin = principals[2];
  const agentDevices: ReadonlyArray<{
    readonly agent: string;
    readonly devices: ReadonlyArray<DeviceInfo>;
  }> = [
    {
      agent: "agent-a",
      devices: [makeDeviceInfo("and-1", "android"), makeDeviceInfo("ios-1", "ios", "virtual")],
    },
    {
      agent: "agent-b",
      devices: [makeDeviceInfo("and-2", "android"), makeDeviceInfo("ios-2", "ios", "virtual")],
    },
  ];
  const allDeviceIds = ["and-1", "ios-1", "and-2", "ios-2"] as const;

  it.effect.prop(
    "matches ReferenceFarm across randomized schedules and preserves every invariant",
    { ops: dstOpsArb },
    ({ ops }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const config = yield* HubConfig.HubConfig;
        const registry = yield* AgentRegistry;
        const allocator = yield* LeaseAllocator;
        const lifecycle = yield* LeaseLifecycle;
        const store = yield* LeaseStore;
        const signals = yield* LeaseSignals;
        const sql = yield* SqlClient.SqlClient;

        const ref = new ReferenceFarm();
        const liveConns = new Map<string, number>();

        const connectAgent = (agentIdx: number) =>
          Effect.gen(function* () {
            const spec = agentDevices[agentIdx]!;
            const connId = yield* registry.nextConnId;
            const outbox = yield* registry.makeOutbox;
            liveConns.set(spec.agent, connId);
            yield* registry.registerHello(spec.agent, connId, outbox, Effect.void, {
              type: "hello",
              agent_id: spec.agent,
              hostname: `${spec.agent}.local`,
              version: "1.0.0",
              capabilities: {
                adb: true,
                agent_device: true,
                stream: true,
                mjpeg: true,
                screenshot: true,
              },
              catalog: [],
            });
            yield* registry.applyInventory(spec.agent, spec.devices, []);
            for (const info of spec.devices) {
              const prev = ref.devices.get(info.id);
              ref.devices.set(info.id, {
                info,
                agent: spec.agent,
                online: true,
                disabled: prev?.disabled ?? false,
                adbPort: prev?.adbPort ?? null,
              });
            }
          });

        yield* connectAgent(0);
        yield* connectAgent(1);

        const leaseOrder: Array<string> = [];

        for (const op of ops) {
          const now = yield* nowSeconds;
          switch (op._tag) {
            case "Allocate": {
              const p = principals[op.who]!;
              const exclude = op.excludeIdx === null ? [] : [allDeviceIds[op.excludeIdx]!];
              const req = defaultReq({
                platform: op.platform,
                exclude_devices: exclude,
                minutes: op.minutes,
                sticky: op.sticky,
              });
              const activeRef = ref.activeForPrincipal(p.name);
              const limit = limitsFor(config, p).max_leases;
              const expectedPick =
                activeRef >= limit ? undefined : ref.pick(p.name, req, now, config.stickyDays);

              const actual = yield* Effect.result(allocator.allocate(p, req));
              if (activeRef >= limit) {
                expect(actual._tag).toBe("Failure");
                if (actual._tag === "Failure") {
                  expect(actual.failure._tag).toBe("FarmLimitReached");
                }
              } else if (expectedPick === undefined) {
                expect(actual._tag).toBe("Failure");
                if (actual._tag === "Failure") {
                  expect(actual.failure._tag).toBe("FarmNoneFree");
                }
              } else {
                expect(actual._tag).toBe("Success");
                if (actual._tag === "Success") {
                  expect(actual.success.device_id).toBe(expectedPick[0]);
                  expect(actual.success.sticky_hit !== 0).toBe(expectedPick[1]);
                  ref.leases.set(actual.success.id, {
                    id: actual.success.id,
                    deviceId: actual.success.device_id,
                    principal: p.name,
                    createdAt: actual.success.created_at,
                    expiresAt: actual.success.expires_at,
                    endedAt: null,
                    endReason: null,
                  });
                  leaseOrder.push(actual.success.id);
                }
              }
              break;
            }
            case "Renew": {
              if (leaseOrder.length === 0) break;
              const lid = leaseOrder[op.idx % leaseOrder.length]!;
              const refLease = ref.leases.get(lid)!;
              const holder = principals.find((p) => p.name === refLease.principal)!;
              const res = yield* Effect.result(lifecycle.renew(holder, lid, op.minutes, undefined));
              if (refLease.endedAt !== null) {
                expect(res._tag).toBe("Failure");
                if (res._tag === "Failure") expect(res.failure._tag).toBe("FarmGone");
              } else {
                expect(res._tag).toBe("Success");
                if (res._tag === "Success") {
                  refLease.expiresAt = res.success.expires_at;
                }
              }
              break;
            }
            case "Release": {
              if (leaseOrder.length === 0) break;
              const lid = leaseOrder[op.idx % leaseOrder.length]!;
              const refLease = ref.leases.get(lid)!;
              const holder = principals.find((p) => p.name === refLease.principal)!;
              const row = yield* store.get(lid);
              expect(row).toBeDefined();
              const ended = yield* lifecycle.endLease(row!, "released", holder, false);
              expect(ended).toBe(ref.endLease(lid, now, "released"));
              break;
            }
            case "AdvanceExpire": {
              yield* TestClock.adjust(Duration.seconds(op.secs));
              const after = yield* nowSeconds;
              let refExpired = 0;
              for (const lease of ref.leases.values()) {
                if (lease.endedAt === null && lease.expiresAt <= after) {
                  if (ref.endLease(lease.id, after, "expired")) refExpired += 1;
                }
              }
              const actualExpired = yield* lifecycle.expireLeases;
              expect(actualExpired).toBe(refExpired);
              break;
            }
            case "SetDisabled": {
              const devId = allDeviceIds[op.devIdx]!;
              yield* registry.setDeviceDisabled(devId, op.disabled, null, admin);
              const entry = ref.devices.get(devId);
              if (entry !== undefined) entry.disabled = op.disabled;
              break;
            }
            case "Drain": {
              const agentId = agentDevices[op.agentIdx]!.agent;
              if (op.drained) {
                yield* registry.drainAgent(agentId, "dst", admin);
                ref.drained.add(agentId);
              } else {
                yield* registry.undrainAgent(agentId, admin);
                ref.drained.delete(agentId);
              }
              break;
            }
            case "AgentOnline": {
              const spec = agentDevices[op.agentIdx]!;
              if (op.online) {
                yield* connectAgent(op.agentIdx);
              } else {
                const connId = liveConns.get(spec.agent);
                if (connId !== undefined) {
                  yield* registry.disconnect(spec.agent, connId);
                  liveConns.delete(spec.agent);
                  for (const info of spec.devices) {
                    const entry = ref.devices.get(info.id);
                    if (entry !== undefined) entry.online = false;
                  }
                }
              }
              break;
            }
          }

          // Check invariants after every single step.
          const activeRows = yield* store.active;
          const seenDevices = new Set<string>();
          const activeByPrincipal = new Map<string, number>();
          for (const row of activeRows) {
            // 1. Strict device exclusivity.
            expect(seenDevices.has(row.device_id)).toBe(false);
            seenDevices.add(row.device_id);
            expect(yield* signals.isActive(row.id)).toBe(true);
            activeByPrincipal.set(row.principal, (activeByPrincipal.get(row.principal) ?? 0) + 1);
          }
          // 2. Active lease set matches ReferenceFarm exactly.
          const refActiveIds = new Set(
            [...ref.leases.values()].filter((l) => l.endedAt === null).map((l) => l.id),
          );
          expect(new Set(activeRows.map((r) => r.id))).toEqual(refActiveIds);
          // 3. Quota invariant holds for every principal.
          for (const p of principals) {
            expect(activeByPrincipal.get(p.name) ?? 0).toBeLessThanOrEqual(
              limitsFor(config, p).max_leases,
            );
          }
          // 4. Every ended lease has exactly 1 end audit row and inactive signal.
          const endedRef = [...ref.leases.values()].filter((l) => l.endedAt !== null);
          for (const ended of endedRef) {
            expect(yield* signals.isActive(ended.id)).toBe(false);
          }
          const endAudits = yield* sql<{ readonly lease_id: string; readonly n: number }>`
              SELECT lease_id, COUNT(*) AS n FROM audit
              WHERE action IN ('lease.release', 'lease.expired', 'lease.abandoned', 'lease.prepare-failed')
              GROUP BY lease_id
            `;
          expect(endAudits.length).toBe(endedRef.length);
          for (const row of endAudits) {
            expect(Number(row.n)).toBe(1);
          }
        }

        // Final usage conservation check across the whole run.
        const finalNow = yield* nowSeconds;
        const windowTo = finalNow + 1;
        const spans = yield* store.usageSpans(START_EPOCH, windowTo, finalNow);
        const platforms = yield* registry.devicePlatforms;
        const report = Stats.usage(spans, platforms, START_EPOCH, windowTo, 60, finalNow);
        let expectedSeconds = 0;
        for (const lease of ref.leases.values()) {
          const s = Math.max(lease.createdAt, START_EPOCH);
          const e = Math.min(lease.endedAt ?? finalNow, windowTo);
          expectedSeconds += Math.max(e - s, 0);
        }
        expect(report.totals.seconds).toBe(expectedSeconds);
        expect(report.totals.leases).toBe(ref.leases.size);
        expect(yield* allocator.queueLen).toBe(0);
        expect(yield* registry.pendingReadyCount).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeCoreTestLayer())),
    { arbitrary: { runs: 20, size: 35 } },
  );

  it.effect("enforces principal quota at waiter dispatch time (F9)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_EPOCH * 1000);
      const registry = yield* AgentRegistry;
      const allocator = yield* LeaseAllocator;
      const lifecycle = yield* LeaseLifecycle;
      const store = yield* LeaseStore;

      const outbox = yield* registry.makeOutbox;
      const connId = yield* registry.nextConnId;
      yield* registry.registerHello("agent-a", connId, outbox, Effect.void, {
        type: "hello",
        agent_id: "agent-a",
        hostname: "host-a",
        version: "1.0.0",
        capabilities: {
          adb: true,
          agent_device: true,
          stream: true,
          mjpeg: true,
          screenshot: true,
        },
        catalog: [],
      });
      yield* registry.applyInventory(
        "agent-a",
        [makeDeviceInfo("d1", "android"), makeDeviceInfo("d2", "android")],
        [],
      );

      const bob = makePrincipal("bob", true);
      const alice = makePrincipal("alice"); // maxLeasesUser = 1 below!

      // Bob occupies both devices.
      const b1 = yield* allocator.allocate(bob, defaultReq({ device: "d1" }));
      const b2 = yield* allocator.allocate(bob, defaultReq({ device: "d2" }));

      // Alice queues TWO waiters while holding 0 leases (both pass enqueue check).
      const w1 = yield* allocator.allocate(alice, defaultReq({ wait: 60 })).pipe(Effect.forkChild);
      const w2 = yield* allocator.allocate(alice, defaultReq({ wait: 60 })).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(yield* allocator.queueLen).toBe(2);

      // Both devices free simultaneously!
      yield* lifecycle.endLease(b1, "released", bob, false);
      yield* lifecycle.endLease(b2, "released", bob, false);
      yield* allocator.dispatchNow;
      yield* Effect.yieldNow;

      // Quota re-check at dispatch guarantees ONLY ONE of Alice's waiters gets a lease.
      expect(yield* store.activeCount("alice")).toBe(1);
      expect(yield* allocator.queueLen).toBe(1);

      const firstLease = yield* Fiber.join(w1);
      expect(firstLease.principal).toBe("alice");

      // Releasing Alice's first lease lets the second waiter get dispatched cleanly!
      yield* lifecycle.endLease(firstLease, "released", alice, false);
      yield* allocator.dispatchNow;
      const secondLease = yield* Fiber.join(w2);
      expect(secondLease.principal).toBe("alice");
      expect(yield* store.activeCount("alice")).toBe(1);
      expect(yield* allocator.queueLen).toBe(0);
    }).pipe(Effect.provide(makeCoreTestLayer({ maxLeasesUser: 1 }))),
  );

  it.effect(
    "uses 120s prepare timeout for ready devices and 480s for stopped virtual devices",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const registry = yield* AgentRegistry;
        const allocator = yield* LeaseAllocator;
        const store = yield* LeaseStore;

        const outbox = yield* registry.makeOutbox;
        const connId = yield* registry.nextConnId;
        yield* registry.registerHello("agent-a", connId, outbox, Effect.void, {
          type: "hello",
          agent_id: "agent-a",
          hostname: "host-a",
          version: "1.0.0",
          capabilities: {
            adb: true,
            agent_device: true,
            stream: true,
            mjpeg: true,
            screenshot: true,
          },
          catalog: [],
        });
        yield* registry.applyInventory(
          "agent-a",
          [
            makeDeviceInfo("ready-1", "android", "real", "ready"),
            makeDeviceInfo("virt-stopped", "ios", "virtual", "stopped"),
          ],
          [],
        );

        const alice = makePrincipal("alice");

        // Ready device times out at 120s.
        const fReady = yield* Effect.result(
          allocator.createAndPrepare(alice, defaultReq({ device: "ready-1" })),
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const msg1: HubMsg = yield* Queue.take(outbox);
        expect(msg1.type).toBe("lease_start");
        yield* TestClock.adjust(Duration.seconds(120));
        const readyRes = yield* Fiber.join(fReady);
        expect(readyRes._tag).toBe("Failure");
        if (readyRes._tag === "Failure") {
          expect(readyRes.failure._tag).toBe("FarmBadGateway");
          expect(readyRes.failure.code).toBe("PREPARE_FAILED");
        }
        expect((yield* store.active).length).toBe(0);

        // Stopped virtual device survives past 120s and completes when agent replies at 200s.
        const fStopped = yield* Effect.result(
          allocator.createAndPrepare(alice, defaultReq({ device: "virt-stopped" })),
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        // Drain lease_end from first lease, then lease_start from second.
        let startLeaseId = "";
        while (startLeaseId === "") {
          const msg = yield* Queue.take(outbox);
          if (msg.type === "lease_start" && msg.device_id === "virt-stopped") {
            startLeaseId = msg.lease_id;
          }
        }
        yield* TestClock.adjust(Duration.seconds(200));
        expect(yield* registry.pendingReadyCount).toBe(1);
        yield* registry.handleLeaseReady("agent-a", {
          type: "lease_ready",
          lease_id: startLeaseId,
          ok: true,
          error: null,
          agent_device_token: "ad-tok-1",
        });
        const stoppedRes = yield* Fiber.join(fStopped);
        expect(stoppedRes._tag).toBe("Success");
        if (stoppedRes._tag === "Success") {
          expect(stoppedRes.success.agent_device_token).toBe("ad-tok-1");
        }
        expect(yield* registry.pendingReadyCount).toBe(0);
      }).pipe(Effect.provide(makeCoreTestLayer())),
  );

  it.effect("deduplicates concurrent createLease requests sharing an Idempotency-Key", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_EPOCH * 1000);
      const registry = yield* AgentRegistry;
      const allocator = yield* LeaseAllocator;
      const store = yield* LeaseStore;

      const outbox = yield* registry.makeOutbox;
      const connId = yield* registry.nextConnId;
      yield* registry.registerHello("agent-a", connId, outbox, Effect.void, {
        type: "hello",
        agent_id: "agent-a",
        hostname: "host-a",
        version: "1.0.0",
        capabilities: {
          adb: true,
          agent_device: true,
          stream: true,
          mjpeg: true,
          screenshot: true,
        },
        catalog: [],
      });
      yield* registry.applyInventory(
        "agent-a",
        [makeDeviceInfo("d1", "android"), makeDeviceInfo("d2", "android")],
        [],
      );

      const alice = makePrincipal("alice");
      const req = defaultReq({ platform: "android" });
      const f1 = yield* allocator.createLease(alice, req, "alice:key-1").pipe(Effect.forkChild);
      const f2 = yield* allocator.createLease(alice, req, "alice:key-1").pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const msg = yield* Queue.take(outbox);
      expect(msg.type).toBe("lease_start");
      if (msg.type === "lease_start") {
        yield* registry.handleLeaseReady("agent-a", {
          type: "lease_ready",
          lease_id: msg.lease_id,
          ok: true,
          error: null,
          agent_device_token: null,
        });
      }
      const [l1, l2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)]);
      expect(l1.id).toBe(l2.id);
      expect((yield* store.active).length).toBe(1);
    }).pipe(Effect.provide(makeCoreTestLayer())),
  );
});
