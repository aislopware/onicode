import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { ReactNode } from "react";

import { act, fakeTimers, render } from "../../../test/render";
import { ThemeEditorPanel } from "./ThemeEditorPanel";

async function renderPanel(appContent?: ReactNode) {
  await page.viewport(1280, 900);
  await using stack = new AsyncDisposableStack();
  // Synthetic pointer ids are not active pointers, so the browser would reject capture.
  stack.use(vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockImplementation(() => {}));
  // Tailwind is not loaded here; give the panel its fixed, card-sized box.
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = "[data-theme-editor-panel]{position:fixed;width:400px;height:300px}";
  stack.defer(() => style.remove());
  const screen = stack.use(
    await render(
      <>
        {appContent}
        <ThemeEditorPanel
          open
          onOpenChange={() => {}}
          onSaved={() => true}
          editingTheme={null}
          initialAppearance="dark"
          restoreTheme={() => {}}
        />
      </>,
    ),
  );
  const panel = screen.getByRole("dialog", { name: "Create theme" });
  await expect.element(panel).toBeVisible();
  const owned = stack.move();
  return {
    panel: panel.element() as HTMLElement,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

// The editor floats beside the Settings dialog, whose Esc handler sits on the document.

// The modal Settings dialog marks the editor inert, hiding it from role queries and pointer input.

describe("ThemeEditorPanel", () => {
  it("previews typed CSS after a pause instead of on each keystroke", async () => {
    await using _view = await renderPanel();
    await userEvent.click(page.getByRole("button", { name: "Custom CSS" }));
    const editor = page
      .getByRole("textbox", { name: "Custom CSS" })
      .element() as HTMLTextAreaElement;
    using replaceSync = vi.spyOn(CSSStyleSheet.prototype, "replaceSync");
    using _timers = fakeTimers();
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          editor,
          value,
        );
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });

    await type("body { color: red");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await type("body { color: red; }");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(replaceSync).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(replaceSync.mock.calls).toEqual([["body { color: red; }"]]);
  });
});
