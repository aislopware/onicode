import {
  DeviceActionInput,
  DeviceHostId,
  type DeviceHostSummary,
  DeviceId,
  type DevicePlatform,
  type DeviceSession,
  type DeviceSummary,
  type OniError,
  oniError,
} from "@onicode/contracts";
import { isMutatingIosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import type { ScriptLocatorExpr, ScriptRootRef } from "@onicode/locator-engine/expression";
import type { AgentDeviceClient } from "agent-device";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as DeviceHost from "../../device/DeviceHost.ts";
import { type DeviceOpenResult, DeviceService } from "../../device/DeviceService.ts";
import { pickDevice, resolveHostId, settleClaims } from "../../mcp/toolkits/device/handlers.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { codeModeScriptPath, writeCodeModeScriptFile } from "../codeModeScriptPath.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { AgentDeviceClients, type AgentDeviceTarget } from "./AgentDeviceClients.ts";
import { callError, DeviceDriver, deviceFailure, type ScreenRoot } from "./DeviceDriver.ts";
import { DEVICE_COMMANDS, DEVICE_INPUTS, type On } from "./deviceSurface.ts";
import {
  actionWaitOf,
  EXPECT_INPUTS,
  LOCATOR_ACTION_INPUTS,
  LOCATOR_READ_INPUTS,
  predicateOf,
  waitOf,
} from "./uiShared.ts";
import * as UiRootPins from "./UiRootPins.ts";

type Input<T extends { readonly Type: unknown }> = T["Type"];
type CommandName = keyof typeof DEVICE_COMMANDS;

const decodeAction = Schema.decodeUnknownEffect(DeviceActionInput);
const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const deviceSupportOff = () =>
  oniError("unavailable", "Device support is off.", {
    reason: "device_unreachable",
    hint: "turn device support on in the Device panel",
  });

const notOpen = (on: On | undefined) =>
  oniError(
    "not_found",
    on?.deviceId === undefined
      ? "No device is open in this thread."
      : `Device ${on.deviceId} is not open in this thread.`,
    { reason: "device_not_open", hint: "call device.open() first" },
  );

const keysOf = <T extends Record<string, unknown>>(table: T) =>
  Object.keys(table) as unknown as ReadonlyArray<Extract<keyof T, string>>;

type CommandArgs<K extends CommandName> = Input<(typeof DEVICE_COMMANDS)[K]["input"]>["args"];

/** The given fields without the unset ones, so each SDK call names its fields one by one. */
const defined = <T extends Record<string, unknown>>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const settleOf = (args: {
  readonly settle?: boolean;
  readonly settleQuietMs?: number;
  readonly timeoutMs?: number;
}) =>
  defined({ settle: args.settle, settleQuietMs: args.settleQuietMs, timeoutMs: args.timeoutMs });

const singleAvailablePlatform = (host: DeviceHostSummary): DevicePlatform | undefined => {
  const available = host.platforms.filter((entry) => entry.available);
  return available.length === 1 ? available[0]?.platform : undefined;
};

const fallbackDevice = (
  session: DeviceOpenResult,
  target: DeviceSummary | undefined,
): DeviceSummary =>
  target ?? {
    hostId: session.hostId,
    id: session.deviceId,
    platform: session.platform,
    name: session.deviceId,
    version: "",
    booted: true,
    physical: false,
    ...(session.lease === undefined
      ? {}
      : {
          farm: {
            leaseId: session.lease.leaseId,
            ...(session.lease.expiresAt === undefined
              ? {}
              : { leaseExpiresAt: session.lease.expiresAt }),
            ...(session.lease.farmDeviceId === undefined
              ? {}
              : { deviceId: session.lease.farmDeviceId }),
          },
        }),
  };

/**
 * The agent-device call each `device.command` row names (spec-ui §3.4). Each call names its own
 * fields: the SDK merges call options over the client's binding, so nothing is spread.
 */
const COMMAND_CALLS: {
  readonly [K in CommandName]: (
    client: AgentDeviceClient,
    args: CommandArgs<K>,
    signal: AbortSignal,
  ) => Promise<unknown>;
} = {
  apps: (client, [args], signal) =>
    client.apps.list({ ...defined({ appsFilter: args?.appsFilter }), signal }),
  appState: (client, _args, signal) => client.command.appState({ signal }),
  capabilities: (client, _args, signal) => client.devices.capabilities({ signal }),
  artifacts: (client, _args, signal) => client.sessions.artifacts({ signal }),
  audit: (client, _args, signal) => client.capture.audit({ signal }),
  diff: (client, [args], signal) =>
    client.capture.diff({
      kind: "snapshot",
      ...defined({
        interactiveOnly: args?.interactiveOnly,
        depth: args?.depth,
        scope: args?.scope,
        raw: args?.raw,
      }),
      signal,
    }),
  clipboardRead: (client, _args, signal) => client.command.clipboard({ action: "read", signal }),
  logs: (client, [args], signal) => client.observability.logs({ action: args.action, signal }),
  network: (client, [args], signal) =>
    client.observability.network({
      ...defined({
        // SDK omits action from positionals when undefined, which shifts `limit` into position 0.
        action: args?.action ?? (args?.limit !== undefined ? "dump" : undefined),
        limit: args?.limit,
        include: args?.include,
      }),
      signal,
    }),
  events: (client, [args], signal) =>
    client.observability.events({
      ...defined({ cursor: args?.cursor, limit: args?.limit }),
      signal,
    }),
  clipboardWrite: (client, [args], signal) =>
    client.command.clipboard({ action: "write", text: args.text, signal }),
  logsControl: (client, [args], signal) =>
    client.observability.logs({
      action: args.action,
      ...defined({ message: args.message, restart: args.restart }),
      signal,
    }),
  perf: (client, [args], signal) =>
    client.observability.perf({
      area: args.area,
      ...defined({
        subject: args.subject,
        action: args.action,
        kind: args.kind,
        template: args.template,
        out: args.out,
        tracePath: args.tracePath,
      }),
      signal,
    }),
  audio: (client, [args], signal) =>
    client.observability.audio({
      ...defined({
        action: args?.action,
        probeAction: args?.probeAction,
        // SDK omits durationMs from positionals when undefined, which shifts `bucketMs` into durationMs.
        durationMs: args?.durationMs ?? (args?.bucketMs !== undefined ? 10_000 : undefined),
        bucketMs: args?.bucketMs,
      }),
      signal,
    }),
  trace: (client, [args], signal) =>
    client.recording.trace({
      action: args.action,
      ...defined({ path: args.path }),
      signal,
    }),
  alert: (client, [args], signal) =>
    client.command.alert({
      ...defined({ action: args.action, timeoutMs: args.timeoutMs }),
      signal,
    }),
  // The SDK sends positionals from `app` only, so a lone URL goes as the app (a deep link).
  deepLink: (client, [args], signal) =>
    client.apps.open(
      args.app === undefined
        ? { app: args.url, snapshot: false, signal }
        : { app: args.app, url: args.url, snapshot: false, signal },
    ),
  push: (client, [args], signal) =>
    client.apps.push({
      app: args.app,
      payload: args.payload as Parameters<AgentDeviceClient["apps"]["push"]>[0]["payload"],
      signal,
    }),
  triggerEvent: (client, [args], signal) =>
    client.apps.triggerEvent({
      event: args.event,
      ...defined({
        payload: args.payload as Parameters<
          AgentDeviceClient["apps"]["triggerEvent"]
        >[0]["payload"],
      }),
      signal,
    }),
  settings: (client, [args], signal) =>
    client.settings.update({
      setting: args.setting,
      ...defined({
        state: args.state,
        app: args.app,
        latitude: args.latitude,
        longitude: args.longitude,
      }),
      signal,
    } as Parameters<AgentDeviceClient["settings"]["update"]>[0]),
  permission: (client, [args], signal) =>
    client.settings.update({
      setting: "permission",
      state: args.state,
      permission: args.permission,
      ...defined({ mode: args.mode, app: args.app }),
      signal,
    } as Parameters<AgentDeviceClient["settings"]["update"]>[0]),
  keyboard: (client, [args], signal) =>
    client.command.keyboard({
      ...defined({ action: args?.action }),
      signal,
    }),
  scroll: (client, [args], signal) =>
    client.interactions.scroll({
      direction: args.direction,
      ...defined({
        amount: args.amount,
        pixels: args.pixels,
        durationMs: args.durationMs,
        until: args.until,
        maxPasses: args.maxPasses,
      }),
      ...settleOf(args),
      signal,
    }),
  swipe: (client, [args], signal) =>
    client.interactions.swipe({
      from: { x: args.from.x, y: args.from.y },
      to: { x: args.to.x, y: args.to.y },
      ...defined({ count: args.count, pauseMs: args.pauseMs, pattern: args.pattern }),
      ...settleOf(args),
      signal,
    }),
  pinch: (client, [args], signal) =>
    client.interactions.pinch({
      scale: args.scale,
      ...defined({ x: args.x, y: args.y }),
      ...settleOf(args),
      signal,
    }),
  longPress: (client, [args], signal) =>
    client.interactions.longPress({
      ...("selector" in args ? { selector: args.selector } : { x: args.x, y: args.y }),
      ...defined({ durationMs: args.durationMs }),
      ...settleOf(args),
      signal,
    }),
  record: (client, [args], signal) =>
    client.recording.record({
      action: args.action,
      ...defined({
        path: args.path,
        fps: args.fps,
        quality: args.quality,
        hideTouches: args.hideTouches,
        recordingScope: args.recordingScope,
      }),
      signal,
    }),
  back: (client, _args, signal) => client.command.back({ signal }),
  home: (client, _args, signal) => client.command.home({ signal }),
  rotate: (client, [args], signal) =>
    client.command.orientation({ orientation: args.orientation, signal }),
  uninstall: (client, [args], signal) => client.apps.uninstall({ app: args.app, signal }),
  closeApp: (client, [args], signal) => client.apps.close({ app: args.app, signal }),
  debugSymbols: (client, [args]) =>
    client.debug.symbols({
      artifact: args.artifact,
      ...defined({ dsym: args.dsym, searchPath: args.searchPath, out: args.out }),
    }),
  metroReload: (client, [args]) =>
    client.metro.reload(
      defined({
        metroHost: args?.metroHost,
        metroPort: args?.metroPort,
        bundleUrl: args?.bundleUrl,
        timeoutMs: args?.timeoutMs,
      }),
    ),
};

/**
 * The `device.*` runs (spec-ui §1.7, §3.4). Locator and `expect` runs drive the screen through
 * `DeviceDriver` and the engine; writes that bypass the engine hold the device's lane.
 */
export const makeRuns = Effect.gen(function* () {
  const engine = yield* LocatorEngine.LocatorEngine;
  const pins = yield* UiRootPins.UiRootPins;
  const lanes = yield* CodeModeLanes;
  const devices = yield* DeviceService;
  const clients = yield* AgentDeviceClients;
  const drivers = yield* DeviceDriver;
  const threads = yield* ThreadManagementService;
  const execs = yield* HubExecControl;

  const pick = Effect.fn("deviceRuns.pick")(function* (ctx: ExecContext, on: On | undefined) {
    const hostId = on?.hostId === undefined ? undefined : DeviceHostId.make(on.hostId);
    if (on?.deviceId !== undefined) {
      const found = yield* devices
        .locateSession({ threadId: ctx.threadId, deviceId: DeviceId.make(on.deviceId), hostId })
        .pipe(
          Effect.catchTags({
            DeviceHostAmbiguousError: () =>
              Effect.fail(
                oniError("invalid_arguments", `Device ${on.deviceId} is on more than one host.`, {
                  reason: "bad_locator",
                  hint: "pass hostId",
                }),
              ),
            DeviceOnOtherHostError: (error) => Effect.fail(deviceFailure(error)),
          }),
        );
      if (Option.isNone(found)) return yield* notOpen(on);
      return found.value;
    }
    const open = (yield* devices.sessionsForThread(ctx.threadId)).filter(
      (session) => hostId === undefined || session.hostId === hostId,
    );
    const [only, ...others] = open;
    if (only === undefined) return yield* notOpen(on);
    if (others.length > 0)
      return yield* oniError(
        "invalid_arguments",
        `${open.length} devices are open in this thread.`,
        {
          reason: "bad_locator",
          hint: "pass deviceId",
        },
      );
    return only;
  });

  const targetOf = (ctx: ExecContext, session: DeviceSession): AgentDeviceTarget => ({
    threadId: ctx.threadId,
    hostId: session.hostId,
    deviceId: session.deviceId,
    cwd: ctx.cwd,
  });

  const onDevice = <A>(
    ctx: ExecContext,
    session: DeviceSession,
    body: Effect.Effect<A, OniError>,
  ) => lanes.withLane(ctx, `device:${session.hostId}:${session.deviceId}`, body);

  const clientCall = <A>(
    ctx: ExecContext,
    session: DeviceSession,
    access: "read" | "write",
    run: (client: AgentDeviceClient, signal: AbortSignal) => Promise<A>,
  ) =>
    devices
      .touchLease({ hostId: session.hostId, deviceId: session.deviceId })
      .pipe(
        Effect.andThen(clients.call(targetOf(ctx, session), access, run)),
        Effect.catchTags({ AgentDeviceCallError: (error) => Effect.fail(callError(error)) }),
      );

  const resolveRoot =
    (ctx: ExecContext): UiRootPins.ResolveRoot =>
    (root) =>
      root.kind === "screen"
        ? pick(ctx, {
            ...(root.deviceId === undefined ? {} : { deviceId: root.deviceId }),
            ...(root.hostId === undefined ? {} : { hostId: root.hostId }),
          }).pipe(
            Effect.map((session) => ({
              kind: "screen" as const,
              threadId: ctx.threadId,
              hostId: session.hostId,
              deviceId: session.deviceId,
            })),
          )
        : Effect.fail(
            oniError("invalid_arguments", "A device op needs a screen.", { reason: "bad_locator" }),
          );

  const screenOf = (ctx: ExecContext, root: ScriptRootRef) =>
    pins.resolve(ctx, root, resolveRoot(ctx)).pipe(
      Effect.flatMap((resolved) =>
        resolved.kind === "screen"
          ? Effect.succeed(resolved satisfies ScreenRoot)
          : Effect.fail(
              oniError("invalid_arguments", "A device op needs a screen.", {
                reason: "bad_locator",
              }),
            ),
      ),
    );

  /** The resolved locator and the exec's cached driver for its screen. */
  const located = Effect.fn("deviceRuns.located")(function* (
    ctx: ExecContext,
    expr: ScriptLocatorExpr,
  ) {
    const resolved = yield* UiRootPins.resolveLocator(ctx, expr, resolveRoot(ctx)).pipe(
      Effect.provideService(UiRootPins.UiRootPins, pins),
    );
    const root = yield* screenOf(ctx, expr.root);
    return { expr: resolved, driver: drivers.forScreen(ctx, root) };
  });

  const actionRuns = Object.fromEntries(
    keysOf(LOCATOR_ACTION_INPUTS).map((verb) => [
      `device.locator.${verb}`,
      (ctx: ExecContext, args: unknown) =>
        Effect.gen(function* () {
          const input = args as Input<(typeof LOCATOR_ACTION_INPUTS)[typeof verb]>;
          const { expr, driver } = yield* located(ctx, input.expr);
          yield* engine.act(driver, expr, verb, input.args, actionWaitOf(input.args));
          return null;
        }),
    ]),
  ) satisfies OpRuns;

  const readRuns = Object.fromEntries(
    keysOf(LOCATOR_READ_INPUTS).map((verb) => [
      `device.locator.${verb}`,
      (ctx: ExecContext, args: unknown) =>
        Effect.gen(function* () {
          const input = args as Input<(typeof LOCATOR_READ_INPUTS)[typeof verb]>;
          const { expr, driver } = yield* located(ctx, input.expr);
          return verb === "screenshot"
            ? yield* engine.screenshot(driver, expr)
            : yield* engine.read(driver, expr, verb);
        }),
    ]),
  ) satisfies OpRuns;

  const expectRuns = Object.fromEntries(
    keysOf(EXPECT_INPUTS).map((matcher) => [
      `device.expect.${matcher}`,
      (ctx: ExecContext, args: unknown) =>
        Effect.gen(function* () {
          const input = args as Input<(typeof EXPECT_INPUTS)[typeof matcher]>;
          const { expr, driver } = yield* located(ctx, input.expr);
          const { predicate, options } = predicateOf(matcher, input.args);
          yield* engine.expect(driver, expr, predicate, {
            ...waitOf(options),
            not: input.not,
          });
          return null;
        }),
    ]),
  ) satisfies OpRuns;

  const deviceList = devices.list.pipe(
    Effect.mapError((error) => deviceFailure(error)),
    Effect.filterOrFail((state) => state.hostStatus !== "disabled", deviceSupportOff),
  );

  const rootRuns = {
    "device.list": (ctx) =>
      deviceList.pipe(
        Effect.map((state) => ({
          hostStatuses: state.hostStatuses,
          hosts: state.hosts,
          devices: state.devices,
          open: state.sessions
            .filter((session) => session.threadId === ctx.threadId)
            .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId })),
        })),
      ),
    "device.open": Effect.fn("deviceRuns.open")(function* (ctx: ExecContext, args: unknown) {
      const options = (args as Input<typeof DEVICE_INPUTS.open>).args[0] ?? {};
      const farmFields: DeviceHost.FarmLeaseOptions = defined({
        model: options.model,
        os: options.os,
        minOs: options.minOs,
        kind: options.kind,
        driver: options.driver,
        wait: options.wait,
        minutes: options.minutes,
        baseline: options.baseline,
        ephemeral: options.ephemeral,
        sticky: options.sticky,
        excludeDevices: options.excludeDevices,
        runId: options.runId,
        label: options.label,
      });
      const farm = Object.keys(farmFields).length > 0 ? farmFields : undefined;

      const current = yield* devices.state;
      if (current.hostStatus === "disabled") return yield* deviceSupportOff();

      let openHostId: DeviceHostId;
      let openPlatform: DevicePlatform;
      let target: DeviceSummary | undefined;

      const explicitHostId =
        options.hostId === undefined
          ? undefined
          : yield* resolveHostId(current.hosts, options.hostId).pipe(
              Effect.mapError((error) => deviceFailure(error)),
            );

      if (explicitHostId !== undefined) {
        const hostSummary = current.hosts.find((host) => host.id === explicitHostId);
        if (hostSummary?.kind === "farm" && options.deviceId === undefined && farm !== undefined) {
          const platform = options.platform ?? singleAvailablePlatform(hostSummary);
          if (platform === undefined) {
            return yield* oniError(
              "invalid_arguments",
              'Pass platform ("ios" or "android") when leasing from a Device Farm without a deviceId.',
              {
                reason: "missing_platform",
                hint: 'e.g. device.open({ platform: "ios", wait: 60 })',
              },
            );
          }
          openHostId = hostSummary.id;
          openPlatform = platform;
        } else {
          const state = yield* devices.listHost(explicitHostId).pipe(
            Effect.mapError((error) => deviceFailure(error, { hostId: explicitHostId })),
            Effect.filterOrFail((listed) => listed.hostStatus !== "disabled", deviceSupportOff),
          );
          target = yield* pickDevice(state, {
            ...(options.deviceId === undefined
              ? {}
              : { deviceId: DeviceId.make(options.deviceId) }),
            ...(options.platform === undefined ? {} : { platform: options.platform }),
            hostId: explicitHostId,
          }).pipe(
            Effect.mapError((error) => deviceFailure(error, { hostId: explicitHostId })),
            Effect.provideService(DeviceService, devices),
          );
          openHostId = target.hostId;
          openPlatform = target.platform;
        }
      } else if (options.deviceId === undefined && farm !== undefined) {
        const farmHosts = current.hosts.filter((host) => host.kind === "farm");
        if (farmHosts.length === 0) {
          return yield* oniError("unavailable", "No Device Farm host is configured.", {
            reason: "host_unavailable",
            hint: "Configure a Device Farm host in Settings → Devices or omit farm lease options.",
          });
        }
        if (farmHosts.length > 1) {
          return yield* oniError(
            "invalid_arguments",
            "Multiple Device Farm hosts are configured; pass hostId.",
            {
              reason: "ambiguous_host",
              hint: "Call device.list() and pass hostId for the Device Farm host you want.",
            },
          );
        }
        const farmHost = farmHosts[0]!;
        const platform = options.platform ?? singleAvailablePlatform(farmHost);
        if (platform === undefined) {
          return yield* oniError(
            "invalid_arguments",
            'Pass platform ("ios" or "android") when leasing from a Device Farm without a deviceId.',
            { reason: "missing_platform", hint: 'e.g. device.open({ platform: "ios", wait: 60 })' },
          );
        }
        openHostId = farmHost.id;
        openPlatform = platform;
      } else {
        const state = yield* deviceList;
        target = yield* pickDevice(state, {
          ...(options.deviceId === undefined ? {} : { deviceId: DeviceId.make(options.deviceId) }),
          ...(options.platform === undefined ? {} : { platform: options.platform }),
        }).pipe(
          Effect.mapError((error) => deviceFailure(error)),
          Effect.provideService(DeviceService, devices),
        );
        openHostId = target.hostId;
        openPlatform = target.platform;
      }

      // Consent and agent connectivity come before booting or registering a session.
      const ready = yield* devices
        .agentReadinessIfSupported(openHostId)
        .pipe(Effect.mapError((error) => deviceFailure(error, { hostId: openHostId })));
      if (ready === null)
        return yield* oniError(
          "unavailable",
          "Agent device access needs device support, agent access and a simulator platform on this host.",
          { reason: "device_unreachable" },
        );
      // Fail before leasing when a Device Farm device's agent does not expose agent-device.
      if (target?.farm?.agentDevice === false)
        return yield* oniError(
          "unavailable",
          "Agent automation (agent-device) is not enabled on this device's farm agent. Pick another device or open it in the Device panel to view it directly.",
          { reason: "device_unreachable" },
        );
      const freshlyLeasedFarm =
        target === undefined ? true : target.farm !== undefined && !target.booted;
      const session = yield* devices
        .open(
          {
            threadId: ctx.threadId,
            hostId: openHostId,
            ...(target === undefined ? {} : { deviceId: target.id }),
            platform: openPlatform,
            ...(farm === undefined ? {} : { farm }),
          },
          {
            workspaceRoot: ctx.cwd,
            threadId: ctx.threadId,
            ...(farm === undefined ? {} : { farm }),
          },
        )
        .pipe(
          Effect.mapError((error) =>
            deviceFailure(error, {
              hostId: openHostId,
              ...(target === undefined ? {} : { deviceId: target.id }),
            }),
          ),
        );
      // As the direct device_open does: free idle threads' claims, and name the busy ones.
      const holders = yield* settleClaims({
        threadId: ctx.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      }).pipe(
        Effect.provideService(DeviceService, devices),
        Effect.provideService(ThreadManagementService, threads),
        Effect.provideService(HubExecControl, execs),
      );
      yield* onDevice(ctx, session, clients.binding(targetOf(ctx, session))).pipe(
        Effect.tapError(() =>
          freshlyLeasedFarm
            ? devices
                .close({
                  threadId: ctx.threadId,
                  hostId: session.hostId,
                  deviceId: session.deviceId,
                  release: true,
                })
                .pipe(Effect.ignore)
            : Effect.void,
        ),
      );
      const after = yield* devices.state;
      return {
        device:
          after.devices.find(
            (device) => device.hostId === session.hostId && device.id === session.deviceId,
          ) ?? fallbackDevice(session, target),
        holders,
        ...(session.lease === undefined ? {} : { lease: session.lease }),
      };
    }),
    "device.launch": Effect.fn("deviceRuns.launch")(function* (ctx: ExecContext, args: unknown) {
      const [appId, options] = (args as Input<typeof DEVICE_INPUTS.launch>).args;
      const on: On | undefined =
        options === undefined
          ? undefined
          : defined({ deviceId: options.deviceId, hostId: options.hostId });
      const session = yield* pick(ctx, on);
      yield* onDevice(
        ctx,
        session,
        clientCall(ctx, session, "write", (client, signal) =>
          client.apps.open({
            app: appId,
            snapshot: false,
            ...defined({ relaunch: options?.relaunch, url: options?.url }),
            ...(options?.metroPort === undefined
              ? {}
              : { runtime: { metroPort: options.metroPort } }),
            signal,
          }),
        ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
        ),
      );
      return null;
    }),
    "device.close": Effect.fn("deviceRuns.close")(function* (ctx: ExecContext, args: unknown) {
      const { release, shutdown, ...on } =
        (args as Input<typeof DEVICE_INPUTS.close>).args[0] ?? {};
      const session = yield* pick(ctx, on);
      yield* onDevice(
        ctx,
        session,
        devices
          .close({
            threadId: ctx.threadId,
            hostId: session.hostId,
            deviceId: session.deviceId,
            ...(release === undefined ? {} : { release }),
            ...(shutdown === undefined ? {} : { shutdown }),
          })
          .pipe(
            Effect.mapError((error) =>
              deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
            ),
          ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
        ),
      );
      yield* clients.invalidate({
        threadId: ctx.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      });
      return null;
    }),
    "device.set": Effect.fn("deviceRuns.set")(function* (ctx: ExecContext, args: unknown) {
      const [action, on] = (args as Input<typeof DEVICE_INPUTS.set>).args;
      const session = yield* pick(ctx, on);
      const input = yield* decodeAction({
        ...action,
        hostId: session.hostId,
        deviceId: session.deviceId,
      }).pipe(
        Effect.mapError((error) =>
          oniError("invalid_arguments", error.message, {
            reason: "decode_failed",
            tool: "device.set",
          }),
        ),
      );
      return yield* onDevice(
        ctx,
        session,
        devices
          .action(input)
          .pipe(
            Effect.mapError((error) =>
              deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
            ),
          ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
        ),
      );
    }),
    "device.detail": Effect.fn("deviceRuns.detail")(function* (ctx: ExecContext, args: unknown) {
      const [on] = (args as Input<typeof DEVICE_INPUTS.detail>).args;
      const session = yield* pick(ctx, on);
      return yield* devices
        .detail({ hostId: session.hostId, deviceId: session.deviceId })
        .pipe(
          Effect.mapError((error) =>
            deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
          ),
        );
    }),
    "device.logs": Effect.fn("deviceRuns.logs")(function* (ctx: ExecContext, args: unknown) {
      const options = (args as Input<typeof DEVICE_INPUTS.logs>).args[0] ?? {};
      const on = defined({ deviceId: options.deviceId, hostId: options.hostId });
      const session = yield* pick(ctx, on);
      const result = yield* devices
        .logs({
          hostId: session.hostId,
          deviceId: session.deviceId,
          ...defined({ lines: options.lines, filter: options.filter }),
        })
        .pipe(
          Effect.mapError((error) =>
            deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
          ),
        );
      return {
        text: result.logs,
        ...(result.truncated ? { truncated: true } : {}),
      };
    }),
    "device.install": Effect.fn("deviceRuns.install")(function* (ctx: ExecContext, args: unknown) {
      const [rawPath, options] = (args as Input<typeof DEVICE_INPUTS.install>).args;
      const on =
        options === undefined
          ? undefined
          : defined({ deviceId: options.deviceId, hostId: options.hostId });
      const session = yield* pick(ctx, on);
      const resolvedPath = yield* codeModeScriptPath(ctx, rawPath);
      const installed = yield* onDevice(
        ctx,
        session,
        devices
          .installApp({
            hostId: session.hostId,
            deviceId: session.deviceId,
            path: resolvedPath,
            ...(options?.appId === undefined ? {} : { appId: options.appId }),
          })
          .pipe(
            Effect.mapError((error) =>
              deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
            ),
          ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
        ),
      );
      return {
        installed: true,
        ...(installed.appId === undefined ? {} : { appId: installed.appId }),
      };
    }),
    "device.iosDiag": Effect.fn("deviceRuns.iosDiag")(function* (ctx: ExecContext, args: unknown) {
      const [op, options] = (args as Input<typeof DEVICE_INPUTS.iosDiag>).args;
      const on =
        options === undefined
          ? undefined
          : defined({ deviceId: options.deviceId, hostId: options.hostId });
      const session = yield* pick(ctx, on);
      const outPath =
        options?.out === undefined ? undefined : yield* codeModeScriptPath(ctx, options.out);
      if ((op.op === "memgraph" || op.op === "container_pull") && outPath === undefined) {
        return yield* oniError(
          "invalid_arguments",
          `iOS '${op.op}' returns raw file/binary data; pass { out: './path' }.`,
          { reason: "missing_out_path" },
        );
      }

      const call = devices
        .iosDiag({
          hostId: session.hostId,
          deviceId: session.deviceId,
          op,
        })
        .pipe(
          Effect.mapError((error) =>
            deviceFailure(error, { hostId: session.hostId, deviceId: session.deviceId }),
          ),
        );

      const mutating = isMutatingIosDiagOp(op);
      const result = mutating
        ? yield* onDevice(ctx, session, call).pipe(
            Effect.ensuring(
              Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
            ),
          )
        : yield* call;

      const sizeBytes = result.bytes.byteLength;
      if (outPath !== undefined) {
        yield* writeCodeModeScriptFile(outPath, result.bytes);
        return {
          op: op.op,
          contentType: result.contentType,
          sizeBytes,
          outPath,
        };
      }

      const lowerType = result.contentType.toLowerCase();
      if (lowerType.includes("ndjson")) {
        const text = new TextDecoder("utf-8").decode(result.bytes);
        const records: Array<unknown> = [];
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line === "") continue;
          const parsed = yield* decodeJsonText(line).pipe(Effect.orElseSucceed(() => line));
          records.push(parsed);
        }
        return { op: op.op, contentType: result.contentType, sizeBytes, data: records };
      }
      if (lowerType.includes("json")) {
        const text = new TextDecoder("utf-8").decode(result.bytes);
        const parsed = yield* Effect.option(decodeJsonText(text));
        if (Option.isSome(parsed)) {
          return {
            op: op.op,
            contentType: result.contentType,
            sizeBytes,
            data: parsed.value,
          };
        }
        return { op: op.op, contentType: result.contentType, sizeBytes, text };
      }
      if (sizeBytes > 512 * 1024 || result.bytes.includes(0)) {
        return yield* oniError(
          "result_too_large",
          `iOS diagnostic '${op.op}' returned ${sizeBytes} bytes of binary/large data; pass { out: './path' } to save it to disk.`,
          { reason: "missing_out_path" },
        );
      }
      return {
        op: op.op,
        contentType: result.contentType,
        sizeBytes,
        text: new TextDecoder("utf-8").decode(result.bytes),
      };
    }),
    "device.screen.screenshot": Effect.fn("deviceRuns.screenshot")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const root = yield* screenOf(ctx, (args as Input<typeof DEVICE_INPUTS.screenshot>).root);
      return yield* drivers
        .forScreen(ctx, root)
        .screenshot({ root })
        .pipe(
          Effect.catchTags({
            Refusal: (refusal) =>
              Effect.fail(
                oniError("conflict", `The device refused the screenshot (${refusal.code}).`, {
                  reason: refusal.code,
                }),
              ),
          }),
        );
    }),
    "device.screen.snapshot": Effect.fn("deviceRuns.snapshot")(function* (
      ctx: ExecContext,
      args: unknown,
    ) {
      const input = args as Input<typeof DEVICE_INPUTS.snapshot>;
      const root = yield* screenOf(ctx, input.root);
      return yield* drivers.snapshotScreen(ctx, root, input.args[0]);
    }),
  } satisfies OpRuns;

  const isAbsolutePath = (raw: string) => raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw);

  // Resolve client-local output paths against the script's checkout (`ctx.cwd`) rather than the
  // SDK client's `binding.installDirectory`, while leaving template names and absolute remote
  // tracePath values intact.
  const resolveCommandArgs = Effect.fn("deviceRuns.resolveCommandArgs")(function* <
    K extends CommandName,
  >(ctx: ExecContext, name: K, list: CommandArgs<K>): Effect.fn.Return<CommandArgs<K>> {
    if (name === "perf") {
      const [args, on] = list as CommandArgs<"perf">;
      const out = args.out === undefined ? undefined : yield* codeModeScriptPath(ctx, args.out);
      const tracePath =
        args.tracePath === undefined
          ? undefined
          : isAbsolutePath(args.tracePath)
            ? args.tracePath
            : yield* codeModeScriptPath(ctx, args.tracePath);
      if (out === args.out && tracePath === args.tracePath) return list;
      return [{ ...args, ...defined({ out, tracePath }) }, on] as unknown as CommandArgs<K>;
    }
    if (name === "trace") {
      const [args, on] = list as CommandArgs<"trace">;
      if (args.path === undefined) return list;
      const resolved = yield* codeModeScriptPath(ctx, args.path);
      return [{ ...args, path: resolved }, on] as unknown as CommandArgs<K>;
    }
    if (name === "record") {
      const [args, on] = list as CommandArgs<"record">;
      if (args.path === undefined) return list;
      const resolved = yield* codeModeScriptPath(ctx, args.path);
      return [{ ...args, path: resolved }, on] as unknown as CommandArgs<K>;
    }
    if (name === "debugSymbols") {
      const [args, on] = list as CommandArgs<"debugSymbols">;
      const artifact = yield* codeModeScriptPath(ctx, args.artifact);
      const dsym = args.dsym === undefined ? undefined : yield* codeModeScriptPath(ctx, args.dsym);
      const searchPath =
        args.searchPath === undefined ? undefined : yield* codeModeScriptPath(ctx, args.searchPath);
      const out = args.out === undefined ? undefined : yield* codeModeScriptPath(ctx, args.out);
      return [{ artifact, ...defined({ dsym, searchPath, out }) }, on] as unknown as CommandArgs<K>;
    }
    return list;
  });

  const commandRuns = Object.fromEntries(
    keysOf(DEVICE_COMMANDS).map((name) => [
      `device.command.${name}`,
      (ctx: ExecContext, args: unknown) =>
        Effect.gen(function* () {
          const rawList = (args as { readonly args: CommandArgs<typeof name> }).args;
          const takesArgs = DEVICE_COMMANDS[name].input.fields.args.elements.length > 1;
          const on = (takesArgs ? rawList[1] : rawList[0]) as On | undefined;
          const session = yield* pick(ctx, on);
          const list = yield* resolveCommandArgs(ctx, name, rawList);
          const access = DEVICE_COMMANDS[name].access;
          const call = COMMAND_CALLS[name] as (
            client: AgentDeviceClient,
            args: CommandArgs<typeof name>,
            signal: AbortSignal,
          ) => Promise<unknown>;
          const run = clientCall(ctx, session, access, (client, signal) =>
            call(client, list, signal),
          );
          if (access === "write") {
            return yield* onDevice(ctx, session, run).pipe(
              Effect.ensuring(
                Effect.sync(() => drivers.invalidateScreen(ctx, session.hostId, session.deviceId)),
              ),
            );
          }
          return yield* run;
        }),
    ]),
  ) satisfies OpRuns;

  return {
    ...actionRuns,
    ...readRuns,
    ...expectRuns,
    ...rootRuns,
    ...commandRuns,
  } satisfies OpRuns;
});
