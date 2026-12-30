import { TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolConfig,
  ProviderSyncedManagedClaudePool,
} from "@onicode/contracts/providerPool";
import type { ServerSettings } from "@onicode/contracts/settings";
import { IMPLICIT_CLAUDE_MANAGED_POOL_ID } from "@onicode/shared/providerPools";

import type { ProviderSetupPlan } from "../serverSettings.ts";
import type { ClaudeManagedPoolStatus } from "./Drivers/ClaudeManaged.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_ID = ProviderInstanceId.make("claudeAgent");

const CURATED_MANAGED_POOL_COLORS = [
  "#6B8AFB",
  "#34A87E",
  "#D97757",
  "#E5A93C",
  "#C678DD",
  "#4BB3FD",
  "#E06C75",
  "#8A94A6",
] as const;

function configuredSccPoolOf(instance: ProviderInstanceConfig | undefined): string | undefined {
  if (instance?.environment === undefined) return undefined;
  for (const variable of instance.environment) {
    if (variable.name.toUpperCase() === "SCC_POOL" && typeof variable.value === "string") {
      const trimmed = variable.value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function withSccPoolEnvironment(
  existing: ProviderInstanceConfig["environment"],
  poolName: string,
): NonNullable<ProviderInstanceConfig["environment"]> {
  const filtered = (existing ?? []).filter(
    (variable) => variable.name.toUpperCase() !== "SCC_POOL",
  );
  return [
    ...filtered,
    {
      name: ProviderInstanceEnvironmentVariableName.make("SCC_POOL"),
      value: poolName,
      sensitive: false,
    },
  ];
}

const MAX_INSTANCE_ID_CHARS = 64;

function clampInstanceIdBase(prefix: string, suffix: string, reserveForCounter = 0): string {
  const maxLen = Math.max(prefix.length + 1, MAX_INSTANCE_ID_CHARS - reserveForCounter);
  const raw = `${prefix}${suffix}`;
  const clamped = raw.slice(0, maxLen).replace(/-+$/gu, "");
  return clamped.length > 0 ? clamped : prefix.replace(/-+$/gu, "");
}

function slugifyPoolInstanceId(poolName: string, taken: ReadonlySet<string>): ProviderInstanceId {
  const normalized = poolName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const suffix = normalized.length > 0 ? normalized : "pool";
  const base = clampInstanceIdBase("claude-", suffix);
  if (!taken.has(base)) return ProviderInstanceId.make(base);
  const counterBase = clampInstanceIdBase("claude-", suffix, 4);
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${counterBase}-${i}`;
    if (!taken.has(candidate)) return ProviderInstanceId.make(candidate);
  }
  return ProviderInstanceId.make(clampInstanceIdBase("claude-pool-", suffix));
}

function defaultManagedPoolDisplayName(
  poolName: string,
  countryCode: string | null | undefined,
): typeof TrimmedNonEmptyString.Type {
  const trimmed = poolName.trim();
  if (trimmed.toLowerCase() === "main") {
    return TrimmedNonEmptyString.make("Claude");
  }
  if (trimmed.length <= 3 && /^[a-z0-9]+$/iu.test(trimmed)) {
    return TrimmedNonEmptyString.make(`Claude ${trimmed.toUpperCase()}`);
  }
  const title = trimmed
    .split(/[-_\s]+/u)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  if (countryCode && !title.toUpperCase().includes(countryCode.toUpperCase())) {
    return TrimmedNonEmptyString.make(`Claude ${title}`);
  }
  return TrimmedNonEmptyString.make(`Claude ${title || trimmed}`);
}

function pickUnusedAccentColor(usedColors: ReadonlySet<string>): typeof TrimmedNonEmptyString.Type {
  for (const hex of CURATED_MANAGED_POOL_COLORS) {
    if (!usedColors.has(hex.toLowerCase())) {
      return TrimmedNonEmptyString.make(hex);
    }
  }
  return TrimmedNonEmptyString.make(CURATED_MANAGED_POOL_COLORS[0]);
}

function binaryPathFromConfig(config: unknown): string {
  if (
    typeof config === "object" &&
    config !== null &&
    "binaryPath" in config &&
    typeof (config as { readonly binaryPath?: unknown }).binaryPath === "string"
  ) {
    const trimmed = (config as { readonly binaryPath: string }).binaryPath.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "claude";
}

export const managedClaudeBinaryPath = (settings: ServerSettings): string =>
  binaryPathFromConfig(settings.providerInstances[DEFAULT_CLAUDE_ID]?.config);

/**
 * Gives every pool the Managed Claude gateway reports an account, and the account pool a member for
 * each account created here. Existing members and pool settings are left as they are, so an account
 * the user paused or took out of the pool stays that way.
 */
export function planManagedClaudeSync(
  settings: ServerSettings,
  reportedPools: ReadonlyArray<ClaudeManagedPoolStatus>,
): ProviderSetupPlan<ReadonlyArray<ProviderSyncedManagedClaudePool>> {
  const configured = settings.providerInstances;
  const binaryPath = managedClaudeBinaryPath(settings);
  const claude = Object.entries(configured).flatMap(([id, config]) =>
    config.driver === "claudeAgent" ? [{ id: ProviderInstanceId.make(id), config }] : [],
  );
  const takenIds = new Set<string>(Object.keys(configured));
  const usedColors = new Set(
    claude.flatMap(({ config }) => (config.accentColor ? [config.accentColor.toLowerCase()] : [])),
  );
  const claimedIds = new Set<ProviderInstanceId>();
  const isUnassigned = (id: ProviderInstanceId) =>
    !claimedIds.has(id) && configuredSccPoolOf(configured[id]) === undefined;
  const instances: Array<{ instanceId: ProviderInstanceId; instance: ProviderInstanceConfig }> = [];
  const pools: Array<ProviderSyncedManagedClaudePool> = [];

  for (const pool of reportedPools) {
    const poolName = pool.name.trim();
    if (poolName.length === 0) continue;
    const isSamePool = (config: ProviderInstanceConfig | undefined) =>
      configuredSccPoolOf(config)?.toLowerCase() === poolName.toLowerCase();
    const canonicalId = slugifyPoolInstanceId(poolName, new Set());
    const matchedId =
      claude.find(({ id, config }) => !claimedIds.has(id) && isSamePool(config))?.id ??
      (pool.isDefault === true && isUnassigned(DEFAULT_CLAUDE_ID)
        ? DEFAULT_CLAUDE_ID
        : claude.find(({ id }) => id === canonicalId && isUnassigned(id))?.id);

    const current = matchedId === undefined ? undefined : configured[matchedId];
    const instanceId = matchedId ?? slugifyPoolInstanceId(poolName, takenIds);
    const displayName =
      current?.displayName ?? defaultManagedPoolDisplayName(poolName, pool.countryCode);
    const created = matchedId === undefined;
    // Changing the environment restarts the account, so an equivalent pool name is left alone.
    const updated = !created && !isSamePool(current);
    if (created) {
      const accentColor = pickUnusedAccentColor(usedColors);
      usedColors.add(accentColor.toLowerCase());
      instances.push({
        instanceId,
        instance: {
          driver: CLAUDE,
          displayName,
          accentColor,
          environment: withSccPoolEnvironment(undefined, poolName),
          enabled: true,
          ...(binaryPath === "claude" ? {} : { config: { binaryPath } }),
        },
      });
    } else if (updated) {
      instances.push({
        instanceId,
        instance: {
          ...current,
          driver: CLAUDE,
          ...(instanceId === DEFAULT_CLAUDE_ID ? {} : { displayName }),
          environment: withSccPoolEnvironment(current?.environment, poolName),
          enabled: current?.enabled ?? true,
        },
      });
    }
    takenIds.add(instanceId);
    claimedIds.add(instanceId);

    const egressZone = pool.egressZone.trim();
    const countryCode = pool.countryCode?.trim() ?? "";
    pools.push({
      pool: TrimmedNonEmptyString.make(poolName),
      instanceId,
      displayName,
      ...(egressZone.length > 0 ? { egressZone: TrimmedNonEmptyString.make(egressZone) } : {}),
      ...(countryCode.length > 0 ? { countryCode: TrimmedNonEmptyString.make(countryCode) } : {}),
      ...(pool.kind === undefined ? {} : { kind: pool.kind }),
      ...(typeof pool.activeAccounts === "number" && Number.isFinite(pool.activeAccounts)
        ? { activeAccounts: Math.max(0, Math.floor(pool.activeAccounts)) }
        : {}),
      created,
      updated,
    });
  }

  const stored = settings.providerPools[IMPLICIT_CLAUDE_MANAGED_POOL_ID];
  // An account the user keeps in another pool stays there.
  const memberIds = new Set(
    Object.values(settings.providerPools).flatMap((pool) =>
      pool.members.map((member) => member.instanceId),
    ),
  );
  const missing = pools.filter(
    (pool) => (stored === undefined || pool.created) && !memberIds.has(pool.instanceId),
  );
  const base: ProviderPoolConfig = stored ?? {
    driver: CLAUDE,
    label: TrimmedNonEmptyString.make("Claude Managed"),
    mode: "balanced_headroom",
    autoFailover: true,
    preferSameEgressZone: true,
    allowCrossZoneSpillover: false,
    members: [],
  };
  return {
    instances,
    providerPools: {
      ...settings.providerPools,
      [IMPLICIT_CLAUDE_MANAGED_POOL_ID]: {
        ...base,
        members: [
          ...base.members,
          ...missing.map(({ instanceId }) => ({
            instanceId,
            role: "primary" as const,
            tier: "balanced" as const,
          })),
        ],
      },
    },
    result: pools,
  };
}
