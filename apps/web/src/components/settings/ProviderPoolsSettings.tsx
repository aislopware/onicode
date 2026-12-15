import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderPoolConfig,
  type ProviderPoolRoutingMode,
  type ServerProvider,
  type ServerSettings,
} from "@onicode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { resolveProviderInstanceDisplayName } from "@onicode/client-runtime/state/provider-instance-display";
import {
  providerHeadroom,
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
} from "@onicode/shared/providerPools";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T, part, plural, useGT } from "gt-react";
import { useContext, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, RefreshCwIcon } from "~/icons";
import { m as resolveNow } from "~/i18n/messages";
import { useNowMinute } from "../../hooks/useNowMinute";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { nextUnusedProviderAccentColor } from "./ProviderAccentColorPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

function toPoolConfig(
  pool: ResolvedProviderPool,
  existingConfig: ProviderPoolConfig | undefined,
  overrides?: Partial<ProviderPoolConfig>,
): ProviderPoolConfig {
  const base: ProviderPoolConfig = existingConfig ?? {
    driver: pool.driver,
    label: pool.label,
    mode: pool.mode,
    autoFailover: pool.autoFailover,
    softReservePercent: pool.softReservePercent,
    preferSameEgressZone: pool.preferSameEgressZone,
    members: pool.members.map((member) => ({
      instanceId: member.instanceId,
      role: member.role,
      ...(member.maxConcurrentRuns !== undefined
        ? { maxConcurrentRuns: member.maxConcurrentRuns }
        : {}),
    })),
  };
  return {
    ...base,
    ...overrides,
  };
}

function nextAntigravityInstanceSlot(existingIds: ReadonlySet<string>): {
  readonly index: number;
  readonly instanceId: ProviderInstanceId;
} {
  let index = 2;
  while (existingIds.has(`antigravity-${index}`)) {
    index += 1;
  }
  return { index, instanceId: ProviderInstanceId.make(`antigravity-${index}`) };
}

export function ProviderPoolsSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly canAddProvider: boolean;
  readonly onUpdateSettings: (patch: Pick<ServerSettings, "providerPools">) => void;
  readonly onCreateInstance: (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly onSelectInstance: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const nowMs = Date.parse(useNowMinute());
  const [syncingManaged, setSyncingManaged] = useState(false);
  const [addingGoogle, setAddingGoogle] = useState(false);

  // Subscribe to live provider snapshots (including checkedAt updates) so headroom never goes stale.
  const liveProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? props.providers;

  const syncManagedCommand = useAtomCommand(serverEnvironment.syncManagedClaudePools, {
    reportFailure: false,
  });
  const startAuthCommand = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
  });

  const pools = resolveEffectiveProviderPools({
    settings: props.settings,
    providers: liveProviders,
  }).filter((pool) => pool.members.length >= 2 || !pool.isImplicit);

  const hasManagedClaude = liveProviders.some(
    (provider) => provider.driver === "claudeAgent" && provider.managedPool !== undefined,
  );
  const hasAntigravityInstalled = liveProviders.some(
    (provider) => provider.driver === "antigravity" && provider.installed,
  );

  if (pools.length === 0 && !hasManagedClaude && !hasAntigravityInstalled) {
    return null;
  }

  const updatePool = (pool: ResolvedProviderPool, overrides: Partial<ProviderPoolConfig>) => {
    const existingConfig = props.settings.providerPools?.[pool.poolId];
    const nextConfig = toPoolConfig(pool, existingConfig, overrides);
    props.onUpdateSettings({
      providerPools: {
        [pool.poolId]: nextConfig,
      },
    });
  };

  const moveMember = (pool: ResolvedProviderPool, index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= pool.members.length) return;
    const fromId = pool.members[index]?.instanceId;
    const toId = pool.members[targetIndex]?.instanceId;
    if (!fromId || !toId) return;
    const existingConfig = props.settings.providerPools?.[pool.poolId];
    const baseMembers = existingConfig
      ? [...existingConfig.members]
      : pool.members.map((member) => ({
          instanceId: member.instanceId,
          role: member.role,
          ...(member.maxConcurrentRuns !== undefined
            ? { maxConcurrentRuns: member.maxConcurrentRuns }
            : {}),
        }));
    const fullFromIndex = baseMembers.findIndex((member) => member.instanceId === fromId);
    const fullToIndex = baseMembers.findIndex((member) => member.instanceId === toId);
    if (fullFromIndex < 0 || fullToIndex < 0) return;
    const nextMembers = [...baseMembers];
    const [moved] = nextMembers.splice(fullFromIndex, 1);
    if (!moved) return;
    nextMembers.splice(fullToIndex, 0, moved);
    updatePool(pool, { members: nextMembers });
  };

  const handleSyncManagedClaude = async () => {
    if (syncingManaged || props.readOnly) return;
    setSyncingManaged(true);
    const result = await syncManagedCommand({
      environmentId: props.environmentId,
      input: {},
    });
    setSyncingManaged(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not sync Managed Claude pools`,
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, resolveNow) ?? error.message)
                : gt`Managed Claude status could not be read.`,
          }),
        );
      }
      return;
    }
    const syncedPools = result.value.pools;
    const createdCount = syncedPools.filter((pool) => pool.created).length;
    const updatedCount = syncedPools.filter((pool) => pool.updated).length;
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Managed Claude pools synced`,
        description:
          createdCount > 0 || updatedCount > 0
            ? gt`${plural(
                { count: syncedPools.length },
                {
                  one: part`Synced ${{ count: syncedPools.length }} pool (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
                  other: part`Synced ${{ count: syncedPools.length }} pools (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
                },
              )}`
            : gt`${plural(
                { count: syncedPools.length },
                {
                  one: part`${{ count: syncedPools.length }} pool is up to date.`,
                  other: part`All ${{ count: syncedPools.length }} pools are up to date.`,
                },
              )}`,
      }),
    );
  };

  const handleAddGoogleAccount = async () => {
    if (addingGoogle || props.readOnly || !props.canAddProvider) return;
    setAddingGoogle(true);
    const existingIds = new Set<string>([
      ...Object.keys(props.settings.providerInstances ?? {}),
      ...liveProviders.map((provider) => provider.instanceId),
    ]);
    const { index: slotIndex, instanceId } = nextAntigravityInstanceSlot(existingIds);
    const accentColor = nextUnusedProviderAccentColor(
      liveProviders
        .filter((provider) => provider.driver === "antigravity")
        .map((provider) => provider.accentColor),
    );
    const created = await props.onCreateInstance(instanceId, {
      driver: ProviderDriverKind.make("antigravity"),
      displayName: gt`Antigravity ${{ number: slotIndex }}`,
      accentColor,
      enabled: true,
    });
    if (!created) {
      setAddingGoogle(false);
      return;
    }
    // If the user already saved an explicit Antigravity pool and this session can write settings,
    // enroll the new account using the latest stored pool config so concurrent pool edits survive.
    if (props.canWriteSettings) {
      const latestPools =
        registry.get(serverEnvironment.configValueAtom(props.environmentId))?.settings
          .providerPools ?? props.settings.providerPools;
      const existingAgPoolEntry = Object.entries(latestPools ?? {}).find(
        ([, config]) => config.driver === "antigravity",
      );
      if (
        existingAgPoolEntry &&
        !existingAgPoolEntry[1].members.some((member) => member.instanceId === instanceId)
      ) {
        const [poolId, poolConfig] = existingAgPoolEntry;
        props.onUpdateSettings({
          providerPools: {
            [ProviderPoolId.make(poolId)]: {
              ...poolConfig,
              members: [...poolConfig.members, { instanceId, role: "primary" as const }],
            },
          },
        });
      }
    }
    props.onSelectInstance(instanceId);
    let lastFailure: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const authResult = await startAuthCommand({
        environmentId: props.environmentId,
        input: {
          instanceId,
          callbackMode: readProviderAuthCallbackMode(props.environmentId),
        },
      });
      if (authResult._tag === "Success") {
        lastFailure = null;
        break;
      }
      if (isAtomCommandInterrupted(authResult)) {
        lastFailure = null;
        break;
      }
      lastFailure = squashAtomCommandFailure(authResult);
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (lastFailure !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start Google sign-in`,
          description:
            lastFailure instanceof Error
              ? (errorDisplayMessage(lastFailure, resolveNow) ?? lastFailure.message)
              : gt`Open the new account below to finish signing in.`,
        }),
      );
    }
    setAddingGoogle(false);
  };

  return (
    <SettingsSection
      title={gt`Account pools`}
      description={gt`Combine multiple subscription accounts for parallel subagents, one-click limit switching, and optional automatic failover.`}
      headerAction={
        !props.readOnly ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {hasManagedClaude ? (
              <Button
                size="xs"
                variant="outline"
                disabled={syncingManaged}
                onClick={() => void handleSyncManagedClaude()}
              >
                <RefreshCwIcon
                  ref={syncingManaged ? observeVisibleAnimation : undefined}
                  className={cn("size-3.5", syncingManaged && "motion-safe:visible-animate-spin")}
                  aria-hidden
                />
                {syncingManaged ? gt`Syncing…` : gt`Sync Managed Claude pools`}
              </Button>
            ) : null}
            {hasAntigravityInstalled && props.canAddProvider ? (
              <Button
                size="xs"
                variant="outline"
                disabled={addingGoogle}
                onClick={() => void handleAddGoogleAccount()}
              >
                <PlusIcon className="size-3.5" aria-hidden />
                {addingGoogle ? gt`Adding…` : gt`Add Google account`}
              </Button>
            ) : null}
          </div>
        ) : null
      }
    >
      {pools.length === 0 ? (
        <SettingsGroup divided={false}>
          <SettingsRow
            title={gt`No multi-account pools yet`}
            description={gt`Add a second Antigravity Google account or sync Managed Claude pools on ${{ environment: props.environmentLabel }} to configure pool routing.`}
          />
        </SettingsGroup>
      ) : (
        pools.map((pool) => (
          <SettingsGroup key={pool.poolId} divided>
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={pool.driver}
                    displayName={pool.label}
                    className="size-4"
                    iconClassName="size-4"
                    indicatorBackground="var(--card)"
                  />
                  <span>{pool.label}</span>
                  <span className="text-xs font-normal text-muted-foreground">
                    ·{" "}
                    {gt`${plural(
                      { count: pool.members.length },
                      {
                        one: part`${{ count: pool.members.length }} account`,
                        other: part`${{ count: pool.members.length }} accounts`,
                      },
                    )}`}
                  </span>
                </span>
              }
              description={gt`Choose how Auto threads and delegated subagents pick an account in this pool.`}
              control={
                <ToggleGroup
                  aria-label={gt`Routing mode for ${{ pool: pool.label }}`}
                  value={[pool.mode]}
                  onValueChange={(next) => {
                    const mode = next[0] as ProviderPoolRoutingMode | undefined;
                    if (!mode || mode === pool.mode || !props.canWriteSettings) return;
                    updatePool(pool, { mode });
                  }}
                >
                  <Toggle value="priority_drain" disabled={!props.canWriteSettings}>
                    <T>Priority</T>
                  </Toggle>
                  <Toggle value="balanced_headroom" disabled={!props.canWriteSettings}>
                    <T>Balanced</T>
                  </Toggle>
                  <Toggle value="manual" disabled={!props.canWriteSettings}>
                    <T>Manual</T>
                  </Toggle>
                </ToggleGroup>
              }
            />
            <SettingsRow
              title={gt`Auto-failover on quota limit`}
              description={gt`Automatically continue Auto threads on the next account when quota runs out. Cross-account failover starts a fresh session with a summary.`}
              control={
                <Switch
                  checked={pool.autoFailover}
                  disabled={!props.canWriteSettings || pool.mode === "manual"}
                  aria-label={gt`Auto-failover for ${{ pool: pool.label }}`}
                  onCheckedChange={(checked) => updatePool(pool, { autoFailover: checked })}
                />
              }
            />
            <div className="divide-y divide-border/70 px-4 py-1.5">
              {pool.members.map((member, index) => {
                const headroom = providerHeadroom(member.provider, nowMs);
                const label = resolveProviderInstanceDisplayName(member.provider);
                const zoneLabel =
                  member.provider.managedPool?.countryCode ??
                  (member.provider.managedPool?.egressZone &&
                  member.provider.managedPool.egressZone !== "default"
                    ? member.provider.managedPool.egressZone.toUpperCase()
                    : null);
                const accountCount = member.provider.managedPool?.activeAccounts;
                return (
                  <div
                    key={member.instanceId}
                    className="flex min-w-0 items-center justify-between gap-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums">
                        {index + 1}.
                      </span>
                      {member.provider.accentColor ? (
                        <span
                          aria-hidden
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: member.provider.accentColor }}
                        />
                      ) : null}
                      <span className="truncate font-medium text-foreground">{label}</span>
                      {zoneLabel ? (
                        <span className="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                          {zoneLabel}
                        </span>
                      ) : null}
                      {accountCount !== undefined && accountCount > 1 ? (
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {gt`${{ count: accountCount }}×`}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={cn(
                          "text-xs",
                          headroom.stale || headroom.headroomPercent === null
                            ? "text-muted-foreground"
                            : headroom.exhausted
                              ? "tabular-nums text-warning-foreground"
                              : "tabular-nums text-muted-foreground",
                        )}
                      >
                        {headroom.stale || headroom.headroomPercent === null
                          ? "-"
                          : gt`${{ percent: Math.round(headroom.headroomPercent) }}% left`}
                      </span>
                      <div className="flex items-center gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={!props.canWriteSettings || index === 0}
                          aria-label={gt`Move ${{ account: label }} up`}
                          onClick={() => moveMember(pool, index, -1)}
                        >
                          <ArrowUpIcon className="size-3.5" aria-hidden />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={!props.canWriteSettings || index === pool.members.length - 1}
                          aria-label={gt`Move ${{ account: label }} down`}
                          onClick={() => moveMember(pool, index, 1)}
                        >
                          <ArrowDownIcon className="size-3.5" aria-hidden />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </SettingsGroup>
        ))
      )}
    </SettingsSection>
  );
}
