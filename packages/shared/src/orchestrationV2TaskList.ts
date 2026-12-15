import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  PlanId,
  ProviderThreadId,
  RunId,
} from "@onicode/contracts";

export type TaskListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

export type TaskStepDisplayState = "pending" | "running" | "completed" | "skipped" | "failed";

/** Maps wire `status` + optional open `outcome` to its display state. */
export function resolveTaskStepDisplayState(
  step: Pick<OrchestrationV2PlanStep, "status" | "outcome">,
): TaskStepDisplayState {
  if (step.outcome === "failed") return "failed";
  if (step.outcome === "skipped") return "skipped";
  return step.status;
}

const TASK_LIST_LIVE_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

type TodoListItem = Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>;
type PromptItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

/** Only these fields are read, so clients may pass items stripped of the others. */
export interface TaskListSource {
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "ordinal" | "providerThreadId" | "startedAt" | "freshContext"> &
      Partial<Pick<OrchestrationV2Run, "status">>
  >;
  readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  readonly turnItems: ReadonlyArray<
    | Pick<TodoListItem, "type" | "ordinal" | "planId">
    | Pick<PromptItem, "type" | "runId" | "ordinal" | "scheduledTaskId">
    | { readonly type: Exclude<OrchestrationV2TurnItem["type"], "todo_list" | "user_message"> }
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "firstRunOrdinal" | "scheduledSession">
  >;
  readonly scheduledSessionProviderThreadIds?:
    | OrchestrationV2ThreadProjection["scheduledSessionProviderThreadIds"]
    | undefined;
}

/**
 * The newest task list of the thread's own conversation, empty or not. A /clear or a handoff
 * starts another provider thread, so lists of earlier ones stay out, and so do a fresh-session
 * schedule's, which a send does not resume. The server's windowed snapshot picks the same one.
 */
export function latestTaskListPlan(projection: TaskListSource): TaskListPlan | null {
  const session = latestMainConversationRun(projection);
  if (session === null) return null;
  const runOrdinals = new Map<RunId, number>();
  for (const run of projection.runs) {
    if (run.providerThreadId === session.providerThreadId) runOrdinals.set(run.id, run.ordinal);
  }
  // Plan ids are random, so a run's lists order by their items; without both, by snapshot order,
  // which a windowed snapshot ends with the server's pick.
  const itemOrdinals = new Map<PlanId, number>();
  for (const item of projection.turnItems) {
    if (item.type === "todo_list") {
      itemOrdinals.set(item.planId, Math.max(item.ordinal, itemOrdinals.get(item.planId) ?? -1));
    }
  }
  let latest: TaskListPlan | null = null;
  let latestRun = -1;
  let latestItem = -1;
  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded" || plan.runId === null) continue;
    const run = runOrdinals.get(plan.runId);
    if (run === undefined) continue;
    const item = itemOrdinals.get(plan.id) ?? -1;
    if (
      latest === null ||
      run > latestRun ||
      (run === latestRun && (item === -1 || latestItem === -1 || item >= latestItem))
    ) {
      latest = plan;
      latestRun = run;
      latestItem = item;
    }
  }
  return latest;
}

/** Whether the run that owns/reported `plan` is still live (not yet settled). */
export function isTaskListLive(
  projection: TaskListSource | null,
  plan: Pick<TaskListPlan, "runId" | "reportedByRunId">,
): boolean {
  if (projection === null) return false;
  const isLive = (run: TaskListSource["runs"][number]) =>
    run.status === undefined || TASK_LIST_LIVE_RUN_STATUSES.has(run.status);
  const reporterId = plan.reportedByRunId ?? plan.runId;
  const reporter = projection.runs.find((run) => run.id === reporterId);
  if (reporter === undefined || isLive(reporter)) return true;
  return plan.reportedByRunId === undefined && projection.runs.some(isLive);
}

/**
 * The task list clients show: the newest of the thread's own conversation, unless empty.
 * The server never closes a todo list when its run ends, so a step of an ended run that was
 * still running is shown as not started. A later turn can update a list an earlier run wrote;
 * lists from older servers do not name that run, so they count as live while any run is.
 */
export function findLatestTaskList(projection: TaskListSource | null): TaskListPlan | null {
  const latest = projection === null ? null : latestTaskListPlan(projection);
  if (latest === null || latest.steps.length === 0) return null;
  if (isTaskListLive(projection, latest)) return latest;
  return {
    ...latest,
    steps: latest.steps.map((step) =>
      step.status === "running" ? { ...step, status: "pending" } : step,
    ),
  };
}

/**
 * A run is in a fresh-session schedule's conversation when that conversation's first run, which
 * every provider thread of it names, is fresh and a schedule sent its first prompt. Servers mark
 * those provider threads `scheduledSession`, so a window or a live wake without that run still
 * tells; older servers name them in a window's `scheduledSessionProviderThreadIds` instead.
 */
function latestMainConversationRun(
  projection: TaskListSource,
): TaskListSource["runs"][number] | null {
  const named = new Set<ProviderThreadId>(projection.scheduledSessionProviderThreadIds ?? []);
  const scheduled = new Set<number>();
  if (projection.runs.some((run) => run.freshContext === true)) {
    const prompts = new Map<RunId, { readonly ordinal: number; readonly scheduled: boolean }>();
    for (const item of projection.turnItems) {
      if (item.type !== "user_message" || item.runId === null) continue;
      const held = prompts.get(item.runId);
      if (held === undefined || item.ordinal < held.ordinal) {
        prompts.set(item.runId, {
          ordinal: item.ordinal,
          scheduled: item.scheduledTaskId !== undefined,
        });
      }
    }
    for (const run of projection.runs) {
      if (run.freshContext === true && prompts.get(run.id)?.scheduled === true) {
        scheduled.add(run.ordinal);
      }
    }
  }
  const firstRunOrdinals = new Map<ProviderThreadId, number | null>();
  for (const thread of projection.providerThreads) {
    firstRunOrdinals.set(thread.id, thread.firstRunOrdinal);
    if (thread.scheduledSession === true) named.add(thread.id);
  }
  let session: TaskListSource["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.startedAt === null) continue;
    const thread = run.providerThreadId;
    const start = (thread === null ? null : firstRunOrdinals.get(thread)) ?? run.ordinal;
    if ((thread !== null && named.has(thread)) || scheduled.has(start)) continue;
    if (session === null || run.ordinal > session.ordinal) session = run;
  }
  return session;
}
