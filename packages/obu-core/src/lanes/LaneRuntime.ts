import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as CdpClient from "../cdp/CdpClient.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import type { CdpTimeout, CdpTransportError } from "../cdp/errors.ts";
import type { CaptureSink, PageAttachHooks, PageState } from "../page/model.ts";
import { type Dispatched, ObuWorkerError } from "../rpc/errors.ts";
import type { BrowserTarget, WorkerLane } from "../rpc/schemas.ts";
import type { HumState } from "../stealth/hum.ts";

export interface LaneTarget {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly wsUrl?: string;
  readonly own?: boolean;
}

export interface LaneConnection {
  readonly targetId: string;
  readonly client: CdpClient.CdpClient;
  readonly session: CdpSession;
  readonly captureSink?: CaptureSink;
  readonly browserContextId?: string;
  readonly browserClient?: CdpClient.CdpClient;
  readonly attachId?: number;
}

export interface LaneEnsureResult {
  readonly launched: boolean;
  readonly relaunched: boolean;
  readonly attached: boolean;
  readonly base?: string;
}

export interface LaneTickOutcome {
  readonly resetTabs: boolean;
  readonly snapshotLogins: boolean;
}

export interface LaneCdpStats {
  readonly lagged: number;
  readonly shrunk: number;
}

export const LOGIN_SNAPSHOT_INTERVAL_MS = 60_000;

export class LaneRuntime extends Context.Service<
  LaneRuntime,
  {
    readonly target: BrowserTarget;
    readonly lane: WorkerLane;
    readonly stealth: boolean;
    readonly attached: () => boolean;
    readonly beforeUnloadHandledByHost: boolean;
    readonly isLaunched: () => boolean;
    readonly endpointKey: () => string;
    readonly flatpakStagingDir: () => string | undefined;
    readonly tryAttachExisting?: () => Effect.Effect<boolean, ObuWorkerError>;
    readonly ensure: Effect.Effect<LaneEnsureResult, ObuWorkerError>;
    readonly listTargets: Effect.Effect<ReadonlyArray<LaneTarget>, ObuWorkerError>;
    readonly connect: (
      targetId: string,
      wsUrl?: string,
    ) => Effect.Effect<LaneConnection, ObuWorkerError, Scope.Scope>;
    readonly openTarget: (
      url: string,
      options?: { readonly background?: boolean; readonly attachId?: number },
    ) => Effect.Effect<LaneTarget, ObuWorkerError>;
    readonly closeTarget: (
      targetId: string,
      options?: { readonly attachId?: number },
    ) => Effect.Effect<boolean, ObuWorkerError>;
    readonly pageHooks: (connection: LaneConnection) => PageAttachHooks;
    readonly tick: (idleMs: number) => Effect.Effect<LaneTickOutcome>;
    readonly shutdown: Effect.Effect<void>;
    readonly cdpStats: () => LaneCdpStats;
  }
>()("@onicode/obu-core/lanes/LaneRuntime") {}

export const makeHumStateAdapter = (state: PageState): HumState => ({
  isBusy: () => state.busy,
  lastActionEpochMs: () => state.lastActionEpochMs,
  getLastMouse: () => (state.mouse.initialized ? [state.mouse.x, state.mouse.y] : undefined),
  setLastMouse: ([x, y]) => {
    state.mouse.x = x;
    state.mouse.y = y;
    state.mouse.initialized = true;
  },
});

export const mapTransportErrorToWorker = (
  error: CdpTransportError | CdpTimeout,
  dispatched: Dispatched,
): ObuWorkerError => {
  if (error._tag === "CdpTransportError" && error.reason.includes("403")) {
    return new ObuWorkerError({
      code: "CONSENT_DECLINED",
      message: error.message,
      dispatched,
      detail: error.reason,
    });
  }
  return new ObuWorkerError({
    code: "BROWSER_CLOSED",
    message: `the browser is gone: ${error.message}`,
    dispatched,
  });
};

export const aggregateCdpStats = (clients: Iterable<CdpClient.CdpClient>): LaneCdpStats => {
  let lagged = 0;
  let shrunk = 0;
  for (const client of clients) {
    const stats = client.stats();
    lagged += stats.lagged;
    shrunk += stats.shrunk;
  }
  return { lagged, shrunk };
};
