import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  ProjectId,
  type EnvironmentId,
  type ScopedProjectRef,
  type ThreadGroup,
  type ThreadId,
} from "@onicode/contracts";
import type { SnoozePresetSetting } from "@onicode/contracts/settings";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@onicode/shared/paletteSearch";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { threadKey as threadEntityKey } from "./entities.ts";
import { threadCanMarkUnread, type EnvironmentThreadShell } from "./models.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "./threadInbox.ts";
import {
  threadSearchMatchKey,
  threadSearchSubject,
  type ThreadSearchShell,
} from "./threadSearch.ts";
import {
  adjacentGroupMembers,
  placePinnedGroups,
  threadGroupCollapsed,
  threadGroupRows,
  threadGroups,
  threadHasVisiblePullRequest,
} from "./threadGroups.ts";
import { threadHandoffClosesComposer } from "./peerLinks.ts";
import { threadLimitRecoveryOwnsSnooze } from "./threadExecution.ts";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
} from "./threadSettled.ts";
import { isShownUnderParent, movedThreadCopyKeys } from "./threadShell.ts";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
  type SettledThreadTimestampInput,
} from "./threadSort.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export const THREAD_LIST_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_SETTLED_PAGE_COUNT = 25;

export type ThreadListSection = "pinned" | "active" | "working" | "snoozed" | "settled";

export interface EnvironmentLookup {
  readonly has: (environmentId: EnvironmentId) => boolean;
}

export type VisibleThreadListThread = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "environmentId" | "id" | "lineage"
> & {
  readonly projectId: string;
  readonly handoff?: EnvironmentThreadShell["handoff"];
};

export interface FilterVisibleThreadListOptions {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const EMPTY_THREADS: ReadonlyArray<never> = [];

function firstValidTimestampMs(...candidates: ReadonlyArray<string | null | undefined>): number {
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function sortSnoozedThreads<T extends { readonly snoozedUntil?: string | null | undefined }>(
  threads: readonly T[],
): T[] {
  // Hermes lacks Array.prototype.toSorted.
  return [...threads].sort(
    (left, right) =>
      firstValidTimestampMs(left.snoozedUntil ?? null) -
      firstValidTimestampMs(right.snoozedUntil ?? null),
  );
}

/** Reuses the last sorted settled array when input elements are reference-identical. */
export function createMemoizedSettledThreadSorter<
  T extends SettledThreadTimestampInput & { readonly id: string },
>(): (settled: readonly T[]) => readonly T[] {
  let lastInput: readonly T[] = [];
  let lastOutput: readonly T[] = [];
  return (settled) => {
    if (settled.length === lastInput.length) {
      let same = true;
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index] !== lastInput[index]) {
          same = false;
          break;
        }
      }
      if (same) return lastOutput;
    }
    lastInput = settled;
    lastOutput = sortSettledThreads(settled);
    return lastOutput;
  };
}

/**
 * Visible threads for a thread list: unarchived, not shown under a listed parent
 * (subagents, side chats, or delegated tasks in `delegatedUnderParent`), within
 * the optional environment/project scope, and without departed handoff copies
 * whose continuation is also listed.
 */
export function filterVisibleThreadListThreads<T extends VisibleThreadListThread>(
  threads: readonly T[],
  options: FilterVisibleThreadListOptions = {},
): T[] {
  const delegatedUnderParent = options.delegatedUnderParent ?? EMPTY_KEYS;
  const environmentId = options.environmentId ?? null;
  const scopedProjectKeys = options.scopedProjectKeys ?? null;
  const listed = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      ) &&
      (environmentId === null || thread.environmentId === environmentId) &&
      (scopedProjectKeys === null ||
        scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // Only a continuation the list shows hides its source; otherwise both would vanish.
  const movedCopies = movedThreadCopyKeys(listed);
  if (movedCopies.size === 0) return listed;
  return listed.filter(
    (thread) =>
      !movedCopies.has(
        threadEntityKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
}

export function resolveThreadListSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
  readonly working?: boolean | undefined;
}): ThreadListSection {
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  if (input.working) return "working";
  return "active";
}

export function threadTitleDeadline(thread: EnvironmentThreadShell | null): number | null {
  if (!thread) return null;
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  const now = thread.latestUserMessageAt ?? "";
  if (!hasQueuedTurnStart(thread, { now })) return null;
  const messageAtMs = Date.parse(now);
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS + 1;
}

export function threadTitleActions(thread: EnvironmentThreadShell, now: string) {
  if (
    thread.archivedAt !== null ||
    !isListedThreadLineage(thread.lineage) ||
    isProviderNativeSubagentThread(thread.source) ||
    threadHandoffClosesComposer(thread.handoff)
  )
    return null;

  const snoozed = effectiveSnoozed(thread, { now });
  if (snoozed && threadLimitRecoveryOwnsSnooze(thread)) return null;
  return {
    primary: snoozed
      ? "unsnoozeThread"
      : thread.settledOverride === "settled"
        ? "unsettleThread"
        : "settleThread",
    snooze: !snoozed && canSnooze(thread, { now }),
  } as const;
}

export function threadTitleSnoozes(now: Date, presets: readonly SnoozePresetSetting[], resolve: M) {
  const shown = resolveSnoozePresets(now, { presets }, resolve);
  return shown.map(({ id, label, whenLabel }) => ({
    id,
    title: label,
    subtitle: whenLabel,
    // oxlint-disable-next-line effecttsgo/global-date -- UI snooze preset re-resolved at click time.
    pick: () => pickSnoozePreset({ id, shown, now: new Date(), presets, resolve })?.snoozedUntil,
  }));
}

export type PartitionableThread = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "createdAt"
  | "environmentId"
  | "handoff"
  | "group"
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "id"
  | "interactionMode"
  | "latestRun"
  | "latestUserAuthoredMessageAt"
  | "latestUserMessageAt"
  | "lineage"
  | "pendingSubagentRequest"
  | "pendingUserInputAt"
  | "pinOrderKey"
  | "pinnedAt"
  | "projectId"
  | "remoteWorking"
  | "runtime"
  | "settledAt"
  | "settledOverride"
  | "snoozedAt"
  | "snoozedUntil"
  | "unsettledAt"
  | "updatedAt"
  | "activeOrderKey"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

export interface PartitionThreadListInput<T extends PartitionableThread> {
  readonly threads: readonly T[];
  readonly now: string;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
  readonly snoozeEnvironmentIds?: EnvironmentLookup | undefined;
  readonly settlementEnvironmentIds?: EnvironmentLookup | undefined;
  /** Settled threads with queued offline outbox messages stay out of Settled. */
  readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
  readonly workingShelfEnabled?: boolean | undefined;
  /** Boring mode: sort active threads by user's latest message instead of order key. */
  readonly sortActiveBySend?: boolean | undefined;
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  readonly inboxReturnAt?: ((thread: T) => number | undefined) | undefined;
  readonly sortSettled?: ((threads: readonly T[]) => readonly T[]) | undefined;
  readonly overrideThread?:
    | ((
        thread: T,
        threadKey: string,
      ) => { readonly section: ThreadListSection; readonly thread: T } | null)
    | undefined;
}

export interface ThreadListPartition<T> {
  readonly visibleThreads: readonly T[];
  readonly pinnedThreads: readonly T[];
  readonly activeThreads: readonly T[];
  readonly workingThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly searchableThreads: readonly T[];
  readonly nextSnoozeWakeAt: string | null;
}

export function partitionThreadList<T extends PartitionableThread>(
  input: PartitionThreadListInput<T>,
): ThreadListPartition<T> {
  const visibleThreads = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    scopedProjectKeys: input.scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const workingShelfEnabled = input.workingShelfEnabled === true;
  const checkWorking = input.isWorking ?? isThreadWorking;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const pinned: T[] = [];
  const active: T[] = [];
  const working: T[] = [];
  const snoozed: T[] = [];
  const settled: T[] = [];

  for (const thread of visibleThreads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const overridden = input.overrideThread?.(thread, key) ?? null;
    if (overridden !== null) {
      pushToSection(
        overridden.section,
        overridden.thread,
        pinned,
        active,
        working,
        snoozed,
        settled,
      );
      continue;
    }
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const isSnoozed = supportsSnooze && effectiveSnoozed(thread, { now: input.now });
    const isSettled =
      supportsSettlement &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(key) !== true;
    const isPinned = thread.pinnedAt != null;
    const section = resolveThreadListSection({
      snoozed: isSnoozed,
      settled: isSettled,
      pinned: isPinned,
      // A group stays in place while its members work, so its threads never wait in Working.
      working:
        !isSnoozed &&
        !isSettled &&
        !isPinned &&
        workingShelfEnabled &&
        !thread.group &&
        checkWorking(thread),
    });
    pushToSection(section, thread, pinned, active, working, snoozed, settled);
  }

  placePinnedGroups(pinned, active);
  const pinnedThreads = adjacentGroupMembers(sortPinnedThreadsByOrderKey(pinned));
  const activeThreads = adjacentGroupMembers(
    input.sortActiveBySend
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, input.inboxReturnAt, visibleThreads)
        : sortActiveThreadsByOrderKey(active, undefined, visibleThreads),
    true,
  );
  const workingThreads = adjacentGroupMembers(sortWorkingThreadsBySend(working), true);
  const snoozedByWake = sortSnoozedThreads(snoozed);
  const snoozedThreads = adjacentGroupMembers(snoozedByWake, true);
  // Settled stays in settled order: the shelf pages by thread, then gathers each page's groups.
  const settledThreads = (input.sortSettled ?? sortSettledThreads)(settled);
  // Read before grouping: listing groups first can put a later wake on the first row.
  const nextSnoozeWakeAt =
    snoozedByWake.find((thread) => thread.snoozedUntil != null)?.snoozedUntil ?? null;

  return {
    visibleThreads,
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    nextSnoozeWakeAt,
  };
}

function pushToSection<T>(
  section: ThreadListSection,
  thread: T,
  pinned: T[],
  active: T[],
  working: T[],
  snoozed: T[],
  settled: T[],
): void {
  switch (section) {
    case "pinned":
      pinned.push(thread);
      break;
    case "active":
      active.push(thread);
      break;
    case "working":
      working.push(thread);
      break;
    case "snoozed":
      snoozed.push(thread);
      break;
    case "settled":
      settled.push(thread);
      break;
  }
}

function routeThreadOnly<T extends Pick<EnvironmentThreadShell, "environmentId" | "id">>(
  threads: readonly T[],
  routeThreadKey: string | null,
): readonly T[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find(
    (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === routeThreadKey,
  );
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

export interface DeriveThreadListShelvesInput<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
> {
  readonly workingThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly workingRouteThreadKey: string | null;
  readonly parkedRouteThreadKey: string | null;
  readonly settledLimit: number;
  readonly isListedSettled?: ((thread: T) => boolean) | undefined;
  readonly unloadedSettledCount?: number | undefined;
}

export interface DerivedThreadListShelves<T> {
  readonly listedSettledThreads: readonly T[];
  readonly visibleSettledThreads: readonly T[];
  readonly renderedSettledThreads: readonly T[];
  readonly visibleSnoozedThreads: readonly T[];
  readonly visibleWorkingThreads: readonly T[];
  readonly workingCount: number;
  readonly snoozedCount: number;
  readonly settledCount: number;
  readonly hiddenSettledCount: number;
}

export function deriveThreadListShelves<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id" | "group">,
>(input: DeriveThreadListShelvesInput<T>): DerivedThreadListShelves<T> {
  const listedSettledThreads =
    input.isListedSettled === undefined
      ? input.settledThreads
      : input.settledThreads.filter(input.isListedSettled);
  const settledCount = input.settledThreads.length + (input.unloadedSettledCount ?? 0);
  // The limit counts threads in settled order, so a large group fills a page and loads no further.
  // Older members sort below the rows already shown, so they never push one off the page.
  const limited =
    listedSettledThreads.length > input.settledLimit
      ? listedSettledThreads.slice(0, input.settledLimit)
      : listedSettledThreads;
  const routeSettled =
    input.parkedRouteThreadKey === null ||
    limited.some(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
        input.parkedRouteThreadKey,
    )
      ? undefined
      : input.settledThreads.find(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
            input.parkedRouteThreadKey,
        );
  const pagedSettled = routeSettled === undefined ? limited : [...limited, routeSettled];
  // A group's shown members list together under one heading, at its newest member's place.
  const visibleSettledThreads = adjacentGroupMembers(
    pagedSettled.length === input.settledThreads.length ? input.settledThreads : pagedSettled,
  );
  const renderedSettledThreads = input.settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, input.parkedRouteThreadKey);
  const visibleSnoozedThreads = input.snoozedShelfExpanded
    ? input.snoozedThreads
    : routeThreadOnly(input.snoozedThreads, input.parkedRouteThreadKey);
  const visibleWorkingThreads = input.workingShelfExpanded
    ? input.workingThreads
    : routeThreadOnly(input.workingThreads, input.workingRouteThreadKey);

  return {
    listedSettledThreads,
    visibleSettledThreads,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    workingCount: input.workingThreads.length,
    snoozedCount: input.snoozedThreads.length,
    settledCount,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
  };
}

export interface ThreadListSearchOptions<T> {
  readonly projectTitleOf?: (thread: T) => string | null | undefined;
  readonly environmentLabelOf?: (thread: T) => string | null | undefined;
  readonly titleLimit?: number;
}

/**
 * Thread list search results: title, branch, project, environment, and pull
 * request matches ranked as the command palette ranks them, then threads listed
 * only because their messages match, in `contentMatchKeys` order.
 */
export function searchThreadList<
  T extends ThreadSearchShell & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  query: string,
  contentMatchKeys: ReadonlySet<string> = EMPTY_KEYS,
  // oxlint-disable-next-line effecttsgo/global-date -- Search recency uses wall-clock time outside an Effect runtime.
  now = Date.now(),
  searchOptions?: ThreadListSearchOptions<T>,
): { readonly titleMatches: T[]; readonly contentMatches: T[] } {
  const normalizedQuery = foldSearchQuery(query);
  if (normalizedQuery.length === 0) return { titleMatches: [], contentMatches: [] };
  const rankedTitles = rankSearchItems(threads, (thread, options) =>
    scoreThreadSearch(
      normalizedQuery,
      threadSearchSubject(
        thread,
        searchOptions?.projectTitleOf?.(thread) ?? null,
        searchOptions?.environmentLabelOf?.(thread),
      ),
      now,
      {
        ...options,
        picks: false,
      },
    ),
  ).map(({ item }) => item);
  // Apply any title cap before excluding title matches from contentMatches so overflow message hits stay reachable.
  const titleMatches =
    searchOptions?.titleLimit === undefined
      ? rankedTitles
      : rankedTitles.slice(0, searchOptions.titleLimit);
  const listed = new Set(titleMatches);
  // In the order the server ranked their messages, as the palette lists them.
  const threadByKey = new Map(
    threads.map((thread) => [
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      thread,
    ]),
  );
  const contentMatches = [...contentMatchKeys].flatMap((key) => {
    const thread = threadByKey.get(key);
    return thread && !listed.has(thread) ? [thread] : [];
  });
  return { titleMatches, contentMatches };
}

/** The thread list's older-settled scope per environment: its scoped projects, or every project. */
export function resolveOlderSettledScopes(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  readonly projectRefs?:
    | ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly projectId: ProjectId;
      }>
    | null
    | undefined;
}): ReadonlyArray<OlderSettledScope> {
  const { environmentIds, scopedProjectKeys = null, projectRefs = null } = input;
  if (scopedProjectKeys === null && projectRefs === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    const projectIds =
      projectRefs !== null
        ? projectRefs.flatMap((ref) => (ref.environmentId === environmentId ? [ref.projectId] : []))
        : (() => {
            const prefix = `${environmentId}:`;
            return [...scopedProjectKeys!].flatMap((key) =>
              key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
            );
          })();
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

export type ThreadListV2Variant = "card" | "slim" | "folder";
export type ProjectFolderDot = "attention" | "failed" | "unread" | "working";

export const PROJECT_FOLDER_PREVIEW_COUNT = 6;

export interface ThreadListV2ProjectFolders {
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly keepEmpty?: boolean;
  }>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly showAllKeys: ReadonlySet<string>;
}

export interface ThreadListV2ProjectFolder {
  readonly key: string;
  readonly collapsed: boolean;
  readonly startIndex: number;
  readonly rowCount: number;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly canShowLess: boolean;
}

export interface ThreadListV2ProjectFolderListItem {
  readonly type: "v2-project-folder";
  readonly key: string;
  readonly folderKey: string;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled: boolean;
}

export interface ThreadListV2ProjectFolderMoreListItem {
  readonly type: "v2-project-folder-more";
  readonly key: string;
  readonly folderKey: string;
  readonly hiddenCount: number;
}

export function resolveProjectFolderDot(
  threads: ReadonlyArray<ThreadListRowStatusInput>,
): ProjectFolderDot | null {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const thread of threads) {
    const status = resolveThreadListRowStatus(thread);
    if (
      status === "input" ||
      status === "action" ||
      status === "approval" ||
      status === "limited"
    ) {
      return "attention";
    }
    if (status === "failed") hasFailed = true;
    else if (status === "ready" && hasUnseenCompletion(thread)) hasUnread = true;
    else if (status === "working" || status === "preparing" || status === "waiting")
      hasWorking = true;
  }
  return hasFailed ? "failed" : hasWorking ? "working" : hasUnread ? "unread" : null;
}

/** Group active threads into boring-mode project folders and slice each folder's preview. */
export function buildProjectFolderSections(input: {
  readonly projectFolders: ThreadListV2ProjectFolders;
  readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly startIndex: number;
  readonly selectedThreadKey: string | null;
}): {
  readonly folders: ThreadListV2ProjectFolder[];
  readonly visibleThreads: EnvironmentThreadShell[];
} {
  const { groups, collapsedKeys, showAllKeys } = input.projectFolders;
  const groupIndexByProject = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const ref of group.memberProjectRefs) {
      groupIndexByProject.set(`${ref.environmentId}:${ref.projectId}`, index);
    }
  });
  const buckets = groups.map((): EnvironmentThreadShell[] => []);
  for (const thread of input.activeThreads) {
    const idx = groupIndexByProject.get(`${thread.environmentId}:${thread.projectId}`);
    if (idx !== undefined) buckets[idx]!.push(thread);
  }
  const folders: ThreadListV2ProjectFolder[] = [];
  const visibleThreads: EnvironmentThreadShell[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const threads = buckets[index]!;
    if (threads.length === 0 && !group.keepEmpty) continue;
    const collapsed = collapsedKeys.has(group.key);
    const showAll = !collapsed && showAllKeys.has(group.key);
    const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
    const tail = threads.slice(previewCount);
    const isSelected = (thread: EnvironmentThreadShell) =>
      `${thread.environmentId}:${thread.id}` === input.selectedThreadKey;
    const hidden = tail.filter((thread) => !isSelected(thread));
    const listsAll = showAll || hidden.length === 0;
    const shown = listsAll
      ? threads
      : [...threads.slice(0, previewCount), ...tail.filter(isSelected)];
    const hiddenThreads = listsAll ? [] : hidden;
    folders.push({
      key: group.key,
      collapsed,
      startIndex: input.startIndex + visibleThreads.length,
      rowCount: shown.length,
      hiddenCount: hiddenThreads.length,
      dot: resolveProjectFolderDot(hiddenThreads),
      canShowLess: showAll && hidden.length > 0,
    });
    visibleThreads.push(...shown);
  }
  return { folders, visibleThreads };
}

export function spliceProjectFolderListItems<Item>(
  threadItems: ReadonlyArray<Item>,
  activeEnd: number,
  folders: ReadonlyArray<ThreadListV2ProjectFolder>,
  shelfDisabled: boolean,
): Array<Item | ThreadListV2ProjectFolderListItem | ThreadListV2ProjectFolderMoreListItem> {
  const out: Array<
    Item | ThreadListV2ProjectFolderListItem | ThreadListV2ProjectFolderMoreListItem
  > = threadItems.slice(0, folders[0]?.startIndex ?? activeEnd);
  for (const folder of folders) {
    out.push({
      type: "v2-project-folder",
      key: `v2-project-folder:${folder.key}`,
      folderKey: folder.key,
      collapsed: folder.collapsed,
      hiddenCount: folder.hiddenCount,
      dot: folder.dot,
      disabled: shelfDisabled,
    });
    out.push(...threadItems.slice(folder.startIndex, folder.startIndex + folder.rowCount));
    if ((!folder.collapsed && folder.hiddenCount > 0) || folder.canShowLess) {
      out.push({
        type: "v2-project-folder-more",
        key: `v2-project-folder-more:${folder.key}`,
        folderKey: folder.key,
        hiddenCount: folder.collapsed ? 0 : folder.hiddenCount,
      });
    }
  }
  return out;
}

export function projectFolderListItemsAreEqual(
  previous: { readonly type: string },
  item: ThreadListV2ProjectFolderListItem | ThreadListV2ProjectFolderMoreListItem,
): boolean {
  if (item.type === "v2-project-folder") {
    const prev = previous as ThreadListV2ProjectFolderListItem;
    return (
      prev.type === "v2-project-folder" &&
      prev.folderKey === item.folderKey &&
      prev.collapsed === item.collapsed &&
      prev.hiddenCount === item.hiddenCount &&
      prev.dot === item.dot &&
      prev.disabled === item.disabled
    );
  }
  const prev = previous as ThreadListV2ProjectFolderMoreListItem;
  return (
    prev.type === "v2-project-folder-more" &&
    prev.folderKey === item.folderKey &&
    prev.hiddenCount === item.hiddenCount
  );
}

export interface ThreadListV2GroupHeading {
  /** `group:<section>:<group id>`; a group with threads in two sections has a heading in each. */
  readonly key: string;
  readonly group: ThreadGroup;
  readonly section: ThreadListSection;
  readonly count: number;
  /** The shelf lists only some of the group's loaded threads, so the count reads "3+". */
  readonly partial: boolean;
  readonly collapsed: boolean;
  /** The group holds the selected thread. */
  readonly active: boolean;
  /** Only while collapsed: the most urgent state among the group's threads. */
  readonly dot: ProjectFolderDot | null;
  readonly pullRequestCount: number;
  /** Every thread under a Snoozed heading wakes at this time. */
  readonly sharedWakeAt: string | null;
  /** The machines of the threads under the heading, sorted. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

export interface ThreadListV2GroupHeadingPlacement {
  /** Lists before `items[index]`, or last in its section when no row of the section follows. */
  readonly index: number;
  readonly heading: ThreadListV2GroupHeading;
}

export function threadGroupHeadingsEqual(a: ThreadListV2GroupHeading, b: ThreadListV2GroupHeading) {
  return (
    a.key === b.key &&
    a.group.name === b.group.name &&
    a.count === b.count &&
    a.partial === b.partial &&
    a.collapsed === b.collapsed &&
    a.active === b.active &&
    a.dot === b.dot &&
    a.pullRequestCount === b.pullRequestCount &&
    a.sharedWakeAt === b.sharedWakeAt &&
    a.environmentIds.join("\n") === b.environmentIds.join("\n")
  );
}

/**
 * Headings for the groups in one section's rows, and the rows left once collapsed groups hide
 * theirs. A collapsed group still lists the selected thread. `loaded` is every loaded thread of
 * the shelf when `threads` shows part of it.
 */
export function layoutThreadGroupSection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly loaded?: ReadonlyArray<EnvironmentThreadShell>;
  readonly section: ThreadListSection;
  /** The list index of the section's first row. */
  readonly startIndex: number;
  readonly toggledGroupKeys: ReadonlySet<string> | undefined;
  readonly selectedThreadKey: string | null;
}) {
  const { threads, section } = input;
  const groups = threadGroups(threads);
  const headings: ThreadListV2GroupHeadingPlacement[] = [];
  const ends = new Set<EnvironmentThreadShell>();
  const activeIds = new Set<string>();
  if (groups.size === 0) return { threads, outlines: null, headings, ends, activeIds };
  const loadedGroups =
    input.loaded === undefined || input.loaded === threads ? null : threadGroups(input.loaded);
  const outlines = threadGroupRows(threads);
  const shown: EnvironmentThreadShell[] = [];
  const collapsedIds = new Set<string>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.id}`;
    const group = thread.group;
    if (!group) {
      shown.push(thread);
      continue;
    }
    const members = groups.get(group.id);
    if (members) {
      groups.delete(group.id);
      const collapsed = threadGroupCollapsed(section, group.id, input.toggledGroupKeys);
      if (collapsed) collapsedIds.add(group.id);
      const wake = members[0]!.snoozedUntil ?? null;
      const selected = members.find(
        (member) => `${member.environmentId}:${member.id}` === input.selectedThreadKey,
      );
      const last = collapsed ? selected : members.at(-1);
      if (last) ends.add(last);
      if (selected) activeIds.add(group.id);
      headings.push({
        index: input.startIndex + shown.length,
        heading: {
          key: `group:${section}:${group.id}`,
          group: members[0]!.group!,
          section,
          count: members.length,
          partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
          collapsed,
          active: selected !== undefined,
          dot: collapsed ? resolveProjectFolderDot(members) : null,
          pullRequestCount: members.filter(threadHasVisiblePullRequest).length,
          sharedWakeAt:
            section === "snoozed" && members.every((member) => member.snoozedUntil === wake)
              ? wake
              : null,
          environmentIds: [...new Set(members.map((member) => member.environmentId))].sort(),
        },
      });
    }
    if (!collapsedIds.has(group.id) || key === input.selectedThreadKey) shown.push(thread);
  }
  return { threads: shown, outlines, headings, ends, activeIds };
}

export interface ThreadListV2GroupListItem {
  readonly type: "v2-group";
  readonly key: string;
  readonly heading: ThreadListV2GroupHeading;
  readonly sharedWakeLabelText: string | undefined;
}

/**
 * Interleaves group headings with the thread rows of one or more adjacent sections, the rows
 * at `start` up to `end` of `rows`. Headings of other sections are left out.
 */
export function withThreadGroupHeadings<Row>(
  rows: ReadonlyArray<Row>,
  start: number,
  end: number,
  headings: ReadonlyArray<ThreadListV2GroupHeadingPlacement>,
  sections: ReadonlyArray<ThreadListSection>,
  toItem: (heading: ThreadListV2GroupHeading) => ThreadListV2GroupListItem,
): Array<Row | ThreadListV2GroupListItem> {
  const listed = headings.filter((placement) => sections.includes(placement.heading.section));
  if (listed.length === 0) return rows.slice(start, end);
  const out: Array<Row | ThreadListV2GroupListItem> = [];
  let next = 0;
  for (let index = start; index <= end; index += 1) {
    while (next < listed.length && listed[next]!.index <= index) {
      out.push(toItem(listed[next]!.heading));
      next += 1;
    }
    if (index < end) out.push(rows[index]!);
  }
  return out;
}

export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: ThreadListV2Variant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

export const THREAD_SWIPE_ACTIONS = [
  "settle",
  "pin",
  "copy-thread",
  "mark-unread",
  "snooze",
] as const;

export const ThreadSwipePreferences = Schema.Struct({
  full: Schema.Literals(THREAD_SWIPE_ACTIONS),
  secondary: Schema.Literals(THREAD_SWIPE_ACTIONS),
}).check(Schema.makeFilter(({ full, secondary }) => full !== secondary));
export type ThreadSwipePreferences = typeof ThreadSwipePreferences.Type;

export const DEFAULT_THREAD_SWIPES: ThreadSwipePreferences = {
  full: "settle",
  secondary: "snooze",
};

export function hasDefaultThreadSwipes(preferences: ThreadSwipePreferences) {
  return (
    preferences.full === DEFAULT_THREAD_SWIPES.full &&
    preferences.secondary === DEFAULT_THREAD_SWIPES.secondary
  );
}

export function changeThreadSwipe(
  current: ThreadSwipePreferences,
  slot: keyof ThreadSwipePreferences,
  id: string,
): ThreadSwipePreferences {
  const action = THREAD_SWIPE_ACTIONS.find((choice) => choice === id);
  if (!action || current[slot] === action) return current;
  if (slot === "secondary") {
    return action === current.full ? current : { ...current, secondary: action };
  }
  return {
    full: action,
    secondary: action === current.secondary ? current.full : current.secondary,
  };
}

export function resolveThreadSwipeButtons(
  defaults: ReturnType<typeof resolveThreadListV2SwipeActions>,
  preferences: ThreadSwipePreferences = DEFAULT_THREAD_SWIPES,
  thread: Pick<EnvironmentThreadShell, "pinnedAt" | "latestRun" | "runtime">,
  canOperate: boolean,
  pinningSupported: boolean,
) {
  if (defaults.primary === "unsnooze" || hasDefaultThreadSwipes(preferences)) return defaults;
  function resolve(id: ThreadSwipePreferences["full"]) {
    if (id === "settle") return defaults.primary;
    if (id === "snooze") return defaults.secondary;
    if (!canOperate) return null;
    if (id === "pin") return pinningSupported ? (thread.pinnedAt == null ? "pin" : "unpin") : null;
    if (id === "mark-unread" && !threadCanMarkUnread(thread)) return null;
    return id;
  }
  // A missing primary leaves the second button tap-only.
  return {
    primary: resolve(preferences.full),
    secondary: resolve(preferences.secondary),
  } as const;
}
