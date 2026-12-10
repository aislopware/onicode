import { type ImageRef, type OniError, oniError } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  type FullObservation,
  isUnchanged,
  type LocatorExpr,
  type NotToggled,
  type RefusalCode,
  type Surface,
  type TextMatch,
  type UiNode,
} from "../expression.ts";
import { MAX_OBSERVED_NODES, validateExpr } from "../match.ts";
import { compileRegex, normalizeWhiteSpace } from "../text.ts";
import { describeExpr } from "./describe.ts";
import type { ReadWhat, UiAction, UiDriver } from "./UiDriver.ts";

const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_EXPECT_TIMEOUT_MS = 5_000;
/** The longest single `observe` wait, so a stalled driver is re-polled. */
const MAX_OBSERVE_WAIT_MS = 8_000;
/** Playwright's retry pacing after an actionability refusal; the last value repeats. */
const REFUSAL_BACKOFF_MS: ReadonlyArray<number> = [0, 20, 100, 100, 500];
const STALE_LIMIT = 3;
const CANDIDATE_LIMIT = 5;
const DIAGNOSTICS_TIMEOUT_MS = 500;
const DIAGNOSTICS_REASONS = new Set<string>([
  "LOCATOR_NOT_FOUND",
  "NOT_ACTIONABLE",
  "ASSERTION_FAILED",
  "upstream_timeout",
]);

export type ReadKind =
  | "textContent"
  | "innerText"
  | "allTextContents"
  | "inputValue"
  | "isChecked"
  | "isEnabled"
  | "isVisible"
  | "count"
  | "all"
  | "boundingBox";

export type ExpectPredicate =
  | { readonly kind: "toBeVisible" }
  | { readonly kind: "toBeHidden" }
  | { readonly kind: "toBeEnabled" }
  | { readonly kind: "toBeChecked"; readonly checked?: boolean }
  | { readonly kind: "toHaveText"; readonly m: TextMatch }
  | { readonly kind: "toContainText"; readonly m: TextMatch }
  | { readonly kind: "toHaveValue"; readonly m: TextMatch }
  | { readonly kind: "toHaveCount"; readonly n: number };

export interface WaitOptions {
  readonly timeoutMs?: number;
  /** The exec's own deadline on the same `Clock`; the wait never outlives it. */
  readonly execEndAt?: number;
}

export interface ExpectOptions extends WaitOptions {
  readonly not?: boolean;
}

/** Actions each surface can dispatch (design §6); anything else fails before dispatch. */
const SURFACE_ACTIONS: Record<Surface, ReadonlySet<UiAction>> = {
  browser: new Set<UiAction>([
    "click",
    "dblclick",
    "hover",
    "fill",
    "pressSequentially",
    "press",
    "check",
    "uncheck",
    "selectOption",
    "setInputFiles",
    "scrollIntoView",
    "scrollUntilVisible",
  ]),
  device: new Set<UiAction>([
    "click",
    "dblclick",
    "fill",
    "pressSequentially",
    "press",
    "check",
    "uncheck",
    "scrollIntoView",
    "scrollUntilVisible",
  ]),
  desktop: new Set<UiAction>([
    "click",
    "dblclick",
    "fill",
    "pressSequentially",
    "press",
    "check",
    "uncheck",
    "selectOption",
    "scrollIntoView",
    "scrollUntilVisible",
  ]),
};

const SCROLLS = new Set<UiAction>(["scrollIntoView", "scrollUntilVisible"]);
const NO_VISIBLE_CHECK = new Set<UiAction>([
  "setInputFiles",
  "scrollIntoView",
  "scrollUntilVisible",
]);
const NO_ENABLED_CHECK = new Set<UiAction>([
  "hover",
  "setInputFiles",
  "scrollIntoView",
  "scrollUntilVisible",
]);

const REFUSAL_WHY: Record<RefusalCode, string> = {
  NODE_STALE: "stale",
  COVERED: "covered",
  MOVING: "moving",
  DISABLED: "disabled",
  NOT_EDITABLE: "not_editable",
  OUTSIDE_VIEWPORT: "outside_viewport",
};

/** `press` args: the key, `{ key }`, or a script's `[key, options?]`. */
const isEnterKey = (args: unknown): boolean => {
  if (Array.isArray(args)) return isEnterKey(args[0]);
  const key =
    typeof args === "string"
      ? args
      : typeof args === "object" && args !== null && "key" in args
        ? (args as { readonly key: unknown }).key
        : undefined;
  return key === "Enter" || key === "Return";
};

/** The host checks of §1.5 step 3; the reason (`data.why`) when one fails. */
const hostCheck = (
  driver: UiDriver,
  surface: Surface,
  action: UiAction,
  args: unknown,
  node: UiNode,
): string | undefined => {
  if (node.h === undefined) return "not_addressable";
  if (!NO_VISIBLE_CHECK.has(action) && !node.visible) return "hidden";
  if (!NO_ENABLED_CHECK.has(action) && node.disabled) return "disabled";
  const needsEditable =
    action === "fill" ||
    action === "pressSequentially" ||
    (surface === "device" && action === "press" && isEnterKey(args));
  if (needsEditable && !node.editable) return "not_editable";
  if (
    surface === "device" &&
    !SCROLLS.has(action) &&
    driver.insideViewport !== undefined &&
    !driver.insideViewport(node)
  )
    return "outside_viewport";
  return undefined;
};

const candidatesOf = (nodes: ReadonlyArray<UiNode>) =>
  nodes.slice(0, CANDIDATE_LIMIT).map((node) => ({
    role: node.role,
    name: node.name,
    ...(node.box === undefined ? {} : { box: node.box }),
  }));

const ambiguous = (expr: LocatorExpr, observation: FullObservation): OniError =>
  oniError(
    "conflict",
    `${describeExpr(expr)} resolved to ${observation.total} elements; a locator for one element must match exactly one. Narrow it, or add .first() when either will do.`,
    { reason: "LOCATOR_AMBIGUOUS", data: { candidates: candidatesOf(observation.nodes) } },
  );

/** Why a use that needs one element refuses `observation`, if it does. */
const strictViolation = (expr: LocatorExpr, observation: FullObservation): OniError | undefined => {
  if (observation.total > 1) return ambiguous(expr, observation);
  const frame = observation.ambiguousFrame;
  if (frame === undefined) return undefined;
  return oniError(
    "conflict",
    `${describeExpr({ steps: expr.steps.slice(0, frame.step) })} resolved to ${frame.total} elements; contentFrame() needs exactly one. Narrow it, or add .first() before .contentFrame().`,
    { reason: "LOCATOR_AMBIGUOUS", data: { candidates: [] } },
  );
};

/** Terminal, as Playwright's "Clicking the checkbox did not change its state". */
const notToggled = (
  expr: LocatorExpr,
  action: UiAction,
  failure: NotToggled,
  observation: FullObservation,
): OniError =>
  oniError(
    "conflict",
    `${describeExpr(expr)}: the click for ${action} was sent, but the checked state did not change. It was not clicked again; check the control's state before retrying.`,
    {
      reason: "NOT_ACTIONABLE",
      data: {
        why: "not_toggled",
        dispatched: failure.dispatched,
        candidates: candidatesOf(observation.nodes),
      },
    },
  );

/**
 * A device or desktop row with no checked state would be clicked with no way to tell the result.
 * The browser is left to obu, which retargets a label to its control as Playwright does.
 */
const notCheckable = (
  expr: LocatorExpr,
  action: UiAction,
  observation: FullObservation,
): OniError | undefined =>
  (action === "check" || action === "uncheck") &&
  expr.surface !== "browser" &&
  observation.nodes[0]?.checked === undefined
    ? oniError(
        "conflict",
        `${describeExpr(expr)} exposes no checked state, so ${action} cannot tell what a click would do; it was not clicked. Use click() if a click is what you want.`,
        {
          reason: "NOT_ACTIONABLE",
          data: {
            why: "not_checkable",
            dispatched: "no",
            candidates: candidatesOf(observation.nodes),
          },
        },
      )
    : undefined;

const badLocator = (expr: LocatorExpr, why: string): OniError =>
  oniError("invalid_arguments", `${describeExpr(expr)}: ${why}`, { reason: "bad_locator" });

const nodeUnstable = (expr: LocatorExpr): OniError =>
  oniError(
    "unavailable",
    `${describeExpr(expr)} kept going stale while it was used; the page keeps replacing it.`,
    { reason: "node_unstable" },
  );

const deadlineOf = Effect.fnUntraced(function* (options: WaitOptions, fallbackMs: number) {
  const now = yield* Clock.currentTimeMillis;
  const own = now + (options.timeoutMs ?? fallbackMs);
  return options.execEndAt === undefined ? own : Math.min(own, options.execEndAt);
});

const remainingUntil = Effect.fnUntraced(function* (deadline: number) {
  return deadline - (yield* Clock.currentTimeMillis);
});

const CROSS_ORIGIN_HINT =
  "contentFrame() reached a cross-origin frame, which locators cannot enter; use page.obu.* (see, evaluate) on its page.";

const notFound = Effect.fnUntraced(function* (driver: UiDriver, expr: LocatorExpr) {
  const last = yield* driver.observe(expr, { waitMs: 0, nearest: true });
  const nearest = isUnchanged(last) ? [] : (last.nearest ?? []);
  const crossOrigin = !isUnchanged(last) && last.crossOriginFrame === true;
  return yield* oniError(
    "not_found",
    `${describeExpr(expr)} matched no element.${crossOrigin ? ` ${CROSS_ORIGIN_HINT}` : ""}`,
    {
      reason: "LOCATOR_NOT_FOUND",
      data: { nearest, ...(crossOrigin ? { hint: CROSS_ORIGIN_HINT } : {}) },
    },
  );
});

const textMatches = (m: TextMatch, value: string, mode: "full" | "contain" | "value") => {
  if ("re" in m) {
    const re = compileRegex(m);
    re.lastIndex = 0;
    return re.test(value);
  }
  if (mode === "value") return value === m.s;
  const wanted = normalizeWhiteSpace(m.s);
  return mode === "full" ? value === wanted : value.includes(wanted);
};

const STRICT_PREDICATES = new Set<ExpectPredicate["kind"]>([
  "toBeVisible",
  "toBeHidden",
  "toBeEnabled",
  "toBeChecked",
  "toHaveText",
  "toContainText",
  "toHaveValue",
]);

const describeMatch = (m: TextMatch) => ("s" in m ? JSON.stringify(m.s) : `/${m.re}/${m.flags}`);

const expectedOf = (predicate: ExpectPredicate, not: boolean) => {
  const body = (() => {
    switch (predicate.kind) {
      case "toBeChecked":
        return `toBeChecked({ checked: ${predicate.checked ?? true} })`;
      case "toHaveText":
      case "toContainText":
      case "toHaveValue":
        return `${predicate.kind}(${describeMatch(predicate.m)})`;
      case "toHaveCount":
        return `toHaveCount(${predicate.n})`;
      default:
        return `${predicate.kind}()`;
    }
  })();
  return not ? `not.${body}` : body;
};

/** Whether the predicate holds on this observation, and what was seen. */
const evaluatePredicate = (
  predicate: ExpectPredicate,
  observation: FullObservation,
): { readonly holds: boolean; readonly actual: string } => {
  const node = observation.nodes[0];
  if (predicate.kind === "toHaveCount")
    return { holds: observation.total === predicate.n, actual: `${observation.total} elements` };
  if (predicate.kind === "toBeHidden") {
    if (node === undefined) return { holds: true, actual: "no element" };
    return { holds: !node.visible, actual: node.visible ? "visible" : "hidden" };
  }
  if (node === undefined) return { holds: false, actual: "no element" };
  switch (predicate.kind) {
    case "toBeVisible":
      return { holds: node.visible, actual: node.visible ? "visible" : "hidden" };
    case "toBeEnabled":
      return { holds: !node.disabled, actual: node.disabled ? "disabled" : "enabled" };
    case "toBeChecked": {
      const want = predicate.checked ?? true;
      return {
        holds: node.checked === want,
        actual: node.checked === undefined ? "not checkable" : `checked: ${node.checked}`,
      };
    }
    case "toHaveText":
      return {
        holds: textMatches(predicate.m, node.text, "full"),
        actual: JSON.stringify(node.text),
      };
    case "toContainText":
      return {
        holds: textMatches(predicate.m, node.text, "contain"),
        actual: JSON.stringify(node.text),
      };
    case "toHaveValue":
      return {
        holds: node.value !== undefined && textMatches(predicate.m, node.value, "value"),
        actual: node.value === undefined ? "no value" : JSON.stringify(node.value),
      };
  }
};

const isPartial = (observation: FullObservation) =>
  observation.truncated === true || observation.degraded !== undefined;

const partialActual = (observation: FullObservation) =>
  observation.degraded !== undefined ? `degraded: ${observation.degraded}` : "tree truncated";

export class LocatorEngine extends Context.Service<
  LocatorEngine,
  {
    /** §1.5 action loop; returns the driver's readback. Holds the surface lane for the whole loop. */
    readonly act: (
      driver: UiDriver,
      expr: LocatorExpr,
      action: UiAction,
      args: unknown,
      options?: WaitOptions,
    ) => Effect.Effect<unknown, OniError>;
    /** One observe, then the read on the single match. Takes no lane. */
    readonly read: (
      driver: UiDriver,
      expr: LocatorExpr,
      kind: ReadKind,
    ) => Effect.Effect<unknown, OniError>;
    /** Retrying assertion; holds only the `waits` lane. */
    readonly expect: (
      driver: UiDriver,
      expr: LocatorExpr,
      predicate: ExpectPredicate,
      options?: ExpectOptions,
    ) => Effect.Effect<void, OniError>;
    readonly screenshot: (driver: UiDriver, expr: LocatorExpr) => Effect.Effect<ImageRef, OniError>;
  }
>()("@onicode/locator-engine/engine/LocatorEngine") {}

export const make = LocatorEngine.of({
  act: Effect.fn("LocatorEngine.act")(function* (driver, expr, action, args, options = {}) {
    const invalid = validateExpr(expr, expr.surface);
    if (invalid !== undefined) return yield* badLocator(expr, invalid);
    if (!SURFACE_ACTIONS[expr.surface].has(action))
      return yield* oniError(
        "invalid_arguments",
        `${action} is not available on the ${expr.surface} surface.`,
        { reason: "unsupported_action" },
      );
    const deadline = yield* deadlineOf(options, DEFAULT_ACTION_TIMEOUT_MS);
    const loop = Effect.gen(function* () {
      let sinceRev: string | undefined;
      let lastWhy: string | undefined;
      let lastNodes: ReadonlyArray<UiNode> = [];
      let everMatched = false;
      let staleRev: string | undefined;
      let staleCount = 0;
      let refusals = 0;
      for (;;) {
        const remaining = yield* remainingUntil(deadline);
        if (remaining <= 0) break;
        const observation = yield* driver.observe(expr, {
          ...(sinceRev === undefined ? {} : { sinceRev }),
          waitMs: Math.min(remaining, MAX_OBSERVE_WAIT_MS),
        });
        if (isUnchanged(observation)) continue;
        const violation = strictViolation(expr, observation);
        if (violation !== undefined) return yield* violation;
        const node = observation.nodes[0];
        const searchesItself =
          expr.surface === "device" && action === "scrollUntilVisible" && node === undefined;
        if (node === undefined && !searchesItself) {
          sinceRev = observation.rev;
          continue;
        }
        if (node !== undefined) {
          everMatched = true;
          lastNodes = observation.nodes;
          const why = hostCheck(driver, expr.surface, action, args, node);
          if (why !== undefined) {
            lastWhy = why;
            sinceRev = observation.rev;
            continue;
          }
          const uncheckable = notCheckable(expr, action, observation);
          if (uncheckable !== undefined) return yield* uncheckable;
        }
        const outcome = yield* driver.perform(expr, node?.h, action, args).pipe(
          Effect.map((result) => ({ _tag: "Done" as const, result })),
          Effect.catchTags({
            Refusal: (refusal) => Effect.succeed(refusal),
            NotToggled: (failure) => Effect.fail(notToggled(expr, action, failure, observation)),
          }),
        );
        if (outcome._tag === "Done") return outcome.result.readback;
        lastWhy = REFUSAL_WHY[outcome.code];
        if (outcome.code === "NODE_STALE") {
          staleCount = staleRev === observation.rev ? staleCount + 1 : 1;
          staleRev = observation.rev;
          if (staleCount >= STALE_LIMIT) return yield* nodeUnstable(expr);
          sinceRev = undefined;
          continue;
        }
        staleCount = 0;
        // A refusal is often about something outside the matched node (an overlay, an
        // animation), which no rev change would report, so re-observe at once after a backoff.
        sinceRev = undefined;
        const backoff = REFUSAL_BACKOFF_MS[Math.min(refusals, REFUSAL_BACKOFF_MS.length - 1)] ?? 0;
        refusals++;
        const left = yield* remainingUntil(deadline);
        if (backoff > 0) yield* Effect.sleep(Math.min(backoff, Math.max(left, 0)));
      }
      if (everMatched)
        return yield* oniError(
          "conflict",
          `${describeExpr(expr)} matched an element that never became actionable for ${action}${lastWhy === undefined ? "" : ` (${lastWhy})`}.`,
          {
            reason: "NOT_ACTIONABLE",
            data: { why: lastWhy ?? "hidden", candidates: candidatesOf(lastNodes) },
          },
        );
      return yield* notFound(driver, expr);
    });
    return yield* withFailureDiagnostics(driver, expr, driver.withSurfaceLane(expr.root, loop));
  }),

  read: Effect.fn("LocatorEngine.read")(function* (driver, expr, kind) {
    const invalid = validateExpr(expr, expr.surface);
    if (invalid !== undefined) return yield* badLocator(expr, invalid);
    if (kind === "allTextContents" && driver.readAll !== undefined) {
      return yield* driver.readAll(expr, "textContent");
    }
    const observeNow = Effect.gen(function* () {
      const observation = yield* driver.observe(expr, { waitMs: 0 });
      // Without sinceRev a driver never answers unchanged; treat one as an empty match.
      return isUnchanged(observation) ? { rev: observation.rev, total: 0, nodes: [] } : observation;
    });
    const observation = yield* observeNow;
    switch (kind) {
      case "count":
        return observation.total;
      case "all":
        return { count: observation.total };
      case "isVisible":
      case "isEnabled": {
        const violation = strictViolation(expr, observation);
        if (violation !== undefined) return yield* violation;
        const node = observation.nodes[0];
        if (node === undefined) return false;
        return kind === "isVisible" ? node.visible : !node.disabled;
      }
      case "allTextContents": {
        const values: Array<unknown> = [];
        for (let index = 0; index < observation.total; index++) {
          const node =
            index < MAX_OBSERVED_NODES
              ? observation.nodes[index]
              : yield* singleNode(driver, {
                  ...expr,
                  steps: [...expr.steps, { k: "nth", n: index }],
                });
          if (node === undefined) continue;
          values.push(
            node.h === undefined ? node.text : yield* readOnce(driver, expr, node.h, "textContent"),
          );
        }
        return values;
      }
      default: {
        const what: ReadWhat = kind === "isChecked" ? "checked" : kind;
        const first = yield* matchedNode(driver, expr, observation);
        if (first.h === undefined) return readObserved(first, what);
        return yield* driver.read(first.h, what).pipe(
          Effect.catchTags({
            Refusal: Effect.fn("LocatorEngine.readAgain")(function* () {
              const again = yield* matchedNode(driver, expr, yield* observeNow);
              if (again.h === undefined) return readObserved(again, what);
              return yield* readOnce(driver, expr, again.h, what);
            }),
          }),
        );
      }
    }
  }),

  expect: Effect.fn("LocatorEngine.expect")(function* (driver, expr, predicate, options = {}) {
    const invalid = validateExpr(expr, expr.surface);
    if (invalid !== undefined) return yield* badLocator(expr, invalid);
    const not = options.not === true;
    const deadline = yield* deadlineOf(options, DEFAULT_EXPECT_TIMEOUT_MS);
    const loop = Effect.gen(function* () {
      let sinceRev: string | undefined;
      let last: FullObservation | undefined;
      let lastActual = "no observation";
      for (;;) {
        const remaining = yield* remainingUntil(deadline);
        if (remaining <= 0) break;
        const observation = yield* driver.observe(expr, {
          ...(sinceRev === undefined ? {} : { sinceRev }),
          waitMs: Math.min(remaining, MAX_OBSERVE_WAIT_MS),
        });
        if (isUnchanged(observation)) continue;
        const violation = STRICT_PREDICATES.has(predicate.kind)
          ? strictViolation(expr, observation)
          : undefined;
        if (violation !== undefined) return yield* violation;
        last = observation;
        const { holds, actual } = evaluatePredicate(predicate, observation);
        lastActual = actual;
        const passes = not ? !holds : holds;
        // Absence never passes on a partial tree: what is missing may sit in the unseen part.
        const restsOnAbsence = predicate.kind === "toHaveCount" || observation.total === 0;
        if (passes && !(isPartial(observation) && restsOnAbsence)) return;
        sinceRev = observation.rev;
      }
      return yield* oniError(
        "conflict",
        `expect(${describeExpr(expr)}).${expectedOf(predicate, not)} failed.`,
        {
          reason: "ASSERTION_FAILED",
          data: {
            expected: expectedOf(predicate, not),
            actual: last !== undefined && isPartial(last) ? partialActual(last) : lastActual,
          },
        },
      );
    });
    return yield* withFailureDiagnostics(driver, expr, driver.withWaitsLane(loop));
  }),

  screenshot: Effect.fn("LocatorEngine.screenshot")(function* (driver, expr) {
    const invalid = validateExpr(expr, expr.surface);
    if (invalid !== undefined) return yield* badLocator(expr, invalid);
    const handle = yield* singleHandle(driver, expr);
    return yield* driver.screenshot({ root: expr.root, h: handle }).pipe(
      Effect.catchTags({
        Refusal: Effect.fn("LocatorEngine.screenshotAgain")(function* () {
          const again = yield* singleHandle(driver, expr);
          return yield* driver
            .screenshot({ root: expr.root, h: again })
            .pipe(Effect.catchTags({ Refusal: () => Effect.fail(nodeUnstable(expr)) }));
        }),
      }),
    );
  }),
});

/** The one node a strict use matched. */
const matchedNode = Effect.fnUntraced(function* (
  driver: UiDriver,
  expr: LocatorExpr,
  observation: FullObservation,
) {
  const violation = strictViolation(expr, observation);
  if (violation !== undefined) return yield* violation;
  const node = observation.nodes[0];
  if (node === undefined) return yield* notFound(driver, expr);
  return node;
});

/** A display-only node (a desktop observation) has no handle to read through: answer what was seen. */
const readObserved = (node: UiNode, what: ReadWhat): unknown => {
  switch (what) {
    case "textContent":
    case "innerText":
      return node.text;
    case "inputValue":
      return node.value ?? "";
    case "checked":
      return node.checked ?? false;
    case "boundingBox": {
      const box = node.box;
      return box === undefined ? null : { x: box[0], y: box[1], width: box[2], height: box[3] };
    }
  }
};

const handleOf = Effect.fnUntraced(function* (
  driver: UiDriver,
  expr: LocatorExpr,
  observation: FullObservation,
) {
  const node = yield* matchedNode(driver, expr, observation);
  if (node.h === undefined)
    return yield* oniError("conflict", `${describeExpr(expr)} cannot be addressed.`, {
      reason: "NOT_ACTIONABLE",
      data: { why: "not_addressable", candidates: candidatesOf(observation.nodes) },
    });
  return node.h;
});

const singleNode = Effect.fnUntraced(function* (driver: UiDriver, expr: LocatorExpr) {
  const observation = yield* driver.observe(expr, { waitMs: 0 });
  return isUnchanged(observation) ? undefined : observation.nodes[0];
});

const singleHandle = Effect.fnUntraced(function* (driver: UiDriver, expr: LocatorExpr) {
  const observation = yield* driver.observe(expr, { waitMs: 0 });
  return yield* handleOf(
    driver,
    expr,
    isUnchanged(observation) ? { rev: observation.rev, total: 0, nodes: [] } : observation,
  );
});

const readOnce = (driver: UiDriver, expr: LocatorExpr, handle: string, what: ReadWhat) =>
  driver
    .read(handle, what)
    .pipe(Effect.catchTags({ Refusal: () => Effect.fail(nodeUnstable(expr)) }));

const attachDiagnostics = Effect.fnUntraced(function* (
  driver: UiDriver,
  expr: LocatorExpr,
  error: OniError,
) {
  const fetchDiagnostics = driver.diagnostics;
  if (
    fetchDiagnostics === undefined ||
    error.reason === undefined ||
    !DIAGNOSTICS_REASONS.has(error.reason)
  )
    return yield* error;
  const diagnostics = yield* Effect.suspend(() => fetchDiagnostics(expr.root)).pipe(
    Effect.timeoutOption(DIAGNOSTICS_TIMEOUT_MS),
    Effect.map(Option.getOrUndefined),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => Effect.undefined,
    ),
  );
  if (diagnostics === undefined) return yield* error;
  const data =
    typeof error.data === "object" && error.data !== null && !Array.isArray(error.data)
      ? { ...(error.data as Record<string, unknown>), diagnostics }
      : error.data === undefined
        ? { diagnostics }
        : { value: error.data, diagnostics };
  return yield* oniError(error.code, error.message, {
    reason: error.reason,
    ...(error.tool === undefined ? {} : { tool: error.tool }),
    ...(error.hint === undefined ? {} : { hint: error.hint }),
    data,
  });
});

const withFailureDiagnostics = <A, R>(
  driver: UiDriver,
  expr: LocatorExpr,
  effect: Effect.Effect<A, OniError, R>,
) => effect.pipe(Effect.catch((error) => attachDiagnostics(driver, expr, error)));

export const layer = Layer.succeed(LocatorEngine, make);
