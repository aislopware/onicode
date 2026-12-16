import * as DateTime from "effect/DateTime";
import type {
  EnvironmentId,
  ProfileMemberId,
  ProfileSyncMemberSummary,
  ProfileSyncPendingApproval,
  ProfileSyncStatus,
} from "@onicode/contracts";

export type MemberTransportKind = "direct" | "ssh" | "pipe" | "relay" | "offline";

const RECENT_SYNC_WINDOW_MS = 20 * 60 * 1000;

export interface ProfileSyncHealthSummary {
  readonly activeMemberCount: number;
  readonly reachablePeerCount: number;
  readonly totalPeerCount: number;
  readonly allPeersReachable: boolean;
}

/**
 * Derives human-accurate sync health across desktop, web, command palette, and mobile.
 * Desktop-piped or recently-reconciled peers do not keep persistent idle direct sockets open,
 * so counting only `connectedPeerCount` falsely reports `0/1` or "Offline" beneath "Synced".
 */
export function deriveProfileSyncHealth(
  status: Pick<
    ProfileSyncStatus,
    "memberCount" | "connectedPeerCount" | "relay" | "relayUsable" | "lastReconciledAt"
  >,
  members: ReadonlyArray<ProfileSyncMemberSummary>,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): ProfileSyncHealthSummary {
  const activeMembers = members.filter((member) => member.status === "active");
  const selfActive = members.length === 0 || activeMembers.some((member) => member.isSelf);
  const activeMemberCount = Math.max(status.memberCount, activeMembers.length);
  const peers = activeMembers.filter((member) => !member.isSelf);
  const totalPeerCount = Math.max(
    peers.length,
    Math.max(0, activeMemberCount - (selfActive ? 1 : 0)),
  );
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
  reachablePeerCount = Math.min(
    totalPeerCount,
    Math.max(reachablePeerCount, Math.min(totalPeerCount, status.connectedPeerCount)),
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
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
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
    case "settings-exec":
      return titled;
    case "mcp":
    case "mcp-switch":
      return `MCP server: ${key}`;
    case "provider":
    case "provider-exec":
      return `Provider: ${key}`;
    case "provider-pool":
      return `Account pool: ${key}`;
    case "model-pref":
      return `Model preferences: ${key}`;
    case "model-favorite":
      return `Favorite model: ${key}`;
    case "repo-settings":
    case "repo-exec":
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

export function isMemberReachable(
  member: Pick<ProfileSyncMemberSummary, "connected" | "environmentId" | "lastSyncedAt">,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  relayEnabled: boolean,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  if (member.connected || connectedEnvironmentIds.has(member.environmentId) || relayEnabled) {
    return true;
  }
  if (member.lastSyncedAt === null) return false;
  const parsed = Date.parse(member.lastSyncedAt);
  return !Number.isNaN(parsed) && nowMs - parsed <= RECENT_SYNC_WINDOW_MS;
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

/**
 * Matches a profile sync machine override record `(ns, key)` against a top-level `ServerSettings`
 * key across both scalar `settings` and structured namespaces (`model-pref`, `model-favorite`,
 * `mcp`, `provider`, `settings-exec`, `device-host`, etc.).
 */
export function machineOverrideMatchesServerSettingKey(
  record: { readonly ns: string; readonly key: string },
  settingKey: string,
): boolean {
  switch (record.ns) {
    case "settings":
      return (
        record.key === settingKey ||
        (settingKey === "sourceControlHosts" && record.key.startsWith("sourceControlHost."))
      );
    case "settings-exec":
      return (
        (settingKey === "observability" && record.key === "otlpUrls") ||
        (settingKey === "cloudSpeechCredentials" && record.key === "cloudSpeechCredentials") ||
        (settingKey === "defaultProjectScripts" && record.key === "defaultProjectScripts")
      );
    case "theme-default":
      return (
        ((settingKey === "defaultTheme" || settingKey === "defaultThemeSetAt") &&
          record.key === "theme") ||
        ((settingKey === "defaultAppearance" || settingKey === "defaultAppearanceSetAt") &&
          record.key === "appearance")
      );
    case "model-pref":
      return settingKey === "providerModelPreferences";
    case "model-favorite":
      return settingKey === "favorites";
    case "mcp":
    case "mcp-switch":
      return settingKey === "mcpServers";
    case "provider":
    case "provider-exec":
      return settingKey === "providerInstances";
    case "provider-pool":
      return settingKey === "providerPools";
    case "text-generator":
      return settingKey === "textGenerators";
    case "usage-source":
      return settingKey === "usageLimitSources";
    case "device-host":
      return (
        (settingKey === "deviceHosts" && record.key.startsWith("ssh/")) ||
        (settingKey === "easDeviceHosts" && record.key.startsWith("eas/")) ||
        (settingKey === "farmDeviceHosts" && record.key.startsWith("farm/"))
      );
    case "source-control-exec":
      return settingKey === "sourceControlHosts";
    default:
      return false;
  }
}

/**
 * Checks whether a set of serialized `${ns}/${key}` machine override strings overlaps any of the
 * provided top-level `ServerSettings` keys.
 */
export function hasMachineOverrideForServerKeys(
  overrideKeys: ReadonlySet<string>,
  serverKeys: ReadonlyArray<string>,
): boolean {
  if (overrideKeys.size === 0 || serverKeys.length === 0) return false;
  for (const fullKey of overrideKeys) {
    const slash = fullKey.indexOf("/");
    if (slash <= 0) continue;
    const record = { ns: fullKey.slice(0, slash), key: fullKey.slice(slash + 1) };
    if (
      serverKeys.some((settingKey) => machineOverrideMatchesServerSettingKey(record, settingKey))
    ) {
      return true;
    }
  }
  return false;
}
