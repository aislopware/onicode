import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProfileId,
  type ProfileMemberId,
} from "@onicode/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import {
  mintProfilePipeWebSocketUrl,
  offersProfilePipe,
  offersProfileSync,
  profileSyncEnvironment,
} from "./profileSync";
import { environmentSession, readEnvironmentScope } from "./session";

const OFFER_ROUTE_TTL_MS = 120_000;
const OFFER_ROUTE_REFRESH_MS = 90_000;
const COORDINATOR_POLL_MS = 30_000;
const PIPE_MIN_COOLDOWN_MS = 15_000;
const PIPE_POST_CONNECT_CHECK_MS = 2_500;
const LEGACY_PIPE_POLL_MS = 60_000;
const PIPE_ANTI_ENTROPY_MS = 15 * 60_000;
const PIPE_FAILURE_BASE_BACKOFF_MS = 15_000;
const PIPE_FAILURE_MAX_BACKOFF_MS = 5 * 60_000;

export interface ConnectedSyncNode {
  readonly environmentId: EnvironmentId;
  readonly profileId: ProfileId;
  readonly memberId: ProfileMemberId;
  readonly isPrimaryLocal: boolean;
  readonly isSshTunnel: boolean;
  readonly loopbackHttpUrl: string | null;
  readonly offersPipe: boolean;
  readonly feedSeq: number | null;
  readonly generation: number;
  readonly isRefreshing: boolean;
  readonly disconnectedPeerMemberIds: ReadonlySet<ProfileMemberId>;
  readonly peerLastSyncedAt: ReadonlyMap<ProfileMemberId, string | null>;
}

export interface BlindPipePairState {
  readonly lastSyncedAt: number;
  readonly lastSyncedFeedSeqA: number | null;
  readonly lastSyncedFeedSeqB: number | null;
  readonly lastSyncedGenA: number;
  readonly lastSyncedGenB: number;
  readonly consecutiveFailures: number;
  readonly nextRetryAt: number;
}

export function computeBlindPipeFailureBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(PIPE_FAILURE_MAX_BACKOFF_MS, PIPE_FAILURE_BASE_BACKOFF_MS * 2 ** exponent);
}

/** Deterministic per-pair jitter in [0, 60_000) so anti-entropy sweeps do not herd. */
function pairAntiEntropyJitterMs(pairKey: string): number {
  let hash = 2166136261;
  for (let i = 0; i < pairKey.length; i += 1) {
    hash ^= pairKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 60_000;
}

export function evaluatePostClosePipeExchange(input: {
  readonly existing: BlindPipePairState | undefined;
  readonly prevLastSyncedAtA: string | null;
  readonly prevLastSyncedAtB: string | null;
  readonly curLastSyncedAtA: string | null;
  readonly curLastSyncedAtB: string | null;
  readonly prevFeedSeqA: number | null;
  readonly prevFeedSeqB: number | null;
  readonly curFeedSeqA: number | null;
  readonly curFeedSeqB: number | null;
  readonly nowMs: number;
}): BlindPipePairState {
  // Confirm exchange solely from per-peer server sync timestamps; a local ledger write
  // advancing feedSeq during a failed pipe must not suppress failure backoff.
  const exchangeConfirmed =
    input.curLastSyncedAtA !== input.prevLastSyncedAtA ||
    input.curLastSyncedAtB !== input.prevLastSyncedAtB;
  if (exchangeConfirmed) {
    return {
      lastSyncedAt: input.existing?.lastSyncedAt ?? input.nowMs,
      lastSyncedFeedSeqA: input.curFeedSeqA,
      lastSyncedFeedSeqB: input.curFeedSeqB,
      lastSyncedGenA: input.existing?.lastSyncedGenA ?? -1,
      lastSyncedGenB: input.existing?.lastSyncedGenB ?? -1,
      consecutiveFailures: 0,
      nextRetryAt: input.existing?.nextRetryAt ?? input.nowMs + PIPE_MIN_COOLDOWN_MS,
    };
  }
  const failures = (input.existing?.consecutiveFailures ?? 0) + 1;
  return {
    lastSyncedAt: input.existing?.lastSyncedAt ?? 0,
    lastSyncedFeedSeqA: input.prevFeedSeqA,
    lastSyncedFeedSeqB: input.prevFeedSeqB,
    lastSyncedGenA: input.existing?.lastSyncedGenA ?? -1,
    lastSyncedGenB: input.existing?.lastSyncedGenB ?? -1,
    consecutiveFailures: failures,
    nextRetryAt: input.nowMs + computeBlindPipeFailureBackoffMs(failures),
  };
}

export function shouldOpenBlindPipe(input: {
  readonly pairKey: string;
  readonly state: BlindPipePairState | undefined;
  readonly feedSeqA: number | null;
  readonly feedSeqB: number | null;
  readonly genA: number;
  readonly genB: number;
  readonly nowMs: number;
  readonly forceSweep?: boolean;
}): boolean {
  const { state, nowMs } = input;
  if (state === undefined) return true;
  if (nowMs < state.nextRetryAt) return false;
  if (input.forceSweep === true) return true;
  if (state.consecutiveFailures > 0) return true;
  if (input.genA !== state.lastSyncedGenA || input.genB !== state.lastSyncedGenB) {
    return true;
  }
  if (input.feedSeqA !== null && input.feedSeqA !== state.lastSyncedFeedSeqA) {
    return true;
  }
  if (input.feedSeqB !== null && input.feedSeqB !== state.lastSyncedFeedSeqB) {
    return true;
  }
  // Legacy servers without `feedSeq` fall back to periodic sweeps instead of waiting 15 minutes.
  if (input.feedSeqA === null || input.feedSeqB === null) {
    return nowMs - state.lastSyncedAt >= LEGACY_PIPE_POLL_MS;
  }
  const antiEntropyInterval = PIPE_ANTI_ENTROPY_MS + pairAntiEntropyJitterMs(input.pairKey);
  return nowMs - state.lastSyncedAt >= antiEntropyInterval;
}

export function serializeSyncTransportNodes(nodes: ReadonlyArray<ConnectedSyncNode>): string {
  return nodes
    .map((node) => {
      const disconnected = Array.from(node.disconnectedPeerMemberIds).toSorted().join(",");
      const synced = Array.from(node.peerLastSyncedAt.entries())
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([id, ts]) => `${id}=${ts ?? ""}`)
        .join(",");
      return [
        node.environmentId,
        node.profileId,
        node.memberId,
        node.isPrimaryLocal ? "1" : "0",
        node.isSshTunnel ? "1" : "0",
        node.loopbackHttpUrl ?? "",
        node.offersPipe ? "1" : "0",
        node.feedSeq === null ? "" : String(node.feedSeq),
        String(node.generation),
        node.isRefreshing ? "1" : "0",
        disconnected,
        synced,
      ].join("|");
    })
    .join("\n");
}

function isLoopbackHttpUrl(raw: string | null): boolean {
  if (raw === null) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return false;
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

const syncTransportNodesAtom = Atom.make((get): ReadonlyArray<ConnectedSyncNode> => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  const localDisabled = isLocalEnvironmentDisabled();
  const nodes: ConnectedSyncNode[] = [];

  for (const [environmentId, presentation] of presentations.entries()) {
    if (presentation.connection.phase !== "connected") continue;
    if (!offersProfileSync(presentation.serverConfig)) continue;
    const statusResult = get(profileSyncEnvironment.status({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(statusResult)) continue;
    const { profileId, memberId } = statusResult.value;
    if (profileId === null || memberId === null) continue;

    const membersResult = get(profileSyncEnvironment.members({ environmentId, input: {} }));
    const disconnectedPeerMemberIds = new Set<ProfileMemberId>();
    const peerLastSyncedAt = new Map<ProfileMemberId, string | null>();
    if (AsyncResult.isSuccess(membersResult)) {
      for (const member of membersResult.value.members) {
        if (!member.isSelf && member.status === "active") {
          peerLastSyncedAt.set(member.memberId, member.lastSyncedAt);
        }
        const directlyReachable =
          member.transport === "direct" ||
          member.transport === "ssh" ||
          (member.transport === undefined && member.connected);
        if (!member.isSelf && member.status === "active" && !directlyReachable) {
          disconnectedPeerMemberIds.add(member.memberId);
        }
      }
    }

    const prepared = get(environmentSession.preparedConnectionValueAtom(environmentId));
    const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
    const isSshTunnel = Option.isSome(prepared)
      ? prepared.value.target._tag === "SshConnectionTarget"
      : presentation.entry.target._tag === "SshConnectionTarget";
    const connectionState = get(environmentCatalog.stateAtom(environmentId));
    const generation = AsyncResult.isSuccess(connectionState)
      ? connectionState.value.generation
      : 0;

    nodes.push({
      environmentId,
      profileId,
      memberId,
      isPrimaryLocal: !localDisabled && environmentId === primaryId,
      isSshTunnel,
      loopbackHttpUrl: isLoopbackHttpUrl(httpBaseUrl) ? httpBaseUrl : null,
      offersPipe: offersProfilePipe(presentation.serverConfig),
      feedSeq: statusResult.value.feedSeq ?? null,
      generation,
      isRefreshing: AsyncResult.isWaiting(statusResult) || AsyncResult.isWaiting(membersResult),
      disconnectedPeerMemberIds,
      peerLastSyncedAt,
    });
  }

  return nodes;
}).pipe(Atom.withLabel("web-profile-sync:transport-nodes"));

/**
 * Coordinates SSH tunnel `offerRoute` (RAM-only loopback peering) and remote-only Blind SIGMA-I
 * Pipes bridged opaquely through the Desktop main process.
 */
export function startProfileSyncTransportCoordinator(): () => void {
  let disposed = false;
  let running = false;
  let pendingRun = false;
  let pendingForceSweep = false;
  let pendingRefreshPipeStatuses = false;
  let policyChecked = false;
  let syncAllowed = true;
  let lastNodesSignature = "";
  const lastOfferedAt = new Map<string, number>();
  const activePipesByPair = new Map<
    string,
    {
      readonly pipeId: string;
      readonly envA: EnvironmentId;
      readonly envB: EnvironmentId;
      readonly prevLastSyncedAtA: string | null;
      readonly prevLastSyncedAtB: string | null;
      readonly prevFeedSeqA: number | null;
      readonly prevFeedSeqB: number | null;
    }
  >();
  // Tracks pairs whose one-shot pipe just finished so the next post-close refresh verifies actual
  // server-side sync completion and updates `lastSyncedFeedSeqA/B` (or backs off on incomplete drop).
  const pendingPostSyncCapturePairs = new Map<
    string,
    {
      readonly prevLastSyncedAtA: string | null;
      readonly prevLastSyncedAtB: string | null;
      readonly prevFeedSeqA: number | null;
      readonly prevFeedSeqB: number | null;
    }
  >();
  const pipeStateByPair = new Map<string, BlindPipePairState>();
  const lastObservedSettingsRef = new Map<EnvironmentId, unknown>();
  const postConnectTimers = new Set<ReturnType<typeof setTimeout>>();

  const refreshEnvStatus = (environmentId: EnvironmentId, includeMembers = false) => {
    appAtomRegistry.refresh(profileSyncEnvironment.status({ environmentId, input: {} }));
    if (includeMembers) {
      appAtomRegistry.refresh(profileSyncEnvironment.members({ environmentId, input: {} }));
    }
  };

  const schedulePostConnectCheck = () => {
    const handle = setTimeout(() => {
      postConnectTimers.delete(handle);
      if (!disposed) {
        void syncOnce();
      }
    }, PIPE_POST_CONNECT_CHECK_MS);
    postConnectTimers.add(handle);
  };

  const checkPolicy = async (): Promise<boolean> => {
    if (policyChecked) return syncAllowed;
    const getPolicy = window.desktopBridge?.getSyncPolicy;
    if (!getPolicy) {
      policyChecked = true;
      syncAllowed = true;
      return true;
    }
    try {
      const result = await getPolicy();
      policyChecked = true;
      syncAllowed = result.enabled;
    } catch {
      syncAllowed = false;
      return false;
    }
    return syncAllowed;
  };

  const pairKeyOf = (a: EnvironmentId, b: EnvironmentId) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

  const syncOnce = async (opts?: {
    readonly forceSweep?: boolean;
    readonly refreshPipeStatuses?: boolean;
  }) => {
    if (disposed) return;
    if (running) {
      pendingRun = true;
      if (opts?.forceSweep === true) pendingForceSweep = true;
      if (opts?.refreshPipeStatuses === true) pendingRefreshPipeStatuses = true;
      return;
    }
    running = true;
    try {
      if (!(await checkPolicy()) || disposed) return;

      const nodes = appAtomRegistry.get(syncTransportNodesAtom);
      lastNodesSignature = serializeSyncTransportNodes(nodes);
      const localNode = nodes.find((node) => node.isPrimaryLocal) ?? null;
      const now = Date.now();

      // Prune stale offered routes so SSH tunnel restarts on a new port re-offer immediately.
      const activeRouteKeys = new Set<string>();
      if (localNode !== null) {
        for (const remote of nodes) {
          if (remote.environmentId === localNode.environmentId) continue;
          if (remote.profileId !== localNode.profileId) continue;
          if (!remote.isSshTunnel || remote.loopbackHttpUrl === null) continue;
          activeRouteKeys.add(
            `${localNode.environmentId}:${remote.memberId}:${remote.loopbackHttpUrl}`,
          );
        }
      }
      for (const routeKey of lastOfferedAt.keys()) {
        if (!activeRouteKeys.has(routeKey)) {
          lastOfferedAt.delete(routeKey);
        }
      }

      // 1. Topology 2: offer SSH loopback tunnel route to local server (RAM-only on server).
      const offeredPairs = new Set<string>();
      if (
        localNode !== null &&
        readEnvironmentScope(localNode.environmentId, AuthSettingsWriteScope)
      ) {
        for (const remote of nodes) {
          if (disposed) return;
          if (remote.environmentId === localNode.environmentId) continue;
          if (remote.profileId !== localNode.profileId) continue;
          if (!remote.isSshTunnel || remote.loopbackHttpUrl === null) continue;
          const routeKey = `${localNode.environmentId}:${remote.memberId}:${remote.loopbackHttpUrl}`;
          const lastAt = lastOfferedAt.get(routeKey) ?? 0;
          if (now - lastAt < OFFER_ROUTE_REFRESH_MS) {
            offeredPairs.add(pairKeyOf(localNode.environmentId, remote.environmentId));
            continue;
          }
          const result = await runAtomCommand(
            appAtomRegistry,
            profileSyncEnvironment.offerRoute,
            {
              environmentId: localNode.environmentId,
              input: {
                memberId: remote.memberId,
                url: remote.loopbackHttpUrl,
                ttlMs: OFFER_ROUTE_TTL_MS,
              },
            },
            { reportFailure: false },
          );
          if (AsyncResult.isSuccess(result)) {
            lastOfferedAt.set(routeKey, Date.now());
            offeredPairs.add(pairKeyOf(localNode.environmentId, remote.environmentId));
          }
        }
      }

      // 2. Topology 3: Remote-only / NAT Blind SIGMA-I Pipe via Desktop main process.
      const pipeBridge = window.desktopBridge?.profilePipe;
      if (pipeBridge !== undefined && !disposed) {
        const hasPotentialPipePairs = nodes.length >= 2;
        const envsToRefreshStatus = new Set<EnvironmentId>();
        const envsToRefreshMembers = new Set<EnvironmentId>();
        if (activePipesByPair.size > 0) {
          try {
            const livePipes = await pipeBridge.list();
            const livePipeIds = new Set(livePipes.map((pipe) => pipe.pipeId));
            for (const [pairKey, active] of activePipesByPair.entries()) {
              if (!livePipeIds.has(active.pipeId)) {
                activePipesByPair.delete(pairKey);
                // Refresh status + members once the one-shot pipe closes to confirm server-side
                // replication completed and capture settled post-sync `feedSeq` values.
                pendingPostSyncCapturePairs.set(pairKey, {
                  prevLastSyncedAtA: active.prevLastSyncedAtA,
                  prevLastSyncedAtB: active.prevLastSyncedAtB,
                  prevFeedSeqA: active.prevFeedSeqA,
                  prevFeedSeqB: active.prevFeedSeqB,
                });
                envsToRefreshStatus.add(active.envA);
                envsToRefreshStatus.add(active.envB);
                envsToRefreshMembers.add(active.envA);
                envsToRefreshMembers.add(active.envB);
              }
            }
          } catch {}
          if (disposed) return;
        }

        const eligiblePairs = new Set<string>();
        const eligiblePipeEnvIds = new Set<EnvironmentId>();
        const localDisabled = isLocalEnvironmentDisabled();
        if (hasPotentialPipePairs) {
          for (let i = 0; i < nodes.length; i += 1) {
            for (let j = i + 1; j < nodes.length; j += 1) {
              if (disposed) return;
              const left = nodes[i]!;
              const right = nodes[j]!;
              if (left.profileId !== right.profileId) continue;
              if (!left.offersPipe || !right.offersPipe) continue;
              if (
                !readEnvironmentScope(left.environmentId, AuthAccessWriteScope) ||
                !readEnvironmentScope(right.environmentId, AuthAccessWriteScope)
              ) {
                continue;
              }
              const needsPipe = localDisabled
                ? left.disconnectedPeerMemberIds.has(right.memberId) ||
                  right.disconnectedPeerMemberIds.has(left.memberId)
                : left.disconnectedPeerMemberIds.has(right.memberId) &&
                  right.disconnectedPeerMemberIds.has(left.memberId);
              if (!needsPipe) continue;

              // Deterministic initiator convention: smaller memberId is endpointA.
              const [first, second] =
                left.memberId < right.memberId ? [left, right] : [right, left];
              const pairKey = pairKeyOf(first.environmentId, second.environmentId);
              if (offeredPairs.has(pairKey)) continue;
              eligiblePairs.add(pairKey);
              eligiblePipeEnvIds.add(first.environmentId);
              eligiblePipeEnvIds.add(second.environmentId);

              if (activePipesByPair.has(pairKey)) continue;

              // Verify server-side sync completion and absorb settled post-sync feedSeq values
              // once a pipe closes; apply failure backoff if neither server recorded a sync.
              const pendingCapture = pendingPostSyncCapturePairs.get(pairKey);
              if (pendingCapture !== undefined) {
                // Wait until BOTH endpoints' status + members refreshes have settled before
                // evaluating sync completion and capturing settled post-sync feedSeq values.
                if (
                  first.isRefreshing ||
                  second.isRefreshing ||
                  envsToRefreshStatus.has(first.environmentId) ||
                  envsToRefreshStatus.has(second.environmentId)
                ) {
                  continue;
                }
                pendingPostSyncCapturePairs.delete(pairKey);
                const curLastSyncedA = first.peerLastSyncedAt.get(second.memberId) ?? null;
                const curLastSyncedB = second.peerLastSyncedAt.get(first.memberId) ?? null;
                pipeStateByPair.set(
                  pairKey,
                  evaluatePostClosePipeExchange({
                    existing: pipeStateByPair.get(pairKey),
                    prevLastSyncedAtA: pendingCapture.prevLastSyncedAtA,
                    prevLastSyncedAtB: pendingCapture.prevLastSyncedAtB,
                    curLastSyncedAtA: curLastSyncedA,
                    curLastSyncedAtB: curLastSyncedB,
                    prevFeedSeqA: pendingCapture.prevFeedSeqA,
                    prevFeedSeqB: pendingCapture.prevFeedSeqB,
                    curFeedSeqA: first.feedSeq,
                    curFeedSeqB: second.feedSeq,
                    nowMs: Date.now(),
                  }),
                );
                continue;
              }

              const prevState = pipeStateByPair.get(pairKey);
              if (
                !shouldOpenBlindPipe({
                  pairKey,
                  state: prevState,
                  feedSeqA: first.feedSeq,
                  feedSeqB: second.feedSeq,
                  genA: first.generation,
                  genB: second.generation,
                  nowMs: now,
                  ...(opts?.forceSweep === true ? { forceSweep: true } : {}),
                })
              ) {
                continue;
              }

              const recordFailure = () => {
                const failures = (prevState?.consecutiveFailures ?? 0) + 1;
                const failAt = Date.now();
                pipeStateByPair.set(pairKey, {
                  lastSyncedAt: prevState?.lastSyncedAt ?? 0,
                  lastSyncedFeedSeqA: prevState?.lastSyncedFeedSeqA ?? null,
                  lastSyncedFeedSeqB: prevState?.lastSyncedFeedSeqB ?? null,
                  lastSyncedGenA: prevState?.lastSyncedGenA ?? -1,
                  lastSyncedGenB: prevState?.lastSyncedGenB ?? -1,
                  consecutiveFailures: failures,
                  nextRetryAt: failAt + computeBlindPipeFailureBackoffMs(failures),
                });
              };

              const [wsUrlA, wsUrlB] = await Promise.all([
                mintProfilePipeWebSocketUrl(first.environmentId, second.memberId),
                mintProfilePipeWebSocketUrl(second.environmentId, first.memberId),
              ]);
              if (disposed) return;
              if (wsUrlA === null || wsUrlB === null) {
                recordFailure();
                continue;
              }

              try {
                const status = await pipeBridge.connect({
                  profileId: first.profileId,
                  endpointA: {
                    environmentId: first.environmentId,
                    memberId: first.memberId,
                    wsUrl: wsUrlA,
                  },
                  endpointB: {
                    environmentId: second.environmentId,
                    memberId: second.memberId,
                    wsUrl: wsUrlB,
                  },
                });
                if (disposed) {
                  void pipeBridge.disconnect(status.pipeId).catch(() => undefined);
                  return;
                }
                const connectedAt = Date.now();
                activePipesByPair.set(pairKey, {
                  pipeId: status.pipeId,
                  envA: first.environmentId,
                  envB: second.environmentId,
                  prevLastSyncedAtA: first.peerLastSyncedAt.get(second.memberId) ?? null,
                  prevLastSyncedAtB: second.peerLastSyncedAt.get(first.memberId) ?? null,
                  prevFeedSeqA: first.feedSeq,
                  prevFeedSeqB: second.feedSeq,
                });
                pipeStateByPair.set(pairKey, {
                  lastSyncedAt: connectedAt,
                  lastSyncedFeedSeqA: first.feedSeq,
                  lastSyncedFeedSeqB: second.feedSeq,
                  lastSyncedGenA: first.generation,
                  lastSyncedGenB: second.generation,
                  consecutiveFailures: prevState?.consecutiveFailures ?? 0,
                  nextRetryAt: connectedAt + PIPE_MIN_COOLDOWN_MS,
                });
                schedulePostConnectCheck();
              } catch {
                recordFailure();
              }
            }
          }
        }

        // Refresh lightweight `profileSync.status` ONLY for Topology 3 blind-pipe-eligible peers
        // on periodic ticks so remote/non-settings `feedSeq` advances are discovered within 30s
        // without opening idle pipes or polling solo/direct environments. Also recover any
        // connected profile-sync environment whose status/members query is stuck in Failure.
        if (opts?.refreshPipeStatuses === true) {
          for (const envId of eligiblePipeEnvIds) {
            envsToRefreshStatus.add(envId);
          }
          const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
          for (const [envId, presentation] of presentations.entries()) {
            if (presentation.connection.phase !== "connected") continue;
            if (!offersProfileSync(presentation.serverConfig)) continue;
            const statusResult = appAtomRegistry.get(
              profileSyncEnvironment.status({ environmentId: envId, input: {} }),
            );
            const membersResult = appAtomRegistry.get(
              profileSyncEnvironment.members({ environmentId: envId, input: {} }),
            );
            if (AsyncResult.isFailure(statusResult)) {
              envsToRefreshStatus.add(envId);
            }
            if (AsyncResult.isFailure(membersResult)) {
              envsToRefreshStatus.add(envId);
              envsToRefreshMembers.add(envId);
            }
          }
        }
        for (const envId of envsToRefreshStatus) {
          refreshEnvStatus(envId, envsToRefreshMembers.has(envId));
        }

        // Disconnect pipes and clear state for pairs whose environments disconnected or became direct.
        for (const [pairKey, active] of activePipesByPair.entries()) {
          if (eligiblePairs.has(pairKey)) continue;
          activePipesByPair.delete(pairKey);
          pendingPostSyncCapturePairs.delete(pairKey);
          void pipeBridge.disconnect(active.pipeId).catch(() => undefined);
        }
        for (const pairKey of pipeStateByPair.keys()) {
          if (!eligiblePairs.has(pairKey)) {
            pipeStateByPair.delete(pairKey);
            pendingPostSyncCapturePairs.delete(pairKey);
          }
        }
      }
    } finally {
      running = false;
      if (!disposed && pendingRun) {
        const nextForce = pendingForceSweep;
        const nextRefresh = pendingRefreshPipeStatuses;
        pendingRun = false;
        pendingForceSweep = false;
        pendingRefreshPipeStatuses = false;
        void syncOnce({
          ...(nextForce ? { forceSweep: true } : {}),
          ...(nextRefresh ? { refreshPipeStatuses: true } : {}),
        });
      }
    }
  };

  const unsubscribeNodes = appAtomRegistry.subscribe(syncTransportNodesAtom, (nodes) => {
    const nextSignature = serializeSyncTransportNodes(nodes);
    if (nextSignature === lastNodesSignature) return;
    void syncOnce();
  });
  // When any connected environment's streamed `serverConfig.settings` updates, immediately refresh
  // its `profileSync.status` so Topology 3 blind pipes react to `feedSeq` advances in < 1s.
  const unsubscribePresentations = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    (presentations) => {
      const seen = new Set<EnvironmentId>();
      for (const [environmentId, presentation] of presentations.entries()) {
        if (presentation.connection.phase !== "connected") continue;
        if (!offersProfileSync(presentation.serverConfig)) continue;
        seen.add(environmentId);
        const settingsRef = presentation.serverConfig?.settings;
        if (
          lastObservedSettingsRef.has(environmentId) &&
          lastObservedSettingsRef.get(environmentId) !== settingsRef
        ) {
          refreshEnvStatus(environmentId);
        }
        lastObservedSettingsRef.set(environmentId, settingsRef);
      }
      for (const envId of lastObservedSettingsRef.keys()) {
        if (!seen.has(envId)) {
          lastObservedSettingsRef.delete(envId);
        }
      }
    },
  );
  const handleOnline = () => {
    void syncOnce({ forceSweep: true, refreshPipeStatuses: true });
  };
  if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
  }
  const timer = setInterval(() => {
    void syncOnce({ refreshPipeStatuses: true });
  }, COORDINATOR_POLL_MS);

  void syncOnce();

  return () => {
    disposed = true;
    clearInterval(timer);
    for (const handle of postConnectTimers) {
      clearTimeout(handle);
    }
    postConnectTimers.clear();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
    }
    unsubscribeNodes();
    unsubscribePresentations();
    const pipeBridge = window.desktopBridge?.profilePipe;
    if (pipeBridge !== undefined) {
      for (const active of activePipesByPair.values()) {
        void pipeBridge.disconnect(active.pipeId).catch(() => undefined);
      }
    }
    activePipesByPair.clear();
    pendingPostSyncCapturePairs.clear();
    pipeStateByPair.clear();
    lastObservedSettingsRef.clear();
  };
}
