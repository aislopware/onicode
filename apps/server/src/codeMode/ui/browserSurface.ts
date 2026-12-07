import { ScriptRootRef } from "@onicode/locator-engine/expression";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiHandleMethod, UiSurfaceSpec } from "../UiSurfaceSpec.ts";
import {
  builders,
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_BUILDERS,
  LOCATOR_READ_INPUTS,
  locatorHandles,
  Opt,
  opMethods,
  ScreenshotOptions,
} from "./uiShared.ts";

export const GotoOptions = Schema.Struct({
  waitUntil: Schema.optionalKey(Schema.Literals(["load", "domcontentloaded", "commit"])),
});
/** obu's own tool arguments, checked per op in its run. */
export const ObuArgs = Schema.Record(Schema.String, Schema.Unknown);

const pageInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ root: ScriptRootRef, args });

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

/** obu's tools on one page: `page.obu`, or `browser.obu` for the active tab. */
export const OBU_INPUTS = {
  see: pageInput(Schema.Tuple([Opt(ObuArgs)])),
  state: pageInput(Schema.Tuple([ObuArgs])),
  setState: pageInput(Schema.Tuple([ObuArgs])),
  vision: pageInput(Schema.Tuple([Opt(ObuArgs)])),
  evaluate: pageInput(Schema.Tuple([Schema.String])),
} as const;

const PAGE_ACTIONS = ["goto", "reload", "goBack", "goForward", "close", "setDialogPolicy"] as const;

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

const entries = <T extends Record<string, unknown>>(table: T) =>
  Object.entries(table) as unknown as ReadonlyArray<
    readonly [Extract<keyof T, string>, T[keyof T]]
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
  ...PAGE_ACTIONS.map((name) => row(`browser.page.${name}`, "write", ACT, PAGE_INPUTS[name])),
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

const CONTENT_FRAME: UiHandleMethod = {
  name: "contentFrame",
  kind: "builder",
  returns: "BrowserFrameLocator",
};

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
      ...opMethods("read", "browser.obu", ["see", "state", "vision"]),
      ...opMethods("action", "browser.obu", ["setState", "evaluate"]),
    ],
  },
  {
    name: "BrowserPage",
    methods: [
      ...opMethods("action", "browser.page", [
        "goto",
        "reload",
        "goBack",
        "goForward",
        "close",
        "setDialogPolicy",
      ]),
      ...opMethods("read", "browser.page", ["url", "title", "screenshot"]),
      { name: "lastDialog", kind: "local" },
      { name: "evaluate", kind: "action", op: "browser.obu.evaluate" },
      { name: "keyboard", kind: "builder", returns: "BrowserKeyboard", getter: true },
      { name: "obu", kind: "builder", returns: "BrowserObu", getter: true },
      ...builders(LOCATOR_BUILDERS, "BrowserLocator"),
    ],
  },
  {
    name: "BrowserKeyboard",
    methods: opMethods("action", "browser.page.keyboard", ["press", "type", "down", "up"]),
  },
  ...locatorHandles("browser", "Browser").map((handle) =>
    handle.name === "BrowserLocator"
      ? { ...handle, methods: [...handle.methods, CONTENT_FRAME] }
      : handle,
  ),
  { name: "BrowserFrameLocator", methods: builders(LOCATOR_BUILDERS, "BrowserLocator") },
];

/**
 * Builders and result shaping for the browser handles (`UiSurfaceSpec.prelude`). Page states
 * carry `root` (`{ kind: "page", pin, tab? }`, the pin fresh per `browser.page()`), locator
 * states `expr`. `lastDialog()` reads the dialogs op results report, per page pin.
 */
const BROWSER_PRELUDE = `
const browserDialogs = new MapC();
const browserNavigations = ["browser.page.goto", "browser.page.reload", "browser.page.goBack", "browser.page.goForward"];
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
    if (key === "BrowserRoot.obu") return { root: { kind: "page", pin: uiPin() } };
    if (key === "BrowserPage.keyboard" || key === "BrowserPage.obu") return { root: state.root };
    if (key === "BrowserLocator.contentFrame") return uiLocatorFrom(state.expr, [{ k: "frame" }]);
    if (owner === "BrowserPage") {
      return { expr: { surface: "browser", root: state.root, steps: uiQuery(name, args) } };
    }
    const built = uiLocatorBuild(state.expr, name, args);
    if (built !== undefined) return built;
    throw new TypeErrorC("Unknown builder " + key + ".");
  },
  call(op, key, state, args) {
    if (key === "BrowserPage.lastDialog") {
      const dialog = browserDialogs.get(state.root.pin);
      return dialog === undefined ? null : dialog;
    }
    if (key === "BrowserPage.evaluate") {
      const [code, arg] = args;
      if (typeof code !== "string" && typeof code !== "function") throw new TypeErrorC("page.evaluate takes a function or a string.");
      args = [typeof code === "string" ? code : "(" + String(code) + ")(" + (arg === undefined ? "" : stringify(arg)) + ")"];
    }
    const input = uiInput(state, args);
    const pin = state.expr !== undefined ? state.expr.root.pin : state.root !== undefined ? state.root.pin : undefined;
    return promiseThen.call(call(op, input), (result) => {
      if (op === "browser.newPage") return new BrowserPage({ root: { kind: "page", pin: uiPin(), tab: result.tab } });
      if (op === "browser.locator.all") {
        const out = [];
        for (let n = 0; n < result.count; n++) out.push(new BrowserLocator(uiLocatorFrom(state.expr, [{ k: "nth", n }])));
        return out;
      }
      // Only actions and navigations report dialogs; a page's own value may hold a "dialog" key.
      const reportsDialog = op.startsWith("browser.locator.") || browserNavigations.indexOf(op) >= 0;
      if (reportsDialog && result !== null && typeof result === "object" && "dialog" in result) {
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
 * Same-origin iframes are reached through \`locator.contentFrame()\`; cross-origin ones match nothing, so use
 * \`page.obu.*\` there.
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
  /** \`page.obu\` for the active tab, as \`browser.page()\` picks it. A tab from \`newPage()\` takes its own \`page.obu\`. */
  readonly obu: Obu;
};

/** obu's own tools on one page, for what locators do not cover (reading a whole page, cross-origin frames, cookies, storage). */
interface Obu {
  /** obu \`see\` without \`url\`, \`block\` or \`clear\`. */
  see(args?: Record<string, unknown>): Promise<ObuResult>;
  /** obu \`vision\`; the screenshot comes back in \`images\`, and \`Bun.write(path, await oni.images.bytes(ref))\` saves one. */
  vision(args?: {
    /** Viewport for this capture, \`WxH[@scale]\`, such as "1440x900@2". */
    size?: string;
    /** The whole page. */
    full?: boolean;
    format?: "png" | "jpeg" | "webp";
    /** JPEG or WebP quality, 1-100. */
    quality?: number;
    /** Overlay numbered ref badges on visible controls. */
    marks?: boolean;
    /** Crop to an element ref or a CSS selector. */
    ref?: string;
    selector?: string;
  }): Promise<ObuResult>;
  /** obu \`state\` reads: \`op\` "cookies", "ls", "ss", or "block" without \`classes\`/\`clear\`. */
  state(args: { op: "cookies" | "ls" | "ss" | "block" } & Record<string, unknown>): Promise<ObuResult>;
  /** obu \`state\` writes: set-cookie, del-cookie, set-ls, set-ss, rm-ls, rm-ss, clear-ls, clear-ss, or block with \`classes\`/\`clear\`. */
  setState(args: { op: string } & Record<string, unknown>): Promise<ObuResult>;
  /**
   * Runs JavaScript in the page and returns its JSON value: \`null\` for undefined; \`{ data, note }\` when obu adds a
   * note; \`{ artifact, bytes, next_offset }\` past 8,000 bytes, which \`see({ artifact })\` on the same page pages.
   */
  evaluate(code: string): Promise<unknown>;
}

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
  /**
   * As Playwright's, through \`page.obu.evaluate\`: a function runs in the page as \`(fn)(arg)\`, so it sees only its
   * JSON-serializable \`arg\`, not the script's variables; a string runs as is. Returns what \`obu.evaluate\` does.
   */
  evaluate<A>(fn: string | ((arg: A) => unknown), arg?: A): Promise<unknown>;
  /** obu's own tools on this page. */
  readonly obu: Obu;
  readonly keyboard: {
    /** A key or chord, such as "Enter" or "Control+A", to whatever has focus. */
    press(key: string): Promise<void>;
    type(text: string, options?: { delay?: number }): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  /** \`Bun.write(path, await oni.images.bytes(ref))\` saves it to a file. */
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

interface Locator {
  /**
   * Browser only, as Playwright's: the content document of the matched \`<iframe>\` or \`<frame>\`, which must be
   * one (add \`.first()\` for several). A cross-origin frame matches nothing. Chain it for nested frames.
   */
  contentFrame(): FrameLocator;
}

/** Locators searched inside a frame's document. */
interface FrameLocator {
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByAltText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTitle(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTestId(id: string | RegExp): Locator;
  locator(css: string, options?: FilterOptions): Locator;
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
