// @effect-diagnostics nodeBuiltinImport:off - Test constructs a minimal valid base64 PNG header via NodeBuffer.
import * as NodeBuffer from "node:buffer";

import { assert, describe, it } from "@effect/vitest";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { type Json, type JsonObject, at, numberAt, stringAt } from "../cdp/json.ts";
import * as Behavior from "../core/Behavior.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as Logins from "../core/Logins.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import * as Page from "../page/Page.ts";
import * as Session from "../session/Session.ts";
import * as TabRegistry from "../session/TabRegistry.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import * as ActionService from "./ActionService.ts";
import { DEFAULT_NAVIGATION_WINDOW_MS } from "./perform.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 15 }));
const tickClock = (times: number, stepMs = 100) =>
  TestClock.adjust(Duration.millis(stepMs)).pipe(Effect.andThen(settle), Effect.repeat({ times }));

const makeFakePngBase64 = (width: number, height: number): string => {
  const bytes = new Uint8Array(24);
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  bytes[2] = 0x4e;
  bytes[3] = 0x47;
  bytes[4] = 0x0d;
  bytes[5] = 0x0a;
  bytes[6] = 0x1a;
  bytes[7] = 0x0a;
  bytes[11] = 13;
  bytes[12] = 0x49;
  bytes[13] = 0x48;
  bytes[14] = 0x44;
  bytes[15] = 0x52;
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return NodeBuffer.Buffer.from(bytes).toString("base64");
};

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

interface ActionFakeBehavior {
  url: string;
  title: string;
  checkedValue: boolean;
  toggleChangesChecked: boolean;
  probeRefusal?:
    | { readonly code: string; readonly by?: string; readonly detail?: string }
    | undefined;
  inputValue: string;
  boundingBox: Json;
  navStatus?: number | undefined;
  navRetryAfter?: string | undefined;
  blockKind?: string | undefined;
  emitDialogOnNavigate?: { readonly type: string; readonly message: string } | undefined;
}

const makeActionHarness = (overrides?: Partial<ActionFakeBehavior>) => {
  const memFs = makeMemoryFsLayer();
  const state: ActionFakeBehavior = {
    url: "https://app.example.test",
    title: "App",
    checkedValue: false,
    toggleChangesChecked: true,
    inputValue: "",
    boundingBox: [20, 40, 120, 32],
    ...overrides,
  };

  let fakeRef: FakeCdp.FakeCdp | undefined;
  let worlds = 0;
  const installedWorlds = new Set<string>();
  const insertedTexts: Array<string> = [];
  const keyEvents: Array<JsonObject> = [];

  const laneLayer = Layer.succeed(
    LaneRuntime.LaneRuntime,
    LaneRuntime.LaneRuntime.of({
      target: "isolated",
      lane: "agent",
      stealth: false,
      attached: () => false,
      beforeUnloadHandledByHost: false,
      isLaunched: () => true,
      endpointKey: () => "fake-actions",
      flatpakStagingDir: () => undefined,
      ensure: Effect.succeed({ launched: true, relaunched: false, attached: false }),
      listTargets: Effect.succeed([{ id: "tab-1", url: state.url, title: state.title, own: true }]),
      connect: (targetId) =>
        Effect.gen(function* () {
          const fake = yield* FakeCdp.make((request) => {
            const params = request.params;
            switch (request.method) {
              case "Page.getFrameTree":
                return Effect.succeed(
                  FakeCdp.reply({
                    frameTree: { frame: { id: "MAIN", loaderId: "L1", url: state.url } },
                  }),
                );
              case "Page.createIsolatedWorld": {
                worlds += 1;
                return Effect.succeed(FakeCdp.reply({ executionContextId: worlds }));
              }
              case "Page.navigate": {
                const nextUrl = stringAt(params, "url") ?? state.url;
                state.url = nextUrl;
                if (state.navStatus !== undefined) {
                  fakeRef?.emit("Network.responseReceived", {
                    requestId: "doc-1",
                    frameId: "MAIN",
                    type: "Document",
                    response: {
                      url: nextUrl,
                      status: state.navStatus,
                      statusText: state.navStatus === 429 ? "Too Many Requests" : "OK",
                      headers:
                        state.navRetryAfter === undefined
                          ? {}
                          : { "Retry-After": state.navRetryAfter },
                    },
                  });
                }
                if (state.emitDialogOnNavigate !== undefined) {
                  fakeRef?.emit("Page.javascriptDialogOpening", {
                    type: state.emitDialogOnNavigate.type,
                    message: state.emitDialogOnNavigate.message,
                    url: nextUrl,
                  });
                }
                return Effect.succeed(FakeCdp.reply({ frameId: "MAIN", loaderId: "L2" }));
              }
              case "Input.insertText": {
                const text = stringAt(params, "text") ?? "";
                insertedTexts.push(text);
                state.inputValue = text;
                return Effect.succeed(FakeCdp.reply());
              }
              case "Input.dispatchKeyEvent": {
                keyEvents.push(params);
                return Effect.succeed(FakeCdp.reply());
              }
              case "Input.dispatchMouseEvent": {
                if (stringAt(params, "type") === "mouseReleased" && state.toggleChangesChecked) {
                  state.checkedValue = !state.checkedValue;
                }
                return Effect.succeed(FakeCdp.reply());
              }
              case "Page.getLayoutMetrics":
                return Effect.succeed(
                  FakeCdp.reply({
                    cssContentSize: { width: 1280, height: 1400 },
                    cssVisualViewport: { clientWidth: 1280, clientHeight: 720, scale: 1 },
                  }),
                );
              case "Page.captureScreenshot": {
                const clip = at(params, "clip");
                const w = Math.max(
                  1,
                  Math.round((numberAt(clip, "width") ?? 1280) * (numberAt(clip, "scale") ?? 1)),
                );
                const h = Math.max(
                  1,
                  Math.round((numberAt(clip, "height") ?? 720) * (numberAt(clip, "scale") ?? 1)),
                );
                return Effect.succeed(FakeCdp.reply({ data: makeFakePngBase64(w, h) }));
              }
              case "Runtime.evaluate": {
                if (params.contextId !== undefined) {
                  return Effect.succeed(
                    FakeCdp.reply({ result: { objectId: `world-${String(params.contextId)}` } }),
                  );
                }
                const expr = stringAt(params, "expression") ?? "";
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
                const objectId = stringAt(params, "objectId") ?? "";
                const decl = stringAt(params, "functionDeclaration") ?? "";
                if (decl.includes(locatorBundle.source.slice(0, 64))) {
                  installedWorlds.add(objectId);
                  return Effect.succeed(FakeCdp.reply({ result: { type: "undefined" } }));
                }
                if (
                  decl.includes('globalThis[Symbol.for("oni.m")]') &&
                  !installedWorlds.has(objectId)
                ) {
                  return Effect.succeed(
                    FakeCdp.reply({ result: { value: LocatorBridge.MATCHER_MISSING_SENTINEL } }),
                  );
                }
                if (decl.includes("location.href") && decl.includes("document.title")) {
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: { value: { url: state.url, title: state.title, text: "" } },
                    }),
                  );
                }
                if (decl.includes("deepAll(d,sel)")) {
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: {
                        value: {
                          url: state.url,
                          title: state.title,
                          text: "Hello app",
                          readyState: "complete",
                          viewportWidth: 1280,
                          viewportHeight: 720,
                          scrollX: 0,
                          scrollY: 0,
                          scrollHeight: 1400,
                          elements: [],
                        },
                      },
                    }),
                  );
                }
                if (decl.includes("cloudflare") || decl.includes("just a moment")) {
                  return Effect.succeed(
                    FakeCdp.reply({ result: { value: state.blockKind ?? null } }),
                  );
                }
                if (decl.includes("window.scrollX")) {
                  return Effect.succeed(
                    FakeCdp.reply({ result: { value: [0, 100, 1280, 720, 1] } }),
                  );
                }
                if (decl.includes("MutationObserver")) {
                  return Effect.succeed(FakeCdp.reply({ result: { value: true } }));
                }
                if (decl.includes("document.readyState")) {
                  return Effect.succeed(FakeCdp.reply({ result: { value: "complete" } }));
                }
                if (decl.includes("m.readAll(")) {
                  return Effect.succeed(
                    FakeCdp.reply({ result: { value: { values: ["Save", "Cancel"] } } }),
                  );
                }
                if (decl.includes("m.observe(")) {
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: {
                        value: {
                          rev: "r1",
                          total: 1,
                          nodes: [
                            {
                              h: "h1",
                              role: "button",
                              name: "Save",
                              text: "Save",
                              disabled: false,
                              visible: true,
                              editable: false,
                              box: [20, 40, 120, 32],
                            },
                          ],
                        },
                      },
                    }),
                  );
                }
                if (decl.includes("m.probe(")) {
                  if (state.probeRefusal !== undefined) {
                    return Effect.succeed(
                      FakeCdp.reply({
                        result: {
                          value: {
                            refusal: state.probeRefusal.code,
                            ...(state.probeRefusal.by === undefined
                              ? {}
                              : { by: state.probeRefusal.by }),
                            ...(state.probeRefusal.detail === undefined
                              ? {}
                              : { detail: state.probeRefusal.detail }),
                          },
                        },
                      }),
                    );
                  }
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: { value: { ok: true, x: 80, y: 56, box: [20, 40, 120, 32] } },
                    }),
                  );
                }
                if (decl.includes("m.read(")) {
                  if (decl.includes('"checked"')) {
                    return Effect.succeed(
                      FakeCdp.reply({ result: { value: { value: state.checkedValue } } }),
                    );
                  }
                  if (decl.includes('"inputValue"')) {
                    return Effect.succeed(
                      FakeCdp.reply({ result: { value: { value: state.inputValue } } }),
                    );
                  }
                  if (decl.includes('"boundingBox"')) {
                    return Effect.succeed(
                      FakeCdp.reply({ result: { value: { value: state.boundingBox } } }),
                    );
                  }
                  return Effect.succeed(FakeCdp.reply({ result: { value: { value: "Save" } } }));
                }
                if (decl.includes("m.target(")) {
                  return Effect.succeed(FakeCdp.reply({ result: { objectId: "el-focus-1" } }));
                }
                if (decl.includes("m.selectOption(")) {
                  return Effect.succeed(FakeCdp.reply({ result: { value: { value: ["opt-a"] } } }));
                }
                return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
              }
              default:
                return Effect.succeed(FakeCdp.reply());
            }
          });
          fakeRef = fake;
          const client = yield* CdpClient.make(fake.transport);
          return { targetId, client, session: CdpSession.root(client) };
        }),
      openTarget: () => Effect.succeed({ id: "tab-2", url: "about:blank", title: "", own: true }),
      closeTarget: () => Effect.succeed(true),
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
      home: "/tmp/obu-actions-test",
      sessionName: "actions-session",
      target: "isolated",
      noActivate: true,
    },
    {},
  );
  const pathsLayer = Layer.succeed(
    ObuPaths.ObuPaths,
    ObuPaths.pathsUnder("/tmp/obu-actions-test", "actions-session"),
  );
  const behaviorLayer = Layer.succeed(
    Behavior.Behavior,
    Behavior.Behavior.of({ profile: Behavior.generateProfile(5n) }),
  );
  const base = Layer.mergeAll(
    Rng.layerSeeded(5n),
    behaviorLayer,
    memFs.layer,
    configLayer,
    pathsLayer,
    LaunchFacts.layer,
    LocatorBridge.layer,
    laneLayer,
  );
  const withLogins = Logins.layer.pipe(Layer.provideMerge(base));
  const withInput = InputDispatcher.layer.pipe(Layer.provideMerge(withLogins));
  const withPage = Page.layer.pipe(Layer.provideMerge(withInput));
  const withTabs = TabRegistry.layer.pipe(Layer.provideMerge(withPage));
  const withSession = Session.layer.pipe(Layer.provideMerge(withTabs));
  const fullLayer = ActionService.layer.pipe(Layer.provideMerge(withSession));

  return {
    layer: fullLayer,
    state,
    files: memFs.files,
    insertedTexts,
    keyEvents,
    fake: () => fakeRef,
  };
};

describe("ActionService", () => {
  it.effect(
    "runs observe, read, dialogPolicy, perform click/fill, and refusal/NOT_TOGGLED semantics",
    () => {
      const env = makeActionHarness();
      return Effect.gen(function* () {
        const actions = yield* ActionService.ActionService;

        const obs = yield* actions.observe({
          expr: { steps: [{ k: "role", role: "button", name: { s: "Save" } }] },
          waitMs: 5_000,
        });
        assert.isFalse("unchanged" in obs);
        if (!("unchanged" in obs)) {
          assert.strictEqual(obs.total, 1);
          assert.strictEqual(obs.nodes[0]?.h, "h1");
        }

        const readRes = yield* actions.read({ h: "h1", what: "textContent" });
        assert.strictEqual(readRes.value, "Save");

        const readAllRes = yield* actions.readAll({
          expr: { steps: [{ k: "role", role: "button" }] },
          what: "textContent",
        });
        assert.deepStrictEqual(readAllRes.values, ["Save", "Cancel"]);

        const meta = yield* actions.tabMeta({});
        assert.strictEqual(meta.id, "tab-1");
        assert.strictEqual(meta.url, "https://app.example.test");
        assert.strictEqual(meta.title, "App");

        yield* actions.dialogPolicy({ mode: "accept", promptText: "ok" });

        // Perform click with default watchNavigationMs=0 completes without waiting on TestClock.
        const clickRes = yield* actions.perform({ h: "h1", action: { type: "click" } });
        assert.strictEqual(clickRes.navigated, undefined);

        // Explicit watchNavigationMs observes post-click navigation and reports navigated: true.
        const navClickFiber = yield* Effect.forkChild(
          actions.perform({
            h: "h1",
            action: { type: "click" },
            watchNavigationMs: DEFAULT_NAVIGATION_WINDOW_MS,
          }),
        );
        yield* settle;
        env.fake()?.emit("Page.frameNavigated", {
          frame: { id: "MAIN", url: "https://app.example.test/next" },
        });
        yield* settle;
        const navClickRes = yield* Fiber.join(navClickFiber);
        assert.strictEqual(navClickRes.navigated, true);

        // Perform fill focuses, selects all, inserts text, and returns readback.
        const fillRes = yield* actions.perform({
          h: "h1",
          action: { type: "fill", value: "hello world" },
        });
        assert.strictEqual(fillRes.readback, "hello world");
        assert.deepStrictEqual(env.insertedTexts, ["hello world"]);

        // Probe refusal preserves COVERED, by, and dispatched="no".
        env.state.probeRefusal = { code: "COVERED", by: "div.overlay", detail: "obscured" };
        const refusal = yield* Effect.flip(actions.perform({ h: "h1", action: { type: "click" } }));
        assert.strictEqual(refusal.code, "COVERED");
        assert.strictEqual(refusal.by, "div.overlay");
        assert.strictEqual(refusal.dispatched, "no");
        env.state.probeRefusal = undefined;

        // Check when checkbox refuses to toggle yields NOT_TOGGLED with dispatched="unknown".
        env.state.checkedValue = false;
        env.state.toggleChangesChecked = false;
        const notToggled = yield* Effect.flip(
          actions.perform({ h: "h1", action: { type: "check" } }),
        );
        assert.strictEqual(notToggled.code, "NOT_TOGGLED");
        assert.strictEqual(notToggled.dispatched, "unknown");

        env.fake()?.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(env.layer));
    },
  );

  it.effect(
    "handles navigate (status/blocked/dialog/429), keyboard modifiers, and screenshot",
    () => {
      const env = makeActionHarness({
        navStatus: 200,
        blockKind: "cloudflare",
        emitDialogOnNavigate: { type: "alert", message: "Welcome" },
      });
      return Effect.gen(function* () {
        const actions = yield* ActionService.ActionService;

        const navFiber = yield* Effect.forkChild(
          actions.navigate({ kind: "goto", url: "https://target.example.test/page" }),
        );
        yield* tickClock(15, 50);
        const navRes = yield* Fiber.join(navFiber);
        assert.strictEqual(navRes.url, "https://target.example.test/page");
        assert.strictEqual(navRes.status, 200);
        assert.strictEqual(navRes.blocked, "cloudflare");
        assert.deepStrictEqual(navRes.dialog, { type: "alert", message: "Welcome" });

        // HTTP 429 fails with NAVIGATION_FAILED + status + retryAfterMs.
        env.state.navStatus = 429;
        env.state.navRetryAfter = "45";
        env.state.blockKind = undefined;
        env.state.emitDialogOnNavigate = undefined;
        const rateFiber = yield* Effect.forkChild(
          Effect.flip(
            actions.navigate({ kind: "goto", url: "https://target.example.test/limited" }),
          ),
        );
        yield* tickClock(15, 50);
        const rateErr = yield* Fiber.join(rateFiber);
        assert.strictEqual(rateErr.code, "NAVIGATION_FAILED");
        assert.strictEqual(rateErr.status, 429);
        assert.strictEqual(rateErr.retryAfterMs, 45_000);

        // Keyboard down/up updates held modifiers on the tab.
        yield* actions.keyboard({ op: "down", key: "Shift" });
        yield* actions.keyboard({ op: "down", key: "a" });
        yield* actions.keyboard({ op: "up", key: "a" });
        yield* actions.keyboard({ op: "up", key: "Shift" });
        const aDown = env.keyEvents.find((event) => event.key === "a" && event.type === "keyDown");
        assert.strictEqual(aDown?.modifiers, 8);

        // Screenshot captures element clip and refuses empty element boxes with OUTSIDE_VIEWPORT.
        const shot = yield* actions.screenshot({
          h: "h1",
          path: "/tmp/el-shot.png",
          format: "png",
        });
        assert.strictEqual(shot.path, "/tmp/el-shot.png");
        assert.strictEqual(shot.width, 120);
        assert.strictEqual(shot.height, 32);
        assert.isTrue(env.files.has("/tmp/el-shot.png"));

        env.state.boundingBox = [0, 0, 0, 0];
        const emptyBoxErr = yield* Effect.flip(
          actions.screenshot({ h: "h1", path: "/tmp/empty.png", format: "png" }),
        );
        assert.strictEqual(emptyBoxErr.code, "OUTSIDE_VIEWPORT");
        assert.strictEqual(emptyBoxErr.dispatched, "no");

        env.fake()?.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(env.layer));
    },
  );

  it.effect("fails waitForDownload immediately when the tab closes instead of timing out", () => {
    const env = makeActionHarness();
    return Effect.gen(function* () {
      const actions = yield* ActionService.ActionService;
      // Ensure tab is attached before waiting for download.
      yield* actions.tabMeta({});

      const waitFiber = yield* Effect.forkChild(
        Effect.flip(actions.waitForDownload({ timeoutMs: 30_000 })),
      );
      yield* settle;
      env.fake()?.close();
      yield* settle;

      const err = yield* Fiber.join(waitFiber);
      assert.strictEqual(err.code, "BROWSER_CLOSED");
    }).pipe(Effect.scoped, Effect.provide(env.layer));
  });
});
