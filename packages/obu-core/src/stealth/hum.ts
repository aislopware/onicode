import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { at } from "../cdp/json.ts";
import type { BehavioralProfile } from "../core/Behavior.ts";
import type { RngState } from "../core/Rng.ts";
import { logNormal } from "./biometrics.ts";

export const IDLE_THRESHOLD_MS = 3_000;
export const IDLE_STOP_MS = 90_000;
export const HUM_POLL_INTERVAL_MS = 2_000;

export interface HumState {
  readonly isBusy: () => boolean;
  readonly lastActionEpochMs: () => number;
  readonly getLastMouse: () => readonly [number, number] | undefined;
  readonly setLastMouse: (pos: readonly [number, number]) => void;
  readonly isEnabled?: () => boolean;
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

const extractViewport = (reply: unknown): readonly [number, number] | undefined => {
  const value = at(reply, "result", "value");
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const width = value[0];
  const height = value[1];
  if (typeof width !== "number" || typeof height !== "number") return undefined;
  return width >= 60 && height >= 60 ? [width, height] : undefined;
};

// Untraced: long-lived background loop; individual ticks must not accumulate spans.
const humLoop = Effect.fnUntraced(function* (
  session: CdpSession,
  state: HumState,
  profile: BehavioralProfile,
  rng: RngState,
) {
  const isEnabled = state.isEnabled ?? (() => true);
  let mx = 0;
  let my = 0;
  let placed = false;
  let vw = 960;
  let vh = 540;
  let cycle = 0;

  while (true) {
    yield* Effect.sleep(Duration.millis(HUM_POLL_INTERVAL_MS));
    if (session.isClosed()) break;
    if (state.isBusy() || !isEnabled()) continue;

    const last = state.lastActionEpochMs();
    if (last === 0) continue;
    const now = yield* Clock.currentTimeMillis;
    const elapsed = Math.max(0, now - last);
    if (elapsed < IDLE_THRESHOLD_MS || elapsed > IDLE_STOP_MS) continue;

    cycle = (cycle + 1) >>> 0;
    if (cycle === 1 || cycle % 12 === 0) {
      const probed = yield* Effect.result(
        session.evalIsolated("[window.innerWidth, window.innerHeight]", {
          returnByValue: true,
          awaitPromise: false,
          timeoutMs: 3_000,
        }),
      );
      if (Result.isSuccess(probed)) {
        const dims = extractViewport(probed.success);
        if (dims !== undefined) {
          vw = dims[0];
          vh = dims[1];
        }
      } else if (probed.failure._tag === "CdpClosed") {
        break;
      }
    }

    if (state.isBusy() || !isEnabled() || session.isClosed()) continue;

    const known = state.getLastMouse();
    if (known !== undefined) {
      mx = known[0];
      my = known[1];
    } else if (!placed) {
      mx = 20 + rng.uniform() * Math.max(vw - 40, 1);
      my = 20 + rng.uniform() * Math.max(vh - 40, 1);
    }
    placed = true;

    const jx = rng.range(-6, 6);
    const jy = rng.range(-6, 6);
    const xmax = Math.max(vw - 20, 21);
    const ymax = Math.max(vh - 20, 21);
    const newX = Math.round(clamp(mx + jx, 20, xmax));
    const newY = Math.round(clamp(my + jy, 20, ymax));

    if (known === undefined || known[0] !== newX || known[1] !== newY) {
      const dmx = known === undefined ? jx : Math.round(newX - known[0]);
      const dmy = known === undefined ? jy : Math.round(newY - known[1]);
      const sent = yield* Effect.result(
        session.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            x: newX,
            y: newY,
            movementX: dmx,
            movementY: dmy,
          },
          3_000,
        ),
      );
      if (Result.isSuccess(sent)) {
        if (!state.isBusy()) {
          state.setLastMouse([newX, newY]);
          mx = newX;
          my = newY;
        }
      } else if (sent.failure._tag === "CdpClosed") {
        break;
      }
    }

    yield* Effect.sleep(logNormal(rng, profile.humIntervalMs, 0.5));
  }
});

/** Forks the idle-hum micro-movement fiber into the current scope. */
export const startHum = (
  session: CdpSession,
  state: HumState,
  profile: BehavioralProfile,
  rng: RngState,
): Effect.Effect<Fiber.Fiber<void>, never, Scope.Scope> =>
  Effect.forkScoped(humLoop(session, state, profile, rng));
