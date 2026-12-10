// @effect-diagnostics nodeBuiltinImport:off - Test builds a minimal base64 PNG header via NodeBuffer.
import * as NodeBuffer from "node:buffer";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Alerts from "../browser/alerts.ts";
import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { type Json, at, numberAt, stringAt } from "../cdp/json.ts";
import * as Artifacts from "../core/Artifacts.ts";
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
import { EVALUATE_RESULT_CAP } from "../rpc/schemas.ts";
import * as Session from "../session/Session.ts";
import * as TabRegistry from "../session/TabRegistry.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import * as FakeJar from "../testing/FakeJar.ts";
import { HANDOFF_PASSTHROUGH_NOTE } from "./extract.ts";
import * as ObuTools from "./ObuTools.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 15 }));
const tickClock = (times: number, stepMs = 50) =>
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

const makeToolsHarness = () => {
  const memFs = makeMemoryFsLayer();
  const jar = FakeJar.make({
    origin: "https://example.test",
    now: () => 1_700_000_000,
  });
  const localStorage = new Map<string, string>();
  const sessionStorage = new Map<string, string>();
  let fakeRef: FakeCdp.FakeCdp | undefined;
  let worlds = 0;
  let redditHandoff = false;
  let evalNextResult: unknown = { answer: 42 };
  const cdpMethodsSeen: Array<string> = [];

  const laneLayer = Layer.succeed(
    LaneRuntime.LaneRuntime,
    LaneRuntime.LaneRuntime.of({
      target: "isolated",
      lane: "agent",
      stealth: false,
      attached: () => false,
      beforeUnloadHandledByHost: false,
      isLaunched: () => true,
      endpointKey: () => "tools-test",
      flatpakStagingDir: () => undefined,
      ensure: Effect.succeed({ launched: true, relaunched: false, attached: false }),
      listTargets: Effect.succeed([
        {
          id: "tab-1",
          url: "https://example.test/r/rust/comments/abc",
          title: "Thread",
          own: true,
        },
      ]),
      connect: (targetId) =>
        Effect.gen(function* () {
          const fake = yield* FakeCdp.make((request) => {
            cdpMethodsSeen.push(request.method);
            const params = request.params;
            switch (request.method) {
              case "Page.getFrameTree":
                return Effect.succeed(
                  FakeCdp.reply({
                    frameTree: {
                      frame: {
                        id: "MAIN",
                        loaderId: "L1",
                        url: "https://example.test/r/rust/comments/abc",
                      },
                    },
                  }),
                );
              case "Page.createIsolatedWorld": {
                worlds += 1;
                return Effect.succeed(FakeCdp.reply({ executionContextId: worlds }));
              }
              case "Storage.getCookies":
              case "Network.getCookies":
              case "Network.setCookie":
              case "Network.deleteCookies":
                return jar.handler(request);
              case "Page.getLayoutMetrics":
                return Effect.succeed(
                  FakeCdp.reply({
                    cssContentSize: { width: 800, height: 600 },
                    cssVisualViewport: { clientWidth: 800, clientHeight: 600, scale: 1 },
                  }),
                );
              case "Page.captureScreenshot": {
                const clip = at(params, "clip");
                const w = Math.max(
                  1,
                  Math.round((numberAt(clip, "width") ?? 800) * (numberAt(clip, "scale") ?? 1)),
                );
                const h = Math.max(
                  1,
                  Math.round((numberAt(clip, "height") ?? 600) * (numberAt(clip, "scale") ?? 1)),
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
                // Main-world ObuEvaluate calls land here.
                if (evalNextResult === undefined) {
                  return Effect.succeed(FakeCdp.reply({ result: { type: "undefined" } }));
                }
                return Effect.succeed(
                  FakeCdp.reply({ result: { type: "object", value: evalNextResult as Json } }),
                );
              }
              case "Runtime.callFunctionOn": {
                const decl = stringAt(params, "functionDeclaration") ?? "";
                if (
                  decl.includes("window.localStorage") ||
                  decl.includes("window.sessionStorage")
                ) {
                  const store = decl.includes("window.localStorage")
                    ? localStorage
                    : sessionStorage;
                  if (decl.includes(".setItem(")) {
                    const km = /const k=("[^"]*")/.exec(decl);
                    const vm = /const v=("[^"]*")/.exec(decl);
                    if (km?.[1] !== undefined && vm?.[1] !== undefined) {
                      store.set(JSON.parse(km[1]) as string, JSON.parse(vm[1]) as string);
                    }
                    return Effect.succeed(FakeCdp.reply({ result: { value: true } }));
                  }
                  if (decl.includes(".removeItem(")) {
                    const km = /const k=("[^"]*")/.exec(decl);
                    if (km?.[1] !== undefined) store.delete(JSON.parse(km[1]) as string);
                    return Effect.succeed(FakeCdp.reply({ result: { value: true } }));
                  }
                  if (decl.includes(".clear()")) {
                    store.clear();
                    return Effect.succeed(FakeCdp.reply({ result: { value: true } }));
                  }
                  const record: Record<string, string> = {};
                  for (const k of [...store.keys()].sort()) {
                    record[k] = store.get(k) ?? "";
                  }
                  return Effect.succeed(FakeCdp.reply({ result: { value: record } }));
                }
                if (decl.includes("SHREDDIT-AD-POST")) {
                  if (redditHandoff && decl.includes("if (true && isCp)")) {
                    return Effect.succeed(
                      FakeCdp.reply({
                        result: {
                          value: JSON.stringify({
                            container: "reddit-post-page",
                            handoff: true,
                            url: "https://www.reddit.com/r/rust/comments/abc",
                          }),
                        },
                      }),
                    );
                  }
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: {
                        value: JSON.stringify({
                          container: "reddit-comments",
                          count: 1,
                          items: [{ author: "u/alice", text: "DOM comment view" }],
                        }),
                      },
                    }),
                  );
                }
                if (decl.includes("[window.innerWidth,window.innerHeight]")) {
                  return Effect.succeed(FakeCdp.reply({ result: { value: [640, 480] } }));
                }
                if (decl.includes("obu-marks-")) {
                  return Effect.succeed(FakeCdp.reply({ result: { value: true } }));
                }
                if (decl.includes("deepAll(d,sel)")) {
                  return Effect.succeed(
                    FakeCdp.reply({
                      result: {
                        value: {
                          url: "https://example.test/r/rust/comments/abc",
                          title: "Thread",
                          text: "Hello thread body",
                          readyState: "complete",
                          viewportWidth: 800,
                          viewportHeight: 600,
                          scrollX: 0,
                          scrollY: 0,
                          scrollHeight: 600,
                          elements: [
                            {
                              sig: "sig-pw",
                              role: "textbox",
                              name: "Password",
                              inputType: "password",
                              value: "top-secret",
                              box: { x: 10, y: 20, width: 200, height: 30 },
                            },
                          ],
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
      home: "/tmp/obu-tools-test",
      sessionName: "tools-session",
      target: "isolated",
      noActivate: true,
    },
    {},
  );
  const pathsLayer = Layer.succeed(
    ObuPaths.ObuPaths,
    ObuPaths.pathsUnder("/tmp/obu-tools-test", "tools-session"),
  );
  const behaviorLayer = Layer.succeed(
    Behavior.Behavior,
    Behavior.Behavior.of({ profile: Behavior.generateProfile(9n) }),
  );
  const base = Layer.mergeAll(
    Rng.layerSeeded(9n),
    behaviorLayer,
    memFs.layer,
    configLayer,
    pathsLayer,
    LaunchFacts.layer,
    LocatorBridge.layer,
    laneLayer,
  );
  const l1Ext = Layer.mergeAll(Artifacts.layer, Logins.layer, Alerts.layer).pipe(
    Layer.provideMerge(base),
  );
  const withInput = InputDispatcher.layer.pipe(Layer.provideMerge(l1Ext));
  const withPage = Page.layer.pipe(Layer.provideMerge(withInput));
  const withTabs = TabRegistry.layer.pipe(Layer.provideMerge(withPage));
  const withSession = Session.layer.pipe(Layer.provideMerge(withTabs));
  const fullLayer = ObuTools.layer.pipe(Layer.provideMerge(withSession));

  return {
    layer: fullLayer,
    files: memFs.files,
    cdpMethodsSeen,
    setEvalResult: (value: unknown) => {
      evalNextResult = value;
    },
    setRedditHandoff: (enabled: boolean) => {
      redditHandoff = enabled;
    },
    fake: () => fakeRef,
  };
};

describe("ObuTools", () => {
  it.effect(
    "ObuEvaluate returns clean { value, notes } and enforces the 1 MiB RESULT_TOO_LARGE cap",
    () => {
      const env = makeToolsHarness();
      return Effect.gen(function* () {
        const tools = yield* ObuTools.ObuTools;
        const alerts = yield* Alerts.Alerts;
        yield* alerts.setRbNote("unused-on-agent");

        env.setEvalResult({ ok: true, items: [1, 2, 3] });
        const res = yield* tools.evaluate({ js: "({ ok: true, items: [1, 2, 3] })" });
        assert.deepStrictEqual(res.value, { ok: true, items: [1, 2, 3] });
        assert.isArray(res.notes);
        // Clean { value, notes } contract: never wrapped as { data, note }.
        assert.isFalse("data" in (res.value as Record<string, unknown>));

        env.setEvalResult("x".repeat(EVALUATE_RESULT_CAP + 512));
        const tooLarge = yield* Effect.flip(tools.evaluate({ js: "'x'.repeat(2e6)" }));
        assert.strictEqual(tooLarge.code, "RESULT_TOO_LARGE");
        assert.strictEqual(tooLarge.dispatched, "unknown");

        const emptyErr = yield* Effect.flip(tools.evaluate({ js: "   " }));
        assert.strictEqual(emptyErr.code, "BAD_ARGUMENT");
        assert.strictEqual(emptyErr.dispatched, "no");

        env.fake()?.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(env.layer));
    },
  );

  it.effect("ObuState manages cookies, localStorage, sessionStorage, and block rules", () => {
    const env = makeToolsHarness();
    return Effect.gen(function* () {
      const tools = yield* ObuTools.ObuTools;

      const setCookie = yield* tools.state({
        op: { op: "set-cookie", name: "sid", value: "abc123", domain: "example.test" },
      });
      assert.include(setCookie.text, "cookie set: sid=abc123");

      const readCookies = yield* tools.state({ op: { op: "cookies", domain: "example.test" } });
      assert.include(readCookies.text, "sid=abc123");
      assert.isArray(readCookies.data);
      assert.isArray(readCookies.notes);

      const delCookie = yield* tools.state({
        op: { op: "del-cookie", name: "sid", domain: "example.test" },
      });
      assert.include(delCookie.text, "cookie deleted: sid");

      const setLs = yield* tools.state({ op: { op: "set-ls", name: "theme", value: "dark" } });
      assert.include(setLs.text, "localStorage set: theme=dark");
      const getLs = yield* tools.state({ op: { op: "ls" } });
      assert.strictEqual(getLs.text, "theme=dark");
      assert.deepStrictEqual(getLs.data, { theme: "dark" });
      yield* tools.state({ op: { op: "rm-ls", name: "theme" } });
      const emptyLs = yield* tools.state({ op: { op: "ls" } });
      assert.include(emptyLs.text, "empty localStorage");

      yield* tools.state({ op: { op: "set-ss", name: "step", value: "2" } });
      const getSs = yield* tools.state({ op: { op: "ss" } });
      assert.strictEqual(getSs.text, "step=2");
      yield* tools.state({ op: { op: "clear-ss" } });
      const emptySs = yield* tools.state({ op: { op: "ss" } });
      assert.include(emptySs.text, "empty sessionStorage");

      const blockWrite = yield* tools.state({
        op: { op: "block", classes: "images,trackers", clear: true },
      });
      assert.include(blockWrite.text, "blocking: images, trackers");
      const blockClear = yield* tools.state({ op: { op: "block", clear: true } });
      assert.include(blockClear.text, "blocking: none");

      const badBlock = yield* Effect.flip(tools.state({ op: { op: "block", classes: "bogus" } }));
      assert.strictEqual(badBlock.code, "BAD_ARGUMENT");
      assert.strictEqual(badBlock.dispatched, "no");

      env.fake()?.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(env.layer));
  });

  it.effect(
    "ObuSee masks passwords, converts Reddit/X handoffs into DOM pass-through note, and ObuVision captures",
    () => {
      const env = makeToolsHarness();
      return Effect.gen(function* () {
        const tools = yield* ObuTools.ObuTools;

        const model = yield* tools.see({ args: {} });
        assert.include(model.text, "[e1] textbox");
        assert.include(model.text, "****");
        assert.notInclude(model.text, "top-secret");

        env.setRedditHandoff(true);
        const extracted = yield* tools.see({ args: { extract: "auto" } });
        assert.include(extracted.text, "DOM comment view");
        assert.include(extracted.text, HANDOFF_PASSTHROUGH_NOTE);
        assert.include(extracted.notes, HANDOFF_PASSTHROUGH_NOTE);
        assert.isDefined(extracted.data);
        // JSON text stays pure valid JSON with no trailing warning lines appended.
        const parsed = JSON.parse(extracted.text) as Record<string, unknown>;
        assert.strictEqual(parsed.container, "reddit-comments");

        const visionFiber = yield* Effect.forkChild(
          tools.vision({
            args: { marks: true, size: "640x480@1" },
            path: "/tmp/vision-shot.png",
            format: "png",
          }),
        );
        yield* tickClock(5, 30);
        const vision = yield* Fiber.join(visionFiber);
        assert.strictEqual(vision.path, "/tmp/vision-shot.png");
        assert.include(vision.text, "screenshot saved to /tmp/vision-shot.png");
        assert.isTrue(env.files.has("/tmp/vision-shot.png"));
        assert.include(env.cdpMethodsSeen, "Emulation.setDeviceMetricsOverride");
        assert.include(env.cdpMethodsSeen, "Emulation.clearDeviceMetricsOverride");

        env.fake()?.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(env.layer));
    },
  );
});
