import { DEFAULT_THEMES, disposeHighlighter, preloadHighlighter } from "@pierre/diffs";
import { scopeProjectRef } from "@onicode/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ProjectReadFileError,
  type ProjectReadFileResult,
  type ScopedThreadRef,
} from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import { loadSharedHighlighter } from "../../../test/highlighter";
import { act, fakeTimers, render } from "../../../test/render";
import { DraftId, queuedRunEditDraftId, useComposerDraftStore } from "~/composerDraftStore";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import { MAX_SHOWN_LINE_CHARS } from "./shownText";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  fileError: null as string | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  filePending: false,
  optimistic: null as ProjectReadFileResult | null,
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUrlForRevision: null as
    | ((
        revision: string | null | undefined,
        resource: import("@onicode/contracts").AssetResource | null,
      ) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@onicode/contracts").AssetResource>,
  assetUrlVersion: 0,
  assetUrlListeners: new Set<() => void>(),
  notifyAssetUrl() {
    state.assetUrlVersion += 1;
    for (const listener of state.assetUrlListeners) listener();
  },
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
  downloadFile: vi.fn<(cwd: string, path: string | Promise<string>) => Promise<void>>(),
}));

vi.mock(import("@onicode/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@onicode/contracts").AssetResource | null,
    revision?: string | null,
  ) => {
    useSyncExternalStore(
      (listener) => {
        state.assetUrlListeners.add(listener);
        return () => state.assetUrlListeners.delete(listener);
      },
      () => state.assetUrlVersion,
    );
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision
      ? state.assetUrlForRevision(revision, resource)
      : state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
// PDF.js needs a real document; the refresh tests only follow the URL it is handed.
vi.mock(import("./PdfViewer"), () => ({
  default: (props: { src: string; title: string }) => (
    <iframe sandbox="" src={props.src} title={props.title} />
  ),
}));
vi.mock(import("./useFileDownload"), () => ({ useFileDownload: () => state.downloadFile }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: ({ onRefreshSelectedFile }: { onRefreshSelectedFile?: () => void }) => (
    <div role="tree">
      {onRefreshSelectedFile ? (
        <button type="button" onClick={onRefreshSelectedFile}>
          Refresh workspace files
        </button>
      ) : null}
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: state.fileError,
    isPending: state.filePending,
    readError: state.readError,
    isNotFile: false,
    isFile: state.fileError === null,
    refresh: state.fileRefresh,
  }),
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFileQueryData: () => null,
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
  },
  confirmProjectFileQueryData: () => true,
}));

import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import FilePreviewPanel from "./FilePreviewPanel";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import { PreviewPositionKey } from "./previewPosition";
import VirtualTablePreview from "./VirtualTablePreview";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["onicode.fileExplorerOpen", "onicode.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.removeItem(keys[1]!);
  state.file = null;
  state.fileError = null;
  state.readError = null;
  state.fileRefresh.mockReset();
  state.filePending = false;
  state.optimistic = null;
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.downloadFile.mockReset().mockResolvedValue(undefined);
  return {
    async [Symbol.asyncDispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
      // Source previews load the shared highlighter; the next test starts without one.
      await disposeHighlighter();
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  composerDraftTarget: ScopedThreadRef | DraftId = threadRef,
  reveal: { line: number; requestId: number } | null = null,
  thread = threadRef,
  cwd = "/workspace",
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd={cwd}
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={composerDraftTarget}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={reveal?.line ?? null}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("large file previews", () => {
  it("shows a draft's first megabyte when an older server mints no download for it", async () => {
    await using _settings = setup();
    state.file = {
      relativePath: "server.log",
      contents: "first line\nsecond line\n",
      byteLength: 2_000_000,
      truncated: true,
    };
    state.assetUrl = { _tag: "Failure", reason: "preview-type" };
    const drafts = useComposerDraftStore.getState();
    using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(drafts, true) };
    const draftId = DraftId.make("draft-1");
    drafts.setProjectDraftThreadId(
      scopeProjectRef(environmentId, ProjectId.make("project")),
      draftId,
      {
        threadId: threadRef.threadId,
      },
    );
    await using screen = await render(filePreview("server.log", null, draftId));
    await expect.element(screen.getByText("second line")).toBeVisible();
    await expect.element(screen.getByText(/Preview limited to the first 1 MB/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("Unable to load file preview");
    // Both would act on the whole file, which this server cannot send.
    expect(screen.container.querySelector('[aria-label="Save file"]')).toBeNull();
    expect(screen.container.querySelector('[aria-label="Copy contents"]')).toBeNull();

    // Any other failure is retryable, not a reason to stop at the first megabyte.
    state.assetUrl = { _tag: "Failure" };
    await act(() => {
      state.notifyAssetUrl();
    });
    await screen.rerender(filePreview("server.log", null, draftId));
    await expect.element(screen.getByText("Unable to load file preview.")).toBeVisible();

    // Editing a queued message gives a real thread a draft target; its files keep the thread's scope.
    const queued = { environmentId, threadId: ThreadId.make("queued-thread") };
    state.assetUrl = { _tag: "Failure", reason: "preview-type" };
    state.assetResources = [];
    await screen.rerender(
      filePreview("server.log", null, queuedRunEditDraftId(queued, "run-1"), null, queued),
    );
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();
    expect(state.assetResources).toContainEqual({
      _tag: "media-file",
      threadId: queued.threadId,
      path: "/workspace/server.log",
      disposition: "attachment",
    });
  });

  // regression: the held line scrolled into view when it arrived, and again in the plain viewer
  it("leaves a line reveal the reader scrolled away from while its line downloaded", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const encoder = new TextEncoder();
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => `const line${from + index} = 0;\n`).join("");
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    const realFetch = globalThis.fetch;
    using fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/reveal.txt"
          ? Promise.resolve(new Response(stream))
          : realFetch(input, init),
      );
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/reveal.txt",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    state.file = {
      relativePath: "reveal.txt",
      contents: lines(0, 100),
      byteLength: 2_000_000,
      truncated: true,
    };
    await using _screen = await render(
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("reveal.txt", null, threadRef, { line: 150, requestId: 1 })}
      </div>,
    );
    await vi.waitFor(() =>
      expect(
        fetchSpy.mock.calls.map(([input]) => new URL(String(input), location.href).pathname),
      ).toContain("/assets/reveal.txt"),
    );
    // Downloaded text swaps in at most once a second; layout itself waits on real work, which
    // outlasts waitFor's 1 s default on a loaded machine.
    const layout = { timeout: 10_000 };
    const download = async (text: string, done = false) => {
      using _timers = fakeTimers();
      body.enqueue(encoder.encode(text));
      if (done) body.close();
      await vi.advanceTimersByTimeAsync(1000);
    };
    await download(lines(0, 100));
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(1000), layout);
    const held = scroller()!;
    held.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 120 }));
    held.scrollTop = 600;
    await vi.waitFor(() => expect(held.scrollTop).toBe(600));
    const height = held.scrollHeight;

    await download(lines(100, 250));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(height), layout);
    expect(scroller()).toBe(held);
    expect(held.scrollTop).toBe(600);

    // A line too long to lay out hands the finished text to the plain viewer.
    await download(`${"x".repeat(MAX_SHOWN_LINE_CHARS + 1)}\n`, true);
    const row = await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>("[data-preview-row]");
      expect(row).not.toBeNull();
      return row!;
    }, layout);
    expect(row.closest<HTMLElement>(".overflow-auto")?.scrollTop).toBe(0);
  });
});

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using _highlighter = await loadSharedHighlighter(["typescript"]);
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("does not undo a reload from disk back over the reloaded file", async () => {
    await using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));

    editor()!.focus();
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    expect(state.optimistic?.contents ?? "const server = 2;\n").toBe("const server = 2;\n");
    expect(editor()?.textContent).toContain("server = 2");
  });

  it("does not rewrite a file with mixed line endings reloaded from disk", async () => {
    await using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    // The editor reports one line ending for the whole file.
    await screen.rerender(file("const server = 2;\r\nconst port = 3;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("port = 3"));
    expect(state.optimistic).toBeNull();
  });

  it("drops a comment draft whose line a reload from disk removed, so lines can be commented again", async () => {
    await using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const lineNumber = (line: number) =>
      [...document.querySelectorAll("*")]
        .map((element) =>
          element.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`),
        )
        .find((cell) => cell != null);

    await using screen = await render(file("const a = 1;\nconst b = 2;\nconst c = 3;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeDefined());
    await userEvent.click(lineNumber(3)!);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Unsent note");

    await screen.rerender(file("const a = 1;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeUndefined());
    await userEvent.click(lineNumber(1)!);
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L1" }))
      .toBeInTheDocument();
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using _highlighter = await loadSharedHighlighter(["typescript"]);
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it.each([
    ["an editable file", "a.ts", 4200, 1000],
    ["a table", "a.csv", 4350, 1160],
  ])(
    "keeps each checkout's offset in %s when a handoff moves the thread to another one",
    async (_, path, first, second) => {
      await using _settings = setup();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const contents = path.endsWith(".csv")
        ? ["a,b", ...Array.from({ length: 2000 }, (_, i) => `${i},${i}`)].join("\n")
        : Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath: path, contents, byteLength: contents.length, truncated: false };
      const thread = { environmentId, threadId: ThreadId.make(`handoff:${path}`) };
      const panel = (cwd: string) => (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview(path, null, threadRef, null, thread, cwd)}
        </div>
      );
      const scroller = () =>
        document.querySelector<HTMLElement>(
          path.endsWith(".csv") ? "[class*='overflow-anchor:none']" : ".file-preview-virtualizer",
        );
      // A table's rows come from its indexing worker, which outlasts waitFor's 1 s default on a
      // loaded machine.
      const layout = { timeout: 10_000 };
      const scrollTo = async (top: number) => {
        await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000), layout);
        // The viewer saves its position from the scroll event, not from the assignment.
        const saved = new Promise((resolve) =>
          scroller()!.addEventListener("scroll", resolve, { once: true }),
        );
        scroller()!.scrollTop = top;
        await saved;
        expect(scroller()?.scrollTop).toBe(top);
      };

      await using screen = await render(panel("/workspace"));
      await scrollTo(first);
      await screen.rerender(panel("/worktrees/handoff"));
      await scrollTo(second);
      // Within a row: a table lines its saved row up under the header.
      const near = (top: number) => expect(Math.abs(scroller()!.scrollTop - top)).toBeLessThan(29);
      await screen.rerender(panel("/workspace"));
      await vi.waitFor(() => near(first), layout);
      await screen.rerender(panel("/worktrees/handoff"));
      await vi.waitFor(() => near(second), layout);
    },
  );

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, threadRef, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      label,
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      await using _settings = setup();
      localStorage.setItem("onicode.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await using _highlighter = await loadSharedHighlighter(["markdown"]);

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {/* Each case gets its own thread so it does not resume the previous case's scroll. */}
          {filePreview("notes.md", null, threadRef, null, {
            environmentId,
            threadId: ThreadId.make(label),
          })}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      // Native drag autoscroll moves one step per frame, so a slow runner can take seconds to
      // cross a window. Scroll a few rows at a time instead, extending the drag after each step.
      const reachedTarget = () => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        return direction === "down"
          ? firstMounted >= targetFirstMounted
          : firstMounted <= targetFirstMounted;
      };
      for (let step = 0; step < 20 && !reachedTarget(); step++) {
        scroller.scrollTop += (direction === "down" ? 20 : -20) * startRect.height;
        await vi.waitFor(() => {
          const topLine = String(Math.floor(scroller.scrollTop / startRect.height) + 1);
          expect([...rows()].some((row) => row.getAttribute("data-line") === topLine)).toBe(true);
        });
        await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      }
      expect(reachedTarget()).toBe(true);
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );

  it("collapses a select-all selection in a long file to the caret clicked inside it", async () => {
    await using _settings = setup();
    localStorage.setItem("onicode.renderMarkdown", "false");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using _highlighter = await loadSharedHighlighter(["markdown"]);
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
    const contents = `${lines.join("\n")}\n`;
    state.file = {
      relativePath: "notes.md",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    await using screen = await render(
      <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("notes.md")}
      </div>,
    );
    const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
    const row = (line: number) =>
      shadowRoot()!.querySelector<HTMLElement>(`[data-content] [data-line="${line}"]`)!;
    const selectAll = () =>
      userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
    await vi.waitFor(() =>
      expect(shadowRoot()?.querySelector('[data-content][contenteditable="true"]')).not.toBeNull(),
    );
    await userEvent.click(row(1));
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await selectAll();
    // Chrome collapses a click inside a selection on release, after the editor's pointerup.
    await userEvent.click(row(3), { position: { x: row(3).clientWidth - 4, y: 4 } });
    await userEvent.keyboard("X");

    await selectAll();
    const clipboardData = new DataTransfer();
    const copy = { clipboardData, bubbles: true, cancelable: true, composed: true };
    shadowRoot()!.querySelector("[data-content]")!.dispatchEvent(new ClipboardEvent("copy", copy));
    expect(clipboardData.getData("text/plain")).toBe(
      contents.replace("line 3 markdown content\n", "line 3 markdown contentX\n"),
    );
  });
});

describe("markdown default preview", () => {
  it("opens Markdown files in rendered preview by default and toggles back to editor", async () => {
    await using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });
    const contents = "# Release Notes\n\nBody paragraph.\n";
    state.file = {
      relativePath: "guide.md",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(filePreview("guide.md"));
    await expect.element(screen.getByRole("heading", { name: "Release Notes" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source" }))
      .toBeVisible();
    expect(screen.container.querySelector("diffs-container")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show markdown source" }));
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown" }))
      .toBeVisible();
    expect(localStorage.getItem("onicode.renderMarkdown")).toBe("false");
    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-content][contenteditable="true"]'),
      ).not.toBeNull(),
    );

    await userEvent.click(screen.getByRole("button", { name: "Show rendered markdown" }));
    await expect.element(screen.getByRole("heading", { name: "Release Notes" })).toBeVisible();
    expect(localStorage.getItem("onicode.renderMarkdown")).toBe("true");
  });

  it("still opens source view when revealing a specific line in a Markdown file", async () => {
    await using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });
    const contents = "# Release Notes\n\nTarget line.\n";
    state.file = {
      relativePath: "guide.md",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      filePreview("guide.md", null, threadRef, { line: 3, requestId: 1 }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown" }))
      .toBeVisible();
    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-content][contenteditable="true"]'),
      ).not.toBeNull(),
    );

    await userEvent.click(screen.getByRole("button", { name: "Show rendered markdown" }));
    await expect.element(screen.getByRole("heading", { name: "Release Notes" })).toBeVisible();
  });
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    await using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("keeps a read with a line cut short read-only without queuing a replacement", async () => {
    await using _settings = setup();
    // Task offsets would point past the cut, into the wrong place in the file.
    await using screen = await render(
      markdownPreview(false, `${"a".repeat(12_000)}\n\n- [ ] Keep the rest of this file\n`),
    );
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(
        `${"a".repeat(10_000)}… 2,000 more characters`,
      ),
    );
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.readOnly).toBe(true);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(checkbox.checked).toBe(false);
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    { before: "a line cut short", head: `${"a".repeat(12_000)}\n` },
    // Shared with every piece, so a cut copy would disable tasks far from it.
    {
      before: "a long link definition",
      head: `[logo]: https://example.com/${"a".repeat(11_000)}\n`,
    },
  ])("saves a task in a later piece than $before", async ({ head }) => {
    await using _settings = setup();
    const contents = `${head}\nIntro\n\n# Tasks\n\n- [ ] Ship it\n`;
    await using screen = await render(markdownPreview(false, contents));
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: contents.replace("- [ ] Ship it", "- [x] Ship it"),
      },
    });
  });

  it("cuts the lines of a block too long to render as Markdown", async () => {
    await using _settings = setup();
    await using screen = await render(markdownPreview(false, `${"a".repeat(140_000)}\n`));
    await vi.waitFor(() =>
      expect(screen.container.textContent).toContain(
        `${"a".repeat(10_000)}… 130,000 more characters`,
      ),
    );
  });

  it("scrolls a heading link to a heading in a piece the list has not mounted", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const filler = Array.from(
      { length: 300 },
      (_, index) => `Paragraph ${index} ${"filler text ".repeat(16)}`,
    ).join("\n\n");
    const contents = `[Jump to the end](#late-heading)\n\n${filler}\n\n# Late heading\n\nEnd\n`;
    await using screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "notes.md")}
      </div>,
    );
    const heading = screen.getByRole("heading", { name: "Late heading" });
    await expect.element(screen.getByRole("link", { name: "Jump to the end" })).toBeVisible();
    await expect.element(heading).not.toBeInTheDocument();
    await screen.getByRole("link", { name: "Jump to the end" }).click();
    await expect.element(heading).toBeInViewport();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    await using _settings = setup();
    await using screen = await render(markdownPreview(false));
    // The virtualized list mounts its pieces after measuring the viewport.
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    await using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("loads the new bytes when the document itself changes", async () => {
    await using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("workspace image previews", () => {
  it("keeps an unchanged image loaded across commands and reloads it on refresh", async () => {
    await using _settings = setup();
    localStorage.setItem("onicode.fileExplorerOpen", "true");
    state.assetUrl = {
      _tag: "Success",
      url: "/favicon-16x16.png",
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const image = () => screen.container.querySelector("img[src^='/favicon-16x16.png']");
    await using screen = await render(filePreview("diagram.png", "mutation-1"));
    await vi.waitFor(() => expect(image()).not.toBeNull(), { timeout: 5_000 });
    const loaded = image();

    await screen.rerender(filePreview("diagram.png", "mutation-2"));
    expect(image(), "an unchanged image was remounted").toBe(loaded);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await vi.waitFor(() => expect(image()).not.toBe(loaded));
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    await using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });

  it("loads the page signed for the open thread when the same file stays open across threads", async () => {
    await using _settings = setup();
    const page = (thread: string) => {
      state.assetUrl = {
        _tag: "Success",
        url: `about:blank#${thread}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
      return filePreview("page.html", null, threadRef, null, {
        environmentId,
        threadId: ThreadId.make(thread),
      });
    };
    await using screen = await render(page("first"));
    const frame = screen.getByTitle("page.html").last();
    await expect.element(frame).toHaveAttribute("src", "about:blank#first");
    await screen.rerender(page("second"));
    await expect.element(frame).toHaveAttribute("src", "about:blank#second");
  });

  it("loads the page signed for the new checkout when a host page stays open", async () => {
    await using _settings = setup();
    const page = (cwd: string) => {
      state.assetUrl = {
        _tag: "Success",
        url: `about:blank#${cwd}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
      return filePreview("/tmp/page.html", null, threadRef, null, threadRef, cwd);
    };
    await using screen = await render(page("/workspace"));
    const frame = screen.getByTitle("/tmp/page.html").last();
    await expect.element(frame).toHaveAttribute("src", "about:blank#/workspace");
    await screen.rerender(page("/worktree"));
    await expect.element(frame).toHaveAttribute("src", "about:blank#/worktree");
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
    {
      label: "reloads a rendered HTML preview on refresh without a server fileRevision",
      relativePath: "page.html",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
    },
    {
      label: "reloads a PDF preview on refresh when fileRevision advances",
      relativePath: "report.pdf",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    await using _settings = setup();
    localStorage.setItem("onicode.fileExplorerOpen", "true");
    const isPdf = relativePath.endsWith(".pdf");
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, workspaceMutationId));
    // FileDocument keeps the shown frame last while a refreshed revision loads beneath it.
    const shownIframe = screen.getByTitle(relativePath).last();
    const startsWith = (prefix: string) =>
      expect.stringMatching(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await expect.element(shownIframe).toHaveAttribute("src", startsWith(v1Url));
    await expect.element(shownIframe).not.toHaveAttribute("aria-hidden", "true");

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await expect.element(shownIframe).toHaveAttribute("src", startsWith(v2Url));
    await expect.element(shownIframe).not.toHaveAttribute("aria-hidden", "true");
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("workspace large file preview refresh", () => {
  it.each([
    {
      label: "reloads a large file preview on refresh when fileRevision advances",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
      assetPath: "/assets/large-refresh-rev.md",
    },
    {
      label: "reloads a large file preview on refresh without a server fileRevision",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
      assetPath: "/assets/large-refresh-legacy.md",
    },
  ])("$label", async ({ workspaceMutationId, withFileRevision, assetPath }) => {
    await using _settings = setup();
    localStorage.setItem("onicode.fileExplorerOpen", "true");
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    let waitingForRefresh = false;
    state.assetUrlForRevision = (revision) => {
      const refreshed = (revision ?? null) !== workspaceMutationId;
      if (refreshed && waitingForRefresh) {
        return {
          _tag: "Success",
          url: `${assetPath}?v=1`,
          expiresAt: Number.MAX_SAFE_INTEGER,
          waiting: true,
          ...(withFileRevision ? { fileRevision: "rev-1" } : {}),
        };
      }
      return {
        _tag: "Success",
        url: refreshed ? `${assetPath}?v=2` : `${assetPath}?v=1`,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      const version = url.searchParams.get("v");
      if (version === "1") return Promise.resolve(new Response("Initial large body.\n"));
      if (version === "2") return Promise.resolve(new Response("Updated large body.\n"));
      return Promise.resolve(new Response("", { status: 404 }));
    });

    await using screen = await render(filePreview("large.md", workspaceMutationId));
    await expect.element(screen.getByText("Initial large body.")).toBeVisible();

    waitingForRefresh = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    waitingForRefresh = false;
    await act(() => {
      state.notifyAssetUrl();
    });
    await screen.rerender(filePreview("large.md", workspaceMutationId));

    await expect.element(screen.getByText("Updated large body.")).toBeVisible();
  });

  it("shows the refreshed first megabyte with the refreshed download, not the old one", async () => {
    await using _settings = setup();
    localStorage.setItem("onicode.fileExplorerOpen", "true");
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    const assetPath = "/assets/large-refresh-preview.md";
    state.assetUrlForRevision = (revision) => ({
      _tag: "Success",
      url: `${assetPath}?v=${(revision ?? null) === null ? 1 : 2}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const updatedDownload = Promise.withResolvers<Response>();
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      return url.searchParams.get("v") === "1"
        ? Promise.resolve(new Response("Initial large body.\n"))
        : updatedDownload.promise;
    });

    await using screen = await render(filePreview("large.md", null));
    await expect.element(screen.getByText("Initial large body.")).toBeVisible();

    // The new URL is minted at once while the first megabyte is still being read again.
    state.filePending = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await expect
      .element(screen.getByRole("status", { name: "Loading file", exact: true }))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Initial preview.");

    state.file = {
      relativePath: "large.md",
      contents: "Updated preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    state.filePending = false;
    await screen.rerender(filePreview("large.md", null));
    await expect.element(screen.getByText("Updated preview.")).toBeVisible();

    updatedDownload.resolve(new Response("Updated large body.\n"));
    await expect.element(screen.getByText("Updated large body.")).toBeVisible();
  });

  it("keeps an unchanged large file loaded on refresh", async () => {
    await using _settings = setup();
    localStorage.setItem("onicode.fileExplorerOpen", "true");
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    const assetPath = "/assets/large-refresh-unchanged.md";
    state.assetUrlForRevision = () => ({
      _tag: "Success",
      url: assetPath,
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "rev-1",
    });
    const realFetch = globalThis.fetch;
    let downloads = 0;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      downloads += 1;
      return Promise.resolve(new Response(`Large body ${downloads}.\n`));
    });

    await using screen = await render(filePreview("large.md", null));
    await expect.element(screen.getByText("Large body 1.")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await screen.rerender(filePreview("large.md", null));

    await expect.element(screen.getByText("Large body 1.")).toBeVisible();
    expect(downloads).toBe(1);
  });
});

describe("save file", () => {
  it("keeps a file's save busy until it lands, after showing other files", async () => {
    await using _settings = setup();
    const saved = Promise.withResolvers<void>();
    state.downloadFile.mockReturnValueOnce(saved.promise);
    const text = (relativePath: string, byteLength = 1) => {
      state.file = { relativePath, contents: "x", byteLength, truncated: byteLength > 1 };
      return filePreview(relativePath);
    };
    await using screen = await render(text("a.txt"));
    await userEvent.click(screen.getByRole("button", { name: "Save file" }));
    await expect.element(screen.getByRole("button", { name: "Preparing file…" })).toBeDisabled();

    await screen.rerender(text("b.txt"));
    await userEvent.click(screen.getByRole("button", { name: "Save file" }));
    // A file past the preview limit saves through the same download.
    await screen.rerender(text("big.log", 2_000_000));
    await userEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(state.downloadFile.mock.calls).toEqual([
      ["/workspace", "/workspace/a.txt"],
      ["/workspace", "/workspace/b.txt"],
      ["/workspace", "/workspace/big.log"],
    ]);

    await screen.rerender(text("a.txt"));
    await expect.element(screen.getByRole("button", { name: "Preparing file…" })).toBeDisabled();
    saved.resolve();
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeEnabled();
  });
});

describe("rendered Markdown select all", () => {
  it("copies the whole chunked file with its own line endings", async () => {
    await using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "cr.md")}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("copies only a word selected inside the preview", async () => {
    await using _settings = setup();
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, "---\ntitle: Internal draft\n---\n\nHello\n", "draft.md")}
      </div>,
    );
    await userEvent.dblClick(screen.getByText("Hello"));
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied?.trim()).toBe("Hello");
  });

  it("copies every section when the native Select All command runs", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 500 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // The context menu's and Edit menu's Select All run this command, not a key event.
    document.execCommand("selectAll");
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      // Unhandled, the browser copies the selection as the page renders it.
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toContain("Section 0");
    expect(copied).toContain("Section 250");
    expect(copied).toContain("Section 499");
  });

  it("keeps a selection's start while it is dragged across offscreen sections", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 2000 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "dragged.md")}
      </div>,
    );
    const paragraphText = (index: number) =>
      [...document.querySelectorAll("p")].find(
        (paragraph) => paragraph.textContent === `Paragraph ${index}.`,
      )?.firstChild ?? null;
    const start = await vi.waitFor(() => {
      const text = paragraphText(1);
      expect(text).not.toBeNull();
      return text!;
    });
    await userEvent.click(start.parentElement!);
    const selection = document.getSelection()!;
    const selectionChange = () =>
      new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
    let changed = selectionChange();
    selection.setBaseAndExtent(start, 5, start, 6);
    await changed;
    const scroller = document.querySelector<HTMLElement>("[data-file-content-focus]")!;
    // A drag that scrolls the list moves the selection's end onto each newly shown row.
    let focus: Node = start;
    let end = paragraphText(1000);
    while (!end) {
      scroller.scrollTop += 3000;
      await vi.waitFor(() => {
        const bottom = scroller.getBoundingClientRect().bottom;
        const shown = [...document.querySelectorAll("p")].findLast(
          (paragraph) =>
            paragraph.textContent?.startsWith("Paragraph") &&
            paragraph.getBoundingClientRect().top < bottom,
        )?.firstChild;
        expect(shown && shown !== focus).toBe(true);
        focus = shown!;
      });
      changed = selectionChange();
      selection.extend(focus, 4);
      await changed;
      end = paragraphText(1000);
    }
    selection.extend(end, 4);
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toMatch(/^raph 1\./);
    expect(copied).toContain("Section 600");
    expect(copied).toMatch(/Section 1000\n+Para$/);
  });
});

describe("rendered Markdown keyboard scrolling", () => {
  const longMarkdown = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
  ).join("\n");
  const withAppCss = () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    return { [Symbol.dispose]: () => style.remove() };
  };
  const scroller = () => {
    const list = document.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(list).not.toBeNull();
    return list!;
  };

  it("scrolls with PageDown after clicking the rendered text", async () => {
    await using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    await userEvent.click(heading);
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });

  it("pages with Space and Shift+Space instead of typing into the composer", async () => {
    await using _settings = setup();
    using _style = withAppCss();
    const typed: string[] = [];
    const redirect = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event)) return;
      event.preventDefault();
      typed.push(event.key);
    };
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    window.addEventListener("keydown", redirect, true);
    using _redirect = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
    };
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
    const scrollEnd = () =>
      new Promise((resolve) => scroller().addEventListener("scrollend", resolve, { once: true }));
    const settled = scrollEnd();
    await userEvent.keyboard(" ");
    await settled;
    expect(typed).toEqual([]);
    const paged = scroller().scrollTop;
    expect(paged).toBeGreaterThan(0);
    await userEvent.keyboard("{Shift>} {/Shift}");
    // The smooth scroll back can end a few pixels short of the top under load.
    await vi.waitFor(() => expect(scroller().scrollTop).toBeLessThan(paged));
    expect(typed).toEqual([]);
  });

  it.each([
    ["focus moves into the panel", undefined],
    ["a tree row opens the file", "[data-file-content-focus]"],
  ])("scrolls with PageDown once %s", async (_case, selector) => {
    await using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        style={{ height: 600, display: "flex", flexDirection: "column" }}
      >
        <div data-right-panel-surface-content style={{ display: "contents" }}>
          {markdownPreview(false, longMarkdown, "long.md")}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("h2")).not.toBeNull();
      expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    });
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    if (selector) focus.request({ area: "panel", selector });
    else focus.focus("panel");
    await vi.waitFor(() => expect(document.activeElement).toBe(scroller()));
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });
});

describe("rendered Markdown relative images", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
  ])("resolves relative images in %s against its folder", async (relativePath, expectedPath) => {
    await using _settings = setup();
    await using _screen = await render(
      markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
    );
    await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
    expect(state.assetResources).toContainEqual(
      expect.objectContaining({ _tag: "media-file", path: expectedPath }),
    );
  });
});
describe("rendered Markdown image refresh", () => {
  it.each([
    { label: "a file", truncated: false },
    { label: "a file past the 1 MB read", truncated: true },
  ])(
    "re-mints embedded workspace images in $label when workspace files refresh",
    async ({ truncated }) => {
      await using _settings = setup();
      localStorage.setItem("onicode.fileExplorerOpen", "true");
      const largeFilePath = "/assets/large-image-refresh.md";
      const realFetch = globalThis.fetch;
      using _fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) =>
          new URL(String(input), location.href).pathname === largeFilePath
            ? Promise.resolve(new Response("![diagram](diagram.png)\n"))
            : realFetch(input, init),
        );
      const seenRevisions: Array<string | null | undefined> = [];
      state.assetUrlForRevision = (revision, resource) => {
        if (resource?._tag === "media-file" && resource.disposition === "attachment") {
          return { _tag: "Success", url: largeFilePath, expiresAt: Number.MAX_SAFE_INTEGER };
        }
        seenRevisions.push(revision);
        return {
          _tag: "Success",
          url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
          expiresAt: Number.MAX_SAFE_INTEGER,
        };
      };
      await using screen = await render(markdownPreview(truncated, "![diagram](diagram.png)\n"));
      await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
      const loaded = seenRevisions.at(-1);

      await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

      await vi.waitFor(() => {
        expect(seenRevisions.at(-1)).toEqual(expect.any(String));
        expect(seenRevisions.at(-1)).not.toBe(loaded);
      });
    },
  );
});

function withPreviewAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function opened(positionKey: string, children: ReactNode, height = 400) {
  return (
    <PreviewPositionKey value={positionKey}>
      <div style={{ width: 500, height, display: "flex", flexDirection: "column" }}>{children}</div>
    </PreviewPositionKey>
  );
}

describe("large text scroll position", () => {
  const log = (count: number, indexing = false, revealLine?: number) => (
    <VirtualTablePreview
      name="app.log"
      indexing={indexing}
      revealLine={revealLine ?? null}
      revealRequestId={1}
      count={count}
      columns={1}
      source
      getRows={(page) =>
        Array.from({ length: PREVIEW_PAGE_ROWS }, (_, row) => [
          `entry ${page * PREVIEW_PAGE_ROWS + row + 1}`,
        ])
      }
    />
  );
  const scroller = () =>
    document
      .querySelector<HTMLElement>("[data-preview-row]")
      ?.closest<HTMLElement>(".overflow-auto") ?? expect.unreachable();
  const firstVisibleRow = () => {
    const top = scroller().getBoundingClientRect().top;
    const row = Array.from(scroller().querySelectorAll<HTMLElement>("[data-preview-row]")).find(
      (node) => node.getBoundingClientRect().bottom > top + 1,
    );
    return Number(row?.dataset.previewRow);
  };

  it("remembers lines a keypress moves past without moving the rounded scroll position", async () => {
    using _style = withPreviewAppCss();
    {
      await using _screen = await render(opened("vast.log", log(10_000_000)));
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(0));
      scroller().focus();
      for (let press = 0; press < 3; press++) await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => expect(firstVisibleRow()).toBe(3));
    }
    await using _screen = await render(opened("vast.log", log(10_000_000)));
    await vi.waitFor(() => expect(firstVisibleRow()).toBe(3));
  });
});

describe("source file highlight quoting", () => {
  it("quotes a multi-line highlighted selection into the composer and opens comment form from the floating toolbar", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const quoteThread = {
      environmentId,
      threadId: ThreadId.make("quote-highlight-thread"),
    };
    const contents = [
      "const alpha = 1;",
      "const beta = 2;",
      "const gamma = 3;",
      "const delta = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/sample.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/sample.ts", null, quoteThread, null, quoteThread)}
      </div>,
    );

    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    const firstLine = root.querySelector<HTMLElement>('[data-line="1"]')!;
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });

    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowDown}{ArrowRight}{/Shift}");
    const quoteButton = await vi.waitFor(() => {
      const toolbar = document.querySelector("[data-file-selection-toolbar]");
      expect(toolbar).not.toBeNull();
      const button = toolbar!.querySelector<HTMLButtonElement>(
        'button[aria-label="Quote selection in composer"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });

    await userEvent.click(quoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({
        filePath: "src/sample.ts",
        sectionId: "file:src/sample.ts",
        sectionTitle: "File excerpt",
        rangeLabel: "L1 to L3",
        text: "",
        fenceLanguage: "ts",
        diff: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;",
      });
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Highlight again and click Comment -> inline form exposes zero-note Quote action.
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    const commentButton = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '[data-file-selection-toolbar] button[aria-label="Comment on selection"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    await userEvent.click(commentButton);
    const inlineQuoteButton = await vi.waitFor(() => {
      const annotation = screen.container.querySelector("[data-diff-comment-annotation]");
      expect(annotation).not.toBeNull();
      const button = Array.from(annotation!.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Quote",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await userEvent.click(inlineQuoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(2);
      expect(comments[1]).toMatchObject({
        rangeLabel: "L1 to L2",
        sectionTitle: "File excerpt",
        text: "",
      });
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    });
  });

  it("dismisses the floating toolbar on Escape and when the file reloads from disk", async () => {
    await using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const dismissThread = {
      environmentId,
      threadId: ThreadId.make("quote-dismiss-thread"),
    };
    const renderFile = (contents: string) => {
      state.file = {
        relativePath: "src/dismiss.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div className="flex h-[500px] w-[800px] flex-col">
          {filePreview("src/dismiss.ts", null, dismissThread, null, dismissThread)}
        </div>
      );
    };

    await using screen = await render(renderFile("const one = 1;\nconst two = 2;\n"));
    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    const firstLine = root.querySelector<HTMLElement>('[data-line="1"]')!;
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });

    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await screen.rerender(renderFile("const one = 10;\nconst two = 20;\n"));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );
  });
});
