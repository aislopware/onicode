import {
  ProviderDriverKind,
  ProviderInstanceId,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderPoolId,
  type ProviderPoolMemberTier,
  type ProviderPoolMutationInput,
  type ProviderPoolSnapBackMode,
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
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
  type ResolvedProviderPoolMember,
} from "@onicode/shared/providerPools";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { type DragEvent, type KeyboardEvent, useContext, useEffect, useRef, useState } from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  GripVerticalIcon,
  PauseIcon,
  PlusIcon,
  RefreshCwIcon,
  ScaleIcon,
  Settings2Icon,
  ShieldIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "~/icons";
import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { nextUnusedProviderAccentColor } from "./ProviderAccentColorPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";
import {
  POOL_TIER_ORDER,
  applyPendingPoolMutations,
  computeReorderedMemberIds,
  computeSetTierTargetIndex,
  findDuplicateProviderAccountGroups,
  formatCompactCountdown,
  isFlatBalancedPool,
  poolHasMultipleEgressZones,
  poolSupportsBurnFirst,
  pruneReconciledPendingPoolMutations,
  resolveMemberHealthStatus,
  resolveMemberUsageMeters,
  type PendingPoolMutation,
} from "./providerPoolCards.logic";

const OVERAGE_ACK_STORAGE_KEY = "onicode.pool.burnFirstOverageAck";
const ONBOARDING_DISMISSED_STORAGE_KEY = "onicode.pool.onboardingDismissed";

function readBooleanStorage(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeBooleanStorage(key: string, value: boolean): void {
  try {
    if (value) {
      window.localStorage.setItem(key, "1");
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

function readDismissedPoolIds(): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(ONBOARDING_DISMISSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((entry): entry is string => typeof entry === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function saveDismissedPoolId(poolId: string): void {
  try {
    const next = new Set(readDismissedPoolIds());
    next.add(poolId);
    window.localStorage.setItem(ONBOARDING_DISMISSED_STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // Ignore storage quota or restricted context errors.
  }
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

function meterToneClass(percent: number | null, blocked: boolean): string {
  if (blocked || (percent !== null && percent <= 0)) return "bg-destructive";
  if (percent === null) return "bg-muted-foreground/30";
  if (percent <= 12) return "bg-warning";
  return "bg-foreground/75";
}

function MiniUsageBar(props: {
  readonly label: string;
  readonly remaining: number | null;
  readonly barrierRemainingPercent?: number | undefined;
  readonly blocked: boolean;
}) {
  const width = props.remaining === null ? 0 : Math.max(0, Math.min(100, props.remaining));
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-4 shrink-0 text-right text-2xs text-muted-foreground">{props.label}</span>
      <div className="relative h-1.5 w-11 overflow-hidden rounded-full bg-secondary">
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-150",
            meterToneClass(props.remaining, props.blocked),
          )}
          style={{ width: `${width}%` }}
        />
        {props.barrierRemainingPercent !== undefined ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-foreground/35"
            style={{ left: `${props.barrierRemainingPercent}%` }}
          />
        ) : null}
      </div>
      <span
        className={cn(
          "w-7 shrink-0 text-right text-2xs tabular-nums",
          props.blocked || (props.remaining !== null && props.remaining <= 0)
            ? "font-medium text-destructive"
            : "text-muted-foreground",
        )}
      >
        {props.remaining === null ? "-" : `${props.remaining}%`}
      </span>
    </div>
  );
}

interface PendingOverageConfirmation {
  readonly poolId: ProviderPoolId;
  readonly instanceId: ProviderInstanceId;
  readonly accountLabel: string;
  readonly targetIndex?: number | undefined;
}

interface DragState {
  readonly poolId: ProviderPoolId;
  readonly sourceId: ProviderInstanceId;
  readonly sourceTier: ProviderPoolMemberTier;
}

interface DropHoverState {
  readonly poolId: ProviderPoolId;
  readonly targetId?: ProviderInstanceId | undefined;
  readonly targetTier: ProviderPoolMemberTier;
  readonly position: "before" | "after";
}

export function ProviderPoolsSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly canAddProvider: boolean;
  readonly onUpdateSettings?: ((patch: Pick<ServerSettings, "providerPools">) => void) | undefined;
  readonly onCreateInstance: (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly onSelectInstance: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const resolveNow = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const minuteNowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [secondNowMs, setSecondNowMs] = useState<number | null>(null);
  const [syncingManaged, setSyncingManaged] = useState(false);
  const [addingGoogle, setAddingGoogle] = useState(false);
  const [reauthingInstanceId, setReauthingInstanceId] = useState<ProviderInstanceId | null>(null);
  const [pendingOps, setPendingOps] = useState<ReadonlyArray<PendingPoolMutation>>([]);
  const [pendingOverage, setPendingOverage] = useState<PendingOverageConfirmation | null>(null);
  const [dismissedOnboarding, setDismissedOnboarding] = useState<ReadonlySet<string>>(() =>
    readDismissedPoolIds(),
  );
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [dropHover, setDropHover] = useState<DropHoverState | null>(null);
  const [keyboardGrabbed, setKeyboardGrabbed] = useState<{
    readonly poolId: ProviderPoolId;
    readonly instanceId: ProviderInstanceId;
  } | null>(null);
  const opSeqRef = useRef(0);
  const registry = useContext(RegistryContext);

  const liveProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? props.providers;

  const mutatePoolCommand = useAtomCommand(serverEnvironment.mutateProviderPool, {
    reportFailure: false,
  });
  const syncManagedCommand = useAtomCommand(serverEnvironment.syncManagedClaudePools, {
    reportFailure: false,
  });
  const startAuthCommand = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
  });

  const activePendingOps = pruneReconciledPendingPoolMutations(
    pendingOps,
    props.settings.providerPools,
  );

  const optimisticProviderPools =
    activePendingOps.length > 0
      ? applyPendingPoolMutations({
          pools: props.settings.providerPools,
          providers: liveProviders,
          pending: activePendingOps,
        })
      : props.settings.providerPools;

  const effectiveSettings: ServerSettings =
    optimisticProviderPools === props.settings.providerPools
      ? props.settings
      : { ...props.settings, providerPools: optimisticProviderPools };

  const pools = resolveEffectiveProviderPools({
    settings: effectiveSettings,
    providers: liveProviders,
  }).filter((pool) => pool.members.length >= 2 || !pool.isImplicit);

  const nowMs = secondNowMs !== null && secondNowMs > minuteNowMs ? secondNowMs : minuteNowMs;
  const needsSecondTick = pools.some((pool) =>
    pool.members.some((member) => resolveMemberHealthStatus(member, nowMs).needsSecondTick),
  );

  // Tick every second only while a visible reset countdown is under 2 minutes.
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- activates a 1s countdown timer only during the final 2 minutes before reset
  useEffect(() => {
    if (!needsSecondTick) return;
    const id = window.setInterval(() => setSecondNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [needsSecondTick]);

  const duplicateGroups = findDuplicateProviderAccountGroups(liveProviders);

  const hasManagedClaude = liveProviders.some(
    (provider) => provider.driver === "claudeAgent" && provider.managedPool !== undefined,
  );
  const hasAntigravityInstalled = liveProviders.some(
    (provider) => provider.driver === "antigravity" && provider.installed,
  );

  if (pools.length === 0 && !hasManagedClaude && !hasAntigravityInstalled) {
    return null;
  }

  const dispatchMutation = (mutation: ProviderPoolMutationInput) => {
    if (!props.canWriteSettings || props.readOnly) return;
    const clientOpId = `pool-op-${Date.now()}-${++opSeqRef.current}`;
    const readLatestServerPools = () =>
      registry.get(serverEnvironment.configValueAtom(props.environmentId))?.settings
        .providerPools ?? props.settings.providerPools;
    const createdWithPools = readLatestServerPools();
    setPendingOps((current) => [
      ...pruneReconciledPendingPoolMutations(current, createdWithPools),
      { clientOpId, input: mutation, createdWithPools },
    ]);
    void mutatePoolCommand({
      environmentId: props.environmentId,
      input: mutation,
    }).then((result) => {
      if (result._tag === "Success") {
        const settledWithPools = readLatestServerPools();
        const expectedPoolJson = JSON.stringify(result.value.pool ?? null);
        setPendingOps((current) =>
          pruneReconciledPendingPoolMutations(
            current.map((entry) =>
              entry.clientOpId === clientOpId
                ? { ...entry, settled: true, settledWithPools, expectedPoolJson }
                : entry,
            ),
            settledWithPools,
          ),
        );
        return;
      }
      setPendingOps((current) => current.filter((entry) => entry.clientOpId !== clientOpId));
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update account pool`,
            description:
              error instanceof Error
                ? (errorDisplayMessage(error, resolveNow) ?? error.message)
                : gt`The pool change was reverted.`,
          }),
        );
      }
    });
  };

  const requestSetTier = (
    pool: ResolvedProviderPool,
    member: ResolvedProviderPoolMember,
    tier: ProviderPoolMemberTier,
    targetIndex?: number,
  ) => {
    if (member.tier === tier && targetIndex === undefined) return;
    if (
      tier === "burn_first" &&
      pool.driver === "antigravity" &&
      !readBooleanStorage(OVERAGE_ACK_STORAGE_KEY)
    ) {
      setPendingOverage({
        poolId: pool.poolId,
        instanceId: member.instanceId,
        accountLabel: resolveProviderInstanceDisplayName(member.provider),
        ...(targetIndex === undefined ? {} : { targetIndex }),
      });
      return;
    }
    dispatchMutation({
      op: "setMemberTier",
      poolId: pool.poolId,
      instanceId: member.instanceId,
      tier,
      ...(targetIndex === undefined ? {} : { targetIndex }),
    });
  };

  const handleConfirmBurnFirstOverage = () => {
    if (!pendingOverage) return;
    writeBooleanStorage(OVERAGE_ACK_STORAGE_KEY, true);
    const { poolId, instanceId, targetIndex } = pendingOverage;
    setPendingOverage(null);
    dispatchMutation({
      op: "setMemberTier",
      poolId,
      instanceId,
      tier: "burn_first",
      ...(targetIndex === undefined ? {} : { targetIndex }),
    });
  };

  const handleDropOnMember = (
    pool: ResolvedProviderPool,
    targetMember: ResolvedProviderPoolMember,
    position: "before" | "after",
  ) => {
    if (!dragState || dragState.poolId !== pool.poolId) return;
    const sourceMember = pool.members.find((m) => m.instanceId === dragState.sourceId);
    setDragState(null);
    setDropHover(null);
    if (!sourceMember || sourceMember.instanceId === targetMember.instanceId) return;

    if (sourceMember.tier !== targetMember.tier) {
      if (targetMember.tier === "burn_first" && !poolSupportsBurnFirst(pool)) return;
      const targetIndex = computeSetTierTargetIndex({
        pool,
        existingConfig: effectiveSettings.providerPools?.[pool.poolId],
        sourceId: sourceMember.instanceId,
        targetId: targetMember.instanceId,
        position,
      });
      requestSetTier(pool, sourceMember, targetMember.tier, targetIndex ?? undefined);
      return;
    }
    const nextOrder = computeReorderedMemberIds({
      pool,
      existingConfig: effectiveSettings.providerPools?.[pool.poolId],
      sourceId: sourceMember.instanceId,
      targetId: targetMember.instanceId,
      position,
    });
    if (nextOrder) {
      dispatchMutation({
        op: "reorderMembers",
        poolId: pool.poolId,
        orderedInstanceIds: [...nextOrder],
      });
    }
  };

  const handleDropOnTierHeader = (
    pool: ResolvedProviderPool,
    targetTier: ProviderPoolMemberTier,
  ) => {
    if (!dragState || dragState.poolId !== pool.poolId) return;
    const sourceMember = pool.members.find((m) => m.instanceId === dragState.sourceId);
    setDragState(null);
    setDropHover(null);
    if (!sourceMember) return;
    if (targetTier === "burn_first" && !poolSupportsBurnFirst(pool)) return;
    if (sourceMember.tier !== targetTier) {
      requestSetTier(pool, sourceMember, targetTier);
    }
  };

  const handleHandleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    pool: ResolvedProviderPool,
    member: ResolvedProviderPoolMember,
    tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
    indexInTier: number,
  ) => {
    if (!props.canWriteSettings || props.readOnly) return;
    const isGrabbed =
      keyboardGrabbed?.poolId === pool.poolId && keyboardGrabbed.instanceId === member.instanceId;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      setKeyboardGrabbed(isGrabbed ? null : { poolId: pool.poolId, instanceId: member.instanceId });
      return;
    }
    if (event.key === "Escape" && isGrabbed) {
      event.preventDefault();
      setKeyboardGrabbed(null);
      return;
    }
    if (!isGrabbed || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const delta = event.key === "ArrowUp" ? -1 : 1;
    const swapTarget = tierMembers[indexInTier + delta];
    if (!swapTarget) return;
    const nextOrder = computeReorderedMemberIds({
      pool,
      existingConfig: effectiveSettings.providerPools?.[pool.poolId],
      sourceId: member.instanceId,
      targetId: swapTarget.instanceId,
      position: delta < 0 ? "before" : "after",
    });
    if (nextOrder) {
      dispatchMutation({
        op: "reorderMembers",
        poolId: pool.poolId,
        orderedInstanceIds: [...nextOrder],
      });
    }
  };

  const handleReauthInstance = async (instanceId: ProviderInstanceId) => {
    if (reauthingInstanceId !== null || props.readOnly) return;
    setReauthingInstanceId(instanceId);
    props.onSelectInstance(instanceId);
    const result = await startAuthCommand({
      environmentId: props.environmentId,
      input: {
        instanceId,
        callbackMode: readProviderAuthCallbackMode(props.environmentId),
      },
    });
    setReauthingInstanceId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start sign-in`,
          description:
            error instanceof Error
              ? (errorDisplayMessage(error, resolveNow) ?? error.message)
              : gt`Open the account below to finish signing in.`,
        }),
      );
    }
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
      if (authResult._tag === "Success" || isAtomCommandInterrupted(authResult)) {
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

  const tierLabel = (tier: ProviderPoolMemberTier): string => {
    switch (tier) {
      case "burn_first":
        return gt({ context: "provider pool priority tier" })`Burn First`;
      case "balanced":
        return gt({ context: "provider pool priority tier" })`Balanced`;
      case "reserve":
        return gt({ context: "provider pool priority tier" })`Reserve`;
      case "paused":
        return gt({ context: "provider pool priority tier" })`Paused`;
    }
  };

  const tierIcon = (tier: ProviderPoolMemberTier) => {
    switch (tier) {
      case "burn_first":
        return <ZapIcon className="size-3 text-warning" aria-hidden />;
      case "balanced":
        return <ScaleIcon className="size-3 text-muted-foreground" aria-hidden />;
      case "reserve":
        return <ShieldIcon className="size-3 text-muted-foreground" aria-hidden />;
      case "paused":
        return <PauseIcon className="size-3 text-muted-foreground" aria-hidden />;
    }
  };

  const formatHealthLine = (
    member: ResolvedProviderPoolMember,
  ): {
    readonly text: string | null;
    readonly tone: "muted" | "warning" | "destructive";
    readonly showSignIn: boolean;
  } => {
    const status = resolveMemberHealthStatus(member, nowMs);
    switch (status.kind) {
      case "healthy":
        return { text: null, tone: "muted", showSignIn: false };
      case "auth_broken":
        return {
          text: gt`Sign-in expired`,
          tone: "destructive",
          showSignIn: !props.readOnly,
        };
      case "unproven_canary":
        return {
          text: gt`Checking reset…`,
          tone: "muted",
          showSignIn: false,
        };
      case "unproven_ready":
        return {
          text: gt`Reset window open · ready for next turn`,
          tone: "muted",
          showSignIn: false,
        };
      case "paused_circuit": {
        if (status.resetsAtMs !== null) {
          const countdown = formatCompactCountdown(status.resetsAtMs - nowMs);
          return {
            text: gt`Temporarily paused · retrying in ${{ time: countdown }}`,
            tone: "warning",
            showSignIn: false,
          };
        }
        return {
          text: gt`Temporarily paused`,
          tone: "warning",
          showSignIn: false,
        };
      }
      case "exhausted_weekly": {
        const formatted = status.resetsAtIso
          ? formatUpcomingTimestamp(
              status.resetsAtIso,
              timestampFormat,
              undefined,
              undefined,
              resolveNow,
            )
          : null;
        return {
          text: formatted
            ? status.isBurnFirst
              ? gt`Weekly limit · auto-reclaiming ${{ time: formatted }}`
              : gt`Weekly limit · resets ${{ time: formatted }}`
            : gt`Weekly limit reached`,
          tone: "destructive",
          showSignIn: false,
        };
      }
      case "exhausted_short": {
        if (status.resetsAtMs !== null) {
          const countdown = formatCompactCountdown(status.resetsAtMs - nowMs);
          return {
            text: status.isBurnFirst
              ? gt`Exhausted · auto-reclaiming in ${{ time: countdown }}`
              : gt`Exhausted · resets in ${{ time: countdown }}`,
            tone: "destructive",
            showSignIn: false,
          };
        }
        return {
          text: status.isBurnFirst ? gt`Exhausted · waiting for reset` : gt`Exhausted`,
          tone: "destructive",
          showSignIn: false,
        };
      }
    }
  };

  return (
    <SettingsSection
      title={gt`Account pools`}
      description={gt`Pick models without managing accounts. Set shared accounts to Burn First, balance personal accounts, and keep backups in Reserve.`}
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
      {duplicateGroups.length > 0 ? (
        <div className="mb-3 flex flex-col gap-1.5 rounded-lg border border-warning/35 bg-warning/8 px-3 py-2 text-xs text-foreground">
          {duplicateGroups.map((group) => {
            const names = group.providers
              .map((provider) => resolveProviderInstanceDisplayName(provider))
              .join(", ");
            return (
              <div key={group.identityHash} className="flex items-start gap-2">
                <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
                <span>
                  {gt`Duplicate account detected: ${{ names }} are signed in to the same account.`}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {pools.length === 0 ? (
        <SettingsGroup divided={false}>
          <SettingsRow
            title={gt`No multi-account pools yet`}
            description={gt`Add a second Antigravity Google account or sync Managed Claude pools on ${{ environment: props.environmentLabel }} to enable automatic pool routing.`}
          />
        </SettingsGroup>
      ) : (
        pools.map((pool) => {
          const supportsBurnFirst = poolSupportsBurnFirst(pool);
          const flatBalanced = isFlatBalancedPool(pool);
          const hasBurnFirst = pool.members.some((member) => member.tier === "burn_first");
          const hasMultiZones = poolHasMultipleEgressZones(pool);
          const showOnboarding =
            supportsBurnFirst &&
            flatBalanced &&
            pool.members.length >= 2 &&
            !dismissedOnboarding.has(pool.poolId) &&
            props.canWriteSettings &&
            !props.readOnly;
          const isDraggingThisPool = dragState?.poolId === pool.poolId;

          const membersByTier = new Map<
            ProviderPoolMemberTier,
            Array<ResolvedProviderPoolMember>
          >();
          for (const tier of POOL_TIER_ORDER) {
            membersByTier.set(tier, []);
          }
          for (const member of pool.members) {
            membersByTier.get(member.tier)?.push(member);
          }

          const visibleTiers =
            flatBalanced && !isDraggingThisPool
              ? (["balanced"] as const)
              : POOL_TIER_ORDER.filter((tier) => {
                  if (tier === "burn_first" && !supportsBurnFirst) return false;
                  if (isDraggingThisPool) return true;
                  return (membersByTier.get(tier)?.length ?? 0) > 0;
                });

          const renderMemberRow = (
            member: ResolvedProviderPoolMember,
            tierMembers: ReadonlyArray<ResolvedProviderPoolMember>,
            indexInTier: number,
          ) => {
            const label = resolveProviderInstanceDisplayName(member.provider);
            const meters = resolveMemberUsageMeters(member.provider, nowMs);
            const healthLine = formatHealthLine(member);
            const zoneLabel =
              member.provider.managedPool?.countryCode ??
              (member.provider.managedPool?.egressZone &&
              member.provider.managedPool.egressZone !== "default"
                ? member.provider.managedPool.egressZone.toUpperCase()
                : null);
            const accountCount = member.provider.managedPool?.activeAccounts;
            const isGrabbed =
              keyboardGrabbed?.poolId === pool.poolId &&
              keyboardGrabbed.instanceId === member.instanceId;
            const isDropTarget =
              dropHover?.poolId === pool.poolId && dropHover.targetId === member.instanceId;
            const rankBadge =
              member.tier === "burn_first"
                ? `#${indexInTier + 1}`
                : member.tier === "reserve"
                  ? `R${indexInTier + 1}`
                  : null;
            const showBarrierTicks = member.tier === "balanced";

            return (
              <div
                key={member.instanceId}
                draggable={props.canWriteSettings && !props.readOnly}
                onDragStart={(event: DragEvent<HTMLDivElement>) => {
                  if (!props.canWriteSettings || props.readOnly) return;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", member.instanceId);
                  setDragState({
                    poolId: pool.poolId,
                    sourceId: member.instanceId,
                    sourceTier: member.tier,
                  });
                }}
                onDragOver={(event: DragEvent<HTMLDivElement>) => {
                  if (!dragState || dragState.poolId !== pool.poolId) return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const position = event.clientY - rect.top > rect.height / 2 ? "after" : "before";
                  setDropHover({
                    poolId: pool.poolId,
                    targetId: member.instanceId,
                    targetTier: member.tier,
                    position,
                  });
                }}
                onDrop={(event: DragEvent<HTMLDivElement>) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const position = event.clientY - rect.top > rect.height / 2 ? "after" : "before";
                  handleDropOnMember(pool, member, position);
                }}
                onDragEnd={() => {
                  setDragState(null);
                  setDropHover(null);
                }}
                className={cn(
                  "relative flex min-w-0 items-center justify-between gap-3 px-4 py-2 text-sm transition-colors",
                  member.tier === "paused" && "opacity-60",
                  isGrabbed && "bg-accent/60",
                  isDropTarget &&
                    dropHover?.position === "before" &&
                    "before:absolute before:inset-x-4 before:top-0 before:h-0.5 before:bg-primary",
                  isDropTarget &&
                    dropHover?.position === "after" &&
                    "after:absolute after:inset-x-4 after:bottom-0 after:h-0.5 after:bg-primary",
                )}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {props.canWriteSettings && !props.readOnly ? (
                    <button
                      type="button"
                      aria-label={gt`Reorder ${{ account: label }}. Press Space then Arrow keys.`}
                      aria-pressed={isGrabbed}
                      onKeyDown={(event) =>
                        handleHandleKeyDown(event, pool, member, tierMembers, indexInTier)
                      }
                      className={cn(
                        "inline-flex size-5 shrink-0 cursor-grab items-center justify-center rounded-sm text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground active:cursor-grabbing",
                        isGrabbed && "bg-accent text-foreground",
                      )}
                    >
                      <GripVerticalIcon className="size-3.5" aria-hidden />
                    </button>
                  ) : null}

                  {rankBadge ? (
                    <span
                      className={cn(
                        "w-5 shrink-0 text-xs font-medium tabular-nums",
                        member.tier === "burn_first" ? "text-warning" : "text-muted-foreground",
                      )}
                    >
                      {rankBadge}
                    </span>
                  ) : null}

                  {member.provider.accentColor ? (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: member.provider.accentColor }}
                    />
                  ) : null}

                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => props.onSelectInstance(member.instanceId)}
                        className="truncate text-left font-medium text-foreground hover:underline"
                      >
                        {label}
                      </button>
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
                      {member.identityMismatch ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning/12 px-1.5 py-0.5 text-2xs font-medium text-warning">
                          <TriangleAlertIcon className="size-3" aria-hidden />
                          <T>Different account</T>
                        </span>
                      ) : null}
                    </div>
                    {healthLine.text ? (
                      <div className="mt-0.5 flex items-center gap-2 text-xs">
                        <span
                          className={cn(
                            "truncate",
                            healthLine.tone === "destructive"
                              ? "text-destructive"
                              : healthLine.tone === "warning"
                                ? "text-warning"
                                : "text-muted-foreground",
                          )}
                        >
                          {healthLine.text}
                        </span>
                        {healthLine.showSignIn ? (
                          <Button
                            size="micro"
                            variant="outline"
                            disabled={reauthingInstanceId === member.instanceId}
                            onClick={() => void handleReauthInstance(member.instanceId)}
                          >
                            <T>Sign in</T>
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  <div className="hidden flex-col gap-0.5 sm:flex">
                    {meters.sessionRemaining !== null ? (
                      <MiniUsageBar
                        label={gt({ context: "5-hour usage window abbreviation" })`5h`}
                        remaining={meters.sessionRemaining}
                        barrierRemainingPercent={showBarrierTicks ? 12 : undefined}
                        blocked={meters.quotaBlocked && meters.sessionRemaining <= 0}
                      />
                    ) : null}
                    {meters.weeklyRemaining !== null ? (
                      <MiniUsageBar
                        label={gt({ context: "7-day usage window abbreviation" })`7d`}
                        remaining={meters.weeklyRemaining}
                        barrierRemainingPercent={showBarrierTicks ? 3 : undefined}
                        blocked={meters.quotaBlocked && meters.weeklyRemaining <= 0}
                      />
                    ) : null}
                  </div>

                  <Menu>
                    <MenuTrigger
                      disabled={!props.canWriteSettings || props.readOnly}
                      aria-label={gt`Priority tier for ${{ account: label }}`}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 px-2 text-xs font-medium transition-colors",
                        member.tier === "burn_first"
                          ? "border-warning/35 bg-warning/10 text-foreground hover:bg-warning/15"
                          : "bg-transparent text-foreground hover:bg-accent/70",
                        (!props.canWriteSettings || props.readOnly) &&
                          "pointer-events-none opacity-60",
                      )}
                    >
                      {tierIcon(member.tier)}
                      <span>{tierLabel(member.tier)}</span>
                      <ChevronDownIcon className="size-3 text-muted-foreground" aria-hidden />
                    </MenuTrigger>
                    <MenuPopup align="end" sideOffset={4}>
                      {supportsBurnFirst ? (
                        <MenuItem onClick={() => requestSetTier(pool, member, "burn_first")}>
                          <ZapIcon className="size-3.5 text-warning" aria-hidden />
                          <span className="flex-1">
                            <T>Burn First</T>
                          </span>
                          {member.tier === "burn_first" ? (
                            <CheckIcon className="size-3.5" aria-hidden />
                          ) : null}
                        </MenuItem>
                      ) : null}
                      <MenuItem onClick={() => requestSetTier(pool, member, "balanced")}>
                        <ScaleIcon className="size-3.5 text-muted-foreground" aria-hidden />
                        <span className="flex-1">
                          <T>Balanced</T>
                        </span>
                        {member.tier === "balanced" ? (
                          <CheckIcon className="size-3.5" aria-hidden />
                        ) : null}
                      </MenuItem>
                      <MenuItem onClick={() => requestSetTier(pool, member, "reserve")}>
                        <ShieldIcon className="size-3.5 text-muted-foreground" aria-hidden />
                        <span className="flex-1">
                          <T>Reserve</T>
                        </span>
                        {member.tier === "reserve" ? (
                          <CheckIcon className="size-3.5" aria-hidden />
                        ) : null}
                      </MenuItem>
                      <MenuItem onClick={() => requestSetTier(pool, member, "paused")}>
                        <PauseIcon className="size-3.5 text-muted-foreground" aria-hidden />
                        <span className="flex-1">
                          <T>Paused</T>
                        </span>
                        {member.tier === "paused" ? (
                          <CheckIcon className="size-3.5" aria-hidden />
                        ) : null}
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem onClick={() => props.onSelectInstance(member.instanceId)}>
                        <Settings2Icon className="size-3.5 text-muted-foreground" aria-hidden />
                        <span>
                          <T>Account settings</T>
                        </span>
                      </MenuItem>
                      {!pool.isImplicit && pool.members.length > 1 ? (
                        <MenuItem
                          variant="destructive"
                          onClick={() =>
                            dispatchMutation({
                              op: "removeMember",
                              poolId: pool.poolId,
                              instanceId: member.instanceId,
                            })
                          }
                        >
                          <Trash2Icon className="size-3.5" aria-hidden />
                          <span>
                            <T>Remove from pool</T>
                          </span>
                        </MenuItem>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                </div>
              </div>
            );
          };

          const poolIsManaged = pool.members.some(
            (member) => member.provider.managedPool !== undefined,
          );
          const poolMemberIds = new Set(pool.members.map((member) => member.instanceId));
          const addableProviders = !pool.isImplicit
            ? liveProviders.filter(
                (provider) =>
                  provider.driver === pool.driver &&
                  provider.enabled &&
                  provider.auth.status === "authenticated" &&
                  (provider.managedPool !== undefined) === poolIsManaged &&
                  !poolMemberIds.has(provider.instanceId),
              )
            : [];

          return (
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
                description={
                  hasBurnFirst
                    ? gt`Drains Burn First accounts completely, then balances remaining accounts automatically.`
                    : gt`Balances new threads, subagents, and failovers automatically across healthy accounts.`
                }
                control={
                  props.canWriteSettings && !props.readOnly && addableProviders.length > 0 ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button size="xs" variant="outline">
                            <PlusIcon className="size-3" aria-hidden />
                            <T>Add account</T>
                          </Button>
                        }
                      />
                      <MenuPopup align="end">
                        {addableProviders.map((provider) => (
                          <MenuItem
                            key={provider.instanceId}
                            onClick={() =>
                              dispatchMutation({
                                op: "enrollMember",
                                poolId: pool.poolId,
                                instanceId: provider.instanceId,
                                tier: "balanced",
                              })
                            }
                          >
                            <span>{resolveProviderInstanceDisplayName(provider)}</span>
                          </MenuItem>
                        ))}
                      </MenuPopup>
                    </Menu>
                  ) : undefined
                }
              />

              {showOnboarding ? (
                <div className="flex flex-wrap items-center justify-between gap-2 bg-accent/40 px-4 py-2 text-xs">
                  <span className="text-foreground">
                    <T>
                      Pool active (Balanced · Auto-failover). Have a shared account to drain first?
                    </T>
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        const candidate = pool.members[pool.members.length - 1];
                        if (candidate) requestSetTier(pool, candidate, "burn_first");
                        saveDismissedPoolId(pool.poolId);
                        setDismissedOnboarding(readDismissedPoolIds());
                      }}
                    >
                      <ZapIcon className="size-3 text-warning" aria-hidden />
                      <T>Set Burn First</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Dismiss pool tip`}
                      onClick={() => {
                        saveDismissedPoolId(pool.poolId);
                        setDismissedOnboarding(readDismissedPoolIds());
                      }}
                    >
                      <XIcon className="size-3.5" aria-hidden />
                    </Button>
                  </div>
                </div>
              ) : null}

              {pendingOverage?.poolId === pool.poolId ? (
                <div className="flex flex-wrap items-center justify-between gap-2 bg-warning/10 px-4 py-2.5 text-xs">
                  <div className="flex min-w-0 items-start gap-2 text-foreground">
                    <TriangleAlertIcon
                      className="mt-0.5 size-3.5 shrink-0 text-warning"
                      aria-hidden
                    />
                    <span>
                      {gt`Make sure AI-credit overage is off on ${{ account: pendingOverage.accountLabel }}. Burn First drains quota to 100% before spilling over.`}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="xs" variant="outline" onClick={handleConfirmBurnFirstOverage}>
                      <T>Set Burn First</T>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setPendingOverage(null)}>
                      <T>Cancel</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              <div className="divide-y divide-border/60">
                {visibleTiers.map((tier) => {
                  const tierMembers = membersByTier.get(tier) ?? [];
                  const showTierHeader = !flatBalanced || isDraggingThisPool;
                  const isTierDropActive =
                    dropHover?.poolId === pool.poolId &&
                    dropHover.targetId === undefined &&
                    dropHover.targetTier === tier;
                  return (
                    <div
                      key={tier}
                      onDragOver={(event: DragEvent<HTMLDivElement>) => {
                        if (!isDraggingThisPool) return;
                        if (tier === "burn_first" && !supportsBurnFirst) return;
                        event.preventDefault();
                        if (tierMembers.length === 0) {
                          setDropHover({
                            poolId: pool.poolId,
                            targetTier: tier,
                            position: "before",
                          });
                        }
                      }}
                      onDrop={(event: DragEvent<HTMLDivElement>) => {
                        if (!isDraggingThisPool || tierMembers.length > 0) return;
                        event.preventDefault();
                        handleDropOnTierHeader(pool, tier);
                      }}
                    >
                      {showTierHeader ? (
                        <div
                          onDragOver={(event: DragEvent<HTMLDivElement>) => {
                            if (!isDraggingThisPool) return;
                            if (tier === "burn_first" && !supportsBurnFirst) return;
                            event.preventDefault();
                            setDropHover({
                              poolId: pool.poolId,
                              targetTier: tier,
                              position: "before",
                            });
                          }}
                          onDrop={(event: DragEvent<HTMLDivElement>) => {
                            event.preventDefault();
                            event.stopPropagation();
                            handleDropOnTierHeader(pool, tier);
                          }}
                          className={cn(
                            "flex items-center justify-between bg-secondary/40 px-4 py-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase",
                            isTierDropActive && "bg-primary/10 text-foreground",
                          )}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {tierIcon(tier)}
                            <span>{tierLabel(tier)}</span>
                          </span>
                          {tierMembers.length === 0 && isDraggingThisPool ? (
                            <span className="normal-case tracking-normal">
                              <T>Drop here</T>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {tierMembers.length > 0 ? (
                        <div className="divide-y divide-border/50">
                          {tierMembers.map((member, indexInTier) =>
                            renderMemberRow(member, tierMembers, indexInTier),
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {pool.mode === "manual" ? (
                <SettingsRow
                  title={gt`Automatic routing`}
                  description={gt`Default new threads to Auto across this pool instead of keeping Manual mode.`}
                  control={
                    <Switch
                      checked={false}
                      disabled={!props.canWriteSettings || props.readOnly}
                      aria-label={gt`Automatic routing for ${{ pool: pool.label }}`}
                      onCheckedChange={(checked) => {
                        if (!checked) return;
                        dispatchMutation({
                          op: "updatePoolPolicy",
                          poolId: pool.poolId,
                          mode: hasBurnFirst ? "priority_drain" : "balanced_headroom",
                        });
                      }}
                    />
                  }
                />
              ) : null}

              <SettingsRow
                title={gt`Auto-failover on quota limit`}
                description={gt`Automatically continue Auto threads on the next account when quota runs out.`}
                control={
                  <Switch
                    checked={pool.autoFailover}
                    disabled={!props.canWriteSettings || props.readOnly}
                    aria-label={gt`Auto-failover for ${{ pool: pool.label }}`}
                    onCheckedChange={(checked) =>
                      dispatchMutation({
                        op: "updatePoolPolicy",
                        poolId: pool.poolId,
                        autoFailover: checked,
                      })
                    }
                  />
                }
              />

              {hasBurnFirst ? (
                <SettingsRow
                  title={gt`Auto-reclaim Burn First`}
                  description={gt`When a Burn First account recovers quota, return Auto threads at the next cold turn boundary.`}
                  control={
                    <ToggleGroup
                      aria-label={gt`Auto-reclaim policy for ${{ pool: pool.label }}`}
                      value={[pool.snapBackMode]}
                      onValueChange={(next) => {
                        const mode = next[0] as ProviderPoolSnapBackMode | undefined;
                        if (!mode || mode === pool.snapBackMode) return;
                        dispatchMutation({
                          op: "updatePoolPolicy",
                          poolId: pool.poolId,
                          snapBackMode: mode,
                        });
                      }}
                    >
                      <Toggle
                        value="next_turn"
                        disabled={!props.canWriteSettings || props.readOnly}
                      >
                        <T>Next turn</T>
                      </Toggle>
                      <Toggle
                        value="new_threads_only"
                        disabled={!props.canWriteSettings || props.readOnly}
                      >
                        <T>New threads</T>
                      </Toggle>
                      <Toggle value="off" disabled={!props.canWriteSettings || props.readOnly}>
                        <T>Off</T>
                      </Toggle>
                    </ToggleGroup>
                  }
                />
              ) : null}

              {hasMultiZones ? (
                <SettingsRow
                  title={gt`Allow cross-region spillover`}
                  description={gt`Permit failover across different egress regions when all accounts in the current region are exhausted.`}
                  control={
                    <Switch
                      checked={pool.allowCrossZoneSpillover}
                      disabled={!props.canWriteSettings || props.readOnly}
                      aria-label={gt`Allow cross-region spillover for ${{ pool: pool.label }}`}
                      onCheckedChange={(checked) =>
                        dispatchMutation({
                          op: "updatePoolPolicy",
                          poolId: pool.poolId,
                          allowCrossZoneSpillover: checked,
                        })
                      }
                    />
                  }
                />
              ) : null}
            </SettingsGroup>
          );
        })
      )}
    </SettingsSection>
  );
}
