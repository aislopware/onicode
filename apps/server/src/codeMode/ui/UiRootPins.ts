import { type ExecId, type OniError, oniError, type ThreadId } from "@onicode/contracts";
import type {
  LocatorExpr,
  RootRef,
  ScriptLocatorExpr,
  ScriptRootRef,
  Step,
  TextMatch,
} from "@onicode/locator-engine/expression";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { ExecContext } from "../CodeModeContext.ts";
import * as HubExecControl from "../HubExecControl.ts";

/** Resolves a pinned root (`page`, `screen`) the first time an exec uses its pin. */
export type ResolveRoot = (
  root: Extract<ScriptRootRef, { readonly pin: number }>,
) => Effect.Effect<RootRef, OniError>;

export class UiRootPins extends Context.Service<
  UiRootPins,
  {
    /**
     * The exec's binding for `root`: the first op on a pin resolves it, racing ops await that one
     * resolution, later ops reuse it. A failed resolution is not pinned.
     */
    readonly resolve: (
      ctx: ExecContext,
      root: ScriptRootRef,
      resolveRoot: ResolveRoot,
    ) => Effect.Effect<RootRef, OniError>;
    /** Fails `bad_locator` unless the nested root resolves to `outer`. */
    readonly sameRoot: (
      ctx: ExecContext,
      outer: RootRef,
      inner: ScriptRootRef,
      resolveRoot: ResolveRoot,
    ) => Effect.Effect<void, OniError>;
  }
>()("onicode/codeMode/ui/UiRootPins") {}

const sameTextMatch = (a: TextMatch | undefined, b: TextMatch | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : "s" in a
      ? "s" in b && a.s === b.s
      : !("s" in b) && a.re === b.re && a.flags === b.flags;

const rootsEqual = (a: RootRef, b: RootRef): boolean => {
  if (a.threadId !== b.threadId) return false;
  switch (a.kind) {
    case "page":
      return b.kind === "page" && a.tab === b.tab;
    case "screen":
      return b.kind === "screen" && a.hostId === b.hostId && a.deviceId === b.deviceId;
    case "app":
      return (
        b.kind === "app" &&
        a.app === b.app &&
        sameTextMatch(a.window, b.window) &&
        a.modal === b.modal &&
        a.menuBar === b.menuBar
      );
  }
};

const ENDED_KEPT_PER_THREAD = 64;

const otherRoot = (outer: RootRef) =>
  oniError(
    "invalid_arguments",
    "A nested locator must use the same page, screen or app as the outer one.",
    {
      reason: "bad_locator",
      data: { root: outer.kind },
    },
  );

const make = Effect.gen(function* () {
  const hub = yield* HubExecControl.HubExecControl;
  const execs = new Map<ExecId, Map<number, Deferred.Deferred<RootRef, OniError>>>();
  const ended = new Map<ThreadId, Set<ExecId>>();

  yield* hub.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (event._tag === "ThreadEnded") {
          ended.delete(event.threadId);
          return;
        }
        // Only an exec that pinned can still have a resolve in flight; the newest few suffice.
        if (!execs.delete(event.execId)) return;
        const ids = ended.get(event.threadId) ?? new Set<ExecId>();
        ids.add(event.execId);
        if (ids.size > ENDED_KEPT_PER_THREAD) ids.delete(ids.values().next().value!);
        ended.set(event.threadId, ids);
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  const resolve: UiRootPins["Service"]["resolve"] = Effect.fn("UiRootPins.resolve")(
    function* (ctx, root, resolveRoot) {
      if (root.kind === "app") return { ...root, threadId: ctx.threadId };
      // After the exec ended nothing is pinned, so a late resolve leaves no map behind.
      if (ended.get(ctx.threadId)?.has(ctx.execId) === true) return yield* resolveRoot(root);
      let pins = execs.get(ctx.execId);
      if (pins === undefined) {
        pins = new Map();
        execs.set(ctx.execId, pins);
      }
      const existing = pins.get(root.pin);
      if (existing !== undefined) {
        return yield* Deferred.await(existing).pipe(
          // The first op was interrupted before it resolved: resolve again.
          Effect.catchCauseIf(Cause.hasInterruptsOnly, () => resolve(ctx, root, resolveRoot)),
        );
      }
      const pinned = yield* Deferred.make<RootRef, OniError>();
      const exec = pins;
      exec.set(root.pin, pinned);
      const unpin = Effect.sync(() => {
        if (exec.get(root.pin) === pinned) exec.delete(root.pin);
      });
      const resolved = yield* resolveRoot(root).pipe(
        Effect.tapError((error) => unpin.pipe(Effect.andThen(Deferred.fail(pinned, error)))),
        Effect.onInterrupt(() => unpin.pipe(Effect.andThen(Deferred.interrupt(pinned)))),
      );
      yield* Deferred.succeed(pinned, resolved);
      return resolved;
    },
  );

  const sameRoot: UiRootPins["Service"]["sameRoot"] = Effect.fn("UiRootPins.sameRoot")(
    function* (ctx, outer, inner, resolveRoot) {
      if (inner.kind !== outer.kind) return yield* otherRoot(outer);
      const resolved = yield* resolve(ctx, inner, resolveRoot);
      if (!rootsEqual(outer, resolved)) return yield* otherRoot(outer);
    },
  );

  return UiRootPins.of({ resolve, sameRoot });
});

export const layer = Layer.effect(UiRootPins, make);

/**
 * A script's locator with every root resolved: the outer one through the exec's pins, each nested
 * one (`has`, `hasNot`, `or`, `and`) checked to resolve to the same root and surface.
 */
export const resolveLocator = Effect.fn("UiRootPins.resolveLocator")(function* (
  ctx: ExecContext,
  expr: ScriptLocatorExpr,
  resolveRoot: ResolveRoot,
) {
  const pins = yield* UiRootPins;
  const root = yield* pins.resolve(ctx, expr.root, resolveRoot);
  const nested = Effect.fn("UiRootPins.resolveNested")(function* (inner: ScriptLocatorExpr) {
    if (inner.surface !== expr.surface) return yield* otherRoot(root);
    yield* pins.sameRoot(ctx, root, inner.root, resolveRoot);
    return { surface: inner.surface, root, steps: yield* steps(inner.steps) } satisfies LocatorExpr;
  });
  const steps = (
    list: ReadonlyArray<Step<ScriptLocatorExpr>>,
  ): Effect.Effect<ReadonlyArray<Step<LocatorExpr>>, OniError> =>
    Effect.forEach(list, (step): Effect.Effect<Step<LocatorExpr>, OniError> => {
      switch (step.k) {
        case "filter":
          return Effect.gen(function* () {
            const { has, hasNot, ...rest } = step;
            return {
              ...rest,
              ...(has === undefined ? {} : { has: yield* nested(has) }),
              ...(hasNot === undefined ? {} : { hasNot: yield* nested(hasNot) }),
            };
          });
        case "or":
        case "and":
          return nested(step.other).pipe(Effect.map((other) => ({ k: step.k, other })));
        default:
          return Effect.succeed(step);
      }
    });
  return { surface: expr.surface, root, steps: yield* steps(expr.steps) } satisfies LocatorExpr;
});
