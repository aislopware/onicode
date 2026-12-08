import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@onicode/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { DEFAULT_PR_LIST_CONTROLS, type EnvironmentPullRequestListEntry } from "./pullRequestList";

const harness = vi.hoisted(() => ({
  environmentId: "env-1" as string | null,
  query: "",
  searchMode: "resting" as "resting" | "searching",
  entries: [] as readonly EnvironmentPullRequestListEntry[],
  lastFiltersProps: null as {
    readonly authors: readonly string[];
    readonly labels: readonly string[];
  } | null,
}));

vi.mock("react-native", () => ({
  Keyboard: { dismiss: () => {} },
  Platform: { OS: "ios" },
  Pressable: (props: { children?: ReactNode }) => <button type="button">{props.children}</button>,
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: () => {} }),
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: (props: {
    data: readonly EnvironmentPullRequestListEntry[];
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
    renderItem: (info: { item: EnvironmentPullRequestListEntry; index: number }) => ReactNode;
  }) => (
    <div>
      {props.ListHeaderComponent}
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item, index) => (
            <div key={`${item.environmentId}:${item.number}`}>
              {props.renderItem({ item, index })}
            </div>
          ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Pane", () => ({ usePaneRole: () => "primary" }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { title: string }) => <div>{props.title}</div>,
}));
vi.mock("../../native/native-layout-metrics", () => ({ useNativeColumnLayoutMetrics: () => null }));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({
    environments: [
      { environmentId: "env-1", environmentLabel: "Primary", connectionState: "connected" },
      { environmentId: "env-2", environmentLabel: "Secondary", connectionState: "connected" },
    ],
  }),
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      serverConfigsAtom: Atom.make(
        new Map([
          ["env-1", { environment: { capabilities: { pullRequests: true } } }],
          ["env-2", { environment: { capabilities: { pullRequests: true } } }],
        ]),
      ),
    },
  };
});
vi.mock("../../state/queries", () => ({ useDebouncedValue: (value: string) => value }));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => ({
    getScrollOffset: () => 0,
    recordScrollOffset: () => {},
    dispatch: () => {},
    bottomClearance: 0,
  }),
  useWorkspaceTabsSelector: (
    selector: (state: {
      tabs: { pullRequests: { searchMode: string; query: string; scrollOffset: number } };
    }) => unknown,
  ) =>
    selector({
      tabs: {
        pullRequests: {
          searchMode: harness.searchMode,
          query: harness.query,
          scrollOffset: 0,
        },
      },
    }),
}));
vi.mock("../layout/workspace/useSearchScrollRestoration", () => ({
  useSearchScrollRestoration: () => {},
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => () => {},
}));
vi.mock("../layout/workspace/SavedViewsMenu", () => ({ SavedViewsMenu: () => null }));
vi.mock("./PullRequestListRow", () => ({
  PullRequestListRow: (props: { item: EnvironmentPullRequestListEntry }) => (
    <div>{props.item.title}</div>
  ),
}));
vi.mock("./PullRequestListFilters", () => ({
  PullRequestListFilters: () => null,
  usePullRequestListFilters: (props: { authors: readonly string[]; labels: readonly string[] }) => {
    harness.lastFiltersProps = { authors: props.authors, labels: props.labels };
    return { headerMenu: null };
  },
}));
vi.mock("./usePullRequestListControls", () => ({
  usePullRequestListControls: () => ({
    environmentId: harness.environmentId,
    setEnvironmentId: () => {},
    controlsFor: () => DEFAULT_PR_LIST_CONTROLS,
    setControls: () => {},
    applyView: async () => {},
  }),
}));
vi.mock("./usePullRequestListActions", () => ({
  usePullRequestListActions: () => ({
    actions: () => [],
    select: () => {},
    busyKey: null,
  }),
}));
vi.mock("./usePullRequestList", () => ({
  usePullRequestList: () => ({
    entries: harness.entries,
    answeredHeads: [],
    data: { viewers: {}, localSearchHosts: new Set<string>(), errors: [] },
    isPending: false,
    error: null,
    refreshing: false,
    onRefresh: async () => {},
    continued: false,
    hasMore: false,
    loadingMore: false,
    loadMoreError: null,
    loadMore: async () => {},
    onViewableItemsChanged: () => {},
    updateEntry: () => {},
  }),
}));

import { PullRequestsScreen } from "./PullRequestsScreen";

function entry(overrides: {
  readonly environmentId: EnvironmentId;
  readonly number: number;
  readonly title: string;
  readonly authorLogin: string;
  readonly labels: readonly { readonly name: string; readonly color: string | null }[];
}): EnvironmentPullRequestListEntry {
  return {
    environmentId: overrides.environmentId,
    number: overrides.number,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "org/repo",
    projectId: ProjectId.make("proj-1"),
    projectTitle: "Project",
    title: overrides.title,
    url: `https://github.com/org/repo/pull/${overrides.number}`,
    author: { login: overrides.authorLogin, name: null, avatarUrl: null },
    headBranch: `feat-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 1,
    deletions: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    observedAt: 1,
    viewerReviewRequested: false,
    labels: overrides.labels,
  };
}

it("renders without hitting a render loop and merges/resets known facets on entries and environment changes", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const env1 = EnvironmentId.make("env-1");
  const env2 = EnvironmentId.make("env-2");
  harness.environmentId = env1;
  harness.searchMode = "resting";
  harness.query = "";
  harness.entries = [
    entry({
      environmentId: env1,
      number: 1,
      title: "First PR",
      authorLogin: "alice",
      labels: [{ name: "bug", color: "d73a4a" }],
    }),
  ];
  harness.lastFiltersProps = null;

  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <PullRequestsScreen />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("First PR");
    expect(harness.lastFiltersProps).toEqual({ authors: ["alice"], labels: ["bug"] });

    // Re-rendering with unchanged entries must not loop in setKnownFacets.
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <PullRequestsScreen selectedPullRequestKey="env-1:1" />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("First PR");
    expect(harness.lastFiltersProps).toEqual({ authors: ["alice"], labels: ["bug"] });

    // Updating entries within the same environment merges new authors/labels into knownFacets.
    harness.entries = [
      entry({
        environmentId: env1,
        number: 2,
        title: "Second PR",
        authorLogin: "bob",
        labels: [{ name: "enhancement", color: "0e8a16" }],
      }),
    ];
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <PullRequestsScreen />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Second PR");
    expect(harness.lastFiltersProps).toEqual({
      authors: ["alice", "bob"],
      labels: ["bug", "enhancement"],
    });

    // Switching environments resets knownFacets to the new environment's entries.
    harness.environmentId = env2;
    harness.entries = [
      entry({
        environmentId: env2,
        number: 3,
        title: "Third PR",
        authorLogin: "carol",
        labels: [{ name: "docs", color: "0075ca" }],
      }),
    ];
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <PullRequestsScreen />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Third PR");
    expect(harness.lastFiltersProps).toEqual({ authors: ["carol"], labels: ["docs"] });
  } finally {
    act(() => root.unmount());
  }
});
