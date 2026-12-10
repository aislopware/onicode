import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type { GlStage } from "../core/HostLaunchMemory.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import { stageLabel } from "./flags.ts";

/** `OBU_PROXY` set without `OBU_TZ`: page timezone will not match the proxy region. */
export const proxyTzMismatch = (proxy: string | undefined, tz: string | undefined): boolean =>
  proxy !== undefined && proxy.length > 0 && (tz === undefined || tz.length === 0);

export const missingChromeHint = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string =>
  platform === "linux"
    ? "Chrome/Chromium not found. Set CHROME_PATH env var, add chromium to PATH, or install Chrome (read-only systems such as SteamOS: `flatpak install flathub org.chromium.Chromium`)."
    : "Chrome/Chromium not found. Set CHROME_PATH env var, add chromium to PATH, or install Chrome.";

export const sandboxFallbackNotice = (): string =>
  "[obu] sandboxed Chrome died at startup (root or restricted container?), retrying with --no-sandbox";

export const glFallbackNotice = (fromStage: GlStage, toStage: GlStage): string =>
  fromStage === toStage
    ? `[obu] GL healthcheck: no WebGL context via ${stageLabel(fromStage)}, retrying it once (fresh launch)`
    : `[obu] GL healthcheck: no WebGL context via ${stageLabel(fromStage)}, escalating to ${stageLabel(toStage)}`;

interface AlertLatches {
  readonly gl: boolean;
  readonly headless: boolean;
  readonly noSandbox: boolean;
  readonly proxyTz: boolean;
  readonly inject: boolean;
  readonly ua: boolean;
  readonly rbNote: string | undefined;
}

const initialLatches: AlertLatches = {
  gl: false,
  headless: false,
  noSandbox: false,
  proxyTz: false,
  inject: false,
  ua: false,
  rbNote: undefined,
};

/**
 * One-shot degradation advisories backed by a service `Ref` (no process globals).
 * Drained once per tool response so stealth/sandbox degradations surface loudly exactly once.
 */
export class Alerts extends Context.Service<
  Alerts,
  {
    readonly pendingNotes: Effect.Effect<ReadonlyArray<string>>;
    readonly setRbNote: (note: string) => Effect.Effect<void>;
    readonly resetGlAlert: Effect.Effect<void>;
  }
>()("@onicode/obu-core/browser/alerts") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const state = yield* Ref.make<AlertLatches>(initialLatches);

  const pendingNotes = Effect.gen(function* () {
    const facts = yield* launchFacts.get;
    const isRealLane = config.lane === "real";

    return yield* Ref.modify(state, (current): readonly [ReadonlyArray<string>, AlertLatches] => {
      const notes: Array<string> = [];
      let next = current;

      if (!isRealLane) {
        if (facts.gpuState?._tag === "Missing" && !next.gl) {
          next = { ...next, gl: true };
          notes.push(
            facts.glMidSessionLoss
              ? "note: this browser LOST WebGL mid-session (the GPU process degraded: getContext('webgl') returns null on every page right now). This is often transient: the driver keeps re-probing and restores the GL state (and its mask) automatically when contexts return. While it lasts, pages see no WebGL."
              : "note: this browser has no WebGL (getContext('webgl') returns null, the same as stock Chrome on this host); no GL mask is applied.",
          );
        }
        if (facts.launchedHeadless && !next.headless) {
          next = { ...next, headless: true };
          notes.push(
            "note: no Xvfb display was available: this browser fell back to --headless=new (reduced stealth). Install xvfb for headful-on-virtual-display.",
          );
        }
        if (proxyTzMismatch(config.env.proxy, config.env.timezone) && !next.proxyTz) {
          next = { ...next, proxyTz: true };
          notes.push(
            "note: OBU_PROXY is set but OBU_TZ is not: the page-visible timezone will not match the proxy's region. Set OBU_TZ (e.g. `America/New_York`) to match the proxy.",
          );
        }
        if (facts.stealthInjectFailed && !next.inject) {
          next = { ...next, inject: true };
          notes.push(
            "note: the stealth injection failed to register on this browser (see server stderr): pages may observe unpatched CDP artifacts.",
          );
        }
        if (facts.uaOverrideFailed && !next.ua) {
          next = { ...next, ua: true };
          notes.push(
            "note: the User-Agent override failed: this headless browser may still report 'HeadlessChrome' to pages.",
          );
        }
      } else if (next.rbNote !== undefined) {
        notes.push(next.rbNote);
        next = { ...next, rbNote: undefined };
      }

      if (facts.launchedNoSandbox && !next.noSandbox) {
        next = { ...next, noSandbox: true };
        notes.push(
          "note: Chrome is running with --no-sandbox (sandboxed startup failed: root or restricted container); the renderer sandbox is OFF.",
        );
      }

      return [notes, next];
    });
  }).pipe(Effect.withSpan("Alerts.pendingNotes"));

  const setRbNote = (note: string) =>
    Ref.update(state, (current) => ({ ...current, rbNote: note })).pipe(
      Effect.withSpan("Alerts.setRbNote"),
    );

  const resetGlAlert = Ref.update(state, (current) => ({ ...current, gl: false }));

  return Alerts.of({
    pendingNotes,
    setRbNote,
    resetGlAlert,
  });
});

export const layer = Layer.effect(Alerts, make);
