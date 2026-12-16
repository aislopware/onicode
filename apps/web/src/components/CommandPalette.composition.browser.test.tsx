import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@onicode/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@onicode/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@onicode/contracts";
import { scopeProjectRef, scopeThreadRef } from "@onicode/client-runtime/environment";
import type { EnvironmentProject } from "@onicode/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { toastManager } from "./ui/toast";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette } from "../commandPaletteStore";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  findDirectories: false,
  lookupRepository: vi.fn(),
  hasRemote: false,
  desktopLocalBootstraps: [] as ReadonlyArray<{
    readonly id: string;
    readonly httpBaseUrl: string;
  }>,
  projects: [] as EnvironmentProject[],
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject:
    vi.fn<
      (command?: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
      }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
    >(),
  startClone: vi.fn<() => Promise<{ _tag: "Success"; value: { projectId: string } }>>(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.hasRemote = false;
  scopes.desktopLocalBootstraps = [];
  scopes.projects = [];
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.startClone.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { projectId: "project-cloned" },
  });
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
  scopes.isBrowsePending = isBrowsePending;
  scopes.findDirectories = false;
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "system", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({
  useDesktopLocalBootstraps: () => scopes.desktopLocalBootstraps,
}));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === sourceControlEnvironment.startProjectClone
          ? scopes.startClone
          : command === projectEnvironment.moveThreadWorkspace
            ? scopes.moveWorkspace
            : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
          get findDirectories() {
            return scopes.findDirectories;
          },
        },
      },
      ...(scopes.desktopLocalBootstraps.length > 0
        ? [
            {
              environmentId: "desktop-local",
              label: "Desktop Local",
              displayUrl: scopes.desktopLocalBootstraps[0]!.httpBaseUrl,
              connection: { phase: "connected" },
              entry: {
                target: {
                  _tag: "BearerConnectionTarget",
                  connectionId: `local:${scopes.desktopLocalBootstraps[0]!.id}`,
                },
              },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/workspace/" },
              },
            },
          ]
        : []),
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  usePaletteThreadShells: () => [],
  readVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

// The real palette and Base UI input must agree that confirming composition is typing.

async function submitProjectAdd(
  source: string,
  input: string | readonly string[],
  draftId?: DraftId,
) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  const search = page.getByRole("combobox");
  for (const value of typeof input === "string" ? [input] : input) {
    await search.fill(value);
    await userEvent.keyboard("{Enter}");
  }
}

async function startLateProjectAdd(
  source: string,
  input: string | readonly string[],
  draftId?: DraftId,
) {
  const finished = Promise.withResolvers<void>();
  const created = Promise.withResolvers<typeof createdProject>();
  scopes.createNewProject.mockReturnValue(created.promise);
  scopes.openDraft.mockReturnValue(finished.promise);
  scopes.addProject.mockImplementation(async () => {
    await finished.promise;
    return { _tag: "Success", value: project("added") };
  });
  scopes.startClone.mockImplementation(async () => {
    await finished.promise;
    return { _tag: "Success", value: { projectId: "project-added" } } as const;
  });
  await submitProjectAdd(source, input, draftId);
  return async () => {
    await act(async () => {
      created.resolve(createdProject);
      finished.resolve();
      await finished.promise;
    });
    expect(
      source === "New project"
        ? scopes.createNewProject
        : source === "Git URL"
          ? scopes.startClone
          : scopes.addProject,
    ).toHaveBeenCalledOnce();
  };
}

it.each([
  { source: "New project", inputs: ["new-project"], to: "/settings/general" },
  { source: "Local folder", inputs: ["/workspace/existing"], to: "/local/other-thread" },
  {
    source: "Git URL",
    inputs: ["https://example.com/team/project.git", "/workspace/project"],
    to: "/local/other-thread",
  },
])(
  "does not open a $source project that finishes after the user dismissed the palette for $to",
  async ({ source, inputs, to }) => {
    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    const finish = await startLateProjectAdd(source, inputs);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await act(() => screen.router!.navigate({ to }));

    await finish();
    expect(scopes.waitForProject).not.toHaveBeenCalled();
    expect(scopes.openDraft).not.toHaveBeenCalled();
  },
);

it("opens a project that finishes after the palette was dismissed", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateProjectAdd("New project", "new-project");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();

  await finish();
  expect(scopes.openDraft).toHaveBeenCalledOnce();
});

it("keeps the folder search the user cleared the path for when a folder add finishes late", async () => {
  setup();
  scopes.findDirectories = true;
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateProjectAdd("Local folder", "/workspace/existing");
  const search = page.getByRole("combobox");
  await search.fill("");
  await search.fill("recent");

  await finish();
  expect(scopes.openDraft).not.toHaveBeenCalled();
  expect(page.getByTestId("command-palette").element()).toHaveAttribute("data-open");
  expect(search.element()).toHaveValue("recent");
});

const environmentId = EnvironmentId.make("local");
const project = (name: string): EnvironmentProject => ({
  id: ProjectId.make(name),
  environmentId,
  title: name,
  workspaceRoot: `/workspace/${name}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
});

it("rejects a picked POSIX folder whose name ends in a space instead of adding its sibling", async () => {
  setup();
  scopes.projects = [
    {
      id: ProjectId.make("demo"),
      environmentId,
      title: "demo",
      workspaceRoot: "/workspace/demo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  using toast = vi.spyOn(toastManager, "add");
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      }),
    ),
  );
  expect(scopes.addProject).not.toHaveBeenCalled();
  expect(scopes.openDraft).not.toHaveBeenCalled();
});

it("rejects a picked POSIX folder whose name ends in a space instead of moving a thread workspace to its sibling", async () => {
  setup();
  scopes.desktopLocalBootstraps = [{ id: "desktop-local", httpBaseUrl: "http://127.0.0.1:4242" }];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() =>
    dispatchCommandPalette({
      _tag: "OpenWorkspaceFolder",
      target: {
        thread: scopeThreadRef(
          EnvironmentId.make("desktop-local"),
          ThreadId.make("thread-workspace-pick"),
        ),
        mode: "directory",
      },
    }),
  );
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
    );
  expect(scopes.moveWorkspace).not.toHaveBeenCalled();
});

it("offers the native folder picker when changing a thread workspace on the primary desktop machine and hides it on remote machines", async () => {
  setup();
  scopes.hasRemote = true;
  using platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/moved",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

  await act(() =>
    dispatchCommandPalette({
      _tag: "OpenWorkspaceFolder",
      target: {
        thread: scopeThreadRef(environmentId, ThreadId.make("thread-primary-workspace-pick")),
        mode: "directory",
      },
    }),
  );

  const openInButton = page.getByRole("button", { name: /Open in/ });
  await expect.element(openInButton).toBeVisible();
  await act(() => (openInButton.element() as HTMLButtonElement).click());

  await vi.waitFor(() =>
    expect(scopes.moveWorkspace).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId: ThreadId.make("thread-primary-workspace-pick"),
        target: { type: "directory", path: "/workspace/moved" },
      },
    }),
  );

  await act(() =>
    dispatchCommandPalette({
      _tag: "OpenWorkspaceFolder",
      target: {
        thread: scopeThreadRef(
          EnvironmentId.make("remote"),
          ThreadId.make("thread-remote-workspace-pick"),
        ),
        mode: "directory",
      },
    }),
  );

  await expect.element(page.getByRole("button", { name: /Open in/ })).not.toBeInTheDocument();

  // On Windows hosts browsing a Linux (WSL) primary backend, the native picker stays hidden.
  platformSpy.mockReturnValue("Win32");
  await act(() =>
    dispatchCommandPalette({
      _tag: "OpenWorkspaceFolder",
      target: {
        thread: scopeThreadRef(environmentId, ThreadId.make("thread-wsl-workspace-pick")),
        mode: "directory",
      },
    }),
  );

  await expect.element(page.getByRole("button", { name: /Open in/ })).not.toBeInTheDocument();
});

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
  {
    submits: ["next", "right"],
    replies: [
      ["right", 1],
      ["next", 1],
    ],
    opens: "right",
  },
  {
    submits: ["next", "right", "next"],
    replies: [
      ["next", 1],
      ["right", 1],
    ],
    opens: "next",
  },
  {
    submits: ["next", "right", "next"],
    replies: [
      ["right", 0],
      ["next", 1],
    ],
    opens: "next",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});
