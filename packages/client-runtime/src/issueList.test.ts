import type {
  EnvironmentId,
  IssueListCursors,
  IssueListEntry,
  IssueListInput,
  IssueListResult,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askMoreIssues,
  continueIssuePage,
  createIssuePageReader,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueFilterScopes,
  issueMoreFailureForHost,
  issuePageLoading,
  readIssuePages,
  type HeldIssuePage,
} from "./issueList.ts";

const environmentId = "env-1" as EnvironmentId;
const api = "api" as ProjectId;

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/api",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/api/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: api,
    projectTitle: "api",
    ...overrides,
  };
}

function answer(overrides: Partial<IssueListResult>): IssueListResult {
  return { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {}, ...overrides };
}

function hold(first: IssueListResult) {
  return holdIssuePages([[environmentId, first]], new Map()).get(environmentId)!;
}

interface PageRequest {
  readonly cursors: IssueListCursors;
  readonly signal: AbortSignal;
  readonly resolve: (page: IssueListResult | { readonly failure: string }) => void;
}

/** Continuations answered by hand, in the order they were asked for. */
function pageServer() {
  const queued: PageRequest[] = [];
  const waiting: Array<(request: PageRequest) => void> = [];
  return {
    queued,
    load: (_environmentId: EnvironmentId, cursors: IssueListCursors, signal: AbortSignal) =>
      new Promise<IssueListResult | { readonly failure: string }>((resolve) => {
        const request = { cursors, signal, resolve };
        const waiter = waiting.shift();
        if (waiter) waiter(request);
        else queued.push(request);
      }),
    next: () =>
      queued.length > 0
        ? Promise.resolve(queued.shift()!)
        : new Promise<PageRequest>((resolve) => waiting.push(resolve)),
  };
}

describe("continueIssuePage", () => {
  const failure = { projectId: api, projectTitle: "api", message: "rate limited" };
  const firstPageFailure = { projectId: "web" as ProjectId, projectTitle: "web", message: "boom" };
  const cursors = { "github.com acme/api": "c1", "linear.app ENG": "l1" };

  it("drops a continuation's error once a retry of the same cursors works", () => {
    const first = hold(answer({ errors: [firstPageFailure], nextCursors: cursors }));
    const failed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: cursors }),
      cursors,
    );
    expect(failed.errors.map((error) => error.message)).toEqual(["boom", "rate limited"]);
    // The server keeps a failed scope's cursor, so only a retry may ask for that page again.
    expect(failed.moreFailed).toBe(true);
    const retried = continueIssuePage(failed, answer({ entries: [entry({ key: "2" })] }), cursors);
    // The first page's failure has no cursor, so no continuation retried it.
    expect(retried.errors.map((error) => error.message)).toEqual(["boom"]);
    expect(retried.moreFailed).toBe(false);
  });

  it("moves only the cursors asked for and keeps the other trackers' errors", () => {
    const first = hold(answer({ nextCursors: cursors }));
    const linear = issueCursorsForHost(cursors, "linear.app");
    expect(linear).toEqual({ "linear.app ENG": "l1" });
    const linearFailed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: linear }),
      linear,
    );
    const github = issueCursorsForHost(linearFailed.nextCursors, "github.com");
    const next = continueIssuePage(
      linearFailed,
      answer({ entries: [entry({ key: "2" })], nextCursors: { "github.com acme/api": "c2" } }),
      github,
    );
    expect(next.nextCursors).toEqual({ "github.com acme/api": "c2", "linear.app ENG": "l1" });
    expect(next.errors).toEqual([failure]);
    const done = continueIssuePage(
      next,
      answer({}),
      issueCursorsForHost(next.nextCursors, "github.com"),
    );
    expect(done.nextCursors).toEqual({ "linear.app ENG": "l1" });
  });

  it("shows a failed Load more only under the tracker it asked for", () => {
    const both = { "github.com owner/repo": "g2", "linear.app team": "l2" };
    const first = hold(answer({ nextCursors: both }));
    const githubFailed = continueIssuePage(
      first,
      { failure: "GitHub page failed" },
      issueCursorsForHost(both, "github.com"),
    );
    expect(issueMoreFailureForHost(githubFailed, "github.com")).toBe("GitHub page failed");
    expect(issueMoreFailureForHost(githubFailed, "linear.app")).toBeNull();
    const linearFailed = continueIssuePage(
      githubFailed,
      { failure: "Linear page failed" },
      issueCursorsForHost(both, "linear.app"),
    );
    const linearRetried = continueIssuePage(
      linearFailed,
      answer({}),
      issueCursorsForHost(both, "linear.app"),
    );
    expect(issueMoreFailureForHost(linearRetried, "github.com")).toBe("GitHub page failed");
    expect(issueMoreFailureForHost(linearRetried, "linear.app")).toBeNull();
  });
});

describe("askMoreIssues", () => {
  it("holds another tracker's Load more until the page on its way arrives", () => {
    const cursors = { "github.com acme/api": "c1", "linear.app ENG": "l1" };
    const first = hold(answer({ nextCursors: cursors }));
    const github = askMoreIssues(first, issueCursorsForHost(cursors, "github.com"));
    expect(issuePageLoading(github, "github.com")).toBe(true);
    expect(issuePageLoading(github, "linear.app")).toBe(false);
    // The page's Load more buttons all wait on this, not only the loading tracker's.
    expect(issuePageLoading(github)).toBe(true);
    expect(askMoreIssues(github, issueCursorsForHost(cursors, "linear.app"))).toBe(github);

    const arrived = continueIssuePage(
      github,
      answer({ nextCursors: { "github.com acme/api": "c2" } }),
      issueCursorsForHost(cursors, "github.com"),
    );
    expect(issuePageLoading(arrived)).toBe(false);
    const linear = askMoreIssues(arrived, issueCursorsForHost(arrived.nextCursors, "linear.app"));
    expect(issuePageLoading(linear, "linear.app")).toBe(true);
  });
});

describe("holdIssuePages", () => {
  it("keeps the loaded pages when a refresh after a ticket action changes the first page", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const continued = continueIssuePage(
      hold(first),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #1 moves it to the top of the first page the refresh reads.
    const refreshed = answer({
      entries: [entry({ key: "1", updatedAt: "2026-10-02T00:00:00.000Z" }), entry({ key: "3" })],
      nextCursors: cursors,
    });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toContain("2");
  });

  it("starts over when the list's filters change", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = holdIssuePages(
      [[environmentId, answer({ entries: [entry({ key: "3" })], nextCursors: cursors })]],
      new Map(),
      [{ environmentId, input: { state: "open" } }],
    ).get(environmentId)!;
    const continued = continueIssuePage(first, answer({ entries: [entry({ key: "2" })] }), cursors);
    const closed = answer({ entries: [entry({ key: "1" })], nextCursors: cursors });
    const held = holdIssuePages([[environmentId, closed]], new Map([[environmentId, continued]]), [
      { environmentId, input: { state: "closed" } },
    ]).get(environmentId)!;
    expect(held.entries.map((issue) => issue.key)).toEqual(["1"]);
    expect(held.nextCursors).toEqual(cursors);
  });

  it("keeps an environment's pages when another environment joins the listing", () => {
    const cursors = { "github.com acme/api": "page-2" };
    const first = answer({ entries: [entry({ key: "3" })], nextCursors: cursors });
    const own = { environmentId, input: { state: "open" } } as const;
    const continued = continueIssuePage(
      holdIssuePages([[environmentId, first]], new Map(), [own]).get(environmentId)!,
      answer({ entries: [entry({ key: "2" })] }),
      cursors,
    );
    const other = "env-2" as EnvironmentId;
    const held = holdIssuePages(
      [
        [environmentId, first],
        [other, answer({})],
      ],
      new Map([[environmentId, continued]]),
      [own, { environmentId: other, input: { state: "open" } }],
    );
    expect(held.get(environmentId)).toBe(continued);
  });

  it("reads the loaded pages again, dropping a continuation ticket closed out of an open list", async () => {
    const cursors = { "github.com acme/api": "page-2" };
    const firstPage = [entry({ key: "4" }), entry({ key: "3" })];
    const continued = continueIssuePage(
      hold(answer({ entries: firstPage, nextCursors: cursors })),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #2 leaves the open first page as it was.
    const refreshed = answer({ entries: firstPage, nextCursors: cursors });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    ).get(environmentId)!;
    expect(held.rereading).toBe(refreshed);
    const asked: unknown[] = [];
    const reread = await readIssuePages(held, async (next) => {
      asked.push(next);
      return answer({ entries: [entry({ key: "1" })] });
    });
    expect(asked).toEqual([cursors]);
    expect(reread.entries.map((issue) => issue.key)).toEqual(["4", "3", "1"]);
    expect(reread.nextCursors).toEqual({});
    expect(
      holdIssuePages([[environmentId, refreshed]], new Map([[environmentId, reread]])).get(
        environmentId,
      ),
    ).toBe(reread);
  });

  it("stops reading once cancelled", async () => {
    const page2 = { "github.com acme/api": "page-2" };
    const page3 = { "github.com acme/api": "page-3" };
    const continued = continueIssuePage(
      continueIssuePage(
        hold(answer({ nextCursors: page2 })),
        answer({ entries: [entry({ key: "2" })], nextCursors: page3 }),
        page2,
      ),
      answer({ entries: [entry({ key: "1" })] }),
      page3,
    );
    const refreshed = answer({ nextCursors: page2 });
    const held = holdIssuePages(
      [[environmentId, refreshed]],
      new Map([[environmentId, continued]]),
    );
    const server = pageServer();
    const cancel = new AbortController();
    const reading = readIssuePages(
      held.get(environmentId)!,
      (cursors) => server.load(environmentId, cursors, cancel.signal),
      cancel.signal,
    );
    const request = await server.next();
    cancel.abort();
    request.resolve(answer({ entries: [entry({ key: "2" })], nextCursors: page3 }));
    await reading;
    expect(server.queued).toEqual([]);
  });
});

describe("createIssuePageReader", () => {
  it("keeps the newest refresh when an older reread answers after it", async () => {
    const cursors = { "github.com acme/api": "page-2" };
    const continued = continueIssuePage(
      hold(answer({ entries: [entry({ key: "4" }), entry({ key: "3" })], nextCursors: cursors })),
      answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }),
      cursors,
    );
    // Closing #4, then #3: B still pages, C fits on one page.
    const b = answer({ entries: [entry({ key: "3" }), entry({ key: "2" })], nextCursors: cursors });
    const c = answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] });
    let pages: ReadonlyMap<EnvironmentId, HeldIssuePage> = new Map([[environmentId, continued]]);
    const reader = createIssuePageReader();
    let committed: () => void = () => {};
    const commit = (id: EnvironmentId, page: HeldIssuePage) => {
      pages = new Map(pages).set(id, page);
      committed();
    };
    const server = pageServer();
    reader.sync(holdIssuePages([[environmentId, b]], pages), server.load, commit);
    const readB = await server.next();
    await new Promise<void>((resolve) => {
      committed = resolve;
      reader.sync(holdIssuePages([[environmentId, c]], pages), server.load, commit);
    });
    expect(readB.signal.aborted).toBe(true);
    readB.resolve(answer({ entries: [entry({ key: "1" })] }));
    const held = holdIssuePages([[environmentId, c]], pages).get(environmentId)!;
    expect(held.rereading).toBeNull();
    expect(held.entries.map((issue) => issue.key)).toEqual(["2", "1"]);
  });

  it("folds a Load more still loading into the reread a refresh starts", async () => {
    const page2 = { "github.com acme/api": "page-2" };
    const page3 = { "github.com acme/api": "page-3" };
    const first = answer({
      entries: [entry({ key: "6" }), entry({ key: "5" })],
      nextCursors: page2,
    });
    let pages: ReadonlyMap<EnvironmentId, HeldIssuePage> = new Map([
      [
        environmentId,
        continueIssuePage(
          hold(first),
          answer({ entries: [entry({ key: "4" }), entry({ key: "3" })], nextCursors: page3 }),
          page2,
        ),
      ],
    ]);
    let commits = 0;
    let committed: () => void = () => {};
    const commit = (id: EnvironmentId, page: HeldIssuePage) => {
      pages = new Map(pages).set(id, page);
      commits++;
      committed();
    };
    const server = pageServer();
    const reader = createIssuePageReader();

    const shown = holdIssuePages([[environmentId, first]], pages).get(environmentId)!;
    pages = new Map(pages).set(environmentId, askMoreIssues(shown, shown.nextCursors));
    reader.sync(holdIssuePages([[environmentId, first]], pages), server.load, commit);
    const loadMore = await server.next();
    expect(loadMore.cursors).toEqual(page3);

    // Closing #6 refreshes the first page while page 3 is still on its way.
    const refreshed = answer({
      entries: [entry({ key: "5" }), entry({ key: "4" })],
      nextCursors: page2,
    });
    const rereading = holdIssuePages([[environmentId, refreshed]], pages).get(environmentId)!;
    expect(issuePageLoading(rereading)).toBe(true);
    expect(askMoreIssues(rereading, rereading.nextCursors)).toBe(rereading);
    reader.sync(new Map([[environmentId, rereading]]), server.load, commit);
    expect(loadMore.signal.aborted).toBe(true);
    loadMore.resolve(answer({ entries: [entry({ key: "2" }), entry({ key: "1" })] }));

    const second = await server.next();
    expect(second.cursors).toEqual(page2);
    second.resolve(
      answer({ entries: [entry({ key: "3" }), entry({ key: "2" })], nextCursors: page3 }),
    );
    const third = await server.next();
    expect(third.cursors).toEqual(page3);
    await new Promise<void>((resolve) => {
      committed = resolve;
      third.resolve(answer({ entries: [entry({ key: "1" })] }));
    });

    const held = holdIssuePages([[environmentId, refreshed]], pages).get(environmentId)!;
    expect(commits).toBe(1);
    expect(issuePageLoading(held)).toBe(false);
    expect(held.entries.map((issue) => issue.key)).toEqual(["5", "4", "3", "2", "1"]);
  });

  it("cancels a read when its listing changes, its environment leaves, or the list closes", async () => {
    const page2 = { "github.com acme/api": "page-2" };
    const asking = (input: IssueListInput) => {
      const shown = holdIssuePages([[environmentId, answer({ nextCursors: page2 })]], new Map(), [
        { environmentId, input },
      ]).get(environmentId)!;
      return new Map([[environmentId, askMoreIssues(shown, page2)]]);
    };
    const server = pageServer();
    const reader = createIssuePageReader();
    const commit = () => expect.unreachable("a cancelled read committed");

    reader.sync(asking({ state: "open" }), server.load, commit);
    const filtered = await server.next();
    reader.sync(asking({ state: "closed" }), server.load, commit);
    expect(filtered.signal.aborted).toBe(true);

    const left = await server.next();
    reader.sync(new Map(), server.load, commit);
    expect(left.signal.aborted).toBe(true);

    reader.sync(asking({ state: "open" }), server.load, commit);
    const closed = await server.next();
    reader.stop();
    expect(closed.signal.aborted).toBe(true);
  });
});

describe("issueFilterScopes", () => {
  const tracker = (overrides: Partial<IssueTrackerSummary>): IssueTrackerSummary =>
    ({
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
      ...overrides,
    }) as IssueTrackerSummary;
  const linearRow = entry({
    key: "ENG-1",
    tracker: "linear" as IssueTrackerKind,
    host: "linear.app",
    scope: "ENG",
  });

  it("offers a bound standalone tracker's scope, named by the rows it listed", () => {
    const held = new Map([
      [
        environmentId,
        hold(
          answer({
            trackers: [tracker({})],
            entries: [linearRow, { ...linearRow, key: "ENG-2" }],
          }),
        ),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([
      {
        environmentId,
        input: { projectId: api, tracker: "linear", host: "linear.app", scope: "ENG" },
      },
    ]);
    // Another machine's Linear workspace can have a team with the same key.
    const other = "env-2" as EnvironmentId;
    held.set(other, hold(answer({ trackers: [tracker({})], entries: [linearRow] })));
    expect(issueFilterScopes(held, []).map((scope) => scope.environmentId)).toEqual([
      environmentId,
      other,
    ]);
  });

  it("offers a bound tracker's scope the answer names when a search matches nothing", () => {
    const scope = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const held = new Map([
      [environmentId, hold(answer({ trackers: [tracker({})], entries: [], scopes: [scope] }))],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([{ environmentId, input: scope }]);
  });

  it("offers the same team key of two Linear accounts as two scopes", () => {
    const first = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const second = hold(
      answer({
        trackers: [tracker({})],
        scopes: [first, { ...first, projectId: "home" as ProjectId }],
      }),
    );
    const other = hold(
      answer({ trackers: [tracker({})], scopes: [{ ...first, projectId: "o" as ProjectId }] }),
    );
    // Older servers name no scopes; their rows stand in, once per team on that server.
    const older = hold(
      answer({ trackers: [tracker({})], entries: [linearRow, { ...linearRow, key: "ENG-2" }] }),
    );
    const count = (...pages: ReadonlyArray<ReturnType<typeof hold>>) =>
      issueFilterScopes(
        new Map(pages.map((page, index) => [`env-${index}` as EnvironmentId, page])),
        [],
      ).length;
    expect([count(second), count(second, other), count(other, second)]).toEqual([2, 3, 3]);
    expect([count(older), count(older, second), count(second, older)]).toEqual([1, 3, 3]);
  });

  it("keeps each environment's own scope when another reaches the same repository", () => {
    const github = tracker({ tracker: "github" as IssueTrackerKind, host: "github.com" });
    const repositoryScope = {
      projectId: api,
      tracker: "github" as IssueTrackerKind,
      host: "github.com",
      scope: "acme/api",
    };
    const other = "env-2" as EnvironmentId;
    // env-2 names the scope only in its answer, as when its client has no repository identity
    // yet; its labels must still be offered if env-1's read fails.
    const held = new Map([
      [environmentId, hold(answer({ trackers: [github] }))],
      [other, hold(answer({ trackers: [github], scopes: [repositoryScope] }))],
    ]);
    const projects = [
      {
        id: api,
        environmentId,
        repositoryIdentity: {
          canonicalKey: "github.com/acme/api",
          provider: "github",
          displayName: "acme/api",
          owner: "acme",
          name: "api",
        },
      },
    ] as never;
    expect(issueFilterScopes(held, projects).map((scope) => scope.environmentId)).toEqual([
      environmentId,
      other,
    ]);
  });

  it("skips a tracker that cannot be read", () => {
    const held = new Map([
      [
        environmentId,
        hold(answer({ trackers: [tracker({ configured: false })], entries: [linearRow] })),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([]);
  });
});

describe("groupIssues", () => {
  it("lists an issue once when two environments hold the same repository", () => {
    const github = {
      tracker: "github",
      host: "github.com",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const page = answer({
      trackers: [github],
      entries: [entry({ key: "1" }), entry({ key: "2" })],
    });
    const held = holdIssuePages(
      [
        [environmentId, page],
        [
          "env-2" as EnvironmentId,
          answer({
            ...page,
            entries: page.entries.map((row) => ({ ...row, projectId: "other" as ProjectId })),
          }),
        ],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.displayKey)).toEqual(["#1", "#2"]);
  });

  it("shows a repository's errors once when two environments hold it", () => {
    const github = {
      tracker: "github",
      host: "github.com",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const failing = (projectId: ProjectId) =>
      answer({
        trackers: [github],
        // A fork fails its own and its upstream's scope separately.
        errors: [
          { projectId, projectTitle: "api (me/api)", message: "Repository not found." },
          { projectId, projectTitle: "api (acme/api)", message: "Repository not found." },
        ],
      });
    const other = "env-2" as EnvironmentId;
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/api",
      provider: "github",
      displayName: "acme/api",
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@github.com:acme/api" },
    };
    const held = holdIssuePages(
      [
        [environmentId, failing(api)],
        [other, failing("other" as ProjectId)],
      ],
      new Map(),
    );
    const projects = [
      { id: api, environmentId, repositoryIdentity },
      { id: "other", environmentId: other, repositoryIdentity },
    ] as never;
    const [group] = groupIssues(held, "", projects);
    expect(group!.errors.map((error) => `${error.projectTitle}: ${error.message}`)).toEqual([
      "api (me/api): Repository not found.",
      "api (acme/api): Repository not found.",
    ]);
  });

  it("keeps same-keyed issues from two Linear workspaces apart", () => {
    const linear = {
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const inWorkspace = (workspace: string) =>
      answer({
        trackers: [linear],
        entries: [
          entry({
            tracker: "linear" as IssueTrackerKind,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-1",
            url: `https://linear.app/${workspace}/issue/ENG-1`,
          }),
        ],
      });
    const held = holdIssuePages(
      [
        [environmentId, inWorkspace("acme")],
        ["env-2" as EnvironmentId, inWorkspace("globex")],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.url)).toEqual([
      "https://linear.app/acme/issue/ENG-1",
      "https://linear.app/globex/issue/ENG-1",
    ]);
  });
});
