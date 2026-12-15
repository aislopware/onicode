import {
  DeviceAppearance,
  DeviceColorFilter,
  DeviceOrientation,
  DevicePermission,
  DeviceTextSize,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import { IosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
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

const rootInput = <const E extends ReadonlyArray<Schema.Top>>(args: Schema.Tuple<E>) =>
  Schema.Struct({ args });

const OpenOptions = Schema.Struct({
  deviceId: Opt(Schema.String),
  platform: Opt(Schema.Literals(["ios", "android"])),
  hostId: Opt(Schema.String),
  model: Opt(Schema.String),
  os: Opt(Schema.String),
  minOs: Opt(Schema.String),
  kind: Opt(Schema.Literals(["real", "virtual"])),
  driver: Opt(Schema.String),
  wait: Opt(Schema.Finite),
  minutes: Opt(Schema.Finite),
  baseline: Opt(Schema.String),
  ephemeral: Opt(Schema.Boolean),
  sticky: Opt(Schema.Boolean),
  excludeDevices: Opt(Schema.Array(Schema.String)),
  runId: Opt(Schema.String),
  label: Opt(Schema.String),
});

const LaunchOptions = Schema.Struct({
  relaunch: Opt(Schema.Boolean),
  url: Opt(Schema.String),
  metroPort: Opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  deviceId: Opt(Schema.String),
  hostId: Opt(Schema.String),
});

/** `DeviceActionInput` without target fields (`hostId`, `deviceId`). */
const DeviceSetAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("setAppearance"), value: DeviceAppearance }),
  Schema.Struct({ type: Schema.Literal("setTextSize"), value: DeviceTextSize }),
  Schema.Struct({
    type: Schema.Literal("setToggle"),
    setting: Schema.Literals([
      "reduceMotion",
      "increaseContrast",
      "reduceTransparency",
      "showBorders",
      "voiceOver",
      "networkEnabled",
    ]),
    value: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("setLiquidGlass"),
    value: Schema.Literals(["clear", "tinted"]),
  }),
  Schema.Struct({ type: Schema.Literal("setColorFilter"), value: DeviceColorFilter }),
  Schema.Struct({ type: Schema.Literal("setOrientation"), value: DeviceOrientation }),
  Schema.Struct({
    type: Schema.Literal("setLocation"),
    latitude: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    longitude: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
  Schema.Struct({ type: Schema.Literal("clearLocation") }),
  Schema.Struct({
    type: Schema.Literal("setPermission"),
    appId: TrimmedNonEmptyString,
    permission: DevicePermission,
    decision: Schema.Literals(["grant", "revoke", "reset"]),
  }),
  Schema.Struct({ type: Schema.Literal("openUrl"), url: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("launchApp"), appId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("terminateApp"), appId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("shake") }),
  Schema.Struct({
    type: Schema.Literal("sendPush"),
    appId: TrimmedNonEmptyString,
    payload: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
  }),
]);

export const DEVICE_INPUTS = {
  list: rootInput(Schema.Tuple([])),
  open: rootInput(Schema.Tuple([Opt(OpenOptions)])),
  launch: rootInput(Schema.Tuple([Schema.String, Opt(LaunchOptions)])),
  close: rootInput(
    Schema.Tuple([
      Opt(
        Schema.Struct({
          release: Opt(Schema.Boolean),
          shutdown: Opt(Schema.Boolean),
          deviceId: Opt(Schema.String),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  set: rootInput(Schema.Tuple([DeviceSetAction, Opt(On)])),
  detail: rootInput(Schema.Tuple([Opt(On)])),
  logs: rootInput(
    Schema.Tuple([
      Opt(
        Schema.Struct({
          lines: Opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
          filter: Opt(Schema.String),
          deviceId: Opt(Schema.String),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  install: rootInput(
    Schema.Tuple([
      Schema.String,
      Opt(
        Schema.Struct({
          appId: Opt(Schema.String),
          deviceId: Opt(Schema.String),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  iosDiag: rootInput(
    Schema.Tuple([
      IosDiagOp,
      Opt(
        Schema.Struct({
          out: Opt(TrimmedNonEmptyString),
          deviceId: Opt(Schema.String),
          hostId: Opt(Schema.String),
        }),
      ),
    ]),
  ),
  screenshot: Schema.Struct({ root: ScriptRootRef, args: Schema.Tuple([]) }),
  snapshot: Schema.Struct({
    root: ScriptRootRef,
    args: Schema.Tuple([Opt(Schema.Struct({ interactiveOnly: Opt(Schema.Boolean) }))]),
  }),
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
const ScrollArgs = Schema.Struct({
  direction: Schema.Literals(["up", "down", "left", "right", "top", "bottom", "refresh"]),
  amount: Opt(Schema.Finite),
  pixels: Opt(Schema.Finite),
  durationMs: Opt(Schema.Finite),
  until: Opt(Schema.String),
  maxPasses: Opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  ...Settle,
});
const PerfArgs = Schema.Struct({
  area: Schema.Literals(["frames", "memory", "cpu", "trace"]),
  subject: Opt(Schema.Literals(["profile"])),
  action: Opt(Schema.Literals(["sample", "snapshot", "start", "stop", "report"])),
  kind: Opt(Schema.Literals(["xctrace", "simpleperf", "perfetto", "android-hprof", "memgraph"])),
  template: Opt(Schema.String),
  out: Opt(Schema.String),
  tracePath: Opt(Schema.String),
});
const NetworkArgs = Schema.Struct({
  action: Opt(Schema.Literals(["dump", "log"])),
  limit: Opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  include: Opt(Schema.Literals(["summary", "headers", "body", "all"])),
});
const EventsArgs = Schema.Struct({
  cursor: Opt(Schema.String),
  limit: Opt(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
const AudioArgs = Schema.Struct({
  action: Opt(Schema.Literals(["probe"])),
  probeAction: Opt(Schema.Literals(["start", "status", "stop"])),
  durationMs: Opt(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))),
  bucketMs: Opt(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000 }))),
});
const DiffArgs = Schema.Struct({
  interactiveOnly: Opt(Schema.Boolean),
  depth: Opt(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  scope: Opt(Schema.String),
  raw: Opt(Schema.Boolean),
});
const TraceArgs = Schema.Struct({
  action: Schema.Literals(["start", "stop"]),
  path: Opt(Schema.String),
});
const PushArgs = Schema.Struct({
  app: Schema.String,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
const TriggerEventArgs = Schema.Struct({
  event: Schema.String,
  payload: Opt(Schema.Record(Schema.String, Schema.Unknown)),
});
const KeyboardArgs = Schema.Struct({
  action: Opt(Schema.Literals(["status", "dismiss", "enter", "return"])),
});
const DebugSymbolsArgs = Schema.Struct({
  artifact: TrimmedNonEmptyString,
  dsym: Opt(TrimmedNonEmptyString),
  searchPath: Opt(TrimmedNonEmptyString),
  out: Opt(TrimmedNonEmptyString),
}).check(
  Schema.makeFilter((args) =>
    args.dsym !== undefined || args.searchPath !== undefined
      ? true
      : "debugSymbols requires either dsym or searchPath",
  ),
);
const MetroReloadArgs = Schema.Struct({
  metroHost: Opt(Schema.String),
  metroPort: Opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  bundleUrl: Opt(Schema.String),
  timeoutMs: Opt(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))),
});

/** The `device.command` table (spec-ui §3.4): an explicit list, never `client.command[name]`. */
export const DEVICE_COMMANDS = {
  // A script passing only `on` sends `null` first: JSON has no `undefined` in an array.
  apps: {
    access: "read",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(AppsArgs)), Opt(On)])),
  },
  appState: { access: "read", input: noArgs },
  capabilities: { access: "read", input: noArgs },
  artifacts: { access: "read", input: noArgs },
  // Both audit and diff advance session snapshot/ref-frame state in agent-device.
  audit: { access: "write", input: noArgs },
  diff: {
    access: "write",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(DiffArgs)), Opt(On)])),
  },
  clipboardRead: { access: "read", input: noArgs },
  logs: {
    access: "read",
    input: withArgs(Schema.Struct({ action: Schema.Literals(["path", "doctor"]) })),
  },
  network: {
    access: "read",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(NetworkArgs)), Opt(On)])),
  },
  events: {
    access: "read",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(EventsArgs)), Opt(On)])),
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
        restart: Opt(Schema.Boolean),
      }),
    ),
  },
  perf: { access: "write", input: withArgs(PerfArgs) },
  audio: {
    access: "write",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(AudioArgs)), Opt(On)])),
  },
  trace: { access: "write", input: withArgs(TraceArgs) },
  alert: { access: "write", input: withArgs(AlertArgs) },
  deepLink: {
    access: "write",
    input: withArgs(Schema.Struct({ url: Schema.String, app: Opt(Schema.String) })),
  },
  push: { access: "write", input: withArgs(PushArgs) },
  triggerEvent: { access: "write", input: withArgs(TriggerEventArgs) },
  settings: { access: "write", input: withArgs(SettingsArgs) },
  permission: { access: "write", input: withArgs(PermissionArgs) },
  keyboard: {
    access: "write",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(KeyboardArgs)), Opt(On)])),
  },
  scroll: { access: "write", input: withArgs(ScrollArgs) },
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
        quality: Opt(Schema.Literals(["medium", "high"])),
        hideTouches: Opt(Schema.Boolean),
        recordingScope: Opt(Schema.Literals(["app", "device", "system"])),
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
  uninstall: {
    access: "write",
    input: withArgs(Schema.Struct({ app: Schema.String })),
  },
  closeApp: {
    access: "write",
    input: withArgs(Schema.Struct({ app: Schema.String })),
  },
  debugSymbols: {
    access: "write",
    input: withArgs(DebugSymbolsArgs),
  },
  metroReload: {
    access: "write",
    input: rootInput(Schema.Tuple([Opt(Schema.NullOr(MetroReloadArgs)), Opt(On)])),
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
  row("device.screen.snapshot", "read", SCREENSHOT, DEVICE_INPUTS.snapshot),
  row("device.launch", "write", OPEN, DEVICE_INPUTS.launch),
  row("device.set", "write", OPEN, DEVICE_INPUTS.set),
  row("device.detail", "read", "mcp__onicode__device_list", DEVICE_INPUTS.detail),
  row("device.logs", "read", "mcp__onicode__device_list", DEVICE_INPUTS.logs),
  row("device.install", "write", OPEN, DEVICE_INPUTS.install),
  row("device.iosDiag", "write", OPEN, DEVICE_INPUTS.iosDiag),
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
      ...opMethods("action", "device", ["open", "launch", "close", "set", "install", "iosDiag"]),
      ...opMethods("read", "device", ["detail", "logs"]),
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
      { name: "snapshot", kind: "read", op: "device.screen.snapshot" },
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
 * On rejected or stale selectors/inputs, recheck and try another bound approach without asking; if two delivered
 * inputs have no effect, report it and move on to other checks.
 */
declare const device: {
  /** Hosts, their devices, and the devices this thread has open. */
  list(): Promise<{ hosts: unknown[]; hostStatuses: Record<string, unknown>; devices: DeviceSummary[]; open: DeviceOn[] }>;
  /**
   * Opens (and boots or leases) a device for this thread: by id, by \`platform\`, or with Device Farm lease
   * filters (\`model\`, \`os\`, \`minOs\`, \`kind\`, \`driver\`, \`wait\`, \`minutes\`, \`baseline\`, \`ephemeral\`, \`sticky\`,
   * \`excludeDevices\`, \`runId\`, \`label\`). \`holders\` names other threads that still have it open and may be
   * driving it; their writes and yours can then fail DEVICE_IN_USE.
   */
  open(options?: DeviceOpenOptions): Promise<{ device: DeviceSummary; holders: string[]; lease?: DeviceLeaseMetadata }>;
  /** Launches an app by bundle id or package name. Pass \`relaunch\`, \`url\`, or \`metroPort\` alongside \`DeviceOn\`. Locators fail app_not_launched until one runs. */
  launch(appId: string, options?: { relaunch?: boolean; url?: string; metroPort?: number } & DeviceOn): Promise<void>;
  /**
   * Closes the device for this thread. On Device Farm hosts, leases are released back to the pool by default
   * when the last thread closes the device (\`release: false\` keeps the lease open). \`shutdown: true\` also
   * powers off local simulators or emulators.
   */
  close(options?: { release?: boolean; shutdown?: boolean } & DeviceOn): Promise<void>;
  /** A Device panel action without its target, such as \`{ type: "setAppearance", value: "dark" }\`; returns the device's state after it. */
  set(action: DeviceAction, on?: DeviceOn): Promise<DeviceDetail>;
  /** Reads the device's current settings and foreground app. Works on local, SSH and Device Farm hosts. */
  detail(on?: DeviceOn): Promise<DeviceDetail>;
  /** Reads recent bounded logs from the device (over HTTP on Device Farm hubs, or via simctl/adb locally). */
  logs(options?: { lines?: number; filter?: string } & DeviceOn): Promise<{ text: string; truncated?: boolean }>;
  /** Installs a local app binary (.app, .ipa, .apk, or archive) onto the open device; relative paths resolve against the checkout. */
  install(path: string, options?: { appId?: string } & DeviceOn): Promise<{ installed: boolean; appId?: string }>;
  /**
   * Host-side iOS diagnostics on physical iPhones and vphone VMs (Device Farm):
   * live Core Animation \`fps\` & GPU \`graphics\` (NDJSON), \`sysmon\`, \`processes\`, real-device \`.memgraph\`,
   * \`dyld_metrics\`, \`vm_regions\`, \`memory_warning\`, Network/Thermal \`condition_list|set|clear\`,
   * \`crash_list|pull\` (\`.ips\`), and \`container_list|pull\`. Pass \`out\` to save raw bytes (required for \`memgraph\`).
   */
  iosDiag(op: IosDiagOp, options?: { out?: string } & DeviceOn): Promise<IosDiagResult>;
  /** The device's screen; bound to one device at its first call for the whole script. */
  screen(on?: DeviceOn): Screen;
  /** agent-device commands locators do not cover. */
  readonly command: DeviceCommand;
};

/** agent-device commands locators do not cover. */
interface DeviceCommand {
  /** Installed app ids. */
  apps(args?: { appsFilter?: "user-installed" | "all" } | null, on?: DeviceOn): Promise<string[]>;
  appState(on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Supported agent-device commands for the bound device. */
  capabilities(on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Lists daemon or provider artifacts for the active session. */
  artifacts(on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Advisory accessibility audit (touch-target sizes, labels, covered controls, iOS native audit, Android TalkBack order). */
  audit(on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Diffs the current accessibility snapshot against the previous capture. */
  diff(args?: { interactiveOnly?: boolean; depth?: number; scope?: string; raw?: boolean } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
  clipboardRead(on?: DeviceOn): Promise<{ action: "read"; text: string }>;
  clipboardWrite(args: { text: string }, on?: DeviceOn): Promise<{ action: "write"; textLength: number; message: string }>;
  logs(args: { action: "path" | "doctor" }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Controls session log capture; \`restart\` applies to \`clear\`, \`message\` applies to \`mark\`. */
  logsControl(args: { action: "start" | "stop" | "mark" | "clear"; message?: string; restart?: boolean }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Recent HTTP(S) traffic parsed from the session app log. */
  network(args?: { action?: "dump" | "log"; limit?: number; include?: "summary" | "headers" | "body" | "all" } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Session event timeline (actions, timings, artifact basenames). */
  events(args?: { cursor?: string; limit?: number } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
  /**
   * Performance diagnostics & native profiling (relative \`out\` resolves against the checkout):
   * - \`{ area: "frames" }\` (iOS xctrace Animation Hitches / Android gfxinfo framestats)
   * - \`{ area: "memory", action: "sample" }\` or \`{ area: "memory", action: "snapshot", kind?: "android-hprof" | "memgraph", out? }\`
   * - \`{ area: "cpu", subject: "profile", action: "start" | "stop" | "report", kind: "xctrace" | "simpleperf", template?, out?, tracePath? }\`
   * - \`{ area: "trace", action: "start" | "stop", kind: "xctrace" | "perfetto", template?, out? }\`
   */
  perf(args: { area: "frames" | "memory" | "cpu" | "trace"; subject?: "profile"; action?: "sample" | "snapshot" | "start" | "stop" | "report"; kind?: "xctrace" | "simpleperf" | "perfetto" | "android-hprof" | "memgraph"; template?: string; out?: string; tracePath?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Probes host-rendered simulator/emulator audio levels in dBFS buckets (defaults to status). */
  audio(args?: { action?: "probe"; probeAction?: "start" | "status" | "stop"; durationMs?: number; bucketMs?: number } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Low-level session trace log capture (\`start\`, then \`stop\` with optional destination \`path\`). */
  trace(args: { action: "start" | "stop"; path?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  alert(args: { action?: "get" | "accept" | "dismiss" | "wait"; timeoutMs?: number }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Opens a URL; with \`app\`, in that app. */
  deepLink(args: { url: string; app?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Delivers a JSON push payload to \`app\` (iOS \`{ aps: { alert } }\`; Android \`{ action, receiver?, extras? }\`). */
  push(args: { app: string; payload: Record<string, unknown> }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Triggers a deep-link app event. */
  triggerEvent(args: { event: string; payload?: Record<string, unknown> }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** An agent-device setting such as { setting: "wifi", state: "off" }; a readable one without \`state\` reads it. */
  settings(args: { setting: string; state?: string; app?: string; latitude?: number; longitude?: number }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** \`permission\` such as "camera", "photos" or "location"; \`mode\` only for moded targets. */
  permission(args: { state: "grant" | "deny" | "reset"; permission: string; mode?: "full" | "limited"; app?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Inspects, dismisses, or presses Enter/Return on the software keyboard. */
  keyboard(args?: { action?: "status" | "dismiss" | "enter" | "return" } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
  scroll(args: { direction: "up" | "down" | "left" | "right" | "top" | "bottom" | "refresh"; amount?: number; pixels?: number; durationMs?: number; until?: string; maxPasses?: number } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
  swipe(args: { from: { x: number; y: number }; to: { x: number; y: number }; count?: number; pauseMs?: number; pattern?: "one-way" | "ping-pong" } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
  pinch(args: { scale: number; x?: number; y?: number } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
  longPress(args: ({ x: number; y: number } | { selector: string }) & { durationMs?: number } & Settle, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** A screen recording: \`start\` (to \`path\`, a .mp4), then \`stop\` (pass \`path\` on \`stop\` for remote/Device Farm downloads). */
  record(args: { action: "start" | "stop"; path?: string; fps?: number; quality?: "medium" | "high"; hideTouches?: boolean; recordingScope?: "app" | "device" | "system" }, on?: DeviceOn): Promise<AgentDeviceResult>;
  back(on?: DeviceOn): Promise<AgentDeviceResult>;
  home(on?: DeviceOn): Promise<AgentDeviceResult>;
  rotate(args: { orientation: "portrait" | "portrait-upside-down" | "landscape-left" | "landscape-right" | "auto" }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Uninstalls an app by bundle id or package name. */
  uninstall(args: { app: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Closes a running app by bundle id or package name. */
  closeApp(args: { app: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Symbolicates an Apple crash artifact (.ips/.crash) locally via atos/dwarfdump against \`dsym\` or \`searchPath\`. */
  debugSymbols(args: { artifact: string; dsym?: string; searchPath?: string; out?: string }, on?: DeviceOn): Promise<AgentDeviceResult>;
  /** Triggers a Metro JS bundle reload on the active React Native app. */
  metroReload(args?: { metroHost?: string; metroPort?: number; bundleUrl?: string; timeoutMs?: number } | null, on?: DeviceOn): Promise<AgentDeviceResult>;
}

interface DeviceOpenOptions {
  deviceId?: string;
  platform?: "ios" | "android";
  hostId?: string;
  /** Device Farm model filter, e.g. "iPhone 16 Pro" or "Pixel 9". */
  model?: string;
  /** Device Farm OS version filter, e.g. "18.2". */
  os?: string;
  /** Device Farm minimum OS version filter. */
  minOs?: string;
  /** Device Farm device kind filter. */
  kind?: "real" | "virtual";
  /** Device Farm driver filter. */
  driver?: string;
  /** Seconds to wait in the Device Farm queue when matching devices are busy (e.g. 60). */
  wait?: number;
  /** Requested Device Farm lease duration in minutes. */
  minutes?: number;
  /** Named Device Farm baseline to restore before leasing (e.g. "clean"). */
  baseline?: string;
  /** Request an ephemeral Device Farm lease. */
  ephemeral?: boolean;
  /** Override sticky device affinity on Device Farm. */
  sticky?: boolean;
  /** Device Farm device ids to exclude from lease selection. */
  excludeDevices?: string[];
  /** Device Farm run identifier for grouping leases. */
  runId?: string;
  /** Device Farm lease label. */
  label?: string;
}

interface DeviceLeaseMetadata {
  leaseId: string;
  hostKind: "farm";
  expiresAt?: string;
  farmDeviceId?: string;
}

type DeviceAction =
  | { type: "setAppearance"; value: "light" | "dark" }
  | { type: "setTextSize"; value: "small" | "default" | "large" | "extra-large" }
  | { type: "setToggle"; setting: "reduceMotion" | "increaseContrast" | "reduceTransparency" | "showBorders" | "voiceOver" | "networkEnabled"; value: boolean }
  | { type: "setLiquidGlass"; value: "clear" | "tinted" }
  | { type: "setColorFilter"; value: "none" | "grayscale" | "red-green" | "green-red" | "blue-yellow" }
  | { type: "setOrientation"; value: "portrait" | "landscape_left" | "portrait_upside_down" | "landscape_right" }
  | { type: "setLocation"; latitude: number; longitude: number }
  | { type: "clearLocation" }
  | { type: "setPermission"; appId: string; permission: "camera" | "microphone" | "photos" | "contacts" | "calendar" | "reminders" | "location" | "notifications" | "motion" | "media-library" | "faceid"; decision: "grant" | "revoke" | "reset" }
  | { type: "openUrl"; url: string }
  | { type: "launchApp"; appId: string }
  | { type: "terminateApp"; appId: string }
  | { type: "shake" }
  | { type: "sendPush"; appId: string; payload: string | Record<string, unknown> };

/** agent-device's own response for the command; its fields differ per command and platform. */
type AgentDeviceResult = Record<string, unknown>;

type IosDiagOp =
  | { op: "crash_list" }
  | { op: "crash_pull"; path: string }
  | { op: "container_list"; bundle_id: string; subdirectory?: string }
  | { op: "container_pull"; bundle_id: string; path: string }
  | { op: "processes" }
  | { op: "sysmon" }
  | { op: "fps"; duration_secs?: number }
  | { op: "graphics"; duration_secs?: number }
  | { op: "memgraph"; pid?: number; bundle_id?: string }
  | { op: "dyld_metrics"; pid?: number; bundle_id?: string }
  | { op: "vm_regions"; pid?: number; bundle_id?: string }
  | { op: "memory_warning"; pid?: number; bundle_id?: string }
  | { op: "condition_list" }
  | { op: "condition_set"; profile_id: string }
  | { op: "condition_clear" };

interface IosDiagResult {
  op: IosDiagOp["op"];
  contentType: string;
  sizeBytes: number;
  outPath?: string;
  data?: unknown;
  text?: string;
}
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

interface ScreenSnapshotNode {
  ref?: string;
  role?: string;
  label?: string;
  text?: string;
  value?: string;
  testId?: string;
  enabled?: boolean;
  box?: [number, number, number, number];
}

interface ScreenSnapshot {
  viewport?: { width: number; height: number };
  truncated: boolean;
  nodes: ScreenSnapshotNode[];
}

interface Screen {
  screenshot(): Promise<ImageRef>;
  /** Normalized accessibility tree in one call (roles, labels, text, values, testIds and boxes). */
  snapshot(options?: { interactiveOnly?: boolean }): Promise<ScreenSnapshot>;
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
