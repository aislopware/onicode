import { oniError, type OniError, ThreadId } from "@onicode/contracts";
import type { UiAction, UiDriver } from "@onicode/locator-engine/driver";
import {
  type LocatorExpr,
  Refusal,
  type RefusalCode,
  type RootRef,
  type UiNode,
} from "@onicode/locator-engine/expression";
import { projectDevice, type DeviceSize } from "@onicode/locator-engine/roles/device";
import { locateInTree, makeTreeView, type TreeView } from "@onicode/locator-engine/tree";
import type { CaptureSnapshotResult } from "agent-device";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DeviceService } from "../../device/DeviceService.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeLanes } from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import {
  type AgentDeviceCallError,
  AgentDeviceClients,
  type AgentDeviceTarget,
} from "./AgentDeviceClients.ts";
import { AgentDeviceSdk } from "./AgentDeviceSdk.ts";

export type ScreenRoot = Extract<RootRef, { readonly kind: "screen" }>;

export class DeviceDriver extends Context.Service<
  DeviceDriver,
  {
    /** The exec's `UiDriver` for one device screen; it caches the last snapshot it took. */
    readonly forScreen: (ctx: ExecContext, root: ScreenRoot) => UiDriver;
  }
>()("onicode/codeMode/ui/DeviceDriver") {}

const SCROLL_PASSES = 12;
/** Back-to-back polling: the next capture starts once the last one's duration has passed. */
const MIN_POLL_SPACING_MS = 1;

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
  /** Folded into `rev`: a rotation, a presented sheet or the keyboard changes it. */
  readonly salt: string;
}

type Step = { readonly command: string; readonly input: Record<string, unknown> };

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

const upstream = (error: AgentDeviceCallError, dispatched?: string) =>
  oniError("upstream_error", error.message, {
    ...(error.hint === undefined ? {} : { hint: error.hint }),
    data: {
      driverCode:
        typeof error.details["reason"] === "string" ? error.details["reason"] : error.code,
      ...(dispatched === undefined ? {} : { dispatched }),
    },
  });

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

const make = Effect.gen(function* () {
  const clients = yield* AgentDeviceClients;
  const sdk = yield* AgentDeviceSdk;
  const devices = yield* DeviceService;
  const media = yield* CodeModeMedia;
  const lanes = yield* CodeModeLanes;

  const forScreen = (ctx: ExecContext, root: ScreenRoot): UiDriver => {
    const target: AgentDeviceTarget = {
      threadId: ThreadId.make(root.threadId),
      hostId: root.hostId,
      deviceId: root.deviceId,
      cwd: ctx.cwd,
    };
    // The batch's trailing snapshot, which the engine's next observe uses instead of a capture.
    let pending: Snapshot | undefined;
    let latest: Snapshot | undefined;

    const toSnapshot = Effect.fn("DeviceDriver.toSnapshot")(function* (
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
      const snapshot: Snapshot = {
        view: makeTreeView(nodes),
        viewport,
        truncated: capture.truncated === true,
        salt: saltOf(viewport, capture),
      };
      latest = snapshot;
      return snapshot;
    });

    const capture = clients
      .call(target, "read", (client, signal) =>
        client.capture.snapshot({ interactiveOnly: false, signal }),
      )
      .pipe(
        Effect.catchTags({ AgentDeviceCallError: (error) => Effect.fail(callError(error)) }),
        Effect.flatMap(toSnapshot),
      );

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
            return yield* new Refusal({ code: "NOT_TOGGLED", dispatched: "no" });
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

    const screenshot: UiDriver["screenshot"] = Effect.fn("DeviceDriver.screenshot")(
      function* (shot) {
        if (shot.h !== undefined)
          return yield* unsupported("A node screenshot", "use device.screen().screenshot()");
        const taken = yield* devices
          .screenshot({ hostId: root.hostId, deviceId: root.deviceId })
          .pipe(Effect.mapError((error) => oniError("upstream_error", error.message)));
        return yield* media.ingestBytes(ctx, taken.png, "image/png");
      },
    );

    return {
      observe,
      perform,
      read,
      screenshot,
      withSurfaceLane: (_root, effect) =>
        lanes.withLane(ctx, `device:${root.hostId}:${root.deviceId}`, effect),
      withWaitsLane: (effect) => lanes.withLane(ctx, "waits", effect),
      insideViewport: (node) => insideOf(latest)(node),
    } satisfies UiDriver;
  };

  return DeviceDriver.of({ forScreen });
});

export const layer = Layer.effect(DeviceDriver, make);
