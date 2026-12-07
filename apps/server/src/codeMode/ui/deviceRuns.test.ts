import {
  DeviceHostId,
  DeviceId,
  type DeviceServiceState,
  type DeviceSession,
  type OniError,
  ThreadId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import * as AgentDevice from "agent-device";
import type { AgentDeviceDaemonTransport } from "agent-device";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DeviceService } from "../../device/DeviceService.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as HubExecControl from "../HubExecControl.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import * as AgentDeviceClients from "./AgentDeviceClients.ts";
import { AgentDeviceSdk, type AgentDeviceModule } from "./AgentDeviceSdk.ts";
import * as DeviceDriver from "./DeviceDriver.ts";
import * as DeviceRuns from "./deviceRuns.ts";
import { DEVICE_COMMANDS, DEVICE_SURFACE } from "./deviceSurface.ts";
import * as UiRootPins from "./UiRootPins.ts";

type DaemonRequest = Parameters<AgentDeviceDaemonTransport>[0];
type Runs = Effect.Success<typeof DeviceRuns.makeRuns>;

const hostId = DeviceHostId.make("local");
const deviceId = DeviceId.make("U1");
const session = (id = deviceId) =>
  ({ threadId: testThreadId, hostId, deviceId: id, platform: "ios" }) as unknown as DeviceSession;

const GROUPS = [
  "apps",
  "command",
  "interactions",
  "observability",
  "recording",
  "settings",
] as const;

interface Harness {
  readonly requests: Array<DaemonRequest>;
  /** `<group>.<method>` and its options, without the signal, per SDK call. */
  readonly calls: Array<readonly [string, unknown]>;
  readonly lanes: Array<string>;
  readonly closed: Array<unknown>;
  /** Other threads' claims on the device `device.open` opens, and the ones it released. */
  readonly claims: Array<DeviceSession>;
  readonly released: Array<string>;
  /** Threads with a live exec. */
  readonly scripting: Set<string>;
  clientsBuilt: number;
  open: ReadonlyArray<DeviceSession>;
}

/** The real SDK client over a fake daemon, wrapped so every grouped call is recorded first. */
const recordingSdk = (harness: Harness): AgentDeviceModule => ({
  ...AgentDevice,
  createAgentDeviceClient: (config, deps) => {
    harness.clientsBuilt += 1;
    const client = AgentDevice.createAgentDeviceClient(config, {
      ...deps,
      transport: async (request) => {
        harness.requests.push(request);
        return { ok: true, data: {} };
      },
    });
    const wrapped = { ...client } as Record<string, unknown>;
    for (const group of GROUPS) {
      const methods = client[group] as unknown as Record<string, (options?: unknown) => unknown>;
      wrapped[group] = Object.fromEntries(
        Object.keys(methods).map((method) => [
          method,
          (options?: { readonly signal?: AbortSignal }) => {
            const { signal: _signal, ...rest } = options ?? {};
            harness.calls.push([`${group}.${method}`, rest]);
            return methods[method]!(options);
          },
        ]),
      );
    }
    return wrapped as unknown as typeof client;
  },
});

const withRuns = <A, E>(
  body: (input: { readonly runs: Runs; readonly harness: Harness }) => Effect.Effect<A, E>,
  options: { readonly state?: Partial<DeviceServiceState> } = {},
) => {
  const harness: Harness = {
    requests: [],
    calls: [],
    lanes: [],
    closed: [],
    claims: [],
    released: [],
    scripting: new Set(),
    clientsBuilt: 0,
    open: [session()],
  };
  const listed = {
    hostStatus: "ready",
    hostStatuses: {},
    hosts: [],
    devices: [{ id: deviceId, hostId, platform: "ios", name: "iPhone", booted: true }],
    sessions: [session(), { ...session(DeviceId.make("other")), threadId: "thread-other" }],
    ...options.state,
  } as unknown as DeviceServiceState;
  const devices = Layer.mock(DeviceService)({
    agentBinding: () =>
      Effect.succeed({
        baseUrl: "http://127.0.0.1:4310",
        token: "token",
        agentDeviceId: null,
        session: "onicode-t1",
        platform: "ios" as const,
        hostKind: "local" as const,
      }),
    sessionsForThread: () => Effect.sync(() => harness.open),
    locateSession: (input) =>
      Effect.sync(() => {
        const found = harness.open.find((entry) => entry.deviceId === input.deviceId);
        return found === undefined ? Effect.succeedNone : Effect.succeedSome(found);
      }).pipe(Effect.flatten),
    close: (input) =>
      Effect.sync(() => {
        harness.closed.push(input);
      }),
    list: Effect.succeed(listed),
    state: Effect.succeed(listed),
    locateDevice: (input) =>
      Effect.succeed(
        Option.fromUndefinedOr(listed.devices.find((entry) => entry.id === input.deviceId)),
      ),
    agentReadinessIfSupported: () => Effect.succeed({} as never),
    open: () => Effect.succeed(session()),
    agentClaims: () => Effect.sync(() => harness.claims),
    releaseIdleClaim: (claim, idle) =>
      idle.pipe(
        Effect.tap((isIdle) =>
          Effect.sync(() => {
            if (isIdle) harness.released.push(claim.threadId);
          }),
        ),
      ),
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed({
        ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
        title: `Title of ${id}`,
      }),
  });
  const execs = Layer.mock(HubExecControl.HubExecControl)({
    events: Stream.never,
    hasActiveExec: (id) => Effect.sync(() => harness.scripting.has(id)),
  });
  const sdk = Layer.succeed(AgentDeviceSdk, { load: Effect.succeed(recordingSdk(harness)) });
  const lanes = Layer.succeed(CodeModeLanes, {
    withLane: (_ctx, key, effect) =>
      Effect.sync(() => harness.lanes.push(key)).pipe(Effect.andThen(effect)),
  });
  const media = Layer.mock(CodeModeMedia)({ attachedPath: () => "/unused" });
  const clients = AgentDeviceClients.layer.pipe(Layer.provide(devices), Layer.provide(sdk));
  const layer = Layer.mergeAll(
    LocatorEngine.layer,
    UiRootPins.layer.pipe(Layer.provide(execs)),
    execs,
    threads,
    lanes,
    media,
    devices,
    clients,
    DeviceDriver.layer.pipe(
      Layer.provide(clients),
      Layer.provide(devices),
      Layer.provide(lanes),
      Layer.provide(media),
      Layer.provide(sdk),
    ),
  );
  return Effect.gen(function* () {
    const runs = yield* DeviceRuns.makeRuns;
    return yield* body({ runs, harness });
  }).pipe(Effect.provide(layer), Effect.scoped);
};

const run = (runs: OpRuns, op: string, args: ReadonlyArray<unknown>) =>
  runs[op]!(testExecContext(), { args });

const failure = <A>(exit: Exit.Exit<A, OniError>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error?._tag !== "Fail") throw new Error("expected a typed failure");
  return error.error;
};

/** Minimal valid arguments per command row. */
const COMMAND_ARGS: { readonly [K in keyof typeof DEVICE_COMMANDS]: ReadonlyArray<unknown> } = {
  apps: [{ appsFilter: "all" }],
  appState: [],
  clipboardRead: [],
  logs: [{ action: "path" }],
  clipboardWrite: [{ text: "hi" }],
  logsControl: [{ action: "mark", message: "m" }],
  alert: [{ action: "accept" }],
  deepLink: [{ url: "onicode-dev://settings" }],
  settings: [{ setting: "wifi", state: "off" }],
  permission: [{ state: "grant", permission: "photos", mode: "limited" }],
  swipe: [{ from: { x: 1, y: 2 }, to: { x: 1, y: 200 } }],
  pinch: [{ scale: 2 }],
  longPress: [{ x: 1, y: 2 }],
  record: [{ action: "start", path: "/tmp/demo.mp4" }],
  back: [],
  home: [],
  rotate: [{ orientation: "landscape-left" }],
};

const COMMAND_METHODS: { readonly [K in keyof typeof DEVICE_COMMANDS]: string } = {
  apps: "apps.list",
  appState: "command.appState",
  clipboardRead: "command.clipboard",
  logs: "observability.logs",
  clipboardWrite: "command.clipboard",
  logsControl: "observability.logs",
  alert: "command.alert",
  deepLink: "apps.open",
  settings: "settings.update",
  permission: "settings.update",
  swipe: "interactions.swipe",
  pinch: "interactions.pinch",
  longPress: "interactions.longPress",
  record: "recording.record",
  back: "command.back",
  home: "command.home",
  rotate: "command.orientation",
};

const SCROLL_DECODE = Schema.decodeUnknownExit(
  DEVICE_SURFACE.ops.find((row) => row.op === "device.locator.scrollUntilVisible")!
    .inputSchema as Schema.Codec<unknown>,
);

const COMMAND_DECODERS = DEVICE_SURFACE.ops
  .filter((row) => row.op.startsWith("device.command."))
  .map((row) => [row.op, Schema.decodeExit(row.inputSchema as Schema.Codec<unknown>)] as const);

describe("deviceRuns", () => {
  it.effect("each device.command row calls the method its table names; writes hold the lane", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        for (const name of Object.keys(DEVICE_COMMANDS) as Array<keyof typeof DEVICE_COMMANDS>) {
          harness.calls.length = 0;
          harness.lanes.length = 0;
          yield* run(runs, `device.command.${name}`, COMMAND_ARGS[name]).pipe(Effect.exit);
          expect(harness.calls[0]?.[0], name).toBe(COMMAND_METHODS[name]);
          expect(harness.lanes, name).toEqual(
            DEVICE_COMMANDS[name].access === "write" ? [`device:${hostId}:${deviceId}`] : [],
          );
        }
      }),
    ),
  );

  it.effect(
    "a script cannot rebind a command: binding keys fail decode and never reach the SDK",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          const binding = {
            daemonBaseUrl: "http://127.0.0.1:9",
            daemonAuthToken: "stolen",
            session: "other-thread",
            udid: "OTHER",
            serial: "emulator-5556",
            cwd: "/",
            leaseId: "lease",
            tenant: "t",
            daemonLifecycle: "managed",
            stateDir: "/tmp/evil",
          };
          for (const [op, decode] of COMMAND_DECODERS) {
            const name = op.slice("device.command.".length) as keyof typeof DEVICE_COMMANDS;
            const [args, ...rest] = COMMAND_ARGS[name];
            const takesArgs = DEVICE_COMMANDS[name].input.fields.args.elements.length > 1;
            const injected = takesArgs ? [{ ...(args as object), ...binding }, ...rest] : [binding];
            const decoded = decode({ args: injected }, { onExcessProperty: "error" });
            expect(Exit.isFailure(decoded), op).toBe(true);
            if (!takesArgs) continue;
            harness.calls.length = 0;
            harness.requests.length = 0;
            yield* run(runs, op, injected).pipe(Effect.exit);
            for (const [, options] of harness.calls)
              for (const key of Object.keys(binding))
                expect(options as Record<string, unknown>, `${op} ${key}`).not.toHaveProperty(key);
            for (const request of harness.requests) {
              expect(request.session, op).toBe("onicode-t1");
              expect(request.flags?.daemonBaseUrl, op).toBe("http://127.0.0.1:4310");
              expect(request.flags?.udid, op).toBeUndefined();
              expect(request.flags?.stateDir, op).not.toBe("/tmp/evil");
              expect(request.meta?.cwd, op).not.toBe("/");
            }
          }
        }),
      ),
  );

  it.effect(
    "permission keeps a moded target's mode, and the clipboard rows pick their action",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          yield* run(runs, "device.command.permission", COMMAND_ARGS.permission).pipe(Effect.exit);
          yield* run(runs, "device.command.clipboardRead", []).pipe(Effect.exit);
          yield* run(runs, "device.command.clipboardWrite", [{ text: "hi" }]).pipe(Effect.exit);
          expect(harness.calls).toEqual([
            [
              "settings.update",
              { setting: "permission", state: "grant", permission: "photos", mode: "limited" },
            ],
            ["command.clipboard", { action: "read" }],
            ["command.clipboard", { action: "write", text: "hi" }],
          ]);
        }),
      ),
  );

  it("scrollUntilVisible takes a direction and a pass count", () => {
    const expr = { surface: "device", root: { kind: "screen", pin: 1 }, steps: [] };
    expect(
      Exit.isSuccess(
        SCROLL_DECODE({ expr, args: [{ direction: "up", maxPasses: 3, timeout: 0 }] }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(SCROLL_DECODE({ expr, args: [{ direction: "sideways" }] }))).toBe(true);
    expect(Exit.isFailure(SCROLL_DECODE({ expr, args: [{ maxPasses: 0 }] }))).toBe(true);
  });

  it("logs takes only path and doctor; starting and stopping go through logsControl", () => {
    const logs = DEVICE_SURFACE.ops.find((op) => op.op === "device.command.logs")!;
    const decode = Schema.decodeUnknownExit(logs.inputSchema as Schema.Codec<unknown>);
    expect(Exit.isFailure(decode({ args: [{ action: "start" }] }))).toBe(true);
    expect(Exit.isSuccess(decode({ args: [{ action: "doctor" }] }))).toBe(true);
  });

  it("apps takes a null first argument, which a script skipping it to pass `on` sends", () => {
    const apps = DEVICE_SURFACE.ops.find((op) => op.op === "device.command.apps")!;
    const decode = Schema.decodeUnknownExit(apps.inputSchema as Schema.Codec<unknown>);
    expect(Exit.isSuccess(decode({ args: [null, { deviceId: "sim-1" }] }))).toBe(true);
  });

  it.effect.each([
    ["only a url", { url: "onicode-dev://settings" }, ["onicode-dev://settings"]],
    [
      "an app and a url",
      { app: "com.onicode.dev", url: "onicode-dev://settings" },
      ["com.onicode.dev", "onicode-dev://settings"],
    ],
  ] as const)("deepLink with %s sends its positionals through the real client", ([, args, sent]) =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "device.command.deepLink", [args]).pipe(Effect.exit);
        const open = harness.requests.find((request) => request.command === "open");
        expect(open?.positionals).toEqual(sent);
      }),
    ),
  );

  it.effect("device.open frees idle threads' claims and names the busy ones, a script's too", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        const idle = ThreadId.make("thread-idle");
        const scripting = ThreadId.make("thread-scripting");
        harness.claims.push(
          { ...session(), threadId: idle },
          { ...session(), threadId: scripting },
        );
        // Its turn ended; a script it moved to the background still drives the device.
        harness.scripting.add(scripting);
        const opened = (yield* run(runs, "device.open", [{ deviceId }])) as {
          readonly holders: ReadonlyArray<string>;
        };
        expect(harness.released).toEqual([idle]);
        expect(opened.holders).toEqual([`'Title of ${scripting}' (${scripting})`]);
      }),
    ),
  );

  it.effect("device.launch opens the app on the device's lane", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "device.launch", ["com.onicode.dev"]).pipe(Effect.exit);
        expect(harness.calls[0]).toEqual(["apps.open", { app: "com.onicode.dev" }]);
        expect(harness.lanes).toEqual([`device:${hostId}:${deviceId}`]);
      }),
    ),
  );

  it.effect("device.close closes the session, and the next call builds a fresh client", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "device.command.appState", []).pipe(Effect.exit);
        expect(harness.clientsBuilt).toBe(1);
        yield* run(runs, "device.close", [{ shutdown: true }]);
        expect(harness.closed).toEqual([
          { threadId: testThreadId, hostId, deviceId, shutdown: true },
        ]);
        yield* run(runs, "device.command.appState", []).pipe(Effect.exit);
        expect(harness.clientsBuilt).toBe(2);
      }),
    ),
  );

  it.effect("picks the one open device; none is device_not_open, several need a deviceId", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        harness.open = [];
        const none = failure(yield* run(runs, "device.launch", ["app"]).pipe(Effect.exit));
        expect([none.code, none.reason, none.hint]).toEqual([
          "not_found",
          "device_not_open",
          "call device.open() first",
        ]);
        harness.open = [session(), session(DeviceId.make("U2"))];
        const several = failure(yield* run(runs, "device.launch", ["app"]).pipe(Effect.exit));
        expect([several.code, several.reason, several.hint]).toEqual([
          "invalid_arguments",
          "bad_locator",
          "pass deviceId",
        ]);
        yield* run(runs, "device.launch", ["app", { deviceId: "U2" }]).pipe(Effect.exit);
        expect(harness.lanes).toEqual([`device:${hostId}:U2`]);
        const closed = failure(
          yield* run(runs, "device.launch", ["app", { deviceId: "U3" }]).pipe(Effect.exit),
        );
        expect(closed.reason).toBe("device_not_open");
      }),
    ),
  );

  it.effect("device.list returns the devices and this thread's open sessions", () =>
    withRuns(({ runs }) =>
      Effect.gen(function* () {
        const listed = (yield* run(runs, "device.list", [])) as { readonly open: unknown };
        expect(listed.open).toEqual([{ hostId, deviceId }]);
      }),
    ),
  );

  it.effect("device.list fails device_unreachable while device support is off", () =>
    withRuns(
      ({ runs }) =>
        Effect.gen(function* () {
          const off = failure(yield* run(runs, "device.list", []).pipe(Effect.exit));
          expect([off.code, off.reason]).toEqual(["unavailable", "device_unreachable"]);
        }),
      { state: { hostStatus: "disabled" } },
    ),
  );
});
