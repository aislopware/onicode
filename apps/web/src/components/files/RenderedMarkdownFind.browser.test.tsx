import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, disposeWithTest, render } from "../../../test/render";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";

function createPopoutFrame() {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position: fixed; left: 0; top: 0; width: 640px; height: 480px; border: 0";
  document.body.append(frame);
  const popout = frame.contentWindow as Window & typeof globalThis;
  const host = popout.document.createElement("div");
  popout.document.body.append(host);
  return {
    frame,
    popout,
    host,
    [Symbol.dispose]: () => frame.remove(),
  };
}

function dispatchModF(target: EventTarget, view: Window & typeof globalThis): KeyboardEvent {
  const event = new view.KeyboardEvent("keydown", {
    key: "f",
    code: "KeyF",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    view,
  });
  target.dispatchEvent(event);
  return event;
}

describe("RenderedMarkdownFind in thread pop-out windows", () => {
  it("opens from the pop-out preview shortcut, paints highlights in the pop-out window only, and restores focus on Escape", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    using popoutFrame = createPopoutFrame();
    const { popout, host } = popoutFrame;

    await using _screen = await render(
      <>
        <div data-preview-panel-mode="inline">
          <button type="button">Main header</button>
          <RenderedMarkdownFind fileKey="main.md" content="main" rowCount={1}>
            <div data-markdown-find-row={0}>
              <p>Main quartermaster note.</p>
            </div>
          </RenderedMarkdownFind>
        </div>
        {createPortal(
          <div data-preview-panel-mode="inline">
            <div data-file-browser-panel="">
              <button type="button">Pop-out file tree</button>
            </div>
            <button type="button">Pop-out header</button>
            <RenderedMarkdownFind fileKey="popout.md" content="popout" rowCount={2}>
              <div data-markdown-find-row={0}>
                <p>
                  The <strong>quarter</strong>master signs.
                </p>
              </div>
              <div data-markdown-find-row={1}>
                <p>A second quartermaster waits.</p>
              </div>
            </RenderedMarkdownFind>
          </div>,
          host,
        )}
      </>,
      { router: false },
    );

    const mainHeader = document.querySelector<HTMLButtonElement>("button")!;
    const popoutTreeButton = popout.document.querySelector<HTMLButtonElement>(
      "[data-file-browser-panel] button",
    )!;
    const popoutHeader = [...popout.document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Pop-out header",
    )!;

    // Focus in the main window's preview header while testing pop-out guards.
    mainHeader.focus();
    expect(document.activeElement).toBe(mainHeader);

    // Focus inside the pop-out file tree must not open the pop-out markdown find bar.
    popoutTreeButton.focus();
    expect(popout.document.activeElement).toBe(popoutTreeButton);
    await act(async () => {
      dispatchModF(popoutTreeButton, popout);
    });
    expect(popout.document.querySelector('input[role="searchbox"]')).toBeNull();
    expect(document.querySelector('input[role="searchbox"]')).toBeNull();

    // Focus on the pop-out preview header opens find ONLY in the pop-out window.
    popoutHeader.focus();
    expect(popout.document.activeElement).toBe(popoutHeader);
    let openEvent!: KeyboardEvent;
    await act(async () => {
      openEvent = dispatchModF(popoutHeader, popout);
    });
    expect(openEvent.defaultPrevented).toBe(true);
    expect(document.querySelector('input[role="searchbox"]')).toBeNull();

    const searchbox = popout.document.querySelector<HTMLInputElement>(
      'input[role="searchbox"][aria-label="Find in file"]',
    );
    expect(searchbox).not.toBeNull();
    expect(popout.document.activeElement).toBe(searchbox);

    // Type a query into the pop-out searchbox and verify highlights stay in popout.CSS.highlights.
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      valueSetter?.call(searchbox!, "quartermaster");
      searchbox!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(popout.document.querySelector('[role="status"]')?.textContent).toBe("1/2");
    });
    expect(popout.CSS.highlights.get("oni-file-find")?.size).toBe(2);
    expect(popout.CSS.highlights.get("oni-file-find-active")?.size).toBe(1);
    expect(window.CSS.highlights.get("oni-file-find")?.size ?? 0).toBe(0);
    expect(window.CSS.highlights.get("oni-file-find-active")?.size ?? 0).toBe(0);

    // Step to the second match via Next match, then press Mod+F again without losing previousFocus.
    const nextButton = popout.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Next match"]',
    )!;
    await act(async () => {
      nextButton.focus();
      nextButton.click();
    });
    await vi.waitFor(() => {
      expect(popout.document.querySelector('[role="status"]')?.textContent).toBe("2/2");
    });
    expect(popout.CSS.highlights.get("oni-file-find-active")?.size).toBe(1);
    const activeRange = [...(popout.CSS.highlights.get("oni-file-find-active") ?? [])][0] as Range;
    expect(activeRange.toString()).toBe("quartermaster");
    expect(
      popout.document
        .querySelector('[data-markdown-find-row="1"]')
        ?.contains(activeRange.startContainer),
    ).toBe(true);

    // Mutate a row via innerHTML (creating pop-out-realm DOM nodes) and ensure counts repaint.
    await act(async () => {
      const row1 = popout.document.querySelector('[data-markdown-find-row="1"]')!;
      row1.innerHTML = "<p>A second quartermaster and third quartermaster wait.</p>";
    });
    await vi.waitFor(() => {
      expect(popout.document.querySelector('[role="status"]')?.textContent).toBe("2/3");
    });
    expect(popout.CSS.highlights.get("oni-file-find")?.size).toBe(3);

    await act(async () => {
      dispatchModF(nextButton, popout);
    });
    expect(popout.document.activeElement).toBe(searchbox);

    // Pressing Escape on a pop-out-realm element inside the find surface closes Find,
    // clears pop-out highlights, and restores focus to the pop-out header button.
    const popoutSpan = popout.document.createElement("span");
    popoutSpan.tabIndex = 0;
    popout.document.querySelector('[data-markdown-find-row="0"]')!.append(popoutSpan);
    await act(async () => {
      popoutSpan.focus();
      popoutSpan.dispatchEvent(
        new popout.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          view: popout,
        }),
      );
    });
    expect(popout.document.querySelector('input[role="searchbox"]')).toBeNull();
    expect(popout.CSS.highlights.get("oni-file-find")?.size ?? 0).toBe(0);
    expect(popout.CSS.highlights.get("oni-file-find-active")?.size ?? 0).toBe(0);
    expect(popout.document.activeElement).toBe(popoutHeader);

    // Focus a true pop-out-realm button (not created via main document), open find, and verify Escape restores it.
    const popoutRealmButton = popout.document.createElement("button");
    popoutRealmButton.type = "button";
    popoutRealmButton.textContent = "Pop-out realm button";
    popout.document.querySelector("[data-preview-panel-mode]")!.append(popoutRealmButton);
    popoutRealmButton.focus();
    await act(async () => {
      dispatchModF(popoutRealmButton, popout);
    });
    const reopenedSearchbox = popout.document.querySelector<HTMLInputElement>(
      'input[role="searchbox"][aria-label="Find in file"]',
    )!;
    expect(popout.document.activeElement).toBe(reopenedSearchbox);
    await act(async () => {
      reopenedSearchbox.dispatchEvent(
        new popout.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          view: popout,
        }),
      );
    });
    expect(popout.document.activeElement).toBe(popoutRealmButton);

    // A hidden preview tab (display: none) declines Mod+F instead of opening a hidden find bar.
    const popoutPreviewPanel = popout.document.querySelector<HTMLElement>(
      "[data-preview-panel-mode]",
    )!;
    const surfaceWrapper = popoutPreviewPanel.querySelector<HTMLElement>(
      "[data-markdown-find-row]",
    )!.parentElement!;
    surfaceWrapper.style.display = "none";
    popoutRealmButton.focus();
    let hiddenEvent!: KeyboardEvent;
    await act(async () => {
      hiddenEvent = dispatchModF(popoutRealmButton, popout);
    });
    expect(hiddenEvent.defaultPrevented).toBe(false);
    expect(popout.document.querySelector('input[role="searchbox"]')).toBeNull();
  });

  it("keeps main-window find and highlights isolated while a pop-out preview is open", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    using popoutFrame = createPopoutFrame();
    const { popout, host } = popoutFrame;

    await using _screen = await render(
      <>
        <div data-preview-panel-mode="inline">
          <button type="button">Main header</button>
          <RenderedMarkdownFind fileKey="main.md" content="main" rowCount={1}>
            <div data-markdown-find-row={0}>
              <p>Main needle text.</p>
            </div>
          </RenderedMarkdownFind>
        </div>
        {createPortal(
          <div data-preview-panel-mode="inline">
            <button type="button">Pop-out header</button>
            <RenderedMarkdownFind fileKey="popout.md" content="popout" rowCount={1}>
              <div data-markdown-find-row={0}>
                <p>Pop-out needle text.</p>
              </div>
            </RenderedMarkdownFind>
          </div>,
          host,
        )}
      </>,
      { router: false },
    );

    const mainHeader = document.querySelector<HTMLButtonElement>("button")!;
    mainHeader.focus();
    await act(async () => {
      dispatchModF(mainHeader, window);
    });

    const mainSearchbox = document.querySelector<HTMLInputElement>(
      'input[role="searchbox"][aria-label="Find in file"]',
    );
    expect(mainSearchbox).not.toBeNull();
    expect(popout.document.querySelector('input[role="searchbox"]')).toBeNull();

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      valueSetter?.call(mainSearchbox!, "needle");
      mainSearchbox!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="status"]')?.textContent).toBe("1/1");
    });
    expect(window.CSS.highlights.get("oni-file-find")?.size).toBe(1);
    expect(popout.CSS.highlights.get("oni-file-find")?.size ?? 0).toBe(0);
  });
});
