import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "@onicode/client-runtime/state/provider-instance-display";
import {
  POOL_TIER_ORDER,
  addPendingPoolMutation,
  addablePoolProviders,
  applyPendingPoolMutations,
  computeReorderedMemberIds,
  findDuplicateProviderAccountGroups,
  isFlatBalancedPool,
  poolHasMultipleEgressZones,
  poolSupportsBurnFirst,
  pruneSavedPoolMutations,
  resolveMemberHealthStatus,
  resolveMemberScopedLimits,
  resolveMemberUsageMeters,
  savePendingPoolMutation,
  type PendingPoolMutation,
} from "@onicode/client-runtime/state/provider-pool-ui";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@onicode/contracts/auth";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolId,
  ProviderPoolMemberTier,
  ProviderPoolMutationInput,
  ProviderPoolSnapBackMode,
} from "@onicode/contracts/providerPool";
import type { ServerSettings } from "@onicode/contracts/settings";
import {
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
  type ResolvedProviderPoolMember,
} from "@onicode/shared/providerPools";
import { usageLimitDisplayPercent } from "@onicode/shared/usageLimits";
import { formatDuration } from "@onicode/shared/usageLimitsCopy";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { T, part, plural, useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePoolMemberText } from "../usage/usePoolMemberText";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export type SettingsProviderPoolRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly poolId: ProviderPoolId;
};

const acknowledgedBurnFirstOveragePools = new Set<string>();
const DEFAULT_ROW_HEIGHT_PX = 64;

function computeDropTargetIndex(
  tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
  sourceIndex: number,
  translationY: number,
  rowHeights: Readonly<Record<string, number>>,
): number {
  if (tierMembers.length < 2 || translationY === 0) return sourceIndex;
  const heightOf = (index: number): number => {
    const member = tierMembers[index];
    if (!member) return DEFAULT_ROW_HEIGHT_PX;
    const measured = rowHeights[member.instanceId];
    return measured !== undefined && measured > 0 ? measured : DEFAULT_ROW_HEIGHT_PX;
  };
  let targetIndex = sourceIndex;
  if (translationY > 0) {
    let remaining = translationY;
    while (targetIndex < tierMembers.length - 1) {
      const nextHeight = heightOf(targetIndex + 1);
      if (remaining < nextHeight / 2) break;
      remaining -= nextHeight;
      targetIndex += 1;
    }
  } else {
    let remaining = -translationY;
    while (targetIndex > 0) {
      const prevHeight = heightOf(targetIndex - 1);
      if (remaining < prevHeight / 2) break;
      remaining -= prevHeight;
      targetIndex -= 1;
    }
  }
  return targetIndex;
}

function snapBackModeLabel(mode: ProviderPoolSnapBackMode, gt: ReturnType<typeof useGT>): string {
  switch (mode) {
    case "next_turn":
      return gt`Wait for cache`;
    case "new_threads_only":
      return gt`New threads only`;
    case "off":
      return gt`Off`;
  }
}

function tierDisplayLabel(tier: ProviderPoolMemberTier, gt: ReturnType<typeof useGT>): string {
  switch (tier) {
    case "burn_first":
      return gt`Burn First`;
    case "balanced":
      return gt`Balanced`;
    case "reserve":
      return gt`Reserve`;
    case "paused":
      return gt`Paused`;
  }
}

export function SettingsProviderPoolRouteScreen({
  route,
}: StaticScreenProps<SettingsProviderPoolRouteParams>) {
  const environmentId = route.params?.environmentId;
  const poolId = route.params?.poolId;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const registry = useContext(RegistryContext);
  const minuteNowMs = useNowMinuteMs();
  const [secondNowMs, setSecondNowMs] = useState<number | null>(null);
  const [pendingOps, setPendingOps] = useState<ReadonlyArray<PendingPoolMutation>>([]);
  const [draggingState, setDraggingState] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly tier: ProviderPoolMemberTier;
    readonly sourceIndex: number;
    readonly offsetY: number;
    readonly draggedHeight: number;
  } | null>(null);
  const [rowHeights, setRowHeights] = useState<Readonly<Record<string, number>>>({});
  const opSeqRef = useRef(0);

  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const serverConfig = environmentId ? (serverConfigs.get(environmentId) ?? null) : null;
  const canManage = useEnvironmentScope(environmentId ?? null, AuthProvidersManageScope);

  const mutatePoolCommand = useAtomCommand(serverEnvironment.mutateProviderPool, {
    reportFailure: false,
    reportDefect: false,
  });

  const serverPools = serverConfig?.settings.providerPools;
  const activePendingOps = pruneSavedPoolMutations(pendingOps, serverPools);
  const optimisticPools =
    serverConfig !== null && activePendingOps.length > 0
      ? applyPendingPoolMutations({
          pools: serverConfig.settings.providerPools,
          providers: serverConfig.providers,
          pending: activePendingOps,
        })
      : serverPools;

  const effectiveSettings: ServerSettings | null =
    serverConfig === null
      ? null
      : optimisticPools === serverConfig.settings.providerPools
        ? serverConfig.settings
        : { ...serverConfig.settings, providerPools: optimisticPools ?? {} };

  const pool: ResolvedProviderPool | undefined =
    serverConfig !== null && effectiveSettings !== null && poolId !== undefined
      ? resolveEffectiveProviderPools({
          settings: effectiveSettings,
          providers: serverConfig.providers,
        }).find((candidate) => candidate.poolId === poolId)
      : undefined;

  const nowMs = secondNowMs !== null && secondNowMs > minuteNowMs ? secondNowMs : minuteNowMs;
  const memberText = usePoolMemberText(nowMs);
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const needsSecondTick =
    pool?.members.some((member) => resolveMemberHealthStatus(member, nowMs).needsSecondTick) ??
    false;

  // Tick every second only while a visible reset countdown is under 2 minutes.
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- activates a 1s countdown timer only during the final 2 minutes before reset
  useEffect(() => {
    if (!needsSecondTick) return;
    const id = setInterval(() => setSecondNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [needsSecondTick]);

  const dispatchMutation = (mutation: ProviderPoolMutationInput) => {
    if (!canManage || !environmentId || serverConfig === null) return;
    const clientOpId = `mobile-pool-op-${Date.now()}-${++opSeqRef.current}`;
    const readLatestServerPools = () =>
      registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.providerPools ??
      serverConfig.settings.providerPools;
    const latestServerPools = readLatestServerPools();
    setPendingOps((current) =>
      addPendingPoolMutation(current, {
        clientOpId,
        input: mutation,
        serverPools: latestServerPools,
      }),
    );
    void mutatePoolCommand({
      environmentId,
      input: mutation,
    }).then((result) => {
      if (result._tag === "Success") {
        const settledServerPools = readLatestServerPools();
        setPendingOps((current) =>
          pruneSavedPoolMutations(
            savePendingPoolMutation(current, clientOpId, result.value.pool),
            settledServerPools,
          ),
        );
        return;
      }
      setPendingOps((current) => current.filter((entry) => entry.clientOpId !== clientOpId));
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Could not update account pool`,
          failure instanceof Error
            ? (errorDisplayMessage(failure, m) ?? failure.message)
            : gt`Please try again.`,
        );
      }
    });
  };

  const requestSetTier = (
    targetPool: ResolvedProviderPool,
    member: ResolvedProviderPoolMember,
    tier: ProviderPoolMemberTier,
  ) => {
    if (member.tier === tier) return;
    if (tier === "burn_first" && !poolSupportsBurnFirst(targetPool)) return;
    if (
      tier === "burn_first" &&
      targetPool.driver === "antigravity" &&
      !acknowledgedBurnFirstOveragePools.has(targetPool.poolId)
    ) {
      const accountName = resolveProviderInstanceDisplayName(member.provider);
      Dialog.confirm({
        title: gt`Drain ${{ account: accountName }} to 100%?`,
        message: gt`Burn First drains this account completely before spilling over to other accounts. Make sure paid overage or pay-as-you-go billing is disabled on this Google account.`,
        confirmText: gt`Set Burn First`,
        cancelText: gt`Cancel`,
        onConfirm: () => {
          acknowledgedBurnFirstOveragePools.add(targetPool.poolId);
          void Haptics.selectionAsync();
          dispatchMutation({
            op: "setMemberTier",
            poolId: targetPool.poolId,
            instanceId: member.instanceId,
            tier: "burn_first",
          });
        },
      });
      return;
    }
    void Haptics.selectionAsync();
    dispatchMutation({
      op: "setMemberTier",
      poolId: targetPool.poolId,
      instanceId: member.instanceId,
      tier,
    });
  };

  const stepMemberInTier = (
    targetPool: ResolvedProviderPool,
    tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
    indexInTier: number,
    direction: "up" | "down",
  ) => {
    const source = tierMembers[indexInTier];
    const target = tierMembers[indexInTier + (direction === "up" ? -1 : 1)];
    if (!source || !target) return;
    const nextOrder = computeReorderedMemberIds({
      pool: targetPool,
      existingConfig: effectiveSettings?.providerPools?.[targetPool.poolId],
      sourceId: source.instanceId,
      targetId: target.instanceId,
      position: direction === "up" ? "before" : "after",
    });
    if (!nextOrder) return;
    void Haptics.selectionAsync();
    dispatchMutation({
      op: "reorderMembers",
      poolId: targetPool.poolId,
      orderedInstanceIds: [...nextOrder],
    });
  };

  const handleDragEndInTier = (
    targetPool: ResolvedProviderPool,
    tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
    sourceIndex: number,
    translationY: number,
    cancelled: boolean,
  ) => {
    setDraggingState(null);
    if (cancelled || tierMembers.length < 2) return;
    const targetIndex = computeDropTargetIndex(tierMembers, sourceIndex, translationY, rowHeights);
    if (targetIndex === sourceIndex) return;
    const source = tierMembers[sourceIndex];
    const target = tierMembers[targetIndex];
    if (!source || !target) return;
    const nextOrder = computeReorderedMemberIds({
      pool: targetPool,
      existingConfig: effectiveSettings?.providerPools?.[targetPool.poolId],
      sourceId: source.instanceId,
      targetId: target.instanceId,
      position: targetIndex < sourceIndex ? "before" : "after",
    });
    if (!nextOrder) return;
    void Haptics.selectionAsync();
    dispatchMutation({
      op: "reorderMembers",
      poolId: targetPool.poolId,
      orderedInstanceIds: [...nextOrder],
    });
  };

  const openAccountSignIn = (instanceId: ProviderInstanceId) => {
    if (!environmentId) return;
    navigation.navigate("SettingsProvider", {
      environmentId,
      instanceId,
    });
  };

  if (!environmentId || !poolId || !pool) {
    return (
      <SettingsScreen title={gt`Account pool`}>
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-5 pt-6"
        >
          <Text className="text-foreground-muted">
            <T>This account pool is no longer available on this environment.</T>
          </Text>
        </ScreenScrollView>
      </SettingsScreen>
    );
  }

  const supportsBurnFirst = poolSupportsBurnFirst(pool);
  const flatBalanced = isFlatBalancedPool(pool);
  const hasBurnFirst = pool.members.some((member) => member.tier === "burn_first");
  const hasMultipleZones = poolHasMultipleEgressZones(pool);
  const addableProviders =
    canManage && !pool.isImplicit && serverConfig !== null
      ? addablePoolProviders({
          pool,
          storedPool: effectiveSettings?.providerPools?.[pool.poolId],
          providers: serverConfig.providers,
        })
      : [];
  // The pool lists one account of each identity, so only the provider list can show a duplicate.
  const duplicateGroups = findDuplicateProviderAccountGroups(
    (serverConfig?.providers ?? []).filter((provider) => provider.driver === pool.driver),
  );
  const snapBackMode: ProviderPoolSnapBackMode = pool.snapBackMode ?? "next_turn";

  const describeHealthLines = (member: ResolvedProviderPoolMember) => {
    const status = resolveMemberHealthStatus(member, nowMs);
    const text = memberText.status(status);
    const quiet = status.kind === "pay_per_use" || status.kind === "disabled";
    return {
      lines: text
        ? [{ text, tone: quiet ? ("muted" as const) : ("danger" as const) }]
        : resolveMemberScopedLimits(member.provider, nowMs).map((limit) => ({
            text: memberText.scopedLimit(limit),
            tone: "warning" as const,
          })),
      showSignIn: status.kind === "auth_broken" && member.provider.setup?.canAuthenticate === true,
    };
  };

  const renderMemberRow = (
    member: ResolvedProviderPoolMember,
    tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
    indexInTier: number,
    showDivider: boolean,
  ) => {
    const displayName = resolveProviderInstanceDisplayName(member.provider);
    const accentColor = normalizeProviderAccentColor(member.provider.accentColor);
    const meters = resolveMemberUsageMeters(member.provider, nowMs);
    const health = describeHealthLines(member);
    const egressZone = member.provider.managedPool?.egressZone?.trim();
    const activeAccounts = member.provider.managedPool?.activeAccounts;
    const isPaused = member.tier === "paused";
    const isDraggingThis = draggingState?.instanceId === member.instanceId;
    const rankPrefix =
      member.tier === "burn_first"
        ? `#${indexInTier + 1}`
        : member.tier === "reserve"
          ? `R${indexInTier + 1}`
          : null;

    const actions: MenuAction[] = [
      ...(supportsBurnFirst
        ? [
            {
              id: "tier:burn_first",
              title: gt`Burn First`,
              state: member.tier === "burn_first" ? ("on" as const) : ("off" as const),
            },
          ]
        : []),
      {
        id: "tier:balanced",
        title: gt`Balanced`,
        state: member.tier === "balanced" ? ("on" as const) : ("off" as const),
      },
      {
        id: "tier:reserve",
        title: gt`Reserve`,
        state: member.tier === "reserve" ? ("on" as const) : ("off" as const),
      },
      {
        id: "tier:paused",
        title: gt`Paused`,
        state: member.tier === "paused" ? ("on" as const) : ("off" as const),
      },
      ...(indexInTier > 0
        ? [
            {
              id: "move:up",
              title: gt`Move up`,
            },
          ]
        : []),
      ...(indexInTier < tierMembers.length - 1
        ? [
            {
              id: "move:down",
              title: gt`Move down`,
            },
          ]
        : []),
      {
        id: "account:settings",
        title: gt`Account settings`,
      },
      ...(!pool.isImplicit && pool.members.length > 1
        ? [
            {
              id: "member:remove",
              title: gt`Remove from pool`,
              attributes: { destructive: true },
            },
          ]
        : []),
    ];

    const onMenuAction = (actionId: string) => {
      switch (actionId) {
        case "tier:burn_first":
          requestSetTier(pool, member, "burn_first");
          return;
        case "tier:balanced":
          requestSetTier(pool, member, "balanced");
          return;
        case "tier:reserve":
          requestSetTier(pool, member, "reserve");
          return;
        case "tier:paused":
          requestSetTier(pool, member, "paused");
          return;
        case "move:up":
          stepMemberInTier(pool, tierMembers, indexInTier, "up");
          return;
        case "move:down":
          stepMemberInTier(pool, tierMembers, indexInTier, "down");
          return;
        case "account:settings":
          navigation.navigate("SettingsProvider", {
            environmentId,
            instanceId: member.instanceId,
          });
          return;
        case "member:remove":
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          dispatchMutation({
            op: "removeMember",
            poolId: pool.poolId,
            instanceId: member.instanceId,
          });
          return;
      }
    };

    const meterPercent = (remaining: number) => usageLimitDisplayPercent(remaining, showUsed);
    const meterParts = [
      meters.session !== null
        ? showUsed
          ? gt`5h ${{ percent: meterPercent(meters.session.remaining) }}% used`
          : gt`5h ${{ percent: meterPercent(meters.session.remaining) }}% left`
        : null,
      meters.weekly !== null
        ? showUsed
          ? gt`7d ${{ percent: meterPercent(meters.weekly.remaining) }}% used`
          : gt`7d ${{ percent: meterPercent(meters.weekly.remaining) }}% left`
        : null,
    ].filter((part) => part !== null);
    const meterSummary = [
      ...meterParts,
      ...(meterParts.length > 0 && meters.stale && meters.checkedAtMs !== null
        ? [gt`read ${{ time: formatDuration(nowMs - meters.checkedAtMs, m) }} ago`]
        : []),
    ].join(" · ");

    const draggingThisTier = draggingState !== null && draggingState.tier === member.tier;
    const dragTargetIndex = draggingThisTier
      ? computeDropTargetIndex(
          tierMembers,
          draggingState.sourceIndex,
          draggingState.offsetY,
          rowHeights,
        )
      : -1;
    const siblingShiftY =
      !draggingThisTier || isDraggingThis
        ? 0
        : draggingState.sourceIndex < dragTargetIndex &&
            indexInTier > draggingState.sourceIndex &&
            indexInTier <= dragTargetIndex
          ? -draggingState.draggedHeight
          : draggingState.sourceIndex > dragTargetIndex &&
              indexInTier < draggingState.sourceIndex &&
              indexInTier >= dragTargetIndex
            ? draggingState.draggedHeight
            : 0;

    return (
      <View
        key={member.instanceId}
        onLayout={(event) => {
          const rounded = Math.round(event.nativeEvent.layout.height);
          if (rounded > 0) {
            setRowHeights((current) =>
              current[member.instanceId] === rounded
                ? current
                : { ...current, [member.instanceId]: rounded },
            );
          }
        }}
        className={cn(
          "flex-row items-center bg-grouped-card",
          showDivider && !isDraggingThis && "border-t border-border-subtle",
          isPaused && "opacity-65",
        )}
        style={
          isDraggingThis
            ? {
                transform: [{ translateY: draggingState.offsetY }],
                zIndex: 10,
                opacity: 0.94,
              }
            : siblingShiftY !== 0
              ? {
                  transform: [{ translateY: siblingShiftY }],
                }
              : undefined
        }
      >
        {canManage && tierMembers.length > 1 ? (
          <SettingsDragHandle
            title={displayName}
            canMoveUp={indexInTier > 0}
            canMoveDown={indexInTier < tierMembers.length - 1}
            onStart={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              const measured = rowHeights[member.instanceId];
              setDraggingState({
                instanceId: member.instanceId,
                tier: member.tier,
                sourceIndex: indexInTier,
                offsetY: 0,
                draggedHeight:
                  measured !== undefined && measured > 0 ? measured : DEFAULT_ROW_HEIGHT_PX,
              });
            }}
            onMove={(translationY) =>
              setDraggingState((current) =>
                current?.instanceId === member.instanceId
                  ? { ...current, offsetY: translationY }
                  : current,
              )
            }
            onEnd={(translationY, cancelled) =>
              handleDragEndInTier(pool, tierMembers, indexInTier, translationY, cancelled)
            }
            onStep={(direction) => stepMemberInTier(pool, tierMembers, indexInTier, direction)}
          />
        ) : (
          <View className="w-4" />
        )}

        <View className="min-w-0 flex-1 py-3 pr-2">
          <View className="flex-row items-center gap-1.5">
            {rankPrefix ? (
              <Text
                className={cn(
                  "text-xs font-oni-semibold tabular-nums",
                  member.tier === "burn_first"
                    ? "text-warning-foreground"
                    : "text-foreground-muted",
                )}
              >
                {rankPrefix}
              </Text>
            ) : null}
            {accentColor ? (
              <View
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: accentColor }}
              />
            ) : null}
            <Text
              className="min-w-0 shrink text-base font-oni-medium text-foreground"
              numberOfLines={1}
            >
              {displayName}
            </Text>
            {egressZone ? (
              <View className="rounded bg-subtle px-1.5 py-0.5">
                <Text className="text-2xs font-oni-medium text-foreground-muted">
                  {egressZone.toUpperCase()}
                </Text>
              </View>
            ) : null}
            {typeof activeAccounts === "number" && activeAccounts > 1 ? (
              <Text className="text-xs tabular-nums text-foreground-muted">{`${activeAccounts}×`}</Text>
            ) : null}
          </View>

          {meterSummary ? (
            <Text
              className={cn("mt-0.5 text-xs tabular-nums text-foreground-muted")}
              numberOfLines={1}
            >
              {meterSummary}
            </Text>
          ) : null}

          {health.lines.length > 0 ? (
            <View className="mt-1 flex-row items-center gap-2">
              <View className="shrink">
                {health.lines.map((line) => (
                  <Text
                    key={line.text}
                    className={cn(
                      "text-xs",
                      line.tone === "danger"
                        ? "text-danger-foreground"
                        : line.tone === "warning"
                          ? "text-warning-foreground"
                          : "text-foreground-muted",
                    )}
                    numberOfLines={2}
                  >
                    {line.text}
                  </Text>
                ))}
              </View>
              {health.showSignIn ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Sign in to ${{ account: displayName }}`}
                  onPress={() => openAccountSignIn(member.instanceId)}
                  className="rounded-md border border-border-subtle bg-screen px-2 py-0.5 active:opacity-60"
                >
                  <Text className="text-xs font-oni-medium text-foreground">
                    <T>Sign in</T>
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {canManage ? (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Priority tier for ${{ account: displayName }}: ${{ tier: tierDisplayLabel(member.tier, gt) }}`}
            actions={actions}
            onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
          >
            <View className="mr-3 min-h-[44px] flex-row items-center gap-1 rounded-lg border border-border-subtle bg-screen px-2.5 py-1.5">
              <Text
                className={cn(
                  "text-xs font-oni-medium",
                  member.tier === "burn_first"
                    ? "text-warning-foreground"
                    : member.tier === "paused"
                      ? "text-foreground-muted"
                      : "text-foreground",
                )}
                numberOfLines={1}
              >
                {tierDisplayLabel(member.tier, gt)}
              </Text>
              <SymbolView
                name={{ ios: "chevron.up.chevron.down", android: "keyboard_arrow_down" }}
                size={11}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            </View>
          </Menu>
        ) : (
          <Text className="mr-4 text-xs text-foreground-muted">
            {tierDisplayLabel(member.tier, gt)}
          </Text>
        )}
      </View>
    );
  };

  const tierGroups = flatBalanced
    ? [{ tier: "balanced" as const, members: pool.members, showHeader: false }]
    : POOL_TIER_ORDER.map((tier) => ({
        tier,
        members: pool.members.filter((member) => member.tier === tier),
        showHeader: true,
      })).filter((group) => group.members.length > 0);

  return (
    <SettingsScreen title={pool.label}>
      <ScreenScrollView
        className="flex-1"
        scrollEnabled={draggingState === null}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="flex-row items-start gap-3 px-1">
          <View className="pt-0.5">
            <ProviderIcon provider={pool.driver} size={22} />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-base font-oni-semibold text-foreground">
              {gt`${{ label: pool.label }} · ${plural(
                { count: pool.members.length },
                {
                  one: part`${{ count: pool.members.length }} account`,
                  other: part`${{ count: pool.members.length }} accounts`,
                },
              )}`}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {pool.mode === "manual"
                ? gt`Threads stay on the account you pick. Only threads set to Auto move.`
                : hasBurnFirst
                  ? gt`Uses up Burn First accounts in order, then the Balanced account with the most quota left, then Reserve.`
                  : gt`Starts work on the Balanced account with the most quota left. Reserve is used when those run low.`}
            </Text>
          </View>
        </View>

        {duplicateGroups.length > 0 ? (
          <View className="rounded-xl border border-warning-foreground/30 bg-grouped-card px-4 py-3">
            <Text className="text-sm font-oni-medium text-warning-foreground">
              <T>Duplicate account detected</T>
            </Text>
            <Text className="mt-0.5 text-xs text-foreground-muted">
              <T>
                Two accounts in this pool are signed in to the same subscription. Remove or pause
                the duplicate to avoid double-counting headroom.
              </T>
            </Text>
          </View>
        ) : null}

        {tierGroups.map((group) => (
          <SettingsSection
            key={group.tier}
            {...(group.showHeader ? { title: tierDisplayLabel(group.tier, gt) } : {})}
          >
            {group.members.map((member, index) =>
              renderMemberRow(member, group.members, index, index > 0),
            )}
          </SettingsSection>
        ))}

        {addableProviders.length > 0 ? (
          <SettingsSection>
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt`Add account to pool`}
              actions={addableProviders.map((provider) => ({
                id: provider.instanceId,
                title: resolveProviderInstanceDisplayName(provider),
              }))}
              onPressAction={({ nativeEvent }) => {
                const instanceId = addableProviders.find(
                  (provider) => provider.instanceId === nativeEvent.event,
                )?.instanceId;
                if (!instanceId) return;
                void Haptics.selectionAsync();
                dispatchMutation({
                  op: "enrollMember",
                  poolId: pool.poolId,
                  instanceId,
                });
              }}
            >
              <View className="min-h-[48px] flex-row items-center justify-between bg-grouped-card px-4 py-3">
                <Text className="text-base font-oni-medium text-accent-foreground">
                  <T>Add account to pool</T>
                </Text>
                <SymbolView
                  name="plus"
                  size={15}
                  tintColorClassName="accent-accent-foreground"
                  type="monochrome"
                />
              </View>
            </Menu>
          </SettingsSection>
        ) : null}

        <SettingsSection title={gt`Policy`}>
          {pool.mode === "manual" ? (
            <View className="border-b border-border-subtle">
              <SettingsSwitchRow
                label={gt`Automatic routing`}
                subtitle={gt`Choose an account for each new thread automatically.`}
                value={false}
                disabled={!canManage}
                onValueChange={(value) => {
                  if (!value) return;
                  void Haptics.selectionAsync();
                  dispatchMutation({
                    op: "updatePoolPolicy",
                    poolId: pool.poolId,
                    mode: hasBurnFirst ? "priority_drain" : "balanced_headroom",
                  });
                }}
              />
            </View>
          ) : null}
          <SettingsSwitchRow
            label={gt`Automatic failover`}
            subtitle={gt`Continue a run on another account when its own runs out, is signed out or keeps failing.`}
            value={pool.autoFailover}
            disabled={!canManage}
            onValueChange={(value) => {
              void Haptics.selectionAsync();
              dispatchMutation({
                op: "updatePoolPolicy",
                poolId: pool.poolId,
                autoFailover: value,
              });
            }}
          />

          {hasBurnFirst ? (
            <View className="border-t border-border-subtle">
              <Menu
                accessible
                accessibilityRole="button"
                accessibilityLabel={gt`Auto-reclaim Burn First: ${{ mode: snapBackModeLabel(snapBackMode, gt) }}`}
                actions={(["next_turn", "new_threads_only", "off"] as const).map((mode) => ({
                  id: mode,
                  title: snapBackModeLabel(mode, gt),
                  state: snapBackMode === mode ? ("on" as const) : ("off" as const),
                }))}
                onPressAction={({ nativeEvent }) => {
                  if (!canManage) return;
                  const nextMode = nativeEvent.event as ProviderPoolSnapBackMode;
                  void Haptics.selectionAsync();
                  dispatchMutation({
                    op: "updatePoolPolicy",
                    poolId: pool.poolId,
                    snapBackMode: nextMode,
                  });
                }}
              >
                <View className="min-h-[52px] flex-row items-center justify-between gap-3 bg-grouped-card px-4 py-3">
                  <View className="min-w-0 flex-1">
                    <Text className="text-base text-foreground">
                      <T>Auto-reclaim Burn First</T>
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      <T>Move Auto threads back once a Burn First account recovers quota.</T>
                    </Text>
                  </View>
                  <View className="flex-row items-center gap-1">
                    <Text className="text-sm text-foreground-muted">
                      {snapBackModeLabel(snapBackMode, gt)}
                    </Text>
                    <SymbolView
                      name={{ ios: "chevron.up.chevron.down", android: "keyboard_arrow_down" }}
                      size={12}
                      tintColorClassName="accent-icon-subtle"
                      type="monochrome"
                    />
                  </View>
                </View>
              </Menu>
            </View>
          ) : null}

          {hasMultipleZones ? (
            <View className="border-t border-border-subtle">
              <SettingsSwitchRow
                label={gt`Allow cross-region spillover`}
                subtitle={gt`Let new and running threads use accounts in another region. Off keeps each thread in its own region.`}
                value={pool.allowCrossZoneSpillover === true}
                disabled={!canManage}
                onValueChange={(value) => {
                  void Haptics.selectionAsync();
                  dispatchMutation({
                    op: "updatePoolPolicy",
                    poolId: pool.poolId,
                    allowCrossZoneSpillover: value,
                  });
                }}
              />
            </View>
          ) : null}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
