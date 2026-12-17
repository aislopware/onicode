import {
  isOrchestrationV2WorkActive,
  isToolLifecycleItemType,
  type AssetResource,
  type RuntimeItemStatus,
  type ToolActivitySource,
  type ToolActivitySurface,
  type ToolActivityIcon,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@onicode/contracts";
import type { ToolCallVisibility } from "@onicode/contracts/settings";
import {
  resolveOniMcpSummaryAction,
  resolveOniMcpToolDefinition,
  type OniMcpToolDefinition,
  type OniMcpToolSummaryAction,
} from "@onicode/shared/oniMcpToolPresentation";
import { classifyMarkdownImageSource } from "@onicode/client-runtime/markdown-images";
import { formatConjunctionList } from "@onicode/client-runtime/list-format";
import { resolveMediaSource } from "@onicode/client-runtime/media-source";
import { sourceControlClients } from "@onicode/client-runtime/source-control-clients";
import { viewedImagePreviewPath } from "@onicode/shared/mediaPreview";
import { formatTokens } from "@onicode/shared/usageFormat";
import {
  classifyToolActivity,
  collectToolFilePaths,
  fileChangeOperation,
  formatSearchToolLabel,
} from "@onicode/shared/toolActivity";
import { compactDynamicToolOutput, toolOutputIndicatesFailure } from "@onicode/shared/toolOutput";

import {
  summarizeOniToolCalls,
  oniToolOutcomeLabel,
  oniToolResultIndicatesFailure,
  type OniToolSummaryCall,
} from "@onicode/client-runtime/oniToolSummary";
import { mSource, msg, plural, part, select } from "gt-i18n";
import {
  resolveCodeModeDelegateSummaryAction,
  resolveCodeModeWorkPresentation,
  type CodeModePresentation,
} from "./codeModePresentation.ts";
import { oniToolSentence } from "./oniToolSentences.ts";
import type { M } from "gt-i18n";

export type WorkLogToolLifecycleStatus = RuntimeItemStatus | "stopped" | "idle";

export function toolItemForDisplay(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
    case "dynamic_tool": {
      const { output: _output, ...displayItem } = item;
      return displayItem;
    }
    case "file_change": {
      const { diffStr, oldStr: _oldStr, newStr: _newStr, ...displayItem } = item;
      // A failed edit's diffStr holds the provider's error, not a diff.
      return item.status === "failed" && diffStr?.trim()
        ? { ...displayItem, diffStr }
        : displayItem;
    }
    default:
      return item;
  }
}

type CompactionLabelItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
  "status" | "beforeTokenCount" | "afterTokenCount"
>;

export function contextCompactionTokenCounts(
  item: CompactionLabelItem,
  locale?: string,
): { readonly before: string; readonly after: string } | null {
  if (
    item.status === "running" ||
    item.beforeTokenCount === undefined ||
    item.afterTokenCount === undefined
  ) {
    return null;
  }
  return {
    before: formatTokens(item.beforeTokenCount, locale),
    after: formatTokens(item.afterTokenCount, locale),
  };
}

export function contextCompactionLabel(
  item: CompactionLabelItem,
  resolve: M = mSource,
  locale?: string,
): string {
  if (item.status === "failed") return resolve(msg("Context compaction failed"));
  if (item.status === "cancelled" || item.status === "interrupted")
    return resolve(msg("Context compaction stopped"));
  if (isOrchestrationV2WorkActive(item.status)) return resolve(msg("Compacting context"));
  const tokens = contextCompactionTokenCounts(item, locale);
  return tokens
    ? resolve(
        msg`Context compacted ${{ before: tokens.before }} → ${{ after: tokens.after }} tokens`,
      )
    : resolve(msg("Context compacted"));
}

export interface WorkLogPresentationEntry {
  readonly questionAnswer?: import("@onicode/contracts").UserInputAttachmentAnswerPayload;
  readonly id: string;
  readonly createdAt: string;
  readonly label: string;
  readonly tone: "thinking" | "tool" | "info" | "error";
  readonly command?: string;
  readonly rawCommand?: string;
  readonly detail?: string;
  readonly viewedImagePath?: string;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly toolTitle?: string;
  readonly toolData?: unknown;
  readonly requestKind?: string;
  readonly itemType?: OrchestrationV2TurnItem["type"];
  readonly toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  readonly structuredPayload?: OrchestrationV2TurnItem;
  readonly toolSource?: ToolActivitySource;
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
}

export type ToolGroupAction =
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "read"
  | "edit"
  | "command"
  | "thread-create"
  | "browser"
  | "device"
  | "file-search"
  | "code-search"
  | "search"
  | "other"
  | "update";

export type ToolGroupSummaryKind =
  | "pull-request"
  | ToolGroupAction
  | "dynamic-tool"
  | "reasoning"
  | "agent-tool"
  | "tone-tool"
  | "mixed";

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

function workEntryToolName(
  entry: Pick<WorkLogPresentationEntry, "label" | "toolTitle" | "toolData" | "structuredPayload">,
): string | undefined {
  const item = entry.structuredPayload;
  if (item?.type === "dynamic_tool" && item.toolName) return item.toolName;
  const data = asRecord(entry.toolData);
  if (typeof data?.server === "string" && typeof data.tool === "string") {
    return `${data.server}.${data.tool}`;
  }
  if (typeof data?.toolName === "string") return data.toolName;
  return resolveOniMcpToolDefinition(entry.toolTitle) ? entry.toolTitle : entry.label;
}

function workEntryToolInput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.input
    : (data?.arguments ?? data?.input ?? data?.rawInput);
}

function workEntryToolOutput(
  entry: Pick<WorkLogPresentationEntry, "toolData" | "structuredPayload">,
): unknown {
  const item = entry.structuredPayload;
  const data = asRecord(entry.toolData);
  return item?.type === "dynamic_tool"
    ? item.output
    : (data?.output ?? data?.result ?? data?.rawOutput ?? data?.content);
}

function oniToolStatusKey(status: string | undefined) {
  return status === "inProgress" ||
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped"
    ? status
    : "other";
}

function resolveOniMcpToolPresentation(
  definition: OniMcpToolDefinition | null,
  status: string | undefined,
  data: unknown,
  resolve: M,
) {
  if (!definition) return null;
  const detail = definition.labels[3];

  const actionKind =
    definition.summaryAction === "link-pr" ||
    definition.summaryAction === "unlink-pr" ||
    definition.summaryAction === "list-prs" ||
    definition.summaryAction === "watch-pr" ||
    definition.summaryAction === "unwatch-pr"
      ? definition.summaryAction
      : undefined;
  const payload = asRecord(data);
  const input =
    asRecord(payload?.arguments) ?? asRecord(payload?.input) ?? asRecord(payload?.rawInput);
  const urlTarget =
    typeof input?.url === "string" ? sourceControlClients.parseChangeRequestUrl(input.url) : null;
  const number = urlTarget?.link.number ?? input?.number;
  const { shortLabel } = (urlTarget?.definition ?? sourceControlClients.get(undefined))
    .changeRequest;
  const pullRequestNumber =
    actionKind !== undefined &&
    actionKind !== "list-prs" &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
      ? number
      : null;
  const sentence = oniToolSentence(definition.labels);
  const statusKey = oniToolStatusKey(status);
  // A tool added to the shared table after `oniToolSentences.ts` was generated.
  const [action, running, completed] = definition.labels;
  const fallbackVerb =
    status === "inProgress"
      ? running
      : status === "completed"
        ? completed
        : status === "failed"
          ? `Failed to ${action.toLowerCase()}`
          : status === "declined"
            ? `Declined to ${action.toLowerCase()}`
            : status === "stopped"
              ? `Stopped ${running.toLowerCase()}`
              : running;
  const displayName =
    sentence === undefined
      ? `${fallbackVerb} ${pullRequestNumber === null ? detail : `${shortLabel} #${pullRequestNumber}`}`
      : pullRequestNumber !== null && sentence.changeRequest !== undefined
        ? resolve(
            sentence.changeRequest({
              status: statusKey,
              changeRequest: shortLabel,
              number: String(pullRequestNumber),
            }),
          )
        : resolve(sentence.detail({ status: statusKey }));
  return {
    displayName,
    icon: definition.icon,
    ...(actionKind === undefined ? {} : { action: actionKind }),
  };
}

export function liveActivityToolStatus(status: string | undefined, presentTense: boolean) {
  if (status === "failed" || status === "declined" || status === "stopped" || status === "idle") {
    return status;
  }
  if (presentTense || status === "inProgress") return "inProgress";
  return "completed";
}

export function workEntryCommandDescription(entry: WorkLogPresentationEntry, resolve: M) {
  const item = entry.structuredPayload;
  if (item?.type !== "command_execution") return undefined;
  const label = item.description?.trim();
  if (!label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ label }}`);
  if (status === "inProgress") return resolve(msg`Running · ${{ label }}`);
  if (workEntryDisplayIndicatesToolFailure(entry)) return resolve(msg`Failed · ${{ label }}`);
  return label;
}

export function genericCommandStatusLabel(
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
) {
  return resolve(
    status === "inProgress"
      ? msg("Running command")
      : status === "failed"
        ? msg("Failed command")
        : status === "declined"
          ? msg("Declined command")
          : status === "stopped"
            ? msg("Stopped command")
            : msg("Ran command"),
  );
}

const GENERIC_COMMAND_TITLES = new Set(["Ran command", "Run command", "Command"]);

export function commandlessCommandLabel(
  entry: Pick<
    WorkLogPresentationEntry,
    "itemType" | "command" | "toolTitle" | "label" | "structuredPayload"
  >,
  status: ReturnType<typeof liveActivityToolStatus>,
  resolve: M = mSource,
): string | null {
  if (entry.itemType !== "command_execution" || entry.command?.trim()) return null;
  // The provider's own title, before a client substitutes its translated fallback.
  const title = (
    entry.structuredPayload ? entry.structuredPayload.title : entry.toolTitle || entry.label
  )?.trim();
  return !title || GENERIC_COMMAND_TITLES.has(normalizeCompactToolLabel(title))
    ? genericCommandStatusLabel(status, resolve)
    : null;
}

export function resolveWorkEntryToolPresentation(
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "toolLifecycleStatus" | "structuredPayload"
  >,
  fallbackStatus?: "inProgress" | "completed",
  resolve: M = mSource,
): CodeModePresentation | null {
  const input = workEntryToolInput(entry);
  const definition = resolveOniMcpToolDefinition(workEntryToolName(entry), input);
  const output = workEntryToolOutput(entry);
  const status = entry.toolLifecycleStatus ?? fallbackStatus;
  const failed =
    definition !== null &&
    status !== "stopped" &&
    oniToolResultIndicatesFailure(output, definition.summaryAction);
  if (definition?.summaryAction === "run-code") {
    const codeModePresentation = resolveCodeModeWorkPresentation(
      entry.structuredPayload,
      input,
      failed ? "failed" : status,
      resolve,
    );
    if (codeModePresentation !== null) {
      if (
        !failed &&
        status === "completed" &&
        entry.structuredPayload?.type === "dynamic_tool" &&
        entry.structuredPayload.codeModeSummary?.explicitTitle !== true
      ) {
        const compactOutput = compactDynamicToolOutput(output, workEntryToolName(entry));
        const delegateAction = resolveCodeModeDelegateSummaryAction(entry.structuredPayload);
        const actions = entry.structuredPayload.codeModeSummary?.actions ?? [];
        const totalActions =
          entry.structuredPayload.codeModeSummary?.totalActions ?? actions.length;
        const singleAction = totalActions <= 1 && actions.length <= 1;
        if (singleAction) {
          const prOutcomeOp = compactOutput?.prOutcomeOp;
          const isPrCreateOutcome =
            prOutcomeOp === "oni.pullRequests.create" ||
            (prOutcomeOp === undefined &&
              (delegateAction === "create-pr" ||
                actions.some(
                  (action) => action.kind === "oni_op" && action.op === "oni.pullRequests.create",
                )));
          const isPrMergeOutcome =
            prOutcomeOp === "oni.pullRequests.merge" ||
            (prOutcomeOp === undefined &&
              (delegateAction === "merge-pr" ||
                actions.some(
                  (action) => action.kind === "oni_op" && action.op === "oni.pullRequests.merge",
                )));
          const isPrUpdateOutcome = prOutcomeOp === "oni.pullRequests.update";
          const outcomeLabel =
            isPrCreateOutcome && compactOutput?.created === false
              ? oniToolOutcomeLabel(
                  "create-pr",
                  { input: undefined, output: compactOutput, outcome: "completed" },
                  resolve,
                )
              : isPrMergeOutcome &&
                  compactOutput?.state !== undefined &&
                  compactOutput.state !== "merged"
                ? oniToolOutcomeLabel(
                    "merge-pr",
                    { input: undefined, output: compactOutput, outcome: "completed" },
                    resolve,
                  )
                : isPrUpdateOutcome && compactOutput?.state === "closed"
                  ? resolve(msg("Closed a pull request"))
                  : isPrUpdateOutcome && compactOutput?.state === "open"
                    ? resolve(msg("Reopened a pull request"))
                    : undefined;
          if (outcomeLabel !== undefined) {
            return { ...codeModePresentation, displayName: outcomeLabel };
          }
        }
      }
      return codeModePresentation;
    }
  }
  const presentation = resolveOniMcpToolPresentation(
    definition,
    failed ? "failed" : status,
    entry.toolData,
    resolve,
  );
  if (definition === null || presentation === null || failed || status !== "completed") {
    return presentation;
  }
  const outcomeLabel = oniToolOutcomeLabel(
    definition.summaryAction,
    { input, output, outcome: "completed" },
    resolve,
  );
  return outcomeLabel === undefined ? presentation : { ...presentation, displayName: outcomeLabel };
}

const THREAD_READ_STATUSES = ["inProgress", "completed", "failed", "declined", "stopped"] as const;
type ThreadReadStatus = (typeof THREAD_READ_STATUSES)[number];

// The label arrives resolved (or still English), so its status is found by resolving each one.
export function threadReadStatus(
  label: string,
  entry: Pick<
    WorkLogPresentationEntry,
    "label" | "toolTitle" | "toolData" | "toolLifecycleStatus" | "structuredPayload"
  >,
  resolve: M,
): ThreadReadStatus | null {
  const payload = entry.structuredPayload;
  if (payload?.type !== "dynamic_tool") return null;
  if (entry.toolLifecycleStatus !== "stopped" && oniToolResultIndicatesFailure(payload.output)) {
    return "failed";
  }
  for (const resolver of [resolve, undefined]) {
    for (const status of THREAD_READ_STATUSES) {
      const presentation = resolveWorkEntryToolPresentation(
        { ...entry, toolLifecycleStatus: status },
        undefined,
        resolver,
      );
      if (presentation?.displayName === label) return status;
    }
  }
  return null;
}

export function threadReadSentence(status: ThreadReadStatus, title: string, resolve: M): string {
  return resolve(
    msg`${select({ status }, { inProgress: part`Reading thread “${{ title }}”`, completed: part`Read thread “${{ title }}”`, failed: part`Failed to read thread “${{ title }}”`, declined: part`Declined to read thread “${{ title }}”`, stopped: part`Stopped reading thread “${{ title }}”`, other: part`Reading thread “${{ title }}”` })}`,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function workLogEntryIsToolLike(entry: WorkLogPresentationEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") return true;
  if (entry.command !== undefined && entry.command.trim().length > 0) return true;
  if (entry.requestKind !== undefined) return true;
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

function workEntryIndicatesToolFailureFromOutput(
  entry: WorkLogPresentationEntry,
  includeCommand: boolean,
): boolean {
  if (
    entry.tone === "error" ||
    entry.toolLifecycleStatus === "failed" ||
    entry.toolLifecycleStatus === "declined"
  ) {
    return true;
  }
  if (entry.toolLifecycleStatus === "stopped") return false;
  // Reasoning detail is the model's own prose (often tens of KB), not tool
  // output: scanning it is slow on long threads and misreads phrases like
  // "that exit code 2 is expected" as a failed tool.
  if (!workLogEntryIsToolLike(entry) || entry.itemType === "reasoning") return false;
  const definition = resolveOniMcpToolDefinition(
    workEntryToolName(entry),
    workEntryToolInput(entry),
  );
  if (
    definition !== null &&
    oniToolResultIndicatesFailure(workEntryToolOutput(entry), definition.summaryAction)
  ) {
    return true;
  }
  const item = entry.structuredPayload;
  if (item?.type === "command_execution") {
    // The exit code outranks text in the output or the command itself.
    if (item.exitCode !== undefined) return item.exitCode !== 0;
    if (item.outputIndicatesFailure) return true;
    if (item.output && toolOutputIndicatesFailure(item.output.slice(0, 32_768))) {
      return true;
    }
  }
  const output = includeCommand
    ? [entry.detail, entry.command].filter(Boolean).join("\n")
    : (entry.detail ?? "");
  return output.length > 0 && toolOutputIndicatesFailure(output);
}

// Rows are re-derived on every timeline update but entries are reused while
// their item is unchanged, so these per-entry checks are computed once.
const entryChecks = new WeakMap<
  WorkLogPresentationEntry,
  { failure?: boolean; displayFailure?: boolean; action?: ToolGroupAction }
>();

function checksFor(entry: WorkLogPresentationEntry) {
  let checks = entryChecks.get(entry);
  if (!checks) {
    checks = {};
    entryChecks.set(entry, checks);
  }
  return checks;
}

export function workEntryIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).failure ??= workEntryIndicatesToolFailureFromOutput(entry, true));
}

export function workEntryDisplayIndicatesToolFailure(entry: WorkLogPresentationEntry): boolean {
  return (checksFor(entry).displayFailure ??= workEntryIndicatesToolFailureFromOutput(
    entry,
    false,
  ));
}

export function isCommandCompletion(item: OrchestrationV2TurnItem | undefined): boolean {
  return (
    item?.type === "notification" && item.source.kind === "command" && item.outcome === "completed"
  );
}

export function workEntryIsFoldableTrailingActivity(entry: WorkLogPresentationEntry): boolean {
  return entry.toolLifecycleStatus !== "inProgress" && !workEntryDisplayIndicatesToolFailure(entry);
}

const HIDEABLE_TOOL_CALL_ITEM_TYPES: ReadonlySet<WorkLogPresentationEntry["itemType"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

export function workEntryHiddenByToolCallVisibility(
  entry: WorkLogPresentationEntry,
  visibility: ToolCallVisibility,
): boolean {
  if (visibility === "showAll" || !HIDEABLE_TOOL_CALL_ITEM_TYPES.has(entry.itemType)) return false;
  if (visibility !== "hideSuccessful") return true;
  return entry.toolLifecycleStatus === "completed" && !workEntryDisplayIndicatesToolFailure(entry);
}

function workLogEntryIsLocalCodeSearch(entry: WorkLogPresentationEntry): boolean {
  return (
    entry.itemType === "file_search" ||
    (entry.itemType === "web_search" &&
      /\bgrep\b/i.test(normalizeCompactToolLabel(entry.toolTitle ?? entry.label)))
  );
}

export function workEntryFileAction(entry: WorkLogPresentationEntry) {
  const item = entry.structuredPayload;
  if (item?.type !== "file_change") return undefined;
  const action = fileChangeOperation(item);
  return action === "create" || action === "edit" ? action : undefined;
}

export function workEntryFileLabel(
  entry: WorkLogPresentationEntry,
  resolve: M,
  label = entry.changedFiles?.[0],
): string | undefined {
  const action = workEntryFileAction(entry);
  if (!action || !label) return undefined;
  const status = entry.toolLifecycleStatus;
  if (status === "declined") return resolve(msg`Declined · ${{ path: label }}`);
  if (status === "stopped") return resolve(msg`Stopped · ${{ path: label }}`);
  if (status === "failed")
    return action === "create"
      ? resolve(msg`Failed to create ${{ label }}`)
      : resolve(msg`Failed to edit ${{ label }}`);
  if (status === "inProgress")
    return action === "create"
      ? resolve(msg`Creating ${{ label }}`)
      : resolve(msg`Editing ${{ label }}`);
  if (status === "completed")
    return action === "create"
      ? resolve(msg`Created ${{ label }}`)
      : resolve(msg`Edited ${{ label }}`);
  return undefined;
}

export function toolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  return (checksFor(entry).action ??= computeToolGroupAction(entry));
}

function computeToolGroupAction(entry: WorkLogPresentationEntry): ToolGroupAction {
  if (entry.itemType === "thread_created") return "thread-create";
  const presentation = resolveWorkEntryToolPresentation(entry);
  if (presentation?.action !== undefined) return presentation.action;
  if (presentation?.icon === "browser") return "browser";
  if (presentation?.icon === "device") return "device";
  if (entry.requestKind === "file-read" || entry.viewedImagePath !== undefined) return "read";
  if (entry.itemType === "approval_request" || entry.itemType === "user_input_request") {
    return workLogEntryIsToolLike(entry) ? "other" : "update";
  }
  const item = entry.structuredPayload;
  if (item?.type === "file_search" && item.title && item.pattern) {
    // File globs and content searches historically share the same wire item type.
    const globLabel = formatSearchToolLabel({ globPattern: item.pattern });
    if (globLabel && (item.title === globLabel || item.title.startsWith(`${globLabel} in `))) {
      return "file-search";
    }
  }
  const data = asRecord(entry.toolData) ?? {};
  const toolName =
    item?.type === "dynamic_tool"
      ? item.toolName
      : typeof data.toolName === "string"
        ? data.toolName
        : entry.toolTitle;
  const classified = classifyToolActivity({
    itemType:
      entry.itemType === "command_execution" ||
      entry.itemType === "file_change" ||
      entry.itemType === "web_search"
        ? entry.itemType
        : entry.itemType === "dynamic_tool"
          ? "dynamic_tool_call"
          : undefined,
    title: entry.toolTitle ?? entry.label,
    data: {
      ...data,
      ...(toolName ? { toolName } : {}),
    },
  });
  if (classified === "read") return "read";
  if (classified === "file_change" || entry.itemType === "file_change") return "edit";
  if (classified === "command" || entry.itemType === "command_execution" || entry.command) {
    return "command";
  }
  if (classified === "search") {
    return entry.itemType === "web_search" && !workLogEntryIsLocalCodeSearch(entry)
      ? "search"
      : "code-search";
  }
  if (workLogEntryIsLocalCodeSearch(entry)) return "code-search";
  if (entry.itemType === "web_search") return "search";
  if ((entry.changedFiles?.length ?? 0) > 0) return "edit";
  return workLogEntryIsToolLike(entry) ? "other" : "update";
}

export function workEntryViewedImagePath(entry: WorkLogPresentationEntry): string | null {
  return viewedImageBlocked(entry) ? null : viewedImagePathOf(entry);
}

// The file may not exist until the call finishes, and an open row never retries a failed asset URL.
function viewedImageBlocked(entry: WorkLogPresentationEntry): boolean {
  return (
    entry.tone === "error" ||
    (entry.toolLifecycleStatus !== undefined && entry.toolLifecycleStatus !== "completed")
  );
}

function viewedImagePathOf(entry: WorkLogPresentationEntry): string | null {
  return (
    viewedImagePreviewPath(entry.viewedImagePath) ??
    (toolGroupAction(entry) === "read" ? viewedImagePreviewPath(entry.detail) : undefined) ??
    null
  );
}

/** Distinct images the agent opened across a tool group, in viewing order. */
export function workEntriesViewedImagePaths(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): string[] {
  return workEntriesViewedImages(entries).flatMap(({ path, pending }) => (pending ? [] : path));
}

export interface ViewedImage {
  readonly path: string;
  /** Only running Reads opened it, so its file may not exist yet; show a placeholder, not a request. */
  readonly pending: boolean;
}

/** {@link workEntriesViewedImagePaths}, plus the images a running Read is opening. */
export function workEntriesViewedImages(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ViewedImage[] {
  const pendingByPath = new Map<string, boolean>();
  for (const entry of entries) {
    const pending = entry.toolLifecycleStatus === "inProgress" && entry.tone !== "error";
    if (!pending && viewedImageBlocked(entry)) continue;
    const path = viewedImagePathOf(entry);
    if (path === null) continue;
    pendingByPath.set(path, (pendingByPath.get(path) ?? true) && pending);
  }
  return [...pendingByPath].map(([path, pending]) => ({ path, pending }));
}

export interface ViewedImageAsset {
  readonly resource: Extract<AssetResource, { readonly _tag: "media-file" }>;
  readonly alt: string;
  readonly srcFragment: string;
}

/**
 * A tool reports the literal path it read, not a markdown destination. Escape what markdown
 * resolution would decode or split off, so a name like Grok's `sessions/%2FUsers...` survives.
 */
export function viewedImageMarkdownSource(path: string): string {
  return /^file:/i.test(path) ? path : path.replace(/[%#?]/g, encodeURIComponent);
}

export function resolveViewedImageAsset(
  path: string,
  input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot?: string | null | undefined;
  },
): ViewedImageAsset | null {
  const source = viewedImageMarkdownSource(path);
  const imageSource = classifyMarkdownImageSource(source, input.workspaceRoot ?? ".");
  if (imageSource._tag !== "WorkspaceFile") return null;
  const resolvedFilePath =
    input.workspaceRoot == null && imageSource.path.startsWith("./")
      ? imageSource.path.slice(2)
      : imageSource.path;

  const media = resolveMediaSource(source, {
    threadId: input.threadId,
    workspaceRoot: input.workspaceRoot,
    resolvedFilePath,
  });
  if (media === null || media.access !== "environment") return null;
  return { resource: media.resource, alt: media.name, srcFragment: media.srcFragment };
}

function toolGroupEntryFiles(
  action: "edit" | "read",
  entry: WorkLogPresentationEntry,
): ReadonlyArray<string> {
  if (action === "edit") return entry.changedFiles ?? [];
  const item = entry.structuredPayload;
  return collectToolFilePaths(
    item?.type === "dynamic_tool" ? { input: item.input } : entry.toolData,
  );
}

function toolGroupActionCount(
  action: ToolGroupAction,
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): number {
  if (action !== "edit" && action !== "read") return entries.length;
  const files = new Set<string>();
  let entriesWithoutFiles = 0;
  for (const entry of entries) {
    const entryFiles = toolGroupEntryFiles(action, entry);
    if (entryFiles.length === 0) {
      entriesWithoutFiles += 1;
    } else {
      for (const file of entryFiles) files.add(file);
    }
  }
  return files.size + entriesWithoutFiles;
}

function toolGroupActionLabel(action: ToolGroupAction, count: number, resolve: M): string {
  switch (action) {
    case "link-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Linked ${{ count }} pull request`,
            other: part`Linked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unlink-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Unlinked ${{ count }} pull request`,
            other: part`Unlinked ${{ count }} pull requests`,
          },
        )}`,
      );
    case "watch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Watching ${{ count }} pull request`,
            other: part`Watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "unwatch-pr":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Stopped watching ${{ count }} pull request`,
            other: part`Stopped watching ${{ count }} pull requests`,
          },
        )}`,
      );
    case "list-prs":
      return resolve(
        msg`${plural(
          { count },
          {
            "=1": "Checked linked pull requests",
            other: part`Checked linked pull requests ${{ count }} times`,
          },
        )}`,
      );
    case "read":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Read ${{ count }} file`,
            other: part`Read ${{ count }} files`,
          },
        )}`,
      );
    case "edit":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Changed ${{ count }} file`,
            other: part`Changed ${{ count }} files`,
          },
        )}`,
      );
    case "command":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Ran ${{ count }} command`,
            other: part`Ran ${{ count }} commands`,
          },
        )}`,
      );
    case "thread-create":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Created ${{ count }} thread`,
            other: part`Created ${{ count }} threads`,
          },
        )}`,
      );
    case "device":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used device controls ${{ count }} time`,
            other: part`Used device controls ${{ count }} times`,
          },
        )}`,
      );
    case "browser":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used browser ${{ count }} time`,
            other: part`Used browser ${{ count }} times`,
          },
        )}`,
      );
    case "search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched the web ${{ count }} time`,
            other: part`Searched the web ${{ count }} times`,
          },
        )}`,
      );
    case "file-search":
      return resolve(msg("Searched files"));
    case "code-search":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Searched code ${{ count }} time`,
            other: part`Searched code ${{ count }} times`,
          },
        )}`,
      );
    case "other":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Used ${{ count }} tool`,
            other: part`Used ${{ count }} tools`,
          },
        )}`,
      );
    case "update":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Received ${{ count }} update`,
            other: part`Received ${{ count }} updates`,
          },
        )}`,
      );
  }
}

function joinClauses(items: ReadonlyArray<string>, resolve: M, locale = "en"): string {
  if (items.length === 2) {
    return resolve(msg`${{ first: items[0]! }} and ${{ second: items[1]! }}`);
  }
  return formatConjunctionList(items, locale, resolve);
}

function oniToolSummaryCall(entry: WorkLogPresentationEntry): OniToolSummaryCall {
  return {
    input: workEntryToolInput(entry),
    output: workEntryToolOutput(entry),
    outcome:
      entry.toolLifecycleStatus === "failed" ||
      entry.toolLifecycleStatus === "declined" ||
      entry.tone === "error"
        ? "failed"
        : entry.toolLifecycleStatus === "completed"
          ? "completed"
          : "unfinished",
  };
}

function summaryActionPriority(action: ToolGroupAction | OniMcpToolSummaryAction): number {
  switch (action) {
    case "command":
    case "edit":
    case "delegate":
    case "task-cancel":
    case "thread-create":
    case "thread-send":
    case "output-submit":
    case "thread-interrupt":
    case "workflow-stop":
    case "background-wait":
    case "schedule-create":
    case "schedule-update":
    case "schedule-delete":
    case "schedule-run":
    case "thread-configure":
    case "thread-fork":
    case "thread-merge":
    case "thread-organize":
    case "thread-update":
    case "queue-edit":
    case "queue-cancel":
    case "queue-reorder":
    case "queue-steer":
    case "question-respond":
    case "worktree-handoff":
    case "project-create":
    case "project-update":
    case "project-delete":
    case "project-clone":
    case "environment-update":
    case "theme-set":
    case "mcp-server-update":
    case "mcp-server-remove":
    case "plugin-install":
    case "plugin-update":
    case "plugin-uninstall":
    case "skill-install":
    case "skill-update":
    case "skill-delete":
    case "skill-import":
    case "skill-switch":
    case "mcp-repository-trust":
    case "mcp-repository-untrust":
    case "memory-save":
    case "memory-update":
    case "memory-delete":
    case "instructions-propose":
    case "attachment-prepare":
    case "attachment-discard":
    case "attachment-send":
      return 0;
    case "other":
    case "update":
      return 2;
    default:
      return 1;
  }
}

// Approvals and completion notices report on other steps, so counting them inflates the total.
function summarizedSteps(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ReadonlyArray<WorkLogPresentationEntry> {
  const steps = entries.filter(
    (entry) => entry.itemType !== "approval_request" && entry.itemType !== "notification",
  );
  return steps.length > 0 ? steps : entries;
}

export function summarizeToolGroup(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
  resolve: M = mSource,
  locale?: string,
): {
  summary: string;
  hasFailure: boolean;
} {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) {
    return {
      summary:
        entries.length === 1
          ? resolve(msg({ context: "noun, a reasoning step" })`Thought`)
          : resolve(msg`Thought (×${{ count: entries.length }})`),
      hasFailure: false,
    };
  }
  entries = summarizedSteps(toolEntries);
  const groups = new Map<
    ToolGroupAction | OniMcpToolSummaryAction,
    {
      action: ToolGroupAction;
      oniAction: OniMcpToolSummaryAction | null;
      entries: WorkLogPresentationEntry[];
    }
  >();
  const sources = new Map<string, ToolActivitySource>();
  for (const entry of entries) {
    const rawOniAction = resolveOniMcpSummaryAction(
      workEntryToolName(entry),
      oniToolSummaryCall(entry).input,
    );
    const oniAction =
      rawOniAction === "run-code"
        ? (resolveCodeModeDelegateSummaryAction(entry.structuredPayload) ?? rawOniAction)
        : rawOniAction;
    if (entry.toolSource && oniAction === null) {
      sources.set(entry.toolSource.key, entry.toolSource);
      continue;
    }
    const action = toolGroupAction(entry);
    const key = oniAction ?? action;
    const group = groups.get(key);
    if (group) group.entries.push(entry);
    else groups.set(key, { action, oniAction, entries: [entry] });
  }
  const summaries = [...groups].map(([action, group], index) => {
    const singleRunCodePresentation =
      group.oniAction === "run-code" && group.entries.length === 1
        ? resolveCodeModeWorkPresentation(
            group.entries[0]!.structuredPayload,
            workEntryToolInput(group.entries[0]!),
            workEntryDisplayIndicatesToolFailure(group.entries[0]!)
              ? "failed"
              : (group.entries[0]!.toolLifecycleStatus ?? "completed"),
            resolve,
          )
        : null;
    return {
      index,
      count: group.entries.length,
      priority: summaryActionPriority(action),
      ...(singleRunCodePresentation !== null
        ? {
            label: singleRunCodePresentation.displayName,
            failedCount: workEntryDisplayIndicatesToolFailure(group.entries[0]!) ? 1 : 0,
          }
        : group.oniAction
          ? summarizeOniToolCalls(group.oniAction, group.entries.map(oniToolSummaryCall), resolve)
          : {
              label: toolGroupActionLabel(
                group.action,
                toolGroupActionCount(group.action, group.entries),
                resolve,
              ),
              failedCount: group.entries.filter(workEntryDisplayIndicatesToolFailure).length,
            }),
    };
  });
  const selected = [...summaries]
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, 2)
    .sort((a, b) => a.index - b.index);
  const labels = selected.map(({ label }) => label);
  if (sources.size > 0) {
    const sourceValues = [...sources.values()];
    const sourceNames = [...new Set(sourceValues.map((source) => source.name))];
    const names = joinClauses(sourceNames, resolve, locale);
    const allIntegrations = sourceValues.every((source) => source.kind === "integration");
    labels.unshift(
      allIntegrations
        ? resolve(
            msg`${plural(
              { count: sourceNames.length },
              {
                "=1": part`Used ${{ names }} integration`,
                other: part`Used ${{ names }} integrations`,
              },
            )}`,
          )
        : resolve(msg`Used ${{ names }}`),
    );
  }
  const sourcedCount = entries.filter(
    (entry) =>
      entry.toolSource !== undefined &&
      resolveOniMcpToolDefinition(workEntryToolName(entry)) === null,
  ).length;
  const remainingCount =
    entries.length - sourcedCount - selected.reduce((count, group) => count + group.count, 0);
  if (remainingCount > 0) {
    labels.push(
      resolve(
        msg`${plural(
          { count: remainingCount },
          {
            one: part`Performed ${{ count: remainingCount }} other action`,
            other: part`Performed ${{ count: remainingCount }} other actions`,
          },
        )}`,
      ),
    );
  }
  // German capitalizes nouns mid-sentence, so only the non-noun starts in the German
  // catalog's summary labels are lowercased; keep this list in step with that catalog.
  const isGerman = /^de(?:-|$)/i.test(locale ?? "");
  const lowercaseGermanLead =
    /^(?:An|Auf|Ausstehende|Beobachtet|Deine|Eingereihte|Geplante|Hat|Keine|Nach|Offene|Synchronisierte|Verknüpfte?|Versuchte?|Set up)\b/u;
  const sentenceLabels = labels.map((label, index) =>
    index === 0 || (isGerman && !lowercaseGermanLead.test(label))
      ? label
      : label.charAt(0).toLowerCase() + label.slice(1),
  );
  const summary = joinClauses(sentenceLabels, resolve, locale);
  // Approvals and integration calls stay out of the labels but still fail the group.
  const hasFailure =
    summaries.some((group) => group.failedCount > 0) ||
    toolEntries.some(workEntryDisplayIndicatesToolFailure);
  return { summary, hasFailure };
}

export function toolGroupSummaryKind(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): ToolGroupSummaryKind {
  const toolEntries = entries.filter((entry) => entry.itemType !== "reasoning");
  if (entries.length > 0 && toolEntries.length === 0) return "reasoning";
  entries = summarizedSteps(toolEntries);
  if (
    entries.length > 0 &&
    entries.every((entry) => resolveWorkEntryToolPresentation(entry)?.icon === "pull-request")
  )
    return "pull-request";
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size !== 1) return "mixed";
  const action = actions.values().next().value!;
  if (action !== "other") return action;
  const fallbackKinds = new Set(
    entries.map((entry): ToolGroupSummaryKind => {
      if (entry.itemType === "dynamic_tool") return "dynamic-tool";
      if (entry.itemType === "subagent") return "agent-tool";
      if (entry.tone === "thinking") return "agent-tool";
      if (entry.tone === "tool") return "tone-tool";
      return "other";
    }),
  );
  return fallbackKinds.size === 1 ? fallbackKinds.values().next().value! : "mixed";
}

// A footnote definition with its indented continuation, or a CommonMark link reference definition
// (one destination and an optional title, either may start a new line); "[Note]: some prose" is neither.
const REFERENCE_DEFINITION =
  /^[ \t]{0,3}\[(?:(\^[^\]\s]+)\]:.*(?:\r?\n(?: {4}|\t).*)*|([^\]\r\n]+)\]:[ \t]*(?:\r?\n[ \t]*)?(?:<[^>\r\n]*>|[^\s<>]+)(?:(?:[ \t]+|[ \t]*\r?\n[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^)\\\r\n])*\)))?[ \t]*$)/gm;

function collectReferenceLabels(markdown: string): ReadonlySet<string> | null {
  if (!markdown.includes("]:")) return null;
  const labels = new Set(
    Array.from(markdown.matchAll(REFERENCE_DEFINITION), (match) =>
      (match[1] ?? match[2]!).toLowerCase(),
    ),
  );
  return labels.size === 0 ? null : labels;
}

/** Drops definitions and the references they resolve; an undefined `[^a-z]` is literal text. */
function withoutReferencesWithLabels(labels: ReadonlySet<string> | null, text: string): string {
  if (labels === null) return text;
  return text
    .replace(REFERENCE_DEFINITION, "")
    .replace(/\[(\^[^\]\s]+)\]/g, (reference, label: string) =>
      labels.has(label.toLowerCase()) ? "" : reference,
    )
    .replace(/(!?)\[([^[\]]*)\]\[([^[\]]*)\]/g, (reference, _image, text: string, label: string) =>
      labels.has((label === "" ? text : label).toLowerCase()) ? text : reference,
    );
}

const isBlank = (char: string) => char === "" || /\s/.test(char);
const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
const isPathSeparator = (char: string) => char === "/" || char === "\\";

// Removes the `**` pairs Markdown reads as bold and keeps code spans, exponents (`2**3`) and
// globstars (`src/**`). A pair whose ends could both be literal is bold around one word, or around
// a path with no other asterisk in it (`**/my dir/**`), unless its paragraph has another globstar:
// `**/*.ts, **/foo/** and dist/**` is three globs.
function stripBoldMarkers(text: string): string {
  if (!text.includes("**")) return text;
  const codeSpans = [...text.matchAll(/(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)/g)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  const removed = new Set<number>();
  let pathPairs: number[] = [];
  let pathRuns: number[] = [];
  let openers: Array<{
    index: number;
    end: number;
    certain: boolean;
    path: boolean;
    unclosed: boolean;
  }> = [];
  let scanned = 0;
  // A thought is read while it streams, so bold that has not closed yet is still bold.
  const endParagraph = () => {
    for (const opener of openers) if (opener.unclosed) removed.add(opener.index);
    if (pathRuns.every((index) => removed.has(index) || pathPairs.includes(index))) {
      for (const index of pathPairs) removed.add(index);
    }
    openers = [];
    pathPairs = [];
    pathRuns = [];
  };
  for (const match of text.matchAll(/(?<!\*)\*{2,3}(?!\*)/g)) {
    const index = match.index;
    const end = index + match[0].length;
    if (codeSpans.some(([start, stop]) => index > start && index < stop)) continue;
    if (/\n[ \t]*\n/.test(text.slice(scanned, index))) endParagraph();
    scanned = end;
    const prev = text[index - 1] ?? "";
    const next = text[end] ?? "";
    if (isPathSeparator(prev) || isPathSeparator(next)) pathRuns.push(index);
    // A backslash escapes the asterisk after it.
    if (prev === "\\" || (prev === "/" && isPathSeparator(next))) continue;
    const leftFlanking =
      !isBlank(next) && (!isPunctuation(next) || isBlank(prev) || isPunctuation(prev));
    const rightFlanking =
      !isBlank(prev) && (!isPunctuation(prev) || isBlank(next) || isPunctuation(next));
    const opener = openers.at(-1);
    if (opener && rightFlanking) {
      const inner = text.slice(opener.end, index);
      const certain = opener.certain || (!leftFlanking && prev !== "/");
      const aroundPath = opener.path && prev === "/" && !inner.includes("*");
      if (certain || !/\s/.test(inner) || aroundPath) {
        if (!certain && aroundPath) pathPairs.push(opener.index, index);
        else removed.add(opener.index).add(index);
        openers.pop();
        continue;
      }
    }
    if (!leftFlanking) continue;
    openers.push({
      index,
      end,
      // After a closing bracket it is an exponent: `(a+b)**2`.
      certain: !rightFlanking && !isPathSeparator(next) && !/[)\]}]/.test(prev),
      path: !rightFlanking && isPathSeparator(next),
      unclosed: isBlank(prev) && /[\p{L}\p{N}`]/u.test(next),
    });
  }
  endParagraph();
  let stripped = "";
  let from = 0;
  for (const index of [...removed].sort((a, b) => a - b)) {
    stripped += text.slice(from, index);
    from = index + 2;
  }
  return stripped + text.slice(from);
}

function findMatchingParens(text: string): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      stack.push(i);
    } else if (ch === ")" && stack.length > 0) {
      matches.set(stack.pop()!, i);
    }
  }
  return matches;
}

function stripInlineMarkdownLinks(text: string): string {
  if (!text.includes("](")) return text;
  const matchingParens = findMatchingParens(text);
  if (matchingParens.size === 0) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const bang = text[i] === "!" && text[i + 1] === "[";
    if (bang || text[i] === "[") {
      const labelStart = bang ? i + 2 : i + 1;
      const closeBracket = text.indexOf("]", labelStart);
      const parenPos = closeBracket + 1;
      if (closeBracket !== -1 && text[parenPos] === "(") {
        const closeParen = matchingParens.get(parenPos);
        if (closeParen !== undefined) {
          out += text.slice(labelStart, closeBracket);
          i = closeParen + 1;
          continue;
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function normalizeThoughtFragment(
  referenceLabels: ReadonlySet<string> | null,
  fragment: string,
): string {
  return stripBoldMarkers(
    stripInlineMarkdownLinks(withoutReferencesWithLabels(referenceLabels, fragment)).replace(
      /^[ \t]*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/gm,
      "",
    ),
  )
    .replace(/`+|~~/g, "")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])/g, "$1$2")
    .replace(/(^|\W)_(?![\s_])((?:[^_\n]|(?<=\w)_(?=\w))+)(?<![\s_])_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeThoughtText(fullMarkdown: string, fragment: string): string {
  return normalizeThoughtFragment(collectReferenceLabels(fullMarkdown), fragment);
}

// CJK sentences end in full-width marks with no space after them.
const THOUGHT_SENTENCE_END = /[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?/g;
const THOUGHT_NON_SENTENCE_ABBREV =
  /(?:^|[\s([{"'“‘])(?:e\.g|i\.e|vs|etc|cf|fig|approx|st|dr|mr|ms|mrs|inc|ltd|dept|est|min|max)$/i;
const THOUGHT_LEADING_ORDINAL = /^\s*\d{1,3}$/;
const THOUGHT_NUMBER_ABBREV = /(?:^|[\s([{"'“‘])no$/i;
const THOUGHT_ORDINAL_ONLY = /^[\d.)(\s-]+$/;

function nextThoughtSentenceEnd(text: string): number {
  THOUGHT_SENTENCE_END.lastIndex = 0;
  for (
    let match = THOUGHT_SENTENCE_END.exec(text);
    match !== null;
    match = THOUGHT_SENTENCE_END.exec(text)
  ) {
    const end = match.index + match[0].length;
    if (match[0][0] === ".") {
      const beforeDot = text.slice(0, match.index);
      if (
        THOUGHT_NON_SENTENCE_ABBREV.test(beforeDot) ||
        THOUGHT_LEADING_ORDINAL.test(beforeDot) ||
        (THOUGHT_NUMBER_ABBREV.test(beforeDot) && /^\s+\d/.test(text.slice(end)))
      ) {
        continue;
      }
    }
    return end;
  }
  return -1;
}

function firstThoughtSentence(text: string): string {
  const end = nextThoughtSentenceEnd(text);
  return end === -1 ? text : text.slice(0, end);
}

export function liveThoughtLine(markdown: string): string {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const heading = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/.exec(withoutFences)?.[1];
  const text = normalizeThoughtText(markdown, heading ?? withoutFences);
  if (heading !== undefined) return text;
  return firstThoughtSentence(text);
}

interface FenceState {
  char: "`" | "~" | null;
  len: number;
}

function advanceFenceState(state: FenceState, line: string): boolean {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
  if (state.char === null) {
    if (!match) return false;
    const marker = match[1]!;
    const markerChar = marker[0] as "`" | "~";
    const rest = line.slice(match[0].length);
    // CommonMark §4.5: backtick fence info strings cannot contain backticks (so ```foo``` is inline code).
    if (markerChar === "`" && rest.includes("`")) return false;
    // Ignore single-line strikethrough like ~~~deleted~~~.
    if (markerChar === "~" && rest.includes("~".repeat(marker.length))) return false;
    state.char = markerChar;
    state.len = marker.length;
    return true;
  }
  if (
    match &&
    match[1]![0] === state.char &&
    match[1]!.length >= state.len &&
    /^[ \t]*$/.test(line.slice(match[0].length))
  ) {
    state.char = null;
    state.len = 0;
  }
  return true;
}

/** Strips fenced code blocks (including an unclosed trailing fence while streaming). */
function stripFencedCodeBlocks(markdown: string, initialFence?: FenceState): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  const state: FenceState = initialFence
    ? { char: initialFence.char, len: initialFence.len }
    : { char: null, len: 0 };
  for (const line of lines) {
    if (!advanceFenceState(state, line)) {
      out.push(line);
    }
  }
  return out.join("\n");
}

function parseStandaloneBoldHeading(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 5 || !trimmed.startsWith("**") || !trimmed.endsWith("**")) return null;
  const inner = trimmed.slice(2, -2);
  return inner.includes("**") ? null : inner;
}

function parseAtxHeading(line: string): string | null {
  let i = 0;
  while (i < line.length && i < 3 && (line[i] === " " || line[i] === "\t")) i += 1;
  const hashStart = i;
  while (i < line.length && i - hashStart < 6 && line[i] === "#") i += 1;
  if (i === hashStart) return null;
  if (i >= line.length || (line[i] !== " " && line[i] !== "\t")) return null;
  let rest = line.slice(i).trim();
  if (!rest) return null;
  let end = rest.length;
  while (end > 0 && rest[end - 1] === "#") end -= 1;
  if (end === 0) return null;
  if (end < rest.length && (rest[end - 1] === " " || rest[end - 1] === "\t")) {
    rest = rest.slice(0, end).trimEnd();
  }
  return rest || null;
}

function isThematicBreakLine(trimmed: string): boolean {
  if (trimmed.length < 3) return false;
  const marker = trimmed[0];
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;
  let count = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === marker) count += 1;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return count >= 3;
}

function isReferenceDefLine(trimmed: string): boolean {
  if (!trimmed.startsWith("[")) return false;
  const closeIdx = trimmed.indexOf("]:");
  if (closeIdx <= 1) return false;
  const label = trimmed.slice(1, closeIdx);
  if (label.includes("[") || label.includes("]")) return false;
  return trimmed.slice(closeIdx + 2).trim().length > 0;
}

function isListItemLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("- ") ||
    trimmed.startsWith("* ") ||
    trimmed.startsWith("+ ") ||
    /^\d{1,3}[.)][ \t]+/.test(trimmed)
  );
}

function splitThoughtSentences(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const end = nextThoughtSentenceEnd(rest);
    if (end === -1) {
      const trimmed = rest.trim();
      if (trimmed) parts.push(trimmed);
      break;
    }
    const sentence = rest.slice(0, end).trim();
    if (sentence) parts.push(sentence);
    rest = rest.slice(end).trimStart();
  }
  return parts;
}

function extractRawThoughtBeats(withoutFences: string): string[] {
  const beats: string[] = [];
  let proseBuffer: string[] = [];

  const pushBeat = (beat: string) => {
    const trimmed = beat.trim();
    if (trimmed && beats.at(-1) !== trimmed) beats.push(trimmed);
  };

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    const joined = proseBuffer.join(" ");
    proseBuffer = [];
    for (const sentence of splitThoughtSentences(joined)) {
      pushBeat(sentence);
    }
  };

  for (const line of withoutFences.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushProse();
      continue;
    }
    if (isReferenceDefLine(trimmed) || isThematicBreakLine(trimmed)) {
      flushProse();
      continue;
    }
    const bold = parseStandaloneBoldHeading(line);
    if (bold) {
      flushProse();
      pushBeat(bold);
      continue;
    }
    const atx = parseAtxHeading(line);
    if (atx) {
      flushProse();
      pushBeat(atx);
      continue;
    }
    if (isListItemLine(trimmed)) {
      flushProse();
    }
    proseBuffer.push(trimmed);
  }
  flushProse();
  return beats;
}

export interface LiveThoughtSteps {
  readonly steps: ReadonlyArray<string>;
  readonly hiddenCount: number;
  /** Strictly monotonic zero-based index of `steps[0]` in the extracted thought sequence. */
  readonly startIndex: number;
}

/**
 * Extracts the most recent reasoning progress beats from a live streaming thought trace
 * as a single monotonic document-order sequence so long-thinking models visibly advance
 * without mode switches, key collisions, or shrinking counters.
 */
export function liveThoughtSteps(markdown: string, maxSteps = 3): LiveThoughtSteps {
  const limit = Math.max(1, maxSteps);
  const withoutFences = stripFencedCodeBlocks(markdown);
  if (!withoutFences.trim()) return { steps: [], hiddenCount: 0, startIndex: 0 };

  const rawBeats = extractRawThoughtBeats(withoutFences);
  if (rawBeats.length === 0) return { steps: [], hiddenCount: 0, startIndex: 0 };

  const referenceLabels = collectReferenceLabels(markdown);
  const collected: Array<{ readonly index: number; readonly text: string }> = [];
  for (let i = rawBeats.length - 1; i >= 0 && collected.length < limit; i -= 1) {
    const cleaned = normalizeThoughtFragment(referenceLabels, rawBeats[i]!);
    if (!cleaned || THOUGHT_ORDINAL_ONLY.test(cleaned)) continue;
    if (collected.length > 0 && collected[collected.length - 1]!.text === cleaned) continue;
    collected.push({ index: i, text: cleaned });
  }

  if (collected.length === 0) return { steps: [], hiddenCount: 0, startIndex: 0 };

  collected.reverse();
  const startIndex = collected[0]!.index;
  return {
    steps: collected.map((item) => item.text),
    hiddenCount: startIndex,
    startIndex,
  };
}
