import {
  kAriaCheckedRoles,
  kAriaExpandedRoles,
  kAriaLevelRoles,
  kAriaPressedRoles,
  kAriaSelectedRoles,
} from "./dom/vendor/playwright/roleUtils.ts";
import type {
  AmbiguousFrame,
  FullObservation,
  NearestNode,
  Step,
  StepsExpr,
  Surface,
  TextMatch,
  UiNode,
} from "./expression.ts";
import {
  compileRegex,
  createAttributeMatcher,
  createNameMatcher,
  createTextMatcher,
  type ElementText,
  type TextMatcher,
  nameSimilarity,
  normalizeWhiteSpace,
} from "./text.ts";

/** Observation caps (§1.2): node list and per-node text. */
export const MAX_OBSERVED_NODES = 50;
export const MAX_NODE_TEXT = 4 * 1024;

export type AttributeName = "placeholder" | "alt" | "title" | "data-testid";

/** What `contentFrame()` finds behind one matched node. */
export type FrameEntry<S> =
  | { readonly kind: "document"; readonly document: S }
  /** A frame the matcher cannot enter, or one with no browsing context. */
  | { readonly kind: "cross-origin" | "detached" }
  | { readonly kind: "not-a-frame"; readonly tag: string };

/**
 * What the matcher reads from a surface's tree. The DOM view answers from the page, the tree
 * view from normalised device and desktop nodes. `scope === null` is the whole document; `S` is
 * a frame's content document, which only the DOM view has.
 */
export interface NodeView<N, S extends object = never> {
  /**
   * Every element under `scope`, `scope` excluded, in Playwright's query order: the light tree
   * in document order, then each open shadow root (the scope's own first) in host order.
   */
  readonly elements: (scope: N | S | null) => Iterable<N>;
  /** Light-tree containment, not shadow-aware, as Playwright's lax-text shortcut uses it. */
  readonly contains: (ancestor: N, node: N) => boolean;
  readonly sortInDocumentOrder: (nodes: Iterable<N>) => Array<N>;
  /** The ARIA role, or `""` for none. */
  readonly role: (node: N) => string;
  readonly hiddenForAria: (node: N) => boolean;
  readonly accessibleName: (node: N, includeHidden: boolean) => string;
  readonly checked: (node: N) => boolean | "mixed";
  readonly pressed: (node: N) => boolean | "mixed";
  readonly selected: (node: N) => boolean;
  readonly expanded: (node: N) => boolean | undefined;
  readonly level: (node: N) => number;
  readonly disabled: (node: N) => boolean;
  readonly text: (node: N) => ElementText;
  /** Script, style and `<head>` content never matches text. */
  readonly skipForText: (node: N) => boolean;
  /** The text of each child element, then of the node's shadow root. */
  readonly textChildren: (node: N) => Iterable<ElementText>;
  readonly labels: (node: N) => ReadonlyArray<ElementText>;
  readonly attribute: (node: N, name: AttributeName) => string | null;
  /** Throws for a selector the surface cannot parse. */
  readonly css: (scope: N | S | null, selector: string) => Iterable<N>;
  readonly visible: (node: N) => boolean;
  readonly contentFrame?: (node: N) => FrameEntry<S>;
}

/** What one evaluation notes beside its matches. */
export interface EvaluateNote {
  ambiguousFrame?: AmbiguousFrame;
  /** A `contentFrame()` step met a frame the matcher cannot enter. */
  crossOriginFrame?: true;
}

const QUERY_KINDS = new Set<Step<StepsExpr>["k"]>([
  "role",
  "text",
  "label",
  "placeholder",
  "altText",
  "title",
  "testId",
  "css",
]);

const BROWSER_ONLY_KINDS = new Set<Step<StepsExpr>["k"]>(["css", "altText", "title", "frame"]);

const ROLE_STATE_ROLES = {
  checked: kAriaCheckedRoles,
  pressed: kAriaPressedRoles,
  selected: kAriaSelectedRoles,
  expanded: kAriaExpandedRoles,
  level: kAriaLevelRoles,
} as const;

const checkRegex = (m: TextMatch | undefined): string | undefined => {
  if (m === undefined || !("re" in m)) return undefined;
  try {
    compileRegex(m);
    return undefined;
  } catch (error) {
    return `invalid regular expression /${m.re}/${m.flags}: ${error instanceof Error ? error.message : String(error)}`;
  }
};

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) =>
    sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
};

/**
 * A nested locator as Playwright evaluates it: when its steps up to its last `contentFrame()` are
 * the outer locator's first steps, they are dropped, so `frame.getByRole("row").filter({ has:
 * frame.getByText("x") })` searches inside the frame.
 */
const nestedIn = (
  outer: ReadonlyArray<Step<StepsExpr>>,
  at: number,
  nested: StepsExpr,
): StepsExpr => {
  let last = -1;
  for (const [index, step] of nested.steps.entries()) if (step.k === "frame") last = index;
  if (last < 0 || last >= at) return nested;
  for (let index = 0; index <= last; index++)
    if (!sameValue(nested.steps[index], outer[index])) return nested;
  return { steps: nested.steps.slice(last + 1) };
};

/**
 * Why an expression cannot be evaluated on `surface`, or `undefined` when it can. Mirrors the
 * checks Playwright makes when it parses the selector, so every failure is `bad_locator`.
 * `nested`: the expression is a `has`, `hasNot`, `or` or `and` argument.
 */
export const validateExpr = (
  expr: StepsExpr,
  surface: Surface,
  nested = false,
): string | undefined => {
  const first = expr.steps[0];
  if (first === undefined) return "a locator needs at least one step";
  if (!QUERY_KINDS.has(first.k)) return `a locator cannot start with "${first.k}"`;
  for (const [index, step] of expr.steps.entries()) {
    if (surface !== "browser" && BROWSER_ONLY_KINDS.has(step.k))
      return step.k === "frame"
        ? "contentFrame() works in the browser only"
        : `"${step.k}" locators work in the browser only`;
    // cua-driver folds AXIdentifier and AutomationId into `label`; no row carries one on its own.
    if (surface === "desktop" && step.k === "testId")
      return "getByTestId does not work on the desktop: apps report no element identifiers there; use getByRole or getByLabel";
    switch (step.k) {
      case "role": {
        for (const [state, roles] of Object.entries(ROLE_STATE_ROLES)) {
          if (
            step[state as keyof typeof ROLE_STATE_ROLES] !== undefined &&
            !roles.includes(step.role)
          )
            return `"${state}" is only supported for roles: ${[...roles].sort().join(", ")}`;
        }
        if (step.level !== undefined && !Number.isInteger(step.level))
          return `"level" must be an integer`;
        const bad = checkRegex(step.name);
        if (bad !== undefined) return bad;
        break;
      }
      case "css":
        if (step.selector.trim() === "") return "a CSS selector must not be empty";
        break;
      case "filter": {
        const bad = checkRegex(step.hasText) ?? checkRegex(step.hasNotText);
        if (bad !== undefined) return bad;
        for (const inner of [step.has, step.hasNot]) {
          if (inner === undefined) continue;
          const nestedBad = validateExpr(nestedIn(expr.steps, index, inner), surface, true);
          if (nestedBad !== undefined) return nestedBad;
        }
        break;
      }
      case "nth":
        if (!Number.isInteger(step.n)) return `"nth" takes an integer`;
        break;
      case "or":
      case "and": {
        const nestedBad = validateExpr(nestedIn(expr.steps, index, step.other), surface, true);
        if (nestedBad !== undefined) return nestedBad;
        break;
      }
      case "frame": {
        // Playwright: "Frame locators are not allowed inside composite locators".
        if (nested) return "a frame locator is not allowed inside has, hasNot, or and and";
        const next = expr.steps[index + 1];
        if (next === undefined || !QUERY_KINDS.has(next.k))
          return "contentFrame() must be followed by a query such as getByRole or locator";
        break;
      }
      default: {
        const bad = checkRegex(step.m);
        if (bad !== undefined) return bad;
      }
    }
  }
  return undefined;
};

const isEmptyString = (m: TextMatch) => "s" in m && m.s === "";

const elementMatchesText = <N, S extends object>(
  view: NodeView<N, S>,
  node: N,
  matcher: TextMatcher,
): "none" | "self" | "selfAndChildren" => {
  if (view.skipForText(node)) return "none";
  if (!matcher.matches(view.text(node))) return "none";
  for (const child of view.textChildren(node)) {
    if (matcher.matches(child)) return "selfAndChildren";
  }
  return "self";
};

const ATTRIBUTE_OF = {
  placeholder: "placeholder",
  altText: "alt",
  title: "title",
  testId: "data-testid",
} as const;

/** One query step under `scope`; `self` is the scope element itself, which text may match. */
const queryStep = <N, S extends object>(
  view: NodeView<N, S>,
  step: Exclude<Step<StepsExpr>, { readonly k: "filter" | "nth" | "or" | "and" | "frame" }>,
  scope: N | S | null,
  self: N | undefined,
): Array<N> => {
  switch (step.k) {
    case "role": {
      const includeHidden = step.includeHidden === true;
      const nameMatches =
        step.name === undefined ? undefined : createNameMatcher(step.name, step.exact === true);
      const result: Array<N> = [];
      for (const node of view.elements(scope)) {
        if (view.role(node) !== step.role) continue;
        if (step.selected !== undefined && view.selected(node) !== step.selected) continue;
        if (step.checked !== undefined && view.checked(node) !== step.checked) continue;
        if (step.pressed !== undefined && view.pressed(node) !== step.pressed) continue;
        if (step.expanded !== undefined && view.expanded(node) !== step.expanded) continue;
        if (step.level !== undefined && view.level(node) !== step.level) continue;
        if (step.disabled !== undefined && view.disabled(node) !== step.disabled) continue;
        if (!includeHidden && view.hiddenForAria(node)) continue;
        if (
          nameMatches !== undefined &&
          !nameMatches(normalizeWhiteSpace(view.accessibleName(node, includeHidden)))
        )
          continue;
        result.push(node);
      }
      return result;
    }
    case "text": {
      const matcher = createTextMatcher(step.m, step.exact === true);
      const result: Array<N> = [];
      let lastDidNotMatchSelf: N | null = null;
      const append = (node: N) => {
        if (
          matcher.kind === "lax" &&
          lastDidNotMatchSelf !== null &&
          view.contains(lastDidNotMatchSelf, node)
        )
          return;
        const matches = elementMatchesText(view, node, matcher);
        if (matches === "none") lastDidNotMatchSelf = node;
        if (matches === "self") result.push(node);
      };
      if (self !== undefined) append(self);
      for (const node of view.elements(scope)) append(node);
      return result;
    }
    case "label": {
      const matcher = createTextMatcher(step.m, step.exact === true);
      const result: Array<N> = [];
      for (const node of view.elements(scope)) {
        if (view.labels(node).some((label) => matcher.matches(label))) result.push(node);
      }
      return result;
    }
    case "css":
      return [...view.css(scope, step.selector)];
    default: {
      const attribute = ATTRIBUTE_OF[step.k];
      // Playwright's getByTestId is always exact; the others are lax unless asked.
      const exact = step.exact ?? step.k === "testId";
      const matches = createAttributeMatcher(step.m, exact);
      const result: Array<N> = [];
      for (const node of view.elements(scope)) {
        const value = view.attribute(node, attribute);
        if (value !== null && matches(value)) result.push(node);
      }
      return result;
    }
  }
};

interface Base<N, S> {
  readonly scope: N | S | null;
  readonly self: N | undefined;
}

/**
 * Playwright's frame resolution: every match must be a frame, and the first with a browsing
 * context is entered, so one the matcher cannot enter (cross-origin) yields no matches.
 */
const enterFrame = <N, S extends object>(
  view: NodeView<N, S>,
  matches: ReadonlyArray<N>,
  step: number,
  note: EvaluateNote,
): S | undefined => {
  const contentFrame = view.contentFrame;
  if (contentFrame === undefined) throw new Error("contentFrame() works in the browser only");
  let entered: FrameEntry<S> | undefined;
  for (const node of matches) {
    const entry = contentFrame(node);
    if (entry.kind === "not-a-frame")
      throw new Error(
        `contentFrame() needs <iframe> or <frame> elements; the locator before it matched <${entry.tag}>`,
      );
    if (entered === undefined && entry.kind !== "detached") entered = entry;
  }
  if (matches.length > 1) note.ambiguousFrame ??= { step, total: matches.length };
  if (entered?.kind === "cross-origin") note.crossOriginFrame = true;
  return entered?.kind === "document" ? entered.document : undefined;
};

const queryAll = <N, S extends object>(
  view: NodeView<N, S>,
  expr: StepsExpr,
  start: Base<N, S>,
  note: EvaluateNote,
): Array<N> => {
  // Where `or` and `and` evaluate: the start, or the frame entered last (as Playwright does).
  let base = start;
  // What the next query step searches under, when not the matches so far.
  let scopes: ReadonlyArray<Base<N, S>> | undefined = [start];
  let roots: Array<N> = [];
  for (const [index, step] of expr.steps.entries()) {
    switch (step.k) {
      case "nth": {
        const n = step.n === -1 ? roots.length - 1 : step.n;
        roots = roots.slice(n, n + 1);
        break;
      }
      case "and": {
        const current = new Set(roots);
        const other = nestedIn(expr.steps, index, step.other);
        roots = queryAll(view, other, base, note).filter((node) => current.has(node));
        break;
      }
      case "or": {
        const other = queryAll(view, nestedIn(expr.steps, index, step.other), base, note);
        roots = view.sortInDocumentOrder(new Set([...roots, ...other]));
        break;
      }
      case "filter": {
        let kept = roots;
        // Playwright's client `filter()` drops a falsy `hasText`/`hasNotText`, so "" filters nothing.
        if (step.hasText !== undefined && !isEmptyString(step.hasText)) {
          const matcher = createTextMatcher(step.hasText, false);
          kept = kept.filter((node) => matcher.matches(view.text(node)));
        }
        if (step.hasNotText !== undefined && !isEmptyString(step.hasNotText)) {
          const matcher = createTextMatcher(step.hasNotText, false);
          kept = kept.filter((node) => !matcher.matches(view.text(node)));
        }
        const has = step.has && nestedIn(expr.steps, index, step.has);
        if (has !== undefined)
          kept = kept.filter(
            (node) => queryAll(view, has, { scope: node, self: node }, note).length > 0,
          );
        const hasNot = step.hasNot && nestedIn(expr.steps, index, step.hasNot);
        if (hasNot !== undefined)
          kept = kept.filter(
            (node) => queryAll(view, hasNot, { scope: node, self: node }, note).length === 0,
          );
        const visible = step.visible;
        if (visible !== undefined) kept = kept.filter((node) => view.visible(node) === visible);
        roots = kept;
        break;
      }
      case "frame": {
        const document = enterFrame(view, roots, index, note);
        if (document === undefined) return [];
        base = { scope: document, self: undefined };
        scopes = [base];
        roots = [];
        break;
      }
      default: {
        const next = new Set<N>();
        for (const { scope, self } of scopes ??
          roots.map((node) => ({ scope: node, self: node }))) {
          for (const node of queryStep(view, step, scope, self)) next.add(node);
        }
        roots = [...next];
        scopes = undefined;
      }
    }
  }
  return roots;
};

/**
 * The nodes `expr` matches under `scope` (the whole tree when omitted), in Playwright's result
 * order. Call `validateExpr` first: an invalid expression may throw here, and so does a
 * `contentFrame()` over an element that is no frame.
 */
export const evaluate = <N, S extends object = never>(
  view: NodeView<N, S>,
  expr: StepsExpr,
  scope: N | null = null,
  note: EvaluateNote = {},
): ReadonlyArray<N> => queryAll(view, expr, { scope, self: scope ?? undefined }, note);

const NEAREST_SCAN_LIMIT = 2_000;
const NEAREST_NAME_LIMIT = 200;

const targetOf = (expr: StepsExpr): { role?: string; name: string } => {
  for (let index = expr.steps.length - 1; index >= 0; index--) {
    const step = expr.steps[index];
    if (step === undefined) continue;
    if (step.k === "role") {
      const name = step.name === undefined ? "" : "s" in step.name ? step.name.s : step.name.re;
      return { role: step.role, name };
    }
    if (step.k === "css") return { name: "" };
    if ("m" in step) return { name: "s" in step.m ? step.m.s : step.m.re };
  }
  return { name: "" };
};

/**
 * Up to `limit` candidates for a locator that matched nothing: role-equal nodes first, then by
 * name similarity (normalised Levenshtein), then document order.
 */
export const nearestNodes = <N, S extends object>(
  view: NodeView<N, S>,
  expr: StepsExpr,
  limit = 5,
): ReadonlyArray<NearestNode> => {
  const target = targetOf(expr);
  const scored: Array<{
    role: string;
    name: string;
    roleEqual: number;
    score: number;
    order: number;
  }> = [];
  const seen = new Set<string>();
  let order = 0;
  for (const node of view.elements(null)) {
    if (order >= NEAREST_SCAN_LIMIT) break;
    const role = view.role(node);
    if (role === "" || role === "generic" || role === "none" || role === "presentation") continue;
    if (view.hiddenForAria(node)) continue;
    order++;
    const name = normalizeWhiteSpace(view.accessibleName(node, false)).slice(0, NEAREST_NAME_LIMIT);
    const key = `${role}\u0000${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    scored.push({
      role,
      name,
      roleEqual: target.role !== undefined && role === target.role ? 1 : 0,
      score: nameSimilarity(target.name, name),
      order,
    });
  }
  scored.sort((a, b) => b.roleEqual - a.roleEqual || b.score - a.score || a.order - b.order);
  return scored.slice(0, limit).map(({ role, name }) => ({ role, name }));
};

const FNV_OFFSET_LOW = 0x811c9dc5;
const FNV_OFFSET_HIGH = 0xcbf29ce4;

/** Two independent 32-bit FNV-1a lanes over the UTF-16 units, as 16 hex digits. */
const digestString = (value: string): string => {
  let low = FNV_OFFSET_LOW;
  let high = FNV_OFFSET_HIGH;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    low = Math.imul(low ^ unit, 0x01000193) >>> 0;
    high = Math.imul(high ^ (unit + 0x9e37), 0x01000193) >>> 0;
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
};

/**
 * The `rev` of an observation: a digest over the nodes without `h` and `box`, plus `total`,
 * `truncated` and `degraded`, so layout jitter alone never wakes a wait.
 */
const observationRev = (input: {
  readonly total: number;
  readonly nodes: ReadonlyArray<UiNode>;
  readonly truncated?: true;
  readonly degraded?: string;
  readonly ambiguousFrame?: AmbiguousFrame;
}): string =>
  digestString(
    JSON.stringify([
      input.total,
      input.truncated === true,
      input.degraded ?? null,
      input.ambiguousFrame?.total ?? null,
      input.nodes.map(({ h: _h, box: _box, ...rest }) => [
        rest.role,
        rest.name,
        rest.text,
        rest.value ?? null,
        rest.checked ?? null,
        rest.selected ?? null,
        rest.expanded ?? null,
        rest.pressed ?? null,
        rest.level ?? null,
        rest.disabled,
        rest.visible,
        rest.editable,
      ]),
    ]),
  );

/** Caps a node's text (4 KiB of UTF-16 units) without splitting a surrogate pair. */
export const capNodeText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, end);
};

/** Builds a full observation from the first matches (already capped) and the uncapped count. */
export const makeObservation = (input: {
  readonly total: number;
  readonly nodes: ReadonlyArray<UiNode>;
  readonly nearest?: ReadonlyArray<NearestNode>;
  readonly truncated?: true;
  readonly degraded?: string;
  readonly ambiguousFrame?: AmbiguousFrame;
  readonly crossOriginFrame?: true;
}): FullObservation => ({
  rev: observationRev(input),
  total: input.total,
  nodes: input.nodes,
  ...(input.nearest === undefined ? {} : { nearest: input.nearest }),
  ...(input.truncated === undefined ? {} : { truncated: input.truncated }),
  ...(input.degraded === undefined ? {} : { degraded: input.degraded }),
  ...(input.ambiguousFrame === undefined ? {} : { ambiguousFrame: input.ambiguousFrame }),
  ...(input.crossOriginFrame === undefined ? {} : { crossOriginFrame: input.crossOriginFrame }),
});
