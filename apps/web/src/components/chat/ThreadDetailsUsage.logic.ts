import { EnvironmentId, type ProjectId } from "@onicode/contracts/baseSchemas";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import type { ServerSettings } from "@onicode/contracts/settings";
import {
  resolveMemberHealthStatus,
  resolveThreadAccountRoute,
  type MemberHealthStatus,
} from "@onicode/client-runtime/state/provider-pool-ui";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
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
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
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

export interface ThreadPoolAvailability {
  /** Accounts Auto can use for this thread's model now, of all that are not paused. */
  readonly available: number;
  readonly total: number;
  /** Whether the thread's own account can take its next turn, and if not why. */
  readonly current: MemberHealthStatus | undefined;
}

/** The other accounts an Auto thread can move to. `null` for a thread that stays where it is. */
export function resolveThreadPoolAvailability(input: {
  readonly instanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly accountRouting: ThreadAccountRouting | null | undefined;
  readonly settings: Pick<ServerSettings, "providerPools" | "projectSettingsOverrides"> | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly now: number;
}): ThreadPoolAvailability | null {
  const { instanceId, providers, now } = input;
  if (instanceId === null || input.settings === undefined) return null;
  const route = resolveThreadAccountRoute({
    pools: resolveEffectiveProviderPools({
      settings: input.settings,
      providers,
      projectId: input.projectId ?? null,
    }),
    providers,
    instanceId,
    accountRouting: input.accountRouting,
  });
  const members = route.pool?.members.filter((member) => member.tier !== "paused") ?? [];
  if (route.mode !== "auto" || members.length < 2) return null;
  const statuses = new Map(
    members.map((member) => [
      member.instanceId,
      resolveMemberHealthStatus(member, now, input.model ?? undefined),
    ]),
  );
  return {
    available: [...statuses.values()].filter((status) => status.kind === "healthy").length,
    total: members.length,
    current: statuses.get(instanceId),
  };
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
