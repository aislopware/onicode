import type {
  ModelSelection,
  OrchestrationV2ModelSwitch,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  ServerProvider,
  ServerProviderModel,
} from "@onicode/contracts";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
} from "@onicode/shared/model";

import { isReasoningSelect } from "./modelTraits.ts";
import type { ThreadStructure } from "./state/models.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

export type HandoffTimelineRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "providerInstanceId" | "modelSelection"
> & {
  readonly status?: OrchestrationV2Run["status"];
};

export type HandoffEndpoints = ReturnType<typeof resolveHandoffEndpoints>;

export type HandoffDisplayKind = "provider_switch" | "recovery" | "fork" | "merge_back" | "import";

export function resolveHandoffDisplayKind(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "title" | "strategy" | "fromProviderInstanceIds" | "toProviderInstanceId"
  >,
): HandoffDisplayKind {
  if (item.strategy === "fork_delta_summary" || item.title === "Merge-back context") {
    return "merge_back";
  }
  if (item.title === "Fork context") {
    return "fork";
  }
  if (item.title === "Imported context") {
    return "import";
  }
  if (
    item.title === "Recovered context" ||
    (item.strategy === "full_thread_summary" &&
      item.fromProviderInstanceIds.length > 0 &&
      item.fromProviderInstanceIds.every((id) => id === item.toProviderInstanceId))
  ) {
    return "recovery";
  }
  return "provider_switch";
}

export function isSameEndpointHandoff(endpoints: HandoffEndpoints): boolean {
  return (
    endpoints.from.length === 1 &&
    endpoints.from[0]!.instanceId === endpoints.to.instanceId &&
    (endpoints.from[0]!.model === undefined || endpoints.from[0]!.model === endpoints.to.model)
  );
}

function scheduledSessionThreadIds(projection: {
  readonly providerThreads?:
    | ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "scheduledSession">>
    | undefined;
  readonly scheduledSessionProviderThreadIds?: ReadonlyArray<ProviderThreadId> | undefined;
}): ReadonlySet<ProviderThreadId> {
  const ids = new Set<ProviderThreadId>(projection.scheduledSessionProviderThreadIds ?? []);
  for (const thread of projection.providerThreads ?? []) {
    if (thread.scheduledSession === true) ids.add(thread.id);
  }
  return ids;
}

/**
 * The provider thread a normal user message will continue on the client: skips isolated scheduled
 * fresh sessions so context meters and pending handoff previews match the server's routing.
 */
export function resolveConversationProviderThread<
  T extends Pick<
    OrchestrationV2ProviderThread,
    "id" | "appThreadId" | "ownerNodeId" | "lastRunOrdinal" | "scheduledSession"
  >,
>(
  projection:
    | (Pick<ThreadStructure, "thread"> & {
        readonly providerThreads: ReadonlyArray<T>;
        readonly scheduledSessionProviderThreadIds?: ReadonlyArray<ProviderThreadId> | undefined;
      })
    | null
    | undefined,
): T | undefined {
  if (!projection) return undefined;
  const active = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return undefined;
  const scheduled = scheduledSessionThreadIds(projection);
  if (!scheduled.has(active.id)) return active;
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !scheduled.has(candidate.id),
      )
      .sort((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ?? active
  );
}

export function resolvePendingHandoff(
  projection:
    | (Pick<ThreadStructure, "runs" | "visibleTurnItems"> &
        Partial<
          Pick<
            ThreadStructure,
            "messages" | "providerThreads" | "scheduledSessionProviderThreadIds"
          >
        >)
    | null
    | undefined,
  selection: ModelSelection | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
  // `/clear` armed a fresh session for the next message.
  freshSession = false,
): HandoffEndpoints | null {
  // A thread with an empty timeline has nothing to hand off. Any loaded row
  // counts: paging can leave a window of only tool rows.
  if (freshSession || !projection?.visibleTurnItems.length) return null;
  const scheduledThreads = scheduledSessionThreadIds(projection);
  const scheduledTaskIdForRun = (run: OrchestrationV2Run) => {
    const messageTaskId = projection.messages?.find(
      (message) => message.id === run.userMessageId,
    )?.scheduledTaskId;
    if (messageTaskId !== undefined) return messageTaskId;
    for (const { item } of projection.visibleTurnItems) {
      if (item.type === "user_message" && item.runId === run.id) {
        return item.scheduledTaskId;
      }
    }
    return undefined;
  };
  const firstRun = projection.runs.find((run) => run.ordinal === 1 && run.freshContext !== true);
  const owningTaskId = firstRun === undefined ? undefined : scheduledTaskIdForRun(firstRun);
  const isScheduledRun = (run: OrchestrationV2Run) => {
    if (run.providerThreadId !== null && scheduledThreads.has(run.providerThreadId)) return true;
    const taskId = scheduledTaskIdForRun(run);
    return taskId !== undefined && taskId !== owningTaskId;
  };
  // A fresh session starts without the earlier conversation, so nothing is handed off to it,
  // from `/clear` until its run starts. A fresh run cancelled before starting no longer counts,
  // and a scheduled task's fresh run is a side conversation that leaves the thread's in place.
  const latest = projection.runs.findLast((run) => run.status !== "rolled_back");
  if (
    latest?.freshContext === true &&
    latest.startedAt === null &&
    (latest.status === "preparing" || latest.status === "queued" || latest.status === "starting") &&
    !isScheduledRun(latest)
  ) {
    return null;
  }
  // The handoff row is committed before the provider starts. Use its destination
  // during startup so the footer does not duplicate the committed handoff.
  // Skip isolated scheduled fresh runs so the preview matches the conversation the next send continues.
  const isCandidateFromRun = (run: OrchestrationV2Run) =>
    run.status !== "rolled_back" &&
    (run.startedAt !== null || (run.status === "starting" && run.contextHandoffId !== null));
  const from = (
    projection.runs.findLast(
      (run) =>
        isCandidateFromRun(run) &&
        !(run.providerThreadId !== null && scheduledThreads.has(run.providerThreadId)),
    ) ?? projection.runs.findLast(isCandidateFromRun)
  )?.modelSelection;
  if (from === undefined || selection == null) return null;
  const source = providers.find((provider) => provider.instanceId === from.instanceId);
  const target = providers.find((provider) => provider.instanceId === selection.instanceId);
  const needsHandoff =
    from.instanceId !== selection.instanceId &&
    (source?.continuation?.groupKey === undefined ||
      source.driver !== target?.driver ||
      source.continuation.groupKey !== target.continuation?.groupKey);
  return needsHandoff ? { from: [from], to: selection } : null;
}

export function resolveHandoffEndpoints(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "runId" | "fromModelSelections" | "fromProviderInstanceIds" | "toModel" | "toProviderInstanceId"
  >,
  runs: ReadonlyArray<HandoffTimelineRun>,
) {
  const handoffRun = item.runId === null ? undefined : runs.find((run) => run.id === item.runId);
  const toModel =
    item.toModel ??
    (handoffRun !== undefined && handoffRun.providerInstanceId === item.toProviderInstanceId
      ? handoffRun.modelSelection.model
      : undefined);
  const fromEndpoints: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
  }> =
    item.fromModelSelections !== undefined && item.fromModelSelections.length > 0
      ? item.fromModelSelections
      : item.fromProviderInstanceIds.map((instanceId) => ({
          instanceId,
          // An inherited fork handoff names a parent run absent from this thread's runs;
          // never fall back to scanning post-handoff runs in the forked thread.
          model:
            item.runId !== null && handoffRun === undefined
              ? undefined
              : latestRunModelBefore(runs, instanceId, handoffRun?.ordinal),
        }));
  return { from: fromEndpoints, to: { instanceId: item.toProviderInstanceId, model: toModel } };
}

function latestRunModelBefore(
  runs: ReadonlyArray<HandoffTimelineRun>,
  instanceId: ProviderInstanceId,
  beforeOrdinal: number | undefined,
): string | undefined {
  let latest: HandoffTimelineRun | undefined;
  for (const run of runs) {
    if (run.providerInstanceId !== instanceId || run.status === "rolled_back") continue;
    if (beforeOrdinal !== undefined && run.ordinal >= beforeOrdinal) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest?.modelSelection.model;
}

export interface ModelSwitchChange {
  readonly modelChanged: boolean;
  /** Effort labels, set only when the effort changed. */
  readonly effort: { readonly from: string; readonly to: string } | null;
}

/**
 * What a recorded model switch visibly changed, or null when it changed neither the model nor the
 * effort. The composer omits an untouched effort, so an unset effort reads as the model's default.
 */
export function resolveModelSwitchChange(
  { from, to }: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
): ModelSwitchChange | null {
  const modelsOf = (selection: ModelSelection) =>
    providers.find((provider) => provider.instanceId === selection.instanceId)?.models;
  const fromEffort = resolveEffort(from, modelsOf(from));
  const toEffort = resolveEffort(to, modelsOf(to));
  const modelChanged = from.model !== to.model;
  const effort =
    fromEffort && toEffort && fromEffort.value !== toEffort.value
      ? { from: fromEffort.label, to: toEffort.label }
      : null;
  return modelChanged || effort ? { modelChanged, effort } : null;
}

/** The composer's reasoning control for the model; stated values only when the catalog lacks it. */
function resolveEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> | undefined,
): { readonly value: string; readonly label: string } | undefined {
  const model = models?.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) {
    // Pi states its effort as `thinking`; the catalog would otherwise mark it a reasoning control.
    const value = [...REASONING_EFFORT_OPTION_IDS, "thinking"]
      .map((id) => getModelSelectionStringOptionValue(selection, id))
      .find((candidate) => candidate !== undefined);
    return value === undefined ? undefined : { value, label: statedEffortLabel(value) };
  }
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (descriptor === undefined) return undefined;
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getProviderOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string") return undefined;
  return {
    value,
    label:
      descriptor.options.find((option) => option.id === value)?.label ?? statedEffortLabel(value),
  };
}

const statedEffortLabel = (value: string) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? "Default" : value;
