import type {
  EnvironmentId,
  ProfileMemberId,
  ProfileSyncMemberSummary,
  ProfileSyncPendingApproval,
  ProfileSyncStatus,
} from "@onicode/contracts";

export type MemberTransportKind = "direct" | "ssh" | "pipe" | "relay" | "offline";

const RECENT_SYNC_WINDOW_MS = 15 * 60 * 1000;

export interface ProfileSyncHealthSummary {
  readonly activeMemberCount: number;
  readonly reachablePeerCount: number;
  readonly totalPeerCount: number;
  readonly allPeersReachable: boolean;
}

/**
 * Derives human-accurate sync health. Desktop-piped or recently-reconciled peers do not keep
 * persistent idle direct sockets open, so counting only `connectedPeerCount` falsely reports `0/1`.
 */
export function deriveProfileSyncHealth(
  status: Pick<
    ProfileSyncStatus,
    "memberCount" | "connectedPeerCount" | "relay" | "relayUsable" | "lastReconciledAt"
  >,
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  nowMs: number = Date.now(),
): ProfileSyncHealthSummary {
  const activeMembers = members.filter((member) => member.status === "active");
  const activeMemberCount = Math.max(status.memberCount, activeMembers.length);
  const peers = activeMembers.filter((member) => !member.isSelf);
  const totalPeerCount = Math.max(0, activeMemberCount - 1);
  if (totalPeerCount === 0) {
    return {
      activeMemberCount,
      reachablePeerCount: 0,
      totalPeerCount: 0,
      allPeersReachable: true,
    };
  }
  const relayEnabled = status.relay?.enabled === true && status.relayUsable !== false;
  let reachablePeerCount = 0;
  for (const peer of peers) {
    const recentlySynced =
      peer.lastSyncedAt !== null &&
      !Number.isNaN(Date.parse(peer.lastSyncedAt)) &&
      nowMs - Date.parse(peer.lastSyncedAt) <= RECENT_SYNC_WINDOW_MS;
    if (
      peer.connected ||
      connectedEnvironmentIds.has(peer.environmentId) ||
      recentlySynced ||
      relayEnabled
    ) {
      reachablePeerCount += 1;
    }
  }
  reachablePeerCount = Math.max(
    reachablePeerCount,
    Math.min(totalPeerCount, status.connectedPeerCount),
  );
  return {
    activeMemberCount,
    reachablePeerCount,
    totalPeerCount,
    allPeersReachable: reachablePeerCount >= totalPeerCount,
  };
}

export type ProfileSyncBannerState = "none" | "disconnected_peers" | "relay_unusable";

/**
 * Classifies whether Synced Machines should surface a disconnected-peers warning or a separate
 * "relay configured but unusable" warning (e.g. S3 enabled in ledger without local approval/creds).
 */
export function deriveProfileSyncBannerState(
  status: Pick<
    ProfileSyncStatus,
    "memberCount" | "connectedPeerCount" | "relay" | "relayUsable" | "lastReconciledAt"
  >,
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  nowMs: number = Date.now(),
): ProfileSyncBannerState {
  if (status.relay !== null && status.relay.enabled && status.relayUsable === false) {
    return "relay_unusable";
  }
  if (
    status.memberCount > 1 &&
    status.connectedPeerCount === 0 &&
    (status.relay === null || !status.relay.enabled)
  ) {
    const peers = members.filter((member) => member.status === "active" && !member.isSelf);
    const anyPeerConnectedOrRecent = peers.some((peer) => {
      if (peer.connected || connectedEnvironmentIds.has(peer.environmentId)) return true;
      if (peer.lastSyncedAt === null) return false;
      const parsed = Date.parse(peer.lastSyncedAt);
      return !Number.isNaN(parsed) && nowMs - parsed <= RECENT_SYNC_WINDOW_MS;
    });
    if (!anyPeerConnectedOrRecent) {
      return "disconnected_peers";
    }
  }
  return "none";
}

/** Formats an internal `(ns, key)` machine override pair into a clean human-readable label. */
export function humanizeMachineOverrideKey(ns: string, key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  const titled = words.length > 0 ? words[0]!.toUpperCase() + words.slice(1).toLowerCase() : key;
  switch (ns) {
    case "settings":
      return titled;
    case "mcp-switch":
      return `MCP server: ${key}`;
    case "provider":
    case "provider-exec":
      return `Provider: ${key}`;
    case "repo-settings":
      return `Repo setting: ${key}`;
    default:
      return `${ns}: ${titled}`;
  }
}

export interface GroupedPendingApproval {
  readonly groupKey: string;
  readonly approval: ProfileSyncPendingApproval;
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

/** Deduplicates identical Class B approvals across machines into one card with per-machine targets. */
export function groupPendingApprovalsAcrossMachines(
  buckets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly approvals: ReadonlyArray<ProfileSyncPendingApproval>;
  }>,
): ReadonlyArray<GroupedPendingApproval> {
  const groups = new Map<
    string,
    {
      readonly approval: ProfileSyncPendingApproval;
      readonly machines: Array<{ readonly environmentId: EnvironmentId; readonly label: string }>;
    }
  >();
  for (const bucket of buckets) {
    for (const approval of bucket.approvals) {
      const groupKey = `${approval.ns}:${approval.key}:${approval.execHash}`;
      const existing = groups.get(groupKey);
      if (existing) {
        if (!existing.machines.some((m) => m.environmentId === bucket.environmentId)) {
          existing.machines.push({ environmentId: bucket.environmentId, label: bucket.label });
        }
      } else {
        groups.set(groupKey, {
          approval,
          machines: [{ environmentId: bucket.environmentId, label: bucket.label }],
        });
      }
    }
  }
  return Array.from(groups.entries()).map(([groupKey, entry]) => ({
    groupKey,
    approval: entry.approval,
    machines: entry.machines,
  }));
}

export function inferMemberTransport(
  member: Pick<ProfileSyncMemberSummary, "connected" | "origins" | "transport">,
  relayEnabled: boolean,
): MemberTransportKind {
  if (member.transport !== undefined) {
    if (member.transport === "offline" && relayEnabled) return "relay";
    return member.transport;
  }
  if (!member.connected) {
    return relayEnabled ? "relay" : "offline";
  }
  const hasLoopback = member.origins.some((origin) => {
    try {
      const host = new URL(origin).hostname;
      return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    } catch {
      return false;
    }
  });
  if (hasLoopback) return "ssh";
  if (member.origins.length === 0) return "pipe";
  return "direct";
}

/**
 * Active members admitted by `targetMemberId` that would lose endorsement unless explicitly
 * checked in `keepAdmitted` during removal.
 */
export function admittedChildrenOf(
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  targetMemberId: ProfileMemberId,
): ReadonlyArray<ProfileSyncMemberSummary> {
  return members.filter(
    (candidate) =>
      candidate.memberId !== targetMemberId &&
      candidate.status === "active" &&
      candidate.admittedBy.includes(targetMemberId),
  );
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function downloadEncryptedProfileBackup(bytesBase64: string, profileName: string): void {
  const bytes = decodeBase64ToBytes(bytesBase64);
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const safeName =
    profileName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-|-$/g, "") || "onicode-profile";
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeName}.oniprofile.enc`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export async function readFileAsBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  return encodeBytesToBase64(new Uint8Array(buffer));
}

export function parseRepoPromptAttention(detail: string): {
  readonly projectId?: string;
  readonly repoScopeKey?: string;
} {
  try {
    const parsed: unknown = JSON.parse(detail);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      return {
        ...(typeof record.projectId === "string" ? { projectId: record.projectId } : {}),
        ...(typeof record.repoScopeKey === "string" ? { repoScopeKey: record.repoScopeKey } : {}),
      };
    }
  } catch {}
  return {};
}
