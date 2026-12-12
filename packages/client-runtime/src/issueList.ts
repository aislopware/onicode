import type {
  EnvironmentId,
  IssueListCursors,
  IssueListEntry,
  IssueListProjectError,
  IssueListResult,
  IssueListSort,
  IssueScopeRef,
  IssueTrackerSummary,
  ProjectId,
  SourceControlProviderKind,
} from "@onicode/contracts";

import { splitsSurrogatePair } from "@onicode/shared/assistantCitations";
import { pullRequestFilterProjects } from "./pullRequestProjectFilter.ts";
import { mergeIssueListPage, type IssueListTarget } from "./state/issues.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject } from "./state/shell.ts";

export interface EnvironmentIssueEntry extends IssueListEntry {
  readonly environmentId: EnvironmentId;
}

/** Rows from every environment that answered, with any continuation pages laid over them. */
export interface HeldIssuePage {
  /** Which listing (the environment's own filters) the pages belong to; another starts over. */
  readonly list: string;
  readonly answer: IssueListResult;
  readonly entries: ReadonlyArray<IssueListEntry>;
  readonly errors: ReadonlyArray<IssueListProjectError>;
  /** What continuations reported, each beside the cursors it was asked to carry on. */
  readonly moreErrors: ReadonlyArray<{
    readonly asked: ReadonlyArray<string>;
    readonly errors: ReadonlyArray<IssueListProjectError>;
  }>;
  readonly nextCursors: IssueListCursors;
  /** Why the last "Load more" failed, until a retry succeeds or a new first page arrives. */
  readonly moreFailure: string | null;
  /** Why "Load more" last failed for each cursor it asked for, so only that tracker says so. */
  readonly moreFailures: Readonly<Record<string, string>>;
  /** The last "Load more" failed, whole or for a scope that keeps its cursor: only a retry asks again. */
  readonly moreFailed: boolean;
  /** How many pages "Load more" laid over the first page, per cursor. */
  readonly depth: Readonly<Record<string, number>>;
  /** How deep "Load more" asked to read, per cursor: past `depth` while a page is on its way. */
  readonly goal: Readonly<Record<string, number>>;
  /** A newer first page these rows are being read again under. */
  readonly rereading: IssueListResult | null;
}

type IssuePageAnswer = IssueListResult | { readonly failure: string };

export function issueTrackerKey(tracker: Pick<IssueTrackerSummary, "tracker" | "host">): string {
  return `${tracker.tracker} ${tracker.host.toLowerCase()}`;
}

function freshIssuePage(answer: IssueListResult, list: string): HeldIssuePage {
  return {
    list,
    answer,
    entries: answer.entries,
    errors: answer.errors,
    moreErrors: [],
    nextCursors: answer.nextCursors,
    moreFailure: null,
    moreFailures: {},
    moreFailed: false,
    depth: {},
    goal: {},
    rereading: null,
  };
}

/**
 * Continuations are laid over the first page they continue. A new first page of the same list
 * keeps showing the pages held, marked `rereading`, until `readIssuePages` has read as deep again
 * under it; another list starts over. Each environment's list is its own target's input, so one
 * joining, leaving or changing its filters leaves the others' pages alone.
 */
export function holdIssuePages(
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  pages: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  targets: ReadonlyArray<IssueListTarget> = [],
): ReadonlyMap<EnvironmentId, HeldIssuePage> {
  const next = new Map<EnvironmentId, HeldIssuePage>();
  for (const [environmentId, answer] of answers) {
    const input = targets.find((target) => target.environmentId === environmentId)?.input;
    const list = input === undefined ? "" : JSON.stringify(input);
    const previous = pages.get(environmentId);
    next.set(
      environmentId,
      previous?.list !== list
        ? freshIssuePage(answer, list)
        : previous.answer === answer
          ? previous
          : Object.keys(previous.goal).length > 0
            ? { ...previous, rereading: answer }
            : freshIssuePage(answer, list),
    );
  }
  return next;
}

/** Whether a read for the page is under way: a newer first page, or a page "Load more" asked for. */
export function issuePageLoading(page: HeldIssuePage, host?: string): boolean {
  if (page.rereading !== null) return true;
  return Object.keys(page.nextCursors).some(
    (key) =>
      (host === undefined || key.startsWith(`${host} `)) &&
      (page.depth[key] ?? 0) < (page.goal[key] ?? 0),
  );
}

/** Asks for one more page of `cursors`, which `createIssuePageReader` reads. */
export function askMoreIssues(page: HeldIssuePage, cursors: IssueListCursors): HeldIssuePage {
  const keys = Object.keys(cursors).filter((key) => key in page.nextCursors);
  if (keys.length === 0 || issuePageLoading(page)) return page;
  return {
    ...page,
    moreFailure: null,
    moreFailures: Object.fromEntries(
      Object.entries(page.moreFailures).filter(([key]) => !keys.includes(key)),
    ),
    goal: {
      ...page.goal,
      ...Object.fromEntries(keys.map((key) => [key, (page.depth[key] ?? 0) + 1])),
    },
  };
}

/**
 * Reads what the page owes: the pages "Load more" asked for, under a newer first page read again
 * as deep as they had reached, so they show what changed.
 */
export async function readIssuePages(
  page: HeldIssuePage,
  load: (cursors: IssueListCursors) => Promise<IssuePageAnswer>,
  signal?: AbortSignal,
): Promise<HeldIssuePage> {
  let next =
    page.rereading === null
      ? page
      : { ...freshIssuePage(page.rereading, page.list), goal: page.goal };
  for (;;) {
    const asked = Object.fromEntries(
      Object.entries(next.nextCursors).filter(
        ([key]) => (next.depth[key] ?? 0) < (next.goal[key] ?? 0),
      ),
    );
    if (Object.keys(asked).length === 0 || signal?.aborted) return next;
    next = continueIssuePage(next, await load(asked), asked);
    if (next.moreFailure !== null) return next;
  }
}

/**
 * Runs one read per environment whose held page owes one, and commits what it read. A newer
 * first page, another list, the environment leaving or `stop` cancels the read, so a page
 * "Load more" had on its way is read again under the newer first page instead of lost.
 */
export function createIssuePageReader() {
  const running = new Map<
    EnvironmentId,
    { readonly list: string; readonly answer: IssueListResult; readonly cancel: AbortController }
  >();
  const cancel = (environmentId: EnvironmentId) => {
    running.get(environmentId)?.cancel.abort();
    running.delete(environmentId);
  };
  return {
    sync(
      held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
      load: (
        environmentId: EnvironmentId,
        cursors: IssueListCursors,
        signal: AbortSignal,
      ) => Promise<IssuePageAnswer>,
      commit: (environmentId: EnvironmentId, page: HeldIssuePage) => void,
    ) {
      for (const environmentId of running.keys()) {
        if (!held.has(environmentId)) cancel(environmentId);
      }
      for (const [environmentId, page] of held) {
        if (!issuePageLoading(page)) {
          cancel(environmentId);
          continue;
        }
        const answer = page.rereading ?? page.answer;
        const current = running.get(environmentId);
        if (current?.list === page.list && current.answer === answer) continue;
        cancel(environmentId);
        const read = { list: page.list, answer, cancel: new AbortController() };
        running.set(environmentId, read);
        const { signal } = read.cancel;
        void readIssuePages(page, (cursors) => load(environmentId, cursors, signal), signal).then(
          (next) => {
            if (running.get(environmentId) !== read) return;
            running.delete(environmentId);
            commit(environmentId, next);
          },
        );
      }
    },
    stop() {
      for (const environmentId of running.keys()) cancel(environmentId);
    },
  };
}

/** The cursors of one tracker host, so its "Load more" leaves the other trackers where they are. */
export function issueCursorsForHost(cursors: IssueListCursors, host: string): IssueListCursors {
  return Object.fromEntries(Object.entries(cursors).filter(([key]) => key.startsWith(`${host} `)));
}

export function issueMoreFailureForHost(page: HeldIssuePage, host: string): string | null {
  return Object.entries(issueCursorsForHost(page.moreFailures, host))[0]?.[1] ?? null;
}

/**
 * Lays the next page over the rows held; a failure keeps them and says why. `asked` is the
 * cursors the page was asked to carry on: only those move, and what an earlier continuation
 * reported for any of them is replaced, so a retry that works takes its error away.
 */
export function continueIssuePage(
  page: HeldIssuePage,
  next: IssuePageAnswer,
  asked: IssueListCursors = page.nextCursors,
): HeldIssuePage {
  // A failed page is no longer owed; "Retry" asks for it again.
  if ("failure" in next) {
    const failed = Object.fromEntries(Object.keys(asked).map((key) => [key, next.failure]));
    const moreFailures = { ...page.moreFailures, ...failed };
    return { ...page, moreFailure: next.failure, moreFailures, moreFailed: true, goal: page.depth };
  }
  const moreErrors = page.moreErrors.filter((more) => !more.asked.some((key) => key in asked));
  if (next.errors.length > 0) moreErrors.push({ asked: Object.keys(asked), errors: next.errors });
  const depth = {
    ...page.depth,
    ...Object.fromEntries(Object.keys(asked).map((key) => [key, (page.depth[key] ?? 0) + 1])),
  };
  return {
    list: page.list,
    answer: page.answer,
    entries: mergeIssueListPage(page.entries, next.entries),
    errors: [...page.answer.errors, ...moreErrors.flatMap((more) => more.errors)],
    moreErrors,
    nextCursors: {
      ...Object.fromEntries(Object.entries(page.nextCursors).filter(([key]) => !(key in asked))),
      ...next.nextCursors,
    },
    moreFailure: null,
    moreFailures: Object.fromEntries(
      Object.entries(page.moreFailures).filter(([key]) => !(key in asked)),
    ),
    // A scope that failed keeps its cursor, so the page failed even though the request answered.
    moreFailed: next.errors.length > 0,
    depth,
    goal: {
      ...page.goal,
      ...Object.fromEntries(
        Object.entries(depth).filter(([key, reached]) => reached > (page.goal[key] ?? 0)),
      ),
    },
    rereading: page.rereading,
  };
}

/** Newest first by the date the trackers were asked to sort on, so merged rows keep that order. */
export function issueOrder(sort: IssueListSort) {
  const date = (issue: IssueListEntry) =>
    Date.parse(sort === "created" ? issue.createdAt : issue.updatedAt);
  return (left: IssueListEntry, right: IssueListEntry) => date(right) - date(left);
}

export function groupIssues(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  query: string,
  projects: ReadonlyArray<EnvironmentProject>,
  sort: IssueListSort = "updated",
) {
  const byTracker = new Map<
    string,
    {
      tracker: IssueTrackerSummary;
      rows: EnvironmentIssueEntry[];
      errors: Array<{ projectTitle: string; message: string; environmentId: EnvironmentId }>;
      more: EnvironmentId[];
    }
  >();
  const listed = new Set<string>();
  const reported = new Map<string, EnvironmentId>();
  const needle = query.toLowerCase();
  for (const [environmentId, page] of held) {
    for (const tracker of page.answer.trackers) {
      const key = issueTrackerKey(tracker);
      if (!byTracker.has(key)) byTracker.set(key, { tracker, rows: [], errors: [], more: [] });
      const group = byTracker.get(key)!;
      if (!group.tracker.configured && tracker.configured) group.tracker = tracker;
      if (Object.keys(page.nextCursors).some((c) => c.startsWith(`${tracker.host} `)))
        group.more.push(environmentId);
    }
    for (const entry of page.entries) {
      const key = issueTrackerKey(entry);
      const group = byTracker.get(key);
      if (!group) continue;
      // A tracker that cannot search is narrowed here instead.
      if (
        needle.length > 0 &&
        group.tracker.capabilities?.search !== true &&
        !entry.title.toLowerCase().includes(needle) &&
        !entry.displayKey.toLowerCase().includes(needle)
      )
        continue;
      // Environments holding the same repository answer the same issue; the first one keeps it.
      if (listed.has(entry.url)) continue;
      listed.add(entry.url);
      group.rows.push({ ...entry, environmentId });
    }
    for (const error of page.errors) {
      const project = projects.find(
        (p) => p.environmentId === environmentId && p.id === error.projectId,
      );
      const kind = project?.repositoryIdentity?.provider as SourceControlProviderKind | undefined;
      const host = kind
        ? sourceControlClients.changeRequestHost(project?.repositoryIdentity, kind)
        : null;
      const group =
        (host ? byTracker.get(`${kind} ${host.toLowerCase()}`) : undefined) ??
        [...byTracker.values()][0];
      const repository = project?.repositoryIdentity?.canonicalKey ?? error.projectTitle;
      const reportedKey = `${repository}\n${error.message}`;
      const reportedBy = reported.get(reportedKey) ?? environmentId;
      // One environment can fail a repository's scopes separately (a fork and its upstream).
      if (!group || reportedBy !== environmentId) continue;
      reported.set(reportedKey, environmentId);
      group.errors.push({ ...error, environmentId });
    }
  }
  for (const group of byTracker.values()) group.rows.sort(issueOrder(sort));
  return [...byTracker.values()].sort((a, b) =>
    issueTrackerKey(a.tracker).localeCompare(issueTrackerKey(b.tracker)),
  );
}

/** The scopes whose labels and people a list filter offers, each reached through one project. */
export function issueFilterScopes(
  held: ReadonlyMap<EnvironmentId, HeldIssuePage>,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const scopes: Array<{ readonly environmentId: EnvironmentId; readonly input: IssueScopeRef }> =
    [];
  // Two accounts may both have an ENG team, so a bound tracker's scopes are not deduplicated
  // against each other, only against the server's repository scopes and older servers' rows.
  const fromRepository = new Set<IssueScopeRef>();
  for (const [environmentId, page] of held) {
    for (const project of projects) {
      if (project.environmentId !== environmentId) continue;
      for (const { tracker: kind, host, scope } of sourceControlClients.issueBindings(
        project.repositoryIdentity,
      )) {
        const tracker = page.answer.trackers.find(
          (t) => String(t.tracker) === kind && t.host.toLowerCase() === host.toLowerCase(),
        );
        if (!tracker?.configured || tracker.capabilities === null) continue;
        if (
          scopes.some(
            (s) =>
              s.environmentId === environmentId &&
              s.input.tracker === tracker.tracker &&
              s.input.scope.toLowerCase() === scope.toLowerCase() &&
              s.input.host === host,
          )
        )
          continue;
        const input = { projectId: project.id, tracker: tracker.tracker, host, scope };
        fromRepository.add(input);
        scopes.push({ environmentId, input });
      }
    }
    // A tracker bound in settings (a Linear team) is no repository's; the answer names its scope,
    // matched or not. Older servers do not, so their rows stand in.
    const covered: ReadonlyArray<IssueScopeRef> =
      page.answer.scopes ??
      page.entries.map(({ projectId, tracker, host, scope }) => ({
        projectId,
        tracker,
        host,
        scope,
      }));
    for (const input of covered) {
      const host = input.host?.toLowerCase();
      const tracker = page.answer.trackers.find(
        (t) => t.tracker === input.tracker && t.host.toLowerCase() === host,
      );
      if (!tracker?.configured) continue;
      if (!tracker.capabilities?.labels && !tracker.capabilities?.assignees) continue;
      // An answer names each scope once per account; rows standing in for one repeat. Each
      // environment keeps its own, so one whose read fails does not hide another's.
      if (
        scopes.some(
          (s) =>
            s.environmentId === environmentId &&
            s.input.tracker === input.tracker &&
            (fromRepository.has(s.input) || page.answer.scopes === undefined) &&
            s.input.scope.toLowerCase() === input.scope.toLowerCase() &&
            s.input.host?.toLowerCase() === host,
        )
      )
        continue;
      scopes.push({ environmentId, input });
    }
  }
  return scopes;
}
/** The issue list's label and assignee filters, shared by the list and its filter pickers. */
export interface IssueListFilters {
  readonly labels: ReadonlyArray<string>;
  /** Kept with the name the picker showed, so the chip can say who without the candidates. */
  readonly assignee: { readonly login: string; readonly name: string | null } | null;
}

/** The picks the listed scopes no longer offer, which a picker still lists so they can be removed. */
export function unofferedIssueFilters(
  filters: IssueListFilters,
  offered: {
    readonly labels: ReadonlyArray<{ readonly name: string }>;
    readonly assignees: ReadonlyArray<{ readonly login: string }>;
  },
): IssueListFilters {
  const login = filters.assignee?.login;
  return {
    labels: filters.labels.filter((name) => !offered.labels.some((label) => label.name === name)),
    assignee: offered.assignees.some((actor) => actor.login === login) ? null : filters.assignee,
  };
}

/** A single project selected in an issue list's project filter. */
export interface IssueProjectFilter {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

type IssueFilterProject = Parameters<typeof pullRequestFilterProjects>[0][number];

export function issueProjectChoiceKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return JSON.stringify([environmentId, projectId]);
}

/**
 * One choice per project on an issues-capable environment: projects on one repository can read
 * different Linear or Jira bindings, and scratch projects stay since Settings can bind one.
 */
export function issueProjectChoices<Project extends IssueFilterProject>(
  projects: ReadonlyArray<Project>,
  input: {
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly servesIssues: (environmentId: EnvironmentId) => boolean;
    readonly selected?: IssueProjectFilter | null | undefined;
  },
) {
  const isSelected = (project: Project) =>
    project.id === input.selected?.projectId &&
    project.environmentId === input.selected?.environmentId;
  return pullRequestFilterProjects(
    projects
      .filter((project) => input.servesIssues(project.environmentId) || isSelected(project))
      .map((project) => ({ ...project, repositoryIdentity: null })),
    input.environmentLabels,
  );
}

/** A pasted wall of text searches by its start rather than failing the server's 200-unit limit. */
export function issueSearchQuery(typed: string): string {
  const trimmed = typed.trim();
  return trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200).trim();
}
