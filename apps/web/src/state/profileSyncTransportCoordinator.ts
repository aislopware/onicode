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

interface ConnectedSyncNode {
  readonly environmentId: EnvironmentId;
  readonly profileId: ProfileId;
  readonly memberId: ProfileMemberId;
  readonly isPrimaryLocal: boolean;
  readonly isSshTunnel: boolean;
  readonly loopbackHttpUrl: string | null;
  readonly offersPipe: boolean;
  readonly disconnectedPeerMemberIds: ReadonlySet<ProfileMemberId>;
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
    if (AsyncResult.isSuccess(membersResult)) {
      for (const member of membersResult.value.members) {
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

    nodes.push({
      environmentId,
      profileId,
      memberId,
      isPrimaryLocal: !localDisabled && environmentId === primaryId,
      isSshTunnel,
      loopbackHttpUrl: isLoopbackHttpUrl(httpBaseUrl) ? httpBaseUrl : null,
      offersPipe: offersProfilePipe(presentation.serverConfig),
      disconnectedPeerMemberIds,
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
  let policyChecked = false;
  let syncAllowed = true;
  const lastOfferedAt = new Map<string, number>();
  const activePipesByPair = new Map<string, string>();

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

  const syncOnce = async () => {
    if (disposed || running) return;
    running = true;
    try {
      if (!(await checkPolicy()) || disposed) return;

      const nodes = appAtomRegistry.get(syncTransportNodesAtom);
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
        try {
          const livePipes = await pipeBridge.list();
          const livePipeIds = new Set(livePipes.map((pipe) => pipe.pipeId));
          for (const [pairKey, pipeId] of activePipesByPair.entries()) {
            if (!livePipeIds.has(pipeId)) {
              activePipesByPair.delete(pairKey);
            }
          }
        } catch {}
        if (disposed) return;

        const desiredPairs = new Set<string>();
        const localDisabled = isLocalEnvironmentDisabled();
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
            const [first, second] = left.memberId < right.memberId ? [left, right] : [right, left];
            const pairKey = pairKeyOf(first.environmentId, second.environmentId);
            if (offeredPairs.has(pairKey)) continue;
            desiredPairs.add(pairKey);

            if (activePipesByPair.has(pairKey)) continue;

            const [wsUrlA, wsUrlB] = await Promise.all([
              mintProfilePipeWebSocketUrl(first.environmentId, second.memberId),
              mintProfilePipeWebSocketUrl(second.environmentId, first.memberId),
            ]);
            if (disposed || wsUrlA === null || wsUrlB === null) continue;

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
              activePipesByPair.set(pairKey, status.pipeId);
            } catch {}
          }
        }

        // Disconnect pipes whose environments disconnected or no longer share a profile.
        for (const [pairKey, pipeId] of activePipesByPair.entries()) {
          if (desiredPairs.has(pairKey)) continue;
          activePipesByPair.delete(pairKey);
          void pipeBridge.disconnect(pipeId).catch(() => undefined);
        }
      }
    } finally {
      running = false;
    }
  };

  const unsubscribe = appAtomRegistry.subscribe(syncTransportNodesAtom, () => {
    void syncOnce();
  });
  const timer = setInterval(() => {
    void syncOnce();
  }, COORDINATOR_POLL_MS);

  void syncOnce();

  return () => {
    disposed = true;
    clearInterval(timer);
    unsubscribe();
    const pipeBridge = window.desktopBridge?.profilePipe;
    if (pipeBridge !== undefined) {
      for (const pipeId of activePipesByPair.values()) {
        void pipeBridge.disconnect(pipeId).catch(() => undefined);
      }
    }
    activePipesByPair.clear();
  };
}
