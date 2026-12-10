import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as CdpClient from "../cdp/CdpClient.ts";
import { firstPageTarget } from "../cdp/discovery.ts";
import { stringAt } from "../cdp/json.ts";
import * as WsTransport from "../cdp/transports/WsTransport.ts";
import type { GlStage, HostLaunchMemory } from "../core/HostLaunchMemory.ts";
import {
  GL_PROBE_ONCE_EXPR,
  type GlLive,
  type OnceReply,
  type WorkerEvidence,
  extractOnceReply,
  probeGlLive,
} from "../stealth/gpu.ts";

export {
  GL_PROBE_ONCE_EXPR,
  type GlLive,
  type OnceReply,
  type WorkerEvidence,
  extractOnceReply,
  probeGlLive,
};

/** In-page warm-up WebGL probe (up to 70 × 40ms = 2.8s) matching Rust `browser/probe.rs`. */
export const GL_PROBE_WARM_EXPR =
  "(async()=>{for(let i=0;i<70;i++){try{var c=document.createElement('canvas');var g=c.getContext('webgl');if(g){var e=g.getExtension('WEBGL_debug_renderer_info');return e?String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)):String(g.getParameter(g.RENDERER));}}catch(err){}await new Promise(r=>setTimeout(r,40));}return '';})()";

type WarmOutcome =
  | { readonly _tag: "Live"; readonly renderer: string }
  | { readonly _tag: "ConfirmedEmpty" }
  | { readonly _tag: "Transient" };

// Untraced: called inside probeGlWs's span.
const probeGlWsOnce = Effect.fnUntraced(function* (base: string): Effect.fn.Return<WarmOutcome> {
  const target = yield* Effect.result(firstPageTarget(base));
  if (Result.isFailure(target) || target.success.webSocketDebuggerUrl === undefined) {
    return { _tag: "Transient" };
  }
  const wsUrl = target.success.webSocketDebuggerUrl;
  const pageUrl = target.success.url;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const transport = yield* Effect.result(WsTransport.connect(wsUrl));
      if (Result.isFailure(transport)) return { _tag: "Transient" } satisfies WarmOutcome;
      const client = yield* CdpClient.make(transport.success);

      if (pageUrl !== "about:blank") {
        yield* client.send("Page.navigate", { url: "about:blank" }).pipe(Effect.ignore);
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const evaluated = yield* Effect.result(
          client.send(
            "Runtime.evaluate",
            {
              expression: GL_PROBE_WARM_EXPR,
              returnByValue: true,
              awaitPromise: true,
            },
            { timeoutMs: 5_000 },
          ),
        );
        if (Result.isSuccess(evaluated)) {
          const renderer = stringAt(evaluated.success, "result", "value");
          if (renderer !== undefined) {
            return renderer.length === 0
              ? ({ _tag: "ConfirmedEmpty" } satisfies WarmOutcome)
              : ({ _tag: "Live", renderer } satisfies WarmOutcome);
          }
        }
        if (attempt === 0) yield* Effect.sleep(Duration.millis(150));
      }
      return { _tag: "Transient" } satisfies WarmOutcome;
    }),
  );
});

/** Probes WebGL over the WS debug endpoint, retrying once on transient connection errors only. */
export const probeGlWs = Effect.fn("glProbe.probeGlWs")(function* (base: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = yield* probeGlWsOnce(base);
    if (outcome._tag === "Live") {
      const renderer: string | undefined = outcome.renderer;
      return renderer;
    }
    if (outcome._tag === "ConfirmedEmpty") {
      const none: string | undefined = undefined;
      return none;
    }
    if (attempt === 0) yield* Effect.sleep(Duration.millis(250));
  }
  const none: string | undefined = undefined;
  return none;
});

/** Looks up the host-learned GL stage and hardware info for `chromePath` + display mode (7-day software TTL). */
export const preferredGlInfoFor = Effect.fn("glProbe.preferredGlInfoFor")(function* (
  memory: HostLaunchMemory["Service"],
  chromePath: string,
  headful: boolean,
) {
  const chromeMtime = yield* memory.chromeMtime(chromePath);
  return yield* memory.lookup({ chromePath, chromeMtime, headful });
});

/** Persists a working GL stage into `knowledge/host_launch.json` via `HostLaunchMemory`. */
export const recordWorkingGlStage = Effect.fn("glProbe.recordWorkingGlStage")(function* (
  memory: HostLaunchMemory["Service"],
  chromePath: string,
  headful: boolean,
  stage: GlStage,
  hardware: boolean,
  renderer?: string,
) {
  const chromeMtime = yield* memory.chromeMtime(chromePath);
  yield* memory.record({ chromePath, chromeMtime, headful }, stage, hardware, renderer);
});
