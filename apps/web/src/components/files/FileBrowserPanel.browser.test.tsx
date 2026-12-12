import { EnvironmentId, type ProjectEntry } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";
import { writeExpandedDirectories } from "./fileTreeExpansion";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: () => Promise<void>;
  refresh: () => void;
  revalidate: (directoryPath: string) => void;
  ready: boolean;
  error: null;
  isPending: boolean;
  loadingDirectories: ReadonlySet<string>;
} = {
  entries,
  load: () => Promise.resolve(),
  refresh: () => {},
  revalidate: () => {},
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories,
};
const pathSearch = {
  entries: [],
  isPending: false,
  error: null,
  truncated: false,
  refresh: () => {},
};

vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => directory }));
vi.mock("~/state/queries", () => ({ useProjectPathSearch: () => pathSearch }));
vi.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ buildItems: () => [], activate: () => Promise.resolve() }),
}));
const downloadFile = vi.fn();
vi.mock("./useFileDownload", () => ({ useFileDownload: () => downloadFile }));
vi.mock("~/hooks/useWorkspaceMutationRefresh", () => ({ useWorkspaceMutationRefresh: () => {} }));

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

function findTreeScroller(): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const scroller = host.shadowRoot?.querySelector<HTMLElement>(
      "[data-file-tree-virtualized-scroll]",
    );
    if (scroller) return scroller;
  }
  return null;
}

function isTreeRowInView(path: string): boolean {
  const rowRect = findTreeRow(path)?.getBoundingClientRect();
  const scrollerRect = findTreeScroller()?.getBoundingClientRect();
  return (
    rowRect !== undefined &&
    scrollerRect !== undefined &&
    rowRect.top >= scrollerRect.top &&
    rowRect.bottom <= scrollerRect.bottom
  );
}

function sizedContainer(): HTMLElement {
  const container = document.createElement("div");
  container.style.cssText = "display:flex;flex-direction:column;height:300px;width:300px";
  return container;
}

function withDirectoryListing(listing: readonly ProjectEntry[]): Disposable {
  directory.entries = listing;
  return {
    [Symbol.dispose]: () => {
      directory.entries = entries;
      directory.ready = true;
    },
  };
}

describe("FileBrowserPanel", () => {
  it("dragging a file row carries a composer mention without opening it, and dragend releases it", async () => {
    const onOpenFile = vi.fn();
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    const row = findTreeRow("README.md")!;

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    // The tree selects the row the drag picked up; mid-drag that must not open it.
    row.click();
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));

    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toContain("README.md");
    expect(onOpenFile).not.toHaveBeenCalled();

    row.dispatchEvent(new DragEvent("dragend", { bubbles: true, composed: true, dataTransfer }));
    await vi.waitFor(() => expect(row.getAttribute("aria-selected")).not.toBe("true"));

    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(1));

    // The selection stays put, so reopening the selected file must not depend on a selection change.
    row.click();
    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(2));
  });

  it("search keeps typed spaces and casing while filtering", async () => {
    using _listing = withDirectoryListing([...entries, { path: "my notes.md", kind: "file" }]);
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-search-spaces"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.type(search, "My notes");

    await expect.element(search).toHaveValue("My notes");
    await vi.waitFor(() => {
      expect(findTreeRow("my notes.md")).not.toBeNull();
      expect(findTreeRow("README.md")).toBeNull();
    });
  });

  it("keeps an open search accurate when a very large folder listing arrives", async () => {
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-large-folder-3"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    using _listing = withDirectoryListing([
      ...entries,
      { path: "lib", kind: "directory" },
      { path: "lib/generated-existing.ts", kind: "file" },
    ]);
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await userEvent.fill(search, "generated-");
    await vi.waitFor(() => expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull());

    directory.entries = [
      ...directory.entries,
      ...Array.from({ length: 2_000 }, (_, index): ProjectEntry => {
        const name = String((index * 7_919) % 2_000).padStart(4, "0");
        return { path: `src/generated-${name}.ts`, kind: "file" };
      }),
    ];
    await screen.rerender(renderPanel());

    await vi.waitFor(() => expect(findTreeRow("src/generated-0000.ts")).not.toBeNull());
    expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull();
    await expect.element(search).toHaveValue("generated-");
  });

  describe("revealing a folder while folders above it are still loading", () => {
    const roots = Array.from({ length: 12 }, (_, index): ProjectEntry => {
      return { path: `d${String(index).padStart(2, "0")}`, kind: "directory" };
    });
    const listing = (parent: string, count: number) =>
      Array.from({ length: count }, (_, index): ProjectEntry => {
        return { path: `${parent}/f${String(index).padStart(3, "0")}.ts`, kind: "file" };
      });
    const renderPanel = (cwd: string) => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd={cwd}
        projectName="repo"
        selectedPath="d09"
        selectedPathRevealId={1}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    // The tree mounts empty and measures itself before the first listing arrives, as it does for real.
    async function renderRevealedPanel(cwd: string) {
      writeExpandedDirectories(`env-files:${cwd}`, ["d01/", "d01/sub/"]);
      directory.ready = false;
      await using stack = new AsyncDisposableStack();
      const screen = stack.use(await render(renderPanel(cwd), { container: sizedContainer() }));
      directory.entries = roots;
      directory.ready = true;
      await screen.rerender(renderPanel(cwd));
      await vi.waitFor(() => expect(isTreeRowInView("d09/")).toBe(true));
      stack.move();
      return screen;
    }

    it.each([
      {
        input: "the wheel",
        cwd: "/repo-reveal-user-wheel",
        moveToTop: async (scroller: HTMLElement) => {
          scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, composed: true }));
          scroller.scrollTop = 0;
        },
      },
      {
        input: "a key the tree handles",
        cwd: "/repo-reveal-user-key",
        moveToTop: async (scroller: HTMLElement) => {
          findTreeRow("d09/")!.focus();
          await userEvent.keyboard("{Home}");
          await vi.waitFor(() => expect(scroller.scrollTop).toBe(0));
        },
      },
    ])(
      "leaves the scroll position alone once the user moves with $input",
      async ({ cwd, moveToTop }) => {
        using _listing = withDirectoryListing([]);
        await using screen = await renderRevealedPanel(cwd);

        const scroller = findTreeScroller()!;
        await moveToTop(scroller);
        directory.entries = [...roots, ...listing("d01", 60)];
        await screen.rerender(renderPanel(cwd));
        await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(60 * 24));

        expect(scroller.scrollTop).toBe(0);
      },
    );
  });
});
