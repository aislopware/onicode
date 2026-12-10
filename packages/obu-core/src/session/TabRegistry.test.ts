import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { stringAt } from "../cdp/json.ts";
import * as Behavior from "../core/Behavior.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import * as Page from "../page/Page.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import * as TabRegistry from "./TabRegistry.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 25 }));

const makeMemoryFsLayer = () => {
  const files = new Map<string, Uint8Array>();
  const service = SecureFs.SecureFs.of({
    createDirAll: () => Effect.void,
    writeFile: (path, data) =>
      Effect.sync(() => {
        files.set(
          path,
          typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data),
        );
      }),
    createExclusive: () => Effect.void,
    readFileNoFollow: (path) =>
      Effect.suspend(() => {
        const hit = files.get(path);
        return hit === undefined
          ? Effect.fail(
              new SecureFs.SecureFsError({
                operation: "read",
                path,
                code: "ENOENT",
                detail: "not found",
              }),
            )
          : Effect.succeed(hit);
      }),
    lstat: () => Effect.undefined,
    stat: () => Effect.undefined,
    readDir: () => Effect.succeed([]),
    remove: (path) =>
      Effect.sync(() => {
        files.delete(path);
      }),
    rename: () => Effect.void,
    realPath: (path) => Effect.succeed(path),
    validateDirAncestors: () => Effect.void,
  });
  return { files, layer: Layer.succeed(SecureFs.SecureFs, service) };
};

const makeFakePageTransport = (url: string) =>
  Effect.gen(function* () {
    let worlds = 0;
    const fake = yield* FakeCdp.make((request) => {
      switch (request.method) {
        case "Page.getFrameTree":
          return Effect.succeed(
            FakeCdp.reply({ frameTree: { frame: { id: "F1", loaderId: "L1", url } } }),
          );
        case "Page.createIsolatedWorld": {
          worlds += 1;
          return Effect.succeed(FakeCdp.reply({ executionContextId: worlds }));
        }
        case "Runtime.evaluate": {
          if (request.params.contextId !== undefined) {
            return Effect.succeed(
              FakeCdp.reply({ result: { objectId: `world-${String(request.params.contextId)}` } }),
            );
          }
          const expr = stringAt(request.params, "expression") ?? "";
          if (expr === "document.readyState") {
            return Effect.succeed(FakeCdp.reply({ result: { value: "complete" } }));
          }
          if (expr.includes("navigator.userAgent")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: { value: { ua: "Mozilla/5.0 Chrome/131.0.0.0", webdriver: false } },
              }),
            );
          }
          return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
        }
        case "Runtime.callFunctionOn": {
          const decl = stringAt(request.params, "functionDeclaration") ?? "";
          if (decl.includes("location.href") && decl.includes("document.title")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: { value: { url, title: "Tab", text: "" } },
              }),
            );
          }
          if (decl.includes("deepAll(d,sel)")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: {
                  value: {
                    url,
                    title: "Tab",
                    text: "content",
                    readyState: "complete",
                    viewportWidth: 1280,
                    viewportHeight: 720,
                    scrollX: 0,
                    scrollY: 0,
                    scrollHeight: 720,
                    elements: [],
                  },
                },
              }),
            );
          }
          return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
        }
        default:
          return Effect.succeed(FakeCdp.reply());
      }
    });
    const client = yield* CdpClient.make(fake.transport);
    return { fake, client, session: CdpSession.root(client) };
  });

const makeRegistryTestEnv = (options?: {
  readonly initialTargets?: ReadonlyArray<LaneRuntime.LaneTarget>;
  readonly launched?: boolean;
}) => {
  const memFs = makeMemoryFsLayer();
  let targets: Array<LaneRuntime.LaneTarget> = [
    ...(options?.initialTargets ?? [
      { id: "tab-initial", url: "https://start.example.test", title: "Start", own: false },
    ]),
  ];
  let seq = 0;
  let launched = options?.launched ?? true;
  const closedIds: Array<string> = [];

  const laneLayer = Layer.succeed(
    LaneRuntime.LaneRuntime,
    LaneRuntime.LaneRuntime.of({
      target: "panel",
      lane: "real",
      stealth: false,
      attached: () => true,
      beforeUnloadHandledByHost: true,
      isLaunched: () => launched,
      endpointKey: () => "panel",
      flatpakStagingDir: () => undefined,
      ensure: Effect.sync(() => {
        launched = true;
        return { launched: true, relaunched: false, attached: true };
      }),
      listTargets: Effect.sync(() => [...targets]),
      connect: (targetId) =>
        Effect.gen(function* () {
          const match = targets.find((candidate) => candidate.id === targetId);
          if (match === undefined) {
            return yield* new ObuWorkerError({
              code: "TAB_NOT_FOUND",
              message: `no tab ${targetId}`,
              dispatched: "no",
            });
          }
          const { client, session } = yield* makeFakePageTransport(match.url);
          return { targetId, client, session };
        }),
      openTarget: (url) =>
        Effect.sync(() => {
          seq += 1;
          const target: LaneRuntime.LaneTarget = {
            id: `own-${seq}`,
            url,
            title: "",
            own: true,
          };
          targets.push(target);
          return target;
        }),
      closeTarget: (targetId) =>
        Effect.sync(() => {
          closedIds.push(targetId);
          const before = targets.length;
          targets = targets.filter((candidate) => candidate.id !== targetId);
          return targets.length < before;
        }),
      pageHooks: () => ({}),
      tick: () => Effect.succeed({ resetTabs: false, snapshotLogins: false }),
      shutdown: Effect.void,
      cdpStats: () => ({ lagged: 0, shrunk: 0 }),
    }),
  );

  const configLayer = WorkerConfig.layer(
    {
      protocol: 2,
      buildHash: "test-hash",
      home: "/tmp/obu-tabs-test",
      sessionName: "tabs-session",
      target: "panel",
      noActivate: true,
    },
    {},
  );
  const pathsLayer = Layer.succeed(
    ObuPaths.ObuPaths,
    ObuPaths.pathsUnder("/tmp/obu-tabs-test", "tabs-session"),
  );
  const behaviorLayer = Layer.succeed(
    Behavior.Behavior,
    Behavior.Behavior.of({ profile: Behavior.generateProfile(11n) }),
  );
  const base = Layer.mergeAll(
    Rng.layerSeeded(11n),
    behaviorLayer,
    memFs.layer,
    configLayer,
    pathsLayer,
    LaunchFacts.layer,
    LocatorBridge.layer,
    laneLayer,
  );
  const inputLayer = InputDispatcher.layer.pipe(Layer.provideMerge(base));
  const pageLayer = Page.layer.pipe(Layer.provideMerge(inputLayer));
  const fullLayer = TabRegistry.layer.pipe(Layer.provideMerge(pageLayer));

  return {
    layer: fullLayer,
    files: memFs.files,
    closedIds,
    getTargets: () => [...targets],
  };
};

describe("TabRegistry", () => {
  it.effect("tracks active/lead tabs across open and close and enforces the 16 own-tab cap", () => {
    const env = makeRegistryTestEnv();
    return Effect.gen(function* () {
      const registry = yield* TabRegistry.TabRegistry;

      const initial = yield* registry.listTabs;
      assert.strictEqual(initial.length, 1);
      assert.strictEqual(initial[0]?.id, "tab-initial");
      assert.strictEqual(initial[0]?.active, true);
      assert.strictEqual(registry.activeTabId(), "tab-initial");
      assert.strictEqual(registry.leadTabId(), "tab-initial");

      // Opening own tabs preserves active and lead tabs.
      const openedIds: Array<string> = [];
      for (let i = 0; i < TabRegistry.OWN_TAB_CAP; i += 1) {
        const opened = yield* registry.openTab();
        openedIds.push(opened.id);
      }
      assert.strictEqual(openedIds.length, 16);
      assert.strictEqual(registry.activeTabId(), "tab-initial");
      assert.strictEqual(registry.leadTabId(), "tab-initial");

      // 17th own tab hits the cap with BAD_ARGUMENT dispatched="no".
      const overCap = yield* Effect.flip(registry.openTab());
      assert.strictEqual(overCap.code, "BAD_ARGUMENT");
      assert.strictEqual(overCap.dispatched, "no");

      // Closing one own tab frees a slot so another can open.
      yield* registry.closeTab(openedIds[0]!);
      const reopened = yield* registry.openTab();
      assert.isTrue(reopened.id.startsWith("own-"));

      // Closing active tab advances active and lead to the first remaining tab.
      yield* registry.closeTab("tab-initial");
      assert.strictEqual(registry.activeTabId(), openedIds[1]);
      assert.strictEqual(registry.leadTabId(), openedIds[1]);
    }).pipe(Effect.scoped, Effect.provide(env.layer));
  });

  it.effect(
    "serializes per-tab lock and reports dispatched='no' when cancelled while waiting",
    () => {
      const env = makeRegistryTestEnv();
      return Effect.gen(function* () {
        const registry = yield* TabRegistry.TabRegistry;
        const tab = yield* registry.resolve();

        const gate = yield* Deferred.make<void>();
        const order: Array<string> = [];

        const first = yield* Effect.forkChild(
          tab.withLock(
            Effect.gen(function* () {
              order.push("first-start");
              yield* Deferred.await(gate);
              order.push("first-end");
            }),
          ),
        );
        yield* settle;
        assert.deepStrictEqual(order, ["first-start"]);

        // A waiter cancelled via Deferred while waiting on Semaphore(1) gets dispatched="no".
        const cancelSignal = yield* Deferred.make<void>();
        let cancelledRan = false;
        const cancelledWaiter = yield* Effect.forkChild(
          Effect.flip(
            tab.withLockOrCancel(
              Effect.sync(() => {
                cancelledRan = true;
                return "unreachable";
              }),
              cancelSignal,
            ),
          ),
        );

        // A normal queued waiter waits for the first operation to finish.
        const second = yield* Effect.forkChild(
          tab.withLock(
            Effect.sync(() => {
              order.push("second");
            }),
          ),
        );
        yield* settle;

        yield* Deferred.succeed(cancelSignal, undefined);
        const cancelErr = yield* Fiber.join(cancelledWaiter);
        assert.strictEqual(cancelErr._tag, "ObuWorkerError");
        if (cancelErr._tag === "ObuWorkerError") {
          assert.strictEqual(cancelErr.code, "CANCELLED");
          assert.strictEqual(cancelErr.dispatched, "no");
        }
        assert.isFalse(cancelledRan);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.deepStrictEqual(order, ["first-start", "first-end", "second"]);
      }).pipe(Effect.scoped, Effect.provide(env.layer));
    },
  );

  it.effect("closeOwnTabs closes only session-owned tabs and forgets record when requested", () => {
    const env = makeRegistryTestEnv();
    return Effect.gen(function* () {
      const registry = yield* TabRegistry.TabRegistry;
      const tabA = yield* registry.openTab();
      const tabB = yield* registry.openTab();

      const outcome = yield* registry.closeOwnTabs(true);
      assert.strictEqual(outcome.closed, 2);
      assert.deepStrictEqual(outcome.kept, []);
      assert.include(env.closedIds, tabA.id);
      assert.include(env.closedIds, tabB.id);
      assert.notInclude(env.closedIds, "tab-initial");

      const remaining = env.getTargets();
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0]?.id, "tab-initial");
    }).pipe(Effect.scoped, Effect.provide(env.layer));
  });
});
