import type { ScopedProjectRef } from "@onicode/contracts/environment";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import {
  findPoolForInstance,
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
} from "@onicode/shared/providerPools";
import { resolveNewThreadModelSelection } from "@onicode/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Keeps Auto or a pin on a machine whose pools have the account; another account starts afresh. */
export function retargetAccountRouting(
  routing: ThreadAccountRouting,
  pools: ReadonlyArray<ResolvedProviderPool>,
  instanceId: ProviderInstanceId,
): ThreadAccountRouting | null {
  const pool = findPoolForInstance(pools, instanceId);
  return pool ? { mode: routing.mode, poolId: pool.poolId } : null;
}

export function retargetDraftAccountRouting(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(draftId);
  const pick = draft?.activeProvider && draft.modelSelectionByProvider[draft.activeProvider];
  if (!draft?.accountRouting || !pick) return;
  const pools = resolveEffectiveProviderPools({
    settings: readEnvironment(projectRef.environmentId)?.serverConfig?.settings,
    providers: readEnvironmentProviders(projectRef.environmentId) ?? [],
    projectId: projectRef.projectId,
  });
  store.setModelSelection(draftId, pick, {
    replaceOptions: true,
    ...(draft.modelSelectionExplicit ? { explicit: true } : {}),
    accountRouting: retargetAccountRouting(draft.accountRouting, pools, pick.instanceId),
  });
}

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(projectRef.environmentId) ?? [];
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (useComposerDraftStore.getState().stickyActiveProvider !== null || !settings
        ? null
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const selection = resolution.fallback ? resolution.selection : defaultSelection;
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
