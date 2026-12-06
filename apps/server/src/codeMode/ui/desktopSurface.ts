import { ScriptRootRef } from "@onicode/locator-engine/expression";
import { DESKTOP_ROLE_TABLES } from "@onicode/locator-engine/roles/desktop";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiSurfaceSpec } from "../UiSurfaceSpec.ts";
import {
  CUA_TOOL_INPUT_SCHEMA,
  CUA_WRITE_SINK_KEYS,
  type CuaOs,
  type CuaTool,
  cuaToolsTypings,
  desktopPlatformOf,
  RUN_STEPS_INPUT_SCHEMA,
  runStepsCallCost,
} from "./cuaTable.ts";
import { CUA_TABLE } from "./cuaTable.generated.ts";
import {
  builders,
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_ACTION_SINK_ARGS,
  LOCATOR_BUILDERS,
  LOCATOR_READ_INPUTS,
  locatorHandles,
  opMethods,
  uiTaint,
} from "./uiShared.ts";

// The catalogue is static per process (canon 36), so the OS's cua table is chosen at module load.
// oxlint-disable-next-line onicode/no-global-process-runtime -- module constant, no Effect graph yet
const DESKTOP_OS: CuaOs = desktopPlatformOf(process.platform);
export const DESKTOP_TOOLS: ReadonlyArray<CuaTool> = CUA_TABLE[DESKTOP_OS];

/** `computer.*` is offered only where the OS's role table is pinned by recordings (§4.8). */
export const desktopRolesFinal = (platform: NodeJS.Platform) =>
  DESKTOP_ROLE_TABLES[desktopPlatformOf(platform)].final;

const rootInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ root: ScriptRootRef, args });

export const DESKTOP_INPUTS = {
  launch: rootInput(Schema.Tuple([])),
  isRunning: rootInput(Schema.Tuple([])),
  press: rootInput(Schema.Tuple([Schema.String])),
  menu: rootInput(Schema.Tuple([Schema.Array(Schema.String)])),
  appScreenshot: rootInput(Schema.Tuple([])),
  title: rootInput(Schema.Tuple([])),
  windowScreenshot: rootInput(Schema.Tuple([])),
};

/**
 * The front window can be a browser or a mail client, so what a read returns is someone else's
 * text (§2.5); a write whose `sinkArgs` carry the script's data types it into that app.
 */
const row = (
  op: string,
  access: OpMeta["access"],
  directEquivalent: string,
  inputSchema: Schema.Top,
  taint: Pick<OpMeta, "taint" | "sinkArgs">,
  extra: Pick<OpMeta, "callCost"> = {},
): OpMeta => ({
  op,
  tool: op,
  server: "computer",
  access,
  ...taint,
  directOnly: false,
  directEquivalent,
  inputSchema,
  ...extra,
});

const READS = uiTaint(true, []);
const sinkKeys = (tool: string): ReadonlyArray<string | number> =>
  tool in CUA_WRITE_SINK_KEYS
    ? CUA_WRITE_SINK_KEYS[tool as keyof typeof CUA_WRITE_SINK_KEYS]
    : // A write the table does not name yet: its whole argument is data.
      [0];

const entries = <T extends Record<string, unknown>>(table: T) =>
  Object.entries(table) as unknown as ReadonlyArray<
    readonly [Extract<keyof T, string>, T[keyof T]]
  >;

const DESKTOP_OPS: ReadonlyArray<OpMeta> = [
  ...entries(LOCATOR_ACTION_INPUTS).map(([verb, schema]) =>
    row(
      `computer.locator.${verb}`,
      "write",
      "mcp__computer__click",
      schema,
      uiTaint(false, LOCATOR_ACTION_SINK_ARGS[verb]),
    ),
  ),
  ...entries(LOCATOR_READ_INPUTS).map(([verb, schema]) =>
    row(`computer.locator.${verb}`, "read", "mcp__computer__get_window_state", schema, READS),
  ),
  ...entries(EXPECT_INPUTS).map(([matcher, schema]) =>
    row(`computer.expect.${matcher}`, "read", "mcp__computer__get_window_state", schema, READS),
  ),
  row(
    "computer.app.launch",
    "write",
    "mcp__computer__launch_app",
    DESKTOP_INPUTS.launch,
    uiTaint(false, []),
  ),
  row(
    "computer.app.press",
    "write",
    "mcp__computer__press_key",
    DESKTOP_INPUTS.press,
    uiTaint(false, [0]),
  ),
  row(
    "computer.app.menu",
    "write",
    "mcp__computer__invoke_menu",
    DESKTOP_INPUTS.menu,
    uiTaint(false, [0]),
  ),
  row(
    "computer.app.isRunning",
    "read",
    "mcp__computer__list_apps",
    DESKTOP_INPUTS.isRunning,
    uiTaint(false, []),
  ),
  row(
    "computer.app.screenshot",
    "read",
    "mcp__computer__get_window_state",
    DESKTOP_INPUTS.appScreenshot,
    READS,
  ),
  row("computer.window.title", "read", "mcp__computer__list_windows", DESKTOP_INPUTS.title, READS),
  row(
    "computer.window.screenshot",
    "read",
    "mcp__computer__get_window_state",
    DESKTOP_INPUTS.windowScreenshot,
    READS,
  ),
  ...DESKTOP_TOOLS.map((tool) =>
    tool.name === "run_steps"
      ? row(
          `computer.tools.${tool.name}`,
          "write",
          `mcp__computer__${tool.name}`,
          RUN_STEPS_INPUT_SCHEMA,
          uiTaint(false, sinkKeys(tool.name)),
          {
            callCost: runStepsCallCost,
          },
        )
      : row(
          `computer.tools.${tool.name}`,
          tool.access,
          `mcp__computer__${tool.name}`,
          CUA_TOOL_INPUT_SCHEMA,
          tool.access === "read" ? READS : uiTaint(false, sinkKeys(tool.name)),
        ),
  ),
];

const DESKTOP_HANDLES: ReadonlyArray<UiHandleClass> = [
  {
    name: "ComputerRoot",
    methods: [
      { name: "app", kind: "builder", returns: "ComputerApp" },
      { name: "tools", kind: "builder", returns: "ComputerTools", getter: true },
    ],
  },
  {
    name: "ComputerTools",
    methods: DESKTOP_TOOLS.map((tool) => ({
      name: tool.name,
      kind: tool.access === "read" ? "read" : "action",
      op: `computer.tools.${tool.name}`,
    })),
  },
  {
    name: "ComputerApp",
    methods: [
      ...opMethods("action", "computer.app", ["launch", "press", "menu"]),
      ...opMethods("read", "computer.app", ["isRunning", "screenshot"]),
      ...builders(["window", "modal", "menuBar"], "ComputerWindow"),
      ...builders(LOCATOR_BUILDERS, "ComputerLocator"),
    ],
  },
  {
    name: "ComputerWindow",
    methods: [
      ...opMethods("read", "computer.window", ["title", "screenshot"]),
      ...builders(LOCATOR_BUILDERS, "ComputerLocator"),
    ],
  },
  ...locatorHandles("computer", "Computer"),
];

/**
 * Builders and result shaping for the desktop handles. App and window states carry `root`
 * (`{ kind: "app", app, window?, modal?, menuBar? }`); it names the app by value, so it needs no
 * pin. `computer.tools.*` sends its one argument object as the op's input, unwrapped.
 */
const DESKTOP_PRELUDE = `
const computerTitle = (options, what) => {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object") throw new TypeErrorC(what + " takes { title? }.");
  return options.title === undefined ? {} : { window: uiText(options.title, what + "'s title") };
};
const computer$ = {
  build(state, key, args) {
    const dot = key.indexOf(".");
    const owner = dot < 0 ? key : key.slice(0, dot), name = dot < 0 ? key : key.slice(dot + 1);
    if (key === "expect") return { expr: state.expr, not: false };
    if (key === "ComputerExpect.not") return { expr: state.expr, not: !state.not };
    if (key === "ComputerRoot.app") {
      if (typeof args[0] !== "string") throw new TypeErrorC("computer.app takes an app name or bundle id.");
      return { root: { kind: "app", app: args[0], ...computerTitle(args[1], "computer.app") } };
    }
    if (key === "ComputerRoot.tools") return {};
    if (key === "ComputerApp.window") return { root: { ...state.root, ...computerTitle(args[0], "window") } };
    if (key === "ComputerApp.modal") return { root: { ...state.root, modal: true } };
    if (key === "ComputerApp.menuBar") return { root: { ...state.root, menuBar: true } };
    if (owner === "ComputerApp" || owner === "ComputerWindow") {
      return { expr: { surface: "desktop", root: state.root, steps: uiQuery(name, args) } };
    }
    const built = uiLocatorBuild(state.expr, name, args);
    if (built !== undefined) return built;
    throw new TypeErrorC("Unknown builder " + key + ".");
  },
  call(op, key, state, args) {
    if (key.startsWith("ComputerTools.")) {
      const input = args[0] === undefined ? {} : uiArg(args[0]);
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeErrorC(key.slice(14) + " takes one argument object.");
      }
      return call(op, input);
    }
    return promiseThen.call(call(op, uiInput(state, args)), (result) => {
      if (op !== "computer.locator.all") return result;
      const out = [];
      for (let n = 0; n < result.count; n++) out.push(new ComputerLocator(uiLocatorFrom(state.expr, [{ k: "nth", n }])));
      return out;
    });
  },
};
`;

const DESKTOP_TYPINGS = `/**
 * Desktop apps on this machine, driven through cua-driver in the background. \`computer.app(name)\` scopes to an app's
 * frontmost window by app name or bundle id; locators match its accessibility tree with ARIA role names (an
 * AXButton is "button", static text has no role and matches getByText). Actions wait (default 10 s) for one
 * visible, enabled match. \`hover\` and \`setInputFiles\` do not exist on the desktop, and a CSS \`locator()\` is
 * refused. \`computer.tools\` reaches the rest of cua-driver by tool name.
 */
declare const computer: {
  /** An app's scope: its frontmost window, or the one whose title matches. */
  app(name: string, options?: { title?: string | RegExp }): ComputerApp;
  /** cua-driver tools by name, for what locators do not cover. Pass pid and window_id from list_windows. */
  readonly tools: ComputerTools;
};

interface ComputerScope {
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
}

interface ComputerApp extends ComputerScope {
  /** Launches the app, or brings nothing forward when it already runs. */
  launch(): Promise<void>;
  isRunning(): Promise<boolean>;
  /** A key or chord to the app's window, such as "Enter" or "Meta+S". */
  press(key: string): Promise<void>;
  /** Picks a menu item by its path of titles, such as ["File", "Save…"]. */
  menu(path: string[]): Promise<void>;
  screenshot(): Promise<ImageRef>;
  /** One window of the app, by title. */
  window(options?: { title?: string | RegExp }): ComputerWindow;
  /** The sheet or open/save panel over the app's window. */
  modal(): ComputerWindow;
  /** The app's menu bar. */
  menuBar(): ComputerWindow;
}

interface ComputerWindow extends ComputerScope {
  title(): Promise<string>;
  screenshot(): Promise<ImageRef>;
}

${cuaToolsTypings(DESKTOP_TOOLS)}
`;

export const DESKTOP_SURFACE: UiSurfaceSpec = {
  surface: "desktop",
  root: "computer",
  rootClass: "ComputerRoot",
  ops: DESKTOP_OPS,
  handles: DESKTOP_HANDLES,
  prelude: DESKTOP_PRELUDE,
  typings: DESKTOP_TYPINGS,
};
