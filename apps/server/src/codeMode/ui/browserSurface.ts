import { ScriptLocatorExpr, ScriptRootRef, TextMatch } from "@onicode/locator-engine/expression";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiHandleMethod, UiSurfaceSpec } from "../UiSurfaceSpec.ts";

/** A script's text argument: a string, or a RegExp the prelude sent as `{ re, flags }`. */
export const TextMatchInput = Schema.Union([Schema.String, TextMatch]);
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
export const CheckedOptions = Schema.Struct({
  ...Timeout,
  checked: Schema.optionalKey(Schema.Boolean),
});
export const ScreenshotOptions = Schema.Struct({
  fullPage: Schema.optionalKey(Schema.Boolean),
  type: Schema.optionalKey(Schema.Literals(["png", "jpeg"])),
  quality: Schema.optionalKey(Schema.Int),
});
export const GotoOptions = Schema.Struct({
  waitUntil: Schema.optionalKey(Schema.Literals(["load", "domcontentloaded", "commit"])),
});
const SelectValues = Schema.Union([TextMatchInput, Schema.Array(TextMatchInput)]);
const Files = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
/** obu's own tool arguments, checked per op in its run. */
export const ObuArgs = Schema.Record(Schema.String, Schema.Unknown);

const Opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema);

/** `{ expr, args }`: a locator op's gate input. */
const locatorInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ expr: ScriptLocatorExpr, args });
const PageRoot = ScriptRootRef;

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
  scrollUntilVisible: locatorInput(Schema.Tuple([Opt(WaitOptions)])),
} as const;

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

const pageInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ root: PageRoot, args });

export const PAGE_INPUTS = {
  goto: pageInput(Schema.Tuple([Schema.String, Opt(GotoOptions)])),
  reload: pageInput(Schema.Tuple([Opt(GotoOptions)])),
  goBack: pageInput(Schema.Tuple([Opt(GotoOptions)])),
  goForward: pageInput(Schema.Tuple([Opt(GotoOptions)])),
  close: pageInput(Schema.Tuple([])),
  url: pageInput(Schema.Tuple([])),
  title: pageInput(Schema.Tuple([])),
  screenshot: pageInput(Schema.Tuple([Opt(ScreenshotOptions)])),
  setDialogPolicy: pageInput(
    Schema.Tuple([
      Schema.Struct({ accept: Schema.Boolean, promptText: Schema.optionalKey(Schema.String) }),
    ]),
  ),
} as const;

export const KEYBOARD_INPUTS = {
  press: pageInput(Schema.Tuple([Schema.String])),
  type: pageInput(Schema.Tuple([Schema.String, Opt(Schema.Struct({ delay: Opt(Schema.Finite) }))])),
  down: pageInput(Schema.Tuple([Schema.String])),
  up: pageInput(Schema.Tuple([Schema.String])),
} as const;

const rootInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ args });

export const ROOT_INPUTS = {
  newPage: rootInput(Schema.Tuple([Opt(Schema.String)])),
  tabs: rootInput(Schema.Tuple([])),
  info: rootInput(Schema.Tuple([])),
} as const;

export const OBU_INPUTS = {
  see: rootInput(Schema.Tuple([Opt(ObuArgs)])),
  state: rootInput(Schema.Tuple([ObuArgs])),
  setState: rootInput(Schema.Tuple([ObuArgs])),
  vision: rootInput(Schema.Tuple([Opt(ObuArgs)])),
  evaluate: rootInput(Schema.Tuple([Schema.String])),
} as const;

const row = (
  op: string,
  access: OpMeta["access"],
  directEquivalent: string,
  inputSchema: Schema.Top,
): OpMeta => ({
  op,
  tool: op,
  server: "browser",
  access,
  directOnly: false,
  directEquivalent,
  inputSchema,
});

const ACT = "mcp__browser__act";
const SEE = "mcp__browser__see";
const STATE = "mcp__browser__state";
const VISION = "mcp__browser__vision";

const entries = <T extends Record<string, Schema.Top>>(table: T) =>
  Object.entries(table) as unknown as ReadonlyArray<
    readonly [Extract<keyof T, string>, Schema.Top]
  >;

export const BROWSER_OPS: ReadonlyArray<OpMeta> = [
  ...entries(LOCATOR_ACTION_INPUTS).map(([verb, schema]) =>
    row(`browser.locator.${verb}`, "write", ACT, schema),
  ),
  ...entries(LOCATOR_READ_INPUTS).map(([verb, schema]) =>
    row(`browser.locator.${verb}`, "read", SEE, schema),
  ),
  ...entries(EXPECT_INPUTS).map(([matcher, schema]) =>
    row(`browser.expect.${matcher}`, "read", SEE, schema),
  ),
  ...(["goto", "reload", "goBack", "goForward", "close", "setDialogPolicy"] as const).map((name) =>
    row(`browser.page.${name}`, "write", ACT, PAGE_INPUTS[name]),
  ),
  ...entries(KEYBOARD_INPUTS).map(([name, schema]) =>
    row(`browser.page.keyboard.${name}`, "write", ACT, schema),
  ),
  row("browser.newPage", "write", ACT, ROOT_INPUTS.newPage),
  row("browser.tabs", "read", STATE, ROOT_INPUTS.tabs),
  row("browser.info", "read", STATE, ROOT_INPUTS.info),
  ...(["url", "title", "screenshot"] as const).map((name) =>
    row(`browser.page.${name}`, "read", STATE, PAGE_INPUTS[name]),
  ),
  row("browser.obu.see", "read", SEE, OBU_INPUTS.see),
  row("browser.obu.vision", "read", VISION, OBU_INPUTS.vision),
  row("browser.obu.state", "read", STATE, OBU_INPUTS.state),
  row("browser.obu.setState", "write", STATE, OBU_INPUTS.setState),
  row("browser.obu.evaluate", "write", ACT, OBU_INPUTS.evaluate),
];

const LOCATOR_BUILDERS = [
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByAltText",
  "getByTitle",
  "getByTestId",
  "locator",
] as const;

const builders = (names: ReadonlyArray<string>, returns: string): Array<UiHandleMethod> =>
  names.map((name) => ({ name, kind: "builder", returns }));

const ops = (
  kind: UiHandleMethod["kind"],
  prefix: string,
  names: ReadonlyArray<string>,
): Array<UiHandleMethod> => names.map((name) => ({ name, kind, op: `${prefix}.${name}` }));

const BROWSER_HANDLES: ReadonlyArray<UiHandleClass> = [
  {
    name: "BrowserRoot",
    methods: [
      { name: "page", kind: "builder", returns: "BrowserPage" },
      { name: "newPage", kind: "action", op: "browser.newPage", returns: "BrowserPage" },
      { name: "tabs", kind: "read", op: "browser.tabs" },
      { name: "info", kind: "read", op: "browser.info" },
      { name: "obu", kind: "builder", returns: "BrowserObu", getter: true },
    ],
  },
  {
    name: "BrowserObu",
    methods: [
      ...ops("read", "browser.obu", ["see", "state", "vision"]),
      ...ops("action", "browser.obu", ["setState", "evaluate"]),
    ],
  },
  {
    name: "BrowserPage",
    methods: [
      ...ops("action", "browser.page", [
        "goto",
        "reload",
        "goBack",
        "goForward",
        "close",
        "setDialogPolicy",
      ]),
      ...ops("read", "browser.page", ["url", "title", "screenshot"]),
      { name: "lastDialog", kind: "local" },
      { name: "keyboard", kind: "builder", returns: "BrowserKeyboard", getter: true },
      ...builders(LOCATOR_BUILDERS, "BrowserLocator"),
    ],
  },
  {
    name: "BrowserKeyboard",
    methods: ops("action", "browser.page.keyboard", ["press", "type", "down", "up"]),
  },
  {
    name: "BrowserLocator",
    expect: "BrowserExpect",
    methods: [
      ...builders(
        [...LOCATOR_BUILDERS, "filter", "or", "and", "first", "last", "nth"],
        "BrowserLocator",
      ),
      ...ops("action", "browser.locator", Object.keys(LOCATOR_ACTION_INPUTS)),
      ...ops(
        "read",
        "browser.locator",
        Object.keys(LOCATOR_READ_INPUTS).filter((name) => name !== "all"),
      ),
      { name: "all", kind: "read", op: "browser.locator.all", returns: "BrowserLocator[]" },
    ],
  },
  {
    name: "BrowserExpect",
    methods: [
      { name: "not", kind: "builder", returns: "BrowserExpect", getter: true },
      ...ops("expect", "browser.expect", Object.keys(EXPECT_INPUTS)),
    ],
  },
];

/**
 * Builders and result shaping for the browser handles (`UiSurfaceSpec.prelude`). Page states
 * carry `root` (`{ kind: "page", pin, tab? }`, the pin fresh per `browser.page()`), locator
 * states `expr`. `lastDialog()` reads the dialogs op results report, per page pin.
 */
const BROWSER_PRELUDE = `
const browserDialogs = new MapC();
const browserText = (v, what) => {
  if (typeof v === "string") return { s: v };
  if (v instanceof RegExp) return { re: v.source, flags: v.flags };
  throw new TypeErrorC(what + " takes a string or a RegExp.");
};
const browserArg = (v) => {
  if (v instanceof RegExp) return { re: v.source, flags: v.flags };
  if (Array.isArray(v)) return v.map(browserArg);
  if (v !== null && typeof v === "object") {
    const out = {};
    for (const key of Object.keys(v)) out[key] = browserArg(v[key]);
    return out;
  }
  return v;
};
const browserArgs = (args) => {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  const out = [];
  for (let i = 0; i < end; i++) out.push(args[i] === undefined ? null : browserArg(args[i]));
  return out;
};
const browserTextOptions = (options) => {
  const out = {};
  if (options !== undefined && options !== null && options.exact !== undefined) out.exact = !!options.exact;
  return out;
};
const ROLE_FLAGS = ["checked", "disabled", "expanded", "selected", "pressed", "includeHidden"];
const browserQuery = (key, args) => {
  const [a, options] = args;
  switch (key) {
    case "getByRole": {
      if (typeof a !== "string") throw new TypeErrorC("getByRole takes an ARIA role name.");
      const step = { k: "role", role: a };
      if (options !== undefined && options !== null) {
        if (options.name !== undefined) step.name = browserText(options.name, "getByRole's name");
        if (options.exact !== undefined) step.exact = !!options.exact;
        for (const flag of ROLE_FLAGS) if (options[flag] !== undefined) step[flag] = !!options[flag];
        if (options.level !== undefined) step.level = options.level;
      }
      return [step];
    }
    case "getByText": return [{ k: "text", m: browserText(a, "getByText"), ...browserTextOptions(options) }];
    case "getByLabel": return [{ k: "label", m: browserText(a, "getByLabel"), ...browserTextOptions(options) }];
    case "getByPlaceholder": return [{ k: "placeholder", m: browserText(a, "getByPlaceholder"), ...browserTextOptions(options) }];
    case "getByAltText": return [{ k: "altText", m: browserText(a, "getByAltText"), ...browserTextOptions(options) }];
    case "getByTitle": return [{ k: "title", m: browserText(a, "getByTitle"), ...browserTextOptions(options) }];
    case "getByTestId": return [{ k: "testId", m: browserText(a, "getByTestId") }];
    case "locator": {
      if (typeof a !== "string") throw new TypeErrorC("locator takes a CSS selector.");
      const steps = [{ k: "css", selector: a }];
      if (options !== undefined && options !== null) steps.push(browserFilter(options));
      return steps;
    }
  }
  return undefined;
};
const browserNested = (v, what) => {
  const state = uiState(v);
  if (state.expr === undefined) throw new TypeErrorC(what + " takes a locator.");
  return state.expr;
};
const browserFilter = (options) => {
  if (options === null || typeof options !== "object") throw new TypeErrorC("filter takes an options object.");
  const step = { k: "filter" };
  if (options.hasText !== undefined) step.hasText = browserText(options.hasText, "filter's hasText");
  if (options.hasNotText !== undefined) step.hasNotText = browserText(options.hasNotText, "filter's hasNotText");
  if (options.has !== undefined) step.has = browserNested(options.has, "filter's has");
  if (options.hasNot !== undefined) step.hasNot = browserNested(options.hasNot, "filter's hasNot");
  if (options.visible !== undefined) step.visible = !!options.visible;
  return step;
};
const browserLocatorFrom = (expr, steps) => ({ expr: { surface: expr.surface, root: expr.root, steps: [...expr.steps, ...steps] } });
const browser$ = {
  build(state, key, args) {
    const dot = key.indexOf(".");
    const owner = dot < 0 ? key : key.slice(0, dot), name = dot < 0 ? key : key.slice(dot + 1);
    if (key === "expect") return { expr: state.expr, not: false };
    if (key === "BrowserExpect.not") return { expr: state.expr, not: !state.not };
    if (key === "BrowserRoot.page") {
      const tab = args[0];
      if (tab !== undefined && typeof tab !== "string") throw new TypeErrorC("browser.page takes a tab id.");
      return { root: tab === undefined ? { kind: "page", pin: uiPin() } : { kind: "page", pin: uiPin(), tab } };
    }
    if (key === "BrowserRoot.obu") return {};
    if (key === "BrowserPage.keyboard") return { root: state.root };
    if (owner === "BrowserPage") {
      return { expr: { surface: "browser", root: state.root, steps: browserQuery(name, args) } };
    }
    const query = browserQuery(name, args);
    if (query !== undefined) return browserLocatorFrom(state.expr, query);
    switch (name) {
      case "filter": return browserLocatorFrom(state.expr, [browserFilter(args[0])]);
      case "or": return browserLocatorFrom(state.expr, [{ k: "or", other: browserNested(args[0], "or") }]);
      case "and": return browserLocatorFrom(state.expr, [{ k: "and", other: browserNested(args[0], "and") }]);
      case "first": return browserLocatorFrom(state.expr, [{ k: "nth", n: 0 }]);
      case "last": return browserLocatorFrom(state.expr, [{ k: "nth", n: -1 }]);
      case "nth": {
        const n = args[0];
        if (typeof n !== "number" || n !== Math.trunc(n)) throw new TypeErrorC("nth takes an integer.");
        return browserLocatorFrom(state.expr, [{ k: "nth", n }]);
      }
    }
    throw new TypeErrorC("Unknown builder " + key + ".");
  },
  call(op, key, state, args) {
    if (key === "BrowserPage.lastDialog") {
      const dialog = browserDialogs.get(state.root.pin);
      return dialog === undefined ? null : dialog;
    }
    const sent = browserArgs(args);
    const input = state.expr !== undefined
      ? (state.not !== undefined ? { expr: state.expr, not: state.not, args: sent } : { expr: state.expr, args: sent })
      : state.root !== undefined ? { root: state.root, args: sent } : { args: sent };
    const pin = state.expr !== undefined ? state.expr.root.pin : state.root !== undefined ? state.root.pin : undefined;
    return promiseThen.call(call(op, input), (result) => {
      if (op === "browser.newPage") return new BrowserPage({ root: { kind: "page", pin: uiPin(), tab: result.tab } });
      if (op === "browser.locator.all") {
        const out = [];
        for (let n = 0; n < result.count; n++) out.push(new BrowserLocator(browserLocatorFrom(state.expr, [{ k: "nth", n }])));
        return out;
      }
      if (result !== null && typeof result === "object" && "dialog" in result) {
        if (pin !== undefined && result.dialog !== undefined && result.dialog !== null) browserDialogs.set(pin, result.dialog);
        if (op.startsWith("browser.locator.")) return result.value;
        const { dialog: _dialog, ...rest } = result;
        return rest;
      }
      return result;
    });
  },
};
`;

const BROWSER_TYPINGS = `/**
 * The browser: pages in the target browser use is set to (\`browser.info()\` says which). Each action, read and
 * assertion is one call. Locators follow Playwright: a string matches case-insensitively as a substring after
 * whitespace is collapsed, \`exact: true\` matches the whole string, a RegExp is tested as is. Text matches hidden
 * elements too; actions wait for one visible, enabled, stable match that receives the click.
 * Cross-origin iframes are not reached; use \`browser.obu.*\` there.
 */
declare const browser: {
  /** The active tab when \`tab\` is omitted, bound at the page's first call for the whole script. */
  page(tab?: string): Page;
  /** Opens a tab in the background and returns it. Close it with \`page.close()\`. */
  newPage(url?: string): Promise<Page>;
  /** This thread's tabs. \`active\` marks the tab \`browser.page()\` uses. */
  tabs(): Promise<Array<{ id: string; url: string; title: string; active: boolean }>>;
  /** Which browser this is, and what that means for the task. */
  info(): Promise<{ target: "panel" | "isolated" | "personal"; note: string | null }>;
  /** obu's own tools, for what locators do not cover (reading a whole page, cross-origin frames, cookies, storage). */
  obu: {
    /** obu \`see\` without \`url\`, \`block\` or \`clear\`. */
    see(args?: Record<string, unknown>): Promise<ObuResult>;
    /** obu \`vision\` without \`url\` or \`path\`; the screenshot comes back in \`images\`. */
    vision(args?: Record<string, unknown>): Promise<ObuResult>;
    /** obu \`state\` reads: \`op\` "cookies", "ls", "ss", or "block" without \`classes\`/\`clear\`. */
    state(args: { op: "cookies" | "ls" | "ss" | "block" } & Record<string, unknown>): Promise<ObuResult>;
    /** obu \`state\` writes: set-cookie, del-cookie, set-ls, set-ss, rm-ls, rm-ss, clear-ls, clear-ss, or block with \`classes\`/\`clear\`. */
    setState(args: { op: string } & Record<string, unknown>): Promise<ObuResult>;
    /**
     * Runs JavaScript in the page and returns its JSON value: \`null\` for undefined; \`{ data, note }\` when obu adds a
     * note; \`{ artifact, bytes, next_offset }\` past 8,000 bytes, which \`browser.obu.see({ artifact })\` pages.
     */
    evaluate(code: string): Promise<unknown>;
  };
};

interface ObuResult { text: string; images: ImageRef[] }

interface Page {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "commit" }): Promise<{ url: string; title: string; status?: number; blocked?: string }>;
  /** Always navigates, even to the current URL. */
  reload(options?: { waitUntil?: "load" | "domcontentloaded" | "commit" }): Promise<{ url: string; title: string; status?: number }>;
  goBack(): Promise<{ url: string; title: string }>;
  goForward(): Promise<{ url: string; title: string }>;
  url(): Promise<string>;
  title(): Promise<string>;
  close(): Promise<void>;
  /** Dialogs are dismissed unless this says otherwise. */
  setDialogPolicy(policy: { accept: boolean; promptText?: string }): Promise<void>;
  /** The last dialog an action or navigation on this page reported, or null. */
  lastDialog(): { type: string; message: string } | null;
  readonly keyboard: {
    /** A key or chord, such as "Enter" or "Control+A", to whatever has focus. */
    press(key: string): Promise<void>;
    type(text: string, options?: { delay?: number }): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  screenshot(options?: { fullPage?: boolean; type?: "png" | "jpeg"; quality?: number }): Promise<ImageRef>;
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByAltText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTitle(text: string | RegExp, options?: { exact?: boolean }): Locator;
  /** Matches \`data-testid\` exactly. */
  getByTestId(id: string | RegExp): Locator;
  locator(css: string, options?: FilterOptions): Locator;
}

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
  scrollUntilVisible(options?: { timeout?: number }): Promise<void>;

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
`;

export const BROWSER_SURFACE: UiSurfaceSpec = {
  surface: "browser",
  root: "browser",
  rootClass: "BrowserRoot",
  ops: BROWSER_OPS,
  handles: BROWSER_HANDLES,
  prelude: BROWSER_PRELUDE,
  typings: BROWSER_TYPINGS,
};
