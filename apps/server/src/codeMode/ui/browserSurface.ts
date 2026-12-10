import { ScriptLocatorExpr, ScriptRootRef } from "@onicode/locator-engine/expression";
import {
  ColorScheme,
  SeeArgs,
  StateOp,
  VisionArgs,
  VisionFormat,
  WaitUntil,
} from "@onicode/obu-core/rpc";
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
  TextMatchInput,
  WaitOptions,
} from "./uiShared.ts";

const GotoOptions = Schema.Struct({
  waitUntil: Opt(WaitUntil),
});
const ReloadOptions = Schema.Struct({
  waitUntil: Opt(WaitUntil),
  ignoreCache: Opt(Schema.Boolean),
});
const LoadState = Schema.Literals(["load", "domcontentloaded", "networkidle"]);
const StorageKind = Schema.Literals(["local", "session"]);
const SameSite = Schema.Literals(["Strict", "Lax", "None"]);
const CookieFilter = Schema.Struct({
  url: Opt(Schema.String),
  domain: Opt(Schema.String),
});
const SetCookieInput = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  url: Opt(Schema.String),
  domain: Opt(Schema.String),
  path: Opt(Schema.String),
  secure: Opt(Schema.Boolean),
  httpOnly: Opt(Schema.Boolean),
  sameSite: Opt(SameSite),
});
const DeleteCookieInput = Schema.Struct({
  name: Schema.String,
  url: Opt(Schema.String),
  domain: Opt(Schema.String),
  path: Opt(Schema.String),
});
const PageLogOptions = Schema.Struct({
  clear: Opt(Schema.Boolean),
  limit: Opt(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 500 }))),
});
const ViewportSizeInput = Schema.Struct({
  width: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 8_192 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 8_192 })),
  scale: Opt(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0.25), Schema.isLessThanOrEqualTo(4)),
  ),
});
const EmulateMediaInput = Schema.Struct({
  colorScheme: Opt(Schema.NullOr(ColorScheme)),
});
const ExpectDialogInput = Schema.Struct({
  accept: Schema.Boolean,
  promptText: Opt(Schema.String),
  matchText: Opt(Schema.String),
});
const ObuVisionInputArgs = Schema.Struct({
  ...VisionArgs.fields,
  format: Opt(VisionFormat),
});

const pageInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ root: ScriptRootRef, args });

export const BROWSER_LOCATOR_INPUTS = {
  evaluate: Schema.Struct({
    expr: ScriptLocatorExpr,
    args: Schema.Tuple([Schema.String, Opt(WaitOptions)]),
  }),
} as const;

export const PAGE_INPUTS = {
  goto: pageInput(Schema.Tuple([Schema.String, Opt(GotoOptions)])),
  reload: pageInput(Schema.Tuple([Opt(ReloadOptions)])),
  goBack: pageInput(Schema.Tuple([Opt(GotoOptions)])),
  goForward: pageInput(Schema.Tuple([Opt(GotoOptions)])),
  close: pageInput(Schema.Tuple([])),
  url: pageInput(Schema.Tuple([])),
  title: pageInput(Schema.Tuple([])),
  screenshot: pageInput(Schema.Tuple([Opt(ScreenshotOptions)])),
  setDialogPolicy: pageInput(
    Schema.Tuple([Schema.Struct({ accept: Schema.Boolean, promptText: Opt(Schema.String) })]),
  ),
  expectDialog: pageInput(Schema.Tuple([ExpectDialogInput])),
  dialogs: pageInput(Schema.Tuple([])),
  downloads: pageInput(Schema.Tuple([])),
  waitForDownload: pageInput(Schema.Tuple([Opt(WaitOptions)])),
  waitForURL: pageInput(Schema.Tuple([TextMatchInput, Opt(WaitOptions)])),
  waitForLoadState: pageInput(Schema.Tuple([Opt(Schema.NullOr(LoadState)), Opt(WaitOptions)])),
  cookies: pageInput(Schema.Tuple([Opt(CookieFilter)])),
  setCookie: pageInput(Schema.Tuple([SetCookieInput])),
  deleteCookie: pageInput(Schema.Tuple([DeleteCookieInput])),
  storage: pageInput(Schema.Tuple([StorageKind])),
  setStorage: pageInput(Schema.Tuple([StorageKind, Schema.String, Schema.String])),
  removeStorage: pageInput(Schema.Tuple([StorageKind, Schema.String])),
  clearStorage: pageInput(Schema.Tuple([StorageKind])),
  console: pageInput(Schema.Tuple([Opt(PageLogOptions)])),
  network: pageInput(Schema.Tuple([Opt(PageLogOptions)])),
  setViewportSize: pageInput(Schema.Tuple([ViewportSizeInput])),
  emulateMedia: pageInput(Schema.Tuple([EmulateMediaInput])),
  blockUrls: pageInput(Schema.Tuple([Schema.Array(Schema.String).check(Schema.isMaxLength(256))])),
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
  newPage: rootInput(Schema.Tuple([Opt(Schema.NullOr(Schema.String)), Opt(GotoOptions)])),
  tabs: rootInput(Schema.Tuple([])),
  info: rootInput(Schema.Tuple([])),
} as const;

/** obu's tools on one page: `page.obu`, or `browser.obu` for the active tab. */
export const OBU_INPUTS = {
  see: pageInput(Schema.Tuple([Opt(SeeArgs)])),
  state: pageInput(Schema.Tuple([StateOp])),
  setState: pageInput(Schema.Tuple([StateOp])),
  vision: pageInput(Schema.Tuple([Opt(ObuVisionInputArgs)])),
  evaluate: pageInput(
    Schema.Tuple([Schema.String, Opt(Schema.Struct({ ref: Opt(Schema.String) }))]),
  ),
} as const;

const PAGE_ACT_WRITES = [
  "goto",
  "reload",
  "goBack",
  "goForward",
  "close",
  "setDialogPolicy",
  "expectDialog",
  "setViewportSize",
  "emulateMedia",
] as const;

const PAGE_STATE_WRITES = [
  "setCookie",
  "deleteCookie",
  "setStorage",
  "removeStorage",
  "clearStorage",
  "blockUrls",
] as const;

const PAGE_STATE_READS = [
  "url",
  "title",
  "screenshot",
  "dialogs",
  "downloads",
  "waitForDownload",
  "waitForURL",
  "waitForLoadState",
  "cookies",
  "storage",
] as const;

const PAGE_SEE_READS = ["console", "network"] as const;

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
  row("browser.locator.evaluate", "write", ACT, BROWSER_LOCATOR_INPUTS.evaluate),
  ...entries(LOCATOR_READ_INPUTS).map(([verb, schema]) =>
    row(`browser.locator.${verb}`, "read", SEE, schema),
  ),
  ...entries(EXPECT_INPUTS).map(([matcher, schema]) =>
    row(`browser.expect.${matcher}`, "read", SEE, schema),
  ),
  ...PAGE_ACT_WRITES.map((name) => row(`browser.page.${name}`, "write", ACT, PAGE_INPUTS[name])),
  ...PAGE_STATE_WRITES.map((name) =>
    row(`browser.page.${name}`, "write", STATE, PAGE_INPUTS[name]),
  ),
  ...entries(KEYBOARD_INPUTS).map(([name, schema]) =>
    row(`browser.page.keyboard.${name}`, "write", ACT, schema),
  ),
  row("browser.newPage", "write", ACT, ROOT_INPUTS.newPage),
  row("browser.tabs", "read", STATE, ROOT_INPUTS.tabs),
  row("browser.info", "read", STATE, ROOT_INPUTS.info),
  ...PAGE_STATE_READS.map((name) => row(`browser.page.${name}`, "read", STATE, PAGE_INPUTS[name])),
  ...PAGE_SEE_READS.map((name) => row(`browser.page.${name}`, "read", SEE, PAGE_INPUTS[name])),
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

const LOCATOR_EVALUATE: UiHandleMethod = {
  name: "evaluate",
  kind: "action",
  op: "browser.locator.evaluate",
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
      ...opMethods("action", "browser.page", [...PAGE_ACT_WRITES, ...PAGE_STATE_WRITES]),
      ...opMethods("read", "browser.page", [...PAGE_STATE_READS, ...PAGE_SEE_READS]),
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
      ? { ...handle, methods: [...handle.methods, CONTENT_FRAME, LOCATOR_EVALUATE] }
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
    if (key === "BrowserLocator.evaluate") {
      const [code, arg, opts] = args;
      if (typeof code !== "string" && typeof code !== "function") throw new TypeErrorC("locator.evaluate takes a function or a string.");
      const js = typeof code === "string"
        ? code
        : "(el) => (" + String(code) + ")(el" + (arg === undefined ? "" : ", " + stringify(arg)) + ")";
      const options = opts !== undefined ? opts : (typeof code === "string" && arg !== null && typeof arg === "object" && "timeout" in arg ? arg : undefined);
      args = options === undefined ? [js] : [js, options];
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
      if (op === "browser.obu.evaluate") {
        if (result !== null && typeof result === "object" && "value" in result && Array.isArray(result.notes)) {
          if (pin !== undefined && result.dialog !== undefined && result.dialog !== null) browserDialogs.set(pin, result.dialog);
          return key === "BrowserPage.evaluate"
            ? result.value
            : { value: result.value, notes: result.notes };
        }
        return result;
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
  newPage(url?: string, options?: { waitUntil?: BrowserWaitUntil }): Promise<Page>;
  /** This thread's tabs. \`active\` marks the tab \`browser.page()\` uses. */
  tabs(): Promise<Array<{ id: string; url: string; title: string; active: boolean }>>;
  /** Which browser this is, and what that means for the task. */
  info(): Promise<{ target: "panel" | "isolated" | "personal"; note: string | null }>;
  /** \`page.obu\` for the active tab, as \`browser.page()\` picks it. A tab from \`newPage()\` takes its own \`page.obu\`. */
  readonly obu: Obu;
};

type BrowserWaitUntil = "load" | "domcontentloaded" | "commit" | "networkidle";

interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expires?: number;
  session?: boolean;
}

interface BrowserDialogSummary {
  type: string;
  message: string;
  handled: boolean;
  accepted?: boolean;
  via?: string;
  timestampMs?: number;
}

interface BrowserDownloadSummary {
  guid: string;
  url: string;
  suggestedFilename: string;
  state: "inProgress" | "completed" | "canceled";
  filePath?: string;
  totalBytes?: number;
  receivedBytes?: number;
  startedAtMs?: number;
  completedAtMs?: number;
}

interface BrowserConsoleLogEntry {
  level: string;
  text: string;
  source?: string;
  lineNumber?: number;
  timestampMs: number;
}

interface BrowserNetworkLogEntry {
  requestId: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  failed?: boolean;
  errorText?: string;
  startedAtMs: number;
  finishedAtMs?: number;
}

interface ObuSeeArgs {
  mode?: "model" | "content" | "outline";
  filter?: string;
  content?: boolean;
  find?: string;
  extract?: "links" | "forms" | "json" | "auto";
  sort?: "confidence" | "top" | "new" | "controversial" | "old" | "qa";
  template?: Record<string, unknown>;
  limit?: number;
  logs?: "console" | "network" | "xhr";
  preview?: boolean;
  changes?: boolean;
  items?: boolean;
  scope?: string;
  budget?: number;
  artifact?: string;
  offset?: number;
  format?: "text" | "json";
}

type ObuStateReadArgs =
  | { op: "cookies"; url?: string; domain?: string }
  | { op: "ls" | "ss" | "block" };

type ObuStateWriteArgs =
  | {
      op: "set-cookie";
      name: string;
      value: string;
      url?: string;
      domain?: string;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: "Strict" | "Lax" | "None";
    }
  | { op: "del-cookie"; name: string; url?: string; domain?: string; path?: string }
  | { op: "set-ls" | "set-ss"; name: string; value: string }
  | { op: "rm-ls" | "rm-ss"; name: string }
  | { op: "clear-ls" | "clear-ss" }
  | { op: "block"; classes?: string; clear?: boolean };

/** obu's own tools on one page, for what locators do not cover (reading a whole page, cross-origin frames, artifacts). */
interface Obu {
  /** obu \`see\` without \`url\`, \`block\` or \`clear\`. */
  see(args?: ObuSeeArgs): Promise<ObuResult>;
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
  state(args: ObuStateReadArgs): Promise<ObuResult>;
  /** obu \`state\` writes: set-cookie, del-cookie, set-ls, set-ss, rm-ls, rm-ss, clear-ls, clear-ss, or block with \`classes\`/\`clear\`. */
  setState(args: ObuStateWriteArgs): Promise<ObuResult>;
  /**
   * Runs JavaScript in the page's main world and returns \`{ value, notes }\` (\`null\` for undefined; results over
   * 1 MiB fail with \`result_too_large\`). Pass \`{ ref }\` to bind \`el\` to an element ref from \`see\`.
   * Console output on isolated stealth sessions is read on demand via \`page.console()\` or \`see({ logs: "console" })\`.
   */
  evaluate(code: string, options?: { ref?: string }): Promise<{ value: unknown; notes: string[] }>;
}

interface ObuResult { text: string; data?: unknown; notes: string[]; images: ImageRef[] }

interface Page {
  goto(url: string, options?: { waitUntil?: BrowserWaitUntil }): Promise<{ url: string; title: string; status?: number; blocked?: string }>;
  /** Always navigates, even to the current URL. */
  reload(options?: { waitUntil?: BrowserWaitUntil; ignoreCache?: boolean }): Promise<{ url: string; title: string; status?: number }>;
  goBack(options?: { waitUntil?: BrowserWaitUntil }): Promise<{ url: string; title: string }>;
  goForward(options?: { waitUntil?: BrowserWaitUntil }): Promise<{ url: string; title: string }>;
  url(): Promise<string>;
  title(): Promise<string>;
  close(): Promise<void>;
  /** Waits until the page URL matches a substring or RegExp and returns the matched URL. */
  waitForURL(pattern: string | RegExp, options?: { timeout?: number }): Promise<string>;
  /** Waits for the page to reach a load state (default "load"). */
  waitForLoadState(state?: "load" | "domcontentloaded" | "networkidle", options?: { timeout?: number }): Promise<void>;
  /** Dialogs are dismissed unless this says otherwise. */
  setDialogPolicy(policy: { accept: boolean; promptText?: string }): Promise<void>;
  /** Registers a one-shot handler for the next matching dialog. */
  expectDialog(policy: { accept: boolean; promptText?: string; matchText?: string }): Promise<void>;
  /** Dialogs observed on this page. */
  dialogs(): Promise<BrowserDialogSummary[]>;
  /** The last dialog an action, navigation or evaluate on this page reported, or null. */
  lastDialog(): { type: string; message: string } | null;
  /** Downloads observed on this page. */
  downloads(): Promise<BrowserDownloadSummary[]>;
  /** Waits for the next download to finish and returns its summary. */
  waitForDownload(options?: { timeout?: number }): Promise<BrowserDownloadSummary>;
  cookies(filter?: { url?: string; domain?: string }): Promise<BrowserCookie[]>;
  setCookie(cookie: {
    name: string;
    value: string;
    url?: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: "Strict" | "Lax" | "None";
  }): Promise<void>;
  deleteCookie(cookie: { name: string; url?: string; domain?: string; path?: string }): Promise<void>;
  storage(kind: "local" | "session"): Promise<Record<string, string>>;
  setStorage(kind: "local" | "session", key: string, value: string): Promise<void>;
  removeStorage(kind: "local" | "session", key: string): Promise<void>;
  clearStorage(kind: "local" | "session"): Promise<void>;
  /** Recent console entries; on isolated stealth sessions this attaches briefly to read live logs. */
  console(options?: { clear?: boolean; limit?: number }): Promise<BrowserConsoleLogEntry[]>;
  /** Recent network requests and responses. */
  network(options?: { clear?: boolean; limit?: number }): Promise<BrowserNetworkLogEntry[]>;
  setViewportSize(size: { width: number; height: number; scale?: number }): Promise<void>;
  emulateMedia(media: { colorScheme?: "light" | "dark" | "no-preference" | null }): Promise<void>;
  /** Blocks matching URL patterns (empty array clears). */
  blockUrls(patterns: string[]): Promise<void>;
  /**
   * As Playwright's: a function runs in the page as \`(fn)(arg)\`, so it sees only its JSON-serializable \`arg\`,
   * not the script's variables; a string runs as is. Returns the JSON value directly.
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
  screenshot(options?: { fullPage?: boolean; type?: "png" | "jpeg" | "webp"; quality?: number }): Promise<ImageRef>;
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
  /**
   * Browser only, as Playwright's: waits for one matched element and runs \`fn(el, arg)\` (or a JS expression
   * using \`el\`) in the page, returning its JSON value.
   */
  evaluate<A>(fn: string | ((el: Element, arg: A) => unknown), arg?: A, options?: { timeout?: number }): Promise<unknown>;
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
