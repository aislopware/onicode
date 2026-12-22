import {
  EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings,
  type ThreadAccountRouting,
  type UsageLimitSourceSnapshots,
} from "@onicode/contracts";
import { findPoolForInstance, resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@onicode/shared/usageLimits";
import { limitsNotice } from "@onicode/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  options?: {
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly settings?:
      | Pick<ServerSettings, "providerPools" | "projectSettingsOverrides">
      | undefined;
    readonly projectId?: ProjectId | null | undefined;
  },
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;

  // For Auto-routed threads in a multi-account pool, show pool-level headroom so the mini-bar
  // only turns red when the whole pool is exhausted.
  const isPinned = options?.accountRouting?.mode === "pinned";
  if (!isPinned && options?.settings !== undefined) {
    const resolvedPools = resolveEffectiveProviderPools({
      settings: options.settings,
      providers,
      projectId: options.projectId ?? null,
    });
    const activePool =
      (options.accountRouting?.mode === "auto"
        ? resolvedPools.find((entry) => entry.poolId === options.accountRouting?.poolId)
        : undefined) ?? findPoolForInstance(resolvedPools, provider.instanceId);
    const isExplicitAutoOnPool =
      options.accountRouting?.mode === "auto" &&
      activePool !== undefined &&
      options.accountRouting.poolId === activePool.poolId;
    if (
      activePool &&
      activePool.autoFailover &&
      (isExplicitAutoOnPool || activePool.mode !== "manual") &&
      activePool.members.length >= 2
    ) {
      const eligibleProviders = activePool.members
        .filter((member) => member.tier !== "paused")
        .map((member) => member.provider);
      if (eligibleProviders.length >= 2) {
        const presentations = new Map([
          [
            CARD_ENVIRONMENT,
            {
              entry: { target: { label: "" } },
              serverConfig: {
                providers: eligibleProviders,
                usageLimitSources: [],
                settings: options.settings as ServerSettings,
              },
            },
          ],
        ]);
        const limitPools = collectLimitPools(collectLimitAccounts(presentations, now), now);
        const windows = limitPools.flatMap(displayLimitWindows);
        if (windows.length > 0) {
          return { kind: "pool", windows };
        }
      }
    }
  }

  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
