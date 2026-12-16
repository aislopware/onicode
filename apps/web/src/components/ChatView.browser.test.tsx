import { createMemoryHistory } from "@tanstack/react-router";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@onicode/client-runtime/connection";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@onicode/client-runtime/environment";
import {
  IssueTrackerKind,
  ORCHESTRATION_V2_WS_METHODS,
  SourceControlProviderKind,
  ThreadId,
  WS_METHODS,
  type IssueDetail,
  type IssueSummary,
  type IssueRef,
  type OrchestrationV2ThreadLaunchInput,
  type ThreadIssueLink,
} from "@onicode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@onicode/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import { useCommandPaletteThreadActions } from "~/components/CommandPaletteThreadActions";
import { I18nProvider } from "~/i18n/I18nProvider";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import {
  composerTargetKey,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { environmentCatalog } from "~/connection/catalog";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { createNewThreadHandler } from "~/hooks/useHandleNewThread";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
// Without the app styles the composer overlay sits in flow, so its height loops the timeline.
import "~/index.css";
import { writePromptStashStorageForTest } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  emitProjectRepositoryIdentity,
  emitShellThread,
  installFakeEnvironment,
  projectionOf,
  rejectPendingCommand,
  threadFamily,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, disposeWithTest, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/**
 * Accepts every attachment upload without sending its bytes, until disposed. Each waits for
 * `gate`, when given, before it lands.
 */
function acceptAttachmentUploads(gate?: () => Promise<void>): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    const land = () => this.dispatchEvent(new ProgressEvent("load"));
    if (gate) void gate().then(land);
    else queueMicrotask(land);
  });
  return disposeWithTest(() => {
    send.mockRestore();
    status.mockRestore();
    mint[Symbol.dispose]();
    verify[Symbol.dispose]();
  });
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
function holdRpc<TInput = unknown>(method: string, end: Effect.Effect<unknown, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markCalled = () => {};
  const called = new Promise<void>((resolve) => {
    markCalled = resolve;
  });
  const calls: Array<TInput> = [];
  const answer = answerRpc(method, (input) => {
    calls.push(input as TInput);
    markCalled();
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { called, calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/environments/primary/target"), async (original) => {
  const [actual, { fakePrimaryEnvironmentTarget }] = await Promise.all([
    original(),
    import("../../test/fakeEnvironment"),
  ]);
  return {
    ...actual,
    readPrimaryEnvironmentTarget: fakePrimaryEnvironmentTarget,
    resolvePrimaryEnvironmentHttpUrl: (pathname: string) =>
      new URL(pathname, fakePrimaryEnvironmentTarget().httpBaseUrl).toString(),
  };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  const workspace = "example";
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: `https://linear.app/${workspace}/issue/WEB-123/add-keyboard-support`,
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "#123",
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: `https://linear.app/${workspace}/issue/WEB-124/keep-tabs-visible`,
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    {
      ...linked,
      issues: [issue],
      pullRequests: [
        {
          host: "github.com",
          repository: "aislopware/onicode",
          number: 124,
          url: "https://github.com/aislopware/onicode/pull/124",
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  const liveDetail = {
    ...issue,
    title: liveTitle,
    author: { login: "sam", name: null, avatarUrl: null },
    state: { category: "open", name: "Open" },
    createdAt: issue.linkedAt,
    updatedAt: issue.linkedAt,
    closedAt: null,
    assignees: ["Alex Chen", "Jules Park", "Maya Ito", "Kit Ross"].map((name) => ({
      login: name.split(" ")[0]!.toLowerCase(),
      name,
      avatarUrl: null,
    })),
    labels: [],
    commentCount: 3,
    projectTitle: "render",
    writable: false,
    capabilities: {
      create: false,
      edit: false,
      comment: false,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: false,
      search: false,
    },
    viewerPermissions: {
      setState: false,
      comment: false,
      edit: false,
      labels: false,
      assignees: false,
    },
    states: [],
    viewer: null,
    body: Array.from({ length: 40 }, (_, index) => `Reproduction step ${index + 1}`).join("\n\n"),
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [
      {
        repository: "aislopware/onicode",
        number: 124,
        url: "https://github.com/aislopware/onicode/pull/124",
        title: "Fix keyboard shortcuts",
        state: "open",
        isDraft: false,
        closesIssue: false,
      },
    ],
  } satisfies IssueDetail;
  const completedDetail = {
    ...liveDetail,
    key: completed.key,
    displayKey: completed.displayKey,
    url: completed.url,
    title: completed.title,
    state: { category: "closed", closeReason: "completed", name: "Done" },
    assignees: [],
    capabilities: { ...liveDetail.capabilities, linkedPullRequests: false },
    body: "",
    linkedPullRequests: [],
  } satisfies IssueDetail;
  const detailFor = (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...readRef, key: isCompleted ? completed.key : issue.key });
    return isCompleted ? completedDetail : liveDetail;
  };
  // Rows read the light summary; the panel the row opens reads the detail. Both keep the
  // workspace the linked URL names, so another workspace's WEB-123 is never read in its place.
  const readRef = { ...issueRef, workspace };
  using _summary = answerRpc(WS_METHODS.issuesSummary, (input: IssueRef) => {
    const read = detailFor(input);
    const summary: IssueSummary = {
      tracker: read.tracker,
      host: read.host,
      scope: read.scope,
      key: read.key,
      displayKey: read.displayKey,
      title: read.title,
      url: read.url,
      author: read.author,
      state: read.state,
      createdAt: read.createdAt,
      updatedAt: read.updatedAt,
      closedAt: read.closedAt,
      assignees: read.assignees,
      labels: read.labels,
      commentCount: read.commentCount,
    };
    return Effect.succeed(summary);
  });
  let panelOpened = false;
  const detailKeys: Array<string> = [];
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    detailKeys.push(input.key);
    // Only the issue panel reads the full detail.
    expect(panelOpened).toBe(true);
    return Effect.succeed(detailFor(input));
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  for (const thread of [first, linked, grouped]) await emitShellThread(thread.id);
  // The badge names the live title the tooltip shows, not the one stored when it was linked.
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${liveTitle}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect(badge.element().querySelector("span")).toHaveClass(/text-emerald-600/);
  expect(badge.element()).toHaveTextContent("123");
  expect(badge.element()).not.toHaveTextContent("#");
  const prBadge = page.getByRole("link", { name: "PR #124, status pending" });
  await expect.element(prBadge).toHaveTextContent("124");
  for (const control of [badge, prBadge]) {
    expect(control.element().querySelector("span")).toHaveClass(
      "contents",
      "text-xs",
      "tabular-nums",
    );
  }
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await expect.element(groupedBadge).toBeVisible();
  // A bare count would read as the issue number of a single linked issue.
  await expect.element(groupedBadge).toHaveTextContent("+2");
  // A group shows its open issue's state over a completed one.
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("span")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  await act(() => previewLink.element().dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked items" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect
    .element(
      issueRow.getByRole("img", {
        name: "Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross",
      }),
    )
    .toBeVisible();
  await issueRow.getByRole("img", { name: /^Assignees:/ }).hover();
  await expect
    .element(page.getByText("Assignees: Alex Chen, Jules Park, Maya Ito, and Kit Ross"))
    .toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  panelOpened = true;
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  const linkedPr = page.getByRole("link", { name: /Fix keyboard shortcuts/ });
  const issueScroller = () =>
    linkedPr.element().closest<HTMLElement>("[data-pull-request-summary-scroll]")!;
  const prRow = await linkedPr.findElement();
  await expect.element(page.getByText("Reproduction step 40", { exact: true })).toBeVisible();
  // The panel saves its position from the scroll event, which lands after scrollIntoView.
  const scrolled = new Promise((resolve) =>
    issueScroller().addEventListener("scroll", resolve, { once: true }),
  );
  prRow.scrollIntoView({ block: "center" });
  await scrolled;
  const issueScrollTop = issueScroller().scrollTop;
  expect(issueScrollTop).toBeGreaterThan(0);
  // A Linear issue's pull request opens through its repository's project, which this fixture
  // lacks, so the pull request tab opens from the store.
  await act(() =>
    useRightPanelStore.getState().openPullRequest(scopeThreadRef(ENVIRONMENT_ID, linked.id), {
      projectId: PROJECT_ID,
      host: "github.com",
      repository: "aislopware/onicode",
      number: 124,
      url: "https://github.com/aislopware/onicode/pull/124",
    }),
  );
  await expect.element(linkedPr).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: issue.key, exact: true }));
  await vi.waitFor(() => expect(issueScroller().scrollTop).toBe(issueScrollTop));
  // Closed elsewhere: refreshing the panel also refreshes the state its tab shows.
  Object.assign(liveDetail, { state: { category: "closed", name: "Shipped" } });
  await userEvent.click(page.getByRole("button", { name: "Refresh issue" }));
  await vi.waitFor(() =>
    expect(
      document.querySelector("[data-active-tab='true'] [role='img'][aria-label='Shipped']"),
    ).toBeVisible(),
  );
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id)));
  await expect
    .element(
      page.getByRole("region", { name: "Thread details" }).getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("reads only the linked issues a thread shows", async () => {
  const many = threadWithHistory("issue-many", 1);
  const few = threadWithHistory("issue-few", 1);
  const issueLinks = (count: number) =>
    Array.from({ length: count }, (_, index): ThreadIssueLink => {
      const key = String(index + 1);
      return {
        projectId: PROJECT_ID,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "owner/repo",
        key,
        url: `https://github.com/owner/repo/issues/${key}`,
        source: "agent",
        linkedAt: "2026-01-01T00:00:00.000Z",
        displayKey: `#${key}`,
        title: `Issue number ${key}`,
      };
    });
  const issues = issueLinks(100);
  using _environment = installFakeEnvironment([
    { ...many, issues },
    { ...few, issues: issueLinks(5) },
  ]);
  await emitShellThread(many.id);
  await emitShellThread(few.id);
  const read = new Set<string>();
  // Left pending: a row reading its summary is the cost under test.
  using _summary = answerRpc(WS_METHODS.issuesSummary, (input: IssueRef) => {
    read.add(input.key);
    return Effect.never;
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${many.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const details = page.getByRole("region", { name: "Thread details" });
  const detailsIssues = details.getByRole("link", { name: /^Issue #/ });
  await expect
    .element(details.getByRole("link", { name: "Issue #1: Issue number 1" }))
    .toBeVisible();
  await expect.element(details.getByRole("button", { name: "Show 97 more" })).toBeVisible();
  expect(detailsIssues.elements()).toHaveLength(3);

  await act(() =>
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, many.id), "pull-requests"),
  );
  const linkedItems = page.getByRole("region", { name: "Linked items" });
  const linkedIssues = linkedItems.getByRole("link", { name: /^Issue #/ });
  await vi.waitFor(() => expect(linkedIssues.elements().length).toBeGreaterThan(3));
  expect(linkedIssues.elements().length).toBeLessThan(issues.length);
  expect(read.size).toBeLessThan(issues.length);
  const scroller = [...linkedItems.element().querySelectorAll("div")].find(
    (element) => element.scrollHeight > element.clientHeight,
  )!;
  await act(() => scroller.scrollTo({ top: scroller.scrollHeight }));
  await expect
    .element(linkedItems.getByRole("link", { name: "Issue #100: Issue number 100" }))
    .toBeVisible();
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, many.id)));

  // Expanding one thread's issues leaves the next thread's collapsed.
  await userEvent.click(details.getByRole("button", { name: "Show 97 more" }));
  await vi.waitFor(() => expect(detailsIssues.elements()).toHaveLength(100));
  // Revealed rows read as they scroll into view, not all at once; the panel skipped the middle.
  await act(() =>
    details
      .getByRole("link", { name: "Issue #40: Issue number 40" })
      .element()
      .scrollIntoView({ block: "start" }),
  );
  await vi.waitFor(() => expect(read.has("40")).toBe(true));
  expect(read.has("70")).toBe(false);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${few.id}` }));
  await expect.element(details.getByRole("button", { name: "Show 2 more" })).toBeVisible();
  expect(detailsIssues.elements()).toHaveLength(3);

  // Expanding the sidebar badge's preview stays on the open thread.
  // The preview holds the first 8; the rest live in the Linked items tab.
  await userEvent.hover(page.getByRole("button", { name: "100 linked issues" }));
  await userEvent.click(page.getByRole("button", { name: "Show 5 more" }));
  await expect.element(page.getByRole("link", { name: "Issue #8: Issue number 8" })).toBeVisible();
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${few.id}`);
  await userEvent.click(page.getByRole("button", { name: "+92 more in Linked items" }));
  await expect
    .element(linkedItems.getByRole("link", { name: "Issue #1: Issue number 1" }))
    .toBeVisible();
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${many.id}`);
});

it("a pull request link waits for the repository identity a project learns after startup", async () => {
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([]);
  using _linked = answerRpc(WS_METHODS.pullRequestsLinkedThreads, () =>
    Effect.succeed({ threads: [] }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/new?pr=example/demo/42"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // The remote was added after the project, so the first snapshot knows no repository.
  await expect.element(page.getByText("You don't have example/demo")).toBeVisible();
  await using _identity = await emitProjectRepositoryIdentity({
    canonicalKey: "github.com/example/demo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/example/demo.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "example/demo",
    owner: "example",
    name: "demo",
  });
  await expect.element(page.getByText("Check out example/demo#42?")).toBeVisible();
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it.each([
  // A refusal fails at once.
  ["image only", "refused", Effect.fail(new LaunchRefused()), "Message not sent"],
  // An interrupted launch waits to be resent, until the host refuses the reconnect.
  ["image only", "interrupted", Effect.interrupt, "Message may not have been sent"],
  ["text with an image", "refused", Effect.fail(new LaunchRefused()), "Message not sent"],
] as const)(
  "a failed first send (%s, %s) keeps the new draft and lets the user copy any failed message text",
  async (kind, outcome, end, title) => {
    await page.viewport(1400, 900);
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = `${kind.replaceAll(" ", "-")}-${outcome}`;
    const draftId = DraftId.make(`draft-${slug}`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}`),
      });
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, end);
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    // The tile shows the image while it still compresses, and a send meanwhile is refused.
    await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await launch.called;
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();
    const dropped =
      outcome === "interrupted"
        ? await dropConnection({
            lost: new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
            refusal: new ConnectionBlockedError({ reason: "configuration", detail: "Refused." }),
          })
        : null;
    // Later tests in this file share the connection.
    await using _reconnect = {
      [Symbol.asyncDispose]: async () => {
        if (dropped === null) return;
        await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
        await dropped.reconnected;
      },
    };

    await expect.element(page.getByText(title)).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each([
  "new",
  "existing",
  "background",
  "background behind Settings",
  "existing background behind Settings",
] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    await page.viewport(1400, 900);
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    const existing = kind.startsWith("existing");
    const background = kind.includes("background");
    const behindSettings = kind.endsWith("behind Settings");
    using _environment = installFakeEnvironment(existing ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (!existing) {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.succeed({ threadId: thread.id, projection: projectionOf(thread), resumed: false }),
    );
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [existing ? `/${ENVIRONMENT_ID}/${thread.id}` : `/draft/${draftId}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    // Existing threads send and start a new thread with Mod+Alt+Enter.
    await userEvent.keyboard(
      !background
        ? "{Enter}"
        : existing
          ? "{ControlOrMeta>}{Alt>}{Enter}{/Alt}{/ControlOrMeta}"
          : "{ControlOrMeta>}{Enter}{/ControlOrMeta}",
    );
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const awayPath = behindSettings ? "/settings/general" : `/${ENVIRONMENT_ID}/${other.id}`;
    await router.navigate({ to: awayPath });
    if (!behindSettings) {
      await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();
    }

    compressed.resolve();
    if (background) {
      if (existing) {
        await vi.waitFor(() =>
          expect(dispatchedCommands()).toContainEqual(
            expect.objectContaining({ type: "message.dispatch", threadId: thread.id }),
          ),
        );
      } else {
        await launch.called;
        launch.release();
      }
      // A background send confirms itself without opening a fresh composer over where the user is.
      await expect.element(page.getByText("Started in background")).toBeVisible();
      expect(router.state.location.pathname).toBe(awayPath);
    } else if (kind === "new") {
      await launch.called;
    } else {
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        ),
      );
    }
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // The phone composer opens collapsed; tapping its prompt row expands it.
  await userEvent.click(page.getByRole("button", { name: "Expand composer" }));
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();
  using openPicker = vi.spyOn(input!, "click").mockImplementation(() => {});
  await userEvent.click(page.getByRole("button", { name: "Attach files" }));
  expect(openPicker).toHaveBeenCalledOnce();

  // Opening the native picker blurs the editor, which collapses the phone composer. A blur in
  // the frames right after expanding is ignored, so blur again until it collapses.
  await vi.waitFor(() => {
    const collapsed = document.querySelector("[data-chat-composer-mobile-collapsed='true']");
    if (collapsed !== null) return;
    const element = editor.element() as HTMLElement;
    element.focus();
    element.blur();
    throw new Error("The phone composer is still expanded.");
  });
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("button", { name: "Preview picked.png" })).toBeVisible();
});

it("refreshes command palette thread actions when an older settled thread's family read lands", async () => {
  await page.viewport(1400, 900);
  const thread = { ...threadWithHistory("older-settled-palette", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  using family = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    Effect.sync(() => threadFamily(thread.id)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  function PaletteActionsProbe() {
    const items = useCommandPaletteThreadActions({
      threadRef: ref,
      projectCwd: "/workspace/render",
    });
    return (
      <div data-testid="palette-thread-actions">{items.map((item) => item.title).join("|")}</div>
    );
  }

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await using _probe = await render(
    <I18nProvider>
      <AppAtomRegistryProvider>
        <PaletteActionsProbe />
      </AppAtomRegistryProvider>
    </I18nProvider>,
    { locale: false },
  );
  await expect
    .element(page.getByText("older-settled-palette: question 0"), { timeout: 5_000 })
    .toBeVisible();
  await family.called;
  await expect.element(page.getByTestId("palette-thread-actions")).toHaveTextContent("");
  openCommandPalette({ query: "Pin thread" });
  await expect.element(page.getByRole("option", { name: "Pin thread" })).not.toBeInTheDocument();

  family.release();
  await expect
    .element(page.getByTestId("palette-thread-actions"), { timeout: 5_000 })
    .toMatchTextContent(/Pin thread/);
  await expect
    .element(page.getByRole("option", { name: /Pin thread/ }), { timeout: 5_000 })
    .toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  await page.viewport(1400, 900);
  writePromptStashStorageForTest("[]");
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  await page.viewport(1400, 900);
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  await page.viewport(1400, 900);
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

// What the /side tests share: a thread with a reply, another thread to leave to, and uploads and
// forks the test can hold.
async function openSideChatThread(name: string) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(1400, 900);
  const thread = threadWithHistory(name, 1);
  const other = threadWithHistory(`${name}-other`, 1);
  const held = { fork: false, upload: null as Promise<void> | null, uploadsStarted: 0 };
  stack.use(
    installFakeEnvironment([thread, other], {
      acceptCommands: true,
      holdCommand: (command) => held.fork && command.type === "thread.fork",
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  stack.use(
    acceptAttachmentUploads(() => {
      held.uploadsStarted += 1;
      return held.upload ?? Promise.resolve();
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const pasteImage = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
  };
  return {
    mounted: stack.move(),
    thread,
    other,
    held,
    editor,
    image,
    draftTarget: scopeThreadRef(ENVIRONMENT_ID, thread.id),
    pasteImage,
    sendImageToSideChat: async () => {
      await pasteImage();
      await insertText("/side what is this?");
      await userEvent.keyboard("{Enter}");
    },
    // Holds the uploads that start from now on, and returns what lets them finish.
    holdUploads: () => {
      let release = () => {};
      held.upload = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
        held.upload = null;
      };
    },
    sentMessage: (fields: Record<string, unknown>) =>
      vi.waitFor(() =>
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({ type: "message.dispatch", ...fields }),
        ),
      ),
    forks: () => dispatchedCommands().filter((command) => command.type === "thread.fork"),
    open: async (threadId: ThreadId, text: string) => {
      await act(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        }),
      );
      await expect.element(page.getByText(text).first()).toBeVisible();
    },
    openSettings: () => act(() => router.navigate({ to: "/settings/general" })),
  };
}

const DRAFT_CHANGED = "Draft changed while preparing this message. Review it and send again.";

it("/side sends the draft's attachments and context, and keeps them until it starts", async () => {
  const side = await openSideChatThread("side-attachments");
  await using _mounted = side.mounted;
  const { thread, other, held, editor, image, draftTarget, sentMessage, forks } = side;

  await side.sendImageToSideChat();
  await sentMessage({
    text: "what is this?",
    attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
    context: {
      version: 1,
      records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
    },
  });
  await expect.element(image).not.toBeInTheDocument();

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage({
    context: expect.objectContaining({ records: [expect.objectContaining({ kind: "response" })] }),
  });
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  await expect
    .element(page.getByRole("button", { name: "Side chat", exact: true }))
    .toHaveLength(2);

  // While the upload runs the draft keeps showing it. The side chat takes the mode the
  // composer had at Send, and starts from its thread after the user leaves.
  useComposerDraftStore.getState().setRuntimeMode(draftTarget, "approval-required");
  const releaseUpload = side.holdUploads();
  const startedBefore = held.uploadsStarted;
  await side.sendImageToSideChat();
  await vi.waitFor(() => expect(held.uploadsStarted).toBeGreaterThan(startedBefore));
  await expect.element(image).toBeVisible();
  useComposerDraftStore.getState().setRuntimeMode(draftTarget, "full-access");
  await side.open(other.id, `Answer 0 for ${other.id}.`);
  releaseUpload();
  await vi.waitFor(() => expect(forks()).toHaveLength(3));
  const fork = forks()[2]!;
  expect(fork).toMatchObject({ sourceThreadId: thread.id });
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        threadId: fork.type === "thread.fork" ? fork.targetThreadId : null,
        runtimeMode: "approval-required",
      }),
    ),
  );
  await sentMessage({ threadId: fork.type === "thread.fork" ? fork.targetThreadId : null });
  await side.open(thread.id, `Answer 0 for ${thread.id}.`);
  await expect.element(image).not.toBeInTheDocument();
  await expect.element(editor).not.toHaveTextContent("/side");
});

it("/side keeps a question whose start failed or whose draft changed for the next Send", async () => {
  const side = await openSideChatThread("side-kept");
  await using _mounted = side.mounted;
  const { held, editor, image, sentMessage, forks } = side;

  // A failed start leaves the question where it was, so sending again starts a side chat.
  held.fork = true;
  await side.sendImageToSideChat();
  await vi.waitFor(() => expect(forks()).toHaveLength(1));
  await expect.element(image).toBeVisible();
  await insertText(" next");
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.trim()).toBe("/side what is this? next"),
  );
  held.fork = false;
  await userEvent.keyboard("{Enter}");
  await sentMessage({ text: "what is this? next" });
  await expect.element(image).not.toBeInTheDocument();
  await expect.element(page.getByText("Side chats are paused.")).not.toBeInTheDocument();

  // A change before the fork, such as removing an attachment and its upload, waits for Send.
  const releaseUpload = side.holdUploads();
  const uploadsBeforeEdit = held.uploadsStarted;
  await side.sendImageToSideChat();
  await vi.waitFor(() => expect(held.uploadsStarted).toBeGreaterThan(uploadsBeforeEdit));
  await page.getByRole("button", { name: "Remove shot.png" }).click();
  releaseUpload();
  await expect.element(page.getByText(DRAFT_CHANGED)).toBeVisible();
  expect(forks()).toHaveLength(2);
  await expect.element(image).not.toBeInTheDocument();
});

it("/side says where the user is that a start failed after they left its thread", async () => {
  const side = await openSideChatThread("side-left");
  await using _mounted = side.mounted;
  const { thread, other, held, editor, image, forks } = side;

  // A draft changed while the user was away is not sent.
  const releaseUpload = side.holdUploads();
  await side.sendImageToSideChat();
  await vi.waitFor(() => expect(held.uploadsStarted).toBeGreaterThan(0));
  await side.open(other.id, `Answer 0 for ${other.id}.`);
  useComposerDraftStore.getState().setPrompt(side.draftTarget, "/side what is this? more");
  releaseUpload();
  await expect.element(page.getByText(DRAFT_CHANGED)).toBeVisible();
  expect(forks()).toHaveLength(0);

  // A start that fails after the user left says so where they are.
  await side.open(thread.id, `Answer 0 for ${thread.id}.`);
  await expect.element(image).toBeVisible();
  await userEvent.click(editor);
  held.fork = true;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(forks()).toHaveLength(1));
  await side.open(other.id, `Answer 0 for ${other.id}.`);
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(page.getByText("Side chats are paused.")).toBeVisible();

  // So does one that fails while Settings covers its thread.
  await side.open(thread.id, `Answer 0 for ${thread.id}.`);
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(forks()).toHaveLength(2));
  await side.openSettings();
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await rejectPendingCommand("Side chats are full.");
  await vi.waitFor(() =>
    expect(
      [...document.querySelectorAll("[data-slot=toast-description]")].map(
        (toast) => toast.textContent,
      ),
    ).toContain("Side chats are full."),
  );
});

it("changing the mode cancels a send held for a compressing image, and the next send uses it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("held-send-mode", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftTarget = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const targetKey = composerTargetKey(draftTarget);
  using _preparing = { [Symbol.dispose]: () => cancelPreparingComposerImages(targetKey) };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await act(() =>
    useComposerDraftStore.getState().setRuntimeMode(draftTarget, "approval-required"),
  );
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Held prompt");
  const compressing = {
    id: "compressing",
    name: "big.png",
    file: new File([PNG], "big.png", { type: "image/png" }),
    hidden: false,
  };
  await act(() => addPreparingComposerImages(targetKey, [compressing]));
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
  await act(() => useComposerDraftStore.getState().setRuntimeMode(draftTarget, "full-access"));
  await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
  await act(() => removePreparingComposerImages(targetKey, new Set([compressing.id])));
  await expect.element(editor).toHaveTextContent("Held prompt");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "Held prompt" }),
    ),
  );
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(1);
  expect(dispatchedCommands()).not.toContainEqual(
    expect.objectContaining({ type: "thread.runtime-mode.set", runtimeMode: "approval-required" }),
  );
});

it("a send held for onicode.json says it was not sent once the user leaves its draft", async () => {
  await page.viewport(1400, 900);
  const other = threadWithHistory("workspace-default-left", 1);
  using _environment = installFakeEnvironment([other], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using projectFile = holdRpc(
    WS_METHODS.projectsReadFile,
    Effect.succeed({
      relativePath: "onicode.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  let launches = 0;
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, () => {
    launches += 1;
    return Effect.never;
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  // A new draft needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  // An earlier test's refused connection can leave this read retrying; start it on this socket.
  appAtomRegistry.refresh(
    getProjectFileQueryAtom(ENVIRONMENT_ID, "/workspace/render", "onicode.json"),
  );
  await projectFile.called;
  const opened = await act(() =>
    createNewThreadHandler(router)(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID)),
  );
  if (!opened) throw new Error("No draft opened");
  // The kept draft would otherwise list in the next test's sidebar.
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearDraftThread(opened.draftId),
  };

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Held for the project file");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("button", { name: "Submitting message" })).toBeVisible();
  // The composer on screen is now this thread's, which the held send must not read.
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  projectFile.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  expect(launches).toBe(0);
  expect(useComposerDraftStore.getState().getComposerDraft(opened.draftId)?.prompt).toBe(
    "Held for the project file",
  );
});

it("a queued-message edit neither offers, shows nor saves /clear", async () => {
  await page.viewport(1400, 900);
  const name = "clear-queued-edit";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "running" as const, completedAt: null },
      { ...history.runs[1]!, status: "queued" as const, startedAt: null, completedAt: null },
    ],
    items: history.items.filter((item) => item.id !== `${name}-assistant-1`),
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [{ ...CODEX_PROVIDER, slashCommands: [{ name: "clear" }] }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/clear ");
  await userEvent.keyboard("{Enter}");
  const armed = page.getByText("Your next message starts a fresh session");
  await expect.element(armed).toBeVisible();

  // The queued edit owns the composer, as on mobile; saving it does not consume the armed session.
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await expect.element(armed).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("/");
  await expect.element(page.getByRole("option", { name: /^\/model/ })).toBeVisible();
  // Neither Onicode's /clear nor the provider's, which would clear the session behind Onicode's back.
  expect(page.getByRole("option", { name: /^\/clear/ }).query()).toBeNull();

  await insertText("clear ");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(
      page.getByText("A queued message can't start a fresh session. Remove /clear to save it."),
    )
    .toBeVisible();
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("queued-run.edit");
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies the Markdown selected in a thread pop-out", async () => {
  const thread = threadWithHistory("copy-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(oni-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "Onicode · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("a sent message keeps its prompt in the saved draft until its file finishes uploading", async () => {
  const thread = threadWithHistory("thread-56383", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await expect.element(editor).toBeVisible();
  await userEvent.click(editor);
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  const files = new DataTransfer();
  files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByText("build.log").first()).toBeVisible();

  await userEvent.click(editor);
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Sending…").first()).toBeVisible();

  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  expect(readComposerDraftPrompt(threadRef)).toBe("");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${beta.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});
