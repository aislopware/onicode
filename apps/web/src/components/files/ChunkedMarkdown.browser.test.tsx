import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { joinMarkdownChunks, type MarkdownChunk } from "@onicode/shared/markdownChunks";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";

import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, disposeWithTest, render } from "../../../test/render";
import { ChunkedMarkdown } from "./ChunkedMarkdown";

function createPopoutFrame() {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position: fixed; left: 0; top: 0; width: 720px; height: 600px; border: 0";
  document.body.append(frame);
  const popout = frame.contentWindow as Window & typeof globalThis;
  const host = popout.document.createElement("div");
  host.style.cssText = "height: 600px; display: flex; flex-direction: column;";
  popout.document.body.style.margin = "0";
  popout.document.body.append(host);
  return {
    frame,
    popout,
    host,
    [Symbol.dispose]: () => frame.remove(),
  };
}

describe("ChunkedMarkdown in thread pop-out windows", () => {
  it("reveals clicked heading links, handles Select All, and copies the whole file using the pop-out window", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    using popoutFrame = createPopoutFrame();
    const { popout, host } = popoutFrame;

    const chunk0 = ["# Overview", "", "[Jump to Details](#details)", "", "Intro paragraph."].join(
      "\n",
    );
    const chunk1 = ["## Details", "", "Detailed body text."].join("\n");
    const chunks: ReadonlyArray<MarkdownChunk> = [
      { text: chunk0, lines: 5 },
      { text: chunk1, lines: 3 },
    ];

    await using _screen = await render(
      <>
        <p id="main-window-marker">Main window text</p>
        {createPortal(
          <OwnerWindowContext value={popout}>
            <ChunkedMarkdown
              chunks={chunks}
              definitions=""
              cwd="/repo"
              relativePath="docs/guide.md"
              threadRef={{
                environmentId: EnvironmentId.make("env-1"),
                threadId: ThreadId.make("thread-1"),
              }}
              workspaceMutationId={null}
            />
          </OwnerWindowContext>,
          host,
        )}
      </>,
      { router: "/" },
    );

    const anchor = await vi.waitFor(() => {
      const link = popout.document.querySelector<HTMLAnchorElement>('a[href="#details"]');
      expect(link).not.toBeNull();
      return link!;
    });
    const detailsHeading = await vi.waitFor(() => {
      const heading = popout.document.querySelector<HTMLElement>("h2[id]");
      expect(heading).not.toBeNull();
      return heading!;
    });
    expect(anchor instanceof popout.Element).toBe(true);
    expect(anchor instanceof Element).toBe(false);

    // 1. Clicking a pop-out-realm #heading anchor must match isElementOfAnyWindow and reveal the heading.
    const scrollIntoView = vi.spyOn(detailsHeading, "scrollIntoView");
    let clickEvent!: MouseEvent;
    await act(async () => {
      clickEvent = new popout.MouseEvent("click", {
        button: 0,
        bubbles: true,
        cancelable: true,
        view: popout,
      });
      anchor.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });

    // 2. Keep a distinct selection in the main window to confirm pop-out Select All and Copy stay isolated.
    const mainMarker = document.getElementById("main-window-marker")!;
    const mainRange = document.createRange();
    mainRange.selectNodeContents(mainMarker);
    const mainSelection = window.getSelection()!;
    mainSelection.removeAllRanges();
    mainSelection.addRange(mainRange);
    expect(mainSelection.toString()).toBe("Main window text");

    // 3. Mod+A inside a pop-out-realm <input> inside the surface must NOT be intercepted.
    const previewRoot = popout.document.querySelector<HTMLDivElement>('[tabindex="-1"]')!;
    const popoutInput = popout.document.createElement("input");
    popoutInput.value = "find query";
    previewRoot.append(popoutInput);
    let inputSelectAll!: KeyboardEvent;
    await act(async () => {
      popoutInput.focus();
      inputSelectAll = new popout.KeyboardEvent("keydown", {
        key: "a",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        view: popout,
      });
      popoutInput.dispatchEvent(inputSelectAll);
    });
    expect(inputSelectAll.defaultPrevented).toBe(false);
    popoutInput.remove();

    // 4. Mod+A on pop-out markdown content selects the pop-out preview container without touching main window.
    let selectAllEvent!: KeyboardEvent;
    await act(async () => {
      previewRoot.focus();
      selectAllEvent = new popout.KeyboardEvent("keydown", {
        key: "a",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        view: popout,
      });
      detailsHeading.dispatchEvent(selectAllEvent);
    });
    expect(selectAllEvent.defaultPrevented).toBe(true);
    expect(window.getSelection()?.toString()).toBe("Main window text");
    expect(popout.getSelection()?.rangeCount).toBe(1);

    // 5. Copy when all of ChunkedMarkdown is selected in the pop-out copies the whole joined markdown.
    const clipboardStore = new Map<string, string>();
    const clipboardData = {
      clearData: vi.fn(() => clipboardStore.clear()),
      setData: vi.fn((type: string, data: string) => {
        clipboardStore.set(type, data);
      }),
    };
    const copyEvent = new popout.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copyEvent, "clipboardData", { value: clipboardData });
    await act(async () => {
      previewRoot.dispatchEvent(copyEvent);
    });
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(clipboardData.clearData).toHaveBeenCalledOnce();
    expect(clipboardStore.get("text/plain")).toBe(joinMarkdownChunks(chunks));

    // 6. Partial selection in the pop-out does not hijack Copy.
    const partialRange = popout.document.createRange();
    partialRange.selectNodeContents(detailsHeading);
    const popoutSelection = popout.getSelection()!;
    popoutSelection.removeAllRanges();
    popoutSelection.addRange(partialRange);
    const partialCopyEvent = new popout.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(partialCopyEvent, "clipboardData", { value: clipboardData });
    await act(async () => {
      previewRoot.dispatchEvent(partialCopyEvent);
    });
    expect(partialCopyEvent.defaultPrevented).toBe(false);
  });
});
