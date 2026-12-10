import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type * as Scope from "effect/Scope";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { CdpClosed, CdpError, type CdpFailure } from "../cdp/errors.ts";
import { type JsonObject, booleanAt, stringAt } from "../cdp/json.ts";
import * as PanelIpcTransport from "../cdp/transports/PanelIpcTransport.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import type { CaptureResult, CaptureSink, PageAttachHooks } from "../page/model.ts";
import type { CaptureError } from "../page/perception/capture.ts";
import { type Dispatched, ObuWorkerError } from "../rpc/errors.ts";
import { type IpcLink, makeClientProtocol } from "../rpc/ipcProtocol.ts";
import { PanelCdpRpcs } from "../rpc/PanelCdpRpcs.ts";
import {
  type LaneConnection,
  type LaneEnsureResult,
  LaneRuntime,
  type LaneTarget,
  type LaneTickOutcome,
  aggregateCdpStats,
} from "./LaneRuntime.ts";

export type PanelRpcClient = RpcClient.FromGroup<typeof PanelCdpRpcs, RpcClientError>;

const mapPanelRpcError = (
  error: ObuWorkerError | RpcClientError,
  dispatched: Dispatched,
): ObuWorkerError => {
  if (error._tag === "ObuWorkerError") return error;
  return new ObuWorkerError({
    code: "BROWSER_CLOSED",
    message: "the panel IPC channel closed",
    dispatched,
  });
};

const mapPanelCaptureError = (
  error: ObuWorkerError | RpcClientError,
): CaptureError | CdpFailure => {
  if (error._tag === "RpcClientError") return new CdpClosed();
  if (error.code === "BROWSER_CLOSED") return new CdpClosed();
  const data: Record<string, JsonObject[string]> = { code: error.code };
  if (error.controlReason !== undefined) data.controlReason = error.controlReason;
  if (error.detail !== undefined) data.detail = error.detail;
  return new CdpError({
    code: -32000,
    cdpMessage: error.message,
    data,
  });
};

export const makePanelLane = (
  link: IpcLink,
  panelClient: PanelRpcClient,
  launchFacts: LaunchFacts.LaunchFacts["Service"],
): LaneRuntime["Service"] => {
  let launched = false;
  const liveClients = new Set<CdpClient.CdpClient>();
  const targetAttachIds = new Map<string, number>();

  const ensure: Effect.Effect<LaneEnsureResult, ObuWorkerError> = Effect.gen(function* () {
    if (link.isClosed()) {
      return yield* new ObuWorkerError({
        code: "BROWSER_CLOSED",
        message: "the panel IPC channel closed",
        dispatched: "no",
      });
    }
    if (!launched) {
      launched = true;
      yield* launchFacts.update({
        attachedBrowser: true,
        launchedHeadless: false,
        launchedNoSandbox: false,
        incognito: false,
      });
    }
    return {
      launched: true,
      relaunched: false,
      attached: true,
    } satisfies LaneEnsureResult;
  }).pipe(Effect.withSpan("PanelLane.ensure"));

  const listTargets: Effect.Effect<ReadonlyArray<LaneTarget>, ObuWorkerError> = panelClient
    .PanelTabs()
    .pipe(
      Effect.map((res): ReadonlyArray<LaneTarget> =>
        res.targets.map((target) => ({
          id: target.targetId,
          url: target.url,
          title: target.title,
          own: target.own,
        })),
      ),
      Effect.mapError((error) => mapPanelRpcError(error, "no")),
      Effect.withSpan("PanelLane.listTargets"),
    );

  const makeCaptureSink = (attachId: number): CaptureSink =>
    Effect.fn("PanelLane.captureSink")(function* (params: JsonObject, path: string) {
      const reply = yield* panelClient
        .PanelCapture({ attachId, params, path })
        .pipe(Effect.mapError(mapPanelCaptureError));
      const result: CaptureResult = {
        path,
        width: reply.width,
        height: reply.height,
        bytes: reply.bytes,
        mimeType: reply.mimeType,
      };
      return result;
    });

  const connect = Effect.fn("PanelLane.connect")(function* (
    targetId: string,
  ): Effect.fn.Return<LaneConnection, ObuWorkerError, Scope.Scope> {
    const attached = yield* panelClient
      .PanelAttach({ targetId })
      .pipe(Effect.mapError((error) => mapPanelRpcError(error, "no")));
    const attachId = attached.attachId;
    targetAttachIds.set(targetId, attachId);

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        if (targetAttachIds.get(targetId) === attachId) {
          targetAttachIds.delete(targetId);
        }
        if (link.isClosed()) return Effect.void;
        return panelClient
          .PanelDetach({ attachId })
          .pipe(Effect.timeoutOption(Duration.seconds(2)), Effect.ignore);
      }),
    );

    const transport = yield* PanelIpcTransport.attach(link, attachId);
    const client = yield* CdpClient.make(transport);
    liveClients.add(client);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        liveClients.delete(client);
      }),
    );

    const session = CdpSession.root(client);
    const connection: LaneConnection = {
      targetId,
      client,
      session,
      captureSink: makeCaptureSink(attachId),
      attachId,
    };
    return connection;
  });

  const openTarget = Effect.fn("PanelLane.openTarget")(function* (
    url: string,
    options?: { readonly background?: boolean; readonly attachId?: number },
  ) {
    const attachId = options?.attachId ?? targetAttachIds.values().next().value;
    const reply = yield* panelClient
      .PanelTarget({
        method: "Target.createTarget",
        params: {
          url,
          ...(options?.background === undefined ? {} : { background: options.background }),
        },
        ...(attachId === undefined ? {} : { attachId }),
      })
      .pipe(Effect.mapError((error) => mapPanelRpcError(error, "unknown")));

    const targetId = stringAt(reply, "targetId");
    if (targetId === undefined || targetId.length === 0) {
      return yield* new ObuWorkerError({
        code: "DRIVER_ERROR",
        message: "Target.createTarget returned no targetId",
        dispatched: "unknown",
      });
    }
    const target: LaneTarget = { id: targetId, url, title: "", own: true };
    return target;
  });

  const closeTarget = Effect.fn("PanelLane.closeTarget")(function* (
    targetId: string,
    options?: { readonly attachId?: number },
  ) {
    const attachId = options?.attachId ?? targetAttachIds.get(targetId);
    const reply = yield* panelClient
      .PanelTarget({
        method: "Target.closeTarget",
        params: { targetId },
        ...(attachId === undefined ? {} : { attachId }),
      })
      .pipe(Effect.mapError((error) => mapPanelRpcError(error, "unknown")));
    return booleanAt(reply, "success") ?? true;
  });

  const pageHooks = (connection: LaneConnection): PageAttachHooks =>
    connection.captureSink === undefined ? {} : { captureSink: connection.captureSink };

  const tick = (_idleMs: number): Effect.Effect<LaneTickOutcome> =>
    Effect.succeed({ resetTabs: false, snapshotLogins: false });

  return LaneRuntime.of({
    target: "panel",
    lane: "real",
    stealth: false,
    attached: () => true,
    beforeUnloadHandledByHost: true,
    isLaunched: () => launched,
    endpointKey: () => "panel",
    flatpakStagingDir: () => undefined,
    tryAttachExisting: Effect.fn("PanelLane.tryAttachExisting")(function* () {
      if (launched) return true;
      return yield* ensure.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }),
    ensure,
    listTargets,
    connect,
    openTarget,
    closeTarget,
    pageHooks,
    tick,
    shutdown: Effect.void,
    cdpStats: () => aggregateCdpStats(liveClients),
  });
};

export const layer = (link: IpcLink) =>
  Layer.effect(
    LaneRuntime,
    Effect.gen(function* () {
      const launchFacts = yield* LaunchFacts.LaunchFacts;
      const protocol = yield* makeClientProtocol(link, "r");
      const panelClient = yield* RpcClient.make(PanelCdpRpcs).pipe(
        Effect.provideService(RpcClient.Protocol, protocol),
      );
      return makePanelLane(link, panelClient, launchFacts);
    }),
  );

export const layerWithClient = (link: IpcLink, panelClient: PanelRpcClient) =>
  Layer.effect(
    LaneRuntime,
    LaunchFacts.LaunchFacts.useSync((launchFacts) => makePanelLane(link, panelClient, launchFacts)),
  );
