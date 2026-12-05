import { normalizeWhiteSpace } from "./dom/vendor/playwright/stringUtils.ts";

export { normalizeWhiteSpace };

export type TextMatch = { readonly s: string } | { readonly re: string; readonly flags: string };

/** Playwright's `ElementText`: the raw concatenated text and its whitespace-normalised form. */
export interface ElementText {
  readonly full: string;
  readonly normalized: string;
}

export const elementTextOf = (full: string): ElementText => ({
  full,
  normalized: normalizeWhiteSpace(full),
});

export type TextMatcherKind = "regex" | "strict" | "lax";

export interface TextMatcher {
  readonly kind: TextMatcherKind;
  readonly matches: (text: ElementText) => boolean;
}

/** Throws a `SyntaxError` for a pattern or flags the engine cannot compile. */
export const compileRegex = (m: { readonly re: string; readonly flags: string }): RegExp =>
  new RegExp(m.re, m.flags);

const testRegex = (re: RegExp, value: string) => {
  re.lastIndex = 0;
  return re.test(value);
};

/**
 * Playwright's `internal:text` matcher (`getByText`, `getByLabel`, `filter({ hasText })`): a
 * regex tests the raw text, a string is a case-insensitive substring of the normalised text, and
 * `exact` compares the normalised text whole and case-sensitively.
 */
export const createTextMatcher = (m: TextMatch, exact: boolean): TextMatcher => {
  if ("re" in m) {
    const re = compileRegex(m);
    return { kind: "regex", matches: (text) => testRegex(re, text.full) };
  }
  const wanted = normalizeWhiteSpace(m.s);
  if (exact) return { kind: "strict", matches: (text) => text.normalized === wanted };
  const lower = wanted.toLowerCase();
  return { kind: "lax", matches: (text) => text.normalized.toLowerCase().includes(lower) };
};

/**
 * Playwright's `internal:attr` / `internal:testid` matcher over a raw attribute value: no
 * whitespace normalisation, case-insensitive substring unless `exact`.
 */
export const createAttributeMatcher = (
  m: TextMatch,
  exact: boolean,
): ((value: string) => boolean) => {
  if ("re" in m) {
    const re = compileRegex(m);
    return (value) => testRegex(re, value);
  }
  const wanted = m.s;
  if (exact) return (value) => value === wanted;
  const lower = wanted.toLowerCase();
  return (value) => value.toLowerCase().includes(lower);
};

/**
 * The `internal:role` name matcher over an already normalised accessible name. Playwright folds
 * case with `toUpperCase` here (`matchesAttributePart`), not `toLowerCase` as for text.
 */
export const createNameMatcher = (m: TextMatch, exact: boolean): ((name: string) => boolean) => {
  if ("re" in m) {
    const re = compileRegex(m);
    return (name) => testRegex(re, name);
  }
  const wanted = normalizeWhiteSpace(m.s);
  if (exact) return (name) => name === wanted;
  const upper = wanted.toUpperCase();
  return (name) => name.toUpperCase().includes(upper);
};

/** `1 - levenshtein / longer length`, over lower-cased normalised strings. */
export const nameSimilarity = (a: string, b: string): number => {
  const x = normalizeWhiteSpace(a).toLowerCase();
  const y = normalizeWhiteSpace(b).toLowerCase();
  const longer = Math.max(x.length, y.length);
  if (longer === 0) return 1;
  let previous = Array.from({ length: y.length + 1 }, (_, index) => index);
  for (let i = 1; i <= x.length; i++) {
    const current = [i];
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost);
    }
    previous = current;
  }
  return 1 - previous[y.length]! / longer;
};
