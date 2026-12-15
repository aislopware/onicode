import {
  type DeviceError,
  type DeviceHostId,
  type DeviceId,
  type DeviceToolUnavailableError,
  type ExecId,
  oniError,
  type OniError,
  ThreadId,
} from "@onicode/contracts";
import type { UiAction, UiDriver } from "@onicode/locator-engine/driver";
import {
  type Box,
  type LocatorExpr,
  NotToggled,
  Refusal,
  type RefusalCode,
  type RootRef,
  type UiNode,
} from "@onicode/locator-engine/expression";
import { evaluate, validateExpr } from "@onicode/locator-engine/match";
import { projectDevice, type DeviceSize } from "@onicode/locator-engine/roles/device";
import { locateInTree, makeTreeView, type TreeView } from "@onicode/locator-engine/tree";
import type { CaptureSnapshotResult } from "agent-device";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { DeviceService, type DeviceOnOtherHostError } from "../../device/DeviceService.ts";
import {
  classifyFarmLeaseFailure,
  type FarmLeaseFailureInfo,
} from "../../device/FarmDeviceHost.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import * as HubExecControl from "../HubExecControl.ts";
import {
  type AgentDeviceCallError,
  AgentDeviceClients,
  type AgentDeviceTarget,
} from "./AgentDeviceClients.ts";
import { AgentDeviceSdk } from "./AgentDeviceSdk.ts";

export type ScreenRoot = Extract<RootRef, { readonly kind: "screen" }>;

export interface DeviceScreenSnapshotNode {
  readonly ref?: string;
  readonly role?: string;
  readonly label?: string;
  readonly text?: string;
  readonly value?: string;
  readonly testId?: string;
  readonly enabled?: boolean;
  readonly box?: Box;
}

export interface DeviceScreenSnapshot {
  readonly viewport?: DeviceSize;
  readonly truncated: boolean;
  readonly nodes: ReadonlyArray<DeviceScreenSnapshotNode>;
}

export class DeviceDriver extends Context.Service<
  DeviceDriver,
  {
    /** The exec's `UiDriver` for one device screen; caches the last snapshot per exec and screen. */
    readonly forScreen: (ctx: ExecContext, root: ScreenRoot) => UiDriver;
    /** Drops cached snapshots for one screen in this exec after an out-of-band write. */
    readonly invalidateScreen: (ctx: ExecContext, hostId: DeviceHostId, deviceId: DeviceId) => void;
    /** Captures the normalized accessibility tree for one device screen. */
    readonly snapshotScreen: (
      ctx: ExecContext,
      root: ScreenRoot,
      options?: { readonly interactiveOnly?: boolean },
    ) => Effect.Effect<DeviceScreenSnapshot, OniError>;
  }
>()("onicode/codeMode/ui/DeviceDriver") {}

const SCROLL_PASSES = 12;
/** Back-to-back polling: the next capture starts once the last one's duration has passed. */
const MIN_POLL_SPACING_MS = 1;
const MAX_CACHED_EXECS = 128;
const DIAGNOSTICS_LABELS_LIMIT = 15;
const DIAGNOSTICS_LABEL_MAX_CHARS = 80;

const RPC_PROTOCOL_MISMATCH_RE = /remote daemon rpc protocol is incompatible/i;
const RPC_PROTOCOL_MISMATCH_HINT =
  "Local and host agent-device versions are incompatible. Align agent-device versions on this machine and the device host (Settings → Devices → Update tools, or update agent-device on the farm agent).";

const REFUSALS: Readonly<Record<string, RefusalCode>> = {
  target_covered: "COVERED",
  target_not_hittable: "COVERED",
  tap_keyboard_occludes_target: "COVERED",
  target_still_moving: "MOVING",
  target_disabled: "DISABLED",
  ref_frame_expired: "NODE_STALE",
  ref_generation_mismatch: "NODE_STALE",
  ref_not_issued: "NODE_STALE",
  ref_not_found: "NODE_STALE",
};

interface Snapshot {
  readonly view: TreeView;
  readonly viewport: DeviceSize | undefined;
  readonly truncated: boolean;
  readonly appState: { readonly appName?: string; readonly appBundleId?: string } | undefined;
  /** Folded into `rev`: a rotation, a presented sheet or the keyboard changes it. */
  readonly salt: string;
}

interface ScreenEntry {
  readonly driver: UiDriver;
  readonly invalidate: () => void;
  readonly snapshot: (options?: {
    readonly interactiveOnly?: boolean;
  }) => Effect.Effect<DeviceScreenSnapshot, OniError>;
}

type Step = { readonly command: string; readonly input: Record<string, unknown> };

const withProtocolHint = (message: string, hint: string | undefined): string | undefined => {
  if (!RPC_PROTOCOL_MISMATCH_RE.test(message)) return hint;
  if (hint === undefined) return RPC_PROTOCOL_MISMATCH_HINT;
  return hint.includes("agent-device") ? hint : `${hint} ${RPC_PROTOCOL_MISMATCH_HINT}`;
};

const causeMessageOf = (cause: unknown): string | undefined => {
  if (typeof cause === "string") return cause.trim() || undefined;
  if (cause instanceof Error) return cause.message.trim() || undefined;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message.trim();
  }
  return undefined;
};

const farmFailureReason = (info: FarmLeaseFailureInfo): string => {
  const code = info.code.toUpperCase();
  if (
    code === "NONE_FREE" ||
    code === "POOL_BUSY" ||
    (info.status === 503 && code !== "QUEUE_TIMEOUT")
  )
    return "pool_busy";
  if (code === "QUEUE_TIMEOUT" || code === "TIMEOUT" || info.status === 504) return "timeout";
  if (code === "LIMIT_REACHED" || info.status === 429) return "limit_reached";
  if (code === "NO_MATCHING_DEVICE" || code === "DEVICE_NOT_FOUND") return "device_not_found";
  return code.toLowerCase();
};

export type DeviceFailureInput =
  | DeviceError
  | DeviceToolUnavailableError
  | DeviceOnOtherHostError
  | { readonly _tag?: undefined; readonly message: string; readonly reason?: unknown };

/** Maps `DeviceService` and device-tool failures without discarding messages, diagnostics or hints. */
export const deviceFailure = (
  error: DeviceFailureInput,
  context?: { readonly hostId?: string; readonly deviceId?: string },
): OniError => {
  switch (error._tag) {
    case "DeviceBootError": {
      const farm = classifyFarmLeaseFailure(error);
      const reason = farm !== undefined ? farmFailureReason(farm) : error.reason;
      const defaultHint =
        reason === "pool_busy"
          ? "All matching devices are currently busy. Retry with { wait: 60 } to queue until a device is free."
          : reason === "timeout"
            ? "Retry with a larger wait (e.g. { wait: 60 }) or pick another device."
            : undefined;
      const hint = withProtocolHint(error.message, farm?.hint ?? defaultHint);
      const diagnostics =
        error.diagnostics ?? (farm !== undefined ? farm.message : causeMessageOf(error.cause));
      return oniError("unavailable", error.message, {
        reason,
        ...(hint === undefined ? {} : { hint }),
        data: {
          ...(diagnostics === undefined ? {} : { diagnostics }),
          deviceId: error.deviceId,
          hostId: error.hostId,
          ...(farm === undefined
            ? {}
            : {
                farmCode: farm.code,
                retryable: farm.retryable,
                ...(farm.status === undefined ? {} : { status: farm.status }),
              }),
        },
      });
    }
    case "DeviceOperationError": {
      const farm = classifyFarmLeaseFailure(error.cause);
      const causeMsg = causeMessageOf(error.cause);
      const diagnostics = farm?.message ?? causeMsg;
      const reason = farm !== undefined ? farmFailureReason(farm) : error.reason;
      const fullMessage =
        causeMsg !== undefined && !error.message.includes(causeMsg)
          ? `${error.message} (${causeMsg})`
          : error.message;
      const hint = withProtocolHint(fullMessage, farm?.hint);
      return oniError("unavailable", fullMessage, {
        reason,
        ...(hint === undefined ? {} : { hint }),
        data: {
          operation: error.operation,
          ...(diagnostics === undefined ? {} : { diagnostics }),
          ...(context?.deviceId === undefined ? {} : { deviceId: context.deviceId }),
          ...(context?.hostId === undefined ? {} : { hostId: context.hostId }),
          ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
        },
      });
    }
    case "DeviceActionUnavailableError": {
      const hint =
        error.reason === "unsupported"
          ? error.operation.startsWith("iosDiag:")
            ? "iOS diagnostics require a physical iOS device or vphone on a Device Farm host. For iOS Simulators, use simctl or device.command.perf."
            : "This Device panel action is host-only on this target. Use device.command.* (e.g. device.command.settings, device.command.rotate, or device.command.deepLink) instead."
          : "Re-run device support setup in the Device panel to install the missing helper.";
      return oniError("unavailable", error.message, {
        reason: error.reason,
        hint,
        data: {
          operation: error.operation,
          platform: error.platform,
          ...(context?.deviceId === undefined ? {} : { deviceId: context.deviceId }),
          ...(context?.hostId === undefined ? {} : { hostId: context.hostId }),
        },
      });
    }
    case "DeviceNotFoundError":
      return oniError("not_found", error.message, {
        reason: "device_not_found",
        hint: "Call device.list() to see current device IDs.",
        data: { deviceId: error.deviceId, hostId: error.hostId },
      });
    case "DeviceHostUnavailableError": {
      const farm = classifyFarmLeaseFailure(error.cause);
      const hint = withProtocolHint(error.message, farm?.hint);
      return oniError("unavailable", error.message, {
        reason: farm !== undefined ? farmFailureReason(farm) : "host_unavailable",
        ...(hint === undefined ? {} : { hint }),
        data: {
          hostId: error.hostId,
          ...(context?.deviceId === undefined ? {} : { deviceId: context.deviceId }),
          ...(farm === undefined ? {} : { diagnostics: farm.message }),
        },
      });
    }
    case "DevicePlatformUnavailableError":
      return oniError("unavailable", error.message, {
        reason: "platform_unavailable",
        data: { hostId: error.hostId, platform: error.platform },
      });
    case "DeviceOnOtherHostError":
      return oniError("not_found", error.message, {
        reason: "device_on_other_host",
        hint: "pass hostId",
        data: { deviceId: error.deviceId, hostId: error.host.id },
      });
    default: {
      const hint = withProtocolHint(error.message, undefined);
      const data = {
        ...(context?.deviceId === undefined ? {} : { deviceId: context.deviceId }),
        ...(context?.hostId === undefined ? {} : { hostId: context.hostId }),
      };
      return oniError("unavailable", error.message, {
        ...(hint === undefined ? {} : { hint }),
        ...(Object.keys(data).length > 0 ? { data } : {}),
      });
    }
  }
};

const unsupported = (action: string, hint?: string) =>
  oniError("invalid_arguments", `${action} is not available on a device.`, {
    reason: "unsupported_action",
    ...(hint === undefined ? {} : { hint }),
  });

const appNotLaunched = () =>
  oniError("conflict", "No app is running in this device session.", {
    reason: "app_not_launched",
    hint: "call device.launch(appId) first",
  });

const upstream = (error: AgentDeviceCallError, dispatched?: string) => {
  const hint = withProtocolHint(error.message, error.hint);
  return oniError("upstream_error", error.message, {
    ...(hint === undefined ? {} : { hint }),
    data: {
      driverCode:
        typeof error.details["reason"] === "string" ? error.details["reason"] : error.code,
      ...(dispatched === undefined ? {} : { dispatched }),
    },
  });
};

/** An agent-device failure outside a batch. */
export const callError = (error: AgentDeviceCallError): OniError =>
  error.code === "SESSION_NOT_FOUND"
    ? appNotLaunched()
    : upstream(
        error,
        typeof error.details["dispatched"] === "string" ? error.details["dispatched"] : undefined,
      );

const outsideViewport = (expr: LocatorExpr) =>
  oniError("conflict", `Scrolling did not bring the element into view.`, {
    reason: "NOT_ACTIONABLE",
    data: { why: "outside_viewport", steps: expr.steps.length },
  });

const saltOf = (viewport: DeviceSize | undefined, capture: CaptureSnapshotResult) =>
  JSON.stringify([viewport ?? null, capture.presentedSurface ?? null, capture.keyboard ?? null]);

/** A batch step's `snapshot` data is the capture result itself. */
const capturedBy = (data: Record<string, unknown>) => data as unknown as CaptureSnapshotResult;

const textOf = (args: unknown, key: "text" | "key"): string | undefined => {
  if (typeof args === "string") return args;
  if (Array.isArray(args)) return textOf(args[0], key);
  if (typeof args === "object" && args !== null && key in args) {
    const value = (args as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
};

const scrollOptions = (args: unknown) => {
  const options = Array.isArray(args) ? args[0] : args;
  const record = typeof options === "object" && options !== null ? options : {};
  const direction =
    "direction" in record && typeof record.direction === "string" ? record.direction : "down";
  const passes =
    "maxPasses" in record && typeof record.maxPasses === "number" ? record.maxPasses : undefined;
  return { direction, maxPasses: passes ?? SCROLL_PASSES };
};

const screenKey = (hostId: string, deviceId: string) => `${hostId}\u0000${deviceId}`;

const toScreenSnapshot = (snapshot: Snapshot): DeviceScreenSnapshot => ({
  ...(snapshot.viewport === undefined ? {} : { viewport: snapshot.viewport }),
  truncated: snapshot.truncated,
  nodes: snapshot.view.nodes.map((node, index) => {
    const text = snapshot.view.text(index).normalized;
    return {
      ...(node.h === undefined ? {} : { ref: node.h }),
      ...(node.role === "" ? {} : { role: node.role }),
      ...(node.name === "" ? {} : { label: node.name }),
      ...(text === "" ? {} : { text }),
      ...(node.value === undefined ? {} : { value: node.value }),
      ...(node.testId === undefined ? {} : { testId: node.testId }),
      enabled: !node.disabled,
      ...(node.box === undefined ? {} : { box: node.box }),
    };
  }),
});

const make = Effect.gen(function* () {
  const clients = yield* AgentDeviceClients;
  const sdk = yield* AgentDeviceSdk;
  const devices = yield* DeviceService;
  const media = yield* CodeModeMedia;
  const lanes = yield* CodeModeLanes;
  const hub = yield* Effect.serviceOption(HubExecControl.HubExecControl);

  const screensByExec = new Map<ExecId, Map<string, ScreenEntry>>();

  if (Option.isSome(hub)) {
    yield* hub.value.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event._tag === "ExecEnded") screensByExec.delete(event.execId);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  const createScreen = (ctx: ExecContext, root: ScreenRoot): ScreenEntry => {
    const target: AgentDeviceTarget = {
      threadId: ThreadId.make(root.threadId),
      hostId: root.hostId,
      deviceId: root.deviceId,
      cwd: ctx.cwd,
    };
    const touchLease = devices.touchLease({ hostId: root.hostId, deviceId: root.deviceId });
    // The batch's trailing snapshot, which the engine's next observe uses instead of a capture.
    let pending: Snapshot | undefined;
    let latest: Snapshot | undefined;

    const projectCapture = Effect.fn("DeviceDriver.projectCapture")(function* (
      capture: CaptureSnapshotResult,
    ) {
      const module = yield* sdk.load.pipe(
        Effect.mapError((error) => oniError("unavailable", error.message)),
      );
      const generation = capture.refsGeneration;
      const { nodes, viewport } = projectDevice(capture.nodes, {
        ...(capture.viewport === undefined ? {} : { viewport: capture.viewport }),
        ...(capture.keyboard === undefined ? {} : { keyboard: capture.keyboard }),
        ...(generation === undefined
          ? {}
          : { handle: (ref: string) => module.formatPinnedRef(ref, generation) }),
      });
      const appState =
        capture.appName !== undefined || capture.appBundleId !== undefined
          ? {
              ...(capture.appName === undefined ? {} : { appName: capture.appName }),
              ...(capture.appBundleId === undefined ? {} : { appBundleId: capture.appBundleId }),
            }
          : undefined;
      return {
        view: makeTreeView(nodes),
        viewport,
        truncated: capture.truncated === true,
        appState,
        salt: saltOf(viewport, capture),
      } satisfies Snapshot;
    });

    const toSnapshot = Effect.fn("DeviceDriver.toSnapshot")(function* (
      capture: CaptureSnapshotResult,
    ) {
      const snapshot = yield* projectCapture(capture);
      latest = snapshot;
      return snapshot;
    });

    const capture = touchLease.pipe(
      Effect.andThen(
        clients.call(target, "read", (client, signal) =>
          client.capture.snapshot({ interactiveOnly: false, signal }),
        ),
      ),
      Effect.catchTags({ AgentDeviceCallError: (error) => Effect.fail(callError(error)) }),
      Effect.flatMap(toSnapshot),
    );

    const captureInteractive = Effect.fn("DeviceDriver.captureInteractive")(function* () {
      yield* touchLease;
      const captured = yield* clients
        .call(target, "read", (client, signal) =>
          client.capture.snapshot({ interactiveOnly: true, signal }),
        )
        .pipe(Effect.catchTags({ AgentDeviceCallError: (error) => Effect.fail(callError(error)) }));
      return yield* projectCapture(captured);
    });

    const insideOf = (snapshot: Snapshot | undefined) => (node: UiNode) => {
      const viewport = snapshot?.viewport;
      if (viewport === undefined || node.box === undefined) return true;
      const [x, y, w, h] = node.box;
      const cx = x + w / 2;
      const cy = y + h / 2;
      return cx >= 0 && cy >= 0 && cx <= viewport.width && cy <= viewport.height;
    };

    const locate = (snapshot: Snapshot, expr: LocatorExpr, nearest: boolean) => {
      const found = locateInTree(snapshot.view, expr, {
        surface: "device",
        nearest,
        ...(snapshot.truncated ? { truncated: true } : {}),
      });
      if ("invalid" in found)
        return Effect.fail(oniError("invalid_arguments", found.invalid, { reason: "bad_locator" }));
      // `rev` leaves out `box`; a match scrolling into view must still wake an outside_viewport wait.
      const inside = found.nodes.map((node) => (insideOf(snapshot)(node) ? "1" : "0")).join("");
      return Effect.succeed({ ...found, rev: `${found.rev}:${snapshot.salt}:${inside}` });
    };

    const observe: UiDriver["observe"] = Effect.fn("DeviceDriver.observe")(
      function* (expr, options) {
        const deadline = (yield* Clock.currentTimeMillis) + options.waitMs;
        for (;;) {
          const started = yield* Clock.currentTimeMillis;
          const cached = pending;
          pending = undefined;
          const snapshot = cached ?? (yield* capture);
          const observation = yield* locate(snapshot, expr, options.nearest === true);
          if (options.sinceRev === undefined || observation.rev !== options.sinceRev)
            return observation;
          const now = yield* Clock.currentTimeMillis;
          if (now >= deadline) return { rev: observation.rev, unchanged: true as const };
          const spacing = cached === undefined ? Math.max(now - started, MIN_POLL_SPACING_MS) : 0;
          const wait = Math.min(started + spacing, deadline) - now;
          if (wait > 0) yield* Effect.sleep(wait);
        }
      },
    );

    /** One batch of action steps and a trailing snapshot; answers the snapshot when it came. */
    const runBatch = Effect.fn("DeviceDriver.runBatch")(function* (steps: ReadonlyArray<Step>) {
      pending = undefined;
      yield* touchLease;
      const result = yield* clients
        .call(target, "write", (client, signal) =>
          client.batch.run({
            steps: [...steps, { command: "snapshot", input: { interactiveOnly: false } }],
            onError: "stop",
            signal,
          }),
        )
        .pipe(
          Effect.map((ran) => ({ committed: true as const, ran })),
          Effect.catchTags({
            AgentDeviceCallError: (
              error,
            ): Effect.Effect<
              { readonly committed: true; readonly ran: undefined },
              OniError | Refusal
            > => {
              const executed = error.details["executed"];
              const total = error.details["total"];
              if (typeof executed !== "number" || typeof total !== "number")
                return Effect.fail(callError(error));
              // Every action step ran and only the snapshot failed: done, never re-sent.
              if (executed === total - 1)
                return Effect.succeed({ committed: true, ran: undefined });
              if (executed >= 1) return Effect.fail(upstream(error, "unknown"));
              const reason = error.details["reason"];
              const refusal = typeof reason === "string" ? REFUSALS[reason] : undefined;
              if (
                typeof reason === "string" &&
                refusal !== undefined &&
                error.details["dispatched"] !== "unknown"
              )
                return Effect.fail(
                  new Refusal({ code: refusal, dispatched: "no", detail: reason }),
                );
              return Effect.fail(callError(error));
            },
          }),
        );
      const last = result.ran?.results.at(-1);
      if (last === undefined || last.command !== "snapshot") return undefined;
      const snapshot = yield* toSnapshot(capturedBy(last.data));
      pending = snapshot;
      return snapshot;
    });

    const nodeOf = (h: string) => {
      const view = latest?.view;
      const index = view?.nodes.findIndex((node) => node.h === h) ?? -1;
      return view === undefined || index < 0 ? undefined : { view, index };
    };

    const scrollLoop = Effect.fn("DeviceDriver.scrollLoop")(function* (
      expr: LocatorExpr,
      direction: string,
      maxPasses: number,
    ) {
      for (let pass = 0; pass < maxPasses; pass++) {
        const snapshot = yield* runBatch([{ command: "scroll", input: { direction } }]);
        const current = snapshot ?? (yield* capture);
        const found = yield* locate(current, expr, false);
        const node = found.nodes[0];
        if (found.total === 1 && node !== undefined && insideOf(current)(node)) return {};
      }
      return yield* outsideViewport(expr);
    });

    const directionTo = (node: UiNode, viewport: DeviceSize | undefined) => {
      if (viewport === undefined || node.box === undefined) return "down";
      const [x, y, w, h] = node.box;
      if (y + h / 2 < 0) return "up";
      if (y + h / 2 > viewport.height) return "down";
      if (x + w / 2 < 0) return "left";
      return "right";
    };

    const perform: UiDriver["perform"] = Effect.fn("DeviceDriver.perform")(
      function* (expr, h, action, args) {
        if (action === "scrollUntilVisible") {
          const { direction, maxPasses } = scrollOptions(args);
          const known = h === undefined ? undefined : nodeOf(h);
          const node = known === undefined ? undefined : known.view.toUiNode(known.index);
          if (node !== undefined && insideOf(latest)(node)) return {};
          return yield* scrollLoop(expr, direction, maxPasses);
        }
        if (h === undefined)
          return yield* oniError("conflict", "The element has no handle to act on.", {
            reason: "NOT_ACTIONABLE",
            data: { why: "not_addressable" },
          });
        const known = nodeOf(h);
        if (action === "scrollIntoView") {
          if (known === undefined)
            return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
          const node = known.view.toUiNode(known.index);
          if (insideOf(latest)(node)) return {};
          return yield* scrollLoop(expr, directionTo(node, latest?.viewport), SCROLL_PASSES);
        }
        const steps = yield* stepsFor(action, h, args, known);
        if (steps.length === 0) return {};
        const after = yield* runBatch(steps);
        if (action === "check" || action === "uncheck") {
          const current = after ?? (yield* capture);
          const found = yield* locate(current, expr, false);
          if (found.nodes[0]?.checked !== (action === "check"))
            return yield* new NotToggled({ dispatched: "yes" });
        }
        return {};
      },
    );

    const stepsFor = (
      action: UiAction,
      h: string,
      args: unknown,
      known: { readonly view: TreeView; readonly index: number } | undefined,
    ): Effect.Effect<ReadonlyArray<Step>, OniError> => {
      const click = { command: "click", input: { ref: h } };
      switch (action) {
        case "click":
          return Effect.succeed([click]);
        case "dblclick":
          return Effect.succeed([{ command: "click", input: { ref: h, doubleTap: true } }]);
        case "fill":
        case "pressSequentially": {
          const text = textOf(args, "text");
          if (text === undefined)
            return Effect.fail(oniError("invalid_arguments", `${action} needs the text to type.`));
          return Effect.succeed(
            action === "fill"
              ? [{ command: "fill", input: { ref: h, text } }]
              : [click, { command: "type", input: { text } }],
          );
        }
        case "press": {
          const key = textOf(args, "key");
          if (key === "Enter" || key === "Return")
            return Effect.succeed([click, { command: "keyboard", input: { action: "enter" } }]);
          if (key === "Escape")
            return Effect.succeed([{ command: "keyboard", input: { action: "dismiss" } }]);
          return Effect.fail(
            unsupported(`press("${key ?? ""}")`, "a device presses only Enter, Return and Escape"),
          );
        }
        case "check":
        case "uncheck": {
          const checked =
            known === undefined ? undefined : known.view.nodes[known.index]?.checked === true;
          return Effect.succeed(checked === (action === "check") ? [] : [click]);
        }
        default:
          return Effect.fail(unsupported(action));
      }
    };

    const read: UiDriver["read"] = Effect.fn("DeviceDriver.read")(function* (h, what) {
      const known = nodeOf(h);
      if (known === undefined) return yield* new Refusal({ code: "NODE_STALE", dispatched: "no" });
      const node = known.view.nodes[known.index];
      switch (what) {
        case "textContent":
        case "innerText":
          return known.view.text(known.index).full;
        case "inputValue":
          return node?.value ?? "";
        case "checked":
          return node?.checked ?? false;
        case "boundingBox": {
          const box = node?.box;
          return box === undefined ? null : { x: box[0], y: box[1], width: box[2], height: box[3] };
        }
      }
    });

    const readAll: NonNullable<UiDriver["readAll"]> = Effect.fn("DeviceDriver.readAll")(
      function* (expr) {
        const invalid = validateExpr(expr, "device");
        if (invalid !== undefined)
          return yield* oniError("invalid_arguments", invalid, { reason: "bad_locator" });
        const cached = pending;
        pending = undefined;
        const snapshot = cached ?? (yield* capture);
        const matches = evaluate(snapshot.view, expr);
        return matches.map((index) => snapshot.view.text(index).full);
      },
    );

    const diagnostics: NonNullable<UiDriver["diagnostics"]> = () =>
      Effect.sync(() => {
        if (latest === undefined) return undefined;
        let visibleNodesCount = 0;
        const sampleLabels: Array<string> = [];
        const seen = new Set<string>();
        for (const node of latest.view.nodes) {
          if (!node.visible) continue;
          visibleNodesCount += 1;
          if (sampleLabels.length >= DIAGNOSTICS_LABELS_LIMIT) continue;
          const label = (node.name || node.ownText || node.testId || "").trim();
          if (label === "" || seen.has(label)) continue;
          seen.add(label);
          sampleLabels.push(
            label.length <= DIAGNOSTICS_LABEL_MAX_CHARS
              ? label
              : `${label.slice(0, DIAGNOSTICS_LABEL_MAX_CHARS - 1)}…`,
          );
        }
        return {
          ...(latest.appState === undefined ? {} : { appState: latest.appState }),
          visibleNodesCount,
          truncated: latest.truncated,
          sampleLabels,
        };
      });

    const screenshot: UiDriver["screenshot"] = Effect.fn("DeviceDriver.screenshot")(
      function* (shot) {
        if (shot.h !== undefined)
          return yield* unsupported("A node screenshot", "use device.screen().screenshot()");
        const taken = yield* devices
          .screenshot({ hostId: root.hostId, deviceId: root.deviceId })
          .pipe(
            Effect.mapError((error) =>
              deviceFailure(error, { hostId: root.hostId, deviceId: root.deviceId }),
            ),
          );
        return yield* media.ingestBytes(ctx, taken.png, "image/png");
      },
    );

    const snapshot = Effect.fn("DeviceDriver.snapshot")(function* (options?: {
      readonly interactiveOnly?: boolean;
    }) {
      if (options?.interactiveOnly === true) {
        return toScreenSnapshot(yield* captureInteractive());
      }
      const cached = pending;
      pending = undefined;
      return toScreenSnapshot(cached ?? (yield* capture));
    });

    const driver: UiDriver = {
      observe,
      perform,
      read,
      readAll,
      screenshot,
      diagnostics,
      withSurfaceLane: (_root, effect) =>
        lanes.withLane(ctx, `device:${root.hostId}:${root.deviceId}`, effect),
      withWaitsLane: (effect) => lanes.withLane(ctx, "waits", effect),
      insideViewport: (node) => insideOf(latest)(node),
    };

    return {
      driver,
      invalidate: () => {
        pending = undefined;
        latest = undefined;
      },
      snapshot,
    };
  };

  const entryFor = (ctx: ExecContext, root: ScreenRoot): ScreenEntry => {
    let screens = screensByExec.get(ctx.execId);
    if (screens !== undefined) {
      screensByExec.delete(ctx.execId);
      screensByExec.set(ctx.execId, screens);
    } else {
      screens = new Map();
      screensByExec.set(ctx.execId, screens);
      if (screensByExec.size > MAX_CACHED_EXECS) {
        const oldest = screensByExec.keys().next().value;
        if (oldest !== undefined) screensByExec.delete(oldest);
      }
    }
    const key = screenKey(root.hostId, root.deviceId);
    let entry = screens.get(key);
    if (entry === undefined) {
      entry = createScreen(ctx, root);
      screens.set(key, entry);
    }
    return entry;
  };

  const forScreen: DeviceDriver["Service"]["forScreen"] = (ctx, root) => entryFor(ctx, root).driver;

  const invalidateScreen: DeviceDriver["Service"]["invalidateScreen"] = (ctx, hostId, deviceId) => {
    screensByExec.get(ctx.execId)?.get(screenKey(hostId, deviceId))?.invalidate();
  };

  const snapshotScreen: DeviceDriver["Service"]["snapshotScreen"] = (ctx, root, options) =>
    entryFor(ctx, root).snapshot(options);

  return DeviceDriver.of({ forScreen, invalidateScreen, snapshotScreen });
});

export const layer = Layer.effect(DeviceDriver, make);
