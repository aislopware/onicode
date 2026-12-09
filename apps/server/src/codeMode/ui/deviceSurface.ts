import { ScriptRootRef } from "@onicode/locator-engine/expression";
import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UiHandleClass, UiSurfaceSpec } from "../UiSurfaceSpec.ts";
import {
  builders,
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_READ_INPUTS,
  locatorHandles,
  Opt,
  opMethods,
} from "./uiShared.ts";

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

/**
 * Each command's own fields only. The SDK merges call options over its client config, so an open
 * record would let a script pass `daemonBaseUrl`, `daemonAuthToken`, `session` or `udid` and
 * rebind the call; decode refuses any other key.
 */
const Point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const Settle = {
  settle: Opt(Schema.Boolean),
  settleQuietMs: Opt(Schema.Finite),
  timeoutMs: Opt(Schema.Finite),
};
const AppsArgs = Schema.Struct({ appsFilter: Opt(Schema.Literals(["user-installed", "all"])) });
const AlertArgs = Schema.Struct({
  action: Opt(Schema.Literals(["get", "accept", "dismiss", "wait"])),
  timeoutMs: Opt(Schema.Finite),
});
const SettingsArgs = Schema.Struct({
  setting: Schema.String,
  state: Opt(Schema.String),
  app: Opt(Schema.String),
  latitude: Opt(Schema.Finite),
  longitude: Opt(Schema.Finite),
});
const PermissionArgs = Schema.Struct({
  state: Schema.Literals(["grant", "deny", "reset"]),
  permission: Schema.String,
  mode: Opt(Schema.Literals(["full", "limited"])),
  app: Opt(Schema.String),
});
const SwipeArgs = Schema.Struct({
  from: Point,
  to: Point,
  count: Opt(Schema.Int),
  pauseMs: Opt(Schema.Finite),
  pattern: Opt(Schema.Literals(["one-way", "ping-pong"])),
  ...Settle,
});
const PinchArgs = Schema.Struct({
  scale: Schema.Finite,
  x: Opt(Schema.Finite),
  y: Opt(Schema.Finite),
  ...Settle,
});
const LongPressArgs = Schema.Union([
  Schema.Struct({ x: Schema.Finite, y: Schema.Finite, durationMs: Opt(Schema.Finite), ...Settle }),
  Schema.Struct({ selector: Schema.String, durationMs: Opt(Schema.Finite), ...Settle }),
]);

/** The `device.command` table (spec-ui §3.4): an explicit list, never `client.command[name]`. */
export const DEVICE_COMMANDS = {
  // A script passing only `on` sends `null` first: JSON has no `undefined` in an array.
  apps: {
    access: "read",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(AppsArgs)), Opt(On)])),
  },
  appState: { access: "read", input: noArgs },
  clipboardRead: { access: "read", input: noArgs },
  logs: {
    access: "read",
    input: withArgs(Schema.Struct({ action: Schema.Literals(["path", "doctor"]) })),
  },
  clipboardWrite: {
    access: "write",
    input: withArgs(Schema.Struct({ text: Schema.String })),
  },
  logsControl: {
    access: "write",
    input: withArgs(
      Schema.Struct({
        action: Schema.Literals(["start", "stop", "mark", "clear"]),
        message: Opt(Schema.String),
      }),
    ),
  },
  alert: { access: "write", input: withArgs(AlertArgs) },
  deepLink: {
    access: "write",
    input: withArgs(Schema.Struct({ url: Schema.String, app: Opt(Schema.String) })),
  },
  settings: { access: "write", input: withArgs(SettingsArgs) },
  permission: { access: "write", input: withArgs(PermissionArgs) },
  swipe: { access: "write", input: withArgs(SwipeArgs) },
  pinch: { access: "write", input: withArgs(PinchArgs) },
  longPress: { access: "write", input: withArgs(LongPressArgs) },
  record: {
    access: "write",
    input: withArgs(
      Schema.Struct({
        action: Schema.Literals(["start", "stop"]),
        path: Opt(Schema.String),
        fps: Opt(Schema.Int),
        hideTouches: Opt(Schema.Boolean),
      }),
    ),
  },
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
  {
    readonly access: OpMeta["access"];
    readonly input: Schema.Top;
  }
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

const DEVICE_HANDLES: ReadonlyArray<UiHandleClass> = [
  {
    name: "DeviceRoot",
    methods: [
      { name: "list", kind: "read", op: "device.list" },
      ...opMethods("action", "device", ["open", "launch", "close", "set"]),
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
      // The builders `Screen` declares; the typings are what a script is written from.
      ...builders(
        ["getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByTestId"],
        "DeviceLocator",
      ),
    ],
  },
  ...locatorHandles("device", "Device"),
];

/**
 * Builders and result shaping for the device handles. Locator steps come from the shared
 * builders (`uiShared.ts`); screen states carry `root`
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
    if (owner === "DeviceScreen") return { expr: { surface: "device", root: state.root, steps: uiQuery(name, args) } };
    const built = uiLocatorBuild(state.expr, name, args);
    if (built !== undefined) return built;
    throw new TypeErrorC("Unknown builder " + key + ".");
  },
  call(op, key, state, args) {
    return promiseThen.call(call(op, uiInput(state, args)), (result) => {
      if (op !== "device.locator.all") return result;
      const out = [];
      for (let n = 0; n < result.count; n++) out.push(new DeviceLocator(uiLocatorFrom(state.expr, [{ k: "nth", n }])));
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
  /**
   * Opens (and boots) a device for this thread: by id, or the booted one of \`platform\` on the host.
   * \`holders\` names other threads that still have it open and may be driving it; their writes and
   * yours can then fail DEVICE_IN_USE.
   */
  open(options?: { deviceId?: string; platform?: "ios" | "android"; hostId?: string }): Promise<{ device: DeviceSummary; holders: string[] }>;
  /** Launches an app by bundle id or package name. Locators fail app_not_launched until one runs. */
  launch(appId: string, on?: DeviceOn): Promise<void>;
  /** Closes the device for this thread; \`shutdown\` also stops the simulator or emulator. */
  close(options?: { shutdown?: boolean } & DeviceOn): Promise<void>;
  /** A Device panel action without its target, such as { type: "setAppearance", appearance: "dark" }; returns the device's state after it. */
  set(action: { type: string } & Record<string, unknown>, on?: DeviceOn): Promise<DeviceDetail>;
  /** The device's screen; bound to one device at its first call for the whole script. */
  screen(on?: DeviceOn): Screen;
  /** agent-device commands locators do not cover. */
  command: {
    /** Installed app ids. */
    apps(args?: { appsFilter?: "user-installed" | "all" }, on?: DeviceOn): Promise<string[]>;
    appState(on?: DeviceOn): Promise<AgentDeviceResult>;
    clipboardRead(on?: DeviceOn): Promise<{ action: "read"; text: string }>;
    clipboardWrite(args: { text: string }, on?: DeviceOn): Promise<{ action: "write"; textLength: number; message: string }>;
    logs(args: { action: "path" | "doctor" }, on?: DeviceOn): Promise<AgentDeviceResult>;
    logsControl(args: { action: "start" | "stop" | "mark" | "clear"; message?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
    alert(args: { action?: "get" | "accept" | "dismiss" | "wait"; timeoutMs?: number }, on?: DeviceOn): Promise<AgentDeviceResult>;
    /** Opens a URL; with \`app\`, in that app. */
    deepLink(args: { url: string; app?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
    /** An agent-device setting such as { setting: "wifi", state: "off" }; a readable one without \`state\` reads it. */
    settings(args: { setting: string; state?: string; app?: string; latitude?: number; longitude?: number }, on?: DeviceOn): Promise<AgentDeviceResult>;
    /** \`permission\` such as "camera", "photos" or "location"; \`mode\` only for moded targets. */
    permission(args: { state: "grant" | "deny" | "reset"; permission: string; mode?: "full" | "limited"; app?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
    swipe(args: { from: { x: number; y: number }; to: { x: number; y: number }; count?: number; pauseMs?: number; pattern?: "one-way" | "ping-pong" } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
    pinch(args: { scale: number; x?: number; y?: number } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
    longPress(args: ({ x: number; y: number } | { selector: string }) & { durationMs?: number } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
    /** A screen recording: \`start\` (to \`path\`, a .mp4 on the device's host), then \`stop\`, which answers its \`outPath\`. */
    record(args: { action: "start" | "stop"; path?: string; fps?: number; hideTouches?: boolean }, on?: DeviceOn): Promise<AgentDeviceResult>;
    back(on?: DeviceOn): Promise<AgentDeviceResult>;
    home(on?: DeviceOn): Promise<AgentDeviceResult>;
    rotate(args: { orientation: "portrait" | "portrait-upside-down" | "landscape-left" | "landscape-right" | "auto" }, on?: DeviceOn): Promise<AgentDeviceResult>;
  };
};

/** agent-device's own response for the command; its fields differ per command and platform. */
type AgentDeviceResult = Record<string, unknown>;
interface DeviceDetail {
  hostId: string;
  deviceId: string;
  /** Appearance, text size, accessibility switches, network and location, as the Device panel shows them. */
  settings: Record<string, unknown>;
  foregroundApp: { id: string; name?: string; version?: string } | null;
  /** ISO 8601. */
  readAt: string;
}

interface DeviceOn { deviceId?: string; hostId?: string }
/** Opt-in: wait for the UI to go quiet after the gesture. */
interface Settle { settle?: boolean; settleQuietMs?: number; timeoutMs?: number }
interface DeviceSummary { id: string; hostId: string; platform: "ios" | "android"; name: string; version: string; booted: boolean; physical: boolean; farm?: { deviceId?: string; driver?: string; agentId?: string; model?: string; state?: string; leaseId?: string; leaseExpiresAt?: string; agentDevice?: boolean; stream?: boolean; mjpeg?: boolean; screenshot?: boolean } }

interface Screen {
  screenshot(): Promise<ImageRef>;
  getByRole(role: AriaRole, options?: RoleOptions): Locator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): Locator;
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
