import { ScriptRootRef } from "@onicode/locator-engine/expression";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiHandleMethod, UiSurfaceSpec } from "../UiSurfaceSpec.ts";
import { EXPECT_INPUTS, LOCATOR_ACTION_INPUTS, LOCATOR_READ_INPUTS } from "./browserSurface.ts";

const Opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(schema);

/** Picks one of the thread's open devices; both may be left out when exactly one is open. */
export const On = Schema.Struct({ deviceId: Opt(Schema.String), hostId: Opt(Schema.String) });
export type On = typeof On.Type;

const Args = Schema.Record(Schema.String, Schema.Unknown);

const rootInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ args });

export const DEVICE_INPUTS = {
  list: rootInput(Schema.Tuple([])),
  open: rootInput(
    Schema.Tuple([
      Opt(
        Schema.Struct({
          deviceId: Opt(Schema.String),
          platform: Opt(Schema.Literals(["ios", "android"])),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  launch: rootInput(Schema.Tuple([Schema.String, Opt(On)])),
  close: rootInput(
    Schema.Tuple([
      Opt(
        Schema.Struct({
          shutdown: Opt(Schema.Boolean),
          deviceId: Opt(Schema.String),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  /** `DeviceActionInput` without its target; `run` decodes it with the target added. */
  set: rootInput(
    Schema.Tuple([Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [Args]), Opt(On)]),
  ),
  screenshot: Schema.Struct({ root: ScriptRootRef, args: Schema.Tuple([]) }),
} as const;

const noArgs = rootInput(Schema.Tuple([Opt(On)]));
const withArgs = <S extends Schema.Top>(schema: S) => rootInput(Schema.Tuple([schema, Opt(On)]));

/** The `device.command` table (spec-ui §3.4): an explicit list, never `client.command[name]`. */
export const DEVICE_COMMANDS = {
  apps: { access: "read", input: rootInput(Schema.Tuple([Opt(Args), Opt(On)])) },
  appState: { access: "read", input: noArgs },
  clipboardRead: { access: "read", input: noArgs },
  logs: {
    access: "read",
    input: withArgs(Schema.Struct({ action: Schema.Literals(["path", "doctor"]) })),
  },
  clipboardWrite: { access: "write", input: withArgs(Schema.Struct({ text: Schema.String })) },
  logsControl: {
    access: "write",
    input: withArgs(
      Schema.Struct({
        action: Schema.Literals(["start", "stop", "mark", "clear"]),
        message: Opt(Schema.String),
      }),
    ),
  },
  alert: { access: "write", input: withArgs(Args) },
  deepLink: {
    access: "write",
    input: withArgs(Schema.Struct({ url: Schema.String, app: Opt(Schema.String) })),
  },
  settings: { access: "write", input: withArgs(Args) },
  permission: { access: "write", input: withArgs(Args) },
  swipe: { access: "write", input: withArgs(Args) },
  pinch: { access: "write", input: withArgs(Args) },
  longPress: { access: "write", input: withArgs(Args) },
  back: { access: "write", input: noArgs },
  home: { access: "write", input: noArgs },
  rotate: {
    access: "write",
    input: withArgs(
      Schema.Struct({
        orientation: Schema.Literals([
          "portrait",
          "portrait-upside-down",
          "landscape-left",
          "landscape-right",
          "auto",
        ]),
      }),
    ),
  },
} as const satisfies Record<
  string,
  { readonly access: OpMeta["access"]; readonly input: Schema.Top }
>;

const OPEN = "mcp__onicode__device_open";
const SCREENSHOT = "mcp__onicode__device_screenshot";

const row = (
  op: string,
  access: OpMeta["access"],
  directEquivalent: string,
  inputSchema: Schema.Top,
  tool: string = op,
): OpMeta => ({
  op,
  tool,
  server: "onicode",
  access,
  directOnly: false,
  directEquivalent,
  inputSchema,
});

const entries = <T extends Record<string, unknown>>(table: T) =>
  Object.entries(table) as unknown as ReadonlyArray<
    readonly [Extract<keyof T, string>, T[keyof T]]
  >;

const DEVICE_OPS: ReadonlyArray<OpMeta> = [
  ...entries(LOCATOR_ACTION_INPUTS).map(([verb, schema]) =>
    row(`device.locator.${verb}`, "write", OPEN, schema),
  ),
  ...entries(LOCATOR_READ_INPUTS).map(([verb, schema]) =>
    row(`device.locator.${verb}`, "read", SCREENSHOT, schema),
  ),
  ...entries(EXPECT_INPUTS).map(([matcher, schema]) =>
    row(`device.expect.${matcher}`, "read", SCREENSHOT, schema),
  ),
  // The four rows that cover the direct tools (canon 31) carry their tool names.
  row("device.list", "read", "mcp__onicode__device_list", DEVICE_INPUTS.list, "device_list"),
  row("device.open", "write", OPEN, DEVICE_INPUTS.open, "device_open"),
  row("device.close", "write", "mcp__onicode__device_close", DEVICE_INPUTS.close, "device_close"),
  row(
    "device.screen.screenshot",
    "read",
    SCREENSHOT,
    DEVICE_INPUTS.screenshot,
    "device_screenshot",
  ),
  row("device.launch", "write", OPEN, DEVICE_INPUTS.launch),
  row("device.set", "write", OPEN, DEVICE_INPUTS.set),
  ...entries(DEVICE_COMMANDS).map(([name, command]) =>
    row(
      `device.command.${name}`,
      command.access,
      command.access === "read" ? "mcp__onicode__device_list" : OPEN,
      command.input,
    ),
  ),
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

const DEVICE_HANDLES: ReadonlyArray<UiHandleClass> = [
  {
    name: "DeviceRoot",
    methods: [
      { name: "list", kind: "read", op: "device.list" },
      ...ops("action", "device", ["open", "launch", "close", "set"]),
      { name: "screen", kind: "builder", returns: "DeviceScreen" },
      { name: "command", kind: "builder", returns: "DeviceCommand", getter: true },
    ],
  },
  {
    name: "DeviceCommand",
    methods: entries(DEVICE_COMMANDS).map(([name, command]) => ({
      name,
      kind: command.access === "read" ? "read" : "action",
      op: `device.command.${name}`,
    })),
  },
  {
    name: "DeviceScreen",
    methods: [
      { name: "screenshot", kind: "read", op: "device.screen.screenshot" },
      ...builders(LOCATOR_BUILDERS, "DeviceLocator"),
    ],
  },
  {
    name: "DeviceLocator",
    expect: "DeviceExpect",
    methods: [
      ...builders(
        [...LOCATOR_BUILDERS, "filter", "or", "and", "first", "last", "nth"],
        "DeviceLocator",
      ),
      ...ops("action", "device.locator", Object.keys(LOCATOR_ACTION_INPUTS)),
      ...ops(
        "read",
        "device.locator",
        Object.keys(LOCATOR_READ_INPUTS).filter((name) => name !== "all"),
      ),
      { name: "all", kind: "read", op: "device.locator.all", returns: "DeviceLocator[]" },
    ],
  },
  {
    name: "DeviceExpect",
    methods: [
      { name: "not", kind: "builder", returns: "DeviceExpect", getter: true },
      ...ops("expect", "device.expect", Object.keys(EXPECT_INPUTS)),
    ],
  },
];

/**
 * Builders and result shaping for the device handles. Locator steps come from the browser
 * prelude's builders, which make surface-free steps; screen states carry `root`
 * (`{ kind: "screen", pin, deviceId?, hostId? }`, the pin fresh per `device.screen()`).
 */
const DEVICE_PRELUDE = `
const deviceOn = (on) => {
  if (on === undefined || on === null) return {};
  if (typeof on !== "object") throw new TypeErrorC("device.screen takes { deviceId?, hostId? }.");
  const out = {};
  if (on.deviceId !== undefined) out.deviceId = String(on.deviceId);
  if (on.hostId !== undefined) out.hostId = String(on.hostId);
  return out;
};
const device$ = {
  build(state, key, args) {
    const dot = key.indexOf(".");
    const owner = dot < 0 ? key : key.slice(0, dot), name = dot < 0 ? key : key.slice(dot + 1);
    if (key === "expect") return { expr: state.expr, not: false };
    if (key === "DeviceExpect.not") return { expr: state.expr, not: !state.not };
    if (key === "DeviceRoot.screen") return { root: { kind: "screen", pin: uiPin(), ...deviceOn(args[0]) } };
    if (key === "DeviceRoot.command") return {};
    if (owner === "DeviceScreen") return { expr: { surface: "device", root: state.root, steps: browserQuery(name, args) } };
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
    const sent = browserArgs(args);
    const input = state.expr !== undefined
      ? (state.not !== undefined ? { expr: state.expr, not: state.not, args: sent } : { expr: state.expr, args: sent })
      : state.root !== undefined ? { root: state.root, args: sent } : { args: sent };
    return promiseThen.call(call(op, input), (result) => {
      if (op !== "device.locator.all") return result;
      const out = [];
      for (let n = 0; n < result.count; n++) out.push(new DeviceLocator(browserLocatorFrom(state.expr, [{ k: "nth", n }])));
      return out;
    });
  },
};
`;

const DEVICE_TYPINGS = `/**
 * iOS simulators and Android emulators the user's Device panel can open, driven through agent-device. A thread
 * opens a device, launches an app, then works its screen with locators, which match the native accessibility tree
 * with ARIA role names (a UIKit or Compose button is "button", static text has no role and matches getByText).
 * \`on\` picks one of the thread's open devices; leave it out when exactly one is open.
 * Actions wait (default 10 s) for one visible, enabled match inside the screen; scrolls are not automatic: call
 * \`scrollUntilVisible()\` for content below the fold. \`hover\`, \`selectOption\` and \`setInputFiles\` do not exist on a
 * device, a CSS \`locator()\` is refused, and \`press\` takes only "Enter", "Return" and "Escape".
 */
declare const device: {
  /** Hosts, their devices, and the devices this thread has open. */
  list(): Promise<{ hosts: unknown[]; hostStatuses: Record<string, unknown>; devices: DeviceSummary[]; open: DeviceOn[] }>;
  /** Opens (and boots) a device for this thread: by id, or the booted one of \`platform\` on the host. */
  open(options?: { deviceId?: string; platform?: "ios" | "android"; hostId?: string }): Promise<{ device: DeviceSummary }>;
  /** Launches an app by bundle id or package name. Locators fail app_not_launched until one runs. */
  launch(appId: string, on?: DeviceOn): Promise<void>;
  /** Closes the device for this thread; \`shutdown\` also stops the simulator or emulator. */
  close(options?: { shutdown?: boolean } & DeviceOn): Promise<void>;
  /** A Device panel action without its target, such as { type: "setAppearance", appearance: "dark" }. */
  set(action: { type: string } & Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
  /** The device's screen; bound to one device at its first call for the whole script. */
  screen(on?: DeviceOn): Screen;
  /** agent-device commands locators do not cover. */
  command: {
    apps(args?: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    appState(on?: DeviceOn): Promise<unknown>;
    clipboardRead(on?: DeviceOn): Promise<unknown>;
    clipboardWrite(args: { text: string }, on?: DeviceOn): Promise<unknown>;
    logs(args: { action: "path" | "doctor" }, on?: DeviceOn): Promise<unknown>;
    logsControl(args: { action: "start" | "stop" | "mark" | "clear"; message?: string }, on?: DeviceOn): Promise<unknown>;
    alert(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    /** Opens a URL; with \`app\`, in that app. */
    deepLink(args: { url: string; app?: string }, on?: DeviceOn): Promise<unknown>;
    settings(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    permission(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    swipe(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    pinch(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    longPress(args: Record<string, unknown>, on?: DeviceOn): Promise<unknown>;
    back(on?: DeviceOn): Promise<unknown>;
    home(on?: DeviceOn): Promise<unknown>;
    rotate(args: { orientation: "portrait" | "portrait-upside-down" | "landscape-left" | "landscape-right" | "auto" }, on?: DeviceOn): Promise<unknown>;
  };
};

interface DeviceOn { deviceId?: string; hostId?: string }
interface DeviceSummary { id: string; hostId: string; platform: "ios" | "android"; name: string; booted: boolean }

interface Screen {
  screenshot(): Promise<ImageRef>;
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByAltText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTitle(text: string | RegExp, options?: { exact?: boolean }): Locator;
  /** The accessibility identifier (iOS) or resource id without its package (Android). */
  getByTestId(id: string | RegExp): Locator;
}
`;

export const DEVICE_SURFACE: UiSurfaceSpec = {
  surface: "device",
  root: "device",
  rootClass: "DeviceRoot",
  ops: DEVICE_OPS,
  handles: DEVICE_HANDLES,
  prelude: DEVICE_PRELUDE,
  typings: DEVICE_TYPINGS,
};
