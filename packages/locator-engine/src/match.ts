import {
  kAriaCheckedRoles,
  kAriaExpandedRoles,
  kAriaLevelRoles,
  kAriaPressedRoles,
  kAriaSelectedRoles,
} from "./dom/vendor/playwright/roleUtils.ts";
import type {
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

/**
 * What the matcher reads from a surface's tree. The DOM view answers from the page, the tree
 * view from normalised device and desktop nodes. `scope === null` is the whole document.
 */
export interface NodeView<N> {
  /**
   * Every element under `scope`, `scope` excluded, in Playwright's query order: the light tree
   * in document order, then each open shadow root (the scope's own first) in host order.
   */
  readonly elements: (scope: N | null) => Iterable<N>;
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
  readonly css: (scope: N | null, selector: string) => Iterable<N>;
  readonly visible: (node: N) => boolean;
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

const BROWSER_ONLY_KINDS = new Set<Step<StepsExpr>["k"]>(["css", "altText", "title"]);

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

/**
 * Why an expression cannot be evaluated on `surface`, or `undefined` when it can. Mirrors the
 * checks Playwright makes when it parses the selector, so every failure is `bad_locator`.
 */
export const validateExpr = (expr: StepsExpr, surface: Surface): string | undefined => {
  const first = expr.steps[0];
  if (first === undefined) return "a locator needs at least one step";
  if (!QUERY_KINDS.has(first.k)) return `a locator cannot start with "${first.k}"`;
  for (const step of expr.steps) {
    if (surface !== "browser" && BROWSER_ONLY_KINDS.has(step.k))
      return `"${step.k}" locators work in the browser only`;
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
        for (const nested of [step.has, step.hasNot]) {
          if (nested === undefined) continue;
          const nestedBad = validateExpr(nested, surface);
          if (nestedBad !== undefined) return nestedBad;
        }
        break;
      }
      case "nth":
        if (!Number.isInteger(step.n)) return `"nth" takes an integer`;
        break;
      case "or":
      case "and": {
        const nestedBad = validateExpr(step.other, surface);
        if (nestedBad !== undefined) return nestedBad;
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

const elementMatchesText = <N>(
  view: NodeView<N>,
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

const queryStep = <N>(
  view: NodeView<N>,
  step: Exclude<Step<StepsExpr>, { readonly k: "filter" | "nth" | "or" | "and" }>,
  root: N | null,
): Array<N> => {
  switch (step.k) {
    case "role": {
      const includeHidden = step.includeHidden === true;
      const nameMatches =
        step.name === undefined ? undefined : createNameMatcher(step.name, step.exact === true);
      const result: Array<N> = [];
      for (const node of view.elements(root)) {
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
      if (root !== null) append(root);
      for (const node of view.elements(root)) append(node);
      return result;
    }
    case "label": {
      const matcher = createTextMatcher(step.m, step.exact === true);
      const result: Array<N> = [];
      for (const node of view.elements(root)) {
        if (view.labels(node).some((label) => matcher.matches(label))) result.push(node);
      }
      return result;
    }
    case "css":
      return [...view.css(root, step.selector)];
    default: {
      const attribute = ATTRIBUTE_OF[step.k];
      // Playwright's getByTestId is always exact; the others are lax unless asked.
      const exact = step.exact ?? step.k === "testId";
      const matches = createAttributeMatcher(step.m, exact);
      const result: Array<N> = [];
      for (const node of view.elements(root)) {
        const value = view.attribute(node, attribute);
        if (value !== null && matches(value)) result.push(node);
      }
      return result;
    }
  }
};

const queryAll = <N>(view: NodeView<N>, expr: StepsExpr, scope: N | null): Array<N> => {
  // `null` stands for the document root, which no filter keeps (Playwright's engines return []
  // for a non-element root) and no result contains.
  let roots: Array<N | null> = [scope];
  const elementsOf = (list: ReadonlyArray<N | null>) => list.filter((node) => node !== null);
  for (const step of expr.steps) {
    switch (step.k) {
      case "nth": {
        const n = step.n === -1 ? roots.length - 1 : step.n;
        roots = roots.slice(n, n + 1);
        break;
      }
      case "and": {
        const current = new Set(roots);
        roots = queryAll(view, step.other, scope).filter((node) => current.has(node));
        break;
      }
      case "or": {
        const other = queryAll(view, step.other, scope);
        roots = view.sortInDocumentOrder(new Set([...elementsOf(roots), ...other]));
        break;
      }
      case "filter": {
        let kept = elementsOf(roots);
        // Playwright's client `filter()` drops a falsy `hasText`/`hasNotText`, so "" filters nothing.
        if (step.hasText !== undefined && !isEmptyString(step.hasText)) {
          const matcher = createTextMatcher(step.hasText, false);
          kept = kept.filter((node) => matcher.matches(view.text(node)));
        }
        if (step.hasNotText !== undefined && !isEmptyString(step.hasNotText)) {
          const matcher = createTextMatcher(step.hasNotText, false);
          kept = kept.filter((node) => !matcher.matches(view.text(node)));
        }
        const has = step.has;
        if (has !== undefined) kept = kept.filter((node) => queryAll(view, has, node).length > 0);
        const hasNot = step.hasNot;
        if (hasNot !== undefined)
          kept = kept.filter((node) => queryAll(view, hasNot, node).length === 0);
        const visible = step.visible;
        if (visible !== undefined) kept = kept.filter((node) => view.visible(node) === visible);
        roots = kept;
        break;
      }
      default: {
        const next = new Set<N>();
        for (const root of roots) {
          for (const node of queryStep(view, step, root)) next.add(node);
        }
        roots = [...next];
      }
    }
  }
  return elementsOf(roots);
};

/**
 * The nodes `expr` matches under `scope` (the whole tree when omitted), in Playwright's result
 * order. Call `validateExpr` first: an invalid expression may throw here.
 */
export const evaluate = <N>(
  view: NodeView<N>,
  expr: StepsExpr,
  scope: N | null = null,
): ReadonlyArray<N> => queryAll(view, expr, scope);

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
export const nearestNodes = <N>(
  view: NodeView<N>,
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
}): string =>
  digestString(
    JSON.stringify([
      input.total,
      input.truncated === true,
      input.degraded ?? null,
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
}): FullObservation => ({
  rev: observationRev(input),
  total: input.total,
  nodes: input.nodes,
  ...(input.nearest === undefined ? {} : { nearest: input.nearest }),
  ...(input.truncated === undefined ? {} : { truncated: input.truncated }),
  ...(input.degraded === undefined ? {} : { degraded: input.degraded }),
});
