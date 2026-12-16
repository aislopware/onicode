import {
  MemoryErrorCode,
  OniErrorCode,
  OniErrorReason,
  PluginErrorReason,
  PluginNativeProvider,
  ProfileSyncHeldReason,
  RuntimeMode,
  SkillsErrorReason,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

/**
 * Usage metrics for Onicode's agent features, sent to the Effect metric registry (OTLP, Settings →
 * Diagnostics) and to Sentry's unsampled trace-connected metrics. Attributes are a closed set per
 * metric, re-checked by `sentryMetricBeforeSend`: enums or booleans, never names, paths, URLs, text
 * or ids, and no words like auth or secret, which Sentry's scrubber turns into [Filtered].
 */

type Domain = ReadonlyArray<string> | "boolean" | RegExp;

type AttributeValue<D> =
  D extends ReadonlyArray<infer V> ? V : D extends "boolean" ? boolean : string;

export type FeatureAttributes<A extends Readonly<Record<string, Domain>>> = {
  readonly [K in keyof A]?: AttributeValue<A[K]> | undefined;
};

export type FeatureMetricUnit = "none" | "millisecond" | "byte";

type MetricKind = "counter" | "distribution";

export interface FeatureMetric<
  A extends Readonly<Record<string, Domain>>,
  K extends MetricKind = MetricKind,
> {
  readonly name: string;
  readonly kind: K;
  readonly unit: FeatureMetricUnit;
  readonly description: string;
  readonly attributes: A;
}

/** Provider driver kinds Onicode ships. Anything else (ACP registry agents, dev) is `other`. */
const PROVIDER_KINDS = [
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "grok",
  "opencode",
  "kiro",
  "pi",
  "muse",
  "fx",
  "commandCode",
  "acpRegistry",
  "other",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

const providerKinds: ReadonlySet<string> = new Set(PROVIDER_KINDS);

export const providerKind = (driverKind: string | undefined): ProviderKind =>
  driverKind !== undefined && providerKinds.has(driverKind)
    ? (driverKind as ProviderKind)
    : "other";

const SOURCE_KINDS = ["builtin", "plugin", "user", "imported", "native", "repository"] as const;
const TRANSPORT_KINDS = ["stdio", "http"] as const;
const RUNTIME_MODES = RuntimeMode.literals;
const ERROR_CODES = OniErrorCode.literals;
const ERROR_REASONS = OniErrorReason.literals;
/** A `Schema.TaggedError` tag: code, never data. */
const ERROR_TAG = /^[A-Z][A-Za-z0-9]{0,63}$/u;
/** The `<ns>` of an `oni.<ns>.*` op, or `mcp` for any upstream server's tool. */
const OP_NAMESPACE = /^[a-z][A-Za-z]{0,31}$/u;

const counter = <const A extends Readonly<Record<string, Domain>>>(
  name: string,
  description: string,
  attributes: A,
  unit: FeatureMetricUnit = "none",
): FeatureMetric<A, "counter"> => ({
  kind: "counter",
  name,
  unit,
  description,
  attributes,
});

const distribution = <const A extends Readonly<Record<string, Domain>>>(
  name: string,
  unit: FeatureMetricUnit,
  description: string,
  attributes: A,
): FeatureMetric<A, "distribution"> => ({
  kind: "distribution",
  name,
  unit,
  description,
  attributes,
});

const RUN_CODE_OUTCOMES = [
  "ok",
  "script_error",
  "compile_error",
  "timeout",
  "denied",
  "declined",
  "approval_required",
  "cancelled",
  "detached",
  "background",
  "failed",
] as const;
export type RunCodeOutcome = (typeof RUN_CODE_OUTCOMES)[number];

export const codeModeRuns = counter("code_mode.run", "run_code calls by how they ended.", {
  provider: PROVIDER_KINDS,
  runtimeMode: RUNTIME_MODES,
  outcome: RUN_CODE_OUTCOMES,
  errorCode: ERROR_CODES,
  reason: ERROR_REASONS,
});

export const codeModeRunDuration = distribution(
  "code_mode.run.duration",
  "millisecond",
  "Wall time of a run_code call, from arrival to its reply or detach.",
  { provider: PROVIDER_KINDS, outcome: RUN_CODE_OUTCOMES },
);

export const codeModeRunOps = distribution("code_mode.run.ops", "none", "Calls one script made.", {
  provider: PROVIDER_KINDS,
});

export const codeModeOps = counter("code_mode.op", "Calls scripts made, by namespace.", {
  namespace: OP_NAMESPACE,
  outcome: ["ok", "failed"],
});

export const codeModeResultBytes = distribution(
  "code_mode.run.result_bytes",
  "byte",
  "Text a run_code reply returned to the model.",
  { provider: PROVIDER_KINDS, spilled: "boolean" },
);

export const codeModeRetries = counter(
  "code_mode.retry",
  "run_code calls that followed a failed run_code in the same turn.",
  { provider: PROVIDER_KINDS, previous: RUN_CODE_OUTCOMES },
);

const JSON_DIAGNOSIS_KINDS = [
  "truncated",
  "truncated_marker",
  "html",
  "fence",
  "already_parsed",
  "jsonl",
  "comment",
  "trailing_comma",
  "spill_header",
  "python_literal",
  "single_quote",
  "plain_text",
  "undefined_input",
  "empty",
  "other",
] as const;
export type JsonDiagnosisKind = (typeof JSON_DIAGNOSIS_KINDS)[number];
const JSON_DIAGNOSIS_SET: ReadonlySet<string> = new Set(JSON_DIAGNOSIS_KINDS);
export const isJsonDiagnosisKind = (value: unknown): value is JsonDiagnosisKind =>
  typeof value === "string" && JSON_DIAGNOSIS_SET.has(value);

export const codeModeJsonParseErrors = counter(
  "code_mode.json_parse_error",
  "run_code script failures diagnosed by the catch-path JSON error locator.",
  { provider: PROVIDER_KINDS, diagnosis: JSON_DIAGNOSIS_KINDS },
);

const MCP_RESULT_SHAPES = [
  "structured",
  "json",
  "text",
  "resource_text",
  "images",
  "empty",
] as const;

export const codeModeMcpResultShapes = counter(
  "code_mode.mcp_result_shape",
  "Shapes returned by upstream MCP tool calls after Onicode unwrapping.",
  { shape: MCP_RESULT_SHAPES },
);

const MCP_LINK_FOLLOW_OUTCOMES = [
  "adopted",
  "prefix_mismatch",
  "empty_resource",
  "binary_resource",
  "read_failed",
  "timeout",
  "too_large",
  "skipped",
] as const;
export type McpLinkFollowOutcome = (typeof MCP_LINK_FOLLOW_OUTCOMES)[number];

export const codeModeMcpLinkFollow = counter(
  "code_mode.mcp_link_follow",
  "Outcomes of auto-following a truncated MCP tool preview's resource_link.",
  { outcome: MCP_LINK_FOLLOW_OUTCOMES },
);

const MCP_DROPPED_BLOCK_KINDS = ["image", "link", "resource", "audio"] as const;
export type McpDroppedBlockKind = (typeof MCP_DROPPED_BLOCK_KINDS)[number];

export const codeModeMcpDroppedBlocks = counter(
  "code_mode.mcp_dropped_blocks",
  "Non-value MCP content blocks omitted from unwrapped tool results (accessible via .$raw).",
  { kind: MCP_DROPPED_BLOCK_KINDS },
);

export const codeModeMcpRawCall = counter(
  "code_mode.mcp_raw_call",
  "Upstream MCP tool calls invoked through .$raw(args).",
  {},
);

export const codeModeItemStatus = counter(
  "code_mode.item_status",
  "Terminal status recorded on run_code tool-call items by provider.",
  {
    provider: PROVIDER_KINDS,
    status: ["completed", "failed", "interrupted"],
  },
);

export const codeModeRunnerSpawn = distribution(
  "code_mode.runner.spawn",
  "millisecond",
  "Time from spawning a script's Bun process to its first message.",
  {},
);

export const codeModeRunnerExit = counter(
  "code_mode.runner.exit",
  "Script processes by how they exited.",
  { kind: ["done", "exit0", "exit_nonzero", "signal", "killed"] },
);

export const codeModeRunnerInstall = counter(
  "code_mode.runner.install",
  "Installs of the Bun runtime scripts run in, and uses of a bun on PATH when the install fails or the platform has none.",
  { outcome: ["ok", "failed", "unsupported", "path_fallback"] },
);

export const codeModeRunnerInstallMs = distribution(
  "code_mode.runner.install_ms",
  "millisecond",
  "Time a successful Bun runtime install took.",
  {},
);

const APPROVAL_KINDS = ["script"] as const;
const APPROVAL_OUTCOMES = [
  "asked",
  "approved",
  "approved_session",
  "declined",
  "expired",
  "cancelled",
] as const;

export const codeModeApprovals = counter(
  "code_mode.approval",
  "Approval cards for scripts: asked, then how each was answered.",
  { provider: PROVIDER_KINDS, kind: APPROVAL_KINDS, outcome: APPROVAL_OUTCOMES },
);

export const codeModeApprovalWait = distribution(
  "code_mode.approval.wait",
  "millisecond",
  "Time from showing a script approval card to its answer.",
  { provider: PROVIDER_KINDS, kind: APPROVAL_KINDS, outcome: APPROVAL_OUTCOMES },
);

export const codeModeSummarySource = counter(
  "code_mode.summary.source",
  "How run_code script status summaries were derived (explicit title, AST, leading comment, or none).",
  {
    provider: PROVIDER_KINDS,
    source: ["title", "ast", "comment", "none"],
  },
);

export const mcpUpstreamCalls = counter(
  "mcp_upstream.call",
  "Scripts' calls to the user's MCP servers.",
  {
    transport: TRANSPORT_KINDS,
    outcome: ["ok", "tool_error", "input_required", "needs_sign_in", "timeout", "failed"],
  },
);

export const mcpUpstreamCallDuration = distribution(
  "mcp_upstream.call.duration",
  "millisecond",
  "Latency of a script's call to an MCP server.",
  {
    transport: TRANSPORT_KINDS,
    outcome: ["ok", "tool_error", "input_required", "needs_sign_in", "timeout", "failed"],
  },
);

export const mcpUpstreamConnections = counter(
  "mcp_upstream.connect",
  "Connections to the user's MCP servers.",
  { transport: TRANSPORT_KINDS, outcome: ["ok", "needs_sign_in", "failed"], errorTag: ERROR_TAG },
);

export const mcpSignIns = counter("mcp_upstream.sign_in", "MCP server OAuth sign-ins by stage.", {
  stage: ["required", "started", "completed", "failed"],
  errorTag: ERROR_TAG,
});

export const instructionsDeliveries = counter(
  "instructions.delivery",
  "Turns that carried the user's instructions, or why not.",
  {
    provider: PROVIDER_KINDS,
    outcome: ["sent", "unchanged", "none", "failed"],
    oversize: "boolean",
  },
);

export const instructionsProposals = counter(
  "instructions.proposal",
  "Agents' proposals to change the user's instructions.",
  { outcome: ["asked", "approved", "declined", "expired", "conflict", "failed"] },
);

export const skillActions = counter("skills.action", "Skill store operations.", {
  action: ["list", "read", "install", "update", "remove", "import", "enable", "disable"],
  outcome: ["ok", "failed"],
  /** On `list`: an agent's tool call, or a client (Settings → Skills, the composer menu). */
  actor: ["agent", "user"],
  sourceKind: SOURCE_KINDS,
  errorTag: ERROR_TAG,
  reason: SkillsErrorReason.literals,
});

export const skillsMissingDelivered = counter(
  "skills.missing_delivered",
  "Delivered skills not reported in a provider's first available-commands list.",
  { provider: PROVIDER_KINDS },
);

export const skillsCopyFailed = counter(
  "skills.copy_failed",
  "Individual skills skipped because copying into a provider delivery view failed.",
  { provider: PROVIDER_KINDS },
);

export const memoryActions = counter(
  "memory.action",
  "Memory operations by agents and users. An import counts the notes it copied.",
  {
    action: [
      "save",
      "edit",
      "delete",
      "recall",
      "search",
      "undo",
      "restore",
      "purge",
      "confirm",
      "promote",
      "tidy",
      "import",
    ],
    outcome: ["ok", "hit", "empty", "failed"],
    actor: ["agent", "user"],
    scope: ["project", "global"],
    errorCode: MemoryErrorCode.literals,
    source: ["claude", "codex"],
  },
);

export const memoryIndexBytes = distribution(
  "memory.index.bytes",
  "byte",
  "UTF-8 bytes of each part of the turn memory index.",
  {
    part: ["header", "preferences", "facts", "tail"],
  },
);

export const memoryRecallHit = counter(
  "memory.recall.hit",
  "Past-thread hits returned by memory recall, by thread kind.",
  {
    kind: ["main", "archived", "auxiliary"],
  },
);

export const memoryTidySuggestion = counter(
  "memory.tidy_suggestion",
  "Memory consolidation nudge impressions and user responses.",
  {
    action: ["shown", "accepted", "dismissed"],
  },
);

export const pluginActions = counter(
  "plugins.action",
  "Plugin operations by outcome. A review discarded or left to expire is `declined`/`expired`.",
  {
    action: [
      "inspect",
      "install",
      "check_update",
      "update",
      "uninstall",
      "import",
      "enable",
      "disable",
      "configure",
    ],
    outcome: ["ok", "failed", "declined", "expired"],
    stage: ["fetch", "manifest", "config", "staging", "write"],
    source: ["local", "git", "native"],
    agent: PluginNativeProvider.literals,
    errorCode: PluginErrorReason.literals,
  },
);

export const nativeMcpImports = counter(
  "mcp_hub.native_import",
  "Servers in the agents' own config files: copied or updated in Onicode, or why not.",
  {
    provider: PROVIDER_KINDS,
    outcome: [
      "imported",
      "already_saved",
      "updated",
      "user_edited",
      "unsupported",
      "no_project",
      "unreadable",
      "failed",
    ],
  },
);

export const repositoryMcpTrust = counter(
  "mcp_hub.repository_trust",
  "A repository's .mcp.json servers: listings that showed some to review, and trust decisions.",
  {
    outcome: ["shown", "approved", "untrusted", "stale", "failed"],
    actor: ["agent", "user"],
  },
);

const CONTEXT_PARTS = [
  "instructions",
  "memory_index",
  "skills_catalog",
  "system_append",
  "tool_list",
] as const;

export const contextBytes = distribution(
  "context.bytes",
  "byte",
  "Text Onicode adds to an agent's context, by part, sampled each time that part is delivered.",
  { provider: PROVIDER_KINDS, part: CONTEXT_PARTS },
);

export const deviceFarmLeases = counter(
  "device_farm.lease",
  "Device Farm lease lifecycle events.",
  {
    action: ["acquire", "renew", "release", "ended", "screenshot"],
    outcome: ["ok", "failed", "expired", "limit_reached", "cancelled"],
    platform: ["ios", "android"],
    physical: "boolean",
  },
);

export const deviceFarmLeaseAcquireMs = distribution(
  "device_farm.lease.acquire_ms",
  "millisecond",
  "Time to acquire and prepare a Device Farm lease.",
  {
    platform: ["ios", "android"],
    physical: "boolean",
    outcome: ["ok", "failed"],
  },
);

export const deviceFarmIdentityChecks = counter(
  "device_farm.identity",
  "Device Farm hub identity checks from Settings.",
  {
    outcome: ["ok", "failed"],
    source: ["entered", "settings", "env", "config", "local", "none"],
  },
);

const PROFILE_SYNC_CLASS_B_NAMESPACES: ReadonlySet<string> = new Set([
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

const PROFILE_SYNC_CLASS_A_NAMESPACES: ReadonlySet<string> = new Set([
  "settings",
  "client",
  "client-pref",
  "client-device",
  "member-digest",
  "provider",
  "provider-pool",
  "model-favorite",
  "model-pref",
  "mcp-switch",
  "source-control",
  "repo-settings",
  "instructions",
  "memory",
  "schedule",
  "theme",
  "theme-default",
  "keybinding",
  "member",
  "profile",
]);

const PROFILE_SYNC_ENTRY_CLASSES = ["a", "b", "c", "opaque"] as const;
export type ProfileSyncEntryClass = (typeof PROFILE_SYNC_ENTRY_CLASSES)[number];

export const profileSyncEntryClass = (ns: string): ProfileSyncEntryClass =>
  ns === "credential"
    ? "c"
    : PROFILE_SYNC_CLASS_B_NAMESPACES.has(ns)
      ? "b"
      : PROFILE_SYNC_CLASS_A_NAMESPACES.has(ns)
        ? "a"
        : "opaque";

const PROFILE_SYNC_APPROVAL_NAMESPACES = [
  "skill",
  "plugin",
  "mcp",
  "workflow",
  "provider_exec",
  "settings_exec",
  "repo_exec",
  "theme_css",
  "device_host",
  "relay",
  "other",
] as const;
export type ProfileSyncApprovalNamespace = (typeof PROFILE_SYNC_APPROVAL_NAMESPACES)[number];

const PROFILE_SYNC_APPROVAL_NAMESPACE_MAP: Readonly<Record<string, ProfileSyncApprovalNamespace>> =
  {
    skill: "skill",
    plugin: "plugin",
    mcp: "mcp",
    workflow: "workflow",
    "provider-exec": "provider_exec",
    "settings-exec": "settings_exec",
    "repo-exec": "repo_exec",
    "theme-css": "theme_css",
    "device-host": "device_host",
    relay: "relay",
  };

export const profileSyncApprovalNamespace = (ns: string): ProfileSyncApprovalNamespace =>
  Object.hasOwn(PROFILE_SYNC_APPROVAL_NAMESPACE_MAP, ns)
    ? (PROFILE_SYNC_APPROVAL_NAMESPACE_MAP[ns] ?? "other")
    : "other";

const PROFILE_SYNC_MASS_DELETE_NAMESPACES = [
  "settings",
  "memory",
  "instructions",
  "skill",
  "plugin",
  "mcp",
  "workflow",
  "schedule",
  "theme",
  "shortcuts",
  "other",
] as const;
export type ProfileSyncMassDeleteNamespace = (typeof PROFILE_SYNC_MASS_DELETE_NAMESPACES)[number];

const PROFILE_SYNC_MASS_DELETE_NAMESPACE_MAP: Readonly<
  Record<string, ProfileSyncMassDeleteNamespace>
> = {
  settings: "settings",
  memory: "memory",
  instructions: "instructions",
  skill: "skill",
  plugin: "plugin",
  mcp: "mcp",
  workflow: "workflow",
  schedule: "schedule",
  theme: "theme",
  keybinding: "shortcuts",
};

export const profileSyncMassDeleteNamespace = (ns: string): ProfileSyncMassDeleteNamespace =>
  Object.hasOwn(PROFILE_SYNC_MASS_DELETE_NAMESPACE_MAP, ns)
    ? (PROFILE_SYNC_MASS_DELETE_NAMESPACE_MAP[ns] ?? "other")
    : "other";

export const profileSyncSessions = counter(
  "profile_sync.session",
  "Profile sync peer and relay transport sessions by outcome.",
  {
    transport: ["direct", "ssh_offer", "blind_pipe", "relay"],
    outcome: ["ok", "rejected", "failed", "policy_denied", "disconnected"],
  },
);

export const profileSyncEntries = counter(
  "profile_sync.entries",
  "Profile sync ledger entries authored, merged, and projected locally.",
  {
    direction: ["published", "merged", "applied"],
    class: PROFILE_SYNC_ENTRY_CLASSES,
  },
);

export const profileSyncBytes = distribution(
  "profile_sync.bytes",
  "byte",
  "Bytes transferred for profile sync deltas, blobs, and encrypted backups.",
  {
    direction: ["sent", "received"],
    kind: ["delta", "blob", "backup"],
  },
);

export const profileSyncReconcileMs = distribution(
  "profile_sync.reconcile_ms",
  "millisecond",
  "Wall time of a profile sync reconciliation cycle.",
  {
    outcome: ["ok", "partial", "failed"],
  },
);

export const profileSyncHeld = counter(
  "profile_sync.held",
  "Profile sync entries held from projection, by reason.",
  {
    reason: ProfileSyncHeldReason.literals,
  },
);

export const profileSyncApprovals = counter(
  "profile_sync.approval",
  "Local Class B profile sync approval decisions.",
  {
    decision: ["approved", "rejected", "auto_accepted", "rolled_back"],
    namespace: PROFILE_SYNC_APPROVAL_NAMESPACES,
  },
);

export const profileSyncRelayOps = counter(
  "profile_sync.relay",
  "BYO encrypted relay operations by backend, action, and outcome.",
  {
    backend: ["folder", "s3"],
    action: ["push", "pull", "rotate", "gc"],
    outcome: ["ok", "failed", "ssrf_blocked"],
  },
);

export const profileSyncMassDeleteBlocked = counter(
  "profile_sync.mass_delete_blocked",
  "Source-side mass-delete circuit breaker trips by namespace.",
  {
    namespace: PROFILE_SYNC_MASS_DELETE_NAMESPACES,
  },
);

export const profileSyncRepoBind = counter(
  "profile_sync.repo_bind",
  "Repository binding policy decisions and lifecycle events.",
  {
    via: ["clone", "worktree", "grandfathered", "confirmed", "manual", "unlinked", "none"],
    outcome: ["bound", "prompted", "skipped", "remote_changed", "unlinked", "undone", "failed"],
    reason: [
      "onicode_clone",
      "reciprocal_worktree",
      "confirmed_create_or_join",
      "oid_proof_passed",
      "existing_unlinked",
      "no_remote",
      "agent_created",
      "missing_git_dir",
      "unsafe_git_config",
      "forged_worktree_gitdir",
      "oid_proof_failed",
      "offline_or_unreachable",
      "upgrade_grandfathered",
      "already_has_binding",
      "created_after_upgrade",
      "no_matching_root_history",
      "remote_changed",
      "clone",
      "worktree",
      "grandfathered",
      "confirmed",
      "manual",
      "unlinked",
      "other",
    ],
  },
);

export const profileSyncBackfill = counter(
  "profile_sync.backfill",
  "Profile sync backfill outcomes by namespace.",
  {
    // Use "shortcuts" (not "keybinding") so Sentry's `key` substring scrubber never replaces it.
    ns: [
      "memory",
      "instructions",
      "settings",
      "repo_settings",
      "repo_exec",
      "skill",
      "plugin",
      "workflow",
      "issue_tracker",
      "theme",
      "shortcuts",
      "schedule",
      "other",
    ],
    // Use "written" (not "authored") so Sentry's `auth` substring scrubber never replaces it with "[Filtered]".
    outcome: ["written", "present", "tombstoned", "held", "failed"],
  },
);

export const profileSyncCoverage = distribution(
  "profile_sync.coverage",
  "none",
  "Sampled profile sync coverage counts by namespace and sync state.",
  {
    ns: ["repos", "notes", "instructions", "settings"],
    state: ["bound", "unbound", "remote_changed", "local", "synced", "held"],
  },
);

export const profileSyncDriftRepaired = counter(
  "profile_sync.drift_repaired",
  "Startup or reconcile anti-entropy repairs by namespace and action.",
  {
    ns: ["settings", "favorites", "model_pref", "provider", "schedule", "other"],
    action: ["published", "tombstoned", "breaker_blocked"],
  },
);

export const profileSyncGrantRefreshGuard = counter(
  "profile_sync.grant_refresh_guard",
  "Single-refresher MCP grant coordination decisions across synced machines.",
  {
    action: ["skipped_non_owner", "takeover", "epoch_rejected", "invalid_grant_deferred"],
  },
);

export const profileSyncConvergenceMs = distribution(
  "profile_sync.convergence_ms",
  "millisecond",
  "Observed end-to-end delivery latency from entry HLC wall time to peer merge.",
  {
    transport: ["direct", "ssh_offer", "blind_pipe", "relay"],
  },
);

export const profileSyncSessionFallback = counter(
  "profile_sync.session_fallback",
  "Persistent session lifecycle fallbacks, tie-break supersessions, stale replacements, and planned reconnects.",
  {
    reason: [
      "peer_legacy",
      "upgrade_rejected",
      "superseded",
      "stale_replaced",
      "planned_reconnect",
    ],
  },
);

export const profileSyncMemberExecTrust = counter(
  "profile_sync.member_exec_trust",
  "Directional receiver-local member execution trust decisions, auto-applies, and boundary blocks.",
  {
    action: [
      "granted",
      "revoked",
      "auto_applied",
      "blocked_boundary",
      "blocked_policy",
      "blocked_alarm",
      "vouch_denied",
      "delegation_clamped",
    ],
    namespace: [
      "settings",
      "provider",
      "mcp",
      "plugin",
      "skill",
      "workflow",
      "theme",
      "issue_tracker",
      "repo",
      "relay",
      "device_host",
      "member",
      "session",
      "other",
    ],
  },
);

export const vaultLegacyReferencesCleared = counter(
  "vault_broker.legacy_references_cleared",
  "Retired legacy vault references sanitized during settings or managed policy load.",
  {
    surface: ["settings", "policy"],
  },
);

export const vaultBrokerLifecycle = counter(
  "vault_broker.lifecycle",
  "Zero-exposure broker supervision and version lifecycle events.",
  {
    mode: ["isolated", "managed", "unavailable"],
    event: ["started", "adopted", "restarted", "crashed", "version_drift", "stopped"],
  },
);

export const vaultBrokerOperations = counter(
  "vault_broker.operation",
  "Zero-exposure broker and local approver RPC outcomes by operation and mode.",
  {
    op: [
      "status",
      "pair_start",
      "pair_submit",
      "pair_confirm",
      "approver_pair",
      "approver_sync",
      "publish_catalog",
      "list_grants",
      "revoke_grant",
      "revoke_all",
      "overnight_pass",
      "shred_pass",
      "admin_action",
      "fetch_sealed",
    ],
    outcome: ["ok", "denied", "unavailable", "failed"],
    mode: ["isolated", "managed", "dev", "unavailable"],
  },
);

export const vaultBrokerApprovals = counter(
  "vault_broker.approval",
  "Zero-exposure lease approval decisions by surface, verdict, and outcome.",
  {
    surface: ["desktop_touch_id", "mobile_biometric", "deferred"],
    verdict: ["approve", "decline"],
    outcome: ["granted", "declined", "cancelled", "failed"],
  },
);

export const vaultBrokerFetchDuration = distribution(
  "vault_broker.fetch.duration",
  "millisecond",
  "Latency of zero-exposure broker sealed HTTP requests.",
  {
    outcome: ["ok", "denied", "unavailable", "failed"],
    scrubbed: "boolean",
  },
);

export const antigravitySteerNow = counter(
  "antigravity.steer_now",
  "Outcomes of Send now actions on waiting Antigravity steers.",
  {
    outcome: [
      "stopped_run_code",
      "cancelled_steps",
      "interrupted_planner",
      "deferred_waiting",
      "deferred_background",
      "already_delivered",
      "unavailable",
    ],
  },
);

const IMAGE_FORMATS = ["png", "jpeg", "webp", "gif", "bmp", "unknown"] as const;
type ImageFormatLabel = (typeof IMAGE_FORMATS)[number];

export const imageFormatLabel = (mimeType: string | null | undefined): ImageFormatLabel => {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpeg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    default:
      return "unknown";
  }
};

export const mediaImageRejections = counter(
  "media.image_validation.rejected",
  "Corrupted or unsupported images rejected before reaching a provider session.",
  {
    stage: ["code_mode", "attachment_stage", "provider_prompt"],
    format: IMAGE_FORMATS,
  },
);

export const providerCorruptedMedia = counter(
  "provider.corrupted_media",
  "Provider corrupted-media failures detected and recovered into a fresh session.",
  {
    provider: PROVIDER_KINDS,
    stage: ["detected", "recovered"],
  },
);

const BROWSER_USE_TARGETS = ["panel", "isolated", "personal"] as const;

export const browserUseWorkerSpawnMs = distribution(
  "browser_use.worker.spawn_ms",
  "millisecond",
  "Time from starting an OBU worker process to Init completing.",
  { target: BROWSER_USE_TARGETS, outcome: ["ok", "failed"] },
);

export const browserUseWorkerExit = counter(
  "browser_use.worker.exit",
  "OBU worker processes by how they ended.",
  {
    target: BROWSER_USE_TARGETS,
    reason: ["released", "idle", "crashed", "init_failed"],
  },
);

export const browserUsePanelCaptures = counter(
  "browser_use.panel.capture",
  "Server-side Browser panel captures executed for OBU workers.",
  { outcome: ["ok", "refused", "failed"] },
);

const RECOVERY_KINDS = ["crash", "network", "hang"] as const;
const RECOVERY_ATTEMPT_BUCKETS = ["1", "2", "3", "4", "5", "5+"] as const;
const RECOVERY_PROGRESS_FLAGS = ["true", "false"] as const;

export const providerCrashContinue = counter(
  "provider.crash_continue",
  "Mid-turn provider failures (crash, network, hang) evaluated for automatic recovery continuation.",
  {
    provider: PROVIDER_KINDS,
    outcome: [
      "scheduled",
      "continued",
      "recovered",
      "exhausted",
      "blocked",
      "capped",
      "stopped",
      "superseded",
    ],
    kind: RECOVERY_KINDS,
    attempt: RECOVERY_ATTEMPT_BUCKETS,
    progress: RECOVERY_PROGRESS_FLAGS,
  },
);

export const providerCrashContinueUptime = distribution(
  "provider.crash_continue.uptime",
  "millisecond",
  "Run duration before a mid-turn provider crash triggered automatic continuation.",
  { provider: PROVIDER_KINDS },
);

export const providerRecoveryDuration = distribution(
  "provider.recovery.duration",
  "millisecond",
  "Elapsed time from a failed turn to automatic recovery completion or terminal end.",
  {
    provider: PROVIDER_KINDS,
    kind: RECOVERY_KINDS,
    outcome: ["recovered", "exhausted", "stopped", "superseded", "blocked"],
  },
);

export const providerIdlePool = counter(
  "provider.idle_pool",
  "Idle provider session releases by cause (TTL, installation update, or host memory pressure).",
  {
    provider: PROVIDER_KINDS,
    event: ["evict_ttl", "evict_update", "evict_pressure_elevated", "evict_pressure_severe"],
  },
);

export const providerPoolActions = counter(
  "provider_pool.action",
  "Multi-account provider pool routing, failover, snap-back, config mutation, and managed pool sync outcomes.",
  {
    action: [
      "route_thread",
      "route_next_turn",
      "route_delegate",
      "route_utility",
      "failover",
      "same_account_resume",
      "snap_back",
      "mutate_pool",
      "sniper_wake",
      "sync_managed_pools",
    ],
    provider: PROVIDER_KINDS,
    outcome: ["ok", "unchanged", "blocked_guard", "exhausted", "failed"],
  },
);

export const usageCacheMigration = counter(
  "usage.cache_migration",
  "Legacy JSON usage cache migrations into usage-cache.sqlite by verification outcome.",
  {
    outcome: ["migrated", "mismatch", "failed", "skipped"],
  },
);

export const usageCacheBytes = distribution(
  "usage.cache_bytes",
  "byte",
  "On-disk and stored blob sizes for usage-cache.sqlite.",
  {
    kind: ["sqlite", "retired_blobs", "agy_blobs"],
  },
);

export const usageRetiredFiles = counter(
  "usage.retired_files",
  "Deleted usage transcript files evaluated for retirement into rollups or blob purge.",
  {
    outcome: ["retired", "purged", "skipped_unmounted", "skipped_ineligible"],
  },
);

const STORAGE_COLD_TABLES = ["turn_items", "nodes"] as const;

export const storageColdBytes = distribution(
  "storage.cold_bytes",
  "byte",
  "Payload sizes moved to cold storage before and after compression.",
  {
    table: STORAGE_COLD_TABLES,
    stage: ["raw", "compressed"],
  },
);

export const storageColdBatches = counter(
  "storage.cold_batches",
  "Cold-storage compaction batches by commit and verification outcome.",
  {
    outcome: ["committed", "changed", "verify_failed"],
  },
);

export const storageColdHydrateMs = distribution(
  "storage.cold_hydrate_ms",
  "millisecond",
  "Latency to hydrate compressed cold-storage rows back into memory.",
  {
    table: STORAGE_COLD_TABLES,
  },
);

export const storageReclaimedBytes = distribution(
  "storage.reclaimed_bytes",
  "byte",
  "Database bytes reclaimed by scheduled maintenance or cold-storage backfill.",
  {
    trigger: ["scheduled", "backfill"],
  },
);

export const storageReclaimBlocked = counter(
  "storage.reclaim_blocked",
  "Database reclaim passes blocked because auto_vacuum is disabled and requires offline compaction.",
  {
    reason: ["auto_vacuum_none"],
    trigger: ["scheduled", "backfill"],
  },
);

export const storageAgyGcFamilies = counter(
  "storage.agy_gc_families",
  "Antigravity session families evaluated by retention garbage collection.",
  {
    outcome: ["evicted", "skipped", "error", "dry_run"],
    reason: [
      "eligible",
      "live",
      "recent",
      "pinned",
      "pending",
      "usage_unsaved",
      "unknown",
      "size_budget",
      "none",
    ],
  },
);

export const storageAgyGcBytes = counter(
  "storage.agy_gc_bytes",
  "Antigravity session bytes evicted or preserved as user-authored brain files.",
  {
    kind: ["db", "brain_system", "tmp", "kept_user"],
  },
  "byte",
);

export const storageCleanupBytes = counter(
  "storage.cleanup_bytes",
  "Disk bytes freed by scheduled, manual, or cap-triggered storage cleanup.",
  {
    category: [
      "logs",
      "browser_artifacts",
      "code_mode_spills",
      "code_mode_media",
      "code_mode_state",
      "code_mode_journal",
      "provider_sessions",
      "worktrees",
    ],
    trigger: ["scheduled", "manual", "cap"],
  },
  "byte",
);

export const versionSyncChecks = counter(
  "version_sync.check",
  "Client and peer version-sync handshake checks by surface, outcome, and mismatch reason.",
  {
    surface: [
      "ws",
      "ws_update",
      "http",
      "pairing",
      "session",
      "peer_in",
      "peer_out",
      "profile_sync",
    ],
    outcome: ["ok", "rejected", "dev_bypass", "update_only"],
    reason: [
      "none",
      "client_version_required",
      "client_below_min_version",
      "client_outdated",
      "server_outdated",
      "peer_version_required",
      "peer_below_min_version",
      "local_below_min_version",
      "peer_outdated",
      "local_outdated",
    ],
    side: ["none", "client", "server", "peer", "local", "both"],
  },
);

export const versionSyncMinSource = counter(
  "version_sync.min_source",
  "Minimum client version updates observed by policy source.",
  {
    source: ["cli", "policy", "desktop_feed", "remote_feed"],
    outcome: ["ok", "failed"],
  },
);

export type AnyFeatureMetric = FeatureMetric<Readonly<Record<string, Domain>>>;

export const FEATURE_METRICS: ReadonlyArray<AnyFeatureMetric> = [
  codeModeRuns,
  codeModeRunDuration,
  codeModeRunOps,
  codeModeOps,
  codeModeResultBytes,
  codeModeRetries,
  codeModeJsonParseErrors,
  codeModeMcpResultShapes,
  codeModeMcpLinkFollow,
  codeModeMcpDroppedBlocks,
  codeModeMcpRawCall,
  codeModeItemStatus,
  codeModeApprovals,
  codeModeApprovalWait,
  codeModeRunnerSpawn,
  codeModeRunnerExit,
  codeModeRunnerInstall,
  codeModeRunnerInstallMs,
  codeModeSummarySource,
  mcpUpstreamCalls,
  mcpUpstreamCallDuration,
  mcpUpstreamConnections,
  mcpSignIns,
  instructionsDeliveries,
  instructionsProposals,
  skillActions,
  skillsMissingDelivered,
  skillsCopyFailed,
  memoryActions,
  memoryIndexBytes,
  memoryRecallHit,
  memoryTidySuggestion,
  pluginActions,
  nativeMcpImports,
  repositoryMcpTrust,
  contextBytes,
  deviceFarmLeases,
  deviceFarmLeaseAcquireMs,
  deviceFarmIdentityChecks,
  profileSyncSessions,
  profileSyncEntries,
  profileSyncBytes,
  profileSyncReconcileMs,
  profileSyncHeld,
  profileSyncApprovals,
  profileSyncRelayOps,
  profileSyncMassDeleteBlocked,
  profileSyncRepoBind,
  profileSyncBackfill,
  profileSyncCoverage,
  profileSyncDriftRepaired,
  profileSyncGrantRefreshGuard,
  profileSyncConvergenceMs,
  profileSyncSessionFallback,
  profileSyncMemberExecTrust,
  vaultLegacyReferencesCleared,
  vaultBrokerLifecycle,
  vaultBrokerOperations,
  vaultBrokerApprovals,
  vaultBrokerFetchDuration,
  antigravitySteerNow,
  mediaImageRejections,
  providerCorruptedMedia,
  providerCrashContinue,
  providerCrashContinueUptime,
  providerRecoveryDuration,
  providerIdlePool,
  providerPoolActions,
  browserUseWorkerSpawnMs,
  browserUseWorkerExit,
  browserUsePanelCaptures,
  usageCacheMigration,
  usageCacheBytes,
  usageRetiredFiles,
  storageColdBytes,
  storageColdBatches,
  storageColdHydrateMs,
  storageReclaimedBytes,
  storageReclaimBlocked,
  storageAgyGcFamilies,
  storageAgyGcBytes,
  storageCleanupBytes,
  versionSyncChecks,
  versionSyncMinSource,
];

const byName = new Map(FEATURE_METRICS.map((metric) => [metric.name, metric]));

const allowed = (domain: Domain, value: unknown): boolean => {
  if (domain === "boolean") {
    return typeof value === "boolean" || value === "true" || value === "false";
  }
  if (typeof value !== "string") return false;
  return domain instanceof RegExp ? domain.test(value) : domain.includes(value);
};

/**
 * The attributes the metric allows, values checked against their domains; the rest dropped.
 * Booleans normalize to `"true"` / `"false"` because Sentry tracemetrics drops boolean attributes.
 */
const allowedAttributes = (
  metric: FeatureMetric<Readonly<Record<string, Domain>>>,
  attributes: Readonly<Record<string, unknown>>,
): Record<string, string> => {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes)) {
    const domain = Object.hasOwn(metric.attributes, key) ? metric.attributes[key] : undefined;
    if (domain !== undefined && allowed(domain, value)) {
      kept[key] = domain === "boolean" ? String(value) : (value as string);
    }
  }
  return kept;
};

export interface SentryMetricsApi {
  readonly count: (
    name: string,
    value: number,
    options: {
      readonly unit?: FeatureMetricUnit;
      readonly attributes: Record<string, string>;
    },
  ) => void;
  readonly distribution: (
    name: string,
    value: number,
    options: {
      readonly unit: FeatureMetricUnit;
      readonly attributes: Record<string, string>;
    },
  ) => void;
  /** Runs `record` inside the Sentry span bridged from that Effect span, if any. */
  readonly inSpan?: (effectSpanId: string, record: () => void) => void;
}

/** Where feature metrics go besides the Effect registry. Set only while Sentry runs. */
export const FeatureMetricSink = Context.Reference<SentryMetricsApi | undefined>(
  "onicode/observability/FeatureMetricSink",
  { defaultValue: () => undefined },
);

/** Attributes the Sentry SDK adds itself: release, environment and SDK. */
const SDK_ATTRIBUTE = /^sentry\./u;

interface SentryMetricLike {
  name: string;
  attributes?: Record<string, unknown> | undefined;
}

/**
 * `beforeSendMetric`: sends only catalogued metrics, with only their allowed attributes and
 * the SDK's own. A metric nobody catalogued is dropped rather than sent with unknown labels.
 */
export const sentryMetricBeforeSend = <M extends SentryMetricLike>(metric: M): M | null => {
  const definition = byName.get(metric.name);
  if (definition === undefined) return null;
  const attributes = metric.attributes ?? {};
  const sdk = Object.fromEntries(
    Object.entries(attributes).filter(
      ([key, value]) => SDK_ATTRIBUTE.test(key) && typeof value === "string",
    ),
  );
  return { ...metric, attributes: { ...sdk, ...allowedAttributes(definition, attributes) } };
};

const metricSlug = (name: string) => `oni_feature_${name.replaceAll(".", "_")}`;

const BOUNDARIES: Record<FeatureMetricUnit, ReadonlyArray<number>> = {
  none: Metric.exponentialBoundaries({ start: 1, factor: 2, count: 12 }),
  millisecond: Metric.exponentialBoundaries({ start: 10, factor: 2.5, count: 14 }),
  byte: Metric.exponentialBoundaries({ start: 256, factor: 2, count: 16 }),
};

const effectMetrics = new Map<string, Metric.Metric<number, unknown>>(
  FEATURE_METRICS.map((metric) => [
    metric.name,
    metric.kind === "counter"
      ? Metric.counter(`${metricSlug(metric.name)}_total`, {
          description: metric.description,
          incremental: true,
          ...(metric.unit === "none" ? {} : { attributes: { unit: metric.unit } }),
        })
      : Metric.histogram(metricSlug(metric.name), {
          description: metric.description,
          boundaries: BOUNDARIES[metric.unit],
          ...(metric.unit === "none" ? {} : { attributes: { unit: metric.unit } }),
        }),
  ]),
);

const recordMetric = Effect.fnUntraced(function* (
  metric: FeatureMetric<Readonly<Record<string, Domain>>>,
  value: number,
  attributes: Readonly<Record<string, unknown>>,
) {
  const kept = allowedAttributes(metric, attributes);
  const effectMetric = effectMetrics.get(metric.name);
  if (effectMetric !== undefined) {
    yield* Metric.update(Metric.withAttributes(effectMetric, kept), value);
  }
  const sink = yield* FeatureMetricSink;
  if (sink === undefined) return;
  // Sentry spans are never active on their own (fibers share the event loop), so bind the caller's.
  const parent = yield* Effect.option(Effect.currentParentSpan);
  const record = () =>
    metric.kind === "counter"
      ? sink.count(metric.name, value, {
          ...(metric.unit === "none" ? {} : { unit: metric.unit }),
          attributes: kept,
        })
      : sink.distribution(metric.name, value, { unit: metric.unit, attributes: kept });
  // A metric must never fail the feature that records it.
  yield* Effect.sync(() =>
    parent._tag === "Some" && sink.inSpan !== undefined
      ? sink.inSpan(parent.value.spanId, record)
      : record(),
  ).pipe(Effect.catchDefect(() => Effect.void));
});

/** Adds `value` (default 1) to a counter. */
export const count = <const A extends Readonly<Record<string, Domain>>>(
  metric: FeatureMetric<A, "counter">,
  attributes: FeatureAttributes<A>,
  value = 1,
): Effect.Effect<void> => recordMetric(metric, value, attributes);

/** Records one sample of a distribution. Negative and non-finite values are dropped. */
export const sample = <const A extends Readonly<Record<string, Domain>>>(
  metric: FeatureMetric<A, "distribution">,
  value: number,
  attributes: FeatureAttributes<A>,
): Effect.Effect<void> =>
  Number.isFinite(value) && value >= 0 ? recordMetric(metric, value, attributes) : Effect.void;

const encoder = new TextEncoder();
export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;

/** The `_tag` of a typed failure, for metric attributes and stable log messages. */
export const errorTagOf = (error: unknown): string =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string" &&
  ERROR_TAG.test(error._tag)
    ? error._tag
    : error instanceof Error && ERROR_TAG.test(error.name)
      ? error.name
      : "Unknown";

/** `errorTagOf` for the first failure or defect in a cause; `Interrupted` when only interrupts. */
export const causeTagOf = (cause: Cause.Cause<unknown>): string => {
  for (const reason of cause.reasons) {
    if (reason._tag === "Fail") return errorTagOf(reason.error);
    if (reason._tag === "Die") return errorTagOf(reason.defect);
  }
  return "Interrupted";
};
