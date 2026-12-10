import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { numberAt, stringAt } from "../cdp/json.ts";
import * as Fingerprint from "../core/Fingerprint.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";
import { type AutoAttachConfig, startAutoAttach } from "./autoAttach.ts";
import { resolveStealthFlags } from "./biometrics.ts";
import {
  type GpuProfile,
  buildGlSpoof,
  buildWorkerGlSpoof,
  detectGpuProfile,
  isSoftwareRenderer,
  probeGlLive,
  reconcileGl,
  shouldSpoofGl,
} from "./gpu.ts";
import {
  applyLocaleOverride,
  applyTimezoneOverride,
  localeBase,
  normalizeLocale,
  workerLocalePatch,
} from "./locale.ts";

export interface ScriptAssemblyPlan {
  readonly seed: number;
  readonly rtc: boolean;
  readonly gl: GpuProfile | undefined;
  readonly media: boolean;
  readonly perms: boolean;
  readonly locale: string | undefined;
  readonly noise: boolean;
}

const ENV_PROBE_EXPR =
  "(async function(){var out={gl:null,media:-1};try{var c=document.createElement('canvas');var g=c.getContext('webgl');if(g){var e=g.getExtension('WEBGL_debug_renderer_info');out.gl=e?String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)):null;}}catch(e){}try{var d=await navigator.mediaDevices.enumerateDevices();out.media=d.length;}catch(e){}return out;})()";

const replaceLiteral = (source: string, token: string, value: string): string =>
  source.replaceAll(token, () => value);

/** Assembles the full page stealth script in Rust's exact order without `WEBDRIVER_PATCH` (WS-only). */
export const assemblePageScript = (plan: ScriptAssemblyPlan): string => {
  const parts: Array<string> = [PAGE_SCRIPTS.stealthCore];
  if (plan.rtc) parts.push(PAGE_SCRIPTS.stealthRtcPatch);
  if (plan.gl !== undefined) parts.push(buildGlSpoof(plan.gl));
  if (plan.media) parts.push(PAGE_SCRIPTS.stealthMediaPatch);
  if (plan.perms) parts.push(PAGE_SCRIPTS.stealthPermissionsPatch);
  if (plan.locale !== undefined) parts.push(PAGE_SCRIPTS.stealthLocaleOverride);
  if (plan.noise) parts.push(PAGE_SCRIPTS.stealthNoise);
  parts.push(PAGE_SCRIPTS.stealthTail);

  let script = parts.join("");
  script = replaceLiteral(script, "__SEED__", String(((plan.seed >>> 0) | 1) >>> 0));
  script = replaceLiteral(script, "__PROXY_HELPERS__", PAGE_SCRIPTS.stealthProxyHelpers);
  if (plan.locale !== undefined) {
    script = replaceLiteral(script, "__LOCALE__", plan.locale);
    script = replaceLiteral(script, "__LOCALE_BASE__", localeBase(plan.locale));
  }
  return script;
};

export interface ApplyStealthOptions {
  readonly locale?: string | undefined;
  readonly applyEmulation?: boolean | undefined;
}

export class StealthInjector extends Context.Service<
  StealthInjector,
  {
    readonly fullScript: (options?: {
      readonly locale?: string | undefined;
    }) => Effect.Effect<string>;
    readonly workerScript: (options?: {
      readonly locale?: string | undefined;
    }) => Effect.Effect<string>;
    readonly glSpoofed: Effect.Effect<boolean>;
    readonly lastScriptId: Effect.Effect<string | undefined>;
    readonly apply: (session: CdpSession, options?: ApplyStealthOptions) => Effect.Effect<void>;
    readonly attachWorkers: (
      session: CdpSession,
      options?: { readonly locale?: string | undefined },
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@onicode/obu-core/stealth/StealthInjector") {}

interface EnvProbe {
  readonly glRenderer: string | undefined;
  readonly mediaDevices: number;
}

const fallbackUa = (platform: NodeJS.Platform, arch: string): string => {
  if (platform === "darwin") {
    return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
  }
  if (platform === "win32") {
    return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
  }
  if (arch === "arm64" || arch === "aarch64") {
    return "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
  }
  return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
};

const fallbackPlatform = (platform: NodeJS.Platform, arch: string): string => {
  if (platform === "darwin") return "MacIntel";
  if (platform === "win32") return "Win32";
  return arch === "arm64" || arch === "aarch64" ? "Linux aarch64" : "Linux x86_64";
};

const UA_PROBE_EXPR = "({ua:navigator.userAgent,plt:navigator.platform})";

const probeEnvironment = (session: CdpSession): Effect.Effect<EnvProbe> =>
  session
    .mainWorld()
    .send("Runtime.evaluate", {
      expression: ENV_PROBE_EXPR,
      returnByValue: true,
      awaitPromise: true,
    })
    .pipe(
      Effect.map((reply): EnvProbe => ({
        glRenderer: stringAt(reply, "result", "value", "gl"),
        mediaDevices: numberAt(reply, "result", "value", "media") ?? -1,
      })),
      Effect.orElseSucceed((): EnvProbe => ({ glRenderer: undefined, mediaDevices: -1 })),
    );

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const fingerprint = yield* Fingerprint.Fingerprint;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const fs = yield* SecureFs.SecureFs;

  const gpuProfileRef = yield* Ref.make<GpuProfile | undefined>(undefined);
  const glSpoofedRef = yield* Ref.make<boolean | undefined>(undefined);
  const fullScriptRef = yield* Ref.make<string | undefined>(undefined);
  const lastScriptIdRef = yield* Ref.make<string | undefined>(undefined);

  // Untraced: cached lookup under the enclosing StealthInjector span.
  const getGpuProfile = Effect.fnUntraced(function* () {
    const cached = yield* Ref.get(gpuProfileRef);
    if (cached !== undefined) return cached;
    const detected = yield* detectGpuProfile({ override: config.env.gpu });
    yield* Ref.set(gpuProfileRef, detected);
    return detected;
  });

  const resolveLocale = (override?: string | undefined): string | undefined => {
    const raw =
      override !== undefined && override.length > 0
        ? override
        : config.env.locale !== undefined && config.env.locale.length > 0
          ? config.env.locale
          : undefined;
    return raw === undefined ? undefined : normalizeLocale(raw);
  };

  // Untraced: reconciliation helper called inside StealthInjector.apply.
  const adaptiveGlSpoof = Effect.fnUntraced(function* (envProbe: EnvProbe, session: CdpSession) {
    const facts = yield* launchFacts.get;
    const state = facts.gpuState;
    let live: string | undefined;

    if (envProbe.glRenderer !== undefined) {
      live = envProbe.glRenderer;
    } else if (state?._tag === "Missing") {
      live = undefined;
    } else {
      const liveProbe = yield* probeGlLive(session);
      if (liveProbe._tag === "Live") {
        live = liveProbe.renderer;
      } else if (liveProbe._tag === "NoContext") {
        live = undefined;
      } else {
        return state?._tag !== "Hardware";
      }
    }

    const reconciled = reconcileGl(state, live);
    if (reconciled._tag === "Live") {
      if (reconciled.changed) {
        const shown = reconciled.state._tag === "Missing" ? "" : reconciled.state.renderer;
        if (state?._tag === "Missing") {
          yield* Effect.logInfo(`[stealth] GL recovered: ${shown}; state updated`);
        } else if (state !== undefined) {
          yield* Effect.logInfo(`[stealth] GL now reports ${shown}; state updated`);
        } else if (isSoftwareRenderer(shown)) {
          yield* Effect.logInfo(
            `[stealth] real GL is software (${shown}), registering WebGL spoof`,
          );
        }
        yield* launchFacts.setGpuState(reconciled.state);
      }
      return reconciled.spoof;
    }

    if (reconciled.changed) {
      if (state !== undefined) {
        yield* Effect.logWarning(
          "[stealth] WARNING: WebGL context creation now returns null (GPU process degraded mid-session)",
        );
        yield* launchFacts.setGpuState(reconciled.state);
        yield* launchFacts.update({ glMidSessionLoss: true });
      } else {
        yield* Effect.logWarning("[stealth] WARNING: no WebGL context on this browser");
        yield* launchFacts.setGpuState(reconciled.state);
      }
    }
    return reconciled.spoof;
  });

  // Untraced: worker script builder shared by workerScript and apply.
  const buildWorkerFor = Effect.fnUntraced(function* (
    spoofGl: boolean,
    locale: string | undefined,
  ) {
    if (config.lane === "real") return "";
    if (!spoofGl) {
      if (locale === undefined) return "";
      return `${PAGE_SCRIPTS.stealthProxyHelpers}\ntry{${workerLocalePatch(locale)}}catch(e){}`;
    }
    const profile = yield* getGpuProfile();
    return buildWorkerGlSpoof(profile, locale);
  });

  const fullScript = Effect.fn("StealthInjector.fullScript")(function* (options?: {
    readonly locale?: string | undefined;
  }) {
    if (config.lane === "real") return "";
    const facts = yield* launchFacts.get;
    const spoofGl = shouldSpoofGl({ webglEnv: config.env.webgl, gpuState: facts.gpuState });
    const flags = resolveStealthFlags({
      seed: fingerprint.seed,
      env: config.env,
      facts,
      spoofGl,
      localeOverride: options?.locale,
      platform: yield* HostProcess.Platform,
    });
    const gl = flags.spoofGl ? yield* getGpuProfile() : undefined;
    return assemblePageScript({
      seed: flags.seed,
      rtc: flags.rtc,
      gl,
      media: flags.media,
      perms: flags.perms,
      locale: flags.locale,
      noise: flags.noise,
    });
  });

  const workerScript = Effect.fn("StealthInjector.workerScript")(function* (options?: {
    readonly locale?: string | undefined;
  }) {
    if (config.lane === "real") return "";
    const recorded = yield* Ref.get(glSpoofedRef);
    const facts = yield* launchFacts.get;
    const spoofGl =
      recorded ?? shouldSpoofGl({ webglEnv: config.env.webgl, gpuState: facts.gpuState });
    return yield* buildWorkerFor(spoofGl, resolveLocale(options?.locale));
  });

  const apply = Effect.fn("StealthInjector.apply")(function* (
    session: CdpSession,
    options?: ApplyStealthOptions,
  ) {
    if (config.lane === "real") return;

    const rawLocale =
      options?.locale !== undefined && options.locale.length > 0
        ? options.locale
        : config.env.locale !== undefined && config.env.locale.length > 0
          ? config.env.locale
          : undefined;
    const locale = rawLocale === undefined ? undefined : normalizeLocale(rawLocale);
    if (rawLocale !== undefined && locale === undefined) {
      yield* Effect.logWarning(
        "[stealth] WARNING: locale rejected (not a BCP-47 tag like en-US), locale override skipped",
      );
    }

    const hostPlatform = yield* HostProcess.Platform;
    const hostArch = yield* HostProcess.Architecture;

    if (options?.applyEmulation === true) {
      const uaProbe = yield* session
        .mainWorld()
        .send("Runtime.evaluate", { expression: UA_PROBE_EXPR, returnByValue: true })
        .pipe(Effect.orElseSucceed(() => ({})));
      const currentUa = stringAt(uaProbe, "result", "value", "ua");
      const currentPlatform =
        stringAt(uaProbe, "result", "value", "plt") ?? fallbackPlatform(hostPlatform, hostArch);
      const factsNow = yield* launchFacts.get;
      if (
        factsNow.launchedHeadless ||
        currentUa === undefined ||
        currentUa.includes("HeadlessChrome")
      ) {
        const nextUa = (currentUa ?? fallbackUa(hostPlatform, hostArch)).replaceAll(
          "HeadlessChrome",
          "Chrome",
        );
        const overridden = yield* Effect.result(
          session.send("Network.setUserAgentOverride", {
            userAgent: nextUa,
            platform: currentPlatform,
          }),
        );
        if (Result.isFailure(overridden)) {
          yield* launchFacts.update({ uaOverrideFailed: true });
          yield* Effect.logWarning(
            `[obu] WARNING: User-Agent override failed: ${overridden.failure.message}`,
          );
        }
      }
      const tz = config.env.timezone;
      if (tz !== undefined && tz.length > 0) {
        yield* applyTimezoneOverride(session, tz);
      } else if (config.env.proxy !== undefined && config.env.proxy.length > 0) {
        yield* Effect.logWarning(
          "[obu] WARNING: OBU_PROXY set but OBU_TZ not set: timezone/IP mismatch will be detected",
        );
      }
      if (locale !== undefined) {
        yield* applyLocaleOverride(session, locale, { includeAcceptLanguage: true });
      }
    }

    const envProbe = yield* probeEnvironment(session);
    const spoofGl =
      config.env.webgl === "spoof"
        ? true
        : config.env.webgl === "real"
          ? false
          : yield* adaptiveGlSpoof(envProbe, session);

    const facts = yield* launchFacts.get;
    const flags = resolveStealthFlags({
      seed: fingerprint.seed,
      env: config.env,
      facts,
      spoofGl,
      mediaDevices: envProbe.mediaDevices,
      localeOverride: options?.locale,
      platform: hostPlatform,
    });
    yield* Ref.set(glSpoofedRef, flags.spoofGl);
    const gl = flags.spoofGl ? yield* getGpuProfile() : undefined;
    const script = assemblePageScript({
      seed: flags.seed,
      rtc: flags.rtc,
      gl,
      media: flags.media,
      perms: flags.perms,
      locale: flags.locale,
      noise: flags.noise,
    });
    yield* Ref.set(fullScriptRef, script);

    const dumpPath = config.env.dumpInject;
    if (dumpPath !== undefined && dumpPath.length > 0) {
      yield* fs.writeFile(dumpPath, script).pipe(Effect.ignore);
      const worker = yield* buildWorkerFor(flags.spoofGl, flags.locale);
      if (worker.length > 0) {
        yield* fs.writeFile(`${dumpPath}.worker.js`, worker).pipe(Effect.ignore);
      }
    }

    const added = yield* Effect.result(
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: script,
        runImmediately: true,
      }),
    );
    if (Result.isFailure(added)) {
      yield* launchFacts.update({ stealthInjectFailed: true });
      yield* Effect.logWarning(`[obu] WARNING: stealth injection failed: ${added.failure.message}`);
      return;
    }
    yield* Ref.set(lastScriptIdRef, stringAt(added.success, "identifier") ?? "unknown");
  });

  const attachWorkers = Effect.fn("StealthInjector.attachWorkers")(function* (
    session: CdpSession,
    options?: { readonly locale?: string | undefined },
  ): Effect.fn.Return<void, never, Scope.Scope> {
    if (config.lane === "real") return;
    const locale = resolveLocale(options?.locale);
    const worker = yield* workerScript({ locale });
    const cachedFull = yield* Ref.get(fullScriptRef);
    const full =
      cachedFull !== undefined && cachedFull.length > 0
        ? cachedFull
        : yield* fullScript({ locale });
    if (worker.length === 0 && full.length === 0) return;

    const tz =
      config.env.timezone !== undefined && config.env.timezone.length > 0
        ? config.env.timezone
        : undefined;
    const configRef = yield* Ref.make<AutoAttachConfig>({
      workerScript: worker.length > 0 ? worker : undefined,
      fullScript: full.length > 0 ? full : undefined,
      timezone: tz,
      locale,
    });
    yield* startAutoAttach(session, configRef, { debug: config.env.dbgWorkers !== undefined });
  });

  return StealthInjector.of({
    fullScript,
    workerScript,
    glSpoofed: Effect.map(Ref.get(glSpoofedRef), (flag) => flag === true),
    lastScriptId: Ref.get(lastScriptIdRef),
    apply,
    attachWorkers,
  });
});

export const layer = Layer.effect(StealthInjector, make);
