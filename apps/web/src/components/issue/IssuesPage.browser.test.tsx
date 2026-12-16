import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
} from "@onicode/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@onicode/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  listPage: null as unknown,
  detailReads: [] as Array<string>,
  search: null as Record<string, string> | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useAllEnvironmentShellsBootstrapped: () => true,
  useProjects: () => [],
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  state.listPage = actual.issueEnvironment.listPage;
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: ((target: Parameters<typeof actual.issueEnvironment.detail>[0]) => {
        state.detailReads.push(JSON.stringify(target));
        return actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueList: () => {
      const currentAnswers = useAtomValue(answers);
      return {
        answers: currentAnswers,
        readAnswers: () => currentAnswers,
        isPending: false,
        error: null,
        refresh: () => {},
        reload: () => {},
        retry: () => {},
      };
    },
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
      assigneeSearch: [],
    }),
  };
});
// The issues mock records listPage: importing ~/state/issues here would wait on itself.
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, state.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  state.search = null;
  const registry = AtomRegistry.make();
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

it("reads again under a refresh published while a continuation settles", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const late = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3")))
    .mockResolvedValue(AsyncResult.success(issuePage("6", "Refreshed third page", "new-4")));
  // Hold the first-page notification until the pending command has completed. The
  // registry value is still available synchronously to code applying the response.
  const subscribe = registry.subscribe.bind(registry);
  let deliverRefresh: (() => void) | undefined;
  using _subscription = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, notify, options) =>
      subscribe(
        atom,
        (value) => {
          if (atom === answers) deliverRefresh = () => notify(value);
          else notify(value);
        },
        options,
      ),
    );
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByText("Old second page")).toBeVisible();
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeVisible();
  await act(() => {
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]);
    late.resolve(AsyncResult.success(issuePage("3", "Delayed third page", "old-4")));
  });
  await expect
    .element(screen.getByRole("button", { name: "Loading…", exact: true }))
    .not.toBeInTheDocument();
  expect(deliverRefresh).toBeTypeOf("function");
  await act(() => deliverRefresh?.());

  await expect.element(screen.getByText("Refreshed first page")).toBeVisible();
  expect(screen.getByText("Refreshed second page").element()).toBeVisible();
  // The refresh reads again as deep as "Load more" had asked, the page in flight included.
  await expect.element(screen.getByText("Refreshed third page")).toBeVisible();
  expect(screen.getByText("Old first page").query()).toBeNull();
  expect(screen.getByText("Delayed third page").query()).toBeNull();
  expect(state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey])).toEqual([
    "old-2",
    "old-3",
    "new-2",
    "new-3",
  ]);
});

describe("IssuesPage selection", () => {
  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() => (row.element() as HTMLButtonElement).click());
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });

  it("copies the open issue link on Cmd/Ctrl+Shift+C with feedback", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    await act(() => (row.element() as HTMLButtonElement).click());

    await act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(writeText).toHaveBeenCalledWith("https://github.com/owner/repo/issues/7");
  });
});
