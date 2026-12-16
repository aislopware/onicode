import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { WorkLogDetails, WorkLogRow } from "./WorkLog";
import {
  getQuestionAnswerHistory,
  getQuestionTextPreview,
  userInputRequestQuestions,
} from "@onicode/client-runtime/work-log/user-input";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type EnvironmentId,
  type ThreadId,
} from "@onicode/contracts";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { useSyncLayout } from "@legendapp/list/react";
import { Link } from "@tanstack/react-router";
import { notificationChildThreadId } from "@onicode/client-runtime/state/thread-execution";
import { resolveTaskStepDisplayState } from "@onicode/client-runtime/state/task-list";
import {
  resolveViewedImageAsset,
  threadReadSentence,
  threadReadStatus,
  toolGroupAction,
  workEntryViewedImagePath,
} from "@onicode/client-runtime/work-log/presentation";
import {
  threadReadTarget,
  turnItemDetailRevision,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
} from "@onicode/client-runtime/work-log/item-detail";
import { activeCodeExecOfTurnItem } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import { claudeSkillInvocation, commandNotificationLabel } from "@onicode/shared/toolActivity";
import { T, useGT, useMessages, Var, plural, part as gtPart } from "gt-react";
import {
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
} from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { workGroupImageGallery } from "./markdownImageGallery";
import { memorySavedOfToolOutput } from "@onicode/shared/toolOutput";
import { CodeExecStopAction } from "./CodeExecStopAction";
import { MemorySavedAction } from "./MemorySavedAction";
import { McpSignInAction } from "./McpSignInAction";
import { resolveWorkEntryToolPresentation } from "@onicode/client-runtime/work-log/presentation";
import { useMcpServerIcon } from "./McpServerIconsContext";
import { McpSignInCard } from "./McpSignInCard";
import * as DateTime from "effect/DateTime";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  XIcon,
  RotateCcwIcon,
} from "~/icons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { showAnchoredCopyErrorToast } from "../ui/anchoredCopyToast";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  computeReasoningDurationMs,
  formatThoughtDurationLabel,
} from "./TimelineWorkGroupRows.logic";
import type { SideThreadOpenIntent } from "@onicode/client-runtime/side-thread";
import { Button, InlineButton } from "../ui/button";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useAssetUrls } from "../../assets/assetUrls";
import { useThreadShellTitle, useTurnItemOutput } from "../../state/entities";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { environmentPresentations } from "../../state/presentation";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuerySelector } from "../../state/query";
import { useTurnItemDetail } from "../../state/queries";
import { workEntryDisplayLabel, workEntryReadOutput } from "./MessagesTimeline.logic";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import type { MessageResolver } from "~/i18n/messages";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { FetchedToolOutput, TurnItemDetailStatus, V2ItemInspector } from "./V2ItemInspector";
import { SubagentNotificationLink } from "./V2LifecycleRow";
import {
  TimelineRowCtx,
  TimelineRowActivityCtx,
  WorkGroupViewCtx,
  type TimelineRow,
  type TimelineWorkEntry,
} from "./timelineRowContext";
import { MESSAGE_HEADING_LEVEL, TimelineRowTimestamp } from "./TimelineRowParts";
import {
  failedToolIconClassName,
  toolIconAcceptsTint,
  ToolActivityIconView,
} from "./TimelineToolActivityIcon";
import {
  workToneIcon,
  workEntryRawCommand,
  buildToolCallExpandedBody,
  workEntryIconName,
  sliceThoughtPreviewSource,
  thoughtPreviewMarkdown,
  withLiveToolItem,
} from "./TimelineWorkEntryRow.logic";
import { inspectorRepeatsLabel } from "./V2ItemInspector.logic";

const NO_TARGET_ENVIRONMENT = Atom.make(null);
const readThreadTitles = (result: AsyncResult.AsyncResult<Record<ThreadId, string>, unknown>) =>
  AsyncResult.getOrElse(result, () => null);

export function useThreadReadTarget(
  entry: TimelineWorkEntry,
  sourceEnvironmentId: EnvironmentId,
  canNavigate: boolean,
) {
  const target = threadReadTarget(entry.structuredPayload, sourceEnvironmentId);
  const ref = target?.ref ?? null;
  const remote = ref !== null && ref.environmentId !== sourceEnvironmentId;
  const connectionPhase = useAtomValue(
    canNavigate && remote
      ? environmentPresentations.presentationAtom(ref.environmentId)
      : NO_TARGET_ENVIRONMENT,
    (environment) => environment?.connection.phase ?? null,
  );
  const connected = connectionPhase === "connected";
  const shellTitle = useThreadShellTitle(canNavigate ? ref : null);
  const titles = useEnvironmentQuerySelector(
    canNavigate && ref && shellTitle === null && (!remote || connected)
      ? orchestrationEnvironment.threadTitles({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        })
      : null,
    readThreadTitles,
  );
  if (target === null) return null;
  const { environmentId, threadId } = target.ref;
  const lookedUpTitle = titles?.[threadId];
  const title =
    shellTitle?.trim() ||
    (typeof lookedUpTitle === "string" ? lookedUpTitle.trim() : "") ||
    target.title;
  if (!title) return null;
  return {
    environmentId,
    threadId,
    sourceEnvironmentId,
    title,
    useLinkedRoute: remote && connectionPhase === null,
    checkLinkedRoute: remote && !connected,
  };
}

export function threadReadLabel(
  label: string,
  entry: TimelineWorkEntry,
  target: ReturnType<typeof useThreadReadTarget>,
  resolve: MessageResolver,
) {
  const status = target && threadReadStatus(label, entry, resolve);
  if (!target || !status) return null;
  return { ...target, status, text: threadReadSentence(status, target.title, resolve) };
}

export function ThreadReadLabel({
  label,
  linked,
}: {
  label: NonNullable<ReturnType<typeof threadReadLabel>>;
  linked: boolean;
}) {
  const links = useLinkedEnvironments(
    linked && label.checkLinkedRoute ? label.sourceEnvironmentId : null,
    linked && label.checkLinkedRoute ? label.environmentId : undefined,
  );
  const dir = textDirection(label.title);
  const linkProps = {
    className:
      "min-w-0 truncate rounded-sm text-foreground underline-offset-2 outline-none hover:underline focus-visible:outline-ring-inset",
    onClick: stopRowToggle,
    onKeyDown: stopRowToggle,
    dir,
    children: label.title,
  };
  const title = !linked ? (
    // Not `truncate`: the live row's `background-clip: text` shine paints a right-to-left
    // scroll container's text at the wrong offset, so this clips without scrolling.
    <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap" dir={dir}>
      {label.title}
    </span>
  ) : label.useLinkedRoute || links.has(label.environmentId) ? (
    <Link
      {...linkProps}
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={{
        viaEnvironmentId: label.sourceEnvironmentId,
        linkedEnvironmentId: label.environmentId,
        linkedThreadId: label.threadId,
      }}
    />
  ) : (
    <Link
      {...linkProps}
      to="/$environmentId/$threadId"
      params={{ environmentId: label.environmentId, threadId: label.threadId }}
    />
  );
  return (
    <span className="flex min-w-0">
      {label.status === "completed" ? (
        <T>
          <span className="shrink-0">Read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "failed" ? (
        <T>
          <span className="shrink-0">Failed to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "declined" ? (
        <T>
          <span className="shrink-0">Declined to read thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : label.status === "stopped" ? (
        <T>
          <span className="shrink-0">Stopped reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      ) : (
        <T>
          <span className="shrink-0">Reading thread “</span>
          <Var>{title}</Var>
          <span className="shrink-0">”</span>
        </T>
      )}
    </span>
  );
}

const toolCallExpandedBodyClassName =
  "max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-secondary-label text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

interface ResolvedTextStore {
  readonly get: (id: string) => string | undefined;
  readonly set: (id: string, text: string | undefined) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createResolvedTextStore(): ResolvedTextStore {
  const map = new Map<string, string>();
  const listeners = new Set<() => void>();
  return {
    get: (id) => map.get(id),
    set: (id, text) => {
      const prev = map.get(id);
      if (text === undefined) {
        if (!map.has(id)) return;
        map.delete(id);
      } else {
        if (prev === text) return;
        map.set(id, text);
      }
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function ReasoningTraceEntry({
  entry,
  isStreaming,
  resolvedStore,
}: {
  readonly entry: TimelineWorkEntry;
  readonly isStreaming: boolean;
  readonly resolvedStore: ResolvedTextStore;
}) {
  const ctx = use(TimelineRowCtx);
  const projected = entry.projectedItem;
  const fetches =
    projected !== undefined &&
    projected.item.type === "reasoning" &&
    turnItemNeedsDetailFetch(projected.item);
  const detail = useTurnItemDetail(
    fetches && projected !== undefined
      ? {
          environmentId: ctx.activeThreadEnvironmentId,
          threadId: projected.sourceThreadId,
          itemId: projected.sourceItemId,
          revision: turnItemDetailRevision(projected.item),
        }
      : null,
    ctx.turnItemSource?.detail,
  );
  const fetchedItem = detail.data?.item;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const text = fetchedReasoning !== null ? fetchedReasoning.text : (entry.detail ?? "");
  const pending = fetches && fetchedReasoning === null && detail.isPending;
  const unavailable = fetches && fetchedReasoning === null && detail.data?.item === null;
  const error = fetches && fetchedReasoning === null && !unavailable ? detail.error : null;
  // Store empty string when fetched reasoning resolves empty so sibling entries can still copy;
  // store undefined while pending, errored, or unavailable so copy stays hidden until ready.
  const resolvedText =
    fetchedReasoning !== null ? fetchedReasoning.text : fetches ? undefined : (entry.detail ?? "");

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- registers resolved reasoning text (including fetched textOmitted items) for parent copy button
  useEffect(() => {
    resolvedStore.set(entry.id, resolvedText);
    return () => {
      resolvedStore.set(entry.id, undefined);
    };
  }, [entry.id, resolvedStore, resolvedText]);

  return (
    <>
      {text ? (
        <ChatMarkdown
          className="reasoning-markdown text-ui text-secondary-label"
          text={text}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          isStreaming={isStreaming}
          streamingId={entry.id}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onImageExpand={ctx.onImageExpand}
          lineBreaks
        />
      ) : null}
      {pending || error || unavailable ? (
        <TurnItemDetailStatus pending={pending} error={error} unavailable={unavailable} />
      ) : null}
    </>
  );
}

const THOUGHT_CLIPBOARD_TARGET = namedClipboardTarget("thought");
const MAX_REVEALED_TRACE_CACHE = 64;
const revealedReasoningTraces = new Set<string>();

function markReasoningTraceRevealed(key: string): boolean {
  if (!key) return false;
  if (revealedReasoningTraces.has(key)) return true;
  if (revealedReasoningTraces.size >= MAX_REVEALED_TRACE_CACHE) {
    const oldest = revealedReasoningTraces.values().next().value;
    if (oldest !== undefined) revealedReasoningTraces.delete(oldest);
  }
  revealedReasoningTraces.add(key);
  return false;
}

function computeCopyableReasoningText(
  entries: ReadonlyArray<TimelineWorkEntry>,
  resolvedStore: ResolvedTextStore,
): string | null {
  const resolvedParts: string[] = [];
  for (const entry of entries) {
    const needsFetch =
      entry.projectedItem !== undefined &&
      entry.projectedItem.item.type === "reasoning" &&
      turnItemNeedsDetailFetch(entry.projectedItem.item);
    const resolved = resolvedStore.get(entry.id);
    if (needsFetch && resolved === undefined) {
      return null;
    }
    const rawText = resolved ?? (needsFetch ? "" : (entry.detail ?? ""));
    if (rawText.trim().length > 0) resolvedParts.push(rawText);
  }
  const joined = resolvedParts.join("\n\n");
  return joined.length > 0 ? joined : null;
}

function ReasoningTraceCopyButton({
  entries,
  resolvedStore,
}: {
  readonly entries: ReadonlyArray<TimelineWorkEntry>;
  readonly resolvedStore: ResolvedTextStore;
}) {
  const gt = useGT();
  const m = useMessages();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const copyableText = useSyncExternalStore(resolvedStore.subscribe, () =>
    computeCopyableReasoningText(entries, resolvedStore),
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: THOUGHT_CLIPBOARD_TARGET,
    onError: (error: Error) => showAnchoredCopyErrorToast(buttonRef, error, m),
  });

  if (!copyableText) return null;

  return (
    <div className="pointer-events-none absolute top-0.5 end-1 z-10 rounded-md bg-background/85 opacity-0 backdrop-blur-xs transition-opacity duration-150 group-hover/reasoning-trace:pointer-events-auto group-hover/reasoning-trace:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
      <SharedTooltipTrigger
        render={
          <Button
            ref={buttonRef}
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={isCopied ? gt`Copied thought` : gt`Copy thought`}
            onClick={(event) => {
              event.stopPropagation();
              copyToClipboard(copyableText, undefined);
            }}
          />
        }
        label={isCopied ? gt`Copied` : gt`Copy thought`}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </SharedTooltipTrigger>
    </div>
  );
}

export function ReasoningTraceContent({ entries }: { entries: ReadonlyArray<TimelineWorkEntry> }) {
  const traceRef = useRef<HTMLDivElement>(null);
  const [resolvedStore] = useState(createResolvedTextStore);
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const isStreaming = (entry: TimelineWorkEntry) =>
    isWorking && entry.runId === latestRunId && entry.toolLifecycleStatus === "inProgress";
  const anyStreaming = entries.some(isStreaming);
  const traceKey = entries[0]?.id ?? "";

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- compositor-only reveal on first mount without replaying on virtualized remounts or animating layout height
  useLayoutEffect(() => {
    const alreadyRevealed = markReasoningTraceRevealed(traceKey);
    if (alreadyRevealed) return;
    const el = traceRef.current;
    if (!el || typeof HTMLElement === "undefined" || typeof el.animate !== "function") return;
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    const keyframes: Keyframe[] = anyStreaming
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { opacity: 0, transform: "translateY(-4px)" },
          { opacity: 1, transform: "translateY(0)" },
        ];
    const anim = el.animate(keyframes, {
      duration: 180,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    return () => {
      anim.cancel();
    };
  }, [anyStreaming, traceKey]);

  return (
    <div
      ref={traceRef}
      data-reasoning-trace=""
      className="group/reasoning-trace relative ms-3 mt-1 mb-1.5 border-s border-border/75 ps-3.5"
    >
      <ReasoningTraceCopyButton entries={entries} resolvedStore={resolvedStore} />
      <WorkLogDetails followLive={anyStreaming} kind="reasoning">
        {entries.map((entry) => (
          <ReasoningTraceEntry
            key={entry.id}
            entry={entry}
            isStreaming={isStreaming(entry)}
            resolvedStore={resolvedStore}
          />
        ))}
      </WorkLogDetails>
    </div>
  );
}

const NOTICE_COLLAPSED_LINES = "line-clamp-3";

/** Whether a clamped or truncated element hides text, measured while collapsed. */
function useCutOffText(measure: boolean, text: string, stopOnceCutOff = false) {
  const [cutOff, setCutOff] = useState(false);
  // A new ref per `measure`, `text`, and `stopOnceCutOff` re-observes on collapse and when a
  // truncated label's text changes without resizing its box.
  const observe = (element: HTMLElement | null) => {
    if (!element || !measure || !text || (stopOnceCutOff && cutOff)) return;
    const check = () =>
      setCutOff(
        element.scrollHeight > element.clientHeight + 1 ||
          element.scrollWidth > element.clientWidth + 1,
      );
    check();
    return observeResize(element, check);
  };
  return [cutOff, observe, setCutOff] as const;
}

type WorkEntryRowProps = {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  displayLabel?: string | undefined;
  groupAnchorKey?: string;
};

export const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: WorkEntryRowProps) {
  const item = props.workEntry.projectedItem?.item;
  const childThreadId =
    item?.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  if (item?.type !== "notification" || childThreadId === undefined) {
    return <WorkEntryLogRow {...props} />;
  }
  const ctx = use(TimelineRowCtx);
  return (
    <SubagentNotificationLink
      parentRef={scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId)}
      childThreadId={childThreadId}
      taskIds={item.source.kind === "delegated_task" ? item.source.taskIds : undefined}
      outcome={item.outcome}
      createdAt={props.workEntry.createdAt}
      timestampFormat={ctx.timestampFormat}
      onOpenThread={ctx.onOpenThread}
      fallback={<WorkEntryLogRow {...props} />}
    />
  );
});

export function ViewedImagesTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "viewed-images" }>;
}) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef) return null;
  return (
    <div className="flex flex-wrap items-start gap-2 px-0.5" data-image-gallery>
      {row.images.map(({ path, pending }) => {
        const image = resolveViewedImageAsset(path, {
          threadId: threadRef.threadId,
          workspaceRoot,
        });
        return image ? (
          <ChatMarkdownAssetImage
            key={path}
            environmentId={threadRef.environmentId}
            resource={image.resource}
            pending={pending}
            alt={image.alt}
            srcFragment={image.srcFragment}
            workspaceRoot={workspaceRoot}
            maxHeightRem={10}
            onImageExpand={onImageExpand}
          />
        ) : null;
      })}
    </div>
  );
}

function WorkEntryLogRow(props: WorkEntryRowProps) {
  const { workEntry: rawWorkEntry, workspaceRoot, displayLabel, groupAnchorKey } = props;
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const { threadRef, onImageExpand, timestampFormat } = ctx;
  const { retryableWorkspacePreparationRunIds, onRetryWorkspacePreparation } = ctx;
  const rawItem = rawWorkEntry.projectedItem?.item;
  const isStreamingTool =
    rawItem !== undefined &&
    rawItem.status === "running" &&
    (rawItem.type === "command_execution" || rawItem.type === "dynamic_tool");
  const liveToolItem = useTurnItemOutput(isStreamingTool ? threadRef : null, rawItem?.id);
  const workEntry = withLiveToolItem(rawWorkEntry, liveToolItem);
  const item = workEntry.projectedItem?.item;
  const workPresentation = resolveWorkEntryToolPresentation(workEntry, undefined, m);
  const serverIcon = useMcpServerIcon(workEntry.toolSource?.key ?? workPresentation?.mcpServerKey);
  const threadTarget = useThreadReadTarget(
    workEntry,
    ctx.activeThreadEnvironmentId,
    ctx.threadRef !== null,
  );
  const createdThread =
    workEntry.projectedItem?.item.type === "thread_created"
      ? workEntry.projectedItem.item
      : undefined;
  const notifiedSubagentThreadId =
    workEntry.projectedItem?.item.type === "notification"
      ? notificationChildThreadId(workEntry.projectedItem.item.source)
      : undefined;
  const groupView = use(WorkGroupViewCtx);
  const expandedEntries =
    groupView?.state.expandedEntries ?? ctx.workGroupViewState.expandedEntries;
  const [expanded, setExpanded] = useState(() => expandedEntries.has(workEntry.id));
  const syncLayout = useSyncLayout();
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const isReasoning = workEntry.itemType === "reasoning";
  const reasoningDurationMs = isReasoning ? computeReasoningDurationMs([workEntry]) : null;
  const questionHeading = workEntry.questionAnswer
    ? getQuestionTextPreview(workEntry.questionAnswer)
    : "";
  const hasLiveOverlay = liveToolItem !== null && liveToolItem !== rawItem;
  const previewText =
    isReasoning && expanded
      ? workEntry.toolLifecycleStatus === "inProgress"
        ? gt`Thinking`
        : reasoningDurationMs !== null
          ? formatThoughtDurationLabel(reasoningDurationMs, m)
          : gt`Thought`
      : questionHeading ||
        ((hasLiveOverlay ? undefined : displayLabel) ??
          workEntryDisplayLabel(workEntry, workspaceRoot, m));
  // A notice is its message: it wraps, and a long one opens in place instead of in a panel.
  const isNotice = workEntry.itemType === "system_notice";
  // Other rows whose details only repeat the label open in place the same way, when it is cut off.
  const labelOnly = !isNotice && item !== undefined && inspectorRepeatsLabel(item, previewText);
  // An opened edit row wraps a cut-off file name, since its panel no longer repeats the path.
  const opensFileName = !isNotice && expanded && item?.type === "file_change";
  const [labelCutOff, observeLabelCutOff, setLabelCutOff] = useCutOffText(
    isNotice || labelOnly ? !expanded : opensFileName,
    previewText,
    opensFileName,
  );
  const wrapLabel = expanded && (labelOnly || (opensFileName && labelCutOff));
  const selectableLabel = wrapLabel || opensFileName;
  const toggleExpanded = () => {
    const next = !expanded;
    if (groupView) groupView.onToggleEntry();
    else if (groupAnchorKey !== undefined) ctx.onToggleWorkEntry(groupAnchorKey);
    if (next) expandedEntries.add(workEntry.id);
    else expandedEntries.delete(workEntry.id);
    if (!next && item?.type === "file_change") setLabelCutOff(false);
    setExpanded(next);
    syncLayout();
  };
  const commandNotice =
    !wrapLabel && item?.type === "notification" && item.summary === previewText
      ? commandNotificationLabel(item)
      : undefined;
  const pendingApproval =
    item?.type === "approval_request" ? ctx.pendingApprovals.get(item.requestId) : undefined;
  if (pendingApproval) return <TimelinePendingApprovalRow approval={pendingApproval} />;
  const notice = workEntry.structuredPayload;
  // The sign-in that finishes a server an agent added for the user; other notices stay rows.
  if (
    notice?.type === "system_notice" &&
    notice.mcpSignIn?.requested === true &&
    notice.providerThreadId !== null
  ) {
    return (
      <McpSignInCard
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={notice.threadId}
        providerThreadId={notice.providerThreadId}
        server={notice.mcpSignIn.server}
        noticeAt={DateTime.toEpochMillis(notice.updatedAt)}
      />
    );
  }
  if (item?.type === "error" && item.status === "failed") {
    const warning = item.failure.class === "usage_limit";
    const resetAt = item.failure.resetAt;
    const verificationUrl = item.failure.verificationUrl;
    // The reset time is the viewer's local time; naming the zone keeps it
    // unambiguous. Both read the zone now, since the device's can change.
    const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const resetTime = resetAt
      ? `${formatUpcomingTimestamp(resetAt, timestampFormat, undefined, timeZone, m)} (${timeZone})`
      : null;
    const label = warning
      ? resetTime
        ? gt`Usage limit reached. Retry after ${{ resetTime }}.`
        : gt`Usage limit reached.`
      : workEntry.label;
    const retryRunId =
      item.runId !== null &&
      retryableWorkspacePreparationRunIds.has(item.runId) &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
        ? item.runId
        : null;
    return (
      <WorkLogRow
        data-v2-item-type="error"
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        wrapLabel
        icon={
          <CircleAlertIcon
            className={cn("size-4", warning ? "text-warning" : "text-destructive")}
          />
        }
        label={
          <span
            className={cn(
              "text-sm font-medium",
              warning ? "text-warning-foreground" : "text-destructive-foreground",
            )}
          >
            {label}
          </span>
        }
        trailing={
          <TimelineRowTimestamp
            createdAt={workEntry.createdAt}
            timestampFormat={timestampFormat}
            alwaysVisible
          />
        }
      >
        {!warning ? (
          <p className="ms-7.5 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80">
            {item.failure.message}
          </p>
        ) : null}
        {verificationUrl !== undefined ? (
          <div className="ms-7.5 pb-1">
            <Button
              size="xs"
              variant="outline"
              render={<a href={verificationUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Verify Google account</T>
              <ExternalLinkIcon aria-hidden />
            </Button>
          </div>
        ) : null}
        {retryRunId !== null && onRetryWorkspacePreparation ? (
          <div className="ms-7.5 pb-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onRetryWorkspacePreparation(retryRunId)}
            >
              <RotateCcwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
      </WorkLogRow>
    );
  }
  const iconConfig = workToneIcon(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  const showFailedIndicator =
    !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry);
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (workEntrySignalsSevereFailure(workEntry) || !workLogEntryIsToolLike(workEntry));
  const entryIconName =
    showWarningIndicator || showDestructiveRowStyle
      ? "circle-alert"
      : workEntryIconName(workEntry, m);
  const entryToolIcon =
    showWarningIndicator || showDestructiveRowStyle
      ? undefined
      : (workEntry.toolIcon ?? workEntry.toolSource?.icon ?? serverIcon);
  const answerPreview = workEntry.questionAnswer
    ? getQuestionAnswerHistory(
        workEntry.questionAnswer,
        userInputRequestQuestions(workEntry.structuredPayload),
        m,
      ).preview
    : null;
  const viewedImagePath = workEntryViewedImagePath(workEntry);
  const payload = workEntry.structuredPayload;
  const activeExec = item === undefined ? undefined : activeCodeExecOfTurnItem(item);
  const memorySaved = item?.type === "dynamic_tool" ? memorySavedOfToolOutput(item.output) : [];
  const skill =
    payload?.type === "dynamic_tool"
      ? claudeSkillInvocation(payload.toolName, payload.input)
      : undefined;
  const fileRead = toolGroupAction(workEntry) === "read";
  const plainOutput = fileRead
    ? workEntryReadOutput(workEntry, workspaceRoot)
    : skill
      ? (skill.args ?? null)
      : undefined;
  const viewedImage =
    viewedImagePath && threadRef
      ? resolveViewedImageAsset(viewedImagePath, {
          threadId: threadRef.threadId,
          workspaceRoot,
        })
      : null;
  const groupViewedImages = groupView?.viewedImages;
  // Images in this entry's expanded body page through the group's viewed images, like its strip.
  const expandImage =
    viewedImage && groupViewedImages
      ? (preview: ExpandedImagePreview) =>
          onImageExpand(workGroupImageGallery(groupViewedImages, viewedImagePath, preview))
      : onImageExpand;
  const canExpand =
    previewText.trim().length > 0 ||
    (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) ||
    Boolean(
      workEntryRawCommand(workEntry) ||
      workEntry.command?.trim() ||
      workEntry.detail?.trim() ||
      workEntry.changedFiles?.length ||
      viewedImage,
    );
  const expandedBody =
    expanded && !isReasoning && (plainOutput !== undefined || item === undefined)
      ? plainOutput !== undefined
        ? plainOutput
        : buildToolCallExpandedBody(
            workEntry,
            workspaceRoot,
            previewText,
            viewedImage ? viewedImagePath : null,
            m,
          )
      : null;
  const plainBody = expandedBody ? (
    <pre className={toolCallExpandedBodyClassName}>{expandedBody}</pre>
  ) : null;
  const showsPlainToolOutput =
    plainOutput !== undefined &&
    item !== undefined &&
    (turnItemNeedsDetailFetch(item) ||
      (fileRead && item.type === "dynamic_tool" && item.output != null));
  const canExpandProjectedItem = labelOnly
    ? expanded || labelCutOff
    : plainOutput !== undefined
      ? Boolean(plainOutput || viewedImage || workEntry.questionAnswer || showsPlainToolOutput)
      : item === undefined
        ? canExpand
        : isReasoning
          ? Boolean(
              workEntry.detail?.trim() || (item.type === "reasoning" && item.textOmitted === true),
            )
          : Boolean(viewedImage || workEntry.questionAnswer || turnItemHasDetail(item));
  const iconWrapperClass = cn(
    "flex size-4 items-center justify-center",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "tool"
            ? "text-icon-muted"
            : iconConfig.className,
  );
  const headingClass = showWarningIndicator
    ? "font-medium text-warning-foreground"
    : showDestructiveRowStyle
      ? "font-medium text-destructive-foreground"
      : workLogEntryIsToolLike(workEntry)
        ? "text-secondary-label"
        : "text-foreground/80";
  const threadLabel = isReasoning ? null : threadReadLabel(previewText, workEntry, threadTarget, m);
  const accessiblePreview = [threadLabel?.text ?? previewText, answerPreview]
    .filter(Boolean)
    .join(": ");
  const accessibleDisplayText = showFailedIndicator
    ? gt`${{ label: accessiblePreview }}, tool call failed`
    : accessiblePreview;
  const canToggle = isNotice ? labelCutOff || expanded : canExpandProjectedItem;
  const rowToggleProps = canToggle
    ? {
        role: "button" as const,
        tabIndex: 0 as const,
        "aria-label": accessibleDisplayText,
        "aria-expanded": expanded,
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            toggleExpanded();
          }
        },
      }
    : undefined;

  return (
    <WorkLogRow
      data-work-entry-id={workEntry.id}
      data-v2-item-type={workEntry.projectedItem?.item.type}
      data-v2-item-visibility={workEntry.projectedItem?.visibility}
      onClick={
        canToggle
          ? (event) => {
              const selection = selectableLabel
                ? event.currentTarget.ownerDocument.defaultView?.getSelection()
                : null;
              if (
                selection &&
                !selection.isCollapsed &&
                labelRef.current?.contains(selection.anchorNode) &&
                selection.containsNode(event.target as Node, true)
              ) {
                event.stopPropagation();
                return;
              }
              toggleExpanded();
            }
          : undefined
      }
      toggle={rowToggleProps}
      wrapLabel={isNotice || wrapLabel}
      icon={
        <span
          className={iconWrapperClass}
          role={showFailedIndicator ? "img" : undefined}
          aria-label={showFailedIndicator ? gt`Tool call failed` : undefined}
        >
          <ToolActivityIconView
            icon={entryToolIcon}
            fallbackName={entryIconName}
            className="block size-4 shrink-0 stroke-2"
            muted
          />
        </span>
      }
      label={
        isNotice ? (
          <p
            ref={observeLabelCutOff}
            className={cn(
              "wrap-anywhere whitespace-pre-line text-sm leading-relaxed",
              headingClass,
              expanded ? "cursor-text select-text!" : NOTICE_COLLAPSED_LINES,
              !canToggle && "cursor-text select-text!",
            )}
            // Dragging over the open text selects it; only a plain click closes the row.
            onClick={(event) => {
              if (
                expanded &&
                event.currentTarget.ownerDocument.defaultView?.getSelection()?.isCollapsed === false
              ) {
                event.stopPropagation();
              }
            }}
          >
            {previewText}
          </p>
        ) : (
          <div className="min-w-0 flex-1 overflow-hidden">
            <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
              <span
                ref={
                  commandNotice
                    ? undefined
                    : (node) => {
                        labelRef.current = node;
                        return labelOnly || opensFileName ? observeLabelCutOff(node) : undefined;
                      }
                }
                className={cn(
                  answerPreview ? "min-w-0" : "min-w-0 flex-1",
                  wrapLabel
                    ? "wrap-anywhere whitespace-pre-wrap"
                    : commandNotice
                      ? "flex"
                      : "truncate",
                  selectableLabel && "select-text!",
                  headingClass,
                )}
              >
                {isReasoning && !expanded ? (
                  <ChatMarkdown
                    inline
                    text={sliceThoughtPreviewSource(workEntry.detail ?? previewText)}
                    cwd={ctx.markdownCwd}
                    parseRawHtml={false}
                    extensions={
                      workEntry.toolLifecycleStatus === "inProgress"
                        ? thoughtPreviewMarkdown(gt`Thinking`)
                        : thoughtPreviewMarkdown(gt`Thought`)
                    }
                  />
                ) : commandNotice ? (
                  <>
                    <span
                      ref={(node) => {
                        labelRef.current = node;
                        return labelOnly ? observeLabelCutOff(node) : undefined;
                      }}
                      className="truncate"
                    >
                      {commandNotice.label}
                    </span>
                    <span className="shrink-0">{commandNotice.suffix}</span>
                  </>
                ) : item?.type === "todo_list" ? (
                  (() => {
                    const todoTotal = item.steps.length;
                    const todoDone = item.steps.filter(
                      (step) => step.status === "completed",
                    ).length;
                    const todoHasFailure = item.steps.some(
                      (step) => resolveTaskStepDisplayState(step) === "failed",
                    );
                    const todoCurrent =
                      item.steps.find((step) => step.status === "running") ??
                      item.steps.find((step) => step.status === "pending");
                    return (
                      <span className="inline-flex max-w-full min-w-0 items-baseline gap-1.5">
                        <span className="shrink-0 text-secondary-label">{gt`Tasks`}</span>
                        <span
                          className={cn(
                            "shrink-0 text-xs tabular-nums",
                            todoHasFailure
                              ? "text-destructive"
                              : todoDone === todoTotal && todoTotal > 0
                                ? "text-success-foreground"
                                : "text-muted-foreground",
                          )}
                        >
                          {todoDone}/{todoTotal}
                        </span>
                        {!expanded && todoTotal > 0 ? (
                          <>
                            <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
                              ·
                            </span>
                            <span
                              className={cn(
                                "min-w-0 truncate",
                                todoCurrent?.status === "running"
                                  ? "text-foreground/90"
                                  : "text-muted-foreground",
                              )}
                            >
                              {todoCurrent?.text ?? gt`All done`}
                            </span>
                          </>
                        ) : null}
                      </span>
                    );
                  })()
                ) : threadLabel ? (
                  <ThreadReadLabel label={threadLabel} linked={ctx.threadRef !== null} />
                ) : (
                  previewText
                )}
              </span>
              {activeExec ? (
                <span className="shrink-0 text-muted-foreground">
                  {activeExec.queued
                    ? gt({ context: "state of a background script" })`Queued`
                    : activeExec.callCount === undefined
                      ? gt({ context: "state of a background script" })`Running`
                      : gt`${plural(
                          { count: activeExec.callCount },
                          {
                            one: gtPart`Running · ${{ count: activeExec.callCount }} call`,
                            other: gtPart`Running · ${{ count: activeExec.callCount }} calls`,
                          },
                        )}`}
                </span>
              ) : null}
              {answerPreview ? (
                <span
                  className={cn(
                    "min-w-0 truncate",
                    expanded ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {answerPreview}
                </span>
              ) : null}
            </p>
          </div>
        )
      }
      trailing={
        <>
          {/* First, so revealing it on hover takes label space instead of moving the controls. */}
          {isNotice ? null : (
            <TimelineRowTimestamp
              createdAt={workEntry.createdAt}
              timestampFormat={timestampFormat}
              reserveSpace={labelOnly}
            />
          )}
          {createdThread ? (
            <button
              type="button"
              className="shrink-0 rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={
                createdThread.title != null
                  ? gt`Open ${{ title: createdThread.title }}`
                  : gt`Open created thread`
              }
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(createdThread.targetThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              <T>Open chat</T>
            </button>
          ) : null}
          {payload?.type === "system_notice" &&
          payload.mcpSignIn !== undefined &&
          payload.providerThreadId !== null ? (
            <McpSignInAction
              environmentId={ctx.activeThreadEnvironmentId}
              threadId={payload.threadId}
              providerThreadId={payload.providerThreadId}
              server={payload.mcpSignIn.server}
              onicode={payload.mcpSignIn.onicode}
              noticeAt={DateTime.toEpochMillis(payload.updatedAt)}
            />
          ) : null}
          {memorySaved.length > 0 && workEntry.projectedItem ? (
            <MemorySavedAction
              environmentId={ctx.activeThreadEnvironmentId}
              itemId={workEntry.projectedItem.item.id}
              saved={memorySaved}
            />
          ) : null}
          {activeExec && workEntry.projectedItem ? (
            <CodeExecStopAction
              environmentId={ctx.activeThreadEnvironmentId}
              threadId={workEntry.projectedItem.item.threadId}
              execId={activeExec.execId}
            />
          ) : null}
          {notifiedSubagentThreadId ? (
            <NotifiedSubagentOpenButton
              threadId={notifiedSubagentThreadId}
              onOpenThread={ctx.onOpenThread}
              onKeyDown={stopRowToggle}
            />
          ) : null}
          {showFailedIndicator &&
          !showDestructiveRowStyle &&
          !toolIconAcceptsTint(entryToolIcon) ? (
            <XIcon aria-hidden className={cn("size-3.5 shrink-0", failedToolIconClassName)} />
          ) : null}
          {canToggle ? (
            <span
              className={cn(
                "flex size-4 shrink-0 items-center justify-center",
                // Centred on the first line of a wrapping label.
                (isNotice || wrapLabel) && "mt-[3px]",
                !expanded &&
                  "opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100",
              )}
              aria-hidden
            >
              <ChevronRightIcon
                className={cn(
                  "size-3.5 shrink-0 text-icon-muted opacity-70 transition-transform duration-150 ease-out-quint motion-reduce:transition-none",
                  expanded && "rotate-90",
                )}
              />
            </span>
          ) : null}
          {isNotice ? (
            // Appearing on hover would take width from a wrapping notice and reflow it.
            <TimelineRowTimestamp
              createdAt={workEntry.createdAt}
              timestampFormat={timestampFormat}
              alwaysVisible
              className="mt-0.5"
            />
          ) : null}
        </>
      }
    >
      {expanded && viewedImage && threadRef ? (
        <WorkLogDetails kind="media">
          <ChatMarkdownAssetImage
            environmentId={threadRef.environmentId}
            resource={viewedImage.resource}
            alt={viewedImage.alt}
            srcFragment={viewedImage.srcFragment}
            workspaceRoot={workspaceRoot}
            maxHeightRem={16}
            onImageExpand={expandImage}
          />
        </WorkLogDetails>
      ) : null}
      {expanded && workEntry.questionAnswer ? (
        <QuestionAnswerHistory
          answer={workEntry.questionAnswer}
          questions={userInputRequestQuestions(workEntry.structuredPayload)}
        />
      ) : null}
      {expanded && isReasoning ? <ReasoningTraceContent entries={[workEntry]} /> : null}
      {expanded &&
      !isReasoning &&
      !isNotice &&
      !labelOnly &&
      !workEntry.questionAnswer &&
      canExpandProjectedItem &&
      (expandedBody ||
        showsPlainToolOutput ||
        (workEntry.projectedItem && plainOutput === undefined)) ? (
        <WorkLogDetails kind={item?.type === "file_change" ? "compact-panel" : "panel"}>
          {workEntry.projectedItem && plainOutput === undefined ? (
            <V2ItemInspector
              projectedItem={workEntry.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              threadRef={threadRef}
              cwd={ctx.markdownCwd}
              workspaceRoot={workspaceRoot}
              onOpenToolDiff={ctx.onOpenToolDiff}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
              rowLabel={previewText}
            />
          ) : showsPlainToolOutput && workEntry.projectedItem ? (
            <FetchedToolOutput
              projectedItem={workEntry.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              threadRef={threadRef}
              fileRead={fileRead}
              cwd={ctx.markdownCwd ?? workspaceRoot}
              workspaceRoot={workspaceRoot}
              fallbackBody={plainBody}
              onImageExpand={expandImage}
              source={ctx.turnItemSource}
              showsViewedImage={Boolean(viewedImage)}
            />
          ) : (
            plainBody
          )}
        </WorkLogDetails>
      ) : null}
    </WorkLogRow>
  );
}

function QuestionAnswerHistory({
  answer,
  questions,
}: {
  answer: import("@onicode/contracts").UserInputAttachmentAnswerPayload;
  questions: ReturnType<typeof userInputRequestQuestions>;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const { entries } = getQuestionAnswerHistory(answer, questions, useMessages());
  const attachments = Object.values(answer.attachmentsByQuestionId).flat();
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(activeThreadEnvironmentId, resources);
  return (
    <div className="ms-7.5 mt-2 space-y-2" onClick={stopRowToggle}>
      {entries.map((entry) => {
        return (
          <div key={entry.id} className="space-y-1">
            {answer.questionTextById?.[entry.id] ? (
              <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                {answer.questionTextById[entry.id]}
              </p>
            ) : null}
            {entry.text ? (
              <p className="ms-3 whitespace-pre-wrap text-sm text-muted-foreground">{entry.text}</p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {entry.attachments.map((attachment) => {
                const url = urls[attachments.indexOf(attachment)];
                return (
                  <a
                    key={attachment.id}
                    href={url ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm underline"
                  >
                    {attachment.type === "image" && url ? (
                      <img
                        src={url}
                        alt={attachment.name}
                        className="h-20 max-w-32 rounded-sm object-contain"
                      />
                    ) : (
                      attachment.name
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NotifiedSubagentOpenButton(props: {
  readonly threadId: ThreadId;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly onKeyDown: (event: KeyboardEvent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const handlers = trigger((intent) => props.onOpenThread(props.threadId, undefined, intent));
  return (
    <InlineButton
      aria-label={gt`Open subagent thread`}
      {...handlers}
      onClick={(event) => {
        event.stopPropagation();
        handlers.onClick?.(event);
      }}
      onKeyDown={(event) => {
        props.onKeyDown(event);
        handlers.onKeyDown?.(event);
      }}
    >
      <T>Open subagent</T>
    </InlineButton>
  );
}
