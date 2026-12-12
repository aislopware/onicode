import {
  DeviceActionUnavailableError,
  DeviceBootError,
  DeviceHostId,
  DeviceId,
  DeviceOperationError,
  type DeviceSession,
} from "@onicode/contracts";
import { FarmClient } from "@onicode/devicefarm-core/client";
import { describe, expect, it } from "@effect/vitest";
import type { LocatorExpr, Step } from "@onicode/locator-engine/expression";
import * as AgentDevice from "agent-device";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import { DeviceService } from "../../device/DeviceService.ts";
import * as CodeModeLanes from "../CodeModeLanes.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import { testExecContext, testThreadId } from "../codeModeTestkit.ts";
import * as AgentDeviceClients from "./AgentDeviceClients.ts";
import { AgentDeviceSdk, type AgentDeviceModule } from "./AgentDeviceSdk.ts";
import * as DeviceDriver from "./DeviceDriver.ts";

type AgentDeviceDaemonTransport = NonNullable<
  NonNullable<Parameters<typeof AgentDevice.createAgentDeviceClient>[1]>["transport"]
>;
type DaemonRequest = Parameters<AgentDeviceDaemonTransport>[0];
type DaemonResponse = Awaited<ReturnType<AgentDeviceDaemonTransport>>;

const hostId = DeviceHostId.make("local");
const deviceId = DeviceId.make("U1");
const root = { kind: "screen", threadId: testThreadId, hostId, deviceId } as const;

interface RawNode {
  readonly ref: string;
  readonly type: string;
  readonly label?: string;
  readonly y?: number;
  readonly value?: string;
  readonly identifier?: string;
  readonly editable?: boolean;
  readonly enabled?: boolean;
}

/** An iOS screen 400×800 of one-level nodes under an application root. */
const screen = (
  generation: number,
  nodes: ReadonlyArray<RawNode>,
  extra: {
    readonly appName?: string;
    readonly appBundleId?: string;
    readonly truncated?: boolean;
  } = {},
) => ({
  refsGeneration: generation,
  viewport: { width: 400, height: 800 },
  ...extra,
  nodes: [
    { index: 0, ref: "e0", type: "Application", rect: { x: 0, y: 0, width: 400, height: 800 } },
    ...nodes.map((node, position) => ({
      index: position + 1,
      parentIndex: 0,
      ref: node.ref,
      type: node.type,
      ...(node.label === undefined ? {} : { label: node.label }),
      ...(node.value === undefined ? {} : { value: node.value }),
      ...(node.identifier === undefined ? {} : { identifier: node.identifier }),
      ...(node.editable === undefined ? {} : { editable: node.editable }),
      ...(node.enabled === undefined ? {} : { enabled: node.enabled }),
      rect: { x: 10, y: node.y ?? 100, width: 100, height: 40 },
    })),
  ],
});

const SAVE = screen(1, [{ ref: "e1", type: "Button", label: "Save" }]);

interface Fake {
  /** Answers each request; the default serves `SAVE` and runs every batch. */
  respond: (request: DaemonRequest) => DaemonResponse | Promise<DaemonResponse>;
  readonly requests: Array<DaemonRequest>;
}

const steps = (request: DaemonRequest) =>
  (request.flags?.["batchSteps"] ?? []) as ReadonlyArray<{
    readonly command: string;
    readonly positionals: ReadonlyArray<string>;
    readonly flags: Record<string, unknown>;
  }>;

/** Every step ran; the trailing snapshot answers `after`. */
const ranBatch = (request: DaemonRequest, after: unknown): DaemonResponse => {
  const list = steps(request);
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
        data: step.command === "snapshot" ? after : {},
        durationMs: 1,
      })),
    },
  };
};

const failedBatch = (
  details: Record<string, unknown>,
  code = "COMMAND_FAILED",
): DaemonResponse => ({
  ok: false,
  error: { code, message: "Batch failed", details },
});

const layer = (fake: Fake) => {
  const sdk = Layer.succeed(AgentDeviceSdk, {
    load: Effect.succeed<AgentDeviceModule>({
      ...AgentDevice,
      createAgentDeviceClient: (config, deps) =>
        AgentDevice.createAgentDeviceClient(config, {
          ...deps,
          transport: async (request) => {
            fake.requests.push(request);
            return fake.respond(request);
          },
        }),
    }),
  });
  const devices = Layer.mock(DeviceService)({
    agentBinding: () =>
      Effect.succeed({
        baseUrl: "http://127.0.0.1:4310",
        token: "token",
        agentDeviceId: "U1",
        session: "onicode-t1",
        platform: "ios" as const,
        hostKind: "local" as const,
      }),
    locateSession: () => Effect.succeedSome({ hostId, deviceId } as DeviceSession),
    screenshot: () => Effect.succeed({ device: {} as never, png: new Uint8Array([1, 2, 3]) }),
    touchLease: () => Effect.void,
  });
  return DeviceDriver.layer.pipe(
    Layer.provide(AgentDeviceClients.layer.pipe(Layer.provide(devices), Layer.provide(sdk))),
    Layer.provide(devices),
    Layer.provide(sdk),
    Layer.provide(CodeModeLanes.layer),
    Layer.provide(
      Layer.mock(CodeModeMedia)({
        attachedPath: () => "/unused",
        ingestBytes: (_ctx, bytes, mimeType) =>
          Effect.succeed({
            id: "img-1",
            mimeType,
            width: 1,
            height: 1,
            bytes: bytes.length,
            sha256: "x",
          }),
      }),
    ),
  );
};

const fake = (respond?: Fake["respond"]): Fake => ({
  requests: [],
  respond:
    respond ??
    ((request) =>
      request.command === "batch" ? ranBatch(request, SAVE) : { ok: true, data: SAVE }),
});

const driver = Effect.gen(function* () {
  const service = yield* DeviceDriver.DeviceDriver;
  return service.forScreen(testExecContext(), root);
});

const expr = (...list: ReadonlyArray<Step<LocatorExpr>>): LocatorExpr => ({
  surface: "device",
  root,
  steps: list,
});
const button = (name: string) => expr({ k: "role", role: "button", name: { s: name } });

const observeOne = (target: LocatorExpr) =>
  Effect.gen(function* () {
    const d = yield* driver;
    const observation = yield* d.observe(target, { waitMs: 0 });
    if ("unchanged" in observation) throw new Error("unexpected unchanged");
    return { d, observation, h: observation.nodes[0]?.h ?? "" };
  });

describe("DeviceDriver", () => {
  it.effect("sends each action as one batch ending in a snapshot, and reuses that snapshot", () => {
    const f = fake();
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(button("Save"));
      expect(h).toBe("@e1-s1");
      yield* d.perform(button("Save"), h, "click", undefined);
      yield* d.perform(button("Save"), h, "pressSequentially", "hi");
      yield* d.observe(button("Save"), { waitMs: 0 });
      const batches = f.requests.filter((request) => request.command === "batch").map(steps);
      expect(
        batches.map((list) => list.map((step) => [step.command, ...step.positionals])),
      ).toEqual([
        [["click", "@e1-s1"], ["snapshot"]],
        [["click", "@e1-s1"], ["type", "hi"], ["snapshot"]],
      ]);
      // One capture for the first observe; the last observe used the batch's snapshot.
      expect(f.requests.filter((request) => request.command === "snapshot")).toHaveLength(1);
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect.each([
    ["click", undefined, 1, 2],
    ["pressSequentially", "hi", 2, 3],
  ] as const)(
    "counts %s as done when only the trailing snapshot failed",
    ([action, args, executed, total]) => {
      const f = fake();
      return Effect.gen(function* () {
        const { d, h } = yield* observeOne(button("Save"));
        f.respond = (request) =>
          request.command === "batch"
            ? failedBatch({ step: total, executed, total, dispatched: "unknown" })
            : { ok: true, data: SAVE };
        expect(yield* d.perform(button("Save"), h, action, args)).toEqual({});
        expect(f.requests.filter((request) => request.command === "batch")).toHaveLength(1);
      }).pipe(Effect.provide(layer(f)));
    },
  );

  it.effect("fails upstream_error when pressSequentially's click ran and its type failed", () => {
    const f = fake();
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(button("Save"));
      f.respond = () => failedBatch({ step: 2, executed: 1, total: 3, dispatched: "unknown" });
      const error = yield* d
        .perform(button("Save"), h, "pressSequentially", "hi")
        .pipe(Effect.flip);
      expect(error).toMatchObject({ code: "upstream_error", data: { dispatched: "unknown" } });
      expect(f.requests.filter((request) => request.command === "batch")).toHaveLength(1);
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect.each([
    ["ref_generation_mismatch", "NODE_STALE"],
    ["target_covered", "COVERED"],
    ["tap_keyboard_occludes_target", "COVERED"],
    ["target_still_moving", "MOVING"],
    ["target_disabled", "DISABLED"],
  ] as const)("refuses %s before dispatch as %s", ([reason, code]) => {
    const f = fake();
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(button("Save"));
      f.respond = () => failedBatch({ step: 1, executed: 0, total: 2, dispatched: "no", reason });
      const refusal = yield* d.perform(button("Save"), h, "click", undefined).pipe(Effect.flip);
      expect(refusal).toMatchObject({ _tag: "Refusal", code, dispatched: "no" });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("maps SESSION_NOT_FOUND to app_not_launched", () => {
    const f = fake(() => ({
      ok: false,
      error: { code: "SESSION_NOT_FOUND", message: "No session", details: { dispatched: "no" } },
    }));
    return Effect.gen(function* () {
      const d = yield* driver;
      const error = yield* d.observe(button("Save"), { waitMs: 0 }).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "conflict", reason: "app_not_launched" });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("polls back to back until the screen changes or the wait runs out", () => {
    const f = fake();
    return Effect.gen(function* () {
      const captures = yield* Queue.unbounded<(response: DaemonResponse) => void>();
      const { d, observation } = yield* observeOne(button("Save"));
      f.respond = () =>
        new Promise((resolve) => {
          Queue.offerUnsafe(captures, resolve);
        });
      const fiber = yield* d
        .observe(button("Save"), { sinceRev: observation.rev, waitMs: 1000 })
        .pipe(Effect.forkChild);
      // A 300 ms capture is followed at once by the next.
      const first = yield* Queue.take(captures);
      yield* TestClock.adjust("300 millis");
      first({ ok: true, data: SAVE });
      const second = yield* Queue.take(captures);
      yield* TestClock.adjust("300 millis");
      second({ ok: true, data: screen(2, [{ ref: "e1", type: "Button", label: "Saved" }]) });
      const changed = yield* Fiber.join(fiber);
      expect(changed).toMatchObject({ total: 1, nodes: [{ name: "Saved", h: "@e1-s2" }] });
      const waited = yield* d
        .observe(button("Saved"), { sinceRev: "x", waitMs: 0 })
        .pipe(Effect.forkChild);
      (yield* Queue.take(captures))({ ok: true, data: SAVE });
      expect(yield* Fiber.join(waited)).toMatchObject({ total: 0 });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("answers unchanged once the wait runs out on an unchanged screen", () => {
    const f = fake();
    return Effect.gen(function* () {
      const { d, observation } = yield* observeOne(button("Save"));
      const fiber = yield* d
        .observe(button("Save"), { sinceRev: observation.rev, waitMs: 5 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 millis");
      expect(yield* Fiber.join(fiber)).toEqual({ rev: observation.rev, unchanged: true });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("wakes a wait when the match moves into the viewport", () => {
    const below = screen(1, [{ ref: "e1", type: "Button", label: "Far", y: 2000 }]);
    const shown = screen(1, [{ ref: "e1", type: "Button", label: "Far", y: 300 }]);
    let current = below;
    const f = fake(() => ({ ok: true, data: current }));
    return Effect.gen(function* () {
      const { d, observation } = yield* observeOne(button("Far"));
      current = shown;
      const moved = yield* d.observe(button("Far"), { sinceRev: observation.rev, waitMs: 0 });
      expect(moved).toMatchObject({ total: 1, nodes: [{ name: "Far" }] });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("scrollUntilVisible stops on the first pass that shows the target", () => {
    const below = screen(1, [{ ref: "e1", type: "Button", label: "Far", y: 2000 }]);
    const shown = screen(2, [{ ref: "e1", type: "Button", label: "Far", y: 300 }]);
    const empty = screen(1, []);
    let scrolls = 0;
    const f = fake((request) => {
      if (request.command !== "batch") return { ok: true, data: empty };
      scrolls += 1;
      return ranBatch(request, scrolls < 3 ? (scrolls === 1 ? empty : below) : shown);
    });
    return Effect.gen(function* () {
      const d = yield* driver;
      yield* d.observe(button("Far"), { waitMs: 0 });
      expect(yield* d.perform(button("Far"), undefined, "scrollUntilVisible", {})).toEqual({});
      expect(scrolls).toBe(3);
      expect(steps(f.requests.at(-1)!)[0]).toMatchObject({
        command: "scroll",
        positionals: ["down"],
      });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("scrollUntilVisible fails outside_viewport after its passes", () => {
    const below = screen(1, [{ ref: "e1", type: "Button", label: "Far", y: 2000 }]);
    const f = fake((request) =>
      request.command === "batch" ? ranBatch(request, below) : { ok: true, data: below },
    );
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(button("Far"));
      // A script's arguments: [options].
      const error = yield* d
        .perform(button("Far"), h, "scrollUntilVisible", [{ direction: "up", maxPasses: 2 }])
        .pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "NOT_ACTIONABLE", data: { why: "outside_viewport" } });
      const batches = f.requests.filter((request) => request.command === "batch");
      expect(batches).toHaveLength(2);
      expect(steps(batches[0]!)[0]).toMatchObject({ command: "scroll", positionals: ["up"] });
      const node = {
        role: "button",
        name: "Far",
        text: "",
        disabled: false,
        visible: true,
      } as const;
      expect(d.insideViewport?.({ ...node, editable: false, box: [10, 2000, 100, 40] })).toBe(
        false,
      );
      expect(d.insideViewport?.({ ...node, editable: false, box: [10, 300, 100, 40] })).toBe(true);
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("checks only when the state differs and reads the state back", () => {
    const off = screen(1, [{ ref: "e1", type: "Switch", label: "Wi-Fi", value: "0" }]);
    const on = screen(2, [{ ref: "e1", type: "Switch", label: "Wi-Fi", value: "1" }]);
    let after = on;
    const f = fake((request) =>
      request.command === "batch" ? ranBatch(request, after) : { ok: true, data: off },
    );
    const wifi = expr({ k: "role", role: "switch", name: { s: "Wi-Fi" } });
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(wifi);
      expect(yield* d.perform(wifi, h, "uncheck", undefined)).toEqual({});
      expect(f.requests.filter((request) => request.command === "batch")).toHaveLength(0);
      expect(yield* d.perform(wifi, h, "check", undefined)).toEqual({});
      after = off;
      yield* d.observe(wifi, { waitMs: 0 });
      const failure = yield* d.perform(wifi, "@e1-s1", "check", undefined).pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "NotToggled", dispatched: "yes" });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("reads from the last snapshot and refuses a handle it no longer holds", () => {
    const f = fake();
    return Effect.gen(function* () {
      const { d, h } = yield* observeOne(button("Save"));
      expect(yield* d.read(h, "textContent")).toBe("Save");
      expect(yield* d.read(h, "boundingBox")).toEqual({ x: 10, y: 100, width: 100, height: 40 });
      expect(yield* d.read("@e9-s1", "textContent").pipe(Effect.asVoid, Effect.flip)).toMatchObject(
        {
          code: "NODE_STALE",
        },
      );
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("screenshots the screen, and refuses a node screenshot", () => {
    const f = fake();
    return Effect.gen(function* () {
      const d = yield* driver;
      expect(yield* d.screenshot({ root })).toMatchObject({ mimeType: "image/png", bytes: 3 });
      expect(yield* d.screenshot({ root, h: "@e1-s1" }).pipe(Effect.flip)).toMatchObject({
        code: "invalid_arguments",
        reason: "unsupported_action",
      });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect(
    "caches UiDriver per exec and screen so pending snapshots survive across calls, and clears on invalidateScreen",
    () => {
      const f = fake();
      return Effect.gen(function* () {
        const service = yield* DeviceDriver.DeviceDriver;
        const ctx = testExecContext();
        const first = service.forScreen(ctx, root);
        const second = service.forScreen(ctx, root);
        expect(second).toBe(first);

        const obs = yield* first.observe(button("Save"), { waitMs: 0 });
        if ("unchanged" in obs) throw new Error("unexpected unchanged");
        yield* first.perform(button("Save"), obs.nodes[0]!.h!, "click", undefined);
        // Next call via forScreen reuses the batch's trailing snapshot with zero extra snapshot RPCs.
        yield* service.forScreen(ctx, root).observe(button("Save"), { waitMs: 0 });
        expect(f.requests.filter((request) => request.command === "snapshot")).toHaveLength(1);

        // An out-of-band write invalidates pending, forcing a fresh snapshot.
        yield* first.perform(button("Save"), obs.nodes[0]!.h!, "click", undefined);
        service.invalidateScreen(ctx, hostId, deviceId);
        yield* service.forScreen(ctx, root).observe(button("Save"), { waitMs: 0 });
        expect(f.requests.filter((request) => request.command === "snapshot")).toHaveLength(2);
      }).pipe(Effect.provide(layer(f)));
    },
  );

  it.effect("readAll reads every matching node's text in a single snapshot RPC", () => {
    const listScreen = screen(1, [
      { ref: "e1", type: "Button", label: "First" },
      { ref: "e2", type: "Button", label: "Second" },
      { ref: "e3", type: "Button", label: "Third" },
    ]);
    const f = fake(() => ({ ok: true, data: listScreen }));
    return Effect.gen(function* () {
      const d = yield* driver;
      const texts = yield* d.readAll!(expr({ k: "role", role: "button" }), "textContent");
      expect(texts).toEqual(["First", "Second", "Third"]);
      expect(f.requests.filter((request) => request.command === "snapshot")).toHaveLength(1);
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect("diagnostics summarizes the latest snapshot with zero extra RPCs", () => {
    const rich = screen(
      1,
      [
        { ref: "e1", type: "Button", label: "Continue" },
        { ref: "e2", type: "StaticText", label: "Welcome" },
      ],
      { appName: "Onicode", appBundleId: "com.onicode.dev", truncated: true },
    );
    const f = fake(() => ({ ok: true, data: rich }));
    return Effect.gen(function* () {
      const d = yield* driver;
      expect(yield* d.diagnostics!(root)).toBeUndefined();
      yield* d.observe(button("Continue"), { waitMs: 0 });
      const before = f.requests.length;
      const diag = yield* d.diagnostics!(root);
      expect(f.requests.length).toBe(before);
      expect(diag).toEqual({
        appState: { appName: "Onicode", appBundleId: "com.onicode.dev" },
        visibleNodesCount: 3,
        truncated: true,
        sampleLabels: ["Continue", "Welcome"],
      });
    }).pipe(Effect.provide(layer(f)));
  });

  it.effect(
    "snapshotScreen returns normalized nodes and respects interactiveOnly without clobbering latest",
    () => {
      const full = screen(1, [
        { ref: "e1", type: "Button", label: "Save", identifier: "save-btn", enabled: true },
        { ref: "e2", type: "StaticText", label: "Subtitle" },
      ]);
      const interactive = screen(2, [
        { ref: "e1", type: "Button", label: "Save", identifier: "save-btn", enabled: false },
      ]);
      const f = fake((request) => ({
        ok: true,
        data: request.flags?.["snapshotInteractiveOnly"] === true ? interactive : full,
      }));
      return Effect.gen(function* () {
        const service = yield* DeviceDriver.DeviceDriver;
        const ctx = testExecContext();
        const fullSnap = yield* service.snapshotScreen(ctx, root);
        expect(fullSnap.viewport).toEqual({ width: 400, height: 800 });
        expect(fullSnap.truncated).toBe(false);
        expect(fullSnap.nodes.find((node) => node.testId === "save-btn")).toMatchObject({
          ref: "@e1-s1",
          role: "button",
          label: "Save",
          text: "Save",
          testId: "save-btn",
          enabled: true,
          box: [10, 100, 100, 40],
        });
        const interSnap = yield* service.snapshotScreen(ctx, root, { interactiveOnly: true });
        expect(interSnap.nodes.find((node) => node.testId === "save-btn")).toMatchObject({
          ref: "@e1-s2",
          enabled: false,
        });
        // `latest` still belongs to the full snapshot, so reading the earlier handle succeeds.
        expect(yield* service.forScreen(ctx, root).read("@e1-s1", "textContent")).toBe("Save");
      }).pipe(Effect.provide(layer(f)));
    },
  );

  it("deviceFailure preserves full message, reason, hint and diagnostics across DeviceError variants", () => {
    const farmBusy = DeviceDriver.deviceFailure(
      new DeviceBootError({
        hostId: DeviceHostId.make("farm-1"),
        deviceId: DeviceId.make("dev-1"),
        reason: "launch_failed",
        diagnostics: "[NONE_FREE / HTTP 503] All iOS devices are leased.",
        cause: new FarmClient.FarmHttpResponseError({
          status: 503,
          code: "NONE_FREE",
          error: "All iOS devices are leased.",
        }),
      }),
    );
    expect(farmBusy.code).toBe("unavailable");
    expect(farmBusy.reason).toBe("pool_busy");
    expect(farmBusy.message).toContain("All iOS devices are leased.");
    expect(farmBusy.hint).toContain("wait: 60");
    expect(farmBusy.data).toMatchObject({
      diagnostics: "[NONE_FREE / HTTP 503] All iOS devices are leased.",
      deviceId: "dev-1",
      hostId: "farm-1",
      farmCode: "NONE_FREE",
      retryable: true,
      status: 503,
    });

    const unsupportedAction = DeviceDriver.deviceFailure(
      new DeviceActionUnavailableError({
        operation: "shake",
        platform: "ios",
        reason: "unsupported",
      }),
      { hostId: "farm-1", deviceId: "dev-1" },
    );
    expect(unsupportedAction.message).toContain("not supported on ios");
    expect(unsupportedAction.reason).toBe("unsupported");
    expect(unsupportedAction.hint).toContain("device.command.*");
    expect(unsupportedAction.data).toMatchObject({
      operation: "shake",
      platform: "ios",
      hostId: "farm-1",
      deviceId: "dev-1",
    });

    const rpcMismatch = DeviceDriver.deviceFailure(
      new DeviceOperationError({
        operation: "screenshot",
        reason: "hub_rejected",
        cause: new Error("Remote daemon RPC protocol is incompatible (client 2, daemon 1)"),
      }),
      { hostId: "farm-1", deviceId: "dev-1" },
    );
    expect(rpcMismatch.message).toContain("Remote daemon RPC protocol is incompatible");
    expect(rpcMismatch.hint).toContain("agent-device");
    expect(rpcMismatch.data).toMatchObject({
      diagnostics: "Remote daemon RPC protocol is incompatible (client 2, daemon 1)",
      hostId: "farm-1",
      deviceId: "dev-1",
    });

    const callMismatch = DeviceDriver.callError(
      new AgentDeviceClients.AgentDeviceCallError({
        code: "COMMAND_FAILED",
        message: "Remote daemon RPC protocol is incompatible",
        details: {},
      }),
    );
    expect(callMismatch.hint).toContain("agent-device");
  });
});
