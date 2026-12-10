import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import { CdpSession } from "../cdp/CdpSession.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { stringAt } from "../cdp/json.ts";

export interface AutoAttachConfig {
  readonly workerScript: string | undefined;
  readonly fullScript: string | undefined;
  readonly timezone: string | undefined;
  readonly locale: string | undefined;
}

const EMULATED_TARGETS: ReadonlySet<string> = new Set([
  "worker",
  "shared_worker",
  "service_worker",
  "iframe",
  "oopif",
]);

// Untraced: per-target handler forked from the auto-attach event loop.
const handleAttachedTarget = Effect.fnUntraced(function* (
  parent: CdpSession,
  targetType: string,
  sessionId: string,
  config: AutoAttachConfig,
  debug: boolean,
) {
  const child = CdpSession.child(parent.client, sessionId);
  const isServiceWorker = targetType === "service_worker";

  if (isServiceWorker) {
    const resumed = yield* Effect.result(
      child.send("Runtime.runIfWaitingForDebugger", undefined, 5_000),
    );
    if (debug) {
      yield* Effect.logDebug(
        `[workers] resume(sw-first) ${targetType}: ${Result.isSuccess(resumed) ? "ok" : resumed.failure.message}`,
      );
    }
  }

  if (EMULATED_TARGETS.has(targetType)) {
    if (config.timezone !== undefined) {
      yield* child
        .send("Emulation.setTimezoneOverride", { timezoneId: config.timezone }, 3_000)
        .pipe(Effect.ignore);
    }
    if (config.locale !== undefined) {
      yield* child
        .send("Emulation.setLocaleOverride", { locale: config.locale }, 3_000)
        .pipe(Effect.ignore);
    }
  }

  if (targetType === "worker" || targetType === "shared_worker") {
    if (config.workerScript !== undefined && config.workerScript.length > 0) {
      const evaluated = yield* Effect.result(
        child.send(
          "Runtime.evaluate",
          { expression: config.workerScript, returnByValue: true },
          5_000,
        ),
      );
      if (debug) {
        yield* Effect.logDebug(
          `[workers] eval ${targetType}: ${Result.isSuccess(evaluated) ? "ok" : evaluated.failure.message}`,
        );
      }
    }
  } else if (targetType === "service_worker") {
    if (config.workerScript !== undefined && config.workerScript.length > 0) {
      const evaluated = yield* Effect.result(
        child.send(
          "Runtime.evaluate",
          { expression: config.workerScript, returnByValue: true },
          3_000,
        ),
      );
      if (debug) {
        yield* Effect.logDebug(
          `[workers] eval ${targetType}: ${Result.isSuccess(evaluated) ? "ok" : evaluated.failure.message}`,
        );
      }
    }
  } else if (targetType === "iframe" || targetType === "oopif") {
    if (config.fullScript !== undefined && config.fullScript.length > 0) {
      yield* child
        .send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: config.fullScript, runImmediately: true },
          5_000,
        )
        .pipe(Effect.ignore);
      yield* child
        .send("Runtime.evaluate", { expression: config.fullScript, returnByValue: true }, 5_000)
        .pipe(Effect.ignore);
    }
  }

  // Always resume non-service-worker targets: an unresumed waitForDebuggerOnStart target stays frozen.
  if (!isServiceWorker) {
    const resumed = yield* Effect.result(
      child.send("Runtime.runIfWaitingForDebugger", undefined, 5_000),
    );
    if (debug) {
      yield* Effect.logDebug(
        `[workers] resume ${targetType}: ${Result.isSuccess(resumed) ? "ok" : resumed.failure.message}`,
      );
    }
  }

  if (targetType === "worker" || targetType === "service_worker") {
    yield* parent.client
      .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 3_000 })
      .pipe(Effect.ignore);
  }
});

/**
 * Enables flat `Target.setAutoAttach` (subscribing BEFORE sending so existing targets are never missed)
 * and forks a scoped loop that patches and resumes every attached worker and OOPIF.
 */
export const startAutoAttach = Effect.fn("stealth.startAutoAttach")(function* (
  session: CdpSession,
  configRef: Ref.Ref<AutoAttachConfig>,
  options?: { readonly debug?: boolean | undefined },
): Effect.fn.Return<Fiber.Fiber<void>, never, Scope.Scope> {
  const debug = options?.debug === true;
  const subscription = yield* session.subscribe;
  const handlers = yield* FiberSet.make<void>();
  yield* session
    .send("Target.setAutoAttach", {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: true,
    })
    .pipe(Effect.ignore);

  return yield* Effect.forkScoped(
    Effect.gen(function* () {
      while (true) {
        const next = yield* Effect.result(subscription.recv);
        if (Result.isFailure(next)) break;
        const event = next.success;
        if (event === Lagged) {
          if (debug) yield* Effect.logDebug("[workers] LAGGED events dropped");
          continue;
        }
        if (event.method !== "Target.attachedToTarget") continue;
        const sessionId = stringAt(event.params, "sessionId") ?? "";
        if (sessionId.length === 0) continue;
        const targetType = stringAt(event.params, "targetInfo", "type") ?? "";
        if (debug) yield* Effect.logDebug(`[workers] attach type=${targetType} sid=${sessionId}`);
        const snapshot = yield* Ref.get(configRef);
        yield* FiberSet.run(
          handlers,
          handleAttachedTarget(session, targetType, sessionId, snapshot, debug),
        );
      }
    }),
  );
});
