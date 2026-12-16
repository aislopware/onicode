import type { ChatComposerProps } from "./ChatComposer";
import type { PromptUltrathink } from "./TraitsPicker";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { type AppModelOption } from "../../modelSelection";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "~/icons";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerControl } from "./ComposerControl";
import {
  ComposerFooterModeControls,
  ComposerModelPicker,
  type RuntimeModeOption,
} from "./ComposerFooterControls";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type ThreadAccountRouting,
} from "@onicode/contracts";
import { buildModelPickerPoolIndex, resolvePoolStickyModelOptions } from "./modelPickerPools";
import { ThreadHoverCard } from "../ThreadHoverCard";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  formatCompactCountdown,
  resolveMemberHealthStatus,
} from "../settings/providerPoolCards.logic";
import type { EffortDisplay } from "@onicode/contracts/settings";
import { cn } from "~/lib/utils";
import { resolveComposerTraitsInput } from "./composerProviderState";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
  describeModelLevel,
} from "./ComposerModelEffort";
import type { useComposerProviderModel } from "./useComposerProviderModel";
import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

/**
 * The composer footer controls: the model picker (which also holds effort, speed and
 * permissions), mode controls and the overflow menu for blocks that do not fit. Rendered in the
 * expanded footer or the resting controls host.
 */
// Model and effort share one trigger; it stays filled while its popup is open.
const MODEL_TRIGGER_STATES = "data-popup-open:bg-accent data-popup-open:text-foreground";

export function ComposerControlsBar(props: {
  environmentId: EnvironmentId;
  workspaceCwd: string | null;
  routeKind: ChatComposerProps["routeKind"];
  routeThreadRef: ChatComposerProps["routeThreadRef"];
  draftId: ChatComposerProps["draftId"];
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  composerModelOptions: ReturnType<typeof useComposerProviderModel>["composerModelOptions"];
  reportedModelSelection: ChatComposerProps["reportedModelSelection"];
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  effortDisplay: EffortDisplay;
  /** The strip under a new thread names the permissions, so the row does not repeat them. */
  permissionsShownInStrip: boolean;
  compatibleRuntimeMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode | undefined;
  compatibleRuntimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  composerControlsCollapsed: boolean;
  composerControlsHidden: boolean;
  restingHiddenBlockCount: number;
  iconOnlyBlockCount: number;
  showProviderUnavailable: boolean;
  providerSetupInstanceId: ProviderInstanceId | undefined;
  onOpenProviderSetup: ChatComposerProps["onOpenProviderSetup"];
  onAddProvider: (() => void) | undefined;
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  multipleModelsEnabled: boolean;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  selectedModelSelection: ModelSelection;
  onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  accountRouting?: ThreadAccountRouting | null;
  onAccountRoutingChange?: ChatComposerProps["onAccountRoutingChange"];
  settings?: Pick<ServerSettings, "providerPools" | "projectSettingsOverrides">;
  projectId?: ProjectId | null;
  activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  selectedModelForPickerWithCustomFallback: string;
  lockedProvider: ChatComposerProps["lockedProvider"];
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ChatComposerProps["keybindings"];
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  modelPickerOpen: boolean;
  onModelPickerOpenChange: (open: boolean) => void;
  modelPickerIconClassName: string | undefined;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
}) {
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    composerModelOptions,
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
    compatibleRuntimeMode,
    defaultRuntimeMode,
    compatibleRuntimeModeOptions,
    handleRuntimeModeChange,
    composerControlsCollapsed,
    composerControlsHidden,
    restingHiddenBlockCount: measuredHiddenBlockCount,
    iconOnlyBlockCount,
    showProviderUnavailable,
    providerSetupInstanceId,
    onOpenProviderSetup,
    onAddProvider,
    providerCatalogPending,
    isSendBusy,
    multipleModelsEnabled,
    multipleModelSelections,
    onMultipleModelSelectionsChange,
    selectedModelSelection,
    onProviderModelSelect,
    accountRouting,
    onAccountRoutingChange,
    settings,
    projectId,
    activeThreadModelSelection,
    selectedModelForPickerWithCustomFallback,
    lockedProvider,
    lockedContinuationGroupKey,
    providerInstanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    modelPickerOpen,
    onModelPickerOpenChange,
    modelPickerIconClassName,
    getModelDisabledReason,
  } = props;
  const accessMatchesDefault = compatibleRuntimeMode === defaultRuntimeMode;
  const {
    accessDisplay,
    showModeBlock,
    hiddenBlockCount: restingHiddenBlockCount,
    hiddenBlockIds: hiddenRestingBlockIds,
    overflowShowsPermissions,
    pickerOwnsModeShortcut,
  } = resolveComposerControlsOwnership({
    matchesDefault: accessMatchesDefault || props.permissionsShownInStrip,
    collapsed: composerControlsCollapsed,
    measuredHiddenBlockCount,
  });
  const controlSize = composerControlsCollapsed ? "xs" : "sm";
  const gt = useGT();
  const m = useMessages();
  const applyThreadModelPick = useApplyThreadModelPick();
  const applyRouteThreadModelPick = useStableCallback(() => applyThreadModelPick(routeThreadRef));
  const traitsTarget = {
    ...(routeKind === "server"
      ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
      : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    promptUltrathink,
    onPromptEdit,
  };
  const traitsInput = resolveComposerTraitsInput({
    ...traitsTarget,
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    reportedModelSelection,
  });
  const effort = describeComposerEffort(traitsInput, props.effortDisplay, controlSize, m);
  const rememberedOptionsByModel = useComposerDraftStore(
    (store) => store.stickyOptionsByModelByProvider,
  );
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const poolIndex = buildModelPickerPoolIndex({
    instanceEntries: providerInstanceEntries,
    settings,
    projectId,
  });
  const getModelLevel = (instanceId: ProviderInstanceId, model: string) => {
    if (instanceId === selectedInstanceId && model === selectedModel) {
      return describeModelLevel(traitsInput, m);
    }
    const entry = providerInstanceEntries.find((entry) => entry.instanceId === instanceId);
    if (!entry) return null;
    const poolForInstance = poolIndex.poolItemByInstanceId.get(instanceId);
    // What a pick of this model starts at: its remembered options (shared across pool members), else the thread's own.
    const remembered = resolvePoolStickyModelOptions({
      stickyOptionsByModelByProvider: rememberedOptionsByModel,
      instanceId,
      model,
      poolMemberInstanceIds: poolForInstance?.members.map((member) => member.instanceId),
    });
    const threadOptions =
      activeThreadModelSelection?.instanceId === instanceId &&
      activeThreadModelSelection.model === model
        ? activeThreadModelSelection.options
        : undefined;
    return describeModelLevel(
      resolveComposerTraitsInput({
        ...traitsTarget,
        provider: entry.driverKind,
        instanceId,
        model,
        models: entry.models,
        modelOptions: remembered && remembered.length > 0 ? remembered : threadOptions,
      }),
      m,
    );
  };
  const restingBlockDefs = showModeBlock
    ? [
        {
          id: "mode",
          content: (
            <ComposerFooterModeControls
              runtimeMode={compatibleRuntimeMode}
              runtimeModeOptions={compatibleRuntimeModeOptions}
              size={controlSize}
              hidden={composerControlsHidden || restingHiddenBlockCount > 0}
              accessDisplay={accessDisplay}
              emphasized={!accessMatchesDefault}
              onRuntimeModeChange={handleRuntimeModeChange}
            />
          ),
        },
      ]
    : [];
  const pickerActiveInstanceId = providerCatalogPending
    ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
    : selectedInstanceId;
  const activePoolItem = poolIndex.poolItemByInstanceId.get(pickerActiveInstanceId);
  const activeInstanceEntry = providerInstanceEntries.find(
    (entry) => entry.instanceId === pickerActiveInstanceId,
  );
  const isAutoInActivePool =
    activePoolItem !== undefined &&
    ((accountRouting?.mode === "auto" && accountRouting.poolId === activePoolItem.poolId) ||
      (activePoolItem.pool.mode !== "manual" &&
        !(accountRouting?.mode === "pinned" && accountRouting.poolId === activePoolItem.poolId)));
  // Hide account chrome in Auto mode so users pick models without thinking about accounts;
  // show the account name + color dot only when explicitly pinned.
  const accountBadge =
    activePoolItem !== undefined && activeInstanceEntry !== undefined && !isAutoInActivePool
      ? activeInstanceEntry.displayName
      : null;
  const accountTooltipDetail =
    activePoolItem !== undefined && activeInstanceEntry !== undefined
      ? isAutoInActivePool
        ? gt`Auto · ${{ account: activeInstanceEntry.displayName }}`
        : gt`Pinned · ${{ account: activeInstanceEntry.displayName }}`
      : null;
  const triggerDetailWithAccount =
    [accountTooltipDetail, effort.detail].filter(Boolean).join(" · ") || null;
  const exhaustedBurnFirstNotice = (() => {
    if (!activePoolItem || !isAutoInActivePool) return null;
    const burnFirstMembers = activePoolItem.pool.members.filter(
      (member) => member.tier === "burn_first" && member.instanceId !== pickerActiveInstanceId,
    );
    for (const member of burnFirstMembers) {
      const status = resolveMemberHealthStatus(member, nowMs);
      if (status.kind === "exhausted_short" && status.resetsAtMs !== null) {
        return gt`Burn First (${{ account: member.provider.displayName ?? member.instanceId }}) resets in ${{ time: formatCompactCountdown(status.resetsAtMs - nowMs) }}`;
      }
    }
    return null;
  })();
  const triggerHoverCard =
    activePoolItem !== undefined && activeInstanceEntry !== undefined ? (
      <ThreadHoverCard title={activePoolItem.label}>
        <div className="flex min-w-44 items-center justify-between gap-4">
          <span className="shrink-0 whitespace-nowrap">
            {isAutoInActivePool ? gt`Routing` : gt`Pinned account`}
          </span>
          <span className="whitespace-nowrap font-medium text-foreground">
            {isAutoInActivePool
              ? gt`Auto · ${{ account: activeInstanceEntry.displayName }}`
              : activeInstanceEntry.displayName}
          </span>
        </div>
        {exhaustedBurnFirstNotice ? (
          <div className="text-2xs text-muted-foreground">{exhaustedBurnFirstNotice}</div>
        ) : null}
        {effort.detail ? (
          <div className="flex min-w-44 items-center justify-between gap-4">
            <span className="shrink-0 whitespace-nowrap">{gt`Reasoning`}</span>
            <span className="whitespace-nowrap text-foreground">{effort.detail}</span>
          </div>
        ) : null}
      </ThreadHoverCard>
    ) : null;

  // Its own element, so typing (which rebuilds the controls around it) leaves it cached.
  const composerModelPicker = (
    <ComposerModelPicker
      environmentId={environmentId}
      workspaceCwd={props.workspaceCwd}
      compact={false}
      isComposerOwned
      // The trigger grows away from this edge when its model or effort label changes.
      popupAlign={composerControlsCollapsed ? "start" : "end"}
      disabled={providerCatalogPending || isSendBusy}
      multipleModelsEnabled={multipleModelsEnabled}
      multipleModelSelections={multipleModelSelections}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeInstanceId={pickerActiveInstanceId}
      model={
        providerCatalogPending
          ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomFallback)
          : selectedModelForPickerWithCustomFallback
      }
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={lockedContinuationGroupKey}
      instanceEntries={providerInstanceEntries}
      {...(settings ? { settings } : {})}
      {...(projectId !== undefined ? { projectId } : {})}
      {...(accountRouting !== undefined ? { accountRouting } : {})}
      {...(onAccountRoutingChange ? { onAccountRoutingChange } : {})}
      {...(accountBadge ? { accountBadge } : {})}
      hideInstanceBadge={isAutoInActivePool}
      {...(triggerHoverCard ? { triggerHoverCard } : {})}
      keybindings={keybindings}
      modelOptionsByInstance={modelOptionsByInstance}
      size={controlSize}
      triggerClassName={cn(
        "group/model-trigger",
        MODEL_TRIGGER_STATES,
        composerControlsCollapsed ? "min-w-13 shrink text-xs!" : "min-w-13",
      )}
      triggerSuffix={effort.suffix}
      triggerDetail={triggerDetailWithAccount}
      triggerShortcuts={
        pickerOwnsModeShortcut ? "composer.effort composer.mode" : "composer.effort"
      }
      effortColumn={<ComposerEffortColumn traits={traitsInput} />}
      footer={
        <ComposerPickerFooter
          runtimeMode={compatibleRuntimeMode}
          runtimeModeOptions={compatibleRuntimeModeOptions}
          onRuntimeModeChange={handleRuntimeModeChange}
        />
      }
      terminalOpen={terminalOpen}
      open={modelPickerOpen}
      instanceIndicatorBackground={
        composerControlsCollapsed
          ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
          : "var(--contrast-input)"
      }
      {...(modelPickerIconClassName
        ? { activeProviderIconClassName: modelPickerIconClassName }
        : {})}
      onOpenChange={onModelPickerOpenChange}
      getModelDisabledReason={getModelDisabledReason}
      getModelLevel={getModelLevel}
      onOpenProviderSetup={onOpenProviderSetup}
      {...(onAddProvider ? { onAddProvider } : {})}
    />
  );
  return showProviderUnavailable ? (
    <ComposerControl
      type="button"
      disabled={!providerSetupInstanceId}
      onClick={() => {
        if (providerSetupInstanceId) {
          onOpenProviderSetup(providerSetupInstanceId);
        }
      }}
      data-chat-provider-unavailable="true"
      className="shrink-0"
    >
      <CircleAlertIcon className="size-4" />
      {providerSetupInstanceId ? gt`Open provider settings` : gt`No provider available`}
    </ComposerControl>
  ) : (
    <>
      {composerModelPicker}

      <>
        {restingBlockDefs.map((def, index) => {
          const hidden = index >= restingBlockDefs.length - restingHiddenBlockCount;
          return (
            <div
              key={def.id}
              data-resting-block={def.id}
              data-composer-block-icon-only={
                index >= restingBlockDefs.length - iconOnlyBlockCount ? "true" : "false"
              }
              aria-hidden={hidden || undefined}
              inert={hidden || undefined}
              className={cn(
                "flex w-max min-w-max shrink-0 items-center gap-1",
                hidden && "pointer-events-none invisible absolute",
                index >= restingBlockDefs.length - iconOnlyBlockCount &&
                  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
              )}
            >
              {def.content}
            </div>
          );
        })}
        <div
          data-resting-controls-overflow
          aria-hidden={hiddenRestingBlockIds.length === 0 || undefined}
          inert={hiddenRestingBlockIds.length === 0 || undefined}
          className={cn(
            "min-w-0 shrink-0",
            hiddenRestingBlockIds.length === 0 && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            runtimeMode={compatibleRuntimeMode}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={controlSize}
            hidden={composerControlsHidden || hiddenRestingBlockIds.length === 0}
            // Permissions join the overflow only when their normal home is in it.
            showPermissions={overflowShowsPermissions}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
}
