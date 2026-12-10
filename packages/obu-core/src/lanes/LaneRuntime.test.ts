import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";

import { toObuWorkerError } from "../cdp/errors.ts";
import { type JsonObject, stringAt } from "../cdp/json.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { CdpFrame } from "../rpc/ipcEnvelope.ts";
import { makeLink, makeServerProtocol } from "../rpc/ipcProtocol.ts";
import { PanelCdpRpcs } from "../rpc/PanelCdpRpcs.ts";
import { makeIpcPair } from "../testing/inMemoryIpc.ts";
import { LaneRuntime } from "./LaneRuntime.ts";
import * as PanelLane from "./panelLane.ts";

interface MockPanelState {
  targets: Array<{
    readonly targetId: string;
    readonly url: string;
    readonly title: string;
    readonly own: boolean;
  }>;
  readonly attachedIds: Map<number, string>;
  readonly detachedIds: Array<number>;
  readonly captureCalls: Array<{
    readonly attachId: number;
    readonly params: JsonObject;
    readonly path: string;
  }>;
  readonly cdpFramesReceived: Array<{ readonly attachId: number; readonly frame: CdpFrame }>;
  nextAttachId: number;
  nextTabSeq: number;
  captureFailure?: ObuWorkerError | undefined;
  cdpErrorForMethod?:
    | Readonly<
        Record<
          string,
          { readonly code: number; readonly message: string; readonly data?: JsonObject }
        >
      >
    | undefined;
}

const makePanelHarness = (options?: {
  readonly initialTargets?: ReadonlyArray<{
    readonly targetId: string;
    readonly url: string;
    readonly title: string;
    readonly own: boolean;
  }>;
}) =>
  Effect.gen(function* () {
    const pair = makeIpcPair();
    const serverLink = yield* makeLink(pair.server);
    const workerLink = yield* makeLink(pair.worker);

    const state: MockPanelState = {
      targets: [
        ...(options?.initialTargets ?? [
          { targetId: "panel-1", url: "https://example.test", title: "Example", own: false },
        ]),
      ],
      attachedIds: new Map(),
      detachedIds: [],
      captureCalls: [],
      cdpFramesReceived: [],
      nextAttachId: 1,
      nextTabSeq: 1,
    };

    const serverScope = yield* Scope.Scope;

    const panelHandlers = PanelCdpRpcs.toLayer({
      PanelTabs: () => Effect.succeed({ targets: [...state.targets] }),
      PanelTarget: ({ method, params }) => {
        if (method === "Target.createTarget") {
          state.nextTabSeq += 1;
          const targetId = `panel-own-${state.nextTabSeq}`;
          const url = stringAt(params, "url") ?? "about:blank";
          state.targets.push({ targetId, url, title: "", own: true });
          return Effect.succeed({ targetId });
        }
        if (method === "Target.closeTarget") {
          const targetId = stringAt(params, "targetId") ?? "";
          const before = state.targets.length;
          state.targets = state.targets.filter((target) => target.targetId !== targetId);
          return Effect.succeed({ success: state.targets.length < before });
        }
        return Effect.succeed({});
      },
      PanelAttach: ({ targetId }) =>
        Effect.gen(function* () {
          if (!state.targets.some((target) => target.targetId === targetId)) {
            return yield* new ObuWorkerError({
              code: "TAB_NOT_FOUND",
              message: `panel target ${targetId} not found`,
              dispatched: "no",
            });
          }
          const attachId = state.nextAttachId;
          state.nextAttachId += 1;
          state.attachedIds.set(attachId, targetId);

          yield* serverLink
            .listenPanel(attachId, {
              message: (frame) => {
                state.cdpFramesReceived.push({ attachId, frame });
                if (frame.id === undefined || frame.method === undefined) return;
                const injected = state.cdpErrorForMethod?.[frame.method];
                if (injected !== undefined) {
                  pair.server.send({
                    c: "p",
                    a: attachId,
                    f: { id: frame.id, error: injected },
                  });
                  return;
                }
                pair.server.send({
                  c: "p",
                  a: attachId,
                  f: { id: frame.id, result: { ok: true } },
                });
              },
              close: () => undefined,
            })
            .pipe(Scope.provide(serverScope));

          return { attachId };
        }),
      PanelDetach: ({ attachId }) =>
        Effect.sync(() => {
          state.attachedIds.delete(attachId);
          state.detachedIds.push(attachId);
          return {};
        }),
      PanelCapture: ({ attachId, params, path }) =>
        Effect.gen(function* () {
          if (state.captureFailure !== undefined) {
            return yield* state.captureFailure;
          }
          state.captureCalls.push({ attachId, params, path });
          return { width: 1280, height: 720, bytes: 8192, mimeType: "image/png" };
        }),
    });

    const reverseProtocol = yield* makeServerProtocol(serverLink, "r");
    yield* RpcServer.make(PanelCdpRpcs).pipe(
      Effect.provide(panelHandlers),
      Effect.provideService(RpcServer.Protocol, reverseProtocol),
      Effect.forkScoped,
    );

    return { pair, serverLink, workerLink, state };
  });

describe("PanelLane (LaneRuntime)", () => {
  it.effect(
    "lists, opens, attaches, captures via PanelCapture, and detaches cleanly over IPC",
    () =>
      Effect.gen(function* () {
        const { pair, workerLink, state } = yield* makePanelHarness();
        const laneLayer = PanelLane.layer(workerLink);

        yield* Effect.gen(function* () {
          const lane = yield* LaneRuntime;
          assert.strictEqual(lane.target, "panel");
          assert.strictEqual(lane.lane, "real");
          assert.isFalse(lane.stealth);
          assert.isTrue(lane.attached());
          assert.isTrue(lane.beforeUnloadHandledByHost);

          const ensured = yield* lane.ensure;
          assert.isTrue(ensured.launched);
          assert.isTrue(ensured.attached);

          const targets = yield* lane.listTargets;
          assert.strictEqual(targets.length, 1);
          assert.strictEqual(targets[0]?.id, "panel-1");

          const opened = yield* lane.openTarget("https://docs.example.test", { background: true });
          assert.strictEqual(opened.own, true);

          const connScope = yield* Scope.make();
          const conn = yield* lane.connect(opened.id).pipe(Scope.provide(connScope));
          assert.isDefined(conn.captureSink);

          const cdpReply = yield* conn.session.send("Page.enable");
          assert.deepStrictEqual(cdpReply, { ok: true });

          const captureRes = yield* conn.captureSink!({ format: "png" }, "/tmp/panel-shot.png");
          assert.strictEqual(captureRes.path, "/tmp/panel-shot.png");
          assert.strictEqual(captureRes.width, 1280);
          assert.strictEqual(captureRes.height, 720);
          assert.strictEqual(state.captureCalls.length, 1);
          assert.strictEqual(state.captureCalls[0]?.path, "/tmp/panel-shot.png");

          // Screenshot must never travel on the panel CDP data plane (`c:"p"`).
          const dataPlaneCaptures = pair.sent.worker.filter(
            (env) => env.c === "p" && env.f.method === "Page.captureScreenshot",
          );
          assert.strictEqual(dataPlaneCaptures.length, 0);

          yield* Scope.close(connScope, Exit.void);
          assert.isTrue(state.detachedIds.includes(conn.attachId!));

          const closed = yield* lane.closeTarget(opened.id);
          assert.isTrue(closed);
          const remaining = yield* lane.listTargets;
          assert.strictEqual(remaining.length, 1);
        }).pipe(Effect.provide(laneLayer.pipe(Layer.provide(LaunchFacts.layer))));
      }).pipe(Effect.scoped),
  );

  it.effect("propagates PANEL_CONTROL (controlReason) and PANEL_RESTRICTED errors cleanly", () =>
    Effect.gen(function* () {
      const { workerLink, state } = yield* makePanelHarness();
      const laneLayer = PanelLane.layer(workerLink);

      yield* Effect.gen(function* () {
        const lane = yield* LaneRuntime;
        yield* lane.ensure;
        const connScope = yield* Scope.make();
        const conn = yield* lane.connect("panel-1").pipe(Scope.provide(connScope));

        state.cdpErrorForMethod = {
          "Input.dispatchMouseEvent": {
            code: -32000,
            message: "user took control of browser panel",
            data: { code: "PANEL_CONTROL", controlReason: "human_takeover" },
          },
          "Target.attachToTarget": {
            code: -32000,
            message: "child sessions are restricted on panel",
            data: { code: "PANEL_RESTRICTED" },
          },
        };

        const controlFailure = yield* Effect.flip(
          conn.session.send("Input.dispatchMouseEvent", { type: "mousePressed" }),
        );
        const controlWorkerErr = toObuWorkerError(controlFailure, "no");
        assert.strictEqual(controlWorkerErr.code, "PANEL_CONTROL");
        assert.strictEqual(controlWorkerErr.controlReason, "human_takeover");
        assert.strictEqual(controlWorkerErr.dispatched, "no");

        const restrictedFailure = yield* Effect.flip(
          conn.session.send("Target.attachToTarget", { targetId: "sub" }),
        );
        const restrictedWorkerErr = toObuWorkerError(restrictedFailure, "no");
        assert.strictEqual(restrictedWorkerErr.code, "PANEL_RESTRICTED");
        assert.strictEqual(restrictedWorkerErr.dispatched, "no");

        state.captureFailure = new ObuWorkerError({
          code: "PANEL_CONTROL",
          message: "panel taken over",
          dispatched: "no",
          controlReason: "user_active",
        });
        const captureFailure = yield* Effect.flip(
          conn.captureSink!({ format: "png" }, "/tmp/blocked.png"),
        );
        assert.strictEqual(captureFailure._tag, "CdpError");
        if (captureFailure._tag === "CdpError") {
          const mapped = toObuWorkerError(captureFailure, "no");
          assert.strictEqual(mapped.code, "PANEL_CONTROL");
          assert.strictEqual(mapped.controlReason, "user_active");
        }
        yield* Scope.close(connScope, Exit.void);
      }).pipe(Effect.provide(laneLayer.pipe(Layer.provide(LaunchFacts.layer))));
    }).pipe(Effect.scoped),
  );
});
