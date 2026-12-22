import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as DateTime from "effect/DateTime";
import {
  isProviderAvailable,
  isUnconfiguredDefaultInstanceEnabled,
  ProviderDriverKind,
  ProviderPoolId,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderPoolConfig,
  type ProviderPoolDecisionReason,
  type ProviderPoolHealthMarkSummary,
  type ProviderPoolMemberConfig,
  type ProviderPoolMemberRole,
  type ProviderPoolMemberTier,
  type ProviderPoolMutationInput,
  type ProviderPoolRoutingMode,
  type ProviderPoolRoutingWorkload,
  type ProviderPoolSnapBackMode,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type ThreadAccountRouting,
  TrimmedNonEmptyString,
} from "@onicode/contracts";

import { exhaustedUsageWindow, isUsageWindowExhaustedPercent } from "./usageLimits.ts";

export const IMPLICIT_CLAUDE_MANAGED_POOL_ID = ProviderPoolId.make("claude-managed");
export const IMPLICIT_CLAUDE_PERSONAL_POOL_ID = ProviderPoolId.make("claude-accounts");
export const IMPLICIT_ANTIGRAVITY_POOL_ID = ProviderPoolId.make("antigravity-accounts");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const SEVEN_DAYS_MS = 7 * DAY_MS;

export const FALLBACK_STALE_USAGE_MS = 15 * MINUTE_MS;
const DEFAULT_SOFT_RESERVE_PERCENT = 85;
const SHORTLIST_SCORE_EPSILON = 0.25;
const UNPROBED_COST_PENALTY = 1.0;
export const WEEKLY_EXPIRING_HORIZON_MS = 48 * HOUR_MS;
const WEEKLY_EXPIRING_MIN_REMAINING_PCT = 10;
const OVERAGE_SAFE_CAP_PERCENT = 97;
export const OVERAGE_MAX_READING_AGE_MS = 2 * MINUTE_MS;
export const DEFAULT_ANTIGRAVITY_CACHE_IDLE_MS = 5 * MINUTE_MS;

const CLAUDE_SUBSCRIPTION_TYPE_PATTERN = /^(?:pro|max|team|enterprise|claude|oauth|subscription)/iu;
const ANTIGRAVITY_SUBSCRIPTION_AUTH_TYPES = new Set(["oauth-personal", "oauth-business"]);
const GENERIC_SUBSCRIPTION_AUTH_TYPES = new Set([
  "chatgpt",
  "oauth",
  "oauth-personal",
  "oauth-business",
  "subscription",
  "pro",
  "max",
  "team",
  "enterprise",
]);

export interface ProviderHeadroomSnapshot {
  /** Remaining percentage (0..100) for the binding window, or null when usage is unknown. */
  readonly headroomPercent: number | null;
  /** Highest relevant utilization percentage (0..100), or null when usage is unknown. */
  readonly usedPercent: number | null;
  readonly exhausted: boolean;
  readonly resetsAt: string | null;
  /** Latest future reset among currently exhausted windows (when this account actually unblocks). */
  readonly unblocksAt: string | null;
  readonly stale: boolean;
  /** Window-level detail for exact dynamic barrier & perishability evaluation. */
  readonly checkedAtMs?: number | null | undefined;
  readonly sessionUsedPercent?: number | null | undefined;
  readonly sessionResetsAtMs?: number | null | undefined;
  readonly weeklyUsedPercent?: number | null | undefined;
  readonly weeklyResetsAtMs?: number | null | undefined;
  readonly weeklyWindowDurationMs?: number | undefined;
}

export interface PoolHealthMemberView {
  readonly state: "open" | "unproven" | "closed";
  readonly kind?: ProviderPoolHealthMarkSummary["kind"] | undefined;
  readonly untilMs?: number | null | undefined;
  readonly epoch: number;
  readonly canaryInFlight?: boolean | undefined;
  readonly effectiveMaxConcurrentRuns?: number | undefined;
  readonly authBroken?: boolean | undefined;
  readonly circuitOpen?: boolean | undefined;
  readonly quotaClosed?: boolean | undefined;
  readonly unavailableModels?: ReadonlySet<string> | undefined;
}

export interface ResolvedProviderPoolMember {
  readonly instanceId: ProviderInstanceId;
  readonly role: ProviderPoolMemberRole;
  readonly tier: ProviderPoolMemberTier;
  readonly maxConcurrentRuns?: number | undefined;
  readonly provider: ServerProvider;
  readonly identityKey: string;
  readonly identityHash: string;
  /** @deprecated Never set: members match by `instanceId` only. */
  readonly identityMismatch?: boolean | undefined;
}

export interface ResolvedProviderPool {
  readonly poolId: ProviderPoolId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly mode: ProviderPoolRoutingMode;
  readonly autoFailover: boolean;
  readonly softReservePercent: number;
  readonly preferSameEgressZone: boolean;
  readonly allowCrossZoneSpillover: boolean;
  readonly snapBackMode: ProviderPoolSnapBackMode;
  readonly isImplicit: boolean;
  readonly members: ReadonlyArray<ResolvedProviderPoolMember>;
}

export type PoolSelectionPurpose =
  | "new_thread"
  | "next_turn"
  | "delegate"
  | "failover"
  | "recovery"
  | "utility";

export interface RankedPoolCandidate {
  readonly member: ResolvedProviderPoolMember;
  readonly headroom: ProviderHeadroomSnapshot;
  readonly activeRuns: number;
  readonly sameZone: boolean;
  readonly aboveSoftReserve: boolean;
  /** Effective ranking class: 0 = burn_first, 1 = balanced below barrier, 2 = reserve below barrier, 3 = balanced salvage, 4 = reserve salvage. */
  readonly tierClass: number;
  readonly isCanary: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly score: number;
}

/**
 * Deterministic non-PII 16-hex SHA-256 fingerprint of `providerAccountIdentityKey`, for grouping
 * instances signed in to the same account. Never used to match stored pool members.
 */
export function computeProviderIdentityHash(identityKey: string): string {
  return bytesToHex(sha256(utf8ToBytes(`onicode-pool-identity-v1:${identityKey}`))).slice(0, 16);
}

/** Stable 32-bit FNV-1a hash for deterministic shortlist tie-breaking. */
export function stableTieBreakHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function legacyRoleForTier(tier: ProviderPoolMemberTier): ProviderPoolMemberRole {
  switch (tier) {
    case "burn_first":
    case "balanced":
      return "primary";
    case "reserve":
      return "spillover";
    case "paused":
      return "manual_only";
  }
}

function resolveMemberTier(
  member: Pick<ProviderPoolMemberConfig, "role" | "tier">,
  options?: { readonly isManagedClaude?: boolean | undefined },
): ProviderPoolMemberTier {
  const raw: ProviderPoolMemberTier =
    member.tier ??
    (member.role === "manual_only"
      ? "paused"
      : member.role === "spillover"
        ? "reserve"
        : "balanced");
  // SCC owns intra-pool placement for Managed Claude; never allow burn_first on managed pools.
  if (options?.isManagedClaude === true && raw === "burn_first") {
    return "balanced";
  }
  return raw;
}

export function poolMeterScopeForModel(
  driver: ProviderDriverKind,
  provider: ServerProvider | undefined,
  model?: string,
): string {
  if (driver === "antigravity") {
    if (model === undefined || model.trim().length === 0) return "gemini";
    const slug = provider?.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
    const family = slug.match(/^(gemini|claude|gpt)-/u)?.[1];
    return family === "claude" || family === "gpt" ? "3p" : "gemini";
  }
  if (driver === "claudeAgent") {
    const normalized = model?.toLowerCase() ?? "";
    if (normalized.includes("opus")) return "claude:opus";
    if (normalized.includes("fable")) return "claude:fable";
    if (normalized.includes("sonnet")) return "claude:sonnet";
    return "claude";
  }
  return driver;
}

function hasSubscriptionEvidence(provider: ServerProvider): boolean {
  return (
    provider.managedPool !== undefined ||
    Boolean(provider.auth.email?.trim()) ||
    (provider.usageLimits !== undefined &&
      provider.usageLimits.unavailable === undefined &&
      provider.usageLimits.windows.length > 0)
  );
}

/**
 * Positive subscription allowlist: only verified subscription/OAuth accounts or Managed Claude
 * pools may enter automatic pools so users are never silently routed into pay-per-token billing.
 */
export function isProviderEligibleForAutoPool(provider: ServerProvider): boolean {
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.auth.status !== "authenticated"
  ) {
    return false;
  }
  const authType = provider.auth.type?.trim();
  const hasCustomEndpoint = Boolean(provider.auth.endpoint) || Boolean(provider.auth.endpointUrl);

  if (provider.driver === "claudeAgent") {
    // Managed Claude routes through its local SCC launcher proxy (which sets localhost endpoint / customEndpoint).
    if (provider.managedPool !== undefined) {
      return authType !== "apiKey" && authType !== "bedrock";
    }
    if (hasCustomEndpoint) {
      return false;
    }
    if (!authType) {
      return hasSubscriptionEvidence(provider);
    }
    if (
      authType === "apiKey" ||
      authType === "bedrock" ||
      authType === "vertex" ||
      authType === "foundry" ||
      authType === "customEndpoint"
    ) {
      return false;
    }
    return CLAUDE_SUBSCRIPTION_TYPE_PATTERN.test(authType);
  }

  if (provider.driver === "antigravity") {
    if (hasCustomEndpoint) return false;
    if (!authType) {
      return hasSubscriptionEvidence(provider);
    }
    return ANTIGRAVITY_SUBSCRIPTION_AUTH_TYPES.has(authType);
  }

  if (provider.driver === "codex") {
    if (hasCustomEndpoint) return false;
    return authType === "chatgpt";
  }

  if (hasCustomEndpoint || !authType) {
    return false;
  }
  return GENERIC_SUBSCRIPTION_AUTH_TYPES.has(authType.toLowerCase());
}

/**
 * Whether burning straight to 100% is financially safe (no pay-per-token overage billing past 100%).
 * Claude accounts with extra-usage enabled (or unknown) cap at 97% with a fresh reading.
 */
export function providerAllowsFullBurn(provider: ServerProvider): boolean {
  if (provider.driver !== "claudeAgent") {
    return true;
  }
  const limits = provider.usageLimits;
  if (limits?.zeroSpendCap === true) return true;
  if (limits?.overageState === "off" || limits?.overageState === "zero_cap") return true;
  return false;
}

/**
 * Stable capacity identity so two instances logged into the same underlying Google account are
 * deduplicated as a single capacity slot, while distinct Managed Claude pools (`main`, `team`, `au`)
 * stay separate.
 */
export function providerAccountIdentityKey(provider: ServerProvider): string {
  if (provider.managedPool !== undefined) {
    const server = provider.managedPool.serverUrl?.trim().toLowerCase() || "local";
    const pool = provider.managedPool.pool.trim().toLowerCase();
    return `managed:${provider.driver}:${server}:${pool}`;
  }
  const email = provider.auth.email?.trim().toLowerCase();
  if (email) {
    return `account:${provider.driver}:${email}`;
  }
  const fp = provider.usageLimits?.credentialFingerprint?.trim();
  if (fp) {
    return `fp:${provider.driver}:${fp}`;
  }
  return `instance:${provider.instanceId}`;
}

export function hasResolvedAccountIdentity(provider: ServerProvider): boolean {
  return (
    provider.managedPool !== undefined ||
    Boolean(provider.auth.email?.trim()) ||
    Boolean(provider.usageLimits?.credentialFingerprint?.trim())
  );
}

function effectiveWindowUsedPercent(window: ServerProviderUsageWindow, nowMs: number): number {
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (Number.isFinite(resetMs) && resetMs <= nowMs) return 0;
  return window.usedPercent;
}

function relevantWindowsForModel(
  provider: ServerProvider,
  model: string | undefined,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows = provider.usageLimits?.windows ?? [];
  if (windows.length === 0) return [];
  const claudePlanWindowsExist =
    provider.driver === "claudeAgent" &&
    windows.some(
      (window) =>
        window.id === "five_hour" ||
        window.id === "seven_day" ||
        window.id.startsWith("seven_day_") ||
        window.kind === "session" ||
        window.kind === "weekly",
    );
  const codexPlanWindowsExist =
    provider.driver === "codex" &&
    windows.some((window) => window.id === "primary" || window.id === "secondary");
  const filteredPlan = claudePlanWindowsExist
    ? windows.filter((window) => window.id !== "monthly_spend")
    : codexPlanWindowsExist
      ? windows.filter((window) => window.id !== "individual")
      : windows;
  if (model === undefined) return filteredPlan;
  const scoped = filteredPlan.filter(
    (window) =>
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  if (provider.driver === "antigravity") {
    const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
    const family = slug.match(/^(gemini|claude|gpt)-/u)?.[1];
    if (family !== undefined) {
      return scoped.filter((window) => {
        const pool = window.id.match(/^(gemini|3p)-/u)?.[1];
        return pool === undefined || (pool === "gemini") === (family === "gemini");
      });
    }
  }
  if (provider.driver === "opencode") {
    return scoped.filter(
      (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
    );
  }
  if (provider.driver === "cursor") {
    const api = scoped.find((window) => window.id === "apiPercentUsed");
    const auto = scoped.find((window) => window.id === "autoPercentUsed");
    if (/^(auto|default|grok|composer)/u.test(model)) {
      if (auto && api) {
        return effectiveWindowUsedPercent(auto, nowMs) <= effectiveWindowUsedPercent(api, nowMs)
          ? [auto]
          : [api];
      }
      if (api) return [api];
      // Cursor auto-family models fall back to `api` when `auto` is spent, so an exhausted `auto`
      // window alone without an `api` reading cannot mark the account exhausted.
      if (auto && !isUsageWindowExhaustedPercent(effectiveWindowUsedPercent(auto, nowMs))) {
        return [auto];
      }
      return [];
    }
    return api ? [api] : [];
  }
  return scoped;
}

function windowDurationMs(window: ServerProviderUsageWindow): number {
  if (window.windowDurationMins !== undefined && window.windowDurationMins > 0) {
    return window.windowDurationMins * MINUTE_MS;
  }
  if (window.kind === "weekly") return SEVEN_DAYS_MS;
  if (window.kind === "session") return FIVE_HOURS_MS;
  if (window.kind === "monthly") return 30 * DAY_MS;
  return FIVE_HOURS_MS;
}

/**
 * Window-proportional staleness inflation (from SCC `windows.rs`):
 * staleness threshold is `windowDuration / 15` (20m for 5h, 11.2h for 7d), inflating used%
 * upward only up to 2x. Eliminates Managed Claude 15m stale flapping.
 */
function stalenessAdjustedUsedPercent(
  usedPercent: number,
  ageMs: number,
  durationMs: number,
): { readonly effectiveUsed: number; readonly windowStale: boolean } {
  const freshThresholdMs = Math.max(FALLBACK_STALE_USAGE_MS, durationMs / 15);
  if (ageMs <= freshThresholdMs) {
    return { effectiveUsed: usedPercent, windowStale: false };
  }
  const stalenessPeriods = (ageMs - freshThresholdMs) / freshThresholdMs;
  const multiplier = Math.min(2, 1 + 0.15 * stalenessPeriods);
  return {
    effectiveUsed: Math.min(100, usedPercent * multiplier),
    windowStale: true,
  };
}

/**
 * Computes model-aware remaining headroom for a provider without guessing when usage is unavailable.
 */
export function providerHeadroom(
  provider: ServerProvider,
  nowMs: number,
  model?: string,
): ProviderHeadroomSnapshot {
  const limits = provider.usageLimits;
  const exhaustedWin = exhaustedUsageWindow(provider, nowMs, model);
  if (limits === undefined || limits.unavailable !== undefined || limits.needsUsageAccess) {
    return {
      headroomPercent: null,
      usedPercent: null,
      exhausted: exhaustedWin !== undefined,
      resetsAt: exhaustedWin?.resetsAt ?? null,
      unblocksAt: exhaustedWin?.resetsAt ?? null,
      stale: true,
      checkedAtMs: null,
    };
  }
  const checkedAtMs = Date.parse(limits.checkedAt);
  const ageMs = Number.isFinite(checkedAtMs) ? Math.max(0, nowMs - checkedAtMs) : Infinity;
  const windows = relevantWindowsForModel(provider, model, nowMs);
  if (windows.length === 0) {
    return {
      headroomPercent: null,
      usedPercent: null,
      exhausted: exhaustedWin !== undefined,
      resetsAt: exhaustedWin?.resetsAt ?? null,
      unblocksAt: exhaustedWin?.resetsAt ?? null,
      stale: !Number.isFinite(checkedAtMs) || ageMs > FALLBACK_STALE_USAGE_MS,
      checkedAtMs: Number.isFinite(checkedAtMs) ? checkedAtMs : null,
    };
  }

  let bindingUsed = 0;
  let bindingReset: string | null = null;
  let latestExhaustedReset: string | null = null;
  let latestExhaustedResetMs = -Infinity;
  let allWindowsStale = true;
  let sessionUsedPercent: number | null = null;
  let sessionResetsAtMs: number | null = null;
  let weeklyUsedPercent: number | null = null;
  let weeklyResetsAtMs: number | null = null;
  let weeklyWindowDurationMs = SEVEN_DAYS_MS;

  for (const window of windows) {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const durationMs = windowDurationMs(window);
    const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
    const rawUsed = expired ? 0 : Math.max(0, Math.min(100, window.usedPercent));
    const { windowStale } = stalenessAdjustedUsedPercent(rawUsed, ageMs, durationMs);
    if (!windowStale) {
      allWindowsStale = false;
    }

    if (window.kind === "session") {
      if (sessionUsedPercent === null || rawUsed > sessionUsedPercent) {
        sessionUsedPercent = rawUsed;
        sessionResetsAtMs = !expired && Number.isFinite(resetMs) ? resetMs : null;
      }
    } else if (window.kind === "weekly") {
      if (weeklyUsedPercent === null || rawUsed > weeklyUsedPercent) {
        weeklyUsedPercent = rawUsed;
        weeklyResetsAtMs = !expired && Number.isFinite(resetMs) ? resetMs : null;
        weeklyWindowDurationMs = durationMs;
      }
    }

    if (!expired && rawUsed >= bindingUsed) {
      if (rawUsed > bindingUsed || (rawUsed > 0 && bindingReset === null)) {
        bindingUsed = rawUsed;
        bindingReset = window.resetsAt ?? null;
      } else if (rawUsed > 0 && window.resetsAt) {
        const currentResetMs = bindingReset ? Date.parse(bindingReset) : NaN;
        if (
          !Number.isFinite(currentResetMs) ||
          (Number.isFinite(resetMs) && resetMs > currentResetMs)
        ) {
          bindingReset = window.resetsAt;
        }
      }
    }
    if (
      !expired &&
      isUsageWindowExhaustedPercent(rawUsed) &&
      window.resetsAt &&
      Number.isFinite(resetMs)
    ) {
      if (resetMs > latestExhaustedResetMs) {
        latestExhaustedResetMs = resetMs;
        latestExhaustedReset = window.resetsAt;
      }
    }
  }

  const exhausted = exhaustedWin !== undefined;
  return {
    headroomPercent: exhausted
      ? 0
      : Math.max(0, Math.min(100, Math.round((100 - bindingUsed) * 10) / 10)),
    usedPercent: Math.round(bindingUsed * 10) / 10,
    exhausted,
    resetsAt: exhaustedWin?.resetsAt ?? bindingReset,
    unblocksAt: exhausted ? (latestExhaustedReset ?? exhaustedWin.resetsAt ?? null) : null,
    stale: !Number.isFinite(checkedAtMs) || allWindowsStale,
    checkedAtMs: Number.isFinite(checkedAtMs) ? checkedAtMs : null,
    sessionUsedPercent,
    sessionResetsAtMs,
    weeklyUsedPercent,
    weeklyResetsAtMs,
    weeklyWindowDurationMs,
  };
}

export function providerSupportsModel(
  provider: ServerProvider,
  model: string | undefined,
): boolean {
  if (model === undefined || model.trim().length === 0) return true;
  if (provider.models.length === 0) return true;
  return provider.models.some(
    (entry) => entry.slug === model || entry.aliases?.includes(model) === true,
  );
}

function defaultPoolLabel(driver: ProviderDriverKind, managed: boolean): string {
  if (driver === "claudeAgent") return managed ? "Claude Managed" : "Claude";
  if (driver === "antigravity") return "Antigravity";
  return driver;
}

/** The disabled snapshot a removed (or never configured) opt-in default instance leaves behind. */
function isDeletedOptInPlaceholder(
  provider: ServerProvider,
  configuredInstances: ServerSettings["providerInstances"] | undefined,
): boolean {
  return (
    !provider.enabled &&
    configuredInstances !== undefined &&
    !Object.hasOwn(configuredInstances, provider.instanceId) &&
    !isUnconfiguredDefaultInstanceEnabled(provider.instanceId)
  );
}

/**
 * Resolves explicit `settings.providerPools` plus zero-config implicit pools when 2+ eligible
 * subscription accounts exist for a driver (Managed Claude, Personal Claude, Antigravity).
 * Explicit members match by `instanceId` only, so signing in to another account, a gateway URL
 * change or a disabled instance never drops a member from its pool.
 */
export function resolveEffectiveProviderPools(input: {
  readonly settings:
    | (Pick<ServerSettings, "providerPools" | "projectSettingsOverrides"> &
        Partial<Pick<ServerSettings, "providerInstances">>)
    | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId?: ProjectId | null | undefined;
}): ReadonlyArray<ResolvedProviderPool> {
  const byId = new Map(input.providers.map((provider) => [provider.instanceId, provider]));
  const explicit = input.settings?.providerPools ?? {};
  const pools: Array<ResolvedProviderPool> = [];
  const claimedInstances = new Set<ProviderInstanceId>();

  const projectAllows = (instanceId: ProviderInstanceId) =>
    input.settings === undefined ||
    input.projectId == null ||
    resolveProjectProviderInstanceEnabled(
      input.settings as ServerSettings,
      input.projectId,
      instanceId,
    );

  const matchMemberProvider = (
    driver: ProviderDriverKind,
    memberConfig: ProviderPoolMemberConfig,
  ): ServerProvider | undefined => {
    const provider = byId.get(memberConfig.instanceId);
    return provider === undefined ||
      provider.driver !== driver ||
      isDeletedOptInPlaceholder(provider, input.settings?.providerInstances) ||
      !projectAllows(provider.instanceId)
      ? undefined
      : provider;
  };

  for (const [rawPoolId, config] of Object.entries(explicit) as Array<
    [ProviderPoolId, ProviderPoolConfig]
  >) {
    const matchedEntries = normalizeProviderPoolConfig(config).members.flatMap((memberConfig) => {
      const provider = matchMemberProvider(config.driver, memberConfig);
      return provider === undefined ? [] : [{ memberConfig, provider }];
    });

    const isManaged = matchedEntries.some((entry) => entry.provider.managedPool !== undefined);
    // Two usable instances on one account are one capacity slot. A disabled or signed-out member
    // is never routed to, so it stays listed with its real state.
    const seenIdentities = new Set<string>();
    const members: Array<ResolvedProviderPoolMember> = [];
    for (const { memberConfig, provider } of matchedEntries) {
      const identityKey = providerAccountIdentityKey(provider);
      if (isProviderEligibleForAutoPool(provider)) {
        if (seenIdentities.has(identityKey)) continue;
        seenIdentities.add(identityKey);
      }
      claimedInstances.add(provider.instanceId);

      const tier = resolveMemberTier(memberConfig, { isManagedClaude: isManaged });
      members.push({
        instanceId: provider.instanceId,
        role: legacyRoleForTier(tier),
        tier,
        ...(memberConfig.maxConcurrentRuns === undefined
          ? {}
          : { maxConcurrentRuns: memberConfig.maxConcurrentRuns }),
        provider,
        identityKey,
        identityHash: computeProviderIdentityHash(identityKey),
      });
    }
    if (members.length === 0) continue;

    const hasBurnFirst = members.some((member) => member.tier === "burn_first");
    pools.push({
      poolId: rawPoolId,
      driver: config.driver,
      label: config.label ?? defaultPoolLabel(config.driver, isManaged),
      mode: config.mode,
      autoFailover: config.autoFailover,
      softReservePercent: config.softReservePercent ?? DEFAULT_SOFT_RESERVE_PERCENT,
      preferSameEgressZone: config.preferSameEgressZone ?? true,
      allowCrossZoneSpillover: config.allowCrossZoneSpillover ?? false,
      snapBackMode: config.snapBackMode ?? (hasBurnFirst ? "next_turn" : "off"),
      isImplicit: false,
      members,
    });
  }

  const synthesizeImplicitPool = (options: {
    readonly poolId: ProviderPoolId;
    readonly driver: ProviderDriverKind;
    readonly defaultInstanceId: string;
    readonly label: string;
    readonly mode: ProviderPoolRoutingMode;
    readonly softReservePercent: number;
    readonly isManaged: boolean;
    readonly candidates: ReadonlyArray<ServerProvider>;
  }) => {
    if (options.candidates.length < 2 || Object.hasOwn(explicit, options.poolId)) return;
    const sorted = [...options.candidates].sort((left, right) => {
      const leftDefault = left.instanceId === options.defaultInstanceId ? 0 : 1;
      const rightDefault = right.instanceId === options.defaultInstanceId ? 0 : 1;
      if (leftDefault !== rightDefault) return leftDefault - rightDefault;
      return (left.displayName ?? left.instanceId).localeCompare(
        right.displayName ?? right.instanceId,
      );
    });
    const seen = new Set<string>();
    const members: Array<ResolvedProviderPoolMember> = [];
    for (const provider of sorted) {
      const identityKey = providerAccountIdentityKey(provider);
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      claimedInstances.add(provider.instanceId);
      members.push({
        instanceId: provider.instanceId,
        role: "primary",
        tier: "balanced",
        provider,
        identityKey,
        identityHash: computeProviderIdentityHash(identityKey),
      });
    }
    if (members.length >= 2) {
      pools.push({
        poolId: options.poolId,
        driver: options.driver,
        label: options.label,
        mode: options.mode,
        autoFailover: true,
        softReservePercent: options.softReservePercent,
        preferSameEgressZone: true,
        allowCrossZoneSpillover: false,
        snapBackMode: "off",
        isImplicit: true,
        members,
      });
    }
  };

  // Implicit Managed Claude pool.
  synthesizeImplicitPool({
    poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    defaultInstanceId: "claudeAgent",
    label: "Claude Managed",
    mode: "balanced_headroom",
    softReservePercent: DEFAULT_SOFT_RESERVE_PERCENT,
    isManaged: true,
    candidates: input.providers.filter(
      (provider) =>
        provider.driver === "claudeAgent" &&
        provider.managedPool !== undefined &&
        !claimedInstances.has(provider.instanceId) &&
        isProviderEligibleForAutoPool(provider) &&
        projectAllows(provider.instanceId),
    ),
  });

  // Implicit Personal Multi-Claude pool (2+ personal subscription Claude accounts).
  synthesizeImplicitPool({
    poolId: IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    defaultInstanceId: "claudeAgent",
    label: "Claude",
    mode: "balanced_headroom",
    softReservePercent: DEFAULT_SOFT_RESERVE_PERCENT,
    isManaged: false,
    candidates: input.providers.filter(
      (provider) =>
        provider.driver === "claudeAgent" &&
        provider.managedPool === undefined &&
        !claimedInstances.has(provider.instanceId) &&
        isProviderEligibleForAutoPool(provider) &&
        projectAllows(provider.instanceId),
    ),
  });

  // Implicit Antigravity pool.
  synthesizeImplicitPool({
    poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
    driver: ProviderDriverKind.make("antigravity"),
    defaultInstanceId: "antigravity",
    label: "Antigravity",
    mode: "balanced_headroom",
    softReservePercent: DEFAULT_SOFT_RESERVE_PERCENT,
    isManaged: false,
    candidates: input.providers.filter(
      (provider) =>
        provider.driver === "antigravity" &&
        !claimedInstances.has(provider.instanceId) &&
        isProviderEligibleForAutoPool(provider) &&
        projectAllows(provider.instanceId),
    ),
  });

  return pools;
}

export function findPoolForInstance(
  pools: ReadonlyArray<ResolvedProviderPool>,
  instanceId: ProviderInstanceId,
): ResolvedProviderPool | undefined {
  return pools.find((pool) => pool.members.some((member) => member.instanceId === instanceId));
}

function sessionReservePercentForWorkload(workload: ProviderPoolRoutingWorkload): number {
  switch (workload) {
    case "utility":
      return 2;
    case "background":
      return 15;
    case "interactive":
      return 12;
  }
}

/**
 * Monotonically loosening dynamic 7-day reserve:
 * `max(3%, 15% * clamp01(timeLeft / windowDuration))`.
 * Early in the week keeps 15% headroom; smoothly loosens to 3% near reset so time alone never
 * evicts a healthy account while harvesting expiring weekly quota cleanly.
 */
export function dynamicWeeklyReservePercent(
  resetsAtMs: number | null | undefined,
  nowMs: number,
  windowDurationMs = SEVEN_DAYS_MS,
): number {
  if (resetsAtMs == null || !Number.isFinite(resetsAtMs)) {
    return 8;
  }
  const timeLeft = Math.max(0, resetsAtMs - nowMs);
  const ratio = Math.max(0, Math.min(1, timeLeft / Math.max(HOUR_MS, windowDurationMs)));
  return Math.max(3, Math.round(15 * ratio * 10) / 10);
}

function hyperbolicBarrierPressure(usedFraction: number): number {
  const clamped = Math.max(0, Math.min(0.999, usedFraction));
  return clamped / (1 - clamped);
}

function evaluateBalancedBarrier(input: {
  readonly member: ResolvedProviderPoolMember;
  readonly headroom: ProviderHeadroomSnapshot;
  readonly activeRuns: number;
  readonly nowMs: number;
  readonly workload: ProviderPoolRoutingWorkload;
  readonly softReservePercent: number;
}): {
  readonly aboveBarrier: boolean;
  readonly expiringWeeklyMs: number | null;
  readonly cost: number;
} {
  const { member, headroom, activeRuns, nowMs, workload, softReservePercent } = input;
  const ageMs =
    headroom.checkedAtMs != null && Number.isFinite(headroom.checkedAtMs)
      ? Math.max(0, nowMs - headroom.checkedAtMs)
      : Infinity;
  const capacityWeight = Math.max(1, member.provider.managedPool?.activeAccounts ?? 1);
  // Water-filling load reservation inside the hyperbolic curve: each active run projects job cost
  // onto the binding windows scaled by fleet capacityWeight.
  const perRunSessionPct = workload === "utility" ? 1 : workload === "background" ? 15 : 12;
  const perRunWeeklyPct = workload === "utility" ? 0.2 : workload === "background" ? 3 : 2.5;
  const projectedSessionLoad = (activeRuns * perRunSessionPct) / capacityWeight;
  const projectedWeeklyLoad = (activeRuns * perRunWeeklyPct) / capacityWeight;

  const sessionReserve =
    workload === "interactive" && softReservePercent !== DEFAULT_SOFT_RESERVE_PERCENT
      ? Math.max(1, Math.min(50, 100 - softReservePercent))
      : sessionReservePercentForWorkload(workload);
  const weeklyReserve = dynamicWeeklyReservePercent(
    headroom.weeklyResetsAtMs,
    nowMs,
    headroom.weeklyWindowDurationMs,
  );

  let effectiveSession = 0;
  let hasSession = false;
  if (headroom.sessionUsedPercent != null) {
    hasSession = true;
    effectiveSession = stalenessAdjustedUsedPercent(
      headroom.sessionUsedPercent,
      ageMs,
      FIVE_HOURS_MS,
    ).effectiveUsed;
  }

  let effectiveWeekly = 0;
  let hasWeekly = false;
  if (headroom.weeklyUsedPercent != null) {
    hasWeekly = true;
    effectiveWeekly = stalenessAdjustedUsedPercent(
      headroom.weeklyUsedPercent,
      ageMs,
      headroom.weeklyWindowDurationMs ?? SEVEN_DAYS_MS,
    ).effectiveUsed;
  }

  // Fallback when provider reports only generic `usedPercent` without session/weekly kind split.
  if (!hasSession && !hasWeekly && headroom.usedPercent !== null) {
    effectiveSession = stalenessAdjustedUsedPercent(
      headroom.usedPercent,
      ageMs,
      FIVE_HOURS_MS,
    ).effectiveUsed;
    hasSession = true;
  }

  // Feasibility barrier uses measured/staleness-adjusted usage (not transient concurrency),
  // while convex pressure uses projected load so parallel delegates water-fill smoothly.
  const sessionAbove = hasSession && effectiveSession >= 100 - sessionReserve;
  const weeklyAbove = hasWeekly && effectiveWeekly >= 100 - weeklyReserve;
  const aboveBarrier = sessionAbove || weeklyAbove;

  const isManagedFleet = member.provider.managedPool !== undefined;
  const weeklyRemaining = hasWeekly ? 100 - effectiveWeekly : 0;
  const weeklyTimeLeft =
    headroom.weeklyResetsAtMs != null && Number.isFinite(headroom.weeklyResetsAtMs)
      ? headroom.weeklyResetsAtMs - nowMs
      : Infinity;
  const expiringWeeklyMs =
    !isManagedFleet &&
    !aboveBarrier &&
    !headroom.stale &&
    weeklyTimeLeft > 0 &&
    weeklyTimeLeft <= WEEKLY_EXPIRING_HORIZON_MS &&
    weeklyRemaining >= WEEKLY_EXPIRING_MIN_REMAINING_PCT
      ? headroom.weeklyResetsAtMs!
      : null;

  const unprobedPenalty =
    headroom.usedPercent === null ? UNPROBED_COST_PENALTY : headroom.stale ? 0.35 : 0;
  const sessionWithLoad = Math.min(99.9, effectiveSession + projectedSessionLoad);
  const weeklyWithLoad = Math.min(99.9, effectiveWeekly + projectedWeeklyLoad);
  const sessionPressure = hasSession
    ? hyperbolicBarrierPressure(sessionWithLoad / 100)
    : hyperbolicBarrierPressure(Math.min(99.9, projectedSessionLoad) / 100);
  const weeklyPressure = hasWeekly ? hyperbolicBarrierPressure(weeklyWithLoad / 100) : 0;
  const basePressure = Math.max(sessionPressure, weeklyPressure) / Math.sqrt(capacityWeight);

  return {
    aboveBarrier,
    expiringWeeklyMs,
    cost: basePressure + unprobedPenalty,
  };
}

function parseMarkUntilMs(until: string | undefined): number | null {
  if (until === undefined) return null;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isProjectedClosedMarkActive(
  mark: ProviderPoolHealthMarkSummary,
  nowMs: number,
): boolean {
  if (mark.state !== "closed") return false;
  // Matches `PoolHealthTracker.getHealthViewForScope`: `auth_broken` and `quota_hard` stay closed
  // past `until` until the reset sniper transitions `quota_hard` to `unproven` or recovery clears them.
  if (mark.kind === "auth_broken" || mark.kind === "quota_hard" || mark.until === undefined) {
    return true;
  }
  const untilMs = parseMarkUntilMs(mark.until);
  return untilMs === null || untilMs > nowMs;
}

/**
 * Projects `ServerProvider.poolHealth` summaries into a `PoolHealthMemberView` matching
 * `PoolHealthTracker.getHealthViewForScope` so client-side routing, recovery, and banners
 * stay consistent with server health state (including `*:auth`, `*:circuit`, `*:crash`,
 * scoped quota marks, and `unproven` canary states).
 */
export function derivePoolHealthViewFromProvider(
  provider: ServerProvider,
  scope: string | null,
  nowMs: number,
): PoolHealthMemberView | undefined {
  const marks = provider.poolHealth;
  if (!marks || marks.length === 0) return undefined;

  const authMark = marks.find((mark) => mark.kind === "auth_broken" && mark.state === "closed");
  const activeCrash = marks.find(
    (mark) => mark.kind === "spawn_crash" && isProjectedClosedMarkActive(mark, nowMs),
  );
  const activeCircuit = marks.find(
    (mark) => mark.kind === "circuit_open" && isProjectedClosedMarkActive(mark, nowMs),
  );

  const scopedMarks = marks.filter(
    (mark) =>
      mark.kind !== "auth_broken" &&
      mark.kind !== "spawn_crash" &&
      mark.kind !== "circuit_open" &&
      !mark.scope.startsWith("*:") &&
      (scope === null || mark.scope === "*" || mark.scope === scope),
  );
  const activeScopedClosedList = scopedMarks.filter((mark) =>
    isProjectedClosedMarkActive(mark, nowMs),
  );
  // Deterministically prefer exact scope over `*`, `quota_hard` over `quota_soft`, and latest `until`.
  const scopedKindPriority = (kind: ProviderPoolHealthMarkSummary["kind"]): number =>
    kind === "quota_hard" ? 2 : kind === "quota_soft" ? 1 : 0;
  const activeScopedClosed =
    activeScopedClosedList.length === 0
      ? undefined
      : [...activeScopedClosedList].sort((left, right) => {
          const leftExact = scope !== null && left.scope === scope ? 1 : 0;
          const rightExact = scope !== null && right.scope === scope ? 1 : 0;
          if (leftExact !== rightExact) return rightExact - leftExact;
          const kindDiff = scopedKindPriority(right.kind) - scopedKindPriority(left.kind);
          if (kindDiff !== 0) return kindDiff;
          return (
            (parseMarkUntilMs(right.until) ?? -Infinity) -
            (parseMarkUntilMs(left.until) ?? -Infinity)
          );
        })[0];
  let latestScopedUntilMs: number | null = null;
  for (const mark of activeScopedClosedList) {
    const parsed = parseMarkUntilMs(mark.until);
    if (parsed !== null && (latestScopedUntilMs === null || parsed > latestScopedUntilMs)) {
      latestScopedUntilMs = parsed;
    }
  }
  const activeScopedUnproven = scopedMarks.find((mark) => mark.state === "unproven");

  const authBroken = authMark !== undefined;
  const circuitOpen = activeCrash !== undefined || activeCircuit !== undefined;
  const quotaClosed = activeScopedClosedList.some(
    (mark) => mark.kind === "quota_hard" || mark.kind === "quota_soft",
  );
  const epoch =
    (activeScopedClosed?.epoch ?? activeScopedUnproven?.epoch ?? 0) +
    (authMark?.epoch ?? 0) +
    (activeCrash?.epoch ?? 0) +
    (activeCircuit?.epoch ?? 0);

  if (authBroken) {
    return {
      state: "closed",
      kind: "auth_broken",
      untilMs: null,
      epoch,
      authBroken: true,
      ...(quotaClosed ? { quotaClosed: true } : {}),
    };
  }
  if (circuitOpen) {
    const dominant = activeCrash ?? activeCircuit!;
    const dominantUntilMs = parseMarkUntilMs(dominant.until);
    const combinedUntilMs =
      dominantUntilMs !== null && latestScopedUntilMs !== null
        ? Math.max(dominantUntilMs, latestScopedUntilMs)
        : (latestScopedUntilMs ?? dominantUntilMs);
    return {
      state: "closed",
      kind: dominant.kind,
      untilMs: combinedUntilMs,
      epoch,
      circuitOpen: true,
      ...(quotaClosed ? { quotaClosed: true } : {}),
    };
  }
  if (activeScopedClosed !== undefined) {
    return {
      state: "closed",
      kind: activeScopedClosed.kind,
      untilMs: latestScopedUntilMs ?? parseMarkUntilMs(activeScopedClosed.until),
      epoch,
      ...(quotaClosed ? { quotaClosed: true } : {}),
    };
  }
  if (activeScopedUnproven !== undefined) {
    return {
      state: "unproven",
      kind: activeScopedUnproven.kind,
      untilMs: parseMarkUntilMs(activeScopedUnproven.until),
      epoch,
      ...(activeScopedUnproven.canaryInFlight ? { canaryInFlight: true } : {}),
    };
  }
  return undefined;
}

export function rankPoolMembers(input: {
  readonly pool: ResolvedProviderPool;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  readonly currentInstanceId?: ProviderInstanceId | undefined;
  readonly preferredEgressZone?: string | undefined;
  readonly purpose: PoolSelectionPurpose;
  readonly workload?: ProviderPoolRoutingWorkload | undefined;
  readonly tieBreakSeed?: string | undefined;
  readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludedIdentityKeys?: ReadonlySet<string> | undefined;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
  readonly allowSameInstance?: boolean | undefined;
}): ReadonlyArray<RankedPoolCandidate> {
  const { pool, model, nowMs, purpose } = input;
  const workload: ProviderPoolRoutingWorkload =
    input.workload ??
    (purpose === "utility" ? "utility" : purpose === "delegate" ? "background" : "interactive");

  const multiZoneManaged =
    pool.members.some((member) => member.provider.managedPool !== undefined) &&
    new Set(
      pool.members
        .map((member) => member.provider.managedPool?.egressZone)
        .filter((zone): zone is string => Boolean(zone)),
    ).size >= 2;
  // Automatic routing (`new_thread` / `next_turn` / `delegate` / `utility` / `failover`) never
  // crosses Managed Claude egress zones unless explicitly opted in; manual 1-click `recovery`
  // suggestions may still offer cross-zone fallback (flagged with `crossesZone: true`).
  const enforceHardZoneFilter =
    multiZoneManaged &&
    !pool.allowCrossZoneSpillover &&
    input.preferredEgressZone !== undefined &&
    input.preferredEgressZone.length > 0 &&
    purpose !== "recovery";
  const preferSameZoneWithinClass =
    pool.preferSameEgressZone &&
    input.preferredEgressZone !== undefined &&
    input.preferredEgressZone.length > 0;

  interface SortEntry {
    readonly order: number;
    readonly candidate: RankedPoolCandidate;
    readonly expiringWeeklyMs: number | null;
    readonly cost: number;
    readonly tieHash: number;
  }

  const ranked: Array<SortEntry> = [];

  for (let index = 0; index < pool.members.length; index++) {
    const member = pool.members[index]!;
    if (member.tier === "paused") continue;
    // Utility calls (titles, commit messages, compaction helpers) never touch Reserve accounts.
    if (workload === "utility" && member.tier === "reserve") continue;
    if (input.excludedInstanceIds?.has(member.instanceId)) continue;
    if (input.excludedIdentityKeys?.has(member.identityKey)) continue;
    if (
      !input.allowSameInstance &&
      (purpose === "failover" || purpose === "recovery") &&
      member.instanceId === input.currentInstanceId
    ) {
      continue;
    }
    if (!isProviderEligibleForAutoPool(member.provider)) continue;
    if (!providerSupportsModel(member.provider, model)) continue;

    const memberZone = member.provider.managedPool?.egressZone;
    const sameZone =
      input.preferredEgressZone !== undefined &&
      memberZone !== undefined &&
      memberZone === input.preferredEgressZone;
    if (enforceHardZoneFilter && memberZone !== undefined && !sameZone) {
      continue;
    }

    const scope = poolMeterScopeForModel(pool.driver, member.provider, model);
    const health =
      input.healthByIdentity !== undefined
        ? input.healthByIdentity.get(member.identityKey)
        : derivePoolHealthViewFromProvider(member.provider, scope, nowMs);
    if (health !== undefined) {
      if (health.authBroken || health.circuitOpen) continue;
      if (model !== undefined && health.unavailableModels?.has(model)) continue;
      if (health.state === "closed") continue;
      // Only a single canary run may probe an Unproven account at a time.
      if (health.state === "unproven" && health.canaryInFlight === true) continue;
    }

    const activeRuns = input.activeRunsByInstance?.get(member.instanceId) ?? 0;
    const effectiveCap =
      member.maxConcurrentRuns !== undefined && health?.effectiveMaxConcurrentRuns !== undefined
        ? Math.min(member.maxConcurrentRuns, health.effectiveMaxConcurrentRuns)
        : (member.maxConcurrentRuns ?? health?.effectiveMaxConcurrentRuns);
    if (effectiveCap !== undefined && activeRuns >= effectiveCap) {
      continue;
    }

    const headroom = providerHeadroom(member.provider, nowMs, model);
    // An Unproven account that passed reset+jitter may still carry an old 100% snapshot until probed.
    const isCanary = health?.state === "unproven";
    if (headroom.exhausted && !isCanary) continue;

    // Overage protection for Burn First on Claude accounts with extra-usage billing enabled/unknown.
    if (member.tier === "burn_first" && !providerAllowsFullBurn(member.provider) && !isCanary) {
      const readingFresh =
        headroom.checkedAtMs != null && nowMs - headroom.checkedAtMs <= OVERAGE_MAX_READING_AGE_MS;
      const used = headroom.usedPercent ?? 100;
      if (!readingFresh || used >= OVERAGE_SAFE_CAP_PERCENT) {
        continue;
      }
    }

    let tierClass: number;
    let aboveBarrier = false;
    let expiringWeeklyMs: number | null = null;
    let cost = 0;
    let reasonCode: ProviderPoolDecisionReason;

    if (member.tier === "burn_first") {
      // Class 0: Burn First ignores soft barriers, staleness, concurrency spread, and zone penalties.
      tierClass = 0;
      aboveBarrier = false;
      cost = index;
      reasonCode = isCanary
        ? workload === "utility"
          ? "utility_canary"
          : "burn_first_canary"
        : "burn_first";
    } else {
      const evalResult = evaluateBalancedBarrier({
        member,
        headroom,
        activeRuns,
        nowMs,
        workload,
        softReservePercent: pool.softReservePercent,
      });
      aboveBarrier = evalResult.aboveBarrier;
      expiringWeeklyMs = evalResult.expiringWeeklyMs;
      cost = evalResult.cost;

      if (member.tier === "balanced") {
        tierClass = aboveBarrier ? 3 : 1;
        reasonCode = isCanary
          ? workload === "utility"
            ? "utility_canary"
            : "balanced_headroom"
          : aboveBarrier
            ? "balanced_salvage"
            : expiringWeeklyMs !== null
              ? "balanced_expiring_quota"
              : "balanced_headroom";
      } else {
        // reserve
        tierClass = aboveBarrier ? 4 : 2;
        reasonCode = "reserve_spillover";
      }
    }

    const displayScore =
      tierClass === 0 ? 1000 - index : Math.round((100 / (1 + Math.max(0, cost))) * 100) / 100;

    ranked.push({
      order: index,
      expiringWeeklyMs,
      cost,
      tieHash: stableTieBreakHash(`${input.tieBreakSeed ?? purpose}:${member.identityKey}`),
      candidate: {
        member,
        headroom,
        activeRuns,
        sameZone,
        aboveSoftReserve: aboveBarrier,
        tierClass,
        isCanary,
        reasonCode,
        score: displayScore,
      },
    });
  }

  // Compute minimum cost per tierClass upfront so shortlist partitioning is a strict total preorder
  // (avoids intransitive epsilon comparisons inside Array.prototype.sort).
  const minCostByTier = new Map<number, number>();
  for (const entry of ranked) {
    const prev = minCostByTier.get(entry.candidate.tierClass);
    if (prev === undefined || entry.cost < prev) {
      minCostByTier.set(entry.candidate.tierClass, entry.cost);
    }
  }

  ranked.sort((left, right) => {
    const a = left.candidate;
    const b = right.candidate;

    // 1. Class strictly dominates everything:
    //    0 (Burn First) < 1 (Balanced feasible) < 2 (Reserve feasible) < 3 (Balanced salvage) < 4 (Reserve salvage)
    if (a.tierClass !== b.tierClass) {
      return a.tierClass - b.tierClass;
    }

    // 2. Inside Class 0 (Burn First): strict drag order always wins.
    if (a.tierClass === 0) {
      return left.order - right.order;
    }

    // 3. Inside Class 2 / 4 (Reserve): same-zone tie-break, then strict drag order.
    if (a.tierClass === 2 || a.tierClass === 4) {
      if (preferSameZoneWithinClass && a.sameZone !== b.sameZone) {
        return a.sameZone ? -1 : 1;
      }
      return left.order - right.order;
    }

    // 4. Inside Class 1 / 3 (Balanced):
    //    Same egress zone preferred on failover/recovery/next_turn when spillover is allowed.
    if (
      preferSameZoneWithinClass &&
      (purpose === "failover" || purpose === "recovery" || purpose === "next_turn") &&
      a.sameZone !== b.sameZone
    ) {
      return a.sameZone ? -1 : 1;
    }

    // Legacy explicit `priority_drain` mode inside Balanced preserves member list order.
    if (pool.mode === "priority_drain" && !pool.members.some((m) => m.tier === "burn_first")) {
      if (purpose === "delegate" && a.activeRuns !== b.activeRuns) {
        return a.activeRuns - b.activeRuns;
      }
      return left.order - right.order;
    }

    // Harvest expiring weekly quota first (accounts with <=48h left and >=10% remaining).
    if (left.expiringWeeklyMs !== null || right.expiringWeeklyMs !== null) {
      if (left.expiringWeeklyMs === null) return 1;
      if (right.expiringWeeklyMs === null) return -1;
      if (left.expiringWeeklyMs !== right.expiringWeeklyMs) {
        return left.expiringWeeklyMs - right.expiringWeeklyMs;
      }
    }

    // Total-preorder shortlist: accounts within SHORTLIST_SCORE_EPSILON of tierClass minCost
    // tie-break by activeRuns -> deterministic hash -> cost -> member order.
    const tierMin = minCostByTier.get(a.tierClass) ?? 0;
    const leftShortlisted = left.cost <= tierMin + SHORTLIST_SCORE_EPSILON;
    const rightShortlisted = right.cost <= tierMin + SHORTLIST_SCORE_EPSILON;
    if (leftShortlisted !== rightShortlisted) {
      return leftShortlisted ? -1 : 1;
    }
    if (!leftShortlisted && left.cost !== right.cost) {
      return left.cost - right.cost;
    }
    if (a.activeRuns !== b.activeRuns) {
      return a.activeRuns - b.activeRuns;
    }
    if (input.tieBreakSeed !== undefined && left.tieHash !== right.tieHash) {
      return left.tieHash - right.tieHash;
    }
    if (left.cost !== right.cost) {
      return left.cost - right.cost;
    }
    return left.order - right.order;
  });

  return ranked.map((entry) => entry.candidate);
}

/**
 * Cold-Cache & Epoch Anti-Oscillation Invariant for voluntary moves (e.g. idle pre-flight routing
 * and lazy Snap-Back to a recovered Burn First account).
 * Never interrupts a warm prompt cache unless the current account is unusable/ineligible or the
 * target resumes natively (`sameContinuationKey`) or via delta (`targetHasNativeThread`).
 */
export function evaluateVoluntaryThreadMove(input: {
  readonly currentInstanceId: ProviderInstanceId;
  readonly bestCandidate: RankedPoolCandidate;
  readonly currentCandidate?: RankedPoolCandidate | undefined;
  readonly currentUnusable: boolean;
  readonly snapBackMode: ProviderPoolSnapBackMode;
  readonly sameContinuationKey: boolean;
  readonly targetHasNativeThread: boolean;
  readonly contextFitsHandoffBudget: boolean;
  readonly promptCacheWarm: boolean;
  readonly alreadyMovedInEpoch: boolean;
}): {
  readonly shouldMove: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly suggestBanner: boolean;
} {
  if (input.bestCandidate.member.instanceId === input.currentInstanceId) {
    return {
      shouldMove: false,
      reasonCode: input.promptCacheWarm ? "warm_cache_kept" : input.bestCandidate.reasonCode,
      suggestBanner: false,
    };
  }

  // Current account is exhausted, refused, paused, removed, or auth-broken -> mandatory pre-flight move.
  if (input.currentUnusable || input.currentCandidate === undefined) {
    return {
      shouldMove: true,
      reasonCode: input.bestCandidate.reasonCode,
      suggestBanner: false,
    };
  }

  // Never voluntarily migrate a healthy thread (or suggest a banner) onto an unproven canary or
  // an account with 0% displayed headroom.
  if (
    input.bestCandidate.isCanary ||
    input.bestCandidate.headroom.exhausted ||
    (input.bestCandidate.headroom.headroomPercent !== null &&
      Math.round(input.bestCandidate.headroom.headroomPercent) <= 0)
  ) {
    return {
      shouldMove: false,
      reasonCode: "warm_cache_kept",
      suggestBanner: false,
    };
  }

  // Target is a recovered Burn First account while thread currently sits on Balanced/Reserve.
  const targetIsBurnFirst = input.bestCandidate.tierClass === 0;
  const currentIsBurnFirst = input.currentCandidate.tierClass === 0;
  if (targetIsBurnFirst && !currentIsBurnFirst) {
    if (input.snapBackMode !== "next_turn") {
      return { shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: true };
    }
    if (input.alreadyMovedInEpoch) {
      return { shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: false };
    }
    // Same-zone native resume (restart_and_resume) or returning to A's existing native session (delta).
    if (input.sameContinuationKey || input.targetHasNativeThread) {
      return {
        shouldMove: true,
        reasonCode: input.targetHasNativeThread ? "snap_back_delta" : "snap_back_burn_first",
        suggestBanner: false,
      };
    }
    // Protect warm prompt cache on B unless B itself is Reserve or over barrier.
    const currentStrained =
      input.currentCandidate.tierClass >= 2 || input.currentCandidate.aboveSoftReserve;
    if (input.promptCacheWarm && !currentStrained) {
      return { shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: false };
    }
    // Fidelity gate for deep B-born threads whose context exceeds the handoff cap.
    if (!input.contextFitsHandoffBudget && !currentStrained) {
      return { shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: true };
    }
    return {
      shouldMove: true,
      reasonCode: "snap_back_burn_first",
      suggestBanner: false,
    };
  }

  // Strictly higher Burn First member (#1 recovered while on #2): honor snapBackMode and cold-cache rules.
  if (
    targetIsBurnFirst &&
    currentIsBurnFirst &&
    input.snapBackMode === "next_turn" &&
    !input.alreadyMovedInEpoch
  ) {
    if (input.sameContinuationKey || input.targetHasNativeThread) {
      return {
        shouldMove: true,
        reasonCode: input.targetHasNativeThread ? "snap_back_delta" : "snap_back_burn_first",
        suggestBanner: false,
      };
    }
    if (!input.promptCacheWarm && input.contextFitsHandoffBudget) {
      return {
        shouldMove: true,
        reasonCode: "snap_back_burn_first",
        suggestBanner: false,
      };
    }
  }

  // Voluntary Balanced/Reserve move only when current is over barrier/Reserve and cache is cold.
  const currentOverBarrier =
    input.currentCandidate.tierClass >= 2 || input.currentCandidate.aboveSoftReserve;
  if (
    currentOverBarrier &&
    input.bestCandidate.tierClass < input.currentCandidate.tierClass &&
    !input.promptCacheWarm &&
    !input.alreadyMovedInEpoch &&
    (input.sameContinuationKey || input.targetHasNativeThread || input.contextFitsHandoffBudget)
  ) {
    return {
      shouldMove: true,
      reasonCode: input.bestCandidate.reasonCode,
      suggestBanner: false,
    };
  }

  return {
    shouldMove: false,
    reasonCode: "warm_cache_kept",
    suggestBanner: false,
  };
}

/**
 * Earliest future quota reset across all eligible (non-paused) members of a pool,
 * used when every account in an Auto pool is exhausted so recovery wakes on the first available account.
 */
export function earliestPoolResetAt(input: {
  readonly pool: ResolvedProviderPool;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly preferredEgressZone?: string | undefined;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
}): { readonly resetsAt: string; readonly instanceId: ProviderInstanceId } | null {
  const multiZoneManaged =
    input.pool.members.some((member) => member.provider.managedPool !== undefined) &&
    new Set(
      input.pool.members
        .map((member) => member.provider.managedPool?.egressZone)
        .filter((zone): zone is string => Boolean(zone)),
    ).size >= 2;
  const enforceZoneFilter =
    multiZoneManaged &&
    !input.pool.allowCrossZoneSpillover &&
    input.preferredEgressZone !== undefined &&
    input.preferredEgressZone.length > 0;
  let earliest: {
    readonly resetsAt: string;
    readonly resetMs: number;
    readonly instanceId: ProviderInstanceId;
  } | null = null;
  for (const member of input.pool.members) {
    if (member.tier === "paused") continue;
    if (!isProviderEligibleForAutoPool(member.provider)) continue;
    if (!providerSupportsModel(member.provider, input.model)) continue;
    const memberZone = member.provider.managedPool?.egressZone;
    if (enforceZoneFilter && memberZone !== undefined && memberZone !== input.preferredEgressZone) {
      continue;
    }
    const scope = poolMeterScopeForModel(input.pool.driver, member.provider, input.model);
    const health =
      input.healthByIdentity !== undefined
        ? input.healthByIdentity.get(member.identityKey)
        : derivePoolHealthViewFromProvider(member.provider, scope, input.nowMs);
    if (health?.authBroken) continue;
    const headroom = providerHeadroom(member.provider, input.nowMs, input.model);
    const candidates: Array<number> = [];
    // Only include snapshot reset timestamps when the snapshot itself shows an exhausted window;
    // otherwise a non-exhausted 7d reset would inflate a 15m health backoff to 5 days.
    const resetIso = headroom.exhausted ? (headroom.unblocksAt ?? headroom.resetsAt) : undefined;
    if (resetIso) {
      const parsed = Date.parse(resetIso);
      if (Number.isFinite(parsed) && parsed > input.nowMs) candidates.push(parsed);
    }
    if (
      health?.untilMs != null &&
      Number.isFinite(health.untilMs) &&
      health.untilMs > input.nowMs
    ) {
      candidates.push(health.untilMs);
    }
    if (candidates.length === 0) continue;
    // Account actually unblocks at the latest blocking deadline (e.g. 7d reset beats 5h reset).
    const memberUnblockMs = Math.max(...candidates);
    if (earliest === null || memberUnblockMs < earliest.resetMs) {
      earliest = {
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(memberUnblockMs)),
        resetMs: memberUnblockMs,
        instanceId: member.instanceId,
      };
    }
  }
  return earliest === null
    ? null
    : { resetsAt: earliest.resetsAt, instanceId: earliest.instanceId };
}

export interface BurnFirstSnapBackSuggestion {
  readonly targetMember: ResolvedProviderPoolMember;
  readonly currentMember: ResolvedProviderPoolMember;
  readonly headroomPercent: number | null;
  readonly stale: boolean;
}

/**
 * Recommends switching an Auto thread back to a recovered Burn First account only when the
 * target is genuinely open (never `unproven`/closed), non-exhausted with non-zero displayed
 * headroom, and eligible under the same ranking rules used by `rankPoolMembers`.
 */
export function resolveBurnFirstSnapBackSuggestion(input: {
  readonly pool: ResolvedProviderPool;
  readonly currentInstanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
}): BurnFirstSnapBackSuggestion | null {
  if (input.pool.snapBackMode !== "next_turn") return null;
  const currentMember = input.pool.members.find(
    (member) => member.instanceId === input.currentInstanceId,
  );
  if (!currentMember || currentMember.tier === "burn_first") return null;

  const ranked = rankPoolMembers({
    pool: input.pool,
    model: input.model,
    nowMs: input.nowMs,
    currentInstanceId: input.currentInstanceId,
    preferredEgressZone: currentMember.provider.managedPool?.egressZone,
    purpose: "next_turn",
    healthByIdentity: input.healthByIdentity,
  });

  const recovered = ranked.find(
    (candidate) =>
      candidate.tierClass === 0 &&
      candidate.member.instanceId !== input.currentInstanceId &&
      !candidate.isCanary &&
      !candidate.headroom.exhausted &&
      (candidate.headroom.headroomPercent === null ||
        Math.round(candidate.headroom.headroomPercent) > 0),
  );
  if (recovered === undefined) return null;

  return {
    targetMember: recovered.member,
    currentMember,
    headroomPercent: recovered.headroom.stale ? null : recovered.headroom.headroomPercent,
    stale: recovered.headroom.stale,
  };
}

export interface LimitRecoveryPoolSuggestion {
  readonly pool: ResolvedProviderPool;
  readonly targetProvider: ServerProvider;
  readonly modelSelection: ModelSelection;
  readonly headroomPercent: number | null;
  readonly stale: boolean;
  readonly crossesZone: boolean;
  readonly startsFreshSession: boolean;
}

/**
 * Recommends the best healthy sibling account in the same pool for a manual 1-click
 * limit-recovery continuation (works even when the exhausted account has no `resetAt`).
 */
export function resolveLimitRecoveryPoolSuggestion(input: {
  readonly currentSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?:
    | Pick<ServerSettings, "providerPools" | "projectSettingsOverrides">
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly nowMs: number;
}): LimitRecoveryPoolSuggestion | null {
  const currentProvider = input.providers.find(
    (provider) => provider.instanceId === input.currentSelection.instanceId,
  );
  const pools = resolveEffectiveProviderPools({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId ?? null,
  });
  const pool =
    (input.accountRouting
      ? pools.find(
          (entry) =>
            entry.poolId === input.accountRouting?.poolId &&
            (currentProvider === undefined || entry.driver === currentProvider.driver) &&
            entry.members.some((member) => member.instanceId === input.currentSelection.instanceId),
        )
      : undefined) ?? findPoolForInstance(pools, input.currentSelection.instanceId);
  if (pool === undefined || pool.members.length < 2) return null;

  const ranked = rankPoolMembers({
    pool,
    model: input.currentSelection.model,
    nowMs: input.nowMs,
    currentInstanceId: input.currentSelection.instanceId,
    preferredEgressZone: currentProvider?.managedPool?.egressZone,
    excludedInstanceIds: new Set([input.currentSelection.instanceId]),
    ...(currentProvider
      ? { excludedIdentityKeys: new Set([providerAccountIdentityKey(currentProvider)]) }
      : {}),
    purpose: "recovery",
  });
  const best = ranked[0];
  if (best === undefined) return null;

  const targetProvider = best.member.provider;
  const currentZone = currentProvider?.managedPool?.egressZone;
  const targetZone = targetProvider.managedPool?.egressZone;
  const crossesZone =
    currentZone !== undefined && targetZone !== undefined && currentZone !== targetZone;
  const currentGroupKey = currentProvider?.continuation?.groupKey;
  const targetGroupKey = targetProvider.continuation?.groupKey;
  const startsFreshSession =
    crossesZone ||
    currentGroupKey === undefined ||
    targetGroupKey === undefined ||
    currentGroupKey !== targetGroupKey;

  return {
    pool,
    targetProvider,
    modelSelection: {
      ...input.currentSelection,
      instanceId: targetProvider.instanceId,
    },
    headroomPercent: best.headroom.stale ? null : best.headroom.headroomPercent,
    stale: best.headroom.stale,
    crossesZone,
    startsFreshSession,
  };
}

const isImplicitPoolId = (poolId: string): boolean =>
  poolId === IMPLICIT_ANTIGRAVITY_POOL_ID ||
  poolId === IMPLICIT_CLAUDE_MANAGED_POOL_ID ||
  poolId === IMPLICIT_CLAUDE_PERSONAL_POOL_ID;

/**
 * Upgrades a stored pool: drops the retired `identityHash` and keeps one row per instance. The
 * last row wins, because re-adding an account used to append a second row for it.
 */
function normalizeProviderPoolConfig(pool: ProviderPoolConfig): ProviderPoolConfig {
  const lastIndex = new Map(pool.members.map((member, index) => [member.instanceId, index]));
  if (
    lastIndex.size === pool.members.length &&
    !pool.members.some((member) => member.identityHash !== undefined)
  ) {
    return pool;
  }
  return {
    ...pool,
    members: pool.members.flatMap((member, index) => {
      if (lastIndex.get(member.instanceId) !== index) return [];
      const { identityHash: _retired, ...rest } = member;
      return [rest];
    }),
  };
}

/** `normalizeProviderPoolConfig` for every stored pool; returns the same map when nothing changed. */
export function normalizeProviderPools(
  pools: ServerSettings["providerPools"],
): ServerSettings["providerPools"] {
  const entries = Object.entries(pools).map(
    ([poolId, pool]) => [poolId, normalizeProviderPoolConfig(pool)] as const,
  );
  return entries.every(([poolId, pool]) => pools[poolId as ProviderPoolId] === pool)
    ? pools
    : (Object.fromEntries(entries) as ServerSettings["providerPools"]);
}

/** Removes an instance from every pool, except `exceptPoolId`. */
export function removeInstanceFromProviderPools(
  pools: ServerSettings["providerPools"],
  instanceId: ProviderInstanceId,
  exceptPoolId?: ProviderPoolId,
): ServerSettings["providerPools"] {
  return Object.fromEntries(
    Object.entries(pools).flatMap(([poolId, pool]): Array<[string, ProviderPoolConfig]> => {
      const members = pool.members.filter((member) => member.instanceId !== instanceId);
      if (poolId === exceptPoolId || members.length === pool.members.length) {
        return [[poolId, pool]];
      }
      // An emptied built-in pool stays as an override, or it would come back as an implicit pool.
      return members.length > 0 || isImplicitPoolId(poolId) ? [[poolId, { ...pool, members }]] : [];
    }),
  ) as ServerSettings["providerPools"];
}

/**
 * Merges an incoming `providerPools` settings patch into existing pools while preserving v2
 * additive fields (`tier`, `snapBackMode`, `allowCrossZoneSpillover`) when an
 * older mobile client writes back a v1-decoded pool object (D14 wire-compat protection).
 */
export function mergeProviderPoolsPreservingV2(
  current: ServerSettings["providerPools"],
  patch: Readonly<Record<string, ProviderPoolConfig | null>>,
): ServerSettings["providerPools"] {
  const next: Record<string, ProviderPoolConfig> = { ...current };
  for (const [poolId, patched] of Object.entries(patch)) {
    if (patched === null) {
      delete next[poolId];
      continue;
    }
    const incoming = normalizeProviderPoolConfig(patched);
    const existing = Object.hasOwn(current, poolId) ? current[poolId as ProviderPoolId] : undefined;
    if (existing === undefined) {
      next[poolId] = {
        ...incoming,
        members: incoming.members.map((member) =>
          member.tier !== undefined ? { ...member, role: legacyRoleForTier(member.tier) } : member,
        ),
      };
      continue;
    }
    const existingById = new Map(existing.members.map((member) => [member.instanceId, member]));
    const mergedMembers = incoming.members.map((incomingMember) => {
      const prior = existingById.get(incomingMember.instanceId);
      let resolvedTier = incomingMember.tier;
      if (resolvedTier === undefined && prior?.tier !== undefined) {
        // Legacy client omitted `tier`: preserve prior tier unless the user explicitly changed `role`.
        if (incomingMember.role === legacyRoleForTier(prior.tier)) {
          resolvedTier = prior.tier;
        } else {
          resolvedTier = resolveMemberTier({ role: incomingMember.role });
        }
      }
      return {
        ...incomingMember,
        ...(resolvedTier === undefined
          ? {}
          : { tier: resolvedTier, role: legacyRoleForTier(resolvedTier) }),
      };
    });
    next[poolId] = {
      ...incoming,
      ...(incoming.snapBackMode === undefined && existing.snapBackMode !== undefined
        ? { snapBackMode: existing.snapBackMode }
        : {}),
      ...(incoming.allowCrossZoneSpillover === undefined &&
      existing.allowCrossZoneSpillover !== undefined
        ? { allowCrossZoneSpillover: existing.allowCrossZoneSpillover }
        : {}),
      members: mergedMembers,
    };
  }
  return next as ServerSettings["providerPools"];
}

function slugifyCustomPoolId(
  label: string,
  taken: ReadonlySet<string>,
  driver: ProviderDriverKind,
): ProviderPoolId {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .split("-")
    .filter((segment) => segment.length > 0)
    .join("-");
  const base = /^[a-z]/u.test(slug)
    ? slug.slice(0, 56)
    : `${driver}-${slug || "pool"}`.slice(0, 56);
  if (!taken.has(base)) return ProviderPoolId.make(base);
  for (let i = 2; ; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, Math.max(1, 56 - suffix.length))}${suffix}`;
    if (!taken.has(candidate)) return ProviderPoolId.make(candidate);
  }
}

/** Whether `provider` would be a pool member once it is enabled, installed or signed in. */
function couldJoinAutoPool(provider: ServerProvider): boolean {
  return (
    provider.auth.status !== "authenticated" ||
    isProviderEligibleForAutoPool({
      ...provider,
      enabled: true,
      installed: true,
      availability: "available",
    })
  );
}

/**
 * Pure atomic pool mutation reducer shared by the server `provider.mutatePool` RPC and
 * desktop/mobile 0ms optimistic UI overlays. A mutation that cannot apply leaves the pools
 * unchanged and says why in `rejected`.
 */
export function applyProviderPoolMutation(input: {
  readonly providerPools: ServerSettings["providerPools"];
  readonly mutation: ProviderPoolMutationInput;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
}): {
  readonly poolId: ProviderPoolId;
  readonly pool: ProviderPoolConfig | null;
  readonly providerPools: ServerSettings["providerPools"];
  readonly rejected?: string;
} {
  const { mutation } = input;
  const pools = normalizeProviderPools(input.providerPools);
  const providerById = new Map(
    (input.providers ?? []).map((provider) => [provider.instanceId, provider]),
  );
  const storedPool = (poolId: ProviderPoolId): ProviderPoolConfig | undefined =>
    Object.hasOwn(pools, poolId) ? pools[poolId] : undefined;

  const save = (
    poolId: ProviderPoolId,
    pool: ProviderPoolConfig,
    base: ServerSettings["providerPools"] = pools,
  ) => ({ poolId, pool, providerPools: { ...base, [poolId]: pool } });
  const drop = (poolId: ProviderPoolId) => {
    const { [poolId]: _dropped, ...providerPools } = pools;
    return { poolId, pool: null, providerPools };
  };
  const reject = (poolId: ProviderPoolId, rejected: string) => ({
    poolId,
    pool: storedPool(poolId) ?? null,
    providerPools: pools,
    rejected,
  });
  const WRONG_PROVIDER = "This account belongs to another provider, so it cannot join this pool.";
  const isWrongDriver = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const provider = providerById.get(instanceId);
    return provider !== undefined && provider.driver !== driver;
  };

  const ensureExplicitPool = (poolId: ProviderPoolId): ProviderPoolConfig | undefined => {
    const existing = storedPool(poolId);
    if (existing !== undefined || input.providers === undefined) return existing;
    const implicit = resolveEffectiveProviderPools({
      settings: { providerPools: pools, projectSettingsOverrides: {} },
      providers: input.providers,
    }).find((candidate) => candidate.poolId === poolId);
    if (implicit === undefined) return undefined;
    // Accounts that are not ready yet join too: once stored, the pool no longer picks them up.
    const managed = implicit.members.some((member) => member.provider.managedPool !== undefined);
    const known = new Set([
      ...implicit.members.map((member) => member.instanceId),
      ...Object.values(pools).flatMap((pool) => pool.members.map((member) => member.instanceId)),
    ]);
    const identities = new Set(implicit.members.map((member) => member.identityKey));
    const notReady = input.providers.filter(
      (provider) =>
        provider.driver === implicit.driver &&
        (provider.managedPool !== undefined) === managed &&
        !known.has(provider.instanceId) &&
        !identities.has(providerAccountIdentityKey(provider)) &&
        !isDeletedOptInPlaceholder(provider, input.providerInstances) &&
        couldJoinAutoPool(provider),
    );
    return {
      driver: implicit.driver,
      label: TrimmedNonEmptyString.make(implicit.label),
      mode: implicit.mode,
      autoFailover: implicit.autoFailover,
      softReservePercent: implicit.softReservePercent,
      preferSameEgressZone: implicit.preferSameEgressZone,
      allowCrossZoneSpillover: implicit.allowCrossZoneSpillover,
      members: [...implicit.members, ...notReady].map(({ instanceId }) => ({
        instanceId,
        role: legacyRoleForTier("balanced"),
        tier: "balanced",
      })),
    };
  };

  if (mutation.op === "createPool") {
    const poolId =
      mutation.poolId ??
      slugifyCustomPoolId(mutation.label, new Set(Object.keys(pools)), mutation.driver);
    if (storedPool(poolId) !== undefined) {
      return reject(poolId, "A pool with this ID already exists.");
    }
    const requested = mutation.members ?? [];
    if (requested.some((entry) => isWrongDriver(entry.instanceId, mutation.driver))) {
      return reject(poolId, WRONG_PROVIDER);
    }
    const created = normalizeProviderPoolConfig({
      driver: mutation.driver,
      label: mutation.label,
      mode: "balanced_headroom",
      autoFailover: mutation.autoFailover ?? true,
      preferSameEgressZone: true,
      allowCrossZoneSpillover: mutation.allowCrossZoneSpillover ?? false,
      ...(mutation.snapBackMode === undefined ? {} : { snapBackMode: mutation.snapBackMode }),
      members: requested.map((entry) => {
        const tier = resolveMemberTier(
          { role: "primary", ...(entry.tier === undefined ? {} : { tier: entry.tier }) },
          { isManagedClaude: providerById.get(entry.instanceId)?.managedPool !== undefined },
        );
        return {
          instanceId: entry.instanceId,
          role: legacyRoleForTier(tier),
          tier,
          ...(entry.maxConcurrentRuns === undefined
            ? {}
            : { maxConcurrentRuns: entry.maxConcurrentRuns }),
        };
      }),
    });
    return save(
      poolId,
      created,
      created.members.reduce(
        (current, member) => removeInstanceFromProviderPools(current, member.instanceId),
        pools,
      ),
    );
  }

  const base = ensureExplicitPool(mutation.poolId);

  if (mutation.op === "deletePool") {
    // Without an empty override a built-in pool would come straight back with every member active.
    return base !== undefined && isImplicitPoolId(mutation.poolId)
      ? save(mutation.poolId, { ...base, members: [] })
      : drop(mutation.poolId);
  }

  if (base === undefined) {
    return reject(mutation.poolId, "This pool no longer exists.");
  }

  if (mutation.op === "updatePoolPolicy") {
    const { label: _prevLabel, softReservePercent: _prevSoftReserve, ...rest } = base;
    const nextLabel = mutation.label === undefined ? base.label : (mutation.label ?? undefined);
    const nextSoftReserve =
      mutation.softReservePercent === undefined
        ? base.softReservePercent
        : (mutation.softReservePercent ?? undefined);
    return save(mutation.poolId, {
      ...rest,
      ...(nextLabel === undefined ? {} : { label: nextLabel }),
      ...(nextSoftReserve === undefined ? {} : { softReservePercent: nextSoftReserve }),
      ...(mutation.mode === undefined ? {} : { mode: mutation.mode }),
      ...(mutation.autoFailover === undefined ? {} : { autoFailover: mutation.autoFailover }),
      ...(mutation.preferSameEgressZone === undefined
        ? {}
        : { preferSameEgressZone: mutation.preferSameEgressZone }),
      ...(mutation.allowCrossZoneSpillover === undefined
        ? {}
        : { allowCrossZoneSpillover: mutation.allowCrossZoneSpillover }),
      ...(mutation.snapBackMode === undefined ? {} : { snapBackMode: mutation.snapBackMode }),
    });
  }

  if (mutation.op === "reorderMembers") {
    const byId = new Map(base.members.map((member) => [member.instanceId, member]));
    const ordered = [...new Set(mutation.orderedInstanceIds)].flatMap((instanceId) => {
      const member = byId.get(instanceId);
      byId.delete(instanceId);
      return member === undefined ? [] : [member];
    });
    return save(mutation.poolId, { ...base, members: [...ordered, ...byId.values()] });
  }

  const managed = base.members.some(
    (member) => providerById.get(member.instanceId)?.managedPool !== undefined,
  );
  const allowedTier = (tier: ProviderPoolMemberTier): ProviderPoolMemberTier =>
    managed && tier === "burn_first" ? "balanced" : tier;
  // Member edits never change `mode`: Burn First ranks first by tier alone.
  const saveMembers = (
    members: ReadonlyArray<ProviderPoolMemberConfig>,
    others: ServerSettings["providerPools"] = pools,
  ) =>
    save(
      mutation.poolId,
      {
        ...base,
        ...(base.snapBackMode === undefined &&
        members.some((member) => resolveMemberTier(member) === "burn_first")
          ? { snapBackMode: "next_turn" }
          : {}),
        members,
      },
      others,
    );
  const existingIndex = base.members.findIndex(
    (member) => member.instanceId === mutation.instanceId,
  );
  const existing = base.members[existingIndex];

  if (mutation.op === "removeMember") {
    const members = base.members.filter((member) => member.instanceId !== mutation.instanceId);
    return members.length > 0 || isImplicitPoolId(mutation.poolId)
      ? save(mutation.poolId, { ...base, members })
      : drop(mutation.poolId);
  }

  if (mutation.op === "enrollMember" && existing === undefined) {
    if (isWrongDriver(mutation.instanceId, base.driver)) {
      return reject(mutation.poolId, WRONG_PROVIDER);
    }
    const provider = providerById.get(mutation.instanceId);
    const duplicate =
      provider === undefined
        ? undefined
        : base.members
            .map((member) => providerById.get(member.instanceId))
            .find(
              (member) =>
                member !== undefined &&
                isProviderEligibleForAutoPool(member) &&
                providerAccountIdentityKey(member) === providerAccountIdentityKey(provider),
            );
    if (duplicate !== undefined) {
      return reject(
        mutation.poolId,
        `This account is already in the pool as ${duplicate.displayName ?? duplicate.instanceId}.`,
      );
    }
    const tier = allowedTier(mutation.tier ?? "balanced");
    return saveMembers(
      [
        ...base.members,
        {
          instanceId: mutation.instanceId,
          role: legacyRoleForTier(tier),
          tier,
          ...(mutation.maxConcurrentRuns === undefined
            ? {}
            : { maxConcurrentRuns: mutation.maxConcurrentRuns }),
        },
      ],
      // An account belongs to one pool; routing would otherwise pick whichever is stored first.
      removeInstanceFromProviderPools(pools, mutation.instanceId, mutation.poolId),
    );
  }

  if (existing === undefined) {
    return reject(mutation.poolId, "This account is no longer in the pool.");
  }

  const tier = mutation.tier === undefined ? existing.tier : allowedTier(mutation.tier);
  const { maxConcurrentRuns: previousMax, ...rest } = existing;
  const requestedMax = mutation.op === "setMemberTier" ? undefined : mutation.maxConcurrentRuns;
  const maxConcurrentRuns = requestedMax === undefined ? previousMax : (requestedMax ?? undefined);
  const updated: ProviderPoolMemberConfig = {
    ...rest,
    ...(tier === undefined ? {} : { tier, role: legacyRoleForTier(tier) }),
    ...(maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns }),
  };
  const members = base.members.filter((member) => member !== existing);
  const targetIndex =
    mutation.op === "setMemberTier" && mutation.targetIndex !== undefined
      ? Math.min(members.length, mutation.targetIndex)
      : existingIndex;
  members.splice(targetIndex, 0, updated);
  return saveMembers(members);
}
