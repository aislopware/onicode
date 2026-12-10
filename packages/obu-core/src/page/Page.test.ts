// @effect-diagnostics nodeBuiltinImport:off - Test constructs a minimal base64 PNG header with NodeBuffer.
import * as NodeBuffer from "node:buffer";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { CdpError } from "../cdp/errors.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { type JsonObject, at, numberAt, stringAt } from "../cdp/json.ts";
import * as Behavior from "../core/Behavior.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import { handleNetworkEvent, makeNetworkTrackerState } from "./logs.ts";
import { type CaptureResult, PageFactory, layer as pageFactoryLayer } from "./Page.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 25 }));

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
  // IHDR length = 13, chunk type "IHDR"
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

const makeTestLayer = () => {
  const memFs = makeMemoryFsLayer();
  const configLayer = WorkerConfig.layer(
    {
      protocol: 2,
      buildHash: "test-hash",
      home: "/tmp/obu-test-home",
      sessionName: "test-session",
      target: "isolated",
      noActivate: true,
    },
    {},
  );
  const pathsLayer = Layer.succeed(
    ObuPaths.ObuPaths,
    ObuPaths.pathsUnder("/tmp/obu-test-home", "test-session"),
  );
  const behaviorLayer = Layer.succeed(
    Behavior.Behavior,
    Behavior.Behavior.of({ profile: Behavior.generateProfile(7n) }),
  );
  const base = Layer.mergeAll(
    Rng.layerSeeded(7n),
    behaviorLayer,
    memFs.layer,
    configLayer,
    pathsLayer,
    LaunchFacts.layer,
    LocatorBridge.layer,
  );
  const inputLayer = InputDispatcher.layer.pipe(Layer.provide(base));
  const full = pageFactoryLayer.pipe(Layer.provide(Layer.mergeAll(base, inputLayer)));
  return { files: memFs.files, layer: full };
};

interface FakePageBehavior {
  readonly url?: string;
  readonly failInitialCapture?: boolean;
  readonly layoutWidth?: number;
  readonly layoutHeight?: number;
  readonly dpr?: number;
  readonly holdDialogReply?: boolean;
  readonly redirectAfterLoad?: { readonly url: string; readonly loaderId: string };
  readonly onConsoleEnable?: (emit: (method: string, params?: JsonObject) => void) => void;
}

const makeFakeBrowser = (behavior: FakePageBehavior = {}) =>
  Effect.gen(function* () {
    let pageUrl = behavior.url ?? "about:blank";
    let loaderId = "L1";
    let readyChecks = 0;
    let worlds = 0;
    let fakeRef: FakeCdp.FakeCdp | undefined;

    const fake = yield* FakeCdp.make((request) => {
      const params = request.params;
      switch (request.method) {
        case "Page.getFrameTree":
          return Effect.succeed(
            FakeCdp.reply({
              frameTree: { frame: { id: "MAIN-FRAME", loaderId, url: pageUrl } },
            }),
          );
        case "Page.handleJavaScriptDialog":
          return Effect.succeed(
            behavior.holdDialogReply === true ? FakeCdp.noReply : FakeCdp.reply(),
          );
        case "Page.createIsolatedWorld": {
          worlds += 1;
          return Effect.succeed(FakeCdp.reply({ executionContextId: worlds }));
        }
        case "Page.getLayoutMetrics":
          return Effect.succeed(
            FakeCdp.reply({
              cssContentSize: {
                width: behavior.layoutWidth ?? 1280,
                height: behavior.layoutHeight ?? 720,
              },
              cssVisualViewport: {
                clientWidth: 1280,
                clientHeight: 720,
                scale: behavior.dpr ?? 1,
              },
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
        case "Page.getNavigationHistory":
          return Effect.succeed(
            FakeCdp.reply({ currentIndex: 0, entries: [{ id: 1, url: pageUrl, title: "Test" }] }),
          );
        case "Runtime.enable":
          behavior.onConsoleEnable?.((method, eventParams) => fakeRef?.emit(method, eventParams));
          return Effect.succeed(FakeCdp.reply());
        case "Runtime.evaluate": {
          if (params.contextId !== undefined) {
            return Effect.succeed(
              FakeCdp.reply({ result: { objectId: `world-${String(params.contextId)}` } }),
            );
          }
          const expr = stringAt(params, "expression") ?? "";
          if (expr.includes("navigator.userAgent")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: {
                  value: {
                    ua: "Mozilla/5.0 HeadlessChrome/131.0.0.0 Safari/537.36",
                    webdriver: false,
                  },
                },
              }),
            );
          }
          if (expr === "document.readyState") {
            readyChecks += 1;
            if (behavior.redirectAfterLoad !== undefined && readyChecks === 1) {
              pageUrl = behavior.redirectAfterLoad.url;
              loaderId = behavior.redirectAfterLoad.loaderId;
              return Effect.succeed(FakeCdp.reply({ result: { value: "loading" } }));
            }
            return Effect.succeed(FakeCdp.reply({ result: { value: "complete" } }));
          }
          return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
        }
        case "Runtime.callFunctionOn": {
          const decl = stringAt(params, "functionDeclaration") ?? "";
          if (decl.includes("location.href") && decl.includes("document.title")) {
            return Effect.succeed(
              FakeCdp.reply({
                result: { value: { url: pageUrl, title: "Test Page", text: "" } },
              }),
            );
          }
          if (decl.includes("deepAll(d,sel)")) {
            if (behavior.failInitialCapture === true) {
              return Effect.succeed(FakeCdp.replyError(-32000, "Target crashed during capture"));
            }
            return Effect.succeed(
              FakeCdp.reply({
                result: {
                  value: {
                    url: pageUrl,
                    title: "Test Page",
                    text: "Hello world",
                    readyState: "complete",
                    viewportWidth: 1280,
                    viewportHeight: 720,
                    scrollX: 0,
                    scrollY: 0,
                    scrollHeight: 720,
                    elements: [
                      {
                        sig: "sig-submit",
                        role: "button",
                        name: "Submit",
                        box: { x: 20, y: 30, width: 100, height: 32 },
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
    return { fake, client, session: CdpSession.root(client) };
  });

describe("Page", () => {
  it.effect("runs the 23-step attach pipeline in order with zero Runtime.enable calls", () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const { fake, session } = yield* makeFakeBrowser({ url: "about:blank" });
      const hookOrder: Array<string> = [];

      const factory = yield* PageFactory;
      const page = yield* factory.attach(session, {
        lane: "agent",
        locale: "en-US",
        timezone: "UTC",
        targetId: "tab-1",
        hooks: {
          applyStealth: () =>
            Effect.sync(() => {
              hookOrder.push("stealth");
              return { injected: true };
            }),
          attachWorkers: (_session, mainFrameId) =>
            Effect.sync(() => {
              hookOrder.push(`workers:${mainFrameId ?? "none"}`);
            }),
          startHum: () =>
            Effect.sync(() => {
              hookOrder.push("hum");
            }),
        },
      });

      const methods = fake.methods();
      const netEnable = fake.requests().find((req) => req.method === "Network.enable");
      assert.deepStrictEqual(netEnable?.params, {
        maxTotalBufferSize: 0,
        maxResourceBufferSize: 0,
        maxPostDataSize: 0,
      });

      const idxPageEnable = methods.indexOf("Page.enable");
      const idxFocus = methods.indexOf("Emulation.setFocusEmulationEnabled");
      const idxUa = methods.indexOf("Emulation.setUserAgentOverride");
      const idxTz = methods.indexOf("Emulation.setTimezoneOverride");
      const idxLocale = methods.indexOf("Emulation.setLocaleOverride");
      const idxDownload = methods.indexOf("Page.setDownloadBehavior");
      assert.isAtLeast(idxPageEnable, 0);
      assert.isAbove(idxFocus, idxPageEnable);
      assert.isAbove(idxUa, idxPageEnable);
      assert.isAbove(idxTz, idxPageEnable);
      assert.isAbove(idxLocale, idxPageEnable);
      assert.isAbove(idxDownload, idxPageEnable);

      const uaReq = fake.requests().find((req) => req.method === "Emulation.setUserAgentOverride");
      assert.isFalse(String(uaReq?.params.userAgent ?? "").includes("HeadlessChrome"));

      assert.deepStrictEqual(hookOrder, ["stealth", "workers:MAIN-FRAME", "hum"]);
      assert.strictEqual(page.mainFrameId, "MAIN-FRAME");
      // Initial capture is lazy on attach and runs on demand via page.capture().
      assert.isTrue(page.state.model.capture.unanswered);
      yield* page.capture();
      assert.strictEqual(page.state.model.refTable.lookup("e1")?.name, "Submit");
      fake.assertNoRuntimeEnable();

      // Console reader opens and closes Runtime.enable strictly inside a bracket.
      const consoleFiber = yield* Effect.forkChild(page.readConsole({ collectMs: 10 }));
      yield* settle;
      yield* TestClock.adjust("15 millis");
      yield* Fiber.join(consoleFiber);
      fake.assertRuntimeEnableBracketed();
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect(
    "handles alert/confirm/prompt via policy while deferring beforeunload on panel lane",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        const { fake, session } = yield* makeFakeBrowser();
        const factory = yield* PageFactory;

        const page = yield* factory.attach(session, {
          lane: "real",
          attached: true,
          stealth: false,
          beforeUnloadHandledByHost: true,
          dialogPolicy: { mode: "accept", promptText: "confirmed" },
        });

        fake.emit("Page.javascriptDialogOpening", {
          type: "beforeunload",
          message: "Changes you made may not be saved.",
          url: "https://example.test/edit",
        });
        yield* settle;

        const handledAfterBeforeUnload = fake
          .requests()
          .filter((req) => req.method === "Page.handleJavaScriptDialog");
        assert.strictEqual(handledAfterBeforeUnload.length, 0);
        assert.strictEqual(page.lastDialog()?.kind, "beforeunload");
        assert.strictEqual(page.lastDialog()?.handled, false);
        assert.strictEqual(page.lastDialog()?.via, "host-deferred");

        fake.emit("Page.javascriptDialogOpening", {
          type: "confirm",
          message: "Delete item?",
          url: "https://example.test/edit",
        });
        fake.emit("Page.javascriptDialogOpening", {
          type: "prompt",
          message: "Enter tag",
          defaultPrompt: "",
          url: "https://example.test/edit",
        });
        yield* settle;

        const handled = fake
          .requests()
          .filter((req) => req.method === "Page.handleJavaScriptDialog");
        assert.strictEqual(handled.length, 2);
        assert.strictEqual(handled[0]?.params.accept, true);
        assert.strictEqual(handled[1]?.params.accept, true);
        assert.strictEqual(handled[1]?.params.promptText, "confirmed");
        assert.strictEqual(page.dialogs().length, 3);

        // Once the agent explicitly sets a dialog policy, beforeunload is honored instead of hanging.
        yield* page.setDialogPolicy({ mode: "accept" });
        fake.emit("Page.javascriptDialogOpening", {
          type: "beforeunload",
          message: "Leave page?",
          url: "https://example.test/edit",
        });
        yield* settle;
        const handledAfterExplicit = fake
          .requests()
          .filter((req) => req.method === "Page.handleJavaScriptDialog");
        assert.strictEqual(handledAfterExplicit.length, 3);
        assert.strictEqual(page.lastDialog()?.kind, "beforeunload");
        assert.strictEqual(page.lastDialog()?.handled, true);
        assert.strictEqual(page.lastDialog()?.via, "policy");
        fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("recovers network tracker on Lagged and sweeps stale open requests after 8s", () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const { fake, session } = yield* makeFakeBrowser();
      const factory = yield* PageFactory;
      const page = yield* factory.attach(session, { lane: "agent" });

      fake.emit("Network.requestWillBeSent", {
        requestId: "req-stale",
        frameId: "MAIN-FRAME",
        type: "XHR",
        request: { url: "https://api.example.test/slow", method: "GET" },
      });
      yield* settle;
      assert.strictEqual(page.state.network.snapshotOpenCount(), 1);
      assert.strictEqual(page.state.network.pending.size, 1);

      // Step TestClock past the 8s stale request threshold (1s sweep cadence).
      for (let i = 0; i < 10; i += 1) {
        yield* TestClock.adjust(Duration.seconds(1));
        yield* settle;
      }
      assert.strictEqual(page.state.network.snapshotOpenCount(), 0);
      assert.strictEqual(page.state.network.pending.size, 0);

      // Verify Lagged recovery clears open and pending maps and increments laggedCount.
      const tracker = makeNetworkTrackerState();
      handleNetworkEvent(
        tracker,
        {
          method: "Network.requestWillBeSent",
          params: {
            requestId: "r1",
            frameId: "MAIN-FRAME",
            type: "Document",
            request: { url: "https://example.test/", method: "GET" },
          },
        },
        1_000,
        () => "MAIN-FRAME",
      );
      assert.strictEqual(tracker.open.size, 1);
      assert.strictEqual(tracker.pending.size, 1);

      handleNetworkEvent(tracker, Lagged, 1_100, () => "MAIN-FRAME");
      assert.strictEqual(tracker.laggedCount, 1);
      assert.strictEqual(tracker.open.size, 0);
      assert.strictEqual(tracker.pending.size, 0);

      handleNetworkEvent(
        tracker,
        {
          method: "Network.responseReceived",
          params: {
            requestId: "r2",
            frameId: "MAIN-FRAME",
            type: "Document",
            response: {
              url: "https://example.test/",
              status: 429,
              statusText: "Too Many Requests",
              headers: { "Retry-After": "30" },
            },
          },
        },
        1_200,
        () => "MAIN-FRAME",
      );
      assert.strictEqual(tracker.lastDocResponse?.status, 429);
      assert.strictEqual(tracker.lastDocResponse?.retryAfterMs, 30_000);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect(
    "downscales WS captures above 24 MP with a note and delegates panel captures to captureSink",
    () => {
      const { files, layer } = makeTestLayer();
      return Effect.gen(function* () {
        const wsBrowser = yield* makeFakeBrowser({
          layoutWidth: 6_000,
          layoutHeight: 8_000,
          dpr: 1,
        });
        const factory = yield* PageFactory;

        const wsPage = yield* factory.attach(wsBrowser.session, { lane: "agent" });
        const wsShot = yield* wsPage.screenshot({
          path: "/tmp/obu-ws-shot.png",
          fullPage: true,
          format: "png",
        });

        assert.isDefined(wsShot.scaled);
        assert.isBelow(wsShot.scaled ?? 1, 1);
        assert.isDefined(wsShot.note);
        assert.include(wsShot.note ?? "", "24 MP");
        assert.isTrue(files.has("/tmp/obu-ws-shot.png"));
        assert.isAtMost(wsShot.width * wsShot.height, 24_500_000);
        assert.isTrue(wsPage.state.notices.some((notice) => notice.kind === "capture"));

        const panelBrowser = yield* makeFakeBrowser();
        const sinkCalls: Array<{ readonly path: string; readonly params: JsonObject }> = [];
        const panelPage = yield* factory.attach(panelBrowser.session, {
          lane: "real",
          attached: true,
          stealth: false,
          beforeUnloadHandledByHost: true,
          captureSink: (params, path) =>
            Effect.sync((): CaptureResult => {
              sinkCalls.push({ path, params });
              return {
                path,
                width: 1280,
                height: 720,
                bytes: 4096,
                mimeType: "image/png",
              };
            }),
        });

        const panelShot = yield* panelPage.screenshot({
          path: "/tmp/obu-panel-shot.png",
          format: "png",
        });
        assert.strictEqual(sinkCalls.length, 1);
        assert.strictEqual(sinkCalls[0]?.path, "/tmp/obu-panel-shot.png");
        assert.strictEqual(panelShot.width, 1280);
        assert.strictEqual(
          panelBrowser.fake.methods().filter((method) => method === "Page.captureScreenshot")
            .length,
          0,
        );
        wsBrowser.fake.assertNoRuntimeEnable();
        panelBrowser.fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("closes child scope and stops forked fibers immediately when attach fails", () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const { fake, session } = yield* makeFakeBrowser();
      const factory = yield* PageFactory;

      let childFiberInterrupted = false;
      let workersFinalized = false;

      const failed = yield* Effect.flip(
        factory.attach(session, {
          lane: "agent",
          hooks: {
            attachWorkers: (_session, _frameId, childScope) =>
              Effect.gen(function* () {
                yield* Scope.addFinalizer(
                  childScope,
                  Effect.sync(() => {
                    workersFinalized = true;
                  }),
                );
                yield* Effect.forkIn(
                  Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        childFiberInterrupted = true;
                      }),
                    ),
                  ),
                  childScope,
                  { startImmediately: true },
                );
                return yield* new CdpError({
                  code: -32000,
                  cdpMessage: "Target crashed during attachWorkers",
                });
              }),
          },
        }),
      );

      assert.strictEqual(failed._tag, "CdpError");
      assert.isTrue(
        workersFinalized,
        "attachWorkers childScope finalizer must run on attach failure",
      );
      assert.isTrue(
        childFiberInterrupted,
        "childScope fibers must be interrupted on attach failure",
      );

      // Dialog fiber must not be running after attach failure, so emitting a dialog sends nothing.
      fake.emit("Page.javascriptDialogOpening", { type: "alert", message: "late" });
      yield* settle;
      assert.strictEqual(
        fake.requests().filter((req) => req.method === "Page.handleJavaScriptDialog").length,
        0,
      );
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect(
    "manages BusyGuard across errors and returns no stale status at history boundary",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        const { fake, session } = yield* makeFakeBrowser({ url: "https://example.test/" });
        const factory = yield* PageFactory;
        const page = yield* factory.attach(session, { lane: "agent" });

        yield* TestClock.adjust("500 millis");
        let sawBusy = false;
        const err = yield* Effect.flip(
          page.withBusy(
            Effect.gen(function* () {
              sawBusy = page.state.busy;
              return yield* Effect.fail("boom");
            }),
          ),
        );
        assert.strictEqual(err, "boom");
        assert.isTrue(sawBusy);
        assert.isFalse(page.state.busy);
        assert.strictEqual(page.state.lastActionEpochMs, 500);

        const back = yield* page.goBack();
        assert.strictEqual(back.status, undefined);
        assert.strictEqual(back.url, "https://example.test/");
        fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("fetches Page.getFrameTree after waitForLoad so redirect URL is captured", () => {
    const { layer } = makeTestLayer();
    return Effect.gen(function* () {
      const { fake, session } = yield* makeFakeBrowser({
        url: "about:blank",
        redirectAfterLoad: { url: "https://final.example.test/home", loaderId: "L2" },
      });
      const factory = yield* PageFactory;
      const attachFiber = yield* Effect.forkChild(factory.attach(session, { lane: "agent" }));
      yield* settle;
      yield* TestClock.adjust("60 millis");
      yield* settle;
      const page = yield* Fiber.join(attachFiber);

      assert.strictEqual(page.state.model.url, "https://final.example.test/home");
      const methods = fake.methods();
      const idxFrameTree = methods.indexOf("Page.getFrameTree");
      const lastReadyCheck = fake
        .requests()
        .map((req, index) =>
          req.method === "Runtime.evaluate" && req.params.expression === "document.readyState"
            ? index
            : -1,
        )
        .reduce((max, idx) => Math.max(max, idx), -1);
      assert.isAbove(idxFrameTree, lastReadyCheck);
      fake.assertNoRuntimeEnable();
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect(
    "does not stall EventBus dispatcher when Page.handleJavaScriptDialog reply hangs",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        const { fake, session } = yield* makeFakeBrowser({ holdDialogReply: true });
        const factory = yield* PageFactory;
        const page = yield* factory.attach(session, {
          lane: "agent",
          dialogPolicy: { mode: "accept" },
        });

        fake.emit("Page.javascriptDialogOpening", {
          type: "alert",
          message: "Slow dialog",
          url: "https://example.test/",
        });
        fake.emit("Page.windowOpen", { url: "https://popup.example.test/" });
        yield* settle;

        assert.strictEqual(page.dialogs().length, 1);
        assert.strictEqual(page.lastDialog()?.message, "Slow dialog");
        assert.strictEqual(page.state.windowOpenCount, 1);
        assert.strictEqual(page.state.lastWindowOpenUrl, "https://popup.example.test/");
        assert.strictEqual(
          fake.requests().filter((req) => req.method === "Page.handleJavaScriptDialog").length,
          1,
        );
        fake.assertNoRuntimeEnable();
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );
});
