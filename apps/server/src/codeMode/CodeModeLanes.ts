import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import type { ExecContext } from "./CodeModeContext.ts";

export type LaneKey =
  | "builtins"
  | "waits"
  | `browser:${ThreadId}:${string}`
  | `device:${string}:${string}`
  | "desktop-focus";

/** Per exec: `Promise.all` over waits never serialises behind another exec's permits. */
const EXEC_LANE_PERMITS = { builtins: 12, waits: 32 } as const;

const isExecLane = (key: LaneKey): key is keyof typeof EXEC_LANE_PERMITS =>
  key in EXEC_LANE_PERMITS;

export class CodeModeLanes extends Context.Service<
  CodeModeLanes,
  {
    readonly withLane: <A, E, R>(
      ctx: ExecContext,
      key: LaneKey,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("onicode/codeMode/CodeModeLanes") {}

const make = Effect.sync(() => {
  // Keyed by the exec's context object, so an ended exec's lanes go with it.
  const execLanes = new WeakMap<ExecContext, Map<string, Semaphore.Semaphore>>();
  // Surface lanes are server-wide, one permit each, owned by the UI adapter that takes them. A
  // lane lives while a call holds or waits on it, so closed tabs and gone devices leave none.
  const surfaceLanes = new Map<string, { readonly lane: Semaphore.Semaphore; users: number }>();
  const withSurfaceLane = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let held = surfaceLanes.get(key);
        if (held === undefined) {
          held = { lane: Semaphore.makeUnsafe(1), users: 0 };
          surfaceLanes.set(key, held);
        }
        held.users += 1;
        return held;
      }),
      (held) => held.lane.withPermits(1)(effect),
      (held) =>
        Effect.sync(() => {
          held.users -= 1;
          if (held.users === 0) surfaceLanes.delete(key);
        }),
    );
  const execLaneFor = (ctx: ExecContext, key: keyof typeof EXEC_LANE_PERMITS) => {
    let lanes = execLanes.get(ctx);
    if (lanes === undefined) {
      lanes = new Map();
      execLanes.set(ctx, lanes);
    }
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = Semaphore.makeUnsafe(EXEC_LANE_PERMITS[key]);
      lanes.set(key, lane);
    }
    return lane;
  };
  return CodeModeLanes.of({
    withLane: Effect.fn("CodeModeLanes.withLane")(function* <A, E, R>(
      ctx: ExecContext,
      key: LaneKey,
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* isExecLane(key)
        ? execLaneFor(ctx, key).withPermits(1)(effect)
        : withSurfaceLane(key, effect);
    }),
  });
});

export const layer = Layer.effect(CodeModeLanes, make);
