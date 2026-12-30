import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as DateTime from "effect/DateTime";
import { type ProjectId, TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import { ProviderDriverKind, type ProviderInstanceId } from "@onicode/contracts/providerInstance";
import {
  ProviderPoolId,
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
  type ThreadAccountRouting,
} from "@onicode/contracts/providerPool";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@onicode/contracts/server";
import {
  isUnconfiguredDefaultInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@onicode/contracts/settings";

import {
  bindingUsageWindows,
  exhaustedUsageWindow,
  isUsageWindowExhaustedPercent,
} from "./usageLimits.ts";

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

/** Marks with this scope prefix close one model of an account, not the account. */
export const MODEL_MARK_SCOPE_PREFIX = "model:";

export interface PoolHealthMemberView {
  readonly state: "open" | "closed";
  readonly kind?: ProviderPoolHealthMarkSummary["kind"] | undefined;
  readonly untilMs?: number | null | undefined;
  readonly authBroken?: boolean | undefined;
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

function legacyRoleForTier(tier: ProviderPoolMemberTier): ProviderPoolMemberRole {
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
    // Before the first gateway read a managed pool's server is unknown, and so is its account.
    Boolean(provider.managedPool?.serverUrl?.trim()) ||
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
    // Before the first gateway read a managed pool's server is unknown, and so is its account.
    Boolean(provider.managedPool?.serverUrl?.trim()) ||
    Boolean(provider.auth.email?.trim()) ||
    Boolean(provider.usageLimits?.credentialFingerprint?.trim())
  );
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

/** Usage moves slowly in a long window, so its reading stays good for a fifteenth of the window. */
function isWindowReadingStale(ageMs: number, durationMs: number): boolean {
  return ageMs > Math.max(FALLBACK_STALE_USAGE_MS, durationMs / 15);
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
  const exhaustedWin = exhaustedUsageWindow(provider, nowMs, model ?? null);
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
  const windows = bindingUsageWindows(provider, model, nowMs);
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
    if (!isWindowReadingStale(ageMs, durationMs)) allWindowsStale = false;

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
  /** Routing of a thread. The built-in pool it is Auto in stays while one account can still run. */
  readonly keptFor?: ThreadAccountRouting | null | undefined;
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
    const { keptFor } = input;
    const minMembers = keptFor?.mode === "auto" && keptFor.poolId === options.poolId ? 1 : 2;
    if (options.candidates.length < minMembers || Object.hasOwn(explicit, options.poolId)) return;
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
    if (members.length >= minMembers) {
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

/**
 * A thread's account as a member of its pool. A pool lists one instance per account, and a built-in
 * pool only accounts that are ready now; neither means that this one left the pool. An account the
 * project does not allow has.
 */
export function poolMemberForThread(
  pool: ResolvedProviderPool,
  provider: ServerProvider,
  isAllowed: boolean,
): ResolvedProviderPoolMember | undefined {
  const own = pool.members.find((member) => member.instanceId === provider.instanceId);
  if (own !== undefined || !isAllowed || provider.driver !== pool.driver) return own;
  const identityKey = providerAccountIdentityKey(provider);
  const { instanceId } = provider;
  const sameAccount = pool.members.find((member) => member.identityKey === identityKey);
  if (sameAccount !== undefined) return { ...sameAccount, instanceId, provider };
  return pool.isImplicit
    ? {
        instanceId,
        role: "primary",
        tier: "balanced",
        provider,
        identityKey,
        identityHash: computeProviderIdentityHash(identityKey),
      }
    : undefined;
}

/** Share of each window kept free for the workload; the pool's own limit is the interactive one. */
function sessionReservePercent(
  workload: ProviderPoolRoutingWorkload,
  softReservePercent: number,
): number {
  if (workload === "utility") return 2;
  const interactive = Math.max(1, Math.min(50, 100 - softReservePercent));
  return workload === "background" ? Math.min(50, interactive + 3) : interactive;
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
  const { member, headroom, activeRuns, nowMs, workload } = input;
  const capacityWeight = Math.max(1, member.provider.managedPool?.activeAccounts ?? 1);
  // Each active run projects its likely cost onto the binding windows, scaled by fleet size.
  const perRunSessionPct = workload === "utility" ? 1 : workload === "background" ? 15 : 12;
  const perRunWeeklyPct = workload === "utility" ? 0.2 : workload === "background" ? 3 : 2.5;

  const weekly = headroom.weeklyUsedPercent ?? null;
  // Providers that do not split their windows report one figure, which reads as the session's.
  const session = headroom.sessionUsedPercent ?? (weekly === null ? headroom.usedPercent : null);

  // Only measured usage crosses the limit; runs in flight just weigh accounts against each other.
  const aboveBarrier =
    (session !== null &&
      session >= 100 - sessionReservePercent(workload, input.softReservePercent)) ||
    (weekly !== null &&
      weekly >=
        100 -
          dynamicWeeklyReservePercent(
            headroom.weeklyResetsAtMs,
            nowMs,
            headroom.weeklyWindowDurationMs,
          ));

  const weeklyTimeLeft =
    headroom.weeklyResetsAtMs != null && Number.isFinite(headroom.weeklyResetsAtMs)
      ? headroom.weeklyResetsAtMs - nowMs
      : Infinity;
  const expiringWeeklyMs =
    member.provider.managedPool === undefined &&
    !aboveBarrier &&
    !headroom.stale &&
    weeklyTimeLeft > 0 &&
    weeklyTimeLeft <= WEEKLY_EXPIRING_HORIZON_MS &&
    (weekly === null ? 0 : 100 - weekly) >= WEEKLY_EXPIRING_MIN_REMAINING_PCT
      ? headroom.weeklyResetsAtMs!
      : null;

  const unprobedPenalty =
    headroom.usedPercent === null ? UNPROBED_COST_PENALTY : headroom.stale ? 0.35 : 0;
  const sessionPressure = hyperbolicBarrierPressure(
    ((session ?? 0) + (activeRuns * perRunSessionPct) / capacityWeight) / 100,
  );
  const weeklyPressure =
    weekly === null
      ? 0
      : hyperbolicBarrierPressure((weekly + (activeRuns * perRunWeeklyPct) / capacityWeight) / 100);
  return {
    aboveBarrier,
    expiringWeeklyMs,
    cost: Math.max(sessionPressure, weeklyPressure) / Math.sqrt(capacityWeight) + unprobedPenalty,
  };
}

function parseMarkUntilMs(until: string | undefined): number | null {
  if (until === undefined) return null;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A mark closes its account until its deadline. Crash and outage marks of older servers do not. */
export function isProjectedClosedMarkActive(
  mark: ProviderPoolHealthMarkSummary,
  nowMs: number,
): boolean {
  if (mark.state !== "closed") return false;
  if (mark.kind === "spawn_crash" || mark.kind === "circuit_open") return false;
  const untilMs = parseMarkUntilMs(mark.until);
  return untilMs === null || untilMs > nowMs;
}

/**
 * What an account's marks mean for one meter scope. `null` asks about the account as a whole.
 * The server's router and every client read marks through this function.
 */
export function poolHealthViewFromMarks(
  marks: ReadonlyArray<ProviderPoolHealthMarkSummary>,
  scope: string | null,
  nowMs: number,
): PoolHealthMemberView | undefined {
  const active = marks.filter((mark) => isProjectedClosedMarkActive(mark, nowMs));
  if (active.length === 0) return undefined;
  const unavailableModels = new Set(
    active.flatMap((mark) =>
      mark.scope.startsWith(MODEL_MARK_SCOPE_PREFIX)
        ? [mark.scope.slice(MODEL_MARK_SCOPE_PREFIX.length)]
        : [],
    ),
  );
  const models = unavailableModels.size === 0 ? {} : { unavailableModels };
  const auth = active.find((mark) => mark.kind === "auth_broken");
  if (auth !== undefined) {
    return {
      state: "closed",
      kind: "auth_broken",
      untilMs: parseMarkUntilMs(auth.until),
      authBroken: true,
      ...models,
    };
  }
  let latest: ProviderPoolHealthMarkSummary | undefined;
  for (const mark of active) {
    if (mark.scope.startsWith(MODEL_MARK_SCOPE_PREFIX)) continue;
    if (scope !== null && mark.scope !== "*" && mark.scope !== scope) continue;
    if (
      latest === undefined ||
      (parseMarkUntilMs(mark.until) ?? Infinity) > (parseMarkUntilMs(latest.until) ?? Infinity)
    ) {
      latest = mark;
    }
  }
  if (latest === undefined) {
    return unavailableModels.size === 0 ? undefined : { state: "open", ...models };
  }
  return {
    state: "closed",
    kind: latest.kind,
    untilMs: parseMarkUntilMs(latest.until),
    ...models,
  };
}

export function derivePoolHealthViewFromProvider(
  provider: ServerProvider,
  scope: string | null,
  nowMs: number,
): PoolHealthMemberView | undefined {
  return poolHealthViewFromMarks(provider.poolHealth ?? [], scope, nowMs);
}

/** Why an account cannot take a run now. */
export type PoolMemberBlock =
  | "paused"
  | "disabled"
  | "signed_out"
  | "not_ready"
  | "model"
  | "refused"
  | "exhausted"
  | "overage"
  | "at_capacity";

/**
 * Blocks that also move a thread off its account. The others only keep new work away: a full
 * account keeps the threads it has, and a status that has not loaded yet proves nothing.
 */
const EVICTING_BLOCKS: ReadonlySet<PoolMemberBlock> = new Set([
  "paused",
  "disabled",
  "signed_out",
  "model",
  "refused",
  "exhausted",
  "overage",
]);

export function poolMemberBlock(input: {
  readonly member: ResolvedProviderPoolMember;
  readonly driver: ProviderDriverKind;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly activeRuns?: number | undefined;
  readonly headroom?: ProviderHeadroomSnapshot | undefined;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
}): PoolMemberBlock | null {
  const { member, model, nowMs } = input;
  const { provider } = member;
  if (member.tier === "paused") return "paused";
  if (!provider.enabled || !provider.installed || !isProviderAvailable(provider)) return "disabled";
  if (provider.auth.status === "unauthenticated") return "signed_out";
  if (!isProviderEligibleForAutoPool(provider)) return "not_ready";
  if (!providerSupportsModel(provider, model)) return "model";
  const health =
    input.healthByIdentity !== undefined
      ? input.healthByIdentity.get(member.identityKey)
      : derivePoolHealthViewFromProvider(
          provider,
          poolMeterScopeForModel(input.driver, provider, model),
          nowMs,
        );
  if (health?.state === "closed") return "refused";
  if (model !== undefined && health?.unavailableModels?.has(model)) return "model";
  const headroom = input.headroom ?? providerHeadroom(provider, nowMs, model);
  if (headroom.exhausted) return "exhausted";
  // Past its plan this account would bill per token.
  if (
    member.tier === "burn_first" &&
    !providerAllowsFullBurn(provider) &&
    !headroom.stale &&
    (headroom.usedPercent ?? 0) >= OVERAGE_SAFE_CAP_PERCENT
  ) {
    return "overage";
  }
  if (
    member.maxConcurrentRuns !== undefined &&
    (input.activeRuns ?? 0) >= member.maxConcurrentRuns
  ) {
    return "at_capacity";
  }
  return null;
}

export function poolBlockEvicts(block: PoolMemberBlock | null): boolean {
  return block !== null && EVICTING_BLOCKS.has(block);
}

/** Automatic routing leaves a Managed Claude egress zone only when the pool allows it. */
function poolZoneLock(
  pool: ResolvedProviderPool,
  preferredEgressZone: string | undefined,
): string | undefined {
  if (pool.allowCrossZoneSpillover || !preferredEgressZone) return undefined;
  const zones = new Set(
    pool.members.flatMap((member) => member.provider.managedPool?.egressZone || []),
  );
  return zones.size >= 2 ? preferredEgressZone : undefined;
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
  readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
}): ReadonlyArray<RankedPoolCandidate> {
  const { pool, model, nowMs, purpose } = input;
  const workload: ProviderPoolRoutingWorkload =
    input.workload ??
    (purpose === "utility" ? "utility" : purpose === "delegate" ? "background" : "interactive");
  // Manual one-click `recovery` suggestions may still offer another zone (flagged by the caller).
  const zoneLock =
    purpose === "recovery" ? undefined : poolZoneLock(pool, input.preferredEgressZone);
  const preferSameZone = pool.preferSameEgressZone && Boolean(input.preferredEgressZone);

  interface SortEntry {
    readonly order: number;
    readonly candidate: RankedPoolCandidate;
    readonly expiringWeeklyMs: number | null;
    readonly cost: number;
  }
  const ranked: Array<SortEntry> = [];

  for (const [order, member] of pool.members.entries()) {
    // Utility calls (titles, commit messages, compaction helpers) never touch Reserve accounts.
    if (workload === "utility" && member.tier === "reserve") continue;
    if (input.excludedInstanceIds?.has(member.instanceId)) continue;
    if (purpose === "recovery" && member.instanceId === input.currentInstanceId) continue;

    const memberZone = member.provider.managedPool?.egressZone;
    if (zoneLock !== undefined && memberZone !== undefined && memberZone !== zoneLock) continue;

    const headroom = providerHeadroom(member.provider, nowMs, model);
    const activeRuns = input.activeRunsByInstance?.get(member.instanceId) ?? 0;
    if (
      poolMemberBlock({
        member,
        driver: pool.driver,
        model,
        nowMs,
        activeRuns,
        headroom,
        healthByIdentity: input.healthByIdentity,
      }) !== null
    ) {
      continue;
    }

    const barrier = evaluateBalancedBarrier({
      member,
      headroom,
      activeRuns,
      nowMs,
      workload,
      softReservePercent: pool.softReservePercent,
    });
    // Without a recent reading an account that could bill per token is not burned to the end.
    const burnsFirst =
      member.tier === "burn_first" &&
      (providerAllowsFullBurn(member.provider) ||
        (headroom.usedPercent !== null && !headroom.stale));
    const { aboveBarrier } = barrier;
    let tierClass: number;
    let reasonCode: ProviderPoolDecisionReason;
    if (burnsFirst) {
      tierClass = 0;
      reasonCode = "burn_first";
    } else if (member.tier === "reserve") {
      tierClass = aboveBarrier ? 4 : 2;
      reasonCode = "reserve_spillover";
    } else {
      tierClass = aboveBarrier ? 3 : 1;
      reasonCode = aboveBarrier
        ? "balanced_salvage"
        : barrier.expiringWeeklyMs !== null
          ? "balanced_expiring_quota"
          : "balanced_headroom";
    }

    ranked.push({
      order,
      expiringWeeklyMs: barrier.expiringWeeklyMs,
      cost: barrier.cost,
      candidate: {
        member,
        headroom,
        activeRuns,
        sameZone: memberZone !== undefined && memberZone === input.preferredEgressZone,
        aboveSoftReserve: !burnsFirst && aboveBarrier,
        tierClass,
        reasonCode,
        score:
          tierClass === 0
            ? 1000 - order
            : Math.round((100 / (1 + Math.max(0, barrier.cost))) * 100) / 100,
      },
    });
  }

  // The cheapest cost per class is fixed before sorting, so accounts that are about as free as
  // each other compare consistently.
  const minCostByTier = new Map<number, number>();
  for (const { candidate, cost } of ranked) {
    minCostByTier.set(
      candidate.tierClass,
      Math.min(minCostByTier.get(candidate.tierClass) ?? Infinity, cost),
    );
  }
  const prefersZoneInBalanced =
    purpose === "failover" || purpose === "recovery" || purpose === "next_turn";

  ranked.sort((left, right) => {
    const a = left.candidate;
    const b = right.candidate;
    if (a.tierClass !== b.tierClass) return a.tierClass - b.tierClass;
    // Burn First: the user's order always wins.
    if (a.tierClass === 0) return left.order - right.order;

    const reserve = a.tierClass === 2 || a.tierClass === 4;
    if (preferSameZone && a.sameZone !== b.sameZone && (reserve || prefersZoneInBalanced)) {
      return a.sameZone ? -1 : 1;
    }
    if (reserve) return left.order - right.order;

    // Weekly quota that is about to be lost goes first.
    if (left.expiringWeeklyMs !== right.expiringWeeklyMs) {
      return (left.expiringWeeklyMs ?? Infinity) - (right.expiringWeeklyMs ?? Infinity);
    }
    const nearMin = (minCostByTier.get(a.tierClass) ?? 0) + SHORTLIST_SCORE_EPSILON;
    const leftNear = left.cost <= nearMin;
    if (leftNear !== right.cost <= nearMin) return leftNear ? -1 : 1;
    if (!leftNear && left.cost !== right.cost) return left.cost - right.cost;
    if (a.activeRuns !== b.activeRuns) return a.activeRuns - b.activeRuns;
    // Equally free accounts follow the order the user gave them.
    return left.order - right.order;
  });

  return ranked.map((entry) => entry.candidate);
}

/** After a switch, a thread stays where it is for this long unless its account stops working. */
export const ACCOUNT_SWITCH_COOLDOWN_MS = 30 * MINUTE_MS;
/** A thread returns only to an account this far below its limit, so it does not bounce back. */
const RETURN_MARGIN_PERCENT = 10;
const TIER_RANK: Record<ProviderPoolMemberTier, number> = {
  burn_first: 0,
  balanced: 1,
  reserve: 2,
  paused: 3,
};

export type ThreadAccountDecision =
  | {
      readonly move: false;
      readonly reasonCode: ProviderPoolDecisionReason;
      readonly suggestBanner: boolean;
    }
  | {
      readonly move: true;
      readonly forced: boolean;
      readonly candidate: RankedPoolCandidate;
      readonly reasonCode: ProviderPoolDecisionReason;
    };

/**
 * Whether an idle Auto thread changes account before its next turn. It always leaves an account
 * that cannot run it, and otherwise moves only to a better account that has room to spare, when
 * the last switch is long enough ago and the move costs neither a warm prompt cache nor context.
 */
export function decideThreadAccount(input: {
  readonly pool: ResolvedProviderPool;
  /** Ranked accounts that can take a run now. */
  readonly ranked: ReadonlyArray<RankedPoolCandidate>;
  readonly currentInstanceId: ProviderInstanceId;
  /** The block on the current account; `"removed"` once it left the pool. */
  readonly currentBlock: PoolMemberBlock | "removed" | null;
  readonly nowMs: number;
  readonly lastSwitchAtMs?: number | null | undefined;
  readonly promptCacheWarm: boolean;
  /** Whether the account can continue this thread's own provider session. */
  readonly continuesNatively: (instanceId: ProviderInstanceId) => boolean;
  /** Whether a handoff to a new session carries the whole conversation. */
  readonly handoffKeepsContext: boolean;
  /** The current session still runs agents or commands that a move would end. */
  readonly mustKeepSession?: boolean | undefined;
}): ThreadAccountDecision {
  const { pool, currentInstanceId, nowMs } = input;
  const stay = (
    reasonCode: ProviderPoolDecisionReason,
    suggestBanner = false,
  ): ThreadAccountDecision => ({ move: false, reasonCode, suggestBanner });
  const others = input.ranked.filter((entry) => entry.member.instanceId !== currentInstanceId);

  if (input.currentBlock === "removed" || poolBlockEvicts(input.currentBlock)) {
    const candidate = others[0];
    return candidate === undefined
      ? stay("exhausted")
      : { move: true, forced: true, candidate, reasonCode: candidate.reasonCode };
  }

  const current = input.ranked.find((entry) => entry.member.instanceId === currentInstanceId);
  const best = input.ranked[0];
  if (current === undefined || best === undefined || best === current) {
    return stay(
      input.promptCacheWarm ? "warm_cache_kept" : (current?.reasonCode ?? "warm_cache_kept"),
    );
  }

  if (input.mustKeepSession === true) return stay("warm_cache_kept");

  const tierGap = TIER_RANK[best.member.tier] - TIER_RANK[current.member.tier];
  const betterTier = tierGap < 0 || (best.tierClass === 0 && current.tierClass === 0);
  const relievesStrain = current.aboveSoftReserve && best.tierClass < current.tierClass;
  if (!betterTier && !relievesStrain) return stay("warm_cache_kept");

  const used = best.headroom.usedPercent;
  const hasMargin =
    !best.aboveSoftReserve &&
    (used === null || used <= pool.softReservePercent - RETURN_MARGIN_PERCENT);
  if (!hasMargin) return stay("warm_cache_kept");
  const toBurnFirst = best.tierClass === 0;
  if (toBurnFirst && pool.snapBackMode !== "next_turn") return stay("warm_cache_kept", true);
  if (input.lastSwitchAtMs != null && nowMs - input.lastSwitchAtMs < ACCOUNT_SWITCH_COOLDOWN_MS) {
    return stay("warm_cache_kept");
  }

  const native = input.continuesNatively(best.member.instanceId);
  if (!native && input.promptCacheWarm) return stay("warm_cache_kept");
  if (!native && !input.handoffKeepsContext) return stay("warm_cache_kept", betterTier);
  return {
    move: true,
    forced: false,
    candidate: best,
    reasonCode: toBurnFirst
      ? native
        ? "snap_back_delta"
        : "snap_back_burn_first"
      : best.reasonCode,
  };
}

/** The first moment any account of the pool can run this model again, when none can now. */
export function earliestPoolResetAt(input: {
  readonly pool: ResolvedProviderPool;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly preferredEgressZone?: string | undefined;
  readonly healthByIdentity?: ReadonlyMap<string, PoolHealthMemberView> | undefined;
}): { readonly resetsAt: string; readonly instanceId: ProviderInstanceId } | null {
  const { pool, model, nowMs } = input;
  const zoneLock = poolZoneLock(pool, input.preferredEgressZone);
  let earliest: { readonly resetMs: number; readonly instanceId: ProviderInstanceId } | null = null;
  for (const member of pool.members) {
    if (member.tier === "paused") continue;
    if (!isProviderEligibleForAutoPool(member.provider)) continue;
    if (!providerSupportsModel(member.provider, model)) continue;
    const memberZone = member.provider.managedPool?.egressZone;
    if (zoneLock !== undefined && memberZone !== undefined && memberZone !== zoneLock) continue;
    const health =
      input.healthByIdentity !== undefined
        ? input.healthByIdentity.get(member.identityKey)
        : derivePoolHealthViewFromProvider(
            member.provider,
            poolMeterScopeForModel(pool.driver, member.provider, model),
            nowMs,
          );
    // Signing in, not time, brings this account back.
    if (health?.authBroken) continue;
    if (model !== undefined && health?.unavailableModels?.has(model)) continue;
    const headroom = providerHeadroom(member.provider, nowMs, model);
    // Every blocking deadline has to pass, and a window that is not spent blocks nothing.
    const deadlines = [
      headroom.exhausted ? Date.parse(headroom.unblocksAt ?? headroom.resetsAt ?? "") : Number.NaN,
      health?.state === "closed" ? (health.untilMs ?? Number.NaN) : Number.NaN,
    ].filter((deadline) => deadline > nowMs);
    if (deadlines.length === 0) continue;
    const resetMs = Math.max(...deadlines);
    if (earliest === null || resetMs < earliest.resetMs) {
      earliest = { resetMs, instanceId: member.instanceId };
    }
  }
  return earliest === null
    ? null
    : {
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(earliest.resetMs)),
        instanceId: earliest.instanceId,
      };
}

export interface BurnFirstSnapBackSuggestion {
  readonly targetMember: ResolvedProviderPoolMember;
  readonly currentMember: ResolvedProviderPoolMember;
  readonly headroomPercent: number | null;
  readonly stale: boolean;
}

/**
 * Recommends switching an Auto thread back to a recovered Burn First account only when the
 * target can take a run now under the ranking rules of `rankPoolMembers` and shows quota left.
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
