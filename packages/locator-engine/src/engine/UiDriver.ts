import type { ImageRef, OniError } from "@onicode/contracts";
import type * as Effect from "effect/Effect";

import type {
  LocatorExpr,
  NotToggled,
  Observation,
  Refusal,
  RootRef,
  UiNode,
} from "../expression.ts";

export type UiAction =
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "pressSequentially"
  | "press"
  | "check"
  | "uncheck"
  | "selectOption"
  | "setInputFiles"
  | "scrollIntoView"
  | "scrollUntilVisible";

export type ReadWhat = "textContent" | "innerText" | "inputValue" | "boundingBox" | "checked";

export interface PerformResult {
  readonly readback?: unknown;
  readonly navigated?: boolean;
  readonly dialog?: { readonly type: string; readonly message: string };
}

/**
 * Driver failures carry an `OniError` code and reason (§1.6); a `Refusal` dispatched nothing; a
 * `NotToggled` dispatched a click that did not change the checked state.
 */
export type UiDriverError = OniError;

/**
 * The per-exec port an op's `run` builds over its surface (§1.3). It names no server type: the
 * adapter closes it over the exec's context, media and lanes.
 */
export interface UiDriver {
  readonly observe: (
    expr: LocatorExpr,
    options: { readonly sinceRev?: string; readonly waitMs: number; readonly nearest?: boolean },
  ) => Effect.Effect<Observation, UiDriverError>;
  /** `h` is undefined only for device `scrollUntilVisible` with no match yet. */
  readonly perform: (
    expr: LocatorExpr,
    h: string | undefined,
    action: UiAction,
    args: unknown,
  ) => Effect.Effect<PerformResult, Refusal | NotToggled | UiDriverError>;
  /** The full, uncapped value. */
  readonly read: (h: string, what: ReadWhat) => Effect.Effect<unknown, Refusal | UiDriverError>;
  readonly readAll?: (
    expr: LocatorExpr,
    what: "textContent",
  ) => Effect.Effect<ReadonlyArray<string | null>, OniError>;
  readonly screenshot: (target: {
    readonly root: RootRef;
    readonly h?: string;
    readonly fullPage?: boolean;
  }) => Effect.Effect<ImageRef, Refusal | UiDriverError>;
  readonly withSurfaceLane: <A, E, R>(
    root: RootRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly withWaitsLane: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Device only: whether a matched node lies inside the screen's viewport, checked on the host
   * before every action but the two scrolls (§1.5 step 3).
   */
  readonly insideViewport?: (node: UiNode) => boolean;
  /** Best-effort snapshot context attached under `error.data.diagnostics` on locator failure. */
  readonly diagnostics?: (
    root: RootRef,
  ) => Effect.Effect<Readonly<Record<string, unknown>> | undefined>;
}
