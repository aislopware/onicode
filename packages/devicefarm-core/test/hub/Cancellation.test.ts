import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import type { LeaseRequest } from "@onicode/devicefarm-contracts/views";
import { TailscaleWhoisCache } from "@onicode/tailscale/localApi";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { AgentRegistry } from "../../src/hub/AgentRegistry.ts";
import * as FarmDb from "../../src/hub/FarmDb.ts";
import * as Hub from "../../src/hub/Hub.ts";
import * as HubConfig from "../../src/hub/HubConfig.ts";
import { makeHubApp } from "../../src/hub/HubServer.ts";
import { LeaseAllocator } from "../../src/hub/LeaseAllocator.ts";
import { LeaseLifecycle } from "../../src/hub/LeaseLifecycle.ts";
import { LeaseStore } from "../../src/hub/LeaseStore.ts";
import type { Principal } from "../../src/hub/model.ts";
import { registerRequestPeer } from "../../src/hub/RequestPeer.ts";
import { StreamBroker } from "../../src/hub/StreamBroker.ts";
import type { WsConn } from "../../src/hub/WsConn.ts";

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

const alice: Principal = {
  name: "alice",
  kind: "user",
  tags: [],
  ip: "127.0.0.1",
  admin: false,
};

const bob: Principal = {
  name: "bob",
  kind: "user",
  tags: [],
  ip: "127.0.0.1",
  admin: false,
};

const testLayer = () => {
  const cfg: HubConfig.HubConfig["Service"] = {
    ...HubConfig.defaults("0.99.0-cancel"),
    db: ":memory:",
    agents: [{ id: "agent-a", tokenSha256: "a".repeat(64) }],
  };
  return Hub.coreLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(HubConfig.layerValue(cfg), FarmDb.layer(":memory:"), emptyWhois),
    ),
  );
};

const setupAgent = (deviceIds: ReadonlyArray<string>) =>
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
    return outbox;
  });

const yieldSteps = (n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* Effect.yieldNow;
    }
  });

describe("Hub cancellation safety (interrupt-at-every-yield)", () => {
  it.effect(
    "interrupting createAndPrepare at every yield step 0..16 leaks zero leases or waiters",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const registry = yield* AgentRegistry;
        const allocator = yield* LeaseAllocator;
        const store = yield* LeaseStore;
        const outbox = yield* setupAgent(["dev-1"]);

        for (let k = 0; k <= 16; k++) {
          const fiber = yield* allocator
            .createAndPrepare(alice, defaultReq({ device: "dev-1" }))
            .pipe(Effect.forkChild);
          yield* yieldSteps(k);
          yield* Fiber.interrupt(fiber);
          // Drain any queued outbox messages between iterations.
          while (Option.isSome(yield* Queue.poll(outbox))) {
            /* drained */
          }

          expect((yield* store.active).length).toBe(0);
          expect(yield* registry.pendingReadyCount).toBe(0);
          expect(yield* allocator.queueLen).toBe(0);
          expect(yield* allocator.lockAvailable).toBe(true);
        }

        // After all interruptions, a clean allocation still succeeds immediately.
        const lease = yield* allocator.allocate(alice, defaultReq({ device: "dev-1" }));
        expect(lease.device_id).toBe("dev-1");
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "interrupting a queued waiter at every yield step 0..14 leaves queue and leases clean",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const allocator = yield* LeaseAllocator;
        const store = yield* LeaseStore;
        yield* setupAgent(["dev-1"]);

        const held = yield* allocator.allocate(bob, defaultReq({ device: "dev-1" }));

        for (let k = 0; k <= 14; k++) {
          const fiber = yield* allocator
            .allocate(alice, defaultReq({ device: "dev-1", wait: 120 }))
            .pipe(Effect.forkChild);
          yield* yieldSteps(k);
          yield* Fiber.interrupt(fiber);

          expect(yield* allocator.queueLen).toBe(0);
          expect(yield* allocator.lockAvailable).toBe(true);
          const active = yield* store.active;
          expect(active.map((l) => l.id)).toEqual([held.id]);
        }
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("interrupting a waiter raced with dispatch abandons any delivered lease cleanly", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_EPOCH * 1000);
      const allocator = yield* LeaseAllocator;
      const lifecycle = yield* LeaseLifecycle;
      const store = yield* LeaseStore;
      yield* setupAgent(["dev-1"]);

      for (let k = 0; k <= 10; k++) {
        const held = yield* allocator.allocate(bob, defaultReq({ device: "dev-1" }));
        const waiterFiber = yield* allocator
          .allocate(alice, defaultReq({ device: "dev-1", wait: 120 }))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(yield* allocator.queueLen).toBe(1);

        // Release Bob's lease (wakes dispatcher) and interrupt Alice's waiter after k yields.
        const releaseFiber = yield* lifecycle
          .endLease(held, "released", bob, false)
          .pipe(Effect.forkChild);
        yield* yieldSteps(k);
        yield* Fiber.interrupt(waiterFiber);
        yield* Fiber.join(releaseFiber);
        const exit = yield* Fiber.await(waiterFiber);
        yield* allocator.dispatchNow;
        yield* Effect.yieldNow;

        if (exit._tag === "Success") {
          // Waiter finished before interrupt landed; release it so next loop iteration starts clean.
          yield* lifecycle.endLease(exit.value, "released", alice, false);
        }
        expect((yield* store.active).length).toBe(0);
        expect(yield* allocator.queueLen).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "interrupting StreamBroker.openStream at every yield step leaks zero pending streams",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_EPOCH * 1000);
        const broker = yield* StreamBroker;
        const outbox = yield* setupAgent(["dev-1"]);

        for (let k = 0; k <= 12; k++) {
          const fiber = yield* broker
            .openStream("dev-1", { kind: "screenshot" })
            .pipe(Effect.forkChild);
          yield* yieldSteps(k);
          yield* Fiber.interrupt(fiber);
          while (Option.isSome(yield* Queue.poll(outbox))) {
            /* drained */
          }
          expect(yield* broker.pendingCount).toBe(0);
        }

        // Also verify that delivering a late WsConn after cancellation closes the orphaned socket.
        let closedCode: number | undefined = undefined;
        const fakeConn = {
          close: (code = 1000) =>
            Effect.sync(() => {
              closedCode = code;
            }),
        } as unknown as WsConn;
        const delivered = yield* broker.deliverStream("stale-stream-id", "agent-a", fakeConn);
        expect(delivered).toBe(false);
        expect(closedCode).toBe(1008);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("interrupting HTTP POST /v1/leases mid-flight leaves hub healthy and clean", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_EPOCH * 1000);
      const app = yield* makeHubApp;
      const registry = yield* AgentRegistry;
      const allocator = yield* LeaseAllocator;
      const store = yield* LeaseStore;
      const outbox = yield* setupAgent(["dev-1"]);

      const makeReq = (method: string, path: string, body?: unknown) => {
        const webReq = new Request(`http://127.0.0.1:8780${path}`, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
        });
        const req = HttpServerRequest.fromWeb(webReq);
        registerRequestPeer(req, { ip: "127.0.0.1", port: 50000, viaProxy: false });
        return req;
      };

      for (let k = 0; k <= 10; k++) {
        const req = makeReq("POST", "/v1/leases", { device: "dev-1" });
        const fiber = yield* app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, req),
          Effect.scoped,
          Effect.forkChild,
        );
        yield* yieldSteps(k);
        yield* Fiber.interrupt(fiber);
        while (Option.isSome(yield* Queue.poll(outbox))) {
          /* drained */
        }
        expect((yield* store.active).length).toBe(0);
        expect(yield* registry.pendingReadyCount).toBe(0);
        expect(yield* allocator.lockAvailable).toBe(true);
      }

      const healthReq = makeReq("GET", "/healthz");
      const healthResp = yield* app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, healthReq),
        Effect.scoped,
      );
      expect(healthResp.status).toBe(200);
    }).pipe(Effect.provide(testLayer())),
  );
});
