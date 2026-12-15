import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import type {
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  RUN_CODE_TOOL_NAME,
} from "@onicode/contracts";
import { firstLineTitle } from "@onicode/shared/firstLineTitle";
import {
  resolveOniMcpToolDefinition,
  resolveOniMcpToolId,
} from "@onicode/shared/oniMcpToolPresentation";
import { graphemeFloor } from "@onicode/shared/String";
import { compactDynamicToolOutput } from "@onicode/shared/toolOutput";
import { mFallback, msg, plural, part, type M } from "gt-i18n";

export type RuntimeSubagentStatus =
  | "pending"
  | "running"
  | "waiting"
  | "idle"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface SubagentUsage {
  readonly totalTokens: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly toolUses?: number;
  readonly durationMs?: number;
}

export interface SubagentActivityEntry {
  readonly at: string;
  readonly summary: string;
}

export interface SubagentWorkflowPhase {
  readonly index: number;
  readonly title: string;
}

export interface SubagentRunHandles {
  readonly runId?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly transcriptDir?: string | undefined;
  readonly sessionUrl?: string | undefined;
}

export interface RuntimeSubagent {
  readonly id: string;
  readonly kind: "subagent" | "subagent_batch" | "workflow" | "workflow_agent";
  readonly title: string;
  readonly role: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly speed?: string | undefined;
  readonly status: RuntimeSubagentStatus;
  readonly activationCount: number;
  readonly usage: SubagentUsage | null;
  readonly progress: string | null;
  readonly lastToolName: string | null;
  readonly result: string | null;
  readonly error: string | null;
  readonly outputFile: string | null;
  readonly parentAgentId: string | null;
  readonly agentIndex: number | null;
  readonly phaseIndex: number | null;
  readonly phaseTitle: string | null;
  readonly attempt: number | null;
  /** A resumed workflow run reused this member's recorded answer; it did not run again. */
  readonly cached?: boolean | undefined;
  readonly workflowName: string | null;
  readonly phases: ReadonlyArray<SubagentWorkflowPhase>;
  readonly runHandles: SubagentRunHandles | null;
  readonly childThreadId: string | null;
  readonly recentActivity: ReadonlyArray<SubagentActivityEntry>;
  readonly firstSeenAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

const TERMINAL_STATUSES: ReadonlySet<RuntimeSubagentStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isTerminalSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * True when a subagent is no longer actively executing: either terminal or Antigravity's
 * revivable `idle` state. Keep `isTerminalSubagentStatus` distinct for lifecycle transitions
 * where `idle` can still resume.
 */
export function isSettledSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return TERMINAL_STATUSES.has(status) || status === "idle";
}

export function isActiveSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return isOrchestrationV2WorkActive(status);
}

export function isLiveSubagentTurnItem(item: OrchestrationV2TurnItem): boolean {
  return item.type === "subagent" && isOrchestrationV2WorkActive(item.status);
}

/** Live subagents an earlier run launched that a wait call of run `runId` holds it on. */
export function countSubagentsAwaitedFromEarlierRuns(
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "runId" | "status" | "awaitedByRunId">>,
  runId: RunId,
): number {
  let count = 0;
  for (const subagent of subagents) {
    if (
      subagent.awaitedByRunId === runId &&
      subagent.runId !== runId &&
      isOrchestrationV2WorkActive(subagent.status)
    )
      count += 1;
  }
  return count;
}

/**
 * Live subagents the run's parent waits on: rows marked awaited anywhere in the run, and unflagged
 * rows (older servers) in its tail past task lists and delegate calls, plus `earlierAwaited`, the
 * awaited children of earlier runs. A finished reply there is the parent's status while shown as
 * its own row; zen hides it, so the live row shows it instead.
 */
export function countSubagentsBlockingRun<Entry>(
  entries: ReadonlyArray<Entry>,
  runId: RunId,
  // One item or a list, so a caller walking every entry of a long run allocates nothing.
  turnItemsOf: (
    entry: Entry,
  ) => OrchestrationV2TurnItem | ReadonlyArray<OrchestrationV2TurnItem> | null,
  repliesShown: boolean,
  earlierAwaited = 0,
): number {
  let running = earlierAwaited;
  let inTail = true;
  let sawSubagent = false;
  // False once the walk is done: another run's item, or a zen reply the live row shows.
  const visit = (item: OrchestrationV2TurnItem): boolean => {
    if (item.runId !== runId) return false;
    if (item.type === "subagent") {
      sawSubagent = true;
      const waits = item.background === false || (inTail && item.background === undefined);
      if (waits && isOrchestrationV2WorkActive(item.status)) running += 1;
    } else if (!inTail) {
      return true;
    } else if (item.type === "assistant_message") {
      if (!repliesShown && !sawSubagent) {
        running = 0;
        return false;
      }
      if (!repliesShown || sawSubagent || item.streaming) inTail = false;
    } else if (item.type !== "todo_list" && !isDelegateLaunch(item)) {
      inTail = false;
    }
    return true;
  };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const found = turnItemsOf(entries[index]!);
    if (found === null) {
      inTail = false;
    } else if (!isTurnItemList(found)) {
      if (!visit(found)) return running;
    } else {
      for (let itemIndex = found.length - 1; itemIndex >= 0; itemIndex -= 1) {
        if (!visit(found[itemIndex]!)) return running;
      }
    }
  }
  return running;
}

const isTurnItemList = (
  found: OrchestrationV2TurnItem | ReadonlyArray<OrchestrationV2TurnItem>,
): found is ReadonlyArray<OrchestrationV2TurnItem> => Array.isArray(found);

/** True when a completed non-error `run_code` item only delegated tasks and has their IDs. */
export function codeModeDelegatedTaskIdsToDedupe(
  item: OrchestrationV2TurnItem,
  output = item.type === "dynamic_tool"
    ? compactDynamicToolOutput(item.output, item.toolName)
    : undefined,
): ReadonlyArray<string> | null {
  if (
    item.type !== "dynamic_tool" ||
    item.status !== "completed" ||
    resolveOniMcpToolId(item.toolName) !== RUN_CODE_TOOL_NAME ||
    output?.isError === true ||
    output?.onlyDelegation !== true ||
    output.delegatedTaskIds === undefined ||
    output.delegatedTaskIds.length === 0
  ) {
    return null;
  }
  return output.delegatedTaskIds;
}

function isDelegateLaunch(item: OrchestrationV2TurnItem): boolean {
  if (item.type !== "dynamic_tool" || (item.status !== "running" && item.status !== "completed")) {
    return false;
  }
  const output = compactDynamicToolOutput(item.output, item.toolName);
  if (output?.isError === true) return false;
  if (resolveOniMcpToolDefinition(item.toolName)?.summaryAction === "delegate") {
    return true;
  }
  if (resolveOniMcpToolId(item.toolName) !== RUN_CODE_TOOL_NAME) return false;
  if (output?.onlyDelegation === true || (output?.delegatedTaskIds?.length ?? 0) > 0) {
    return true;
  }
  if (
    item.status === "running" &&
    item.codeModeSummary &&
    item.codeModeSummary.actions.length > 0
  ) {
    return item.codeModeSummary.actions.every(
      (action) => action.kind === "oni_op" && action.op === "oni.tasks.delegate",
    );
  }
  return false;
}

/** A child can finish after another prompt. Only join a wake to a known launching turn. */
export function createSubagentWakeMatcher() {
  const tasks = new Map<NodeId, RunId>();
  const threads = new Map<ThreadId, RunId>();
  return {
    record(item: OrchestrationV2TurnItem, runId: RunId) {
      if (item.type !== "subagent") return;
      tasks.set(item.subagentId, runId);
      if (item.childThreadId != null) threads.set(item.childThreadId, runId);
    },
    matches(item: OrchestrationV2TurnItem | undefined, runId: RunId) {
      if (
        item?.type !== "notification" ||
        item.outcome === "updated" ||
        item.outcome === "unknown"
      ) {
        return false;
      }
      const { source } = item;
      if (source.kind === "delegated_task") {
        return source.taskIds.length > 0 && source.taskIds.every((id) => tasks.get(id) === runId);
      }
      return (
        source.kind === "subagent" &&
        (item.sourceRunId ?? (source.childThreadId && threads.get(source.childThreadId))) === runId
      );
    },
  };
}

export function waitingOnSubagentsLabel(count: number, resolve: M = mFallback): string {
  return resolve(
    msg`${plural({ count }, { "=1": "Waiting on a subagent", other: part`Waiting on ${{ count }} subagents` })}`,
  );
}

export interface SubagentWorkflowGroup {
  readonly workflow: RuntimeSubagent;
  readonly phases: ReadonlyArray<{
    readonly index: number;
    readonly title: string;
    readonly members: ReadonlyArray<RuntimeSubagent>;
    readonly state: "pending" | "running" | "done";
    readonly settledCount: number;
  }>;
  readonly unphasedMembers: ReadonlyArray<RuntimeSubagent>;
}

function workflowUsage(source: {
  readonly totalTokens?: number | undefined;
  readonly toolCalls?: number | undefined;
  readonly durationMs?: number | undefined;
}): SubagentUsage | null {
  if (source.totalTokens === undefined) return null;
  return {
    totalTokens: source.totalTokens,
    ...(source.toolCalls === undefined ? {} : { toolUses: source.toolCalls }),
    ...(source.durationMs === undefined ? {} : { durationMs: source.durationMs }),
  };
}

/** Shown in place of a duration: a member whose answer a resumed run reused never ran in it. */
export function workflowMemberCachedLabel(resolve: M = mFallback): string {
  return resolve(
    msg({ context: "workflow agent whose answer was reused from an earlier run" })`Cached`,
  );
}

function isoFromEpochMillis(value: number | undefined): string | null {
  return value === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(value));
}

function workflowMembersToRuntime(
  coordinator: RuntimeSubagent,
  workflow: OrchestrationV2SubagentWorkflow,
): ReadonlyArray<RuntimeSubagent> {
  return workflow.agents.map((agent) => {
    const status =
      (agent.state === "queued" || agent.state === "running") &&
      isTerminalSubagentStatus(coordinator.status)
        ? coordinator.status
        : agent.state === "queued"
          ? "pending"
          : agent.stopped === true
            ? "cancelled"
            : agent.state;
    const failed = status === "failed";
    const startedAt = isoFromEpochMillis(agent.startedAt);
    const completedAt = isTerminalSubagentStatus(status)
      ? (isoFromEpochMillis(agent.completedAt) ??
        (agent.startedAt !== undefined && agent.durationMs !== undefined
          ? isoFromEpochMillis(agent.startedAt + agent.durationMs)
          : coordinator.completedAt))
      : null;
    return {
      ...coordinator,
      id: `${coordinator.id}:agent:${agent.index}`,
      kind: "workflow_agent" as const,
      title: agent.label,
      model: agent.model ?? null,
      effort: agent.effort ?? null,
      ...(agent.speed === undefined ? {} : { speed: agent.speed }),
      status,
      activationCount: agent.attempt ?? 1,
      usage: workflowUsage(agent),
      progress: agent.prompt ?? null,
      result: failed ? null : (agent.result ?? null),
      error: failed ? (agent.result ?? null) : null,
      parentAgentId: coordinator.id,
      agentIndex: agent.index,
      phaseIndex: agent.phaseIndex ?? null,
      phaseTitle: agent.phaseTitle ?? null,
      attempt: agent.attempt ?? null,
      ...(agent.cached === true ? { cached: true } : {}),
      phases: [],
      childThreadId: agent.childThreadId ?? null,
      recentActivity: [],
      firstSeenAt: isoFromEpochMillis(agent.queuedAt) ?? startedAt ?? coordinator.firstSeenAt,
      startedAt,
      completedAt,
      updatedAt: completedAt ?? startedAt ?? coordinator.firstSeenAt,
    } satisfies RuntimeSubagent;
  });
}

export function promptTitle(prompt: string): string {
  const line = firstLineTitle(prompt) ?? "";
  if (line.length <= 80) return line;
  return `${line.slice(0, graphemeFloor(line, 77))}...`;
}

export function workflowMemberModelSelection(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  instanceId: ModelSelection["instanceId"],
): ModelSelection | undefined {
  if (!member.model) return undefined;
  return {
    instanceId,
    model: member.model,
    options: [
      ...(member.effort ? [{ id: "effort", value: member.effort }] : []),
      ...(member.speed ? [{ id: "fastMode", value: member.speed === "fast" }] : []),
    ],
  };
}

/**
 * The model a task runs on now. An app-owned task is its own thread, whose model and Fast mode
 * can change after the spawn-time record; a provider-native child thread only mirrors the provider.
 */
export function currentSubagentModel(
  agent: {
    readonly origin: OrchestrationV2Subagent["origin"];
    readonly model: string | null;
    readonly providerInstanceId: ModelSelection["instanceId"];
    readonly modelSelection?: ModelSelection | undefined;
  },
  childThread: { readonly modelSelection?: ModelSelection | undefined } | null | undefined,
): {
  readonly model: string | null;
  readonly providerInstanceId: ModelSelection["instanceId"];
  readonly modelSelection: ModelSelection | undefined;
} {
  const selection = agent.origin === "app_owned" ? childThread?.modelSelection : undefined;
  return selection === undefined
    ? {
        model: agent.model,
        providerInstanceId: agent.providerInstanceId,
        modelSelection: agent.modelSelection,
      }
    : {
        model: selection.model,
        providerInstanceId: selection.instanceId,
        modelSelection: selection,
      };
}

export function projectedSubagentsToRuntime(
  subagents: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly prompt: string;
    readonly model: string | null;
    readonly status: OrchestrationV2Subagent["status"];
    readonly progress?: string | undefined;
    readonly childThreadId?: string | null | undefined;
    readonly workflow?: OrchestrationV2SubagentWorkflow | undefined;
    readonly result: string | null;
    readonly startedAt: DateTime.Utc | null;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  }>,
): ReadonlyArray<RuntimeSubagent> {
  return subagents.flatMap((subagent) => {
    const updatedAt = DateTime.formatIso(subagent.updatedAt);
    const startedAt = subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt);
    const firstSeenAt = startedAt ?? updatedAt;
    const { workflow } = subagent;
    const runHandles = workflow?.runHandles ?? null;
    const coordinator = {
      id: subagent.id,
      kind: workflow === undefined ? "subagent" : "workflow",
      title: subagent.title ?? promptTitle(subagent.prompt),
      role: null,
      model: subagent.model,
      effort: null,
      status: subagent.status,
      activationCount: 1,
      usage: workflow === undefined ? null : workflowUsage(workflow),
      progress: subagent.progress ?? null,
      lastToolName: null,
      result: subagent.result,
      error: subagent.status === "failed" ? (subagent.result ?? null) : null,
      outputFile: null,
      parentAgentId: null,
      agentIndex: null,
      phaseIndex: null,
      phaseTitle: null,
      attempt: null,
      workflowName: workflow?.name ?? null,
      phases: workflow?.phases ?? [],
      runHandles,
      childThreadId: subagent.childThreadId ?? null,
      recentActivity: [],
      firstSeenAt,
      startedAt,
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
      updatedAt,
    } satisfies RuntimeSubagent;
    return workflow === undefined
      ? [coordinator]
      : [coordinator, ...workflowMembersToRuntime(coordinator, workflow)];
  });
}

export function deriveWorkflowGroups(
  agents: ReadonlyArray<RuntimeSubagent>,
  resolve: M = mFallback,
): ReadonlyArray<SubagentWorkflowGroup> {
  const workflows = agents
    .filter((agent) => agent.kind === "workflow")
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.id.localeCompare(b.id));
  const members = groupBy(
    agents.filter((agent) => agent.kind !== "workflow" && agent.parentAgentId !== null),
    (agent) => agent.parentAgentId!,
  );

  return workflows.map((workflow) => {
    const workflowMembers = Object.hasOwn(members, workflow.id) ? members[workflow.id]! : [];
    // Union, not either/or: the declared plan lags the members, because the
    // provider only admits a phase once something in it starts. Members seed
    // the map; the declared titles then overwrite whatever they guessed.
    const phaseTitles = new Map<number, string>();
    for (const member of workflowMembers) {
      if (member.phaseIndex === null) continue;
      phaseTitles.set(
        member.phaseIndex,
        member.phaseTitle ??
          phaseTitles.get(member.phaseIndex) ??
          resolve(msg`Phase ${{ number: member.phaseIndex + 1 }}`),
      );
    }
    for (const phase of workflow.phases) phaseTitles.set(phase.index, phase.title);
    const knownPhases = Array.from(phaseTitles.entries())
      .map(([index, title]) => ({ index, title }))
      .sort((a, b) => a.index - b.index);

    const phases = knownPhases.map((phase) => {
      const phaseMembers = workflowMembers
        .filter((member) => member.phaseIndex === phase.index)
        .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));
      const hasActiveMember = phaseMembers.some(
        // Idle members count as active for phase-liveness: a resumable Codex
        // member has not finished the phase.
        (member) => isActiveSubagentStatus(member.status) || member.status === "idle",
      );
      const settledCount = phaseMembers.filter((member) =>
        isTerminalSubagentStatus(member.status),
      ).length;
      const state: "pending" | "running" | "done" =
        phaseMembers.length === 0 ? "pending" : hasActiveMember ? "running" : "done";
      return {
        index: phase.index,
        title: phase.title,
        members: phaseMembers,
        state,
        settledCount,
      };
    });

    const unphasedMembers = workflowMembers
      .filter((member) => member.phaseIndex === null)
      .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));

    return { workflow, phases, unphasedMembers };
  });
}

// Workflow scripts open with their `meta` export, after any leading comments.
// Each comment has one way to match, so a prompt of `////` divider lines cannot backtrack.
const WORKFLOW_SCRIPT_START =
  /^\s*(?:(?:\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)\s*)*export\s+const\s+meta\b/;

/**
 * Whether a user message is the script a provider-native workflow runs. Servers mark every
 * subagent prompt either way; only threads recorded before the mark fall back to the text.
 */
export function isWorkflowScriptMessage(message: {
  readonly role: string;
  readonly text: string;
  readonly workflowScript?: boolean | undefined;
}): boolean {
  return (
    message.role === "user" && (message.workflowScript ?? WORKFLOW_SCRIPT_START.test(message.text))
  );
}

type ProjectedSubagent = Parameters<typeof projectedSubagentsToRuntime>[0][number] &
  Pick<OrchestrationV2Subagent, "driver" | "providerInstanceId">;

export interface WorkflowOpening {
  readonly messageId: string;
  readonly script: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly driver: OrchestrationV2Subagent["driver"] | null;
  readonly providerInstanceId: OrchestrationV2Subagent["providerInstanceId"] | null;
  /** Null until the parent thread's coordinator row is loaded. */
  readonly group: SubagentWorkflowGroup | null;
}

/**
 * The opening of a workflow coordinator's thread: its first user message is the workflow script,
 * shown as the workflow's plan. The coordinator row lives on the parent thread, so
 * `parentSubagents` is the parent projection's subagents, or null when it is not loaded.
 */
export function resolveWorkflowOpening(
  input: {
    readonly thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "creationSource">;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly workflowScript?: boolean | undefined;
    }>;
    readonly parentSubagents: ReadonlyArray<ProjectedSubagent> | null;
  },
  resolve: M = mFallback,
): WorkflowOpening | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  if (first === undefined) return null;
  const coordinator = input.parentSubagents?.find(
    (subagent) => subagent.childThreadId === input.thread.id,
  );
  if (first.workflowScript === false) return null;
  if (coordinator?.workflow === undefined && !isWorkflowScriptMessage(first)) return null;
  return {
    messageId: first.id,
    script: first.text,
    name: coordinator?.workflow?.name ?? null,
    description: coordinator?.title ?? null,
    driver: coordinator?.driver ?? null,
    providerInstanceId: coordinator?.providerInstanceId ?? null,
    group:
      coordinator?.workflow === undefined
        ? null
        : (deriveWorkflowGroups(projectedSubagentsToRuntime([coordinator]), resolve)[0] ?? null),
  };
}

/**
 * The parent thread whose subagent rows describe this thread's workflow, or null when the thread
 * does not open with a workflow script. Gates loading the parent so ordinary subagent threads
 * never subscribe to their parent's detail.
 */
export function workflowOpeningParentThreadId(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource">;
  readonly messages: ReadonlyArray<Parameters<typeof isWorkflowScriptMessage>[0]>;
}): OrchestrationV2AppThread["id"] | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  return first !== undefined && isWorkflowScriptMessage(first)
    ? input.thread.lineage.parentThreadId
    : null;
}

const WORKFLOW_AGENT_COUNTS = {
  working: (count: number) => msg`${{ count }} working`,
  done: (count: number) => msg`${{ count }} done`,
  failed: (count: number) => msg`${{ count }} failed`,
  stopped: (count: number) => msg`${{ count }} stopped`,
};

/** The opening block's heading: the workflow, what it does, and how its agents stand. */
export function workflowOpeningHeadline(
  opening: WorkflowOpening,
  resolve: M = mFallback,
): {
  readonly title: string;
  readonly description: string | null;
  readonly agents: string | null;
} {
  const title = opening.name ?? opening.description ?? resolve(msg("Workflow"));
  const members =
    opening.group === null
      ? []
      : [
          ...opening.group.phases.flatMap((phase) => phase.members),
          ...opening.group.unphasedMembers,
        ];
  const counts = new Map<string, number>();
  for (const member of members) {
    const key = isTerminalSubagentStatus(member.status)
      ? member.status === "completed"
        ? "done"
        : member.status === "failed"
          ? "failed"
          : "stopped"
      : "working";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const agents =
    members.length === 0
      ? null
      : [
          resolve(
            msg`${plural({ count: members.length }, { one: part`${{ count: members.length }} agent`, other: part`${{ count: members.length }} agents` })}`,
          ),
          ...(["working", "done", "failed", "stopped"] as const)
            .filter((key) => counts.has(key))
            .map((key) => resolve(WORKFLOW_AGENT_COUNTS[key](counts.get(key)!))),
        ].join(" · ");
  return {
    title,
    description:
      opening.description !== null && opening.description !== title ? opening.description : null,
    agents,
  };
}
