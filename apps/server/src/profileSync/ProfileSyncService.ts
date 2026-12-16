// oxlint-disable effecttsgo/node-builtin-import -- Node built-ins used for random sync IDs, local raw settings reads, and SQLite leave cleanup.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthAccessTokenResult,
  type AuthClientMetadata,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  clientPrefScopeForKey,
  isSyncableCustomSearchUrl,
  CommandId,
  EnvironmentId,
  type ExecutionEnvironmentPlatform,
  type IsoDateTime,
  type IssueTrackerAccountId,
  type IssueTrackerKind,
  McpServerName,
  McpServerProjectOverride,
  type MemoryScopeId,
  PluginError,
  type PluginId,
  PROFILE_SYNC_CAPABILITY_PERSISTENT_V1,
  PROFILE_SYNC_CLIENT_INSTALL_ID_PATTERN,
  PROFILE_SYNC_CLIENT_PREF_KEY_PATTERN,
  PROFILE_SYNC_CLIENT_PREF_MAX_KEYS,
  PROFILE_SYNC_CLIENT_PREF_MAX_TOTAL_BYTES,
  PROFILE_SYNC_CLIENT_PREF_MAX_VALUE_BYTES,
  PROFILE_SYNC_CLIENT_PREF_SECURITY_DENYLIST,
  PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
  PROFILE_SYNC_SESSION_VOUCHER_TTL_MS,
  ProfileId,
  type ProfileJoinAdmitInput,
  type ProfileJoinBundle,
  type ProfileJoinPrepareResult,
  ProfileMemberId,
  type ProfileRelayConfig,
  ProfileReplicaId,
  type ProfileSyncAttentionItem,
  type ProfileSyncAttentionKind,
  type ProfileSyncClientPrefEntry,
  type ProfileSyncClientPrefsEvent,
  type ProfileSyncCoverage,
  ProfileSyncError,
  type ProfileSyncListMachineInstructionsResult,
  type ProfileSyncListMemberDigestsResult,
  type ProfileSyncListMemberExecTrustResult,
  type ProfileSyncMachineInstructionEntry,
  ProfileSyncMemberDigest,
  type ProfileSyncMemberExecTrustGrant,
  type ProfileSyncMemberProviderReadiness,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
  type ProfileSyncReadClientPrefsInput,
  type ProfileSyncReadClientPrefsResult,
  type ProfileSyncSessionVoucher,
  type ProfileSyncSetAlwaysOnInput,
  type ProfileSyncSetAlwaysOnResult,
  type ProfileSyncStaticTokenRevokeItem,
  type ProfileSyncStatus,
  type ProfileSyncSubscribeClientPrefsInput,
  type ProfileSyncVouchClientSessionInput,
  type ProfileSyncVouchClientSessionResult,
  type ProfileSyncVouchExchangeInput,
  type ProfileSyncWriteClientPrefsInput,
  type ProfileSyncWriteClientPrefsResult,
  type ProjectIconOverride,
  type ProjectId,
  PROJECT_SCOPED_SYNC_RULES,
  PROJECT_TRACKED_FOLDERS_MAX,
  ProjectScript,
  type ProjectSettingsOverrides,
  type ProviderInstanceId,
  type RepositoryIdentity,
  type RuntimeMode,
  type ScheduledTaskId,
  SERVER_SETTINGS_SYNC,
  type ServerDirectEndpoint,
  type ServerSettings,
  SkillsError,
  isManagedSettingPath,
  managedCapabilityDenial,
  managedSyncMaxPluginBundleBytes,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { isTailnetHost } from "@onicode/shared/hostClassification";
import { extractPromotableRepoOverrides } from "@onicode/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as InstructionsService from "../instructions/InstructionsService.ts";
import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
} from "../issue/IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as Keybindings from "../keybindings.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import { preserveLocalMcpSecretsOnSync } from "../mcpServerSecrets.ts";
import * as MemoryStore from "../memory/MemoryStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { unmanagedSettings } from "../policy/managedSettings.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import { isLoopbackHost, isPrivateNetworkAddress } from "../startupAccess.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as WorkflowTriggerControl from "../workflows/workflowTriggerControl.ts";
import {
  type BackfillMemoryScopeResult,
  backfillCursorKey,
  backfillMemoryScope,
  backfillRepoInstructions,
  backfillRepoSettings,
  reconcileLocalDrift,
  screenBackfillInstruction,
  screenBackfillNote,
  upgradeGrandfatherCursorKey,
} from "./ProfileBackfill.ts";
import { exportProfileBackup, importProfileBackup, ProfileBackupError } from "./ProfileBackup.ts";
import { createClockStateTracker, isFutureClockEntry } from "./ProfileClock.ts";
import {
  base64ToBytes,
  bytesToBase64,
  canonicalizeJson,
  computeRosterHash,
  decryptCredentialEnvelope,
  encryptCredentialEnvelope,
  parseRaw32PublicKey,
  ProfileCrypto,
  ProfileCryptoError,
  sha256Hex,
  signSessionVoucher,
  tryBase64ToBytes,
  verifySessionVoucher,
  type MemberKeyPair,
} from "./ProfileCrypto.ts";
import {
  CREDENTIAL_NAMESPACE,
  credentialOverrideKeys,
  credentialOwningClassBTargets,
  credentialPayloadDestination,
  encodeSyncedCredentialPayload,
  extractLocalSyncableCredentials,
  isEncryptedCredentialEnvelope,
  isExcludedRotatingCredentialPayload,
  issueTrackerDestinationFingerprint,
  materializeSyncedCredentials,
  mcpClientOAuthSecretName,
  type McpOAuthSyncMeta,
  parseSyncedCredentialPayload,
  PROFILE_CREDENTIAL_SYNC_KEY,
  type RelayS3TargetInfo,
  type SyncedCredentialPayload,
} from "./ProfileCredentials.ts";
import {
  type ApprovalRecord,
  type AuthorBatchItem,
  type InstructionHistoryRecord,
  InvalidEnvelopeError,
  isUnsupportedSchemaVersion,
  ProfileLedger,
  ProfileLedgerError,
  ProfileNotInitializedError,
  ProfileProtocolTooOldError,
  SchemaVersionReadOnlyError,
  type SignedLedgerEntry,
} from "./ProfileLedger.ts";
import {
  decodeMemberSelfValue,
  encodeMemberAdmitValue,
  encodeMemberRemovedValue,
  encodeMemberReplicaValue,
  encodeMemberSelfValue,
  MEMBER_NAMESPACE,
  memberAdmitKey,
  memberRemovedKey,
  memberReplicaKey,
  memberSelfKey,
  PROFILE_NAMESPACE,
  resolveRoster,
  validateMemberEntry,
} from "./ProfileMembership.ts";
import {
  type AppliedProjectionHashState,
  computeExecHash,
  decodeEntryJsonPayload,
  describePendingApproval,
  encodeEntryJsonPayload,
  evaluateMassDeleteBreaker,
  evaluateProjectionDetailed,
  extractSyncableServerSettings,
  isClassBApprovalTarget,
  isEntryMachineOverridden,
  isEntryPolicyLocked,
  issueTrackerAccountKey,
  type MassDeleteBreakerResult,
  type NativeShadowState,
  parseIssueTrackerAccountKey,
  parseRepoExecKey,
  policyPathsForEntry,
  preserveWithheldProviderPoolMembers,
  projectEntriesToLocalStores,
  providerInstanceHasLocalExecConfig,
  type ProjectorStoreHooks,
  resolveMemberSignPubHex,
  resolveSyncedTrackedFolders,
  sanitizeMcpProjectOverrideForSync,
  sanitizeProjectIconForSync,
  sanitizeSharedRepoOverridesForSync,
  sanitizeTrackedFoldersForSync,
  skillAutoAcceptLookupKey,
  type SyncableLedgerItem,
  type SyncedPluginPayload,
  type SyncedRepoSettingsPayload,
  type SyncedSkillPayload,
  type SyncedWorkflowPayload,
} from "./ProfileProjector.ts";
import {
  type ActiveRepoBindingVia,
  canonicalRepoKeyFromIdentity,
  canonicalRepoRemoteUrlFromIdentity,
  type CollectRepoBindingEvidenceInput,
  collectRepoBindingEvidence,
  decideRepoBinding,
  detectRemoteIdentityChange,
  type RepoBindingDecision,
  type RepoBindingProofEvidence,
  type RepoBindingTriggerSource,
  resolveBindRepoScopeKey,
  resolveCloneRepoBindingIdentity,
  shouldGrandfatherOnUpgrade,
} from "./RepoBindingPolicy.ts";
import {
  createFolderRelayStore,
  createProfileRelaySync,
  createS3RelayStore,
  ProfileRelayError,
  type ProfileRelaySync,
  type RelayObjectStore,
  type ValidateS3EndpointOptions,
  validateS3RelayEndpoint,
} from "./ProfileRelay.ts";
import {
  createOfferRouteRegistry,
  createProfileDialer,
  createProfilePipeHub,
  createSessionRegistry,
  entryToWire,
  type OfferedRouteRecord,
  type ProfileDialer,
  type ProfilePipeHub,
  ProfileTransportError,
  type SyncByteStream,
  type SyncSessionOptions,
  type WireSignedEntry,
  wireToEntry,
} from "./ProfileTransport.ts";

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();
const decodeProjectScriptsOption = Schema.decodeUnknownOption(Schema.Array(ProjectScript));
const decodeMcpServerNameOption = Schema.decodeOption(McpServerName);
const decodeMcpProjectOverrideOption = Schema.decodeUnknownOption(McpServerProjectOverride);
const ALL_SYNCABLE_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set(
  Object.entries(SERVER_SETTINGS_SYNC)
    .filter(([, rule]) => rule !== "local" && rule !== "legacy")
    .map(([key]) => key),
);
const MODEL_PREFS_BACKFILL_KEYS: ReadonlySet<string> = new Set([
  "favorites",
  "providerModelPreferences",
]);
const REPO_IDENTITY_CACHE_TTL_MS = 60_000;
const REPO_IDENTITY_CACHE_MAX_ENTRIES = 256;
const COVERAGE_MEMORY_CACHE_TTL_MS = 60_000;
const IDLE_COVERAGE_EMIT_INTERVAL_MS = 5 * 60_000;
const CLIENT_PREF_NAMESPACE = "client-pref";
const CLIENT_DEVICE_NAMESPACE = "client-device";
const MEMBER_DIGEST_NAMESPACE = "member-digest";
const CLIENT_PREF_STREAM_NAMESPACES: ReadonlySet<string> = new Set([
  CLIENT_PREF_NAMESPACE,
  CLIENT_DEVICE_NAMESPACE,
  "theme",
  "keybinding",
]);
const CLIENT_PREF_VALUE_NAMESPACES: ReadonlySet<string> = new Set([
  CLIENT_PREF_NAMESPACE,
  CLIENT_DEVICE_NAMESPACE,
]);
const EXPLICIT_ORIGINS_DECISION_KIND = "explicit_origins";
const EXPLICIT_ALWAYS_ON_DECISION_KIND = "explicit_always_on";
const decodeExplicitOriginsJson = Schema.decodeOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const CLIENT_PREF_DENYLIST_LOWER_SET: ReadonlySet<string> = new Set<string>(
  PROFILE_SYNC_CLIENT_PREF_SECURITY_DENYLIST.map((entry) => entry.toLowerCase()),
);
const FORBIDDEN_CLIENT_PREF_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const PROFILE_SYNC_CLIENT_PREF_MAX_BATCH = 256;
const PROFILE_SYNC_VOUCHABLE_SCOPES: ReadonlyArray<AuthEnvironmentScope> =
  AuthStandardClientScopes.filter(
    (scope) => scope !== AuthAccessWriteScope && scope !== AuthAccessReadScope,
  );
const DIRECT_NUDGE_COALESCE_MS = 50;
const RELAY_PUSH_DEBOUNCE_MS = 2_000;
const PROFILE_VOUCH_SESSION_SUBJECT_PREFIX = EnvironmentAuth.PROFILE_VOUCH_SESSION_SUBJECT_PREFIX;
const VOUCH_NONCE_DECISION_KIND = "vouch_nonce";
const VOUCH_MAX_CLOCK_SKEW_MS = 60_000;
const VOUCH_CLIENT_LABEL_MAX_LENGTH = 80;
const MAX_CONVERGENCE_SAMPLE_MS = 60_000;

function normalizePeerLinkHttpOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function isUnspecifiedAddress(host: string): boolean {
  return host === "0.0.0.0" || host.startsWith("0.") || host === "::" || host === "0:0:0:0:0:0:0:0";
}

function normalizeAdvertisableOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (hostname.length === 0 || isLoopbackHost(hostname)) {
      return null;
    }
    const strippedHost =
      hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    if (isUnspecifiedAddress(strippedHost)) {
      return null;
    }
    // Check `.ts.net` before `isTailnetHost` so MagicDNS hostnames strictly require HTTPS.
    if (strippedHost.endsWith(".ts.net")) {
      return parsed.protocol === "https:" ? `${parsed.protocol}//${parsed.host}` : null;
    }
    if (!isTailnetHost(strippedHost) && !isPrivateNetworkAddress(strippedHost)) {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function rankOriginUrl(origin: string): number {
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    const stripped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const isHttps = parsed.protocol === "https:";
    if (isHttps && stripped.endsWith(".ts.net")) return 0;
    if (isHttps) return 1;
    if (isTailnetHost(stripped)) return 2;
    if (isPrivateNetworkAddress(stripped)) return 3;
    return 4;
  } catch {
    return 5;
  }
}

function isDeniedClientPrefKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (CLIENT_PREF_DENYLIST_LOWER_SET.has(lower) || FORBIDDEN_CLIENT_PREF_SEGMENTS.has(lower)) {
    return true;
  }
  const segments = lower.split(/[/:.]/);
  for (const segment of segments) {
    if (
      CLIENT_PREF_DENYLIST_LOWER_SET.has(segment) ||
      FORBIDDEN_CLIENT_PREF_SEGMENTS.has(segment)
    ) {
      return true;
    }
  }
  return false;
}

function setOwnRecordProperty<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function validateClientPrefKey(key: string): string | null {
  if (!PROFILE_SYNC_CLIENT_PREF_KEY_PATTERN.test(key)) {
    return `Invalid client preference key "${key}".`;
  }
  if (key.startsWith("/") || key.endsWith("/") || key.includes("..")) {
    return `Invalid client preference key "${key}".`;
  }
  if (isDeniedClientPrefKey(key)) {
    return `Client preference "${key}" is security-restricted and cannot be synced.`;
  }
  return null;
}

// Tight tally helper sharing the enclosing ProfileSync authoring span.
const countAuthoredItems = Effect.fnUntraced(function* (
  items: ReadonlyArray<{ readonly ns: string }>,
) {
  if (items.length === 0) return;
  const byClass = new Map<FeatureMetrics.ProfileSyncEntryClass, number>();
  for (const item of items) {
    const entryClass = FeatureMetrics.profileSyncEntryClass(item.ns);
    byClass.set(entryClass, (byClass.get(entryClass) ?? 0) + 1);
  }
  for (const [entryClass, count] of byClass) {
    yield* FeatureMetrics.count(
      FeatureMetrics.profileSyncEntries,
      { direction: "published", class: entryClass },
      count,
    );
  }
});

function sessionOutcomeFromDialError(
  error: ProfileTransportError | undefined,
): "rejected" | "disconnected" | "failed" {
  switch (error?.reason) {
    case "profile_mismatch":
    case "unauthorized_member":
    case "invalid_signature":
    case "pipe_limit_exceeded":
      return "rejected";
    case "stream_closed":
    case "pipe_closed":
      return "disconnected";
    default:
      return "failed";
  }
}

const SECRET_PENDING_MEMBER_ID = "profile-sync-pending-member-id";
const SECRET_RELAY_FOLDER_PATH = "profile-sync-relay-folder-path";
const SECRET_RELAY_S3_CREDS = "profile-sync-relay-s3-creds";
const RELAY_SELF_CURSOR_KEY = "__relay_self__" as ProfileMemberId;
const MAX_JOIN_BUNDLE_INLINE_BYTES = 2 * 1024 * 1024;
const SKILL_ROLLBACK_NS = "skill-rollback";
const APPROVAL_ROLLBACK_NS_PREFIX = "approval-rollback:";
const MCP_OAUTH_META_DECISION_KIND = "mcp_oauth_meta";
const MCP_OAUTH_TAKEOVER_GRACE_MS = 60_000;
const MCP_OAUTH_OWNER_REACHABLE_MS = 180_000;
const MCP_OAUTH_IDLE_OWNER_DEADLOCK_MS = 120_000;
const PROJECTION_ECHO_TTL_MS = 10_000;
const PROFILE_META_KEY = "meta";
const INBOUND_PROJECTION_COALESCE_MS = 150;
const RECONCILE_INTERVAL_MS = 2 * 60 * 1000;
const STALE_DIRECT_TRANSPORT_MS = 2 * RECONCILE_INTERVAL_MS;
const MAX_SKILL_DIFF_SAMPLE_PATHS = 4;
const PENDING_JOIN_BACKFILL_DECISION_KIND = "pending_join_backfill";

const isProfileSyncError = Schema.is(ProfileSyncError);
const isProfileNotInitializedError = Schema.is(ProfileNotInitializedError);
const isProfileProtocolTooOldError = Schema.is(ProfileProtocolTooOldError);
const isSchemaVersionReadOnlyError = Schema.is(SchemaVersionReadOnlyError);
const isInvalidEnvelopeError = Schema.is(InvalidEnvelopeError);
const isProfileLedgerError = Schema.is(ProfileLedgerError);
const isProfileCryptoError = Schema.is(ProfileCryptoError);
const isProfileTransportError = Schema.is(ProfileTransportError);
const isProfileRelayError = Schema.is(ProfileRelayError);
const isProfileBackupError = Schema.is(ProfileBackupError);

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(UnknownJson);
const encodeUnknownJsonSync = Schema.encodeSync(UnknownJson);

const RelayS3CredentialsJson = Schema.fromJsonString(
  Schema.Struct({
    accessKeyId: Schema.String,
    secretAccessKey: Schema.String,
    sessionToken: Schema.optionalKey(Schema.String),
  }),
);
const decodeRelayS3CredentialsJson = Schema.decodeUnknownOption(RelayS3CredentialsJson);
const encodeRelayS3CredentialsJson = Schema.encodeSync(RelayS3CredentialsJson);

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function randomId(prefix: string, bytes = 12): string {
  return `${prefix}-${NodeCrypto.randomBytes(bytes).toString("hex")}`;
}

function isoFromMs(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractSkillManifestMap(
  snapshot: Uint8Array | null,
): Map<string, { readonly sha256: string; readonly exec: boolean }> {
  const files = new Map<string, { readonly sha256: string; readonly exec: boolean }>();
  const decoded = decodeEntryJsonPayload(snapshot);
  if (!isRecord(decoded) || !Array.isArray(decoded.manifest)) return files;
  for (const item of decoded.manifest) {
    if (!isRecord(item) || typeof item.path !== "string" || typeof item.sha256 !== "string") {
      continue;
    }
    const exec = item.exec === true || item.executable === true;
    files.set(item.path, { sha256: item.sha256, exec });
  }
  return files;
}

function summarizeSkillManifestDiff(
  prefix: "Approved" | "Auto-accepted",
  previousSnapshot: Uint8Array | null,
  nextSnapshot: Uint8Array | null,
): string {
  const prevFiles = extractSkillManifestMap(previousSnapshot);
  const nextFiles = extractSkillManifestMap(nextSnapshot);
  const added: Array<string> = [];
  const modified: Array<string> = [];
  const removed: Array<string> = [];

  for (const [filePath, nextMeta] of Array.from(nextFiles.entries()).sort(([a], [b]) =>
    compareLex(a, b),
  )) {
    const prevMeta = prevFiles.get(filePath);
    if (prevMeta === undefined) {
      added.push(filePath);
    } else if (prevMeta.sha256 !== nextMeta.sha256 || prevMeta.exec !== nextMeta.exec) {
      modified.push(filePath);
    }
  }
  for (const filePath of Array.from(prevFiles.keys()).sort(compareLex)) {
    if (!nextFiles.has(filePath)) {
      removed.push(filePath);
    }
  }

  const samples: Array<string> = [
    ...added.map((p) => `+${p}`),
    ...modified.map((p) => `~${p}`),
    ...removed.map((p) => `-${p}`),
  ];
  const shown = samples.slice(0, MAX_SKILL_DIFF_SAMPLE_PATHS);
  const more =
    samples.length > MAX_SKILL_DIFF_SAMPLE_PATHS
      ? `, +${samples.length - MAX_SKILL_DIFF_SAMPLE_PATHS} more`
      : "";
  const sampleSuffix = shown.length > 0 ? ` (${shown.join(", ")}${more})` : "";
  return `${prefix}: +${added.length} added, ~${modified.length} modified, -${removed.length} removed${sampleSuffix}`;
}

function mapPlatformOs(platform: string): ExecutionEnvironmentPlatform["os"] {
  switch (platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "unknown";
  }
}

function mapPlatformArch(arch: string): ExecutionEnvironmentPlatform["arch"] {
  switch (arch) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x64";
    default:
      return "other";
  }
}

function mapCauseToProfileSyncError(operation: string) {
  return (cause: unknown): ProfileSyncError => {
    if (isProfileSyncError(cause)) return cause;
    if (isProfileNotInitializedError(cause)) {
      return new ProfileSyncError({ reason: "not_in_profile", detail: cause.message, cause });
    }
    if (isInvalidEnvelopeError(cause)) {
      return new ProfileSyncError({ reason: "invalid_signature", detail: cause.message, cause });
    }
    if (isProfileProtocolTooOldError(cause) || isSchemaVersionReadOnlyError(cause)) {
      return new ProfileSyncError({ reason: "invalid_input", detail: cause.message, cause });
    }
    if (isProfileRelayError(cause)) {
      return new ProfileSyncError({ reason: "relay_error", detail: cause.message, cause });
    }
    if (isProfileBackupError(cause)) {
      return new ProfileSyncError({ reason: "backup_error", detail: cause.message, cause });
    }
    if (isProfileLedgerError(cause) || isProfileCryptoError(cause)) {
      return new ProfileSyncError({ reason: "storage_error", detail: cause.message, cause });
    }
    if (isProfileTransportError(cause)) {
      return new ProfileSyncError({ reason: "invalid_input", detail: cause.message, cause });
    }
    return new ProfileSyncError({
      reason: "storage_error",
      detail: `Profile sync ${operation} failed.`,
      cause,
    });
  };
}

export interface RelayS3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface ProfileSyncTransportContext {
  readonly ledger: ProfileLedger["Service"];
  readonly keys: MemberKeyPair;
  readonly sessionOptions: SyncSessionOptions;
  readonly pipeHub: ProfilePipeHub;
  readonly profileId: ProfileId;
}

export interface ProfileSyncReconcileResult {
  readonly syncedPeers: number;
  readonly mergedEntries: number;
  readonly relayPulledEntries: number;
  readonly relayPushed: boolean;
  readonly appliedCount: number;
  readonly pendingApprovalCount: number;
}

export interface ProfileSyncRemoveMemberResult {
  readonly removedMemberId: ProfileMemberId;
  readonly reauthoredCount: number;
  readonly purgedEntries: number;
  readonly purgedWithdrawals: number;
  readonly revokedPeerLink: boolean;
  readonly revokedSessionCount: number;
  readonly rotatedRelayKey: boolean;
  readonly rolledBackExecCount?: number;
  readonly staticTokenRevokeChecklist?: ReadonlyArray<ProfileSyncStaticTokenRevokeItem>;
}

export interface ProfileSyncHistoryResult {
  readonly kind: "instructions" | "settings";
  readonly instructions?: ReadonlyArray<InstructionHistoryRecord>;
  readonly settings?: ReadonlyArray<{
    readonly id: string;
    readonly ns: string;
    readonly key: string;
    readonly prevValueJson: unknown;
    readonly replacedAt: string;
    readonly byMemberId: ProfileMemberId;
    readonly diffSummary: string | null;
  }>;
}

export interface ProfileSyncProjectSummary {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly createdAt: string;
}

export interface ProfileSyncServiceOptions {
  readonly dbPath?: string;
  readonly stateDir?: string;
  readonly environmentId?: EnvironmentId;
  readonly label?: string;
  readonly platform?: ExecutionEnvironmentPlatform;
  readonly dialStream?: (url: string) => Effect.Effect<SyncByteStream, ProfileTransportError>;
  readonly dialPersistentStream?: (
    url: string,
  ) => Effect.Effect<SyncByteStream, ProfileTransportError>;
  readonly persistentEnabled?: boolean;
  readonly plannedReconnectMs?: number;
  readonly keepaliveIntervalMs?: number;
  readonly higherIdDialGraceMs?: number;
  readonly resolveDirectOrigins?: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
  readonly resolveProviderReadiness?: (
    settings: ServerSettings,
  ) => Effect.Effect<ReadonlyArray<ProfileSyncMemberProviderReadiness>>;
  readonly hooks?: ProjectorStoreHooks;
  readonly shadowedNatives?: () => Effect.Effect<ReadonlyMap<string, NativeShadowState>>;
  readonly readRawUserSettings?: () => Effect.Effect<Readonly<Record<string, unknown>> | undefined>;
  readonly onRevokeMemberAccess?: (input: {
    readonly memberId: ProfileMemberId;
    readonly environmentId: EnvironmentId | undefined;
  }) => Effect.Effect<void>;
  readonly relayStore?: RelayObjectStore;
  readonly s3ValidationOptions?: ValidateS3EndpointOptions;
  readonly backfillChunkSize?: number;
  readonly listProjects?: () => Effect.Effect<ReadonlyArray<ProfileSyncProjectSummary>>;
  readonly readRepositoryIdentity?: (
    workspaceRoot: string,
  ) => Effect.Effect<RepositoryIdentity | null>;
  readonly collectRepoBindingEvidence?: (
    input: CollectRepoBindingEvidenceInput,
  ) => Effect.Effect<RepoBindingProofEvidence>;
}

export interface ProfileSyncServiceShape {
  // Lifecycle & Membership
  readonly createProfile: (input: {
    readonly profileName: string;
    readonly alwaysOn?: boolean;
    readonly origins?: ReadonlyArray<string>;
    readonly syncCredentials?: boolean;
  }) => Effect.Effect<ProfileSyncStatus, ProfileSyncError>;
  readonly prepareJoin: () => Effect.Effect<ProfileJoinPrepareResult, ProfileSyncError>;
  readonly admitMember: (
    input: ProfileJoinAdmitInput,
  ) => Effect.Effect<ProfileJoinBundle, ProfileSyncError>;
  readonly completeJoin: (
    bundle: ProfileJoinBundle,
    opts?: {
      readonly alwaysOn?: boolean;
      readonly origins?: ReadonlyArray<string>;
      readonly keepLocalOverrides?: boolean;
      readonly trustAdmitter?: boolean;
    },
  ) => Effect.Effect<ProfileSyncStatus, ProfileSyncError>;
  readonly removeMember: (input: {
    readonly memberId: ProfileMemberId;
    readonly keepAdmitted: ReadonlyArray<ProfileMemberId>;
    readonly reason?: string;
    readonly revokeSessions?: boolean;
    readonly rollbackRecentExecEntries?: boolean;
    readonly rollbackWindowMs?: number;
  }) => Effect.Effect<ProfileSyncRemoveMemberResult, ProfileSyncError>;
  readonly leaveProfile: (input?: {
    readonly flattenToLocal?: boolean;
  }) => Effect.Effect<{ readonly leftProfileId: ProfileId }, ProfileSyncError>;
  readonly resolveDispute: (input: {
    readonly targetMemberId: ProfileMemberId;
    readonly decision: "keep" | "remove";
  }) => Effect.Effect<
    { readonly targetMemberId: ProfileMemberId; readonly decision: "keep" | "remove" },
    ProfileSyncError
  >;
  readonly startCleanEpoch: (input?: { readonly profileName?: string }) => Effect.Effect<
    {
      readonly profileId: ProfileId;
      readonly replicaId: ProfileReplicaId;
      readonly authoredCount: number;
    },
    ProfileSyncError
  >;

  // Sync, Transport & Relay
  readonly isActive: Effect.Effect<boolean>;
  readonly profileIdentity: () => Effect.Effect<{
    readonly profileId: string | null;
    readonly memberId: string | null;
  }>;
  readonly status: () => Effect.Effect<ProfileSyncStatus, ProfileSyncError>;
  readonly members: () => Effect.Effect<ReadonlyArray<ProfileSyncMemberSummary>, ProfileSyncError>;
  readonly pendingApprovals: () => Effect.Effect<
    ReadonlyArray<ProfileSyncPendingApproval>,
    ProfileSyncError
  >;
  readonly attentionItems: () => Effect.Effect<
    ReadonlyArray<ProfileSyncAttentionItem>,
    ProfileSyncError
  >;
  readonly history: (input: {
    readonly kind: "instructions" | "settings";
    readonly scopeKey?: string;
    readonly ns?: string;
    readonly key?: string;
  }) => Effect.Effect<ProfileSyncHistoryResult, ProfileSyncError>;
  readonly reconcileNow: (options?: {
    readonly memberId?: ProfileMemberId;
    readonly force?: boolean;
  }) => Effect.Effect<ProfileSyncReconcileResult, ProfileSyncError>;
  readonly offerRoute: (input: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly ttlMs?: number;
  }) => Effect.Effect<OfferedRouteRecord, ProfileSyncError>;
  readonly getTransportContext: () => Effect.Effect<
    ProfileSyncTransportContext | null,
    ProfileSyncError
  >;
  readonly configureRelay: (input: {
    readonly config: ProfileRelayConfig | null;
    readonly credentials?: RelayS3Credentials;
  }) => Effect.Effect<
    { readonly configured: boolean; readonly relay: ProfileSyncStatus["relay"] },
    ProfileSyncError
  >;

  // Human-only Approvals, Trust & Overrides (never exposed in SyncToolkit)
  readonly approve: (input: {
    readonly ns: string;
    readonly key: string;
    readonly execHash: string;
  }) => Effect.Effect<
    {
      readonly approved: true;
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
    },
    ProfileSyncError
  >;
  readonly approveBatch: (input: {
    readonly items: ReadonlyArray<{
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
    }>;
  }) => Effect.Effect<
    {
      readonly results: ReadonlyArray<{
        readonly ns: string;
        readonly key: string;
        readonly execHash: string;
        readonly ok: boolean;
        readonly error?: string;
      }>;
      readonly approvedCount: number;
      readonly failedCount: number;
    },
    ProfileSyncError
  >;
  readonly rejectApproval: (input: {
    readonly ns: string;
    readonly key: string;
    readonly execHash?: string;
  }) => Effect.Effect<
    {
      readonly rejected: true;
      readonly ns: string;
      readonly key: string;
      readonly execHash?: string;
    },
    ProfileSyncError
  >;
  readonly rejectBatch: (input: {
    readonly items: ReadonlyArray<{
      readonly ns: string;
      readonly key: string;
      readonly execHash?: string;
    }>;
  }) => Effect.Effect<
    {
      readonly results: ReadonlyArray<{
        readonly ns: string;
        readonly key: string;
        readonly execHash?: string;
        readonly ok: boolean;
        readonly error?: string;
      }>;
      readonly rejectedCount: number;
      readonly failedCount: number;
    },
    ProfileSyncError
  >;
  readonly trustSkillOrigin: (input: {
    readonly skillSlug: string;
    readonly originMemberId: ProfileMemberId;
    readonly enabled: boolean;
  }) => Effect.Effect<
    { readonly skillSlug: string; readonly originSignPubHex: string; readonly enabled: boolean },
    ProfileSyncError
  >;
  readonly listMemberExecTrust: () => Effect.Effect<
    ProfileSyncListMemberExecTrustResult,
    ProfileSyncError
  >;
  readonly setMemberExecTrust: (input: {
    readonly originMemberId: ProfileMemberId;
    readonly enabled: boolean;
  }) => Effect.Effect<
    {
      readonly originMemberId: ProfileMemberId;
      readonly originSignPubHex: string;
      readonly enabled: boolean;
    },
    ProfileSyncError
  >;
  readonly resolvePeerLinkRuntimeModeCeiling: (input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly label?: string | undefined;
  }) => Effect.Effect<RuntimeMode | undefined>;
  readonly listMachineInstructions: () => Effect.Effect<
    ProfileSyncListMachineInstructionsResult,
    ProfileSyncError
  >;
  readonly rollbackSkill: (input: {
    readonly skillSlug: string;
  }) => Effect.Effect<
    { readonly rolledBack: true; readonly skillSlug: string; readonly execHash: string },
    ProfileSyncError
  >;
  readonly revertEntry: (input: { readonly ns: string; readonly key: string }) => Effect.Effect<
    {
      readonly reverted: true;
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
    },
    ProfileSyncError
  >;
  readonly getMcpOAuthCoordinator: () => Effect.Effect<McpClientOAuth.McpOAuthSyncCoordinatorShape>;
  readonly discardFutureEntry: (input: {
    readonly ns: string;
    readonly key: string;
  }) => Effect.Effect<
    { readonly discarded: true; readonly ns: string; readonly key: string },
    ProfileSyncError
  >;
  readonly setMachineOverride: (input: {
    readonly ns: string;
    readonly key: string;
    readonly enabled: boolean;
  }) => Effect.Effect<
    { readonly ns: string; readonly key: string; readonly enabled: boolean },
    ProfileSyncError
  >;
  readonly resetToShared: (input: {
    readonly ns: string;
    readonly key: string;
  }) => Effect.Effect<
    { readonly ns: string; readonly key: string; readonly enabled: boolean },
    ProfileSyncError
  >;
  readonly resetAllToShared: () => Effect.Effect<
    { readonly clearedCount: number },
    ProfileSyncError
  >;
  readonly setCredentialSync: (input: {
    readonly enabled: boolean;
  }) => Effect.Effect<
    { readonly enabled: boolean; readonly syncedCredentialCount: number },
    ProfileSyncError
  >;
  readonly setAlwaysOn: (
    input: ProfileSyncSetAlwaysOnInput,
  ) => Effect.Effect<ProfileSyncSetAlwaysOnResult, ProfileSyncError>;
  readonly publishLocalCredentialsNow: () => Effect.Effect<
    { readonly publishedCount: number },
    ProfileSyncError
  >;
  readonly listMachineOverrides: () => Effect.Effect<
    ReadonlyArray<{ readonly ns: string; readonly key: string; readonly setAt: string }>,
    ProfileSyncError
  >;
  readonly readClientPrefs: (
    input?: ProfileSyncReadClientPrefsInput,
  ) => Effect.Effect<ProfileSyncReadClientPrefsResult, ProfileSyncError>;
  readonly writeClientPrefs: (
    input: ProfileSyncWriteClientPrefsInput,
  ) => Effect.Effect<ProfileSyncWriteClientPrefsResult, ProfileSyncError>;
  readonly subscribeClientPrefs: (
    input?: ProfileSyncSubscribeClientPrefsInput,
  ) => Stream.Stream<ProfileSyncClientPrefsEvent, ProfileSyncError>;
  readonly listMemberDigests: () => Effect.Effect<
    ProfileSyncListMemberDigestsResult,
    ProfileSyncError
  >;
  readonly refreshSelfOrigins: (options?: {
    readonly fullResolve?: boolean;
  }) => Effect.Effect<{ readonly updated: boolean; readonly origins: ReadonlyArray<string> }>;
  readonly vouchClientSession: (
    input: ProfileSyncVouchClientSessionInput,
    caller: {
      readonly sessionId?: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    },
  ) => Effect.Effect<ProfileSyncVouchClientSessionResult, ProfileSyncError>;
  readonly redeemSessionVoucher: (
    input: ProfileSyncVouchExchangeInput,
    options?: { readonly derivedClient?: AuthClientMetadata },
  ) => Effect.Effect<AuthAccessTokenResult, ProfileSyncError>;

  readonly exportBackup: (input: {
    readonly passphrase: string;
  }) => Effect.Effect<
    { readonly bytesBase64: string; readonly entryCount: number; readonly blobCount: number },
    ProfileSyncError
  >;
  readonly importBackup: (input: {
    readonly bytesBase64: string;
    readonly passphrase: string;
    readonly alwaysOn?: boolean;
    readonly origins?: ReadonlyArray<string>;
  }) => Effect.Effect<
    {
      readonly profileId: ProfileId;
      readonly importedEntryCount: number;
      readonly importedBlobCount: number;
    },
    ProfileSyncError
  >;

  // First-Reconcile Gate
  readonly isFirstReconcileCompleted: Effect.Effect<boolean>;
  readonly awaitFirstReconcile: (timeoutMs?: number) => Effect.Effect<void>;
  readonly isApplyingProjection: Effect.Effect<boolean>;

  // Domain Publish Hooks
  readonly publishLocalSettingsChange: (input: {
    readonly rawStoredSettings?: Readonly<Record<string, unknown>>;
    readonly userSettings: ServerSettings;
    readonly previousUserSettings?: ServerSettings;
    readonly credentialUserSettings?: ServerSettings;
    readonly explicitlyChangedKeys?: ReadonlySet<string>;
    readonly absentOnly?: boolean;
  }) => Effect.Effect<{ readonly publishedCount: number }, ProfileSyncError>;
  readonly publishLocalSharedInstruction: (input: {
    readonly scope: "shared" | "repo";
    readonly repoScopeKey?: string;
    readonly text: string;
    /** When true, re-reads the committed row inside `publishSemaphore` so concurrent writers never publish stale text. */
    readonly fromLocalStore?: boolean;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalMachineInstruction: (input: {
    readonly text: string;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalMemoryChange: (input: {
    readonly scope: MemoryScopeId;
    readonly scopeLabel?: string;
    readonly name: string;
    readonly note: MemoryStore.SyncedMemoryNote | null;
    readonly purge?: boolean;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalSkillChange: (input: {
    readonly source: "watcher_scan" | "reconcile_scan" | "explicit_user_delete";
    readonly storeReadable: boolean;
    readonly previousCount: number;
    readonly skills: ReadonlyArray<{
      readonly slug: string;
      readonly payload: SyncedSkillPayload;
      readonly blobs?: ReadonlyMap<string, Uint8Array>;
    }>;
    readonly deletedSlugs: ReadonlyArray<string>;
    readonly confirmedByUser?: boolean;
  }) => Effect.Effect<
    { readonly publishedCount: number; readonly breaker: MassDeleteBreakerResult },
    ProfileSyncError
  >;
  readonly publishLocalScheduleReplicas: (
    replicas: ReadonlyArray<ScheduledTaskService.ScheduleReplica>,
    removedTaskIds?: ReadonlyArray<ScheduledTaskId>,
  ) => Effect.Effect<{ readonly publishedCount: number }, ProfileSyncError>;
  readonly publishLocalThemeChange: (input: {
    readonly themeId: string;
    readonly theme: EnvironmentTheme.SyncedThemeFile | null;
    readonly css?: string | null;
    readonly background?: EnvironmentTheme.SyncedThemeBackground | null;
  }) => Effect.Effect<{ readonly publishedCount: number }, ProfileSyncError>;
  readonly publishLocalKeybindingDeltas: (input: {
    readonly platform: Keybindings.KeybindingSyncPlatform;
    readonly entries: ReadonlyArray<Keybindings.SyncedKeybindingDeltaPatch>;
    readonly fromDiskWatcher?: boolean;
  }) => Effect.Effect<
    { readonly publishedCount: number; readonly skippedDuringProjection?: boolean },
    ProfileSyncError
  >;
  readonly publishLocalRepoSettings: (input: {
    readonly repoScopeKey: string;
    readonly payload: SyncedRepoSettingsPayload;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalProjectMetadataForProject: (
    projectId: ProjectId,
    changed?: { readonly projectIcon?: boolean; readonly trackedFolders?: boolean },
  ) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalPluginChange: (input: {
    readonly plugins: ReadonlyArray<{
      readonly id: PluginId;
      readonly payload: SyncedPluginPayload;
      readonly blobs?: ReadonlyMap<string, Uint8Array>;
    }>;
    readonly deletedIds: ReadonlyArray<string>;
  }) => Effect.Effect<{ readonly publishedCount: number }, ProfileSyncError>;
  readonly publishLocalWorkflowChange: (input: {
    readonly name: string;
    readonly deleted?: boolean;
    readonly runsOn?: ProfileMemberId | null;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;
  readonly publishLocalIssueTrackerAccount: (input: {
    readonly tracker: IssueTrackerKind;
    readonly accountId: IssueTrackerAccountId | null;
    readonly deleted?: boolean;
  }) => Effect.Effect<{ readonly published: boolean }, ProfileSyncError>;

  // Repo Binding Policy, Projection Hash Reset & Backfill
  readonly clearRepoAppliedProjectionHashes: (
    repoScopeKey: string,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly bindRepoProject: (input: {
    readonly projectId: ProjectId;
    readonly repoScopeKey?: string;
    readonly boundVia?: ActiveRepoBindingVia;
    readonly workspaceRoot?: string;
    readonly explicitJoinOrBind?: boolean;
  }) => Effect.Effect<RepoBindings.StoredRepoBinding, ProfileSyncError>;
  readonly unlinkRepoProject: (input: {
    readonly projectId: ProjectId;
  }) => Effect.Effect<RepoBindings.StoredRepoBinding, ProfileSyncError>;
  readonly removeProjectBinding: (projectId: ProjectId) => Effect.Effect<void, ProfileSyncError>;
  readonly evaluateProjectBinding: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly source: RepoBindingTriggerSource;
    readonly requestedCloneUrl?: string;
  }) => Effect.Effect<RepoBindingDecision, ProfileSyncError>;
  readonly backfillNow: (options?: {
    readonly force?: boolean;
    readonly explicitJoinOrBind?: boolean;
    readonly chunkSize?: number;
  }) => Effect.Effect<
    {
      readonly memory: ReadonlyArray<BackfillMemoryScopeResult>;
      readonly instructionsMoved: number;
      readonly settingsAuthored: number;
    },
    ProfileSyncError
  >;
}

export class ProfileSyncService extends Context.Service<
  ProfileSyncService,
  ProfileSyncServiceShape
>()("onicode/profileSync/ProfileSyncService") {}

export type ProjectMutationBindingEvent =
  | {
      readonly type: "created";
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly source: "user_add_folder" | "agent_created";
    }
  | {
      readonly type: "updated";
      readonly projectId: ProjectId;
      readonly previousWorkspaceRoot: string | undefined;
      readonly workspaceRoot: string;
    }
  | {
      readonly type: "deleted";
      readonly projectId: ProjectId;
    };

/**
 * Shared repo-binding lifecycle hook invoked after project create/update/delete from both WS and MCP.
 * Accepts optional pre-captured service options (for layer-built WS handlers) or resolves them from
 * the current Effect context via `Effect.serviceOption` (for MCP toolkit handlers).
 */
export const applyProjectMutationBindingHook = Effect.fn(
  "ProfileSync.applyProjectMutationBindingHook",
)(function* (
  event: ProjectMutationBindingEvent,
  deps?: {
    readonly profileSync?: Option.Option<ProfileSyncServiceShape>;
    readonly repoBindings?: Option.Option<RepoBindings.RepoBindingRepository["Service"]>;
  },
) {
  const profileSyncOpt = deps?.profileSync ?? (yield* Effect.serviceOption(ProfileSyncService));
  const repoBindingsOpt =
    deps?.repoBindings ?? (yield* Effect.serviceOption(RepoBindings.RepoBindingRepository));

  if (event.type === "created") {
    if (Option.isSome(profileSyncOpt)) {
      yield* profileSyncOpt.value
        .evaluateProjectBinding({
          projectId: event.projectId,
          workspaceRoot: event.workspaceRoot,
          source: event.source,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    return;
  }

  if (event.type === "updated") {
    if (event.previousWorkspaceRoot === event.workspaceRoot) return;
    if (Option.isSome(profileSyncOpt)) {
      yield* profileSyncOpt.value
        .evaluateProjectBinding({
          projectId: event.projectId,
          workspaceRoot: event.workspaceRoot,
          source: "workspace_root_changed",
        })
        .pipe(Effect.ignoreCause({ log: true }));
    } else if (Option.isSome(repoBindingsOpt)) {
      yield* repoBindingsOpt.value.remove(event.projectId).pipe(Effect.ignoreCause({ log: true }));
    }
    return;
  }

  if (Option.isSome(profileSyncOpt)) {
    yield* profileSyncOpt.value
      .removeProjectBinding(event.projectId)
      .pipe(Effect.ignoreCause({ log: true }));
  } else if (Option.isSome(repoBindingsOpt)) {
    yield* repoBindingsOpt.value.remove(event.projectId).pipe(Effect.ignoreCause({ log: true }));
  }
});

function parseS3RelayEntryPayload(
  entry: SignedLedgerEntry | null,
): Extract<ProfileRelayConfig, { readonly kind: "s3" }> | null {
  if (entry === null || entry.deleted > 0) return null;
  const payload = decodeEntryJsonPayload(entry.value);
  if (!isRecord(payload) || payload.kind !== "s3") return null;
  if (
    typeof payload.endpoint !== "string" ||
    typeof payload.bucket !== "string" ||
    typeof payload.region !== "string"
  ) {
    return null;
  }
  return {
    kind: "s3",
    enabled: payload.enabled !== false,
    endpoint: payload.endpoint,
    bucket: payload.bucket,
    region: payload.region,
    prefix: typeof payload.prefix === "string" ? payload.prefix : "",
    forcePathStyle: payload.forcePathStyle === true,
  };
}

function clearFileSqliteTables(dbPath: string): void {
  if (dbPath === ":memory:" || !NodeFS.existsSync(dbPath)) return;
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE;");
    for (const table of [
      "profile",
      "entries",
      "withdrawals",
      "blobs",
      "approvals",
      "skill_auto_accept",
      "member_exec_trust",
      "machine_override_keys",
      "cursors",
      "instruction_history",
      "settings_restore_log",
      "local_decisions",
      "attention",
      "relay_peer_state",
      "relay_blob_index",
      "applied_projection_hashes",
    ]) {
      db.exec(`DELETE FROM ${table};`);
    }
    db.exec("COMMIT;");
  } catch {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback failure on partial error.
    }
  } finally {
    db.close();
  }
}

function clearFileSqliteRelayTables(dbPath: string): void {
  if (dbPath === ":memory:" || !NodeFS.existsSync(dbPath)) return;
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("DELETE FROM relay_peer_state;");
    db.exec("DELETE FROM relay_blob_index;");
    db.exec("COMMIT;");
  } catch {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback failure on partial error.
    }
  } finally {
    db.close();
  }
}

export const makeWithOptions = Effect.fn("ProfileSync.makeWithOptions")(function* (
  options: ProfileSyncServiceOptions = {},
) {
  const rawLedger = yield* ProfileLedger;
  const crypto = yield* ProfileCrypto;

  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const serverSettingsOpt = yield* Effect.serviceOption(
    ServerSettingsService.ServerSettingsService,
  );
  const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const directEndpointsOpt = yield* Effect.serviceOption(DirectEndpoints.DirectEndpoints);
  const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const envAuthOpt = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const instructionsOpt = yield* Effect.serviceOption(InstructionsService.InstructionsService);
  const memoryStoreOpt = yield* Effect.serviceOption(MemoryStore.MemoryStore);
  const skillStoreOpt = yield* Effect.serviceOption(SkillStore.SkillStore);
  const pluginServiceOpt = yield* Effect.serviceOption(PluginService.PluginService);
  const workflowDefsOpt = yield* Effect.serviceOption(WorkflowRuntime.WorkflowDefinitions);
  const workflowTriggerControlOpt = yield* Effect.serviceOption(
    WorkflowTriggerControl.WorkflowTriggerControl,
  );
  const scheduledTasksOpt = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const themeServiceOpt = yield* Effect.serviceOption(EnvironmentTheme.EnvironmentThemeService);
  const keybindingsOpt = yield* Effect.serviceOption(Keybindings.Keybindings);
  const issueBindingsOpt = yield* Effect.serviceOption(
    IssueTrackerBindings.IssueTrackerBindingsRepository,
  );
  const issueTrackerRegistryOpt = yield* Effect.serviceOption(
    IssueTrackerRegistry.IssueTrackerRegistry,
  );
  const repoBindingsOpt = yield* Effect.serviceOption(RepoBindings.RepoBindingRepository);
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const enrichmentOpt = yield* Effect.serviceOption(
    ProjectEnrichmentService.ProjectEnrichmentService,
  );
  const agentInstructionsOpt = yield* Effect.serviceOption(
    AgentInstructions.AgentInstructionsRepository,
  );
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const processRunnerOpt = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);

  const policySummary = Option.isSome(managedPolicyOpt)
    ? managedPolicyOpt.value.summary
    : undefined;
  const managedSettings = Option.isSome(managedPolicyOpt)
    ? managedPolicyOpt.value.settings
    : unmanagedSettings;
  const resolvedStateDir =
    options.stateDir ??
    (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined);
  const dbPath =
    options.dbPath ??
    (resolvedStateDir !== undefined
      ? NodePath.join(resolvedStateDir, "profile.sqlite")
      : undefined);

  const clockTracker = createClockStateTracker();
  const sessionRegistry = createSessionRegistry();
  const offerRoutes = createOfferRouteRegistry();
  const pipeHub = createProfilePipeHub();
  const scopeOpt = yield* Effect.serviceOption(Scope.Scope);

  const firstReconcileDeferred = yield* Deferred.make<void>();
  const firstReconcileRef = yield* Ref.make(false);
  const applyingProjectionRef = yield* Ref.make(false);
  const projectionSemaphore = yield* Semaphore.make(1);
  const publishSemaphore = yield* Semaphore.make(1);
  const selfRecordSemaphore = yield* Semaphore.make(1);
  const vouchNonceSemaphore = yield* Semaphore.make(1);
  const relayPushSemaphore = yield* Semaphore.make(1);
  const clientPrefsPubSub = yield* PubSub.sliding<{
    readonly namespaces: ReadonlyArray<string>;
    readonly feedSeq: number;
  }>(64);
  const directNudgeStateRef = yield* Ref.make<{
    readonly activeToken: symbol | null;
    readonly dirty: boolean;
  }>({ activeToken: null, dirty: false });
  const directNudgeFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const relayPushStateRef = yield* Ref.make<{
    readonly activeToken: symbol | null;
    readonly dirty: boolean;
  }>({ activeToken: null, dirty: false });
  const relayPushFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const explicitOriginsRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const explicitOriginsLoadedProfileIdRef = yield* Ref.make<ProfileId | null>(null);
  const explicitAlwaysOnRef = yield* Ref.make<boolean | null>(null);
  const explicitAlwaysOnLoadedProfileIdRef = yield* Ref.make<ProfileId | null>(null);
  const inboundDirtyRef = yield* Ref.make(false);
  const inboundSyncCompletedSinceJoinRef = yield* Ref.make(false);
  const coalescedProjectionScheduledRef = yield* Ref.make(false);
  const coalescedProjectionFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
  const hasProjectedOnceRef = yield* Ref.make(false);
  const remoteSchedulesHydratedRef = yield* Ref.make(false);
  const lastProjectedFeedSeqRef = yield* Ref.make(-1);
  const lastPendingApprovalCountRef = yield* Ref.make(0);
  const lastReconciledAtRef = yield* Ref.make<IsoDateTime | null>(null);
  const lastRelaySyncedAtRef = yield* Ref.make<IsoDateTime | null>(null);
  const lastRelayWarningRef = yield* Ref.make<string | undefined>(undefined);
  const detachedRef = yield* Ref.make(false);
  const activeProfileRef = yield* Ref.make<boolean | null>(null);
  const pendingRetrySettingEventsRef = yield* Ref.make<
    ReadonlyArray<{
      readonly event: ServerSettingsService.ServerSettingsMutationEvent;
      readonly keys: ReadonlySet<string>;
    }>
  >([]);
  const pendingRetryInstructionPublishesRef = yield* Ref.make<
    ReadonlyArray<{
      readonly scope: "shared" | "repo";
      readonly repoScopeKey?: string;
      readonly text: string;
    }>
  >([]);
  const memoryMutationRevRef = yield* Ref.make(0);
  const lastCoverageEmittedAtMsRef = yield* Ref.make(0);
  const pendingMemberIdRef = yield* Ref.make<ProfileMemberId | null>(null);
  const profileNameRef = yield* Ref.make<string | null>(null);
  const localRelayFolderPathRef = yield* Ref.make<string | null>(null);
  const localRelayS3CredsRef = yield* Ref.make<RelayS3Credentials | null>(null);

  const lastSyncedAtByMember = new Map<ProfileMemberId, IsoDateTime>();
  const lastTransportByMember = new Map<ProfileMemberId, "direct" | "ssh" | "pipe" | "relay">();
  const rolledBackSkillContentHashBySlug = new Map<string, string>();
  const recentlyProjectedSkills = new Map<
    string,
    { readonly deleted: boolean; readonly contentHash: string | null; readonly atMs: number }
  >();
  const recentlyProjectedThemes = new Map<
    string,
    {
      readonly deleted: boolean;
      readonly themeJson: string | null;
      readonly cssSuppressed: boolean;
      readonly atMs: number;
    }
  >();
  const recentlyProjectedPlugins = new Map<
    string,
    { readonly deleted: boolean; readonly payloadDigest: string | null; readonly atMs: number }
  >();
  const recentlyProjectedWorkflows = new Map<
    string,
    { readonly deleted: boolean; readonly closureHash: string | null; readonly atMs: number }
  >();
  let keybindingProjectionDepth = 0;
  const recentlyProjectedKeybindingRules = new Map<
    string,
    { readonly ruleJson: string | null; readonly atMs: number }
  >();
  const MEMBER_EXEC_TRUST_BOOTSTRAP_KIND = "member_exec_trust_bootstrap_v1";
  const isSafeFieldKey = (key: string): boolean =>
    key.length > 0 && key !== "__proto__" && key !== "constructor" && key !== "prototype";
  let cachedPeerTrustSnapshot: {
    readonly profileId: ProfileId;
    readonly selfMemberId: ProfileMemberId;
    readonly clockState: ProfileSyncStatus["clockState"];
    readonly memberByEnvId: ReadonlyMap<string, ProfileMemberId>;
    readonly membersByLabel: ReadonlyMap<string, ReadonlyArray<ProfileMemberId>>;
    readonly peerEnvIdByLabel: ReadonlyMap<string, EnvironmentId>;
    readonly trustedMemberIds: ReadonlySet<ProfileMemberId>;
    readonly activeMembers: ReadonlySet<ProfileMemberId>;
    readonly hasUntrustedActiveMember: boolean;
  } | null = null;
  const invalidatePeerTrustCache = () => {
    cachedPeerTrustSnapshot = null;
  };
  const mcpOAuthFirstDeferralByKey = new Map<string, number>();
  const completedBackfillCursors = new Set<string>();
  const cachedRepoIdentities = new Map<
    string,
    {
      readonly identity: RepositoryIdentity | null;
      readonly checkedAtMs: number;
      readonly gitConfigMtimeMs: number | null;
    }
  >();
  let cachedMemoryNotesCoverage: {
    readonly cacheKey: string;
    readonly computedAtMs: number;
    readonly local: number;
    readonly held: number;
  } | null = null;
  const resetVolatileProfileCaches = Effect.gen(function* () {
    completedBackfillCursors.clear();
    cachedRepoIdentities.clear();
    cachedMemoryNotesCoverage = null;
    invalidatePeerTrustCache();
    yield* Ref.set(activeProfileRef, null);
    yield* Ref.set(pendingRetrySettingEventsRef, []);
    yield* Ref.set(pendingRetryInstructionPublishesRef, []);
    yield* Ref.set(lastCoverageEmittedAtMsRef, 0);
  });
  const duplicateReplicaIds = new Set<string>();
  const duplicateMemberIds = new Set<string>();
  const clockOrEquivocationAlarmMemberIds = new Set<string>();
  const revokedVouchedMembers = new Set<ProfileMemberId>();
  let cachedDialer: { readonly profileId: ProfileId; readonly dialer: ProfileDialer } | null = null;
  let cachedRelay: {
    readonly profileId: ProfileId;
    readonly targetKey: string;
    readonly kind: "folder" | "s3";
    readonly sync: ProfileRelaySync;
  } | null = null;

  const emitClientPrefsChanged = Effect.fnUntraced(function* (namespaces: ReadonlyArray<string>) {
    const filtered = [...new Set(namespaces)].filter((ns) => CLIENT_PREF_STREAM_NAMESPACES.has(ns));
    if (filtered.length === 0) return;
    const profile = yield* rawLedger.getProfile().pipe(Effect.orElseSucceed(() => null));
    const feedSeq = profile !== null ? Math.max(0, profile.nextFeedSeq - 1) : 0;
    yield* PubSub.publish(clientPrefsPubSub, { namespaces: filtered, feedSeq }).pipe(Effect.ignore);
  });

  const closeMemberSessions = Effect.fnUntraced(function* (
    memberId: ProfileMemberId,
    code: number,
    reason: string,
  ) {
    for (const session of sessionRegistry.getMemberSessions(memberId)) {
      sessionRegistry.unregister(session.sessionId);
      if (session.close !== undefined) {
        yield* session.close(code, reason).pipe(Effect.ignore);
      }
    }
  });

  const closeAllRegistrySessions = Effect.fnUntraced(function* (code: number, reason: string) {
    for (const session of sessionRegistry.listActive()) {
      sessionRegistry.unregister(session.sessionId);
      if (session.close !== undefined) {
        yield* session.close(code, reason).pipe(Effect.ignore);
      }
    }
  });

  const scheduleDirectNudge = Effect.fnUntraced(function* () {
    const activeSessions = sessionRegistry.listActive();
    if (
      !activeSessions.some(
        (session) => session.mode === "persistent" && session.sendNudge !== undefined,
      )
    ) {
      return;
    }
    const token = yield* Ref.modify(directNudgeStateRef, (state) => {
      if (state.activeToken !== null) {
        return [null, { activeToken: state.activeToken, dirty: true }] as const;
      }
      const nextToken = Symbol("directNudge");
      return [nextToken, { activeToken: nextToken, dirty: true }] as const;
    });
    if (token === null) return;

    const flushLoop = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(DIRECT_NUDGE_COALESCE_MS));
        const shouldRun = yield* Ref.modify(directNudgeStateRef, (state) =>
          state.activeToken === token && state.dirty
            ? ([true, { activeToken: token, dirty: false }] as const)
            : ([
                false,
                state.activeToken === token ? { activeToken: null, dirty: false } : state,
              ] as const),
        );
        if (!shouldRun) return;
        const profile = yield* rawLedger.getProfile().pipe(Effect.orElseSucceed(() => null));
        if (profile !== null) {
          const memberEntries = yield* rawLedger
            .listEntries(MEMBER_NAMESPACE)
            .pipe(Effect.orElseSucceed(() => []));
          const localDecisions = yield* rawLedger
            .listLocalDecisions()
            .pipe(Effect.orElseSucceed(() => []));
          const roster = resolveRoster(memberEntries, profile.founderMemberId, localDecisions);
          const feedSeq = Math.max(0, profile.nextFeedSeq - 1);
          for (const session of sessionRegistry.listActive()) {
            if (!roster.activeMembers.has(session.memberId)) {
              sessionRegistry.unregister(session.sessionId);
              if (session.close !== undefined) {
                yield* session.close(4003, "member_removed").pipe(Effect.ignore);
              }
              continue;
            }
            if (session.mode === "persistent" && session.sendNudge !== undefined) {
              yield* session.sendNudge(feedSeq).pipe(Effect.ignore);
            }
          }
        }
        const continueLoop = yield* Ref.modify(directNudgeStateRef, (state) => {
          if (state.activeToken !== token) return [false, state] as const;
          if (state.dirty) return [true, { activeToken: token, dirty: true }] as const;
          return [false, { activeToken: null, dirty: false }] as const;
        });
        if (!continueLoop) return;
      }
    });

    const task = flushLoop.pipe(
      Effect.ensuring(
        Ref.modify(directNudgeStateRef, (state) =>
          state.activeToken === token
            ? ([true, { activeToken: null, dirty: false }] as const)
            : ([false, state] as const),
        ).pipe(
          Effect.flatMap((owned) => (owned ? Ref.set(directNudgeFiberRef, null) : Effect.void)),
        ),
      ),
      Effect.ignore,
    );

    const fiber = Option.isSome(scopeOpt)
      ? yield* task.pipe(Effect.forkIn(scopeOpt.value))
      : yield* Effect.forkDetach(task);
    yield* Ref.set(directNudgeFiberRef, fiber);
  });

  const scheduleDebouncedRelayPush = Effect.fnUntraced(function* () {
    if (cachedRelay === null) return;
    const token = yield* Ref.modify(relayPushStateRef, (state) => {
      if (state.activeToken !== null) {
        return [null, { activeToken: state.activeToken, dirty: true }] as const;
      }
      const nextToken = Symbol("relayPush");
      return [nextToken, { activeToken: nextToken, dirty: true }] as const;
    });
    if (token === null) return;

    const flushLoop = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(RELAY_PUSH_DEBOUNCE_MS));
        const shouldRun = yield* Ref.modify(relayPushStateRef, (state) =>
          state.activeToken === token && state.dirty
            ? ([true, { activeToken: token, dirty: false }] as const)
            : ([
                false,
                state.activeToken === token ? { activeToken: null, dirty: false } : state,
              ] as const),
        );
        if (!shouldRun) return;
        const active = cachedRelay;
        if (active !== null) {
          const profile = yield* rawLedger.getProfile().pipe(Effect.orElseSucceed(() => null));
          if (profile !== null && profile.profileId === active.profileId) {
            const selfEntry = yield* rawLedger
              .getEntry(MEMBER_NAMESPACE, memberSelfKey(profile.memberId))
              .pipe(Effect.orElseSucceed(() => null));
            const selfPayload = selfEntry !== null ? decodeEntryJsonPayload(selfEntry.value) : null;
            const alwaysOn = isRecord(selfPayload) && selfPayload.alwaysOn === true;
            yield* relayPushSemaphore
              .withPermits(1)(
                Effect.gen(function* () {
                  const nowMs = yield* Clock.currentTimeMillis;
                  yield* active.sync.pushToRelay({ nowMs, alwaysOn });
                }),
              )
              .pipe(Effect.ignore);
          }
        }
        const continueLoop = yield* Ref.modify(relayPushStateRef, (state) => {
          if (state.activeToken !== token) return [false, state] as const;
          if (state.dirty) return [true, { activeToken: token, dirty: true }] as const;
          return [false, { activeToken: null, dirty: false }] as const;
        });
        if (!continueLoop) return;
      }
    });

    const task = flushLoop.pipe(
      Effect.ensuring(
        Ref.modify(relayPushStateRef, (state) =>
          state.activeToken === token
            ? ([true, { activeToken: null, dirty: false }] as const)
            : ([false, state] as const),
        ).pipe(Effect.flatMap((owned) => (owned ? Ref.set(relayPushFiberRef, null) : Effect.void))),
      ),
      Effect.ignore,
    );
    const fiber = Option.isSome(scopeOpt)
      ? yield* task.pipe(Effect.forkIn(scopeOpt.value))
      : yield* Effect.forkDetach(task);
    yield* Ref.set(relayPushFiberRef, fiber);
  });

  const ledger: ProfileLedger["Service"] = {
    ...rawLedger,
    authorEntry: (input) =>
      rawLedger
        .authorEntry(input)
        .pipe(
          Effect.tap(() =>
            Effect.all([
              scheduleDirectNudge(),
              scheduleDebouncedRelayPush(),
              emitClientPrefsChanged([input.ns]),
            ]).pipe(Effect.asVoid),
          ),
        ),
    authorBatch: (input) =>
      rawLedger
        .authorBatch(input)
        .pipe(
          Effect.tap((entries) =>
            entries.length === 0
              ? Effect.void
              : Effect.all([
                  scheduleDirectNudge(),
                  scheduleDebouncedRelayPush(),
                  emitClientPrefsChanged(entries.map((entry) => entry.ns)),
                ]).pipe(Effect.asVoid),
          ),
        ),
    removeMemberAtomic: (input) =>
      rawLedger
        .removeMemberAtomic(input)
        .pipe(
          Effect.tap(() =>
            Effect.all([scheduleDirectNudge(), scheduleDebouncedRelayPush()]).pipe(Effect.asVoid),
          ),
        ),
    mergeEntry: (entry, mergeOpts) =>
      rawLedger
        .mergeEntry(entry, mergeOpts)
        .pipe(
          Effect.tap((outcome) =>
            outcome.outcome === "applied" ? emitClientPrefsChanged([entry.ns]) : Effect.void,
          ),
        ),
    mergeBatch: (entries, mergeOpts) =>
      rawLedger.mergeBatch(entries, mergeOpts).pipe(
        Effect.tap((outcomes) => {
          const appliedNamespaces: Array<string> = [];
          for (let index = 0; index < outcomes.length; index += 1) {
            if (outcomes[index]?.outcome === "applied") {
              const entry = entries[index];
              if (entry !== undefined) appliedNamespaces.push(entry.ns);
            }
          }
          return appliedNamespaces.length > 0
            ? emitClientPrefsChanged(appliedNamespaces)
            : Effect.void;
        }),
      ),
    applyWithdrawWithReplacements: (withdrawal, withdrawOpts) =>
      rawLedger
        .applyWithdrawWithReplacements(withdrawal, withdrawOpts)
        .pipe(
          Effect.tap((result) =>
            result.applied && result.appliedReplacements.length > 0
              ? emitClientPrefsChanged(result.appliedReplacements.map((entry) => entry.ns))
              : Effect.void,
          ),
        ),
  };

  const stopCoalescedProjectionFiber = Effect.fnUntraced(function* () {
    const fiber = yield* Ref.getAndSet(coalescedProjectionFiberRef, null);
    yield* Ref.set(coalescedProjectionScheduledRef, false);
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
    const nudgeFiber = yield* Ref.getAndSet(directNudgeFiberRef, null);
    yield* Ref.set(directNudgeStateRef, { activeToken: null, dirty: false });
    if (nudgeFiber !== null) {
      yield* Fiber.interrupt(nudgeFiber).pipe(Effect.ignore);
    }
    const relayFiber = yield* Ref.getAndSet(relayPushFiberRef, null);
    yield* Ref.set(relayPushStateRef, { activeToken: null, dirty: false });
    if (relayFiber !== null) {
      yield* Fiber.interrupt(relayFiber).pipe(Effect.ignore);
    }
    if (cachedDialer !== null) {
      yield* cachedDialer.dialer.stopPersistentSessions().pipe(Effect.ignore);
    }
    yield* closeAllRegistrySessions(1000, "service_shutdown");
  });

  if (Option.isSome(scopeOpt)) {
    yield* Scope.addFinalizer(
      scopeOpt.value,
      stopCoalescedProjectionFiber().pipe(
        Effect.andThen(PubSub.shutdown(clientPrefsPubSub).pipe(Effect.ignore)),
      ),
    );
  }

  const isSyncDisabledByPolicy = () =>
    managedCapabilityDenial(policySummary, "profileSync") !== undefined;

  const readSecretString = (name: string): Effect.Effect<string | null> =>
    Option.isSome(secretStoreOpt)
      ? secretStoreOpt.value.get(name).pipe(
          Effect.map((opt) => (Option.isSome(opt) ? UTF8_DECODER.decode(opt.value) : null)),
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(null);

  const writeSecretString = (name: string, value: string): Effect.Effect<void> =>
    Option.isSome(secretStoreOpt)
      ? secretStoreOpt.value.set(name, UTF8_ENCODER.encode(value)).pipe(Effect.ignore)
      : Effect.void;

  const removeSecret = (name: string): Effect.Effect<void> =>
    Option.isSome(secretStoreOpt)
      ? secretStoreOpt.value.remove(name).pipe(Effect.ignore)
      : Effect.void;

  const assertPolicyAllows = (
    capability:
      | "profileSync"
      | "profileSyncRelay"
      | "profileSyncSkillAutoAccept"
      | "profileSyncCredentials",
  ): Effect.Effect<void, ProfileSyncError> => {
    const denied = managedCapabilityDenial(policySummary, capability);
    return denied !== undefined
      ? Effect.fail(new ProfileSyncError({ reason: "policy_denied", detail: denied }))
      : Effect.void;
  };

  const resolveLocalIdentity = Effect.fn("ProfileSync.resolveLocalIdentity")(function* () {
    const hostPlatform = yield* HostProcess.Platform;
    const hostArch = yield* HostProcess.Architecture;
    const hostName = yield* HostProcess.Hostname;

    let environmentId = options.environmentId;
    let label = options.label;
    let platform = options.platform;
    let alwaysOn: boolean | undefined;

    if (Option.isSome(serverEnvOpt)) {
      if (environmentId === undefined) {
        environmentId = yield* serverEnvOpt.value.getEnvironmentId;
      }
      const descriptor = yield* serverEnvOpt.value.getDescriptor;
      label = label ?? descriptor.label;
      platform = platform ?? descriptor.platform;
      alwaysOn = descriptor.alwaysOn;
    }

    return {
      environmentId: environmentId ?? EnvironmentId.make("env-local"),
      label: (label && label.trim().length > 0 ? label.trim() : hostName) || "Onicode",
      platform: platform ?? {
        os: mapPlatformOs(hostPlatform),
        arch: mapPlatformArch(hostArch),
      },
      ...(alwaysOn !== undefined ? { alwaysOn } : {}),
    };
  });

  const resolveAdvertisableOrigins = Effect.fn("ProfileSync.resolveAdvertisableOrigins")(function* (
    useFullResolve = false,
  ) {
    let endpoints: ReadonlyArray<ServerDirectEndpoint> = [];
    let hasSource = false;
    if (options.resolveDirectOrigins !== undefined) {
      hasSource = true;
      endpoints = yield* options
        .resolveDirectOrigins()
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ServerDirectEndpoint>));
    } else if (Option.isSome(directEndpointsOpt)) {
      hasSource = true;
      endpoints = yield* (
        useFullResolve
          ? directEndpointsOpt.value.resolve()
          : directEndpointsOpt.value.resolveAvailable()
      ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ServerDirectEndpoint>));
    }

    const ranked: Array<{ readonly rank: number; readonly origin: string }> = [];
    const seen = new Set<string>();
    for (const endpoint of endpoints) {
      const normalized = normalizeAdvertisableOrigin(endpoint.httpBaseUrl);
      if (normalized === null || seen.has(normalized)) continue;
      seen.add(normalized);
      const isHttps = normalized.startsWith("https://");
      const rank = endpoint.kind === "tailnet" && isHttps ? 0 : endpoint.kind === "tailnet" ? 1 : 2;
      ranked.push({ rank, origin: normalized });
    }
    ranked.sort((left, right) => left.rank - right.rank || compareLex(left.origin, right.origin));
    return {
      hasSource,
      origins: ranked.map((item) => item.origin),
    };
  });

  const revokeVouchedSessionsForMember = Effect.fn("ProfileSync.revokeVouchedSessionsForMember")(
    function* (memberId: ProfileMemberId) {
      if (Option.isNone(envAuthOpt)) return { revokedCount: 0, ok: true };
      const listRes = yield* Effect.result(envAuthOpt.value.listSessions());
      if (listRes._tag === "Failure") return { revokedCount: 0, ok: false };
      const prefix = `${PROFILE_VOUCH_SESSION_SUBJECT_PREFIX}${memberId}`;
      let revokedCount = 0;
      let allOk = true;
      for (const session of listRes.success) {
        if (session.subject === prefix || session.subject.startsWith(`${prefix}:`)) {
          const revokeRes = yield* Effect.result(envAuthOpt.value.revokeSession(session.sessionId));
          if (revokeRes._tag === "Failure") {
            allOk = false;
          } else if (revokeRes.success) {
            revokedCount += 1;
          }
        }
      }
      return { revokedCount, ok: allOk };
    },
  );

  const pruneExpiredVouchNonces = Effect.fnUntraced(function* (nowMs: number) {
    const decisions = yield* ledger
      .listLocalDecisions(VOUCH_NONCE_DECISION_KIND)
      .pipe(Effect.orElseSucceed(() => []));
    for (const row of decisions) {
      const expiresAtMs = Number(row.decision);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs + VOUCH_MAX_CLOCK_SKEW_MS < nowMs) {
        yield* ledger
          .deleteLocalDecision(VOUCH_NONCE_DECISION_KIND, row.targetId)
          .pipe(Effect.ignore);
      }
    }
  });

  const readRawUserSettings = Effect.fn("ProfileSync.readRawUserSettings")(function* () {
    if (options.readRawUserSettings !== undefined) {
      return yield* options.readRawUserSettings();
    }
    if (Option.isSome(serverConfigOpt)) {
      const settingsPath = serverConfigOpt.value.settingsPath;
      const text = yield* Effect.try({
        try: () =>
          NodeFS.existsSync(settingsPath) ? NodeFS.readFileSync(settingsPath, "utf8") : null,
        catch: mapCauseToProfileSyncError("readRawUserSettings"),
      }).pipe(Effect.orElseSucceed(() => null));
      if (text === null) return undefined;
      const parsed = Option.getOrUndefined(decodeUnknownJsonOption(text));
      return isRecord(parsed) ? parsed : undefined;
    }
    return undefined;
  });

  const loadActiveContext = Effect.fn("ProfileSync.loadActiveContext")(function* () {
    if (yield* Ref.get(detachedRef)) {
      yield* Ref.set(activeProfileRef, false);
      return null;
    }
    const profile = yield* ledger
      .getProfile()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getProfile")));
    if (profile === null) {
      yield* Ref.set(activeProfileRef, false);
      return null;
    }

    const keysOpt = yield* crypto
      .loadMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("loadMemberKeys")));
    if (Option.isNone(keysOpt)) {
      yield* Ref.set(activeProfileRef, false);
      return null;
    }

    const memberEntries = yield* ledger
      .listEntries(MEMBER_NAMESPACE)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMemberEntries")));
    const localDecisions = yield* ledger
      .listLocalDecisions()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listLocalDecisions")));
    const roster = resolveRoster(memberEntries, profile.founderMemberId, localDecisions);
    if (roster.removedMembers.has(profile.memberId)) {
      yield* Ref.set(activeProfileRef, false);
      return null;
    }
    yield* Ref.set(activeProfileRef, true);

    let profileName = yield* Ref.get(profileNameRef);
    if (profileName === null) {
      const metaEntry = yield* ledger
        .getEntry(PROFILE_NAMESPACE, PROFILE_META_KEY)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("getProfileMeta")));
      const metaPayload = metaEntry !== null ? decodeEntryJsonPayload(metaEntry.value) : null;
      if (
        isRecord(metaPayload) &&
        typeof metaPayload.name === "string" &&
        metaPayload.name.trim().length > 0
      ) {
        profileName = metaPayload.name.trim();
        yield* Ref.set(profileNameRef, profileName);
      }
    }

    return {
      profile,
      keys: keysOpt.value,
      roster,
      memberEntries,
      localDecisions,
      profileName: profileName ?? "Shared Profile",
    };
  });

  const requireActiveContext = Effect.fn("ProfileSync.requireActiveContext")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) {
      return yield* new ProfileSyncError({
        reason: "not_in_profile",
        detail: "This environment is not currently joined to a Sync Profile.",
      });
    }
    return ctx;
  });

  // One-time durable migration for pre-Wave-3 joined unmanaged profiles: grants directional trust
  // ONLY to the canonical admitting member (lowest founder BFS depth), never arbitrary later
  // endorsements or the reverse direction, and fails closed on transient ledger read errors.
  const ensureMemberExecTrustBootstrap = Effect.fn("ProfileSync.ensureMemberExecTrustBootstrap")(
    function* (ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>) {
      const doneRes = yield* Effect.result(
        ledger.getLocalDecision(MEMBER_EXEC_TRUST_BOOTSTRAP_KIND, ctx.profile.profileId),
      );
      if (doneRes._tag === "Failure" || doneRes.success !== null) return;
      const wallNowMs = yield* Clock.currentTimeMillis;
      const nowIso = isoFromMs(wallNowMs);
      if (managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust") === undefined) {
        const selfIdentity = ctx.roster.identities.get(ctx.profile.memberId);
        const canonicalAdmitter = selfIdentity?.canonicalAdmittedBy;
        if (
          canonicalAdmitter !== undefined &&
          canonicalAdmitter !== ctx.profile.memberId &&
          ctx.roster.activeMembers.has(canonicalAdmitter)
        ) {
          const pubHex = resolveMemberSignPubHex(ctx.roster, canonicalAdmitter);
          if (pubHex !== null) {
            yield* ledger
              .grantMemberExecTrust({
                originMemberId: canonicalAdmitter,
                originSignPubHex: pubHex,
                grantedAt: nowIso,
              })
              .pipe(Effect.ignore);
          }
        }
      }
      yield* ledger
        .setLocalDecision({
          kind: MEMBER_EXEC_TRUST_BOOTSTRAP_KIND,
          targetId: ctx.profile.profileId,
          decision: "done",
          decidedAt: nowIso,
        })
        .pipe(Effect.ignore);
      invalidatePeerTrustCache();
    },
  );

  const composeDefaultHooks = (): ProjectorStoreHooks => {
    const fallback: ProjectorStoreHooks = {
      ...(Option.isSome(serverSettingsOpt)
        ? {
            getServerSettings: () =>
              serverSettingsOpt.value.getSettings.pipe(
                Effect.mapError(mapCauseToProfileSyncError("getServerSettings")),
              ),
            applyServerSettings: (_nextSettings, patch) =>
              serverSettingsOpt.value
                .updateSettings(patch, { origin: "sync" })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError(mapCauseToProfileSyncError("applyServerSettings")),
                ),
          }
        : {}),
      ...(Option.isSome(repoBindingsOpt) && Option.isSome(serverSettingsOpt)
        ? {
            applyRepoSettings: Effect.fn("ProfileSync.applyRepoSettings")(
              function* (repoScopeKey: string, payload: SyncedRepoSettingsPayload) {
                const bindings = yield* repoBindingsOpt.value.list();
                const matchedIds = bindings
                  .filter((b) => b.repoScopeKey === repoScopeKey && b.boundVia !== "unlinked")
                  .map((b) => b.projectId);
                const currentSettings =
                  matchedIds.length > 0 ? yield* serverSettingsOpt.value.getSettings : null;
                for (const projectId of matchedIds) {
                  const existingProjectOverride =
                    currentSettings?.projectSettingsOverrides[projectId];
                  const effectiveChanges: Record<string, unknown> = { ...payload.overrides };
                  // Clear previously projected shared repo keys (and synced `providerInstances`)
                  // omitted by authoritative snapshots without touching local posture, scripts, or pins.
                  if (
                    existingProjectOverride !== undefined &&
                    payload.overridesAuthoritative !== false
                  ) {
                    const clearableRepoKeys = [
                      ...Object.entries(PROJECT_SCOPED_SYNC_RULES)
                        .filter(([, rule]) => rule === "shared")
                        .map(([key]) => key),
                      "providerInstances",
                    ];
                    for (const key of clearableRepoKeys) {
                      if (Object.hasOwn(payload.overrides, key)) continue;
                      if ((existingProjectOverride as Record<string, unknown>)[key] === undefined) {
                        continue;
                      }
                      if (policySummary !== undefined && isManagedSettingPath(policySummary, key)) {
                        continue;
                      }
                      effectiveChanges[key] = null;
                    }
                  }
                  const existingProjectMcp = existingProjectOverride?.mcpServers;
                  if (
                    existingProjectMcp !== undefined &&
                    payload.overridesAuthoritative !== false
                  ) {
                    const incomingMcp = isRecord(payload.overrides.mcpServers)
                      ? payload.overrides.mcpServers
                      : {};
                    // Clear omitted shared MCP switch overrides while strictly preserving Class B
                    // `repo-exec` transports and local `.mcp.json` repository pins.
                    const mergedMcp: Record<string, unknown> = {};
                    for (const [name, existing] of Object.entries(existingProjectMcp)) {
                      if (existing.repository !== undefined || existing.transport !== undefined) {
                        mergedMcp[name] = existing;
                      }
                    }
                    for (const [name, incomingOverride] of Object.entries(incomingMcp)) {
                      const existing = existingProjectMcp[name as McpServerName];
                      if (existing !== undefined && isRecord(incomingOverride)) {
                        mergedMcp[name] = { ...existing, ...incomingOverride };
                      } else {
                        mergedMcp[name] = incomingOverride;
                      }
                    }
                    effectiveChanges.mcpServers =
                      Object.keys(mergedMcp).length > 0 ? mergedMcp : null;
                  }
                  yield* serverSettingsOpt.value.updateProjectSettingsOverride(
                    projectId,
                    effectiveChanges as ServerSettingsService.ProjectSettingsOverrideChanges,
                    { origin: "sync" },
                  );
                }
                if (
                  matchedIds.length > 0 &&
                  (payload.projectIcon !== undefined || payload.trackedFolders !== undefined) &&
                  Option.isSome(projectStoreOpt) &&
                  Option.isSome(projectServiceOpt)
                ) {
                  for (const projectId of matchedIds) {
                    const projectOpt = yield* projectStoreOpt.value
                      .get(projectId)
                      .pipe(Effect.orElseSucceed(() => Option.none()));
                    if (Option.isNone(projectOpt)) continue;
                    const project = projectOpt.value;
                    const nextProjectIcon =
                      payload.projectIcon !== undefined ? payload.projectIcon : undefined;
                    let nextTrackedFolders =
                      payload.trackedFolders !== undefined
                        ? resolveSyncedTrackedFolders(
                            payload.trackedFolders,
                            project.workspaceRoot,
                            project.trackedFolders,
                          )
                        : undefined;
                    // Filter newly added synced folders to directories that exist on this host's
                    // checkout (e.g. sparse checkouts / different branches) and respect max cap.
                    if (nextTrackedFolders !== undefined) {
                      const existingPaths = new Set(
                        project.trackedFolders
                          .filter((f) => f.discovered !== true)
                          .map((f) => f.path),
                      );
                      const filtered: Array<{ readonly path: string; readonly name: string }> = [];
                      for (const folder of nextTrackedFolders) {
                        if (filtered.length >= PROJECT_TRACKED_FOLDERS_MAX) break;
                        if (existingPaths.has(folder.path) || Option.isNone(fsOpt)) {
                          filtered.push(folder);
                          continue;
                        }
                        const statRes = yield* fsOpt.value
                          .stat(folder.path)
                          .pipe(Effect.orElseSucceed(() => null));
                        if (statRes !== null && statRes.type === "Directory") {
                          filtered.push(folder);
                        }
                      }
                      nextTrackedFolders = filtered;
                    }
                    const iconChanged =
                      nextProjectIcon !== undefined &&
                      canonicalizeJson(nextProjectIcon) !==
                        canonicalizeJson(project.projectIcon ?? null);
                    const currentAddedFolders = project.trackedFolders
                      .filter((folder) => folder.discovered !== true)
                      .map((folder) => ({ path: folder.path, name: folder.name }));
                    const foldersChanged =
                      nextTrackedFolders !== undefined &&
                      canonicalizeJson(nextTrackedFolders) !==
                        canonicalizeJson(currentAddedFolders);
                    if (!iconChanged && !foldersChanged) continue;
                    // Apply projectIcon and trackedFolders independently so a folder error never
                    // blocks icon updates, then propagate any failure so the projector retries.
                    let metadataFailure: unknown = null;
                    if (iconChanged) {
                      const iconRes = yield* Effect.result(
                        projectServiceOpt.value.update({
                          commandId: CommandId.make(randomId("sync-icon", 8)),
                          projectId,
                          projectIcon: nextProjectIcon,
                        }),
                      );
                      if (iconRes._tag === "Failure") {
                        metadataFailure = iconRes.failure;
                      }
                    }
                    if (foldersChanged && nextTrackedFolders !== undefined) {
                      const foldersRes = yield* Effect.result(
                        projectServiceOpt.value.update({
                          commandId: CommandId.make(randomId("sync-fldr", 8)),
                          projectId,
                          trackedFolders: [...nextTrackedFolders],
                        }),
                      );
                      if (foldersRes._tag === "Failure") {
                        metadataFailure ??= foldersRes.failure;
                      }
                    }
                    if (metadataFailure !== null) {
                      return yield* mapCauseToProfileSyncError("applyRepoProjectMetadata")(
                        metadataFailure,
                      );
                    }
                  }
                }
                if (
                  matchedIds.length > 0 &&
                  payload.issueTrackerBinding !== undefined &&
                  Option.isSome(issueBindingsOpt)
                ) {
                  const nowMs = yield* Clock.currentTimeMillis;
                  yield* issueBindingsOpt.value.applySyncedRepoBinding({
                    projectIds: matchedIds,
                    binding: payload.issueTrackerBinding,
                    updatedAt: isoFromMs(nowMs),
                    requireAccount: true,
                  });
                }
                return { matchedCount: matchedIds.length };
              },
              Effect.mapError(mapCauseToProfileSyncError("applyRepoSettings")),
            ),
            applyRepoExec: Effect.fn("ProfileSync.applyRepoExec")(
              function* (input: {
                readonly repoScopeKey: string;
                readonly itemKey: string;
                readonly payload: unknown;
                readonly deleted: boolean;
              }) {
                const bindings = yield* repoBindingsOpt.value.list();
                const matchedIds = bindings
                  .filter((b) => b.repoScopeKey === input.repoScopeKey && b.boundVia !== "unlinked")
                  .map((b) => b.projectId);
                if (matchedIds.length === 0) {
                  return { matchedCount: 0 };
                }
                if (input.itemKey === "defaultProjectScripts") {
                  if (input.deleted) {
                    for (const projectId of matchedIds) {
                      yield* serverSettingsOpt.value.updateProjectSettingsOverride(
                        projectId,
                        { defaultProjectScripts: null },
                        { origin: "sync" },
                      );
                    }
                    return { matchedCount: matchedIds.length };
                  }
                  const decodedScripts = decodeProjectScriptsOption(input.payload);
                  if (Option.isNone(decodedScripts)) {
                    yield* Effect.logWarning(
                      "Ignoring invalid synced repo-exec defaultProjectScripts payload",
                      { repoScopeKey: input.repoScopeKey },
                    );
                    return { matchedCount: 0 };
                  }
                  for (const projectId of matchedIds) {
                    yield* serverSettingsOpt.value.updateProjectSettingsOverride(
                      projectId,
                      { defaultProjectScripts: decodedScripts.value },
                      { origin: "sync" },
                    );
                  }
                  return { matchedCount: matchedIds.length };
                }
                if (input.itemKey.startsWith("mcp/")) {
                  const rawName = input.itemKey.slice("mcp/".length);
                  const decodedName = decodeMcpServerNameOption(rawName);
                  if (Option.isNone(decodedName)) {
                    return { matchedCount: 0 };
                  }
                  const currentSettings = yield* serverSettingsOpt.value.getSettings;
                  if (input.deleted) {
                    for (const projectId of matchedIds) {
                      const existingEntry =
                        currentSettings.projectSettingsOverrides[projectId]?.mcpServers?.[
                          decodedName.value
                        ];
                      // Never remove a locally trusted `.mcp.json` repository pin.
                      if (existingEntry?.repository !== undefined) continue;
                      yield* serverSettingsOpt.value.updateProjectMcpServer(
                        projectId,
                        decodedName.value,
                        null,
                        { origin: "sync" },
                      );
                    }
                    return { matchedCount: matchedIds.length };
                  }
                  const decodedOverride = decodeMcpProjectOverrideOption(input.payload);
                  if (Option.isNone(decodedOverride)) {
                    yield* Effect.logWarning("Ignoring invalid synced repo-exec MCP payload", {
                      repoScopeKey: input.repoScopeKey,
                      serverName: rawName,
                    });
                    return { matchedCount: 0 };
                  }
                  const { repository: _ignoredRepository, ...sanitizedOverride } =
                    decodedOverride.value;
                  for (const projectId of matchedIds) {
                    const existingProjectOverride =
                      currentSettings.projectSettingsOverrides[projectId];
                    const existingEntry = existingProjectOverride?.mcpServers?.[decodedName.value];
                    // Preserve locally trusted `.mcp.json` repository pins rather than overwriting them.
                    if (existingEntry?.repository !== undefined) continue;
                    // Preserve locally stored MCP secrets when synced sensitive slots are empty.
                    const candidateSettings: ServerSettings = {
                      ...currentSettings,
                      projectSettingsOverrides: {
                        ...currentSettings.projectSettingsOverrides,
                        [projectId]: {
                          ...existingProjectOverride,
                          mcpServers: {
                            ...existingProjectOverride?.mcpServers,
                            [decodedName.value]: sanitizedOverride,
                          },
                        },
                      },
                    };
                    const preserved = preserveLocalMcpSecretsOnSync(
                      currentSettings,
                      candidateSettings,
                    );
                    const nextOverride =
                      preserved.projectSettingsOverrides[projectId]?.mcpServers?.[
                        decodedName.value
                      ] ?? sanitizedOverride;
                    yield* serverSettingsOpt.value.updateProjectMcpServer(
                      projectId,
                      decodedName.value,
                      nextOverride,
                      { origin: "sync" },
                    );
                  }
                  return { matchedCount: matchedIds.length };
                }
                return { matchedCount: 0 };
              },
              Effect.mapError(mapCauseToProfileSyncError("applyRepoExec")),
            ),
          }
        : {}),
      ...(Option.isSome(instructionsOpt)
        ? {
            applyInstruction: (input) =>
              instructionsOpt.value
                .applySyncedInstruction({
                  scope: input.scope,
                  text: input.text,
                  ...(input.repoScopeKey !== undefined ? { repoScopeKey: input.repoScopeKey } : {}),
                  updatedAt: input.savedAt,
                })
                .pipe(
                  Effect.map((r) => ({ changed: r.changed, previousText: r.previousText })),
                  Effect.mapError(mapCauseToProfileSyncError("applyInstruction")),
                ),
          }
        : {}),
      ...(Option.isSome(memoryStoreOpt)
        ? {
            applyMemoryBatch: (entries) =>
              memoryStoreOpt.value.applySyncedBatch(entries).pipe(
                Effect.tap(() => Ref.update(memoryMutationRevRef, (rev) => rev + 1)),
                Effect.mapError(mapCauseToProfileSyncError("applyMemoryBatch")),
              ),
          }
        : {}),
      ...(Option.isSome(skillStoreOpt)
        ? {
            applySkill: Effect.fn("ProfileSync.applySkill")(function* (input) {
              // Record echo marker BEFORE store mutation so synchronous/async PubSub delivery
              // inside applySyncedSkill is already recognized as a projection echo.
              const prevEcho = recentlyProjectedSkills.get(input.slug);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedSkills.set(input.slug, {
                deleted: false,
                contentHash: input.payload.contentHash,
                atMs: nowMs,
              });
              yield* skillStoreOpt.value
                .applySyncedSkill({
                  slug: input.slug,
                  manifest: input.payload.manifest,
                  syncOwned: true,
                  ...(input.payload.description !== undefined
                    ? { description: input.payload.description }
                    : {}),
                  readBlob: (sha256) =>
                    input.readBlob(sha256).pipe(
                      Effect.filterOrFail(
                        (bytes): bytes is Uint8Array => bytes !== null,
                        () =>
                          new SkillsError({
                            reason: "io",
                            message: `Missing synced blob ${sha256}`,
                          }),
                      ),
                    ),
                })
                .pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      if (prevEcho === undefined) recentlyProjectedSkills.delete(input.slug);
                      else recentlyProjectedSkills.set(input.slug, prevEcho);
                    }),
                  ),
                  Effect.asVoid,
                  Effect.mapError(mapCauseToProfileSyncError("applySkill")),
                );
            }),
            removeSkill: Effect.fn("ProfileSync.removeSkill")(function* (slug) {
              const prevEcho = recentlyProjectedSkills.get(slug);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedSkills.set(slug, {
                deleted: true,
                contentHash: null,
                atMs: nowMs,
              });
              yield* skillStoreOpt.value.removeSyncedSkill(slug).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prevEcho === undefined) recentlyProjectedSkills.delete(slug);
                    else recentlyProjectedSkills.set(slug, prevEcho);
                  }),
                ),
                Effect.asVoid,
                Effect.mapError(mapCauseToProfileSyncError("removeSkill")),
              );
            }),
          }
        : {}),
      ...(Option.isSome(pluginServiceOpt)
        ? {
            applyPlugin: Effect.fn("ProfileSync.applyPlugin")(function* (input) {
              const prevEcho = recentlyProjectedPlugins.get(input.id);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedPlugins.set(input.id, {
                deleted: false,
                payloadDigest: sha256Hex(canonicalizeJson(input.payload)),
                atMs: nowMs,
              });
              yield* pluginServiceOpt.value
                .applyApprovedSyncedPlugin({
                  id: input.id,
                  kind: input.payload.kind,
                  expectedContentHash: input.payload.contentHash,
                  syncedFrom: {
                    environmentId: EnvironmentId.make(
                      input.originEnvironmentId ?? input.originMemberId,
                    ),
                    label: input.originLabel,
                  },
                  ...(input.payload.git !== undefined ? { git: input.payload.git } : {}),
                  manifest: input.payload.manifest,
                  readBlob: (sha256) =>
                    input.readBlob(sha256).pipe(
                      Effect.filterOrFail(
                        (bytes): bytes is Uint8Array => bytes !== null,
                        () =>
                          new PluginError({
                            reason: "not_found",
                            detail: `Missing synced plugin blob ${sha256}`,
                          }),
                      ),
                    ),
                  ...(input.payload.shareableConfig !== undefined
                    ? { shareableConfig: input.payload.shareableConfig }
                    : {}),
                  ...(input.resolveShadowedNative !== undefined
                    ? { resolveShadowedNative: input.resolveShadowedNative }
                    : {}),
                  ...(input.maxBundleBytes !== undefined
                    ? { maxBundleBytes: input.maxBundleBytes }
                    : {}),
                })
                .pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      if (prevEcho === undefined) recentlyProjectedPlugins.delete(input.id);
                      else recentlyProjectedPlugins.set(input.id, prevEcho);
                    }),
                  ),
                  Effect.asVoid,
                  Effect.mapError(mapCauseToProfileSyncError("applyPlugin")),
                );
            }),
            removePlugin: Effect.fn("ProfileSync.removePlugin")(function* (id) {
              const prevEcho = recentlyProjectedPlugins.get(id);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedPlugins.set(id, {
                deleted: true,
                payloadDigest: null,
                atMs: nowMs,
              });
              yield* pluginServiceOpt.value.removeSyncedPlugin(id).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prevEcho === undefined) recentlyProjectedPlugins.delete(id);
                    else recentlyProjectedPlugins.set(id, prevEcho);
                  }),
                ),
                Effect.asVoid,
                Effect.mapError(mapCauseToProfileSyncError("removePlugin")),
              );
            }),
          }
        : {}),
      ...(Option.isSome(workflowDefsOpt)
        ? {
            applyWorkflow: Effect.fn("ProfileSync.applyWorkflow")(function* (input) {
              const prevEcho = recentlyProjectedWorkflows.get(input.workflowKey);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedWorkflows.set(input.workflowKey, {
                deleted: false,
                closureHash: input.payload.closure.closureHash,
                atMs: nowMs,
              });
              // Non-designated hosts always keep triggers disabled; the designated host enables
              // triggers on first install or when `runsOn` transitions onto it, and preserves any
              // subsequent manual local off-toggle.
              const runsOn = input.payload.runsOn;
              const runsOnBlocked =
                runsOn !== undefined && runsOn !== null && runsOn !== input.localMemberId;
              const desiredTriggersEnabled =
                runsOn !== undefined && runsOn !== null
                  ? runsOn !== input.localMemberId
                    ? false
                    : input.previousRunsOn !== input.localMemberId
                      ? true
                      : undefined
                  : runsOn === null && input.previousRunsOn === input.localMemberId
                    ? false
                    : undefined;
              yield* workflowDefsOpt.value
                .applyApprovedSyncedWorkflow({
                  workflowKey: input.workflowKey,
                  stagingRoot: Option.isSome(serverConfigOpt)
                    ? NodePath.join(serverConfigOpt.value.stateDir, "profile-staging", "workflows")
                    : NodePath.join(NodePath.sep, "tmp", "onicode-workflow-staging"),
                  closure: input.payload.closure,
                  runsOnBlocked,
                  ...(desiredTriggersEnabled !== undefined
                    ? { triggersEnabled: desiredTriggersEnabled }
                    : {}),
                })
                .pipe(
                  Effect.flatMap((res) =>
                    res.problems.length > 0
                      ? Effect.fail(
                          new ProfileSyncError({
                            reason: "storage_error",
                            detail: res.problems.map((p) => p.message).join("; "),
                          }),
                        )
                      : Effect.void,
                  ),
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      if (prevEcho === undefined) {
                        recentlyProjectedWorkflows.delete(input.workflowKey);
                      } else {
                        recentlyProjectedWorkflows.set(input.workflowKey, prevEcho);
                      }
                    }),
                  ),
                );
            }),
            removeWorkflow: Effect.fn("ProfileSync.removeWorkflow")(function* (workflowKey, name) {
              const prevEcho = recentlyProjectedWorkflows.get(workflowKey);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedWorkflows.set(workflowKey, {
                deleted: true,
                closureHash: null,
                atMs: nowMs,
              });
              yield* workflowDefsOpt.value.drainAndDeleteSyncedWorkflow({ name }).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prevEcho === undefined) recentlyProjectedWorkflows.delete(workflowKey);
                    else recentlyProjectedWorkflows.set(workflowKey, prevEcho);
                  }),
                ),
                Effect.asVoid,
              );
            }),
          }
        : {}),
      ...(Option.isSome(scheduledTasksOpt)
        ? {
            applyScheduleReplicas: (replicas, localMemberId) =>
              scheduledTasksOpt.value.applyRemoteScheduleReplicas !== undefined
                ? scheduledTasksOpt.value
                    .applyRemoteScheduleReplicas(replicas, localMemberId)
                    .pipe(
                      Effect.asVoid,
                      Effect.mapError(mapCauseToProfileSyncError("applyScheduleReplicas")),
                    )
                : Effect.void,
            removeScheduleReplica: (ownerMemberId, taskId) =>
              scheduledTasksOpt.value.removeRemoteScheduleReplica !== undefined
                ? scheduledTasksOpt.value
                    .removeRemoteScheduleReplica(ownerMemberId, taskId)
                    .pipe(
                      Effect.asVoid,
                      Effect.mapError(mapCauseToProfileSyncError("removeScheduleReplica")),
                    )
                : Effect.void,
          }
        : {}),
      ...(Option.isSome(themeServiceOpt)
        ? {
            applyTheme: Effect.fn("ProfileSync.applyTheme")(function* (input) {
              // Record echo marker BEFORE applySyncedTheme because applySyncedTheme emits
              // PubSub.publish before writing background files.
              const prev = recentlyProjectedThemes.get(input.themeId);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedThemes.set(input.themeId, {
                deleted: false,
                themeJson: canonicalizeJson(input.theme),
                cssSuppressed: prev !== undefined ? prev.cssSuppressed : true,
                atMs: nowMs,
              });
              yield* themeServiceOpt.value.applySyncedTheme(input).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prev === undefined) recentlyProjectedThemes.delete(input.themeId);
                    else recentlyProjectedThemes.set(input.themeId, prev);
                  }),
                ),
                Effect.asVoid,
                Effect.mapError(mapCauseToProfileSyncError("applyTheme")),
              );
            }),
            removeTheme: Effect.fn("ProfileSync.removeTheme")(function* (themeId) {
              const prev = recentlyProjectedThemes.get(themeId);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedThemes.set(themeId, {
                deleted: true,
                themeJson: null,
                cssSuppressed: false,
                atMs: nowMs,
              });
              yield* themeServiceOpt.value.removeSyncedTheme(themeId).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prev === undefined) recentlyProjectedThemes.delete(themeId);
                    else recentlyProjectedThemes.set(themeId, prev);
                  }),
                ),
                Effect.asVoid,
                Effect.mapError(mapCauseToProfileSyncError("removeTheme")),
              );
            }),
            applyThemeCss: Effect.fn("ProfileSync.applyThemeCss")(function* (themeId, css) {
              const prev = recentlyProjectedThemes.get(themeId);
              const nowMs = yield* Clock.currentTimeMillis;
              recentlyProjectedThemes.set(themeId, {
                deleted: false,
                themeJson: prev?.themeJson ?? null,
                cssSuppressed: false,
                atMs: nowMs,
              });
              yield* themeServiceOpt.value.applyApprovedSyncedThemeCss({ themeId, css }).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (prev === undefined) recentlyProjectedThemes.delete(themeId);
                    else recentlyProjectedThemes.set(themeId, prev);
                  }),
                ),
                Effect.asVoid,
                Effect.mapError(mapCauseToProfileSyncError("applyThemeCss")),
              );
            }),
            applyAtomicThemeDefault: (input) =>
              themeServiceOpt.value
                .applyAtomicThemeDefault(input)
                .pipe(
                  Effect.asVoid,
                  Effect.mapError(mapCauseToProfileSyncError("applyAtomicThemeDefault")),
                ),
          }
        : {}),
      ...(Option.isSome(keybindingsOpt)
        ? {
            applyKeybindingDeltas: Effect.fn("ProfileSync.applyKeybindingDeltas")(
              function* (input) {
                keybindingProjectionDepth += 1;
                return yield* keybindingsOpt.value.applySyncedKeybindingDeltas(input).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      const nowMs = yield* Clock.currentTimeMillis;
                      for (const delta of input.entries) {
                        recentlyProjectedKeybindingRules.set(`${input.platform}/${delta.ruleKey}`, {
                          ruleJson: delta.rule === null ? null : canonicalizeJson(delta.rule),
                          atMs: nowMs,
                        });
                      }
                    }),
                  ),
                  Effect.asVoid,
                  Effect.ensuring(
                    Effect.sync(() => {
                      keybindingProjectionDepth = Math.max(0, keybindingProjectionDepth - 1);
                    }),
                  ),
                  Effect.mapError(mapCauseToProfileSyncError("applyKeybindingDeltas")),
                );
              },
            ),
          }
        : {}),
      ...(Option.isSome(issueBindingsOpt)
        ? {
            applyIssueTrackerAccount: Effect.fn("ProfileSync.applyIssueTrackerAccount")(
              function* (input) {
                const parsedKey = parseIssueTrackerAccountKey(input.key);
                if (parsedKey === null) return;
                const tracker = parsedKey.tracker as IssueTrackerKind;
                const accountId =
                  parsedKey.accountId !== null
                    ? (parsedKey.accountId as IssueTrackerAccountId)
                    : null;
                if (input.deleted) {
                  yield* issueBindingsOpt.value
                    .removeAccount({ tracker, accountId })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("removeIssueTrackerAccount")));
                  if (Option.isSome(secretStoreOpt)) {
                    yield* secretStoreOpt.value
                      .remove(issueTrackerSecretName(tracker, accountId))
                      .pipe(
                        Effect.mapError(mapCauseToProfileSyncError("removeIssueTrackerSecret")),
                      );
                  }
                  return;
                }
                if (!isRecord(input.payload)) return;
                const fields: Record<string, string> = {};
                if (isRecord(input.payload.fields)) {
                  for (const [k, v] of Object.entries(input.payload.fields)) {
                    if (isSafeFieldKey(k) && typeof v === "string") fields[k] = v;
                  }
                }
                if (accountId !== null) {
                  const existingAccounts = yield* issueBindingsOpt.value.listAccounts.pipe(
                    Effect.mapError(mapCauseToProfileSyncError("listIssueTrackerAccounts")),
                  );
                  if (
                    !existingAccounts.some(
                      (a) => a.tracker === tracker && a.accountId === accountId,
                    )
                  ) {
                    const nowMs = yield* Clock.currentTimeMillis;
                    yield* issueBindingsOpt.value
                      .addAccount({ tracker, accountId, createdAt: isoFromMs(nowMs) })
                      .pipe(Effect.mapError(mapCauseToProfileSyncError("addIssueTrackerAccount")));
                  }
                }
                if (Option.isSome(secretStoreOpt)) {
                  const secretName = issueTrackerSecretName(tracker, accountId);
                  const stored = yield* secretStoreOpt.value
                    .get(secretName)
                    .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
                  if (Option.isSome(stored)) {
                    const existingCred = decodeIssueTrackerCredential(stored.value);
                    const oldDestination = issueTrackerDestinationFingerprint(
                      tracker,
                      accountId,
                      existingCred.fields,
                    );
                    const newDestination = issueTrackerDestinationFingerprint(
                      tracker,
                      accountId,
                      fields,
                    );
                    // Only carry an existing local token across non-destination metadata updates;
                    // never re-bind a stored token onto a different destination host/site.
                    if (
                      existingCred.token.trim().length > 0 &&
                      oldDestination === newDestination &&
                      canonicalizeJson(existingCred.fields) !== canonicalizeJson(fields)
                    ) {
                      yield* secretStoreOpt.value
                        .set(
                          secretName,
                          encodeIssueTrackerCredential({ token: existingCred.token, fields }),
                        )
                        .pipe(
                          Effect.mapError(
                            mapCauseToProfileSyncError("updateIssueTrackerAccountFields"),
                          ),
                        );
                    }
                  }
                }
              },
            ),
          }
        : {}),
      recordInstructionHistory: (record) =>
        ledger.appendInstructionHistory(record).pipe(Effect.ignore),
      recordSettingsRestoreLog: (record) =>
        ledger.appendSettingsRestoreLog(record).pipe(Effect.ignore),
      recordSkillAutoAccept: Effect.fn("ProfileSync.recordSkillAutoAccept")(function* (
        input: Parameters<NonNullable<ProjectorStoreHooks["recordSkillAutoAccept"]>>[0],
      ) {
        if (input.previousSnapshot !== null) {
          const restoreId = `skill-rb-${sha256Hex(`skill\0${input.slug}\0${input.execHash}`).slice(0, 16)}`;
          yield* ledger
            .appendSettingsRestoreLog({
              id: restoreId,
              ns: SKILL_ROLLBACK_NS,
              key: input.slug,
              prevValue: input.previousSnapshot,
              replacedAt: input.approvedAt,
              byMemberId: input.originMemberId,
              diffSummary: summarizeSkillManifestDiff(
                "Auto-accepted",
                input.previousSnapshot,
                input.snapshot,
              ),
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("recordSkillAutoAcceptRestoreLog")));
        }
        yield* ledger
          .putApproval({
            ns: "skill",
            key: input.slug,
            execHash: input.execHash,
            snapshot: input.snapshot,
            approvedAt: input.approvedAt,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("recordSkillAutoAcceptApproval")));
      }),
      recordMemberExecAutoApply: Effect.fn("ProfileSync.recordMemberExecAutoApply")(function* (
        input: Parameters<NonNullable<ProjectorStoreHooks["recordMemberExecAutoApply"]>>[0],
      ) {
        const diffSummary =
          input.previousSnapshot === null
            ? `Auto-applied new ${input.ns}/${input.key} from trusted machine`
            : input.ns === "skill"
              ? summarizeSkillManifestDiff("Auto-accepted", input.previousSnapshot, input.snapshot)
              : `Auto-applied ${input.ns}/${input.key} from trusted machine`;
        const restoreId = `${input.ns === "skill" ? "skill-rb" : "trust-rb"}-${sha256Hex(`${input.ns}\0${input.key}\0${input.execHash}`).slice(0, 16)}`;
        yield* ledger
          .appendSettingsRestoreLog({
            id: restoreId,
            ns: approvalRestoreNs(input.ns),
            key: input.key,
            prevValue: input.previousSnapshot,
            replacedAt: input.approvedAt,
            byMemberId: input.originMemberId,
            diffSummary,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("recordMemberExecAutoApplyRestoreLog")));
        yield* ledger
          .putApproval({
            ns: input.ns,
            key: input.key,
            execHash: input.execHash,
            snapshot: input.snapshot,
            approvedAt: input.approvedAt,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("recordMemberExecAutoApplyApproval")));
        const metricNs =
          input.ns === "settings-exec"
            ? "settings"
            : input.ns === "provider-exec"
              ? "provider"
              : input.ns === "mcp"
                ? "mcp"
                : input.ns === "plugin"
                  ? "plugin"
                  : input.ns === "skill"
                    ? "skill"
                    : input.ns === "workflow"
                      ? "workflow"
                      : input.ns === "theme-css"
                        ? "theme"
                        : input.ns === "issue-tracker-account"
                          ? "issue_tracker"
                          : input.ns === "repo-exec"
                            ? "repo"
                            : "other";
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
          action: "auto_applied",
          namespace: metricNs,
        });
      }),
      upsertAttention: (record) => ledger.upsertAttention(record).pipe(Effect.ignore),
    };

    return {
      ...fallback,
      ...options.hooks,
    };
  };

  const hooks = composeDefaultHooks();

  const buildProjectionInputs = Effect.fn("ProfileSync.buildProjectionInputs")(function* (
    _ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) {
    const wallNowMs = yield* Clock.currentTimeMillis;
    const entries = yield* ledger
      .listEntries()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listEntries")));
    const belowMinProtocol = yield* ledger
      .isBelowMinProtocol()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("isBelowMinProtocol")));
    const approvalsList = yield* ledger
      .listApprovals()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listApprovals")));
    const autoAcceptsList = yield* ledger
      .listSkillAutoAccepts()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listSkillAutoAccepts")));
    const memberExecTrustList = yield* ledger
      .listMemberExecTrust()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMemberExecTrust")));
    const overridesList = yield* ledger
      .listMachineOverrideKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMachineOverrideKeys")));
    const appliedHashesList = yield* ledger
      .listAppliedProjectionHashes()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listAppliedProjectionHashes")));
    const rejectedDecisionsList = yield* ledger
      .listLocalDecisions("rejected_approval")
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listRejectedApprovals")));

    const approvals = new Map<string, ApprovalRecord>();
    for (const a of approvalsList) {
      approvals.set(`${a.ns}/${a.key}`, a);
    }
    const rejectedApprovals = new Map<string, string>();
    for (const dec of rejectedDecisionsList) {
      // Ignore legacy 0.40.0 bare `"reject"` rows lacking an execHash so upgrading never hides
      // future revisions silently and permanently.
      const parsed = Option.getOrUndefined(decodeUnknownJsonOption(dec.decision));
      if (isRecord(parsed) && typeof parsed.execHash === "string" && parsed.execHash.length > 0) {
        rejectedApprovals.set(dec.targetId, parsed.execHash);
      }
    }
    const skillAutoAccepts = new Set<string>();
    for (const grant of autoAcceptsList) {
      skillAutoAccepts.add(skillAutoAcceptLookupKey(grant.skillSlug, grant.originSignPubHex));
    }
    const memberExecTrust = new Map<string, string>();
    for (const grant of memberExecTrustList) {
      memberExecTrust.set(grant.originMemberId, grant.originSignPubHex.toLowerCase());
    }
    const machineOverrideKeys = new Set<string>();
    for (const ov of overridesList) {
      machineOverrideKeys.add(`${ov.ns}/${ov.key}`);
    }
    const appliedHashes = new Map<string, AppliedProjectionHashState>();
    for (const row of appliedHashesList) {
      appliedHashes.set(`${row.ns}/${row.key}`, {
        entryId: row.entryId,
        contentHash: row.contentHash,
      });
    }

    const availableBlobs = new Set<string>();
    const blobSizes = new Map<string, number>();
    const neededHashes = new Set<string>();
    for (const entry of entries) {
      if (entry.deleted > 0) continue;
      for (const hash of entry.blobHashes) {
        neededHashes.add(hash);
      }
    }
    for (const hash of Array.from(neededHashes)) {
      const bytes = yield* ledger
        .getBlob(hash)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("getBlob")));
      if (bytes !== null) {
        availableBlobs.add(hash);
        blobSizes.set(hash, bytes.byteLength);
      }
    }

    const shadowedNatives =
      options.shadowedNatives !== undefined
        ? yield* options.shadowedNatives()
        : new Map<string, NativeShadowState>();

    return {
      entries,
      wallNowMs,
      belowMinProtocol,
      approvals,
      rejectedApprovals,
      memberExecTrust,
      skillAutoAccepts,
      machineOverrideKeys,
      appliedHashes,
      availableBlobs,
      blobSizes,
      shadowedNatives,
    };
  });

  const runProjection = Effect.fn("ProfileSync.runProjection")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    projectionOpts?: { readonly resetUnlistedSharedToDefaults?: boolean },
  ) {
    return yield* projectionSemaphore.withPermits(1)(
      Ref.set(applyingProjectionRef, true).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const state = yield* buildProjectionInputs(ctx);
            const result = yield* projectEntriesToLocalStores({
              entries: state.entries,
              localMemberId: ctx.profile.memberId,
              roster: ctx.roster,
              wallNowMs: state.wallNowMs,
              belowMinProtocol: state.belowMinProtocol,
              duplicateReplicaIds,
              duplicateMemberIds,
              ...(projectionOpts?.resetUnlistedSharedToDefaults === true
                ? { resetUnlistedSharedToDefaults: true }
                : {}),
              readBlob: (hash) => ledger.getBlob(hash).pipe(Effect.orElseSucceed(() => null)),
              availableBlobs: state.availableBlobs,
              blobSizes: state.blobSizes,
              managedPolicySummary: policySummary,
              managedSettings,
              machineOverrideKeys: state.machineOverrideKeys,
              shadowedNatives: state.shadowedNatives,
              approvals: state.approvals,
              rejectedApprovals: state.rejectedApprovals,
              memberExecTrust: state.memberExecTrust,
              skillAutoAccepts: state.skillAutoAccepts,
              clockOrEquivocationAlarmMemberIds,
              localClockState: ctx.profile.clockState,
              appliedHashes: state.appliedHashes,
              hydrateInMemoryReplicas: !(yield* Ref.get(remoteSchedulesHydratedRef)),
              onAppliedHashChange: {
                set: (ns, key, entryId, contentHash) =>
                  ledger.setAppliedProjectionHash({ ns, key, entryId, contentHash }).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Failed to persist applied projection hash", {
                        ns,
                        key,
                        error,
                      }),
                    ),
                  ),
                remove: (ns, key) =>
                  ledger.deleteAppliedProjectionHash(ns, key).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Failed to delete applied projection hash", {
                        ns,
                        key,
                        error,
                      }),
                    ),
                  ),
              },
              hooks,
            });
            if (!state.belowMinProtocol) {
              const pendingClassBTargets = new Set<string>(
                result.pendingApprovals.map((item) => `${item.ns}/${item.key}`),
              );
              for (const held of result.heldEntries) {
                if (
                  held.entry.deleted === 0 &&
                  isClassBApprovalTarget(held.entry.ns, held.entry.key)
                ) {
                  pendingClassBTargets.add(`${held.entry.ns}/${held.entry.key}`);
                }
              }
              yield* projectSyncedCredentials(ctx, state, pendingClassBTargets);
            }
            yield* Ref.set(hasProjectedOnceRef, true);
            if (result.scheduleReplicasHydrated !== false) {
              yield* Ref.set(remoteSchedulesHydratedRef, true);
            }
            // Keep feed seq unadvanced whenever a projection hook failed so idle `force: false`
            // reconciles retry automatically once storage recovers.
            yield* Ref.set(
              lastProjectedFeedSeqRef,
              (result.retryableFailureCount ?? 0) === 0 ? ctx.profile.nextFeedSeq : -1,
            );
            yield* Ref.set(lastPendingApprovalCountRef, result.pendingApprovals.length);
            return result;
          }),
        ),
        Effect.ensuring(Ref.set(applyingProjectionRef, false)),
      ),
    );
  });

  const isCredentialSyncEnabled = Effect.fn("ProfileSync.isCredentialSyncEnabled")(function* () {
    if (managedCapabilityDenial(policySummary, "profileSyncCredentials") !== undefined) {
      return false;
    }
    const entry = yield* ledger
      .getEntry(PROFILE_NAMESPACE, PROFILE_CREDENTIAL_SYNC_KEY)
      .pipe(Effect.orElseSucceed(() => null));
    // Upgraded pre-existing profiles default to off until opted in; new profiles explicitly author { enabled: true }.
    if (entry === null || entry.deleted > 0) return false;
    const payload = decodeEntryJsonPayload(entry.value);
    return isRecord(payload) && payload.enabled === true;
  });

  const readApprovedRelayS3Target = Effect.fn("ProfileSync.readApprovedRelayS3Target")(
    function* () {
      const s3Entry = yield* ledger.getEntry("relay", "s3").pipe(Effect.orElseSucceed(() => null));
      const s3Config = parseS3RelayEntryPayload(s3Entry);
      if (s3Config === null || !s3Config.enabled || s3Entry === null) {
        return null as RelayS3TargetInfo | null;
      }
      const approval = yield* ledger
        .getApproval("relay", "s3")
        .pipe(Effect.orElseSucceed(() => null));
      const execHash = computeExecHash("relay", "s3", s3Config, s3Entry.blobHashes);
      if (approval === null || approval.execHash !== execHash) {
        return null as RelayS3TargetInfo | null;
      }
      const target: RelayS3TargetInfo = {
        endpoint: s3Config.endpoint,
        bucket: s3Config.bucket,
        prefix: s3Config.prefix,
      };
      return target;
    },
  );

  const stripOriginTimestamp = (payload: SyncedCredentialPayload): unknown => {
    const { originUpdatedAtMs: _omitTime, originMemberId: _omitOrigin, ...rest } = payload;
    return rest;
  };

  const buildCredentialRecipients = (
    roster: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>["roster"],
  ) => {
    const active: Array<{
      readonly memberId: string;
      readonly signPubKey: string;
      readonly encPubKey: string;
    }> = [];
    for (const memberId of Array.from(roster.activeMembers).sort(compareLex)) {
      const identity = roster.identities.get(memberId);
      if (identity === undefined) continue;
      active.push({
        memberId,
        signPubKey: identity.signPubKeyB64,
        encPubKey: identity.encPubKeyB64,
      });
    }
    const rosterHash = computeRosterHash(active);
    const recipients = active.map(({ memberId, encPubKey }) => ({ memberId, encPubKey }));
    return { recipients, rosterHash };
  };

  const countLiveSyncedCredentials = Effect.fn("ProfileSync.countLiveSyncedCredentials")(
    function* () {
      const entries = yield* ledger
        .listEntries(CREDENTIAL_NAMESPACE)
        .pipe(Effect.orElseSucceed(() => []));
      return entries.filter((entry) => entry.deleted === 0).length;
    },
  );

  const readLocalRelayS3Creds = Effect.fn("ProfileSync.readLocalRelayS3Creds")(function* () {
    let creds = yield* Ref.get(localRelayS3CredsRef);
    if (creds === null) {
      const raw = yield* readSecretString(SECRET_RELAY_S3_CREDS);
      if (raw !== null) {
        const decoded = Option.getOrNull(decodeRelayS3CredentialsJson(raw));
        if (decoded !== null) {
          creds = decoded;
          yield* Ref.set(localRelayS3CredsRef, creds);
        }
      }
    }
    return creds;
  });

  const loadMcpOAuthMetaMap = Effect.fn("ProfileSync.loadMcpOAuthMetaMap")(function* () {
    const rows = yield* ledger
      .listLocalDecisions(MCP_OAUTH_META_DECISION_KIND)
      .pipe(Effect.orElseSucceed(() => []));
    const map = new Map<string, McpOAuthSyncMeta>();
    for (const row of rows) {
      const parsed = Option.getOrUndefined(decodeUnknownJsonOption(row.decision));
      if (
        isRecord(parsed) &&
        typeof parsed.refresherMemberId === "string" &&
        parsed.refresherMemberId.length > 0 &&
        typeof parsed.epoch === "number" &&
        Number.isInteger(parsed.epoch) &&
        parsed.epoch >= 0
      ) {
        map.set(row.targetId, {
          refresherMemberId: parsed.refresherMemberId,
          epoch: parsed.epoch,
          updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
        });
      }
    }
    return map;
  });

  const saveMcpOAuthMeta = Effect.fn("ProfileSync.saveMcpOAuthMeta")(function* (
    secretKey: string,
    meta: McpOAuthSyncMeta,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const saved = yield* ledger
      .setLocalDecision({
        kind: MCP_OAUTH_META_DECISION_KIND,
        targetId: secretKey,
        decision: encodeUnknownJsonSync(meta),
        decidedAt: isoFromMs(nowMs),
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (saved) {
      mcpOAuthFirstDeferralByKey.delete(secretKey);
    }
    return saved;
  });

  const electDefaultMcpOAuthRefresher = (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ): ProfileMemberId => {
    const activeSorted = Array.from(ctx.roster.activeMembers).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const alwaysOnSorted = activeSorted.filter(
      (memberId) => ctx.roster.selfRecords.get(memberId)?.alwaysOn === true,
    );
    return alwaysOnSorted[0] ?? activeSorted[0] ?? ctx.profile.memberId;
  };

  const resolveEffectiveMcpOAuthOwner = (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    meta: McpOAuthSyncMeta | undefined,
  ): { readonly owner: ProfileMemberId; readonly recordedActive: boolean } => {
    const recorded = meta?.refresherMemberId as ProfileMemberId | undefined;
    if (recorded !== undefined && ctx.roster.activeMembers.has(recorded)) {
      return { owner: recorded, recordedActive: true };
    }
    return { owner: electDefaultMcpOAuthRefresher(ctx), recordedActive: false };
  };

  const publishLocalCredentials = Effect.fn("ProfileSync.publishLocalCredentials")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    opts?: { readonly userSettings?: ServerSettings },
  ) {
    if (isSyncDisabledByPolicy()) return 0;

    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        // Check enabled INSIDE publishSemaphore so a concurrent setCredentialSync({ enabled: false })
        // cannot race with an in-flight publish and leave live credentials behind.
        const enabled = yield* isCredentialSyncEnabled();
        if (!enabled) return 0;

        const userSettings =
          opts?.userSettings ??
          (hooks.getServerSettings !== undefined ? yield* hooks.getServerSettings() : null);
        if (userSettings === null) return 0;

        const wallNowMs = yield* Clock.currentTimeMillis;
        const overrideRows = yield* ledger
          .listMachineOverrideKeys()
          .pipe(Effect.orElseSucceed(() => []));
        const machineOverrideKeys = new Set(overrideRows.map((row) => `${row.ns}/${row.key}`));
        const appliedRows = yield* ledger
          .listAppliedProjectionHashes()
          .pipe(Effect.orElseSucceed(() => []));
        const appliedByKey = new Map(appliedRows.map((row) => [`${row.ns}/${row.key}`, row]));
        const relayS3Creds = yield* readLocalRelayS3Creds();
        const relayS3Target = yield* readApprovedRelayS3Target();
        const mcpOAuthMetaBySecretKey = yield* loadMcpOAuthMetaMap();
        const defaultMcpOAuthRefresherMemberId = electDefaultMcpOAuthRefresher(ctx);
        const issueTrackerAccounts: Array<{
          readonly tracker: IssueTrackerKind;
          readonly accountId: IssueTrackerAccountId | null;
        }> = [];
        const seenTrackerAccounts = new Set<string>();
        const pushTrackerAccount = (
          tracker: IssueTrackerKind,
          accountId: IssueTrackerAccountId | null,
        ) => {
          const k = issueTrackerAccountKey(tracker, accountId);
          if (seenTrackerAccounts.has(k)) return;
          seenTrackerAccounts.add(k);
          issueTrackerAccounts.push({ tracker, accountId });
        };
        if (Option.isSome(issueTrackerRegistryOpt)) {
          for (const tracker of issueTrackerRegistryOpt.value.standaloneKinds) {
            pushTrackerAccount(tracker, null);
          }
        }
        if (Option.isSome(issueBindingsOpt)) {
          const savedAccounts = yield* issueBindingsOpt.value.listAccounts.pipe(
            Effect.orElseSucceed(() => []),
          );
          for (const acct of savedAccounts) {
            pushTrackerAccount(acct.tracker, acct.accountId);
          }
        }
        const trackerAccountEntries = yield* ledger
          .listEntries("issue-tracker-account")
          .pipe(Effect.orElseSucceed(() => []));
        for (const entry of trackerAccountEntries) {
          if (entry.deleted > 0) continue;
          const parsedKey = parseIssueTrackerAccountKey(entry.key);
          if (parsedKey === null) continue;
          pushTrackerAccount(
            parsedKey.tracker as IssueTrackerKind,
            parsedKey.accountId !== null ? (parsedKey.accountId as IssueTrackerAccountId) : null,
          );
        }

        const { items: extracted, unreadableKeys } = yield* extractLocalSyncableCredentials({
          settings: userSettings,
          secretStore: Option.getOrUndefined(secretStoreOpt),
          stateDir: resolvedStateDir,
          wallNowMs,
          relayS3Creds,
          relayS3Target,
          machineOverrideKeys,
          originMemberId: ctx.profile.memberId,
          defaultMcpOAuthRefresherMemberId,
          mcpOAuthMetaBySecretKey,
          issueTrackerAccounts,
        });

        const { recipients, rosterHash } = buildCredentialRecipients(ctx.roster);
        if (recipients.length === 0) return 0;

        const extractedKeys = new Set(extracted.map((item) => item.key));
        const batch: Array<AuthorBatchItem> = [];
        const publishedMcpOAuthMetas: Array<{
          readonly secretKey: string;
          readonly meta: McpOAuthSyncMeta;
        }> = [];

        for (const item of extracted) {
          const existing = yield* ledger
            .getEntry(CREDENTIAL_NAMESPACE, item.key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingCredentialEntry")));
          if (existing !== null && existing.deleted === 0) {
            const applied = appliedByKey.get(`${CREDENTIAL_NAMESPACE}/${item.key}`);
            // Never overwrite a winning remote credential that this machine hasn't projected yet.
            if (
              existing.originMemberId !== ctx.profile.memberId &&
              (applied === undefined || applied.contentHash !== existing.contentHash)
            ) {
              continue;
            }
            const existingObj = decodeEntryJsonPayload(existing.value);
            if (isEncryptedCredentialEnvelope(existingObj)) {
              const dec = decryptCredentialEnvelope({
                profileId: ctx.profile.profileId,
                key: item.key,
                envelope: existingObj,
                recipientMemberId: ctx.profile.memberId,
                recipientEncPrivDer: ctx.keys.encPrivDer,
              });
              if (dec._tag === "Success") {
                const existingPayload = parseSyncedCredentialPayload(dec.success);
                if (existingPayload !== null) {
                  const trueOrigin = existingPayload.originMemberId ?? existing.originMemberId;
                  // Do not ping-pong overwrite a remote credential bound to a different fleet destination;
                  // this machine CAN republish its own credential when its local destination changes.
                  if (
                    trueOrigin !== ctx.profile.memberId &&
                    credentialPayloadDestination(existingPayload) !==
                      credentialPayloadDestination(item.payload)
                  ) {
                    continue;
                  }
                  const unchangedAntigravityRefreshToken =
                    existingPayload.kind === "provider-auth-files" &&
                    item.payload.kind === "provider-auth-files" &&
                    existingPayload.refreshTokenDigest !== undefined &&
                    item.payload.refreshTokenDigest !== undefined &&
                    existingPayload.refreshTokenDigest === item.payload.refreshTokenDigest &&
                    existingPayload.destination === item.payload.destination;
                  if (
                    existingObj.rosterHash === rosterHash &&
                    (unchangedAntigravityRefreshToken ||
                      canonicalizeJson(stripOriginTimestamp(existingPayload)) ===
                        canonicalizeJson(stripOriginTimestamp(item.payload)))
                  ) {
                    continue;
                  }
                }
              }
            }
          }

          const plaintext = encodeSyncedCredentialPayload(item.payload);
          const encrypted = encryptCredentialEnvelope({
            profileId: ctx.profile.profileId,
            key: item.key,
            senderMemberId: ctx.profile.memberId,
            rosterHash,
            plaintext,
            recipients,
          });
          if (encrypted._tag !== "Success") continue;
          batch.push({
            ns: CREDENTIAL_NAMESPACE,
            key: item.key,
            value: encodeEntryJsonPayload(encrypted.success),
          });
          if (
            item.payload.kind === "mcp-oauth" &&
            item.payload.refresherMemberId !== undefined &&
            item.payload.epoch !== undefined
          ) {
            publishedMcpOAuthMetas.push({
              secretKey: mcpClientOAuthSecretName(item.payload.serverName, item.payload.url),
              meta: {
                refresherMemberId: item.payload.refresherMemberId,
                epoch: item.payload.epoch,
                updatedAtMs: item.payload.originUpdatedAtMs ?? wallNowMs,
              },
            });
          }
        }

        // Tombstone live credentials truly originated by this machine (not rewrapped remote credentials)
        // that were explicitly cleared/signed out locally, skipping keys that failed to read from
        // secret storage or whose owning resource has a local override or pending Class B approval.
        const existingCredEntries = yield* ledger
          .listEntries(CREDENTIAL_NAMESPACE)
          .pipe(Effect.orElseSucceed(() => []));
        for (const existing of existingCredEntries) {
          if (
            existing.deleted > 0 ||
            extractedKeys.has(existing.key) ||
            unreadableKeys.has(existing.key)
          ) {
            continue;
          }
          if (existing.originMemberId !== ctx.profile.memberId) continue;
          const existingObj = decodeEntryJsonPayload(existing.value);
          if (!isEncryptedCredentialEnvelope(existingObj)) continue;
          const dec = decryptCredentialEnvelope({
            profileId: ctx.profile.profileId,
            key: existing.key,
            envelope: existingObj,
            recipientMemberId: ctx.profile.memberId,
            recipientEncPrivDer: ctx.keys.encPrivDer,
          });
          if (dec._tag !== "Success") continue;
          const parsed = parseSyncedCredentialPayload(dec.success);
          if (parsed === null) continue;
          // Always tombstone legacy rotating-RT credentials (codex-chatgpt*, sourceControlHosts.*.signIns)
          // so upgrading hosts clean previously replicated rotation hazards from the fleet ledger.
          if (isExcludedRotatingCredentialPayload(parsed)) {
            batch.push({
              ns: CREDENTIAL_NAMESPACE,
              key: existing.key,
              value: null,
              deleted: 1,
            });
            continue;
          }
          // Rewrapped remote credentials keep their original originMemberId inside the AEAD payload;
          // never tombstone another machine's credential just because we rewrapped it for a roster change.
          const trueOrigin = parsed.originMemberId ?? existing.originMemberId;
          if (trueOrigin !== ctx.profile.memberId) continue;
          if (credentialOverrideKeys(parsed).some((target) => machineOverrideKeys.has(target))) {
            continue;
          }
          // Skip tombstoning if an owning Class B entry is still pending approval.
          let blockedByPendingClassB = false;
          for (const target of credentialOwningClassBTargets(parsed)) {
            const slash = target.indexOf("/");
            if (slash <= 0) continue;
            const targetNs = target.slice(0, slash);
            const targetKey = target.slice(slash + 1);
            const targetEntry = yield* ledger
              .getEntry(targetNs, targetKey)
              .pipe(Effect.orElseSucceed(() => null));
            if (targetEntry !== null && targetEntry.deleted === 0) {
              const appr = yield* ledger
                .getApproval(targetNs, targetKey)
                .pipe(Effect.orElseSucceed(() => null));
              const targetExecHash = computeExecHash(
                targetNs,
                targetKey,
                decodeEntryJsonPayload(targetEntry.value),
                targetEntry.blobHashes,
              );
              if (appr === null || appr.execHash !== targetExecHash) {
                blockedByPendingClassB = true;
                break;
              }
            }
          }
          if (blockedByPendingClassB) continue;
          batch.push({
            ns: CREDENTIAL_NAMESPACE,
            key: existing.key,
            value: null,
            deleted: 1,
          });
        }

        if (batch.length === 0) return 0;
        const authored = yield* ledger
          .authorBatch({
            items: batch,
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("authorCredentialBatch")));
        for (const entry of authored) {
          if (entry.deleted === 0) {
            yield* ledger
              .setAppliedProjectionHash({
                ns: entry.ns,
                key: entry.key,
                entryId: entry.entryId,
                contentHash: entry.contentHash,
              })
              .pipe(Effect.ignore);
          } else {
            yield* ledger.deleteAppliedProjectionHash(entry.ns, entry.key).pipe(Effect.ignore);
          }
        }
        for (const item of publishedMcpOAuthMetas) {
          yield* saveMcpOAuthMeta(item.secretKey, item.meta);
        }
        yield* countAuthoredItems(batch);
        return batch.length;
      }),
    );
  });

  const rewrapAllCredentialsForCurrentRoster = Effect.fn(
    "ProfileSync.rewrapAllCredentialsForCurrentRoster",
  )(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    opts?: { readonly removedOriginIds?: ReadonlySet<ProfileMemberId> },
  ) {
    const enabled = yield* isCredentialSyncEnabled();
    if (!enabled) return 0;

    const { recipients, rosterHash } = buildCredentialRecipients(ctx.roster);
    if (recipients.length === 0) return 0;

    const entries = yield* ledger
      .listEntries(CREDENTIAL_NAMESPACE)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listCredentialsForRewrap")));
    const wallNowMs = yield* Clock.currentTimeMillis;
    const availableBlobs = new Set<string>();
    const blobSizes = new Map<string, number>();
    const batch: Array<AuthorBatchItem> = [];

    for (const entry of entries) {
      if (entry.deleted > 0) continue;
      if (opts?.removedOriginIds?.has(entry.originMemberId)) {
        // Never re-sign a credential planted by a removed/revoked member under a trusted member's key.
        batch.push({
          ns: CREDENTIAL_NAMESPACE,
          key: entry.key,
          value: null,
          deleted: 1,
        });
        continue;
      }
      const evaluated = evaluateProjectionDetailed({
        entry,
        wallNowMs,
        roster: ctx.roster,
        duplicateReplicaIds,
        duplicateMemberIds,
        availableBlobs,
        blobSizes,
        managedPolicySummary: policySummary,
        localClockState: ctx.profile.clockState,
      });
      if (evaluated.held !== null) continue;

      const envelope = decodeEntryJsonPayload(entry.value);
      if (!isEncryptedCredentialEnvelope(envelope)) continue;
      if (envelope.senderMemberId !== entry.originMemberId) continue;
      if (envelope.rosterHash === rosterHash) continue;

      const decrypted = decryptCredentialEnvelope({
        profileId: ctx.profile.profileId,
        key: entry.key,
        envelope,
        recipientMemberId: ctx.profile.memberId,
        recipientEncPrivDer: ctx.keys.encPrivDer,
      });
      if (decrypted._tag !== "Success") continue;
      const parsed = parseSyncedCredentialPayload(decrypted.success);
      if (parsed === null) continue;
      if (isExcludedRotatingCredentialPayload(parsed)) {
        batch.push({
          ns: CREDENTIAL_NAMESPACE,
          key: entry.key,
          value: null,
          deleted: 1,
        });
        continue;
      }
      const trueOrigin = (parsed.originMemberId ?? entry.originMemberId) as ProfileMemberId;
      // If a previously rewrapped credential originally came from a now-removed/inactive member,
      // tombstone it rather than re-signing it under an active member's key.
      if (opts?.removedOriginIds?.has(trueOrigin) || !ctx.roster.activeMembers.has(trueOrigin)) {
        batch.push({
          ns: CREDENTIAL_NAMESPACE,
          key: entry.key,
          value: null,
          deleted: 1,
        });
        continue;
      }
      const normalizedPayload: SyncedCredentialPayload =
        parsed.originMemberId !== undefined ? parsed : { ...parsed, originMemberId: trueOrigin };
      const reencrypted = encryptCredentialEnvelope({
        profileId: ctx.profile.profileId,
        key: entry.key,
        senderMemberId: ctx.profile.memberId,
        rosterHash,
        plaintext: encodeSyncedCredentialPayload(normalizedPayload),
        recipients,
      });
      if (reencrypted._tag !== "Success") continue;
      batch.push({
        ns: CREDENTIAL_NAMESPACE,
        key: entry.key,
        value: encodeEntryJsonPayload(reencrypted.success),
      });
    }

    if (batch.length === 0) return 0;
    const authored = yield* ledger
      .authorBatch({
        items: batch,
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("rewrapCredentialBatch")));
    for (const entry of authored) {
      if (entry.deleted === 0) {
        yield* ledger
          .setAppliedProjectionHash({
            ns: entry.ns,
            key: entry.key,
            entryId: entry.entryId,
            contentHash: entry.contentHash,
          })
          .pipe(Effect.ignore);
      } else {
        yield* ledger.deleteAppliedProjectionHash(entry.ns, entry.key).pipe(Effect.ignore);
      }
    }
    yield* countAuthoredItems(batch);
    return batch.length;
  });

  const projectSyncedCredentials = Effect.fn("ProfileSync.projectSyncedCredentials")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    state: Effect.Success<ReturnType<typeof buildProjectionInputs>>,
    pendingClassBTargets: ReadonlySet<string>,
  ) {
    const enabled = yield* isCredentialSyncEnabled();
    if (!enabled) return 0;

    const credentialEntries = state.entries.filter(
      (entry) => entry.ns === CREDENTIAL_NAMESPACE && entry.deleted === 0,
    );
    if (credentialEntries.length === 0) return 0;

    const toMaterialize: Array<{
      readonly entry: SignedLedgerEntry;
      readonly payload: SyncedCredentialPayload;
    }> = [];

    for (const entry of credentialEntries) {
      const evaluated = evaluateProjectionDetailed({
        entry,
        wallNowMs: state.wallNowMs,
        roster: ctx.roster,
        duplicateReplicaIds,
        duplicateMemberIds,
        availableBlobs: state.availableBlobs,
        blobSizes: state.blobSizes,
        managedPolicySummary: policySummary,
        localClockState: ctx.profile.clockState,
      });
      if (evaluated.held !== null) continue;

      const applied = state.appliedHashes.get(`${entry.ns}/${entry.key}`);
      if (applied !== undefined && applied.contentHash === entry.contentHash) {
        continue;
      }

      const rawEnvelope = decodeEntryJsonPayload(entry.value);
      if (!isEncryptedCredentialEnvelope(rawEnvelope)) continue;
      if (rawEnvelope.senderMemberId !== entry.originMemberId) continue;

      const decrypted = decryptCredentialEnvelope({
        profileId: ctx.profile.profileId,
        key: entry.key,
        envelope: rawEnvelope,
        recipientMemberId: ctx.profile.memberId,
        recipientEncPrivDer: ctx.keys.encPrivDer,
      });
      if (decrypted._tag !== "Success") continue;

      const parsed = parseSyncedCredentialPayload(decrypted.success);
      if (parsed === null) continue;
      if (
        parsed.originMemberId !== undefined &&
        !ctx.roster.activeMembers.has(parsed.originMemberId as ProfileMemberId)
      ) {
        continue;
      }
      toMaterialize.push({ entry, payload: parsed });
    }

    if (toMaterialize.length === 0) return 0;

    const currentSettings =
      hooks.getServerSettings !== undefined
        ? yield* hooks.getServerSettings().pipe(Effect.orElseSucceed(() => null))
        : null;
    const relayS3Target = yield* readApprovedRelayS3Target();

    const onRelayS3Creds = Effect.fn("ProfileSync.applySyncedRelayS3Creds")(function* (creds: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }) {
      const existing = yield* readLocalRelayS3Creds();
      if (
        existing !== null &&
        existing.accessKeyId === creds.accessKeyId &&
        existing.secretAccessKey === creds.secretAccessKey &&
        (existing.sessionToken ?? "") === (creds.sessionToken ?? "")
      ) {
        return;
      }
      yield* Ref.set(localRelayS3CredsRef, creds);
      yield* writeSecretString(SECRET_RELAY_S3_CREDS, encodeRelayS3CredentialsJson(creds));
      cachedRelay = null;
    });

    const approvedIssueTrackerAccounts = new Map<
      string,
      {
        readonly tracker: string;
        readonly accountId: string | null;
        readonly fields: Readonly<Record<string, string>>;
      }
    >();
    for (const entry of state.entries) {
      if (entry.ns !== "issue-tracker-account" || entry.deleted > 0) continue;
      if (pendingClassBTargets.has(`issue-tracker-account/${entry.key}`)) continue;
      const evalTracker = evaluateProjectionDetailed({
        entry,
        wallNowMs: state.wallNowMs,
        roster: ctx.roster,
        localMemberId: ctx.profile.memberId,
        duplicateReplicaIds,
        duplicateMemberIds,
        availableBlobs: state.availableBlobs,
        blobSizes: state.blobSizes,
        managedPolicySummary: policySummary,
        shadowedNatives: state.shadowedNatives,
        approvals: state.approvals,
        rejectedApprovals: state.rejectedApprovals,
        memberExecTrust: state.memberExecTrust,
        skillAutoAccepts: state.skillAutoAccepts,
        clockOrEquivocationAlarmMemberIds,
        localClockState: ctx.profile.clockState,
      });
      if (evalTracker.held !== null) continue;
      const parsedKey = parseIssueTrackerAccountKey(entry.key);
      if (parsedKey === null) continue;
      const payload = decodeEntryJsonPayload(entry.value);
      const fields: Record<string, string> = {};
      if (isRecord(payload) && isRecord(payload.fields)) {
        for (const [k, v] of Object.entries(payload.fields)) {
          if (isSafeFieldKey(k) && typeof v === "string") fields[k] = v;
        }
      }
      approvedIssueTrackerAccounts.set(entry.key, {
        tracker: parsedKey.tracker,
        accountId: parsedKey.accountId,
        fields,
      });
    }

    const onEnsureIssueTrackerAccount = Effect.fn("ProfileSync.ensureSyncedIssueTrackerAccount")(
      function* (acct: {
        readonly tracker: IssueTrackerKind;
        readonly accountId: IssueTrackerAccountId;
      }) {
        if (Option.isNone(issueBindingsOpt)) return;
        const saved = yield* issueBindingsOpt.value.listAccounts.pipe(
          Effect.mapError(mapCauseToProfileSyncError("listIssueTrackerAccountsForCred")),
        );
        if (saved.some((a) => a.tracker === acct.tracker && a.accountId === acct.accountId)) {
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        yield* issueBindingsOpt.value
          .addAccount({
            tracker: acct.tracker,
            accountId: acct.accountId,
            createdAt: isoFromMs(nowMs),
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("addIssueTrackerAccountForCred")));
      },
    );

    const mcpOAuthMetaBySecretKey = yield* loadMcpOAuthMetaMap();
    const { appliedCount, settledIndexes } = yield* materializeSyncedCredentials({
      credentials: toMaterialize.map((item) => item.payload),
      currentSettings,
      ...(hooks.applyServerSettings !== undefined
        ? { applyServerSettings: hooks.applyServerSettings }
        : {}),
      secretStore: Option.getOrUndefined(secretStoreOpt),
      stateDir: resolvedStateDir,
      relayS3Target,
      pendingClassBTargets,
      machineOverrideKeys: state.machineOverrideKeys,
      mcpOAuthMetaBySecretKey,
      onMcpOAuthMetaUpdate: (secretKey, meta) => saveMcpOAuthMeta(secretKey, meta),
      onMcpOAuthEpochRejected: () =>
        FeatureMetrics.count(FeatureMetrics.profileSyncGrantRefreshGuard, {
          action: "epoch_rejected",
        }),
      onRelayS3Creds,
      approvedIssueTrackerAccounts,
      onEnsureIssueTrackerAccount,
    });

    for (let index = 0; index < toMaterialize.length; index += 1) {
      if (!settledIndexes.has(index)) continue;
      const item = toMaterialize[index]!;
      yield* ledger
        .setAppliedProjectionHash({
          ns: item.entry.ns,
          key: item.entry.key,
          entryId: item.entry.entryId,
          contentHash: item.entry.contentHash,
        })
        .pipe(Effect.ignore);
    }

    if (appliedCount > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.profileSyncEntries,
        { direction: "applied", class: "c" },
        appliedCount,
      );
    }
    return appliedCount;
  });

  const enforceRosterRemovals = Effect.fnUntraced(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    enforceOpts?: { readonly skipPurge?: boolean },
  ) {
    for (const excludedId of [
      ...ctx.roster.removedMembers,
      ...ctx.roster.unkeptChildren,
      ...ctx.roster.disputedMembers,
    ]) {
      yield* closeMemberSessions(excludedId, 4003, "member_removed");
    }
    for (const excludedId of [...ctx.roster.removedMembers, ...ctx.roster.unkeptChildren]) {
      yield* ledger.revokeMemberExecTrust(excludedId).pipe(Effect.ignore);
      if (enforceOpts?.skipPurge !== true) {
        yield* ledger.purgeRemovedOriginEntries(excludedId).pipe(Effect.ignore);
      }
      if (!revokedVouchedMembers.has(excludedId)) {
        const res = yield* revokeVouchedSessionsForMember(excludedId).pipe(
          Effect.orElseSucceed(() => ({ revokedCount: 0, ok: false })),
        );
        if (res.ok) {
          revokedVouchedMembers.add(excludedId);
        }
      }
    }
    if (
      ctx.roster.removedMembers.size > 0 ||
      ctx.roster.unkeptChildren.size > 0 ||
      ctx.roster.disputedMembers.size > 0
    ) {
      invalidatePeerTrustCache();
    }
  });

  const projectAfterInboundMerge = Effect.fn("ProfileSync.projectAfterInboundMerge")(function* () {
    invalidatePeerTrustCache();
    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx === null) return;
    yield* ensureMemberExecTrustBootstrap(ctx);
    yield* enforceRosterRemovals(ctx);
    yield* runProjection(ctx).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to project inbound profile sync entries", { error }),
      ),
    );
    yield* publishLocalMemberDigest(ctx).pipe(Effect.ignore);
    yield* ensurePersistentPeersIfActive(ctx).pipe(Effect.ignore);
    const nowIso = isoFromMs(yield* Clock.currentTimeMillis);
    yield* Ref.set(lastReconciledAtRef, nowIso);
  });

  const flushInboundProjection = Effect.fn("ProfileSync.flushInboundProjection")(function* () {
    while (true) {
      const wasDirty = yield* Ref.getAndSet(inboundDirtyRef, false);
      if (!wasDirty) return;
      yield* projectAfterInboundMerge();
    }
  });

  // Coalesce bursty inbound merges/blobs (e.g. catch-up sync) into a single incremental projection pass.
  const scheduleCoalescedInboundProjection = Effect.fn(
    "ProfileSync.scheduleCoalescedInboundProjection",
  )(function* () {
    yield* Ref.set(inboundDirtyRef, true);
    const shouldSchedule = yield* Ref.modify(coalescedProjectionScheduledRef, (scheduled) =>
      scheduled ? ([false, true] as const) : ([true, true] as const),
    );
    if (!shouldSchedule) return;

    const task = Effect.sleep(Duration.millis(INBOUND_PROJECTION_COALESCE_MS)).pipe(
      Effect.andThen(Ref.set(coalescedProjectionScheduledRef, false)),
      Effect.andThen(flushInboundProjection()),
      Effect.ensuring(
        Ref.set(coalescedProjectionScheduledRef, false).pipe(
          Effect.andThen(Ref.set(coalescedProjectionFiberRef, null)),
        ),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Coalesced inbound profile sync projection failed", { cause }),
      ),
    );

    const fiber = Option.isSome(scopeOpt)
      ? yield* task.pipe(Effect.forkIn(scopeOpt.value))
      : yield* Effect.forkDetach(task);
    yield* Ref.set(coalescedProjectionFiberRef, fiber);
  });

  const handleLiveSyncUpdate = Effect.fn("ProfileSync.onLiveSyncUpdate")(function* (event: {
    readonly peerMemberId: ProfileMemberId;
    readonly maxEntryHlcWallMs: number | null;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    lastSyncedAtByMember.set(event.peerMemberId, isoFromMs(nowMs));
    if (!lastTransportByMember.has(event.peerMemberId)) {
      lastTransportByMember.set(event.peerMemberId, "direct");
    }
    yield* Ref.set(inboundSyncCompletedSinceJoinRef, true);
    if (event.maxEntryHlcWallMs !== null) {
      const profile = yield* rawLedger.getProfile().pipe(Effect.orElseSucceed(() => null));
      const deltaMs = nowMs - event.maxEntryHlcWallMs;
      if (profile?.clockState === "ok" && deltaMs >= 0 && deltaMs <= MAX_CONVERGENCE_SAMPLE_MS) {
        const transport =
          lastTransportByMember.get(event.peerMemberId) === "ssh"
            ? "ssh_offer"
            : lastTransportByMember.get(event.peerMemberId) === "pipe"
              ? "blind_pipe"
              : "direct";
        yield* FeatureMetrics.sample(FeatureMetrics.profileSyncConvergenceMs, deltaMs, {
          transport,
        });
      }
    }
    yield* scheduleCoalescedInboundProjection();
  });

  const buildSessionOptions = (): SyncSessionOptions => ({
    clockTracker,
    sessionRegistry,
    onDuplicateReplica: (event) => {
      duplicateReplicaIds.add(event.replicaId);
      duplicateMemberIds.add(event.memberId);
      clockOrEquivocationAlarmMemberIds.add(event.memberId);
    },
    onClockReport: (report) => {
      clockTracker.recordReport(report);
    },
    onLiveSyncUpdate: handleLiveSyncUpdate,
    maxBlobBytes: managedSyncMaxPluginBundleBytes(
      policySummary,
      PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
    ),
  });

  const resolvePeerLinkExtraUrls = Effect.fn("ProfileSync.resolvePeerLinkExtraUrls")(function* (
    _memberId: ProfileMemberId,
    environmentId: EnvironmentId,
  ) {
    if (Option.isNone(peerLinksOpt)) return [] as ReadonlyArray<string>;
    const linkOpt = yield* peerLinksOpt.value
      .get(environmentId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(linkOpt)) return [] as ReadonlyArray<string>;
    const urls: Array<string> = [];
    for (const rawUrl of linkOpt.value.urls) {
      const normalized = normalizePeerLinkHttpOrigin(rawUrl);
      if (normalized !== null && !urls.includes(normalized)) {
        urls.push(normalized);
      }
    }
    return urls as ReadonlyArray<string>;
  });

  const handlePersistentConnected = Effect.fn("ProfileSync.onPersistentConnected")(function* ({
    memberId,
    url,
    result,
  }: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly result: {
      readonly mergedEntries: number;
      readonly appliedWithdrawals: number;
      readonly syncedBlobs: number;
    };
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const offeredUrls = new Set((yield* offerRoutes.listRoutes(nowMs)).map((route) => route.url));
    const isSshOffer = offeredUrls.has(url);
    lastSyncedAtByMember.set(memberId, isoFromMs(nowMs));
    lastTransportByMember.set(memberId, isSshOffer ? "ssh" : "direct");
    yield* Ref.set(inboundSyncCompletedSinceJoinRef, true);
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
      transport: isSshOffer ? "ssh_offer" : "direct",
      outcome: "ok",
    });
    if (result.mergedEntries > 0 || result.appliedWithdrawals > 0 || result.syncedBlobs > 0) {
      yield* scheduleCoalescedInboundProjection();
    }
  });

  const ensureDialer: (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) => Effect.Effect<ProfileDialer> = Effect.fnUntraced(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) {
    if (cachedDialer === null || cachedDialer.profileId !== ctx.profile.profileId) {
      if (cachedDialer !== null) {
        yield* cachedDialer.dialer.stopPersistentSessions().pipe(Effect.ignore);
        yield* closeAllRegistrySessions(1000, "profile_changed");
      }
      const persistentEnabled =
        options.persistentEnabled ??
        (options.dialStream === undefined || options.dialPersistentStream !== undefined);
      cachedDialer = {
        profileId: ctx.profile.profileId,
        dialer: createProfileDialer({
          ledger,
          keys: ctx.keys,
          offerRoutes,
          sessionOptions: buildSessionOptions(),
          ...(options.dialStream !== undefined ? { dialStream: options.dialStream } : {}),
          ...(options.dialPersistentStream !== undefined
            ? { dialPersistentStream: options.dialPersistentStream }
            : {}),
          persistentEnabled,
          ...(options.plannedReconnectMs !== undefined
            ? { plannedReconnectMs: options.plannedReconnectMs }
            : {}),
          ...(options.keepaliveIntervalMs !== undefined
            ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
            : {}),
          ...(options.higherIdDialGraceMs !== undefined
            ? { higherIdDialGraceMs: options.higherIdDialGraceMs }
            : {}),
          resolveExtraPeerUrls: resolvePeerLinkExtraUrls,
          onPersistentConnected: handlePersistentConnected,
        }),
      };
    }
    return cachedDialer.dialer;
  });

  const ensurePersistentPeersIfActive = Effect.fn("ProfileSync.ensurePersistentPeersIfActive")(
    function* (
      ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
      opts?: { readonly memberId?: ProfileMemberId; readonly resetBackoff?: boolean },
    ) {
      if (isSyncDisabledByPolicy() || Option.isNone(scopeOpt)) return;
      const dialer = yield* ensureDialer(ctx);
      yield* Scope.provide(scopeOpt.value)(dialer.ensurePersistentSessions(opts)).pipe(
        Effect.ignore,
      );
    },
  );

  const persistExplicitOrigins = Effect.fnUntraced(function* (
    profileId: ProfileId,
    origins: ReadonlyArray<string>,
    wallNowMs: number,
  ) {
    const deduped = [...new Set(origins)];
    yield* Ref.set(explicitOriginsRef, deduped);
    yield* Ref.set(explicitOriginsLoadedProfileIdRef, profileId);
    if (deduped.length > 0) {
      yield* ledger
        .setLocalDecision({
          kind: EXPLICIT_ORIGINS_DECISION_KIND,
          targetId: profileId,
          decision: encodeUnknownJsonSync(deduped),
          decidedAt: isoFromMs(wallNowMs),
        })
        .pipe(Effect.ignore);
    } else {
      yield* ledger
        .deleteLocalDecision(EXPLICIT_ORIGINS_DECISION_KIND, profileId)
        .pipe(Effect.ignore);
    }
  });

  const loadExplicitOrigins = Effect.fnUntraced(function* (profileId: ProfileId) {
    const loadedFor = yield* Ref.get(explicitOriginsLoadedProfileIdRef);
    if (loadedFor === profileId) {
      return yield* Ref.get(explicitOriginsRef);
    }
    const stored = yield* ledger
      .getLocalDecision(EXPLICIT_ORIGINS_DECISION_KIND, profileId)
      .pipe(Effect.orElseSucceed(() => null));
    const parsed =
      stored !== null ? Option.getOrElse(decodeExplicitOriginsJson(stored.decision), () => []) : [];
    const deduped = [...new Set(parsed)];
    yield* Ref.set(explicitOriginsRef, deduped);
    yield* Ref.set(explicitOriginsLoadedProfileIdRef, profileId);
    return deduped;
  });

  const persistExplicitAlwaysOn = Effect.fnUntraced(function* (
    profileId: ProfileId,
    alwaysOn: boolean | null,
    wallNowMs: number,
  ) {
    if (alwaysOn !== null) {
      yield* ledger
        .setLocalDecision({
          kind: EXPLICIT_ALWAYS_ON_DECISION_KIND,
          targetId: profileId,
          decision: alwaysOn ? "true" : "false",
          decidedAt: isoFromMs(wallNowMs),
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("persistExplicitAlwaysOn")));
    } else {
      yield* ledger
        .deleteLocalDecision(EXPLICIT_ALWAYS_ON_DECISION_KIND, profileId)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("persistExplicitAlwaysOn")));
    }
    yield* Ref.set(explicitAlwaysOnRef, alwaysOn);
    yield* Ref.set(explicitAlwaysOnLoadedProfileIdRef, profileId);
  });

  const loadExplicitAlwaysOn = Effect.fnUntraced(function* (profileId: ProfileId) {
    const loadedFor = yield* Ref.get(explicitAlwaysOnLoadedProfileIdRef);
    if (loadedFor === profileId) {
      return { ok: true as const, value: yield* Ref.get(explicitAlwaysOnRef) };
    }
    const storedRes = yield* Effect.result(
      ledger.getLocalDecision(EXPLICIT_ALWAYS_ON_DECISION_KIND, profileId),
    );
    if (storedRes._tag === "Failure") {
      return { ok: false as const };
    }
    const stored = storedRes.success;
    const parsed = stored?.decision === "true" ? true : stored?.decision === "false" ? false : null;
    yield* Ref.set(explicitAlwaysOnRef, parsed);
    yield* Ref.set(explicitAlwaysOnLoadedProfileIdRef, profileId);
    return { ok: true as const, value: parsed };
  });

  const readValidatedSelfEntry = Effect.fnUntraced(function* (memberId: ProfileMemberId) {
    const entryRes = yield* Effect.result(
      ledger.getEntry(MEMBER_NAMESPACE, memberSelfKey(memberId)),
    );
    if (entryRes._tag === "Failure") {
      return { ok: false as const };
    }
    const entry = entryRes.success;
    if (
      entry === null ||
      entry.deleted !== 0 ||
      isUnsupportedSchemaVersion(MEMBER_NAMESPACE, entry.schemaVer) ||
      !validateMemberEntry(entry).ok
    ) {
      return { ok: true as const, record: null };
    }
    return { ok: true as const, record: decodeMemberSelfValue(entry.value) };
  });

  const syncSelfRecord = Effect.fn("ProfileSync.syncSelfRecord")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    opts?: { readonly fullResolve?: boolean },
  ) {
    if (isSyncDisabledByPolicy()) {
      const existing = ctx.roster.selfRecords.get(ctx.profile.memberId);
      return { updated: false, origins: [...(existing?.origins ?? [])] };
    }
    const identity = yield* resolveLocalIdentity();
    const discovered = yield* resolveAdvertisableOrigins(opts?.fullResolve === true);
    const explicitOrigins = yield* loadExplicitOrigins(ctx.profile.profileId);

    return yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (isSyncDisabledByPolicy()) {
          const existing = ctx.roster.selfRecords.get(ctx.profile.memberId);
          return { updated: false, origins: [...(existing?.origins ?? [])] };
        }
        if (yield* Ref.get(detachedRef)) {
          return { updated: false, origins: [] as ReadonlyArray<string> };
        }
        const latestProfile = yield* ledger.getProfile().pipe(Effect.orElseSucceed(() => null));
        if (
          latestProfile === null ||
          latestProfile.profileId !== ctx.profile.profileId ||
          latestProfile.memberId !== ctx.profile.memberId
        ) {
          return { updated: false, origins: [] as ReadonlyArray<string> };
        }
        const selfEntryRes = yield* readValidatedSelfEntry(ctx.profile.memberId);
        if (!selfEntryRes.ok) {
          const fallback = ctx.roster.selfRecords.get(ctx.profile.memberId);
          return { updated: false, origins: [...(fallback?.origins ?? [])] };
        }
        const existing = selfEntryRes.record ?? undefined;
        const explicitAlwaysOnRes = yield* loadExplicitAlwaysOn(ctx.profile.profileId);
        if (!explicitAlwaysOnRes.ok) {
          // Do not let a transient local-decision read error overwrite an explicit choice
          // with the host uptime heuristic.
          return { updated: false, origins: [...(existing?.origins ?? [])] };
        }
        const explicitAlwaysOn = explicitAlwaysOnRes.value;
        const preservedTsNetOrigins =
          opts?.fullResolve === true
            ? []
            : (existing?.origins ?? []).filter((origin) => {
                const normalized = normalizeAdvertisableOrigin(origin);
                if (normalized === null) return false;
                try {
                  const parsed = new URL(normalized);
                  return parsed.protocol === "https:" && parsed.hostname.endsWith(".ts.net");
                } catch {
                  return false;
                }
              });
        const combinedOrigins = discovered.hasSource
          ? [...new Set([...explicitOrigins, ...discovered.origins, ...preservedTsNetOrigins])]
          : [...new Set([...explicitOrigins, ...(existing?.origins ?? [])])];
        const nextOrigins = combinedOrigins.sort(
          (left, right) => rankOriginUrl(left) - rankOriginUrl(right) || compareLex(left, right),
        );
        // Honor explicit user choices permanently; otherwise continue tracking the host uptime heuristic.
        const nextAlwaysOn =
          explicitAlwaysOn !== null
            ? explicitAlwaysOn
            : (identity.alwaysOn ?? existing?.alwaysOn ?? false);
        const nextCapabilities = [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1];
        const nextSelf = {
          label: identity.label,
          platform: identity.platform,
          alwaysOn: nextAlwaysOn,
          origins: nextOrigins,
          capabilities: nextCapabilities,
        };
        const unchanged =
          existing !== undefined &&
          canonicalizeJson({
            label: existing.label,
            platform: existing.platform,
            alwaysOn: existing.alwaysOn,
            origins: existing.origins,
            capabilities: existing.capabilities ?? [],
          }) === canonicalizeJson(nextSelf);
        if (unchanged) {
          return { updated: false, origins: nextOrigins };
        }
        const wallNowMs = yield* Clock.currentTimeMillis;
        yield* ledger
          .authorEntry({
            ns: MEMBER_NAMESPACE,
            key: memberSelfKey(ctx.profile.memberId),
            value: encodeMemberSelfValue(nextSelf),
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.ignore);
        invalidatePeerTrustCache();
        return { updated: true, origins: nextOrigins };
      }),
    );
  });

  const publishLocalMemberDigest = Effect.fn("ProfileSync.publishLocalMemberDigest")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) {
    if (isSyncDisabledByPolicy() || hooks.getServerSettings === undefined) return false;
    const userSettings = yield* hooks.getServerSettings().pipe(Effect.orElseSucceed(() => null));
    if (userSettings === null) return false;
    const identity = yield* resolveLocalIdentity();
    const overrides = yield* ledger.listMachineOverrideKeys().pipe(Effect.orElseSucceed(() => []));
    const syncableItems = extractSyncableServerSettings({
      userSettings,
      rawStoredSettings: undefined,
      explicitlyChangedKeys: ALL_SYNCABLE_SERVER_SETTING_KEYS,
    });
    const settingsHashes: Record<string, string> = {};
    for (const item of syncableItems) {
      if (item.ns === "settings" || item.ns === "settings-exec") {
        const canonical = canonicalizeJson(item.payload);
        settingsHashes[item.key] = sha256Hex(UTF8_ENCODER.encode(canonical)).slice(0, 16);
      }
    }
    const providers: ReadonlyArray<ProfileSyncMemberProviderReadiness> =
      options.resolveProviderReadiness !== undefined
        ? yield* options
            .resolveProviderReadiness(userSettings)
            .pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<ProfileSyncMemberProviderReadiness>),
            )
        : Object.entries(userSettings.providerInstances ?? {})
            .sort(([left], [right]) => compareLex(left, right))
            .map(([instanceId, instance]) => {
              const desiredEnabled = instance?.enabled !== false;
              return {
                instanceId,
                desiredEnabled,
                availability: desiredEnabled ? ("ready" as const) : ("disabled" as const),
              };
            });
    const sortedOverrides = [...overrides]
      .map((item) => ({ ns: item.ns, key: item.key }))
      .sort((left, right) => compareLex(left.ns, right.ns) || compareLex(left.key, right.key));
    const comparableDigest = {
      memberId: ctx.profile.memberId,
      environmentId: identity.environmentId,
      label: identity.label,
      settingsHashes,
      machineOverrides: sortedOverrides,
      providers,
    };
    const existing = yield* ledger
      .getEntry(MEMBER_DIGEST_NAMESPACE, ctx.profile.memberId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      existing !== null &&
      existing.deleted === 0 &&
      existing.originMemberId === ctx.profile.memberId
    ) {
      const existingPayload = decodeEntryJsonPayload(existing.value);
      if (isRecord(existingPayload)) {
        const { updatedAt: _ignored, ...existingComparable } = existingPayload;
        if (canonicalizeJson(existingComparable) === canonicalizeJson(comparableDigest)) {
          return false;
        }
      }
    }
    const wallNowMs = yield* Clock.currentTimeMillis;
    const digest: ProfileSyncMemberDigest = {
      ...comparableDigest,
      updatedAt: isoFromMs(wallNowMs),
    };
    yield* ledger
      .authorEntry({
        ns: MEMBER_DIGEST_NAMESPACE,
        key: ctx.profile.memberId,
        value: encodeEntryJsonPayload(digest),
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.ignore);
    return true;
  });

  const resolveActiveRelay = Effect.fn("ProfileSync.resolveActiveRelay")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) {
    if (managedCapabilityDenial(policySummary, "profileSyncRelay") !== undefined) {
      cachedRelay = null;
      return null;
    }

    const getOrCreateCachedRelay = (
      targetKey: string,
      kind: "folder" | "s3",
      buildStore: () => RelayObjectStore,
    ) => {
      if (
        cachedRelay !== null &&
        cachedRelay.profileId === ctx.profile.profileId &&
        cachedRelay.targetKey === targetKey &&
        cachedRelay.kind === kind
      ) {
        return { kind: cachedRelay.kind, sync: cachedRelay.sync };
      }
      const sync = createProfileRelaySync({
        store: buildStore(),
        ledger,
        keys: ctx.keys,
      });
      cachedRelay = { profileId: ctx.profile.profileId, targetKey, kind, sync };
      return { kind, sync };
    };

    if (options.relayStore !== undefined) {
      return getOrCreateCachedRelay("custom-store", "folder", () => options.relayStore!);
    }

    let folderPath = yield* Ref.get(localRelayFolderPathRef);
    if (folderPath === null) {
      folderPath = yield* readSecretString(SECRET_RELAY_FOLDER_PATH);
      if (folderPath !== null && folderPath.trim().length > 0) {
        yield* Ref.set(localRelayFolderPathRef, folderPath.trim());
      }
    }
    if (folderPath !== null && folderPath.trim().length > 0) {
      const trimmedPath = folderPath.trim();
      return getOrCreateCachedRelay(`folder:${trimmedPath}`, "folder", () =>
        createFolderRelayStore(trimmedPath),
      );
    }

    const s3Entry = yield* ledger
      .getEntry("relay", "s3")
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getRelayS3Entry")));
    const s3Config = parseS3RelayEntryPayload(s3Entry);
    if (s3Config !== null && s3Config.enabled && s3Entry !== null) {
      const approval = yield* ledger
        .getApproval("relay", "s3")
        .pipe(Effect.mapError(mapCauseToProfileSyncError("getRelayS3Approval")));
      const execHash = computeExecHash("relay", "s3", s3Config, s3Entry.blobHashes);
      if (approval === null || approval.execHash !== execHash) {
        cachedRelay = null;
        return null;
      }
      let creds = yield* Ref.get(localRelayS3CredsRef);
      if (creds === null) {
        const rawCreds = yield* readSecretString(SECRET_RELAY_S3_CREDS);
        if (rawCreds !== null) {
          const decodedCreds = Option.getOrNull(decodeRelayS3CredentialsJson(rawCreds));
          if (decodedCreds !== null) {
            creds = decodedCreds;
            yield* Ref.set(localRelayS3CredsRef, creds);
          }
        }
      }
      if (creds === null) {
        cachedRelay = null;
        return null;
      }
      const targetKey = `s3:${s3Config.endpoint}|${s3Config.bucket}|${s3Config.region}|${s3Config.prefix}|${s3Config.forcePathStyle ? 1 : 0}|${creds.accessKeyId}|${creds.secretAccessKey}|${creds.sessionToken ?? ""}`;
      return getOrCreateCachedRelay(targetKey, "s3", () =>
        createS3RelayStore({
          endpoint: s3Config.endpoint,
          bucket: s3Config.bucket,
          region: s3Config.region,
          prefix: s3Config.prefix,
          forcePathStyle: s3Config.forcePathStyle,
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken !== undefined ? { sessionToken: creds.sessionToken } : {}),
          ...options.s3ValidationOptions,
        }),
      );
    }

    cachedRelay = null;
    return null;
  });

  const getRelayStatusSummary = Effect.fn("ProfileSync.getRelayStatusSummary")(function* (
    _ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
  ) {
    const lastSyncedAt = yield* Ref.get(lastRelaySyncedAtRef);
    const warning = yield* Ref.get(lastRelayWarningRef);
    if (options.relayStore !== undefined) {
      return {
        kind: "folder" as const,
        enabled: true,
        lastSyncedAt,
        ...(warning !== undefined ? { warning } : {}),
      } satisfies ProfileSyncStatus["relay"];
    }
    const folderPath =
      (yield* Ref.get(localRelayFolderPathRef)) ??
      (yield* readSecretString(SECRET_RELAY_FOLDER_PATH));
    if (folderPath !== null && folderPath.trim().length > 0) {
      return {
        kind: "folder" as const,
        enabled: true,
        localPath: folderPath.trim(),
        lastSyncedAt,
        ...(warning !== undefined ? { warning } : {}),
      } satisfies ProfileSyncStatus["relay"];
    }
    const s3Entry = yield* ledger
      .getEntry("relay", "s3")
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getRelayStatus")));
    const s3Config = parseS3RelayEntryPayload(s3Entry);
    if (s3Config !== null && s3Config.enabled) {
      return {
        kind: "s3" as const,
        enabled: true,
        endpoint: s3Config.endpoint,
        bucket: s3Config.bucket,
        region: s3Config.region,
        prefix: s3Config.prefix,
        forcePathStyle: s3Config.forcePathStyle,
        lastSyncedAt,
        ...(warning !== undefined ? { warning } : {}),
      } satisfies ProfileSyncStatus["relay"];
    }
    return null;
  });

  const resetRelaySyncState = Effect.fn("ProfileSync.resetRelaySyncState")(function* () {
    yield* ledger
      .setCursor(RELAY_SELF_CURSOR_KEY, 0, { allowDecrease: true })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("resetRelaySelfCursor")));
    if (dbPath !== undefined) {
      clearFileSqliteRelayTables(dbPath);
    }
    // Reset in-memory / remaining peer head cursors and blob index entries so switching relay targets never causes false forks.
    const peerStates = yield* ledger.listRelayPeerStates().pipe(Effect.orElseSucceed(() => []));
    for (const row of peerStates) {
      yield* ledger
        .upsertRelayPeerState({
          memberId: row.memberId,
          lastSeenHeadSeq: 0,
          lastSeenHeadHash: "",
          lastSeenAt: 0,
        })
        .pipe(Effect.ignore);
    }
    const entries = yield* ledger.listEntries().pipe(Effect.orElseSucceed(() => []));
    const seenBlobHashes = new Set<string>();
    for (const entry of entries) {
      for (const hash of entry.blobHashes) {
        if (seenBlobHashes.has(hash)) continue;
        seenBlobHashes.add(hash);
        yield* ledger.deleteRelayBlobIndex(hash).pipe(Effect.ignore);
      }
    }
    const unreferenced = yield* ledger
      .listUnreferencedRelayBlobs(Number.MAX_SAFE_INTEGER)
      .pipe(Effect.orElseSucceed(() => []));
    for (const blob of unreferenced) {
      yield* ledger.deleteRelayBlobIndex(blob.blobSha256).pipe(Effect.ignore);
    }
    const attention = yield* ledger.listAttention().pipe(Effect.orElseSucceed(() => []));
    for (const row of attention) {
      if (row.id.startsWith("relay_head_fork:")) {
        yield* ledger.deleteAttention(row.id).pipe(Effect.ignore);
      }
    }
    yield* Ref.set(lastRelaySyncedAtRef, null);
    yield* Ref.set(lastRelayWarningRef, undefined);
  });

  const publishLocalSettingsItems = Effect.fn("ProfileSync.publishLocalSettingsItems")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    input: {
      readonly rawStoredSettings?: Readonly<Record<string, unknown>>;
      readonly userSettings: ServerSettings;
      readonly previousUserSettings?: ServerSettings;
      readonly explicitlyChangedKeys?: ReadonlySet<string>;
      readonly adoptFleetOnCollision?: boolean;
      readonly absentOnly?: boolean;
    },
  ) {
    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const wallNowMs = yield* Clock.currentTimeMillis;
        const nowIso = isoFromMs(wallNowMs);
        const overridesList = yield* ledger
          .listMachineOverrideKeys()
          .pipe(Effect.mapError(mapCauseToProfileSyncError("listMachineOverrideKeys")));
        const overrideSet = new Set(overridesList.map((o) => `${o.ns}/${o.key}`));

        const rawStored =
          input.rawStoredSettings !== undefined
            ? input.rawStoredSettings
            : yield* readRawUserSettings();
        const extracted = extractSyncableServerSettings({
          rawStoredSettings: rawStored,
          userSettings: input.userSettings,
          managedDefaults: managedSettings.defaults,
          ...(policySummary?.lockedSettings !== undefined
            ? { lockedPaths: policySummary.lockedSettings }
            : {}),
          machineOverrideKeys: overrideSet,
          ...(input.explicitlyChangedKeys !== undefined
            ? { explicitlyChangedKeys: input.explicitlyChangedKeys }
            : {}),
        });
        const beforeItemByKey =
          input.previousUserSettings !== undefined
            ? new Map<string, SyncableLedgerItem>(
                extractSyncableServerSettings({
                  rawStoredSettings: undefined,
                  userSettings: input.previousUserSettings,
                  managedDefaults: managedSettings.defaults,
                  ...(policySummary?.lockedSettings !== undefined
                    ? { lockedPaths: policySummary.lockedSettings }
                    : {}),
                  machineOverrideKeys: overrideSet,
                  explicitlyChangedKeys:
                    input.explicitlyChangedKeys ?? ALL_SYNCABLE_SERVER_SETTING_KEYS,
                }).map((item) => [`${item.ns}/${item.key}`, item] as const),
              )
            : null;

        const batch: Array<AuthorBatchItem> = [];
        const selfApproveItems: Array<{
          readonly ns: string;
          readonly key: string;
          readonly payload: unknown;
          readonly encoded: Uint8Array;
        }> = [];
        const extractedKeySet = new Set<string>();
        let cachedWithheldProviderExecIds: ReadonlySet<string> | null = null;
        const loadWithheldProviderExecIds = Effect.fnUntraced(function* () {
          if (cachedWithheldProviderExecIds !== null) return cachedWithheldProviderExecIds;
          const withheld = new Set<string>();
          const execEntries = yield* ledger
            .listEntries("provider-exec")
            .pipe(Effect.mapError(mapCauseToProfileSyncError("listProviderExecForPools")));
          for (const execEntry of execEntries) {
            if (execEntry.deleted > 0) continue;
            if (isEntryMachineOverridden(overrideSet, "provider-exec", execEntry.key)) continue;
            const localInstance =
              input.userSettings.providerInstances[execEntry.key as ProviderInstanceId];
            if (providerInstanceHasLocalExecConfig(execEntry.key, localInstance)) continue;
            const approval = yield* ledger
              .getApproval("provider-exec", execEntry.key)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getProviderExecApprovalForPools")));
            const execPayload = decodeEntryJsonPayload(execEntry.value);
            const expectedExecHash = computeExecHash(
              "provider-exec",
              execEntry.key,
              execPayload,
              execEntry.blobHashes,
            );
            if (approval === null || approval.execHash !== expectedExecHash) {
              withheld.add(execEntry.key);
            }
          }
          cachedWithheldProviderExecIds = withheld;
          return withheld;
        });

        let cachedLegacyProviderPools: Record<string, unknown> | null | undefined = undefined;
        const loadLegacyProviderPools = Effect.fnUntraced(function* () {
          if (cachedLegacyProviderPools !== undefined) return cachedLegacyProviderPools;
          const legacyAggregate = yield* ledger
            .getEntry("settings", "providerPools")
            .pipe(Effect.mapError(mapCauseToProfileSyncError("checkLegacyProviderPools")));
          if (
            legacyAggregate === null ||
            legacyAggregate.deleted > 0 ||
            isFutureClockEntry(legacyAggregate, wallNowMs)
          ) {
            cachedLegacyProviderPools = null;
            return null;
          }
          const decodedLegacy = decodeEntryJsonPayload(legacyAggregate.value);
          cachedLegacyProviderPools =
            typeof decodedLegacy === "object" &&
            decodedLegacy !== null &&
            !Array.isArray(decodedLegacy)
              ? (decodedLegacy as Record<string, unknown>)
              : null;
          return cachedLegacyProviderPools;
        });
        for (const item of extracted) {
          const fullKey = `${item.ns}/${item.key}`;
          extractedKeySet.add(fullKey);
          if (beforeItemByKey !== null) {
            const prevItem = beforeItemByKey.get(fullKey);
            if (
              prevItem !== undefined &&
              canonicalizeJson(prevItem.payload) === canonicalizeJson(item.payload)
            ) {
              continue;
            }
          }
          const existing = yield* ledger
            .getEntry(item.ns, item.key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("checkExistingSettingsEntry")));
          let resolvedLegacyPool: unknown = undefined;
          if (item.ns === "provider-pool" && existing === null) {
            const legacyPools = yield* loadLegacyProviderPools();
            if (legacyPools !== null && Object.hasOwn(legacyPools, item.key)) {
              resolvedLegacyPool = legacyPools[item.key];
            }
          }
          if (
            input.absentOnly === true &&
            (existing !== null || resolvedLegacyPool !== undefined)
          ) {
            continue;
          }
          let publishPayload = item.payload;
          if (
            item.ns === "settings" &&
            item.key === "providerPools" &&
            existing !== null &&
            existing.deleted === 0
          ) {
            const withheldProviderExecIds = yield* loadWithheldProviderExecIds();
            if (withheldProviderExecIds.size > 0) {
              publishPayload = preserveWithheldProviderPoolMembers({
                outgoingPools: item.payload,
                existingLedgerPools: decodeEntryJsonPayload(existing.value),
                withheldProviderExecIds,
              });
            }
          } else if (item.ns === "provider-pool") {
            const withheldProviderExecIds = yield* loadWithheldProviderExecIds();
            if (withheldProviderExecIds.size > 0) {
              const sourceLedgerPool =
                existing !== null && existing.deleted === 0
                  ? decodeEntryJsonPayload(existing.value)
                  : existing === null
                    ? resolvedLegacyPool
                    : undefined;
              if (sourceLedgerPool !== undefined) {
                const mergedSingle = preserveWithheldProviderPoolMembers({
                  outgoingPools: { [item.key]: item.payload },
                  existingLedgerPools: { [item.key]: sourceLedgerPool },
                  withheldProviderExecIds,
                });
                if (
                  typeof mergedSingle === "object" &&
                  mergedSingle !== null &&
                  item.key in mergedSingle
                ) {
                  publishPayload = (mergedSingle as Record<string, unknown>)[item.key];
                }
              }
            }
          }
          const encoded = encodeEntryJsonPayload(publishPayload);
          const effectiveExistingPayload =
            existing !== null && existing.deleted === 0
              ? decodeEntryJsonPayload(existing.value)
              : existing === null && resolvedLegacyPool !== undefined
                ? resolvedLegacyPool
                : undefined;
          if (effectiveExistingPayload !== undefined) {
            const sameContent =
              canonicalizeJson(effectiveExistingPayload) === canonicalizeJson(publishPayload);
            if (input.adoptFleetOnCollision === true) {
              if (!sameContent) {
                yield* ledger
                  .setMachineOverrideKey(item.ns, item.key, nowIso)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("setCollisionOverride")));
              }
              continue;
            }
            // Skip content-identical echoes so projected writes never mint HLCs or launder Class B self-approvals.
            if (sameContent) {
              continue;
            }
          }
          batch.push({ ns: item.ns, key: item.key, value: encoded });
          if (isClassBApprovalTarget(item.ns, item.key)) {
            selfApproveItems.push({
              ns: item.ns,
              key: item.key,
              payload: publishPayload,
              encoded,
            });
          }
        }

        // Emit tombstones for collection items removed from local settings, never deleting unapproved remote Class B entries.
        if (input.adoptFleetOnCollision !== true && input.absentOnly !== true) {
          if (beforeItemByKey !== null) {
            // Surgical item-level diff: tombstone ONLY keys removed in this specific transition,
            // never diffing the entire collection against the fleet ledger.
            for (const [fullKey, prevItem] of beforeItemByKey.entries()) {
              if (extractedKeySet.has(fullKey)) continue;
              if (overrideSet.has(fullKey)) continue;
              if (
                policySummary !== undefined &&
                policyPathsForEntry(prevItem.ns, prevItem.key).some((p) =>
                  isManagedSettingPath(policySummary, p),
                )
              ) {
                continue;
              }
              const existing = yield* ledger
                .getEntry(prevItem.ns, prevItem.key)
                .pipe(
                  Effect.mapError(mapCauseToProfileSyncError("checkExistingSettingsTombstone")),
                );
              if (existing === null) {
                // Deleting a pool that still lives only in a pre-existing legacy
                // `settings/providerPools` row must emit a `provider-pool/<id>` tombstone.
                if (prevItem.ns === "provider-pool") {
                  const legacyPools = yield* loadLegacyProviderPools();
                  if (legacyPools !== null && Object.hasOwn(legacyPools, prevItem.key)) {
                    batch.push({ ns: prevItem.ns, key: prevItem.key, value: null, deleted: 1 });
                  }
                }
                continue;
              }
              if (existing.deleted > 0) continue;
              if (isFutureClockEntry(existing, wallNowMs)) continue;
              const gateNs =
                prevItem.ns === "mcp-switch"
                  ? "mcp"
                  : isClassBApprovalTarget(prevItem.ns, prevItem.key)
                    ? prevItem.ns
                    : null;
              if (gateNs !== null && existing.originMemberId !== ctx.profile.memberId) {
                const approval = yield* ledger
                  .getApproval(gateNs, prevItem.key)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("checkApprovalForTombstone")));
                if (approval === null) continue;
              }
              batch.push({ ns: prevItem.ns, key: prevItem.key, value: null, deleted: 1 });
            }
          } else {
            const shouldDiffSetting = (settingKey: string): boolean =>
              (input.explicitlyChangedKeys === undefined ||
                input.explicitlyChangedKeys.has(settingKey)) &&
              (policySummary === undefined || !isManagedSettingPath(policySummary, settingKey));

            const appendMissingTombstones = Effect.fnUntraced(function* (
              ns: string,
              keyPredicate?: (key: string) => boolean,
              approvalGateNs?: string,
            ) {
              const existingEntries = yield* ledger
                .listEntries(ns)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("listEntriesForTombstone")));
              for (const entry of existingEntries) {
                if (entry.deleted > 0) continue;
                if (keyPredicate !== undefined && !keyPredicate(entry.key)) continue;
                if (extractedKeySet.has(`${entry.ns}/${entry.key}`)) continue;
                if (isEntryMachineOverridden(overrideSet, entry.ns, entry.key)) continue;
                if (
                  policySummary !== undefined &&
                  policyPathsForEntry(entry.ns, entry.key).some((p) =>
                    isManagedSettingPath(policySummary, p),
                  )
                ) {
                  continue;
                }
                if (isFutureClockEntry(entry, wallNowMs)) continue;
                const gateNs =
                  approvalGateNs ?? (isClassBApprovalTarget(entry.ns, entry.key) ? entry.ns : null);
                if (gateNs !== null && entry.originMemberId !== ctx.profile.memberId) {
                  const approval = yield* ledger
                    .getApproval(gateNs, entry.key)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("checkApprovalForTombstone")));
                  if (approval === null) continue;
                }
                batch.push({ ns: entry.ns, key: entry.key, value: null, deleted: 1 });
              }
            });

            if (shouldDiffSetting("mcpServers")) {
              yield* appendMissingTombstones("mcp");
              yield* appendMissingTombstones("mcp-switch", undefined, "mcp");
            }
            if (shouldDiffSetting("providerInstances")) {
              yield* appendMissingTombstones("provider");
              yield* appendMissingTombstones("provider-exec");
            }
            if (shouldDiffSetting("favorites")) {
              yield* appendMissingTombstones("model-favorite");
            }
            if (shouldDiffSetting("providerModelPreferences")) {
              yield* appendMissingTombstones("model-pref");
            }
            if (shouldDiffSetting("providerPools")) {
              yield* appendMissingTombstones("provider-pool");
              const legacyPools = yield* loadLegacyProviderPools();
              if (legacyPools !== null) {
                const existingPerPool = new Set(
                  (yield* ledger
                    .listEntries("provider-pool")
                    .pipe(
                      Effect.mapError(mapCauseToProfileSyncError("listEntriesForTombstone")),
                    )).map((entry) => entry.key),
                );
                for (const legacyPoolId of Object.keys(legacyPools)) {
                  if (existingPerPool.has(legacyPoolId)) continue;
                  if (extractedKeySet.has(`provider-pool/${legacyPoolId}`)) continue;
                  if (isEntryMachineOverridden(overrideSet, "provider-pool", legacyPoolId))
                    continue;
                  if (
                    policySummary !== undefined &&
                    policyPathsForEntry("provider-pool", legacyPoolId).some((p) =>
                      isManagedSettingPath(policySummary, p),
                    )
                  ) {
                    continue;
                  }
                  batch.push({
                    ns: "provider-pool",
                    key: legacyPoolId,
                    value: null,
                    deleted: 1,
                  });
                }
              }
            }
            if (shouldDiffSetting("textGenerators")) {
              yield* appendMissingTombstones("text-generator");
            }
            if (shouldDiffSetting("usageLimitSources")) {
              yield* appendMissingTombstones("usage-source");
            }
            if (shouldDiffSetting("deviceHosts")) {
              yield* appendMissingTombstones("device-host", (k) => k.startsWith("ssh/"));
            }
            if (shouldDiffSetting("easDeviceHosts")) {
              yield* appendMissingTombstones("device-host", (k) => k.startsWith("eas/"));
            }
            if (shouldDiffSetting("farmDeviceHosts")) {
              yield* appendMissingTombstones("device-host", (k) => k.startsWith("farm/"));
            }
            if (shouldDiffSetting("sourceControlHosts")) {
              yield* appendMissingTombstones("settings", (k) => k.startsWith("sourceControlHost."));
              yield* appendMissingTombstones("source-control-exec");
            }
            if (shouldDiffSetting("observability")) {
              yield* appendMissingTombstones("settings-exec", (k) => k === "otlpUrls");
            }
            if (shouldDiffSetting("cloudSpeechCredentials")) {
              yield* appendMissingTombstones(
                "settings-exec",
                (k) => k === "cloudSpeechCredentials",
              );
            }
          }
        }

        // Join/create-time & live repo override sync (excludes `.mcp.json` and 6 local host-posture keys).
        const projectOverrides = input.userSettings.projectSettingsOverrides;
        const prevProjectOverrides = input.previousUserSettings?.projectSettingsOverrides;
        const projectOverridesChanged =
          input.explicitlyChangedKeys === undefined ||
          input.explicitlyChangedKeys.has("projectSettingsOverrides") ||
          input.explicitlyChangedKeys.has("projectSettingsOverrideKeys");
        if (projectOverridesChanged && Option.isSome(repoBindingsOpt)) {
          // When diffing a live settings mutation (`previousUserSettings` present), restrict repo
          // publication strictly to repo scopes whose bound project overrides actually changed so
          // unrelated bound repos with unprojected ledger entries are never tombstoned.
          let changedProjectIds: ReadonlySet<string> | null = null;
          if (prevProjectOverrides !== undefined) {
            const diffIds = new Set<string>();
            const allProjectIds = new Set([
              ...Object.keys(prevProjectOverrides),
              ...Object.keys(projectOverrides),
            ]);
            for (const pid of allProjectIds) {
              if (
                canonicalizeJson(prevProjectOverrides[pid as ProjectId] ?? {}) !==
                canonicalizeJson(projectOverrides[pid as ProjectId] ?? {})
              ) {
                diffIds.add(pid);
              }
            }
            changedProjectIds = diffIds;
          }
          const bindings = yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []));
          const byScope = new Map<string, Record<string, ProjectSettingsOverrides>>();
          const prevByScope =
            prevProjectOverrides !== undefined
              ? new Map<string, Record<string, ProjectSettingsOverrides>>()
              : null;
          const touchedScopes = new Set<string>();
          for (const binding of bindings) {
            if (binding.repoScopeKey === null || binding.boundVia === "unlinked") continue;
            const group = byScope.get(binding.repoScopeKey) ?? {};
            group[binding.projectId] = projectOverrides[binding.projectId] ?? {};
            byScope.set(binding.repoScopeKey, group);
            if (prevByScope !== null && prevProjectOverrides !== undefined) {
              const prevGroup = prevByScope.get(binding.repoScopeKey) ?? {};
              prevGroup[binding.projectId] = prevProjectOverrides[binding.projectId] ?? {};
              prevByScope.set(binding.repoScopeKey, prevGroup);
            }
            if (changedProjectIds === null || changedProjectIds.has(binding.projectId)) {
              touchedScopes.add(binding.repoScopeKey);
            }
          }
          for (const [repoScopeKey, grouped] of Array.from(byScope.entries())) {
            if (!touchedScopes.has(repoScopeKey)) continue;
            const promoted = extractPromotableRepoOverrides(grouped);
            const prevPromoted =
              prevByScope !== null
                ? extractPromotableRepoOverrides(prevByScope.get(repoScopeKey) ?? {})
                : null;
            const sharedChanged =
              prevPromoted === null ||
              canonicalizeJson(prevPromoted.promotedShared) !==
                canonicalizeJson(promoted.promotedShared);
            const execChanged =
              prevPromoted === null ||
              canonicalizeJson(prevPromoted.promotedExec.defaultProjectScripts) !==
                canonicalizeJson(promoted.promotedExec.defaultProjectScripts);
            const groupedEntries = Object.values(grouped);

            if (sharedChanged && !overrideSet.has(`repo-settings/${repoScopeKey}`)) {
              const existingRepoSettings = yield* ledger
                .getEntry("repo-settings", repoScopeKey)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("checkRepoCollision")));
              const existingRepoPayload =
                existingRepoSettings !== null && existingRepoSettings.deleted === 0
                  ? decodeEntryJsonPayload(existingRepoSettings.value)
                  : null;
              if (Object.keys(promoted.promotedShared).length > 0) {
                if (input.adoptFleetOnCollision === true || input.absentOnly === true) {
                  if (
                    existingRepoSettings === null ||
                    (input.absentOnly !== true && existingRepoSettings.deleted > 0)
                  ) {
                    batch.push({
                      ns: "repo-settings",
                      key: repoScopeKey,
                      value: encodeEntryJsonPayload({ overrides: promoted.promotedShared }),
                    });
                  }
                } else {
                  const nextPayload: Record<string, unknown> = isRecord(existingRepoPayload)
                    ? { ...existingRepoPayload, overrides: promoted.promotedShared }
                    : { overrides: promoted.promotedShared };
                  delete nextPayload.overridesAuthoritative;
                  const sameContent =
                    existingRepoSettings !== null &&
                    existingRepoSettings.deleted === 0 &&
                    canonicalizeJson(existingRepoPayload) === canonicalizeJson(nextPayload);
                  if (!sameContent) {
                    batch.push({
                      ns: "repo-settings",
                      key: repoScopeKey,
                      value: encodeEntryJsonPayload(nextPayload),
                    });
                  }
                }
              } else if (
                input.adoptFleetOnCollision !== true &&
                input.absentOnly !== true &&
                existingRepoSettings !== null &&
                existingRepoSettings.deleted === 0 &&
                !isFutureClockEntry(existingRepoSettings, wallNowMs)
              ) {
                const hasDivergentSharedOverride =
                  groupedEntries.length > 1 &&
                  groupedEntries.some(
                    (ov) =>
                      Object.keys(extractPromotableRepoOverrides({ single: ov }).promotedShared)
                        .length > 0,
                  );
                if (!hasDivergentSharedOverride) {
                  const hasOtherRepoFields =
                    isRecord(existingRepoPayload) &&
                    Object.keys(existingRepoPayload).some(
                      (field) => field !== "overrides" && field !== "overridesAuthoritative",
                    );
                  if (hasOtherRepoFields) {
                    const existingOverrides = existingRepoPayload.overrides;
                    const alreadyEmpty =
                      isRecord(existingOverrides) &&
                      Object.keys(existingOverrides).length === 0 &&
                      existingRepoPayload.overridesAuthoritative !== false;
                    if (!alreadyEmpty) {
                      const nextEmptyPayload: Record<string, unknown> = {
                        ...existingRepoPayload,
                        overrides: {},
                      };
                      delete nextEmptyPayload.overridesAuthoritative;
                      batch.push({
                        ns: "repo-settings",
                        key: repoScopeKey,
                        value: encodeEntryJsonPayload(nextEmptyPayload),
                      });
                    }
                  } else {
                    batch.push({
                      ns: "repo-settings",
                      key: repoScopeKey,
                      value: null,
                      deleted: 1,
                    });
                  }
                }
              }
            }

            const execKey = `${repoScopeKey}/defaultProjectScripts`;
            if (execChanged && !overrideSet.has(`repo-exec/${execKey}`)) {
              const existingRepoExec = yield* ledger
                .getEntry("repo-exec", execKey)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("checkRepoExecCollision")));
              if (promoted.promotedExec.defaultProjectScripts !== undefined) {
                const encoded = encodeEntryJsonPayload(promoted.promotedExec.defaultProjectScripts);
                if (input.adoptFleetOnCollision === true || input.absentOnly === true) {
                  if (
                    existingRepoExec === null ||
                    (input.absentOnly !== true && existingRepoExec.deleted > 0)
                  ) {
                    batch.push({ ns: "repo-exec", key: execKey, value: encoded });
                    selfApproveItems.push({
                      ns: "repo-exec",
                      key: execKey,
                      payload: promoted.promotedExec.defaultProjectScripts,
                      encoded,
                    });
                  }
                } else {
                  const sameExec =
                    existingRepoExec !== null &&
                    existingRepoExec.deleted === 0 &&
                    canonicalizeJson(decodeEntryJsonPayload(existingRepoExec.value)) ===
                      canonicalizeJson(promoted.promotedExec.defaultProjectScripts);
                  if (!sameExec) {
                    batch.push({ ns: "repo-exec", key: execKey, value: encoded });
                    selfApproveItems.push({
                      ns: "repo-exec",
                      key: execKey,
                      payload: promoted.promotedExec.defaultProjectScripts,
                      encoded,
                    });
                  }
                }
              } else if (
                input.adoptFleetOnCollision !== true &&
                input.absentOnly !== true &&
                existingRepoExec !== null &&
                existingRepoExec.deleted === 0 &&
                !isFutureClockEntry(existingRepoExec, wallNowMs)
              ) {
                const hasDivergentScripts =
                  groupedEntries.length > 1 &&
                  groupedEntries.some((ov) => ov.defaultProjectScripts !== undefined);
                if (!hasDivergentScripts) {
                  let canTombstone = true;
                  if (existingRepoExec.originMemberId !== ctx.profile.memberId) {
                    const approval = yield* ledger
                      .getApproval("repo-exec", execKey)
                      .pipe(
                        Effect.mapError(mapCauseToProfileSyncError("checkApprovalForTombstone")),
                      );
                    if (approval === null) canTombstone = false;
                  }
                  if (canTombstone) {
                    batch.push({ ns: "repo-exec", key: execKey, value: null, deleted: 1 });
                  }
                }
              }
            }

            // Publish project-level MCP server transports (`repo-exec/<repoScopeKey>/mcp/<serverName>`).
            const currentRepoMcps = promoted.promotedExec.mcpServers ?? {};
            const prevRepoMcps = prevPromoted?.promotedExec.mcpServers ?? {};
            const allRepoMcpNames = new Set([
              ...Object.keys(currentRepoMcps),
              ...Object.keys(prevRepoMcps),
            ]);
            for (const serverName of allRepoMcpNames) {
              const nextRaw = currentRepoMcps[serverName];
              const prevRaw = prevRepoMcps[serverName];
              const nextSanitized =
                nextRaw !== undefined ? sanitizeMcpProjectOverrideForSync(nextRaw) : null;
              const prevSanitized =
                prevRaw !== undefined ? sanitizeMcpProjectOverrideForSync(prevRaw) : null;
              if (
                prevPromoted !== null &&
                canonicalizeJson(prevSanitized) === canonicalizeJson(nextSanitized)
              ) {
                continue;
              }
              const mcpExecKey = `${repoScopeKey}/mcp/${serverName}`;
              if (overrideSet.has(`repo-exec/${mcpExecKey}`)) continue;
              const existingMcpExec = yield* ledger
                .getEntry("repo-exec", mcpExecKey)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("checkRepoMcpExecCollision")));
              if (nextSanitized !== null) {
                const encoded = encodeEntryJsonPayload(nextSanitized);
                if (input.adoptFleetOnCollision === true || input.absentOnly === true) {
                  if (
                    existingMcpExec === null ||
                    (input.absentOnly !== true && existingMcpExec.deleted > 0)
                  ) {
                    batch.push({ ns: "repo-exec", key: mcpExecKey, value: encoded });
                    selfApproveItems.push({
                      ns: "repo-exec",
                      key: mcpExecKey,
                      payload: nextSanitized,
                      encoded,
                    });
                  }
                } else {
                  const sameExec =
                    existingMcpExec !== null &&
                    existingMcpExec.deleted === 0 &&
                    canonicalizeJson(decodeEntryJsonPayload(existingMcpExec.value)) ===
                      canonicalizeJson(nextSanitized);
                  if (!sameExec) {
                    batch.push({ ns: "repo-exec", key: mcpExecKey, value: encoded });
                    selfApproveItems.push({
                      ns: "repo-exec",
                      key: mcpExecKey,
                      payload: nextSanitized,
                      encoded,
                    });
                  }
                }
              } else if (
                input.adoptFleetOnCollision !== true &&
                input.absentOnly !== true &&
                existingMcpExec !== null &&
                existingMcpExec.deleted === 0 &&
                !isFutureClockEntry(existingMcpExec, wallNowMs)
              ) {
                const hasDivergentMcp =
                  groupedEntries.length > 1 &&
                  groupedEntries.some((ov) => ov.mcpServers?.[serverName]?.transport !== undefined);
                if (!hasDivergentMcp) {
                  let canTombstone = true;
                  if (existingMcpExec.originMemberId !== ctx.profile.memberId) {
                    const approval = yield* ledger
                      .getApproval("repo-exec", mcpExecKey)
                      .pipe(
                        Effect.mapError(mapCauseToProfileSyncError("checkMcpApprovalForTombstone")),
                      );
                    if (approval === null) canTombstone = false;
                  }
                  if (canTombstone) {
                    batch.push({ ns: "repo-exec", key: mcpExecKey, value: null, deleted: 1 });
                  }
                }
              }
            }
          }
        }

        let publishedCount = batch.length;
        let insertedKeys: ReadonlySet<string> | null = null;
        if (batch.length > 0) {
          if (input.absentOnly === true) {
            const steps = yield* ledger
              .authorBatchDetailed({
                items: batch.map((item) => ({ ...item, absentOnly: true })),
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalSettingsItems")));
            const newlyInserted = new Set<string>();
            const insertedBatch: Array<AuthorBatchItem> = [];
            for (let i = 0; i < steps.length; i += 1) {
              const step = steps[i]!;
              if (step.mutated) {
                newlyInserted.add(`${step.entry.ns}/${step.entry.key}`);
                insertedBatch.push(batch[i]!);
              }
            }
            insertedKeys = newlyInserted;
            publishedCount = insertedBatch.length;
            if (insertedBatch.length > 0) {
              yield* countAuthoredItems(insertedBatch);
            }
          } else {
            yield* ledger
              .authorBatch({
                items: batch,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalSettingsItems")));
            yield* countAuthoredItems(batch);
          }
        }

        for (const item of selfApproveItems) {
          if (insertedKeys !== null && !insertedKeys.has(`${item.ns}/${item.key}`)) {
            continue;
          }
          yield* recordLocalSelfApproval({
            ns: item.ns,
            key: item.key,
            execHash: computeExecHash(item.ns, item.key, item.payload, []),
            snapshot: item.encoded,
            approvedAt: nowIso,
            memberId: ctx.profile.memberId,
            operation: "selfApproveLocalItem",
          });
        }

        return publishedCount;
      }),
    );
  });

  /** Writes a self-approval while logging any replaced prior approval so removal rollback stops at local edits. */
  const recordLocalSelfApproval = Effect.fn("ProfileSync.recordLocalSelfApproval")(
    function* (input: {
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
      readonly snapshot: Uint8Array;
      readonly approvedAt: string;
      readonly memberId: ProfileMemberId;
      readonly operation: string;
    }) {
      const existingApproval = yield* ledger
        .getApproval(input.ns, input.key)
        .pipe(Effect.orElseSucceed(() => null));
      if (existingApproval !== null && existingApproval.execHash !== input.execHash) {
        yield* ledger
          .appendSettingsRestoreLog({
            id: randomId(input.ns === "skill" ? "skill-rb" : "self-rb", 8),
            ns: approvalRestoreNs(input.ns),
            key: input.key,
            prevValue: existingApproval.snapshot,
            replacedAt: input.approvedAt,
            byMemberId: input.memberId,
            diffSummary: `Updated ${input.ns}/${input.key} locally`,
          })
          .pipe(Effect.ignore);
      }
      yield* ledger
        .putApproval({
          ns: input.ns,
          key: input.key,
          execHash: input.execHash,
          snapshot: input.snapshot,
          approvedAt: input.approvedAt,
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError(input.operation)));
    },
  );

  const computePendingApprovalsList = Effect.fn("ProfileSync.computePendingApprovalsList")(
    function* (
      ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
      precomputedState?: Effect.Success<ReturnType<typeof buildProjectionInputs>>,
    ) {
      const state = precomputedState ?? (yield* buildProjectionInputs(ctx));
      const allowSkillAutoAccept =
        managedCapabilityDenial(policySummary, "profileSyncSkillAutoAccept") === undefined;
      const pending: Array<ProfileSyncPendingApproval> = [];
      for (const entry of state.entries) {
        if (entry.ns === MEMBER_NAMESPACE || entry.ns === PROFILE_NAMESPACE) continue;
        if (isEntryMachineOverridden(state.machineOverrideKeys, entry.ns, entry.key)) continue;
        const detail = evaluateProjectionDetailed({
          entry,
          wallNowMs: state.wallNowMs,
          roster: ctx.roster,
          localMemberId: ctx.profile.memberId,
          duplicateReplicaIds,
          duplicateMemberIds,
          availableBlobs: state.availableBlobs,
          blobSizes: state.blobSizes,
          managedPolicySummary: policySummary,
          shadowedNatives: state.shadowedNatives,
          approvals: state.approvals,
          rejectedApprovals: state.rejectedApprovals,
          memberExecTrust: state.memberExecTrust,
          skillAutoAccepts: state.skillAutoAccepts,
          clockOrEquivocationAlarmMemberIds,
          localClockState: ctx.profile.clockState,
        });
        if (detail.held === "approval" && detail.rejectedByUser !== true) {
          const existingApproval = state.approvals.get(`${entry.ns}/${entry.key}`);
          pending.push(
            describePendingApproval(entry, ctx.roster, existingApproval, {
              allowSkillAutoAccept,
            }),
          );
        }
      }
      return pending as ReadonlyArray<ProfileSyncPendingApproval>;
    },
  );

  const computeAttentionList = Effect.fn("ProfileSync.computeAttentionList")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    precomputedState?: Effect.Success<ReturnType<typeof buildProjectionInputs>>,
  ) {
    const state = precomputedState ?? (yield* buildProjectionInputs(ctx));
    const persisted = yield* ledger
      .listAttention()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listAttention")));

    const itemsById = new Map<string, ProfileSyncAttentionItem>();
    for (const row of persisted) {
      let title = row.kind;
      let detail = row.detailJson;
      let activatesAt: IsoDateTime | undefined = undefined;
      const parsed = Option.getOrUndefined(decodeUnknownJsonOption(row.detailJson));
      if (isRecord(parsed)) {
        if (typeof parsed.title === "string") title = parsed.title;
        if (typeof parsed.detail === "string") detail = parsed.detail;
        if (typeof parsed.activatesAt === "string") {
          activatesAt = parsed.activatesAt as IsoDateTime;
        }
      }
      itemsById.set(row.id, {
        id: row.id,
        ns: row.ns,
        key: row.key,
        kind: row.kind as ProfileSyncAttentionKind,
        title,
        detail,
        ...(activatesAt !== undefined ? { activatesAt } : {}),
        createdAt: row.createdAt as IsoDateTime,
      });
    }

    const discardedFutureDecisions = new Map<string, string>();
    for (const decision of ctx.localDecisions) {
      if (decision.kind === "discarded_future") {
        discardedFutureDecisions.set(decision.targetId, decision.decision);
      }
    }

    const nowIso = isoFromMs(state.wallNowMs);
    for (const entry of state.entries) {
      if (entry.ns === MEMBER_NAMESPACE || entry.ns === PROFILE_NAMESPACE) continue;
      if (isEntryMachineOverridden(state.machineOverrideKeys, entry.ns, entry.key)) continue;
      const detail = evaluateProjectionDetailed({
        entry,
        wallNowMs: state.wallNowMs,
        roster: ctx.roster,
        localMemberId: ctx.profile.memberId,
        duplicateReplicaIds,
        duplicateMemberIds,
        availableBlobs: state.availableBlobs,
        blobSizes: state.blobSizes,
        managedPolicySummary: policySummary,
        shadowedNatives: state.shadowedNatives,
        approvals: state.approvals,
        rejectedApprovals: state.rejectedApprovals,
        memberExecTrust: state.memberExecTrust,
        skillAutoAccepts: state.skillAutoAccepts,
        clockOrEquivocationAlarmMemberIds,
        localClockState: ctx.profile.clockState,
      });
      if (detail.held === "future_clock") {
        const discardedDecision = discardedFutureDecisions.get(`${entry.ns}/${entry.key}`);
        if (discardedDecision !== undefined) {
          if (discardedDecision === entry.entryId) continue;
          const parsedDecision = Option.getOrUndefined(decodeUnknownJsonOption(discardedDecision));
          if (
            isRecord(parsedDecision) &&
            parsedDecision.entryId === entry.entryId &&
            parsedDecision.originMemberId === entry.originMemberId &&
            parsedDecision.originReplicaId === entry.originReplicaId
          ) {
            continue;
          }
        }
      }
      if (
        (detail.held === "approval" && detail.rejectedByUser !== true) ||
        detail.held === "future_clock" ||
        detail.held === "mutual_removal" ||
        detail.held === "duplicate_replica" ||
        detail.held === "shadowed_native" ||
        detail.held === "too_large"
      ) {
        const id = `held:${detail.held}:${entry.ns}/${entry.key}`;
        if (!itemsById.has(id)) {
          itemsById.set(id, {
            id,
            ns: entry.ns,
            key: entry.key,
            kind: detail.held,
            title: `${entry.ns}/${entry.key} (${detail.held})`,
            detail:
              detail.held === "future_clock"
                ? `Held until ${isoFromMs(entry.hlcWall)} due to future HLC timestamp.`
                : `Entry held by projection rule: ${detail.held}.`,
            ...(detail.held === "future_clock" ? { activatesAt: isoFromMs(entry.hlcWall) } : {}),
            createdAt: nowIso,
          });
        }
      }
    }

    if (
      Option.isSome(workflowTriggerControlOpt) &&
      workflowTriggerControlOpt.value.isQuarantined !== undefined &&
      (yield* workflowTriggerControlOpt.value.isQuarantined())
    ) {
      const id = "local:workflow_triggers_quarantined";
      if (!itemsById.has(id)) {
        itemsById.set(id, {
          id,
          ns: "workflow",
          key: "workflow-triggers.json",
          kind: "workflow_triggers_quarantined",
          title: "Workflow triggers paused",
          detail:
            "workflow-triggers.json was corrupt and quarantined. Unrecognized workflows will not trigger automatically until reviewed.",
          createdAt: nowIso,
        });
      }
    }

    return Array.from(itemsById.values());
  });

  const SETTINGS_COVERAGE_NAMESPACES: ReadonlySet<string> = new Set([
    "settings",
    "settings-exec",
    "provider",
    "provider-exec",
    "provider-pool",
    "model-favorite",
    "model-pref",
    "repo-settings",
    "repo-exec",
    "mcp",
    "mcp-switch",
    "theme",
    "theme-css",
    "theme-default",
    "keybinding",
    "text-generator",
    "usage-source",
    "source-control-exec",
    "device-host",
    "issue-tracker-account",
  ]);

  const repoBindPromptAttentionId = (projectId: ProjectId) => `repo_bind_prompt:${projectId}`;
  const repoRemoteChangedAttentionId = (projectId: ProjectId) => `repo_remote_changed:${projectId}`;

  const listActiveProjects = Effect.fn("ProfileSync.listActiveProjects")(function* () {
    if (options.listProjects !== undefined) {
      return yield* options.listProjects();
    }
    if (Option.isSome(projectStoreOpt)) {
      const rows = yield* projectStoreOpt.value.list().pipe(Effect.orElseSucceed(() => []));
      return rows.map((row) => ({
        projectId: row.projectId,
        title: row.title,
        workspaceRoot: row.workspaceRoot,
        createdAt: row.createdAt,
      }));
    }
    return [] as ReadonlyArray<ProfileSyncProjectSummary>;
  });

  const statGitConfigMtimeMs = (workspaceRoot: string): number | null => {
    try {
      return NodeFS.statSync(NodePath.join(workspaceRoot, ".git", "config")).mtimeMs;
    } catch {
      return null;
    }
  };

  const readRepoIdentity = Effect.fn("ProfileSync.readRepoIdentity")(function* (
    workspaceRoot: string,
  ) {
    if (options.readRepositoryIdentity !== undefined) {
      return yield* options.readRepositoryIdentity(workspaceRoot);
    }
    if (Option.isSome(enrichmentOpt)) {
      const nowMs = yield* Clock.currentTimeMillis;
      const cached = cachedRepoIdentities.get(workspaceRoot);
      if (cached !== undefined) {
        if (nowMs - cached.checkedAtMs < REPO_IDENTITY_CACHE_TTL_MS) {
          return cached.identity;
        }
        const currentMtime = statGitConfigMtimeMs(workspaceRoot);
        if (
          cached.identity !== null &&
          currentMtime !== null &&
          currentMtime === cached.gitConfigMtimeMs
        ) {
          cachedRepoIdentities.set(workspaceRoot, {
            ...cached,
            checkedAtMs: nowMs,
          });
          return cached.identity;
        }
      }
      const identity = yield* enrichmentOpt.value
        .readRepositoryIdentity(workspaceRoot)
        .pipe(Effect.orElseSucceed(() => null));
      if (cachedRepoIdentities.size >= REPO_IDENTITY_CACHE_MAX_ENTRIES) {
        cachedRepoIdentities.clear();
      }
      cachedRepoIdentities.set(workspaceRoot, {
        identity,
        checkedAtMs: nowMs,
        gitConfigMtimeMs: statGitConfigMtimeMs(workspaceRoot),
      });
      return identity;
    }
    return null as RepositoryIdentity | null;
  });

  const realWorkspacePath = Effect.fn("ProfileSync.realWorkspacePath")(function* (
    workspaceRoot: string,
  ) {
    if (Option.isSome(fsOpt)) {
      const resolved = Option.isSome(pathOpt)
        ? pathOpt.value.resolve(workspaceRoot)
        : NodePath.resolve(workspaceRoot);
      return yield* fsOpt.value.realPath(workspaceRoot).pipe(Effect.orElseSucceed(() => resolved));
    }
    return NodePath.resolve(workspaceRoot);
  });

  const localScopesForWorkspace = Effect.fn("ProfileSync.localScopesForWorkspace")(function* (
    workspaceRoot: string,
  ) {
    const resolved = NodePath.resolve(workspaceRoot);
    const real = yield* realWorkspacePath(workspaceRoot);
    const keys = new Set<string>([`local:${real}`, `local:${resolved}`]);
    return Array.from(keys).map((key) => MemoryStore.repoScope(key));
  });

  const clearRepoAppliedProjectionHashes = Effect.fn(
    "ProfileSync.clearRepoAppliedProjectionHashes",
  )(function* (repoScopeKey: string) {
    const normalized = repoScopeKey.trim();
    if (normalized.length === 0) return;
    yield* ledger.deleteAppliedProjectionHash("repo-settings", normalized).pipe(Effect.ignore);
    yield* ledger
      .deleteAppliedProjectionHash("instructions", `repo/${normalized}`)
      .pipe(Effect.ignore);
    const hashes = yield* ledger.listAppliedProjectionHashes().pipe(Effect.orElseSucceed(() => []));
    for (const row of hashes) {
      if (row.ns !== "repo-exec") continue;
      const parsed = parseRepoExecKey(row.key);
      if (parsed !== null && parsed.repoScopeKey === normalized) {
        yield* ledger.deleteAppliedProjectionHash("repo-exec", row.key).pipe(Effect.ignore);
      }
    }
  });

  const clearRepoAttentionForProject = Effect.fn("ProfileSync.clearRepoAttentionForProject")(
    function* (projectId: ProjectId) {
      yield* ledger.deleteAttention(repoBindPromptAttentionId(projectId)).pipe(Effect.ignore);
      yield* ledger.deleteAttention(repoRemoteChangedAttentionId(projectId)).pipe(Effect.ignore);
    },
  );

  const upsertRepoBindPromptAttention = Effect.fn("ProfileSync.upsertRepoBindPromptAttention")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly repoScopeKey: string;
      readonly reason: string;
    }) {
      const wallNowMs = yield* Clock.currentTimeMillis;
      yield* ledger
        .upsertAttention({
          id: repoBindPromptAttentionId(input.projectId),
          ns: "repo-settings",
          key: input.projectId,
          kind: "repo_bind_prompt",
          detailJson: encodeUnknownJsonSync({
            title: `Link repository (${input.repoScopeKey})`,
            projectId: input.projectId,
            repoScopeKey: input.repoScopeKey,
            reason: input.reason,
          }),
          createdAt: isoFromMs(wallNowMs),
        })
        .pipe(Effect.ignore);
    },
  );

  const syncRemoteChangedAttention = Effect.fn("ProfileSync.syncRemoteChangedAttention")(
    function* () {
      if (Option.isNone(repoBindingsOpt)) return;
      const projects = yield* listActiveProjects();
      if (projects.length === 0) return;
      const bindings = yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []));
      const byProject = new Map(bindings.map((b) => [b.projectId, b] as const));
      const existingAttention = yield* ledger.listAttention().pipe(Effect.orElseSucceed(() => []));
      const existingRemoteChangedIds = new Set(
        existingAttention.filter((row) => row.kind === "repo_remote_changed").map((row) => row.id),
      );
      const wallNowMs = yield* Clock.currentTimeMillis;
      const nowIso = isoFromMs(wallNowMs);

      for (const project of projects) {
        const binding = byProject.get(project.projectId);
        const attId = repoRemoteChangedAttentionId(project.projectId);
        if (
          binding === undefined ||
          binding.boundVia === "unlinked" ||
          binding.repoScopeKey === null
        ) {
          if (existingRemoteChangedIds.has(attId)) {
            yield* ledger.deleteAttention(attId).pipe(Effect.ignore);
          }
          continue;
        }
        const currentIdentity = yield* readRepoIdentity(project.workspaceRoot);
        const check = detectRemoteIdentityChange({
          boundRepoScopeKey: binding.repoScopeKey,
          remoteUrlAtBind: binding.remoteUrlAtBind,
          currentIdentity,
        });
        if (check.changed && check.currentGroupingKey !== null) {
          yield* ledger
            .upsertAttention({
              id: attId,
              ns: "repo-settings",
              key: project.projectId,
              kind: "repo_remote_changed",
              detailJson: encodeUnknownJsonSync({
                title: `Repository remote changed (${check.currentGroupingKey})`,
                projectId: project.projectId,
                repoScopeKey: check.currentGroupingKey,
                previousRepoScopeKey: binding.repoScopeKey,
              }),
              createdAt: nowIso,
            })
            .pipe(Effect.ignore);
        } else if (existingRemoteChangedIds.has(attId)) {
          yield* ledger.deleteAttention(attId).pipe(Effect.ignore);
        }
      }
    },
  );

  const evaluateRelayUsability = Effect.fn("ProfileSync.evaluateRelayUsability")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    relay: ProfileSyncStatus["relay"],
  ) {
    if (relay === null || !relay.enabled) {
      return {} as { readonly relayUsable?: boolean; readonly relayUnusableReason?: string };
    }
    if (managedCapabilityDenial(policySummary, "profileSyncRelay") !== undefined) {
      return { relayUsable: false, relayUnusableReason: "policy_denied" } as const;
    }
    if (relay.kind === "s3") {
      const s3Entry = yield* ledger.getEntry("relay", "s3").pipe(Effect.orElseSucceed(() => null));
      const s3Config = parseS3RelayEntryPayload(s3Entry);
      if (s3Entry === null || s3Config === null || !s3Config.enabled) {
        return { relayUsable: false, relayUnusableReason: "unconfigured" } as const;
      }
      const approval = yield* ledger
        .getApproval("relay", "s3")
        .pipe(Effect.orElseSucceed(() => null));
      const execHash = computeExecHash("relay", "s3", s3Config, s3Entry.blobHashes);
      if (approval === null || approval.execHash !== execHash) {
        return { relayUsable: false, relayUnusableReason: "approval_required" } as const;
      }
      const creds = yield* readLocalRelayS3Creds();
      if (creds === null) {
        return { relayUsable: false, relayUnusableReason: "missing_credentials" } as const;
      }
      return { relayUsable: true } as const;
    }
    const active = yield* resolveActiveRelay(ctx).pipe(Effect.orElseSucceed(() => null));
    return active !== null
      ? ({ relayUsable: true } as const)
      : ({ relayUsable: false, relayUnusableReason: "unconfigured" } as const);
  });

  const computeCoverage = Effect.fn("ProfileSync.computeCoverage")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    state: Effect.Success<ReturnType<typeof buildProjectionInputs>>,
    attention: ReadonlyArray<ProfileSyncAttentionItem>,
  ) {
    const projects = yield* listActiveProjects();
    const bindings = Option.isSome(repoBindingsOpt)
      ? yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []))
      : [];
    const bindingByProject = new Map(bindings.map((b) => [b.projectId, b] as const));
    const remoteChangedAttentionIds = new Set(
      attention.filter((item) => item.kind === "repo_remote_changed").map((item) => item.key),
    );
    const bindPromptAttentionIds = new Set(
      attention.filter((item) => item.kind === "repo_bind_prompt").map((item) => item.key),
    );

    let reposBound = 0;
    let reposUnbound = 0;
    let reposRemoteChanged = 0;

    if (projects.length > 0) {
      for (const project of projects) {
        const binding = bindingByProject.get(project.projectId);
        if (
          binding !== undefined &&
          binding.boundVia !== "unlinked" &&
          binding.repoScopeKey !== null
        ) {
          reposBound += 1;
          if (remoteChangedAttentionIds.has(project.projectId)) {
            reposRemoteChanged += 1;
          } else {
            const identity = yield* readRepoIdentity(project.workspaceRoot);
            if (
              detectRemoteIdentityChange({
                boundRepoScopeKey: binding.repoScopeKey,
                remoteUrlAtBind: binding.remoteUrlAtBind,
                currentIdentity: identity,
              }).changed
            ) {
              reposRemoteChanged += 1;
            }
          }
        } else {
          const identity = yield* readRepoIdentity(project.workspaceRoot);
          if (
            identity !== null ||
            binding?.boundVia === "unlinked" ||
            bindPromptAttentionIds.has(project.projectId)
          ) {
            reposUnbound += 1;
          }
        }
      }
    } else {
      for (const binding of bindings) {
        if (binding.boundVia !== "unlinked" && binding.repoScopeKey !== null) {
          reposBound += 1;
          if (remoteChangedAttentionIds.has(binding.projectId)) {
            reposRemoteChanged += 1;
          }
        } else {
          reposUnbound += 1;
        }
      }
    }

    let notesSynced = 0;
    let notesLocal = 0;
    let notesHeld = 0;
    let instrSynced = 0;
    let instrLocal = 0;
    let instrHeld = 0;
    let settingsSynced = 0;
    let settingsLocal = 0;
    let settingsHeld = 0;

    const syncedMemoryKeys = new Set<string>();
    const heldMemoryKeys = new Set<string>();
    const syncedInstrKeys = new Set<string>();
    const heldInstrKeys = new Set<string>();

    for (const entry of state.entries) {
      if (entry.deleted > 0) continue;
      if (entry.ns === MEMBER_NAMESPACE || entry.ns === PROFILE_NAMESPACE) continue;

      const evalDetail = evaluateProjectionDetailed({
        entry,
        wallNowMs: state.wallNowMs,
        roster: ctx.roster,
        localMemberId: ctx.profile.memberId,
        duplicateReplicaIds,
        duplicateMemberIds,
        availableBlobs: state.availableBlobs,
        blobSizes: state.blobSizes,
        managedPolicySummary: policySummary,
        shadowedNatives: state.shadowedNatives,
        approvals: state.approvals,
        rejectedApprovals: state.rejectedApprovals,
        memberExecTrust: state.memberExecTrust,
        skillAutoAccepts: state.skillAutoAccepts,
        clockOrEquivocationAlarmMemberIds,
        localClockState: ctx.profile.clockState,
      });

      if (entry.ns === "memory") {
        if (evalDetail.held !== null) {
          notesHeld += 1;
          heldMemoryKeys.add(entry.key);
        } else {
          notesSynced += 1;
          syncedMemoryKeys.add(entry.key);
        }
        continue;
      }

      if (entry.ns === "instructions") {
        // Machine-local mirrors (`instructions/machine/*`) are already counted under local instructions.
        if (entry.key.startsWith("machine/")) continue;
        if (evalDetail.held !== null) {
          instrHeld += 1;
          heldInstrKeys.add(entry.key);
        } else {
          instrSynced += 1;
          syncedInstrKeys.add(entry.key);
        }
        continue;
      }

      if (SETTINGS_COVERAGE_NAMESPACES.has(entry.ns)) {
        if (isEntryMachineOverridden(state.machineOverrideKeys, entry.ns, entry.key)) {
          settingsLocal += 1;
        } else if (entry.ns === "repo-exec" && hooks.applyRepoExec === undefined) {
          // Unwired repo-exec entries stay held rather than being silently dropped or applied.
          settingsHeld += 1;
        } else if (evalDetail.held !== null) {
          settingsHeld += 1;
        } else {
          settingsSynced += 1;
        }
      }
    }

    if (Option.isSome(memoryStoreOpt)) {
      const canCacheMemoryScan = memoryStoreOpt.value.registerMutationListener !== undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      const memRev = yield* Ref.get(memoryMutationRevRef);
      const cacheKey = canCacheMemoryScan
        ? `${ctx.profile.profileId}:${memRev}:${Array.from(syncedMemoryKeys).sort().join(",")}|${Array.from(heldMemoryKeys).sort().join(",")}`
        : "";
      if (
        canCacheMemoryScan &&
        cachedMemoryNotesCoverage !== null &&
        cachedMemoryNotesCoverage.cacheKey === cacheKey &&
        nowMs - cachedMemoryNotesCoverage.computedAtMs < COVERAGE_MEMORY_CACHE_TTL_MS
      ) {
        notesLocal += cachedMemoryNotesCoverage.local;
        notesHeld += cachedMemoryNotesCoverage.held;
      } else {
        let scannedLocal = 0;
        let scannedHeld = 0;
        const storedScopes = yield* memoryStoreOpt.value.scopes.pipe(
          Effect.orElseSucceed(() => []),
        );
        for (const storedScope of storedScopes) {
          const scopeNotes = yield* memoryStoreOpt.value
            .notes(storedScope.scope)
            .pipe(Effect.orElseSucceed(() => []));
          for (const note of scopeNotes) {
            if (storedScope.scope.startsWith("repo:local:")) {
              scannedLocal += 1;
              continue;
            }
            const key = `${storedScope.scope}/${note.name}`;
            if (syncedMemoryKeys.has(key) || heldMemoryKeys.has(key)) continue;
            if (!screenBackfillNote(note).ok) {
              scannedHeld += 1;
            } else {
              scannedLocal += 1;
            }
          }
        }
        notesLocal += scannedLocal;
        notesHeld += scannedHeld;
        if (canCacheMemoryScan) {
          cachedMemoryNotesCoverage = {
            cacheKey,
            computedAtMs: nowMs,
            local: scannedLocal,
            held: scannedHeld,
          };
        }
      }
    }

    if (Option.isSome(agentInstructionsOpt)) {
      const envRow = yield* agentInstructionsOpt.value
        .get("environment")
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(envRow) && envRow.value.text.trim().length > 0) {
        instrLocal += 1;
      }
      for (const project of projects) {
        const projRow = yield* agentInstructionsOpt.value
          .get(AgentInstructions.projectScopeKey(project.projectId))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(projRow) && projRow.value.text.trim().length > 0) {
          instrLocal += 1;
        }
      }
    }
    // Include local shared/repo instructions held by secret screening during backfill.
    for (const item of attention) {
      if (!item.id.startsWith("instructions_secret_held:")) continue;
      const instrKey = item.id.slice("instructions_secret_held:".length);
      if (syncedInstrKeys.has(instrKey) || heldInstrKeys.has(instrKey)) continue;
      heldInstrKeys.add(instrKey);
      instrHeld += 1;
    }

    return {
      repos: {
        bound: reposBound,
        unbound: reposUnbound,
        remoteChanged: reposRemoteChanged,
      },
      notes: {
        local: notesLocal,
        synced: notesSynced,
        held: notesHeld,
      },
      instructions: {
        local: instrLocal,
        synced: instrSynced,
        held: instrHeld,
      },
      settings: {
        local: settingsLocal,
        synced: settingsSynced,
        held: settingsHeld,
      },
    } satisfies ProfileSyncCoverage;
  });

  const emitCoverageMetrics = Effect.fn("ProfileSync.emitCoverageMetrics")(function* (
    coverage: ProfileSyncCoverage,
  ) {
    const emit = (
      ns: "repos" | "notes" | "instructions" | "settings",
      state: "bound" | "unbound" | "remote_changed" | "local" | "synced" | "held",
      value: number,
    ) => FeatureMetrics.sample(FeatureMetrics.profileSyncCoverage, value, { ns, state });

    yield* emit("repos", "bound", coverage.repos.bound);
    yield* emit("repos", "unbound", coverage.repos.unbound);
    yield* emit("repos", "remote_changed", coverage.repos.remoteChanged);
    yield* emit("notes", "local", coverage.notes.local);
    yield* emit("notes", "synced", coverage.notes.synced);
    yield* emit("notes", "held", coverage.notes.held);
    yield* emit("instructions", "local", coverage.instructions.local);
    yield* emit("instructions", "synced", coverage.instructions.synced);
    yield* emit("instructions", "held", coverage.instructions.held);
    yield* emit("settings", "local", coverage.settings.local);
    yield* emit("settings", "synced", coverage.settings.synced);
    yield* emit("settings", "held", coverage.settings.held);
  });

  const isBackfillCursorDone = (
    cursorKey: ProfileMemberId,
    force?: boolean,
  ): Effect.Effect<boolean> =>
    force === true
      ? Effect.succeed(false)
      : completedBackfillCursors.has(cursorKey)
        ? Effect.succeed(true)
        : ledger.getCursor(cursorKey).pipe(
            Effect.map((doneAt) => {
              if (doneAt > 0) {
                completedBackfillCursors.add(cursorKey);
                return true;
              }
              return false;
            }),
            Effect.orElseSucceed(() => false),
          );

  const runBackfillForRepo = Effect.fn("ProfileSync.runBackfillForRepo")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    input: {
      readonly repoScopeKey: string;
      readonly boundProjects: ReadonlyArray<ProfileSyncProjectSummary>;
      readonly explicitJoinOrBind: boolean;
      readonly promoteLocalRepoSettings?: boolean;
      readonly force?: boolean;
      readonly chunkSize?: number;
      readonly projectFirst?: boolean;
      readonly exportSyncableNotes?: () => Effect.Effect<
        ReadonlyArray<MemoryStore.ExportedSyncableMemoryNote>,
        ProfileSyncError
      >;
    },
  ) {
    if (isSyncDisabledByPolicy()) {
      return { memoryResult: null, instructionsMoved: 0, settingsAuthored: 0 };
    }

    const boundProjectIds = input.boundProjects.map((project) => project.projectId);
    let settingsAuthored = 0;
    let instructionsMoved = 0;
    let memoryResult: BackfillMemoryScopeResult | null = null;

    if (hooks.getServerSettings !== undefined) {
      const repoSettingsCursor = backfillCursorKey(
        "repo-settings",
        ctx.profile.profileId,
        input.repoScopeKey,
      );
      if (!(yield* isBackfillCursorDone(repoSettingsCursor, input.force))) {
        const settingsRes = yield* backfillRepoSettings({
          profileId: ctx.profile.profileId,
          repoScopeKey: input.repoScopeKey,
          boundProjectIds,
          ...(input.promoteLocalRepoSettings !== undefined
            ? { promoteLocalOverrides: input.promoteLocalRepoSettings }
            : {}),
          ...(input.force !== undefined ? { force: input.force } : {}),
          ledger,
          signPrivDer: ctx.keys.signPrivDer,
          publishSemaphore,
          getServerSettings: hooks.getServerSettings,
          getRepoMetadata: Effect.fn("ProfileSync.getBackfillRepoMetadata")(function* () {
            if (Option.isNone(projectStoreOpt)) return {};
            const boundRows: Array<ProjectStore.ProjectRow> = [];
            for (const projectId of boundProjectIds) {
              const rowOpt = yield* projectStoreOpt.value
                .get(projectId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(rowOpt)) boundRows.push(rowOpt.value);
            }
            if (boundRows.length === 0) return {};
            const icons = boundRows
              .map((row) => sanitizeProjectIconForSync(row.projectIcon))
              .filter((icon): icon is ProjectIconOverride => icon !== undefined && icon !== null);
            const firstIcon = icons[0];
            const uniformIcon =
              firstIcon !== undefined &&
              icons.length === boundRows.length &&
              icons.every((icon) => canonicalizeJson(icon) === canonicalizeJson(firstIcon))
                ? firstIcon
                : undefined;
            const folderLists = boundRows.map((row) =>
              sanitizeTrackedFoldersForSync(row.trackedFolders, row.workspaceRoot),
            );
            const firstFolders = folderLists[0] ?? [];
            const uniformFolders =
              firstFolders.length > 0 &&
              folderLists.every((list) => canonicalizeJson(list) === canonicalizeJson(firstFolders))
                ? firstFolders
                : undefined;
            return {
              ...(uniformIcon !== undefined ? { projectIcon: uniformIcon } : {}),
              ...(uniformFolders !== undefined ? { trackedFolders: uniformFolders } : {}),
            };
          }),
          clearHashesAndReprojectFirst: Effect.fn("ProfileSync.clearHashesAndReprojectFirst")(
            function* () {
              if (input.projectFirst !== false) {
                yield* clearRepoAppliedProjectionHashes(input.repoScopeKey);
                yield* runProjection(ctx).pipe(Effect.asVoid);
              }
            },
          ),
        });
        settingsAuthored = settingsRes.authored;
        yield* isBackfillCursorDone(repoSettingsCursor);
      }
    } else if (input.projectFirst !== false) {
      yield* clearRepoAppliedProjectionHashes(input.repoScopeKey);
      yield* runProjection(ctx).pipe(Effect.asVoid);
    }

    if (Option.isSome(memoryStoreOpt)) {
      const repoMemoryScope = MemoryStore.repoScope(input.repoScopeKey);
      const repoMemCursor = backfillCursorKey("memory", ctx.profile.profileId, repoMemoryScope);
      if (yield* isBackfillCursorDone(repoMemCursor, input.force)) {
        memoryResult = {
          scope: repoMemoryScope,
          skippedCompleted: true,
          authored: 0,
          present: 0,
          tombstoned: 0,
          held: 0,
          clashes: 0,
          failed: 0,
        };
      } else {
        const localScopes: Array<MemoryScopeId> = [];
        for (const project of input.boundProjects) {
          localScopes.push(...(yield* localScopesForWorkspace(project.workspaceRoot)));
        }
        memoryResult = yield* backfillMemoryScope({
          profileId: ctx.profile.profileId,
          scope: repoMemoryScope,
          scopeLabel: input.repoScopeKey,
          localScopesToRekey: localScopes,
          ...(input.chunkSize !== undefined || options.backfillChunkSize !== undefined
            ? { chunkSize: input.chunkSize ?? options.backfillChunkSize }
            : {}),
          ...(input.force !== undefined ? { force: input.force } : {}),
          ledger,
          signPrivDer: ctx.keys.signPrivDer,
          memoryStore: memoryStoreOpt.value,
          ...(input.exportSyncableNotes !== undefined
            ? { exportSyncableNotes: input.exportSyncableNotes }
            : {}),
          publishSemaphore,
          onDisplacedConsolidationTask: Effect.fn("ProfileSync.onDisplacedConsolidationTask")(
            function* (taskId) {
              if (Option.isSome(scheduledTasksOpt)) {
                yield* scheduledTasksOpt.value.delete({ id: taskId }).pipe(Effect.ignore);
              }
              yield* publishSemaphore
                .withPermits(1)(
                  Effect.gen(function* () {
                    const key = `${ctx.profile.memberId}/${taskId}`;
                    const existing = yield* ledger.getEntry("schedule", key);
                    if (existing === null || existing.deleted > 0) return;
                    const wallNowMs = yield* Clock.currentTimeMillis;
                    yield* ledger.authorBatch({
                      items: [{ ns: "schedule", key, value: null, deleted: 1 }],
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    });
                    yield* countAuthoredItems([{ ns: "schedule" }]);
                  }),
                )
                .pipe(Effect.ignore);
            },
          ),
        });
        yield* isBackfillCursorDone(repoMemCursor);
      }
    }

    if (
      Option.isSome(agentInstructionsOpt) &&
      input.explicitJoinOrBind &&
      boundProjectIds.length > 0
    ) {
      const repoInstrCursor = backfillCursorKey(
        "instructions",
        ctx.profile.profileId,
        `repo:${input.repoScopeKey}`,
      );
      if (!(yield* isBackfillCursorDone(repoInstrCursor, input.force))) {
        const instrRes = yield* backfillRepoInstructions({
          profileId: ctx.profile.profileId,
          repoScopeKey: input.repoScopeKey,
          boundProjectIds,
          explicitJoinOrBind: input.explicitJoinOrBind,
          ...(input.force !== undefined ? { force: input.force } : {}),
          ledger,
          signPrivDer: ctx.keys.signPrivDer,
          publishSemaphore,
          readProjectInstruction: (projectId) =>
            agentInstructionsOpt.value.get(AgentInstructions.projectScopeKey(projectId)).pipe(
              Effect.map((opt) => (Option.isSome(opt) ? opt.value.text : "")),
              Effect.orElseSucceed(() => ""),
            ),
          clearProjectInstruction: (projectId) =>
            Option.isSome(instructionsOpt)
              ? instructionsOpt.value
                  .write({ scope: { type: "project", projectId }, text: "" })
                  .pipe(Effect.asVoid, Effect.ignore)
              : agentInstructionsOpt.value
                  .deleteScope(AgentInstructions.projectScopeKey(projectId))
                  .pipe(Effect.ignore),
          readRepoInstruction: (key) =>
            agentInstructionsOpt.value.get(AgentInstructions.repoInstructionsScopeKey(key)).pipe(
              Effect.map((opt) => (Option.isSome(opt) ? opt.value.text : "")),
              Effect.orElseSucceed(() => ""),
            ),
          applyRepoInstruction: (key, text) =>
            Option.isSome(instructionsOpt)
              ? instructionsOpt.value
                  .applySyncedInstruction({ scope: "repo", repoScopeKey: key, text })
                  .pipe(
                    Effect.asVoid,
                    Effect.mapError(mapCauseToProfileSyncError("applyRepoInstruction")),
                  )
              : Clock.currentTimeMillis.pipe(
                  Effect.flatMap((ms) =>
                    agentInstructionsOpt.value
                      .set({
                        key: AgentInstructions.repoInstructionsScopeKey(key),
                        text,
                        updatedAt: isoFromMs(ms),
                      })
                      .pipe(
                        Effect.asVoid,
                        Effect.mapError(mapCauseToProfileSyncError("applyRepoInstruction")),
                      ),
                  ),
                ),
        });
        instructionsMoved = instrRes.movedProjects;
        yield* isBackfillCursorDone(repoInstrCursor);
      }
    }

    return { memoryResult, instructionsMoved, settingsAuthored };
  });

  const runBackfillForProfile = Effect.fn("ProfileSync.runBackfillForProfile")(function* (
    ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>,
    opts?: {
      readonly force?: boolean;
      readonly explicitJoinOrBind?: boolean;
      readonly promoteLocalRepoSettings?: boolean;
      readonly allowModelPrefsBackfill?: boolean;
      readonly chunkSize?: number;
    },
  ) {
    if (isSyncDisabledByPolicy()) {
      return {
        memory: [] as ReadonlyArray<BackfillMemoryScopeResult>,
        instructionsMoved: 0,
        settingsAuthored: 0,
      };
    }

    const memoryResults: Array<BackfillMemoryScopeResult> = [];
    let instructionsMoved = 0;
    let settingsAuthored = 0;
    let cachedExportedNotes: ReadonlyArray<MemoryStore.ExportedSyncableMemoryNote> | null = null;
    const exportSyncableNotesOnce = Effect.fn("ProfileSync.exportSyncableNotesOnce")(function* () {
      if (cachedExportedNotes !== null) return cachedExportedNotes;
      if (Option.isNone(memoryStoreOpt)) {
        return [] as ReadonlyArray<MemoryStore.ExportedSyncableMemoryNote>;
      }
      const exported = yield* memoryStoreOpt.value
        .exportSyncableNotes()
        .pipe(Effect.mapError(mapCauseToProfileSyncError("exportSyncableNotes")));
      cachedExportedNotes = exported;
      return exported;
    });

    // 1. Backfill global memory notes (absent-only, re-screened).
    if (Option.isSome(memoryStoreOpt)) {
      const globalMemCursor = backfillCursorKey(
        "memory",
        ctx.profile.profileId,
        MemoryStore.GLOBAL_SCOPE,
      );
      if (yield* isBackfillCursorDone(globalMemCursor, opts?.force)) {
        memoryResults.push({
          scope: MemoryStore.GLOBAL_SCOPE,
          skippedCompleted: true,
          authored: 0,
          present: 0,
          tombstoned: 0,
          held: 0,
          clashes: 0,
          failed: 0,
        });
      } else {
        const globalRes = yield* backfillMemoryScope({
          profileId: ctx.profile.profileId,
          scope: MemoryStore.GLOBAL_SCOPE,
          ...(opts?.chunkSize !== undefined || options.backfillChunkSize !== undefined
            ? { chunkSize: opts?.chunkSize ?? options.backfillChunkSize }
            : {}),
          ...(opts?.force !== undefined ? { force: opts.force } : {}),
          ledger,
          signPrivDer: ctx.keys.signPrivDer,
          memoryStore: memoryStoreOpt.value,
          exportSyncableNotes: exportSyncableNotesOnce,
          publishSemaphore,
        });
        memoryResults.push(globalRes);
        yield* isBackfillCursorDone(globalMemCursor);
      }
    }

    // 2. Backfill pre-existing shared environment instructions if absent in ledger.
    if (Option.isSome(agentInstructionsOpt)) {
      const sharedCursor = backfillCursorKey("instructions", ctx.profile.profileId, "shared");
      if (!(yield* isBackfillCursorDone(sharedCursor, opts?.force))) {
        const storedSharedRes = yield* Effect.result(agentInstructionsOpt.value.get("shared"));
        if (storedSharedRes._tag === "Success") {
          const storedShared = storedSharedRes.success;
          let skipCursorForTombstone = false;
          if (Option.isSome(storedShared) && storedShared.value.text.trim().length > 0) {
            const screenedShared = screenBackfillInstruction(storedShared.value.text);
            if (!screenedShared.ok) {
              if (screenedShared.reason === "secret_detected") {
                const nowMs = yield* Clock.currentTimeMillis;
                yield* ledger
                  .upsertAttention({
                    id: "instructions_secret_held:shared",
                    ns: "instructions",
                    key: "shared",
                    kind: "instructions_updated",
                    detailJson: encodeUnknownJsonSync({
                      title: "Shared instructions held",
                      detail: `Skipped syncing shared instructions because they appear to contain ${screenedShared.secretKind ?? "a secret"}. Remove the secret to sync.`,
                      reason: "secret_detected",
                    }),
                    createdAt: isoFromMs(nowMs),
                  })
                  .pipe(Effect.ignore);
                yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
                  ns: "instructions",
                  outcome: "held",
                });
              }
            } else {
              yield* ledger.deleteAttention("instructions_secret_held:shared").pipe(Effect.ignore);
              const sharedOutcome = yield* publishSemaphore.withPermits(1)(
                Effect.gen(function* () {
                  const existing = yield* ledger
                    .getEntry("instructions", "shared")
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillSharedInstruction")));
                  if (existing !== null) {
                    return existing.deleted > 0 ? ("tombstoned" as const) : ("present" as const);
                  }
                  const wallNowMs = yield* Clock.currentTimeMillis;
                  yield* ledger
                    .authorBatch({
                      items: [
                        {
                          ns: "instructions",
                          key: "shared",
                          value: encodeEntryJsonPayload({ text: screenedShared.text }),
                        },
                      ],
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("authorSharedInstruction")));
                  return "authored" as const;
                }),
              );
              if (sharedOutcome === "tombstoned") {
                skipCursorForTombstone = true;
              }
            }
          }
          if (!skipCursorForTombstone) {
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(sharedCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") {
              completedBackfillCursors.add(sharedCursor);
            }
          }
        }
      }

      // 2a. Backfill this machine's local environment instructions into single-writer `instructions/machine/<memberId>`.
      const machineInstrCursor = backfillCursorKey(
        "instructions",
        ctx.profile.profileId,
        `machine:${ctx.profile.memberId}`,
      );
      if (!(yield* isBackfillCursorDone(machineInstrCursor, opts?.force))) {
        const storedEnvRes = yield* Effect.result(agentInstructionsOpt.value.get("environment"));
        if (storedEnvRes._tag === "Success") {
          const envText = Option.isSome(storedEnvRes.success)
            ? storedEnvRes.success.value.text
            : "";
          const machinePubRes = yield* Effect.result(
            publishLocalMachineInstruction({ text: envText }),
          );
          if (machinePubRes._tag === "Success") {
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(machineInstrCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") {
              completedBackfillCursors.add(machineInstrCursor);
            }
          }
        }
      }
    }

    // 2b. One-time converge-then-union backfill for model favorites & provider model preferences
    // (absent-only upserts, never tombstones, runs after reconcile has pulled & projected fleet state).
    if (hooks.getServerSettings !== undefined && (opts?.allowModelPrefsBackfill ?? true)) {
      const modelPrefsCursor = backfillCursorKey("model-prefs", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(modelPrefsCursor, opts?.force))) {
        const currentSettings = yield* hooks.getServerSettings();
        const authoredCount = yield* publishLocalSettingsItems(ctx, {
          userSettings: currentSettings,
          explicitlyChangedKeys: MODEL_PREFS_BACKFILL_KEYS,
          absentOnly: true,
        });
        settingsAuthored += authoredCount;
        if (authoredCount > 0) {
          yield* FeatureMetrics.count(
            FeatureMetrics.profileSyncBackfill,
            { ns: "settings", outcome: "written" },
            authoredCount,
          );
        }
        const doneAtMs = yield* Clock.currentTimeMillis;
        const cursorRes = yield* Effect.result(
          ledger.setCursor(modelPrefsCursor, Math.max(1, doneAtMs)),
        );
        if (cursorRes._tag === "Success") {
          completedBackfillCursors.add(modelPrefsCursor);
        }
      }
    }

    // 2c-2f. One-time converge-then-union absent-only backfill for pre-existing local skills,
    // custom themes, keybinding deltas, and owned scheduled tasks (never overwrites or tombstones).
    const allowConvergedResourceBackfill = opts?.allowModelPrefsBackfill ?? true;

    // 2c. Skills (absent-only, self-approved for locally authored entries).
    if (Option.isSome(skillStoreOpt) && allowConvergedResourceBackfill) {
      const skillCursor = backfillCursorKey("skill", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(skillCursor, opts?.force))) {
        const exportedSkillsRes = yield* Effect.result(skillStoreOpt.value.exportSyncableSkills());
        if (exportedSkillsRes._tag === "Failure") {
          yield* Effect.logWarning("Failed to export local skills during profile backfill", {
            error: exportedSkillsRes.failure,
          });
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "skill",
            outcome: "failed",
          });
        } else {
          const backfillRes = yield* Effect.result(
            publishSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const wallNowMs = yield* Clock.currentTimeMillis;
                const nowIso = isoFromMs(wallNowMs);
                const batch: Array<AuthorBatchItem> = [];
                const payloadBySlug = new Map<
                  string,
                  { readonly payload: SyncedSkillPayload; readonly encoded: Uint8Array }
                >();
                const healApprovals: Array<{
                  readonly entry: SignedLedgerEntry;
                  readonly execHash: string;
                  readonly encoded: Uint8Array;
                }> = [];

                for (const skill of exportedSkillsRes.success) {
                  const payload: SyncedSkillPayload = {
                    slug: skill.slug,
                    manifest: skill.manifest,
                    contentHash: skill.contentHash,
                    ...(skill.description !== undefined ? { description: skill.description } : {}),
                  };
                  const encoded = encodeEntryJsonPayload(payload);
                  const existing = yield* ledger
                    .getEntry("skill", skill.slug)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillSkillCheck")));
                  if (existing !== null) {
                    // Heal interrupted backfill retries where authoring committed before putApproval.
                    if (
                      existing.deleted === 0 &&
                      existing.originMemberId === ctx.profile.memberId
                    ) {
                      const existingPayload = decodeEntryJsonPayload(existing.value);
                      if (canonicalizeJson(existingPayload) === canonicalizeJson(payload)) {
                        const existingExecHash = computeExecHash(
                          "skill",
                          skill.slug,
                          existingPayload,
                          existing.blobHashes,
                        );
                        const existingApproval = yield* ledger
                          .getApproval("skill", skill.slug)
                          .pipe(
                            Effect.mapError(
                              mapCauseToProfileSyncError("backfillSkillApprovalCheck"),
                            ),
                          );
                        if (
                          existingApproval === null ||
                          existingApproval.execHash !== existingExecHash
                        ) {
                          healApprovals.push({
                            entry: existing,
                            execHash: existingExecHash,
                            encoded,
                          });
                        }
                      }
                    }
                    continue;
                  }

                  const bytesByPath = new Map(skill.files.map((file) => [file.path, file.bytes]));
                  const uniqueBlobHashes = new Set<string>();
                  for (const entry of skill.manifest) {
                    if (uniqueBlobHashes.has(entry.sha256)) continue;
                    const bytes = bytesByPath.get(entry.path);
                    if (bytes !== undefined) {
                      const stored = yield* ledger
                        .putBlob(bytes, wallNowMs)
                        .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillSkillBlob")));
                      uniqueBlobHashes.add(stored.hash);
                    } else {
                      uniqueBlobHashes.add(entry.sha256);
                    }
                  }
                  const blobHashes = Array.from(uniqueBlobHashes);
                  batch.push({
                    ns: "skill",
                    key: skill.slug,
                    value: encoded,
                    blobHashes,
                    absentOnly: true,
                  });
                  payloadBySlug.set(skill.slug, { payload, encoded });
                }

                let insertedCount = 0;
                const insertedSteps: Array<{
                  readonly entry: SignedLedgerEntry;
                  readonly payload: SyncedSkillPayload;
                  readonly encoded: Uint8Array;
                }> = [];
                if (batch.length > 0) {
                  const steps = yield* ledger
                    .authorBatchDetailed({
                      items: batch,
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillSkills")));
                  const insertedBatch: Array<AuthorBatchItem> = [];
                  for (let idx = 0; idx < steps.length; idx += 1) {
                    const step = steps[idx]!;
                    if (step.mutated) {
                      insertedBatch.push(batch[idx]!);
                      const meta = payloadBySlug.get(step.entry.key);
                      if (meta !== undefined) {
                        insertedSteps.push({
                          entry: step.entry,
                          payload: meta.payload,
                          encoded: meta.encoded,
                        });
                      }
                    }
                  }
                  insertedCount = insertedBatch.length;
                  if (insertedBatch.length > 0) {
                    yield* countAuthoredItems(insertedBatch);
                  }
                }
                for (const inserted of insertedSteps) {
                  const execHash = computeExecHash(
                    "skill",
                    inserted.entry.key,
                    inserted.payload,
                    inserted.entry.blobHashes,
                  );
                  yield* ledger
                    .putApproval({
                      ns: "skill",
                      key: inserted.entry.key,
                      execHash,
                      snapshot: inserted.encoded,
                      approvedAt: nowIso,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("selfApproveBackfillSkill")));
                  yield* ledger
                    .setAppliedProjectionHash({
                      ns: "skill",
                      key: inserted.entry.key,
                      entryId: inserted.entry.entryId,
                      contentHash: `exec:${execHash}:${inserted.entry.contentHash}`,
                    })
                    .pipe(Effect.ignore);
                }
                for (const healed of healApprovals) {
                  yield* ledger
                    .putApproval({
                      ns: "skill",
                      key: healed.entry.key,
                      execHash: healed.execHash,
                      snapshot: healed.encoded,
                      approvedAt: nowIso,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("healBackfillSkillApproval")));
                  yield* ledger
                    .setAppliedProjectionHash({
                      ns: "skill",
                      key: healed.entry.key,
                      entryId: healed.entry.entryId,
                      contentHash: `exec:${healed.execHash}:${healed.entry.contentHash}`,
                    })
                    .pipe(Effect.ignore);
                }
                return insertedCount;
              }),
            ),
          );
          if (backfillRes._tag === "Success") {
            if (backfillRes.success > 0) {
              yield* FeatureMetrics.count(
                FeatureMetrics.profileSyncBackfill,
                { ns: "skill", outcome: "written" },
                backfillRes.success,
              );
            }
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(skillCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") {
              completedBackfillCursors.add(skillCursor);
            }
          } else {
            yield* Effect.logWarning("Failed to backfill local skills", {
              error: backfillRes.failure,
            });
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
              ns: "skill",
              outcome: "failed",
            });
          }
        }
      }
    }

    // 2d. Custom themes + theme-css (absent-only, self-approved for locally authored CSS).
    if (Option.isSome(themeServiceOpt) && allowConvergedResourceBackfill) {
      const themeCursor = backfillCursorKey("theme", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(themeCursor, opts?.force))) {
        const backfillRes = yield* Effect.result(
          publishSemaphore.withPermits(1)(
            Effect.gen(function* () {
              const exportedThemes = yield* themeServiceOpt.value
                .exportSyncableThemes()
                .pipe(Effect.mapError(mapCauseToProfileSyncError("exportSyncableThemes")));
              const wallNowMs = yield* Clock.currentTimeMillis;
              const nowIso = isoFromMs(wallNowMs);
              const themeBatch: Array<AuthorBatchItem> = [];
              const eligibleCssThemeIds = new Set<string>();
              const pendingCssByThemeId = new Map<
                string,
                {
                  readonly item: AuthorBatchItem;
                  readonly execHash: string;
                  readonly encoded: Uint8Array;
                }
              >();
              const healCssApprovals: Array<{
                readonly themeId: string;
                readonly execHash: string;
                readonly encoded: Uint8Array;
              }> = [];

              for (const item of exportedThemes) {
                const existingTheme = yield* ledger
                  .getEntry("theme", item.themeId)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillThemeCheck")));
                if (existingTheme === null) {
                  const blobHashes: Array<string> = [];
                  let bgRef: {
                    readonly extension: EnvironmentTheme.SyncedThemeBackground["extension"];
                    readonly sha256: string;
                  } | null = null;
                  if (item.background !== undefined) {
                    const stored = yield* ledger
                      .putBlob(item.background.bytes, wallNowMs)
                      .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillThemeBgBlob")));
                    blobHashes.push(stored.hash);
                    bgRef = { extension: item.background.extension, sha256: stored.hash };
                  }
                  themeBatch.push({
                    ns: "theme",
                    key: item.themeId,
                    value: encodeEntryJsonPayload({
                      theme: item.theme,
                      ...(item.background !== undefined ? { background: bgRef } : {}),
                    }),
                    blobHashes,
                    absentOnly: true,
                  });
                } else if (
                  existingTheme.deleted === 0 &&
                  existingTheme.originMemberId === ctx.profile.memberId
                ) {
                  // Retry durability: allow missing CSS or approval heal for our own live theme.
                  eligibleCssThemeIds.add(item.themeId);
                } else {
                  continue;
                }

                if (item.css !== undefined && item.css.length > 0) {
                  const cssPayload = { css: item.css };
                  const encodedCss = encodeEntryJsonPayload(cssPayload);
                  const cssExecHash = computeExecHash("theme-css", item.themeId, cssPayload, []);
                  const existingCss = yield* ledger
                    .getEntry("theme-css", item.themeId)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillThemeCssCheck")));
                  if (existingCss === null) {
                    pendingCssByThemeId.set(item.themeId, {
                      item: {
                        ns: "theme-css",
                        key: item.themeId,
                        value: encodedCss,
                        absentOnly: true,
                      },
                      execHash: cssExecHash,
                      encoded: encodedCss,
                    });
                  } else if (
                    existingCss.deleted === 0 &&
                    existingCss.originMemberId === ctx.profile.memberId &&
                    canonicalizeJson(decodeEntryJsonPayload(existingCss.value)) ===
                      canonicalizeJson(cssPayload)
                  ) {
                    const existingApproval = yield* ledger
                      .getApproval("theme-css", item.themeId)
                      .pipe(
                        Effect.mapError(
                          mapCauseToProfileSyncError("backfillThemeCssApprovalCheck"),
                        ),
                      );
                    if (existingApproval === null || existingApproval.execHash !== cssExecHash) {
                      healCssApprovals.push({
                        themeId: item.themeId,
                        execHash: cssExecHash,
                        encoded: encodedCss,
                      });
                    }
                  }
                }
              }

              let insertedCount = 0;
              if (themeBatch.length > 0) {
                const themeSteps = yield* ledger
                  .authorBatchDetailed({
                    items: themeBatch,
                    wallNowMs,
                    signPrivDer: ctx.keys.signPrivDer,
                  })
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillThemes")));
                const insertedThemes: Array<AuthorBatchItem> = [];
                for (let idx = 0; idx < themeSteps.length; idx += 1) {
                  const step = themeSteps[idx]!;
                  if (step.mutated) {
                    insertedThemes.push(themeBatch[idx]!);
                    eligibleCssThemeIds.add(step.entry.key);
                  }
                }
                insertedCount += insertedThemes.length;
                if (insertedThemes.length > 0) {
                  yield* countAuthoredItems(insertedThemes);
                }
              }

              const cssBatch: Array<AuthorBatchItem> = [];
              const cssApprovals: Array<{
                readonly themeId: string;
                readonly execHash: string;
                readonly encoded: Uint8Array;
              }> = [];
              for (const [themeId, candidate] of pendingCssByThemeId) {
                if (!eligibleCssThemeIds.has(themeId)) continue;
                cssBatch.push(candidate.item);
                cssApprovals.push({
                  themeId,
                  execHash: candidate.execHash,
                  encoded: candidate.encoded,
                });
              }
              const insertedCssIds = new Set<string>();
              if (cssBatch.length > 0) {
                const cssSteps = yield* ledger
                  .authorBatchDetailed({
                    items: cssBatch,
                    wallNowMs,
                    signPrivDer: ctx.keys.signPrivDer,
                  })
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillThemeCss")));
                const insertedCss: Array<AuthorBatchItem> = [];
                for (let idx = 0; idx < cssSteps.length; idx += 1) {
                  const step = cssSteps[idx]!;
                  if (step.mutated) {
                    insertedCss.push(cssBatch[idx]!);
                    insertedCssIds.add(step.entry.key);
                  }
                }
                insertedCount += insertedCss.length;
                if (insertedCss.length > 0) {
                  yield* countAuthoredItems(insertedCss);
                }
              }
              for (const approved of cssApprovals) {
                if (!insertedCssIds.has(approved.themeId)) continue;
                yield* ledger
                  .putApproval({
                    ns: "theme-css",
                    key: approved.themeId,
                    execHash: approved.execHash,
                    snapshot: approved.encoded,
                    approvedAt: nowIso,
                  })
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("selfApproveBackfillThemeCss")));
              }
              for (const healed of healCssApprovals) {
                yield* ledger
                  .putApproval({
                    ns: "theme-css",
                    key: healed.themeId,
                    execHash: healed.execHash,
                    snapshot: healed.encoded,
                    approvedAt: nowIso,
                  })
                  .pipe(
                    Effect.mapError(mapCauseToProfileSyncError("healBackfillThemeCssApproval")),
                  );
              }
              return insertedCount;
            }),
          ),
        );
        if (backfillRes._tag === "Success") {
          if (backfillRes.success > 0) {
            yield* FeatureMetrics.count(
              FeatureMetrics.profileSyncBackfill,
              { ns: "theme", outcome: "written" },
              backfillRes.success,
            );
          }
          const doneAtMs = yield* Clock.currentTimeMillis;
          const cursorRes = yield* Effect.result(
            ledger.setCursor(themeCursor, Math.max(1, doneAtMs)),
          );
          if (cursorRes._tag === "Success") {
            completedBackfillCursors.add(themeCursor);
          }
        } else {
          yield* Effect.logWarning("Failed to backfill local themes", {
            error: backfillRes.failure,
          });
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "theme",
            outcome: "failed",
          });
        }
      }
    }

    // 2e. User keybinding deltas (absent-only, bucketed by local platform).
    if (Option.isSome(keybindingsOpt) && allowConvergedResourceBackfill) {
      const hostPlatform = yield* HostProcess.Platform;
      const bucket: Keybindings.KeybindingSyncPlatform =
        hostPlatform === "darwin" ? "mac" : "other";
      const keybindingCursor = backfillCursorKey("keybinding", ctx.profile.profileId, bucket);
      if (!(yield* isBackfillCursorDone(keybindingCursor, opts?.force))) {
        const exportedDeltasRes = yield* Effect.result(
          keybindingsOpt.value.exportUserKeybindingDeltas(hostPlatform),
        );
        if (exportedDeltasRes._tag === "Failure") {
          yield* Effect.logWarning("Failed to export local keybindings during profile backfill", {
            error: exportedDeltasRes.failure,
          });
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "shortcuts",
            outcome: "failed",
          });
        } else {
          const backfillRes = yield* Effect.result(
            publishSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const wallNowMs = yield* Clock.currentTimeMillis;
                const batch: Array<AuthorBatchItem> = [];
                for (const delta of exportedDeltasRes.success) {
                  const key = `${bucket}/${delta.ruleKey}`;
                  const existing = yield* ledger
                    .getEntry("keybinding", key)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillKeybindingCheck")));
                  if (existing !== null) continue;
                  batch.push({
                    ns: "keybinding",
                    key,
                    value: encodeEntryJsonPayload(delta.rule),
                    deleted: 0,
                    absentOnly: true,
                  });
                }
                let insertedCount = 0;
                if (batch.length > 0) {
                  const steps = yield* ledger
                    .authorBatchDetailed({
                      items: batch,
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillKeybindings")));
                  const insertedBatch = batch.filter((_, idx) => steps[idx]?.mutated === true);
                  insertedCount = insertedBatch.length;
                  if (insertedBatch.length > 0) {
                    yield* countAuthoredItems(insertedBatch);
                  }
                }
                return insertedCount;
              }),
            ),
          );
          if (backfillRes._tag === "Success") {
            if (backfillRes.success > 0) {
              yield* FeatureMetrics.count(
                FeatureMetrics.profileSyncBackfill,
                { ns: "shortcuts", outcome: "written" },
                backfillRes.success,
              );
            }
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(keybindingCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") {
              completedBackfillCursors.add(keybindingCursor);
            }
          } else {
            yield* Effect.logWarning("Failed to backfill local keybindings", {
              error: backfillRes.failure,
            });
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
              ns: "shortcuts",
              outcome: "failed",
            });
          }
        }
      }
    }

    // 2g. Installed plugins (absent-only, self-approved for locally authored entries).
    if (Option.isSome(pluginServiceOpt) && allowConvergedResourceBackfill) {
      const pluginCursor = backfillCursorKey("plugin", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(pluginCursor, opts?.force))) {
        const pluginListRes = yield* Effect.result(pluginServiceOpt.value.list);
        if (pluginListRes._tag === "Failure") {
          yield* Effect.logWarning("Failed to list local plugins during profile backfill", {
            error: pluginListRes.failure,
          });
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "plugin",
            outcome: "failed",
          });
        } else {
          const maxBundleBytes = managedSyncMaxPluginBundleBytes(
            policySummary,
            PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
          );
          const exportedPlugins: Array<{
            readonly id: PluginId;
            readonly payload: SyncedPluginPayload;
            readonly blobs: ReadonlyMap<string, Uint8Array>;
          }> = [];
          let pluginExportHadReadFailure = false;
          for (const item of pluginListRes.success.plugins) {
            const exportedRes = yield* Effect.result(
              pluginServiceOpt.value.exportSyncablePlugin(item.id, { maxBundleBytes }),
            );
            if (exportedRes._tag === "Failure") {
              pluginExportHadReadFailure = true;
              continue;
            }
            if (exportedRes.success.status !== "ok") continue;
            const exp = exportedRes.success;
            // Skip incomplete oversized git exports (`files: []` with non-zero tree bytes).
            if (exp.totalBytes > 0 && exp.files.length === 0) continue;
            const blobs = new Map<string, Uint8Array>();
            for (const file of exp.files) {
              blobs.set(file.sha256, file.bytes);
            }
            exportedPlugins.push({
              id: exp.id,
              payload: {
                id: exp.id,
                kind: exp.kind,
                contentHash: exp.contentHash,
                ...(exp.git !== undefined ? { git: exp.git } : {}),
                manifest: exp.files.map((file) => ({
                  path: file.path,
                  executable: file.executable,
                  sha256: file.sha256,
                  size: file.size,
                })),
                shareableConfig: exp.shareableConfig,
              },
              blobs,
            });
          }
          const backfillRes = yield* Effect.result(
            publishSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const wallNowMs = yield* Clock.currentTimeMillis;
                const nowIso = isoFromMs(wallNowMs);
                const batch: Array<AuthorBatchItem> = [];
                const payloadById = new Map<
                  string,
                  { readonly payload: SyncedPluginPayload; readonly encoded: Uint8Array }
                >();
                const healApprovals: Array<{
                  readonly entry: SignedLedgerEntry;
                  readonly execHash: string;
                  readonly encoded: Uint8Array;
                }> = [];

                for (const plugin of exportedPlugins) {
                  const encoded = encodeEntryJsonPayload(plugin.payload);
                  const existing = yield* ledger
                    .getEntry("plugin", plugin.id)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillPluginCheck")));
                  if (existing !== null) {
                    if (
                      existing.deleted === 0 &&
                      existing.originMemberId === ctx.profile.memberId
                    ) {
                      const existingPayload = decodeEntryJsonPayload(existing.value);
                      if (canonicalizeJson(existingPayload) === canonicalizeJson(plugin.payload)) {
                        const existingExecHash = computeExecHash(
                          "plugin",
                          plugin.id,
                          existingPayload,
                          existing.blobHashes,
                        );
                        const existingApproval = yield* ledger
                          .getApproval("plugin", plugin.id)
                          .pipe(Effect.orElseSucceed(() => null));
                        if (
                          existingApproval === null ||
                          existingApproval.execHash !== existingExecHash
                        ) {
                          healApprovals.push({
                            entry: existing,
                            execHash: existingExecHash,
                            encoded,
                          });
                        }
                      }
                    }
                    continue;
                  }
                  const uniqueBlobHashes = new Set<string>();
                  for (const fileEntry of plugin.payload.manifest) {
                    if (uniqueBlobHashes.has(fileEntry.sha256)) continue;
                    const bytes = plugin.blobs.get(fileEntry.sha256);
                    if (bytes !== undefined) {
                      const stored = yield* ledger
                        .putBlob(bytes, wallNowMs)
                        .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillPluginBlob")));
                      uniqueBlobHashes.add(stored.hash);
                    } else {
                      uniqueBlobHashes.add(fileEntry.sha256);
                    }
                  }
                  const blobHashes = Array.from(uniqueBlobHashes).sort(compareLex);
                  batch.push({
                    ns: "plugin",
                    key: plugin.id,
                    value: encoded,
                    blobHashes,
                    absentOnly: true,
                  });
                  payloadById.set(plugin.id, { payload: plugin.payload, encoded });
                }

                let insertedCount = 0;
                const insertedSteps: Array<{
                  readonly entry: SignedLedgerEntry;
                  readonly payload: SyncedPluginPayload;
                  readonly encoded: Uint8Array;
                }> = [];
                if (batch.length > 0) {
                  const steps = yield* ledger
                    .authorBatchDetailed({
                      items: batch,
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillPlugins")));
                  const insertedBatch: Array<AuthorBatchItem> = [];
                  for (let idx = 0; idx < steps.length; idx += 1) {
                    const step = steps[idx]!;
                    if (step.mutated) {
                      insertedBatch.push(batch[idx]!);
                      const meta = payloadById.get(step.entry.key);
                      if (meta !== undefined) {
                        insertedSteps.push({
                          entry: step.entry,
                          payload: meta.payload,
                          encoded: meta.encoded,
                        });
                      }
                    }
                  }
                  insertedCount = insertedBatch.length;
                  if (insertedBatch.length > 0) yield* countAuthoredItems(insertedBatch);
                }
                for (const inserted of insertedSteps) {
                  const execHash = computeExecHash(
                    "plugin",
                    inserted.entry.key,
                    inserted.payload,
                    inserted.entry.blobHashes,
                  );
                  yield* ledger
                    .putApproval({
                      ns: "plugin",
                      key: inserted.entry.key,
                      execHash,
                      snapshot: inserted.encoded,
                      approvedAt: nowIso,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("selfApproveBackfillPlugin")));
                  yield* ledger
                    .setAppliedProjectionHash({
                      ns: "plugin",
                      key: inserted.entry.key,
                      entryId: inserted.entry.entryId,
                      contentHash: `exec:${execHash}:${inserted.entry.contentHash}`,
                    })
                    .pipe(Effect.ignore);
                }
                for (const healed of healApprovals) {
                  yield* ledger
                    .putApproval({
                      ns: "plugin",
                      key: healed.entry.key,
                      execHash: healed.execHash,
                      snapshot: healed.encoded,
                      approvedAt: nowIso,
                    })
                    .pipe(
                      Effect.mapError(mapCauseToProfileSyncError("healBackfillPluginApproval")),
                    );
                }
                return insertedCount;
              }),
            ),
          );
          if (backfillRes._tag === "Success") {
            if (backfillRes.success > 0) {
              yield* FeatureMetrics.count(
                FeatureMetrics.profileSyncBackfill,
                { ns: "plugin", outcome: "written" },
                backfillRes.success,
              );
            }
            if (!pluginExportHadReadFailure) {
              const doneAtMs = yield* Clock.currentTimeMillis;
              const cursorRes = yield* Effect.result(
                ledger.setCursor(pluginCursor, Math.max(1, doneAtMs)),
              );
              if (cursorRes._tag === "Success") completedBackfillCursors.add(pluginCursor);
            }
          } else {
            yield* Effect.logWarning("Failed to backfill local plugins", {
              error: backfillRes.failure,
            });
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
              ns: "plugin",
              outcome: "failed",
            });
          }
        }
      }
    }

    // 2h. Workflows (absent-only, self-approved for locally authored workflow definitions).
    if (
      Option.isSome(workflowDefsOpt) &&
      Option.isSome(serverConfigOpt) &&
      Option.isSome(fsOpt) &&
      Option.isSome(pathOpt) &&
      allowConvergedResourceBackfill
    ) {
      const workflowCursor = backfillCursorKey("workflow", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(workflowCursor, opts?.force))) {
        const defsRes = yield* Effect.result(workflowDefsOpt.value.read);
        if (defsRes._tag === "Success") {
          const workflowsDir = serverConfigOpt.value.workflowsDir;
          const exportedWorkflows: Array<{
            readonly key: string;
            readonly payload: SyncedWorkflowPayload;
          }> = [];
          let workflowExportHadReadFailure = false;
          for (const file of defsRes.success.files) {
            if (!WorkflowRuntime.isValidSyncedWorkflowFilename(file.name)) continue;
            const closureRes = yield* WorkflowRuntime.collectWorkflowImportClosure(
              workflowsDir,
              file.name,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fsOpt.value),
              Effect.provideService(Path.Path, pathOpt.value),
              Effect.result,
            );
            if (closureRes._tag !== "Success") {
              workflowExportHadReadFailure = true;
              continue;
            }
            exportedWorkflows.push({
              key: file.name,
              payload: {
                workflowKey: file.name,
                name: file.name,
                closure: closureRes.success,
              },
            });
          }
          const backfillRes = yield* Effect.result(
            publishSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const wallNowMs = yield* Clock.currentTimeMillis;
                const nowIso = isoFromMs(wallNowMs);
                const batch: Array<AuthorBatchItem> = [];
                const payloadByKey = new Map<
                  string,
                  { readonly payload: SyncedWorkflowPayload; readonly encoded: Uint8Array }
                >();
                for (const wf of exportedWorkflows) {
                  const existing = yield* ledger
                    .getEntry("workflow", wf.key)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillWorkflowCheck")));
                  if (existing !== null) continue;
                  const encoded = encodeEntryJsonPayload(wf.payload);
                  batch.push({
                    ns: "workflow",
                    key: wf.key,
                    value: encoded,
                    absentOnly: true,
                  });
                  payloadByKey.set(wf.key, { payload: wf.payload, encoded });
                }
                let insertedCount = 0;
                if (batch.length > 0) {
                  const steps = yield* ledger
                    .authorBatchDetailed({
                      items: batch,
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillWorkflows")));
                  const insertedBatch: Array<AuthorBatchItem> = [];
                  for (let idx = 0; idx < steps.length; idx += 1) {
                    const step = steps[idx]!;
                    if (!step.mutated) continue;
                    insertedBatch.push(batch[idx]!);
                    const meta = payloadByKey.get(step.entry.key);
                    if (meta !== undefined) {
                      const execHash = computeExecHash(
                        "workflow",
                        step.entry.key,
                        meta.payload,
                        [],
                      );
                      yield* ledger
                        .putApproval({
                          ns: "workflow",
                          key: step.entry.key,
                          execHash,
                          snapshot: meta.encoded,
                          approvedAt: nowIso,
                        })
                        .pipe(
                          Effect.mapError(
                            mapCauseToProfileSyncError("selfApproveBackfillWorkflow"),
                          ),
                        );
                      yield* ledger
                        .setAppliedProjectionHash({
                          ns: "workflow",
                          key: step.entry.key,
                          entryId: step.entry.entryId,
                          contentHash: `exec:${execHash}:${step.entry.contentHash}`,
                        })
                        .pipe(Effect.ignore);
                    }
                  }
                  insertedCount = insertedBatch.length;
                  if (insertedBatch.length > 0) yield* countAuthoredItems(insertedBatch);
                }
                return insertedCount;
              }),
            ),
          );
          if (backfillRes._tag === "Success") {
            if (backfillRes.success > 0) {
              yield* FeatureMetrics.count(
                FeatureMetrics.profileSyncBackfill,
                { ns: "workflow", outcome: "written" },
                backfillRes.success,
              );
            }
            if (!workflowExportHadReadFailure) {
              const doneAtMs = yield* Clock.currentTimeMillis;
              const cursorRes = yield* Effect.result(
                ledger.setCursor(workflowCursor, Math.max(1, doneAtMs)),
              );
              if (cursorRes._tag === "Success") completedBackfillCursors.add(workflowCursor);
            }
          } else {
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
              ns: "workflow",
              outcome: "failed",
            });
          }
        }
      }
    }

    // 2i. Standalone issue-tracker accounts (absent-only, self-approved for locally configured accounts).
    if (Option.isSome(secretStoreOpt) && allowConvergedResourceBackfill) {
      const trackerCursor = backfillCursorKey("issue-tracker-account", ctx.profile.profileId, "v1");
      if (!(yield* isBackfillCursorDone(trackerCursor, opts?.force))) {
        const candidates: Array<{
          readonly tracker: IssueTrackerKind;
          readonly accountId: IssueTrackerAccountId | null;
        }> = [];
        if (Option.isSome(issueTrackerRegistryOpt)) {
          for (const tracker of issueTrackerRegistryOpt.value.standaloneKinds) {
            candidates.push({ tracker, accountId: null });
          }
        }
        let trackerBackfillHadReadFailure = false;
        if (Option.isSome(issueBindingsOpt)) {
          const savedRes = yield* Effect.result(issueBindingsOpt.value.listAccounts);
          if (savedRes._tag === "Success") {
            for (const acct of savedRes.success) {
              candidates.push({ tracker: acct.tracker, accountId: acct.accountId });
            }
          } else {
            trackerBackfillHadReadFailure = true;
          }
        }
        const backfillRes = yield* Effect.result(
          publishSemaphore.withPermits(1)(
            Effect.gen(function* () {
              const wallNowMs = yield* Clock.currentTimeMillis;
              const nowIso = isoFromMs(wallNowMs);
              const batch: Array<AuthorBatchItem> = [];
              const metaByKey = new Map<
                string,
                { readonly payload: Record<string, unknown>; readonly encoded: Uint8Array }
              >();
              for (const cand of candidates) {
                const secretRes = yield* Effect.result(
                  secretStoreOpt.value.get(issueTrackerSecretName(cand.tracker, cand.accountId)),
                );
                if (secretRes._tag === "Failure") {
                  trackerBackfillHadReadFailure = true;
                  continue;
                }
                const secretBytes = secretRes.success;
                if (Option.isNone(secretBytes)) continue;
                const decoded = decodeIssueTrackerCredential(secretBytes.value);
                if (decoded.token.trim().length === 0) continue;
                const key = issueTrackerAccountKey(cand.tracker, cand.accountId);
                const existing = yield* ledger
                  .getEntry("issue-tracker-account", key)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillIssueTrackerCheck")));
                if (existing !== null) continue;
                const payload = {
                  tracker: cand.tracker,
                  accountId: cand.accountId,
                  fields: decoded.fields,
                };
                const encoded = encodeEntryJsonPayload(payload);
                batch.push({
                  ns: "issue-tracker-account",
                  key,
                  value: encoded,
                  absentOnly: true,
                });
                metaByKey.set(key, { payload, encoded });
              }
              let insertedCount = 0;
              if (batch.length > 0) {
                const steps = yield* ledger
                  .authorBatchDetailed({
                    items: batch,
                    wallNowMs,
                    signPrivDer: ctx.keys.signPrivDer,
                  })
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillIssueTrackers")));
                const insertedBatch: Array<AuthorBatchItem> = [];
                for (let idx = 0; idx < steps.length; idx += 1) {
                  const step = steps[idx]!;
                  if (!step.mutated) continue;
                  insertedBatch.push(batch[idx]!);
                  const meta = metaByKey.get(step.entry.key);
                  if (meta !== undefined) {
                    const execHash = computeExecHash(
                      "issue-tracker-account",
                      step.entry.key,
                      meta.payload,
                      [],
                    );
                    yield* ledger
                      .putApproval({
                        ns: "issue-tracker-account",
                        key: step.entry.key,
                        execHash,
                        snapshot: meta.encoded,
                        approvedAt: nowIso,
                      })
                      .pipe(
                        Effect.mapError(
                          mapCauseToProfileSyncError("selfApproveBackfillIssueTracker"),
                        ),
                      );
                    yield* ledger
                      .setAppliedProjectionHash({
                        ns: "issue-tracker-account",
                        key: step.entry.key,
                        entryId: step.entry.entryId,
                        contentHash: `exec:${execHash}:${step.entry.contentHash}`,
                      })
                      .pipe(Effect.ignore);
                  }
                }
                insertedCount = insertedBatch.length;
                if (insertedBatch.length > 0) yield* countAuthoredItems(insertedBatch);
              }
              return insertedCount;
            }),
          ),
        );
        if (backfillRes._tag === "Success") {
          if (backfillRes.success > 0) {
            yield* FeatureMetrics.count(
              FeatureMetrics.profileSyncBackfill,
              { ns: "issue_tracker", outcome: "written" },
              backfillRes.success,
            );
            yield* publishLocalCredentials(ctx).pipe(Effect.ignore);
          }
          if (!trackerBackfillHadReadFailure) {
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(trackerCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") completedBackfillCursors.add(trackerCursor);
          }
        } else {
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "issue_tracker",
            outcome: "failed",
          });
        }
      }
    }

    // 3. Backfill each actively bound repository scope before exporting schedules so displaced
    // consolidation tasks from repo memory rekeying are cleaned up first.
    if (Option.isSome(repoBindingsOpt)) {
      const bindings = yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []));
      const projects = yield* listActiveProjects();
      const projectById = new Map(projects.map((project) => [project.projectId, project] as const));
      const groupedByRepo = new Map<string, Array<ProfileSyncProjectSummary>>();

      for (const binding of bindings) {
        if (binding.boundVia === "unlinked" || binding.repoScopeKey === null) continue;
        const list = groupedByRepo.get(binding.repoScopeKey) ?? [];
        const proj = projectById.get(binding.projectId);
        if (proj !== undefined) {
          list.push(proj);
        }
        groupedByRepo.set(binding.repoScopeKey, list);
      }

      for (const [repoScopeKey, boundProjects] of Array.from(groupedByRepo.entries())) {
        const repoRes = yield* runBackfillForRepo(ctx, {
          repoScopeKey,
          boundProjects,
          explicitJoinOrBind: opts?.explicitJoinOrBind ?? false,
          ...(opts?.promoteLocalRepoSettings !== undefined
            ? { promoteLocalRepoSettings: opts.promoteLocalRepoSettings }
            : {}),
          ...(opts?.force !== undefined ? { force: opts.force } : {}),
          ...(opts?.chunkSize !== undefined ? { chunkSize: opts.chunkSize } : {}),
          projectFirst: false,
          exportSyncableNotes: exportSyncableNotesOnce,
        });
        if (repoRes.memoryResult !== null) memoryResults.push(repoRes.memoryResult);
        instructionsMoved += repoRes.instructionsMoved;
        settingsAuthored += repoRes.settingsAuthored;
      }
    }

    // 4. Owned scheduled task replicas (absent-only, member-scoped keys, after repo rekeying).
    if (
      Option.isSome(scheduledTasksOpt) &&
      scheduledTasksOpt.value.exportOwnedScheduleReplicas !== undefined &&
      allowConvergedResourceBackfill
    ) {
      const scheduleCursor = backfillCursorKey(
        "schedule",
        ctx.profile.profileId,
        ctx.profile.memberId,
      );
      if (!(yield* isBackfillCursorDone(scheduleCursor, opts?.force))) {
        const localIdentity = yield* resolveLocalIdentity();
        const memoryConfig = Option.isSome(memoryStoreOpt)
          ? yield* memoryStoreOpt.value.config.pipe(
              Effect.orElseSucceed((): MemoryStore.MemoryConfig => ({})),
            )
          : ({} as MemoryStore.MemoryConfig);
        const memoryConsolidationTaskIds = new Set<string>(
          Object.values(memoryConfig.consolidation ?? {}),
        );
        const repoBindings = Option.isSome(repoBindingsOpt)
          ? yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []))
          : [];
        const repoScopeKeyByProjectId = new Map<ProjectId, string>();
        for (const binding of repoBindings) {
          if (binding.boundVia !== "unlinked" && binding.repoScopeKey !== null) {
            repoScopeKeyByProjectId.set(binding.projectId, binding.repoScopeKey);
          }
        }
        const exportedSchedulesRes = yield* Effect.result(
          scheduledTasksOpt.value.exportOwnedScheduleReplicas({
            ownerMemberId: ctx.profile.memberId,
            ownerLabel: localIdentity.label,
            repoScopeKeyForProject: (projectId) => repoScopeKeyByProjectId.get(projectId),
            memoryConsolidationTaskIds,
          }),
        );
        if (exportedSchedulesRes._tag === "Failure") {
          yield* Effect.logWarning("Failed to export local schedules during profile backfill", {
            error: exportedSchedulesRes.failure,
          });
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
            ns: "schedule",
            outcome: "failed",
          });
        } else {
          const backfillRes = yield* Effect.result(
            publishSemaphore.withPermits(1)(
              Effect.gen(function* () {
                const wallNowMs = yield* Clock.currentTimeMillis;
                const batch: Array<AuthorBatchItem> = [];
                for (const replica of exportedSchedulesRes.success) {
                  if (replica.ownerMemberId !== ctx.profile.memberId) continue;
                  const key = `${ctx.profile.memberId}/${replica.taskId}`;
                  const existing = yield* ledger
                    .getEntry("schedule", key)
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillScheduleCheck")));
                  if (existing !== null) continue;
                  batch.push({
                    ns: "schedule",
                    key,
                    value: encodeEntryJsonPayload(replica),
                    absentOnly: true,
                  });
                }
                let insertedCount = 0;
                if (batch.length > 0) {
                  const steps = yield* ledger
                    .authorBatchDetailed({
                      items: batch,
                      wallNowMs,
                      signPrivDer: ctx.keys.signPrivDer,
                    })
                    .pipe(Effect.mapError(mapCauseToProfileSyncError("backfillSchedules")));
                  const insertedBatch = batch.filter((_, idx) => steps[idx]?.mutated === true);
                  insertedCount = insertedBatch.length;
                  if (insertedBatch.length > 0) {
                    yield* countAuthoredItems(insertedBatch);
                  }
                }
                return insertedCount;
              }),
            ),
          );
          if (backfillRes._tag === "Success") {
            if (backfillRes.success > 0) {
              yield* FeatureMetrics.count(
                FeatureMetrics.profileSyncBackfill,
                { ns: "schedule", outcome: "written" },
                backfillRes.success,
              );
            }
            const doneAtMs = yield* Clock.currentTimeMillis;
            const cursorRes = yield* Effect.result(
              ledger.setCursor(scheduleCursor, Math.max(1, doneAtMs)),
            );
            if (cursorRes._tag === "Success") {
              completedBackfillCursors.add(scheduleCursor);
            }
          } else {
            yield* Effect.logWarning("Failed to backfill local schedules", {
              error: backfillRes.failure,
            });
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncBackfill, {
              ns: "schedule",
              outcome: "failed",
            });
          }
        }
      }
    }

    return { memory: memoryResults, instructionsMoved, settingsAuthored };
  });

  const grandfatherProjectsOnCreateOrJoin = Effect.fn(
    "ProfileSync.grandfatherProjectsOnCreateOrJoin",
  )(function* (ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>) {
    const boundKeys: Array<string> = [];
    let anyBindFailed = false;
    if (Option.isSome(repoBindingsOpt)) {
      const projects = yield* listActiveProjects();
      const existingBindingsRes = yield* Effect.result(repoBindingsOpt.value.list());
      if (existingBindingsRes._tag === "Failure") {
        anyBindFailed = true;
      } else {
        const byProject = new Map(
          existingBindingsRes.success.map((b) => [b.projectId, b] as const),
        );
        for (const project of projects) {
          const existing = byProject.get(project.projectId);
          if (existing !== undefined) continue;
          const identity = yield* readRepoIdentity(project.workspaceRoot);
          const decision = decideRepoBinding({
            source: "create_or_join",
            canonicalRepoKey: canonicalRepoKeyFromIdentity(identity),
            remoteUrl: canonicalRepoRemoteUrlFromIdentity(identity),
            existingBinding: null,
          });
          if (decision.action === "bind") {
            const bindRes = yield* Effect.result(
              repoBindingsOpt.value.bind({
                projectId: project.projectId,
                repoScopeKey: decision.repoScopeKey,
                boundVia: decision.via,
                remoteUrlAtBind: decision.remoteUrlAtBind,
              }),
            );
            if (bindRes._tag === "Failure") {
              anyBindFailed = true;
              yield* Effect.logWarning("Failed to grandfather repository binding on create/join", {
                projectId: project.projectId,
                repoScopeKey: decision.repoScopeKey,
                error: bindRes.failure,
              });
              continue;
            }
            yield* clearRepoAttentionForProject(project.projectId);
            boundKeys.push(decision.repoScopeKey);
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
              via: decision.via,
              outcome: "bound",
              reason: decision.reason,
            });
          }
        }
      }
    }
    if (!anyBindFailed) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* ledger
        .setCursor(upgradeGrandfatherCursorKey(ctx.profile.profileId), Math.max(1, nowMs))
        .pipe(Effect.ignore);
    }
    return boundKeys;
  });

  const runUpgradeGrandfatherPassIfNeeded = Effect.fn(
    "ProfileSync.runUpgradeGrandfatherPassIfNeeded",
  )(function* (ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>) {
    const cursorKey = upgradeGrandfatherCursorKey(ctx.profile.profileId);
    const alreadyRan = yield* ledger.getCursor(cursorKey).pipe(Effect.orElseSucceed(() => 0));
    if (alreadyRan > 0) return [] as ReadonlyArray<string>;

    const nowMs = yield* Clock.currentTimeMillis;
    const boundKeys: Array<string> = [];
    let anyBindFailed = false;
    if (Option.isSome(repoBindingsOpt)) {
      const projects = yield* listActiveProjects();
      const existingBindingsRes = yield* Effect.result(repoBindingsOpt.value.list());
      if (existingBindingsRes._tag === "Failure") {
        anyBindFailed = true;
      } else {
        const byProject = new Map(
          existingBindingsRes.success.map((b) => [b.projectId, b] as const),
        );
        const memoryConfig = Option.isSome(memoryStoreOpt)
          ? yield* memoryStoreOpt.value.config.pipe(
              Effect.orElseSucceed((): MemoryStore.MemoryConfig => ({})),
            )
          : ({} as MemoryStore.MemoryConfig);

        for (const project of projects) {
          const existing = byProject.get(project.projectId) ?? null;
          const identity = yield* readRepoIdentity(project.workspaceRoot);
          const currentCanonicalKey = canonicalRepoKeyFromIdentity(identity);
          const realRoot = yield* realWorkspacePath(project.workspaceRoot);
          const createdMs = Option.match(DateTime.make(project.createdAt), {
            onNone: () => nowMs + 1,
            onSome: DateTime.toEpochMillis,
          });
          const decision = shouldGrandfatherOnUpgrade({
            projectCreatedAtMs: createdMs,
            upgradeRecordedAtMs: nowMs,
            currentCanonicalKey,
            workspaceRoot: NodePath.resolve(project.workspaceRoot),
            realWorkspaceRoot: realRoot,
            memoryConfigRoots: memoryConfig.roots,
            existingBinding: existing,
          });
          if (decision.grandfather) {
            const bindRes = yield* Effect.result(
              repoBindingsOpt.value.bind({
                projectId: project.projectId,
                repoScopeKey: decision.repoScopeKey,
                boundVia: "grandfathered",
                remoteUrlAtBind: canonicalRepoRemoteUrlFromIdentity(identity),
              }),
            );
            if (bindRes._tag === "Failure") {
              anyBindFailed = true;
              yield* Effect.logWarning("Failed to grandfather repository binding on upgrade", {
                projectId: project.projectId,
                repoScopeKey: decision.repoScopeKey,
                error: bindRes.failure,
              });
              continue;
            }
            yield* clearRepoAttentionForProject(project.projectId);
            boundKeys.push(decision.repoScopeKey);
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
              via: "grandfathered",
              outcome: "bound",
              reason: "upgrade_grandfathered",
            });
          } else if (existing === null && currentCanonicalKey !== null) {
            yield* upsertRepoBindPromptAttention({
              projectId: project.projectId,
              repoScopeKey: currentCanonicalKey,
              reason: decision.reason,
            });
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
              via: "none",
              outcome: "prompted",
              reason: decision.reason,
            });
          }
        }
      }
    }

    if (!anyBindFailed) {
      yield* ledger.setCursor(cursorKey, Math.max(1, nowMs)).pipe(Effect.ignore);
    }
    return boundKeys;
  });

  const bindRepoProject = Effect.fn("ProfileSync.bindRepoProject")(function* (input: {
    readonly projectId: ProjectId;
    readonly repoScopeKey?: string;
    readonly boundVia?: ActiveRepoBindingVia;
    readonly workspaceRoot?: string;
    readonly explicitJoinOrBind?: boolean;
  }) {
    if (Option.isNone(repoBindingsOpt)) {
      return yield* new ProfileSyncError({
        reason: "storage_error",
        detail: "Repository bindings storage is unavailable.",
      });
    }

    const projects = yield* listActiveProjects();
    const matchedProject = projects.find((p) => p.projectId === input.projectId);
    const workspaceRoot = input.workspaceRoot ?? matchedProject?.workspaceRoot;
    const identity = workspaceRoot !== undefined ? yield* readRepoIdentity(workspaceRoot) : null;
    const boundVia: ActiveRepoBindingVia = input.boundVia ?? "manual";

    // B5: always derive canonical key (`canonicalRepoKeyFromIdentity`) and `remoteUrlAtBind`
    // server-side, rejecting `::subpath` and `local:` keys even on manual bind.
    const keyResolution = resolveBindRepoScopeKey({
      boundVia,
      ...(input.repoScopeKey !== undefined ? { requestedRepoScopeKey: input.repoScopeKey } : {}),
      identity,
    });
    if (!keyResolution.ok) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: keyResolution.reason,
      });
    }
    const resolvedKey = keyResolution.repoScopeKey;
    const remoteUrlAtBind = canonicalRepoRemoteUrlFromIdentity(identity);

    const bound = yield* repoBindingsOpt.value
      .bind({
        projectId: input.projectId,
        repoScopeKey: resolvedKey,
        boundVia,
        remoteUrlAtBind,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("bindRepoProject")));

    yield* clearRepoAttentionForProject(input.projectId);
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
      via: boundVia,
      outcome: "bound",
      reason: boundVia,
    });

    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx !== null && bound.repoScopeKey !== null && !isSyncDisabledByPolicy()) {
      const allBindings = yield* repoBindingsOpt.value
        .listByRepoScopeKey(bound.repoScopeKey)
        .pipe(Effect.orElseSucceed(() => [bound]));
      const projectById = new Map(projects.map((p) => [p.projectId, p] as const));
      const boundProjects: Array<ProfileSyncProjectSummary> = [];
      for (const row of allBindings) {
        const proj = projectById.get(row.projectId);
        if (proj !== undefined) {
          boundProjects.push(proj);
        } else if (row.projectId === input.projectId && workspaceRoot !== undefined) {
          boundProjects.push({
            projectId: input.projectId,
            title: resolvedKey,
            workspaceRoot,
            createdAt: bound.boundAt,
          });
        }
      }
      yield* runBackfillForRepo(ctx, {
        repoScopeKey: bound.repoScopeKey,
        boundProjects,
        explicitJoinOrBind: input.explicitJoinOrBind ?? true,
        force: true,
        projectFirst: true,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to backfill newly bound repository", {
            repoScopeKey: bound.repoScopeKey,
            error,
          }),
        ),
      );
    }

    return bound;
  });

  const unlinkRepoProject = Effect.fn("ProfileSync.unlinkRepoProject")(function* (input: {
    readonly projectId: ProjectId;
  }) {
    if (Option.isNone(repoBindingsOpt)) {
      return yield* new ProfileSyncError({
        reason: "storage_error",
        detail: "Repository bindings storage is unavailable.",
      });
    }
    const unlinked = yield* repoBindingsOpt.value
      .unlink({ projectId: input.projectId })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("unlinkRepoProject")));
    yield* clearRepoAttentionForProject(input.projectId);
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
      via: "unlinked",
      outcome: "unlinked",
      reason: "unlinked",
    });
    return unlinked;
  });

  const removeProjectBinding = Effect.fn("ProfileSync.removeProjectBinding")(function* (
    projectId: ProjectId,
  ) {
    if (Option.isSome(repoBindingsOpt)) {
      yield* repoBindingsOpt.value
        .remove(projectId)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("removeProjectBinding")));
    }
    yield* clearRepoAttentionForProject(projectId);
  });

  const evaluateProjectBinding = Effect.fn("ProfileSync.evaluateProjectBinding")(function* (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly source: RepoBindingTriggerSource;
    readonly requestedCloneUrl?: string;
  }) {
    if (input.source === "workspace_root_changed") {
      // Always remove stale binding & repo attention before re-evaluating so the new folder
      // never inherits old repo scope even when sync is currently detached.
      if (Option.isSome(repoBindingsOpt)) {
        yield* repoBindingsOpt.value
          .remove(input.projectId)
          .pipe(Effect.mapError(mapCauseToProfileSyncError("removeStaleProjectBinding")));
      }
      yield* clearRepoAttentionForProject(input.projectId);
    }

    const ctx = yield* loadActiveContext();
    if (ctx === null || Option.isNone(repoBindingsOpt)) {
      return { action: "stay_local", reason: "no_remote" } satisfies RepoBindingDecision;
    }

    const existingOpt = yield* repoBindingsOpt.value
      .get(input.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none<RepoBindings.StoredRepoBinding>()));
    const existingBinding = Option.isSome(existingOpt) ? existingOpt.value : null;

    let canonicalRepoKey: string | null = null;
    let remoteUrl: string | null = null;
    if (input.source === "clone" && input.requestedCloneUrl !== undefined) {
      const identity = yield* readRepoIdentity(input.workspaceRoot);
      const resolved = resolveCloneRepoBindingIdentity({
        requestedCloneUrl: input.requestedCloneUrl,
        resolvedIdentity: identity,
      });
      canonicalRepoKey = resolved.canonicalRepoKey;
      remoteUrl = resolved.remoteUrl;
    } else {
      const identity = yield* readRepoIdentity(input.workspaceRoot);
      canonicalRepoKey = canonicalRepoKeyFromIdentity(identity);
      remoteUrl = canonicalRepoRemoteUrlFromIdentity(identity);
    }

    let proof: RepoBindingProofEvidence | null = null;
    if (
      input.source === "worktree" ||
      input.source === "user_add_folder" ||
      input.source === "workspace_root_changed"
    ) {
      const projects = yield* listActiveProjects();
      const allBindings = yield* repoBindingsOpt.value.list().pipe(Effect.orElseSucceed(() => []));
      const bindingByProject = new Map(allBindings.map((b) => [b.projectId, b] as const));
      const boundProjectRoots = new Map<string, string>();
      for (const proj of projects) {
        if (proj.projectId === input.projectId) continue;
        const b = bindingByProject.get(proj.projectId);
        if (b !== undefined && b.boundVia !== "unlinked" && b.repoScopeKey !== null) {
          const realRoot = yield* realWorkspacePath(proj.workspaceRoot);
          boundProjectRoots.set(realRoot, b.repoScopeKey);
        }
      }

      const evidenceInput: CollectRepoBindingEvidenceInput = {
        workspaceRoot: input.workspaceRoot,
        remoteUrl,
        boundProjectRoots,
      };
      if (options.collectRepoBindingEvidence !== undefined) {
        proof = yield* options.collectRepoBindingEvidence(evidenceInput);
      } else if (Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
        const baseEffect = collectRepoBindingEvidence(evidenceInput).pipe(
          Effect.provideService(FileSystem.FileSystem, fsOpt.value),
          Effect.provideService(Path.Path, pathOpt.value),
        );
        proof = Option.isSome(processRunnerOpt)
          ? yield* baseEffect.pipe(
              Effect.provideService(ProcessRunner.ProcessRunner, processRunnerOpt.value),
            )
          : yield* baseEffect;
      }
    }

    const decision = decideRepoBinding({
      source: input.source,
      canonicalRepoKey,
      remoteUrl,
      existingBinding,
      proof,
    });

    if (decision.action === "bind") {
      yield* repoBindingsOpt.value
        .bind({
          projectId: input.projectId,
          repoScopeKey: decision.repoScopeKey,
          boundVia: decision.via,
          remoteUrlAtBind: decision.remoteUrlAtBind,
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("bindEvaluatedProject")));
      yield* clearRepoAttentionForProject(input.projectId);
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
        via: decision.via,
        outcome: "bound",
        reason: decision.reason,
      });

      if (!isSyncDisabledByPolicy()) {
        const projects = yield* listActiveProjects();
        const allBindings = yield* repoBindingsOpt.value
          .listByRepoScopeKey(decision.repoScopeKey)
          .pipe(Effect.orElseSucceed(() => []));
        const projectById = new Map(projects.map((p) => [p.projectId, p] as const));
        const boundProjects: Array<ProfileSyncProjectSummary> = [];
        for (const row of allBindings) {
          const proj = projectById.get(row.projectId);
          if (proj !== undefined) {
            boundProjects.push(proj);
          } else if (row.projectId === input.projectId) {
            boundProjects.push({
              projectId: input.projectId,
              title: decision.repoScopeKey,
              workspaceRoot: input.workspaceRoot,
              createdAt: row.boundAt,
            });
          }
        }
        yield* runBackfillForRepo(ctx, {
          repoScopeKey: decision.repoScopeKey,
          boundProjects,
          explicitJoinOrBind: false,
          force: true,
          projectFirst: true,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to backfill auto-bound repository", {
              repoScopeKey: decision.repoScopeKey,
              error,
            }),
          ),
        );
      }
    } else if (decision.action === "prompt") {
      yield* upsertRepoBindPromptAttention({
        projectId: input.projectId,
        repoScopeKey: decision.repoScopeKey,
        reason: decision.reason,
      });
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
        via: "none",
        outcome: "prompted",
        reason: decision.reason,
      });
    } else {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncRepoBind, {
        via: "none",
        outcome: "skipped",
        reason: decision.reason,
      });
    }

    return decision;
  });

  const backfillNow = Effect.fn("ProfileSync.backfillNow")(function* (backfillOpts?: {
    readonly force?: boolean;
    readonly explicitJoinOrBind?: boolean;
    readonly chunkSize?: number;
  }) {
    const ctx = yield* requireActiveContext();
    const pendingJoinDecisions = yield* ledger
      .listLocalDecisions(PENDING_JOIN_BACKFILL_DECISION_KIND)
      .pipe(Effect.orElseSucceed(() => []));
    const pendingJoinRecord = pendingJoinDecisions.find(
      (record) => record.targetId === ctx.profile.profileId,
    );
    const parsedPendingJoin =
      pendingJoinRecord !== undefined
        ? Option.getOrUndefined(decodeUnknownJsonOption(pendingJoinRecord.decision))
        : undefined;
    const promoteLocalRepoSettings = !(
      isRecord(parsedPendingJoin) && parsedPendingJoin.promoteLocalRepoSettings === false
    );
    const result = yield* runBackfillForProfile(ctx, {
      ...backfillOpts,
      promoteLocalRepoSettings,
    });
    const state = yield* buildProjectionInputs(ctx);
    const attention = yield* computeAttentionList(ctx, state);
    const coverage = yield* computeCoverage(ctx, state, attention);
    yield* emitCoverageMetrics(coverage);
    return result;
  });

  const isActive: Effect.Effect<boolean> = Effect.gen(function* () {
    if (isSyncDisabledByPolicy()) return false;
    if (yield* Ref.get(detachedRef)) return false;
    const cached = yield* Ref.get(activeProfileRef);
    if (cached !== null) return cached;
    // Rely on loadActiveContext()'s clean-path Ref.set so transient errors never poison the cache.
    const res = yield* Effect.result(loadActiveContext());
    return res._tag === "Success" && res.success !== null;
  });

  const profileIdentity = Effect.fn("ProfileSync.profileIdentity")(function* () {
    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx === null) {
      return { profileId: null, memberId: null };
    }
    return {
      profileId: ctx.profile.profileId,
      memberId: ctx.profile.memberId,
    };
  });

  const status = Effect.fn("ProfileSync.status")(function* () {
    const policyDeniedReason = managedCapabilityDenial(policySummary, "profileSync");
    const ctx = yield* loadActiveContext();
    if (ctx === null) {
      return {
        enabled: false,
        ...(policyDeniedReason !== undefined ? { policyDeniedReason } : {}),
        profileId: null,
        profileName: null,
        memberId: null,
        replicaId: null,
        clockState: "ok",
        memberCount: 0,
        connectedPeerCount: 0,
        pendingApprovalCount: 0,
        attentionCount: 0,
        tombstoneCount: 0,
        blobBytes: 0,
        relay: null,
        lastReconciledAt: null,
      } satisfies ProfileSyncStatus;
    }

    const projectionState = yield* buildProjectionInputs(ctx);
    const pending = yield* computePendingApprovalsList(ctx, projectionState);
    const attention = yield* computeAttentionList(ctx, projectionState);
    const tombstoneCount = yield* ledger
      .countTombstones()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("countTombstones")));
    const blobBytes = yield* ledger
      .getTotalBlobBytes()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getTotalBlobBytes")));
    const relay = yield* getRelayStatusSummary(ctx);
    const relayUsability = yield* evaluateRelayUsability(ctx, relay);
    const coverage = yield* computeCoverage(ctx, projectionState, attention);
    const lastReconciledAt = yield* Ref.get(lastReconciledAtRef);
    const syncCredentials = yield* isCredentialSyncEnabled();
    const syncedCredentialCount = yield* countLiveSyncedCredentials();
    const machineOverrides = yield* ledger
      .listMachineOverrideKeys()
      .pipe(Effect.orElseSucceed(() => []));
    const hasRelayS3Credentials = (yield* readLocalRelayS3Creds()) !== null;

    return {
      enabled: policyDeniedReason === undefined,
      ...(policyDeniedReason !== undefined ? { policyDeniedReason } : {}),
      profileId: ctx.profile.profileId,
      profileName: ctx.profileName,
      memberId: ctx.profile.memberId,
      replicaId: ctx.profile.replicaId,
      clockState: ctx.profile.clockState,
      memberCount: ctx.roster.activeMembers.size,
      connectedPeerCount: sessionRegistry.connectedMemberIds().length,
      pendingApprovalCount: pending.length,
      attentionCount: attention.length,
      tombstoneCount,
      blobBytes,
      relay,
      lastReconciledAt,
      feedSeq: Math.max(0, ctx.profile.nextFeedSeq - 1),
      syncCredentials,
      syncedCredentialCount,
      machineOverrideCount: machineOverrides.length,
      hasRelayS3Credentials,
      coverage,
      ...(relayUsability.relayUsable !== undefined
        ? { relayUsable: relayUsability.relayUsable }
        : {}),
      ...(relayUsability.relayUnusableReason !== undefined
        ? { relayUnusableReason: relayUsability.relayUnusableReason }
        : {}),
    } satisfies ProfileSyncStatus;
  });

  const createProfile = Effect.fn("ProfileSync.createProfile")(function* (input: {
    readonly profileName: string;
    readonly alwaysOn?: boolean;
    readonly origins?: ReadonlyArray<string>;
    readonly syncCredentials?: boolean;
  }) {
    yield* assertPolicyAllows("profileSync");
    const existingCtx = yield* loadActiveContext();
    if (existingCtx !== null) {
      return yield* new ProfileSyncError({
        reason: "already_in_profile",
        detail: "This environment already belongs to a Sync Profile.",
      });
    }

    const trimmedName = input.profileName.trim();
    if (trimmedName.length === 0) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Profile name must not be empty.",
      });
    }

    const keys = yield* crypto
      .ensureMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("ensureMemberKeys")));
    const identity = yield* resolveLocalIdentity();
    const discoveredOrigins = yield* resolveAdvertisableOrigins(false);
    const initialOrigins = [...new Set([...(input.origins ?? []), ...discoveredOrigins.origins])];
    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);

    const profileId = ProfileId.make(randomId("prof", 16));
    const memberId = ProfileMemberId.make(randomId("mem", 12));
    const replicaId = ProfileReplicaId.make(randomId("rep", 12));

    const initialMemberItems: ReadonlyArray<AuthorBatchItem> = [
      {
        ns: PROFILE_NAMESPACE,
        key: PROFILE_META_KEY,
        value: encodeEntryJsonPayload({ name: trimmedName }),
      },
      {
        ns: PROFILE_NAMESPACE,
        key: PROFILE_CREDENTIAL_SYNC_KEY,
        value: encodeEntryJsonPayload({
          enabled:
            input.syncCredentials !== false &&
            managedCapabilityDenial(policySummary, "profileSyncCredentials") === undefined,
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(memberId, memberId),
        value: encodeMemberAdmitValue({
          memberId,
          environmentId: identity.environmentId,
          signPubKeyB64: keys.signPubB64,
          encPubKeyB64: keys.encPubB64,
          admittedBy: memberId,
          admittedAt: nowIso,
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberSelfKey(memberId),
        value: encodeMemberSelfValue({
          label: identity.label,
          platform: identity.platform,
          alwaysOn: input.alwaysOn ?? identity.alwaysOn ?? false,
          origins: initialOrigins,
          capabilities: [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberReplicaKey(memberId),
        value: encodeMemberReplicaValue({
          replicaId,
          succeeds: null,
          createdAt: nowIso,
        }),
      },
    ];

    yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const rawExistingProfile = yield* ledger
          .getProfile()
          .pipe(Effect.mapError(mapCauseToProfileSyncError("checkExistingProfile")));

        if (rawExistingProfile !== null) {
          yield* ledger
            .startCleanEpoch({
              newProfileId: profileId,
              newReplicaId: replicaId,
              founderMemberId: memberId,
              memberId,
              wallNowMs,
              signPrivDer: keys.signPrivDer,
              activeMemberEntries: initialMemberItems,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("reinitializeCleanProfile")));
        } else {
          yield* ledger
            .initializeProfile({
              profileId,
              founderMemberId: memberId,
              memberId,
              replicaId,
              wallNowMs,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("initializeProfile")));
          yield* ledger
            .authorBatch({
              items: initialMemberItems,
              wallNowMs,
              signPrivDer: keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("authorFounderEntries")));
        }

        yield* persistExplicitOrigins(profileId, input.origins ?? [], wallNowMs);
        yield* persistExplicitAlwaysOn(profileId, input.alwaysOn ?? null, wallNowMs);
        cachedRelay = null;
        yield* resetVolatileProfileCaches;
        yield* Ref.set(detachedRef, false);
        yield* Ref.set(profileNameRef, trimmedName);
        yield* Ref.set(firstReconcileRef, false);
        yield* Ref.set(hasProjectedOnceRef, false);
        yield* Ref.set(remoteSchedulesHydratedRef, false);
        yield* Ref.set(lastProjectedFeedSeqRef, -1);
      }),
    );

    const ctx = yield* requireActiveContext();
    yield* grandfatherProjectsOnCreateOrJoin(ctx).pipe(Effect.ignore);
    if (hooks.getServerSettings !== undefined) {
      const userSettings = yield* hooks.getServerSettings();
      yield* publishLocalSettingsItems(ctx, { userSettings, adoptFleetOnCollision: false });
      yield* publishLocalCredentials(ctx, { userSettings }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to publish initial credentials on createProfile", { error }),
        ),
      );
    }
    yield* runBackfillForProfile(ctx, { explicitJoinOrBind: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to backfill local data on createProfile", { error }),
      ),
    );
    yield* publishLocalMemberDigest(ctx).pipe(Effect.ignore);

    return yield* status();
  });

  const prepareJoin = Effect.fn("ProfileSync.prepareJoin")(function* () {
    yield* assertPolicyAllows("profileSync");
    const keys = yield* crypto
      .ensureMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("ensureMemberKeys")));
    const identity = yield* resolveLocalIdentity();

    let memberId = yield* Ref.get(pendingMemberIdRef);
    if (memberId === null) {
      const persisted = yield* readSecretString(SECRET_PENDING_MEMBER_ID);
      if (persisted !== null && persisted.trim().length > 0) {
        memberId = ProfileMemberId.make(persisted.trim());
      } else {
        memberId = ProfileMemberId.make(randomId("mem", 12));
        yield* writeSecretString(SECRET_PENDING_MEMBER_ID, memberId);
      }
      yield* Ref.set(pendingMemberIdRef, memberId);
    }

    return {
      environmentId: identity.environmentId,
      memberId,
      label: identity.label,
      platform: identity.platform,
      signPubKeyB64: keys.signPubB64,
      encPubKeyB64: keys.encPubB64,
    } satisfies ProfileJoinPrepareResult;
  });

  const admitMember = Effect.fn("ProfileSync.admitMember")(function* (
    input: ProfileJoinAdmitInput,
  ) {
    yield* assertPolicyAllows("profileSync");
    const ctx = yield* requireActiveContext();
    const { candidate } = input;

    if (
      parseRaw32PublicKey(candidate.signPubKeyB64) === null ||
      parseRaw32PublicKey(candidate.encPubKeyB64) === null
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Candidate public keys must be valid 32-byte Ed25519 / X25519 raw keys.",
      });
    }

    for (const existing of Array.from(ctx.roster.identities.values())) {
      if (ctx.roster.removedMembers.has(existing.memberId)) continue;
      if (existing.environmentId === candidate.environmentId) {
        return yield* new ProfileSyncError({
          reason: "duplicate_environment",
          detail: `Environment ${candidate.environmentId} is already an active member of this profile.`,
        });
      }
      if (existing.memberId === candidate.memberId) {
        return yield* new ProfileSyncError({
          reason: "invalid_input",
          detail: `Member ID ${candidate.memberId} is already present in this profile.`,
        });
      }
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);

    yield* ledger
      .authorEntry({
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(candidate.memberId, ctx.profile.memberId),
        value: encodeMemberAdmitValue({
          memberId: candidate.memberId,
          environmentId: candidate.environmentId,
          signPubKeyB64: candidate.signPubKeyB64,
          encPubKeyB64: candidate.encPubKeyB64,
          admittedBy: ctx.profile.memberId,
          admittedAt: nowIso,
        }),
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("admitMember")));
    invalidatePeerTrustCache();

    // Re-wrap all live E2EE credential entries so the newly admitted machine can decrypt them immediately on join.
    const postAdmitCtx = yield* loadActiveContext();
    if (postAdmitCtx !== null) {
      yield* publishLocalCredentials(postAdmitCtx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to refresh local credentials before admit bundle", { error }),
        ),
      );
      yield* rewrapAllCredentialsForCurrentRoster(postAdmitCtx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to re-wrap credentials for newly admitted member", { error }),
        ),
      );
    }

    const allEntries = yield* ledger
      .listEntries()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listEntriesForBundle")));
    const bundleEntries: Array<WireSignedEntry> = [];
    let inlineBytes = 0;

    // Always include profile/* and member/* entries first so the joiner verifies the full roster.
    for (const entry of allEntries) {
      if (entry.ns === PROFILE_NAMESPACE || entry.ns === MEMBER_NAMESPACE) {
        bundleEntries.push(entryToWire(entry));
      }
    }
    // Include compact non-blob fleet entries so first-join adopt sees fleet winners immediately.
    for (const entry of allEntries) {
      if (entry.ns === PROFILE_NAMESPACE || entry.ns === MEMBER_NAMESPACE) continue;
      const size = entry.value?.byteLength ?? 0;
      if (inlineBytes + size > MAX_JOIN_BUNDLE_INLINE_BYTES) continue;
      inlineBytes += size;
      bundleEntries.push(entryToWire(entry));
    }

    const peerOrigins = new Set<string>(input.origins ?? []);
    for (const [memberId, selfRec] of Array.from(ctx.roster.selfRecords.entries())) {
      if (!ctx.roster.activeMembers.has(memberId)) continue;
      for (const origin of selfRec.origins) {
        peerOrigins.add(origin);
      }
    }

    return {
      profileId: ctx.profile.profileId,
      profileName: ctx.profileName,
      founderMemberId: ctx.profile.founderMemberId,
      admitEntriesJson: encodeUnknownJsonSync(bundleEntries),
      peerOrigins: Array.from(peerOrigins).sort(compareLex),
    } satisfies ProfileJoinBundle;
  });

  const completeJoin = Effect.fn("ProfileSync.completeJoin")(function* (
    bundle: ProfileJoinBundle,
    opts?: {
      readonly alwaysOn?: boolean;
      readonly origins?: ReadonlyArray<string>;
      readonly keepLocalOverrides?: boolean;
      readonly trustAdmitter?: boolean;
    },
  ) {
    yield* assertPolicyAllows("profileSync");
    const existingCtx = yield* loadActiveContext();
    if (existingCtx !== null) {
      return yield* new ProfileSyncError({
        reason: "already_in_profile",
        detail: "This environment already belongs to a Sync Profile.",
      });
    }

    const parsedBundle = Option.getOrNull(decodeUnknownJsonOption(bundle.admitEntriesJson));
    if (!Array.isArray(parsedBundle)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Invalid join bundle entries JSON.",
      });
    }
    const wireEntries = yield* Effect.try({
      try: () => (parsedBundle as ReadonlyArray<WireSignedEntry>).map(wireToEntry),
      catch: (cause) =>
        new ProfileSyncError({
          reason: "invalid_input",
          detail: "Invalid join bundle entries JSON.",
          cause,
        }),
    });

    for (const entry of wireEntries) {
      if (entry.profileId !== bundle.profileId) {
        return yield* new ProfileSyncError({
          reason: "invalid_input",
          detail: "Join bundle contains entries belonging to a different profile ID.",
        });
      }
    }

    const keys = yield* crypto
      .ensureMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("ensureMemberKeys")));
    const identity = yield* resolveLocalIdentity();
    const memberWireEntries = wireEntries.filter((e) => e.ns === MEMBER_NAMESPACE);
    const bootstrapRoster = resolveRoster(memberWireEntries, bundle.founderMemberId, []);

    let ourMemberId: ProfileMemberId | null = null;
    for (const rec of Array.from(bootstrapRoster.identities.values())) {
      if (
        rec.signPubKeyB64 === keys.signPubB64 &&
        rec.encPubKeyB64 === keys.encPubB64 &&
        rec.environmentId === identity.environmentId
      ) {
        ourMemberId = rec.memberId;
        break;
      }
    }
    if (ourMemberId === null || !bootstrapRoster.activeMembers.has(ourMemberId)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Join bundle does not contain an active admission for this environment's keys.",
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);
    const replicaId = ProfileReplicaId.make(randomId("rep", 12));

    const discoveredJoinOrigins = yield* resolveAdvertisableOrigins(false);
    const joinOrigins = [...new Set([...(opts?.origins ?? []), ...discoveredJoinOrigins.origins])];

    const resolvePubKey = (memberId: ProfileMemberId) =>
      bootstrapRoster.identities.get(memberId)?.signPubKeyB64 ?? null;

    // Merge member & profile entries first, verifying Ed25519 signatures.
    const metaEntries = wireEntries.filter(
      (e) => e.ns === MEMBER_NAMESPACE || e.ns === PROFILE_NAMESPACE,
    );
    const dataEntries = wireEntries.filter(
      (e) => e.ns !== MEMBER_NAMESPACE && e.ns !== PROFILE_NAMESPACE,
    );

    yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* ledger
          .initializeProfile({
            profileId: bundle.profileId,
            founderMemberId: bundle.founderMemberId,
            memberId: ourMemberId,
            replicaId,
            wallNowMs,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("initializeJoinedProfile")));
        // Persist bootstrap marker durably alongside profile init so concurrent callers cannot
        // race `ensureMemberExecTrustBootstrap` against `trustAdmitter: false`.
        yield* ledger
          .setLocalDecision({
            kind: MEMBER_EXEC_TRUST_BOOTSTRAP_KIND,
            targetId: bundle.profileId,
            decision: "done",
            decidedAt: nowIso,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("persistJoinTrustBootstrap")));

        yield* ledger
          .mergeBatch(metaEntries, { wallNowMs, resolveSignPubKey: resolvePubKey })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("mergeJoinMetaEntries")));
        if (dataEntries.length > 0) {
          yield* ledger
            .mergeBatch(dataEntries, { wallNowMs, resolveSignPubKey: resolvePubKey })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("mergeJoinDataEntries")));
        }

        yield* ledger
          .authorBatch({
            items: [
              {
                ns: MEMBER_NAMESPACE,
                key: memberSelfKey(ourMemberId),
                value: encodeMemberSelfValue({
                  label: identity.label,
                  platform: identity.platform,
                  alwaysOn: opts?.alwaysOn ?? identity.alwaysOn ?? false,
                  origins: joinOrigins,
                  capabilities: [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
                }),
              },
              {
                ns: MEMBER_NAMESPACE,
                key: memberReplicaKey(ourMemberId),
                value: encodeMemberReplicaValue({
                  replicaId,
                  succeeds: null,
                  createdAt: nowIso,
                }),
              },
            ],
            wallNowMs,
            signPrivDer: keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("authorJoinSelfEntries")));

        yield* persistExplicitOrigins(bundle.profileId, opts?.origins ?? [], wallNowMs);
        yield* persistExplicitAlwaysOn(bundle.profileId, opts?.alwaysOn ?? null, wallNowMs);
        cachedRelay = null;
        yield* resetVolatileProfileCaches;
        yield* Ref.set(detachedRef, false);
        yield* Ref.set(profileNameRef, bundle.profileName);
        yield* Ref.set(pendingMemberIdRef, null);
        yield* Ref.set(firstReconcileRef, false);
        yield* Ref.set(inboundSyncCompletedSinceJoinRef, false);
      }),
    );
    yield* removeSecret(SECRET_PENDING_MEMBER_ID);

    const ctx = yield* requireActiveContext();

    // Directional receiver-local trust default on unmanaged Personal profiles: the joiner trusts
    // its signature-verified admitter(s) automatically unless explicitly opted out via
    // `trustAdmitter: false` (never the reverse direction). Managed profiles stay default-deny
    // unless `limits.sync.allowMemberExecTrust === true`.
    if (
      opts?.trustAdmitter !== false &&
      managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust") === undefined
    ) {
      const selfIdentity = ctx.roster.identities.get(ourMemberId);
      const admitterIds = new Set<ProfileMemberId>();
      if (selfIdentity !== undefined) {
        for (const admitterId of selfIdentity.admittedBy) {
          if (admitterId !== ourMemberId && ctx.roster.activeMembers.has(admitterId)) {
            admitterIds.add(admitterId);
          }
        }
      }
      for (const admitterId of admitterIds) {
        const admitterPubHex = resolveMemberSignPubHex(ctx.roster, admitterId);
        if (admitterPubHex === null) continue;
        yield* ledger
          .grantMemberExecTrust({
            originMemberId: admitterId,
            originSignPubHex: admitterPubHex,
            grantedAt: nowIso,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("grantJoinAdmitterExecTrust")));
      }
    } else if (opts?.trustAdmitter === false) {
      yield* ledger
        .clearAllMemberExecTrust()
        .pipe(Effect.mapError(mapCauseToProfileSyncError("clearJoinMemberExecTrust")));
    }
    invalidatePeerTrustCache();

    // Wire-compat: explicit keepLocalOverrides === false drops standalone local overrides cleanly
    // (default for updated desktop/mobile clients); omitted or true preserves legacy adopt behavior
    // for older lagging mobile store builds.
    const promoteLocalRepoSettings = opts?.keepLocalOverrides !== false;
    // Persist the deferred join-backfill decision durably BEFORE applying projection or reporting
    // join success so a failed write or restart never drops the user's clean-join choice on reconcile.
    yield* ledger
      .setLocalDecision({
        kind: PENDING_JOIN_BACKFILL_DECISION_KIND,
        targetId: ctx.profile.profileId,
        decision: encodeUnknownJsonSync({
          explicitJoinOrBind: true,
          promoteLocalRepoSettings,
        }),
        decidedAt: nowIso,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("setPendingJoinBackfill")));
    if (opts?.keepLocalOverrides === false) {
      yield* ledger
        .clearAllMachineOverrideKeys()
        .pipe(Effect.mapError(mapCauseToProfileSyncError("clearAllMachineOverrideKeys")));
      yield* runProjection(ctx, { resetUnlistedSharedToDefaults: true });
    } else {
      if (hooks.getServerSettings !== undefined) {
        const userSettings = yield* hooks.getServerSettings();
        yield* publishLocalSettingsItems(ctx, { userSettings, adoptFleetOnCollision: true });
      }
      yield* runProjection(ctx);
    }

    const boundOnJoin = yield* grandfatherProjectsOnCreateOrJoin(ctx).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    if (boundOnJoin.length > 0) {
      for (const repoKey of new Set(boundOnJoin)) {
        yield* clearRepoAppliedProjectionHashes(repoKey);
      }
      yield* runProjection(ctx).pipe(Effect.ignore);
    }
    yield* publishLocalMemberDigest(ctx).pipe(Effect.ignore);
    yield* ensurePersistentPeersIfActive(ctx, { resetBackoff: true }).pipe(Effect.ignore);
    return yield* status();
  });

  const DEFAULT_REMOVE_ROLLBACK_WINDOW_MS = 24 * 60 * 60 * 1_000;

  const buildStaticTokenRevokeChecklist = Effect.fn("ProfileSync.buildStaticTokenRevokeChecklist")(
    function* (ctx: NonNullable<Effect.Success<ReturnType<typeof loadActiveContext>>>) {
      const items: Array<ProfileSyncStaticTokenRevokeItem> = [];
      const seen = new Set<string>();
      const pushItem = (item: ProfileSyncStaticTokenRevokeItem) => {
        const dedupeKey = `${item.kind}:${item.label}:${item.target ?? ""}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        items.push(item);
      };

      const currentSettings =
        hooks.getServerSettings !== undefined
          ? yield* hooks.getServerSettings().pipe(Effect.orElseSucceed(() => null))
          : null;

      const providerRevokeUrls: Readonly<Record<string, string>> = {
        claudeAgent: "https://console.anthropic.com/settings/keys",
        codex: "https://platform.openai.com/api-keys",
        antigravity: "https://aistudio.google.com/app/apikey",
        grok: "https://console.x.ai/",
        cursor: "https://cursor.com/settings",
      };

      if (currentSettings !== null) {
        for (const [instanceId, instance] of Object.entries(currentSettings.providerInstances)) {
          const cfg = isRecord(instance.config)
            ? (instance.config as Record<string, unknown>)
            : undefined;
          const envVars = Array.isArray(instance.environment) ? instance.environment : [];
          const hasStaticKey =
            (cfg !== undefined && typeof cfg.apiKey === "string" && cfg.apiKey.length > 0) ||
            envVars.some(
              (v) =>
                v.sensitive &&
                (v.valueRedacted === true || (typeof v.value === "string" && v.value.length > 0)),
            );
          if (hasStaticKey) {
            const revokeUrl = providerRevokeUrls[instance.driver];
            pushItem({
              kind: "provider_api_key",
              label: instance.displayName ?? instanceId,
              target: instance.driver,
              ...(revokeUrl !== undefined ? { revokeUrl } : {}),
            });
          }
        }

        const sourceControlRevokeUrls: Readonly<Record<string, string>> = {
          github: "https://github.com/settings/tokens",
          gitlab: "https://gitlab.com/-/user_settings/personal_access_tokens",
        };
        for (const [hostKind, hostConfig] of Object.entries(currentSettings.sourceControlHosts)) {
          if (!isRecord(hostConfig)) continue;
          const hasStaticPat =
            (typeof hostConfig.token === "string" && hostConfig.token.length > 0) ||
            (typeof hostConfig.accessToken === "string" && hostConfig.accessToken.length > 0) ||
            (isRecord(hostConfig.tokens) &&
              Object.values(hostConfig.tokens).some((v) => typeof v === "string" && v.length > 0));
          if (hasStaticPat) {
            const revokeUrl = sourceControlRevokeUrls[hostKind];
            pushItem({
              kind: "source_control_pat",
              label: `${hostKind} personal access token`,
              target: hostKind,
              ...(revokeUrl !== undefined ? { revokeUrl } : {}),
            });
          }
        }

        for (const [serverName, mcp] of Object.entries(currentSettings.mcpServers)) {
          if (mcp.transport.type === "http") {
            const hasStaticHeader = (mcp.transport.headers ?? []).some(
              (h) => h.sensitive && (h.valueRedacted === true || h.value.length > 0),
            );
            if (hasStaticHeader) {
              pushItem({
                kind: "mcp_static_header",
                label: `MCP server "${serverName}"`,
                target: mcp.transport.url,
              });
            }
          } else if (mcp.transport.type === "stdio") {
            const hasStaticEnv = (mcp.transport.env ?? []).some(
              (v) => v.sensitive && (v.valueRedacted === true || v.value.length > 0),
            );
            if (hasStaticEnv) {
              pushItem({
                kind: "mcp_static_env",
                label: `MCP server "${serverName}"`,
                target: mcp.transport.command,
              });
            }
          }
        }

        const speechRevokeUrls: Readonly<Record<string, string>> = {
          openai: "https://platform.openai.com/api-keys",
          xai: "https://console.x.ai/",
          openrouter: "https://openrouter.ai/keys",
          elevenlabs: "https://elevenlabs.io/app/settings/api-keys",
        };
        for (const [provider, cred] of Object.entries(currentSettings.cloudSpeechCredentials)) {
          if (typeof cred === "string" && cred.length > 0) {
            const revokeUrl = speechRevokeUrls[provider];
            pushItem({
              kind: "cloud_speech_key",
              label: `${provider} speech API key`,
              target: provider,
              ...(revokeUrl !== undefined ? { revokeUrl } : {}),
            });
          }
        }
      }

      const trackerRevokeUrls: Readonly<Record<string, string>> = {
        linear: "https://linear.app/settings/api",
        jira: "https://id.atlassian.com/manage-profile/security/api-tokens",
      };
      const trackerEntries = yield* ledger
        .listEntries("issue-tracker-account")
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of trackerEntries) {
        if (entry.deleted > 0) continue;
        const parsedKey = parseIssueTrackerAccountKey(entry.key);
        if (parsedKey === null) continue;
        const revokeUrl = trackerRevokeUrls[parsedKey.tracker];
        pushItem({
          kind: "issue_tracker_token",
          label:
            parsedKey.accountId !== null
              ? `${parsedKey.tracker} (${parsedKey.accountId})`
              : `${parsedKey.tracker} API token`,
          target: parsedKey.tracker,
          ...(revokeUrl !== undefined ? { revokeUrl } : {}),
        });
      }

      const s3Target = yield* readApprovedRelayS3Target();
      if (s3Target !== null) {
        pushItem({
          kind: "relay_s3_credentials",
          label: `S3 relay (${s3Target.bucket})`,
          target: s3Target.endpoint,
        });
      }

      const hasHistoricalCredSync = yield* ledger.listEntries(CREDENTIAL_NAMESPACE).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => true),
      );
      const hasSyncedCreds = (yield* isCredentialSyncEnabled()) || hasHistoricalCredSync;
      if (!hasSyncedCreds && items.length === 0) {
        return [] as ReadonlyArray<ProfileSyncStaticTokenRevokeItem>;
      }
      // Show static-token revocation guidance whenever credential sync is enabled or previously
      // replicated entries exist in the ledger (turning sync off does not wipe copies on removed devices).
      void ctx;
      return hasSyncedCreds
        ? (items as ReadonlyArray<ProfileSyncStaticTokenRevokeItem>)
        : items.filter((i) => i.kind === "relay_s3_credentials");
    },
  );

  const removeMember = Effect.fn("ProfileSync.removeMember")(function* (input: {
    readonly memberId: ProfileMemberId;
    readonly keepAdmitted: ReadonlyArray<ProfileMemberId>;
    readonly reason?: string;
    readonly revokeSessions?: boolean;
    readonly rollbackRecentExecEntries?: boolean;
    readonly rollbackWindowMs?: number;
  }) {
    const ctx = yield* requireActiveContext();
    if (!ctx.roster.everAdmitted.has(input.memberId)) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: `Member ${input.memberId} does not exist in this profile.`,
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);
    const keepAdmitItems: Array<AuthorBatchItem> = [];

    // Snapshot live Class B entries and local approvals before removeMemberAtomic so unapproved
    // or rolled-back entries are never re-authored under the remover's key.
    const preRemovalClassBEntries: ReadonlyArray<SignedLedgerEntry> = (yield* ledger
      .listEntries()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listPreRemovalEntries")))).filter(
      (entry) =>
        entry.deleted === 0 &&
        entry.ns !== MEMBER_NAMESPACE &&
        entry.ns !== PROFILE_NAMESPACE &&
        entry.ns !== CREDENTIAL_NAMESPACE &&
        isClassBApprovalTarget(entry.ns, entry.key),
    );
    const preRemovalApprovals = new Map<string, ApprovalRecord>();
    for (const appr of yield* ledger
      .listApprovals()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listPreRemovalApprovals")))) {
      preRemovalApprovals.set(`${appr.ns}/${appr.key}`, appr);
    }

    const rollbackWindowMs = input.rollbackWindowMs ?? DEFAULT_REMOVE_ROLLBACK_WINDOW_MS;
    // Strict allowlist (`${ns}/${key}` -> approved `entryId`) checked inside the SQLite tx so
    // unapproved or TOCTOU-mutated Class B entries are never laundered under the remover's key.
    const approvedClassBEntryIds = new Map<string, string>();
    for (const entry of preRemovalClassBEntries) {
      if (entry.originMemberId !== input.memberId) continue;
      const compositeKey = `${entry.ns}/${entry.key}`;
      const existingApproval = preRemovalApprovals.get(compositeKey);
      const entryExecHash = computeExecHash(
        entry.ns,
        entry.key,
        decodeEntryJsonPayload(entry.value),
        entry.blobHashes,
      );
      const isLocallyApproved =
        existingApproval !== undefined && existingApproval.execHash === entryExecHash;
      const isWithinRollbackWindow =
        input.rollbackRecentExecEntries === true && wallNowMs - entry.hlcWall <= rollbackWindowMs;
      if (isLocallyApproved && !isWithinRollbackWindow) {
        approvedClassBEntryIds.set(compositeKey, entry.entryId);
      }
    }

    // Re-endorse explicitly retained children so transitive revocation keeps them active.
    for (const keptId of input.keepAdmitted) {
      const childIdentity = ctx.roster.identities.get(keptId);
      if (childIdentity === undefined) {
        return yield* new ProfileSyncError({
          reason: "member_not_found",
          detail: `Cannot keepAdmitted unknown member ${keptId}.`,
        });
      }
      keepAdmitItems.push({
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(keptId, ctx.profile.memberId),
        value: encodeMemberAdmitValue({
          memberId: keptId,
          environmentId: childIdentity.environmentId,
          signPubKeyB64: childIdentity.signPubKeyB64,
          encPubKeyB64: childIdentity.encPubKeyB64,
          admittedBy: ctx.profile.memberId,
          admittedAt: nowIso,
        }),
      });
    }

    // Single-transaction atomic removal: authors removal + keepAdmit, re-authors safe entries, and purges removed origins.
    const atomicResult = yield* ledger
      .removeMemberAtomic({
        targetMemberId: input.memberId,
        removerMemberId: ctx.profile.memberId,
        keepAdmitted: input.keepAdmitted,
        keepAdmitItems,
        approvedClassBEntryIds,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        wallNowMs,
        removedAt: nowIso,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("removeMemberAtomic")));

    const purgedEntries = atomicResult.purgedEntries;
    const purgedWithdrawals = atomicResult.purgedWithdrawals;

    // Revoke any local skill auto-accept & directional member_exec_trust grants bound to the removed member(s).
    const updatedCtx = yield* loadActiveContext();
    const excludedAfterRemoval = new Set<ProfileMemberId>([
      input.memberId,
      ...atomicResult.unkeptChildren,
    ]);
    if (updatedCtx !== null) {
      for (const unkeptId of updatedCtx.roster.unkeptChildren) {
        excludedAfterRemoval.add(unkeptId);
      }
    }

    for (const excludedId of excludedAfterRemoval) {
      yield* ledger.revokeMemberExecTrust(excludedId).pipe(Effect.ignore);
    }
    invalidatePeerTrustCache();

    // Optionally roll back recent Class B exec entries authored by the removed member(s) within `rollbackWindowMs`.
    let rolledBackExecCount = 0;
    if (
      input.rollbackRecentExecEntries === true &&
      updatedCtx !== null &&
      preRemovalClassBEntries.length > 0
    ) {
      const rollbackBatch: Array<AuthorBatchItem> = [];
      const rollbackApprovals: Array<
        | {
            readonly kind: "put";
            readonly ns: string;
            readonly key: string;
            readonly execHash: string;
            readonly snapshot: Uint8Array;
          }
        | { readonly kind: "delete"; readonly ns: string; readonly key: string }
      > = [];

      for (const entry of preRemovalClassBEntries) {
        if (!excludedAfterRemoval.has(entry.originMemberId)) continue;
        if (wallNowMs - entry.hlcWall > rollbackWindowMs) continue;
        const compositeKey = `${entry.ns}/${entry.key}`;
        const existingApproval = preRemovalApprovals.get(compositeKey);
        const entryExecHash = computeExecHash(
          entry.ns,
          entry.key,
          decodeEntryJsonPayload(entry.value),
          entry.blobHashes,
        );

        let restoreSnapshot: Uint8Array | null = null;
        // Case 1: The removed member's edit was held (never applied locally), while a prior
        // clean snapshot is still pinned in `approvals` -> restore that approved snapshot.
        if (existingApproval !== undefined && existingApproval.execHash !== entryExecHash) {
          restoreSnapshot = existingApproval.snapshot;
        } else {
          // Case 2: Walk restore log newest-to-oldest across contiguous rows replaced by removed
          // members; the oldest row's `prevValue` is the last clean pre-removal state (or null).
          const restoreRows = yield* ledger
            .listSettingsRestoreLog(approvalRestoreNs(entry.ns), entry.key)
            .pipe(Effect.orElseSucceed(() => []));
          let oldestRemovedRow: (typeof restoreRows)[number] | undefined = undefined;
          for (const row of restoreRows) {
            if (!excludedAfterRemoval.has(row.byMemberId)) {
              break;
            }
            oldestRemovedRow = row;
          }
          if (oldestRemovedRow !== undefined && oldestRemovedRow.prevValue !== null) {
            restoreSnapshot = oldestRemovedRow.prevValue;
          }
        }

        if (restoreSnapshot !== null) {
          const priorPayload = decodeEntryJsonPayload(restoreSnapshot);
          const blobHashes: ReadonlyArray<string> =
            isRecord(priorPayload) && Array.isArray(priorPayload.manifest)
              ? Array.from(
                  new Set(
                    priorPayload.manifest.flatMap((m) =>
                      isRecord(m) && typeof m.sha256 === "string" && m.sha256.length > 0
                        ? [m.sha256]
                        : [],
                    ),
                  ),
                ).sort(compareLex)
              : [];
          rollbackBatch.push({
            ns: entry.ns,
            key: entry.key,
            value: restoreSnapshot,
            ...(blobHashes.length > 0 ? { blobHashes } : {}),
          });
          rollbackApprovals.push({
            kind: "put",
            ns: entry.ns,
            key: entry.key,
            execHash: computeExecHash(entry.ns, entry.key, priorPayload, blobHashes),
            snapshot: restoreSnapshot,
          });
        } else {
          rollbackBatch.push({
            ns: entry.ns,
            key: entry.key,
            value: null,
            deleted: 1,
          });
          rollbackApprovals.push({ kind: "delete", ns: entry.ns, key: entry.key });
        }
      }

      if (rollbackBatch.length > 0) {
        // Run optional rollback non-fatally so key rotation, peer unlinking, and session cleanup
        // always complete after `removeMemberAtomic` has already committed.
        const rollbackRes = yield* Effect.result(
          publishSemaphore.withPermits(1)(
            Effect.gen(function* () {
              const filteredItems: Array<AuthorBatchItem> = [];
              const filteredApprovals: typeof rollbackApprovals = [];
              for (let i = 0; i < rollbackBatch.length; i++) {
                const item = rollbackBatch[i]!;
                const appr = rollbackApprovals[i]!;
                const current = yield* ledger
                  .getEntry(item.ns, item.key)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("checkRollbackEntryOwnership")));
                // Skip keys already superseded by a live edit from another active member.
                if (
                  current !== null &&
                  current.deleted === 0 &&
                  !excludedAfterRemoval.has(current.originMemberId)
                ) {
                  continue;
                }
                filteredItems.push(item);
                filteredApprovals.push(appr);
              }
              if (filteredItems.length === 0) return 0;
              const rbNowMs = yield* Clock.currentTimeMillis;
              const rbNowIso = isoFromMs(rbNowMs);
              yield* ledger
                .authorBatch({
                  items: filteredItems,
                  wallNowMs: rbNowMs,
                  signPrivDer: updatedCtx.keys.signPrivDer,
                })
                .pipe(Effect.mapError(mapCauseToProfileSyncError("rollbackRemovedExecEntries")));
              for (const appr of filteredApprovals) {
                if (appr.kind === "put") {
                  yield* ledger
                    .putApproval({
                      ns: appr.ns,
                      key: appr.key,
                      execHash: appr.execHash,
                      snapshot: appr.snapshot,
                      approvedAt: rbNowIso,
                    })
                    .pipe(Effect.ignore);
                  yield* ledger.deleteAppliedProjectionHash(appr.ns, appr.key).pipe(Effect.ignore);
                } else {
                  // Keep applied_projection_hashes intact for tombstones so `repo-exec` and
                  // `issue-tracker-account` tombstone guards permit local cleanup on projection.
                  yield* ledger.deleteApproval(appr.ns, appr.key).pipe(Effect.ignore);
                }
              }
              return filteredItems.length;
            }),
          ),
        );
        if (rollbackRes._tag === "Success") {
          rolledBackExecCount = rollbackRes.success;
        } else {
          yield* Effect.logWarning(
            "Member removal committed, but optional recent Class B rollback failed",
            { memberId: input.memberId, error: rollbackRes.failure },
          );
        }
      }
    }

    const staticTokenRevokeChecklist = yield* buildStaticTokenRevokeChecklist(
      updatedCtx ?? ctx,
    ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProfileSyncStaticTokenRevokeItem>));

    const removedSignPubHexes = new Set<string>();
    for (const excludedId of excludedAfterRemoval) {
      const hex =
        resolveMemberSignPubHex(ctx.roster, excludedId) ??
        (updatedCtx !== null ? resolveMemberSignPubHex(updatedCtx.roster, excludedId) : null);
      if (hex !== null) removedSignPubHexes.add(hex.toLowerCase());
    }
    if (removedSignPubHexes.size > 0) {
      const grants = yield* ledger
        .listSkillAutoAccepts()
        .pipe(Effect.mapError(mapCauseToProfileSyncError("listSkillAutoAccepts")));
      for (const grant of grants) {
        if (removedSignPubHexes.has(grant.originSignPubHex.toLowerCase())) {
          yield* ledger
            .revokeSkillAutoAccept(grant.skillSlug, grant.originSignPubHex)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("revokeRemovedSkillAutoAccept")));
        }
      }
    }

    // Rotate E2EE credential keys and relay SK_M immediately so removed member cannot decrypt future values.
    // Pass excludedAfterRemoval so any credentials planted by the removed member are tombstoned instead of re-signed.
    let rotatedRelayKey = false;
    if (updatedCtx !== null) {
      yield* rewrapAllCredentialsForCurrentRoster(updatedCtx, {
        removedOriginIds: excludedAfterRemoval,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to rotate E2EE credentials after member removal", { error }),
        ),
      );
      const activeRelay = yield* resolveActiveRelay(updatedCtx);
      if (activeRelay !== null) {
        const pushRes = yield* relayPushSemaphore
          .withPermits(1)(
            activeRelay.sync.pushToRelay({
              nowMs: wallNowMs,
              forceRotateKey: true,
              forceSnapshot: true,
            }),
          )
          .pipe(Effect.orElseSucceed(() => null));
        rotatedRelayKey = pushRes?.rotatedKey === true;
      }
    }

    let revokedPeerLink = false;
    let revokedSessionCount = 0;
    const removedEnvId = ctx.roster.identities.get(input.memberId)?.environmentId;

    for (const excludedId of excludedAfterRemoval) {
      revokedVouchedMembers.add(excludedId);
      for (const session of sessionRegistry.getMemberSessions(excludedId)) {
        sessionRegistry.unregister(session.sessionId);
        if (session.close !== undefined) {
          yield* session.close(4003, "member_removed").pipe(Effect.ignore);
        }
      }
    }

    if (input.revokeSessions !== false) {
      if (Option.isSome(peerLinksOpt) && removedEnvId !== undefined) {
        const unlinked = yield* peerLinksOpt.value
          .unlink(removedEnvId)
          .pipe(Effect.orElseSucceed(() => ({ removed: false, endedThere: false })));
        revokedPeerLink = unlinked.removed;
      }
      if (Option.isSome(envAuthOpt)) {
        const sessions = yield* envAuthOpt.value
          .listSessions()
          .pipe(Effect.orElseSucceed(() => []));
        for (const session of sessions) {
          const label = session.client.label ?? "";
          const matchesEnv =
            removedEnvId !== undefined &&
            (session.subject.includes(removedEnvId) ||
              label.includes(removedEnvId) ||
              session.sessionId.includes(removedEnvId));
          let matchesMember =
            session.subject.includes(input.memberId) || label.includes(input.memberId);
          if (!matchesMember) {
            for (const excludedId of excludedAfterRemoval) {
              if (
                session.subject === `${PROFILE_VOUCH_SESSION_SUBJECT_PREFIX}${excludedId}` ||
                session.subject.includes(excludedId)
              ) {
                matchesMember = true;
                break;
              }
            }
          }
          if (matchesEnv || matchesMember) {
            const revoked = yield* envAuthOpt.value
              .revokeSession(session.sessionId)
              .pipe(Effect.orElseSucceed(() => false));
            if (revoked) revokedSessionCount += 1;
          }
        }
      }
      if (options.onRevokeMemberAccess !== undefined) {
        yield* options.onRevokeMemberAccess({
          memberId: input.memberId,
          environmentId: removedEnvId,
        });
      }
    }

    if (updatedCtx !== null) {
      yield* enforceRosterRemovals(updatedCtx, { skipPurge: true });
      yield* runProjection(updatedCtx);
    } else {
      yield* closeMemberSessions(input.memberId, 4003, "member_removed");
    }

    return {
      removedMemberId: input.memberId,
      reauthoredCount: atomicResult.reauthored.length,
      purgedEntries,
      purgedWithdrawals,
      revokedPeerLink,
      revokedSessionCount,
      rotatedRelayKey,
      ...(input.rollbackRecentExecEntries === true ? { rolledBackExecCount } : {}),
      ...(staticTokenRevokeChecklist.length > 0 ? { staticTokenRevokeChecklist } : {}),
    } satisfies ProfileSyncRemoveMemberResult;
  });

  const leaveProfile = Effect.fn("ProfileSync.leaveProfile")(function* (input?: {
    readonly flattenToLocal?: boolean;
  }) {
    const ctx = yield* requireActiveContext();
    if (input?.flattenToLocal !== false) {
      yield* runProjection(ctx);
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);
    const otherActive = Array.from(ctx.roster.activeMembers).filter(
      (id) => id !== ctx.profile.memberId,
    );

    yield* ledger
      .authorEntry({
        ns: MEMBER_NAMESPACE,
        key: memberRemovedKey(ctx.profile.memberId, ctx.profile.memberId),
        value: encodeMemberRemovedValue({
          removedBy: ctx.profile.memberId,
          keepAdmitted: otherActive,
          reason: "member_left",
          removedAt: nowIso,
        }),
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("authorSelfRemoval")));

    // Best-effort relay push so offline peers see voluntary departure before local teardown.
    const activeRelay = yield* resolveActiveRelay(ctx).pipe(Effect.orElseSucceed(() => null));
    if (activeRelay !== null) {
      yield* relayPushSemaphore
        .withPermits(1)(activeRelay.sync.pushToRelay({ nowMs: wallNowMs }))
        .pipe(Effect.ignore);
    }

    // Clear local tables and secrets.
    const approvals = yield* ledger.listApprovals().pipe(Effect.orElseSucceed(() => []));
    for (const a of approvals) {
      yield* ledger.deleteApproval(a.ns, a.key).pipe(Effect.ignore);
    }
    const overrides = yield* ledger.listMachineOverrideKeys().pipe(Effect.orElseSucceed(() => []));
    for (const ov of overrides) {
      yield* ledger.clearMachineOverrideKey(ov.ns, ov.key).pipe(Effect.ignore);
    }
    const autoAccepts = yield* ledger.listSkillAutoAccepts().pipe(Effect.orElseSucceed(() => []));
    for (const grant of autoAccepts) {
      yield* ledger
        .revokeSkillAutoAccept(grant.skillSlug, grant.originSignPubHex)
        .pipe(Effect.ignore);
    }
    yield* ledger.clearAllMemberExecTrust().pipe(Effect.ignore);
    const attention = yield* ledger.listAttention().pipe(Effect.orElseSucceed(() => []));
    for (const att of attention) {
      yield* ledger.deleteAttention(att.id).pipe(Effect.ignore);
    }

    yield* stopCoalescedProjectionFiber();
    // Detach and clear local decisions/self-record caches atomically under `selfRecordSemaphore`
    // before deleting SQLite tables or member keys so concurrent `setAlwaysOn`/`syncSelfRecord`/
    // `startCleanEpoch` fibers cannot write back into the departing profile.
    yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(detachedRef, true);
        yield* Ref.set(activeProfileRef, false);
        const decisions = yield* ledger.listLocalDecisions().pipe(Effect.orElseSucceed(() => []));
        for (const d of decisions) {
          yield* ledger.deleteLocalDecision(d.kind, d.targetId).pipe(Effect.ignore);
        }
        yield* Ref.set(explicitOriginsRef, []);
        yield* Ref.set(explicitOriginsLoadedProfileIdRef, null);
        yield* Ref.set(explicitAlwaysOnRef, null);
        yield* Ref.set(explicitAlwaysOnLoadedProfileIdRef, null);
      }),
    );
    yield* ledger.clearAppliedProjectionHashes().pipe(Effect.ignore);

    if (dbPath !== undefined) {
      clearFileSqliteTables(dbPath);
    }

    yield* crypto
      .deleteMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("deleteMemberKeys")));
    yield* removeSecret(SECRET_PENDING_MEMBER_ID);
    yield* removeSecret(SECRET_RELAY_FOLDER_PATH);
    yield* removeSecret(SECRET_RELAY_S3_CREDS);

    lastSyncedAtByMember.clear();
    lastTransportByMember.clear();
    rolledBackSkillContentHashBySlug.clear();
    recentlyProjectedSkills.clear();
    recentlyProjectedThemes.clear();
    mcpOAuthFirstDeferralByKey.clear();
    revokedVouchedMembers.clear();
    cachedDialer = null;
    cachedRelay = null;
    yield* resetVolatileProfileCaches;

    yield* Ref.set(inboundDirtyRef, false);
    yield* Ref.set(inboundSyncCompletedSinceJoinRef, false);
    yield* Ref.set(hasProjectedOnceRef, false);
    yield* Ref.set(remoteSchedulesHydratedRef, false);
    yield* Ref.set(lastProjectedFeedSeqRef, -1);
    yield* Ref.set(lastPendingApprovalCountRef, 0);
    yield* Ref.set(localRelayFolderPathRef, null);
    yield* Ref.set(localRelayS3CredsRef, null);
    yield* Ref.set(pendingMemberIdRef, null);
    yield* Ref.set(profileNameRef, null);
    yield* Ref.set(lastReconciledAtRef, null);
    yield* Ref.set(lastRelaySyncedAtRef, null);
    yield* Ref.set(lastRelayWarningRef, undefined);
    yield* Ref.set(detachedRef, true);
    yield* Ref.set(firstReconcileRef, true);
    yield* Deferred.succeed(firstReconcileDeferred, undefined);
    return { leftProfileId: ctx.profile.profileId };
  });

  const resolveDispute = Effect.fn("ProfileSync.resolveDispute")(function* (input: {
    readonly targetMemberId: ProfileMemberId;
    readonly decision: "keep" | "remove";
  }) {
    yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;

    // Mutual-removal dispute resolution is strictly local; never written into the shared ledger.
    yield* ledger
      .setLocalDecision({
        kind: "mutual_removal",
        targetId: input.targetMemberId,
        decision: input.decision === "remove" ? "accept" : "reject",
        decidedAt: isoFromMs(wallNowMs),
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("resolveDispute")));

    const updated = yield* loadActiveContext();
    if (updated !== null) {
      yield* enforceRosterRemovals(updated);
      yield* runProjection(updated);
    }

    return { targetMemberId: input.targetMemberId, decision: input.decision };
  });

  const startCleanEpoch = Effect.fn("ProfileSync.startCleanEpoch")(function* (input?: {
    readonly profileName?: string;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);

    const newProfileId = ProfileId.make(randomId("prof", 16));
    const newReplicaId = ProfileReplicaId.make(randomId("rep", 12));
    const nextName =
      input?.profileName !== undefined && input.profileName.trim().length > 0
        ? input.profileName.trim()
        : ctx.profileName;
    const identity = yield* resolveLocalIdentity();
    const selfRec = ctx.roster.selfRecords.get(ctx.profile.memberId);

    const activeMemberEntries: Array<AuthorBatchItem> = [
      {
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(ctx.profile.memberId, ctx.profile.memberId),
        value: encodeMemberAdmitValue({
          memberId: ctx.profile.memberId,
          environmentId: identity.environmentId,
          signPubKeyB64: ctx.keys.signPubB64,
          encPubKeyB64: ctx.keys.encPubB64,
          admittedBy: ctx.profile.memberId,
          admittedAt: nowIso,
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberSelfKey(ctx.profile.memberId),
        value: encodeMemberSelfValue({
          label: selfRec?.label ?? identity.label,
          platform: selfRec?.platform ?? identity.platform,
          alwaysOn: selfRec?.alwaysOn ?? false,
          origins: [...(selfRec?.origins ?? [])],
          capabilities: [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
        }),
      },
      {
        ns: MEMBER_NAMESPACE,
        key: memberReplicaKey(ctx.profile.memberId),
        value: encodeMemberReplicaValue({
          replicaId: newReplicaId,
          succeeds: null,
          createdAt: nowIso,
        }),
      },
    ];

    for (const memberId of Array.from(ctx.roster.activeMembers).sort(compareLex)) {
      if (memberId === ctx.profile.memberId) continue;
      const memberIdentity = ctx.roster.identities.get(memberId);
      if (memberIdentity === undefined) continue;
      activeMemberEntries.push({
        ns: MEMBER_NAMESPACE,
        key: memberAdmitKey(memberId, ctx.profile.memberId),
        value: encodeMemberAdmitValue({
          memberId,
          environmentId: memberIdentity.environmentId,
          signPubKeyB64: memberIdentity.signPubKeyB64,
          encPubKeyB64: memberIdentity.encPubKeyB64,
          admittedBy: ctx.profile.memberId,
          admittedAt: nowIso,
        }),
      });
    }

    // Decrypt valid live E2EE credentials under old profileId and re-encrypt them under
    // newProfileId BEFORE startCleanEpoch so the new epoch and its re-encrypted credentials
    // commit atomically in a single SQLite transaction, preserving original provenance.
    if (yield* isCredentialSyncEnabled()) {
      const { recipients, rosterHash } = buildCredentialRecipients(ctx.roster);
      if (recipients.length > 0) {
        const oldCredEntries = yield* ledger
          .listEntries(CREDENTIAL_NAMESPACE)
          .pipe(Effect.orElseSucceed(() => []));
        const emptyBlobs = new Set<string>();
        const emptySizes = new Map<string, number>();
        for (const entry of oldCredEntries) {
          if (entry.deleted > 0) continue;
          const ev = evaluateProjectionDetailed({
            entry,
            wallNowMs,
            roster: ctx.roster,
            duplicateReplicaIds,
            duplicateMemberIds,
            availableBlobs: emptyBlobs,
            blobSizes: emptySizes,
            managedPolicySummary: policySummary,
            localClockState: ctx.profile.clockState,
          });
          if (ev.held !== null) continue;
          const env = decodeEntryJsonPayload(entry.value);
          if (!isEncryptedCredentialEnvelope(env) || env.senderMemberId !== entry.originMemberId) {
            continue;
          }
          const dec = decryptCredentialEnvelope({
            profileId: ctx.profile.profileId,
            key: entry.key,
            envelope: env,
            recipientMemberId: ctx.profile.memberId,
            recipientEncPrivDer: ctx.keys.encPrivDer,
          });
          if (dec._tag !== "Success") continue;
          const parsed = parseSyncedCredentialPayload(dec.success);
          if (parsed === null) continue;
          const trueOrigin = (parsed.originMemberId ?? entry.originMemberId) as ProfileMemberId;
          if (!ctx.roster.activeMembers.has(trueOrigin)) continue;
          const normalizedPayload: SyncedCredentialPayload =
            parsed.originMemberId !== undefined
              ? parsed
              : { ...parsed, originMemberId: trueOrigin };
          const reenc = encryptCredentialEnvelope({
            profileId: newProfileId,
            key: entry.key,
            senderMemberId: ctx.profile.memberId,
            rosterHash,
            plaintext: encodeSyncedCredentialPayload(normalizedPayload),
            recipients,
          });
          if (reenc._tag === "Success") {
            activeMemberEntries.push({
              ns: CREDENTIAL_NAMESPACE,
              key: entry.key,
              value: encodeEntryJsonPayload(reenc.success),
            });
          }
        }
      }
    }

    const epochClassBEntries = (yield* ledger
      .listEntries()
      .pipe(Effect.orElseSucceed(() => []))).filter(
      (entry) =>
        entry.deleted === 0 &&
        entry.ns !== MEMBER_NAMESPACE &&
        entry.ns !== PROFILE_NAMESPACE &&
        entry.ns !== CREDENTIAL_NAMESPACE &&
        isClassBApprovalTarget(entry.ns, entry.key),
    );
    const epochApprovals = new Map<string, ApprovalRecord>();
    for (const appr of yield* ledger.listApprovals().pipe(Effect.orElseSucceed(() => []))) {
      epochApprovals.set(`${appr.ns}/${appr.key}`, appr);
    }
    const epochApprovedClassBEntryIds = new Map<string, string>();
    for (const entry of epochClassBEntries) {
      const compositeKey = `${entry.ns}/${entry.key}`;
      const existingApproval = epochApprovals.get(compositeKey);
      const entryExecHash = computeExecHash(
        entry.ns,
        entry.key,
        decodeEntryJsonPayload(entry.value),
        entry.blobHashes,
      );
      if (
        entry.originMemberId === ctx.profile.memberId ||
        (existingApproval !== undefined && existingApproval.execHash === entryExecHash)
      ) {
        epochApprovedClassBEntryIds.set(compositeKey, entry.entryId);
      }
    }
    const carriedExplicitOrigins = yield* loadExplicitOrigins(ctx.profile.profileId);
    const result = yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Ref.get(detachedRef)) {
          return yield* new ProfileSyncError({
            reason: "not_in_profile",
            detail: "This environment does not belong to an active Sync Profile.",
          });
        }
        const latestProfile = yield* ledger.getProfile().pipe(Effect.orElseSucceed(() => null));
        if (
          latestProfile === null ||
          latestProfile.profileId !== ctx.profile.profileId ||
          latestProfile.memberId !== ctx.profile.memberId
        ) {
          return yield* new ProfileSyncError({
            reason: "not_in_profile",
            detail: "This environment does not belong to an active Sync Profile.",
          });
        }
        const selfEntryRes = yield* readValidatedSelfEntry(ctx.profile.memberId);
        if (!selfEntryRes.ok) {
          return yield* new ProfileSyncError({
            reason: "storage_error",
            detail: "Could not read local member record before starting a clean epoch.",
          });
        }
        const latestSelfRec = selfEntryRes.record ?? selfRec;
        const carriedExplicitAlwaysOnRes = yield* loadExplicitAlwaysOn(ctx.profile.profileId);
        if (!carriedExplicitAlwaysOnRes.ok) {
          return yield* new ProfileSyncError({
            reason: "storage_error",
            detail: "Could not read local always-on preference before starting a clean epoch.",
          });
        }
        const carriedExplicitAlwaysOn = carriedExplicitAlwaysOnRes.value;
        const selfKey = memberSelfKey(ctx.profile.memberId);
        const selfIndex = activeMemberEntries.findIndex(
          (item) => item.ns === MEMBER_NAMESPACE && item.key === selfKey,
        );
        const freshSelfItem: AuthorBatchItem = {
          ns: MEMBER_NAMESPACE,
          key: selfKey,
          value: encodeMemberSelfValue({
            label: latestSelfRec?.label ?? identity.label,
            platform: latestSelfRec?.platform ?? identity.platform,
            alwaysOn:
              carriedExplicitAlwaysOn ?? latestSelfRec?.alwaysOn ?? identity.alwaysOn ?? false,
            origins: [...(latestSelfRec?.origins ?? [])],
            capabilities:
              latestSelfRec?.capabilities !== undefined && latestSelfRec.capabilities.length > 0
                ? [...latestSelfRec.capabilities]
                : [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
          }),
        };
        if (selfIndex >= 0) {
          activeMemberEntries[selfIndex] = freshSelfItem;
        } else {
          activeMemberEntries.push(freshSelfItem);
        }

        const epochRes = yield* ledger
          .startCleanEpoch({
            newProfileId,
            newReplicaId,
            founderMemberId: ctx.profile.memberId,
            memberId: ctx.profile.memberId,
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
            activeMemberEntries,
            approvedClassBEntryIds: epochApprovedClassBEntryIds,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("startCleanEpoch")));

        yield* persistExplicitOrigins(newProfileId, carriedExplicitOrigins, wallNowMs);
        yield* persistExplicitAlwaysOn(newProfileId, carriedExplicitAlwaysOn, wallNowMs);
        return epochRes;
      }),
    );

    // Author profile/meta after startCleanEpoch so the new profileName overrides any carried row.
    yield* ledger
      .authorEntry({
        ns: PROFILE_NAMESPACE,
        key: PROFILE_META_KEY,
        value: encodeEntryJsonPayload({ name: nextName }),
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("updateCleanEpochMeta")));

    yield* ledger.clearAppliedProjectionHashes().pipe(Effect.ignore);
    if (cachedDialer !== null) {
      yield* cachedDialer.dialer.stopPersistentSessions().pipe(Effect.ignore);
    }
    yield* closeAllRegistrySessions(1000, "clean_epoch");
    cachedDialer = null;
    cachedRelay = null;
    yield* resetVolatileProfileCaches;
    yield* Ref.set(hasProjectedOnceRef, false);
    yield* Ref.set(remoteSchedulesHydratedRef, false);
    yield* Ref.set(lastProjectedFeedSeqRef, -1);
    yield* Ref.set(profileNameRef, nextName);

    return {
      profileId: result.profile.profileId,
      replicaId: result.profile.replicaId,
      authoredCount: result.authoredCount,
    };
  });

  const members = Effect.fn("ProfileSync.members")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) return [];

    const nowMs = yield* Clock.currentTimeMillis;
    const relayConfigured = (yield* getRelayStatusSummary(ctx)) !== null;
    const offeredMembers = new Set(
      (yield* offerRoutes.listRoutes(nowMs)).map((route) => route.memberId),
    );

    const list: Array<ProfileSyncMemberSummary> = [];
    for (const memberId of Array.from(ctx.roster.everAdmitted).sort(compareLex)) {
      const identity = ctx.roster.identities.get(memberId);
      if (identity === undefined) continue;
      const selfRec = ctx.roster.selfRecords.get(memberId);
      const replicaRec = ctx.roster.latestReplicas.get(memberId);
      const memberStatus: ProfileSyncMemberSummary["status"] = ctx.roster.activeMembers.has(
        memberId,
      )
        ? "active"
        : ctx.roster.disputedMembers.has(memberId)
          ? "disputed"
          : ctx.roster.unkeptChildren.has(memberId)
            ? "unendorsed"
            : "removed";
      const isSelf = memberId === ctx.profile.memberId;
      const connected = sessionRegistry.isMemberConnected(memberId);
      const lastSyncedIso = lastSyncedAtByMember.get(memberId) ?? null;
      const lastSyncedMs =
        lastSyncedIso !== null
          ? Option.match(DateTime.make(lastSyncedIso), {
              onNone: () => null,
              onSome: DateTime.toEpochMillis,
            })
          : null;
      const isRecentSync =
        lastSyncedMs !== null && nowMs - lastSyncedMs <= STALE_DIRECT_TRANSPORT_MS;
      const lastTransport = lastTransportByMember.get(memberId);
      const disconnectedFallback: NonNullable<ProfileSyncMemberSummary["transport"]> =
        relayConfigured ? "relay" : "offline";
      const disconnectedTransport: NonNullable<ProfileSyncMemberSummary["transport"]> =
        lastTransport === "direct" || lastTransport === "ssh" || lastTransport === "pipe"
          ? isRecentSync
            ? lastTransport
            : disconnectedFallback
          : disconnectedFallback;
      const transport: NonNullable<ProfileSyncMemberSummary["transport"]> = isSelf
        ? "direct"
        : memberStatus !== "active"
          ? "offline"
          : connected
            ? (lastTransport ?? (offeredMembers.has(memberId) ? "ssh" : "direct"))
            : disconnectedTransport;

      list.push({
        memberId,
        environmentId: identity.environmentId,
        replicaId: replicaRec?.replicaId ?? null,
        label: selfRec?.label ?? memberId,
        ...(selfRec?.platform !== undefined ? { platform: selfRec.platform } : {}),
        alwaysOn: selfRec?.alwaysOn ?? false,
        origins: [...(selfRec?.origins ?? [])],
        ...(selfRec?.capabilities !== undefined ? { capabilities: [...selfRec.capabilities] } : {}),
        status: memberStatus,
        isSelf,
        admittedBy: [...identity.admittedBy],
        connected,
        transport,
        lastSyncedAt: lastSyncedIso,
      });
    }
    return list as ReadonlyArray<ProfileSyncMemberSummary>;
  });

  const pendingApprovals = Effect.fn("ProfileSync.pendingApprovals")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) return [];
    return yield* computePendingApprovalsList(ctx);
  });

  const attentionItems = Effect.fn("ProfileSync.attentionItems")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) return [];
    return yield* computeAttentionList(ctx);
  });

  const history = Effect.fn("ProfileSync.history")(function* (input: {
    readonly kind: "instructions" | "settings";
    readonly scopeKey?: string;
    readonly ns?: string;
    readonly key?: string;
  }) {
    const ctx = yield* loadActiveContext();
    if (ctx === null) {
      return input.kind === "instructions"
        ? ({ kind: "instructions" as const, instructions: [] } satisfies ProfileSyncHistoryResult)
        : ({ kind: "settings" as const, settings: [] } satisfies ProfileSyncHistoryResult);
    }

    if (input.kind === "instructions") {
      const records = yield* ledger
        .listInstructionHistory(input.scopeKey ?? "shared")
        .pipe(Effect.mapError(mapCauseToProfileSyncError("listInstructionHistory")));
      return {
        kind: "instructions" as const,
        instructions: records,
      } satisfies ProfileSyncHistoryResult;
    }

    const records = yield* ledger
      .listSettingsRestoreLog(input.ns, input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listSettingsRestoreLog")));
    return {
      kind: "settings" as const,
      settings: records.map((row) => ({
        id: row.id,
        ns: row.ns,
        key: row.key,
        prevValueJson: decodeEntryJsonPayload(row.prevValue),
        replacedAt: row.replacedAt,
        byMemberId: row.byMemberId,
        diffSummary: row.diffSummary,
      })),
    } satisfies ProfileSyncHistoryResult;
  });

  const reconcileNow = Effect.fn("ProfileSync.reconcileNow")(function* (reconcileOpts?: {
    readonly memberId?: ProfileMemberId;
    readonly force?: boolean;
  }) {
    const ctx = yield* loadActiveContext();
    if (reconcileOpts?.force === true) {
      cachedRepoIdentities.clear();
    }
    if (ctx === null) {
      yield* Ref.set(firstReconcileRef, true);
      yield* Deferred.succeed(firstReconcileDeferred, undefined);
      return {
        syncedPeers: 0,
        mergedEntries: 0,
        relayPulledEntries: 0,
        relayPushed: false,
        appliedCount: 0,
        pendingApprovalCount: 0,
      } satisfies ProfileSyncReconcileResult;
    }

    yield* ensureMemberExecTrustBootstrap(ctx);
    invalidatePeerTrustCache();
    yield* assertPolicyAllows("profileSync").pipe(
      Effect.tapError(() =>
        Effect.all([
          FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
            transport: "direct",
            outcome: "policy_denied",
          }),
          FeatureMetrics.sample(FeatureMetrics.profileSyncReconcileMs, 0, {
            outcome: "failed",
          }),
        ]),
      ),
    );
    const rosterHashBeforeReconcile = buildCredentialRecipients(ctx.roster).rosterHash;
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(nowMs);
    const offeredRouteUrls = new Set(
      (yield* offerRoutes.listRoutes(nowMs)).map((route) => route.url),
    );

    yield* syncSelfRecord(ctx, { fullResolve: reconcileOpts?.force === true }).pipe(Effect.ignore);
    const dialer = yield* ensureDialer(ctx);
    yield* ensurePersistentPeersIfActive(ctx, {
      ...(reconcileOpts?.memberId !== undefined ? { memberId: reconcileOpts.memberId } : {}),
      resetBackoff: reconcileOpts?.force === true,
    }).pipe(Effect.ignore);

    const outcomes = yield* dialer
      .reconcileNow({
        ...(reconcileOpts?.memberId !== undefined ? { memberId: reconcileOpts.memberId } : {}),
        force: reconcileOpts?.force ?? true,
        nowMs,
      })
      .pipe(Effect.orElseSucceed(() => []));

    let syncedPeers = 0;
    let failedPeers = 0;
    let mergedEntries = 0;
    for (const outcome of outcomes) {
      const isSshOffer = offeredRouteUrls.has(outcome.url);
      const transport = isSshOffer ? "ssh_offer" : "direct";
      if (outcome.ok && outcome.result !== undefined) {
        syncedPeers += 1;
        mergedEntries += outcome.result.mergedEntries;
        lastSyncedAtByMember.set(outcome.memberId, nowIso);
        lastTransportByMember.set(outcome.memberId, isSshOffer ? "ssh" : "direct");
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
          transport,
          outcome: "ok",
        });
      } else {
        failedPeers += 1;
        if (lastTransportByMember.get(outcome.memberId) !== "relay") {
          lastTransportByMember.delete(outcome.memberId);
        }
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
          transport,
          outcome: sessionOutcomeFromDialError(outcome.error),
        });
      }
    }

    let relayPulledEntries = 0;
    let relayPushed = false;
    let relayAttempted = false;
    let relayPullSucceeded = false;
    let relayFailed = false;
    const activeRelay = yield* resolveActiveRelay(ctx).pipe(Effect.orElseSucceed(() => null));
    if (activeRelay !== null) {
      relayAttempted = true;
      const pullRes = yield* activeRelay.sync
        .pullFromRelay({ nowMs, clockTracker })
        .pipe(Effect.orElseSucceed(() => null));
      if (pullRes !== null) {
        relayPullSucceeded = true;
        relayPulledEntries = pullRes.mergedEntries;
        if (pullRes.withholdingWarnings.length > 0) {
          yield* Ref.set(
            lastRelayWarningRef,
            `Relay withheld updates from ${pullRes.withholdingWarnings.length} peer(s).`,
          );
        } else {
          yield* Ref.set(lastRelayWarningRef, undefined);
        }
        yield* Ref.set(lastRelaySyncedAtRef, nowIso);
        const peerStates = yield* ledger.listRelayPeerStates().pipe(Effect.orElseSucceed(() => []));
        for (const peerState of peerStates) {
          if (peerState.memberId === ctx.profile.memberId || peerState.lastSeenHeadSeq <= 0) {
            continue;
          }
          if (!lastSyncedAtByMember.has(peerState.memberId) && peerState.lastSeenAt > 0) {
            lastSyncedAtByMember.set(peerState.memberId, isoFromMs(peerState.lastSeenAt));
          }
          if (
            !sessionRegistry.isMemberConnected(peerState.memberId) &&
            !lastTransportByMember.has(peerState.memberId)
          ) {
            lastTransportByMember.set(peerState.memberId, "relay");
          }
        }
      }
      // After pulling peer & relay roster changes, re-wrap if roster changed and publish local credentials
      // BEFORE pushing to relay so new secrets are never encrypted to a stale pre-removal roster.
      const postPullCtx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
      if (postPullCtx !== null) {
        yield* enforceRosterRemovals(postPullCtx);
        const rosterHashAfterPull = buildCredentialRecipients(postPullCtx.roster).rosterHash;
        if (rosterHashAfterPull !== rosterHashBeforeReconcile) {
          yield* rewrapAllCredentialsForCurrentRoster(postPullCtx).pipe(Effect.ignore);
        }
        yield* publishLocalCredentials(postPullCtx).pipe(Effect.ignore);
      }
      const localAlwaysOn =
        postPullCtx?.roster.selfRecords.get(postPullCtx.profile.memberId)?.alwaysOn === true;
      const pushRes = yield* relayPushSemaphore
        .withPermits(1)(activeRelay.sync.pushToRelay({ nowMs, alwaysOn: localAlwaysOn }))
        .pipe(Effect.orElseSucceed(() => null));
      if (pushRes !== null) {
        relayPushed = pushRes.pushed;
        yield* Ref.set(lastRelaySyncedAtRef, nowIso);
      }
      relayFailed = pullRes === null || pushRes === null;
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
        transport: "relay",
        outcome: relayFailed ? "failed" : "ok",
      });
      yield* activeRelay.sync.gcRelayBlobs({ nowMs }).pipe(Effect.ignore);
    } else {
      const postDialCtx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
      if (postDialCtx !== null) {
        yield* enforceRosterRemovals(postDialCtx);
        const rosterHashAfterDial = buildCredentialRecipients(postDialCtx.roster).rosterHash;
        if (rosterHashAfterDial !== rosterHashBeforeReconcile) {
          yield* rewrapAllCredentialsForCurrentRoster(postDialCtx).pipe(Effect.ignore);
        }
        yield* publishLocalCredentials(postDialCtx).pipe(Effect.ignore);
      }
    }
    yield* vouchNonceSemaphore.withPermits(1)(pruneExpiredVouchNonces(nowMs)).pipe(Effect.ignore);

    // Sync evaluated clock state to profile metadata when peer/relay sources update it.
    const futureEntries = yield* ledger
      .listFutureClockEntries(nowMs)
      .pipe(Effect.orElseSucceed(() => []));
    const clockEval = clockTracker.evaluate({
      localWallNowMs: nowMs,
      localHlcWallMs: ctx.profile.hlcWall,
      futureClockOriginMemberIds: futureEntries.map((entry) => entry.originMemberId),
    });
    if (clockEval.clockState === "ahead") {
      for (const sourceId of clockEval.aheadSources) {
        clockOrEquivocationAlarmMemberIds.add(sourceId);
      }
    }
    const clockStateChanged = clockEval.clockState !== ctx.profile.clockState;
    if (clockStateChanged) {
      yield* ledger.setClockState(clockEval.clockState).pipe(Effect.ignore);
    }
    if (clockStateChanged || mergedEntries > 0 || relayPulledEntries > 0) {
      invalidatePeerTrustCache();
    }

    // Helper to replay queued settings mutations whose keys still match current effective settings.
    const replayPendingSettingEvents = Effect.fn("ProfileSync.replayPendingSettingEvents")(
      function* () {
        const toReplay = yield* Ref.getAndSet(pendingRetrySettingEventsRef, []);
        if (toReplay.length === 0) return false;
        const remaining: Array<(typeof toReplay)[number]> = [];
        const currentEffectiveSettings = Option.isSome(serverSettingsOpt)
          ? yield* serverSettingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null))
          : null;
        let publishedAny = false;
        for (let i = 0; i < toReplay.length; i += 1) {
          const item = toReplay[i]!;
          let effectiveKeys = item.keys;
          if (currentEffectiveSettings !== null) {
            const eventBaseline = item.event.effectiveAfter ?? item.event.after;
            const surviving = new Set<string>();
            for (const key of item.keys) {
              const typedKey = key as keyof ServerSettings;
              if (
                canonicalizeJson(currentEffectiveSettings[typedKey]) ===
                canonicalizeJson(eventBaseline[typedKey])
              ) {
                surviving.add(key);
              }
            }
            effectiveKeys = surviving;
          }
          if (effectiveKeys.size === 0) continue;
          const replayRes = yield* Effect.result(
            publishLocalSettingsChange({
              userSettings: item.event.after,
              previousUserSettings: item.event.before,
              ...(item.event.materializedAfter !== undefined
                ? { credentialUserSettings: item.event.materializedAfter }
                : {}),
              explicitlyChangedKeys: effectiveKeys,
              ...(item.event.origin === "migration" ? { absentOnly: true } : {}),
            }),
          );
          if (replayRes._tag === "Failure") {
            remaining.push(...toReplay.slice(i));
            break;
          }
          if (replayRes.success.publishedCount > 0) {
            publishedAny = true;
          }
        }
        if (remaining.length > 0) {
          yield* Ref.update(pendingRetrySettingEventsRef, (queued) =>
            [...remaining, ...queued].slice(-64),
          );
        }
        return publishedAny;
      },
    );

    // Replay transiently failed publishes BEFORE projection so a failed live edit made
    // before the first reconcile is not overwritten by an older ledger entry during projection.
    let replayedLiveFailure = yield* replayPendingSettingEvents();
    const pendingInstrRetries = yield* Ref.getAndSet(pendingRetryInstructionPublishesRef, []);
    for (const item of pendingInstrRetries) {
      const instrRes = yield* Effect.result(
        publishLocalSharedInstruction({
          scope: item.scope,
          ...(item.repoScopeKey !== undefined ? { repoScopeKey: item.repoScopeKey } : {}),
          text: item.text,
          fromLocalStore: true,
        }),
      );
      if (instrRes._tag === "Success" && instrRes.success.published) {
        replayedLiveFailure = true;
      }
    }
    const refreshedCtx = (yield* loadActiveContext()) ?? ctx;
    const wasInboundDirty = yield* Ref.getAndSet(inboundDirtyRef, false);
    const hasProjectedOnce = yield* Ref.get(hasProjectedOnceRef);
    const remoteSchedulesHydrated = yield* Ref.get(remoteSchedulesHydratedRef);
    const lastProjectedFeedSeq = yield* Ref.get(lastProjectedFeedSeqRef);
    const ledgerFeedAdvanced = refreshedCtx.profile.nextFeedSeq !== lastProjectedFeedSeq;
    const shouldProject =
      mergedEntries > 0 ||
      relayPulledEntries > 0 ||
      wasInboundDirty ||
      clockStateChanged ||
      ledgerFeedAdvanced ||
      replayedLiveFailure ||
      reconcileOpts?.force === true ||
      !hasProjectedOnce ||
      !remoteSchedulesHydrated;

    let appliedCount = 0;
    let pendingApprovalCount = yield* Ref.get(lastPendingApprovalCountRef);
    if (shouldProject) {
      const projection = yield* runProjection(refreshedCtx).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            const failedAtMs = yield* Clock.currentTimeMillis;
            yield* FeatureMetrics.sample(
              FeatureMetrics.profileSyncReconcileMs,
              Math.max(0, failedAtMs - nowMs),
              { outcome: "failed" },
            );
          }),
        ),
      );
      appliedCount = projection.appliedCount;
      pendingApprovalCount = projection.pendingApprovals.length;
    }

    // One-time upgrade grandfather pass, remote-change check, and idempotent absent-only backfill.
    const upgradeBoundKeys = yield* runUpgradeGrandfatherPassIfNeeded(refreshedCtx).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    if (upgradeBoundKeys.length > 0) {
      for (const repoKey of new Set(upgradeBoundKeys)) {
        yield* clearRepoAppliedProjectionHashes(repoKey);
      }
      const postUpgradeProjection = yield* runProjection(refreshedCtx).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (postUpgradeProjection !== null) {
        appliedCount += postUpgradeProjection.appliedCount;
        pendingApprovalCount = postUpgradeProjection.pendingApprovals.length;
      }
    }
    yield* syncRemoteChangedAttention().pipe(Effect.ignore);

    const totalAttempts = outcomes.length + (relayAttempted ? 1 : 0);
    const totalFailures = failedPeers + (relayFailed ? 1 : 0);
    const pendingJoinDecisions = yield* ledger
      .listLocalDecisions(PENDING_JOIN_BACKFILL_DECISION_KIND)
      .pipe(Effect.orElseSucceed(() => []));
    const pendingJoinRecord = pendingJoinDecisions.find(
      (record) => record.targetId === refreshedCtx.profile.profileId,
    );
    const parsedPendingJoin =
      pendingJoinRecord !== undefined
        ? Option.getOrUndefined(decodeUnknownJsonOption(pendingJoinRecord.decision))
        : undefined;
    const pendingJoinConfig = isRecord(parsedPendingJoin)
      ? {
          explicitJoinOrBind: parsedPendingJoin.explicitJoinOrBind === true,
          promoteLocalRepoSettings: parsedPendingJoin.promoteLocalRepoSettings !== false,
        }
      : null;
    const hasOtherActiveMembers = Array.from(refreshedCtx.roster.activeMembers).some(
      (memberId) => memberId !== refreshedCtx.profile.memberId,
    );
    const hasCompletedInboundSync = yield* Ref.get(inboundSyncCompletedSinceJoinRef);
    const hasSuccessfulSyncSinceJoin =
      syncedPeers > 0 || relayPullSucceeded || hasCompletedInboundSync;
    const deferJoinBackfillForUnreachablePeers =
      pendingJoinConfig !== null && hasOtherActiveMembers && !hasSuccessfulSyncSinceJoin;

    if (!deferJoinBackfillForUnreachablePeers) {
      const allowModelPrefsBackfill =
        !hasOtherActiveMembers || hasSuccessfulSyncSinceJoin || lastSyncedAtByMember.size > 0;
      const backfillSucceeded = yield* runBackfillForProfile(refreshedCtx, {
        explicitJoinOrBind: pendingJoinConfig?.explicitJoinOrBind ?? false,
        allowModelPrefsBackfill,
        ...(pendingJoinConfig !== null
          ? { promoteLocalRepoSettings: pendingJoinConfig.promoteLocalRepoSettings }
          : {}),
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Failed to run idempotent profile backfill during reconcile", {
            error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (backfillSucceeded && pendingJoinRecord !== undefined) {
        yield* ledger
          .deleteLocalDecision(PENDING_JOIN_BACKFILL_DECISION_KIND, refreshedCtx.profile.profileId)
          .pipe(Effect.ignore);
      }
      // Run three-way startup/upgrade drift anti-entropy only once this host has pulled fresh
      // fleet state (or when standalone), never letting manual "Sync now" (`force: true`) bypass
      // the online gate or re-run completed drift cursors against stale offline state.
      const allowDriftReconcile = !hasOtherActiveMembers || syncedPeers > 0 || relayPullSucceeded;
      const localIdentityForDrift = allowDriftReconcile
        ? yield* resolveLocalIdentity().pipe(Effect.orElseSucceed(() => null))
        : null;
      const exportOwnedSchedules = Option.isSome(scheduledTasksOpt)
        ? scheduledTasksOpt.value.exportOwnedScheduleReplicas
        : undefined;
      const driftResult = allowDriftReconcile
        ? yield* reconcileLocalDrift({
            profileId: refreshedCtx.profile.profileId,
            localMemberId: refreshedCtx.profile.memberId,
            ledger,
            signPrivDer: refreshedCtx.keys.signPrivDer,
            publishSemaphore,
            ...(hooks.getServerSettings !== undefined
              ? {
                  getServerSettings: hooks.getServerSettings,
                  readRawUserSettings: () =>
                    readRawUserSettings().pipe(Effect.orElseSucceed(() => undefined)),
                  managedDefaults: managedSettings.defaults,
                  preserveProviderPools: Effect.fn("ProfileSync.preserveProviderPoolsForDrift")(
                    function* ({ outgoingPools, existingLedgerPools }) {
                      const settings = yield* hooks.getServerSettings!();
                      const overrideRows = yield* ledger
                        .listMachineOverrideKeys()
                        .pipe(Effect.orElseSucceed(() => []));
                      const overrideSet = new Set(
                        overrideRows.map((row) => `${row.ns}/${row.key}`),
                      );
                      const withheld = new Set<string>();
                      const execEntries = yield* ledger
                        .listEntries("provider-exec")
                        .pipe(Effect.orElseSucceed(() => []));
                      for (const execEntry of execEntries) {
                        if (execEntry.deleted > 0) continue;
                        if (isEntryMachineOverridden(overrideSet, "provider-exec", execEntry.key)) {
                          continue;
                        }
                        const localInstance =
                          settings.providerInstances[execEntry.key as ProviderInstanceId];
                        if (providerInstanceHasLocalExecConfig(execEntry.key, localInstance)) {
                          continue;
                        }
                        const approval = yield* ledger
                          .getApproval("provider-exec", execEntry.key)
                          .pipe(Effect.orElseSucceed(() => null));
                        const expectedHash = computeExecHash(
                          "provider-exec",
                          execEntry.key,
                          decodeEntryJsonPayload(execEntry.value),
                          execEntry.blobHashes,
                        );
                        if (approval === null || approval.execHash !== expectedHash) {
                          withheld.add(execEntry.key);
                        }
                      }
                      return withheld.size > 0
                        ? preserveWithheldProviderPoolMembers({
                            outgoingPools,
                            existingLedgerPools,
                            withheldProviderExecIds: withheld,
                          })
                        : outgoingPools;
                    },
                  ),
                }
              : {}),
            ...(exportOwnedSchedules !== undefined && localIdentityForDrift !== null
              ? {
                  listLocalScheduleIds: () =>
                    exportOwnedSchedules({
                      ownerMemberId: refreshedCtx.profile.memberId,
                      ownerLabel: localIdentityForDrift.label,
                      repoScopeKeyForProject: () => undefined,
                      memoryConsolidationTaskIds: new Set(),
                    }).pipe(
                      Effect.map((list) => new Set(list.map((item) => item.taskId))),
                      Effect.mapError(
                        (cause) =>
                          new ProfileSyncError({
                            reason: "storage_error",
                            detail: `Failed to list owned schedules: ${String(cause)}`,
                          }),
                      ),
                    ),
                }
              : {}),
            managedPolicySummary: policySummary,
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to run startup drift anti-entropy reconcile", {
                error,
              }).pipe(Effect.as(null)),
            ),
          )
        : null;
      const scheduleBreakerAttentionId = `schedule_drift_breaker:${refreshedCtx.profile.memberId}`;
      if (driftResult !== null && driftResult.scheduleBreakerBlocked) {
        yield* ledger
          .upsertAttention({
            id: scheduleBreakerAttentionId,
            ns: "schedule",
            key: refreshedCtx.profile.memberId,
            kind: "relay_gap",
            detailJson: encodeUnknownJsonSync({
              title: "Schedule cleanup paused",
              detail:
                "Local scheduled task store appeared empty while synced schedules exist. Verify scheduled tasks before removing fleet schedule replicas.",
            }),
            createdAt: nowIso,
          })
          .pipe(Effect.ignore);
      } else if (driftResult !== null && driftResult.scheduleScanSucceeded) {
        yield* ledger.deleteAttention(scheduleBreakerAttentionId).pipe(Effect.ignore);
      }
    }

    const lastCoverageEmittedAtMs = yield* Ref.get(lastCoverageEmittedAtMsRef);
    const shouldEmitCoverage =
      lastCoverageEmittedAtMs === 0 ||
      mergedEntries > 0 ||
      relayPulledEntries > 0 ||
      appliedCount > 0 ||
      upgradeBoundKeys.length > 0 ||
      reconcileOpts?.force === true ||
      nowMs - lastCoverageEmittedAtMs >= IDLE_COVERAGE_EMIT_INTERVAL_MS;
    if (shouldEmitCoverage) {
      yield* Effect.gen(function* () {
        const covState = yield* buildProjectionInputs(refreshedCtx);
        const covAttention = yield* computeAttentionList(refreshedCtx, covState);
        const cov = yield* computeCoverage(refreshedCtx, covState, covAttention);
        yield* emitCoverageMetrics(cov);
        yield* Ref.set(lastCoverageEmittedAtMsRef, nowMs);
      }).pipe(Effect.ignore);
    }

    const finishedAtMs = yield* Clock.currentTimeMillis;
    const reconcileOutcome =
      totalFailures === 0 ? "ok" : totalFailures < totalAttempts ? "partial" : "failed";
    yield* FeatureMetrics.sample(
      FeatureMetrics.profileSyncReconcileMs,
      Math.max(0, finishedAtMs - nowMs),
      { outcome: reconcileOutcome },
    );

    const prevLastReconciledAt = yield* Ref.get(lastReconciledAtRef);
    const didSyncWork =
      prevLastReconciledAt === null ||
      syncedPeers > 0 ||
      mergedEntries > 0 ||
      relayPullSucceeded ||
      relayPushed ||
      appliedCount > 0 ||
      reconcileOpts?.force === true;
    if (didSyncWork) {
      yield* Ref.set(lastReconciledAtRef, nowIso);
    }
    yield* Ref.set(firstReconcileRef, true);
    yield* Deferred.succeed(firstReconcileDeferred, undefined);

    yield* publishLocalMemberDigest(refreshedCtx).pipe(Effect.ignore);
    yield* ensurePersistentPeersIfActive(refreshedCtx).pipe(Effect.ignore);

    return {
      syncedPeers,
      mergedEntries,
      relayPulledEntries,
      relayPushed,
      appliedCount,
      pendingApprovalCount,
    } satisfies ProfileSyncReconcileResult;
  });

  const offerRoute = Effect.fn("ProfileSync.offerRoute")(function* (input: {
    readonly memberId: ProfileMemberId;
    readonly url: string;
    readonly ttlMs?: number;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* offerRoutes
      .offerRoute({
        memberId: input.memberId,
        url: input.url,
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
        nowMs,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("offerRoute")));
  });

  const getTransportContext = Effect.fn("ProfileSync.getTransportContext")(function* () {
    if (managedCapabilityDenial(policySummary, "profileSync") !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncSessions, {
        transport: "direct",
        outcome: "policy_denied",
      });
      return null;
    }
    const ctx = yield* loadActiveContext();
    if (ctx === null) return null;

    const activePipePeers = new Set<ProfileMemberId>();
    const trackedSessionRegistry: typeof sessionRegistry = {
      ...sessionRegistry,
      register: (record) => {
        const result = sessionRegistry.register(record);
        lastTransportByMember.set(
          record.memberId,
          activePipePeers.has(record.memberId) ? "pipe" : "direct",
        );
        lastSyncedAtByMember.set(record.memberId, isoFromMs(record.connectedAtMs));
        return result;
      },
      registerWithChallenge: (record, challengeOpts) =>
        sessionRegistry.registerWithChallenge(record, challengeOpts).pipe(
          Effect.tap((result) =>
            result.superseded
              ? Effect.void
              : Effect.sync(() => {
                  lastTransportByMember.set(
                    record.memberId,
                    activePipePeers.has(record.memberId) ? "pipe" : "direct",
                  );
                  lastSyncedAtByMember.set(record.memberId, isoFromMs(record.connectedAtMs));
                }),
          ),
        ),
    };
    let sawInboundPull = false;
    let sawInboundDigestReconcile = false;
    const inboundLedger: ProfileLedger["Service"] = {
      ...ledger,
      mergeEntry: (entry, mergeOpts) =>
        ledger
          .mergeEntry(entry, mergeOpts)
          .pipe(
            Effect.tap((outcome) =>
              outcome.outcome === "applied" ? scheduleCoalescedInboundProjection() : Effect.void,
            ),
          ),
      mergeBatch: (entries, mergeOpts) =>
        ledger
          .mergeBatch(entries, mergeOpts)
          .pipe(
            Effect.tap((outcomes) =>
              outcomes.some((outcome) => outcome.outcome === "applied")
                ? scheduleCoalescedInboundProjection()
                : Effect.void,
            ),
          ),
      applyWithdrawWithReplacements: (withdrawal, withdrawOpts) =>
        ledger
          .applyWithdrawWithReplacements(withdrawal, withdrawOpts)
          .pipe(
            Effect.tap((result) =>
              result.applied ? scheduleCoalescedInboundProjection() : Effect.void,
            ),
          ),
      putBlob: (bytes, nowMs) =>
        ledger.putBlob(bytes, nowMs).pipe(Effect.tap(() => scheduleCoalescedInboundProjection())),
      setCursor: (memberId, feedSeq) =>
        ledger.setCursor(memberId, feedSeq).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              sawInboundPull = true;
            }),
          ),
        ),
      computeNamespaceDigests: () =>
        ledger.computeNamespaceDigests().pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (sawInboundPull) {
                sawInboundDigestReconcile = true;
              }
            }),
          ),
        ),
      listEntries: (ns) =>
        ledger
          .listEntries(ns)
          .pipe(
            Effect.tap(() =>
              ns === undefined && sawInboundDigestReconcile
                ? Ref.set(inboundSyncCompletedSinceJoinRef, true)
                : Effect.void,
            ),
          ),
    };
    const trackedPipeHub: ProfilePipeHub = {
      ...pipeHub,
      runServerPipe: (stream, peerMemberId, pipeLedger, keys, pipeOpts) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            activePipePeers.add(peerMemberId);
          }),
          () =>
            pipeHub.runServerPipe(stream, peerMemberId, pipeLedger, keys, pipeOpts).pipe(
              Effect.tap(() => Ref.set(inboundSyncCompletedSinceJoinRef, true)),
              Effect.tap(() =>
                Clock.currentTimeMillis.pipe(
                  Effect.tap((ms) =>
                    Effect.sync(() => {
                      lastTransportByMember.set(peerMemberId, "pipe");
                      lastSyncedAtByMember.set(peerMemberId, isoFromMs(ms));
                    }),
                  ),
                ),
              ),
            ),
          () =>
            Effect.sync(() => {
              activePipePeers.delete(peerMemberId);
            }),
        ),
    };

    return {
      ledger: inboundLedger,
      keys: ctx.keys,
      sessionOptions: {
        ...buildSessionOptions(),
        sessionRegistry: trackedSessionRegistry,
      },
      pipeHub: trackedPipeHub,
      profileId: ctx.profile.profileId,
    } satisfies ProfileSyncTransportContext;
  });

  const configureRelay = Effect.fn("ProfileSync.configureRelay")(function* (input: {
    readonly config: ProfileRelayConfig | null;
    readonly credentials?: RelayS3Credentials;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);

    const prevFolderPath =
      (yield* Ref.get(localRelayFolderPathRef)) ??
      (yield* readSecretString(SECRET_RELAY_FOLDER_PATH));
    const prevS3Entry = yield* ledger
      .getEntry("relay", "s3")
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getRelayS3")));
    const prevS3 = parseS3RelayEntryPayload(prevS3Entry);
    const prevTargetKey =
      prevFolderPath !== null && prevFolderPath.trim().length > 0
        ? `folder:${prevFolderPath.trim()}`
        : prevS3 !== null && prevS3.enabled
          ? `s3:${prevS3.endpoint}|${prevS3.bucket}|${prevS3.region}|${prevS3.prefix}`
          : "none";

    if (input.config === null || !input.config.enabled) {
      cachedRelay = null;
      yield* Ref.set(localRelayFolderPathRef, null);
      yield* Ref.set(localRelayS3CredsRef, null);
      yield* removeSecret(SECRET_RELAY_FOLDER_PATH);
      yield* removeSecret(SECRET_RELAY_S3_CREDS);
      if (prevTargetKey !== "none") {
        yield* resetRelaySyncState();
      } else {
        yield* Ref.set(lastRelayWarningRef, undefined);
      }
      if (prevS3Entry !== null && prevS3Entry.deleted === 0) {
        yield* ledger
          .authorEntry({
            ns: "relay",
            key: "s3",
            value: null,
            deleted: 1,
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("disableRelayS3")));
      }
      return { configured: false, relay: null };
    }

    yield* assertPolicyAllows("profileSyncRelay");

    if (input.config.kind === "folder") {
      const localPath = input.config.localPath?.trim() ?? "";
      if (localPath.length === 0) {
        return yield* new ProfileSyncError({
          reason: "invalid_input",
          detail: "Folder relay requires a non-empty localPath.",
        });
      }
      const nextTargetKey = `folder:${localPath}`;
      if (prevTargetKey !== nextTargetKey) {
        yield* resetRelaySyncState();
      }
      cachedRelay = null;
      yield* Ref.set(localRelayFolderPathRef, localPath);
      yield* writeSecretString(SECRET_RELAY_FOLDER_PATH, localPath);
      return {
        configured: true,
        relay: {
          kind: "folder" as const,
          enabled: true,
          localPath,
          lastSyncedAt: yield* Ref.get(lastRelaySyncedAtRef),
        },
      };
    }

    // Validate S3 endpoint against SSRF and plaintext rules before storing or syncing.
    yield* validateS3RelayEndpoint(input.config.endpoint, options.s3ValidationOptions).pipe(
      Effect.tapError((error) =>
        error.reason === "ssrf_blocked"
          ? FeatureMetrics.count(FeatureMetrics.profileSyncRelayOps, {
              backend: "s3",
              action: "push",
              outcome: "ssrf_blocked",
            })
          : Effect.void,
      ),
      Effect.mapError(mapCauseToProfileSyncError("validateS3RelayEndpoint")),
    );

    const nextTargetKey = `s3:${input.config.endpoint}|${input.config.bucket}|${input.config.region}|${input.config.prefix}`;
    if (prevTargetKey !== nextTargetKey) {
      yield* resetRelaySyncState();
    }

    // Clear any local folder relay override so S3 becomes the active relay backend.
    cachedRelay = null;
    yield* Ref.set(localRelayFolderPathRef, null);
    yield* removeSecret(SECRET_RELAY_FOLDER_PATH);

    if (input.credentials !== undefined) {
      yield* Ref.set(localRelayS3CredsRef, input.credentials);
      yield* writeSecretString(
        SECRET_RELAY_S3_CREDS,
        encodeRelayS3CredentialsJson(input.credentials),
      );
    }

    const payload = {
      kind: "s3" as const,
      enabled: true,
      endpoint: input.config.endpoint,
      bucket: input.config.bucket,
      region: input.config.region,
      prefix: input.config.prefix,
      forcePathStyle: input.config.forcePathStyle,
    };
    const encoded = encodeEntryJsonPayload(payload);
    yield* ledger
      .authorEntry({
        ns: "relay",
        key: "s3",
        value: encoded,
        wallNowMs,
        signPrivDer: ctx.keys.signPrivDer,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("authorRelayS3")));
    yield* countAuthoredItems([{ ns: "relay" }]);

    yield* ledger
      .putApproval({
        ns: "relay",
        key: "s3",
        execHash: computeExecHash("relay", "s3", payload, []),
        snapshot: encoded,
        approvedAt: nowIso,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("approveOwnRelayS3")));

    if (input.credentials !== undefined) {
      yield* publishLocalCredentials(ctx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to sync S3 relay credentials to profile", { error }),
        ),
      );
    }

    return {
      configured: true,
      relay: {
        kind: "s3" as const,
        enabled: true,
        endpoint: payload.endpoint,
        bucket: payload.bucket,
        region: payload.region,
        prefix: payload.prefix,
        forcePathStyle: payload.forcePathStyle,
        lastSyncedAt: yield* Ref.get(lastRelaySyncedAtRef),
      },
    };
  });

  const approvalRestoreNs = (ns: string): string =>
    ns === "skill" ? SKILL_ROLLBACK_NS : `${APPROVAL_ROLLBACK_NS_PREFIX}${ns}`;

  const approveSingleInContext = Effect.fn("ProfileSync.approveSingleInContext")(function* (
    input: {
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
    },
    wallNowMs: number,
  ) {
    if (!isClassBApprovalTarget(input.ns, input.key)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: `${input.ns}/${input.key} is not a Class B approval target.`,
      });
    }
    const entry = yield* ledger
      .getEntry(input.ns, input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getEntryForApprove")));
    if (entry === null || entry.deleted > 0) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `No pending synced entry found for ${input.ns}/${input.key}.`,
      });
    }

    const payload = decodeEntryJsonPayload(entry.value);
    const actualExecHash = computeExecHash(entry.ns, entry.key, payload, entry.blobHashes);
    if (actualExecHash !== input.execHash) {
      return yield* new ProfileSyncError({
        reason: "approval_mismatch",
        detail: `Approval exec_hash mismatch for ${input.ns}/${input.key}; inspect the latest diff before approving.`,
      });
    }

    const nowIso = isoFromMs(wallNowMs);
    const previousApproval = yield* ledger
      .getApproval(input.ns, input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getPreviousApproval")));

    if (previousApproval !== null && previousApproval.execHash !== actualExecHash) {
      const diffSummary =
        input.ns === "skill"
          ? summarizeSkillManifestDiff("Approved", previousApproval.snapshot, entry.value)
          : `Approved update to ${input.ns}/${input.key}`;
      yield* ledger
        .appendSettingsRestoreLog({
          id: randomId(input.ns === "skill" ? "skill-rb" : "appr-rb", 8),
          ns: approvalRestoreNs(input.ns),
          key: input.key,
          prevValue: previousApproval.snapshot,
          replacedAt: nowIso,
          byMemberId: entry.originMemberId,
          diffSummary,
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("recordApprovalRollback")));
    }

    if (input.ns === "skill") {
      rolledBackSkillContentHashBySlug.delete(input.key);
    }

    // Clear any prior local rejection so the newly approved revision projects immediately.
    yield* ledger
      .deleteLocalDecision("rejected_approval", `${input.ns}/${input.key}`)
      .pipe(Effect.ignore);

    yield* ledger
      .putApproval({
        ns: input.ns,
        key: input.key,
        execHash: actualExecHash,
        snapshot: entry.value ?? new Uint8Array(),
        approvedAt: nowIso,
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("putApproval")));
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
      decision: "approved",
      namespace: FeatureMetrics.profileSyncApprovalNamespace(input.ns),
    });

    return { approved: true as const, ns: input.ns, key: input.key, execHash: actualExecHash };
  });

  const approve = Effect.fn("ProfileSync.approve")(function* (input: {
    readonly ns: string;
    readonly key: string;
    readonly execHash: string;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const result = yield* approveSingleInContext(input, wallNowMs);
    yield* runProjection(ctx);
    return result;
  });

  const approveBatch = Effect.fn("ProfileSync.approveBatch")(function* (input: {
    readonly items: ReadonlyArray<{
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
    }>;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const results: Array<{
      readonly ns: string;
      readonly key: string;
      readonly execHash: string;
      readonly ok: boolean;
      readonly error?: string;
    }> = [];
    let approvedCount = 0;
    let failedCount = 0;
    for (const item of input.items) {
      const res = yield* Effect.result(approveSingleInContext(item, wallNowMs));
      if (res._tag === "Success") {
        approvedCount += 1;
        results.push({
          ns: item.ns,
          key: item.key,
          execHash: res.success.execHash,
          ok: true,
        });
      } else {
        failedCount += 1;
        results.push({
          ns: item.ns,
          key: item.key,
          execHash: item.execHash,
          ok: false,
          error: res.failure.message,
        });
      }
    }
    if (approvedCount > 0) {
      yield* runProjection(ctx);
    }
    return { results, approvedCount, failedCount };
  });

  const rejectSingleInContext = Effect.fn("ProfileSync.rejectSingleInContext")(function* (
    input: {
      readonly ns: string;
      readonly key: string;
      readonly execHash?: string;
    },
    wallNowMs: number,
  ) {
    if (!isClassBApprovalTarget(input.ns, input.key)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: `${input.ns}/${input.key} is not a Class B approval target.`,
      });
    }
    const entry = yield* ledger
      .getEntry(input.ns, input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getEntryForReject")));
    if (entry === null || entry.deleted > 0) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `No pending synced entry found for ${input.ns}/${input.key}.`,
      });
    }
    const payload = decodeEntryJsonPayload(entry.value);
    const actualExecHash = computeExecHash(entry.ns, entry.key, payload, entry.blobHashes);
    if (input.execHash !== undefined && input.execHash !== actualExecHash) {
      return yield* new ProfileSyncError({
        reason: "approval_mismatch",
        detail: `Rejection exec_hash mismatch for ${input.ns}/${input.key}; inspect the latest revision first.`,
      });
    }
    const targetExecHash = actualExecHash;
    yield* ledger
      .setLocalDecision({
        kind: "rejected_approval",
        targetId: `${input.ns}/${input.key}`,
        decision: encodeUnknownJsonSync({ execHash: targetExecHash }),
        decidedAt: isoFromMs(wallNowMs),
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("rejectApproval")));
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
      decision: "rejected",
      namespace: FeatureMetrics.profileSyncApprovalNamespace(input.ns),
    });
    return {
      rejected: true as const,
      ns: input.ns,
      key: input.key,
      execHash: targetExecHash,
    };
  });

  const rejectApproval = Effect.fn("ProfileSync.rejectApproval")(function* (input: {
    readonly ns: string;
    readonly key: string;
    readonly execHash?: string;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const result = yield* rejectSingleInContext(input, wallNowMs);
    yield* runProjection(ctx);
    return result;
  });

  const rejectBatch = Effect.fn("ProfileSync.rejectBatch")(function* (input: {
    readonly items: ReadonlyArray<{
      readonly ns: string;
      readonly key: string;
      readonly execHash?: string;
    }>;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    const results: Array<{
      readonly ns: string;
      readonly key: string;
      readonly execHash?: string;
      readonly ok: boolean;
      readonly error?: string;
    }> = [];
    let rejectedCount = 0;
    let failedCount = 0;
    for (const item of input.items) {
      const res = yield* Effect.result(rejectSingleInContext(item, wallNowMs));
      if (res._tag === "Success") {
        rejectedCount += 1;
        results.push({
          ns: item.ns,
          key: item.key,
          ...(res.success.execHash !== undefined ? { execHash: res.success.execHash } : {}),
          ok: true,
        });
      } else {
        failedCount += 1;
        results.push({
          ns: item.ns,
          key: item.key,
          ...(item.execHash !== undefined ? { execHash: item.execHash } : {}),
          ok: false,
          error: res.failure.message,
        });
      }
    }
    if (rejectedCount > 0) {
      yield* runProjection(ctx);
    }
    return { results, rejectedCount, failedCount };
  });

  const trustSkillOrigin = Effect.fn("ProfileSync.trustSkillOrigin")(function* (input: {
    readonly skillSlug: string;
    readonly originMemberId: ProfileMemberId;
    readonly enabled: boolean;
  }) {
    const ctx = yield* requireActiveContext();
    const originSignPubHex = resolveMemberSignPubHex(ctx.roster, input.originMemberId);
    if (originSignPubHex === null) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: `Member ${input.originMemberId} has no known signing key in this profile.`,
      });
    }

    if (!input.enabled) {
      yield* ledger
        .revokeSkillAutoAccept(input.skillSlug, originSignPubHex)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("revokeSkillAutoAccept")));
      return { skillSlug: input.skillSlug, originSignPubHex, enabled: false };
    }

    yield* assertPolicyAllows("profileSyncSkillAutoAccept");

    // Never allow auto-accept before an explicit manual install approval exists locally.
    const existingApproval = yield* ledger
      .getApproval("skill", input.skillSlug)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("checkSkillApproval")));
    if (existingApproval === null) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `Skill "${input.skillSlug}" must be manually approved once before enabling update auto-accept.`,
      });
    }

    if (
      ctx.profile.clockState === "ahead" ||
      clockOrEquivocationAlarmMemberIds.has(input.originMemberId)
    ) {
      return yield* new ProfileSyncError({
        reason: "clock_ahead",
        detail: "Cannot enable skill auto-accept while a clock or equivocation alarm is active.",
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    yield* ledger
      .grantSkillAutoAccept({
        skillSlug: input.skillSlug,
        originSignPubHex,
        grantedAt: isoFromMs(wallNowMs),
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("grantSkillAutoAccept")));

    return { skillSlug: input.skillSlug, originSignPubHex, enabled: true };
  });

  const listMemberExecTrust = Effect.fn("ProfileSync.listMemberExecTrust")(function* () {
    const ctx = yield* requireActiveContext();
    yield* ensureMemberExecTrustBootstrap(ctx);
    const policyDeniedReason = managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust");
    const rows = yield* ledger
      .listMemberExecTrust()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMemberExecTrust")));
    const grants: Array<ProfileSyncMemberExecTrustGrant> = [];
    for (const row of rows) {
      if (!ctx.roster.activeMembers.has(row.originMemberId)) continue;
      const label = ctx.roster.selfRecords.get(row.originMemberId)?.label;
      grants.push({
        originMemberId: row.originMemberId,
        originSignPubHex: row.originSignPubHex,
        ...(label !== undefined && label.trim().length > 0 ? { label: label.trim() } : {}),
        grantedAt: row.grantedAt as IsoDateTime,
      });
    }
    return {
      grants,
      ...(policyDeniedReason !== undefined ? { policyDeniedReason } : {}),
    } satisfies ProfileSyncListMemberExecTrustResult;
  });

  const setMemberExecTrust = Effect.fn("ProfileSync.setMemberExecTrust")(function* (input: {
    readonly originMemberId: ProfileMemberId;
    readonly enabled: boolean;
  }) {
    yield* assertPolicyAllows("profileSync");
    const ctx = yield* requireActiveContext();
    yield* ensureMemberExecTrustBootstrap(ctx);
    if (input.originMemberId === ctx.profile.memberId) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Cannot configure member execution trust for this machine itself.",
      });
    }
    const originSignPubHex = resolveMemberSignPubHex(ctx.roster, input.originMemberId);
    if (!input.enabled) {
      // Wait for any in-flight projection to drain before returning so revoked trust cannot
      // authorize writes after disable reports success.
      yield* projectionSemaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* ledger
            .revokeMemberExecTrust(input.originMemberId)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("revokeMemberExecTrust")));
          invalidatePeerTrustCache();
        }),
      );
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "revoked",
        namespace: "member",
      });
      return {
        originMemberId: input.originMemberId,
        originSignPubHex: originSignPubHex ?? "",
        enabled: false,
      };
    }

    const denied = managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust");
    if (denied !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "blocked_policy",
        namespace: "member",
      });
      return yield* new ProfileSyncError({ reason: "policy_denied", detail: denied });
    }
    if (!ctx.roster.activeMembers.has(input.originMemberId) || originSignPubHex === null) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: `Member ${input.originMemberId} is not an active member with a known signing key.`,
      });
    }
    if (
      ctx.profile.clockState === "ahead" ||
      clockOrEquivocationAlarmMemberIds.has(input.originMemberId) ||
      duplicateMemberIds.has(input.originMemberId)
    ) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "blocked_alarm",
        namespace: "member",
      });
      return yield* new ProfileSyncError({
        reason: "clock_ahead",
        detail:
          "Cannot grant member execution trust while a sync security or clock alarm is active.",
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    yield* ledger
      .grantMemberExecTrust({
        originMemberId: input.originMemberId,
        originSignPubHex,
        grantedAt: isoFromMs(wallNowMs),
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("grantMemberExecTrust")));
    invalidatePeerTrustCache();
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
      action: "granted",
      namespace: "member",
    });
    // Re-project immediately so pending non-boundary Class B entries from this member auto-apply.
    yield* runProjection(ctx).pipe(Effect.ignore);
    return {
      originMemberId: input.originMemberId,
      originSignPubHex,
      enabled: true,
    };
  });

  const resolvePeerLinkRuntimeModeCeiling = Effect.fn(
    "ProfileSync.resolvePeerLinkRuntimeModeCeiling",
  )(function* (input: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly label?: string | undefined;
  }): Effect.fn.Return<RuntimeMode | undefined> {
    let snapshot = cachedPeerTrustSnapshot;
    if (snapshot === null) {
      const ctxRes = yield* Effect.result(loadActiveContext());
      if (ctxRes._tag === "Failure") {
        // Fail closed when profile activity is active or unknown (`null`).
        const active = yield* Ref.get(activeProfileRef);
        return active !== false ? "auto" : undefined;
      }
      const ctx = ctxRes.success;
      if (ctx === null) return undefined;
      yield* ensureMemberExecTrustBootstrap(ctx);
      const grantsRes = yield* Effect.result(ledger.listMemberExecTrust());
      if (grantsRes._tag === "Failure") {
        return "auto";
      }
      const memberByEnvId = new Map<string, ProfileMemberId>();
      for (const identity of ctx.roster.identities.values()) {
        memberByEnvId.set(identity.environmentId, identity.memberId);
      }
      const membersByLabel = new Map<string, Array<ProfileMemberId>>();
      for (const [memberId, selfRec] of ctx.roster.selfRecords) {
        const normalized = selfRec.label.trim().toLowerCase();
        if (normalized.length === 0) continue;
        const list = membersByLabel.get(normalized) ?? [];
        list.push(memberId);
        membersByLabel.set(normalized, list);
      }
      const peerEnvIdByLabel = new Map<string, EnvironmentId>();
      if (Option.isSome(peerLinksOpt)) {
        const links = yield* peerLinksOpt.value.list.pipe(Effect.orElseSucceed(() => []));
        const labelCounts = new Map<string, number>();
        for (const link of links) {
          const normalized = link.label.trim().toLowerCase();
          if (normalized.length === 0) continue;
          labelCounts.set(normalized, (labelCounts.get(normalized) ?? 0) + 1);
        }
        for (const link of links) {
          const normalized = link.label.trim().toLowerCase();
          if (normalized.length > 0 && labelCounts.get(normalized) === 1) {
            peerEnvIdByLabel.set(normalized, link.environmentId);
          }
        }
      }
      const trustedMemberIds = new Set<ProfileMemberId>();
      for (const grant of grantsRes.success) {
        const pubHex = resolveMemberSignPubHex(ctx.roster, grant.originMemberId);
        if (pubHex !== null && grant.originSignPubHex.toLowerCase() === pubHex.toLowerCase()) {
          trustedMemberIds.add(grant.originMemberId);
        }
      }
      let hasUntrustedActiveMember = false;
      for (const activeId of ctx.roster.activeMembers) {
        if (activeId !== ctx.profile.memberId && !trustedMemberIds.has(activeId)) {
          hasUntrustedActiveMember = true;
          break;
        }
      }
      snapshot = {
        profileId: ctx.profile.profileId,
        selfMemberId: ctx.profile.memberId,
        clockState: ctx.profile.clockState,
        memberByEnvId,
        membersByLabel,
        peerEnvIdByLabel,
        trustedMemberIds,
        activeMembers: ctx.roster.activeMembers,
        hasUntrustedActiveMember,
      };
      cachedPeerTrustSnapshot = snapshot;
    }

    let matchedMemberId: ProfileMemberId | null = null;
    let matchedExternalNonProfilePeer = false;
    if (input.environmentId !== undefined) {
      matchedMemberId = snapshot.memberByEnvId.get(input.environmentId) ?? null;
      if (matchedMemberId === null) {
        matchedExternalNonProfilePeer = true;
      }
    }
    if (matchedMemberId === null && !matchedExternalNonProfilePeer && input.label !== undefined) {
      const strippedLabel = input.label
        .replace(/^Onicode · /u, "")
        .trim()
        .toLowerCase();
      if (strippedLabel.length > 0) {
        // Prefer immutable PeerLinks environmentId lookup so mutating `member/self.label` cannot
        // dodge trust clamping or DoS another member by colliding with its label.
        const peerEnvId = snapshot.peerEnvIdByLabel.get(strippedLabel);
        if (peerEnvId !== undefined) {
          const byPeerEnv = snapshot.memberByEnvId.get(peerEnvId);
          if (byPeerEnv !== undefined) {
            matchedMemberId = byPeerEnv;
          } else {
            matchedExternalNonProfilePeer = true;
          }
        }
        if (matchedMemberId === null && !matchedExternalNonProfilePeer) {
          const labelMatches = snapshot.membersByLabel.get(strippedLabel) ?? [];
          if (labelMatches.length === 1) {
            matchedMemberId = labelMatches[0]!;
          } else if (labelMatches.length > 1) {
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
              action: "delegation_clamped",
              namespace: "session",
            });
            return "auto";
          }
        }
      }
    }
    if (matchedExternalNonProfilePeer || matchedMemberId === snapshot.selfMemberId) {
      return undefined;
    }
    if (matchedMemberId === null) {
      // Fail closed when an unidentified linked peer connects while untrusted active profile
      // members exist (prevents bypassing clamps by renaming `member/self.label`).
      if (
        snapshot.hasUntrustedActiveMember ||
        managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust") !== undefined
      ) {
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
          action: "delegation_clamped",
          namespace: "session",
        });
        return "auto";
      }
      return undefined;
    }

    if (
      managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust") === undefined &&
      snapshot.activeMembers.has(matchedMemberId) &&
      snapshot.clockState !== "ahead" &&
      !clockOrEquivocationAlarmMemberIds.has(matchedMemberId) &&
      !duplicateMemberIds.has(matchedMemberId) &&
      snapshot.trustedMemberIds.has(matchedMemberId)
    ) {
      return undefined;
    }

    yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
      action: "delegation_clamped",
      namespace: "session",
    });
    return "auto";
  });

  const listMachineInstructions = Effect.fn("ProfileSync.listMachineInstructions")(function* () {
    const ctx = yield* requireActiveContext();
    const entries = yield* ledger
      .listEntries("instructions")
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMachineInstructions")));
    const result: Array<ProfileSyncMachineInstructionEntry> = [];
    for (const entry of entries) {
      if (entry.deleted > 0 || !entry.key.startsWith("machine/")) continue;
      if (entry.key !== `machine/${entry.originMemberId}`) continue;
      if (!ctx.roster.activeMembers.has(entry.originMemberId)) continue;
      const payload = decodeEntryJsonPayload(entry.value);
      const text =
        isRecord(payload) && typeof payload.text === "string"
          ? payload.text
          : typeof payload === "string"
            ? payload
            : "";
      if (text.trim().length === 0) continue;
      const rosterLabel = ctx.roster.selfRecords.get(entry.originMemberId)?.label;
      const payloadLabel =
        isRecord(payload) && typeof payload.label === "string" ? payload.label : undefined;
      const label =
        (rosterLabel ?? payloadLabel ?? entry.originMemberId).trim() || entry.originMemberId;
      result.push({
        memberId: entry.originMemberId,
        label,
        text,
        updatedAt: isoFromMs(entry.hlcWall),
        isSelf: entry.originMemberId === ctx.profile.memberId,
      });
    }
    result.sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return compareLex(a.label, b.label) || compareLex(a.memberId, b.memberId);
    });
    return { entries: result } satisfies ProfileSyncListMachineInstructionsResult;
  });

  const rollbackSkill = Effect.fn("ProfileSync.rollbackSkill")(function* (input: {
    readonly skillSlug: string;
  }) {
    yield* assertPolicyAllows("profileSync");
    yield* requireActiveContext();
    const restoreEntries = yield* ledger
      .listSettingsRestoreLog(SKILL_ROLLBACK_NS, input.skillSlug)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listSkillRestoreLog")));

    const candidate = restoreEntries.find((r) => r.prevValue !== null);
    if (candidate === undefined || candidate.prevValue === null) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `No previous approved snapshot recorded for skill "${input.skillSlug}".`,
      });
    }

    const payload = decodeEntryJsonPayload(candidate.prevValue);
    if (!isRecord(payload) || !Array.isArray(payload.manifest)) {
      return yield* new ProfileSyncError({
        reason: "storage_error",
        detail: `Stored rollback snapshot for skill "${input.skillSlug}" is malformed.`,
      });
    }

    const typedPayload = payload as unknown as SyncedSkillPayload;
    const blobHashes = typedPayload.manifest.map((f) => f.sha256);
    const execHash = computeExecHash("skill", input.skillSlug, typedPayload, blobHashes);
    const wallNowMs = yield* Clock.currentTimeMillis;

    // Rolling back pauses auto-accept for this skill and rejects the currently rolled-back ledger
    // revision locally so `member_exec_trust` does not immediately re-apply it on next projection.
    const currentSkillEntry = yield* ledger
      .getEntry("skill", input.skillSlug)
      .pipe(Effect.orElseSucceed(() => null));
    if (currentSkillEntry !== null && currentSkillEntry.deleted === 0) {
      const currentExecHash = computeExecHash(
        "skill",
        input.skillSlug,
        decodeEntryJsonPayload(currentSkillEntry.value),
        currentSkillEntry.blobHashes,
      );
      if (currentExecHash !== execHash) {
        yield* ledger
          .setLocalDecision({
            kind: "rejected_approval",
            targetId: `skill/${input.skillSlug}`,
            decision: encodeUnknownJsonSync({ execHash: currentExecHash }),
            decidedAt: isoFromMs(wallNowMs),
          })
          .pipe(Effect.ignore);
      }
    }
    yield* ledger
      .revokeSkillAutoAccept(input.skillSlug)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("revokeSkillAutoAcceptOnRollback")));
    yield* ledger
      .putApproval({
        ns: "skill",
        key: input.skillSlug,
        execHash,
        snapshot: candidate.prevValue,
        approvedAt: isoFromMs(wallNowMs),
      })
      .pipe(Effect.mapError(mapCauseToProfileSyncError("restoreSkillApproval")));

    // Keep skill rollback strictly local: pin rolled-back content hash locally and clear applied projection hash.
    rolledBackSkillContentHashBySlug.set(input.skillSlug, typedPayload.contentHash);
    yield* ledger.deleteAppliedProjectionHash("skill", input.skillSlug).pipe(Effect.ignore);
    if (hooks.applySkill !== undefined) {
      yield* hooks
        .applySkill({
          slug: input.skillSlug,
          payload: typedPayload,
          readBlob: (sha256) => ledger.getBlob(sha256).pipe(Effect.orElseSucceed(() => null)),
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("rollbackSkillApply")));
    }

    yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
      decision: "rolled_back",
      namespace: "skill",
    });

    return { rolledBack: true as const, skillSlug: input.skillSlug, execHash };
  });

  const revertEntry = Effect.fn("ProfileSync.revertEntry")(function* (input: {
    readonly ns: string;
    readonly key: string;
  }) {
    if (!isClassBApprovalTarget(input.ns, input.key)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: `${input.ns}/${input.key} is not a revertible Class B target.`,
      });
    }
    yield* assertPolicyAllows("profileSync");
    const ctx = yield* requireActiveContext();
    const overrideRows = yield* ledger
      .listMachineOverrideKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listOverridesForRevert")));
    const overrideSet = new Set(overrideRows.map((row) => `${row.ns}/${row.key}`));
    if (isEntryMachineOverridden(overrideSet, input.ns, input.key)) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: `Remove the local machine override on ${input.ns}/${input.key} before reverting.`,
      });
    }
    const restoreEntries = yield* ledger
      .listSettingsRestoreLog(approvalRestoreNs(input.ns), input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listApprovalRestoreLog")));
    const newest = restoreEntries[0];
    if (newest === undefined) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `No previous approved snapshot recorded for ${input.ns}/${input.key}.`,
      });
    }
    if (input.ns === "skill" && newest.prevValue !== null) {
      const res = yield* rollbackSkill({ skillSlug: input.key });
      return { reverted: true as const, ns: input.ns, key: input.key, execHash: res.execHash };
    }
    const wallNowMs = yield* Clock.currentTimeMillis;
    const nowIso = isoFromMs(wallNowMs);
    // First-time auto-installed entry (prevValue === null): 1-click revert removes it via tombstone.
    if (newest.prevValue === null) {
      const currentEntry = yield* ledger
        .getEntry(input.ns, input.key)
        .pipe(Effect.orElseSucceed(() => null));
      const currentPayload =
        currentEntry !== null ? decodeEntryJsonPayload(currentEntry.value) : null;
      if (isEntryPolicyLocked({ ns: input.ns, key: input.key }, currentPayload, policySummary)) {
        return yield* new ProfileSyncError({
          reason: "policy_denied",
          detail: `${input.ns}/${input.key} is locked by managed policy and cannot be reverted.`,
        });
      }
      yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* ledger
            .authorBatch({
              items: [{ ns: input.ns, key: input.key, value: null, deleted: 1 }],
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("authorRevertTombstone")));
          yield* ledger.deleteApproval(input.ns, input.key).pipe(Effect.ignore);
          yield* ledger
            .deleteLocalDecision("rejected_approval", `${input.ns}/${input.key}`)
            .pipe(Effect.ignore);
        }),
      );
      // Keep applied_projection_hashes intact so `repo-exec` and `issue-tracker-account`
      // tombstone guards recognize this entry as sync-materialized and clean it up locally.
      yield* runProjection(ctx);
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
        decision: "rolled_back",
        namespace: FeatureMetrics.profileSyncApprovalNamespace(input.ns),
      });
      return { reverted: true as const, ns: input.ns, key: input.key, execHash: "" };
    }
    const candidate = newest;
    const payload = decodeEntryJsonPayload(candidate.prevValue);
    if (isEntryPolicyLocked({ ns: input.ns, key: input.key }, payload, policySummary)) {
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: `${input.ns}/${input.key} is locked by managed policy and cannot be reverted.`,
      });
    }
    const blobHashes: ReadonlyArray<string> =
      isRecord(payload) && Array.isArray(payload.manifest)
        ? payload.manifest.flatMap((entry) =>
            isRecord(entry) && typeof entry.sha256 === "string" && entry.sha256.length > 0
              ? [entry.sha256]
              : [],
          )
        : [];
    const execHash = computeExecHash(input.ns, input.key, payload, blobHashes);
    yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* ledger
          .authorBatch({
            items: [
              {
                ns: input.ns,
                key: input.key,
                value: candidate.prevValue,
                ...(blobHashes.length > 0 ? { blobHashes } : {}),
              },
            ],
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("authorRevertEntry")));
        yield* ledger
          .putApproval({
            ns: input.ns,
            key: input.key,
            execHash,
            snapshot: candidate.prevValue!,
            approvedAt: nowIso,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("putRevertApproval")));
        yield* ledger
          .deleteLocalDecision("rejected_approval", `${input.ns}/${input.key}`)
          .pipe(Effect.ignore);
      }),
    );
    yield* ledger.deleteAppliedProjectionHash(input.ns, input.key).pipe(Effect.ignore);
    yield* runProjection(ctx);
    yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
      decision: "rolled_back",
      namespace: FeatureMetrics.profileSyncApprovalNamespace(input.ns),
    });
    return { reverted: true as const, ns: input.ns, key: input.key, execHash };
  });

  const discardFutureEntry = Effect.fn("ProfileSync.discardFutureEntry")(function* (input: {
    readonly ns: string;
    readonly key: string;
  }) {
    const ctx = yield* requireActiveContext();
    const entry = yield* ledger
      .getEntry(input.ns, input.key)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("getEntryForDiscardFuture")));
    if (entry === null) {
      return yield* new ProfileSyncError({
        reason: "approval_not_found",
        detail: `Entry ${input.ns}/${input.key} was not found.`,
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    if (
      entry.originMemberId === ctx.profile.memberId &&
      entry.originReplicaId === ctx.profile.replicaId &&
      isFutureClockEntry(entry, wallNowMs)
    ) {
      const measuredSkewMs = Math.max(0, entry.hlcWall - wallNowMs);
      yield* ledger
        .authorWithdrawWithReplacements({
          seqFrom: entry.originSeq,
          seqTo: entry.originSeq,
          wallNowMs,
          measuredSkewMs,
          signPrivDer: ctx.keys.signPrivDer,
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("withdrawFutureEntry")));
    } else {
      yield* ledger
        .setLocalDecision({
          kind: "discarded_future",
          targetId: `${input.ns}/${input.key}`,
          decision: encodeUnknownJsonSync({
            entryId: entry.entryId,
            originMemberId: entry.originMemberId,
            originReplicaId: entry.originReplicaId,
          }),
          decidedAt: isoFromMs(wallNowMs),
        })
        .pipe(Effect.mapError(mapCauseToProfileSyncError("recordDiscardedFuture")));
    }
    yield* ledger.deleteAttention(`held:future_clock:${input.ns}/${input.key}`).pipe(Effect.ignore);

    return { discarded: true as const, ns: input.ns, key: input.key };
  });

  const setMachineOverride = Effect.fn("ProfileSync.setMachineOverride")(function* (input: {
    readonly ns: string;
    readonly key: string;
    readonly enabled: boolean;
  }) {
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;

    if (input.enabled) {
      yield* ledger
        .setMachineOverrideKey(input.ns, input.key, isoFromMs(wallNowMs))
        .pipe(Effect.mapError(mapCauseToProfileSyncError("setMachineOverrideKey")));
    } else {
      yield* ledger
        .clearMachineOverrideKey(input.ns, input.key)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("clearMachineOverrideKey")));
      yield* ledger.deleteAppliedProjectionHash(input.ns, input.key).pipe(Effect.ignore);
      const clearedOverrideSet = new Set<string>([`${input.ns}/${input.key}`]);
      const appliedRows = yield* ledger
        .listAppliedProjectionHashes()
        .pipe(Effect.orElseSucceed(() => []));
      for (const row of appliedRows) {
        if (isEntryMachineOverridden(clearedOverrideSet, row.ns, row.key)) {
          yield* ledger.deleteAppliedProjectionHash(row.ns, row.key).pipe(Effect.ignore);
        }
      }
      yield* runProjection(ctx);
    }

    return { ns: input.ns, key: input.key, enabled: input.enabled };
  });

  const resetToShared = Effect.fn("ProfileSync.resetToShared")(function* (input: {
    readonly ns: string;
    readonly key: string;
  }) {
    return yield* setMachineOverride({ ns: input.ns, key: input.key, enabled: false });
  });

  const resetAllToShared = Effect.fn("ProfileSync.resetAllToShared")(function* () {
    yield* assertPolicyAllows("profileSync");
    const ctx = yield* requireActiveContext();
    const clearedCount = yield* ledger
      .clearAllMachineOverrideKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("clearAllMachineOverrideKeys")));
    yield* ledger.clearAppliedProjectionHashes().pipe(Effect.ignore);
    yield* runProjection(ctx, { resetUnlistedSharedToDefaults: true });
    return { clearedCount };
  });

  const setCredentialSync = Effect.fn("ProfileSync.setCredentialSync")(function* (input: {
    readonly enabled: boolean;
  }) {
    yield* assertPolicyAllows("profileSync");
    if (input.enabled) {
      yield* assertPolicyAllows("profileSyncCredentials");
    }
    const ctx = yield* requireActiveContext();
    const wallNowMs = yield* Clock.currentTimeMillis;
    // Serialize the flag + disable tombstones under publishSemaphore so an in-flight publish
    // cannot write fresh ciphertexts after disabling credential sync.
    yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* ledger
          .authorEntry({
            ns: PROFILE_NAMESPACE,
            key: PROFILE_CREDENTIAL_SYNC_KEY,
            value: encodeEntryJsonPayload({ enabled: input.enabled }),
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("setCredentialSync")));
        if (!input.enabled) {
          // Tombstone live credentials when disabling credential sync so ciphertexts don't linger or resurrect.
          const existingCreds = yield* ledger
            .listEntries(CREDENTIAL_NAMESPACE)
            .pipe(Effect.orElseSucceed(() => []));
          const tombstones: Array<AuthorBatchItem> = existingCreds
            .filter((entry) => entry.deleted === 0)
            .map((entry) => ({
              ns: CREDENTIAL_NAMESPACE,
              key: entry.key,
              value: null,
              deleted: 1,
            }));
          if (tombstones.length > 0) {
            yield* ledger
              .authorBatch({
                items: tombstones,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("tombstoneCredentialsOnDisable")));
            for (const item of tombstones) {
              yield* ledger.deleteAppliedProjectionHash(item.ns, item.key).pipe(Effect.ignore);
            }
          }
        }
      }),
    );
    if (input.enabled) {
      yield* publishLocalCredentials(ctx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to publish local credentials when enabling credential sync", {
            error,
          }),
        ),
      );
      yield* runProjection(ctx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to project synced credentials when enabling credential sync", {
            error,
          }),
        ),
      );
    }
    const syncedCredentialCount = yield* countLiveSyncedCredentials();
    return { enabled: input.enabled, syncedCredentialCount };
  });

  const setAlwaysOn = Effect.fn("ProfileSync.setAlwaysOn")(function* (
    input: ProfileSyncSetAlwaysOnInput,
  ) {
    yield* assertPolicyAllows("profileSync");

    return yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* assertPolicyAllows("profileSync");
        const ctx = yield* requireActiveContext();
        if (
          (input.expectedProfileId !== undefined &&
            ctx.profile.profileId !== input.expectedProfileId) ||
          (input.expectedMemberId !== undefined && ctx.profile.memberId !== input.expectedMemberId)
        ) {
          return yield* new ProfileSyncError({
            reason: "member_not_found",
            detail: "This machine's sync membership changed. Refresh and try again.",
          });
        }
        const existing = ctx.roster.selfRecords.get(ctx.profile.memberId);
        const currentExplicitRes = yield* loadExplicitAlwaysOn(ctx.profile.profileId);
        const currentExplicit = currentExplicitRes.ok ? currentExplicitRes.value : undefined;
        const wallNowMs = yield* Clock.currentTimeMillis;

        if (existing === undefined || existing.alwaysOn !== input.alwaysOn) {
          let nextSelf: {
            readonly label: string;
            readonly platform: ExecutionEnvironmentPlatform;
            readonly alwaysOn: boolean;
            readonly origins: ReadonlyArray<string>;
            readonly capabilities: ReadonlyArray<string>;
          };
          if (existing !== undefined) {
            nextSelf = {
              label: existing.label,
              platform: existing.platform,
              alwaysOn: input.alwaysOn,
              origins: [...existing.origins],
              capabilities:
                existing.capabilities !== undefined && existing.capabilities.length > 0
                  ? [...existing.capabilities]
                  : [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
            };
          } else {
            const identity = yield* resolveLocalIdentity();
            const origins = [
              ...new Set([
                ...(yield* loadExplicitOrigins(ctx.profile.profileId)),
                ...(yield* resolveAdvertisableOrigins(false)).origins,
              ]),
            ].sort(
              (left, right) =>
                rankOriginUrl(left) - rankOriginUrl(right) || compareLex(left, right),
            );
            nextSelf = {
              label: identity.label,
              platform: identity.platform,
              alwaysOn: input.alwaysOn,
              origins,
              capabilities: [PROFILE_SYNC_CAPABILITY_PERSISTENT_V1],
            };
          }
          yield* ledger
            .authorEntry({
              ns: MEMBER_NAMESPACE,
              key: memberSelfKey(ctx.profile.memberId),
              value: encodeMemberSelfValue(nextSelf),
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("setAlwaysOn")));
          invalidatePeerTrustCache();
        }

        // Persist the explicit user preference after authoring succeeds so uptime heuristics
        // never overwrite it, even when locking an already-matching auto-detected value.
        if (currentExplicit !== input.alwaysOn) {
          yield* persistExplicitAlwaysOn(ctx.profile.profileId, input.alwaysOn, wallNowMs);
        }

        return {
          profileId: ctx.profile.profileId,
          memberId: ctx.profile.memberId,
          alwaysOn: input.alwaysOn,
        } satisfies ProfileSyncSetAlwaysOnResult;
      }),
    );
  });

  const publishLocalCredentialsNow = Effect.fn("ProfileSync.publishLocalCredentialsNow")(
    function* () {
      if (isSyncDisabledByPolicy()) return { publishedCount: 0 };
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      const publishedCount = yield* publishLocalCredentials(ctx);
      return { publishedCount };
    },
  );

  const listMachineOverrides = Effect.fn("ProfileSync.listMachineOverrides")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) return [];
    return yield* ledger
      .listMachineOverrideKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMachineOverrideKeys")));
  });

  const readClientPrefs = Effect.fn("ProfileSync.readClientPrefs")(function* (
    input?: ProfileSyncReadClientPrefsInput,
  ) {
    const ctx = yield* loadActiveContext();
    if (ctx === null) {
      return {
        entries: {},
        deviceOverrides: {},
        feedSeq: 0,
      } satisfies ProfileSyncReadClientPrefsResult;
    }
    const clientInstallId = input?.clientInstallId?.trim();
    if (
      clientInstallId !== undefined &&
      clientInstallId.length > 0 &&
      !PROFILE_SYNC_CLIENT_INSTALL_ID_PATTERN.test(clientInstallId)
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Invalid clientInstallId.",
      });
    }

    const wallNowMs = yield* Clock.currentTimeMillis;
    const [profileEntries, legacyClientEntries, deviceEntries] = yield* Effect.all([
      ledger
        .listEntries(CLIENT_PREF_NAMESPACE)
        .pipe(Effect.mapError(mapCauseToProfileSyncError("listClientPrefs"))),
      ledger
        .listEntries("client")
        .pipe(Effect.mapError(mapCauseToProfileSyncError("listLegacyClientPrefs"))),
      clientInstallId !== undefined && clientInstallId.length > 0
        ? ledger
            .listEntries(CLIENT_DEVICE_NAMESPACE)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("listClientDevicePrefs")))
        : Effect.succeed([] as ReadonlyArray<SignedLedgerEntry>),
    ]);

    const entries: Record<string, ProfileSyncClientPrefEntry> = {};
    for (const entry of profileEntries) {
      if (validateClientPrefKey(entry.key) !== null) continue;
      const evaluated = evaluateProjectionDetailed({
        entry,
        wallNowMs,
        roster: ctx.roster,
        duplicateReplicaIds,
        duplicateMemberIds,
        managedPolicySummary: policySummary,
        localClockState: ctx.profile.clockState,
      });
      if (evaluated.held !== null) continue;
      const decodedValue = entry.deleted > 0 ? null : decodeEntryJsonPayload(entry.value);
      if (
        entry.deleted === 0 &&
        entry.key === "browserCustomSearchUrl" &&
        !isSyncableCustomSearchUrl(decodedValue)
      ) {
        continue;
      }
      setOwnRecordProperty(entries, entry.key, {
        value: decodedValue,
        ...(entry.deleted > 0 ? { deleted: true } : {}),
        hlcWall: entry.hlcWall,
        hlcCnt: entry.hlcCnt,
        originMemberId: entry.originMemberId,
      });
    }
    // Safe on-disk SQLite migration fallback: expose pre-upgrade `ns:"client"` shared rows until
    // superseded or tombstoned in `client-pref`.
    for (const entry of legacyClientEntries) {
      if (Object.hasOwn(entries, entry.key)) continue;
      if (entry.deleted > 0) continue;
      if (validateClientPrefKey(entry.key) !== null) continue;
      if (clientPrefScopeForKey(entry.key) !== "shared") continue;
      const evaluated = evaluateProjectionDetailed({
        entry,
        wallNowMs,
        roster: ctx.roster,
        duplicateReplicaIds,
        duplicateMemberIds,
        managedPolicySummary: policySummary,
        localClockState: ctx.profile.clockState,
      });
      if (evaluated.held !== null) continue;
      const decodedLegacyValue = decodeEntryJsonPayload(entry.value);
      if (
        entry.key === "browserCustomSearchUrl" &&
        !isSyncableCustomSearchUrl(decodedLegacyValue)
      ) {
        continue;
      }
      setOwnRecordProperty(entries, entry.key, {
        value: decodedLegacyValue,
        hlcWall: entry.hlcWall,
        hlcCnt: entry.hlcCnt,
        originMemberId: entry.originMemberId,
      });
    }

    const deviceOverrides: Record<string, ProfileSyncClientPrefEntry> = {};
    if (clientInstallId !== undefined && clientInstallId.length > 0) {
      const prefix = `${clientInstallId}/`;
      for (const entry of deviceEntries) {
        if (!entry.key.startsWith(prefix)) continue;
        const prefKey = entry.key.slice(prefix.length);
        if (prefKey.length === 0 || validateClientPrefKey(prefKey) !== null) continue;
        const evaluated = evaluateProjectionDetailed({
          entry,
          wallNowMs,
          roster: ctx.roster,
          duplicateReplicaIds,
          duplicateMemberIds,
          managedPolicySummary: policySummary,
          localClockState: ctx.profile.clockState,
        });
        if (evaluated.held !== null) continue;
        const decodedDeviceValue = entry.deleted > 0 ? null : decodeEntryJsonPayload(entry.value);
        if (
          entry.deleted === 0 &&
          prefKey === "browserCustomSearchUrl" &&
          !isSyncableCustomSearchUrl(decodedDeviceValue)
        ) {
          continue;
        }
        setOwnRecordProperty(deviceOverrides, prefKey, {
          value: decodedDeviceValue,
          ...(entry.deleted > 0 ? { deleted: true } : {}),
          hlcWall: entry.hlcWall,
          hlcCnt: entry.hlcCnt,
          originMemberId: entry.originMemberId,
        });
      }
    }

    return {
      entries,
      deviceOverrides,
      feedSeq: Math.max(0, ctx.profile.nextFeedSeq - 1),
    } satisfies ProfileSyncReadClientPrefsResult;
  });

  const writeClientPrefs = Effect.fn("ProfileSync.writeClientPrefs")(function* (
    input: ProfileSyncWriteClientPrefsInput,
  ) {
    yield* assertPolicyAllows("profileSync");
    if (input.entries.length > PROFILE_SYNC_CLIENT_PREF_MAX_BATCH) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: `Client preferences write batch exceeds the limit of ${PROFILE_SYNC_CLIENT_PREF_MAX_BATCH} items.`,
      });
    }
    const clientInstallId = input.clientInstallId?.trim();
    if (
      clientInstallId !== undefined &&
      clientInstallId.length > 0 &&
      !PROFILE_SYNC_CLIENT_INSTALL_ID_PATTERN.test(clientInstallId)
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Invalid clientInstallId.",
      });
    }

    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const ctx = yield* requireActiveContext();
        const [existingProfile, existingLegacyClient, existingDevice] = yield* Effect.all([
          ledger
            .listEntries(CLIENT_PREF_NAMESPACE)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("listExistingClientPrefs"))),
          ledger
            .listEntries("client")
            .pipe(Effect.mapError(mapCauseToProfileSyncError("listExistingLegacyClientPrefs"))),
          ledger
            .listEntries(CLIENT_DEVICE_NAMESPACE)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("listExistingClientDevicePrefs"))),
        ]);

        const projectedSizes = new Map<string, number>();
        const existingLiveKeys = new Set<string>();
        for (const entry of existingProfile) {
          if (entry.deleted === 0) {
            const composite = `${CLIENT_PREF_NAMESPACE}/${entry.key}`;
            projectedSizes.set(composite, entry.value?.byteLength ?? 0);
            existingLiveKeys.add(composite);
          }
        }
        for (const entry of existingLegacyClient) {
          if (entry.deleted === 0 && clientPrefScopeForKey(entry.key) === "shared") {
            const composite = `${CLIENT_PREF_NAMESPACE}/${entry.key}`;
            if (!existingLiveKeys.has(composite)) {
              existingLiveKeys.add(composite);
            }
          }
        }
        for (const entry of existingDevice) {
          if (entry.deleted === 0) {
            const composite = `${CLIENT_DEVICE_NAMESPACE}/${entry.key}`;
            projectedSizes.set(composite, entry.value?.byteLength ?? 0);
            existingLiveKeys.add(composite);
          }
        }

        const batch: Array<AuthorBatchItem> = [];
        const writtenKeys: Array<string> = [];
        let hasLiveWrite = false;

        for (const item of input.entries) {
          const keyError = validateClientPrefKey(item.key);
          if (keyError !== null) {
            return yield* new ProfileSyncError({
              reason: "invalid_input",
              detail: keyError,
            });
          }
          const scope = item.scope ?? "profile";
          if (
            scope === "device" &&
            (clientInstallId === undefined || clientInstallId.length === 0)
          ) {
            return yield* new ProfileSyncError({
              reason: "invalid_input",
              detail: `clientInstallId is required to write device-scoped preference "${item.key}".`,
            });
          }
          const targetNs = scope === "device" ? CLIENT_DEVICE_NAMESPACE : CLIENT_PREF_NAMESPACE;
          const targetKey = scope === "device" ? `${clientInstallId}/${item.key}` : item.key;
          const compositeKey = `${targetNs}/${targetKey}`;

          if (item.deleted === true) {
            projectedSizes.delete(compositeKey);
            if (existingLiveKeys.has(compositeKey)) {
              existingLiveKeys.delete(compositeKey);
              batch.push({
                ns: targetNs,
                key: targetKey,
                value: null,
                deleted: 1,
              });
              writtenKeys.push(item.key);
            }
          } else {
            if (item.key === "browserCustomSearchUrl" && !isSyncableCustomSearchUrl(item.value)) {
              return yield* new ProfileSyncError({
                reason: "invalid_input",
                detail:
                  'Client preference "browserCustomSearchUrl" contains embedded credentials and cannot be synced.',
              });
            }
            const encoded = encodeEntryJsonPayload(item.value ?? null);
            if (encoded.byteLength > PROFILE_SYNC_CLIENT_PREF_MAX_VALUE_BYTES) {
              return yield* new ProfileSyncError({
                reason: "invalid_input",
                detail: `Client preference "${item.key}" exceeds ${PROFILE_SYNC_CLIENT_PREF_MAX_VALUE_BYTES} bytes.`,
              });
            }
            hasLiveWrite = true;
            projectedSizes.set(compositeKey, encoded.byteLength);
            existingLiveKeys.add(compositeKey);
            batch.push({
              ns: targetNs,
              key: targetKey,
              value: encoded,
              deleted: 0,
            });
            writtenKeys.push(item.key);
          }
        }

        if (hasLiveWrite) {
          if (projectedSizes.size > PROFILE_SYNC_CLIENT_PREF_MAX_KEYS) {
            return yield* new ProfileSyncError({
              reason: "invalid_input",
              detail: `Client preferences exceed the limit of ${PROFILE_SYNC_CLIENT_PREF_MAX_KEYS} keys per profile.`,
            });
          }
          let totalBytes = 0;
          for (const size of projectedSizes.values()) {
            totalBytes += size;
          }
          if (totalBytes > PROFILE_SYNC_CLIENT_PREF_MAX_TOTAL_BYTES) {
            return yield* new ProfileSyncError({
              reason: "invalid_input",
              detail: `Client preferences exceed the total profile budget of ${PROFILE_SYNC_CLIENT_PREF_MAX_TOTAL_BYTES} bytes.`,
            });
          }
        }

        if (batch.length > 0) {
          const wallNowMs = yield* Clock.currentTimeMillis;
          yield* ledger
            .authorBatch({
              items: batch,
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("writeClientPrefs")));
          yield* countAuthoredItems(batch);
        }

        const updatedProfile = yield* rawLedger.getProfile().pipe(Effect.orElseSucceed(() => null));
        return {
          writtenKeys,
          feedSeq: updatedProfile !== null ? Math.max(0, updatedProfile.nextFeedSeq - 1) : 0,
        } satisfies ProfileSyncWriteClientPrefsResult;
      }),
    );
  });

  const subscribeClientPrefs = (
    input?: ProfileSyncSubscribeClientPrefsInput,
  ): Stream.Stream<ProfileSyncClientPrefsEvent, ProfileSyncError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(clientPrefsPubSub);
        const initial = yield* readClientPrefs(input);
        const lastFeedSeqByNs = new Map<string, number>();
        for (const ns of CLIENT_PREF_STREAM_NAMESPACES) {
          lastFeedSeqByNs.set(ns, initial.feedSeq);
        }
        const snapshotEvent: ProfileSyncClientPrefsEvent = {
          kind: "snapshot",
          namespaces: [...CLIENT_PREF_STREAM_NAMESPACES],
          feedSeq: initial.feedSeq,
          entries: initial.entries,
          deviceOverrides: initial.deviceOverrides,
        };
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.mapEffect(
            (signal): Effect.Effect<ProfileSyncClientPrefsEvent | null, ProfileSyncError> =>
              Effect.gen(function* () {
                const freshNamespaces = signal.namespaces.filter(
                  (ns) => signal.feedSeq > (lastFeedSeqByNs.get(ns) ?? 0),
                );
                if (freshNamespaces.length === 0) {
                  return null;
                }
                const includesPrefs = freshNamespaces.some((ns) =>
                  CLIENT_PREF_VALUE_NAMESPACES.has(ns),
                );
                if (!includesPrefs) {
                  for (const ns of freshNamespaces) {
                    lastFeedSeqByNs.set(ns, Math.max(lastFeedSeqByNs.get(ns) ?? 0, signal.feedSeq));
                  }
                  return {
                    kind: "changed",
                    namespaces: freshNamespaces,
                    feedSeq: signal.feedSeq,
                  } satisfies ProfileSyncClientPrefsEvent;
                }
                const fresh = yield* readClientPrefs(input);
                const prefFeedSeq = Math.max(signal.feedSeq, fresh.feedSeq);
                for (const ns of CLIENT_PREF_VALUE_NAMESPACES) {
                  lastFeedSeqByNs.set(ns, Math.max(lastFeedSeqByNs.get(ns) ?? 0, prefFeedSeq));
                }
                for (const ns of freshNamespaces) {
                  if (!CLIENT_PREF_VALUE_NAMESPACES.has(ns)) {
                    lastFeedSeqByNs.set(ns, Math.max(lastFeedSeqByNs.get(ns) ?? 0, signal.feedSeq));
                  }
                }
                return {
                  kind: "changed",
                  namespaces: freshNamespaces,
                  feedSeq: prefFeedSeq,
                  entries: fresh.entries,
                  deviceOverrides: fresh.deviceOverrides,
                } satisfies ProfileSyncClientPrefsEvent;
              }),
          ),
          Stream.filter((event): event is ProfileSyncClientPrefsEvent => event !== null),
        );
        return Stream.concat(Stream.make(snapshotEvent), updates);
      }),
    );

  const listMemberDigests = Effect.fn("ProfileSync.listMemberDigests")(function* () {
    const ctx = yield* loadActiveContext();
    if (ctx === null) {
      return { digests: [] } satisfies ProfileSyncListMemberDigestsResult;
    }
    const entries = yield* ledger
      .listEntries(MEMBER_DIGEST_NAMESPACE)
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMemberDigests")));
    const wallNowMs = yield* Clock.currentTimeMillis;
    const decodeDigest = Schema.decodeUnknownOption(ProfileSyncMemberDigest);
    const digests: Array<ProfileSyncMemberDigest> = [];
    for (const entry of entries) {
      if (entry.deleted > 0) continue;
      if (!ctx.roster.activeMembers.has(entry.originMemberId)) continue;
      const evaluated = evaluateProjectionDetailed({
        entry,
        wallNowMs,
        roster: ctx.roster,
        duplicateReplicaIds,
        duplicateMemberIds,
        managedPolicySummary: policySummary,
        localClockState: ctx.profile.clockState,
      });
      if (evaluated.held !== null) continue;
      const decoded = decodeDigest(decodeEntryJsonPayload(entry.value));
      if (Option.isSome(decoded) && decoded.value.memberId === entry.originMemberId) {
        digests.push(decoded.value);
      }
    }
    digests.sort((left, right) => compareLex(left.memberId, right.memberId));
    return { digests } satisfies ProfileSyncListMemberDigestsResult;
  });

  const refreshSelfOrigins = Effect.fn("ProfileSync.refreshSelfOrigins")(function* (opts?: {
    readonly fullResolve?: boolean;
  }) {
    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx === null) {
      return { updated: false, origins: [] as ReadonlyArray<string> };
    }
    return yield* syncSelfRecord(ctx, opts);
  });

  const vouchClientSession = Effect.fn("ProfileSync.vouchClientSession")(function* (
    input: ProfileSyncVouchClientSessionInput,
    caller: {
      readonly sessionId?: string;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    },
  ) {
    yield* assertPolicyAllows("profileSync");
    const linkedDenied = managedCapabilityDenial(policySummary, "linkedEnvironments");
    if (linkedDenied !== undefined) {
      return yield* new ProfileSyncError({ reason: "policy_denied", detail: linkedDenied });
    }
    if (
      Option.isSome(managedPolicyOpt) &&
      !ManagedLimits.allowsRemoteClients(managedPolicyOpt.value)
    ) {
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Managed policy prohibits remote client sessions.",
      });
    }
    const ctx = yield* requireActiveContext();
    if (input.targetMemberId === ctx.profile.memberId) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Cannot vouch a session for the local member itself.",
      });
    }
    if (!ctx.roster.activeMembers.has(input.targetMemberId)) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: `Target member ${input.targetMemberId} is not an active member of this profile.`,
      });
    }
    const targetIdentity = ctx.roster.identities.get(input.targetMemberId);
    if (targetIdentity === undefined) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: `Target member ${input.targetMemberId} has no identity record.`,
      });
    }

    const allowedCallerScopes = PROFILE_SYNC_VOUCHABLE_SCOPES.filter((scope) =>
      caller.scopes.includes(scope),
    );
    const requestedScopes =
      input.scopes !== undefined
        ? allowedCallerScopes.filter((scope) => input.scopes!.includes(scope))
        : allowedCallerScopes;
    if (requestedScopes.length === 0) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Caller holds no standard scopes eligible for a vouched session.",
      });
    }

    let rawLabel = input.clientLabel?.trim() ?? "";
    if (rawLabel.length === 0 && caller.sessionId !== undefined && Option.isSome(envAuthOpt)) {
      const sessions = yield* envAuthOpt.value.listSessions().pipe(Effect.orElseSucceed(() => []));
      const found = sessions.find((s) => s.sessionId === caller.sessionId);
      rawLabel = EnvironmentAuth.clientSessionLabel(found?.client);
    }
    const clientLabel =
      Array.from(rawLabel || "Onicode client")
        .slice(0, VOUCH_CLIENT_LABEL_MAX_LENGTH)
        .join("") || "Onicode client";

    const trimmedSourceSessionId = caller.sessionId?.trim();
    const nowMs = yield* Clock.currentTimeMillis;
    const voucher: ProfileSyncSessionVoucher = {
      v: 1,
      profileId: ctx.profile.profileId,
      voucherMemberId: ctx.profile.memberId,
      targetMemberId: input.targetMemberId,
      targetEnvironmentId: targetIdentity.environmentId,
      nonce: randomId("vch", 16),
      clientLabel,
      ...(trimmedSourceSessionId !== undefined && trimmedSourceSessionId.length > 0
        ? { sourceSessionId: trimmedSourceSessionId }
        : {}),
      scopes: requestedScopes,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + PROFILE_SYNC_SESSION_VOUCHER_TTL_MS,
    };
    const sig = signSessionVoucher(voucher, ctx.keys.signPrivDer);
    const selfOrigins = ctx.roster.selfRecords.get(input.targetMemberId)?.origins ?? [];
    const peerLinkOrigins = yield* resolvePeerLinkExtraUrls(
      input.targetMemberId,
      targetIdentity.environmentId,
    );
    const targetOrigins = [...new Set([...selfOrigins, ...peerLinkOrigins])].sort(
      (left, right) => rankOriginUrl(left) - rankOriginUrl(right) || compareLex(left, right),
    );

    return {
      voucher,
      signatureB64: bytesToBase64(sig),
      targetOrigins,
    } satisfies ProfileSyncVouchClientSessionResult;
  });

  const redeemSessionVoucher = Effect.fn("ProfileSync.redeemSessionVoucher")(function* (
    input: ProfileSyncVouchExchangeInput,
    exchangeOptions?: { readonly derivedClient?: AuthClientMetadata },
  ) {
    yield* assertPolicyAllows("profileSync");
    const linkedDenied = managedCapabilityDenial(policySummary, "linkedEnvironments");
    if (linkedDenied !== undefined) {
      return yield* new ProfileSyncError({ reason: "policy_denied", detail: linkedDenied });
    }
    if (
      Option.isSome(managedPolicyOpt) &&
      !ManagedLimits.allowsRemoteClients(managedPolicyOpt.value)
    ) {
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Managed policy prohibits remote client sessions.",
      });
    }
    const maxRuntimeMode = policySummary?.limits?.maxRuntimeMode;
    if (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access") {
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Managed policy restricts vouched client sessions.",
      });
    }
    if (Option.isNone(envAuthOpt)) {
      return yield* new ProfileSyncError({
        reason: "storage_error",
        detail: "Environment authentication service is unavailable.",
      });
    }
    const envAuth = envAuthOpt.value;
    const approvedAtRevocationCount = yield* envAuth.otherSessionRevocationCount;

    const ctx = yield* requireActiveContext();
    const localIdentity = yield* resolveLocalIdentity();
    const { voucher } = input;

    if (
      voucher.profileId !== ctx.profile.profileId ||
      voucher.targetMemberId !== ctx.profile.memberId ||
      voucher.targetEnvironmentId !== localIdentity.environmentId
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Session voucher does not match this environment or profile.",
      });
    }
    if (voucher.voucherMemberId === ctx.profile.memberId) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Self-vouched session grants are not accepted.",
      });
    }
    if (!ctx.roster.activeMembers.has(voucher.voucherMemberId)) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: "Voucher member is not an active member of this profile.",
      });
    }
    if (
      duplicateMemberIds.has(voucher.voucherMemberId) ||
      clockOrEquivocationAlarmMemberIds.has(voucher.voucherMemberId)
    ) {
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Voucher member has an active sync security alarm.",
      });
    }
    const voucherIdentity = ctx.roster.identities.get(voucher.voucherMemberId);
    if (voucherIdentity === undefined) {
      return yield* new ProfileSyncError({
        reason: "member_not_found",
        detail: "Voucher member public key is missing.",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (
      voucher.expiresAtMs <= voucher.issuedAtMs ||
      voucher.expiresAtMs - voucher.issuedAtMs > PROFILE_SYNC_SESSION_VOUCHER_TTL_MS ||
      voucher.issuedAtMs > nowMs + VOUCH_MAX_CLOCK_SKEW_MS ||
      nowMs > voucher.expiresAtMs
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Session voucher is expired or outside its validity window.",
      });
    }

    // Verify cryptographic signature BEFORE checking directional trust or emitting trust metrics
    // so unauthenticated/forged voucher requests cannot inflate `vouch_denied` telemetry.
    const sigBytes = tryBase64ToBytes(input.signatureB64);
    if (
      sigBytes === null ||
      !verifySessionVoucher(voucher, sigBytes, voucherIdentity.signPubKeyB64)
    ) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Session voucher signature verification failed.",
      });
    }

    if (ctx.profile.clockState === "ahead") {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "vouch_denied",
        namespace: "session",
      });
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Local clock-ahead security circuit breaker is active.",
      });
    }

    // Enforce directional receiver-local execution trust on session vouching so an untrusted
    // member (e.g., a newly joined laptop on an unmanaged profile, or any member under a managed
    // profile without `allowMemberExecTrust: true`) cannot mint sessions on this machine.
    yield* ensureMemberExecTrustBootstrap(ctx);
    const memberTrustDenial = managedCapabilityDenial(policySummary, "profileSyncMemberExecTrust");
    if (memberTrustDenial !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "vouch_denied",
        namespace: "session",
      });
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: memberTrustDenial,
      });
    }
    const trustGrants = yield* ledger
      .listMemberExecTrust()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("listMemberExecTrustForVouch")));
    const voucherPubHex = resolveMemberSignPubHex(ctx.roster, voucher.voucherMemberId);
    const matchingTrust = trustGrants.find(
      (grant) =>
        grant.originMemberId === voucher.voucherMemberId &&
        voucherPubHex !== null &&
        grant.originSignPubHex.toLowerCase() === voucherPubHex.toLowerCase(),
    );
    if (matchingTrust === undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncMemberExecTrust, {
        action: "vouch_denied",
        namespace: "session",
      });
      return yield* new ProfileSyncError({
        reason: "policy_denied",
        detail: "Voucher member is not trusted for automatic execution on this machine.",
      });
    }

    const grantedScopes = PROFILE_SYNC_VOUCHABLE_SCOPES.filter((scope) =>
      voucher.scopes.includes(scope),
    );
    if (grantedScopes.length === 0) {
      return yield* new ProfileSyncError({
        reason: "invalid_input",
        detail: "Session voucher carries no valid client scopes.",
      });
    }

    // Enforce single-use nonce durably in local_decisions so restarts cannot allow replays.
    yield* vouchNonceSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* pruneExpiredVouchNonces(nowMs);
        const existingNonce = yield* ledger
          .getLocalDecision(VOUCH_NONCE_DECISION_KIND, voucher.nonce)
          .pipe(Effect.mapError(mapCauseToProfileSyncError("checkVouchNonce")));
        if (existingNonce !== null) {
          return yield* new ProfileSyncError({
            reason: "invalid_input",
            detail: "Session voucher has already been redeemed.",
          });
        }
        yield* ledger
          .setLocalDecision({
            kind: VOUCH_NONCE_DECISION_KIND,
            targetId: voucher.nonce,
            decision: String(voucher.expiresAtMs),
            decidedAt: isoFromMs(nowMs),
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("recordVouchNonce")));
      }),
    );

    const voucherLabel =
      ctx.roster.selfRecords.get(voucher.voucherMemberId)?.label ?? voucher.voucherMemberId;
    const baseClient: AuthClientMetadata = exchangeOptions?.derivedClient ?? {
      ...(input.client?.os !== undefined ? { os: input.client.os } : {}),
      deviceType: input.client?.deviceType ?? "unknown",
    };
    const clientMeta: AuthClientMetadata = {
      ...baseClient,
      label: `${voucher.clientLabel} · vouched by ${voucherLabel}`,
    };
    const subject =
      voucher.sourceSessionId !== undefined && voucher.sourceSessionId.length > 0
        ? `${PROFILE_VOUCH_SESSION_SUBJECT_PREFIX}${voucher.voucherMemberId}:${voucher.sourceSessionId}`
        : `${PROFILE_VOUCH_SESSION_SUBJECT_PREFIX}${voucher.voucherMemberId}`;

    return yield* envAuth
      .issueAccessToken({
        subject,
        scopes: grantedScopes,
        client: clientMeta,
        approvedAtRevocationCount,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProfileSyncError({
              reason: "policy_denied",
              detail: "Failed to issue vouched client session.",
              cause,
            }),
        ),
      );
  });

  const exportBackup = Effect.fn("ProfileSync.exportBackup")(function* (input: {
    readonly passphrase: string;
  }) {
    const ctx = yield* requireActiveContext();
    const nowMs = yield* Clock.currentTimeMillis;
    const result = yield* exportProfileBackup(ledger, input.passphrase, {
      nowMs,
      profileName: ctx.profileName,
    }).pipe(Effect.mapError(mapCauseToProfileSyncError("exportBackup")));
    yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, result.bytes.byteLength, {
      direction: "sent",
      kind: "backup",
    });

    return {
      bytesBase64: bytesToBase64(result.bytes),
      entryCount: result.entryCount,
      blobCount: result.blobCount,
    };
  });

  const importBackup = Effect.fn("ProfileSync.importBackup")(function* (input: {
    readonly bytesBase64: string;
    readonly passphrase: string;
    readonly alwaysOn?: boolean;
    readonly origins?: ReadonlyArray<string>;
  }) {
    yield* assertPolicyAllows("profileSync");
    const existingCtx = yield* loadActiveContext();
    if (existingCtx !== null) {
      return yield* new ProfileSyncError({
        reason: "already_in_profile",
        detail: "Leave the current Sync Profile before importing a backup.",
      });
    }

    const keys = yield* crypto
      .ensureMemberKeys()
      .pipe(Effect.mapError(mapCauseToProfileSyncError("ensureMemberKeys")));
    const identity = yield* resolveLocalIdentity();
    const nowMs = yield* Clock.currentTimeMillis;
    const encryptedBytes = yield* Effect.try({
      try: () => base64ToBytes(input.bytesBase64),
      catch: (cause) =>
        new ProfileSyncError({
          reason: "backup_error",
          detail: "Backup archive is not valid base64.",
          cause,
        }),
    });

    const initialBackupAlwaysOn = input.alwaysOn ?? identity.alwaysOn;
    const imported = yield* selfRecordSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const res = yield* importProfileBackup(
          ledger,
          keys,
          identity.environmentId,
          identity.label,
          identity.platform,
          encryptedBytes,
          input.passphrase,
          {
            nowMs,
            ...(initialBackupAlwaysOn !== undefined ? { alwaysOn: initialBackupAlwaysOn } : {}),
            ...(input.origins !== undefined ? { origins: input.origins } : {}),
          },
        ).pipe(Effect.mapError(mapCauseToProfileSyncError("importBackup")));

        yield* persistExplicitOrigins(res.profile.profileId, input.origins ?? [], nowMs);
        yield* persistExplicitAlwaysOn(res.profile.profileId, input.alwaysOn ?? null, nowMs);
        cachedRelay = null;
        yield* resetVolatileProfileCaches;
        yield* Ref.set(detachedRef, false);
        yield* Ref.set(hasProjectedOnceRef, false);
        yield* Ref.set(remoteSchedulesHydratedRef, false);
        yield* Ref.set(lastProjectedFeedSeqRef, -1);
        if (res.profileName !== undefined) {
          yield* Ref.set(profileNameRef, res.profileName);
        }
        return res;
      }),
    );
    yield* FeatureMetrics.sample(FeatureMetrics.profileSyncBytes, encryptedBytes.byteLength, {
      direction: "received",
      kind: "backup",
    });

    const ctx = yield* requireActiveContext();
    // Imported Class B entries have zero local approvals, so projection holds them for approval.
    yield* runProjection(ctx);

    return {
      profileId: imported.profile.profileId,
      importedEntryCount: imported.importedEntryCount,
      importedBlobCount: imported.importedBlobCount,
    };
  });

  const isFirstReconcileCompleted: Effect.Effect<boolean> = Effect.gen(function* () {
    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx === null) return true;
    return yield* Ref.get(firstReconcileRef);
  });

  const awaitFirstReconcile = Effect.fn("ProfileSync.awaitFirstReconcile")(function* (
    timeoutMs: number = ScheduledTaskService.SCHEDULED_TASK_RECONCILE_GATE_TIMEOUT_MS,
  ) {
    const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
    if (ctx === null) return;
    if (yield* Ref.get(firstReconcileRef)) return;
    yield* Deferred.await(firstReconcileDeferred).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.asVoid,
    );
  });

  const isApplyingProjection: Effect.Effect<boolean> = Ref.get(applyingProjectionRef);

  const mcpOAuthCoordinator: McpClientOAuth.McpOAuthSyncCoordinatorShape = {
    shouldArmBackgroundRefresh: Effect.fn("ProfileSync.shouldArmMcpOAuthBackgroundRefresh")(
      function* (secretKey: string) {
        const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
        if (ctx === null) return true;
        if (!(yield* isCredentialSyncEnabled())) return true;
        const metaMap = yield* loadMcpOAuthMetaMap();
        const { owner } = resolveEffectiveMcpOAuthOwner(ctx, metaMap.get(secretKey));
        return owner === ctx.profile.memberId;
      },
    ),
    beforeOnDemandRefresh: Effect.fn("ProfileSync.beforeMcpOAuthOnDemandRefresh")(
      function* (input) {
        const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
        if (ctx === null) return "allow" as const;
        if (!(yield* isCredentialSyncEnabled())) return "allow" as const;
        const metaMap = yield* loadMcpOAuthMetaMap();
        const { owner } = resolveEffectiveMcpOAuthOwner(ctx, metaMap.get(input.secretKey));
        if (owner === ctx.profile.memberId) {
          return "allow" as const;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const ownerLastSyncedIso = lastSyncedAtByMember.get(owner);
        const ownerLastSyncedMs =
          ownerLastSyncedIso !== undefined ? Date.parse(ownerLastSyncedIso) : Number.NaN;
        const ownerRecentlyReachable =
          sessionRegistry.isMemberConnected(owner) ||
          (!Number.isNaN(ownerLastSyncedMs) &&
            nowMs - ownerLastSyncedMs < MCP_OAUTH_OWNER_REACHABLE_MS);
        // Never race a reachable owner (even on 401 while the owner's rotation may be in flight),
        // unless the token has stayed expired or deferred/refused past the idle-owner deadlock window.
        if (ownerRecentlyReachable) {
          if (input.refused || input.expiredMsAgo > 0) {
            const firstDeferredAt = mcpOAuthFirstDeferralByKey.get(input.secretKey) ?? nowMs;
            if (!mcpOAuthFirstDeferralByKey.has(input.secretKey)) {
              mcpOAuthFirstDeferralByKey.set(input.secretKey, firstDeferredAt);
            }
            const stalledMs = Math.max(input.expiredMsAgo, nowMs - firstDeferredAt);
            if (stalledMs < MCP_OAUTH_IDLE_OWNER_DEADLOCK_MS) {
              return "defer" as const;
            }
            mcpOAuthFirstDeferralByKey.delete(input.secretKey);
          } else {
            return "defer" as const;
          }
        } else if (!input.refused && input.expiredMsAgo < MCP_OAUTH_TAKEOVER_GRACE_MS) {
          return "defer" as const;
        }
        mcpOAuthFirstDeferralByKey.delete(input.secretKey);
        yield* FeatureMetrics.count(FeatureMetrics.profileSyncGrantRefreshGuard, {
          action: "takeover",
        });
        return "allow" as const;
      },
    ),
    onGrantRefreshed: Effect.fn("ProfileSync.onMcpOAuthGrantRefreshed")(function* (
      secretKey: string,
      tookOver: boolean,
    ) {
      const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
      if (ctx === null) return;
      if (!(yield* isCredentialSyncEnabled())) return;
      const nowMs = yield* Clock.currentTimeMillis;
      const metaMap = yield* loadMcpOAuthMetaMap();
      const existing = metaMap.get(secretKey);
      // Inspect decryptable ledger credential entries so fresh sign-ins or takeovers on a host
      // with missing/lagging local meta always bump strictly above the fleet's highest epoch.
      let ledgerMaxEpoch = 0;
      const credEntries = yield* ledger
        .listEntries(CREDENTIAL_NAMESPACE)
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of credEntries) {
        if (entry.deleted > 0) continue;
        const obj = decodeEntryJsonPayload(entry.value);
        if (!isEncryptedCredentialEnvelope(obj)) continue;
        const dec = decryptCredentialEnvelope({
          profileId: ctx.profile.profileId,
          key: entry.key,
          envelope: obj,
          recipientMemberId: ctx.profile.memberId,
          recipientEncPrivDer: ctx.keys.encPrivDer,
        });
        if (dec._tag !== "Success") continue;
        const parsed = parseSyncedCredentialPayload(dec.success);
        if (
          parsed !== null &&
          parsed.kind === "mcp-oauth" &&
          mcpClientOAuthSecretName(parsed.serverName, parsed.url) === secretKey
        ) {
          ledgerMaxEpoch = Math.max(ledgerMaxEpoch, parsed.epoch ?? 0);
        }
      }
      const baseEpoch = Math.max(existing?.epoch ?? 0, ledgerMaxEpoch);
      const claimingOwnership = tookOver || existing?.refresherMemberId !== ctx.profile.memberId;
      const nextEpoch = claimingOwnership ? baseEpoch + 1 : Math.max(1, baseEpoch);
      const nextRefresher = ctx.profile.memberId;
      yield* saveMcpOAuthMeta(secretKey, {
        refresherMemberId: nextRefresher,
        epoch: nextEpoch,
        updatedAtMs: nowMs,
      });
      yield* publishLocalCredentials(ctx).pipe(Effect.ignore);
    }),
    allowForgetOnRejectedRefresh: Effect.fn("ProfileSync.allowForgetMcpOAuthOnRejectedRefresh")(
      function* (secretKey: string) {
        const ctx = yield* loadActiveContext().pipe(Effect.orElseSucceed(() => null));
        if (ctx === null) return true;
        if (!(yield* isCredentialSyncEnabled())) return true;
        const metaMap = yield* loadMcpOAuthMetaMap();
        const { owner } = resolveEffectiveMcpOAuthOwner(ctx, metaMap.get(secretKey));
        return owner === ctx.profile.memberId;
      },
    ),
  };

  const publishLocalSettingsChange = Effect.fn("ProfileSync.publishLocalSettingsChange")(
    function* (input: {
      readonly rawStoredSettings?: Readonly<Record<string, unknown>>;
      readonly userSettings: ServerSettings;
      readonly previousUserSettings?: ServerSettings;
      readonly credentialUserSettings?: ServerSettings;
      readonly explicitlyChangedKeys?: ReadonlySet<string>;
      readonly absentOnly?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0 };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      const publishedCount = yield* publishLocalSettingsItems(ctx, {
        ...(input.rawStoredSettings !== undefined
          ? { rawStoredSettings: input.rawStoredSettings }
          : {}),
        userSettings: input.userSettings,
        ...(input.previousUserSettings !== undefined
          ? { previousUserSettings: input.previousUserSettings }
          : {}),
        ...(input.explicitlyChangedKeys !== undefined
          ? { explicitlyChangedKeys: input.explicitlyChangedKeys }
          : {}),
        ...(input.absentOnly !== undefined ? { absentOnly: input.absentOnly } : {}),
      });
      const shouldPublishCredentials =
        input.explicitlyChangedKeys === undefined ||
        Array.from(input.explicitlyChangedKeys).some(
          (key) =>
            key === "mcpServers" ||
            key === "providerInstances" ||
            key === "sourceControlHosts" ||
            key === "cloudSpeechCredentials" ||
            key === "textGenerators" ||
            key === "usageLimitSources" ||
            key === "easDeviceHosts" ||
            key === "farmDeviceHosts",
        );
      if (shouldPublishCredentials) {
        yield* publishLocalCredentials(ctx, {
          userSettings: input.credentialUserSettings ?? input.userSettings,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to publish updated credentials to profile sync", { error }),
          ),
        );
      }
      return { publishedCount };
    },
  );

  const publishLocalSharedInstruction = Effect.fn("ProfileSync.publishLocalSharedInstruction")(
    function* (input: {
      readonly scope: "shared" | "repo";
      readonly repoScopeKey?: string;
      readonly text: string;
      readonly fromLocalStore?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      const normalizedRepoKey = input.repoScopeKey?.trim() ?? "";
      const key =
        input.scope === "shared"
          ? "shared"
          : normalizedRepoKey.length > 0
            ? `repo/${normalizedRepoKey}`
            : null;
      if (key === null) return { published: false };
      const retryId = `${input.scope}:${normalizedRepoKey}`;
      const clearRetry = Ref.update(pendingRetryInstructionPublishesRef, (queued) =>
        queued.filter((entry) => `${entry.scope}:${entry.repoScopeKey ?? ""}` !== retryId),
      );
      const enqueueRetry = Ref.update(pendingRetryInstructionPublishesRef, (queued) =>
        [
          ...queued.filter((entry) => `${entry.scope}:${entry.repoScopeKey ?? ""}` !== retryId),
          {
            scope: input.scope,
            ...(normalizedRepoKey.length > 0 ? { repoScopeKey: normalizedRepoKey } : {}),
            text: input.text,
          },
        ].slice(-32),
      );
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          let effectiveText = input.text;
          if (input.fromLocalStore === true && Option.isSome(agentInstructionsOpt)) {
            const storageKey =
              input.scope === "shared"
                ? ("shared" as const)
                : AgentInstructions.repoInstructionsScopeKey(normalizedRepoKey);
            // Propagate read errors rather than turning a transient SQLite failure into a tombstone.
            const latestRow = yield* agentInstructionsOpt.value
              .get(storageKey)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("readLocalSharedInstruction")));
            effectiveText = Option.isSome(latestRow) ? latestRow.value.text : "";
          }
          const existing = yield* ledger
            .getEntry("instructions", key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingInstructionEntry")));
          const wallNowMs = yield* Clock.currentTimeMillis;
          if (effectiveText.trim().length === 0) {
            if (existing === null || existing.deleted > 0) {
              yield* clearRetry;
              return { published: false };
            }
            yield* ledger
              .authorEntry({
                ns: "instructions",
                key,
                value: null,
                deleted: 1,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalSharedInstruction")));
            yield* countAuthoredItems([{ ns: "instructions" }]);
            yield* clearRetry;
            return { published: true };
          }
          const nextPayload = { text: effectiveText };
          if (
            existing !== null &&
            existing.deleted === 0 &&
            canonicalizeJson(decodeEntryJsonPayload(existing.value)) ===
              canonicalizeJson(nextPayload)
          ) {
            yield* clearRetry;
            return { published: false };
          }
          yield* ledger
            .authorEntry({
              ns: "instructions",
              key,
              value: encodeEntryJsonPayload(nextPayload),
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalSharedInstruction")));
          yield* countAuthoredItems([{ ns: "instructions" }]);
          yield* clearRetry;
          return { published: true };
        }).pipe(Effect.tapError(() => enqueueRetry)),
      );
    },
  );

  const publishLocalMemoryChange = Effect.fn("ProfileSync.publishLocalMemoryChange")(
    function* (input: {
      readonly scope: MemoryScopeId;
      readonly scopeLabel?: string;
      readonly name: string;
      readonly note: MemoryStore.SyncedMemoryNote | null;
      readonly purge?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      if (input.scope.startsWith("repo:local:")) {
        return { published: false };
      }
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const key = `${input.scope}/${input.name}`;
          const existing = yield* ledger
            .getEntry("memory", key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingMemoryEntry")));
          const nextPayload =
            input.note === null
              ? null
              : {
                  scope: input.scope,
                  ...(input.scopeLabel !== undefined ? { scopeLabel: input.scopeLabel } : {}),
                  name: input.name,
                  note: input.note,
                };
          if (nextPayload === null) {
            const targetDeleted = input.purge ? 2 : 1;
            if (existing !== null && existing.deleted >= targetDeleted) {
              return { published: false };
            }
          } else if (existing !== null && existing.deleted === 0) {
            const existingPayload = decodeEntryJsonPayload(existing.value);
            if (canonicalizeJson(existingPayload) === canonicalizeJson(nextPayload)) {
              return { published: false };
            }
          }

          const wallNowMs = yield* Clock.currentTimeMillis;
          yield* ledger
            .authorEntry({
              ns: "memory",
              key,
              value: nextPayload === null ? null : encodeEntryJsonPayload(nextPayload),
              deleted: nextPayload === null ? (input.purge ? 2 : 1) : 0,
              ...(nextPayload === null && input.purge ? { incrementPurgeGen: true } : {}),
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalMemoryChange")));
          yield* countAuthoredItems([{ ns: "memory" }]);
          return { published: true };
        }),
      );
    },
  );

  const publishLocalSkillChange = Effect.fn("ProfileSync.publishLocalSkillChange")(
    function* (input: {
      readonly source: "watcher_scan" | "reconcile_scan" | "explicit_user_delete";
      readonly storeReadable: boolean;
      readonly previousCount: number;
      readonly skills: ReadonlyArray<{
        readonly slug: string;
        readonly payload: SyncedSkillPayload;
        readonly blobs?: ReadonlyMap<string, Uint8Array>;
      }>;
      readonly deletedSlugs: ReadonlyArray<string>;
      readonly confirmedByUser?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0, breaker: { action: "allow" as const } };
      }
      // Strip exact projection echoes (content-hash / tombstone matches recorded when applySkill /
      // removeSkill ran) BEFORE mass-delete evaluation so async watcher delivery after projection
      // never trips the breaker or drops concurrent user edits to other skills.
      const echoCheckNowMs = yield* Clock.currentTimeMillis;
      for (const [slug, rec] of recentlyProjectedSkills) {
        if (echoCheckNowMs - rec.atMs > PROJECTION_ECHO_TTL_MS) {
          recentlyProjectedSkills.delete(slug);
        }
      }
      const filteredSkills = input.skills.filter((skill) => {
        const rec = recentlyProjectedSkills.get(skill.slug);
        if (rec !== undefined && !rec.deleted && rec.contentHash === skill.payload.contentHash) {
          recentlyProjectedSkills.delete(skill.slug);
          return false;
        }
        return true;
      });
      const filteredDeletedSlugs = input.deletedSlugs.filter((slug) => {
        const rec = recentlyProjectedSkills.get(slug);
        if (rec !== undefined && rec.deleted) {
          recentlyProjectedSkills.delete(slug);
          return false;
        }
        return true;
      });
      if (input.storeReadable && filteredSkills.length === 0 && filteredDeletedSlugs.length === 0) {
        return { publishedCount: 0, breaker: { action: "allow" as const } };
      }
      const breaker = evaluateMassDeleteBreaker({
        source: input.source,
        storeReadable: input.storeReadable,
        previousCount: input.previousCount,
        deletedCount: filteredDeletedSlugs.length,
        ...(input.confirmedByUser !== undefined ? { confirmedByUser: input.confirmedByUser } : {}),
      });
      if (breaker.action !== "allow") {
        if (breaker.action === "blocked") {
          yield* FeatureMetrics.count(FeatureMetrics.profileSyncMassDeleteBlocked, {
            namespace: FeatureMetrics.profileSyncMassDeleteNamespace("skill"),
          });
        }
        return { publishedCount: 0, breaker };
      }

      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0, breaker };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const nowIso = isoFromMs(wallNowMs);
          const batch: Array<AuthorBatchItem> = [];
          const selfApproveSkills: Array<{
            readonly slug: string;
            readonly execHash: string;
            readonly encoded: Uint8Array;
          }> = [];

          for (const skill of filteredSkills) {
            const rolledBackHash = rolledBackSkillContentHashBySlug.get(skill.slug);
            if (rolledBackHash !== undefined) {
              if (rolledBackHash === skill.payload.contentHash) {
                continue;
              }
              rolledBackSkillContentHashBySlug.delete(skill.slug);
            }

            // Never echo or re-sign an identical skill already in the ledger (prevents self-approval laundering).
            const existing = yield* ledger
              .getEntry("skill", skill.slug)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingSkillEntry")));
            if (existing !== null && existing.deleted === 0) {
              const existingPayload = decodeEntryJsonPayload(existing.value);
              if (
                isRecord(existingPayload) &&
                existingPayload.contentHash === skill.payload.contentHash
              ) {
                continue;
              }
            }

            const blobHashes: Array<string> = [];
            if (skill.blobs !== undefined) {
              for (const bytes of Array.from(skill.blobs.values())) {
                const stored = yield* ledger
                  .putBlob(bytes, wallNowMs)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("putSkillBlob")));
                blobHashes.push(stored.hash);
              }
            } else {
              for (const file of skill.payload.manifest) {
                blobHashes.push(file.sha256);
              }
            }
            const encoded = encodeEntryJsonPayload(skill.payload);
            batch.push({
              ns: "skill",
              key: skill.slug,
              value: encoded,
              blobHashes,
            });
            selfApproveSkills.push({
              slug: skill.slug,
              execHash: computeExecHash("skill", skill.slug, skill.payload, blobHashes),
              encoded,
            });
          }

          for (const deletedSlug of filteredDeletedSlugs) {
            rolledBackSkillContentHashBySlug.delete(deletedSlug);
            const existing = yield* ledger
              .getEntry("skill", deletedSlug)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedSkillEntry")));
            if (existing === null || existing.deleted > 0) continue;
            if (existing.originMemberId !== ctx.profile.memberId) {
              const approval = yield* ledger
                .getApproval("skill", deletedSlug)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("checkSkillDeleteApproval")));
              if (approval === null) continue;
            }
            batch.push({
              ns: "skill",
              key: deletedSlug,
              value: null,
              deleted: 1,
            });
          }

          if (batch.length > 0) {
            yield* ledger
              .authorBatch({
                items: batch,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalSkillChange")));
            yield* countAuthoredItems(batch);
          }

          for (const approved of selfApproveSkills) {
            yield* recordLocalSelfApproval({
              ns: "skill",
              key: approved.slug,
              execHash: approved.execHash,
              snapshot: approved.encoded,
              approvedAt: nowIso,
              memberId: ctx.profile.memberId,
              operation: "selfApproveSkill",
            });
          }

          return { publishedCount: batch.length, breaker };
        }),
      );
    },
  );

  const publishLocalScheduleReplicas = Effect.fn("ProfileSync.publishLocalScheduleReplicas")(
    function* (
      replicas: ReadonlyArray<ScheduledTaskService.ScheduleReplica>,
      removedTaskIds: ReadonlyArray<ScheduledTaskId> = [],
    ) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0 };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const batch: Array<AuthorBatchItem> = [];
          for (const replica of replicas) {
            if (replica.ownerMemberId !== ctx.profile.memberId) continue;
            const key = `${ctx.profile.memberId}/${replica.taskId}`;
            const existing = yield* ledger
              .getEntry("schedule", key)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingScheduleEntry")));
            if (
              existing !== null &&
              existing.deleted === 0 &&
              canonicalizeJson(decodeEntryJsonPayload(existing.value)) === canonicalizeJson(replica)
            ) {
              continue;
            }
            batch.push({
              ns: "schedule",
              key,
              value: encodeEntryJsonPayload(replica),
            });
          }
          for (const taskId of removedTaskIds) {
            const key = `${ctx.profile.memberId}/${taskId}`;
            const existing = yield* ledger
              .getEntry("schedule", key)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedScheduleEntry")));
            if (existing === null || existing.deleted > 0) continue;
            batch.push({
              ns: "schedule",
              key,
              value: null,
              deleted: 1,
            });
          }
          if (batch.length > 0) {
            yield* ledger
              .authorBatch({
                items: batch,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalScheduleReplicas")));
            yield* countAuthoredItems(batch);
          }
          return { publishedCount: batch.length };
        }),
      );
    },
  );

  const publishLocalThemeChange = Effect.fn("ProfileSync.publishLocalThemeChange")(
    function* (input: {
      readonly themeId: string;
      readonly theme: EnvironmentTheme.SyncedThemeFile | null;
      readonly css?: string | null;
      readonly background?: EnvironmentTheme.SyncedThemeBackground | null;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0 };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          for (const [id, rec] of recentlyProjectedThemes) {
            if (wallNowMs - rec.atMs > PROJECTION_ECHO_TTL_MS) {
              recentlyProjectedThemes.delete(id);
            }
          }
          const recentThemeEcho = recentlyProjectedThemes.get(input.themeId);
          if (input.theme === null && recentThemeEcho?.deleted === true) {
            recentlyProjectedThemes.delete(input.themeId);
            return { publishedCount: 0 };
          }
          const nowIso = isoFromMs(wallNowMs);
          const batch: Array<AuthorBatchItem> = [];
          let cssApproval: {
            readonly execHash: string;
            readonly encoded: Uint8Array;
          } | null = null;

          if (input.theme === null) {
            const existingTheme = yield* ledger
              .getEntry("theme", input.themeId)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedThemeEntry")));
            if (existingTheme !== null && existingTheme.deleted === 0) {
              batch.push({ ns: "theme", key: input.themeId, value: null, deleted: 1 });
            }
            const existingCss = yield* ledger
              .getEntry("theme-css", input.themeId)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedThemeCssEntry")));
            if (existingCss !== null && existingCss.deleted === 0) {
              batch.push({ ns: "theme-css", key: input.themeId, value: null, deleted: 1 });
            }
          } else {
            const blobHashes: Array<string> = [];
            let bgRef: {
              readonly extension: EnvironmentTheme.SyncedThemeBackground["extension"];
              readonly sha256: string;
            } | null = null;
            if (input.background !== undefined && input.background !== null) {
              const stored = yield* ledger
                .putBlob(input.background.bytes, wallNowMs)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("putThemeBgBlob")));
              blobHashes.push(stored.hash);
              bgRef = { extension: input.background.extension, sha256: stored.hash };
            }
            const nextThemePayload = {
              theme: input.theme,
              ...(input.background !== undefined ? { background: bgRef } : {}),
            };
            const existingTheme = yield* ledger
              .getEntry("theme", input.themeId)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingThemeEntry")));
            const matchesProjectedThemeEcho =
              recentThemeEcho !== undefined &&
              !recentThemeEcho.deleted &&
              recentThemeEcho.themeJson !== null &&
              canonicalizeJson(input.theme) === recentThemeEcho.themeJson &&
              input.background === undefined;
            const themeUnchanged =
              matchesProjectedThemeEcho ||
              (existingTheme !== null &&
                existingTheme.deleted === 0 &&
                canonicalizeJson(decodeEntryJsonPayload(existingTheme.value)) ===
                  canonicalizeJson(nextThemePayload));
            if (!themeUnchanged) {
              batch.push({
                ns: "theme",
                key: input.themeId,
                value: encodeEntryJsonPayload(nextThemePayload),
                blobHashes,
              });
            }
            if (input.css !== undefined) {
              const existingCss = yield* ledger
                .getEntry("theme-css", input.themeId)
                .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingThemeCssEntry")));
              if (input.css === null || input.css.length === 0) {
                if (existingCss !== null && existingCss.deleted === 0) {
                  // Never tombstone a held/unapproved theme-css just because local disk omits CSS
                  // during or after projecting a Class A theme palette!
                  const existingCssApproval = yield* ledger
                    .getApproval("theme-css", input.themeId)
                    .pipe(Effect.orElseSucceed(() => null));
                  const existingCssHash = computeExecHash(
                    "theme-css",
                    input.themeId,
                    decodeEntryJsonPayload(existingCss.value),
                    existingCss.blobHashes,
                  );
                  const localCssWasApproved =
                    existingCssApproval !== null &&
                    existingCssApproval.execHash === existingCssHash;
                  if (localCssWasApproved && recentThemeEcho?.cssSuppressed !== true) {
                    batch.push({ ns: "theme-css", key: input.themeId, value: null, deleted: 1 });
                  }
                }
              } else {
                const cssPayload = { css: input.css };
                const cssUnchanged =
                  existingCss !== null &&
                  existingCss.deleted === 0 &&
                  canonicalizeJson(decodeEntryJsonPayload(existingCss.value)) ===
                    canonicalizeJson(cssPayload);
                if (!cssUnchanged) {
                  const encodedCss = encodeEntryJsonPayload(cssPayload);
                  batch.push({ ns: "theme-css", key: input.themeId, value: encodedCss });
                  cssApproval = {
                    execHash: computeExecHash("theme-css", input.themeId, cssPayload, []),
                    encoded: encodedCss,
                  };
                }
              }
            }
          }

          if (batch.length > 0) {
            yield* ledger
              .authorBatch({
                items: batch,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalThemeChange")));
            yield* countAuthoredItems(batch);
          }
          if (cssApproval !== null) {
            yield* recordLocalSelfApproval({
              ns: "theme-css",
              key: input.themeId,
              execHash: cssApproval.execHash,
              snapshot: cssApproval.encoded,
              approvedAt: nowIso,
              memberId: ctx.profile.memberId,
              operation: "selfApproveThemeCss",
            });
          }
          return { publishedCount: batch.length };
        }),
      );
    },
  );

  const publishLocalMachineInstruction = Effect.fn("ProfileSync.publishLocalMachineInstruction")(
    function* (input: { readonly text: string }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      const key = `machine/${ctx.profile.memberId}`;
      const localIdentity = yield* resolveLocalIdentity();

      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const trimmed = input.text.trim();
          const existing = yield* ledger
            .getEntry("instructions", key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingMachineInstruction")));
          if (trimmed.length === 0) {
            if (existing === null || existing.deleted > 0) {
              return { published: false };
            }
            yield* ledger
              .authorEntry({
                ns: "instructions",
                key,
                value: null,
                deleted: 1,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(
                Effect.mapError(mapCauseToProfileSyncError("tombstoneLocalMachineInstruction")),
              );
            yield* countAuthoredItems([{ ns: "instructions" }]);
            return { published: true };
          }
          const screened = screenBackfillInstruction(input.text);
          if (!screened.ok) {
            if (screened.reason === "secret_detected") {
              yield* Effect.logWarning(
                "Skipped publishing local machine instructions because a secret pattern was detected",
                { secretKind: screened.secretKind },
              );
            }
            return { published: false };
          }
          const nextPayload = { text: screened.text, label: localIdentity.label };
          if (
            existing !== null &&
            existing.deleted === 0 &&
            canonicalizeJson(decodeEntryJsonPayload(existing.value)) ===
              canonicalizeJson(nextPayload)
          ) {
            return { published: false };
          }
          yield* ledger
            .authorEntry({
              ns: "instructions",
              key,
              value: encodeEntryJsonPayload(nextPayload),
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalMachineInstruction")));
          yield* countAuthoredItems([{ ns: "instructions" }]);
          return { published: true };
        }),
      );
    },
  );

  const publishLocalKeybindingDeltas = Effect.fn("ProfileSync.publishLocalKeybindingDeltas")(
    function* (input: {
      readonly platform: Keybindings.KeybindingSyncPlatform;
      readonly entries: ReadonlyArray<Keybindings.SyncedKeybindingDeltaPatch>;
      readonly fromDiskWatcher?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0 };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          if (input.fromDiskWatcher === true && keybindingProjectionDepth > 0) {
            return { publishedCount: 0, skippedDuringProjection: true };
          }
          const batch: Array<AuthorBatchItem> = [];
          for (const delta of input.entries) {
            const key = `${input.platform}/${delta.ruleKey}`;
            if (input.fromDiskWatcher === true) {
              const projectedEcho = recentlyProjectedKeybindingRules.get(key);
              if (projectedEcho !== undefined) {
                if (wallNowMs - projectedEcho.atMs > PROJECTION_ECHO_TTL_MS) {
                  recentlyProjectedKeybindingRules.delete(key);
                } else {
                  const incomingJson = delta.rule === null ? null : canonicalizeJson(delta.rule);
                  if (projectedEcho.ruleJson === incomingJson) {
                    continue;
                  }
                }
              }
            }
            const existing = yield* ledger
              .getEntry("keybinding", key)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingKeybindingEntry")));
            if (delta.rule === null) {
              if (existing === null || existing.deleted > 0) continue;
              batch.push({ ns: "keybinding", key, value: null, deleted: 1 });
            } else {
              if (
                existing !== null &&
                existing.deleted === 0 &&
                canonicalizeJson(decodeEntryJsonPayload(existing.value)) ===
                  canonicalizeJson(delta.rule)
              ) {
                continue;
              }
              batch.push({
                ns: "keybinding",
                key,
                value: encodeEntryJsonPayload(delta.rule),
                deleted: 0,
              });
            }
          }
          if (batch.length > 0) {
            yield* ledger
              .authorBatch({
                items: batch,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalKeybindingDeltas")));
            yield* countAuthoredItems(batch);
          }
          return { publishedCount: batch.length };
        }),
      );
    },
  );

  const publishLocalPluginChange = Effect.fn("ProfileSync.publishLocalPluginChange")(
    function* (input: {
      readonly plugins: ReadonlyArray<{
        readonly id: PluginId;
        readonly payload: SyncedPluginPayload;
        readonly blobs?: ReadonlyMap<string, Uint8Array>;
      }>;
      readonly deletedIds: ReadonlyArray<string>;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { publishedCount: 0 };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { publishedCount: 0 };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const nowIso = isoFromMs(wallNowMs);
          for (const [id, rec] of recentlyProjectedPlugins) {
            if (wallNowMs - rec.atMs > PROJECTION_ECHO_TTL_MS) {
              recentlyProjectedPlugins.delete(id);
            }
          }
          const batch: Array<AuthorBatchItem> = [];
          const selfApprovals: Array<{
            readonly id: string;
            readonly payload: SyncedPluginPayload;
            readonly encoded: Uint8Array;
            readonly blobHashes: ReadonlyArray<string>;
          }> = [];

          for (const plugin of input.plugins) {
            const echo = recentlyProjectedPlugins.get(plugin.id);
            const payloadDigest = sha256Hex(canonicalizeJson(plugin.payload));
            if (echo !== undefined && !echo.deleted && echo.payloadDigest === payloadDigest) {
              continue;
            }
            const existing = yield* ledger
              .getEntry("plugin", plugin.id)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingPluginEntry")));
            const encoded = encodeEntryJsonPayload(plugin.payload);
            const uniqueBlobHashes = new Set<string>();
            for (const fileEntry of plugin.payload.manifest) {
              if (uniqueBlobHashes.has(fileEntry.sha256)) continue;
              const bytes = plugin.blobs?.get(fileEntry.sha256);
              if (bytes !== undefined) {
                const stored = yield* ledger
                  .putBlob(bytes, wallNowMs)
                  .pipe(Effect.mapError(mapCauseToProfileSyncError("putPluginBlob")));
                uniqueBlobHashes.add(stored.hash);
              } else {
                uniqueBlobHashes.add(fileEntry.sha256);
              }
            }
            const blobHashes = Array.from(uniqueBlobHashes).sort(compareLex);
            if (
              existing !== null &&
              existing.deleted === 0 &&
              canonicalizeJson(decodeEntryJsonPayload(existing.value)) ===
                canonicalizeJson(plugin.payload) &&
              canonicalizeJson(existing.blobHashes) === canonicalizeJson(blobHashes)
            ) {
              continue;
            }
            batch.push({
              ns: "plugin",
              key: plugin.id,
              value: encoded,
              blobHashes,
            });
            selfApprovals.push({ id: plugin.id, payload: plugin.payload, encoded, blobHashes });
          }

          for (const deletedId of input.deletedIds) {
            const echo = recentlyProjectedPlugins.get(deletedId);
            if (echo?.deleted === true) {
              recentlyProjectedPlugins.delete(deletedId);
              continue;
            }
            const existing = yield* ledger
              .getEntry("plugin", deletedId)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedPluginEntry")));
            if (existing === null || existing.deleted > 0) continue;
            batch.push({
              ns: "plugin",
              key: deletedId,
              value: null,
              deleted: 1,
            });
          }

          if (batch.length === 0) return { publishedCount: 0 };
          const authored = yield* ledger
            .authorBatch({
              items: batch,
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalPluginChange")));
          const authoredByKey = new Map(authored.map((e) => [e.key, e] as const));
          for (const appr of selfApprovals) {
            const execHash = computeExecHash("plugin", appr.id, appr.payload, appr.blobHashes);
            yield* recordLocalSelfApproval({
              ns: "plugin",
              key: appr.id,
              execHash,
              snapshot: appr.encoded,
              approvedAt: nowIso,
              memberId: ctx.profile.memberId,
              operation: "selfApprovePlugin",
            });
            const entry = authoredByKey.get(appr.id);
            if (entry !== undefined) {
              yield* ledger
                .setAppliedProjectionHash({
                  ns: "plugin",
                  key: appr.id,
                  entryId: entry.entryId,
                  contentHash: `exec:${execHash}:${entry.contentHash}`,
                })
                .pipe(Effect.ignore);
            }
          }
          yield* countAuthoredItems(batch);
          return { publishedCount: batch.length };
        }),
      );
    },
  );

  const publishLocalWorkflowChange = Effect.fn("ProfileSync.publishLocalWorkflowChange")(
    function* (input: {
      readonly name: string;
      readonly deleted?: boolean;
      readonly runsOn?: ProfileMemberId | null;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      if (!WorkflowRuntime.isValidSyncedWorkflowFilename(input.name)) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const nowIso = isoFromMs(wallNowMs);
          for (const [k, rec] of recentlyProjectedWorkflows) {
            if (wallNowMs - rec.atMs > PROJECTION_ECHO_TTL_MS) {
              recentlyProjectedWorkflows.delete(k);
            }
          }
          const echo = recentlyProjectedWorkflows.get(input.name);
          if (input.deleted === true) {
            if (echo?.deleted === true) {
              recentlyProjectedWorkflows.delete(input.name);
              return { published: false };
            }
            const existing = yield* ledger
              .getEntry("workflow", input.name)
              .pipe(Effect.mapError(mapCauseToProfileSyncError("getDeletedWorkflowEntry")));
            if (existing === null || existing.deleted > 0) {
              return { published: false };
            }
            yield* ledger
              .authorEntry({
                ns: "workflow",
                key: input.name,
                value: null,
                deleted: 1,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("tombstoneLocalWorkflow")));
            yield* countAuthoredItems([{ ns: "workflow" }]);
            return { published: true };
          }
          if (Option.isNone(serverConfigOpt) || Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
            return { published: false };
          }
          const closureRes = yield* WorkflowRuntime.collectWorkflowImportClosure(
            serverConfigOpt.value.workflowsDir,
            input.name,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fsOpt.value),
            Effect.provideService(Path.Path, pathOpt.value),
            Effect.result,
          );
          if (closureRes._tag !== "Success") {
            return { published: false };
          }
          if (
            echo !== undefined &&
            !echo.deleted &&
            echo.closureHash === closureRes.success.closureHash &&
            input.runsOn === undefined
          ) {
            return { published: false };
          }
          const existing = yield* ledger
            .getEntry("workflow", input.name)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingWorkflowEntry")));
          const existingPayload =
            existing !== null && existing.deleted === 0
              ? decodeEntryJsonPayload(existing.value)
              : null;
          const preservedRunsOn =
            input.runsOn !== undefined
              ? input.runsOn
              : isRecord(existingPayload) &&
                  (typeof existingPayload.runsOn === "string" || existingPayload.runsOn === null)
                ? (existingPayload.runsOn as ProfileMemberId | null)
                : undefined;
          const nextPayload: SyncedWorkflowPayload = {
            workflowKey: input.name,
            name: input.name,
            closure: closureRes.success,
            ...(preservedRunsOn !== undefined ? { runsOn: preservedRunsOn } : {}),
          };
          if (
            existing !== null &&
            existing.deleted === 0 &&
            canonicalizeJson(existingPayload) === canonicalizeJson(nextPayload)
          ) {
            return { published: false };
          }
          const encoded = encodeEntryJsonPayload(nextPayload);
          const authored = yield* ledger
            .authorEntry({
              ns: "workflow",
              key: input.name,
              value: encoded,
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalWorkflowChange")));
          const execHash = computeExecHash("workflow", input.name, nextPayload, []);
          yield* recordLocalSelfApproval({
            ns: "workflow",
            key: input.name,
            execHash,
            snapshot: encoded,
            approvedAt: nowIso,
            memberId: ctx.profile.memberId,
            operation: "selfApproveWorkflow",
          });
          yield* ledger
            .setAppliedProjectionHash({
              ns: "workflow",
              key: input.name,
              entryId: authored.entryId,
              contentHash: `exec:${execHash}:${authored.contentHash}`,
            })
            .pipe(Effect.ignore);
          yield* countAuthoredItems([{ ns: "workflow" }]);
          return { published: true };
        }),
      );
    },
  );

  const publishLocalIssueTrackerAccount = Effect.fn("ProfileSync.publishLocalIssueTrackerAccount")(
    function* (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId | null;
      readonly deleted?: boolean;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      const key = issueTrackerAccountKey(input.tracker, input.accountId);
      const published = yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const wallNowMs = yield* Clock.currentTimeMillis;
          const nowIso = isoFromMs(wallNowMs);
          const existing = yield* ledger
            .getEntry("issue-tracker-account", key)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingIssueTrackerEntry")));
          if (input.deleted === true) {
            if (existing === null || existing.deleted > 0) return false;
            yield* ledger
              .authorEntry({
                ns: "issue-tracker-account",
                key,
                value: null,
                deleted: 1,
                wallNowMs,
                signPrivDer: ctx.keys.signPrivDer,
              })
              .pipe(Effect.mapError(mapCauseToProfileSyncError("tombstoneIssueTrackerAccount")));
            yield* ledger.deleteApproval("issue-tracker-account", key).pipe(Effect.ignore);
            yield* countAuthoredItems([{ ns: "issue-tracker-account" }]);
            return true;
          }
          if (Option.isNone(secretStoreOpt)) return false;
          const secretBytes = yield* secretStoreOpt.value
            .get(issueTrackerSecretName(input.tracker, input.accountId))
            .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
          if (Option.isNone(secretBytes)) return false;
          const decoded = decodeIssueTrackerCredential(secretBytes.value);
          if (decoded.token.trim().length === 0) return false;
          const payload = {
            tracker: input.tracker,
            accountId: input.accountId,
            fields: decoded.fields,
          };
          if (
            existing !== null &&
            existing.deleted === 0 &&
            canonicalizeJson(decodeEntryJsonPayload(existing.value)) === canonicalizeJson(payload)
          ) {
            return false;
          }
          const encoded = encodeEntryJsonPayload(payload);
          const authored = yield* ledger
            .authorEntry({
              ns: "issue-tracker-account",
              key,
              value: encoded,
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalIssueTrackerAccount")));
          const execHash = computeExecHash("issue-tracker-account", key, payload, []);
          yield* recordLocalSelfApproval({
            ns: "issue-tracker-account",
            key,
            execHash,
            snapshot: encoded,
            approvedAt: nowIso,
            memberId: ctx.profile.memberId,
            operation: "selfApproveIssueTrackerAccount",
          });
          yield* ledger
            .setAppliedProjectionHash({
              ns: "issue-tracker-account",
              key,
              entryId: authored.entryId,
              contentHash: `exec:${execHash}:${authored.contentHash}`,
            })
            .pipe(Effect.ignore);
          yield* countAuthoredItems([{ ns: "issue-tracker-account" }]);
          return true;
        }),
      );
      // Always trigger credential sync so rotating/replacing a tracker token propagates even when fields did not change.
      yield* publishLocalCredentials(ctx).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to publish issue tracker credential to profile sync", {
            tracker: input.tracker,
            error,
          }),
        ),
      );
      return { published };
    },
  );

  const publishLocalProjectMetadataForProject = Effect.fn(
    "ProfileSync.publishLocalProjectMetadataForProject",
  )(function* (
    projectId: ProjectId,
    changed?: { readonly projectIcon?: boolean; readonly trackedFolders?: boolean },
  ) {
    if (
      isSyncDisabledByPolicy() ||
      Option.isNone(repoBindingsOpt) ||
      Option.isNone(projectStoreOpt)
    ) {
      return { published: false };
    }
    const ctx = yield* loadActiveContext();
    if (ctx === null) return { published: false };
    const bindingOpt = yield* repoBindingsOpt.value
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (
      Option.isNone(bindingOpt) ||
      bindingOpt.value.boundVia === "unlinked" ||
      bindingOpt.value.repoScopeKey === null
    ) {
      return { published: false };
    }
    const repoScopeKey = bindingOpt.value.repoScopeKey;
    const overrideRows = yield* ledger
      .listMachineOverrideKeys()
      .pipe(Effect.orElseSucceed(() => []));
    const overrideSet = new Set(overrideRows.map((row) => `${row.ns}/${row.key}`));
    if (isEntryMachineOverridden(overrideSet, "repo-settings", repoScopeKey)) {
      return { published: false };
    }
    const projectOpt = yield* projectStoreOpt.value
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(projectOpt)) return { published: false };
    const project = projectOpt.value;
    const updateIcon = changed?.projectIcon !== false;
    const updateFolders = changed?.trackedFolders !== false;
    const sanitizedIcon = updateIcon ? sanitizeProjectIconForSync(project.projectIcon) : undefined;
    const sanitizedFolders = updateFolders
      ? sanitizeTrackedFoldersForSync(project.trackedFolders, project.workspaceRoot)
      : undefined;

    return yield* publishSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* ledger
          .getEntry("repo-settings", repoScopeKey)
          .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingRepoSettingsForMeta")));
        const existingPayload =
          existing !== null && existing.deleted === 0
            ? decodeEntryJsonPayload(existing.value)
            : null;
        const baseOverrides: ProjectSettingsOverrides =
          isRecord(existingPayload) && isRecord(existingPayload.overrides)
            ? sanitizeSharedRepoOverridesForSync(
                existingPayload.overrides as ProjectSettingsOverrides,
              )
            : {};
        const existingIssueBinding =
          isRecord(existingPayload) && existingPayload.issueTrackerBinding !== undefined
            ? (existingPayload.issueTrackerBinding as SyncedRepoSettingsPayload["issueTrackerBinding"])
            : undefined;
        const existingIcon =
          isRecord(existingPayload) && existingPayload.projectIcon !== undefined
            ? sanitizeProjectIconForSync(existingPayload.projectIcon)
            : undefined;
        const existingFolders =
          isRecord(existingPayload) && Array.isArray(existingPayload.trackedFolders)
            ? (existingPayload.trackedFolders as SyncedRepoSettingsPayload["trackedFolders"])
            : undefined;
        // Preserve metadata-only semantics when no authoritative overrides snapshot exists yet so
        // icon/folder-only edits never wipe non-promoted shared overrides on receivers.
        const preserveNonAuthoritative =
          existingPayload === null ||
          (isRecord(existingPayload) && existingPayload.overridesAuthoritative === false);
        const nextIcon = updateIcon ? (sanitizedIcon ?? null) : existingIcon;
        const nextFolders = updateFolders ? sanitizedFolders : existingFolders;
        const nextPayload: SyncedRepoSettingsPayload = {
          overrides: baseOverrides,
          ...(preserveNonAuthoritative ? { overridesAuthoritative: false } : {}),
          ...(nextIcon !== undefined ? { projectIcon: nextIcon } : {}),
          ...(nextFolders !== undefined ? { trackedFolders: nextFolders } : {}),
          ...(existingIssueBinding !== undefined
            ? { issueTrackerBinding: existingIssueBinding }
            : {}),
        };
        if (
          existing !== null &&
          existing.deleted === 0 &&
          canonicalizeJson(existingPayload) === canonicalizeJson(nextPayload)
        ) {
          return { published: false };
        }
        const wallNowMs = yield* Clock.currentTimeMillis;
        yield* ledger
          .authorEntry({
            ns: "repo-settings",
            key: repoScopeKey,
            value: encodeEntryJsonPayload(nextPayload),
            wallNowMs,
            signPrivDer: ctx.keys.signPrivDer,
          })
          .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalProjectMetadata")));
        yield* countAuthoredItems([{ ns: "repo-settings" }]);
        return { published: true };
      }),
    );
  });

  const publishLocalRepoSettings = Effect.fn("ProfileSync.publishLocalRepoSettings")(
    function* (input: {
      readonly repoScopeKey: string;
      readonly payload: SyncedRepoSettingsPayload;
    }) {
      if (isSyncDisabledByPolicy()) {
        return { published: false };
      }
      const ctx = yield* loadActiveContext();
      if (ctx === null) return { published: false };
      return yield* publishSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const sanitizedPayload: SyncedRepoSettingsPayload = {
            ...input.payload,
            overrides: sanitizeSharedRepoOverridesForSync(input.payload.overrides),
          };
          const existing = yield* ledger
            .getEntry("repo-settings", input.repoScopeKey)
            .pipe(Effect.mapError(mapCauseToProfileSyncError("getExistingRepoSettingsEntry")));
          if (
            existing !== null &&
            existing.deleted === 0 &&
            canonicalizeJson(decodeEntryJsonPayload(existing.value)) ===
              canonicalizeJson(sanitizedPayload)
          ) {
            return { published: false };
          }
          const wallNowMs = yield* Clock.currentTimeMillis;
          yield* ledger
            .authorEntry({
              ns: "repo-settings",
              key: input.repoScopeKey,
              value: encodeEntryJsonPayload(sanitizedPayload),
              wallNowMs,
              signPrivDer: ctx.keys.signPrivDer,
            })
            .pipe(Effect.mapError(mapCauseToProfileSyncError("publishLocalRepoSettings")));
          yield* countAuthoredItems([{ ns: "repo-settings" }]);
          return { published: true };
        }),
      );
    },
  );

  // Subscribe to ServerSettings mutations so every user/migration write publishes through one choke point.
  if (
    Option.isSome(serverSettingsOpt) &&
    serverSettingsOpt.value.registerMutationHook !== undefined
  ) {
    const settingsMutationHook = Effect.fn("ProfileSync.settingsMutationHook")(function* (
      event: ServerSettingsService.ServerSettingsMutationEvent,
    ) {
      const syncableKeys = new Set<string>();
      for (const key of event.changedTopLevelKeys) {
        if (
          key === "projectSettingsOverrides" ||
          key === "projectSettingsOverrideKeys" ||
          (Object.hasOwn(SERVER_SETTINGS_SYNC, key) &&
            SERVER_SETTINGS_SYNC[key as keyof ServerSettings] !== "local" &&
            SERVER_SETTINGS_SYNC[key as keyof ServerSettings] !== "legacy")
        ) {
          syncableKeys.add(key);
        }
      }
      if (syncableKeys.size === 0) return;

      const publishRes = yield* Effect.result(
        publishLocalSettingsChange({
          userSettings: event.after,
          previousUserSettings: event.before,
          ...(event.materializedAfter !== undefined
            ? { credentialUserSettings: event.materializedAfter }
            : {}),
          explicitlyChangedKeys: syncableKeys,
          ...(event.origin === "migration" ? { absentOnly: true } : {}),
        }),
      );
      if (publishRes._tag === "Failure") {
        yield* Ref.update(pendingRetrySettingEventsRef, (queued) =>
          [...queued, { event, keys: syncableKeys }].slice(-64),
        );
        yield* Effect.logWarning("Failed to publish server settings change to profile sync", {
          error: publishRes.failure,
        });
      }
    }, Effect.asVoid);
    const registerEffect = serverSettingsOpt.value.registerMutationHook(settingsMutationHook);
    if (Option.isSome(scopeOpt)) {
      yield* Scope.provide(scopeOpt.value)(registerEffect);
    } else {
      const detachedScope = yield* Scope.make();
      yield* Scope.provide(detachedScope)(registerEffect);
    }
  }

  // Subscribe inside MemoryStore's per-scope lock so WS and MCP writes publish in commit order.
  if (
    Option.isSome(memoryStoreOpt) &&
    memoryStoreOpt.value.registerMutationListener !== undefined
  ) {
    const registerMemoryListener = memoryStoreOpt.value.registerMutationListener;
    yield* registerMemoryListener((event: MemoryStore.MemoryStoreMutationEvent) =>
      Ref.update(memoryMutationRevRef, (rev) => rev + 1).pipe(
        Effect.andThen(
          event.kind === "write"
            ? publishLocalMemoryChange({
                scope: event.scope,
                ...(event.scopeLabel !== undefined ? { scopeLabel: event.scopeLabel } : {}),
                name: event.name,
                note: event.note,
              })
            : publishLocalMemoryChange({
                scope: event.scope,
                name: event.name,
                note: null,
                purge: event.purge,
              }),
        ),
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("Failed to publish local memory mutation to profile sync", { error }),
        ),
      ),
    );
    if (Option.isSome(scopeOpt)) {
      yield* Scope.addFinalizer(scopeOpt.value, registerMemoryListener(null));
    }
  }

  return ProfileSyncService.of({
    createProfile,
    prepareJoin,
    admitMember,
    completeJoin,
    removeMember,
    leaveProfile,
    resolveDispute,
    startCleanEpoch,
    isActive,
    profileIdentity,
    status,
    members,
    pendingApprovals,
    attentionItems,
    history,
    reconcileNow,
    offerRoute,
    getTransportContext,
    configureRelay,
    approve,
    approveBatch,
    rejectApproval,
    rejectBatch,
    trustSkillOrigin,
    listMemberExecTrust,
    setMemberExecTrust,
    resolvePeerLinkRuntimeModeCeiling,
    listMachineInstructions,
    rollbackSkill,
    revertEntry,
    getMcpOAuthCoordinator: Effect.fn("ProfileSyncService.getMcpOAuthCoordinator")(() =>
      Effect.succeed(mcpOAuthCoordinator),
    ),
    discardFutureEntry,
    setMachineOverride,
    resetToShared,
    resetAllToShared,
    setCredentialSync,
    setAlwaysOn,
    publishLocalCredentialsNow,
    listMachineOverrides,
    readClientPrefs,
    writeClientPrefs,
    subscribeClientPrefs,
    listMemberDigests,
    refreshSelfOrigins,
    vouchClientSession,
    redeemSessionVoucher,
    exportBackup,
    importBackup,
    isFirstReconcileCompleted,
    awaitFirstReconcile,
    isApplyingProjection,
    publishLocalSettingsChange,
    publishLocalSharedInstruction,
    publishLocalMachineInstruction,
    publishLocalMemoryChange,
    publishLocalSkillChange,
    publishLocalScheduleReplicas,
    publishLocalThemeChange,
    publishLocalKeybindingDeltas,
    publishLocalRepoSettings,
    publishLocalProjectMetadataForProject,
    publishLocalPluginChange,
    publishLocalWorkflowChange,
    publishLocalIssueTrackerAccount,
    clearRepoAppliedProjectionHashes,
    bindRepoProject,
    unlinkRepoProject,
    removeProjectBinding,
    evaluateProjectBinding,
    backfillNow,
  });
});

const make = makeWithOptions();

export const layer = Layer.effect(ProfileSyncService, make);

export const makeReconcileGateLayer = Layer.effect(
  ScheduledTaskService.ScheduledTaskReconcileGate,
  Effect.gen(function* () {
    const sync = yield* ProfileSyncService;
    return ScheduledTaskService.ScheduledTaskReconcileGate.of({
      awaitFirstReconcile: sync.awaitFirstReconcile(
        ScheduledTaskService.SCHEDULED_TASK_RECONCILE_GATE_TIMEOUT_MS,
      ),
      isReconciled: sync.isFirstReconcileCompleted,
    });
  }),
);
