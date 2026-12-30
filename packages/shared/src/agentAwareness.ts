import type { EnvironmentId, ThreadId } from "@onicode/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@onicode/contracts/orchestrationV2";
import type { Project } from "@onicode/contracts/project";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  backgroundWorkUserActionId,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";
import { isRunRecovering } from "./runRecovery.ts";

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

/**
 * Turn items that can start or end a subagent's user-only wait: its secret or link card,
 * or a user message that moves past a link card. Filters that drop subagent transcript
 * updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" || item.type === "link_request" || item.type === "user_message";

/**
 * A link card still asks the user after the run that posted it ends. So does a background agent
 * that waits for an approval.
 */
export function requestOutlivesRun(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "runningSubagentCount">,
): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request === null) return false;
  return (
    request.userOnly === true ||
    (request.kind !== "user_input" && (thread.runningSubagentCount ?? 0) > 0)
  );
}

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  /** A result someone has opened since it came in: it waits for no one, so nothing shows it. */
  readonly seen?: true;
  /** The run whose state this snapshot reflects, when known. */
  readonly latestRunId?: string;
  /** The active approval/input request id (own or rolled-up child), for back-to-back alert dedup. */
  readonly pendingRequestId?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

/** What a thread shown under another asks of the person. */
export type ChildThreadRequest = "approval" | "user_input";

/**
 * What a subagent or side chat asks that the listed thread above it shows, by the rule the thread
 * lists roll requests up with. The agent above answers a subagent's question itself, a provider's
 * own subagent asks on its parent, and once a subagent's run ends only a user-only card (or a
 * background user-action mark) still waits on the person.
 */
export function childThreadRequestDetail(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "creationSource"
    | "lineage"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "runningSubagentCount"
    | "status"
  >,
): { readonly request: ChildThreadRequest; readonly id: string } | null {
  const bgActionId = backgroundWorkUserActionId(thread.pendingBackgroundTasks ?? []);
  const request = thread.pendingRuntimeRequest;
  const asks =
    request === null || request.kind === "auth_refresh"
      ? null
      : request.kind === "user_input"
        ? "user_input"
        : "approval";
  if (thread.lineage.sideChat === true) {
    if (asks !== null && request !== null) return { request: asks, id: request.id };
    return bgActionId !== null ? { request: "user_input", id: bgActionId } : null;
  }
  if (
    thread.lineage.relationshipToParent !== "subagent" ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  if (
    asks !== null &&
    request !== null &&
    ((thread.activityRunStatus ?? null) !== null || requestOutlivesRun(thread)) &&
    (asks !== "user_input" || request.userOnly === true)
  ) {
    return { request: asks, id: request.id };
  }
  return bgActionId !== null ? { request: "user_input", id: bgActionId } : null;
}

export function childThreadRequest(
  thread: Parameters<typeof childThreadRequestDetail>[0],
): ChildThreadRequest | null {
  return childThreadRequestDetail(thread)?.request ?? null;
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  /** The most pressing thing a thread shown under this one asks. */
  readonly childRequest?: ChildThreadRequest | null;
  /** Stable identifier of the rolled-up child request, when present. */
  readonly childRequestId?: string | null;
  /** Optional sanitized failure headline (never includes account names). */
  readonly failureHeadline?: string | undefined;
  /** Optional sanitized failure detail body (distinct from `failureHeadline`). */
  readonly failureDetail?: string | undefined;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "delegatedFrom"
    | "id"
    | "lineage"
    | "lastVisitedAt"
    | "latestRunBackgroundWake"
    | "latestRunCompletedAt"
    | "latestRunQuiet"
    | "latestRunStopRequested"
    | "modelSelection"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
    | "status"
    | "title"
    | "updatedAt"
    | "runRecovery"
  > & { readonly latestRunId?: OrchestrationV2ThreadShell["latestRunId"] };
  readonly nowMs?: number | undefined;
}

export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  const sideChat = thread.lineage.sideChat === true;
  if (!sideChat && !isListedThreadLineage(thread.lineage)) return null;
  const phase = resolveThreadAwarenessPhaseV2(thread, input.childRequest ?? null, input.nowMs);
  if (phase === null) {
    return null;
  }
  // A side chat only announces its result; its waits reach the user through its parent.
  if (sideChat && phase !== "completed" && phase !== "failed") return null;
  // A stopped run, or a scheduled check that said nothing, has no result to announce.
  if (
    phase === "completed" &&
    (thread.latestRunStopRequested === true || thread.latestRunQuiet === true)
  ) {
    return null;
  }
  // Like a local subagent's, a linked environment's task outcome reaches the user through its parent.
  if (thread.delegatedFrom != null && (phase === "completed" || phase === "failed")) {
    return null;
  }
  // Resolve the phase first so live runs or user-facing waits stay visible after settlement,
  // while completed runs held only by background work (such as PR watches or delegate holds)
  // stay off the Live Activity, matching the settled shelf on desktop and mobile.
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed"))
  ) {
    return null;
  }
  // The thread lists call a result read by the same rule.
  const seen =
    (phase === "completed" || phase === "failed") &&
    thread.lastVisitedAt != null &&
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.lastVisitedAt) >=
      DateTime.toEpochMillis(thread.latestRunCompletedAt);
  const headline =
    phase === "failed" && input.failureHeadline !== undefined
      ? input.failureHeadline
      : headlineForPhase(phase);
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? (input.failureDetail ?? "The agent run failed.")
        : undefined;
  const ownRequest = thread.pendingRuntimeRequest;
  const ownAsked = ownRequest !== null && ownRequest.kind !== "auth_refresh";
  const ownBgActionId = backgroundWorkUserActionId(thread.pendingBackgroundTasks ?? []);
  const pendingRequestId =
    phase === "waiting_for_approval"
      ? ownAsked && ownRequest.kind !== "user_input"
        ? ownRequest.id
        : (input.childRequestId ?? undefined)
      : phase === "waiting_for_input"
        ? ownAsked
          ? ownRequest.id
          : (input.childRequestId ?? ownBgActionId ?? undefined)
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline,
    ...(detail === undefined ? {} : { detail }),
    ...(seen ? { seen } : {}),
    ...(thread.latestRunId != null ? { latestRunId: thread.latestRunId } : {}),
    ...(pendingRequestId === undefined ? {} : { pendingRequestId }),
    modelTitle: thread.modelSelection.model,
    updatedAt: DateTime.formatIso(thread.updatedAt),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveThreadAwarenessPhaseV2(
  thread: ProjectThreadAwarenessV2Input["thread"],
  childRequest: ChildThreadRequest | null,
  nowMs: number | undefined,
): AgentAwarenessPhase | null {
  const own = thread.pendingRuntimeRequest;
  const asked = own !== null && own.kind !== "auth_refresh";
  if ((asked && own.kind !== "user_input") || childRequest === "approval") {
    return "waiting_for_approval";
  }
  if (
    asked ||
    childRequest === "user_input" ||
    backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
  ) {
    return "waiting_for_input";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(thread)
        ? "running"
        : "completed";
    case "failed":
      return isRunRecovering(thread.runRecovery, nowMs) ? "running" : "failed";
    case "idle":
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}

/** "5d 3h", or null when the time has passed or does not parse. */
function formatTimeUntil(iso: string | null | undefined, nowMs: number): string | null {
  const untilMs = Date.parse(iso ?? "");
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  const remainingSec = Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
  if (remainingSec < 60) return `${remainingSec}s`;
  const totalMins = Math.ceil(remainingSec / 60);
  if (totalMins < 60) return `${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Formats a calm, account-free usage-limit failure headline for push notifications. It names a time
 * only when the server resumes the thread by itself, which is all a person needs to know then.
 */
export function formatUsageLimitFailureHeadline(
  resumesAtIso: string | null = null,
  nowMs = 0,
): string {
  const resumesIn = formatTimeUntil(resumesAtIso, nowMs);
  return resumesIn === null
    ? "Usage limit reached"
    : `Usage limit reached, resumes in ${resumesIn}`;
}

/**
 * Formats a calm, account-free usage-limit failure detail body for push notifications, distinct
 * from `formatUsageLimitFailureHeadline()`. Never includes provider account names or emails.
 */
export function formatUsageLimitFailureDetail(
  resetAtIso: string | null | undefined,
  nowMs: number,
): string {
  const resetsIn = formatTimeUntil(resetAtIso, nowMs);
  return resetsIn === null ? "Open Onicode to switch accounts or retry." : `Resets in ${resetsIn}.`;
}
