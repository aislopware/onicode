import type { EnvironmentId, ProjectId } from "@onicode/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@onicode/contracts/model";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolHealthMarkSummary,
  ProviderPoolId,
  ProviderPoolMemberTier,
  ThreadAccountRouting,
} from "@onicode/contracts/providerPool";
import type {
  UsageLimitsReport,
  ProviderConsumeResetCreditInput,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@onicode/contracts/providerUsageLimits";
import {
  type ServerProviderSlashCommand,
  type ServerProvider,
  type ServerProviderManagedPool,
  isProviderAvailable,
} from "@onicode/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@onicode/contracts/settings";

import * as DateTime from "effect/DateTime";

import { isMachineLocalUrlHost } from "./hostClassification.ts";
import {
  findPoolForInstance,
  isProjectedClosedMarkActive,
  rankPoolMembers,
  resolveEffectiveProviderPools,
} from "./providerPools.ts";

const MINUTE = 60_000;

/**
 * Utilization at or above 99.5% leaves under 0.5% remaining (displayed as 0% left / 100% used)
 * and is treated as exhausted so floating-point residuals (e.g. `remaining_fraction: 0.0004`)
 * never leave an account stuck in `{ exhausted: false, headroomPercent: 0 }`.
 */
const EXHAUSTED_USED_PERCENT = 99.5;

export function isUsageWindowExhaustedPercent(usedPercent: number | null | undefined): boolean {
  return (
    typeof usedPercent === "number" &&
    Number.isFinite(usedPercent) &&
    usedPercent >= EXHAUSTED_USED_PERCENT
  );
}

// Seat-based Codex plans spend credits only after their plan windows. An empty
// credit balance is a hard limit only on plans without those windows.
export function planUsageWindows(
  driver: string | undefined,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
) {
  return driver === "codex" && windows.some(({ id }) => id === "primary" || id === "secondary")
    ? windows.filter(({ id }) => id !== "individual")
    : windows;
}

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

export function claudeScopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;
  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
) {
  const windows = planUsageWindows(provider?.driver, provider?.usageLimits?.windows ?? []);
  const exhausted = windows.filter(
    (window) =>
      window.overageAllowed !== true &&
      isUsageWindowExhaustedPercent(window.usedPercent) &&
      (model == null || window.modelIds === undefined || window.modelIds.includes(model)) &&
      (model == null ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  // Extra spend is a fallback when the subscription includes rolling plan allowances.
  const claudeHasPlanWindows =
    provider?.driver === "claudeAgent" &&
    windows.some(
      (window) =>
        window.id === "five_hour" ||
        window.id === "seven_day" ||
        window.id.startsWith("seven_day_") ||
        window.kind === "session" ||
        window.kind === "weekly",
    );
  const activeExhausted = claudeHasPlanWindows
    ? exhausted.filter((window) => window.id !== "monthly_spend")
    : exhausted;
  if (model === undefined) return activeExhausted[0];
  // A null model asks when the first usable pool reopens for the account.
  // Within a pool, every exhausted window must reset before it is usable.
  if (model === null) {
    const limits = activeExhausted
      .filter((window) => !window.modelIds && !window.providerIds)
      .sort((a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0));
    switch (provider?.driver) {
      case "claudeAgent":
        return limits.find(({ id }) => !id.startsWith("seven_day_"));
      case "cursor":
        if (
          !windows.some(({ id }) => id === "apiPercentUsed") ||
          !windows.some(({ id }) => id === "autoPercentUsed")
        )
          return limits.find(({ id }) => id === "totalPercentUsed");
        return limits.filter(({ id }) => id === "apiPercentUsed" || id === "autoPercentUsed")[1];
      case "antigravity": {
        const requiredPools =
          windows.some(({ id }) => id.startsWith("gemini-")) &&
          windows.some(({ id }) => id.startsWith("3p-"))
            ? 2
            : 1;
        const pools = new Set<string>();
        return limits.find(({ id }) => {
          const pool = /^(gemini|3p)-/.exec(id)?.[1];
          if (!pool) return true;
          pools.add(pool);
          return pools.size === requiredPools;
        });
      }
      default:
        return limits[0];
    }
  }
  switch (provider?.driver) {
    case "claudeAgent":
      return activeExhausted.find((window) => windowLimitsModel(window, model));
    case "cursor": {
      const hasAuto = windows.some((window) => window.id === "autoPercentUsed");
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      const total =
        !windows.some(({ id }) => id === "apiPercentUsed") ||
        !windows.some(({ id }) => id === "autoPercentUsed")
          ? exhausted.find((window) => window.id === "totalPercentUsed")
          : undefined;
      // Without an Auto window the API pool is the only one that can block an Auto model.
      const drawsFromAuto = hasAuto && /^(auto|default|grok|composer)/.test(model);
      return total ?? (drawsFromAuto ? auto && api : api);
    }
    case "antigravity": {
      // `agy usage` meters Gemini and Claude/GPT ("3p-") models in separate buckets.
      // A saved default is an alias of the model the instance advertises as its default.
      const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = slug.match(/^(gemini|claude|gpt)-/)?.[1];
      return exhausted.find((window) => {
        const pool = window.id.match(/^(gemini|3p)-/)?.[1];
        return (
          pool === undefined ||
          family === undefined ||
          (pool === "gemini") === (family === "gemini")
        );
      });
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return exhausted[0];
  }
}

/** A window whose reset has passed is unused until the next reading says otherwise. */
function currentUsedPercent(window: ServerProviderUsageWindow, nowMs: number): number {
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(resetMs) && resetMs <= nowMs ? 0 : window.usedPercent;
}

const highestUsedPercent = (windows: ReadonlyArray<ServerProviderUsageWindow>, nowMs: number) =>
  Math.max(0, ...windows.map((window) => currentUsedPercent(window, nowMs)));

/**
 * The windows that limit a turn on `model`, so headroom, meters and exhaustion count the same ones.
 * A window for another model or model family is left out: a spent Fable week does not limit Opus.
 * Without a model, returns what limits the account as a whole, which is what its least limited
 * model family can still use.
 */
export function bindingUsageWindows(
  provider: Pick<ServerProvider, "driver" | "models" | "usageLimits">,
  model: string | null | undefined,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const all = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []);
  const windows = all.filter((window) =>
    model == null
      ? window.modelIds === undefined && window.providerIds === undefined
      : (window.modelIds === undefined || window.modelIds.includes(model)) &&
        (window.providerIds === undefined ||
          window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  switch (provider.driver) {
    case "claudeAgent": {
      // Extra spend is a fallback when the subscription includes rolling plan allowances.
      const hasPlanWindows = all.some(
        ({ id, kind }) => id.startsWith("seven_day") || kind === "session" || kind === "weekly",
      );
      return windows.filter(
        (window) =>
          (window.id !== "monthly_spend" || !hasPlanWindows) &&
          windowLimitsModel(window, model ?? null),
      );
    }
    case "antigravity": {
      const meter = (window: ServerProviderUsageWindow) => /^(gemini|3p)-/.exec(window.id)?.[1];
      const boundBy = (pool: string) =>
        windows.filter((window) => (meter(window) ?? pool) === pool);
      if (model == null) {
        const pools = [...new Set(windows.flatMap((window) => meter(window) ?? []))];
        return (
          pools
            .map(boundBy)
            .sort(
              (left, right) => highestUsedPercent(left, nowMs) - highestUsedPercent(right, nowMs),
            )[0] ?? windows
        );
      }
      const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = /^(gemini|claude|gpt)-/.exec(slug)?.[1];
      return family === undefined ? windows : boundBy(family === "gemini" ? "gemini" : "3p");
    }
    case "cursor": {
      const only = (id: string) => windows.filter((window) => window.id === id);
      const api = only("apiPercentUsed");
      const auto = only("autoPercentUsed");
      if (api.length === 0 || auto.length === 0) {
        const total = only("totalPercentUsed");
        if (total.length > 0) return total;
      }
      // Auto models fall back to the API pool when the Auto pool is spent.
      if (model != null && !/^(auto|default|grok|composer)/.test(model)) return api;
      if (api.length === 0)
        return highestUsedPercent(auto, nowMs) < EXHAUSTED_USED_PERCENT ? auto : [];
      return auto.length > 0 && highestUsedPercent(auto, nowMs) <= highestUsedPercent(api, nowMs)
        ? auto
        : api;
    }
    case "opencode":
      return windows.filter(
        (window) =>
          model == null || !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    default:
      return windows;
  }
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly accountRouting?: ThreadAccountRouting | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null, accountRouting: input.accountRouting ?? null };
  if (!selection) return unchanged;
  const autoRouting = input.accountRouting?.mode === "auto";
  const pinnedRouting = input.accountRouting?.mode === "pinned";
  if (pinnedRouting) return unchanged;
  if (input.explicitSelection && !autoRouting) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(provider, input.now, selection.model);

  // Check pool routing first so one unified router handles both Auto pools and exhausted defaults.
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
            (provider === undefined || entry.driver === provider.driver),
        )
      : undefined) ?? findPoolForInstance(pools, selection.instanceId);
  const resolvedRouting: ThreadAccountRouting | null =
    input.accountRouting ??
    (pool && pool.mode !== "manual" ? { mode: "auto", poolId: pool.poolId } : null);
  const autoRoutingActive =
    pool !== undefined &&
    (input.accountRouting?.mode === "auto" ||
      (pool.mode !== "manual" && input.accountRouting?.mode !== "pinned"));
  if (autoRoutingActive) {
    const ranked = rankPoolMembers({
      pool,
      model: selection.model,
      nowMs: input.now,
      currentInstanceId: selection.instanceId,
      preferredEgressZone: provider?.managedPool?.egressZone,
      purpose: "new_thread",
    });
    const best = ranked[0];
    if (best && best.member.instanceId !== selection.instanceId) {
      const nextSelection: ModelSelection = {
        ...selection,
        instanceId: best.member.instanceId,
      };
      return {
        selection: nextSelection,
        accountRouting: resolvedRouting,
        fallback: window && provider ? { provider, resetsAt: window.resetsAt ?? null } : null,
      };
    }
    if (best && !window) {
      return { selection, accountRouting: resolvedRouting, fallback: null };
    }
  }

  if (input.explicitSelection || !input.fallbackSelection) {
    return { selection, accountRouting: resolvedRouting, fallback: null };
  }
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !provider ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isProviderAvailable(fallback) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return { selection, accountRouting: resolvedRouting, fallback: null };
  return {
    selection: input.fallbackSelection,
    accountRouting: null,
    fallback: { provider, resetsAt: window.resetsAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in Onicode. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function providersWithLimits(providers: readonly ServerProvider[]): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly settings?: ServerSettings | undefined;
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerProvider["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status !== "unauthenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        const key = `${provider.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: provider.driver,
          message: existing?.message ?? provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

function ambiguousNativeProviderKeys(
  providers: readonly ServerProvider[],
  resolveKey: ReturnType<typeof accountKeyResolver>,
): ReadonlySet<string> {
  const ambiguous = new Set<string>();
  const seen = new Set<string>();
  for (const provider of providersWithLimits(providers)) {
    if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
    const resolved = resolveKey(nativeReport(provider));
    if (resolved === null) continue;
    if (seen.has(resolved)) ambiguous.add(resolved);
    else seen.add(resolved);
  }
  return ambiguous;
}

/** The signed-in logins that are one of these hub accounts, by the identity the report merges on. */
export function hubAccountLogins(
  providers: readonly ServerProvider[],
  accounts: readonly UsageLimitSourceAccount[],
): ServerProvider[] {
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...accounts,
  ]);
  const keys = new Set(accounts.map(resolveKey));
  const ambiguous = ambiguousNativeProviderKeys(providers, resolveKey);
  return providers.filter((provider) => {
    const key = resolveKey(nativeReport(provider));
    return key !== null && keys.has(key) && !ambiguous.has(key);
  });
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

function ambiguousNativeAccountKeys(
  presentations: LimitPresentations,
  resolveKey: ReturnType<typeof accountKeyResolver>,
): ReadonlySet<string> {
  const ambiguous = new Set<string>();
  for (const presentation of presentations.values()) {
    for (const key of ambiguousNativeProviderKeys(
      presentation.serverConfig?.providers ?? [],
      resolveKey,
    )) {
      ambiguous.add(key);
    }
  }
  return ambiguous;
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
  ambiguousKeys?: ReadonlySet<string>,
) => {
  if (provider.managedPool !== undefined) {
    const serverKey = (provider.managedPool.serverUrl ?? "").trim().toLowerCase();
    const poolKeySlug = provider.managedPool.pool.trim().toLowerCase();
    if (serverKey.length > 0 && poolKeySlug.length > 0) {
      return `managed:${provider.driver}:${serverKey}:${poolKeySlug}`;
    }
  }
  const resolved = resolveKey(nativeReport(provider));
  if (resolved === null) return `${environmentId}:${provider.instanceId}`;
  return ambiguousKeys?.has(resolved) ? `${resolved}\0instance:${provider.instanceId}` : resolved;
};

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  return endpoint && host && !isMachineLocalUrlHost(host)
    ? endpoint
    : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly displayName: string | null;
  /** The instance `displayName` came from; merged reports can span several. Absent for hub names. */
  readonly namedBy?:
    | { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId }
    | undefined;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly managedPool?: ServerProviderManagedPool | undefined;
  readonly poolId?: ProviderPoolId | undefined;
  readonly poolScopeKey?: string | undefined;
  readonly poolLabel?: string | undefined;
  readonly poolPriority?: number | undefined;
  readonly poolTier?: ProviderPoolMemberTier | undefined;
  readonly poolHealth?: ReadonlyArray<ProviderPoolHealthMarkSummary> | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    { source: UsageLimitSourceSnapshot; environmentLabels: Set<string> }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "http" || !source.quotaAccounts?.length) continue;
      const key = hubIdentity(environmentId, source);
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const freshest =
        seen && Date.parse(seen.source.checkedAt) >= Date.parse(source.checkedAt)
          ? seen.source
          : source;
      sources.set(key, { source: freshest, environmentLabels });
    }
  }
  return [...sources].map(([key, { source, environmentLabels }]) => ({
    ...source,
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(
  presentations: LimitPresentations,
  nowMs?: number,
): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const isDriverName = (name: string | null) =>
      name?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase();
    const { displayName, namedBy } =
      [previous, next].find(
        (account) => account.displayName && !isDriverName(account.displayName),
      ) ?? (previous.displayName === null ? next : previous);
    accounts.set(key, {
      ...previous,
      instanceId: previous.instanceId ?? next.instanceId,
      displayName: hubEmail && isDriverName(displayName) ? null : displayName,
      namedBy,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      managedPool: winner.managedPool ?? previous.managedPool ?? next.managedPool,
      poolId: previous.poolId ?? next.poolId,
      poolScopeKey: previous.poolScopeKey ?? next.poolScopeKey,
      poolLabel: previous.poolLabel ?? next.poolLabel,
      poolPriority: previous.poolPriority ?? next.poolPriority,
      poolTier: previous.poolTier ?? next.poolTier,
      poolHealth: winner.poolHealth ?? previous.poolHealth ?? next.poolHealth,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  const ambiguousNativeKeys = ambiguousNativeAccountKeys(presentations, resolveKey);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    const providers = presentation.serverConfig?.providers ?? [];
    const resolvedPools = resolveEffectiveProviderPools({
      settings: presentation.serverConfig?.settings,
      providers,
    });
    const poolByInstanceId = new Map<
      ProviderInstanceId,
      {
        readonly poolId: ProviderPoolId;
        readonly poolLabel: string;
        readonly priority: number;
        readonly tier: ProviderPoolMemberTier;
      }
    >();
    for (const pool of resolvedPools) {
      for (const [priority, member] of pool.members.entries()) {
        poolByInstanceId.set(member.instanceId, {
          poolId: pool.poolId,
          poolLabel: pool.label,
          priority,
          tier: member.tier,
        });
      }
    }
    for (const provider of providersWithLimits(providers)) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      const poolMembership = poolByInstanceId.get(provider.instanceId);
      const effectiveLimits = overlayPoolHealthOnUsageLimits(
        provider.driver,
        provider.usageLimits,
        provider.poolHealth,
        nowMs,
      );
      merge(nativeRowKey(resolveKey, environmentId, provider, ambiguousNativeKeys), {
        key: `${environmentId}:${provider.instanceId}`,
        driver: provider.driver,
        instanceId: provider.instanceId,
        displayName: provider.displayName?.trim() || null,
        namedBy: { environmentId, instanceId: provider.instanceId },
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        ...(provider.managedPool ? { managedPool: provider.managedPool } : {}),
        ...(poolMembership
          ? {
              poolId: poolMembership.poolId,
              poolScopeKey: provider.managedPool?.serverUrl?.trim()
                ? `managed:${provider.managedPool.serverUrl.trim().toLowerCase()}:${poolMembership.poolId}`
                : `${environmentId}:${poolMembership.poolId}`,
              poolLabel: poolMembership.poolLabel,
              poolPriority: poolMembership.priority,
              poolTier: poolMembership.tier,
            }
          : {}),
        ...(provider.poolHealth && provider.poolHealth.length > 0
          ? { poolHealth: provider.poolHealth }
          : {}),
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: effectiveLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const ambiguousNativeKeys = ambiguousNativeAccountKeys(presentations, resolveKey);
  const shownRows = new Set<string>();
  // Only a successful read names its credential, so a failed one is matched by its hub file.
  const hubFile = (
    environmentId: EnvironmentId,
    source: UsageLimitSourceSnapshot,
    account: UsageLimitSourceAccount,
  ) => `${hubIdentity(environmentId, source)}\0${account.driver}\0${account.id}`;
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider, ambiguousNativeKeys));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
          shownRows.add(hubFile(environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        const file = hubFile(environmentId, source, account);
        if (shownRows.has(row) || shownRows.has(file)) {
          continue;
        }
        shownRows.add(row);
        shownRows.add(file);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

export interface LimitSection {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly poolId?: ProviderPoolId | undefined;
  readonly displayName: string | null;
  readonly accentColor: string | undefined;
  readonly environments: LimitAccount["environments"];
  readonly sourceLabel: string | null;
  readonly pooled: boolean;
  readonly pool: LimitPool;
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  // Older servers separate the family with a dot. The primary family now omits its name.
  const label = window.label.trim().toLowerCase();
  const dotIndex = label.indexOf(" · ");
  const labelGroup = (
    dotIndex > 0 && dotIndex + 3 < label.length
      ? label.slice(0, dotIndex)
      : label.endsWith(" session") && label.length > " session".length
        ? label.slice(0, -" session".length)
        : label.endsWith(" weekly") && label.length > " weekly".length
          ? label.slice(0, -" weekly".length)
          : undefined
  )?.trim();
  const lastDash = window.id.lastIndexOf("-");
  const idPrefix =
    lastDash > 0 && lastDash < window.id.length - 1
      ? window.id.slice(0, lastDash).toLowerCase()
      : undefined;
  const key =
    idPrefix ?? (labelGroup !== "antigravity" ? labelGroup : null) ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    label === "session" ||
    label === "weekly" ||
    label.startsWith("gemini ") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key: idPrefix ?? "gemini" };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    label.startsWith("claude and gpt ") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key: idPrefix ?? "3p" };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

const POOL_TIER_DISPLAY_RANK: Record<ProviderPoolMemberTier, number> = {
  burn_first: 0,
  balanced: 1,
  reserve: 2,
  paused: 3,
};

const limitsClaudeFamily = (window: ServerProviderUsageWindow, family: string) =>
  family.length > 0 &&
  window.id.startsWith(SCOPED_WINDOW_PREFIX) &&
  window.id.toLowerCase().includes(family);

function healthMarkMatchesWindow(
  driver: ServerProvider["driver"],
  scope: string,
  window: ServerProviderUsageWindow,
): boolean {
  if (window.id === "monthly_spend" || window.id === "individual") return false;
  if (scope === "*" || scope === "all") return true;
  if (driver === "antigravity") {
    if (scope === "gemini") return window.id.startsWith("gemini");
    if (scope === "3p") return window.id.startsWith("3p");
  }
  if (driver === "claudeAgent") {
    const lowerScope = scope.toLowerCase();
    if (lowerScope === "claude" || lowerScope === "five_hour" || lowerScope === "seven_day") {
      return true;
    }
    if (lowerScope.startsWith("claude:")) {
      const family = lowerScope.slice("claude:".length);
      // Shared session/weekly buckets apply to every Claude family; model-scoped weekly buckets
      // (e.g. seven_day_opus, seven_day_sonnet) match only their own family.
      return !window.id.startsWith(SCOPED_WINDOW_PREFIX) || limitsClaudeFamily(window, family);
    }
    return window.id.toLowerCase().includes(lowerScope);
  }
  return true;
}

/**
 * Shows an active closed quota mark on the window it exhausted, so a freshly refused account never
 * reads as free. The mark is a time block, not a measurement: it never fills a weekly window that
 * still has quota, nor a window shared with other models when the mark is for one model family.
 */
export function overlayPoolHealthOnUsageLimits(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
  poolHealth: ReadonlyArray<ProviderPoolHealthMarkSummary> | undefined,
  nowMs?: number,
): ServerProviderUsageLimits {
  if (!poolHealth || poolHealth.length === 0) return limits;
  const closedQuotaMarks = poolHealth.filter(
    (mark) =>
      mark.state === "closed" &&
      (mark.kind === "quota_hard" || mark.kind === "quota_soft") &&
      (nowMs === undefined || isProjectedClosedMarkActive(mark, nowMs)),
  );
  if (closedQuotaMarks.length === 0) return limits;
  const fills = (mark: ProviderPoolHealthMarkSummary, window: ServerProviderUsageWindow) => {
    if (!healthMarkMatchesWindow(driver, mark.scope, window)) return false;
    const family =
      driver === "claudeAgent" ? /^claude:(.+)$/.exec(mark.scope.toLowerCase())?.[1] : undefined;
    if (family !== undefined) {
      if (limitsClaudeFamily(window, family)) {
        return mark.kind === "quota_hard" || window.usedPercent >= 95;
      }
      if (limits.windows.some((candidate) => limitsClaudeFamily(candidate, family))) return false;
      // Blocked for longer than this window lasts: another limit refused the model.
      if (Date.parse(mark.until ?? "") > Date.parse(window.resetsAt ?? "")) return false;
    }
    const isWeekly = window.kind === "weekly" || (window.windowDurationMins ?? 0) >= 1440;
    return !isWeekly || window.usedPercent >= 95;
  };
  let changed = false;
  const windows = limits.windows.map((window) => {
    const marks = closedQuotaMarks.filter((mark) => fills(mark, window));
    if (marks.length === 0) return window;
    changed = true;
    const { resetsAt: windowReset, ...rest } = window;
    const resetsAt = [windowReset, ...marks.map((mark) => mark.until)]
      .flatMap((at) => (at !== undefined && Number.isFinite(Date.parse(at)) ? [at] : []))
      .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
    // A mark can outlast its time until the server reopens it; a past reset would read as refilled.
    const pending = resetsAt && (nowMs === undefined || Date.parse(resetsAt) > nowMs);
    return { ...rest, usedPercent: 100, ...(pending ? { resetsAt } : {}) };
  });
  return changed ? { ...limits, windows } : limits;
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, rawMembers]) => {
    // Exclude Paused members from multi-account pool totals so paused quota never inflates pool %.
    const nonPaused =
      rawMembers.length > 1
        ? rawMembers.filter((account) => account.poolTier !== "paused")
        : rawMembers;
    const members = nonPaused.length > 0 ? nonPaused : rawMembers;
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort((left, right) => {
      const leftTier = left.poolTier !== undefined ? POOL_TIER_DISPLAY_RANK[left.poolTier] : 1;
      const rightTier = right.poolTier !== undefined ? POOL_TIER_DISPLAY_RANK[right.poolTier] : 1;
      const leftPriority = left.poolPriority ?? Number.POSITIVE_INFINITY;
      const rightPriority = right.poolPriority ?? Number.POSITIVE_INFINITY;
      return (
        leftTier - rightTier ||
        leftPriority - rightPriority ||
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key)
      );
    });
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

/**
 * Groups native provider accounts belonging to the same resolved Provider Pool into a single
 * pooled section (one segmented bar per window), while unpooled standalone instances stay
 * separate and hub-only accounts remain pooled per driver.
 */
export function collectLimitSections(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitSection[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  const sections: LimitSection[] = [];
  for (const [driver, members] of byDriver) {
    const native = members.filter((account) => account.environments.length > 0);
    const hubOnly = members.filter((account) => account.environments.length === 0);
    const nativePools = new Map<string, LimitAccount[]>();
    const nativeOrder: Array<
      | { readonly kind: "pool"; readonly scopeKey: string; readonly poolId: ProviderPoolId }
      | { readonly kind: "single"; readonly account: LimitAccount }
    > = [];
    for (const account of native) {
      if (account.poolId !== undefined) {
        const scopeKey = account.poolScopeKey ?? account.poolId;
        const list = nativePools.get(scopeKey);
        if (list) {
          list.push(account);
        } else {
          nativePools.set(scopeKey, [account]);
          nativeOrder.push({ kind: "pool", scopeKey, poolId: account.poolId });
        }
      } else {
        nativeOrder.push({ kind: "single", account });
      }
    }
    for (const entry of nativeOrder) {
      if (entry.kind === "single") {
        const { account } = entry;
        const [pool] = collectLimitPools([account], now);
        if (!pool) continue;
        sections.push({
          key: `native:${account.key}`,
          driver,
          instanceId: account.instanceId,
          displayName: account.displayName,
          accentColor: account.accentColor,
          environments: account.environments,
          sourceLabel: null,
          pooled: false,
          pool,
        });
        continue;
      }
      const poolMembers = nativePools.get(entry.scopeKey) ?? [];
      if (poolMembers.length === 1) {
        const account = poolMembers[0]!;
        const [pool] = collectLimitPools([account], now);
        if (!pool) continue;
        sections.push({
          key: `native:${account.key}`,
          driver,
          instanceId: account.instanceId,
          displayName: account.displayName,
          accentColor: account.accentColor,
          environments: account.environments,
          sourceLabel: null,
          pooled: false,
          pool,
        });
        continue;
      }
      const [pool] = collectLimitPools(poolMembers, now);
      if (!pool) continue;
      const environments: Array<{ readonly environmentId: EnvironmentId; readonly label: string }> =
        [];
      const seenEnvs = new Set<EnvironmentId>();
      for (const member of poolMembers) {
        for (const env of member.environments) {
          if (seenEnvs.has(env.environmentId)) continue;
          seenEnvs.add(env.environmentId);
          environments.push(env);
        }
      }
      const poolLabel =
        poolMembers.find((member) => member.poolLabel?.trim())?.poolLabel?.trim() ?? null;
      sections.push({
        key: `pool:${driver}:${entry.scopeKey}`,
        driver,
        poolId: entry.poolId,
        displayName: poolLabel,
        accentColor: undefined,
        environments,
        sourceLabel: null,
        pooled: true,
        pool,
      });
    }
    if (hubOnly.length > 0) {
      const [pool] = collectLimitPools(hubOnly, now);
      if (pool) {
        const sourceLabels = [
          ...new Set(
            hubOnly.flatMap((account) => (account.sourceLabel ? [account.sourceLabel] : [])),
          ),
        ];
        sections.push({
          key: `hub:${driver}`,
          driver,
          displayName: null,
          accentColor: undefined,
          environments: [],
          sourceLabel: sourceLabels.length === 1 ? sourceLabels[0]! : null,
          pooled: true,
          pool,
        });
      }
    }
  }
  return sections;
}

export function limitSectionHeading(
  section: LimitSection,
  sections: readonly LimitSection[],
  driverLabel: string,
  pooledFallbackLabel?: string,
): {
  readonly title: string;
  readonly subtitle: string | null;
  readonly isCustomName: boolean;
} {
  const title = section.displayName?.trim() || driverLabel;
  const isCustomName = Boolean(
    section.displayName?.trim() &&
    section.displayName.trim().toLowerCase() !== driverLabel.toLowerCase(),
  );
  if (section.pooled) {
    if (section.poolId !== undefined) {
      const sameTitleSiblings = sections.filter(
        (candidate) =>
          candidate.driver === section.driver &&
          (candidate.displayName?.trim() || driverLabel).toLowerCase() === title.toLowerCase(),
      );
      const envLabel = section.environments.map((environment) => environment.label).join(", ");
      return {
        title,
        subtitle: sameTitleSiblings.length > 1 ? envLabel || pooledFallbackLabel || null : null,
        isCustomName,
      };
    }
    const driverSiblings = sections.filter((candidate) => candidate.driver === section.driver);
    return {
      title,
      subtitle:
        driverSiblings.length > 1 ? (section.sourceLabel ?? pooledFallbackLabel ?? null) : null,
      isCustomName,
    };
  }
  const siblings = sections.filter(
    (candidate) =>
      candidate.driver === section.driver &&
      (candidate.displayName?.trim() || driverLabel).toLowerCase() === title.toLowerCase(),
  );
  if (siblings.length <= 1) {
    return { title, subtitle: null, isCustomName };
  }
  const envLabel = section.environments.map((environment) => environment.label).join(", ");
  const sameEnvSiblings = siblings.filter(
    (candidate) =>
      !candidate.pooled &&
      candidate.environments.map((environment) => environment.label).join(", ") === envLabel,
  );
  if (sameEnvSiblings.length > 1 && section.instanceId) {
    const idLabel =
      String(section.instanceId) !== String(section.driver) ? String(section.instanceId) : null;
    const distinctEnvs = new Set(
      siblings
        .filter((candidate) => !candidate.pooled)
        .map((candidate) =>
          candidate.environments.map((environment) => environment.label).join(", "),
        ),
    );
    const parts = distinctEnvs.size > 1 ? [envLabel, idLabel] : [idLabel];
    return { title, subtitle: parts.filter(Boolean).join(" · ") || null, isCustomName };
  }
  return { title, subtitle: envLabel || null, isCustomName };
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex primary/secondary ids name slots; its individual credit cap is a separate allowance.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" && window.id !== "individual"
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find((window) => {
          if (!isUsageWindowExhaustedPercent(window.usedPercent)) return false;
          const weeklyReset = resetMillis(window);
          if (weeklyReset !== null && weeklyReset <= now) return false;
          return account.driver === "claudeAgent"
            ? window.id === "seven_day"
            : account.driver === "codex" && window.kind === "weekly";
        })
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (isUsageWindowExhaustedPercent(reported.usedPercent)) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // Keep managed fleet account counts strictly disjoint from per-plan multipliers:
    // if any member is a managed pool, weight by activeAccounts only when every member reports it
    // (with totalWeight > 0), otherwise weight every member equally.
    const anyManaged = members.some((m) => m.account.managedPool !== undefined);
    let weights: number[];
    if (anyManaged) {
      const managedCounts = members.map((m) => m.account.managedPool?.activeAccounts);
      const validManaged = managedCounts.every(
        (count): count is number =>
          typeof count === "number" && Number.isFinite(count) && count >= 0,
      );
      const managedSum = validManaged ? managedCounts.reduce((sum, count) => sum + count, 0) : 0;
      weights = validManaged && managedSum > 0 ? managedCounts : members.map(() => 1);
    } else {
      // One unknown plan makes the pool incomparable by plan, so every member then counts once.
      const capacities = members.map((m) => planCapacity(m.account, first.kind));
      weights = capacities.every((capacity): capacity is number => capacity !== undefined)
        ? capacities
        : members.map(() => 1);
    }
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed =
      timedWeight > 0 ? timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight : 0;
    const meanElapsed =
      timedWeight > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

const DEFAULT_LIMIT_NOTICE_COPY = {
  needsUsageAccess: () => "Allow usage access to show this agent's limits.",
  unsupported: () => "This account has no subscription limits.",
  probeFailed: () => "Could not read limits.",
  noLimitsReported: () => "No limits reported.",
  unreadProviders: (source: string, providers: string) =>
    `${source}: No Codex, Claude, or Grok accounts. Skipped ${providers}.`,
  noAccountsReported: (source: string) => `${source}: No accounts reported.`,
};

type LimitNoticeCopy = typeof DEFAULT_LIMIT_NOTICE_COPY;

export function limitsNotice(
  limits: ServerProviderUsageLimits,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): string | null {
  if (limits.needsUsageAccess) {
    return copy.needsUsageAccess();
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? copy.unsupported();
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? copy.probeFailed();
  }
  return limits.windows.length === 0 ? copy.noLimitsReported() : null;
}

export function collectLimitNotices(
  presentations: LimitPresentations,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      if (limits?.usageAccessDenied) continue;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message ||
          (limits.externalUsage && provider.auth.status !== "unauthenticated"))
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, copy) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        notices.add(
          copy.unreadProviders(
            label(environmentLabel, source.label),
            source.unreadProviders.join(", "),
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        notices.add(copy.noAccountsReported(label(environmentLabel, source.label)));
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, copy);
        notices.add(`${label(environmentLabel, source.label)} · ${name}: ${notice}`);
      }
    }
  }
  return [...notices];
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  if (isUsageWindowExhaustedPercent(window.usedPercent)) return 0;
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

// Other loopback addresses can be a different service on the same port.
const LOCALHOST_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function endpointAddress(endpoint: string | undefined) {
  const match = endpoint?.match(/^(https?):\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(:\d+)?(\/[^?#]*)?/i);
  if (!match) return null;
  const [, scheme = "", host = "", port = "", path = ""] = match;
  const name = LOCALHOST_NAMES.has(host.toLowerCase()) ? "localhost" : host.toLowerCase();
  return { origin: `${scheme.toLowerCase()}://${name}${port}`, path: path.replace(/\/+$/, "") };
}

/** The hubs at an endpoint: those whose address is the deepest one it is sent to or under. */
export function hubsAtEndpoint(
  endpoint: string | undefined,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const target = endpointAddress(endpoint);
  if (!target) return [];
  const depth = (source: UsageLimitSourceSnapshot) => {
    // Servers before the path-bearing endpoint name a hub by its origin.
    const hub = endpointAddress(source.endpoint ?? source.origin);
    return hub?.origin === target.origin &&
      (target.path === hub.path || target.path.startsWith(`${hub.path}/`))
      ? hub.path.length
      : -1;
  };
  const deepest = Math.max(-1, ...sources.map(depth));
  return deepest < 0 ? [] : sources.filter((source) => depth(source) === deepest);
}

/** Where an instance sends its requests; servers before `endpointUrl` report only the origin. */
export const instanceEndpoint = (provider: Pick<ServerProvider, "auth">) =>
  provider.auth.endpointUrl ?? provider.auth.endpoint;

/** The hubs an instance sends its requests through. */
export function instanceHubs(provider: ServerProvider, sources: UsageLimitSourceSnapshots) {
  if (provider.auth.endpointUrl) return hubsAtEndpoint(provider.auth.endpointUrl, sources);
  // Without the instance's path, any hub at its origin may be the one it is sent to.
  const origin = endpointAddress(provider.auth.endpoint)?.origin;
  return origin === undefined
    ? []
    : sources.filter(
        (source) => endpointAddress(source.endpoint ?? source.origin)?.origin === origin,
      );
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  const known = new Set(
    sources.flatMap((source) =>
      source.accounts.flatMap((account) => (account.models ? [account.driver] : [])),
    ),
  );
  // An account whose model list is unknown may serve the model too, unless the known lists of its
  // driver leave the model out.
  return (account) =>
    account.models
      ? listed(account)
      : serving.has(account.driver) || account.driver === driver || !known.has(account.driver);
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  const candidateProviders = providersWithLimits(providers).filter((provider) => {
    if (!drivers.has(provider.driver) || !provider.usageLimits) return false;
    const accountKey = resolveKey(nativeReport(provider));
    return !routedKeys || (accountKey !== null && routedKeys.has(accountKey));
  });
  const ambiguousNativeKeys = ambiguousNativeProviderKeys(candidateProviders, resolveKey);
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of candidateProviders) {
    if (!provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    const snapshot = { provider, limits: provider.usageLimits };
    const key =
      accountKey === null
        ? `instance:${provider.instanceId}`
        : ambiguousNativeKeys.has(accountKey)
          ? `${accountKey}\0instance:${provider.instanceId}`
          : accountKey;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && !ambiguousNativeKeys.has(key) && limits.windows.length && !limits.unavailable
        ? [key]
        : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    const hubMatchKey = key !== null && !ambiguousNativeKeys.has(key) ? key : null;
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          hubMatchKey !== null &&
          resolveKey(account) === hubMatchKey &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}
