import {
  type DefaultAppearancePreference,
  type DefaultThemePreference,
  DEFAULT_SERVER_SETTINGS,
  EasDeviceHostConfig,
  FarmDeviceHostConfig,
  type KeybindingRule,
  type ManagedPolicySummary,
  type McpServerConfig,
  McpServerName,
  type McpServerOAuth,
  type McpServerProjectOverride,
  McpServerTransport,
  type McpServerVariable,
  MemoryScopeId,
  ModelFavorite,
  PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
  PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES,
  PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES,
  PluginId,
  ProfileMemberId,
  ProfileSyncError,
  type ProfileSyncHeldReason,
  type ProfileSyncPendingApproval,
  PROJECT_SCOPED_SYNC_RULES,
  type ProjectIconOverride,
  ProjectScript,
  type ProjectProviderInstanceOverride,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ProjectTrackedFolder,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderPoolConfig,
  ProviderPoolId,
  type ScheduledTaskId,
  SERVER_SETTINGS_SYNC,
  ServerSettings,
  type ServerSettingsPatch,
  SshDeviceHostConfig,
  StoredProjectIcon,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  UsageLimitSourceId,
  isManagedDriverAllowed,
  isManagedSettingPath,
  managedCapabilityDenial,
  managedSyncMaxPluginBundleBytes,
  requiredScopesForProfileSyncApproval,
  resolveProviderInstanceEnabled,
} from "@onicode/contracts";
import { isLocalLoopbackHost } from "@onicode/shared/hostClassification";
import { resolveClampedProjectProviderInstanceEnabled } from "@onicode/shared/projectSettings";
import type { StoredSidebarRowLayout } from "@onicode/shared/sidebarRowLayout";
import { themeCssLoadsRemoteFiles } from "@onicode/shared/themeCss";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type {
  AtomicThemeDefaultInput,
  SyncedThemeBackground,
  SyncedThemeFile,
} from "../environmentTheme.ts";
import type { KeybindingSyncPlatform, SyncedKeybindingDeltaPatch } from "../keybindings.ts";
import { preserveLocalMcpSecretsOnSync } from "../mcpServerSecrets.ts";
import type { SyncedMemoryBatchEntry, SyncedMemoryNote } from "../memory/MemoryStore.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import type { PortableIssueTrackerRepoBinding } from "../persistence/IssueTrackerBindings.ts";
import { unmanagedSettings, type ManagedSettings } from "../policy/managedSettings.ts";
import type { ScheduleReplica } from "../scheduledTasks/ScheduledTaskService.ts";
import { sanitizeLegacyProfileSyncPayload } from "../secrets/legacySecretMigration.ts";
import { isProviderEnvDestinationVariable, SECRET_REDACTED } from "../settingsSecrets.ts";
import type { SkillManifestFileEntry } from "../skills/skillTree.ts";
import {
  isValidSyncedWorkflowFilename,
  type WorkflowImportClosure,
} from "../workflows/WorkflowRuntime.ts";
import { DEFAULT_CLOCK_SKEW_TOLERANCE_MS, isFutureClockEntry } from "./ProfileClock.ts";
import {
  bytesToHex,
  canonicalizeJson,
  concatBytes,
  lp,
  parseRaw32PublicKey,
  sha256Hex,
  u32be,
} from "./ProfileCrypto.ts";
import {
  type ApprovalRecord,
  type AttentionRecord,
  type InstructionHistoryRecord,
  type SettingsRestoreLogRecord,
  type SignedLedgerEntry,
  isKnownProfileNamespace,
  isUnsupportedSchemaVersion,
} from "./ProfileLedger.ts";
import { MEMBER_NAMESPACE, PROFILE_NAMESPACE, type ResolvedRoster } from "./ProfileMembership.ts";
import { PROFILE_SYNC_MAX_SINGLE_FILE_BYTES } from "./ProfileTransport.ts";

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

const CLASS_B_APPROVAL_NAMESPACES: ReadonlySet<string> = new Set([
  "settings-exec",
  "provider-exec",
  "repo-exec",
  "mcp",
  "plugin",
  "skill",
  "workflow",
  "text-generator",
  "usage-source",
  "source-control-exec",
  "device-host",
  "theme-css",
  "relay",
  "issue-tracker-account",
]);

const SHARED_PROVIDER_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "customModels",
  "autoCompactWindow",
  "idleCompaction",
  "authMethod",
  "gcpProject",
  "gcpLocation",
  "authMethodId",
]);

const TILDE_PATH_PROVIDER_KEYS: ReadonlySet<string> = new Set(["homePath", "shadowHomePath"]);
const NON_LOOPBACK_URL_PROVIDER_KEYS: ReadonlySet<string> = new Set(["serverUrl", "apiEndpoint"]);
const SECRET_REF_PROVIDER_KEYS: ReadonlySet<string> = new Set(["apiKey", "serverPassword"]);

const URL_FIELD_NAMES: ReadonlySet<string> = new Set([
  "url",
  "baseUrl",
  "serverUrl",
  "apiEndpoint",
  "hubUrl",
  "endpoint",
  "otlpTracesUrl",
  "otlpMetricsUrl",
  "otlpLogsUrl",
  "issuer",
  "tokenEndpoint",
  "siteUrl",
  "site",
  "host",
  "apiUrl",
]);

const SOURCE_CONTROL_EXEC_KEY_PATTERN =
  /(?:url|host|endpoint|token|secret|key|instance|server|enterprise|origin|command|binary|exec|path|proxy|ca|cert|auth|signin|cookie|header|credential)/i;

const SOURCE_CONTROL_SHARED_HOST_FIELDS: ReadonlySet<string> = new Set([
  "email",
  "defaultVisibility",
  "defaultCloneTransport",
  "defaultBranch",
  "account",
  "label",
]);

const isValidPluginId = Schema.is(PluginId);
const isValidProviderInstanceId = Schema.is(ProviderInstanceId);
const isValidProviderPoolId = Schema.is(ProviderPoolId);
const isValidProviderDriverKind = Schema.is(ProviderDriverKind);
const isValidMcpServerName = Schema.is(McpServerName);
const isValidUsageLimitSourceId = Schema.is(UsageLimitSourceId);

const UnknownJsonSchema = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(UnknownJsonSchema);
const decodeServerSettingsOption = Schema.decodeUnknownOption(ServerSettings);
const decodeProjectScriptsOption = Schema.decodeUnknownOption(Schema.Array(ProjectScript));
const decodeMcpServerTransportOption = Schema.decodeUnknownOption(McpServerTransport);
const decodeModelFavoriteOption = Schema.decodeUnknownOption(ModelFavorite);
const ProviderModelPreferenceEntry = Schema.Struct({
  hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
const decodeModelPrefEntryOption = Schema.decodeUnknownOption(ProviderModelPreferenceEntry);
const decodeProviderPoolConfigOption = Schema.decodeUnknownOption(ProviderPoolConfig);
const decodeTextGeneratorOption = Schema.decodeUnknownOption(TextGeneratorConfig);
const decodeUsageLimitSourceOption = Schema.decodeUnknownOption(UsageLimitSourceConfig);
const decodeSshDeviceHostOption = Schema.decodeUnknownOption(SshDeviceHostConfig);
const decodeEasDeviceHostOption = Schema.decodeUnknownOption(EasDeviceHostConfig);
const decodeFarmDeviceHostOption = Schema.decodeUnknownOption(FarmDeviceHostConfig);
const SyncedProviderEnvVariable = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.String,
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});
const decodeSyncedProviderEnvOption = Schema.decodeUnknownOption(
  Schema.Array(SyncedProviderEnvVariable),
);

function decodeSingleServerSetting(
  key: keyof ServerSettings,
  value: unknown,
): Option.Option<unknown> {
  if (value === undefined) return Option.none();
  const decoded = decodeServerSettingsOption({ [key]: value });
  if (Option.isNone(decoded)) return Option.none();
  const fieldVal = decoded.value[key];
  if (fieldVal === undefined && value !== null) return Option.none();
  return Option.some(fieldVal);
}

const compareLex = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isClassBApprovalTarget(ns: string, _key?: string): boolean {
  return CLASS_B_APPROVAL_NAMESPACES.has(ns);
}

function tryDecodeEntryJsonPayload(
  value: Uint8Array | null,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (value === null || value.byteLength === 0) return { ok: true, value: null };
  const decoded = decodeUnknownJsonOption(UTF8_DECODER.decode(value));
  return Option.isSome(decoded) ? { ok: true, value: decoded.value } : { ok: false };
}

export function decodeEntryJsonPayload(value: Uint8Array | null): unknown {
  const decoded = tryDecodeEntryJsonPayload(value);
  return decoded.ok ? decoded.value : null;
}

export function encodeEntryJsonPayload(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(canonicalizeJson(value));
}

/**
 * Canonical SHA-256 over the full applied Class B payload (`args`, `env`, `headers`,
 * `userConfig`, URLs/endpoints, scripts, CSS) plus sorted `blobHashes`.
 */
export function computeExecHash(
  ns: string,
  key: string,
  payload: unknown,
  blobHashes: ReadonlyArray<string> = [],
): string {
  const sortedBlobs = Array.from(new Set(blobHashes)).sort(compareLex);
  const canonicalPayload = canonicalizeJson(payload ?? null);
  return sha256Hex(
    concatBytes(
      lp("onicode-profile-exec-hash-v1"),
      lp(ns),
      lp(key),
      lp(canonicalPayload),
      u32be(sortedBlobs.length),
      ...sortedBlobs.map((hash) => lp(hash)),
    ),
  );
}

export interface NativeShadowState {
  readonly localHash: string;
  readonly resolution?: "use_shared" | "keep_local";
}

export interface EvaluateProjectionInput {
  readonly entry: SignedLedgerEntry;
  readonly wallNowMs: number;
  readonly clockToleranceMs?: number;
  readonly roster: ResolvedRoster;
  readonly localMemberId?: ProfileMemberId;
  readonly duplicateReplicaIds?: ReadonlySet<string>;
  readonly duplicateMemberIds?: ReadonlySet<string>;
  /** When true (clean join / resetAllToShared), reset unlisted Class A shared settings to defaults. */
  readonly resetUnlistedSharedToDefaults?: boolean;
  readonly availableBlobs?: ReadonlySet<string> | ((hash: string) => boolean);
  readonly blobSizes?: ReadonlyMap<string, number> | ((hash: string) => number | undefined);
  readonly entryTotalBytes?: number;
  readonly managedPolicySummary?: ManagedPolicySummary | undefined;
  readonly shadowedNatives?: ReadonlyMap<string, NativeShadowState>;
  readonly approvals?: ReadonlyMap<string, ApprovalRecord>;
  /** Local per-entry rejected approval hashes (`${ns}/${key}` -> rejected `execHash`, or `"*"` legacy). */
  readonly rejectedApprovals?: ReadonlyMap<string, string>;
  /** Directional receiver-local execution trust (`originMemberId` -> pinned lowercase `originSignPubHex`). */
  readonly memberExecTrust?: ReadonlyMap<string, string>;
  readonly skillAutoAccepts?: ReadonlySet<string>;
  readonly clockOrEquivocationAlarmMemberIds?: ReadonlySet<string>;
  readonly localClockState?: "ok" | "ahead" | "behind_suspected";
}

export interface EvaluateProjectionResult {
  readonly held: ProfileSyncHeldReason | null;
  readonly execHash: string | null;
  readonly autoAcceptedSkillUpdate: boolean;
  /** True when a Class B entry was auto-approved via directional receiver-local `member_exec_trust`. */
  readonly autoAcceptedByMemberTrust?: boolean;
  /** True when the current `execHash` was explicitly rejected locally (suppressed from pendingApprovals until changed). */
  readonly rejectedByUser?: boolean;
}

function hasBlobAvailable(
  availableBlobs: EvaluateProjectionInput["availableBlobs"],
  hash: string,
): boolean {
  if (availableBlobs === undefined) return false;
  return typeof availableBlobs === "function" ? availableBlobs(hash) : availableBlobs.has(hash);
}

function lookupBlobSize(
  blobSizes: EvaluateProjectionInput["blobSizes"],
  hash: string,
): number | undefined {
  if (blobSizes === undefined) return undefined;
  return typeof blobSizes === "function" ? blobSizes(hash) : blobSizes.get(hash);
}

export function skillAutoAcceptLookupKey(skillSlug: string, originSignPubHex: string): string {
  return `${skillSlug}\0${originSignPubHex.toLowerCase()}`;
}

export function resolveMemberSignPubHex(
  roster: ResolvedRoster,
  memberId: ProfileMemberId,
): string | null {
  const identity = roster.identities.get(memberId);
  if (identity === undefined) return null;
  const raw = parseRaw32PublicKey(identity.signPubKeyB64);
  return raw === null ? null : bytesToHex(raw);
}

const MEMBER_EXEC_TRUST_NEVER_AUTO_APPLY_NAMESPACES: ReadonlySet<string> = new Set([
  "secret-provider",
  "relay",
  "device-host",
  MEMBER_NAMESPACE,
  PROFILE_NAMESPACE,
]);

function extractThemeCssText(payload: unknown): string | null {
  if (typeof payload === "string") return payload;
  if (isRecord(payload) && typeof payload.css === "string") return payload.css;
  return null;
}

function extractWorkflowRunsOn(payload: unknown): ProfileMemberId | null {
  if (!isRecord(payload)) return null;
  return typeof payload.runsOn === "string" && payload.runsOn.trim().length > 0
    ? ProfileMemberId.make(payload.runsOn.trim())
    : null;
}

/**
 * Hard security boundary: namespaces/mutations that MUST ALWAYS require explicit local approval
 * even when the originating member is trusted in local `member_exec_trust`.
 */
export function isMemberExecTrustBlocked(
  entry: Pick<SignedLedgerEntry, "ns" | "key">,
  payload: unknown,
  existingApproval?: ApprovalRecord,
  localMemberId?: ProfileMemberId,
): boolean {
  if (MEMBER_EXEC_TRUST_NEVER_AUTO_APPLY_NAMESPACES.has(entry.ns)) {
    return true;
  }
  if (entry.ns === "theme-css") {
    const css = extractThemeCssText(payload);
    if (css !== null && themeCssLoadsRemoteFiles(css)) {
      return true;
    }
  }
  if (entry.ns === "workflow") {
    const incomingRunsOn = extractWorkflowRunsOn(payload);
    if (existingApproval !== undefined) {
      const previousPayload = decodeEntryJsonPayload(existingApproval.snapshot);
      const previousRunsOn = extractWorkflowRunsOn(previousPayload);
      if (incomingRunsOn !== previousRunsOn) {
        return true;
      }
    } else if (
      incomingRunsOn !== null &&
      (localMemberId === undefined || incomingRunsOn === localMemberId)
    ) {
      return true;
    }
  }
  return false;
}

export function policyPathsForEntry(ns: string, key: string): ReadonlyArray<string> {
  switch (ns) {
    case "settings":
      return [key];
    case "settings-exec":
      return key === "otlpUrls"
        ? [
            "observability",
            "observability.otlpTracesUrl",
            "observability.otlpMetricsUrl",
            "observability.otlpLogsUrl",
          ]
        : [key];
    case "provider":
    case "provider-exec":
      return [`providerInstances.${key}`, "providerInstances"];
    case "provider-pool":
      return [`providerPools.${key}`];
    case "mcp":
    case "mcp-switch":
      return [`mcpServers.${key}`, "mcpServers"];
    case "text-generator":
      return [`textGenerators.${key}`, "textGenerators"];
    case "usage-source":
      return [`usageLimitSources.${key}`, "usageLimitSources"];
    case "source-control-exec":
      return [`sourceControlHosts.${key}`, "sourceControlHosts"];
    case "device-host":
      if (key.startsWith("ssh/")) return ["deviceHosts"];
      if (key.startsWith("eas/")) return ["easDeviceHosts"];
      if (key.startsWith("farm/")) return ["farmDeviceHosts"];
      return [];
    case "model-favorite":
      return ["favorites"];
    case "model-pref":
      return ["providerModelPreferences"];
    case "theme-default":
      return key === "theme"
        ? ["defaultTheme", "defaultThemeSetAt"]
        : key === "appearance"
          ? ["defaultAppearance", "defaultAppearanceSetAt"]
          : key === "sidebarRowLayout"
            ? ["defaultSidebarRowLayout", "defaultSidebarRowLayoutSetAt"]
            : [];
    case "repo-exec": {
      const parsed = parseRepoExecKey(key);
      if (parsed === null) return [];
      if (parsed.itemKey === "defaultProjectScripts") return ["defaultProjectScripts"];
      if (parsed.itemKey.startsWith("mcp/")) return ["mcpServers"];
      return [];
    }
    default:
      return [];
  }
}

export function isEntryPolicyLocked(
  entry: Pick<SignedLedgerEntry, "ns" | "key">,
  payload: unknown,
  summary: ManagedPolicySummary | undefined,
): boolean {
  if (summary === undefined) return false;
  if (managedCapabilityDenial(summary, "profileSync") !== undefined) {
    return true;
  }
  if (entry.ns === "relay" && managedCapabilityDenial(summary, "profileSyncRelay") !== undefined) {
    return true;
  }
  for (const path of policyPathsForEntry(entry.ns, entry.key)) {
    if (isManagedSettingPath(summary, path)) {
      return true;
    }
  }
  if ((entry.ns === "provider" || entry.ns === "provider-exec") && isRecord(payload)) {
    const driver =
      typeof payload.driver === "string" ? (payload.driver as ProviderDriverKind) : null;
    if (driver !== null && !isManagedDriverAllowed(summary, driver)) {
      return true;
    }
    if (entry.ns === "provider-exec" && driver !== null) {
      const lockedFields = summary.limits?.providers?.lockedInstanceFields?.[driver] ?? [];
      if (lockedFields.length > 0) {
        const env = Array.isArray(payload.environment) ? payload.environment : [];
        if (lockedFields.includes("environment") && env.length > 0) {
          return true;
        }
        for (const item of env) {
          if (
            isRecord(item) &&
            typeof item.name === "string" &&
            lockedFields.includes(`environment.${item.name}`)
          ) {
            return true;
          }
        }
      }
    }
  }
  if (entry.ns === "repo-settings" && isRecord(payload)) {
    const overrides = isRecord(payload.overrides) ? payload.overrides : payload;
    const keys = Object.keys(overrides);
    if (keys.length > 0 && keys.every((k) => isManagedSettingPath(summary, k))) {
      return true;
    }
  }
  return false;
}

function extractEntryComparableHash(entry: SignedLedgerEntry, payload: unknown): string {
  if (isRecord(payload)) {
    if (typeof payload.contentHash === "string" && payload.contentHash.length > 0) {
      return payload.contentHash;
    }
    if (
      typeof payload.transportEndpointKey === "string" &&
      payload.transportEndpointKey.length > 0
    ) {
      return payload.transportEndpointKey;
    }
  }
  return entry.contentHash;
}

function isEntryShadowedNative(
  entry: SignedLedgerEntry,
  payload: unknown,
  shadowedNatives: ReadonlyMap<string, NativeShadowState> | undefined,
): boolean {
  if (shadowedNatives === undefined) return false;
  if (entry.ns !== "skill" && entry.ns !== "plugin" && entry.ns !== "mcp") return false;
  const shadow = shadowedNatives.get(`${entry.ns}/${entry.key}`);
  if (shadow === undefined) return false;
  if (shadow.resolution === "use_shared") return false;
  return shadow.localHash !== extractEntryComparableHash(entry, payload);
}

function maxCapBytesForEntry(ns: string, summary: ManagedPolicySummary | undefined): number {
  switch (ns) {
    case "plugin":
      return managedSyncMaxPluginBundleBytes(summary, PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES);
    case "skill":
      return PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES;
    case "theme":
      return PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES;
    default:
      return PROFILE_SYNC_MAX_SINGLE_FILE_BYTES;
  }
}

function isEntryTooLarge(
  entry: SignedLedgerEntry,
  payload: unknown,
  blobSizes: EvaluateProjectionInput["blobSizes"],
  entryTotalBytes: number | undefined,
  summary: ManagedPolicySummary | undefined,
): boolean {
  if (
    isRecord(payload) &&
    (payload.tooLarge === true || payload.backgroundTooLarge !== undefined)
  ) {
    return true;
  }
  const cap = maxCapBytesForEntry(entry.ns, summary);
  let totalBytes = entryTotalBytes;
  if (totalBytes === undefined) {
    if (
      isRecord(payload) &&
      typeof payload.totalBytes === "number" &&
      Number.isFinite(payload.totalBytes)
    ) {
      totalBytes = payload.totalBytes;
    } else {
      let sum = entry.value?.byteLength ?? 0;
      for (const hash of entry.blobHashes) {
        const size = lookupBlobSize(blobSizes, hash);
        if (size !== undefined) {
          if (size > PROFILE_SYNC_MAX_SINGLE_FILE_BYTES) return true;
          sum += size;
        }
      }
      totalBytes = sum;
    }
  }
  return totalBytes > cap;
}

/**
 * Pure 12-step ordered projection precedence evaluator (Spec v6 §7.1).
 * Evaluates forward-compat, clock, membership, blob, policy, shadow, size, and Class B gates in order.
 */
export function evaluateProjectionDetailed(
  input: EvaluateProjectionInput,
): EvaluateProjectionResult {
  const { entry, wallNowMs, roster } = input;

  // 1. Forward-Compat Floor: unknown namespace stored/relayed opaquely, never materialized.
  if (!isKnownProfileNamespace(entry.ns)) {
    return { held: "unsupported_namespace", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 2. Forward-Compat Floor: higher schema_ver kept read-only until upgrade.
  if (isUnsupportedSchemaVersion(entry.ns, entry.schemaVer)) {
    return { held: "unsupported_schema", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 3. Pure view filter for future-dated HLCs (digest convergence unaffected).
  const toleranceMs = input.clockToleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS;
  if (isFutureClockEntry(entry, wallNowMs, toleranceMs)) {
    return { held: "future_clock", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 4. Revoked or unendorsed origin (silent Sybil child rejection).
  if (
    roster.removedMembers.has(entry.originMemberId) ||
    roster.unkeptChildren.has(entry.originMemberId) ||
    !roster.everAdmitted.has(entry.originMemberId)
  ) {
    return { held: "revoked_origin", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 5. Mutual removal / disputed cycle origin.
  if (roster.disputedMembers.has(entry.originMemberId)) {
    return { held: "mutual_removal", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 6. Origin replica/member has an active clone / duplicate_replica alarm.
  if (
    (input.duplicateReplicaIds?.has(entry.originReplicaId) ?? false) ||
    (input.duplicateMemberIds?.has(entry.originMemberId) ?? false)
  ) {
    return { held: "duplicate_replica", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 7. Missing referenced content-addressed blobs.
  if (entry.deleted === 0 && entry.blobHashes.length > 0) {
    for (const hash of entry.blobHashes) {
      if (!hasBlobAvailable(input.availableBlobs, hash)) {
        return { held: "awaiting_blob", execHash: null, autoAcceptedSkillUpdate: false };
      }
    }
  }

  const payload = entry.deleted === 0 ? decodeEntryJsonPayload(entry.value) : null;

  // 8. ManagedPolicy lock or capability denial.
  if (isEntryPolicyLocked(entry, payload, input.managedPolicySummary)) {
    return { held: "policy_locked", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // Schedule entries (both live and tombstone) are strictly single-writer by their owner member.
  if (entry.ns === "schedule" && !hasValidScheduleOwnership(entry, payload)) {
    return { held: "unsupported_schema", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // Member digest entries are strictly single-writer by their own member ID.
  if (entry.ns === "member-digest" && entry.key !== entry.originMemberId) {
    return { held: "unsupported_schema", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // Machine-local instruction mirrors are strictly single-writer by their own member ID.
  if (
    entry.ns === "instructions" &&
    entry.key.startsWith("machine/") &&
    entry.key !== `machine/${entry.originMemberId}`
  ) {
    return { held: "unsupported_schema", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // Tombstones skip content-only gates (shadowed_native, too_large, approval).
  if (entry.deleted > 0) {
    return { held: null, execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 9. Shadowed by a differing local native skill/plugin/MCP not resolved to `use_shared`.
  if (isEntryShadowedNative(entry, payload, input.shadowedNatives)) {
    return { held: "shadowed_native", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 10. Per-entry or ManagedPolicy maxPluginBundleBytes size cap exceeded.
  if (
    isEntryTooLarge(
      entry,
      payload,
      input.blobSizes,
      input.entryTotalBytes,
      input.managedPolicySummary,
    )
  ) {
    return { held: "too_large", execHash: null, autoAcceptedSkillUpdate: false };
  }

  // 11. Local-only Class B approval gate (with strict skill update auto-accept opt-in).
  if (isClassBApprovalTarget(entry.ns, entry.key)) {
    const execHash = computeExecHash(entry.ns, entry.key, payload, entry.blobHashes);
    const existingApproval = input.approvals?.get(`${entry.ns}/${entry.key}`);
    if (existingApproval !== undefined && existingApproval.execHash === execHash) {
      return { held: null, execHash, autoAcceptedSkillUpdate: false };
    }

    const rejectedHash = input.rejectedApprovals?.get(`${entry.ns}/${entry.key}`);
    const rejectedByUser =
      rejectedHash !== undefined && (rejectedHash === execHash || rejectedHash === "*");
    if (rejectedByUser) {
      return {
        held: "approval",
        execHash,
        autoAcceptedSkillUpdate: false,
        autoAcceptedByMemberTrust: false,
        rejectedByUser: true,
      };
    }

    // Directional receiver-local execution trust (`member_exec_trust`), bounded by ManagedPolicy
    // (default-deny on managed profiles), clock/equivocation/duplicate circuit breakers, pinned
    // Ed25519 key match, and the hard never-auto-apply boundary.
    const trustedPubHex = input.memberExecTrust?.get(entry.originMemberId);
    if (
      trustedPubHex !== undefined &&
      managedCapabilityDenial(input.managedPolicySummary, "profileSyncMemberExecTrust") ===
        undefined &&
      input.localClockState !== "ahead" &&
      !(input.clockOrEquivocationAlarmMemberIds?.has(entry.originMemberId) ?? false) &&
      !(input.duplicateMemberIds?.has(entry.originMemberId) ?? false) &&
      !(input.duplicateReplicaIds?.has(entry.originReplicaId) ?? false) &&
      !isMemberExecTrustBlocked(entry, payload, existingApproval, input.localMemberId)
    ) {
      const originSignPubHex = resolveMemberSignPubHex(roster, entry.originMemberId);
      if (
        originSignPubHex !== null &&
        originSignPubHex.toLowerCase() === trustedPubHex.toLowerCase()
      ) {
        return {
          held: null,
          execHash,
          autoAcceptedSkillUpdate: false,
          autoAcceptedByMemberTrust: true,
        };
      }
    }

    if (
      entry.ns === "skill" &&
      existingApproval !== undefined &&
      managedCapabilityDenial(input.managedPolicySummary, "profileSyncSkillAutoAccept") ===
        undefined &&
      input.localClockState !== "ahead" &&
      !(input.clockOrEquivocationAlarmMemberIds?.has(entry.originMemberId) ?? false)
    ) {
      const originSignPubHex = resolveMemberSignPubHex(roster, entry.originMemberId);
      if (
        originSignPubHex !== null &&
        (input.skillAutoAccepts?.has(skillAutoAcceptLookupKey(entry.key, originSignPubHex)) ??
          false)
      ) {
        return {
          held: null,
          execHash,
          autoAcceptedSkillUpdate: true,
          autoAcceptedByMemberTrust: false,
        };
      }
    }

    return {
      held: "approval",
      execHash,
      autoAcceptedSkillUpdate: false,
      autoAcceptedByMemberTrust: false,
    };
  }

  // 12. Ready to materialize.
  return { held: null, execHash: null, autoAcceptedSkillUpdate: false };
}

export function evaluateProjection(input: EvaluateProjectionInput): ProfileSyncHeldReason | null {
  return evaluateProjectionDetailed(input).held;
}

function collectUrlsAndSecrets(
  value: unknown,
  urls: Set<string>,
  secrets: Set<string>,
  fieldName?: string,
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed.length > 0 &&
      fieldName !== undefined &&
      (URL_FIELD_NAMES.has(fieldName) || isProviderEnvDestinationVariable(fieldName))
    ) {
      if (
        trimmed.startsWith("http://") ||
        trimmed.startsWith("https://") ||
        trimmed.startsWith("ws://") ||
        trimmed.startsWith("wss://") ||
        URL_FIELD_NAMES.has(fieldName)
      ) {
        urls.add(trimmed);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isRecord(item) && typeof item.name === "string") {
        if (item.sensitive === true) {
          secrets.add(item.name);
        }
        if (typeof item.value === "string" && isProviderEnvDestinationVariable(item.name)) {
          const trimmed = item.value.trim();
          if (trimmed.length > 0) urls.add(trimmed);
        }
      }
      collectUrlsAndSecrets(item, urls, secrets);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [k, child] of Object.entries(value)) {
      collectUrlsAndSecrets(child, urls, secrets, k);
    }
  }
}

function summarizePendingTarget(
  ns: string,
  key: string,
  payload: unknown,
  isUpdate: boolean,
): string {
  const action = isUpdate ? "Update" : "Add";
  switch (ns) {
    case "mcp": {
      const transport = isRecord(payload) && isRecord(payload.transport) ? payload.transport : null;
      if (transport?.type === "stdio" && typeof transport.command === "string") {
        return `${action} MCP server "${key}" (${transport.command})`;
      }
      if (transport?.type === "http" && typeof transport.url === "string") {
        return `${action} MCP server "${key}" (${transport.url})`;
      }
      return `${action} MCP server "${key}"`;
    }
    case "skill":
      return `${isUpdate ? "Update" : "Install"} synced skill "${key}"`;
    case "plugin":
      return `${isUpdate ? "Update" : "Install"} synced plugin "${key}"`;
    case "workflow":
      return `${isUpdate ? "Update" : "Add"} durable workflow "${key}"`;
    case "provider-exec":
      return `${action} execution settings for provider "${key}"`;
    case "settings-exec":
      if (key === "defaultProjectScripts") return `${action} default project scripts`;
      if (key === "otlpUrls") return `${action} OTLP telemetry export endpoints`;
      if (key === "cloudSpeechCredentials") return `${action} cloud speech secret references`;
      return `${action} execution setting "${key}"`;
    case "repo-exec":
      return `${action} shared repository execution config "${key}"`;
    case "theme-css":
      return `${action} custom CSS for theme "${key}"`;
    case "text-generator":
      return `${action} text generator "${key}"`;
    case "usage-source":
      return `${action} usage limit source "${key}"`;
    case "source-control-exec":
      return `${action} source control host config "${key}"`;
    case "device-host":
      return `${action} remote device host "${key}"`;
    case "relay":
      return `${action} encrypted relay configuration "${key}"`;
    default:
      return `${action} ${ns}/${key}`;
  }
}

export function describePendingApproval(
  entry: SignedLedgerEntry,
  roster: ResolvedRoster,
  existingApproval: ApprovalRecord | null | undefined,
  options?: { readonly allowSkillAutoAccept?: boolean },
): ProfileSyncPendingApproval {
  const payload = decodeEntryJsonPayload(entry.value);
  const execHash = computeExecHash(entry.ns, entry.key, payload, entry.blobHashes);
  const isUpdate = existingApproval !== undefined && existingApproval !== null;
  const originLabel = roster.selfRecords.get(entry.originMemberId)?.label ?? entry.originMemberId;

  const urls = new Set<string>();
  const secrets = new Set<string>();
  collectUrlsAndSecrets(payload, urls, secrets);

  const warnings: Array<string> = [];
  if (entry.ns === "theme-css") {
    warnings.push("Custom CSS can restyle controls and mask UI prompts (UI redressing risk).");
    if (
      isRecord(payload) &&
      typeof payload.css === "string" &&
      themeCssLoadsRemoteFiles(payload.css)
    ) {
      warnings.push("Custom CSS references external URLs.");
    }
  }
  if (entry.ns === "workflow") {
    warnings.push(
      "Workflows execute code with terminal privileges. Triggers stay disabled until enabled locally.",
    );
  }
  if (entry.ns === "skill" && isUpdate) {
    warnings.push("Current approved skill remains active until you approve this update.");
  }
  if (entry.ns === "settings-exec" && entry.key === "otlpUrls") {
    warnings.push("Telemetry signals will be sent to these OTLP endpoints.");
  }
  if (isUpdate && existingApproval !== null && existingApproval !== undefined) {
    const prevPayload = decodeEntryJsonPayload(existingApproval.snapshot);
    const prevUrls = new Set<string>();
    const prevSecrets = new Set<string>();
    collectUrlsAndSecrets(prevPayload, prevUrls, prevSecrets);
    const nextUrlList = Array.from(urls).sort(compareLex);
    const prevUrlList = Array.from(prevUrls).sort(compareLex);
    if (
      nextUrlList.length > 0 &&
      (nextUrlList.length !== prevUrlList.length ||
        nextUrlList.some((u, idx) => u !== prevUrlList[idx]))
    ) {
      warnings.push("Target endpoint URL changed since your previous approval.");
    }
  }

  return {
    ns: entry.ns,
    key: entry.key,
    execHash,
    originMemberId: entry.originMemberId,
    originLabel,
    summary: summarizePendingTarget(entry.ns, entry.key, payload, isUpdate),
    targetUrls: Array.from(urls).sort(compareLex),
    secretNames: Array.from(secrets).sort(compareLex),
    warnings,
    isUpdate,
    canAutoAcceptUpdates:
      entry.ns === "skill" && isUpdate && options?.allowSkillAutoAccept !== false,
    requiredScopes: [...requiredScopesForProfileSyncApproval(entry.ns, entry.key)],
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(entry.hlcWall)),
  };
}

export interface MassDeleteBreakerInput {
  readonly source: "watcher_scan" | "reconcile_scan" | "explicit_user_delete";
  readonly storeReadable: boolean;
  readonly previousCount: number;
  readonly deletedCount: number;
  readonly confirmedByUser?: boolean;
}

export type MassDeleteBreakerResult =
  | { readonly action: "allow" }
  | { readonly action: "store_unreadable"; readonly reason: string }
  | {
      readonly action: "blocked";
      readonly deletedCount: number;
      readonly previousCount: number;
      readonly ratio: number;
      readonly reason: string;
    };

/**
 * Source-only mass-delete circuit breaker (Spec v6 §7.1).
 * Never runs on explicit user deletes or receivers; treats unreadable stores as zero deletions.
 */
export function evaluateMassDeleteBreaker(input: MassDeleteBreakerInput): MassDeleteBreakerResult {
  if (input.source === "explicit_user_delete") {
    return { action: "allow" };
  }
  if (!input.storeReadable) {
    return {
      action: "store_unreadable",
      reason: "Backing store directory is missing or unreadable; treating scan as zero deletions.",
    };
  }
  if (input.confirmedByUser === true || input.deletedCount <= 0 || input.previousCount <= 0) {
    return { action: "allow" };
  }
  const ratio = input.deletedCount / input.previousCount;
  const exceedsPercentThreshold = input.deletedCount > 5 && ratio > 0.2;
  const wipesWholeStore = input.previousCount >= 3 && input.deletedCount >= input.previousCount;
  if (exceedsPercentThreshold || wipesWholeStore) {
    return {
      action: "blocked",
      deletedCount: input.deletedCount,
      previousCount: input.previousCount,
      ratio,
      reason: `Blocked ${input.deletedCount} of ${input.previousCount} deletions discovered by ${input.source}; confirm explicitly before publishing tombstones.`,
    };
  }
  return { action: "allow" };
}

export interface SyncableLedgerItem {
  readonly ns: string;
  readonly key: string;
  readonly payload: unknown;
}

function isTildeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "~" || value.startsWith("~/") || value.startsWith("~\\"))
  );
}

function isLoopbackHttpUrl(value: string): boolean {
  const parsed = URL.parse(value.trim());
  if (parsed === null) return false;
  return isLocalLoopbackHost(parsed.hostname);
}

/** Strips embedded userinfo (`user:pass@`), query credentials, and hash from an OTLP URL. */
export function sanitizeOtlpUrlForSync(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return "";
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function sanitizeMcpVariableForSync(variable: McpServerVariable): McpServerVariable {
  if (variable.sensitive) {
    return {
      name: variable.name,
      value: "",
      sensitive: true,
    };
  }
  return {
    name: variable.name,
    value: variable.value,
    sensitive: false,
  };
}

function sanitizeMcpOAuthForSync(oauth: McpServerOAuth): McpServerOAuth {
  const clientSecret = oauth.clientSecret;
  return {
    clientId: oauth.clientId,
    ...(oauth.issuer !== undefined ? { issuer: oauth.issuer } : {}),
    ...(oauth.tokenEndpoint !== undefined ? { tokenEndpoint: oauth.tokenEndpoint } : {}),
    ...(oauth.callbackPort !== undefined ? { callbackPort: oauth.callbackPort } : {}),
    ...(clientSecret !== undefined
      ? {
          clientSecret: clientSecret.sensitive
            ? { value: "", sensitive: true }
            : { value: clientSecret.value, sensitive: false },
        }
      : {}),
  };
}

function sanitizeMcpTransportForSync(transport: McpServerTransport): McpServerTransport {
  if (transport.type === "stdio") {
    return {
      type: "stdio",
      command: transport.command,
      args: [...transport.args],
      env: transport.env.map(sanitizeMcpVariableForSync),
    };
  }
  return {
    type: "http",
    url: transport.url,
    headers: transport.headers.map(sanitizeMcpVariableForSync),
    ...(transport.oauth !== undefined ? { oauth: sanitizeMcpOAuthForSync(transport.oauth) } : {}),
  };
}

export function sanitizeMcpProjectOverrideForSync(
  override: McpServerProjectOverride,
): McpServerProjectOverride | null {
  if (override.repository !== undefined) return null;
  if (override.transport === undefined) return null;
  return {
    enabled: override.enabled ?? true,
    transport: sanitizeMcpTransportForSync(override.transport),
  };
}

/** Strips strictly machine-local grace/notice fields from `storageCleanup`, keeping portable retention rules. */
function sanitizeStorageCleanupForSync(
  cleanup: ServerSettings["storageCleanup"],
): Omit<ServerSettings["storageCleanup"], "defaultsGraceUntil" | "defaultsNoticeDismissed"> {
  const {
    defaultsGraceUntil: _grace,
    defaultsNoticeDismissed: _notice,
    ...portableRules
  } = cleanup;
  return portableRules;
}

function splitProviderInstanceForSync(
  instanceId: string,
  instance: ProviderInstanceConfig,
): {
  readonly shared: Record<string, unknown> | null;
  readonly exec: Record<string, unknown> | null;
} {
  // Retired driver is excluded from cross-machine sync.
  if (instance.driver === "grok") {
    return { shared: null, exec: null };
  }
  const rawConfig = isRecord(instance.config) ? instance.config : {};
  const isLocalAcpRegistry = instance.driver === "acpRegistry" && rawConfig.source === "local";

  const sharedConfig: Record<string, unknown> = {};
  const execConfig: Record<string, unknown> = {};

  for (const [field, value] of Object.entries(rawConfig)) {
    if (value === undefined) continue;
    if (SHARED_PROVIDER_CONFIG_KEYS.has(field)) {
      sharedConfig[field] = value;
      continue;
    }
    if (TILDE_PATH_PROVIDER_KEYS.has(field)) {
      if (isTildeRelativePath(value)) {
        execConfig[field] = value;
      }
      continue;
    }
    if (NON_LOOPBACK_URL_PROVIDER_KEYS.has(field)) {
      if (typeof value === "string" && value.trim().length > 0 && !isLoopbackHttpUrl(value)) {
        execConfig[field] = value.trim();
      }
      continue;
    }
    if (SECRET_REF_PROVIDER_KEYS.has(field)) {
      continue;
    }
    if (instance.driver === "acpRegistry" && !isLocalAcpRegistry) {
      if (field === "source" && value === "registry") {
        execConfig.source = "registry";
      } else if (field === "agentId" && typeof value === "string" && value.trim().length > 0) {
        execConfig.agentId = value.trim();
      } else if (field === "distribution" && typeof value === "string") {
        execConfig.distribution = value;
      }
    }
  }

  const desiredEnabled = resolveProviderInstanceEnabled(instance);
  const shared: Record<string, unknown> = {
    driver: instance.driver,
    desiredEnabled,
    ...(instance.usageAccess === "allowed" || instance.usageAccess === "denied"
      ? { usageAccess: instance.usageAccess }
      : {}),
    ...(instance.displayName !== undefined ? { displayName: instance.displayName } : {}),
    ...(instance.accentColor !== undefined ? { accentColor: instance.accentColor } : {}),
    ...(Object.keys(sharedConfig).length > 0 ? { config: sharedConfig } : {}),
  };

  const sanitizedEnv =
    instance.environment !== undefined && instance.environment.length > 0
      ? instance.environment.map((entry) => ({
          name: entry.name,
          value: entry.sensitive ? "" : entry.value,
          sensitive: entry.sensitive,
        }))
      : undefined;

  const hasExecContent =
    (sanitizedEnv !== undefined && sanitizedEnv.length > 0) || Object.keys(execConfig).length > 0;
  const exec: Record<string, unknown> | null = hasExecContent
    ? {
        driver: instance.driver,
        instanceId,
        ...(sanitizedEnv !== undefined ? { environment: sanitizedEnv } : {}),
        ...(Object.keys(execConfig).length > 0 ? { config: execConfig } : {}),
      }
    : null;

  return { shared, exec };
}

function sanitizeSourceControlSharedHostPayload(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!SOURCE_CONTROL_SHARED_HOST_FIELDS.has(field)) continue;
    if (typeof value === "string") {
      if (value === SECRET_REDACTED) continue;
      clean[field] = value;
    } else if (typeof value === "boolean" || typeof value === "number") {
      clean[field] = value;
    }
  }
  return clean;
}

/** Filters `repo-settings` overrides strictly to Class A shared keys and applies machine clamping. */
export function sanitizeSharedRepoOverridesForSync(
  rawOverrides: Readonly<Record<string, unknown>>,
  machineSettings?: Pick<
    ServerSettings,
    "disabledSkills" | "mcpServers" | "providerInstances" | "projectSettingsOverrides"
  > | null,
): ProjectSettingsOverrides {
  const clean: Record<string, unknown> = {};
  const machineDisabledSkillsLower = new Set(
    (machineSettings?.disabledSkills ?? []).map((skill) => skill.toLowerCase()),
  );

  for (const [key, value] of Object.entries(rawOverrides)) {
    if (value === undefined) continue;

    if (key === "mcpServers") {
      if (!isRecord(value)) continue;
      const cleanMcp: Record<string, McpServerProjectOverride> = {};
      for (const [name, entry] of Object.entries(value)) {
        if (!isRecord(entry) || typeof entry.enabled !== "boolean") continue;
        // Transports belong in Class B `repo-exec`; `.mcp.json` trust (`repository`) is strictly local.
        if (entry.transport !== undefined || entry.repository !== undefined) continue;
        const machineServer =
          machineSettings !== null &&
          machineSettings !== undefined &&
          Object.hasOwn(machineSettings.mcpServers, name)
            ? machineSettings.mcpServers[name as keyof ServerSettings["mcpServers"]]
            : undefined;
        if (entry.enabled === true && machineServer?.enabled === false) continue;
        cleanMcp[name] = { enabled: entry.enabled };
      }
      if (Object.keys(cleanMcp).length > 0) {
        clean.mcpServers = cleanMcp;
      }
      continue;
    }

    if (key === "providerInstances") {
      if (!isRecord(value)) continue;
      const cleanProviders: Record<string, ProjectProviderInstanceOverride> = {};
      for (const [instanceId, entry] of Object.entries(value)) {
        if (!isRecord(entry) || typeof entry.enabled !== "boolean") continue;
        if (
          entry.enabled === true &&
          machineSettings !== null &&
          machineSettings !== undefined &&
          !resolveClampedProjectProviderInstanceEnabled(
            machineSettings,
            null,
            instanceId as ProviderInstanceId,
          )
        ) {
          continue;
        }
        cleanProviders[instanceId] = { enabled: entry.enabled };
      }
      if (Object.keys(cleanProviders).length > 0) {
        clean.providerInstances = cleanProviders;
      }
      continue;
    }

    if (key === "disabledSkills") {
      if (!isRecord(value)) continue;
      const cleanSkills: Record<string, boolean> = {};
      for (const [skillName, disabled] of Object.entries(value)) {
        if (typeof disabled !== "boolean") continue;
        if (disabled === false && machineDisabledSkillsLower.has(skillName.toLowerCase())) {
          continue;
        }
        cleanSkills[skillName] = disabled;
      }
      if (Object.keys(cleanSkills).length > 0) {
        clean.disabledSkills = cleanSkills;
      }
      continue;
    }

    if (
      Object.hasOwn(PROJECT_SCOPED_SYNC_RULES, key) &&
      PROJECT_SCOPED_SYNC_RULES[key as ProjectScopedServerSettingKey] === "shared"
    ) {
      clean[key] = value;
    }
  }

  return clean as ProjectSettingsOverrides;
}

function splitSourceControlHostForSync(
  kind: string,
  rawHost: Readonly<Record<string, unknown>>,
): {
  readonly shared: Record<string, unknown> | null;
  readonly exec: Record<string, unknown> | null;
} {
  const shared = sanitizeSourceControlSharedHostPayload(rawHost);
  const exec: Record<string, unknown> = {};

  const stripRawSecretsDeep = (val: unknown): unknown => {
    if (typeof val === "string") return val === SECRET_REDACTED ? undefined : val;
    if (Array.isArray(val)) return val.map(stripRawSecretsDeep).filter((v) => v !== undefined);
    if (isRecord(val)) {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(val)) {
        if (k === "signIns") continue;
        if (/(?:token|secret|password|apiKey)/i.test(k)) {
          continue;
        }
        const cleaned = stripRawSecretsDeep(child);
        if (cleaned !== undefined) out[k] = cleaned;
      }
      return out;
    }
    return val;
  };

  for (const [field, value] of Object.entries(rawHost)) {
    // OAuth signIns and local migration retirement flags stay strictly local (Class C).
    if (
      field === "signIns" ||
      field === "credentialRetired" ||
      field === "kind" ||
      value === undefined
    ) {
      continue;
    }
    if (SOURCE_CONTROL_SHARED_HOST_FIELDS.has(field)) continue;
    if (/(?:token|secret|password|apiKey)/i.test(field)) {
      continue;
    }
    if (SOURCE_CONTROL_EXEC_KEY_PATTERN.test(field)) {
      const cleaned = stripRawSecretsDeep(value);
      if (cleaned !== undefined && !(isRecord(cleaned) && Object.keys(cleaned).length === 0)) {
        exec[field] = cleaned;
      }
    }
  }

  return {
    shared: Object.keys(shared).length > 0 ? { kind, ...shared } : null,
    exec: Object.keys(exec).length > 0 ? { kind, ...exec } : null,
  };
}

/**
 * Splits a decoded `ServerSettings` object into canonical ledger items across Class A and Class B
 * namespaces according to `SERVER_SETTINGS_SYNC`, strictly dropping Class C keys and raw secrets.
 */
export function splitServerSettingsForSync(
  settings: ServerSettings,
  options?: { readonly onlyKeys?: ReadonlySet<string> },
): ReadonlyArray<SyncableLedgerItem> {
  const onlyKeys = options?.onlyKeys;
  const shouldInclude = (key: string): boolean => onlyKeys === undefined || onlyKeys.has(key);
  const items: Array<SyncableLedgerItem> = [];

  for (const [key, rule] of Object.entries(SERVER_SETTINGS_SYNC)) {
    if (rule === "local" || rule === "legacy") continue;
    if (!shouldInclude(key)) continue;

    if (key === "favorites") {
      if (settings.favorites !== null) {
        for (const fav of settings.favorites) {
          items.push({
            ns: "model-favorite",
            key: `${fav.provider}/${fav.model}`,
            payload: { provider: fav.provider, model: fav.model },
          });
        }
      }
      continue;
    }

    if (key === "providerModelPreferences") {
      if (settings.providerModelPreferences !== null) {
        for (const [instanceId, pref] of Object.entries(settings.providerModelPreferences)) {
          items.push({
            ns: "model-pref",
            key: instanceId,
            payload: pref,
          });
        }
      }
      continue;
    }

    if (key === "providerPools") {
      for (const [poolId, pool] of Object.entries(settings.providerPools)) {
        items.push({
          ns: "provider-pool",
          key: poolId,
          payload: pool,
        });
      }
      continue;
    }

    if (key === "defaultTheme" || key === "defaultThemeSetAt") {
      if (key === "defaultTheme" || !shouldInclude("defaultTheme")) {
        items.push({
          ns: "theme-default",
          key: "theme",
          payload: {
            defaultTheme: settings.defaultTheme,
            defaultThemeSetAt: settings.defaultThemeSetAt,
          },
        });
      }
      continue;
    }

    if (key === "defaultAppearance" || key === "defaultAppearanceSetAt") {
      if (key === "defaultAppearance" || !shouldInclude("defaultAppearance")) {
        items.push({
          ns: "theme-default",
          key: "appearance",
          payload: {
            defaultAppearance: settings.defaultAppearance,
            defaultAppearanceSetAt: settings.defaultAppearanceSetAt,
          },
        });
      }
      continue;
    }

    if (key === "defaultSidebarRowLayout" || key === "defaultSidebarRowLayoutSetAt") {
      if (key === "defaultSidebarRowLayout" || !shouldInclude("defaultSidebarRowLayout")) {
        items.push({
          ns: "theme-default",
          key: "sidebarRowLayout",
          payload: {
            defaultSidebarRowLayout: settings.defaultSidebarRowLayout,
            defaultSidebarRowLayoutSetAt: settings.defaultSidebarRowLayoutSetAt,
          },
        });
      }
      continue;
    }

    if (key === "githubStarPromptDismissed") {
      if (settings.githubStarPromptDismissed === true) {
        items.push({ ns: "settings", key, payload: true });
      }
      continue;
    }

    if (rule === "shared") {
      const value = settings[key as keyof ServerSettings];
      if (value !== undefined) {
        items.push({ ns: "settings", key, payload: value });
      }
      continue;
    }

    if (rule === "approval") {
      switch (key) {
        case "defaultProjectScripts":
          items.push({
            ns: "settings-exec",
            key: "defaultProjectScripts",
            payload: settings.defaultProjectScripts,
          });
          break;
        case "cloudSpeechCredentials":
          // Raw voice credentials stay local (Class C) or sync through ProfileCredentials.
          break;
        case "textGenerators":
          for (const [id, gen] of Object.entries(settings.textGenerators)) {
            items.push({
              ns: "text-generator",
              key: id,
              payload: {
                kind: gen.kind,
                ...(gen.label !== undefined ? { label: gen.label } : {}),
                baseUrl: gen.baseUrl,
                apiKey: "",
                enabled: gen.enabled,
              },
            });
          }
          break;
        case "usageLimitSources":
          for (const [id, src] of Object.entries(settings.usageLimitSources)) {
            const cleaned: Record<string, unknown> = { ...src };
            if ("managementKey" in cleaned) {
              cleaned.managementKey = "";
            }
            items.push({ ns: "usage-source", key: id, payload: cleaned });
          }
          break;
        case "deviceHosts":
          for (const host of settings.deviceHosts) {
            items.push({
              ns: "device-host",
              key: `ssh/${host.id}`,
              payload: {
                kind: host.kind,
                id: host.id,
                label: host.label,
                target: host.target,
                ...(host.port !== undefined ? { port: host.port } : {}),
                ...(isTildeRelativePath(host.identityFile)
                  ? { identityFile: host.identityFile }
                  : {}),
              },
            });
          }
          break;
        case "easDeviceHosts":
          for (const host of settings.easDeviceHosts) {
            items.push({
              ns: "device-host",
              key: `eas/${host.id}`,
              payload: {
                ...host,
                accessToken: "",
              },
            });
          }
          break;
        case "farmDeviceHosts":
          for (const host of settings.farmDeviceHosts) {
            if (isLoopbackHttpUrl(host.hubUrl)) continue;
            items.push({
              ns: "device-host",
              key: `farm/${host.id}`,
              payload: {
                ...host,
                token: "",
              },
            });
          }
          break;
      }
      continue;
    }

    // Split composite fields
    if (key === "providerInstances") {
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        const split = splitProviderInstanceForSync(instanceId, instance);
        if (split.shared !== null) {
          items.push({ ns: "provider", key: instanceId, payload: split.shared });
        }
        if (split.exec !== null) {
          items.push({ ns: "provider-exec", key: instanceId, payload: split.exec });
        }
      }
      continue;
    }

    if (key === "mcpServers") {
      for (const [name, entry] of Object.entries(settings.mcpServers)) {
        // `.mcp.json`-trusted repository entries never enter the synced ledger.
        if (
          "repository" in entry &&
          (entry as { readonly repository?: unknown }).repository !== undefined
        ) {
          continue;
        }
        items.push({
          ns: "mcp",
          key: name,
          payload: { transport: sanitizeMcpTransportForSync(entry.transport) },
        });
        items.push({
          ns: "mcp-switch",
          key: name,
          payload: { enabled: entry.enabled },
        });
      }
      continue;
    }

    if (key === "sourceControlHosts") {
      for (const [kind, rawHost] of Object.entries(settings.sourceControlHosts)) {
        if (!isRecord(rawHost)) continue;
        const split = splitSourceControlHostForSync(kind, rawHost);
        if (split.shared !== null) {
          items.push({
            ns: "settings",
            key: `sourceControlHost.${kind}`,
            payload: split.shared,
          });
        }
        if (split.exec !== null) {
          items.push({
            ns: "source-control-exec",
            key: kind,
            payload: split.exec,
          });
        }
      }
      continue;
    }

    if (key === "observability") {
      const otlpTracesUrl = sanitizeOtlpUrlForSync(settings.observability.otlpTracesUrl);
      const otlpMetricsUrl = sanitizeOtlpUrlForSync(settings.observability.otlpMetricsUrl);
      const otlpLogsUrl = sanitizeOtlpUrlForSync(settings.observability.otlpLogsUrl);
      if (otlpTracesUrl.length > 0 || otlpMetricsUrl.length > 0 || otlpLogsUrl.length > 0) {
        items.push({
          ns: "settings-exec",
          key: "otlpUrls",
          payload: { otlpTracesUrl, otlpMetricsUrl, otlpLogsUrl },
        });
      }
      continue;
    }

    if (key === "storageCleanup") {
      items.push({
        ns: "settings",
        key: "storageCleanup",
        payload: sanitizeStorageCleanupForSync(settings.storageCleanup),
      });
    }
  }

  return items;
}

export interface ExtractSyncableServerSettingsInput {
  /** Raw parsed JSON from user `settings.json` BEFORE ManagedPolicy defaults/locks overlay. */
  readonly rawStoredSettings: Readonly<Record<string, unknown>> | undefined;
  /** Decoded user settings (pre-overlay when available). */
  readonly userSettings: ServerSettings;
  /** `ManagedPolicy.settings.defaults`; omitted keys equal to a non-built-in policy default are skipped. */
  readonly managedDefaults?: ServerSettings;
  /** Locked setting paths from `ManagedPolicy.summary.lockedSettings`. */
  readonly lockedPaths?: ReadonlyArray<string>;
  /** Local machine override keys (`${ns}/${key}`), skipped from publishing to Shared Profile. */
  readonly machineOverrideKeys?: ReadonlySet<string>;
  /** Keys explicitly edited in this save (allowed to emit even if value equals built-in default). */
  readonly explicitlyChangedKeys?: ReadonlySet<string>;
}

export function isEntryMachineOverridden(
  overrides: ReadonlySet<string> | undefined,
  ns: string,
  key: string,
): boolean {
  if (overrides === undefined || overrides.size === 0) return false;
  if (overrides.has(`${ns}/${key}`)) return true;
  if (ns === "provider-exec" && overrides.has(`provider/${key}`)) return true;
  if (ns === "provider-pool" && overrides.has("settings/providerPools")) return true;
  if (ns === "model-favorite" && overrides.has("settings/favorites")) return true;
  if (ns === "model-pref" && overrides.has("settings/providerModelPreferences")) return true;
  if (ns === "mcp-switch" && overrides.has(`mcp/${key}`)) return true;
  if (ns === "theme-default" && key === "theme" && overrides.has("settings/defaultTheme")) {
    return true;
  }
  if (
    ns === "theme-default" &&
    key === "appearance" &&
    overrides.has("settings/defaultAppearance")
  ) {
    return true;
  }
  return false;
}

/**
 * Preserves withheld (unapproved custom `provider-exec`) pool members from the live ledger
 * `settings/providerPools` entry when publishing local edits so editing any pool on a machine
 * with a pending approval never drops unapproved members across the fleet.
 */
export function preserveWithheldProviderPoolMembers(input: {
  readonly outgoingPools: unknown;
  readonly existingLedgerPools: unknown;
  readonly withheldProviderExecIds: ReadonlySet<string>;
}): unknown {
  if (
    input.withheldProviderExecIds.size === 0 ||
    !isRecord(input.outgoingPools) ||
    !isRecord(input.existingLedgerPools)
  ) {
    return input.outgoingPools;
  }
  let changed = false;
  const mergedPools: Record<string, unknown> = {};
  for (const [poolId, rawOutgoing] of Object.entries(input.outgoingPools)) {
    const rawExisting = input.existingLedgerPools[poolId];
    if (
      !isRecord(rawOutgoing) ||
      !Array.isArray(rawOutgoing.members) ||
      !isRecord(rawExisting) ||
      !Array.isArray(rawExisting.members)
    ) {
      mergedPools[poolId] = rawOutgoing;
      continue;
    }
    const poolDriver = typeof rawOutgoing.driver === "string" ? rawOutgoing.driver : null;
    const outgoingMemberIds = new Set<string>();
    for (const member of rawOutgoing.members) {
      if (isRecord(member) && typeof member.instanceId === "string") {
        outgoingMemberIds.add(member.instanceId);
      }
    }
    const missingWithheld: Array<{
      readonly member: unknown;
      readonly anchorId: string | null;
      readonly originalIndex: number;
    }> = [];
    let lastAnchorId: string | null = null;
    for (let idx = 0; idx < rawExisting.members.length; idx += 1) {
      const member = rawExisting.members[idx];
      const id =
        isRecord(member) && typeof member.instanceId === "string" ? member.instanceId : null;
      if (
        id !== null &&
        input.withheldProviderExecIds.has(id) &&
        id !== poolDriver &&
        !outgoingMemberIds.has(id)
      ) {
        missingWithheld.push({ member, anchorId: lastAnchorId, originalIndex: idx });
        lastAnchorId = id;
      } else if (id !== null && outgoingMemberIds.has(id)) {
        lastAnchorId = id;
      }
    }
    if (missingWithheld.length === 0) {
      mergedPools[poolId] = rawOutgoing;
      continue;
    }
    const nextMembers = [...rawOutgoing.members];
    for (const entry of missingWithheld) {
      if (entry.anchorId !== null) {
        const anchorIdx = nextMembers.findIndex(
          (candidate) => isRecord(candidate) && candidate.instanceId === entry.anchorId,
        );
        if (anchorIdx >= 0) {
          nextMembers.splice(anchorIdx + 1, 0, entry.member);
          continue;
        }
      }
      nextMembers.splice(Math.min(entry.originalIndex, nextMembers.length), 0, entry.member);
    }
    mergedPools[poolId] = { ...rawOutgoing, members: nextMembers };
    changed = true;
  }
  return changed ? mergedPools : input.outgoingPools;
}

/** Whether a local `providerInstances[id]` entry already contains local or synced execution settings. */
export function providerInstanceHasLocalExecConfig(
  instanceId: string,
  instance: ProviderInstanceConfig | undefined,
): boolean {
  if (instance === undefined) return false;
  if (splitProviderInstanceForSync(instanceId, instance).exec !== null) return true;
  if (instance.environment !== undefined && instance.environment.length > 0) return true;
  if (isRecord(instance.config)) {
    for (const [field, value] of Object.entries(instance.config)) {
      if (SHARED_PROVIDER_CONFIG_KEYS.has(field)) continue;
      if (value !== undefined && value !== null && value !== "") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts syncable settings strictly from pre-overlay user state (Spec v6 §4.1).
 * Never emits policy-locked keys or reset tombstones for keys omitted because they match a policy default.
 */
export function extractSyncableServerSettings(
  input: ExtractSyncableServerSettingsInput,
): ReadonlyArray<SyncableLedgerItem> {
  const raw = input.rawStoredSettings ?? {};
  const managedDefaults = input.managedDefaults ?? DEFAULT_SERVER_SETTINGS;
  const lockedSummary =
    input.lockedPaths !== undefined && input.lockedPaths.length > 0
      ? { lockedSettings: input.lockedPaths }
      : undefined;

  const eligibleKeys = new Set<string>();
  const restrictToExplicit = input.explicitlyChangedKeys !== undefined;
  for (const key of Object.keys(SERVER_SETTINGS_SYNC)) {
    const rule = SERVER_SETTINGS_SYNC[key as keyof ServerSettings];
    if (rule === "local" || rule === "legacy") continue;
    if (lockedSummary !== undefined && isManagedSettingPath(lockedSummary, key)) continue;

    if (restrictToExplicit) {
      if (!input.explicitlyChangedKeys.has(key)) continue;
      eligibleKeys.add(key);
      continue;
    }

    const presentInRaw = Object.hasOwn(raw, key) && raw[key] !== undefined;

    const policyChangedDefault = !Equal.equals(
      managedDefaults[key as keyof ServerSettings],
      DEFAULT_SERVER_SETTINGS[key as keyof ServerSettings],
    );

    // Key absent because stripDefaultServerSettings matched a policy default: never emit reset/default.
    if (!presentInRaw && policyChangedDefault) {
      continue;
    }

    if (presentInRaw) {
      eligibleKeys.add(key);
    }
  }

  const split = splitServerSettingsForSync(input.userSettings, { onlyKeys: eligibleKeys });
  const overrides = input.machineOverrideKeys;
  return split.filter((item) => {
    if (isEntryMachineOverridden(overrides, item.ns, item.key)) {
      return false;
    }
    if (lockedSummary !== undefined) {
      for (const path of policyPathsForEntry(item.ns, item.key)) {
        if (isManagedSettingPath(lockedSummary, path)) return false;
      }
    }
    return true;
  });
}

export interface SyncedSkillPayload {
  readonly slug: string;
  readonly description?: string;
  readonly manifest: ReadonlyArray<SkillManifestFileEntry>;
  readonly contentHash: string;
}

export interface SyncedPluginPayload {
  readonly id: PluginId;
  readonly kind: "git" | "bundle";
  readonly contentHash: string;
  readonly totalBytes?: number;
  readonly git?: {
    readonly url: string;
    readonly commit: string;
    readonly subdir?: string;
  };
  readonly manifest: ReadonlyArray<{
    readonly path: string;
    readonly executable: boolean;
    readonly sha256: string;
    readonly size: number;
  }>;
  readonly shareableConfig?: Readonly<Record<string, string | number | boolean>>;
}

export interface SyncedWorkflowPayload {
  readonly workflowKey: string;
  readonly name: string;
  readonly closure: WorkflowImportClosure;
  /** Optional designated member ID whose host fires triggers; non-designated hosts keep triggers disabled. */
  readonly runsOn?: ProfileMemberId | null;
}

export interface SyncedThemePayload {
  readonly theme: SyncedThemeFile;
  readonly background?: {
    readonly extension: SyncedThemeBackground["extension"];
    readonly sha256: string;
  } | null;
}

export interface SyncedMemoryPayload {
  readonly scope: MemoryScopeId;
  readonly scopeLabel?: string;
  readonly name: string;
  readonly note: SyncedMemoryNote;
}

export interface SyncedRepoSettingsPayload {
  readonly overrides: ProjectSettingsOverrides;
  /** False for metadata-only backfills so local non-promoted overrides are preserved on reconcile. */
  readonly overridesAuthoritative?: boolean;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
  readonly issueTrackerBinding?: PortableIssueTrackerRepoBinding | null;
}

const decodeStoredProjectIconOption = Schema.decodeUnknownOption(StoredProjectIcon);

/** Validates and normalizes a synced `projectIcon` override (`null` clears; invalid values return `undefined`). */
export function sanitizeProjectIconForSync(icon: unknown): ProjectIconOverride | null | undefined {
  if (icon === undefined) return undefined;
  if (icon === null) return null;
  const decoded = decodeStoredProjectIconOption(icon);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

function normalizePathSlash(raw: string): string {
  return raw.replaceAll("\\", "/");
}

function canonicalizeAbsolutePath(rawPath: string): {
  readonly prefix: string;
  readonly segments: ReadonlyArray<string>;
} | null {
  const replaced = normalizePathSlash(rawPath).trim();
  if (replaced.length === 0 || replaced.includes("\0")) return null;
  let prefix = "";
  let rest = replaced;
  if (/^[A-Za-z]:\//.test(replaced)) {
    prefix = replaced.slice(0, 3);
    rest = replaced.slice(3);
  } else if (replaced.startsWith("//")) {
    prefix = "//";
    rest = replaced.slice(2);
  } else if (replaced.startsWith("/")) {
    prefix = "/";
    rest = replaced.slice(1);
  } else {
    return null;
  }
  const segments: Array<string> = [];
  for (const part of rest.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return { prefix, segments };
}

function posixBasename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function normalizeRelativeRepoFolderPath(rawPath: string): string | null {
  const replaced = normalizePathSlash(rawPath).trim();
  if (
    replaced.length === 0 ||
    replaced.includes("\0") ||
    replaced.startsWith("/") ||
    /^[A-Za-z]:/.test(replaced)
  ) {
    return null;
  }
  const segments = replaced.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
  }
  return segments.join("/");
}

function pathWithinWorkspaceRoot(workspaceRoot: string, targetPath: string): string | null {
  const root = canonicalizeAbsolutePath(workspaceRoot);
  if (root === null) return null;
  const target = canonicalizeAbsolutePath(targetPath);
  if (target === null) return null;
  if (root.prefix.toLowerCase() !== target.prefix.toLowerCase()) return null;
  if (target.segments.length <= root.segments.length) return null;
  const caseInsensitive = /^[A-Za-z]:\//.test(root.prefix);
  for (let i = 0; i < root.segments.length; i += 1) {
    const a = root.segments[i]!;
    const b = target.segments[i]!;
    if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
      return null;
    }
  }
  const relSegments = target.segments.slice(root.segments.length);
  return normalizeRelativeRepoFolderPath(relSegments.join("/"));
}

function joinWorkspaceRootAndRelative(workspaceRoot: string, relPosixPath: string): string | null {
  const root = canonicalizeAbsolutePath(workspaceRoot);
  const rel = normalizeRelativeRepoFolderPath(relPosixPath);
  if (root === null || rel === null) return null;
  const useBackslash = workspaceRoot.includes("\\") && !workspaceRoot.includes("/");
  const sep = useBackslash ? "\\" : "/";
  const prefix = useBackslash ? root.prefix.replaceAll("/", "\\") : root.prefix;
  const allSegments = [...root.segments, ...rel.split("/")];
  return `${prefix}${allSegments.join(sep)}`;
}

/**
 * Extracts portable repo-relative POSIX tracked folders strictly inside `workspaceRoot`,
 * omitting auto-discovered (`discovered: true`) and external-path folders.
 */
export function sanitizeTrackedFoldersForSync(
  folders: ReadonlyArray<ProjectTrackedFolder> | undefined,
  workspaceRoot: string,
): ReadonlyArray<{ readonly path: string; readonly name: string }> {
  if (!Array.isArray(folders) || folders.length === 0 || workspaceRoot.trim().length === 0) {
    return [];
  }
  const byRel = new Map<string, { readonly path: string; readonly name: string }>();
  for (const folder of folders) {
    if (folder.discovered === true) continue;
    const rel = pathWithinWorkspaceRoot(workspaceRoot, folder.path);
    if (rel === null) continue;
    const name = folder.name.trim().length > 0 ? folder.name.trim() : posixBasename(rel);
    byRel.set(rel, { path: rel, name });
  }
  return Array.from(byRel.values()).sort((a, b) => compareLex(a.path, b.path));
}

/**
 * Resolves synced repo-relative tracked folders onto a local checkout's `workspaceRoot`,
 * preserving any existing machine-local user-added folders outside `workspaceRoot`.
 */
export function resolveSyncedTrackedFolders(
  relativeFolders: ReadonlyArray<{ readonly path: string; readonly name: string }>,
  workspaceRoot: string,
  existingFolders: ReadonlyArray<ProjectTrackedFolder> = [],
): ReadonlyArray<Omit<ProjectTrackedFolder, "discovered">> {
  const byAbs = new Map<string, Omit<ProjectTrackedFolder, "discovered">>();

  // Preserve locally added folders pointing outside this checkout root.
  for (const existing of existingFolders) {
    if (existing.discovered === true) continue;
    if (pathWithinWorkspaceRoot(workspaceRoot, existing.path) === null) {
      const canonical = canonicalizeAbsolutePath(existing.path);
      const dedupeKey =
        canonical !== null ? `${canonical.prefix}${canonical.segments.join("/")}` : existing.path;
      byAbs.set(dedupeKey, { path: existing.path, name: existing.name });
    }
  }

  for (const incoming of relativeFolders) {
    const rel = normalizeRelativeRepoFolderPath(incoming.path);
    if (rel === null) continue;
    const abs = joinWorkspaceRootAndRelative(workspaceRoot, rel);
    if (abs === null || pathWithinWorkspaceRoot(workspaceRoot, abs) === null) continue;
    const canonical = canonicalizeAbsolutePath(abs);
    const dedupeKey =
      canonical !== null ? `${canonical.prefix}${canonical.segments.join("/")}` : abs;
    const name =
      typeof incoming.name === "string" && incoming.name.trim().length > 0
        ? incoming.name.trim()
        : posixBasename(rel);
    byAbs.set(dedupeKey, { path: abs, name });
  }

  return Array.from(byAbs.values());
}

/** Canonical `issue-tracker-account` ledger key for a tracker's default or named account. */
export function issueTrackerAccountKey(tracker: string, accountId: string | null): string {
  return accountId === null ? `${tracker}/default` : `${tracker}/account/${accountId}`;
}

/** Parses an `issue-tracker-account` ledger key back into `{ tracker, accountId }`. */
export function parseIssueTrackerAccountKey(
  key: string,
): { readonly tracker: string; readonly accountId: string | null } | null {
  const defaultSuffix = "/default";
  if (key.endsWith(defaultSuffix) && key.length > defaultSuffix.length) {
    const tracker = key.slice(0, -defaultSuffix.length);
    if (!tracker.includes("/")) return { tracker, accountId: null };
  }
  const sep = "/account/";
  const idx = key.indexOf(sep);
  if (idx > 0 && idx + sep.length < key.length) {
    const tracker = key.slice(0, idx);
    const accountId = key.slice(idx + sep.length);
    if (!tracker.includes("/") && !accountId.includes("/")) {
      return { tracker, accountId };
    }
  }
  return null;
}

const DEFAULT_PROJECT_SCRIPTS_SUFFIX = "/defaultProjectScripts";

/**
 * Splits a `repo-exec` key (`<repoScopeKey>/defaultProjectScripts` or `<repoScopeKey>/mcp/<server>`).
 * Checks `/defaultProjectScripts` before `/mcp/` so repos literally named `mcp` never misparse.
 */
export function parseRepoExecKey(
  key: string,
): { readonly repoScopeKey: string; readonly itemKey: string } | null {
  if (
    key.endsWith(DEFAULT_PROJECT_SCRIPTS_SUFFIX) &&
    key.length > DEFAULT_PROJECT_SCRIPTS_SUFFIX.length
  ) {
    return {
      repoScopeKey: key.slice(0, -DEFAULT_PROJECT_SCRIPTS_SUFFIX.length),
      itemKey: "defaultProjectScripts",
    };
  }
  const mcpIdx = key.lastIndexOf("/mcp/");
  if (mcpIdx > 0 && mcpIdx + "/mcp/".length < key.length) {
    const serverName = key.slice(mcpIdx + "/mcp/".length);
    if (!serverName.includes("/")) {
      return {
        repoScopeKey: key.slice(0, mcpIdx),
        itemKey: `mcp/${serverName}`,
      };
    }
  }
  const sep = key.lastIndexOf("/");
  if (sep <= 0 || sep >= key.length - 1) return null;
  return {
    repoScopeKey: key.slice(0, sep),
    itemKey: key.slice(sep + 1),
  };
}

export interface AppliedProjectionHashState {
  readonly entryId: string;
  readonly contentHash: string;
}

export interface AppliedProjectionHashCallback {
  readonly set: (
    ns: string,
    key: string,
    entryId: string,
    contentHash: string,
  ) => Effect.Effect<void>;
  readonly remove: (ns: string, key: string) => Effect.Effect<void>;
}

export interface ProjectorStoreHooks {
  readonly getServerSettings?: () => Effect.Effect<ServerSettings, ProfileSyncError>;
  readonly applyServerSettings?: (
    nextSettings: ServerSettings,
    patch: ServerSettingsPatch,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applyRepoSettings?: (
    repoScopeKey: string,
    payload: SyncedRepoSettingsPayload,
  ) => Effect.Effect<void | { readonly matchedCount: number }, ProfileSyncError>;
  readonly applyRepoExec?: (input: {
    readonly repoScopeKey: string;
    readonly itemKey: string;
    readonly payload: unknown;
    readonly deleted: boolean;
  }) => Effect.Effect<void | { readonly matchedCount: number }, ProfileSyncError>;
  readonly applyInstruction?: (input: {
    readonly scope: "shared" | "repo";
    readonly repoScopeKey?: string;
    readonly text: string;
    readonly originMemberId: ProfileMemberId;
    readonly savedAt: string;
  }) => Effect.Effect<
    { readonly changed: boolean; readonly previousText: string },
    ProfileSyncError
  >;
  readonly applyMemoryBatch?: (
    entries: ReadonlyArray<SyncedMemoryBatchEntry>,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applySkill?: (input: {
    readonly slug: string;
    readonly payload: SyncedSkillPayload;
    readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array | null>;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly removeSkill?: (slug: string) => Effect.Effect<void, ProfileSyncError>;
  readonly applyPlugin?: (input: {
    readonly id: PluginId;
    readonly payload: SyncedPluginPayload;
    readonly originMemberId: ProfileMemberId;
    readonly originLabel: string;
    readonly originEnvironmentId?: string;
    readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array | null>;
    readonly resolveShadowedNative?: "use_shared" | "keep_local";
    readonly maxBundleBytes?: number;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly removePlugin?: (id: PluginId) => Effect.Effect<void, ProfileSyncError>;
  readonly applyWorkflow?: (input: {
    readonly workflowKey: string;
    readonly payload: SyncedWorkflowPayload;
    readonly localMemberId: ProfileMemberId;
    /** Previous locally approved `runsOn` target, or `undefined` on first install. */
    readonly previousRunsOn?: ProfileMemberId | null | undefined;
    readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array | null>;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly removeWorkflow?: (
    workflowKey: string,
    name: string,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applyScheduleReplicas?: (
    replicas: ReadonlyArray<ScheduleReplica>,
    localMemberId: ProfileMemberId,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly removeScheduleReplica?: (
    ownerMemberId: ProfileMemberId,
    taskId: ScheduledTaskId,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applyTheme?: (input: {
    readonly themeId: string;
    readonly theme: SyncedThemeFile;
    readonly background?: SyncedThemeBackground | null;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly removeTheme?: (themeId: string) => Effect.Effect<void, ProfileSyncError>;
  readonly applyThemeCss?: (
    themeId: string,
    css: string | null,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applyAtomicThemeDefault?: (
    input: AtomicThemeDefaultInput,
  ) => Effect.Effect<void, ProfileSyncError>;
  readonly applyKeybindingDeltas?: (input: {
    readonly platform: KeybindingSyncPlatform;
    readonly entries: ReadonlyArray<SyncedKeybindingDeltaPatch>;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly applyIssueTrackerAccount?: (input: {
    readonly key: string;
    readonly payload: unknown;
    readonly deleted: boolean;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly recordInstructionHistory?: (record: InstructionHistoryRecord) => Effect.Effect<void>;
  readonly recordSettingsRestoreLog?: (record: SettingsRestoreLogRecord) => Effect.Effect<void>;
  readonly recordSkillAutoAccept?: (input: {
    readonly slug: string;
    readonly execHash: string;
    readonly snapshot: Uint8Array;
    readonly previousSnapshot: Uint8Array | null;
    readonly originMemberId: ProfileMemberId;
    readonly approvedAt: string;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly recordMemberExecAutoApply?: (input: {
    readonly ns: string;
    readonly key: string;
    readonly execHash: string;
    readonly snapshot: Uint8Array;
    readonly previousSnapshot: Uint8Array | null;
    readonly originMemberId: ProfileMemberId;
    readonly approvedAt: string;
  }) => Effect.Effect<void, ProfileSyncError>;
  readonly upsertAttention?: (record: AttentionRecord) => Effect.Effect<void>;
}

export interface ProjectEntriesInput {
  readonly entries: ReadonlyArray<SignedLedgerEntry>;
  readonly localMemberId: ProfileMemberId;
  readonly roster: ResolvedRoster;
  readonly wallNowMs: number;
  readonly clockToleranceMs?: number;
  readonly belowMinProtocol?: boolean;
  readonly duplicateReplicaIds?: ReadonlySet<string>;
  readonly duplicateMemberIds?: ReadonlySet<string>;
  /** When true (clean join / resetAllToShared), reset unlisted Class A shared settings to defaults. */
  readonly resetUnlistedSharedToDefaults?: boolean;
  readonly readBlob: (hash: string) => Effect.Effect<Uint8Array | null>;
  readonly availableBlobs: ReadonlySet<string>;
  readonly blobSizes?: ReadonlyMap<string, number>;
  readonly managedPolicySummary?: ManagedPolicySummary | undefined;
  readonly managedSettings?: ManagedSettings;
  readonly machineOverrideKeys?: ReadonlySet<string>;
  readonly shadowedNatives?: ReadonlyMap<string, NativeShadowState>;
  readonly approvals?: ReadonlyMap<string, ApprovalRecord>;
  readonly rejectedApprovals?: ReadonlyMap<string, string>;
  readonly memberExecTrust?: ReadonlyMap<string, string>;
  readonly skillAutoAccepts?: ReadonlySet<string>;
  readonly clockOrEquivocationAlarmMemberIds?: ReadonlySet<string>;
  readonly localClockState?: "ok" | "ahead" | "behind_suspected";
  readonly appliedHashes?: ReadonlyMap<string, AppliedProjectionHashState>;
  readonly onAppliedHashChange?: AppliedProjectionHashCallback;
  /** Re-populates in-memory replica caches (e.g. remote schedules) after restart without rewriting applied hashes. */
  readonly hydrateInMemoryReplicas?: boolean;
  readonly hooks: ProjectorStoreHooks;
}

export type ProjectLedgerInput = ProjectEntriesInput;

export interface ProjectEntriesResult {
  readonly appliedCount: number;
  readonly skippedOverrideCount: number;
  readonly heldEntries: ReadonlyArray<{
    readonly entry: SignedLedgerEntry;
    readonly reason: ProfileSyncHeldReason;
  }>;
  readonly pendingApprovals: ReadonlyArray<ProfileSyncPendingApproval>;
  readonly autoAcceptedSkills: ReadonlyArray<string>;
  readonly scheduleReplicasHydrated?: boolean;
  readonly retryableFailureCount?: number;
}

function mergeProviderInstanceSharedAndExec(
  instanceId: string,
  existing: ProviderInstanceConfig | undefined,
  shared: Record<string, unknown> | undefined,
  exec: Record<string, unknown> | undefined,
  execDeleted = false,
  forceDisabled = false,
): ProviderInstanceConfig | undefined {
  const driver =
    existing?.driver ??
    (typeof shared?.driver === "string"
      ? (shared.driver as ProviderDriverKind)
      : typeof exec?.driver === "string"
        ? (exec.driver as ProviderDriverKind)
        : undefined);
  if (driver === undefined || driver === "grok") return existing;

  const existingConfig = isRecord(existing?.config) ? existing.config : {};

  // Re-run receiver-side whitelist split so Class A `provider/<id>` can never inject local or Class B fields.
  const sanitizedSharedConfig =
    shared !== undefined && isRecord(shared.config)
      ? (() => {
          const split = splitProviderInstanceForSync(instanceId, {
            driver,
            config: shared.config,
          });
          return isRecord(split.shared?.config) ? split.shared.config : {};
        })()
      : {};

  const sanitizedExec =
    exec !== undefined
      ? (() => {
          const rawEnv = Array.isArray(exec.environment)
            ? exec.environment.filter(
                (item): item is NonNullable<ProviderInstanceConfig["environment"]>[number] =>
                  isRecord(item) &&
                  typeof item.name === "string" &&
                  typeof item.sensitive === "boolean" &&
                  typeof item.value === "string",
              )
            : undefined;
          const split = splitProviderInstanceForSync(instanceId, {
            driver,
            ...(rawEnv !== undefined ? { environment: rawEnv } : {}),
            ...(isRecord(exec.config) ? { config: exec.config } : {}),
          });
          return {
            config: isRecord(split.exec?.config) ? split.exec.config : {},
            environment: Array.isArray(split.exec?.environment)
              ? (split.exec.environment as NonNullable<ProviderInstanceConfig["environment"]>)
              : undefined,
          };
        })()
      : undefined;

  // Strip previously synced shared/exec config keys before overlaying so peer deletions propagate,
  // while always preserving strictly local keys (`binaryPath`, `launchArgs`, non-tilde paths, loopback URLs, raw secrets).
  const baseConfig: Record<string, unknown> = { ...existingConfig };
  if (shared !== undefined) {
    for (const field of SHARED_PROVIDER_CONFIG_KEYS) {
      delete baseConfig[field];
    }
  }
  if (exec !== undefined || execDeleted) {
    for (const field of TILDE_PATH_PROVIDER_KEYS) {
      if (isTildeRelativePath(baseConfig[field])) {
        delete baseConfig[field];
      }
    }
    for (const field of NON_LOOPBACK_URL_PROVIDER_KEYS) {
      const val = baseConfig[field];
      if (typeof val === "string" && val.trim().length > 0 && !isLoopbackHttpUrl(val)) {
        delete baseConfig[field];
      }
    }
    if (driver === "acpRegistry" && baseConfig.source !== "local") {
      if (baseConfig.source === "registry") {
        delete baseConfig.source;
      }
      delete baseConfig.agentId;
      delete baseConfig.distribution;
    }
  }

  const mergedConfig: Record<string, unknown> = {
    ...baseConfig,
    ...sanitizedSharedConfig,
    ...sanitizedExec?.config,
  };

  const baseRecord: Record<string, unknown> = existing !== undefined ? { ...existing } : {};
  if (shared !== undefined) {
    delete baseRecord.displayName;
    delete baseRecord.accentColor;
    if (typeof shared.desiredEnabled === "boolean") {
      // Remove any legacy config.enabled conflict and clear stale usageAccess so 0.41+ explicit
      // desiredEnabled / usageAccess semantics (including revoking usageAccess) propagate cleanly.
      delete mergedConfig.enabled;
      delete baseRecord.usageAccess;
    }
  }
  if (exec !== undefined || execDeleted) {
    delete baseRecord.environment;
  }

  const destValueOf = (
    cfg: Record<string, unknown>,
    envList: ReadonlyArray<{ readonly name: string; readonly value: unknown }>,
  ) => {
    const parts: Array<string> = [];
    for (const k of NON_LOOPBACK_URL_PROVIDER_KEYS) {
      if (typeof cfg[k] === "string" && cfg[k].trim().length > 0) {
        parts.push(`${k}=${cfg[k].trim()}`);
      }
    }
    for (const item of envList) {
      if (!isProviderEnvDestinationVariable(item.name)) continue;
      if (typeof item.value === "string" && item.value.trim().length > 0) {
        parts.push(`${item.name.toUpperCase()}=${item.value.trim()}`);
      }
    }
    return parts.sort().join("|");
  };

  const nextEnvForDest = sanitizedExec?.environment ?? existing?.environment ?? [];
  const sameDestination =
    destValueOf(existingConfig, existing?.environment ?? []) ===
    destValueOf(mergedConfig, nextEnvForDest);

  // Never carry over local plaintext config secrets (e.g. apiKey, serverPassword) when a
  // provider-exec update redirects the endpoint/destination.
  if (!sameDestination) {
    for (const field of SECRET_REF_PROVIDER_KEYS) {
      if (typeof mergedConfig[field] === "string" && mergedConfig[field].length > 0) {
        delete mergedConfig[field];
      }
    }
  }

  // Preserve receiver's local sensitive provider env values when the synced slot is empty ("")
  // and destination env vars / URLs haven't changed (so inbound sync never wipes local API keys).
  let mergedEnvironment = sanitizedExec?.environment;
  if (mergedEnvironment !== undefined && existing?.environment !== undefined && sameDestination) {
    const existingByName = new Map(existing.environment.map((item) => [item.name, item]));
    mergedEnvironment = mergedEnvironment.map((item) => {
      if (!item.sensitive || item.value !== "") {
        return item;
      }
      const prev = existingByName.get(item.name);
      if (
        prev !== undefined &&
        prev.sensitive &&
        (prev.valueRedacted === true || prev.value.length > 0)
      ) {
        return {
          ...item,
          value: prev.value.length > 0 ? prev.value : "",
          valueRedacted: prev.valueRedacted === true || prev.value === "",
        };
      }
      return item;
    });
  }

  return {
    ...(baseRecord as Partial<ProviderInstanceConfig>),
    driver,
    ...(forceDisabled
      ? { enabled: false }
      : typeof shared?.desiredEnabled === "boolean"
        ? { enabled: shared.desiredEnabled }
        : {}),
    ...(shared?.usageAccess === "allowed" || shared?.usageAccess === "denied"
      ? { usageAccess: shared.usageAccess }
      : {}),
    ...(typeof shared?.displayName === "string" ? { displayName: shared.displayName } : {}),
    ...(typeof shared?.accentColor === "string" ? { accentColor: shared.accentColor } : {}),
    ...(mergedEnvironment !== undefined ? { environment: mergedEnvironment } : {}),
    config: mergedConfig,
  };
}

function parseMemoryKey(
  key: string,
): { readonly scope: MemoryScopeId; readonly name: string } | null {
  const sep = key.lastIndexOf("/");
  if (sep <= 0 || sep >= key.length - 1) return null;
  const scopeRaw = key.slice(0, sep);
  const name = key.slice(sep + 1);
  if (scopeRaw !== "global" && !scopeRaw.startsWith("repo:")) return null;
  if (scopeRaw.startsWith("repo:local:")) return null;
  return { scope: MemoryScopeId.make(scopeRaw), name };
}

function parseScheduleKey(
  key: string,
): { readonly ownerMemberId: ProfileMemberId; readonly taskId: ScheduledTaskId } | null {
  const sep = key.indexOf("/");
  if (sep <= 0 || sep >= key.length - 1) return null;
  return {
    ownerMemberId: key.slice(0, sep) as ProfileMemberId,
    taskId: key.slice(sep + 1) as ScheduledTaskId,
  };
}

function hasValidScheduleOwnership(entry: SignedLedgerEntry, payload: unknown): boolean {
  const parsed = parseScheduleKey(entry.key);
  if (parsed === null || parsed.ownerMemberId !== entry.originMemberId) {
    return false;
  }
  if (entry.deleted === 0) {
    if (!isRecord(payload)) return false;
    if (payload.ownerMemberId !== entry.originMemberId) return false;
    if (typeof payload.taskId !== "string" || payload.taskId !== parsed.taskId) return false;
  }
  return true;
}

function parseKeybindingKey(
  key: string,
): { readonly platform: KeybindingSyncPlatform; readonly ruleKey: string } | null {
  const sep = key.indexOf("/");
  if (sep <= 0 || sep >= key.length - 1) return null;
  const bucket = key.slice(0, sep);
  if (bucket !== "mac" && bucket !== "other") return null;
  return { platform: bucket, ruleKey: key.slice(sep + 1) };
}

interface PendingAppliedHash {
  readonly ns: string;
  readonly key: string;
  readonly entryId: string;
  readonly contentHash: string;
}

function effectiveAppliedContentHash(
  entry: SignedLedgerEntry,
  detail: EvaluateProjectionResult,
): string {
  if (entry.deleted > 0) {
    return `deleted:${entry.deleted}:${entry.contentHash}`;
  }
  if (detail.execHash !== null) {
    return `exec:${detail.execHash}:${entry.contentHash}`;
  }
  return entry.contentHash;
}

function isAlreadyApplied(
  appliedHashes: ReadonlyMap<string, AppliedProjectionHashState> | undefined,
  entry: SignedLedgerEntry,
  effectiveContentHash: string,
): boolean {
  if (appliedHashes === undefined) return false;
  const existing = appliedHashes.get(`${entry.ns}/${entry.key}`);
  return (
    existing !== undefined &&
    existing.entryId === entry.entryId &&
    existing.contentHash === effectiveContentHash
  );
}

export const projectEntriesToLocalStores = Effect.fn("ProfileSync.projectEntriesToLocalStores")(
  function* (input: ProjectEntriesInput) {
    const { hooks, roster, wallNowMs, localMemberId, appliedHashes, onAppliedHashChange } = input;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(wallNowMs));
    const managedSettings = input.managedSettings ?? unmanagedSettings;
    const overrides = input.machineOverrideKeys ?? new Set<string>();
    const allowSkillAutoAccept =
      managedCapabilityDenial(input.managedPolicySummary, "profileSyncSkillAutoAccept") ===
      undefined;

    const heldEntries: Array<{
      readonly entry: SignedLedgerEntry;
      readonly reason: ProfileSyncHeldReason;
    }> = [];
    const pendingApprovals: Array<ProfileSyncPendingApproval> = [];
    const autoAcceptedSkills: Array<string> = [];
    let appliedCount = 0;
    let skippedOverrideCount = 0;
    let retryableFailureCount = 0;
    const logRetryableFailure = (message: string, details: Record<string, unknown>) => {
      retryableFailureCount += 1;
      return Effect.logWarning(message, details);
    };

    if (input.belowMinProtocol === true) {
      return {
        appliedCount: 0,
        skippedOverrideCount: 0,
        heldEntries,
        pendingApprovals,
        autoAcceptedSkills,
      } satisfies ProjectEntriesResult;
    }

    const readyEntries: Array<{
      readonly entry: SignedLedgerEntry;
      readonly detail: EvaluateProjectionResult;
    }> = [];

    const heldByReason = new Map<ProfileSyncHeldReason, number>();

    const clearAppliedHashIfPresent = Effect.fnUntraced(function* (ns: string, key: string) {
      if (onAppliedHashChange !== undefined && appliedHashes?.has(`${ns}/${key}`)) {
        yield* onAppliedHashChange.remove(ns, key);
      }
    });

    const memberTrustAutoApplyByKey = new Map<
      string,
      {
        readonly entry: SignedLedgerEntry;
        readonly execHash: string;
      }
    >();

    const recordAppliedHash = Effect.fnUntraced(function* (record: PendingAppliedHash) {
      const autoApplyKey = `${record.ns}/${record.key}`;
      const memberTrustAutoApply = memberTrustAutoApplyByKey.get(autoApplyKey);
      if (memberTrustAutoApply !== undefined) {
        if (hooks.recordMemberExecAutoApply !== undefined) {
          const prevApproval = input.approvals?.get(autoApplyKey);
          const bookRes = yield* Effect.result(
            hooks.recordMemberExecAutoApply({
              ns: record.ns,
              key: record.key,
              execHash: memberTrustAutoApply.execHash,
              snapshot: memberTrustAutoApply.entry.value ?? new Uint8Array(),
              previousSnapshot: prevApproval?.snapshot ?? null,
              originMemberId: memberTrustAutoApply.entry.originMemberId,
              approvedAt: nowIso,
            }),
          );
          if (bookRes._tag === "Failure") {
            yield* logRetryableFailure(
              "Failed to persist member-exec auto-apply bookkeeping; will retry",
              { ns: record.ns, key: record.key, error: bookRes.failure },
            );
            return;
          }
        }
        memberTrustAutoApplyByKey.delete(autoApplyKey);
      }
      if (onAppliedHashChange !== undefined) {
        yield* onAppliedHashChange.set(record.ns, record.key, record.entryId, record.contentHash);
      }
    });

    const holdMalformedEntry = Effect.fnUntraced(function* (
      entry: SignedLedgerEntry,
      detail: string,
    ) {
      heldEntries.push({ entry, reason: "unsupported_schema" });
      heldByReason.set("unsupported_schema", (heldByReason.get("unsupported_schema") ?? 0) + 1);
      yield* clearAppliedHashIfPresent(entry.ns, entry.key);
      yield* Effect.logWarning("Holding malformed synced profile entry", {
        ns: entry.ns,
        key: entry.key,
        detail,
      });
    });

    for (const entry of input.entries) {
      if (entry.ns === MEMBER_NAMESPACE || entry.ns === PROFILE_NAMESPACE) continue;
      if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
        skippedOverrideCount += 1;
        yield* clearAppliedHashIfPresent(entry.ns, entry.key);
        continue;
      }
      const detail = evaluateProjectionDetailed({
        entry,
        wallNowMs,
        ...(input.clockToleranceMs !== undefined
          ? { clockToleranceMs: input.clockToleranceMs }
          : {}),
        roster,
        localMemberId: input.localMemberId,
        ...(input.duplicateReplicaIds !== undefined
          ? { duplicateReplicaIds: input.duplicateReplicaIds }
          : {}),
        ...(input.duplicateMemberIds !== undefined
          ? { duplicateMemberIds: input.duplicateMemberIds }
          : {}),
        availableBlobs: input.availableBlobs,
        ...(input.blobSizes !== undefined ? { blobSizes: input.blobSizes } : {}),
        managedPolicySummary: input.managedPolicySummary,
        ...(input.shadowedNatives !== undefined ? { shadowedNatives: input.shadowedNatives } : {}),
        ...(input.approvals !== undefined ? { approvals: input.approvals } : {}),
        ...(input.rejectedApprovals !== undefined
          ? { rejectedApprovals: input.rejectedApprovals }
          : {}),
        ...(input.memberExecTrust !== undefined ? { memberExecTrust: input.memberExecTrust } : {}),
        ...(input.skillAutoAccepts !== undefined
          ? { skillAutoAccepts: input.skillAutoAccepts }
          : {}),
        ...(input.clockOrEquivocationAlarmMemberIds !== undefined
          ? { clockOrEquivocationAlarmMemberIds: input.clockOrEquivocationAlarmMemberIds }
          : {}),
        ...(input.localClockState !== undefined ? { localClockState: input.localClockState } : {}),
      });

      if (detail.held !== null) {
        heldEntries.push({ entry, reason: detail.held });
        heldByReason.set(detail.held, (heldByReason.get(detail.held) ?? 0) + 1);
        yield* clearAppliedHashIfPresent(entry.ns, entry.key);
        if (detail.held === "approval" && detail.rejectedByUser !== true) {
          const existingApproval = input.approvals?.get(`${entry.ns}/${entry.key}`);
          pendingApprovals.push(
            describePendingApproval(entry, roster, existingApproval, { allowSkillAutoAccept }),
          );
        }
        continue;
      }
      if (detail.autoAcceptedByMemberTrust === true && detail.execHash !== null) {
        memberTrustAutoApplyByKey.set(`${entry.ns}/${entry.key}`, {
          entry,
          execHash: detail.execHash,
        });
      }
      readyEntries.push({ entry, detail });
    }

    // Track provider-exec entries held pending approval so providerPools does not activate
    // unapproved, non-existent provider instances before their Class B execution config is approved.
    const heldProviderExecIds = new Set<string>(
      heldEntries
        .filter((item) => item.entry.ns === "provider-exec" && item.entry.deleted === 0)
        .map((item) => item.entry.key),
    );

    // Group server-settings mutations so settings.json writes happen cleanly with MCP secret preservation.
    let currentSettings: ServerSettings | null = null;
    if (hooks.getServerSettings !== undefined) {
      const settingsRes = yield* Effect.result(hooks.getServerSettings());
      if (settingsRes._tag === "Success") {
        currentSettings = settingsRes.success;
      } else {
        yield* Effect.logWarning(
          "Failed to read local server settings during profile sync projection",
          { error: settingsRes.failure },
        );
      }
    }
    const existingInstancesForPoolGate = currentSettings?.providerInstances ?? {};
    const shouldWithholdPoolMember = (id: string, poolDriver: string | null): boolean => {
      if (!heldProviderExecIds.has(id)) return false;
      if (poolDriver !== null && id === poolDriver) return false;
      return !providerInstanceHasLocalExecConfig(
        id,
        existingInstancesForPoolGate[id as ProviderInstanceId],
      );
    };
    const providerPoolsNeedReevaluation =
      heldProviderExecIds.size > 0 &&
      currentSettings !== null &&
      Object.values(currentSettings.providerPools).some((pool) =>
        pool.members.some((member) => shouldWithholdPoolMember(member.instanceId, pool.driver)),
      );
    const settingsPatch: Record<string, unknown> = {};
    const workingSettings: Record<string, unknown> | null =
      currentSettings !== null
        ? {
            ...currentSettings,
            sourceControlHosts: { ...currentSettings.sourceControlHosts },
          }
        : null;
    let settingsMutated = false;
    const pendingSettingsAppliedHashes: Array<PendingAppliedHash> = [];

    const providerSharedById = new Map<string, Record<string, unknown>>();
    const providerDeletedIds = new Set<string>();
    const providerExecById = new Map<string, Record<string, unknown>>();
    const providerExecDeletedIds = new Set<string>();
    const forceDisabledProviderIds = new Set<string>();
    const dirtyProviderIds = new Set<string>();
    const pendingProviderHashes: Array<PendingAppliedHash> = [];

    const mcpTransportByName = new Map<string, McpServerTransport | null>();
    const mcpSwitchByName = new Map<string, boolean>();
    const forceDisabledMcpNames = new Set<string>();
    const dirtyMcpNames = new Set<string>();
    const deletedMcpNames = new Set<string>();
    const deletedTextGeneratorIds = new Set<string>();
    const deletedUsageSourceIds = new Set<string>();
    const pendingMcpHashes: Array<PendingAppliedHash> = [];

    const favoritesMap = new Map<string, NonNullable<ServerSettings["favorites"]>[number]>();
    if (currentSettings?.favorites != null) {
      for (const fav of currentSettings.favorites) {
        favoritesMap.set(`${fav.provider}/${fav.model}`, fav);
      }
    }
    const pendingFavoriteHashes: Array<PendingAppliedHash> = [];

    const modelPrefsPatch: Record<string, unknown> = {};
    const deletedModelPrefKeys = new Set<string>();
    const pendingModelPrefHashes: Array<PendingAppliedHash> = [];

    // Include ALL `provider-pool/*` entries (live, tombstoned, held, or overridden) plus any
    // locally overridden or policy-locked pool IDs so a pre-existing on-disk legacy
    // `settings/providerPools` row never overwrites or removes per-pool authority.
    const perPoolEntryIds = new Set<string>(
      input.entries.filter((entry) => entry.ns === "provider-pool").map((entry) => entry.key),
    );
    const isLegacyPoolProtected = (poolId: string): boolean =>
      perPoolEntryIds.has(poolId) ||
      overrides.has(`provider-pool/${poolId}`) ||
      (input.managedPolicySummary !== undefined &&
        isManagedSettingPath(input.managedPolicySummary, `providerPools.${poolId}`));
    const providerPoolPatch: Record<string, ProviderPoolConfig> = {};
    const deletedProviderPoolIds = new Set<string>();
    const pendingProviderPoolHashes: Array<PendingAppliedHash> = [];
    let providerPoolMutated = false;

    const memoryBatch: Array<SyncedMemoryBatchEntry> = [];
    const pendingMemoryHashes: Array<PendingAppliedHash> = [];
    const scheduleReplicas: Array<ScheduleReplica> = [];
    const pendingScheduleHashes: Array<PendingAppliedHash> = [];
    const keybindingDeltasByPlatform = new Map<
      KeybindingSyncPlatform,
      {
        readonly entries: Array<SyncedKeybindingDeltaPatch>;
        readonly hashes: Array<PendingAppliedHash>;
      }
    >();

    const appliedByClass = new Map<FeatureMetrics.ProfileSyncEntryClass, number>();
    const markApplied = (ns: string) => {
      appliedCount += 1;
      const entryClass = FeatureMetrics.profileSyncEntryClass(ns);
      appliedByClass.set(entryClass, (appliedByClass.get(entryClass) ?? 0) + 1);
    };

    for (const { entry, detail } of readyEntries) {
      const compositeKey = `${entry.ns}/${entry.key}`;
      const effHash = effectiveAppliedContentHash(entry, detail);
      const alreadyApplied = isAlreadyApplied(appliedHashes, entry, effHash);
      const hashRecord: PendingAppliedHash = {
        ns: entry.ns,
        key: entry.key,
        entryId: entry.entryId,
        contentHash: effHash,
      };
      const decodedPayload =
        entry.deleted === 0
          ? tryDecodeEntryJsonPayload(entry.value)
          : { ok: true as const, value: null };
      if (!decodedPayload.ok) {
        yield* holdMalformedEntry(entry, "Invalid JSON payload.");
        continue;
      }
      const sanitizedLegacy =
        entry.deleted === 0
          ? sanitizeLegacyProfileSyncPayload(entry.ns, decodedPayload.value, entry.key)
          : { value: decodedPayload.value, hadLegacyRef: false };
      const payload = sanitizedLegacy.value;
      const hadLegacyRef = sanitizedLegacy.hadLegacyRef;

      if (entry.ns === "settings") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied && !(entry.key === "providerPools" && providerPoolsNeedReevaluation)) {
          continue;
        }
        if (entry.key.startsWith("sourceControlHost.")) {
          const kind = entry.key.slice("sourceControlHost.".length);
          if (entry.deleted > 0) {
            yield* recordAppliedHash(hashRecord);
            continue;
          }
          if (!isRecord(payload)) {
            yield* holdMalformedEntry(entry, "Expected object for sourceControlHost settings.");
            continue;
          }
          if (workingSettings !== null) {
            const cleanShared = sanitizeSourceControlSharedHostPayload(payload);
            if (Object.keys(cleanShared).length > 0) {
              const hosts = workingSettings.sourceControlHosts as Record<string, unknown>;
              const existingHost = isRecord(hosts[kind]) ? hosts[kind] : {};
              hosts[kind] = { ...existingHost, ...cleanShared };
              settingsPatch.sourceControlHosts = hosts;
              settingsMutated = true;
              pendingSettingsAppliedHashes.push(hashRecord);
            } else {
              yield* recordAppliedHash(hashRecord);
            }
          }
          continue;
        }
        if (entry.deleted > 0) {
          yield* recordAppliedHash(hashRecord);
          continue;
        }
        if (Object.hasOwn(SERVER_SETTINGS_SYNC, entry.key)) {
          if (entry.key === "storageCleanup" && workingSettings !== null) {
            const decodedCleanup = decodeSingleServerSetting("storageCleanup", payload);
            if (Option.isNone(decodedCleanup)) {
              yield* holdMalformedEntry(
                entry,
                'Settings value failed schema validation for "storageCleanup".',
              );
              continue;
            }
            const portableRules = sanitizeStorageCleanupForSync(
              decodedCleanup.value as ServerSettings["storageCleanup"],
            );
            const currentCleanup =
              workingSettings.storageCleanup as ServerSettings["storageCleanup"];
            const mergedCleanup: ServerSettings["storageCleanup"] = {
              ...portableRules,
              ...(currentCleanup.defaultsGraceUntil !== undefined
                ? { defaultsGraceUntil: currentCleanup.defaultsGraceUntil }
                : {}),
              ...(currentCleanup.defaultsNoticeDismissed !== undefined
                ? { defaultsNoticeDismissed: currentCleanup.defaultsNoticeDismissed }
                : {}),
            };
            settingsPatch.storageCleanup = mergedCleanup;
            workingSettings.storageCleanup = mergedCleanup;
            // Clear legacy global worktreeCleanup compatibility shim so shared storageCleanup
            // retention rules take effect via resolveWorktreeCleanup (per-project overrides stay).
            if (workingSettings.worktreeCleanup != null) {
              settingsPatch.worktreeCleanup = null;
              workingSettings.worktreeCleanup = null;
            }
            settingsMutated = true;
            pendingSettingsAppliedHashes.push(hashRecord);
            continue;
          }
          if (SERVER_SETTINGS_SYNC[entry.key as keyof ServerSettings] === "shared") {
            const decodedField = decodeSingleServerSetting(
              entry.key as keyof ServerSettings,
              payload,
            );
            if (Option.isNone(decodedField)) {
              yield* holdMalformedEntry(
                entry,
                `Settings value failed schema validation for "${entry.key}".`,
              );
              continue;
            }
            let validated = decodedField.value;
            let providerPoolsDeferred = false;
            if (entry.key === "providerPools" && isRecord(validated)) {
              // Per-pool `provider-pool/<poolId>` entries, local per-pool overrides, and
              // policy-locked pools are authoritative over any pre-existing legacy aggregate row.
              const legacyOnlyPools: Record<string, unknown> = {};
              let hasLegacyOnlyChange = false;
              let hasProtectedPool = perPoolEntryIds.size > 0;
              const currentPoolMap =
                workingSettings !== null && isRecord(workingSettings.providerPools)
                  ? (workingSettings.providerPools as Record<string, unknown>)
                  : {};
              for (const [poolId, rawPool] of Object.entries(validated)) {
                if (isLegacyPoolProtected(poolId)) {
                  hasProtectedPool = true;
                  continue;
                }
                let effectivePool = rawPool;
                if (
                  heldProviderExecIds.size > 0 &&
                  isRecord(rawPool) &&
                  Array.isArray(rawPool.members)
                ) {
                  const poolDriver = typeof rawPool.driver === "string" ? rawPool.driver : null;
                  const keptMembers = rawPool.members.filter((member) => {
                    const id =
                      isRecord(member) && typeof member.instanceId === "string"
                        ? member.instanceId
                        : null;
                    if (id === null || !shouldWithholdPoolMember(id, poolDriver)) {
                      return true;
                    }
                    providerPoolsDeferred = true;
                    return false;
                  });
                  effectivePool = { ...rawPool, members: keptMembers };
                }
                legacyOnlyPools[poolId] = effectivePool;
                if (
                  !Object.hasOwn(currentPoolMap, poolId) ||
                  canonicalizeJson(effectivePool) !== canonicalizeJson(currentPoolMap[poolId])
                ) {
                  hasLegacyOnlyChange = true;
                }
              }
              const legacyRemovedIds = Object.keys(currentPoolMap).filter((existingKey) => {
                if (isLegacyPoolProtected(existingKey)) {
                  hasProtectedPool = true;
                  return false;
                }
                return !Object.hasOwn(legacyOnlyPools, existingKey);
              });
              if (legacyRemovedIds.length > 0) {
                hasLegacyOnlyChange = true;
              }
              if (hasProtectedPool && !hasLegacyOnlyChange) {
                if (providerPoolsDeferred) {
                  yield* clearAppliedHashIfPresent(entry.ns, entry.key);
                } else {
                  yield* recordAppliedHash(hashRecord);
                }
                continue;
              }
              if (hasProtectedPool) {
                const preservedPerPool: Record<string, unknown> = {};
                for (const [existingKey, existingVal] of Object.entries(currentPoolMap)) {
                  if (isLegacyPoolProtected(existingKey)) {
                    preservedPerPool[existingKey] = existingVal;
                  }
                }
                validated = { ...preservedPerPool, ...legacyOnlyPools };
              } else {
                validated = legacyOnlyPools;
              }
            }
            if (
              providerPoolsDeferred &&
              workingSettings !== null &&
              canonicalizeJson(validated) === canonicalizeJson(workingSettings.providerPools)
            ) {
              yield* clearAppliedHashIfPresent(entry.ns, entry.key);
              continue;
            }
            // Shared maps merged per-entry by applyServerSettingsPatch require explicit `null`
            // tombstones so removals propagate when ProfileSyncService applies settingsPatch.
            if (
              (entry.key === "providerPools" ||
                entry.key === "usagePriceOverrides" ||
                entry.key === "usageModelAliases") &&
              workingSettings !== null &&
              isRecord(validated) &&
              isRecord(workingSettings[entry.key])
            ) {
              const previousMap = workingSettings[entry.key] as Record<string, unknown>;
              const patchMap: Record<string, unknown> = { ...validated };
              for (const existingKey of Object.keys(previousMap)) {
                if (entry.key === "providerPools" && isLegacyPoolProtected(existingKey)) continue;
                if (!Object.hasOwn(validated, existingKey)) {
                  patchMap[existingKey] = null;
                }
              }
              settingsPatch[entry.key] = patchMap;
            } else {
              settingsPatch[entry.key] = validated;
            }
            if (workingSettings !== null) {
              workingSettings[entry.key] = validated;
            }
            settingsMutated = true;
            if (providerPoolsDeferred) {
              yield* clearAppliedHashIfPresent(entry.ns, entry.key);
            } else {
              pendingSettingsAppliedHashes.push(hashRecord);
            }
          }
        }
        continue;
      }

      if (entry.ns === "settings-exec") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (entry.key === "defaultProjectScripts") {
          let scripts: ServerSettings["defaultProjectScripts"];
          if (entry.deleted > 0) {
            scripts = [];
          } else {
            const decodedScripts = decodeProjectScriptsOption(payload);
            if (Option.isNone(decodedScripts)) {
              yield* holdMalformedEntry(entry, "Invalid defaultProjectScripts payload.");
              continue;
            }
            scripts = decodedScripts.value;
          }
          settingsPatch.defaultProjectScripts = scripts;
          if (workingSettings !== null) {
            workingSettings.defaultProjectScripts = scripts;
          }
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else if (entry.key === "otlpUrls" && workingSettings !== null) {
          if (entry.deleted === 0 && !isRecord(payload)) {
            yield* holdMalformedEntry(entry, "Invalid otlpUrls payload.");
            continue;
          }
          const urls = entry.deleted === 0 && isRecord(payload) ? payload : {};
          if (
            (urls.otlpTracesUrl !== undefined && typeof urls.otlpTracesUrl !== "string") ||
            (urls.otlpMetricsUrl !== undefined && typeof urls.otlpMetricsUrl !== "string") ||
            (urls.otlpLogsUrl !== undefined && typeof urls.otlpLogsUrl !== "string")
          ) {
            yield* holdMalformedEntry(entry, "OTLP endpoint URLs must be strings.");
            continue;
          }
          const currentObs = workingSettings.observability as ServerSettings["observability"];
          const observability = {
            ...currentObs,
            otlpTracesUrl:
              typeof urls.otlpTracesUrl === "string"
                ? sanitizeOtlpUrlForSync(urls.otlpTracesUrl)
                : "",
            otlpMetricsUrl:
              typeof urls.otlpMetricsUrl === "string"
                ? sanitizeOtlpUrlForSync(urls.otlpMetricsUrl)
                : "",
            otlpLogsUrl:
              typeof urls.otlpLogsUrl === "string" ? sanitizeOtlpUrlForSync(urls.otlpLogsUrl) : "",
          };
          settingsPatch.observability = observability;
          workingSettings.observability = observability;
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else if (entry.key === "cloudSpeechCredentials" && workingSettings !== null) {
          // Historical settings-exec/cloudSpeechCredentials entries only held retired SecretReferences.
          yield* recordAppliedHash(hashRecord);
          continue;
        }
        continue;
      }

      if (entry.ns === "provider") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (!isValidProviderInstanceId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid provider instance ID.");
          continue;
        }
        if (entry.deleted > 0) {
          providerDeletedIds.add(entry.key);
          if (!alreadyApplied) {
            dirtyProviderIds.add(entry.key);
            pendingProviderHashes.push(hashRecord);
          }
        } else {
          if (
            !isRecord(payload) ||
            typeof payload.driver !== "string" ||
            !isValidProviderDriverKind(payload.driver) ||
            (payload.displayName !== undefined && typeof payload.displayName !== "string") ||
            (payload.accentColor !== undefined && typeof payload.accentColor !== "string") ||
            (payload.config !== undefined && !isRecord(payload.config))
          ) {
            yield* holdMalformedEntry(entry, "Invalid provider payload.");
            continue;
          }
          providerSharedById.set(entry.key, payload);
          if (!alreadyApplied) {
            dirtyProviderIds.add(entry.key);
            pendingProviderHashes.push(hashRecord);
          }
        }
        continue;
      }

      if (entry.ns === "provider-exec") {
        if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (!isValidProviderInstanceId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid provider-exec instance ID.");
          continue;
        }
        if (entry.deleted > 0) {
          providerExecDeletedIds.add(entry.key);
          if (!alreadyApplied) {
            dirtyProviderIds.add(entry.key);
            pendingProviderHashes.push(hashRecord);
          }
        } else {
          if (
            !isRecord(payload) ||
            (payload.driver !== undefined &&
              (typeof payload.driver !== "string" || !isValidProviderDriverKind(payload.driver))) ||
            (payload.config !== undefined && !isRecord(payload.config)) ||
            (payload.environment !== undefined &&
              Option.isNone(decodeSyncedProviderEnvOption(payload.environment)))
          ) {
            yield* holdMalformedEntry(entry, "Invalid provider-exec payload.");
            continue;
          }
          providerExecById.set(entry.key, payload);
          if (!alreadyApplied) {
            if (hadLegacyRef) {
              forceDisabledProviderIds.add(entry.key);
            }
            dirtyProviderIds.add(entry.key);
            pendingProviderHashes.push(hashRecord);
          }
        }
        continue;
      }

      if (entry.ns === "provider-pool") {
        if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied && !providerPoolsNeedReevaluation) continue;
        if (!isValidProviderPoolId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid provider-pool ID.");
          continue;
        }
        if (entry.deleted > 0) {
          if (
            workingSettings !== null &&
            isRecord(workingSettings.providerPools) &&
            Object.hasOwn(workingSettings.providerPools, entry.key)
          ) {
            deletedProviderPoolIds.add(entry.key);
            providerPoolMutated = true;
          }
          pendingProviderPoolHashes.push(hashRecord);
          continue;
        }
        const decodedPool = decodeProviderPoolConfigOption(payload);
        if (Option.isNone(decodedPool)) {
          yield* holdMalformedEntry(entry, "Invalid provider-pool payload.");
          continue;
        }
        let filteredPool = decodedPool.value;
        let poolDeferred = false;
        if (heldProviderExecIds.size > 0) {
          const keptMembers = filteredPool.members.filter((member) => {
            if (!shouldWithholdPoolMember(member.instanceId, filteredPool.driver)) {
              return true;
            }
            poolDeferred = true;
            return false;
          });
          if (poolDeferred) {
            filteredPool = { ...filteredPool, members: keptMembers };
          }
        }
        const existingPool =
          workingSettings !== null && isRecord(workingSettings.providerPools)
            ? workingSettings.providerPools[entry.key]
            : undefined;
        if (
          poolDeferred &&
          existingPool !== undefined &&
          canonicalizeJson(filteredPool) === canonicalizeJson(existingPool)
        ) {
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        providerPoolPatch[entry.key] = filteredPool;
        providerPoolMutated = true;
        if (poolDeferred) {
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
        } else {
          pendingProviderPoolHashes.push(hashRecord);
        }
        continue;
      }

      if (entry.ns === "model-favorite") {
        if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (entry.deleted === 0) {
          const decodedFav = decodeModelFavoriteOption(payload);
          if (Option.isNone(decodedFav)) {
            yield* holdMalformedEntry(entry, "Invalid model-favorite payload.");
            continue;
          }
          favoritesMap.set(entry.key, decodedFav.value);
        } else {
          favoritesMap.delete(entry.key);
        }
        if (!alreadyApplied) {
          pendingFavoriteHashes.push(hashRecord);
        }
        continue;
      }

      if (entry.ns === "model-pref") {
        if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (!isValidProviderInstanceId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid model-pref provider instance ID.");
          continue;
        }
        if (entry.deleted > 0) {
          deletedModelPrefKeys.add(entry.key);
          pendingModelPrefHashes.push(hashRecord);
        } else {
          const decodedPref = decodeModelPrefEntryOption(payload);
          if (Option.isNone(decodedPref)) {
            yield* holdMalformedEntry(entry, "Invalid model-pref payload.");
            continue;
          }
          modelPrefsPatch[entry.key] = decodedPref.value;
          pendingModelPrefHashes.push(hashRecord);
        }
        continue;
      }

      if (entry.ns === "mcp") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (!isValidMcpServerName(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid MCP server name.");
          continue;
        }
        if (entry.deleted > 0) {
          mcpTransportByName.set(entry.key, null);
        } else {
          const decodedTransport = isRecord(payload)
            ? decodeMcpServerTransportOption(payload.transport)
            : Option.none();
          if (Option.isNone(decodedTransport)) {
            yield* holdMalformedEntry(entry, "Invalid MCP transport payload.");
            continue;
          }
          mcpTransportByName.set(entry.key, decodedTransport.value);
        }
        if (!alreadyApplied) {
          if (hadLegacyRef) {
            forceDisabledMcpNames.add(entry.key);
          }
          dirtyMcpNames.add(entry.key);
          pendingMcpHashes.push(hashRecord);
        }
        continue;
      }

      if (entry.ns === "mcp-switch") {
        if (isEntryMachineOverridden(overrides, entry.ns, entry.key)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (!isValidMcpServerName(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid MCP switch server name.");
          continue;
        }
        if (entry.deleted > 0) {
          if (!alreadyApplied) {
            yield* recordAppliedHash(hashRecord);
          }
          continue;
        }
        if (!isRecord(payload) || typeof payload.enabled !== "boolean") {
          yield* holdMalformedEntry(entry, "Invalid MCP switch payload.");
          continue;
        }
        mcpSwitchByName.set(entry.key, payload.enabled);
        if (!alreadyApplied) {
          dirtyMcpNames.add(entry.key);
          pendingMcpHashes.push(hashRecord);
        }
        continue;
      }

      if (entry.ns === "text-generator" && workingSettings !== null) {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (!isValidProviderInstanceId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid text-generator ID.");
          continue;
        }
        const currentMap = workingSettings.textGenerators as ServerSettings["textGenerators"];
        const nextMap: Record<string, ServerSettings["textGenerators"][ProviderInstanceId]> = {
          ...currentMap,
        };
        if (entry.deleted > 0) {
          delete nextMap[entry.key];
          deletedTextGeneratorIds.add(entry.key);
        } else {
          const decodedGen = decodeTextGeneratorOption(payload);
          if (Option.isNone(decodedGen)) {
            yield* holdMalformedEntry(entry, "Invalid text-generator payload.");
            continue;
          }
          const prevGen = currentMap[entry.key as ProviderInstanceId];
          const incomingGen = decodedGen.value;
          deletedTextGeneratorIds.delete(entry.key);
          const keepLocalApiKey =
            prevGen !== undefined &&
            incomingGen.apiKey === "" &&
            prevGen.apiKey.length > 0 &&
            prevGen.kind === incomingGen.kind &&
            (prevGen.baseUrl ?? "") === (incomingGen.baseUrl ?? "");
          nextMap[entry.key] = keepLocalApiKey
            ? { ...incomingGen, apiKey: prevGen.apiKey }
            : hadLegacyRef
              ? { ...incomingGen, enabled: false }
              : incomingGen;
        }
        const typedMap = nextMap as ServerSettings["textGenerators"];
        const patchMap: Record<string, unknown> = { ...typedMap };
        for (const removedId of deletedTextGeneratorIds) {
          if (!Object.hasOwn(patchMap, removedId)) {
            patchMap[removedId] = null;
          }
        }
        settingsPatch.textGenerators = patchMap;
        workingSettings.textGenerators = typedMap;
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(hashRecord);
        continue;
      }

      if (entry.ns === "usage-source" && workingSettings !== null) {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (!isValidUsageLimitSourceId(entry.key)) {
          yield* holdMalformedEntry(entry, "Invalid usage-source ID.");
          continue;
        }
        const currentMap = workingSettings.usageLimitSources as ServerSettings["usageLimitSources"];
        const nextMap: Record<
          string,
          ServerSettings["usageLimitSources"][keyof ServerSettings["usageLimitSources"]]
        > = { ...currentMap };
        if (entry.deleted > 0) {
          delete nextMap[entry.key];
          deletedUsageSourceIds.add(entry.key);
        } else {
          const decodedSource = decodeUsageLimitSourceOption(payload);
          if (Option.isNone(decodedSource)) {
            yield* holdMalformedEntry(entry, "Invalid usage-source payload.");
            continue;
          }
          const prevSource = currentMap[entry.key as keyof ServerSettings["usageLimitSources"]];
          const incomingSource = decodedSource.value;
          const prevRec = prevSource as Record<string, unknown> | undefined;
          const incRec = incomingSource as Record<string, unknown>;
          deletedUsageSourceIds.delete(entry.key);
          const keepLocalManagementKey =
            prevRec !== undefined &&
            incRec.managementKey === "" &&
            typeof prevRec.managementKey === "string" &&
            prevRec.managementKey.length > 0 &&
            (prevRec.baseUrl ?? prevRec.url ?? "") === (incRec.baseUrl ?? incRec.url ?? "");
          nextMap[entry.key] = keepLocalManagementKey
            ? ({
                ...incomingSource,
                managementKey: prevRec.managementKey,
              } as typeof incomingSource)
            : hadLegacyRef
              ? ({ ...incomingSource, enabled: false } as typeof incomingSource)
              : incomingSource;
        }
        const typedMap = nextMap as ServerSettings["usageLimitSources"];
        const patchMap: Record<string, unknown> = { ...typedMap };
        for (const removedId of deletedUsageSourceIds) {
          if (!Object.hasOwn(patchMap, removedId)) {
            patchMap[removedId] = null;
          }
        }
        settingsPatch.usageLimitSources = patchMap;
        workingSettings.usageLimitSources = typedMap;
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(hashRecord);
        continue;
      }

      if (entry.ns === "source-control-exec" && workingSettings !== null) {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (entry.deleted > 0) {
          yield* recordAppliedHash(hashRecord);
          continue;
        }
        if (!isRecord(payload)) {
          yield* holdMalformedEntry(entry, "Invalid source-control-exec payload.");
          continue;
        }
        const hosts = workingSettings.sourceControlHosts as Record<string, unknown>;
        const rawExisting = hosts[entry.key];
        const existingHost = isRecord(rawExisting) ? rawExisting : {};
        const splitExec = splitSourceControlHostForSync(entry.key, payload).exec;
        if (splitExec !== null || hadLegacyRef) {
          const rest = splitExec !== null ? (({ kind: _omitKind, ...r }) => r)(splitExec) : {};
          const mergedHost: Record<string, unknown> = { ...existingHost, ...rest };
          // Preserve local literal tokens when applying synced host config.
          if (isRecord(existingHost.tokens) && isRecord(rest.tokens)) {
            mergedHost.tokens = { ...existingHost.tokens, ...rest.tokens };
          }
          if (hadLegacyRef) {
            const hasLocalFlatToken =
              (typeof existingHost.accessToken === "string" &&
                existingHost.accessToken.trim().length > 0) ||
              (typeof existingHost.apiToken === "string" &&
                existingHost.apiToken.trim().length > 0) ||
              (typeof existingHost.token === "string" && existingHost.token.trim().length > 0);
            if (payload.credentialRetired === true && !hasLocalFlatToken) {
              mergedHost.credentialRetired = true;
            }
            if (isRecord(payload.hosts)) {
              const existingTokens = isRecord(existingHost.tokens) ? existingHost.tokens : {};
              const existingHosts = isRecord(mergedHost.hosts) ? mergedHost.hosts : {};
              const nextHosts: Record<string, unknown> = { ...existingHosts };
              for (const [hostname, choice] of Object.entries(payload.hosts)) {
                if (!isRecord(choice) || choice.enabled !== false) continue;
                const localToken = existingTokens[hostname];
                if (typeof localToken === "string" && localToken.trim().length > 0) continue;
                const prevChoice = isRecord(existingHosts[hostname]) ? existingHosts[hostname] : {};
                nextHosts[hostname] = { ...prevChoice, enabled: false };
              }
              mergedHost.hosts = nextHosts;
            }
          }
          hosts[entry.key] = mergedHost;
          settingsPatch.sourceControlHosts = hosts;
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else {
          yield* recordAppliedHash(hashRecord);
        }
        continue;
      }

      if (entry.ns === "device-host" && workingSettings !== null) {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (entry.key.startsWith("ssh/")) {
          const id = entry.key.slice("ssh/".length);
          const currentList = workingSettings.deviceHosts as ServerSettings["deviceHosts"];
          const filtered = currentList.filter((h) => h.id !== id);
          if (entry.deleted > 0) {
            settingsPatch.deviceHosts = filtered;
            workingSettings.deviceHosts = filtered;
          } else {
            const decodedHost = decodeSshDeviceHostOption(payload);
            if (Option.isNone(decodedHost) || decodedHost.value.id !== id) {
              yield* holdMalformedEntry(entry, "Invalid SSH device-host payload.");
              continue;
            }
            const nextList = [...filtered, decodedHost.value];
            settingsPatch.deviceHosts = nextList;
            workingSettings.deviceHosts = nextList;
          }
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else if (entry.key.startsWith("eas/")) {
          const id = entry.key.slice("eas/".length);
          const currentList = workingSettings.easDeviceHosts as ServerSettings["easDeviceHosts"];
          const filtered = currentList.filter((h) => h.id !== id);
          if (entry.deleted > 0) {
            settingsPatch.easDeviceHosts = filtered;
            workingSettings.easDeviceHosts = filtered;
          } else {
            const decodedHost = decodeEasDeviceHostOption(payload);
            if (Option.isNone(decodedHost) || decodedHost.value.id !== id) {
              yield* holdMalformedEntry(entry, "Invalid EAS device-host payload.");
              continue;
            }
            const prevEas = currentList.find((h) => h.id === id);
            const incomingEas = decodedHost.value;
            const keepLocalEasToken =
              prevEas !== undefined &&
              incomingEas.accessToken === "" &&
              typeof prevEas.accessToken === "string" &&
              prevEas.accessToken.length > 0;
            if (hadLegacyRef && !keepLocalEasToken) {
              yield* holdMalformedEntry(
                entry,
                "Retired secret reference; reconfigure EAS device host locally.",
              );
              continue;
            }
            const mergedEas = keepLocalEasToken
              ? { ...incomingEas, accessToken: prevEas.accessToken }
              : incomingEas;
            const nextList = [...filtered, mergedEas];
            settingsPatch.easDeviceHosts = nextList;
            workingSettings.easDeviceHosts = nextList;
          }
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else if (entry.key.startsWith("farm/")) {
          const id = entry.key.slice("farm/".length);
          const currentList = workingSettings.farmDeviceHosts as ServerSettings["farmDeviceHosts"];
          const filtered = currentList.filter((h) => h.id !== id);
          if (entry.deleted > 0) {
            settingsPatch.farmDeviceHosts = filtered;
            workingSettings.farmDeviceHosts = filtered;
          } else {
            const decodedHost = decodeFarmDeviceHostOption(payload);
            if (Option.isNone(decodedHost) || decodedHost.value.id !== id) {
              yield* holdMalformedEntry(entry, "Invalid farm device-host payload.");
              continue;
            }
            const prevFarm = currentList.find((h) => h.id === id);
            const incomingFarm = decodedHost.value;
            const keepLocalFarmToken =
              prevFarm !== undefined &&
              incomingFarm.token === "" &&
              typeof prevFarm.token === "string" &&
              prevFarm.token.length > 0 &&
              prevFarm.hubUrl === incomingFarm.hubUrl;
            if (hadLegacyRef && !keepLocalFarmToken) {
              yield* holdMalformedEntry(
                entry,
                "Retired secret reference; reconfigure Device Farm host locally.",
              );
              continue;
            }
            const mergedFarm = keepLocalFarmToken
              ? { ...incomingFarm, token: prevFarm.token }
              : incomingFarm;
            const nextList = [...filtered, mergedFarm];
            settingsPatch.farmDeviceHosts = nextList;
            workingSettings.farmDeviceHosts = nextList;
          }
          settingsMutated = true;
          pendingSettingsAppliedHashes.push(hashRecord);
        } else {
          yield* holdMalformedEntry(entry, "Unknown device-host key prefix.");
        }
        continue;
      }

      if (entry.ns === "repo-settings") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (entry.deleted > 0) {
          if (
            hooks.applyRepoSettings !== undefined &&
            (appliedHashes === undefined || appliedHashes.has(compositeKey))
          ) {
            const clearRes = yield* Effect.result(
              hooks.applyRepoSettings(entry.key, { overrides: {} }),
            );
            if (clearRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            }
          } else {
            yield* recordAppliedHash(hashRecord);
          }
          continue;
        }
        if (hooks.applyRepoSettings !== undefined && isRecord(payload)) {
          const rawOverrides = isRecord(payload.overrides) ? payload.overrides : {};
          const sanitizedOverrides = sanitizeSharedRepoOverridesForSync(
            rawOverrides,
            currentSettings,
          );
          const lockedOverrides = managedSettings.applyRepoLocks(sanitizedOverrides);
          const sanitizedProjectIcon = sanitizeProjectIconForSync(payload.projectIcon);
          const sanitizedTrackedFolders = Array.isArray(payload.trackedFolders)
            ? payload.trackedFolders.flatMap((folder) => {
                if (!isRecord(folder) || typeof folder.path !== "string") return [];
                const rel = normalizeRelativeRepoFolderPath(folder.path);
                if (rel === null) return [];
                const name =
                  typeof folder.name === "string" && folder.name.trim().length > 0
                    ? folder.name.trim()
                    : posixBasename(rel);
                return [{ path: rel, name }];
              })
            : undefined;
          const applyRes = yield* Effect.result(
            hooks.applyRepoSettings(entry.key, {
              overrides: lockedOverrides,
              ...(payload.overridesAuthoritative === false
                ? { overridesAuthoritative: false }
                : {}),
              ...(sanitizedProjectIcon !== undefined ? { projectIcon: sanitizedProjectIcon } : {}),
              ...(sanitizedTrackedFolders !== undefined
                ? { trackedFolders: sanitizedTrackedFolders }
                : {}),
              ...(payload.issueTrackerBinding !== undefined
                ? {
                    issueTrackerBinding:
                      payload.issueTrackerBinding as PortableIssueTrackerRepoBinding | null,
                  }
                : {}),
            }),
          );
          if (applyRes._tag === "Success") {
            const matchedCount =
              applyRes.success !== undefined &&
              typeof applyRes.success === "object" &&
              "matchedCount" in applyRes.success
                ? applyRes.success.matchedCount
                : 1;
            // Never record an applied hash when zero bindings matched so a late bind projects it.
            if (matchedCount > 0) {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            }
          } else {
            yield* logRetryableFailure("Failed to apply projected repo-settings; will retry", {
              key: entry.key,
              error: applyRes.failure,
            });
          }
        }
        continue;
      }

      if (entry.ns === "repo-exec") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        // Tombstones skip Class B approval, so never wipe purely local project scripts/MCP
        // overrides never previously projected or approved via sync.
        if (
          entry.deleted > 0 &&
          appliedHashes !== undefined &&
          !appliedHashes.has(compositeKey) &&
          !(input.approvals?.has(compositeKey) ?? false)
        ) {
          yield* recordAppliedHash(hashRecord);
          continue;
        }
        if (hooks.applyRepoExec !== undefined) {
          const parsedExecKey = parseRepoExecKey(entry.key);
          if (parsedExecKey !== null) {
            const applyRes = yield* Effect.result(
              hooks.applyRepoExec({
                repoScopeKey: parsedExecKey.repoScopeKey,
                itemKey: parsedExecKey.itemKey,
                payload,
                deleted: entry.deleted > 0,
              }),
            );
            if (applyRes._tag === "Success") {
              const matchedCount =
                applyRes.success !== undefined &&
                typeof applyRes.success === "object" &&
                "matchedCount" in applyRes.success
                  ? applyRes.success.matchedCount
                  : 1;
              if (matchedCount > 0) {
                markApplied(entry.ns);
                yield* recordAppliedHash(hashRecord);
              }
            } else {
              yield* logRetryableFailure("Failed to apply projected repo-exec; will retry", {
                key: entry.key,
                error: applyRes.failure,
              });
            }
          }
        }
        continue;
      }

      if (entry.ns === "instructions") {
        if (alreadyApplied) continue;
        if (hooks.applyInstruction !== undefined) {
          const text =
            entry.deleted > 0
              ? ""
              : isRecord(payload) && typeof payload.text === "string"
                ? payload.text
                : typeof payload === "string"
                  ? payload
                  : "";
          const isShared = entry.key === "shared";
          const repoScopeKey = entry.key.startsWith("repo/")
            ? entry.key.slice("repo/".length)
            : undefined;
          if (isShared || repoScopeKey !== undefined) {
            const applyRes = yield* Effect.result(
              hooks.applyInstruction({
                scope: isShared ? "shared" : "repo",
                ...(repoScopeKey !== undefined ? { repoScopeKey } : {}),
                text,
                originMemberId: entry.originMemberId,
                savedAt: nowIso,
              }),
            );
            if (applyRes._tag === "Success") {
              const res = applyRes.success;
              if (
                res.changed &&
                res.previousText.length > 0 &&
                hooks.recordInstructionHistory !== undefined
              ) {
                yield* hooks.recordInstructionHistory({
                  id: `${entry.key}:${entry.entryId}`,
                  scopeKey: entry.key,
                  savedAt: nowIso,
                  originMemberId: entry.originMemberId,
                  text: res.previousText,
                });
              }
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to apply projected instructions; will retry", {
                key: entry.key,
                error: applyRes.failure,
              });
            }
          }
        }
        continue;
      }

      if (entry.ns === "memory") {
        if (alreadyApplied) continue;
        const parsedKey = parseMemoryKey(entry.key);
        if (parsedKey !== null) {
          if (entry.deleted === 1 || entry.deleted === 2) {
            memoryBatch.push({
              scope: parsedKey.scope,
              name: parsedKey.name,
              deleted: entry.deleted,
            });
            pendingMemoryHashes.push(hashRecord);
          } else if (isRecord(payload) && isRecord(payload.note)) {
            const note = payload.note as unknown as SyncedMemoryNote;
            const originEnvId = roster.identities.get(entry.originMemberId)?.environmentId;
            memoryBatch.push({
              scope: parsedKey.scope,
              ...(typeof payload.scopeLabel === "string" ? { scopeLabel: payload.scopeLabel } : {}),
              name: parsedKey.name,
              deleted: 0,
              note: {
                ...note,
                originMemberId: entry.originMemberId,
                ...(originEnvId !== undefined ? { originEnvironmentId: originEnvId } : {}),
              },
            });
            pendingMemoryHashes.push(hashRecord);
          }
        }
        continue;
      }

      if (entry.ns === "skill") {
        if (alreadyApplied) continue;
        if (entry.deleted > 0) {
          if (hooks.removeSkill !== undefined) {
            const removeRes = yield* Effect.result(hooks.removeSkill(entry.key));
            if (removeRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to remove projected skill; will retry", {
                slug: entry.key,
                error: removeRes.failure,
              });
            }
          }
        } else if (isRecord(payload) && Array.isArray(payload.manifest)) {
          if (hooks.applySkill !== undefined) {
            const applyRes = yield* Effect.result(
              hooks.applySkill({
                slug: entry.key,
                payload: payload as unknown as SyncedSkillPayload,
                readBlob: input.readBlob,
              }),
            );
            if (applyRes._tag === "Success") {
              let skillBookkeepingOk = true;
              if (detail.autoAcceptedSkillUpdate && detail.execHash !== null) {
                autoAcceptedSkills.push(entry.key);
                yield* FeatureMetrics.count(FeatureMetrics.profileSyncApprovals, {
                  decision: "auto_accepted",
                  namespace: "skill",
                });
                if (hooks.recordSkillAutoAccept !== undefined) {
                  const prevApproval = input.approvals?.get(`skill/${entry.key}`);
                  const bookRes = yield* Effect.result(
                    hooks.recordSkillAutoAccept({
                      slug: entry.key,
                      execHash: detail.execHash,
                      snapshot: entry.value ?? new Uint8Array(),
                      previousSnapshot: prevApproval?.snapshot ?? null,
                      originMemberId: entry.originMemberId,
                      approvedAt: nowIso,
                    }),
                  );
                  if (bookRes._tag === "Failure") {
                    skillBookkeepingOk = false;
                    yield* logRetryableFailure(
                      "Failed to persist skill auto-accept bookkeeping; will retry",
                      { slug: entry.key, error: bookRes.failure },
                    );
                  }
                }
              }
              if (skillBookkeepingOk) {
                markApplied(entry.ns);
                yield* recordAppliedHash(hashRecord);
              }
            } else {
              yield* logRetryableFailure("Failed to apply projected skill; will retry", {
                slug: entry.key,
                error: applyRes.failure,
              });
            }
          }
        }
        continue;
      }

      if (entry.ns === "plugin") {
        if (alreadyApplied) continue;
        if (!isValidPluginId(entry.key)) continue;
        if (entry.deleted > 0) {
          if (hooks.removePlugin !== undefined) {
            const removeRes = yield* Effect.result(hooks.removePlugin(entry.key));
            if (removeRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to remove projected plugin; will retry", {
                id: entry.key,
                error: removeRes.failure,
              });
            }
          }
        } else if (isRecord(payload) && hooks.applyPlugin !== undefined) {
          if (payload.id !== undefined && payload.id !== entry.key) continue;
          const originIdentity = roster.identities.get(entry.originMemberId);
          const originLabel =
            roster.selfRecords.get(entry.originMemberId)?.label ?? entry.originMemberId;
          const shadow = input.shadowedNatives?.get(`plugin/${entry.key}`);
          const applyRes = yield* Effect.result(
            hooks.applyPlugin({
              id: entry.key,
              payload: payload as unknown as SyncedPluginPayload,
              originMemberId: entry.originMemberId,
              originLabel,
              ...(originIdentity?.environmentId !== undefined
                ? { originEnvironmentId: originIdentity.environmentId }
                : {}),
              readBlob: input.readBlob,
              ...(shadow?.resolution !== undefined
                ? { resolveShadowedNative: shadow.resolution }
                : {}),
              maxBundleBytes: maxCapBytesForEntry("plugin", input.managedPolicySummary),
            }),
          );
          if (applyRes._tag === "Success") {
            markApplied(entry.ns);
            yield* recordAppliedHash(hashRecord);
          } else {
            yield* logRetryableFailure("Failed to apply projected plugin; will retry", {
              id: entry.key,
              error: applyRes.failure,
            });
          }
        }
        continue;
      }

      if (entry.ns === "workflow") {
        if (alreadyApplied) continue;
        if (!isValidSyncedWorkflowFilename(entry.key)) continue;
        if (entry.deleted > 0) {
          if (hooks.removeWorkflow !== undefined) {
            const removeRes = yield* Effect.result(hooks.removeWorkflow(entry.key, entry.key));
            if (removeRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to remove projected workflow; will retry", {
                workflowKey: entry.key,
                error: removeRes.failure,
              });
            }
          }
        } else if (isRecord(payload) && hooks.applyWorkflow !== undefined) {
          if (
            !isRecord(payload.closure) ||
            typeof payload.closure.entryFile !== "string" ||
            !isValidSyncedWorkflowFilename(payload.closure.entryFile) ||
            payload.closure.entryFile !== entry.key
          ) {
            continue;
          }
          const prevWorkflowApproval = input.approvals?.get(`workflow/${entry.key}`);
          const previousRunsOn =
            prevWorkflowApproval !== undefined
              ? extractWorkflowRunsOn(decodeEntryJsonPayload(prevWorkflowApproval.snapshot))
              : undefined;
          const applyRes = yield* Effect.result(
            hooks.applyWorkflow({
              workflowKey: entry.key,
              payload: payload as unknown as SyncedWorkflowPayload,
              localMemberId,
              previousRunsOn,
              readBlob: input.readBlob,
            }),
          );
          if (applyRes._tag === "Success") {
            markApplied(entry.ns);
            yield* recordAppliedHash(hashRecord);
          } else {
            yield* logRetryableFailure("Failed to apply projected workflow; will retry", {
              workflowKey: entry.key,
              error: applyRes.failure,
            });
          }
        }
        continue;
      }

      if (entry.ns === "schedule") {
        if (!hasValidScheduleOwnership(entry, payload)) {
          yield* holdMalformedEntry(
            entry,
            "Schedule ownerMemberId/key prefix does not match originMemberId.",
          );
          continue;
        }
        // Remote schedules are cached in memory by ScheduledTaskService; re-hydrate live replicas after restart.
        if (alreadyApplied && (entry.deleted > 0 || input.hydrateInMemoryReplicas !== true)) {
          continue;
        }
        const parsed = parseScheduleKey(entry.key);
        if (parsed !== null) {
          if (entry.deleted > 0) {
            if (hooks.removeScheduleReplica !== undefined) {
              const removeRes = yield* Effect.result(
                hooks.removeScheduleReplica(parsed.ownerMemberId, parsed.taskId),
              );
              if (removeRes._tag === "Success") {
                markApplied(entry.ns);
                yield* recordAppliedHash(hashRecord);
              } else {
                yield* logRetryableFailure(
                  "Failed to remove projected schedule replica; will retry",
                  {
                    key: entry.key,
                    error: removeRes.failure,
                  },
                );
              }
            }
          } else if (isRecord(payload)) {
            scheduleReplicas.push(payload as unknown as ScheduleReplica);
            if (!alreadyApplied) {
              pendingScheduleHashes.push(hashRecord);
            }
          }
        }
        continue;
      }

      if (entry.ns === "theme") {
        if (alreadyApplied) continue;
        if (entry.deleted > 0) {
          if (hooks.removeTheme !== undefined) {
            const removeRes = yield* Effect.result(hooks.removeTheme(entry.key));
            if (removeRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to remove projected theme; will retry", {
                themeId: entry.key,
                error: removeRes.failure,
              });
            }
          }
        } else if (hooks.applyTheme !== undefined && isRecord(payload) && isRecord(payload.theme)) {
          let background: SyncedThemeBackground | null | undefined = undefined;
          if (payload.background === null) {
            background = null;
          } else if (
            isRecord(payload.background) &&
            typeof payload.background.sha256 === "string" &&
            typeof payload.background.extension === "string"
          ) {
            const bytes = yield* input.readBlob(payload.background.sha256);
            if (bytes !== null) {
              background = {
                extension: payload.background.extension as SyncedThemeBackground["extension"],
                sha256: payload.background.sha256,
                bytes,
              };
            }
          }
          const applyRes = yield* Effect.result(
            hooks.applyTheme({
              themeId: entry.key,
              theme: payload.theme as unknown as SyncedThemeFile,
              ...(background !== undefined ? { background } : {}),
            }),
          );
          if (applyRes._tag === "Success") {
            markApplied(entry.ns);
            yield* recordAppliedHash(hashRecord);
          } else {
            yield* logRetryableFailure("Failed to apply projected theme; will retry", {
              themeId: entry.key,
              error: applyRes.failure,
            });
          }
        }
        continue;
      }

      if (entry.ns === "theme-css") {
        if (alreadyApplied) continue;
        if (hooks.applyThemeCss !== undefined) {
          const css =
            entry.deleted > 0
              ? null
              : isRecord(payload) && typeof payload.css === "string"
                ? payload.css
                : typeof payload === "string"
                  ? payload
                  : null;
          const applyRes = yield* Effect.result(hooks.applyThemeCss(entry.key, css));
          if (applyRes._tag === "Success") {
            markApplied(entry.ns);
            yield* recordAppliedHash(hashRecord);
          } else {
            yield* logRetryableFailure("Failed to apply projected theme CSS; will retry", {
              themeId: entry.key,
              error: applyRes.failure,
            });
          }
        }
        continue;
      }

      if (entry.ns === "theme-default") {
        if (overrides.has(compositeKey)) {
          skippedOverrideCount += 1;
          yield* clearAppliedHashIfPresent(entry.ns, entry.key);
          continue;
        }
        if (alreadyApplied) continue;
        if (
          hooks.applyAtomicThemeDefault !== undefined &&
          entry.deleted === 0 &&
          isRecord(payload)
        ) {
          if (
            entry.key === "theme" &&
            typeof payload.defaultTheme === "string" &&
            typeof payload.defaultThemeSetAt === "string"
          ) {
            const applyRes = yield* Effect.result(
              hooks.applyAtomicThemeDefault({
                kind: "theme",
                value: {
                  defaultTheme: payload.defaultTheme as DefaultThemePreference,
                  defaultThemeSetAt: payload.defaultThemeSetAt,
                },
              }),
            );
            if (applyRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure("Failed to apply projected theme default; will retry", {
                key: entry.key,
                error: applyRes.failure,
              });
            }
          } else if (
            entry.key === "appearance" &&
            typeof payload.defaultAppearance === "string" &&
            typeof payload.defaultAppearanceSetAt === "string"
          ) {
            const applyRes = yield* Effect.result(
              hooks.applyAtomicThemeDefault({
                kind: "appearance",
                value: {
                  defaultAppearance: payload.defaultAppearance as DefaultAppearancePreference,
                  defaultAppearanceSetAt: payload.defaultAppearanceSetAt,
                },
              }),
            );
            if (applyRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure(
                "Failed to apply projected appearance default; will retry",
                {
                  key: entry.key,
                  error: applyRes.failure,
                },
              );
            }
          } else if (
            entry.key === "sidebarRowLayout" &&
            isRecord(payload.defaultSidebarRowLayout) &&
            typeof payload.defaultSidebarRowLayoutSetAt === "string"
          ) {
            const applyRes = yield* Effect.result(
              hooks.applyAtomicThemeDefault({
                kind: "sidebarRowLayout",
                value: {
                  defaultSidebarRowLayout:
                    payload.defaultSidebarRowLayout as StoredSidebarRowLayout,
                  defaultSidebarRowLayoutSetAt: payload.defaultSidebarRowLayoutSetAt,
                },
              }),
            );
            if (applyRes._tag === "Success") {
              markApplied(entry.ns);
              yield* recordAppliedHash(hashRecord);
            } else {
              yield* logRetryableFailure(
                "Failed to apply projected sidebar row layout default; will retry",
                {
                  key: entry.key,
                  error: applyRes.failure,
                },
              );
            }
          }
        }
        continue;
      }

      if (entry.ns === "keybinding") {
        if (alreadyApplied) continue;
        const parsed = parseKeybindingKey(entry.key);
        if (parsed !== null) {
          const group = keybindingDeltasByPlatform.get(parsed.platform) ?? {
            entries: [],
            hashes: [],
          };
          group.entries.push({
            ruleKey: parsed.ruleKey,
            rule:
              entry.deleted > 0 || !isRecord(payload)
                ? null
                : (payload as unknown as KeybindingRule),
          });
          group.hashes.push(hashRecord);
          keybindingDeltasByPlatform.set(parsed.platform, group);
        }
        continue;
      }

      if (entry.ns === "issue-tracker-account") {
        if (alreadyApplied) continue;
        // Guard against untrusted tombstones wiping a local-only issue tracker account/secret
        // never previously materialized or approved via sync.
        if (
          entry.deleted > 0 &&
          appliedHashes !== undefined &&
          !appliedHashes.has(compositeKey) &&
          !(input.approvals?.has(compositeKey) ?? false)
        ) {
          yield* recordAppliedHash(hashRecord);
          continue;
        }
        if (hooks.applyIssueTrackerAccount !== undefined) {
          const applyRes = yield* Effect.result(
            hooks.applyIssueTrackerAccount({
              key: entry.key,
              payload,
              deleted: entry.deleted > 0,
            }),
          );
          if (applyRes._tag === "Success") {
            markApplied(entry.ns);
            yield* recordAppliedHash(hashRecord);
          } else {
            yield* logRetryableFailure(
              "Failed to apply projected issue-tracker account; will retry",
              { key: entry.key, error: applyRes.failure },
            );
          }
        }
      }
    }

    // Flush aggregated providerInstances, MCP servers, favorites, and model prefs onto settings.
    let nextSettings = workingSettings as unknown as ServerSettings | null;
    if (nextSettings !== null) {
      if (dirtyProviderIds.size > 0) {
        const nextInstances: Record<string, ProviderInstanceConfig> = {
          ...nextSettings.providerInstances,
        };
        for (const id of Array.from(dirtyProviderIds)) {
          if (providerDeletedIds.has(id) && !providerSharedById.has(id)) {
            delete nextInstances[id];
            continue;
          }
          const merged = mergeProviderInstanceSharedAndExec(
            id,
            nextInstances[id],
            providerSharedById.get(id),
            providerExecById.get(id),
            providerExecDeletedIds.has(id),
            forceDisabledProviderIds.has(id),
          );
          if (merged !== undefined) {
            nextInstances[id] = merged;
          }
        }
        settingsPatch.providerInstances = nextInstances;
        nextSettings = {
          ...nextSettings,
          providerInstances: nextInstances as ServerSettings["providerInstances"],
        };
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(...pendingProviderHashes);
      }

      if (dirtyMcpNames.size > 0) {
        const nextMcp: Record<string, McpServerConfig> = { ...nextSettings.mcpServers };
        for (const name of Array.from(dirtyMcpNames)) {
          if (mcpTransportByName.has(name)) {
            const transport = mcpTransportByName.get(name);
            if (transport === null || transport === undefined) {
              delete nextMcp[name];
              deletedMcpNames.add(name);
            } else {
              const existing = nextMcp[name];
              deletedMcpNames.delete(name);
              nextMcp[name] = {
                enabled: forceDisabledMcpNames.has(name)
                  ? false
                  : (mcpSwitchByName.get(name) ?? existing?.enabled ?? true),
                transport,
              };
            }
          } else if (mcpSwitchByName.has(name)) {
            const existing = nextMcp[name];
            if (existing !== undefined) {
              nextMcp[name] = { ...existing, enabled: mcpSwitchByName.get(name)! };
            }
          }
        }
        const candidateSettings: ServerSettings = {
          ...nextSettings,
          mcpServers: nextMcp as ServerSettings["mcpServers"],
        };
        // Preserve receiver's local stored secrets when synced sensitive slots are empty and destination matches.
        nextSettings =
          currentSettings !== null
            ? preserveLocalMcpSecretsOnSync(currentSettings, candidateSettings)
            : candidateSettings;
        const mcpPatchMap: Record<string, unknown> = { ...nextSettings.mcpServers };
        for (const removedName of deletedMcpNames) {
          if (!Object.hasOwn(mcpPatchMap, removedName)) {
            mcpPatchMap[removedName] = null;
          }
        }
        settingsPatch.mcpServers = mcpPatchMap;
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(...pendingMcpHashes);
      }

      if (pendingFavoriteHashes.length > 0) {
        const list = Array.from(favoritesMap.values());
        settingsPatch.favorites = list;
        nextSettings = { ...nextSettings, favorites: list };
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(...pendingFavoriteHashes);
      }

      if (pendingModelPrefHashes.length > 0) {
        const mergedPrefs: Record<string, unknown> = {
          ...nextSettings.providerModelPreferences,
          ...modelPrefsPatch,
        };
        for (const deletedKey of Array.from(deletedModelPrefKeys)) {
          if (!Object.hasOwn(modelPrefsPatch, deletedKey)) {
            delete mergedPrefs[deletedKey];
          }
        }
        const typedPrefs = mergedPrefs as ServerSettings["providerModelPreferences"];
        settingsPatch.providerModelPreferences = typedPrefs;
        nextSettings = { ...nextSettings, providerModelPreferences: typedPrefs };
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(...pendingModelPrefHashes);
      }

      if (providerPoolMutated) {
        const mergedPools: Record<string, ProviderPoolConfig> = {
          ...nextSettings.providerPools,
          ...providerPoolPatch,
        };
        const basePatchPools: Record<string, unknown> = isRecord(settingsPatch.providerPools)
          ? { ...settingsPatch.providerPools }
          : {};
        for (const [poolId, pool] of Object.entries(providerPoolPatch)) {
          basePatchPools[poolId] = pool;
        }
        for (const deletedPoolId of Array.from(deletedProviderPoolIds)) {
          if (!Object.hasOwn(providerPoolPatch, deletedPoolId)) {
            delete mergedPools[deletedPoolId];
            basePatchPools[deletedPoolId] = null;
          }
        }
        settingsPatch.providerPools = basePatchPools;
        nextSettings = {
          ...nextSettings,
          providerPools: mergedPools as ServerSettings["providerPools"],
        };
        settingsMutated = true;
        pendingSettingsAppliedHashes.push(...pendingProviderPoolHashes);
      } else {
        for (const record of pendingProviderPoolHashes) {
          markApplied(record.ns);
          yield* recordAppliedHash(record);
        }
      }

      if (input.resetUnlistedSharedToDefaults === true) {
        // Include ALL live (non-deleted) settings entries, including temporarily held ones (e.g.
        // future_clock), so held settings are never wiped back to defaults.
        const presentSettingKeys = new Set<string>(
          input.entries
            .filter((entry) => entry.ns === "settings" && entry.deleted === 0)
            .map((entry) => entry.key),
        );
        for (const [key, rule] of Object.entries(SERVER_SETTINGS_SYNC)) {
          if (rule !== "shared") continue;
          if (
            key === "favorites" ||
            key === "providerModelPreferences" ||
            key === "providerPools" ||
            key === "defaultTheme" ||
            key === "defaultThemeSetAt" ||
            key === "defaultAppearance" ||
            key === "defaultAppearanceSetAt" ||
            key === "defaultSidebarRowLayout" ||
            key === "defaultSidebarRowLayoutSetAt"
          ) {
            continue;
          }
          if (presentSettingKeys.has(key)) continue;
          if (overrides.has(`settings/${key}`)) continue;
          if (
            input.managedPolicySummary !== undefined &&
            isManagedSettingPath(input.managedPolicySummary, key)
          ) {
            continue;
          }
          const typedKey = key as keyof ServerSettings;
          const defaultVal = DEFAULT_SERVER_SETTINGS[typedKey];
          if (!Equal.equals(nextSettings[typedKey], defaultVal)) {
            if (
              (key === "providerPools" ||
                key === "usagePriceOverrides" ||
                key === "usageModelAliases") &&
              isRecord(nextSettings[typedKey])
            ) {
              const tombstones: Record<string, null> = {};
              for (const existingKey of Object.keys(
                nextSettings[typedKey] as Record<string, unknown>,
              )) {
                tombstones[existingKey] = null;
              }
              settingsPatch[typedKey] = tombstones;
            } else {
              settingsPatch[typedKey] = defaultVal;
            }
            (nextSettings as Record<string, unknown>)[typedKey] = defaultVal;
            settingsMutated = true;
          }
        }

        // Reset unlisted portable `storageCleanup` retention rules while preserving local grace/notice flags.
        if (
          !presentSettingKeys.has("storageCleanup") &&
          !overrides.has("settings/storageCleanup") &&
          !(
            input.managedPolicySummary !== undefined &&
            isManagedSettingPath(input.managedPolicySummary, "storageCleanup")
          )
        ) {
          const defaultRules = sanitizeStorageCleanupForSync(
            DEFAULT_SERVER_SETTINGS.storageCleanup,
          );
          const currentCleanup = nextSettings.storageCleanup;
          const currentRules = sanitizeStorageCleanupForSync(currentCleanup);
          if (!Equal.equals(currentRules, defaultRules)) {
            const mergedCleanup: ServerSettings["storageCleanup"] = {
              ...defaultRules,
              ...(currentCleanup.defaultsGraceUntil !== undefined
                ? { defaultsGraceUntil: currentCleanup.defaultsGraceUntil }
                : {}),
              ...(currentCleanup.defaultsNoticeDismissed !== undefined
                ? { defaultsNoticeDismissed: currentCleanup.defaultsNoticeDismissed }
                : {}),
            };
            settingsPatch.storageCleanup = mergedCleanup;
            nextSettings = { ...nextSettings, storageCleanup: mergedCleanup };
            if (nextSettings.worktreeCleanup != null) {
              settingsPatch.worktreeCleanup = null;
              nextSettings = { ...nextSettings, worktreeCleanup: null };
            }
            settingsMutated = true;
          }
        }

        // Also clear local providerModelPreferences entries that the shared profile does not define,
        // preserving locally overridden or policy-locked entries.
        if (
          !overrides.has("settings/providerModelPreferences") &&
          !(
            input.managedPolicySummary !== undefined &&
            isManagedSettingPath(input.managedPolicySummary, "providerModelPreferences")
          )
        ) {
          const presentModelPrefKeys = new Set(
            input.entries
              .filter((entry) => entry.ns === "model-pref" && entry.deleted === 0)
              .map((entry) => entry.key),
          );
          const nextModelPrefs: Record<string, unknown> = {
            ...(nextSettings.providerModelPreferences as Record<string, unknown>),
          };
          let modelPrefsMutated = false;
          for (const prefKey of Object.keys(nextModelPrefs)) {
            if (presentModelPrefKeys.has(prefKey)) continue;
            if (overrides.has(`model-pref/${prefKey}`)) continue;
            delete nextModelPrefs[prefKey];
            modelPrefsMutated = true;
          }
          if (modelPrefsMutated) {
            settingsPatch.providerModelPreferences =
              nextModelPrefs as ServerSettings["providerModelPreferences"];
            nextSettings = {
              ...nextSettings,
              providerModelPreferences:
                nextModelPrefs as ServerSettings["providerModelPreferences"],
            };
            settingsMutated = true;
          }
        }

        // Clear local providerPools not present in per-pool or legacy shared entries when resetting unlisted shared settings.
        const heldPoolIds = new Set<string>(
          heldEntries
            .filter((held) => held.entry.ns === "provider-pool")
            .map((held) => held.entry.key),
        );
        const legacyPoolsHeld = heldEntries.some(
          (held) => held.entry.ns === "settings" && held.entry.key === "providerPools",
        );
        if (!overrides.has("settings/providerPools") && !legacyPoolsHeld) {
          const presentPoolIds = new Set<string>(
            input.entries
              .filter((entry) => entry.ns === "provider-pool" && entry.deleted === 0)
              .map((entry) => entry.key),
          );
          const liveLegacyPoolsEntry = input.entries.find(
            (entry) =>
              entry.ns === "settings" && entry.key === "providerPools" && entry.deleted === 0,
          );
          let legacyDecodeInvalid = false;
          if (liveLegacyPoolsEntry !== undefined) {
            const decodedLegacy = tryDecodeEntryJsonPayload(liveLegacyPoolsEntry.value);
            if (decodedLegacy.ok && isRecord(decodedLegacy.value)) {
              for (const legacyPoolId of Object.keys(decodedLegacy.value)) {
                if (!perPoolEntryIds.has(legacyPoolId)) {
                  presentPoolIds.add(legacyPoolId);
                }
              }
            } else {
              legacyDecodeInvalid = true;
            }
          }
          if (!legacyDecodeInvalid) {
            const nextPools: Record<string, ProviderPoolConfig> = { ...nextSettings.providerPools };
            const patchPools: Record<string, unknown> = isRecord(settingsPatch.providerPools)
              ? { ...settingsPatch.providerPools }
              : {};
            let poolsResetMutated = false;
            for (const poolId of Object.keys(nextPools)) {
              if (presentPoolIds.has(poolId) || heldPoolIds.has(poolId)) continue;
              if (overrides.has(`provider-pool/${poolId}`)) continue;
              if (
                input.managedPolicySummary !== undefined &&
                isManagedSettingPath(input.managedPolicySummary, `providerPools.${poolId}`)
              ) {
                continue;
              }
              delete nextPools[poolId];
              patchPools[poolId] = null;
              poolsResetMutated = true;
            }
            if (poolsResetMutated) {
              settingsPatch.providerPools = patchPools;
              nextSettings = {
                ...nextSettings,
                providerPools: nextPools as ServerSettings["providerPools"],
              };
              settingsMutated = true;
            }
          }
        }

        // Also clear local favorites not present in the shared profile when explicitly resetting
        // unlisted shared settings to defaults, preserving locally overridden entries.
        if (
          !overrides.has("settings/favorites") &&
          !(
            input.managedPolicySummary !== undefined &&
            isManagedSettingPath(input.managedPolicySummary, "favorites")
          ) &&
          nextSettings.favorites != null
        ) {
          const presentFavoriteKeys = new Set(
            input.entries
              .filter((entry) => entry.ns === "model-favorite" && entry.deleted === 0)
              .map((entry) => entry.key),
          );
          const filteredFavorites = nextSettings.favorites.filter((fav) => {
            const favKey = `${fav.provider}/${fav.model}`;
            return presentFavoriteKeys.has(favKey) || overrides.has(`model-favorite/${favKey}`);
          });
          if (filteredFavorites.length !== nextSettings.favorites.length) {
            settingsPatch.favorites = filteredFavorites;
            nextSettings = { ...nextSettings, favorites: filteredFavorites };
            settingsMutated = true;
          }
        }
      }

      if (settingsMutated && hooks.applyServerSettings !== undefined) {
        const applyRes = yield* Effect.result(
          hooks.applyServerSettings(nextSettings, settingsPatch as ServerSettingsPatch),
        );
        if (applyRes._tag === "Success") {
          for (const record of pendingSettingsAppliedHashes) {
            markApplied(record.ns);
            yield* recordAppliedHash(record);
          }
        } else {
          yield* logRetryableFailure(
            "Failed to apply projected server settings; affected entries will retry",
            {
              keys: pendingSettingsAppliedHashes.map((item) => `${item.ns}/${item.key}`),
              error: applyRes.failure,
            },
          );
        }
      }
    }

    if (memoryBatch.length > 0 && hooks.applyMemoryBatch !== undefined) {
      const applyRes = yield* Effect.result(hooks.applyMemoryBatch(memoryBatch));
      if (applyRes._tag === "Success") {
        for (const record of pendingMemoryHashes) {
          markApplied(record.ns);
          yield* recordAppliedHash(record);
        }
      } else {
        yield* logRetryableFailure("Failed to apply projected memory batch; will retry", {
          count: memoryBatch.length,
          error: applyRes.failure,
        });
      }
    }

    let scheduleReplicasHydrated = true;
    if (scheduleReplicas.length > 0 && hooks.applyScheduleReplicas !== undefined) {
      const applyRes = yield* Effect.result(
        hooks.applyScheduleReplicas(scheduleReplicas, localMemberId),
      );
      if (applyRes._tag === "Success") {
        for (const record of pendingScheduleHashes) {
          markApplied(record.ns);
          yield* recordAppliedHash(record);
        }
      } else {
        scheduleReplicasHydrated = false;
        yield* logRetryableFailure("Failed to apply projected schedule replicas; will retry", {
          count: scheduleReplicas.length,
          error: applyRes.failure,
        });
      }
    }

    if (keybindingDeltasByPlatform.size > 0 && hooks.applyKeybindingDeltas !== undefined) {
      for (const [platform, group] of Array.from(keybindingDeltasByPlatform.entries())) {
        const applyRes = yield* Effect.result(
          hooks.applyKeybindingDeltas({ platform, entries: group.entries }),
        );
        if (applyRes._tag === "Success") {
          for (const record of group.hashes) {
            markApplied(record.ns);
            yield* recordAppliedHash(record);
          }
        } else {
          yield* logRetryableFailure("Failed to apply projected keybinding deltas; will retry", {
            platform,
            count: group.entries.length,
            error: applyRes.failure,
          });
        }
      }
    }

    for (const [reason, count] of heldByReason) {
      yield* FeatureMetrics.count(FeatureMetrics.profileSyncHeld, { reason }, count);
    }

    for (const [entryClass, count] of appliedByClass) {
      yield* FeatureMetrics.count(
        FeatureMetrics.profileSyncEntries,
        { direction: "applied", class: entryClass },
        count,
      );
    }

    return {
      appliedCount,
      skippedOverrideCount,
      heldEntries,
      pendingApprovals,
      autoAcceptedSkills,
      scheduleReplicasHydrated,
      retryableFailureCount,
    } satisfies ProjectEntriesResult;
  },
);

export interface MaterializedApprovalCandidate {
  readonly payload: unknown;
  readonly blobHashes: ReadonlyArray<string>;
}

/**
 * Re-derives local `approvals` after replica succession / DB rebuild (Spec v6 §3.3).
 * Only Class B entries whose full materialized on-disk payload matches the ledger's `exec_hash` are restored.
 */
export const rederiveLocalApprovalsFromDisk = Effect.fn(
  "ProfileSync.rederiveLocalApprovalsFromDisk",
)(function* (input: {
  readonly entries: ReadonlyArray<SignedLedgerEntry>;
  readonly approvedAt: string;
  readonly readMaterialized: (
    ns: string,
    key: string,
  ) => Effect.Effect<MaterializedApprovalCandidate | null>;
}) {
  const restored: Array<ApprovalRecord> = [];
  for (const entry of input.entries) {
    if (entry.deleted > 0 || !isClassBApprovalTarget(entry.ns, entry.key)) continue;
    const disk = yield* input.readMaterialized(entry.ns, entry.key);
    if (disk === null) continue;
    const ledgerPayload = decodeEntryJsonPayload(entry.value);
    const ledgerHash = computeExecHash(entry.ns, entry.key, ledgerPayload, entry.blobHashes);
    const diskHash = computeExecHash(entry.ns, entry.key, disk.payload, disk.blobHashes);
    if (ledgerHash === diskHash) {
      restored.push({
        ns: entry.ns,
        key: entry.key,
        execHash: ledgerHash,
        snapshot: entry.value ?? new Uint8Array(),
        approvedAt: input.approvedAt,
      });
    }
  }
  return restored as ReadonlyArray<ApprovalRecord>;
});
