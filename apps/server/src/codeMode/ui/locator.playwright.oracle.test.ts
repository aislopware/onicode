// Differential oracle for the page matcher (spec-ui §5): the `@onicode/locator-engine` bundle,
// run in an isolated world as obu runs it, against playwright-core's own locators.
import type { StepsExpr } from "@onicode/locator-engine/expression";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import {
  chromium,
  type Browser,
  type CDPSession,
  type FrameLocator,
  type Locator,
  type Page,
} from "playwright-core";
import { afterAll } from "vite-plus/test";

import SEEDS from "./locator.seed.json" with { type: "json" };

// Histories: a small DOM over a narrow vocabulary, so locators collide, and one locator.

const TAGS = [
  "div",
  "span",
  "p",
  "button",
  "a",
  "section",
  "ul",
  "li",
  "h2",
  "label",
  "input-text",
  "input-submit",
  "input-button",
  "input-checkbox",
  "img",
  "label-for",
  "labelledby",
  "iframe",
] as const;
type Tag = (typeof TAGS)[number];
// Common tags and roles weigh more, so a random locator usually finds something.
const COMMON_TAGS: Partial<Record<Tag, number>> = { button: 4, div: 3, span: 3, p: 2, a: 2, li: 2 };

// Elements that accept `attachShadow`.
const SHADOW_HOSTS = new Set<Tag>(["div", "span", "p", "section", "h2"]);

// Odd whitespace on purpose: runs, newlines, a no-break space and a zero-width space.
const TEXTS = [
  "Save",
  "Save draft",
  "  Add   to\n  cart  ",
  "Cancel",
  "OK",
  "Search products",
  "Sub​scribe",
  "Email",
  "save",
  "Save Save",
] as const;
const ATTRIBUTE_TEXTS = [
  "Save",
  "save",
  "Email",
  "Search products",
  "Add to cart",
  " OK ",
  "Cancel",
] as const;
const TEST_IDS = ["save", "Save", "cart", "email-field", "ok"] as const;
const ROLE_OVERRIDES = [
  "button",
  "link",
  "checkbox",
  "heading",
  "listitem",
  "option",
  "listbox",
  "none",
  "presentation",
  "region",
  "group",
  "textbox",
  "switch",
  "tab",
] as const;
const ARIA_STATES = [
  "aria-checked=true",
  "aria-checked=false",
  "aria-checked=mixed",
  "aria-pressed=true",
  "aria-pressed=false",
  "aria-expanded=true",
  "aria-expanded=false",
  "aria-selected=true",
  "aria-level=3",
  "aria-disabled=true",
] as const;
const HIDES = ["none", "hidden", "aria-hidden", "visibility", "display"] as const;
type Hide = (typeof HIDES)[number];

interface El {
  readonly tag: Tag;
  readonly text: string | null;
  readonly role: string | null;
  readonly aria: string | null;
  readonly ariaLabel: string | null;
  readonly title: string | null;
  readonly testId: string | null;
  readonly placeholder: string | null;
  readonly alt: string | null;
  readonly cls: string | null;
  readonly hide: Hide;
  readonly disabled: boolean;
  /** `checked` on a checkbox input. */
  readonly on: boolean;
  /** The text and children go into an open shadow root (shadow-capable tags only). */
  readonly shadow: boolean;
  readonly children: ReadonlyArray<El>;
}

const MATCH_STRINGS = [
  "Save",
  "save",
  "draft",
  "Add to cart",
  "add  to",
  "OK",
  "Search products",
  "Email",
  "Subscribe",
  "e",
  "Save draft",
  " save ",
  "",
] as const;
// Playwright's text regex matchers never reset `lastIndex`, so `g` and `y` would make its
// answer depend on call order; they are left out (spec-ui §1.4 resets it on our side).
const REGEXES = [
  "^Save$",
  "save",
  "cart",
  "^\\s*OK",
  "Sub.?scribe",
  "Search products",
  "draft|Cancel",
] as const;

type Tm =
  | { readonly kind: "s"; readonly value: string }
  | { readonly kind: "re"; readonly value: string; readonly flags: "" | "i" };

const QUERY_ROLES = [
  "button",
  "link",
  "checkbox",
  "heading",
  "listitem",
  "list",
  "option",
  "region",
  "textbox",
  "img",
  "generic",
  "group",
  "tab",
  "switch",
  "paragraph",
] as const;
const COMMON_ROLES: Partial<Record<(typeof QUERY_ROLES)[number], number>> = {
  button: 4,
  link: 2,
  listitem: 2,
  paragraph: 2,
};
// Every standard CSS shape the generator uses: plain compounds, each combinator, a list and a
// negation. Playwright's own CSS extensions (`:has-text`, `:visible`, …) are not ours to match.
const CSS_SELECTORS = [
  "button",
  "span",
  "input",
  ".c1",
  "[data-testid]",
  "li",
  "div > span",
  "section button",
  "div span",
  "p, span",
  "label input",
  "h2 + p",
  "span ~ button",
  "*",
  "[title]",
  "button:not([disabled])",
  "iframe",
] as const;

type RoleState =
  | {
      readonly key: "checked" | "pressed" | "selected" | "expanded" | "disabled";
      readonly value: boolean;
    }
  | { readonly key: "level"; readonly value: 1 | 2 | 3 };

type QueryStep =
  | {
      readonly k: "role";
      readonly role: string;
      readonly name: Tm | null;
      readonly exact: boolean;
      readonly state: RoleState | null;
      readonly includeHidden: boolean;
    }
  | {
      readonly k: "text" | "label" | "placeholder" | "altText" | "title";
      readonly m: Tm;
      readonly exact: boolean;
    }
  | { readonly k: "testId"; readonly m: Tm }
  | { readonly k: "css"; readonly selector: string };

interface Filter<Nested> {
  readonly k: "filter";
  readonly hasText: Tm | null;
  readonly hasNotText: Tm | null;
  readonly has: Nested | null;
  readonly hasNot: Nested | null;
  readonly visible: boolean | null;
}
type NthStep = { readonly k: "nth"; readonly n: 0 | 1 | 2 | -1 };
/** `contentFrame()` and the query after it, which Playwright's `FrameLocator` requires. */
type FrameStep = { readonly k: "frame"; readonly query: QueryStep };

/** A nested locator (`has`, `hasNot`, `or`, `and`): no further nesting. */
interface Inner {
  readonly first: QueryStep;
  readonly rest: ReadonlyArray<QueryStep | NthStep | Filter<never> | FrameStep>;
}
type OuterStep =
  | QueryStep
  | NthStep
  | Filter<Inner>
  | { readonly k: "or" | "and"; readonly other: Inner }
  | FrameStep;
interface Expr {
  readonly first: QueryStep;
  readonly rest: ReadonlyArray<OuterStep>;
}

interface LocatorHistory {
  readonly dom: ReadonlyArray<El>;
  readonly expr: Expr;
}

const weighted = <T extends string | boolean | null>(
  ...entries: ReadonlyArray<readonly [T, number]>
): fc.Arbitrary<T> =>
  fc.oneof(...entries.map(([value, weight]) => ({ arbitrary: fc.constant(value), weight })));

// One value in `oneIn`, otherwise null. (`fc.option`'s `freq` is the inverse: null one time in `freq`.)
const rarely = <T>(arbitrary: fc.Arbitrary<T>, oneIn = 4): fc.Arbitrary<T | null> =>
  fc.oneof({ weight: oneIn - 1, arbitrary: fc.constant(null) }, { weight: 1, arbitrary });

const elArb = (
  children: fc.Arbitrary<ReadonlyArray<El>>,
  tag: fc.Arbitrary<Tag> = weighted<Tag>(
    ...TAGS.map((name) => [name, COMMON_TAGS[name] ?? 1] as const),
  ),
): fc.Arbitrary<El> =>
  fc.record({
    tag,
    text: fc.option(fc.constantFrom(...TEXTS), { nil: null, freq: 3 }),
    role: rarely(fc.constantFrom(...ROLE_OVERRIDES), 5),
    aria: rarely(fc.constantFrom(...ARIA_STATES), 5),
    ariaLabel: rarely(fc.constantFrom(...ATTRIBUTE_TEXTS), 4),
    title: rarely(fc.constantFrom(...ATTRIBUTE_TEXTS), 5),
    testId: rarely(fc.constantFrom(...TEST_IDS), 4),
    placeholder: rarely(fc.constantFrom(...ATTRIBUTE_TEXTS), 5),
    alt: rarely(fc.constantFrom(...ATTRIBUTE_TEXTS), 5),
    cls: rarely(fc.constantFrom("c1", "c2"), 3),
    hide: weighted<Hide>(
      ["none", 12],
      ["hidden", 1],
      ["aria-hidden", 1],
      ["visibility", 1],
      ["display", 1],
    ),
    disabled: weighted<boolean>([false, 6], [true, 1]),
    on: fc.boolean(),
    shadow: weighted<boolean>([false, 4], [true, 1]),
    children,
  });

const leafArb = elArb(fc.array(fc.constant(null as never), { maxLength: 0 }));
const midArb = elArb(fc.array(leafArb, { maxLength: 5 }));
const topArb = elArb(fc.array(fc.oneof(leafArb, midArb), { maxLength: 5 }));

const tmArb: fc.Arbitrary<Tm> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("s" as const),
      value: fc.constantFrom(...MATCH_STRINGS),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("re" as const),
      value: fc.constantFrom(...REGEXES),
      flags: fc.constantFrom("" as const, "i" as const),
    }),
  },
);
const testIdTmArb: fc.Arbitrary<Tm> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("s" as const), value: fc.constantFrom(...TEST_IDS) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("re" as const),
      value: fc.constantFrom("^save$", "Save", "e"),
      flags: fc.constantFrom("" as const, "i" as const),
    }),
  },
);

const roleStateArb: fc.Arbitrary<RoleState> = fc.oneof(
  fc.record({
    key: fc.constantFrom(
      "checked" as const,
      "pressed" as const,
      "selected" as const,
      "expanded" as const,
      "disabled" as const,
    ),
    value: fc.boolean(),
  }),
  fc.record({
    key: fc.constant("level" as const),
    value: fc.constantFrom(1 as const, 2 as const, 3 as const),
  }),
);

const queryArb: fc.Arbitrary<QueryStep> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant("role" as const),
      role: weighted<(typeof QUERY_ROLES)[number]>(
        ...QUERY_ROLES.map((name) => [name, COMMON_ROLES[name] ?? 1] as const),
      ),
      name: rarely(tmArb, 3),
      exact: weighted<boolean>([false, 3], [true, 1]),
      state: rarely(roleStateArb, 5),
      includeHidden: weighted<boolean>([false, 3], [true, 1]),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      k: fc.constantFrom(
        "text" as const,
        "label" as const,
        "placeholder" as const,
        "altText" as const,
        "title" as const,
      ),
      m: tmArb,
      exact: weighted<boolean>([false, 3], [true, 1]),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("testId" as const), m: testIdTmArb }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("css" as const),
      selector: fc.constantFrom(...CSS_SELECTORS),
    }),
  },
);
const nthArb: fc.Arbitrary<NthStep> = fc.record({
  k: fc.constant("nth" as const),
  n: fc.oneof(
    { weight: 3, arbitrary: fc.constant(0 as const) },
    { weight: 3, arbitrary: fc.constant(-1 as const) },
    { weight: 2, arbitrary: fc.constant(1 as const) },
    { weight: 1, arbitrary: fc.constant(2 as const) },
  ),
});
const innerFilterArb: fc.Arbitrary<Filter<never>> = fc.record({
  k: fc.constant("filter" as const),
  hasText: rarely(tmArb, 2),
  hasNotText: rarely(tmArb, 3),
  has: fc.constant(null),
  hasNot: fc.constant(null),
  visible: rarely(fc.boolean(), 2),
});
const iframeArb: fc.Arbitrary<QueryStep> = fc.record({
  k: fc.constant("css" as const),
  selector: fc.constant("iframe"),
});
// Into a frame, then mostly a query there, sometimes the next frame down.
const frameStepArb: fc.Arbitrary<FrameStep> = fc.record({
  k: fc.constant("frame" as const),
  query: fc.oneof({ weight: 3, arbitrary: queryArb }, { weight: 1, arbitrary: iframeArb }),
});
const innerArb: fc.Arbitrary<Inner> = fc.record({
  first: queryArb,
  rest: fc.array(
    fc.oneof(
      { weight: 3, arbitrary: queryArb },
      { weight: 3, arbitrary: nthArb },
      { weight: 3, arbitrary: innerFilterArb },
      { weight: 1, arbitrary: frameStepArb },
    ),
    { maxLength: 2 },
  ),
});
const outerFilterArb: fc.Arbitrary<Filter<Inner>> = fc.record({
  k: fc.constant("filter" as const),
  hasText: rarely(tmArb, 2),
  hasNotText: rarely(tmArb, 3),
  has: rarely(innerArb, 2),
  hasNot: rarely(innerArb, 3),
  visible: rarely(fc.boolean(), 2),
});
const orAndArb = fc.record({ k: fc.constantFrom("or" as const, "and" as const), other: innerArb });
const exprArb: fc.Arbitrary<Expr> = fc.record({
  first: queryArb,
  rest: fc.array(
    fc.oneof(
      // A chained query searches inside each match and mostly finds nothing; filters keep matches.
      { weight: 2, arbitrary: queryArb },
      { weight: 4, arbitrary: nthArb },
      { weight: 8, arbitrary: outerFilterArb },
      { weight: 4, arbitrary: orAndArb },
      { weight: 1, arbitrary: frameStepArb },
    ),
    { maxLength: 3 },
  ),
});
// From `locator("iframe")`, so the frame steps usually enter a frame.
const frameExprArb: fc.Arbitrary<Expr> = fc.record({
  first: iframeArb,
  rest: fc.array(
    fc.oneof(
      { weight: 4, arbitrary: frameStepArb },
      { weight: 2, arbitrary: nthArb },
      { weight: 2, arbitrary: outerFilterArb },
      { weight: 1, arbitrary: orAndArb },
    ),
    { minLength: 1, maxLength: 3 },
  ),
});
// Frames hold the elements under them, so iframes weigh more here than in `TAGS` alone.
const frameDomArb: fc.Arbitrary<ReadonlyArray<El>> = fc.array(
  fc.oneof(
    leafArb,
    midArb,
    topArb,
    elArb(
      fc.array(fc.oneof(leafArb, midArb), { minLength: 1, maxLength: 4 }),
      fc.constant("iframe" as const),
    ),
  ),
  { minLength: 1, maxLength: 8 },
);

const historyArb: fc.Arbitrary<LocatorHistory> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      dom: fc.array(fc.oneof(leafArb, midArb, topArb), { minLength: 1, maxLength: 12 }),
      expr: exprArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ dom: frameDomArb, expr: frameExprArb }) },
);

// Rendering: every element gets a `data-oid`; templates become open shadow roots after load.

interface Rendered {
  readonly html: string;
  readonly shadowOids: ReadonlySet<string>;
  /** Oids rendered invisible: under `hidden`, `display:none` or `visibility:hidden`. */
  readonly hiddenOids: ReadonlySet<string>;
  /** Oids inside a frame's document, and inside a frame within a frame. */
  readonly frameOids: ReadonlySet<string>;
  readonly nestedFrameOids: ReadonlySet<string>;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const render = (dom: ReadonlyArray<El>): Rendered => {
  let next = 0;
  const shadowOids = new Set<string>();
  const hiddenOids = new Set<string>();
  const frameOids = new Set<string>();
  const nestedFrameOids = new Set<string>();
  // Set while rendering inside a frame's document.
  let depth = 0;
  const oid = (inShadow: boolean, hidden: boolean) => {
    const id = `o${++next}`;
    if (inShadow) shadowOids.add(id);
    if (hidden) hiddenOids.add(id);
    if (depth > 0) frameOids.add(id);
    if (depth > 1) nestedFrameOids.add(id);
    return id;
  };
  const attributes = (el: El, id: string) => {
    const out = [`data-oid="${id}"`];
    if (el.role !== null) out.push(`role="${el.role}"`);
    if (el.aria !== null) {
      const [name, value] = el.aria.split("=");
      out.push(`${name}="${value}"`);
    }
    if (el.ariaLabel !== null) out.push(`aria-label="${escapeHtml(el.ariaLabel)}"`);
    if (el.title !== null) out.push(`title="${escapeHtml(el.title)}"`);
    if (el.testId !== null) out.push(`data-testid="${escapeHtml(el.testId)}"`);
    if (el.placeholder !== null) out.push(`placeholder="${escapeHtml(el.placeholder)}"`);
    if (el.alt !== null) out.push(`alt="${escapeHtml(el.alt)}"`);
    if (el.cls !== null) out.push(`class="${el.cls}"`);
    if (el.hide === "hidden") out.push("hidden");
    if (el.hide === "aria-hidden") out.push(`aria-hidden="true"`);
    if (el.hide === "visibility") out.push(`style="visibility:hidden"`);
    if (el.hide === "display") out.push(`style="display:none"`);
    if (el.disabled) out.push("disabled");
    return out.join(" ");
  };
  const renderEl = (el: El, inShadow: boolean, hiddenAbove: boolean): string => {
    const hidden = hiddenAbove || (el.hide !== "none" && el.hide !== "aria-hidden");
    const id = oid(inShadow, hidden);
    const attrs = attributes(el, id);
    const text = el.text === null ? "" : escapeHtml(el.text);
    switch (el.tag) {
      case "input-text":
        return `<input type="text" ${attrs}>`;
      case "input-submit":
        return `<input type="submit" value="${text}" ${attrs}>`;
      case "input-button":
        return `<input type="button" value="${text}" ${attrs}>`;
      case "input-checkbox":
        return `<input type="checkbox"${el.on ? " checked" : ""} ${attrs}>`;
      case "img":
        return `<img ${attrs}>`;
      case "label-for": {
        const input = oid(inShadow, hidden);
        return `<label for="f${input}" ${attrs}>${text}</label><input type="text" id="f${input}" data-oid="${input}">`;
      }
      case "labelledby": {
        const input = oid(inShadow, hidden);
        return `<span id="l${id}" ${attrs}>${text}</span><input type="text" aria-labelledby="l${id}" data-oid="${input}">`;
      }
      case "iframe": {
        // A same-origin document of its own (srcdoc), holding the children; nested frames nest.
        depth++;
        const inner = el.children.map((child) => renderEl(child, false, hidden)).join(" ");
        depth--;
        const doc = `<!doctype html><html data-oid="${id}-html"><head></head><body data-oid="${id}-body">${inner}</body></html>`;
        return `<iframe title="${text || "Frame"}" srcdoc="${escapeHtml(doc)}" ${attrs}></iframe>`;
      }
      default: {
        const tag = el.tag === "a" ? "a" : el.tag;
        const href = el.tag === "a" ? ` href="#x"` : "";
        const shadow = el.shadow && SHADOW_HOSTS.has(el.tag);
        const inner = [
          text,
          ...el.children.map((child) => renderEl(child, inShadow || shadow, hidden)),
        ].join(" ");
        const body = shadow ? `<template data-shadowroot>${inner}</template>` : inner;
        return `<${tag}${href} ${attrs}>${body}</${tag}>`;
      }
    }
  };
  const body = dom.map((el) => renderEl(el, false, false)).join("\n");
  return {
    html: `<!doctype html><html data-oid="html"><head data-oid="head"></head><body data-oid="body">${body}</body></html>`,
    shadowOids,
    hiddenOids,
    frameOids,
    nestedFrameOids,
  };
};

const tmOf = (tm: Tm) => (tm.kind === "s" ? { s: tm.value } : { re: tm.value, flags: tm.flags });
const tmToPlaywright = (tm: Tm) => (tm.kind === "s" ? tm.value : new RegExp(tm.value, tm.flags));

type AnyStep =
  | QueryStep
  | NthStep
  | Filter<Inner>
  | Filter<never>
  | { readonly k: "or" | "and"; readonly other: Inner }
  | FrameStep;

const toStep = (step: Exclude<AnyStep, FrameStep>): StepsExpr["steps"][number] => {
  switch (step.k) {
    case "role":
      return {
        k: "role",
        role: step.role as never,
        ...(step.name === null ? {} : { name: tmOf(step.name) }),
        ...(step.exact ? { exact: true } : {}),
        ...(step.state === null ? {} : { [step.state.key]: step.state.value }),
        ...(step.includeHidden ? { includeHidden: true } : {}),
      };
    case "testId":
      return { k: "testId", m: tmOf(step.m) };
    case "css":
      return { k: "css", selector: step.selector };
    case "nth":
      return { k: "nth", n: step.n };
    case "filter":
      return {
        k: "filter",
        ...(step.hasText === null ? {} : { hasText: tmOf(step.hasText) }),
        ...(step.hasNotText === null ? {} : { hasNotText: tmOf(step.hasNotText) }),
        ...(step.has === null ? {} : { has: toSteps(step.has) }),
        ...(step.hasNot === null ? {} : { hasNot: toSteps(step.hasNot) }),
        ...(step.visible === null ? {} : { visible: step.visible }),
      };
    case "or":
    case "and":
      return { k: step.k, other: toSteps(step.other) };
    default:
      return { k: step.k, m: tmOf(step.m), ...(step.exact ? { exact: true } : {}) };
  }
};

/** Ours: the steps-only form obu hands the page (nested roots dropped). */
const toSteps = (expr: Inner | Expr): StepsExpr => ({
  steps: [expr.first, ...expr.rest].flatMap((step) =>
    step.k === "frame" ? [{ k: "frame" as const }, toStep(step.query)] : [toStep(step)],
  ),
});

const queryPlaywright = (scope: Page | Locator | FrameLocator, step: QueryStep): Locator => {
  switch (step.k) {
    case "role":
      return scope.getByRole(step.role as Parameters<Page["getByRole"]>[0], {
        ...(step.name === null ? {} : { name: tmToPlaywright(step.name) }),
        ...(step.exact ? { exact: true } : {}),
        ...(step.state === null ? {} : { [step.state.key]: step.state.value }),
        ...(step.includeHidden ? { includeHidden: true } : {}),
      });
    case "text":
      return scope.getByText(tmToPlaywright(step.m), { exact: step.exact });
    case "label":
      return scope.getByLabel(tmToPlaywright(step.m), { exact: step.exact });
    case "placeholder":
      return scope.getByPlaceholder(tmToPlaywright(step.m), { exact: step.exact });
    case "altText":
      return scope.getByAltText(tmToPlaywright(step.m), { exact: step.exact });
    case "title":
      return scope.getByTitle(tmToPlaywright(step.m), { exact: step.exact });
    case "testId":
      return scope.getByTestId(tmToPlaywright(step.m));
    case "css":
      return scope.locator(step.selector);
  }
};

/** Theirs: the same locator through Playwright's public builders. */
const toPlaywright = (page: Page, expr: Inner | Expr): Locator => {
  let locator = queryPlaywright(page, expr.first);
  for (const step of expr.rest as ReadonlyArray<AnyStep>) {
    switch (step.k) {
      case "nth":
        locator = locator.nth(step.n);
        break;
      case "filter":
        locator = locator.filter({
          ...(step.hasText === null ? {} : { hasText: tmToPlaywright(step.hasText) }),
          ...(step.hasNotText === null ? {} : { hasNotText: tmToPlaywright(step.hasNotText) }),
          ...(step.has === null ? {} : { has: toPlaywright(page, step.has) }),
          ...(step.hasNot === null ? {} : { hasNot: toPlaywright(page, step.hasNot) }),
          ...(step.visible === null ? {} : { visible: step.visible }),
        });
        break;
      case "or":
        locator = locator.or(toPlaywright(page, step.other));
        break;
      case "and":
        locator = locator.and(toPlaywright(page, step.other));
        break;
      case "frame":
        locator = queryPlaywright(locator.contentFrame(), step.query);
        break;
      default:
        locator = queryPlaywright(locator, step);
    }
  }
  return locator;
};

type Outcome =
  | {
      readonly kind: "ok";
      readonly total: number;
      readonly oids: ReadonlyArray<string | null>;
      /** Playwright refuses one of the locator's steps on its own (see `runTheirs`). */
      readonly stepRefused?: string;
    }
  | { readonly kind: "refused"; readonly detail: string };

interface BrowserSession {
  readonly browser: Browser;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly frameId: string;
}

let session: Promise<BrowserSession> | undefined;
const browserSession = () =>
  (session ??= (async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    const tree = (await cdp.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    return { browser, page, cdp, frameId: tree.frameTree.frame.id };
  })());

afterAll(async () => {
  if (session !== undefined) await (await session).browser.close();
});

// Page source, not a function: the server compiles without the DOM lib. Templates become open
// shadow roots in every frame; a frame moved into a shadow root loads again, so wait for it.
const ATTACH_SHADOW_ROOTS = `(async () => {
  const loads = [];
  const attach = (root) => {
    for (const template of [...root.querySelectorAll("template[data-shadowroot]")]) {
      const content = template.content.cloneNode(true);
      for (const frame of content.querySelectorAll("iframe"))
        loads.push(new Promise((resolve) => frame.addEventListener("load", resolve, { once: true })));
      template.parentElement.attachShadow({ mode: "open" }).append(content);
      template.remove();
    }
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) attach(element.shadowRoot);
      if (element.localName === "iframe" && element.contentDocument) attach(element.contentDocument);
    }
  };
  attach(document);
  while (loads.length > 0) {
    await Promise.all(loads.splice(0));
    attach(document);
  }
})()`;

// The probe the oracle runs in the isolated world: observe, then each handle's `data-oid`.
const oursExpression = (expr: StepsExpr) => `(async () => {
  const api = globalThis[Symbol.for("oni.m")];
  const result = await api.observe({ id: "oracle", expr: ${JSON.stringify(expr)}, waitMs: 0 });
  if ("error" in result) return { kind: "refused", detail: result.error.code + ": " + result.error.detail };
  return {
    kind: "ok",
    total: result.total,
    oids: result.nodes.map((node) => {
      const element = api.target({ h: node.h, purpose: "focus" });
      return element === null ? null : element.getAttribute("data-oid");
    }),
  };
})()`;

const evaluateIn = async (cdp: CDPSession, contextId: number, expression: string) => {
  const reply = (await cdp.send("Runtime.evaluate", {
    expression,
    contextId,
    awaitPromise: true,
    returnByValue: true,
  })) as {
    result: { value?: unknown };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  };
  if (reply.exceptionDetails !== undefined)
    throw new Error(
      `isolated world threw: ${reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text}`,
    );
  return reply.result.value;
};

const runOurs = async ({ cdp, frameId }: BrowserSession, expr: StepsExpr): Promise<Outcome> => {
  const world = (await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "oni-locator-oracle",
  })) as { executionContextId: number };
  await evaluateIn(cdp, world.executionContextId, locatorBundle.source);
  return (await evaluateIn(cdp, world.executionContextId, oursExpression(expr))) as Outcome;
};

const firstLine = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
};

/**
 * Playwright checks a role step's state options only when that step's engine runs; the matcher
 * refuses up front (`validateExpr`, spec-ui §1.6 `bad_locator`). Each role step with a state runs
 * alone from the page, where its engine always runs, to learn whether Playwright refuses it.
 */
const stepRefusal = async (page: Page, expr: Expr): Promise<string | undefined> => {
  for (const step of allSteps(expr)) {
    if (step.k !== "role" || step.state === null) continue;
    try {
      await queryPlaywright(page, step).evaluateAll(() => 0);
    } catch (error) {
      return firstLine(error);
    }
  }
  return undefined;
};

const runTheirs = async (page: Page, expr: Expr): Promise<Outcome> => {
  try {
    const oids = await toPlaywright(page, expr).evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-oid")),
    );
    const refused = await stepRefusal(page, expr);
    return {
      kind: "ok",
      total: oids.length,
      oids,
      ...(refused === undefined ? {} : { stepRefused: refused }),
    };
  } catch (error) {
    return { kind: "refused", detail: firstLine(error) };
  }
};

const allSteps = (expr: Expr): ReadonlyArray<AnyStep> => {
  const out: Array<AnyStep> = [];
  const walk = (e: Inner | Expr) => {
    for (const step of [e.first, ...e.rest] as ReadonlyArray<AnyStep>) {
      out.push(step);
      if (step.k === "frame") out.push(step.query);
      if (step.k === "filter") {
        if (step.has !== null) walk(step.has);
        if (step.hasNot !== null) walk(step.hasNot);
      }
      if (step.k === "or" || step.k === "and") walk(step.other);
    }
  };
  walk(expr);
  return out;
};

const hasIframe = (dom: ReadonlyArray<El>): boolean =>
  dom.some((el) => el.tag === "iframe" || hasIframe(el.children));

const reachedStates = (
  history: LocatorHistory,
  ours: Outcome | undefined,
  theirs: Outcome | undefined,
) => {
  const states = new Set<string>();
  if (hasIframe(history.dom)) states.add("iframe-present");
  if (ours === undefined || theirs === undefined) return states;
  const steps = allSteps(history.expr);
  if (ours.kind === "refused" && theirs.kind === "refused") {
    states.add("both-refused");
    if (steps.some((step) => step.k === "frame")) states.add("frame-refused");
    return states;
  }
  if (ours.kind === "refused" && theirs.kind === "ok" && theirs.stepRefused !== undefined)
    states.add("stricter-refusal");
  if (ours.kind !== "ok") return states;
  const rendered = render(history.dom);
  const matched = ours.oids.filter((oid): oid is string => oid !== null);
  if (ours.total === 0) states.add("no-match");
  if (ours.total >= 2) states.add("several");
  const inShadow = matched.some((oid) => rendered.shadowOids.has(oid));
  if (inShadow) states.add("shadow-match");
  if (inShadow && steps.some((step) => step.k === "css" && /[ >+~]/.test(step.selector)))
    states.add("css-combinator-in-shadow");
  if (
    steps.some((step) => step.k === "text") &&
    matched.some((oid) => rendered.hiddenOids.has(oid))
  )
    states.add("hidden-text-match");
  if (matched.some((oid) => rendered.frameOids.has(oid))) states.add("frame-match");
  if (matched.some((oid) => rendered.nestedFrameOids.has(oid))) states.add("nested-frame-match");
  if (ours.total === 0) return states;
  if (
    steps.some(
      (step) =>
        step.k === "filter" &&
        [step.has, step.hasNot].some((inner) =>
          inner?.rest.some((innerStep) => innerStep.k === "frame"),
        ),
    )
  )
    states.add("frame-shared-prefix");
  if (steps.some((step) => step.k === "or") && ours.total >= 2) states.add("or-several");
  if (steps.some((step) => step.k === "and")) states.add("and-match");
  if (steps.some((step) => step.k === "nth" && step.n === -1)) states.add("nth-last");
  if (steps.some((step) => step.k === "filter" && (step.has !== null || step.hasNot !== null)))
    states.add("filter-has");
  if (steps.some((step) => step.k === "filter" && step.visible !== null))
    states.add("filter-visible");
  if (steps.some((step) => step.k === "label")) states.add("label-match");
  if (steps.some((step) => step.k === "role" && step.state !== null))
    states.add("role-state-match");
  return states;
};

// Constructed histories, written with every field so the arbitrary takes them back.

const el = (tag: Tag, fields: Partial<El> = {}): El => ({
  tag,
  text: null,
  role: null,
  aria: null,
  ariaLabel: null,
  title: null,
  testId: null,
  placeholder: null,
  alt: null,
  cls: null,
  hide: "none",
  disabled: false,
  on: false,
  shadow: false,
  children: [],
  ...fields,
});
const s = (value: (typeof MATCH_STRINGS)[number]): Tm => ({ kind: "s", value });
const role = (
  name: (typeof QUERY_ROLES)[number],
  fields: Partial<Extract<QueryStep, { k: "role" }>> = {},
): QueryStep => ({
  k: "role",
  role: name,
  name: null,
  exact: false,
  state: null,
  includeHidden: false,
  ...fields,
});
const filter = (fields: Partial<Filter<Inner>>): Filter<Inner> => ({
  k: "filter",
  hasText: null,
  hasNotText: null,
  has: null,
  hasNot: null,
  visible: null,
  ...fields,
});

const EDITOR: ReadonlyArray<El> = [
  el("section", {
    ariaLabel: "Save",
    children: [
      el("button", { text: "Save" }),
      el("button", { text: "Save draft", disabled: true }),
      el("a", { text: "Cancel" }),
    ],
  }),
];

const IFRAME: QueryStep = { k: "css", selector: "iframe" };
const into = (query: QueryStep): FrameStep => ({ k: "frame", query });

const seeds = SEEDS as ReadonlyArray<{ readonly name: string; readonly history: LocatorHistory }>;

oracleProperty({
  id: "locator-engine.page-matcher-vs-playwright",
  law: {
    statement:
      "For every generated DOM (buttons, links, input buttons, labelled inputs by <label for>, wrapping label, aria-label and aria-labelledby, placeholder, title, alt and data-testid, role overrides and ARIA states, hidden, aria-hidden, visibility:hidden, display:none and disabled, odd whitespace, nested matching text, open shadow roots, and same-origin srcdoc iframes holding their own elements, nested ones included) and every locator built from role, text, label, placeholder, alt text, title, test id and standard CSS steps, filter (hasText, hasNotText, has, hasNot, visible), nth (including -1), or, and, and contentFrame() followed by a query: the @onicode/locator-engine page matcher evaluated in an isolated world returns exactly the elements playwright-core 1.65.2's locator returns, in the same order, and refuses exactly the locators Playwright refuses, plus those with a step Playwright refuses when that step runs on its own (Playwright checks a step only when its engine runs).",
    authority:
      "spec-ui §1.4 (Playwright v1.65.2 is the reference; decision 22: text matches regardless of visibility) and §5 (the differential oracle)",
    limits:
      "Chromium only. A fixed vocabulary of tags, texts, roles and standard CSS selectors; Playwright's own CSS extensions (:has-text, :visible, layout pseudo-classes) are outside the matcher's contract. No g or y regex flags (Playwright never resets lastIndex). Closed shadow roots and cross-origin frames are not generated. Fewer than 50 matches per case, so the observation cap never applies; total is still compared.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 40,
    fixedSeeds: [42],
    bases: 1,
    states: [
      "several",
      "no-match",
      "both-refused",
      "stricter-refusal",
      "shadow-match",
      "css-combinator-in-shadow",
      "hidden-text-match",
      "or-several",
      "and-match",
      "nth-last",
      "filter-has",
      "filter-visible",
      "label-match",
      "role-state-match",
      "iframe-present",
      "frame-match",
      "nested-frame-match",
      "frame-refused",
      "frame-shared-prefix",
    ],
    constructed: [
      {
        name: "editor-buttons-or-links",
        enters: ["several", "or-several"],
        build: (): LocatorHistory => ({
          dom: EDITOR,
          expr: {
            first: role("button"),
            rest: [{ k: "or", other: { first: role("link"), rest: [] } }],
          },
        }),
      },
      {
        name: "editor-and-disabled-state",
        enters: ["and-match", "role-state-match"],
        build: (): LocatorHistory => ({
          dom: EDITOR,
          expr: {
            first: role("button", { state: { key: "disabled", value: true } }),
            rest: [
              { k: "and", other: { first: { k: "text", m: s("draft"), exact: false }, rest: [] } },
            ],
          },
        }),
      },
      {
        name: "css-child-combinator-into-shadow",
        enters: ["shadow-match", "css-combinator-in-shadow", "several"],
        build: (): LocatorHistory => ({
          dom: [
            el("div", {
              shadow: true,
              children: [el("span", { text: "Save" }), el("button", { text: "OK" })],
            }),
            el("div", { children: [el("span", { text: "Cancel" })] }),
          ],
          expr: { first: { k: "css", selector: "div > span" }, rest: [] },
        }),
      },
      {
        name: "hidden-text-last",
        enters: ["hidden-text-match", "nth-last"],
        build: (): LocatorHistory => ({
          dom: [el("p", { text: "Save" }), el("span", { text: "Save", hide: "visibility" })],
          expr: { first: { k: "text", m: s("Save"), exact: true }, rest: [{ k: "nth", n: -1 }] },
        }),
      },
      {
        name: "list-items-with-buttons-visible",
        enters: ["filter-has", "filter-visible"],
        build: (): LocatorHistory => ({
          dom: [
            el("ul", {
              children: [
                el("li", {
                  children: [el("span", { text: "Save" }), el("button", { text: "OK" })],
                }),
                el("li", { children: [el("span", { text: "Cancel" })] }),
              ],
            }),
          ],
          expr: {
            first: role("listitem"),
            rest: [filter({ has: { first: role("button"), rest: [] } }), filter({ visible: true })],
          },
        }),
      },
      {
        name: "label-for-input",
        enters: ["label-match"],
        build: (): LocatorHistory => ({
          dom: [
            el("label-for", { text: "Email" }),
            el("input-text", { ariaLabel: "Search products" }),
          ],
          expr: { first: { k: "label", m: s("Email"), exact: false }, rest: [] },
        }),
      },
      {
        name: "pressed-on-a-heading-is-refused",
        enters: ["both-refused"],
        build: (): LocatorHistory => ({
          dom: EDITOR,
          expr: { first: role("heading", { state: { key: "pressed", value: true } }), rest: [] },
        }),
      },
      {
        // Playwright never runs the role engine after a step that found nothing, so never checks it.
        name: "level-on-a-button-after-no-match-is-refused",
        enters: ["stricter-refusal"],
        build: (): LocatorHistory => ({
          dom: EDITOR,
          expr: {
            first: { k: "testId", m: s("save") },
            rest: [role("button", { state: { key: "level", value: 2 } })],
          },
        }),
      },
      {
        name: "frame-content-never-matches",
        enters: ["iframe-present", "no-match"],
        build: (): LocatorHistory => ({
          dom: [el("iframe", { children: [el("button", { text: "Save" })] })],
          expr: { first: role("button"), rest: [] },
        }),
      },
      {
        // The first frame is entered; the second one's button is not reached.
        name: "content-frame-finds-its-buttons",
        enters: ["iframe-present", "frame-match", "several"],
        build: (): LocatorHistory => ({
          dom: [
            el("button", { text: "Save" }),
            el("iframe", {
              children: [el("button", { text: "Save" }), el("button", { text: "OK" })],
            }),
            el("iframe", { children: [el("button", { text: "Cancel" })] }),
          ],
          expr: { first: IFRAME, rest: [into(role("button"))] },
        }),
      },
      {
        name: "nested-frames",
        enters: ["frame-match", "nested-frame-match"],
        build: (): LocatorHistory => ({
          dom: [
            el("iframe", {
              children: [
                el("button", { text: "Save" }),
                el("iframe", { children: [el("button", { text: "OK" })] }),
              ],
            }),
          ],
          expr: { first: IFRAME, rest: [into(IFRAME), into(role("button"))] },
        }),
      },
      {
        name: "or-inside-a-frame",
        enters: ["frame-match", "or-several"],
        build: (): LocatorHistory => ({
          dom: [
            el("a", { text: "Cancel" }),
            el("iframe", { children: [el("button", { text: "Save" }), el("a", { text: "OK" })] }),
          ],
          expr: {
            first: IFRAME,
            rest: [into(role("button")), { k: "or", other: { first: role("link"), rest: [] } }],
          },
        }),
      },
      {
        // Playwright drops a nested locator's frame prefix when the outer locator starts with it.
        name: "frame-shared-prefix-in-has",
        enters: ["frame-match", "filter-has", "frame-shared-prefix"],
        build: (): LocatorHistory => ({
          dom: [
            el("iframe", {
              children: [
                el("li", { children: [el("button", { text: "OK" })] }),
                el("li", { text: "Cancel" }),
              ],
            }),
          ],
          expr: {
            first: IFRAME,
            rest: [
              into(role("listitem")),
              filter({ has: { first: IFRAME, rest: [into(role("button"))] } }),
            ],
          },
        }),
      },
      {
        name: "content-frame-on-buttons-is-refused",
        enters: ["both-refused", "frame-refused"],
        build: (): LocatorHistory => ({
          dom: EDITOR,
          expr: { first: role("button"), rest: [into(role("button"))] },
        }),
      },
      {
        name: "frame-inside-has-is-refused",
        enters: ["both-refused", "frame-refused"],
        build: (): LocatorHistory => ({
          dom: [el("iframe", { children: [el("button", { text: "Save" })] })],
          expr: {
            first: IFRAME,
            rest: [filter({ has: { first: IFRAME, rest: [into(role("button"))] } })],
          },
        }),
      },
    ],
    fixed: seeds.map((seed) => ({ name: seed.name, history: seed.history })),
  },
  model: () => null,
  reached: (history, trace) =>
    reachedStates(
      history,
      trace.find((observation) => observation.checkpoint === "ours")?.value as Outcome | undefined,
      trace.find((observation) => observation.checkpoint === "playwright")?.value as
        | Outcome
        | undefined,
    ),
  driver: async (history, observe) => {
    const browser = await browserSession();
    const { html } = render(history.dom);
    try {
      await browser.page.setContent(html, { waitUntil: "load" });
      await browser.page.evaluate(ATTACH_SHADOW_ROOTS);
      observe("ours", await runOurs(browser, toSteps(history.expr)));
      observe("playwright", await runTheirs(browser.page, history.expr));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations) => {
    const error = observations.find((observation) => observation.checkpoint === "error");
    if (error !== undefined)
      return violation("error", `the driver threw: ${String(error.value)}`, "no-throw");
    const ours = observations.find((observation) => observation.checkpoint === "ours")?.value as
      | Outcome
      | undefined;
    const theirs = observations.find((observation) => observation.checkpoint === "playwright")
      ?.value as Outcome | undefined;
    if (ours === undefined || theirs === undefined)
      return violation("ours", "an outcome is missing", "no-throw");
    // Refusing a locator with a step Playwright refuses on its own is the allowed stricter answer.
    if (ours.kind === "refused" && theirs.kind === "ok" && theirs.stepRefused !== undefined)
      return pass;
    if (ours.kind !== theirs.kind)
      return violation(
        "ours",
        `the matcher ${ours.kind === "refused" ? `refused (${ours.detail})` : "matched"} where Playwright ${theirs.kind === "refused" ? `refused (${theirs.detail})` : "matched"}`,
        "same-outcome",
        { actual: ours, expected: theirs },
      );
    if (ours.kind === "refused" || theirs.kind === "refused") return pass;
    return (
      differs("ours", "same-elements", ours.total, theirs.total, "the match counts differ") ??
      differs(
        "ours",
        "same-elements",
        ours.oids,
        theirs.oids.slice(0, ours.oids.length),
        "the matched elements or their order differ",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-reordered-matches",
      law: "same-elements",
      history: { constructed: "editor-buttons-or-links" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "ours" && (observation.value as Outcome).kind === "ok"
            ? {
                ...observation,
                value: {
                  ...(observation.value as Extract<Outcome, { kind: "ok" }>),
                  oids: [...(observation.value as Extract<Outcome, { kind: "ok" }>).oids].reverse(),
                },
              }
            : observation,
        ),
    },
    {
      name: "rejects-matching-a-refused-locator",
      law: "same-outcome",
      history: { constructed: "pressed-on-a-heading-is-refused" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "ours"
            ? { ...observation, value: { kind: "ok", total: 0, oids: [] } satisfies Outcome }
            : observation,
        ),
    },
    {
      // The stricter refusal is allowed only where Playwright refuses that step on its own.
      name: "rejects-refusing-a-locator-playwright-accepts",
      law: "same-outcome",
      history: { constructed: "editor-buttons-or-links" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "ours"
            ? {
                ...observation,
                value: { kind: "refused", detail: "bad_locator: corrupted" } satisfies Outcome,
              }
            : observation,
        ),
    },
  ],
});
