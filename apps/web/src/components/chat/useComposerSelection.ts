import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { RuntimeMode } from "@onicode/contracts/providerPolicy";
import type { ServerProvider } from "@onicode/contracts/server";
import type { UnifiedSettings } from "@onicode/contracts/settings";
import * as Equal from "effect/Equal";
import { isAtomCommandInterrupted } from "@onicode/client-runtime/state/runtime";
import { createModelSelection, normalizeSelectionOptions } from "@onicode/shared/model";
import { useGT, useMessages } from "gt-react";
import type { Dispatch } from "react";
import type {
  ComposerThreadDraftState,
  ComposerThreadTarget,
  DraftSessionState,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { findPoolForInstance, resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { resolvePoolStickyModelOptions } from "./modelPickerPools";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { deriveThreadStructureRuntime } from "@onicode/client-runtime/state/thread-execution";
import { type SetStateAction } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toastManager } from "../ui/toast";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import {
  draftModelSelectionApplies,
  resolveNewDraftStartFromOrigin,
  threadHasStarted,
} from "../../lib/chatThreadActions";
import {
  composerTargetKey,
  type DraftThreadEnvMode,
  isSameModel,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { cancelHeldComposerSend } from "./preparingComposerImages";
import {
  getStartedThreadModelChangeBlockReason,
  deriveLockedProvider,
  makeModelDisabledReason,
} from "../ChatView.logic";

/** The draft's own pick, or `null` when the composer shows the thread's model. */
function shownDraftSelection(
  draft: ComposerThreadDraftState | null,
  thread: EnvironmentThreadShell,
): ModelSelection | null {
  if (!draft?.activeProvider || !draftModelSelectionApplies(draft, threadHasStarted(thread))) {
    return null;
  }
  return draft.modelSelectionByProvider[draft.activeProvider] ?? null;
}

interface ComposerSelectionInput {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeRuntime: ReturnType<typeof deriveThreadStructureRuntime>;
  readonly activeProjectSettings: {
    readonly settings: { readonly newWorktreesStartFromOrigin: boolean };
  };
  readonly settings: UnifiedSettings;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly lockedProvider: ReturnType<typeof deriveLockedProvider>;
  readonly supportsProviderSwitchingViaHandoff: boolean;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly runtimeMode: RuntimeMode;
  readonly isLocalDraftThread: boolean;
  readonly canOverrideServerThreadEnvMode: boolean;
  readonly setPendingServerThreadEnvModeEntry: Dispatch<
    SetStateAction<{ readonly threadId: ThreadId; readonly mode: DraftThreadEnvMode } | null>
  >;
  readonly setPendingServerThreadStartFromOriginByThreadId: Dispatch<
    SetStateAction<Record<string, boolean>>
  >;
  readonly scheduleComposerFocus: () => void;
}

export function rememberedModelOptions(instanceId: ProviderInstanceId, model: string) {
  return useComposerDraftStore.getState().stickyOptionsByModelByProvider[instanceId]?.[model];
}

/**
 * The composer's choices for the next turn: provider and model, runtime mode,
 * and where a new thread runs (local or a new worktree, from the remote's tip or not).
 */
export function useComposerSelection(input: ComposerSelectionInput) {
  const {
    environmentId,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    isLocalDraftThread,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    scheduleComposerFocus,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const applyThreadModelPick = useApplyThreadModelPick();
  const setThreadModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "change account routing",
  });

  /** Saves Auto or a pin on a started thread. The shell shows it at once and reverts a failure. */
  const saveThreadAccountRouting = async (
    thread: EnvironmentThreadShell,
    accountRouting: ThreadAccountRouting | null,
  ) => {
    if (Equal.equals(thread.accountRouting ?? null, accountRouting)) return;
    const result = await setThreadModelSelection({
      environmentId,
      input: {
        threadId: thread.id,
        modelSelection: thread.modelSelection,
        accountRouting,
        // Auto must not bring back the account this window last saw. A pin names its account.
        ...(accountRouting?.mode === "pinned" ? {} : { keepModelSelection: true }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Could not update account routing` });
    }
  };

  const handleRuntimeModeChange = (mode: RuntimeMode) => {
    if (mode === runtimeMode) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    setComposerDraftRuntimeMode(composerDraftTarget, mode);
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
    }
    scheduleComposerFocus();
  };
  const handleRuntimeModeChangeStable = useStableCallback(handleRuntimeModeChange);

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };
  const openProviderSetupStable = useStableCallback(openProviderSetup);

  // Keyed on the fields it reads: the thread and runtime objects change with
  // every streamed event, and a new function re-renders the whole model picker.
  const hasStartedSession = activeRuntime !== null;
  const runtimeProviderInstanceId = activeRuntime?.providerInstanceId ?? null;
  const currentModelSelection = activeThread?.modelSelection ?? null;
  const getModelDisabledReason = makeModelDisabledReason(
    currentModelSelection
      ? {
          hasStartedSession,
          supportsProviderSwitchingViaHandoff,
          currentModelSelection,
          currentProviderInstanceId: runtimeProviderInstanceId,
        }
      : null,
    messages,
  );

  const onProviderModelSelect = (
    instanceId: ProviderInstanceId,
    model: string,
    options?: { focusComposer?: boolean; accountRouting?: ThreadAccountRouting | null },
  ) => {
    if (!activeThread) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
    const resolvedDriverKind = entry?.driver ?? null;
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      resolvedDriverKind !== null &&
      resolvedDriverKind !== lockedProvider
    ) {
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      activeRuntime?.providerInstanceId
    ) {
      const currentEntry = providerStatuses.find(
        (snapshot) => snapshot.instanceId === activeRuntime.providerInstanceId,
      );
      if (
        currentEntry?.continuation?.groupKey &&
        entry?.continuation?.groupKey &&
        currentEntry.continuation.groupKey !== entry.continuation.groupKey
      ) {
        if (options?.focusComposer !== false) scheduleComposerFocus();
        return;
      }
    }
    // The picker lists an unavailable or hidden model only as the active selection, so re-picking keeps it.
    const resolvedModel = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      model,
      {
        preserveUnavailableSelection: true,
        preserveHiddenSelection:
          threadHasStarted(activeThread) &&
          activeThread.modelSelection.instanceId === instanceId &&
          activeThread.modelSelection.model === model,
      },
    );
    const storedDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const draftSelection = shownDraftSelection(storedDraft, activeThread);
    const shownSelection = draftSelection ?? activeThread.modelSelection;
    if (
      !resolvedModel ||
      (shownSelection.instanceId === instanceId && shownSelection.model === resolvedModel)
    ) {
      const routing = options?.accountRouting;
      if (resolvedModel && routing !== undefined) {
        if (isLocalDraftThread || draftSelection !== null) {
          // An unsaved pick and its routing are one value.
          setComposerDraftModelSelection(composerDraftTarget, shownSelection, {
            explicit: true,
            replaceOptions: true,
            accountRouting: routing,
          });
        } else {
          void saveThreadAccountRouting(activeThread, routing);
        }
      }
      // Re-picking the shown model keeps its options and saves it again if that save failed.
      if (resolvedModel && !isLocalDraftThread) applyThreadModelPick(composerDraftTarget);
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    const effectivePools = resolveEffectiveProviderPools({
      settings,
      providers: providerStatuses,
      projectId: activeThread.projectId,
    });
    const targetPool = findPoolForInstance(effectivePools, instanceId);
    const rememberedOptions = resolvePoolStickyModelOptions({
      stickyOptionsByModelByProvider:
        useComposerDraftStore.getState().stickyOptionsByModelByProvider,
      instanceId,
      model: resolvedModel,
      poolMemberInstanceIds: targetPool?.members.map((member) => member.instanceId),
    });
    const threadSelection = activeThread.modelSelection;
    // This pick replaces the stored options, so the thread's own model carries them over.
    const pickOptions =
      rememberedOptions !== undefined && rememberedOptions.length > 0
        ? rememberedOptions
        : threadSelection.instanceId === instanceId &&
            entry !== undefined &&
            isSameModel(
              { providers: providerStatuses, selectedProvider: entry.driver, settings },
              threadSelection,
              { instanceId, model: resolvedModel },
            )
          ? threadSelection.options
          : undefined;
    const nextModelSelection = normalizeSelectionOptions(
      createModelSelection(instanceId, resolvedModel, pickOptions),
      entry?.driver,
      entry?.models.find((candidate) => candidate.slug === resolvedModel)?.capabilities,
    );
    const modelChangeBlockReason = getStartedThreadModelChangeBlockReason(
      {
        hasStartedSession: activeRuntime !== null,
        supportsProviderSwitchingViaHandoff,
        currentModelSelection: activeThread.modelSelection,
        currentProviderInstanceId: activeRuntime?.providerInstanceId ?? null,
        nextModelSelection,
      },
      messages,
    );
    if (modelChangeBlockReason) {
      toastManager.add({
        type: "warning",
        title: modelChangeBlockReason.title,
        description: modelChangeBlockReason.description,
      });
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    setComposerDraftModelSelection(composerDraftTarget, nextModelSelection, {
      explicit: true,
      replaceOptions: true,
      ...(options?.accountRouting !== undefined ? { accountRouting: options.accountRouting } : {}),
    });
    setStickyComposerModelSelection(nextModelSelection);
    if (!isLocalDraftThread) applyThreadModelPick(composerDraftTarget);
    if (options?.focusComposer !== false) scheduleComposerFocus();
  };
  const onProviderModelSelectStable = useStableCallback(onProviderModelSelect);
  const onAccountRoutingChange = (
    routing: ThreadAccountRouting | null,
    instanceId: ProviderInstanceId,
    model?: string,
  ) => {
    if (!activeThread) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    const shownModel =
      shownDraftSelection(
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        activeThread,
      )?.model ?? activeThread.modelSelection.model;
    onProviderModelSelect(instanceId, model ?? shownModel, {
      focusComposer: false,
      accountRouting: routing,
    });
  };
  const onAccountRoutingChangeStable = useStableCallback(onAccountRoutingChange);
  const onEnvModeChange = (mode: DraftThreadEnvMode) => {
    if (multipleModelSelections !== null) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (canOverrideServerThreadEnvMode) {
      if (activeThread) setPendingServerThreadEnvModeEntry({ threadId: activeThread.id, mode });
      scheduleComposerFocus();
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        envMode: mode,
        workspaceExplicit: true,
        startFromOrigin: resolveNewDraftStartFromOrigin({
          envMode: mode,
          newWorktreesStartFromOrigin: activeProjectSettings.settings.newWorktreesStartFromOrigin,
        }),
        ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
      });
    }
    scheduleComposerFocus();
  };
  const onEnvModeChangeStable = useStableCallback(onEnvModeChange);

  // Reads only the id: the shell changes on every streamed event, and a new handler
  // re-renders the branch toolbar and thread details panel with it.
  const activeThreadId = activeThread?.id;
  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (canOverrideServerThreadEnvMode && activeThreadId !== undefined) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThreadId] === nextStartFromOrigin
          ? current
          : { ...current, [activeThreadId]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
        workspaceExplicit: true,
      });
    }
  };
  return {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onAccountRoutingChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  };
}
