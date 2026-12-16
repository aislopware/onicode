import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { issueAssigneesLabel } from "@onicode/client-runtime/issue-presentation";
import { threadIssueKeyOf, type ScopedThreadRef, type ThreadIssueLink } from "@onicode/contracts";
import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, MessageSquareIcon } from "~/icons";
import { memo, useState, type MouseEvent } from "react";

import { useSeenOnce } from "~/hooks/useSeenOnce";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadIssueLinks } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { useLinkedIssueSummary } from "~/state/issues";
import { textDirection } from "~/textDirection";
import { setThreadDetailsExpanded, useThreadDetailsExpanded } from "~/threadDetailsExpandedStore";

import {
  IssueGlyph,
  issueStatePresentation,
  issueTrackerPresentation,
} from "../issue/issuePresentation";
import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import {
  PullRequestActorAvatar,
  PullRequestActorLabel,
} from "../pullRequest/pullRequestPresentation";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { preloadIssueDetailPanel } from "./rightPanelSurfacePreload";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type IssueRowMountScope = "thread-details" | "linked-items" | "sidebar-tooltip";

function LinkedIssueRowImpl({
  link,
  threadRef,
  compact,
  mountScope,
  onOpen,
  deferRead = false,
}: {
  link: ThreadIssueLink;
  threadRef: ScopedThreadRef;
  compact: boolean;
  mountScope: IssueRowMountScope;
  onOpen: (() => void) | undefined;
  /** Waits to read the summary until the row is on screen. */
  deferRead?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { seen, ref } = useSeenOnce(deferRead);
  const detail = useLinkedIssueSummary(
    threadRef.environmentId,
    seen ? link : undefined,
    mountScope,
  );
  const trackerPresentation = issueTrackerPresentation(link.tracker);
  const state = detail === null ? null : issueStatePresentation(detail.state);
  const Icon = state?.Icon ?? IssueGlyph.issue;
  const title = detail?.title ?? link.title;
  const anchorProps = {
    href: link.url,
    target: "_blank",
    rel: "noopener noreferrer",
    "aria-label": gt`Issue ${{ key: link.displayKey }}: ${{ title }}`,
    onPointerEnter: preloadIssueDetailPanel,
    onFocus: preloadIssueDetailPanel,
    onClick: (event: MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const configs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
      if (!configs.has(threadRef.environmentId)) return;
      event.preventDefault();
      useRightPanelStore.getState().openIssue(threadRef, link);
      onOpen?.();
    },
  };
  const glyph = (
    <Icon
      aria-hidden={state === null ? true : undefined}
      role={state === null ? undefined : "img"}
      aria-label={state?.label}
      className={cn("size-4 shrink-0", state?.toneClassName ?? "text-muted-foreground")}
    />
  );
  const comments =
    detail !== null && detail.commentCount > 0 ? (
      <span
        role="img"
        aria-label={gt`${plural({ count: detail.commentCount }, { one: part`${{ count: detail.commentCount }} comment`, other: part`${{ count: detail.commentCount }} comments` })}`}
        className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
      >
        <MessageSquareIcon aria-hidden className="size-3" />
        <span aria-hidden>{detail.commentCount}</span>
      </span>
    ) : null;
  const assignedActors = detail?.assignees ?? [];
  const [firstAssignee] = assignedActors;
  const assigneeLabel = firstAssignee ? issueAssigneesLabel(assignedActors, locale, m) : undefined;
  const assignees = firstAssignee ? (
    <SharedTooltipTrigger
      render={
        <span role="img" aria-label={assigneeLabel} className="flex shrink-0 items-center gap-1" />
      }
      label={assigneeLabel}
      disabled={mountScope === "sidebar-tooltip"}
    >
      <span className="flex items-center -space-x-1">
        {assignedActors.slice(0, 3).map((assignee) => (
          <PullRequestActorAvatar
            key={assignee.login}
            actor={assignee}
            className="ring-1 ring-background"
          />
        ))}
      </span>
      {assignedActors.length > 3 ? <span aria-hidden>+{assignedActors.length - 3}</span> : null}
    </SharedTooltipTrigger>
  ) : null;
  const status =
    assignees || comments ? (
      <>
        {assignees}
        {comments}
      </>
    ) : null;
  const trackerIcon = (
    <trackerPresentation.Icon
      role="img"
      aria-label={trackerPresentation.providerName}
      className="size-3 shrink-0"
    />
  );
  const lines = (
    <>
      {glyph}
      <PullRequestRowLines
        number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{link.displayKey}</span>}
        title={title}
        status={status}
        meta={
          <>
            {detail?.author ? (
              <PullRequestActorLabel actor={detail.author} tooltip={false} />
            ) : null}
            {trackerIcon}
            <span className="truncate">{link.scope}</span>
          </>
        }
        updatedAt={detail?.updatedAt ?? link.linkedAt}
      />
    </>
  );
  return compact ? (
    <div ref={ref} className="pb-1.5">
      <SharedTooltipTrigger
        render={<ThreadDetailsControl part="title" render={<a {...anchorProps} />} />}
        label={<div className="flex min-w-0 items-center gap-2">{lines}</div>}
        align="start"
        variant="glass"
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        {glyph}
        <span
          className="min-w-0 flex-1 line-clamp-2 whitespace-normal text-start leading-4.5"
          dir={textDirection(title)}
        >
          {title}
        </span>
      </SharedTooltipTrigger>
      <div className="flex h-5 min-w-0 items-center gap-1.5 ps-9 pe-2.5 text-xs text-muted-foreground">
        <span aria-hidden className="shrink-0 tabular-nums">
          {link.displayKey}
        </span>
        {trackerIcon}
        {status}
      </div>
    </div>
  ) : (
    <a
      {...anchorProps}
      ref={ref}
      className={cn(
        PULL_REQUEST_ROW_CLASS,
        "px-2 hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
      )}
    >
      {lines}
    </a>
  );
}

export const LinkedIssueRow = memo(LinkedIssueRowImpl);

// Each row reads its own summary; agents can link dozens of issues to one thread.
const COLLAPSED_ISSUE_ROWS = 3;

export function ThreadDetailsIssueRows({
  links,
  threadRef,
  compact = true,
  mountScope = "thread-details",
  onOpen,
}: {
  links: ReadonlyArray<ThreadIssueLink>;
  threadRef: ScopedThreadRef;
  compact?: boolean;
  mountScope?: Exclude<IssueRowMountScope, "linked-items">;
  onOpen?: () => void;
}) {
  // Keyed by thread: the details card stays mounted when another thread opens.
  const threadKey = scopedThreadKey(threadRef);
  const [tooltipExpandedThreadKey, setTooltipExpandedThreadKey] = useState<string | null>(null);
  const persistedExpanded = useThreadDetailsExpanded(compact ? threadRef : null, "issues");
  const expanded = compact ? persistedExpanded : tooltipExpandedThreadKey === threadKey;
  const hidden = links.length - COLLAPSED_ISSUE_ROWS;
  const row = (link: ThreadIssueLink, index: number) => (
    <LinkedIssueRow
      // Legacy threads can hold one issue under two key spellings until it is unlinked.
      key={`${threadIssueKeyOf(link)}\u0000${link.key}`}
      link={link}
      threadRef={threadRef}
      compact={compact}
      mountScope={mountScope}
      onOpen={onOpen}
      deferRead={index >= COLLAPSED_ISSUE_ROWS}
    />
  );
  return (
    <>
      {links.slice(0, COLLAPSED_ISSUE_ROWS).map(row)}
      {expanded ? (
        <div data-thread-details-issue-list className="flex flex-col">
          {links.map(row).slice(COLLAPSED_ISSUE_ROWS)}
        </div>
      ) : null}
      {hidden > 0 ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={(event) => {
            // The sidebar badge's preview is portaled inside its thread row, which opens on click.
            event.stopPropagation();
            if (compact) {
              setThreadDetailsExpanded(threadRef, "issues", !expanded);
            } else {
              setTooltipExpandedThreadKey(expanded ? null : threadKey);
            }
          }}
          part="row"
          tone="muted"
          className="w-full [&:active:not([aria-haspopup])]:scale-100"
        >
          {expanded ? (
            <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
          )}
          {expanded ? (
            <T>Show less</T>
          ) : (
            <T>
              Show <Var>{hidden}</Var> more
            </T>
          )}
        </ThreadDetailsControl>
      ) : null}
    </>
  );
}

// Panel parents re-render on every shell and config change; only the issue links matter here.
export const ThreadDetailsThreadIssueRows = memo(
  function ThreadDetailsThreadIssueRows({ threadRef }: { threadRef: ScopedThreadRef }) {
    const links = useThreadIssueLinks(threadRef);
    return <ThreadDetailsIssueRows links={links} threadRef={threadRef} />;
  },
  (previous, next) =>
    previous.threadRef.environmentId === next.threadRef.environmentId &&
    previous.threadRef.threadId === next.threadRef.threadId,
);
