import {
  DeviceActionInput,
  DeviceHostId,
  DeviceId,
  type DeviceSession,
  type OniError,
  oniError,
} from "@onicode/contracts";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import type { ScriptLocatorExpr, ScriptRootRef } from "@onicode/locator-engine/expression";
import type { AgentDeviceClient } from "agent-device";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DeviceService } from "../../device/DeviceService.ts";
import { pickDevice, resolveHostId, settleClaims } from "../../mcp/toolkits/device/handlers.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { HubExecControl } from "../HubExecControl.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { AgentDeviceClients, type AgentDeviceTarget } from "./AgentDeviceClients.ts";
import { callError, DeviceDriver, type ScreenRoot } from "./DeviceDriver.ts";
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

/** A `DeviceService` or device-tool failure: each carries a sentence for the script. */
const deviceFailure = (error: { readonly message: string; readonly reason?: unknown }) =>
  oniError("unavailable", typeof error.reason === "string" ? error.reason : error.message);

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
  clipboardRead: (client, _args, signal) => client.command.clipboard({ action: "read", signal }),
  logs: (client, [args], signal) => client.observability.logs({ action: args.action, signal }),
  clipboardWrite: (client, [args], signal) =>
    client.command.clipboard({ action: "write", text: args.text, signal }),
  logsControl: (client, [args], signal) =>
    client.observability.logs({
      action: args.action,
      ...defined({ message: args.message }),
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
      args.app === undefined ? { app: args.url, signal } : { app: args.app, url: args.url, signal },
    ),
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
      ...defined({ path: args.path, fps: args.fps, hideTouches: args.hideTouches }),
      signal,
    }),
  back: (client, _args, signal) => client.command.back({ signal }),
  home: (client, _args, signal) => client.command.home({ signal }),
  rotate: (client, [args], signal) =>
    client.command.orientation({ orientation: args.orientation, signal }),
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
    clients
      .call(targetOf(ctx, session), access, run)
      .pipe(Effect.catchTags({ AgentDeviceCallError: (error) => Effect.fail(callError(error)) }));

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

  /** The resolved locator and the exec's driver for its screen. */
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
    Effect.mapError(deviceFailure),
    Effect.filterOrFail(
      (state) => state.hostStatus !== "disabled",
      () =>
        oniError("unavailable", "Device support is off.", {
          reason: "device_unreachable",
          hint: "turn device support on in the Device panel",
        }),
    ),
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
      const state = yield* deviceList;
      const hostId = yield* resolveHostId(state.hosts, options.hostId).pipe(
        Effect.mapError(deviceFailure),
      );
      const target = yield* pickDevice(state, {
        ...(options.deviceId === undefined ? {} : { deviceId: DeviceId.make(options.deviceId) }),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
        hostId,
      }).pipe(Effect.mapError(deviceFailure), Effect.provideService(DeviceService, devices));
      // Consent and agent connectivity come before booting or registering a session.
      const ready = yield* devices
        .agentReadinessIfSupported(target.hostId)
        .pipe(Effect.mapError(deviceFailure));
      if (ready === null)
        return yield* oniError(
          "unavailable",
          "Agent device access needs device support, agent access and a simulator platform on this host.",
          { reason: "device_unreachable" },
        );
      // Fail before leasing when a Device Farm device's agent does not expose agent-device.
      if (target.farm?.agentDevice === false)
        return yield* oniError(
          "unavailable",
          "Agent automation (agent-device) is not enabled on this device's farm agent. Pick another device or open it in the Device panel to view it directly.",
          { reason: "device_unreachable" },
        );
      const freshlyLeasedFarm = target.farm !== undefined && !target.booted;
      const session = yield* devices
        .open(
          {
            threadId: ctx.threadId,
            hostId: target.hostId,
            deviceId: target.id,
            platform: target.platform,
          },
          { workspaceRoot: ctx.cwd },
        )
        .pipe(Effect.mapError(deviceFailure));
      // As the direct device_open does: free idle threads' claims, and name the busy ones.
      const holders = yield* settleClaims({
        threadId: ctx.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      }).pipe(
        Effect.provideService(DeviceService, devices),
        Effect.provideService(ThreadManagementService, threads),
        Effect.provideService(HubExecControl, execs),
        Effect.mapError(deviceFailure),
      );
      yield* onDevice(ctx, session, clients.binding(targetOf(ctx, session))).pipe(
        Effect.tapError(() =>
          freshlyLeasedFarm
            ? devices
                .close({
                  threadId: ctx.threadId,
                  hostId: session.hostId,
                  deviceId: session.deviceId,
                  shutdown: true,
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
          ) ?? target,
        holders,
      };
    }),
    "device.launch": Effect.fn("deviceRuns.launch")(function* (ctx: ExecContext, args: unknown) {
      const [appId, on] = (args as Input<typeof DEVICE_INPUTS.launch>).args;
      const session = yield* pick(ctx, on);
      yield* onDevice(
        ctx,
        session,
        clientCall(ctx, session, "write", (client, signal) =>
          client.apps.open({ app: appId, signal }),
        ),
      );
      return null;
    }),
    "device.close": Effect.fn("deviceRuns.close")(function* (ctx: ExecContext, args: unknown) {
      const { shutdown, ...on } = (args as Input<typeof DEVICE_INPUTS.close>).args[0] ?? {};
      const session = yield* pick(ctx, on);
      yield* onDevice(
        ctx,
        session,
        devices
          .close({
            threadId: ctx.threadId,
            hostId: session.hostId,
            deviceId: session.deviceId,
            ...(shutdown === undefined ? {} : { shutdown }),
          })
          .pipe(Effect.mapError(deviceFailure)),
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
        devices.action(input).pipe(Effect.mapError(deviceFailure)),
      );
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
  } satisfies OpRuns;

  const commandRuns = Object.fromEntries(
    keysOf(DEVICE_COMMANDS).map((name) => [
      `device.command.${name}`,
      (ctx: ExecContext, args: unknown) =>
        Effect.gen(function* () {
          const list = (args as { readonly args: CommandArgs<typeof name> }).args;
          const takesArgs = DEVICE_COMMANDS[name].input.fields.args.elements.length > 1;
          const on = (takesArgs ? list[1] : list[0]) as On | undefined;
          const session = yield* pick(ctx, on);
          const access = DEVICE_COMMANDS[name].access;
          const call = COMMAND_CALLS[name] as (
            client: AgentDeviceClient,
            args: CommandArgs<typeof name>,
            signal: AbortSignal,
          ) => Promise<unknown>;
          const run = clientCall(ctx, session, access, (client, signal) =>
            call(client, list, signal),
          );
          return yield* access === "write" ? onDevice(ctx, session, run) : run;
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
