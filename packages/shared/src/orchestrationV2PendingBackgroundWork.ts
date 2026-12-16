import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  ThreadId,
  ThreadPullRequestLink,
} from "@onicode/contracts";
import { isOrchestrationV2WorkActive, RUN_CODE_TOOL_NAME, RunId } from "@onicode/contracts";
import * as Predicate from "effect/Predicate";

import { resolveOniMcpToolId } from "./oniMcpToolPresentation.ts";
import { graphemeFloor } from "./String.ts";

const BACKGROUND_WORK_TEXT_MAX_CHARS = 1_000;

/**
 * Pending background work rides every roster update and thread-list row, so a command or
 * prompt taken from tool input keeps only a preview. The timeline item holds the full text.
 */
export function backgroundWorkTextPreview(text: string): string {
  if (text.length <= BACKGROUND_WORK_TEXT_MAX_CHARS) return text;
  return `${text.slice(0, graphemeFloor(text, BACKGROUND_WORK_TEXT_MAX_CHARS - 1))}…`;
}

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "rolled_back",
]);

// waiting is completed work awaiting checkpoints; exclude rolled_back entirely because provider threads are not run-tied.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "waiting",
]);

void TERMINAL_RUN_STATUSES;

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

export function turnItemUpdateCanStartBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && isOrchestrationV2WorkActive(item.status);
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly isCodeModeItemWaiting?: (item: OrchestrationV2TurnItem) => boolean;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (item.type !== "dynamic_tool") return false;
    const tool = resolveOniMcpToolId(item.toolName);
    const isCodeModeWait =
      tool === RUN_CODE_TOOL_NAME &&
      (item.codeModeProgress?.waiting === true || input.isCodeModeItemWaiting?.(item) === true);
    if (
      !isCodeModeWait &&
      tool !== "oni_thread_wait" &&
      !(
        tool === "delegate_task" &&
        Predicate.isObject(item.input) &&
        Reflect.get(item.input, "mode") === "wait"
      )
    ) {
      return false;
    }
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent outlives its run and still calls tools. */
export function hasPendingBackgroundSubagent(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

/**
 * The settled latest run a background subagent of `providerInstanceId` still works under, so its
 * tool calls and scripts are admitted as the active run's would be.
 */
export function backgroundSubagentLiveRunId(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "activeRunId" | "latestRunId" | "providerInstanceId" | "pendingBackgroundTasks"
  >,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
) {
  return shell.activeRunId === null &&
    shell.providerInstanceId === providerInstanceId &&
    hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId)
    ? shell.latestRunId
    : null;
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some(
    (task) => task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind),
  );
}

/** The agent waits on work only a person can finish, such as a sign-in link, so the thread asks for input. */
export function backgroundWorkNeedsUserAction(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "needsUserAction">>,
): boolean {
  return tasks.some((task) => task.needsUserAction === true);
}

/** Stable identifier for the latest background task waiting on user action, or null. */
export function backgroundWorkUserActionId(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "taskId" | "needsUserAction">>,
): string | null {
  for (let index = tasks.length - 1; index >= 0; index -= 1) {
    const task = tasks[index];
    if (task?.needsUserAction === true) return `bg:${task.taskId}`;
  }
  return null;
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when the agent marks them awaited.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. A pull request watch wakes only on news and holds while its checks run.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !isPullRequestWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks"
> & { readonly providerInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"] };

type PendingBackgroundWorkTurnItem = {
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null;
  readonly origin?: string | undefined;
  readonly subagentId?: string | undefined;
};

function isLatestRunSettledForBackgroundWait(
  latestRun: PendingBackgroundWorkRun | null | undefined,
): boolean {
  if (latestRun === undefined || latestRun === null) {
    return false;
  }
  return SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(latestRun.status);
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  const description = fullDescriptionFromTurnItem(item);
  return description === undefined ? undefined : backgroundWorkTextPreview(description);
}

function fullDescriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(description === undefined ? {} : { description }),
    // Clients find the turn item by this key when the task id is not the item's.
    ...(taskId === (item.nativeItemRef?.nativeId || String(item.id))
      ? {}
      : { nativeItemId: String(item.id) }),
  };
  switch (item.type) {
    case "subagent":
      return {
        ...named,
        kind: "subagent",
        // An app-owned task is Onicode's, so it keeps no provider's background agent alive.
        ...(item.owningProviderInstanceId === undefined || item.origin === "app_owned"
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return { ...named, kind: "background_task" };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  // A delegated task is addressed by its task id, the one task_status and task_cancel take.
  if (item.type === "subagent" && item.origin === "app_owned" && item.subagentId) {
    return item.subagentId;
  }
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

const FINISHED_TASK_STATUSES = new Set<OrchestrationV2Subagent["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

/**
 * A finished delegate's result commits before its wake run exists, and a delivery run ends before
 * the next delivery is claimed, so a task still owed to its open cohort reads as waiting while that
 * cohort has a delivery reserved. Mirrors the ProjectionStore shell read; a live run is delivering.
 */
export function withOwedDelegateHolds<
  Item extends {
    readonly type: OrchestrationV2TurnItem["type"];
    readonly status: OrchestrationV2TurnItem["status"];
    readonly threadId: ThreadId;
    readonly nodeId: OrchestrationV2TurnItem["nodeId"];
  },
>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2Subagent,
      "id" | "threadId" | "runId" | "origin" | "status" | "completionDelivery"
    >
  >;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "delegatedCompletion">>;
}): ReadonlyArray<Item> {
  if (input.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) return input.turnItems;
  const owed = new Map<string, ThreadId>();
  for (const task of input.subagents) {
    const state = task.completionDelivery?.state;
    if (
      task.origin !== "app_owned" ||
      !FINISHED_TASK_STATUSES.has(task.status) ||
      (state !== "pending" && state !== "claimed")
    ) {
      continue;
    }
    const run = input.runs.find((candidate) => candidate.id === task.runId);
    if (
      run !== undefined &&
      run.status !== "rolled_back" &&
      run.delegatedCompletion?.disposition === "open" &&
      run.delegatedCompletion.delivery !== null
    ) {
      owed.set(task.id, task.threadId);
    }
  }
  if (owed.size === 0) return input.turnItems;
  return input.turnItems.map((item) =>
    item.type === "subagent" &&
    item.nodeId !== null &&
    owed.get(item.nodeId) === item.threadId &&
    FINISHED_TASK_STATUSES.has(item.status)
      ? { ...item, status: "waiting" as const }
      : item,
  );
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ?? input.runs?.some((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? false;
  if (hasActiveRun) {
    return [];
  }
  // A rewind leaves the thread's pull request watches in place.
  if (input.latestRun == null || input.latestRun.status === "rolled_back") {
    return pullRequestWatchTasks(input.pullRequests);
  }
  if (!isLatestRunSettledForBackgroundWait(input.latestRun)) {
    return [];
  }

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0 || byTaskId.has(task.taskId)) {
        continue;
      }
      const { description: rawDescription, ...named } = task;
      const description = rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(task.kind === "subagent"
          ? { providerInstanceId: providerThread.providerInstanceId }
          : {}),
        ...(task.command === undefined ? {} : { command: backgroundWorkTextPreview(task.command) }),
        ...(description === undefined || description.length === 0
          ? {}
          : { description: backgroundWorkTextPreview(description) }),
      });
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    const taskId = nativeTaskIdFromTurnItem(item);
    if (byTaskId.has(taskId)) {
      continue;
    }

    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
  }

  for (const task of pullRequestWatchTasks(input.pullRequests)) byTaskId.set(task.taskId, task);

  // Follow-up tasks can share a child thread; the pending list counts agents, not messages.
  const childThreadIds = new Set<ThreadId>();
  return Array.from(byTaskId.values()).filter((task) => {
    if (task.kind !== "subagent" || task.childThreadId == null) return true;
    if (childThreadIds.has(task.childThreadId)) return false;
    childThreadIds.add(task.childThreadId);
    return true;
  });
}

/** Active subagents currently running on a thread, whether or not the parent run is still active. */
export function deriveRunningSubagentCount(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): number {
  if (input.latestRun?.status === "rolled_back") {
    return 0;
  }

  const byTaskId = new Map<string, ThreadId | null>();
  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing === undefined) {
        byTaskId.set(task.taskId, task.childThreadId ?? null);
      } else if (existing === null && task.childThreadId != null) {
        byTaskId.set(task.taskId, task.childThreadId);
      }
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent") {
      continue;
    }
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    if (existing === undefined) {
      byTaskId.set(taskId, item.childThreadId ?? null);
    } else if (existing === null && item.childThreadId != null) {
      byTaskId.set(taskId, item.childThreadId);
    }
  }

  const childThreadIds = new Set<ThreadId>();
  let count = 0;
  for (const childThreadId of byTaskId.values()) {
    if (childThreadId !== null) {
      if (childThreadIds.has(childThreadId)) continue;
      childThreadIds.add(childThreadId);
    }
    count += 1;
  }
  return count;
}

export function pullRequestWatchTaskId(
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) {
  return `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: pullRequestWatchTaskId(link),
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}

/** A background script's timeline item: a server-owned `run_code` item keyed `exec:<execId>`. */
export const CODE_EXEC_NATIVE_ID_PREFIX = "exec:";

/** The exec id of a background script's item, or undefined for any other item. */
export function codeExecIdOfTurnItem(
  item: Pick<OrchestrationV2TurnItem, "type" | "nativeItemRef">,
): string | undefined {
  const nativeId = item.nativeItemRef?.nativeId;
  return item.type === "dynamic_tool" &&
    typeof nativeId === "string" &&
    nativeId.startsWith(CODE_EXEC_NATIVE_ID_PREFIX) &&
    nativeId.length > CODE_EXEC_NATIVE_ID_PREFIX.length
    ? nativeId.slice(CODE_EXEC_NATIVE_ID_PREFIX.length)
    : undefined;
}

export interface ActiveCodeExec {
  readonly execId: string;
  /** Waiting for a background slot. */
  readonly queued: boolean;
  /** Refreshed at most every 30 s while the script runs; absent when the client holds no output. */
  readonly callCount?: number;
}

/** A background script that is still queued or running, read from its timeline item. */
export function activeCodeExecOfTurnItem(
  item: Pick<OrchestrationV2TurnItem, "type" | "nativeItemRef" | "status"> & {
    readonly output?: unknown;
  },
): ActiveCodeExec | undefined {
  const execId = codeExecIdOfTurnItem(item);
  if (execId === undefined || !isOrchestrationV2WorkActive(item.status)) return undefined;
  const callCount = Predicate.isObject(item.output)
    ? Reflect.get(item.output, "callCount")
    : undefined;
  return {
    execId,
    queued: item.status === "pending",
    ...(typeof callCount === "number" ? { callCount } : {}),
  };
}
