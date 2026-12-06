import type { ExpectPredicate, WaitOptions as EngineWait } from "@onicode/locator-engine/engine";
import { ScriptLocatorExpr, TextMatch } from "@onicode/locator-engine/expression";
import { compileRegex } from "@onicode/locator-engine/text";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiHandleMethod } from "../UiSurfaceSpec.ts";

/** A script's text argument: a string, or a RegExp the prelude sent as `{ re, flags }`. */
/** A pattern the engine compiles with `new RegExp`, checked here so a bad one is the script's error. */
const compiles = Schema.makeFilter<TextMatch>((m) => {
  if (!("re" in m)) return true;
  try {
    compileRegex(m);
    return true;
  } catch (error) {
    return `invalid regular expression /${m.re}/${m.flags}: ${error instanceof Error ? error.message : String(error)}`;
  }
});
export const TextMatchInput = Schema.Union([Schema.String, TextMatch.check(compiles)]);
export type TextMatchInput = typeof TextMatchInput.Type;

export const toTextMatch = (input: TextMatchInput): TextMatch =>
  typeof input === "string" ? { s: input } : input;

const Timeout = { timeout: Schema.optionalKey(Schema.Finite) };
export const WaitOptions = Schema.Struct(Timeout);
export const ClickOptions = Schema.Struct({
  ...Timeout,
  button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
  modifiers: Schema.optionalKey(
    Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift", "ControlOrMeta"])),
  ),
});
export const PressSequentiallyOptions = Schema.Struct({
  ...Timeout,
  delay: Schema.optionalKey(Schema.Finite),
});
/** Device only: the browser and the desktop scroll the node in, like `scrollIntoView`. */
export const ScrollUntilVisibleOptions = Schema.Struct({
  ...Timeout,
  direction: Schema.optionalKey(Schema.Literals(["up", "down", "left", "right"])),
  maxPasses: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export const CheckedOptions = Schema.Struct({
  ...Timeout,
  checked: Schema.optionalKey(Schema.Boolean),
});
export const ScreenshotOptions = Schema.Struct({
  fullPage: Schema.optionalKey(Schema.Boolean),
  type: Schema.optionalKey(Schema.Literals(["png", "jpeg"])),
  quality: Schema.optionalKey(Schema.Int),
});
const SelectValues = Schema.Union([TextMatchInput, Schema.Array(TextMatchInput)]);
const Files = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

export const Opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema);

/** `{ expr, args }`: a locator op's gate input. */
const locatorInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ expr: ScriptLocatorExpr, args });
export const LOCATOR_ACTION_INPUTS = {
  click: locatorInput(Schema.Tuple([Opt(ClickOptions)])),
  dblclick: locatorInput(Schema.Tuple([Opt(ClickOptions)])),
  hover: locatorInput(Schema.Tuple([Opt(WaitOptions)])),
  fill: locatorInput(Schema.Tuple([Schema.String, Opt(WaitOptions)])),
  pressSequentially: locatorInput(Schema.Tuple([Schema.String, Opt(PressSequentiallyOptions)])),
  press: locatorInput(Schema.Tuple([Schema.String, Opt(WaitOptions)])),
  check: locatorInput(Schema.Tuple([Opt(WaitOptions)])),
  uncheck: locatorInput(Schema.Tuple([Opt(WaitOptions)])),
  selectOption: locatorInput(Schema.Tuple([SelectValues, Opt(WaitOptions)])),
  setInputFiles: locatorInput(Schema.Tuple([Files, Opt(WaitOptions)])),
  scrollIntoView: locatorInput(Schema.Tuple([Opt(WaitOptions)])),
  scrollUntilVisible: locatorInput(Schema.Tuple([Opt(ScrollUntilVisibleOptions)])),
} as const;

/**
 * Each locator action's arguments that carry the script's data into the target (§2.5 sinks): a
 * fill's text, a key, an option's value, a file. Every verb names its own, `[]` for none.
 */
export const LOCATOR_ACTION_SINK_ARGS = {
  click: [],
  dblclick: [],
  hover: [],
  fill: [0],
  pressSequentially: [0],
  press: [0],
  check: [],
  uncheck: [],
  selectOption: [0],
  setInputFiles: [0],
  scrollIntoView: [],
  scrollUntilVisible: [],
} as const satisfies Record<keyof typeof LOCATOR_ACTION_INPUTS, ReadonlyArray<number>>;

/** A UI op's taint: a source when its result shows content, a sink when `sinkArgs` carry data. */
export const uiTaint = (
  source: boolean,
  sinkArgs: ReadonlyArray<number | string>,
): Pick<OpMeta, "taint" | "sinkArgs"> =>
  sinkArgs.length === 0
    ? { taint: source ? "source" : "none" }
    : { taint: source ? "both" : "sink", sinkArgs };

/** Reads look once (spec-ui §1.5): they take no timeout. */
export const LOCATOR_READ_INPUTS = {
  textContent: locatorInput(Schema.Tuple([])),
  innerText: locatorInput(Schema.Tuple([])),
  allTextContents: locatorInput(Schema.Tuple([])),
  inputValue: locatorInput(Schema.Tuple([])),
  isChecked: locatorInput(Schema.Tuple([])),
  isEnabled: locatorInput(Schema.Tuple([])),
  isVisible: locatorInput(Schema.Tuple([])),
  count: locatorInput(Schema.Tuple([])),
  all: locatorInput(Schema.Tuple([])),
  boundingBox: locatorInput(Schema.Tuple([])),
  screenshot: locatorInput(Schema.Tuple([Opt(ScreenshotOptions)])),
} as const;

const expectInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ expr: ScriptLocatorExpr, not: Schema.Boolean, args });

export const EXPECT_INPUTS = {
  toBeVisible: expectInput(Schema.Tuple([Opt(WaitOptions)])),
  toBeHidden: expectInput(Schema.Tuple([Opt(WaitOptions)])),
  toBeEnabled: expectInput(Schema.Tuple([Opt(WaitOptions)])),
  toBeChecked: expectInput(Schema.Tuple([Opt(CheckedOptions)])),
  toHaveText: expectInput(Schema.Tuple([TextMatchInput, Opt(WaitOptions)])),
  toContainText: expectInput(Schema.Tuple([TextMatchInput, Opt(WaitOptions)])),
  toHaveValue: expectInput(Schema.Tuple([TextMatchInput, Opt(WaitOptions)])),
  toHaveCount: expectInput(Schema.Tuple([Schema.Int, Opt(WaitOptions)])),
} as const;

export const LOCATOR_BUILDERS = [
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByAltText",
  "getByTitle",
  "getByTestId",
  "locator",
] as const;

export const builders = (names: ReadonlyArray<string>, returns: string): Array<UiHandleMethod> =>
  names.map((name) => ({ name, kind: "builder", returns }));

export const opMethods = (
  kind: UiHandleMethod["kind"],
  prefix: string,
  names: ReadonlyArray<string>,
): Array<UiHandleMethod> => names.map((name) => ({ name, kind, op: `${prefix}.${name}` }));

/** A surface's `<Name>Locator` and `<Name>Expect` classes over `<root>.locator.*` and `<root>.expect.*`. */
export const locatorHandles = (root: string, name: string): ReadonlyArray<UiHandleClass> => [
  {
    name: `${name}Locator`,
    expect: `${name}Expect`,
    methods: [
      ...builders(
        [...LOCATOR_BUILDERS, "filter", "or", "and", "first", "last", "nth"],
        `${name}Locator`,
      ),
      ...opMethods("action", `${root}.locator`, Object.keys(LOCATOR_ACTION_INPUTS)),
      ...opMethods(
        "read",
        `${root}.locator`,
        Object.keys(LOCATOR_READ_INPUTS).filter((method) => method !== "all"),
      ),
      { name: "all", kind: "read", op: `${root}.locator.all`, returns: `${name}Locator[]` },
    ],
  },
  {
    name: `${name}Expect`,
    methods: [
      { name: "not", kind: "builder", returns: `${name}Expect`, getter: true },
      ...opMethods("expect", `${root}.expect`, Object.keys(EXPECT_INPUTS)),
    ],
  },
];

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The engine wait of an options argument. */
export const waitOf = (options: unknown): EngineWait =>
  isRecord(options) && typeof options["timeout"] === "number"
    ? { timeoutMs: options["timeout"] }
    : {};

/** A locator action's engine wait: the `timeout` of its options argument, wherever it sits. */
export const actionWaitOf = (args: ReadonlyArray<unknown>): EngineWait => {
  for (const arg of args)
    if (isRecord(arg) && typeof arg["timeout"] === "number") return waitOf(arg);
  return {};
};

/** An `expect` op's matcher and arguments as the engine's predicate, and its options argument. */
export const predicateOf = (
  matcher: keyof typeof EXPECT_INPUTS,
  args: ReadonlyArray<unknown>,
): { readonly predicate: ExpectPredicate; readonly options: unknown } => {
  const [first, second] = args;
  switch (matcher) {
    case "toBeChecked": {
      const checked = isRecord(first) ? first["checked"] : undefined;
      return {
        predicate: typeof checked === "boolean" ? { kind: matcher, checked } : { kind: matcher },
        options: first,
      };
    }
    case "toHaveText":
    case "toContainText":
    case "toHaveValue":
      return {
        predicate: { kind: matcher, m: toTextMatch(first as TextMatchInput) },
        options: second,
      };
    case "toHaveCount":
      return { predicate: { kind: matcher, n: first as number }, options: second };
    default:
      return { predicate: { kind: matcher }, options: first };
  }
};

/**
 * Shared by every surface, emitted once before their classes: the readers of each handle class's
 * `#private` state (`uiState(h)` fails the brand check on anything else), the `expect` global and
 * the locator builders. Steps are surface-free; each surface's prelude adds its own root.
 * `expect.poll(fn)` re-runs `fn` on guest timers, pacing 100, 250, 500, 1000 ms, then every second.
 */
export const UI_SHARED_PRELUDE = `
const uiReaders = new MapC();
const uiExpects = new MapC();
const uiState = (h) => {
  const read = h !== null && typeof h === "object" ? uiReaders.get(h.constructor) : undefined;
  if (read === undefined) throw new TypeErrorC("Expected a locator, page or screen handle.");
  return read(h);
};
let uiPinSeq = 0;
const uiPin = () => ++uiPinSeq;
const uiIsHandle = (h) => h !== null && typeof h === "object" && uiReaders.has(h.constructor);
const POLL_INTERVALS = freeze([100, 250, 500, 1000]);
const pollSleep = (ms) => new PromiseC((resolve) => addTimer(resolve, ms, [], false));
const pollShow = (v) => { try { const s = stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); } };
const pollEqual = (a, b) => {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && pollEqual(a[k], b[k]));
};
const POLL_MATCHERS = freeze({
  toBe: (v, e) => Object.is(v, e),
  toEqual: (v, e) => pollEqual(v, e),
  toBeTruthy: (v) => !!v,
  toBeFalsy: (v) => !v,
  toBeDefined: (v) => v !== undefined,
  toBeUndefined: (v) => v === undefined,
  toBeNull: (v) => v === null,
  toBeGreaterThan: (v, e) => v > e,
  toBeGreaterThanOrEqual: (v, e) => v >= e,
  toBeLessThan: (v, e) => v < e,
  toBeLessThanOrEqual: (v, e) => v <= e,
  toContain: (v, e) => (typeof v === "string" ? v.includes(String(e)) : Array.isArray(v) && v.some((x) => Object.is(x, e))),
  toHaveLength: (v, e) => v !== null && v !== undefined && v.length === e,
  toMatch: (v, e) => typeof v === "string" && (typeof e === "string" ? v.includes(e) : (e.lastIndex = 0, e.test(v))),
});
const makePoll = (fn, options, not) => {
  if (typeof fn !== "function") throw new TypeErrorC("expect.poll takes a function.");
  const timeout = options !== null && typeof options === "object" && typeof options.timeout === "number" ? options.timeout : 5000;
  const intervals = options !== null && typeof options === "object" && Array.isArray(options.intervals) ? options.intervals : POLL_INTERVALS;
  const out = {};
  for (const name of Object.keys(POLL_MATCHERS)) {
    out[name] = async (expected) => {
      const end = dateNow() + timeout;
      let attempt = 0, last, threw;
      for (;;) {
        try { last = await fn(); threw = undefined; } catch (e) { threw = e; }
        if (threw === undefined && POLL_MATCHERS[name](last, expected) !== not) return;
        const wait = attempt < intervals.length ? intervals[attempt] : 1000;
        attempt++;
        if (dateNow() + wait > end) break;
        await pollSleep(wait);
      }
      if (threw !== undefined && threw instanceof OniError) throw threw;
      throw new OniError({ code: "conflict", reason: "ASSERTION_FAILED", tool: "expect.poll",
        message: "expect.poll(" + (not ? ").not." : ").") + name + " did not pass within " + timeout + " ms.",
        data: { expected: (not ? "not " : "") + name + (expected === undefined ? "" : " " + pollShow(expected)),
          actual: threw !== undefined ? "threw: " + String(threw && threw.message) : pollShow(last) } });
    };
  }
  if (!not) defineProperty(out, "not", { value: makePoll(fn, options, true), enumerable: false });
  return freeze(out);
};
const expectFn = (target) => {
  const make = uiIsHandle(target) ? uiExpects.get(target.constructor) : undefined;
  if (make === undefined) throw new TypeErrorC("expect() takes a locator.");
  return make(uiState(target));
};
defineProperty(expectFn, "poll", { value: (fn, options) => makePoll(fn, options, false), enumerable: true });
fixed("expect", freeze(expectFn));
const uiText = (v, what) => {
  if (typeof v === "string") return { s: v };
  if (v instanceof RegExp) return { re: v.source, flags: v.flags };
  throw new TypeErrorC(what + " takes a string or a RegExp.");
};
const uiArg = (v) => {
  if (v instanceof RegExp) return { re: v.source, flags: v.flags };
  if (Array.isArray(v)) return v.map(uiArg);
  if (v !== null && typeof v === "object") {
    const out = {};
    for (const key of Object.keys(v)) out[key] = uiArg(v[key]);
    return out;
  }
  return v;
};
const uiArgs = (args) => {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  const out = [];
  for (let i = 0; i < end; i++) out.push(args[i] === undefined ? null : uiArg(args[i]));
  return out;
};
const uiTextOptions = (options) => {
  const out = {};
  if (options !== undefined && options !== null && options.exact !== undefined) out.exact = !!options.exact;
  return out;
};
const UI_ROLE_FLAGS = ["checked", "disabled", "expanded", "selected", "pressed", "includeHidden"];
const uiQuery = (key, args) => {
  const [a, options] = args;
  switch (key) {
    case "getByRole": {
      if (typeof a !== "string") throw new TypeErrorC("getByRole takes an ARIA role name.");
      const step = { k: "role", role: a };
      if (options !== undefined && options !== null) {
        if (options.name !== undefined) step.name = uiText(options.name, "getByRole's name");
        if (options.exact !== undefined) step.exact = !!options.exact;
        for (const flag of UI_ROLE_FLAGS) if (options[flag] !== undefined) step[flag] = !!options[flag];
        if (options.level !== undefined) step.level = options.level;
      }
      return [step];
    }
    case "getByText": return [{ k: "text", m: uiText(a, "getByText"), ...uiTextOptions(options) }];
    case "getByLabel": return [{ k: "label", m: uiText(a, "getByLabel"), ...uiTextOptions(options) }];
    case "getByPlaceholder": return [{ k: "placeholder", m: uiText(a, "getByPlaceholder"), ...uiTextOptions(options) }];
    case "getByAltText": return [{ k: "altText", m: uiText(a, "getByAltText"), ...uiTextOptions(options) }];
    case "getByTitle": return [{ k: "title", m: uiText(a, "getByTitle"), ...uiTextOptions(options) }];
    case "getByTestId": return [{ k: "testId", m: uiText(a, "getByTestId") }];
    case "locator": {
      if (typeof a !== "string") throw new TypeErrorC("locator takes a CSS selector.");
      const steps = [{ k: "css", selector: a }];
      if (options !== undefined && options !== null) steps.push(uiFilter(options));
      return steps;
    }
  }
  return undefined;
};
const uiNested = (v, what) => {
  const state = uiState(v);
  if (state.expr === undefined) throw new TypeErrorC(what + " takes a locator.");
  return state.expr;
};
const uiFilter = (options) => {
  if (options === null || typeof options !== "object") throw new TypeErrorC("filter takes an options object.");
  const step = { k: "filter" };
  if (options.hasText !== undefined) step.hasText = uiText(options.hasText, "filter's hasText");
  if (options.hasNotText !== undefined) step.hasNotText = uiText(options.hasNotText, "filter's hasNotText");
  if (options.has !== undefined) step.has = uiNested(options.has, "filter's has");
  if (options.hasNot !== undefined) step.hasNot = uiNested(options.hasNot, "filter's hasNot");
  if (options.visible !== undefined) step.visible = !!options.visible;
  return step;
};
const uiLocatorFrom = (expr, steps) => ({ expr: { surface: expr.surface, root: expr.root, steps: [...expr.steps, ...steps] } });
/** The locator builders every surface shares; undefined for a surface's own. */
const uiLocatorBuild = (expr, name, args) => {
  const query = uiQuery(name, args);
  if (query !== undefined) return uiLocatorFrom(expr, query);
  switch (name) {
    case "filter": return uiLocatorFrom(expr, [uiFilter(args[0])]);
    case "or": return uiLocatorFrom(expr, [{ k: "or", other: uiNested(args[0], "or") }]);
    case "and": return uiLocatorFrom(expr, [{ k: "and", other: uiNested(args[0], "and") }]);
    case "first": return uiLocatorFrom(expr, [{ k: "nth", n: 0 }]);
    case "last": return uiLocatorFrom(expr, [{ k: "nth", n: -1 }]);
    case "nth": {
      const n = args[0];
      if (typeof n !== "number" || n !== Math.trunc(n)) throw new TypeErrorC("nth takes an integer.");
      return uiLocatorFrom(expr, [{ k: "nth", n }]);
    }
  }
  return undefined;
};
/** An op's gate input from a handle's state: \`{ expr, not?, args }\`, \`{ root, args }\` or \`{ args }\`. */
const uiInput = (state, args) => {
  const sent = uiArgs(args);
  return state.expr !== undefined
    ? (state.not !== undefined ? { expr: state.expr, not: state.not, args: sent } : { expr: state.expr, args: sent })
    : state.root !== undefined ? { root: state.root, args: sent } : { args: sent };
};
`;

/** `ui.d.ts`: what every surface shares, beside each surface's own typings. */
export const UI_SHARED_TYPINGS = `/** ARIA role names; native accessibility roles are mapped onto them. */
type AriaRole =
  | "alert" | "alertdialog" | "application" | "article" | "banner" | "blockquote" | "button" | "caption" | "cell"
  | "checkbox" | "code" | "columnheader" | "combobox" | "complementary" | "contentinfo" | "definition" | "deletion"
  | "dialog" | "directory" | "document" | "emphasis" | "feed" | "figure" | "form" | "generic" | "grid" | "gridcell"
  | "group" | "heading" | "img" | "insertion" | "link" | "list" | "listbox" | "listitem" | "log" | "main" | "mark"
  | "marquee" | "math" | "meter" | "menu" | "menubar" | "menuitem" | "menuitemcheckbox" | "menuitemradio"
  | "navigation" | "none" | "note" | "option" | "paragraph" | "presentation" | "progressbar" | "radio" | "radiogroup"
  | "region" | "row" | "rowgroup" | "rowheader" | "scrollbar" | "search" | "searchbox" | "separator" | "slider"
  | "spinbutton" | "status" | "strong" | "subscript" | "superscript" | "switch" | "tab" | "table" | "tablist"
  | "tabpanel" | "term" | "textbox" | "time" | "timer" | "toolbar" | "tooltip" | "tree" | "treegrid" | "treeitem";

/**
 * An immutable query; building one makes no call. Actions, single-element reads and assertions need exactly one
 * match: more fail at once with conflict LOCATOR_AMBIGUOUS and its candidates (add \`.first()\` if both can match).
 * Actions wait (default 10 s) for a visible, enabled, stable match that receives the event, else conflict
 * NOT_ACTIONABLE (\`data.why\`) or not_found LOCATOR_NOT_FOUND (\`data.nearest\`).
 */
interface Locator {
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByAltText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTitle(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTestId(id: string | RegExp): Locator;
  locator(css: string, options?: FilterOptions): Locator;
  filter(options: FilterOptions): Locator;
  or(other: Locator): Locator;
  and(other: Locator): Locator;
  first(): Locator;
  last(): Locator;
  /** Zero-based; -1 is the last. */
  nth(index: number): Locator;

  click(options?: ClickOptions): Promise<void>;
  dblclick(options?: ClickOptions): Promise<void>;
  hover(options?: { timeout?: number }): Promise<void>;
  /** Replaces the value of an input, textarea or contenteditable. */
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  /** Types one key at a time. */
  pressSequentially(text: string, options?: { delay?: number; timeout?: number }): Promise<void>;
  /** Focuses the element, then presses a key or chord, such as "Enter" or "Control+A". */
  press(key: string, options?: { timeout?: number }): Promise<void>;
  check(options?: { timeout?: number }): Promise<void>;
  uncheck(options?: { timeout?: number }): Promise<void>;
  /** By value or label. Returns the selected values. */
  selectOption(values: string | RegExp | ReadonlyArray<string | RegExp>, options?: { timeout?: number }): Promise<string[]>;
  /** Absolute paths, or paths relative to the working directory, readable under this thread's rules. A label targets its input. */
  setInputFiles(files: string | ReadonlyArray<string>, options?: { timeout?: number }): Promise<void>;
  scrollIntoView(options?: { timeout?: number }): Promise<void>;
  /**
   * On a device, scrolls \`direction\` (default "down") one pass at a time, at most \`maxPasses\`
   * (default 12), until the element is on screen; it may not exist before the first pass.
   */
  scrollUntilVisible(options?: { direction?: "up" | "down" | "left" | "right"; maxPasses?: number; timeout?: number }): Promise<void>;

  /** Reads look once and do not wait: to wait for content, use \`expect\`. */
  textContent(): Promise<string>;
  innerText(): Promise<string>;
  /** Not strict: every match. */
  allTextContents(): Promise<string[]>;
  inputValue(): Promise<string>;
  isChecked(): Promise<boolean>;
  /** False when nothing matches now. */
  isEnabled(): Promise<boolean>;
  /** False when nothing matches now. */
  isVisible(): Promise<boolean>;
  /** Not strict. */
  count(): Promise<number>;
  /** One locator per current match, as \`nth(i)\`. */
  all(): Promise<Locator[]>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number }>;
  screenshot(options?: { type?: "png" | "jpeg"; quality?: number }): Promise<ImageRef>;
}

interface RoleOptions {
  name?: string | RegExp;
  exact?: boolean;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
  level?: number;
  /** Also match elements hidden from the accessibility tree. */
  includeHidden?: boolean;
}
interface FilterOptions {
  hasText?: string | RegExp;
  hasNotText?: string | RegExp;
  /** Keeps elements with a descendant matching this locator, which must be on the same page. */
  has?: Locator;
  hasNot?: Locator;
  /** true: visible only; false: hidden only. */
  visible?: boolean;
}
interface ClickOptions {
  button?: "left" | "right" | "middle";
  modifiers?: ReadonlyArray<"Alt" | "Control" | "Meta" | "Shift" | "ControlOrMeta">;
  timeout?: number;
}

/**
 * Retrying assertions on a locator (default 5 s), each one call. A failure is conflict ASSERTION_FAILED with
 * \`data.expected\` and \`data.actual\`. \`.not\` passes on the first check where the opposite holds, so
 * \`.not.toHaveText(old)\` waits for the text to change.
 */
interface LocatorAssertions {
  readonly not: LocatorAssertions;
  toBeVisible(options?: { timeout?: number }): Promise<void>;
  /** Passes on no match too. */
  toBeHidden(options?: { timeout?: number }): Promise<void>;
  toBeEnabled(options?: { timeout?: number }): Promise<void>;
  toBeChecked(options?: { checked?: boolean; timeout?: number }): Promise<void>;
  /** The whole text, whitespace collapsed; a string matches exactly. */
  toHaveText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  toContainText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  toHaveValue(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Not strict. */
  toHaveCount(count: number, options?: { timeout?: number }): Promise<void>;
}

interface PollAssertions {
  readonly not: PollAssertions;
  toBe(expected: unknown): Promise<void>;
  toEqual(expected: unknown): Promise<void>;
  toBeTruthy(): Promise<void>;
  toBeFalsy(): Promise<void>;
  toBeDefined(): Promise<void>;
  toBeUndefined(): Promise<void>;
  toBeNull(): Promise<void>;
  toBeGreaterThan(expected: number): Promise<void>;
  toBeGreaterThanOrEqual(expected: number): Promise<void>;
  toBeLessThan(expected: number): Promise<void>;
  toBeLessThanOrEqual(expected: number): Promise<void>;
  toContain(expected: unknown): Promise<void>;
  toHaveLength(expected: number): Promise<void>;
  toMatch(expected: string | RegExp): Promise<void>;
}

declare const expect: {
  (locator: Locator): LocatorAssertions;
  /**
   * Re-runs \`fn\` until the matcher passes or \`timeout\` (default 5000 ms) runs out, waiting \`intervals\`
   * (default [100, 250, 500, 1000]) between runs, then 1 s. Each call inside \`fn\` is its own call.
   */
  poll<T>(fn: () => T | Promise<T>, options?: { timeout?: number; intervals?: number[] }): PollAssertions;
};
`;
