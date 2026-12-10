// In-process concurrency and failure chaos tests against Hub.coreLayer and real SQLite (:memory:).
// Uses TestClock and deterministic fiber coordination with zero real-time waits or polling loops.
import type { HubMsg } from "@onicode/devicefarm-contracts/agentProtocol";
import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";
import { TailscaleWhoisCache } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { AgentRegistry } from "../../src/hub/AgentRegistry.ts";
import * as FarmDb from "../../src/hub/FarmDb.ts";
import { HandoverTokens } from "../../src/hub/HandoverTokens.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { FarmAuth } from "../../src/hub/Identity.ts";
import { LeaseAllocator } from "../../src/hub/LeaseAllocator.ts";
import { LeaseLifecycle } from "../../src/hub/LeaseLifecycle.ts";
import { LeaseStore } from "../../src/hub/LeaseStore.ts";
import type { Principal } from "../../src/hub/model.ts";
import { sha256Hex } from "../../src/hub/util.ts";

const START_EPOCH = 1_700_000_000;

const emptyWhois = Layer.succeed(TailscaleWhoisCache, {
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

const makeDevice = (id: string): DeviceInfo => ({
  id,
  platform: "android",
  kind: "real",
  driver: "android-usb",
  serial: `SER-${id}`,
  model: "Pixel 9",
  name: id,
  os_version: "15.0",
  state: "ready",
  tags: [],
  capabilities: { adb: true, agent_device: true, stream: true, mjpeg: true, screenshot: true },
  props: {},
});

const makePrincipal = (name: string): Principal => ({
  name,
  kind: "user",
  tags: [],
  ip: "127.0.0.1",
  admin: false,
});

const makeChaosLayer = (overrides?: Partial<HubConfig.HubConfig["Service"]>) => {
  const cfg: HubConfig.HubConfig["Service"] = {
    ...HubConfig.defaults("0.99.0-chaos"),
    db: ":memory:",
    defaultMinutes: 10,
    maxLeasesUser: 25,
    agents: [{ id: "agent-a", tokenSha256: "a".repeat(64) }],
    ...overrides,
  };
  return Hub.coreLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhois),
    ),
  );
};

const connectAgent = (deviceIds: ReadonlyArray<string>, autoReady: boolean) =>
  Effect.gen(function* () {
    const registry = yield* AgentRegistry;
    const outbox = yield* registry.makeOutbox;
    const connId = yield* registry.nextConnId;
    yield* registry.registerHello("agent-a", connId, outbox, Effect.void, {
      type: "hello",
      agent_id: "agent-a",
      hostname: "host-a",
      version: "1.0.0",
      capabilities: { adb: true, agent_device: true, stream: true, mjpeg: true, screenshot: true },
      catalog: [],
    });
    yield* registry.applyInventory("agent-a", deviceIds.map(makeDevice), []);

    let leaseStartCount = 0;
    const leaseEnds: Array<Extract<HubMsg, { readonly type: "lease_end" }>> = [];
    const responder = autoReady
      ? yield* Effect.forever(
          Effect.flatMap(Queue.take(outbox), (msg) => {
            if (msg.type === "lease_start") {
              leaseStartCount += 1;
              return registry.handleLeaseReady("agent-a", {
                type: "lease_ready",
                lease_id: msg.lease_id,
                ok: true,
                error: null,
                agent_device_token: `ad-tok-${msg.lease_id}`,
              });
            }
            if (msg.type === "lease_end") {
              leaseEnds.push(msg);
            }
            return Effect.void;
          }),
        ).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.void),
          Effect.forkChild,
        )
      : undefined;

    return {
      connId,
      outbox,
      getLeaseStartCount: () => leaseStartCount,
      leaseEnds,
      stopResponder: responder === undefined ? Effect.void : Fiber.interrupt(responder),
    };
  });

describe("Hub concurrency and failure chaos", () => {
  it.effect(
    "20-way concurrent createLease storm on 1 device yields exactly 1 winner and zero SQLITE_BUSY",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const registry = yield* AgentRegistry;
        const sql = yield* SqlClient.SqlClient;
        const agent = yield* connectAgent(["dev-1"], true);

        const callers = Array.from({ length: 20 }, (_, i) => makePrincipal(`storm-${i}`));
        const outcomes = yield* Effect.forEach(
          callers,
          (caller) =>
            Effect.result(
              allocator.createLease(caller, defaultReq({ device: "dev-1", wait: 0 }), undefined),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.ensuring(agent.stopResponder));

        const wins = outcomes.filter(Result.isSuccess);
        const losses = outcomes.filter(Result.isFailure);
        expect(wins.length).toBe(1);
        expect(losses.length).toBe(19);
        expect(wins[0]!.success.device_id).toBe("dev-1");
        for (const loss of losses) {
          expect(loss.failure._tag).toBe("FarmNoneFree");
          expect(loss.failure.code).toBe("NONE_FREE");
        }

        const activeRows = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM leases WHERE ended_at IS NULL
        `;
        const totalRows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM leases`;
        expect(Number(activeRows[0]?.n)).toBe(1);
        expect(Number(totalRows[0]?.n)).toBe(1);
        expect(agent.getLeaseStartCount()).toBe(1);
        expect(yield* allocator.queueLen).toBe(0);
        expect(yield* registry.pendingReadyCount).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeChaosLayer())),
  );

  it.effect(
    "10-way concurrent createLease sharing one idempotencyKey creates exactly 1 lease",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const sql = yield* SqlClient.SqlClient;
        const agent = yield* connectAgent(["dev-1", "dev-2"], true);

        const alice = makePrincipal("alice");
        const req = defaultReq({ platform: "android" });
        const slots = Array.from({ length: 10 }, (_, i) => i);
        const leases = yield* Effect.forEach(
          slots,
          () => allocator.createLease(alice, req, "alice:idem-storm-10"),
          { concurrency: "unbounded" },
        ).pipe(Effect.ensuring(agent.stopResponder));

        expect(leases.length).toBe(10);
        const uniqueIds = new Set(leases.map((l) => l.id));
        const uniqueDevices = new Set(leases.map((l) => l.device_id));
        expect(uniqueIds.size).toBe(1);
        expect(uniqueDevices.size).toBe(1);
        expect(agent.getLeaseStartCount()).toBe(1);

        const totalRows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM leases`;
        const idemRows = yield* sql<{ readonly lease_id: string }>`
          SELECT lease_id FROM idempotency_keys WHERE key = 'alice:idem-storm-10'
        `;
        expect(Number(totalRows[0]?.n)).toBe(1);
        expect(idemRows.length).toBe(1);
        expect(idemRows[0]?.lease_id).toBe(leases[0]!.id);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeChaosLayer())),
  );

  it.effect(
    "FIFO waiter wakeup storm with 5 waiters and interrupted middle waiter serves one-by-one without leaks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const lifecycle = yield* LeaseLifecycle;
        const store = yield* LeaseStore;
        const registry = yield* AgentRegistry;
        const agent = yield* connectAgent(["dev-1"], true);

        const holder = makePrincipal("holder");
        const initial = yield* allocator.createLease(
          holder,
          defaultReq({ device: "dev-1" }),
          undefined,
        );

        const p0 = makePrincipal("waiter-0");
        const p1 = makePrincipal("waiter-1");
        const p2 = makePrincipal("waiter-2");
        const p3 = makePrincipal("waiter-3");
        const p4 = makePrincipal("waiter-4");
        const waitReq = defaultReq({ device: "dev-1", wait: 120 });

        // Fork each waiter and yield once so FIFO ticket assignment order is deterministic.
        const w0 = yield* allocator.createLease(p0, waitReq, undefined).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const w1 = yield* allocator.createLease(p1, waitReq, undefined).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const w2 = yield* allocator.createLease(p2, waitReq, undefined).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const w3 = yield* allocator.createLease(p3, waitReq, undefined).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        const w4 = yield* allocator.createLease(p4, waitReq, undefined).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(yield* allocator.queueLen).toBe(5);

        yield* Fiber.interrupt(w2);
        const w2Exit = yield* Fiber.await(w2);
        expect(Exit.isFailure(w2Exit)).toBe(true);
        expect(yield* allocator.queueLen).toBe(4);

        const servedOrder: Array<string> = [];

        yield* lifecycle.endLease(initial, "released", holder, false);
        yield* allocator.dispatchNow;
        const l0 = yield* Fiber.join(w0);
        servedOrder.push(l0.principal);
        expect((yield* store.active).map((r) => r.id)).toStrictEqual([l0.id]);
        expect(yield* allocator.queueLen).toBe(3);

        yield* lifecycle.endLease(l0, "released", p0, false);
        yield* allocator.dispatchNow;
        const l1 = yield* Fiber.join(w1);
        servedOrder.push(l1.principal);
        expect((yield* store.active).map((r) => r.id)).toStrictEqual([l1.id]);
        expect(yield* allocator.queueLen).toBe(2);

        yield* lifecycle.endLease(l1, "released", p1, false);
        yield* allocator.dispatchNow;
        const l3 = yield* Fiber.join(w3);
        servedOrder.push(l3.principal);
        expect((yield* store.active).map((r) => r.id)).toStrictEqual([l3.id]);
        expect(yield* allocator.queueLen).toBe(1);

        yield* lifecycle.endLease(l3, "released", p3, false);
        yield* allocator.dispatchNow;
        const l4 = yield* Fiber.join(w4);
        servedOrder.push(l4.principal);
        expect((yield* store.active).map((r) => r.id)).toStrictEqual([l4.id]);
        expect(yield* allocator.queueLen).toBe(0);

        yield* lifecycle.endLease(l4, "released", p4, false);
        yield* agent.stopResponder;

        expect(servedOrder).toStrictEqual(["waiter-0", "waiter-1", "waiter-3", "waiter-4"]);
        expect((yield* store.active).length).toBe(0);
        expect(yield* allocator.queueLen).toBe(0);
        expect(yield* registry.pendingReadyCount).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeChaosLayer())),
  );

  it.effect(
    "agent abrupt offline mid-lease preserves reconnect window, flushes offline lease_end, and rolls back mid-prepare",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const lifecycle = yield* LeaseLifecycle;
        const registry = yield* AgentRegistry;
        const store = yield* LeaseStore;
        const sql = yield* SqlClient.SqlClient;

        const agent = yield* connectAgent(["dev-1"], true);
        const alice = makePrincipal("alice");
        const activeLease = yield* allocator.createLease(
          alice,
          defaultReq({ device: "dev-1", minutes: 10 }),
          undefined,
        );

        // Abrupt disconnect marks device offline; new leases cannot allocate it.
        yield* registry.disconnect("agent-a", agent.connId);
        yield* agent.stopResponder;
        expect((yield* registry.getDevice("dev-1"))?.online).toBe(false);

        const blocked = yield* Effect.result(
          allocator.createLease(makePrincipal("bob"), defaultReq({ device: "dev-1" }), undefined),
        );
        expect(blocked._tag).toBe("Failure");
        if (blocked._tag === "Failure") {
          expect(blocked.failure._tag).toBe("FarmNoneFree");
        }

        // Expiring while offline ends the lease cleanly and queues lease_end for reconnect.
        yield* TestClock.adjust(Duration.minutes(11));
        expect(yield* lifecycle.expireLeases).toBe(1);
        const endedRow = yield* store.get(activeLease.id);
        expect(endedRow?.end_reason).toBe("expired");
        expect((yield* store.active).length).toBe(0);

        // Reconnect flushes the queued lease_end, then disconnect mid-prepare rolls back cleanly.
        const agent2 = yield* connectAgent(["dev-1"], false);
        const flushedEnd = yield* Queue.take(agent2.outbox);
        expect(flushedEnd.type).toBe("lease_end");
        if (flushedEnd.type === "lease_end") {
          expect(flushedEnd.lease_id).toBe(activeLease.id);
        }

        const midPrepare = yield* Effect.result(
          allocator.createLease(alice, defaultReq({ device: "dev-1" }), undefined),
        ).pipe(Effect.forkChild);
        const startMsg = yield* Queue.take(agent2.outbox);
        expect(startMsg.type).toBe("lease_start");

        yield* registry.disconnect("agent-a", agent2.connId);
        yield* TestClock.adjust(Duration.seconds(120));
        const prepareResult = yield* Fiber.join(midPrepare);
        expect(prepareResult._tag).toBe("Failure");
        if (prepareResult._tag === "Failure") {
          expect(prepareResult.failure._tag).toBe("FarmBadGateway");
          expect(prepareResult.failure.code).toBe("PREPARE_FAILED");
        }

        const activeCount = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM leases WHERE ended_at IS NULL
        `;
        expect(Number(activeCount[0]?.n)).toBe(0);
        expect(yield* registry.pendingReadyCount).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeChaosLayer())),
  );

  it.effect(
    "5-way concurrent handover release race and custom lease_id claim race allow exactly 1 winner",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const lifecycle = yield* LeaseLifecycle;
        const handovers = yield* HandoverTokens;
        const auth = yield* FarmAuth;
        const store = yield* LeaseStore;
        const sql = yield* SqlClient.SqlClient;

        const agent = yield* connectAgent(["dev-1", "dev-2", "dev-3", "dev-4", "dev-5"], true);
        const alice = makePrincipal("alice");
        const lease = yield* allocator.createLease(
          alice,
          defaultReq({ device: "dev-1" }),
          undefined,
        );

        const ho = yield* lifecycle.handover(alice, lease.id, 10, undefined);
        const hoPrincipal = yield* auth.principal("127.0.0.1", ho.token);
        expect(hoPrincipal.role).toBe("handover");
        expect(hoPrincipal.handoverLeaseId).toBe(lease.id);

        // 5 concurrent release attempts using the handover principal: exactly 1 transitions the lease.
        const releaseSlots = Array.from({ length: 5 }, (_, i) => i);
        const releaseOutcomes = yield* Effect.forEach(
          releaseSlots,
          () => lifecycle.endLease(lease, "released", hoPrincipal, false),
          { concurrency: "unbounded" },
        );
        expect(releaseOutcomes.filter(Boolean).length).toBe(1);
        expect(releaseOutcomes.filter((ok) => !ok).length).toBe(4);
        expect(yield* handovers.lookup(sha256Hex(ho.token))).toBeUndefined();

        const authAfterEnd = yield* Effect.result(auth.principal("127.0.0.1", ho.token));
        expect(authAfterEnd._tag).toBe("Failure");
        if (authAfterEnd._tag === "Failure") {
          expect(authAfterEnd.failure._tag).toBe("FarmUnauthorized");
        }

        const releaseAudits = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM audit WHERE lease_id = ${lease.id} AND action = 'lease.release'
        `;
        const affinityUses = yield* sql<{ readonly uses: number }>`
          SELECT uses FROM affinity WHERE principal = 'alice' AND device_id = 'dev-1'
        `;
        expect(Number(releaseAudits[0]?.n)).toBe(1);
        expect(Number(affinityUses[0]?.uses)).toBe(1);

        // 5-way concurrent claim race on the same custom lease_id: exactly 1 wins, 4 conflict.
        const claimers = Array.from({ length: 5 }, (_, i) => makePrincipal(`claimer-${i}`));
        const claimOutcomes = yield* Effect.forEach(
          claimers,
          (claimer) =>
            Effect.result(
              allocator.createLease(claimer, defaultReq({ lease_id: "shared-claim-1" }), undefined),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.ensuring(agent.stopResponder));

        const claimWins = claimOutcomes.filter(Result.isSuccess);
        const claimLosses = claimOutcomes.filter(Result.isFailure);
        expect(claimWins.length).toBe(1);
        expect(claimLosses.length).toBe(4);
        expect(claimWins[0]!.success.id).toBe("shared-claim-1");
        for (const loss of claimLosses) {
          expect(loss.failure._tag).toBe("FarmConflict");
          expect(loss.failure.code).toBe("LEASE_ID_IN_USE");
        }
        expect((yield* store.active).map((r) => r.id)).toStrictEqual(["shared-claim-1"]);
        expect(yield* allocator.lockAvailable).toBe(true);
      }).pipe(Effect.provide(makeChaosLayer())),
  );
});
