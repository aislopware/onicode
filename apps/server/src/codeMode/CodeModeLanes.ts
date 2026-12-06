import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import type { ExecContext } from "./CodeModeContext.ts";

export type LaneKey =
  | "builtins"
  | "waits"
  | "fds"
  | "fetches"
  | `browser:${ThreadId}:${string}`
  | `device:${string}:${string}`
  | "desktop-focus";

/**
 * Per exec: `Promise.all` over waits never serialises behind another exec's permits. Fetches
 * hold up to 12 MiB of body each on the host, so few run at once.
 */
const EXEC_LANE_PERMITS = { builtins: 12, waits: 32, fds: 32, fetches: 4 } as const;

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
  // Surface lanes are server-wide, one permit each, owned by the UI adapter that takes them.
  const surfaceLanes = new Map<string, Semaphore.Semaphore>();
  const laneFor = (ctx: ExecContext, key: LaneKey) => {
    if (!isExecLane(key)) {
      let lane = surfaceLanes.get(key);
      if (lane === undefined) {
        lane = Semaphore.makeUnsafe(1);
        surfaceLanes.set(key, lane);
      }
      return lane;
    }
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
      return yield* laneFor(ctx, key).withPermits(1)(effect);
    }),
  });
});

export const layer = Layer.effect(CodeModeLanes, make);
