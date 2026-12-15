import {
  type DeviceDetail,
  DeviceHostId,
  DeviceHostUnavailableError,
  DeviceId,
  type DeviceServiceState,
  type DeviceSession,
  type OniError,
  ThreadId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import * as AgentDevice from "agent-device";
import type { AgentDeviceDaemonTransport } from "./AgentDeviceSdk.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type DeviceOpenResult, DeviceService } from "../../device/DeviceService.ts";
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
  "capture",
  "command",
  "debug",
  "devices",
  "interactions",
  "metro",
  "observability",
  "recording",
  "sessions",
  "settings",
] as const;

interface Harness {
  readonly requests: Array<DaemonRequest>;
  /** `<group>.<method>` and its options, without the signal, per SDK call. */
  readonly calls: Array<readonly [string, unknown]>;
  readonly lanes: Array<string>;
  readonly opened: Array<unknown>;
  readonly closed: Array<unknown>;
  readonly listHostCalls: Array<string>;
  readonly touchCalls: Array<unknown>;
  readonly logsCalls: Array<unknown>;
  readonly installCalls: Array<unknown>;
  readonly iosDiagCalls: Array<unknown>;
  readonly detailCalls: Array<unknown>;
  listCalls: number;
  /** Other threads' claims on the device `device.open` opens, and the ones it released. */
  readonly claims: Array<DeviceSession>;
  readonly released: Array<string>;
  /** Threads with a live exec. */
  readonly scripting: Set<string>;
  clientsBuilt: number;
  open: ReadonlyArray<DeviceSession>;
  respond: (request: DaemonRequest) => Awaited<ReturnType<AgentDeviceDaemonTransport>>;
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
        return harness.respond(request);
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
            if (group === "debug" || group === "metro") {
              return Promise.resolve({ ok: true });
            }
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
  options: {
    readonly state?: Partial<DeviceServiceState>;
    readonly openResult?: DeviceOpenResult;
    readonly logsResult?: { readonly logs: string; readonly truncated?: boolean };
    readonly installAppId?: string;
    readonly iosDiagResult?: { readonly bytes: Uint8Array; readonly contentType: string };
    readonly detailResult?: DeviceDetail;
    readonly agentBindingError?: DeviceHostUnavailableError;
  } = {},
) => {
  const harness: Harness = {
    requests: [],
    calls: [],
    lanes: [],
    opened: [],
    closed: [],
    listHostCalls: [],
    touchCalls: [],
    logsCalls: [],
    installCalls: [],
    iosDiagCalls: [],
    detailCalls: [],
    listCalls: 0,
    claims: [],
    released: [],
    scripting: new Set(),
    clientsBuilt: 0,
    open: [session()],
    respond: () => ({ ok: true, data: {} }),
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
      options.agentBindingError !== undefined
        ? Effect.fail(options.agentBindingError)
        : Effect.succeed({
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
        const found = harness.open.find(
          (entry) =>
            entry.deviceId === input.deviceId &&
            (input.hostId === undefined || entry.hostId === input.hostId),
        );
        return found === undefined ? Effect.succeedNone : Effect.succeedSome(found);
      }).pipe(Effect.flatten),
    close: (input) =>
      Effect.sync(() => {
        harness.closed.push(input);
      }),
    list: Effect.sync(() => {
      harness.listCalls += 1;
      return listed;
    }),
    listHost: (id) =>
      Effect.sync(() => {
        harness.listHostCalls.push(id);
        return listed;
      }),
    state: Effect.succeed(listed),
    locateDevice: (input) =>
      Effect.succeed(
        Option.fromUndefinedOr(
          listed.devices.find(
            (entry) =>
              entry.id === input.deviceId &&
              (input.hostId === undefined || entry.hostId === input.hostId),
          ),
        ),
      ),
    agentReadinessIfSupported: () => Effect.succeed({} as never),
    open: (input) =>
      Effect.sync(() => {
        harness.opened.push(input);
        return options.openResult ?? session();
      }),
    detail: (input) =>
      Effect.sync(() => {
        harness.detailCalls.push(input);
        return (
          options.detailResult ?? {
            hostId: input.hostId ?? hostId,
            deviceId: input.deviceId,
            settings: { appearance: "dark" },
            foregroundApp: { id: "com.onicode.dev" },
            readAt: "2026-01-01T00:00:00.000Z",
          }
        );
      }),
    logs: (input) =>
      Effect.sync(() => {
        harness.logsCalls.push(input);
        return {
          hostId: input.hostId ?? hostId,
          deviceId: input.deviceId,
          logs: options.logsResult?.logs ?? "line 1\nline 2",
          ...(options.logsResult?.truncated ? { truncated: true } : {}),
        };
      }),
    installApp: (input) =>
      Effect.sync(() => {
        harness.installCalls.push(input);
        return {
          hostId: input.hostId ?? hostId,
          deviceId: input.deviceId,
          path: input.path,
          ...(options.installAppId !== undefined
            ? { appId: options.installAppId }
            : input.appId !== undefined
              ? { appId: input.appId }
              : {}),
        };
      }),
    iosDiag: (input) =>
      Effect.sync(() => {
        harness.iosDiagCalls.push(input);
        return {
          hostId: input.hostId ?? hostId,
          deviceId: input.deviceId,
          bytes:
            options.iosDiagResult?.bytes ??
            new TextEncoder().encode('{"fps":60,"timestamp":"2026-12-15T00:00:00Z"}\n'),
          contentType: options.iosDiagResult?.contentType ?? "application/x-ndjson; charset=utf-8",
        };
      }),
    touchLease: (input) =>
      Effect.sync(() => {
        harness.touchCalls.push(input);
      }),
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
  capabilities: [],
  artifacts: [],
  audit: [],
  diff: [{ interactiveOnly: true }],
  clipboardRead: [],
  logs: [{ action: "path" }],
  network: [{ action: "dump", limit: 20, include: "headers" }],
  events: [{ cursor: "0", limit: 50 }],
  clipboardWrite: [{ text: "hi" }],
  logsControl: [{ action: "clear", restart: true }],
  perf: [{ area: "frames" }],
  audio: [{ action: "probe", probeAction: "start", durationMs: 5000, bucketMs: 500 }],
  trace: [{ action: "start", path: "/tmp/session.trace" }],
  alert: [{ action: "accept" }],
  deepLink: [{ url: "onicode-dev://settings" }],
  push: [{ app: "com.onicode.dev", payload: { aps: { alert: "hi" } } }],
  triggerEvent: [{ event: "sync", payload: { id: 1 } }],
  settings: [{ setting: "wifi", state: "off" }],
  permission: [{ state: "grant", permission: "photos", mode: "limited" }],
  keyboard: [{ action: "dismiss" }],
  scroll: [{ direction: "down", amount: 0.5 }],
  swipe: [{ from: { x: 1, y: 2 }, to: { x: 1, y: 200 } }],
  pinch: [{ scale: 2 }],
  longPress: [{ x: 1, y: 2 }],
  record: [{ action: "start", path: "/tmp/demo.mp4", quality: "high", recordingScope: "app" }],
  back: [],
  home: [],
  rotate: [{ orientation: "landscape-left" }],
  uninstall: [{ app: "com.onicode.dev" }],
  closeApp: [{ app: "com.onicode.dev" }],
  debugSymbols: [{ artifact: "./crash.ips", dsym: "./App.dSYM" }],
  metroReload: [{ metroPort: 8081 }],
};

const COMMAND_METHODS: { readonly [K in keyof typeof DEVICE_COMMANDS]: string } = {
  apps: "apps.list",
  appState: "command.appState",
  capabilities: "devices.capabilities",
  artifacts: "sessions.artifacts",
  audit: "capture.audit",
  diff: "capture.diff",
  clipboardRead: "command.clipboard",
  logs: "observability.logs",
  network: "observability.network",
  events: "observability.events",
  clipboardWrite: "command.clipboard",
  logsControl: "observability.logs",
  perf: "observability.perf",
  audio: "observability.audio",
  trace: "recording.trace",
  alert: "command.alert",
  deepLink: "apps.open",
  push: "apps.push",
  triggerEvent: "apps.triggerEvent",
  settings: "settings.update",
  permission: "settings.update",
  keyboard: "command.keyboard",
  scroll: "interactions.scroll",
  swipe: "interactions.swipe",
  pinch: "interactions.pinch",
  longPress: "interactions.longPress",
  record: "recording.record",
  back: "command.back",
  home: "command.home",
  rotate: "command.orientation",
  uninstall: "apps.uninstall",
  closeApp: "apps.close",
  debugSymbols: "debug.symbols",
  metroReload: "metro.reload",
};

const SCROLL_DECODE = Schema.decodeUnknownExit(
  DEVICE_SURFACE.ops.find((row) => row.op === "device.locator.scrollUntilVisible")!
    .inputSchema as Schema.Codec<unknown>,
);

const IOS_DIAG_DECODE = Schema.decodeExit(
  DEVICE_SURFACE.ops.find((row) => row.op === "device.iosDiag")!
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
            platform: "macos",
            device: "other-device",
            target: "desktop",
            iosSimulatorDeviceSet: "/tmp/other-set",
            androidDeviceAllowlist: "other-serial",
            iosXctestrunFile: "/tmp/other.xctestrun",
            provider: "other-provider",
            providerSessionId: "other-provider-session",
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

  it("apps and optional-arg commands accept omitted or null first arguments to pass `on`", () => {
    for (const opName of [
      "device.command.apps",
      "device.command.network",
      "device.command.events",
      "device.command.audio",
      "device.command.diff",
      "device.command.keyboard",
      "device.command.metroReload",
    ]) {
      const op = DEVICE_SURFACE.ops.find((entry) => entry.op === opName)!;
      const decode = Schema.decodeUnknownExit(op.inputSchema as Schema.Codec<unknown>);
      expect(Exit.isSuccess(decode({ args: [] })), `${opName} empty`).toBe(true);
      expect(
        Exit.isSuccess(decode({ args: [null, { deviceId: "sim-1" }] })),
        `${opName} null`,
      ).toBe(true);
    }
  });

  it("enforces bounds and blocks host-file string payloads on push", () => {
    const decodeOf = (opName: string) =>
      Schema.decodeUnknownExit(
        DEVICE_SURFACE.ops.find((entry) => entry.op === opName)!
          .inputSchema as Schema.Codec<unknown>,
      );
    expect(
      Exit.isFailure(
        decodeOf("device.command.push")({ args: [{ app: "a", payload: "/etc/passwd" }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeOf("device.command.push")({
          args: [{ app: "a", payload: { aps: { alert: "hi" } } }],
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeOf("device.command.network")({ args: [{ limit: 201 }] }))).toBe(
      true,
    );
    expect(Exit.isFailure(decodeOf("device.command.audio")({ args: [{ durationMs: 50 }] }))).toBe(
      true,
    );
    expect(Exit.isFailure(decodeOf("device.command.audio")({ args: [{ bucketMs: 100.5 }] }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decodeOf("device.command.scroll")({ args: [{ direction: "down", maxPasses: 201 }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeOf("device.command.debugSymbols")({ args: [{ artifact: "./crash.ips" }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeOf("device.command.debugSymbols")({ args: [{ artifact: "   ", dsym: "./a.dSYM" }] }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        IOS_DIAG_DECODE({
          args: [{ op: "memgraph", bundle_id: "com.onicode.dev" }, { out: "   " }],
        }),
      ),
    ).toBe(true);
  });

  it.effect(
    "debugSymbols resolves paths against ctx.cwd and device.iosDiag parses NDJSON/JSON and writes binary out files",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          yield* run(runs, "device.command.debugSymbols", [
            {
              artifact: "./crashes/app.ips",
              searchPath: "./build/dSYMs",
              out: "./crashes/app-sym.ips",
            },
          ]).pipe(Effect.exit);
          const symCall = harness.calls.find(([method]) => method === "debug.symbols");
          const symArgs = symCall?.[1] as Record<string, string>;
          expect(symArgs.artifact).toMatch(/\/crashes\/app\.ips$/);
          expect(symArgs.searchPath).toMatch(/\/build\/dSYMs$/);
          expect(symArgs.out).toMatch(/\/crashes\/app-sym\.ips$/);

          // NDJSON fps runs unlaned and parses lines into `data`.
          const fpsRes = (yield* run(runs, "device.iosDiag", [
            { op: "fps", duration_secs: 5 },
          ])) as {
            op: string;
            data: Array<{ fps: number }>;
          };
          expect(fpsRes.op).toBe("fps");
          expect(fpsRes.data).toEqual([{ fps: 60, timestamp: "2026-12-15T00:00:00Z" }]);
          expect(harness.lanes).toEqual([`device:${hostId}:${deviceId}`]); // only debugSymbols held the lane

          // Mutating iosDiag holds the device lane.
          yield* run(runs, "device.iosDiag", [{ op: "condition_clear" }]);
          expect(harness.lanes).toHaveLength(2);

          // Binary memgraph & container_pull without `out` fail fast before calling DeviceService.
          const beforeCalls = harness.iosDiagCalls.length;
          const memExit = yield* run(runs, "device.iosDiag", [
            { op: "memgraph", bundle_id: "com.onicode.dev" },
          ]).pipe(Effect.exit);
          expect(failure(memExit).code).toBe("invalid_arguments");
          const containerExit = yield* run(runs, "device.iosDiag", [
            { op: "container_pull", bundle_id: "com.onicode.dev", path: "Library/a.db" },
          ]).pipe(Effect.exit);
          expect(failure(containerExit).code).toBe("invalid_arguments");
          expect(harness.iosDiagCalls).toHaveLength(beforeCalls);
        }),
      ),
  );

  it.effect(
    "perf, network, audio, logsControl, trace, and record forward wire arguments and resolve relative output paths against ctx.cwd",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          yield* run(runs, "device.command.perf", [
            {
              area: "cpu",
              subject: "profile",
              action: "start",
              kind: "xctrace",
              template: "Time Profiler",
              out: "./artifacts/cpu.trace",
            },
          ]).pipe(Effect.exit);
          yield* run(runs, "device.command.network", [{ limit: 20 }]).pipe(Effect.exit);
          yield* run(runs, "device.command.audio", [{ probeAction: "start", bucketMs: 500 }]).pipe(
            Effect.exit,
          );
          yield* run(runs, "device.command.audio", []).pipe(Effect.exit);
          yield* run(runs, "device.command.logsControl", [{ action: "clear", restart: true }]).pipe(
            Effect.exit,
          );
          yield* run(runs, "device.command.trace", [
            { action: "stop", path: "./artifacts/session.trace" },
          ]).pipe(Effect.exit);
          yield* run(runs, "device.command.record", [
            {
              action: "start",
              path: "./artifacts/demo.mp4",
              quality: "high",
              recordingScope: "device",
            },
          ]).pipe(Effect.exit);

          const perfReq = harness.requests.find((request) => request.command === "perf");
          expect(perfReq?.positionals?.slice(0, 5)).toEqual([
            "cpu",
            "profile",
            "start",
            "xctrace",
            "Time Profiler",
          ]);
          expect(perfReq?.positionals?.[5]).toMatch(/\/artifacts\/cpu\.trace$/);
          expect(perfReq?.flags?.kind).toBe("xctrace");

          const netReq = harness.requests.find((request) => request.command === "network");
          expect(netReq?.positionals).toEqual(["dump", "20"]);

          const audioReqs = harness.requests.filter((request) => request.command === "audio");
          expect(audioReqs[0]?.positionals).toEqual(["probe", "start", "10000", "500"]);
          expect(audioReqs[1]?.positionals).toEqual(["probe", "status"]);

          const logsReq = harness.requests.find((request) => request.command === "logs");
          expect(logsReq?.positionals).toEqual(["clear"]);
          expect(logsReq?.flags?.restart).toBe(true);

          const traceReq = harness.requests.find((request) => request.command === "trace");
          expect(traceReq?.positionals?.[0]).toBe("stop");
          expect(traceReq?.positionals?.[1]).toMatch(/\/artifacts\/session\.trace$/);

          const recordReq = harness.requests.find((request) => request.command === "record");
          expect(recordReq?.positionals?.[0]).toBe("start");
          expect(recordReq?.positionals?.[1]).toMatch(/\/artifacts\/demo\.mp4$/);
          expect(recordReq?.flags?.quality).toBe("high");
          expect(recordReq?.flags?.recordingScope).toBe("device");
        }),
      ),
  );

  it.effect("audit and diff hold the device lane and invalidate the cached screen", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        const snapshotData = {
          refsGeneration: 1,
          viewport: { width: 400, height: 800 },
          nodes: [
            {
              index: 0,
              ref: "e0",
              type: "Application",
              rect: { x: 0, y: 0, width: 400, height: 800 },
            },
            {
              index: 1,
              parentIndex: 0,
              ref: "e1",
              type: "Button",
              label: "Save",
              rect: { x: 10, y: 100, width: 100, height: 40 },
            },
          ],
        };
        harness.respond = (request) => {
          if (request.command !== "batch") return { ok: true, data: snapshotData };
          const list = (request.flags?.["batchSteps"] ?? []) as ReadonlyArray<{
            readonly command: string;
          }>;
          return {
            ok: true,
            data: {
              total: list.length,
              executed: list.length,
              totalDurationMs: 1,
              results: list.map((step, index) => ({
                step: index + 1,
                command: step.command,
                ok: true,
                data: step.command === "snapshot" ? snapshotData : {},
                durationMs: 1,
              })),
            },
          };
        };
        const ctx = testExecContext();
        const expr = {
          surface: "device",
          root: { kind: "screen", pin: 1 },
          steps: [{ k: "role", role: "button", name: { s: "Save" } }],
        };
        const ops = runs as Readonly<
          Record<string, (c: typeof ctx, a: unknown) => Effect.Effect<unknown, OniError>>
        >;
        for (const op of ["device.command.audit", "device.command.diff"] as const) {
          // Click caches a pending snapshot; the mutating read must invalidate it so count re-snapshots.
          yield* ops["device.locator.click"]!(ctx, { expr, args: [] });
          const snapshotsBefore = harness.requests.filter((r) => r.command === "snapshot").length;
          harness.lanes.length = 0;
          yield* ops[op]!(ctx, { args: [] }).pipe(Effect.exit);
          expect(harness.lanes, op).toEqual([`device:${hostId}:${deviceId}`]);
          expect(yield* ops["device.locator.count"]!(ctx, { expr, args: [] })).toBe(1);
          expect(harness.requests.filter((r) => r.command === "snapshot").length, op).toBe(
            snapshotsBefore + 1,
          );
        }
      }),
    ),
  );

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
        expect(harness.calls[0]).toEqual([
          "apps.open",
          { app: "com.onicode.dev", snapshot: false },
        ]);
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

  it.effect(
    "device.open with farm options resolves the Farm host without listing all hosts and returns lease metadata",
    () => {
      const farmHostId = DeviceHostId.make("farm-1");
      const leaseId = DeviceId.make("lease-abc");
      const farmSession: DeviceOpenResult = {
        ...session(leaseId),
        hostId: farmHostId,
        lease: {
          leaseId: "lease-abc",
          hostKind: "farm",
          expiresAt: "2026-01-01T01:00:00.000Z",
          farmDeviceId: "ios-sim-1",
        },
      };
      return withRuns(
        ({ runs, harness }) =>
          Effect.gen(function* () {
            harness.open = [farmSession];
            const opened = (yield* run(runs, "device.open", [
              { platform: "ios", wait: 60, baseline: "clean", model: "iPhone 16 Pro" },
            ])) as { readonly lease?: unknown };
            expect(harness.listCalls).toBe(0);
            expect(harness.listHostCalls).toEqual([]);
            expect(harness.opened).toEqual([
              {
                threadId: testThreadId,
                hostId: farmHostId,
                platform: "ios",
                farm: { wait: 60, baseline: "clean", model: "iPhone 16 Pro" },
              },
            ]);
            expect(opened.lease).toEqual(farmSession.lease);
          }),
        {
          state: {
            hosts: [
              {
                id: farmHostId,
                kind: "farm",
                label: "Lab Farm",
                platforms: [{ platform: "ios", available: true }],
                hubInstalled: true,
                agentDeviceInstalled: true,
              },
            ],
            devices: [
              {
                id: leaseId,
                hostId: farmHostId,
                platform: "ios",
                name: "iPhone 16 Pro",
                version: "18.2",
                booted: true,
                physical: false,
              },
            ],
          },
          openResult: farmSession,
        },
      );
    },
  );

  it.effect("device.open with hostId refreshes only that host via listHost", () => {
    const farmHostId = DeviceHostId.make("farm-1");
    const farmDevId = DeviceId.make("dev-farm");
    const farmSession = { ...session(farmDevId), hostId: farmHostId };
    return withRuns(
      ({ runs, harness }) =>
        Effect.gen(function* () {
          harness.open = [farmSession];
          yield* run(runs, "device.open", [{ hostId: farmHostId, deviceId: farmDevId }]);
          expect(harness.listCalls).toBe(0);
          expect(harness.listHostCalls).toEqual([farmHostId]);
        }),
      {
        state: {
          hosts: [
            {
              id: farmHostId,
              kind: "farm",
              label: "Lab Farm",
              platforms: [{ platform: "ios", available: true }],
              hubInstalled: true,
              agentDeviceInstalled: true,
            },
          ],
          devices: [
            {
              id: farmDevId,
              hostId: farmHostId,
              platform: "ios",
              name: "iPhone",
              version: "18.2",
              booted: true,
              physical: false,
            },
          ],
        },
        openResult: farmSession,
      },
    );
  });

  it.effect(
    "device.open rollback releases a freshly leased Farm session without passing shutdown: true",
    () => {
      const farmHostId = DeviceHostId.make("farm-1");
      const leaseId = DeviceId.make("lease-rollback");
      const farmSession: DeviceOpenResult = {
        ...session(leaseId),
        hostId: farmHostId,
      };
      return withRuns(
        ({ runs, harness }) =>
          Effect.gen(function* () {
            harness.open = [farmSession];
            const err = failure(
              yield* run(runs, "device.open", [{ platform: "ios", wait: 60 }]).pipe(Effect.exit),
            );
            expect([err.code, err.reason]).toEqual(["unavailable", "device_unreachable"]);
            expect(harness.closed).toEqual([
              { threadId: testThreadId, hostId: farmHostId, deviceId: leaseId, release: true },
            ]);
            expect(harness.closed[0]).not.toHaveProperty("shutdown");
          }),
        {
          state: {
            hosts: [
              {
                id: farmHostId,
                kind: "farm",
                label: "Lab Farm",
                platforms: [{ platform: "ios", available: true }],
                hubInstalled: true,
                agentDeviceInstalled: true,
              },
            ],
            devices: [],
          },
          openResult: farmSession,
          agentBindingError: new DeviceHostUnavailableError({
            hostId: farmHostId,
            reason: "agent-device unavailable",
          }),
        },
      );
    },
  );

  it.effect("device.close forwards release option for Farm leases", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "device.close", [{ release: false }]);
        expect(harness.closed).toEqual([
          { threadId: testThreadId, hostId, deviceId, release: false },
        ]);
      }),
    ),
  );

  it.effect("device.launch forwards relaunch, url and metroPort and touches lease", () =>
    withRuns(({ runs, harness }) =>
      Effect.gen(function* () {
        yield* run(runs, "device.launch", [
          "com.onicode.dev",
          { relaunch: true, url: "onicode-dev://home", metroPort: 8081 },
        ]).pipe(Effect.exit);
        expect(harness.calls[0]).toEqual([
          "apps.open",
          {
            app: "com.onicode.dev",
            snapshot: false,
            relaunch: true,
            url: "onicode-dev://home",
            runtime: { metroPort: 8081 },
          },
        ]);
        expect(harness.touchCalls).toEqual([{ hostId, deviceId }]);
      }),
    ),
  );

  it.effect(
    "device.detail, device.logs, device.install and device.screen.snapshot work end to end",
    () =>
      withRuns(
        ({ runs, harness }) =>
          Effect.gen(function* () {
            const detail = (yield* run(runs, "device.detail", [])) as DeviceDetail;
            expect(detail.foregroundApp).toEqual({ id: "com.onicode.dev" });
            expect(harness.detailCalls).toEqual([{ hostId, deviceId }]);

            const logs = (yield* run(runs, "device.logs", [{ lines: 50, filter: "ERROR" }])) as {
              readonly text: string;
              readonly truncated?: boolean;
            };
            expect(logs).toEqual({ text: "ERROR boom", truncated: true });
            expect(harness.logsCalls).toEqual([{ hostId, deviceId, lines: 50, filter: "ERROR" }]);

            const installed = (yield* run(runs, "device.install", [
              "./build/app.ipa",
              { appId: "com.onicode.dev" },
            ])) as { readonly installed: boolean; readonly appId?: string };
            expect(installed).toEqual({ installed: true, appId: "com.onicode.dev" });
            expect(harness.installCalls).toEqual([
              { hostId, deviceId, path: "/workspace/build/app.ipa", appId: "com.onicode.dev" },
            ]);
            expect(harness.lanes).toEqual([`device:${hostId}:${deviceId}`]);

            harness.respond = () => ({
              ok: true,
              data: {
                refsGeneration: 3,
                viewport: { width: 390, height: 844 },
                truncated: false,
                nodes: [
                  {
                    index: 0,
                    ref: "e0",
                    type: "Application",
                    rect: { x: 0, y: 0, width: 390, height: 844 },
                  },
                  {
                    index: 1,
                    parentIndex: 0,
                    ref: "e1",
                    type: "Button",
                    label: "Sign In",
                    identifier: "sign-in-btn",
                    enabled: true,
                    rect: { x: 20, y: 200, width: 120, height: 44 },
                  },
                ],
              },
            });
            const snap = (yield* runs["device.screen.snapshot"]!(testExecContext(), {
              root: { kind: "screen", pin: 1 },
              args: [{ interactiveOnly: true }],
            })) as {
              readonly viewport?: { readonly width: number; readonly height: number };
              readonly truncated: boolean;
              readonly nodes: ReadonlyArray<Record<string, unknown>>;
            };
            expect(snap.viewport).toEqual({ width: 390, height: 844 });
            expect(snap.truncated).toBe(false);
            expect(snap.nodes.find((node) => node.testId === "sign-in-btn")).toMatchObject({
              ref: "@e1-s3",
              role: "button",
              label: "Sign In",
              text: "Sign In",
              enabled: true,
            });
          }),
        { logsResult: { logs: "ERROR boom", truncated: true } },
      ),
  );

  it.effect(
    "write commands invalidate cached screen snapshots so the next locator read captures fresh",
    () =>
      withRuns(({ runs, harness }) =>
        Effect.gen(function* () {
          const snapshotData = {
            refsGeneration: 1,
            viewport: { width: 400, height: 800 },
            nodes: [
              {
                index: 0,
                ref: "e0",
                type: "Application",
                rect: { x: 0, y: 0, width: 400, height: 800 },
              },
              {
                index: 1,
                parentIndex: 0,
                ref: "e1",
                type: "Button",
                label: "Save",
                rect: { x: 10, y: 100, width: 100, height: 40 },
              },
            ],
          };
          harness.respond = (request) => {
            if (request.command !== "batch") return { ok: true, data: snapshotData };
            const list = (request.flags?.["batchSteps"] ?? []) as ReadonlyArray<{
              readonly command: string;
            }>;
            return {
              ok: true,
              data: {
                total: list.length,
                executed: list.length,
                totalDurationMs: 1,
                results: list.map((step, index) => ({
                  step: index + 1,
                  command: step.command,
                  ok: true,
                  data: step.command === "snapshot" ? snapshotData : {},
                  durationMs: 1,
                })),
              },
            };
          };
          const ctx = testExecContext();
          const expr = {
            surface: "device",
            root: { kind: "screen", pin: 1 },
            steps: [{ k: "role", role: "button", name: { s: "Save" } }],
          };
          const ops = runs as Readonly<
            Record<string, (c: typeof ctx, a: unknown) => Effect.Effect<unknown, OniError>>
          >;
          // Click takes 1 initial snapshot + 1 batch (which caches pending snapshot).
          yield* ops["device.locator.click"]!(ctx, { expr, args: [] });
          // Immediate count reuses pending snapshot (still 1 standalone snapshot RPC).
          expect(yield* ops["device.locator.count"]!(ctx, { expr, args: [] })).toBe(1);
          expect(harness.requests.filter((r) => r.command === "snapshot")).toHaveLength(1);

          // Another click captures fresh (#2) and caches pending, then device.command.home invalidates it.
          yield* ops["device.locator.click"]!(ctx, { expr, args: [] });
          expect(harness.requests.filter((r) => r.command === "snapshot")).toHaveLength(2);
          yield* ops["device.command.home"]!(ctx, { args: [] });
          expect(yield* ops["device.locator.count"]!(ctx, { expr, args: [] })).toBe(1);
          expect(harness.requests.filter((r) => r.command === "snapshot")).toHaveLength(3);
        }),
      ),
  );

  it("device.set schema validates typed DeviceActionInput variants and rejects mistyped fields", () => {
    const setOp = DEVICE_SURFACE.ops.find((op) => op.op === "device.set")!;
    const decode = Schema.decodeUnknownExit(setOp.inputSchema as Schema.Codec<unknown>);
    expect(
      Exit.isSuccess(
        decode({ args: [{ type: "setAppearance", value: "dark" }] }, { onExcessProperty: "error" }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode(
          { args: [{ type: "setAppearance", appearance: "dark" }] },
          { onExcessProperty: "error" },
        ),
      ),
    ).toBe(true);
  });
});
