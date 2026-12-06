import { parentElementOrShadowHost } from "./vendor/playwright/domUtils.ts";
import * as css from "./vendor/playwright/cssTokenizer.ts";
import { sortInDOMOrder } from "./vendor/playwright/sortInDOMOrder.ts";

type QueryRoot = Document | Element | ShadowRoot;
type Combinator = "" | ">" | "+" | "~";

/** One compound selector and the combinator to the next one, as Playwright's `CSSComplexSelector` holds them. */
interface Compound {
  readonly css: string;
  readonly combinator: Combinator;
}
type Complex = ReadonlyArray<Compound>;

const SCOPE = ":scope";

/**
 * Splits a selector list into complex selectors and those into compounds, at top-level commas,
 * whitespace and `>`, `+`, `~`. A leading combinator gets a `:scope` compound, as Playwright's
 * `parseCSS` gives it. Compounds stay native CSS; the browser throws for one it cannot parse.
 */
const parseSelectorList = (selector: string): ReadonlyArray<Complex> => {
  const list: Array<Complex> = [];
  let complex: Array<Compound> = [];
  let current = "";
  let combinator: Combinator | undefined;
  let spaced = false;
  let depth = 0;
  const closeCompound = (next: Combinator) => {
    complex.push({ css: current, combinator: next });
    current = "";
  };
  const closeComplex = () => {
    if (current === "") throw new SyntaxError(`"${selector}" is not a valid selector`);
    closeCompound("");
    list.push(complex);
    complex = [];
    combinator = undefined;
    spaced = false;
  };
  for (const token of css.tokenize(selector)) {
    if (token instanceof css.EOFToken) break;
    if (depth === 0) {
      if (token instanceof css.CommaToken) {
        closeComplex();
        continue;
      }
      if (token instanceof css.WhitespaceToken) {
        spaced = current !== "" || complex.length > 0;
        continue;
      }
      if (
        token instanceof css.DelimToken &&
        (token.value === ">" || token.value === "+" || token.value === "~")
      ) {
        if (combinator !== undefined)
          throw new SyntaxError(`"${selector}" is not a valid selector`);
        if (current === "" && complex.length === 0) current = SCOPE;
        combinator = token.value;
        continue;
      }
      if (current !== "" && (spaced || combinator !== undefined)) closeCompound(combinator ?? "");
      spaced = false;
      combinator = undefined;
    }
    if (
      token instanceof css.FunctionToken ||
      token instanceof css.OpenParenToken ||
      token instanceof css.OpenSquareToken
    )
      depth++;
    else if (token instanceof css.CloseParenToken || token instanceof css.CloseSquareToken) depth--;
    current += token.toSource();
  }
  if (combinator !== undefined) throw new SyntaxError(`"${selector}" is not a valid selector`);
  closeComplex();
  return list;
};

/** Playwright's `_queryCSS`: light matches first, then each open shadow root, recursively. */
export const queryDeep = (root: QueryRoot, selector: string, out: Array<Element>) => {
  for (const element of root.querySelectorAll(selector)) out.push(element);
  if ("shadowRoot" in root && root.shadowRoot) queryDeep(root.shadowRoot, selector, out);
  for (const element of root.querySelectorAll("*")) {
    if (element.shadowRoot) queryDeep(element.shadowRoot, selector, out);
  }
};

interface Context {
  /** Where parent and sibling walks stop; never matched itself. */
  readonly scope: QueryRoot;
  /** What `:scope` names. */
  readonly scopeElement: Element | undefined;
}

const matchesCompound = (element: Element, compound: Compound, context: Context) => {
  if (element === context.scope) return false;
  if (compound.css === SCOPE) return element === context.scopeElement;
  return element.matches(compound.css);
};

const parentIn = (element: Element, context: Context) =>
  element === context.scope ? undefined : parentElementOrShadowHost(element);

const previousIn = (element: Element, context: Context) =>
  element === context.scope ? undefined : (element.previousElementSibling ?? undefined);

/** Playwright's `_matchesParents`: combinators walk through shadow hosts and stop at the scope. */
const matchesParents = (
  element: Element,
  complex: Complex,
  index: number,
  context: Context,
): boolean => {
  if (index < 0) return true;
  const compound = complex[index]!;
  const step = compound.combinator === ">" || compound.combinator === "" ? parentIn : previousIn;
  if (compound.combinator === ">" || compound.combinator === "+") {
    const next = step(element, context);
    return (
      next !== undefined &&
      matchesCompound(next, compound, context) &&
      matchesParents(next, complex, index - 1, context)
    );
  }
  for (let next = step(element, context); next !== undefined; next = step(next, context)) {
    if (matchesCompound(next, compound, context)) {
      if (matchesParents(next, complex, index - 1, context)) return true;
      if (complex[index - 1]!.combinator === compound.combinator) break;
    }
  }
  return false;
};

const queryComplex = (root: QueryRoot, complex: Complex): Array<Element> => {
  const usesScope = complex.some((compound) => compound.css === SCOPE);
  const rootElement = root.nodeType === 1 ? (root as Element) : undefined;
  // Playwright's `_expandContextForScopeMatching`: the walk may reach the scope element itself.
  const context: Context = {
    scope: usesScope && rootElement ? (parentElementOrShadowHost(rootElement) ?? root) : root,
    scopeElement:
      rootElement ?? (root.nodeType === 9 ? (root as Document).documentElement : undefined),
  };
  const last = complex[complex.length - 1]!;
  const candidates: Array<Element> = [];
  if (last.css === SCOPE) {
    if (context.scopeElement !== undefined) candidates.push(context.scopeElement);
  } else queryDeep(context.scope, last.css, candidates);
  return candidates.filter(
    (element) =>
      element !== context.scope &&
      (last.css !== SCOPE || element === context.scopeElement) &&
      matchesParents(element, complex, complex.length - 2, context),
  );
};

/**
 * Playwright's `css` engine over standard CSS: the last compound is queried through every open
 * shadow root, then the rest is matched outwards through shadow hosts, never past the scope. A
 * list is the union of its selectors in document order. Playwright's own extensions
 * (`:has-text`, `:visible`, …) are not standard CSS and throw.
 */
export const queryCss = (root: QueryRoot, selector: string): Array<Element> => {
  const list = parseSelectorList(selector);
  if (list.length === 1) return queryComplex(root, list[0]!);
  return sortInDOMOrder(list.flatMap((complex) => queryComplex(root, complex)));
};
