// @effect-diagnostics nodeBuiltinImport:off - Verifies assembled stealth JS parses via node:vm.
import * as NodeVM from "node:vm";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { stringAt } from "../cdp/json.ts";
import * as Fingerprint from "../core/Fingerprint.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import { RngState } from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import { OBU_WORKER_PROTOCOL } from "../rpc/schemas.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import { mousePath, typingCadence } from "./biometrics.ts";
import {
  buildWorkerGlSpoof,
  fallbackGpuProfile,
  firstUsableController,
  isSoftwareRenderer,
  parseMacosChipsets,
  profileForName,
} from "./gpu.ts";
import { startHum } from "./hum.ts";
import { acceptLanguageHeader, normalizeLocale } from "./locale.ts";
import * as StealthInjector from "./StealthInjector.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 12 }));

const makeLayer = (options?: {
  readonly target?: "isolated" | "personal" | "panel";
  readonly env?: Record<string, string>;
  readonly seed?: number;
}) => {
  const configLayer = WorkerConfig.layer(
    {
      protocol: OBU_WORKER_PROTOCOL,
      buildHash: "test",
      home: "/tmp/obu-stealth-test",
      sessionName: "s1",
      target: options?.target ?? "isolated",
      noActivate: true,
    },
    { OBU_GPU: "intel", ...options?.env },
  );
  const deps = Layer.mergeAll(
    configLayer,
    Layer.succeed(
      Fingerprint.Fingerprint,
      Fingerprint.Fingerprint.of({ seed: options?.seed ?? 7 }),
    ),
    LaunchFacts.layer,
    SecureFs.layer,
  );
  return StealthInjector.layer.pipe(Layer.provideMerge(deps));
};

describe("stealth locale and gpu helpers", () => {
  it("normalizes BCP-47 locales and rejects injection characters", () => {
    assert.strictEqual(normalizeLocale("en_US"), "en-US");
    assert.strictEqual(normalizeLocale("zh_Hant_TW"), "zh-Hant-TW");
    assert.strictEqual(normalizeLocale("de"), "de");
    assert.strictEqual(acceptLanguageHeader("de-DE"), "de-DE,de;q=0.9");
    assert.strictEqual(acceptLanguageHeader("de"), "de");
    for (const bad of [
      "",
      "en-US'",
      "en\\US",
      "en US",
      "en--US",
      "-en",
      "e",
      "123",
      "en-US.UTF-8",
    ]) {
      assert.isUndefined(normalizeLocale(bad), bad);
    }
  });

  it("classifies software renderers and builds platform GPU profiles", () => {
    assert.isTrue(isSoftwareRenderer("Google SwiftShader"));
    assert.isTrue(isSoftwareRenderer("ANGLE (Mesa, llvmpipe (LLVM 21.1.7), OpenGL 4.6)"));
    assert.isTrue(isSoftwareRenderer("Microsoft Basic Render Driver"));
    assert.isFalse(
      isSoftwareRenderer("ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)"),
    );

    const winNvidia = profileForName("NVIDIA GeForce RTX 3060", "WindowsD3d11");
    assert.strictEqual(
      winNvidia?.glRenderer,
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    );
    const macApple = profileForName("Apple M2 Pro", "MacMetal");
    assert.strictEqual(
      macApple?.glRenderer,
      "ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)",
    );
    assert.isUndefined(profileForName("Microsoft Basic Display Adapter", "WindowsD3d11"));
    assert.strictEqual(
      firstUsableController("Name  \r\n\r\nNVIDIA GeForce RTX 3060  \r\n"),
      "NVIDIA GeForce RTX 3060",
    );
    assert.deepStrictEqual(parseMacosChipsets("      Chipset Model: Apple M2\n"), ["Apple M2"]);
  });

  it("produces deterministic biometrics for a fixed RngState seed", () => {
    const profile = {
      clickPrecision: 2.5,
      curveFactor: 0.15,
      typingMeanMs: 50,
      typingSigma: 0.3,
      actionGapMeanMs: 400,
      actionGapSigma: 0.35,
      overshootMin: 5,
      overshootMax: 15,
      humIntervalMs: 2000,
      version: 2,
    };
    const a = mousePath([0, 0], [400, 300], profile, new RngState(99n));
    const b = mousePath([0, 0], [400, 300], profile, new RngState(99n));
    assert.deepStrictEqual(a, b);
    assert.isAbove(a.length, 6);
    const ta = typingCadence("hello world", profile, new RngState(99n));
    const tb = typingCadence("hello world", profile, new RngState(99n));
    assert.deepStrictEqual(ta, tb);
    assert.strictEqual(ta.length, 11);
  });
});

describe("StealthInjector", () => {
  it.effect("assembles valid JS for fullScript and workerScript with vm.Script syntax check", () =>
    Effect.gen(function* () {
      const facts = yield* LaunchFacts.LaunchFacts;
      const injector = yield* StealthInjector.StealthInjector;

      yield* facts.setGpuState({ _tag: "Software", renderer: "ANGLE (Mesa, llvmpipe)" });
      const full = yield* injector.fullScript({ locale: "en_US" });
      const worker = yield* injector.workerScript({ locale: "en_US" });

      assert.include(full, "var S=7;");
      assert.include(full, "var _lang='en-US'");
      assert.include(full, "_mkGP");
      assert.notInclude(full, "__SEED__");
      assert.notInclude(full, "__PROXY_HELPERS__");
      assert.notInclude(full, "__LOCALE__");
      assert.include(worker, "var _wl='en-US'");
      assert.include(worker, "_mkGP");

      assert.doesNotThrow(() => {
        void new NodeVM.Script(full, { filename: "stealth-full.js" });
        void new NodeVM.Script(worker, { filename: "stealth-worker.js" });
      });

      const directWorker = buildWorkerGlSpoof(fallbackGpuProfile("linux", "x64"), "de-DE");
      assert.doesNotThrow(() => {
        void new NodeVM.Script(directWorker, { filename: "stealth-worker-direct.js" });
      });
    }).pipe(
      Effect.provide(makeLayer({ env: { OBU_NOISE: "1", OBU_PROXY: "http://127.0.0.1:8080" } })),
    ),
  );

  it.effect("reacts to LaunchFacts hardware vs software GPU state", () =>
    Effect.gen(function* () {
      const facts = yield* LaunchFacts.LaunchFacts;
      const injector = yield* StealthInjector.StealthInjector;

      yield* facts.setGpuState({ _tag: "Hardware", renderer: "ANGLE (Apple, Apple M2)" });
      const hwFull = yield* injector.fullScript();
      const hwWorker = yield* injector.workerScript();
      assert.notInclude(hwFull, "_mkGP");
      assert.strictEqual(hwWorker, "");

      yield* facts.setGpuState({ _tag: "Software", renderer: "Google SwiftShader" });
      const swFull = yield* injector.fullScript();
      const swWorker = yield* injector.workerScript();
      assert.include(swFull, "_mkGP");
      assert.include(swWorker, "_mkGP");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "applies stealth script and emulation via CDP and records failures in LaunchFacts",
    () =>
      Effect.gen(function* () {
        const facts = yield* LaunchFacts.LaunchFacts;
        const injector = yield* StealthInjector.StealthInjector;
        yield* facts.update({ launchedHeadless: true });
        yield* facts.setGpuState({ _tag: "Software", renderer: "Google SwiftShader" });

        const fake = yield* FakeCdp.make((request) => {
          if (request.method === "Runtime.evaluate") {
            const expr = String(request.params.expression ?? "");
            if (expr.includes("navigator.userAgent")) {
              return Effect.succeed(
                FakeCdp.reply({
                  result: {
                    value: { ua: "Mozilla/5.0 HeadlessChrome/158.0.0.0", plt: "MacIntel" },
                  },
                }),
              );
            }
            return Effect.succeed(
              FakeCdp.reply({ result: { value: { gl: "Google SwiftShader", media: 0 } } }),
            );
          }
          if (request.method === "Page.addScriptToEvaluateOnNewDocument") {
            return Effect.succeed(FakeCdp.reply({ identifier: "script-42" }));
          }
          return Effect.succeed(FakeCdp.reply());
        });
        const client = yield* CdpClient.make(fake.transport);
        const session = CdpSession.root(client);

        yield* injector.apply(session, { locale: "de_DE", applyEmulation: true });

        const methods = fake.methods();
        assert.include(methods, "Network.setUserAgentOverride");
        assert.include(methods, "Emulation.setTimezoneOverride");
        assert.include(methods, "Emulation.setLocaleOverride");
        assert.include(methods, "Network.setExtraHTTPHeaders");
        assert.include(methods, "Page.addScriptToEvaluateOnNewDocument");
        fake.assertNoRuntimeEnable();

        const uaReq = fake.requests().find((r) => r.method === "Network.setUserAgentOverride");
        assert.strictEqual(stringAt(uaReq?.params, "userAgent"), "Mozilla/5.0 Chrome/158.0.0.0");
        assert.strictEqual(yield* injector.lastScriptId, "script-42");
        assert.isTrue(yield* injector.glSpoofed);
        assert.isFalse((yield* facts.get).stealthInjectFailed);

        // Failure on addScriptToEvaluateOnNewDocument records LaunchFacts instead of throwing.
        const failingFake = yield* FakeCdp.make((request) => {
          if (request.method === "Page.addScriptToEvaluateOnNewDocument") {
            return Effect.succeed(FakeCdp.replyError(-32000, "inject rejected"));
          }
          if (request.method === "Network.setUserAgentOverride") {
            return Effect.succeed(FakeCdp.replyError(-32000, "ua rejected"));
          }
          return Effect.succeed(
            FakeCdp.reply({ result: { value: { gl: "Google SwiftShader", media: 1 } } }),
          );
        });
        const failingClient = yield* CdpClient.make(failingFake.transport);
        yield* injector.apply(CdpSession.root(failingClient), { applyEmulation: true });
        const updated = yield* facts.get;
        assert.isTrue(updated.stealthInjectFailed);
        assert.isTrue(updated.uaOverrideFailed);
      }).pipe(
        Effect.scoped,
        Effect.provide(makeLayer({ env: { OBU_TZ: "Europe/Berlin", OBU_LOCALE: "de_DE" } })),
      ),
  );

  it.effect("disables stealth injection completely on the real lane", () =>
    Effect.gen(function* () {
      const injector = yield* StealthInjector.StealthInjector;
      const fake = yield* FakeCdp.make();
      const client = yield* CdpClient.make(fake.transport);
      const session = CdpSession.root(client);
      assert.strictEqual(yield* injector.fullScript(), "");
      assert.strictEqual(yield* injector.workerScript(), "");
      yield* injector.apply(session, { applyEmulation: true });
      yield* injector.attachWorkers(session);
      assert.deepStrictEqual(fake.methods(), []);
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ target: "personal" }))),
  );

  it.effect("auto-attaches workers, injects workerScript, resumes and detaches", () =>
    Effect.gen(function* () {
      const facts = yield* LaunchFacts.LaunchFacts;
      const injector = yield* StealthInjector.StealthInjector;
      yield* facts.setGpuState({ _tag: "Software", renderer: "Google SwiftShader" });
      const fake = yield* FakeCdp.make();
      const client = yield* CdpClient.make(fake.transport);
      const session = CdpSession.root(client);

      yield* injector.attachWorkers(session, { locale: "en-US" });
      fake.emit("Target.attachedToTarget", {
        sessionId: "worker-1",
        targetInfo: { type: "worker", targetId: "t-w1" },
      });
      yield* settle;

      const workerReqs = fake.requests().filter((r) => r.sessionId === "worker-1");
      assert.include(
        workerReqs.map((r) => r.method),
        "Runtime.evaluate",
      );
      assert.include(
        workerReqs.map((r) => r.method),
        "Runtime.runIfWaitingForDebugger",
      );
      assert.include(fake.methods(), "Target.detachFromTarget");
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect("runs idle hum on TestClock without setTimeout and respects busy state", () =>
    Effect.gen(function* () {
      const fake = yield* FakeCdp.make((request) =>
        request.method === "Runtime.evaluate"
          ? Effect.succeed(FakeCdp.reply({ result: { value: [1280, 720] } }))
          : Effect.succeed(FakeCdp.reply()),
      );
      const client = yield* CdpClient.make(fake.transport);
      const session = CdpSession.root(client);

      let lastMouse: readonly [number, number] | undefined = [100, 100];
      let busy = true;
      const profile = {
        clickPrecision: 2.5,
        curveFactor: 0.15,
        typingMeanMs: 50,
        typingSigma: 0.3,
        actionGapMeanMs: 400,
        actionGapSigma: 0.35,
        overshootMin: 5,
        overshootMax: 15,
        humIntervalMs: 1200,
        version: 2,
      };
      const fiber = yield* startHum(
        session,
        {
          isBusy: () => busy,
          lastActionEpochMs: () => 1,
          getLastMouse: () => lastMouse,
          setLastMouse: (pos) => {
            lastMouse = pos;
          },
        },
        profile,
        new RngState(123n),
      );
      yield* settle;
      yield* TestClock.adjust("4 seconds");
      yield* settle;
      assert.strictEqual(
        fake.methods().filter((m) => m === "Input.dispatchMouseEvent").length,
        0,
        "busy state suppresses hum",
      );

      busy = false;
      yield* TestClock.adjust("5 seconds");
      yield* settle;
      assert.isAtLeast(
        fake.methods().filter((m) => m === "Input.dispatchMouseEvent").length,
        1,
        "idle hum dispatches mouseMoved when idle past threshold",
      );
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.scoped),
  );
});
