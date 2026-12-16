import * as DateTime from "effect/DateTime";
import type {
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
  ProfileSyncMemberDigest,
  ProfileSyncMemberProviderReadiness,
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

/** Formats an internal `(ns, key)` sync key into a clean, user-friendly label. */
export function describeSyncKey(ns: string, key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  const titled = words.length > 0 ? words[0]!.toUpperCase() + words.slice(1).toLowerCase() : key;
  switch (ns) {
    case "settings":
    case "settings-exec":
      return titled;
    case "client":
    case "client-pref":
    case "client-device":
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
    case "skill":
      return `Skill: ${key}`;
    case "plugin":
      return `Plugin: ${key}`;
    case "workflow":
      return `Workflow: ${key}`;
    case "schedule":
      return `Scheduled task: ${key}`;
    case "theme":
      return `Theme: ${key}`;
    case "theme-css":
      return `Theme CSS: ${key}`;
    case "theme-default":
      return `Default theme (${key})`;
    case "keybinding":
      return `Keybinding: ${key}`;
    case "instructions":
      return `Instructions (${key})`;
    case "issue-tracker-account":
      return `Issue tracker: ${key}`;
    case "device-host":
      return `Device host: ${key}`;
    case "text-generator":
      return `Text generator: ${key}`;
    case "usage-source":
      return `Usage source: ${key}`;
    case "source-control-exec":
      return `Source control host: ${key}`;
    case "relay":
      return `Sync relay (${key})`;
    default:
      return `${ns}: ${titled}`;
  }
}

/** Formats an internal `(ns, key)` machine override pair into a clean human-readable label. */
export function humanizeMachineOverrideKey(ns: string, key: string): string {
  return describeSyncKey(ns, key);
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

/**
 * Classifies how a member reaches the sync profile without showing misleading "Via app" badges
 * on clients that cannot bridge/pipe between peers (such as mobile).
 */
export function memberTransportDisplayKind(
  member: Pick<ProfileSyncMemberSummary, "connected" | "origins" | "transport">,
  options: {
    readonly relayEnabled: boolean;
    readonly connectedToApp: boolean;
    readonly canPipeBetweenPeers: boolean;
  },
): MemberTransportKind {
  const inferred = inferMemberTransport(member, options.relayEnabled);
  if (inferred !== "offline") {
    if (inferred === "pipe" && !options.canPipeBetweenPeers) {
      return options.relayEnabled ? "relay" : "offline";
    }
    return inferred;
  }
  if (options.connectedToApp && options.canPipeBetweenPeers) {
    return "pipe";
  }
  return options.relayEnabled ? "relay" : "offline";
}

export interface FleetDriftDivergedKey {
  readonly key: string;
  readonly label: string;
  readonly hashesByMember: ReadonlyArray<{
    readonly memberId: ProfileMemberId;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly hash: string | null;
  }>;
}

export interface FleetProviderReadinessRow {
  readonly instanceId: string;
  readonly members: ReadonlyArray<{
    readonly memberId: ProfileMemberId;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly desiredEnabled: boolean;
    readonly availability: ProfileSyncMemberProviderReadiness["availability"];
  }>;
  readonly hasMismatch: boolean;
}

export interface FleetDriftSummary {
  readonly memberCount: number;
  readonly divergedKeys: ReadonlyArray<FleetDriftDivergedKey>;
  readonly membersWithOverrides: ReadonlyArray<{
    readonly memberId: ProfileMemberId;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly overrides: ReadonlyArray<{
      readonly ns: string;
      readonly key: string;
      readonly label: string;
    }>;
  }>;
  readonly providerReadiness: ReadonlyArray<FleetProviderReadinessRow>;
  readonly isFullyAligned: boolean;
}

/** Summarizes settings hash divergence, machine overrides, and provider readiness across a fleet. */
export function computeFleetDriftSummary(
  digests: ReadonlyArray<ProfileSyncMemberDigest>,
): FleetDriftSummary {
  const allSettingsKeys = new Set<string>();
  const allProviderIds = new Set<string>();
  for (const digest of digests) {
    for (const key of Object.keys(digest.settingsHashes)) {
      allSettingsKeys.add(key);
    }
    for (const provider of digest.providers) {
      allProviderIds.add(provider.instanceId);
    }
  }

  const divergedKeys: Array<FleetDriftDivergedKey> = [];
  if (digests.length > 1) {
    for (const key of [...allSettingsKeys].sort()) {
      const unique = new Set<string | null>();
      const hashesByMember = digests.map((digest) => {
        const hash = Object.hasOwn(digest.settingsHashes, key)
          ? (digest.settingsHashes[key] ?? null)
          : null;
        unique.add(hash);
        return {
          memberId: digest.memberId,
          environmentId: digest.environmentId,
          label: digest.label,
          hash,
        };
      });
      if (unique.size > 1) {
        const slash = key.indexOf("/");
        const label = slash > 0 ? describeSyncKey(key.slice(0, slash), key.slice(slash + 1)) : key;
        divergedKeys.push({ key, label, hashesByMember });
      }
    }
  }

  const membersWithOverrides = digests
    .filter((digest) => digest.machineOverrides.length > 0)
    .map((digest) => ({
      memberId: digest.memberId,
      environmentId: digest.environmentId,
      label: digest.label,
      overrides: digest.machineOverrides.map((record) => ({
        ns: record.ns,
        key: record.key,
        label: describeSyncKey(record.ns, record.key),
      })),
    }));

  const providerReadiness: Array<FleetProviderReadinessRow> = [];
  for (const instanceId of [...allProviderIds].sort()) {
    const members = digests
      .map((digest) => {
        const found = digest.providers.find((entry) => entry.instanceId === instanceId);
        if (!found) return null;
        return {
          memberId: digest.memberId,
          environmentId: digest.environmentId,
          label: digest.label,
          desiredEnabled: found.desiredEnabled,
          availability: found.availability,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const hasMismatch = members.some(
      (entry) => entry.desiredEnabled && entry.availability !== "ready",
    );
    providerReadiness.push({ instanceId, members, hasMismatch });
  }

  const isFullyAligned =
    divergedKeys.length === 0 &&
    membersWithOverrides.length === 0 &&
    providerReadiness.every((row) => !row.hasMismatch);

  return {
    memberCount: digests.length,
    divergedKeys,
    membersWithOverrides,
    providerReadiness,
    isFullyAligned,
  };
}

const MAX_CANDIDATE_PEER_ORIGINS = 8;

function isForbiddenPeerHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  if (host.startsWith("127.") || host.startsWith("169.254.") || host.startsWith("0.")) {
    return true;
  }
  if (
    /^fe[89ab][0-9a-f]:/.test(host) ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:0.") ||
    /^::ffff:(?:7f[0-9a-f]{2}|a9fe|[0-9a-f]{1,2}):/.test(host)
  ) {
    return true;
  }
  return false;
}

function rankDiscoveredOrigin(origin: string): number {
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && host.endsWith(".ts.net")) return 0;
    if (parsed.protocol === "https:") return 1;
    return 2;
  } catch {
    return 3;
  }
}

/**
 * Returns true only for TLS-authenticated `https:` origins (after normalizing `wss:` to `https:`)
 * with no embedded credentials or forbidden hosts, so automatic session voucher redemption never
 * transmits vouchers or accepts bearer tokens over cleartext HTTP.
 */
export function isEncryptedVoucherOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin.trim());
    if (parsed.protocol === "wss:") {
      parsed.protocol = "https:";
    }
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return !isForbiddenPeerHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates, deduplicates, ranks (`https://*.ts.net` > `https://` > `http://`), and bounds
 * candidate peer origins, rejecting embedded credentials and loopback/link-local hosts.
 */
export function validateAndRankPeerOrigins(origins: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const valid: Array<string> = [];
  for (const raw of origins) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === "ws:") {
        parsed.protocol = "http:";
      } else if (parsed.protocol === "wss:") {
        parsed.protocol = "https:";
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.username !== "" || parsed.password !== "") continue;
      if (isForbiddenPeerHostname(parsed.hostname)) continue;
      const normalized = `${parsed.protocol}//${parsed.host}`;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      valid.push(normalized);
    } catch {
      continue;
    }
  }
  return valid
    .sort((left, right) => {
      const diff = rankDiscoveredOrigin(left) - rankDiscoveredOrigin(right);
      return diff !== 0 ? diff : left.localeCompare(right);
    })
    .slice(0, MAX_CANDIDATE_PEER_ORIGINS);
}

export interface DiscoveredProfilePeer {
  readonly memberId: ProfileMemberId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly platform: ProfileSyncMemberSummary["platform"];
  readonly alwaysOn: boolean;
  readonly connected: boolean;
  readonly preferredOrigin: string;
  readonly origins: ReadonlyArray<string>;
}

/**
 * Returns active profile roster peers that are not yet saved in the client's connection catalog
 * and advertise at least one safe, reachable HTTP(S) origin.
 */
export function discoverUnaddedProfilePeers(input: {
  readonly members: ReadonlyArray<ProfileSyncMemberSummary>;
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<DiscoveredProfilePeer> {
  const result: Array<DiscoveredProfilePeer> = [];
  const seenEnvIds = new Set<EnvironmentId>();
  for (const member of input.members) {
    if (member.status !== "active" || member.isSelf) continue;
    if (input.savedEnvironmentIds.has(member.environmentId)) continue;
    if (seenEnvIds.has(member.environmentId)) continue;
    const validOrigins = validateAndRankPeerOrigins(member.origins);
    const preferredOrigin = validOrigins[0];
    if (preferredOrigin === undefined) continue;
    seenEnvIds.add(member.environmentId);
    result.push({
      memberId: member.memberId,
      environmentId: member.environmentId,
      label: member.label,
      platform: member.platform,
      alwaysOn: member.alwaysOn,
      connected: member.connected,
      preferredOrigin,
      origins: validOrigins,
    });
  }
  return [...result].sort((left, right) => {
    if (left.connected !== right.connected) return left.connected ? -1 : 1;
    if (left.alwaysOn !== right.alwaysOn) return left.alwaysOn ? -1 : 1;
    return left.label.localeCompare(right.label);
  });
}

/**
 * Deterministically picks the gateway environment for profile-scoped operations (themes, client
 * prefs stream, keybindings). Only falls back to unjoined remote hosts when `allowUnjoinedFallback`
 * is true (mobile without a local server), never pulling default themes/CSS from arbitrary remotes
 * on desktop.
 */
export function selectProfileGatewayEnvironmentId(input: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly profileMemberEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly allowUnjoinedFallback?: boolean;
}): EnvironmentId | null {
  const connectedSet = new Set(input.connectedEnvironmentIds);
  if (
    input.localEnvironmentId !== null &&
    connectedSet.has(input.localEnvironmentId) &&
    (input.profileMemberEnvironmentIds.size === 0 ||
      input.profileMemberEnvironmentIds.has(input.localEnvironmentId))
  ) {
    return input.localEnvironmentId;
  }
  const connectedProfileMembers = input.connectedEnvironmentIds
    .filter((id) => input.profileMemberEnvironmentIds.has(id))
    .sort();
  if (connectedProfileMembers[0] !== undefined) {
    return connectedProfileMembers[0];
  }
  if (input.localEnvironmentId !== null && connectedSet.has(input.localEnvironmentId)) {
    return input.localEnvironmentId;
  }
  if (input.allowUnjoinedFallback === true) {
    return [...input.connectedEnvironmentIds].sort()[0] ?? null;
  }
  return null;
}

export interface PendingAlwaysOnOverride {
  readonly value: boolean;
  readonly previousValue: boolean;
  readonly token: symbol;
}

export interface PendingAlwaysOnStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ReadonlyMap<ProfileMemberId, PendingAlwaysOnOverride>;
  readonly activate: () => void;
  readonly dispose: () => void;
  readonly isActive: () => boolean;
  readonly set: (
    memberId: ProfileMemberId,
    value: boolean,
    previousValue: boolean,
    ttlMs?: number,
  ) => void;
  readonly clear: (memberId: ProfileMemberId) => void;
  readonly clearMatching: (entries: ReadonlyArray<readonly [ProfileMemberId, symbol]>) => void;
}

const DEFAULT_PENDING_ALWAYS_ON_TTL_MS = 30_000;

/** External store for short-lived optimistic `alwaysOn` overrides and fallback timers. */
export function createPendingAlwaysOnStore(): PendingAlwaysOnStore {
  let active = true;
  let snapshot: ReadonlyMap<ProfileMemberId, PendingAlwaysOnOverride> = new Map();
  const timers = new Map<ProfileMemberId, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const cancelTimer = (memberId: ProfileMemberId) => {
    const existing = timers.get(memberId);
    if (existing !== undefined) {
      clearTimeout(existing);
      timers.delete(memberId);
    }
  };

  const clear = (memberId: ProfileMemberId) => {
    cancelTimer(memberId);
    if (!snapshot.has(memberId)) return;
    const next = new Map(snapshot);
    next.delete(memberId);
    snapshot = next;
    emit();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    activate: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    },
    isActive: () => active,
    set: (memberId, value, previousValue, ttlMs = DEFAULT_PENDING_ALWAYS_ON_TTL_MS) => {
      if (!active) return;
      cancelTimer(memberId);
      if (value === previousValue) {
        clear(memberId);
        return;
      }
      const token = Symbol("alwaysOn");
      const next = new Map(snapshot);
      next.set(memberId, { value, previousValue, token });
      snapshot = next;
      // oxlint-disable-next-line effecttsgo/global-timers -- External UI store runs in React hooks outside an Effect runtime.
      const timer = setTimeout(() => {
        timers.delete(memberId);
        const pending = snapshot.get(memberId);
        if (pending === undefined || pending.token !== token) return;
        const updated = new Map(snapshot);
        updated.delete(memberId);
        snapshot = updated;
        emit();
      }, ttlMs);
      timers.set(memberId, timer);
      emit();
    },
    clear,
    clearMatching: (entries) => {
      let next: Map<ProfileMemberId, PendingAlwaysOnOverride> | null = null;
      for (const [memberId, token] of entries) {
        const pending = snapshot.get(memberId);
        if (pending === undefined || pending.token !== token) continue;
        cancelTimer(memberId);
        if (next === null) {
          next = new Map(snapshot);
        }
        next.delete(memberId);
      }
      if (next !== null) {
        snapshot = next;
        emit();
      }
    },
  };
}

export interface ResolvedMemberAlwaysOnState {
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetConnected: boolean;
  readonly memberIdentityMismatch: boolean;
  readonly authoritativeAlwaysOn: boolean;
  readonly effectiveAlwaysOn: boolean;
}

/**
 * Resolves the target environment, identity match, and effective `alwaysOn` state for a member.
 * Uses a connected peer's self-record only when its status confirms the same profile and member ID.
 */
export function resolveMemberAlwaysOnState(input: {
  readonly activeEnvironmentId: EnvironmentId;
  readonly activeProfileId: ProfileId | null;
  readonly member: Pick<
    ProfileSyncMemberSummary,
    "memberId" | "environmentId" | "isSelf" | "alwaysOn"
  >;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly peerStatusByEnvironmentId?: ReadonlyMap<EnvironmentId, ProfileSyncStatus>;
  readonly selfAlwaysOnByMemberId?: ReadonlyMap<ProfileMemberId, boolean>;
  readonly pendingOverride?: PendingAlwaysOnOverride | undefined;
}): ResolvedMemberAlwaysOnState {
  const targetEnvironmentId = input.member.isSelf
    ? input.activeEnvironmentId
    : input.member.environmentId;
  const rawConnected =
    input.member.isSelf || input.connectedEnvironmentIds.has(targetEnvironmentId);
  const peerStatus = input.member.isSelf
    ? undefined
    : input.peerStatusByEnvironmentId?.get(targetEnvironmentId);
  const memberIdentityMismatch =
    !input.member.isSelf &&
    rawConnected &&
    peerStatus !== undefined &&
    (peerStatus.profileId !== input.activeProfileId ||
      peerStatus.memberId !== input.member.memberId);
  const targetConnected = rawConnected && !memberIdentityMismatch;
  const peerIdentityVerified =
    !input.member.isSelf &&
    rawConnected &&
    peerStatus !== undefined &&
    peerStatus.profileId === input.activeProfileId &&
    peerStatus.memberId === input.member.memberId;
  const authoritativeAlwaysOn =
    (peerIdentityVerified ? input.selfAlwaysOnByMemberId?.get(input.member.memberId) : undefined) ??
    input.member.alwaysOn;
  const effectiveAlwaysOn =
    input.pendingOverride !== undefined &&
    authoritativeAlwaysOn === input.pendingOverride.previousValue
      ? input.pendingOverride.value
      : authoritativeAlwaysOn;

  return {
    targetEnvironmentId,
    targetConnected,
    memberIdentityMismatch,
    authoritativeAlwaysOn,
    effectiveAlwaysOn,
  };
}
