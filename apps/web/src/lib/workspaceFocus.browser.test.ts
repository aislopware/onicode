import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import {
  createWorkspaceFocusController,
  queueWorkspaceFocusFromPalette,
  requestWorkspaceFocus,
  restoreWorkspaceFocusFromPalette,
  startWorkspaceFocus,
} from "./workspaceFocus";

function setup() {
  const root = document.createElement("div");
  document.body.append(root);
  const controller = createWorkspaceFocusController(document);
  const area = (name: string, order: number, parent: HTMLElement = root) => {
    const element = document.createElement("section");
    element.dataset.workspaceArea = name;
    element.dataset.workspaceOrder = String(order);
    element.tabIndex = -1;
    const button = document.createElement("button");
    button.textContent = name;
    element.append(button);
    parent.append(element);
    return { element, button };
  };
  const append = (html: string) => {
    root.insertAdjacentHTML("beforeend", html);
    return root.lastElementChild as HTMLElement;
  };
  return {
    area,
    append,
    controller,
    [Symbol.dispose]() {
      controller.dispose();
      root.remove();
    },
  };
}

/** Mirrors MessagesTimeline's scroller, which takes focus so the keyboard scrolls it. */
function conversationScroller(height: number) {
  const timeline = document.createElement("div");
  timeline.style.cssText = `height: ${height}px; overflow-y: auto`;
  timeline.tabIndex = -1;
  timeline.dataset.workspaceFocusDefault = "";
  return timeline;
}

describe("workspace area focus", () => {
  it("cycles in workspace order in both directions, independent of DOM order", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    sidebar.button.focus();
    fixture.controller.move(1);
    // Without a timeline (an empty thread), the region takes focus rather than its first button.
    expect(document.activeElement).toBe(conversation.element);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(composer.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(panel.button);
    fixture.controller.move(1);
    expect(document.activeElement).toBe(sidebar.button);
    fixture.controller.move(-1);
    expect(document.activeElement).toBe(panel.button);
  });

  it.each([
    { after: "focus left it for the body", remount: false },
    { after: "it remounted", remount: true },
  ])("moves on from a side chat after $after", ({ remount }) => {
    using fixture = setup();
    fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    const sideComposer = fixture.area("composer", 2, panel.element);
    sideComposer.button.focus();
    // The palette's "Focus Next Workspace Area" moves after its own focus has gone.
    sideComposer.button.blur();
    if (remount) {
      sideComposer.element.remove();
      fixture.area("composer", 2, panel.element);
    }
    fixture.controller.move(1);
    expect(document.activeElement).toBe(panel.button);
  });

  it("skips hidden, inert, and maximized-away areas", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 3);
    const terminal = fixture.area("terminal", 4);
    conversation.element.dataset.chatColumnMaximizedAway = "true";
    composer.element.hidden = true;
    panel.element.dataset.workspaceUnavailable = "true";
    terminal.element.inert = true;
    sidebar.button.focus();
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(sidebar.button);
  });

  it("keeps focus inside a dialog or an open popup", () => {
    using fixture = setup();
    fixture.area("sidebar", 0);
    fixture.area("panel", 3);
    const dialog = fixture.append('<div role="dialog" tabindex="-1">Confirm</div>');
    dialog.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(dialog);
    dialog.remove();

    const popup = fixture.append(
      '<div role="listbox" data-slot="select-popup"><button role="option">Choice</button></div>',
    );
    const choice = popup.querySelector("button")!;
    choice.focus();
    expect(fixture.controller.move(1)).toBe(false);
    expect(document.activeElement).toBe(choice);
  });

  it.each([
    ["panel", "panel", "removed"],
    ["conversation", "composer", "removed"],
    ["conversation", "composer", "disabled"],
  ])("recovers focus from a %s control to the %s when %s", async (source, destination, change) => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const area = fixture.area(source, 3);
    const control = document.createElement("button");
    control.id = "pending-request";
    control.textContent = "Submit";
    if (source === "conversation") {
      // Timeline prompts sit in the scrolling timeline among other controls.
      const timeline = conversationScroller(50);
      const other = document.createElement("button");
      other.style.cssText = "display: block; height: 100px";
      timeline.append(control, other);
      area.element.append(timeline);
    } else area.element.append(control);
    control.focus();
    if (change === "disabled") control.disabled = true;
    else control.remove();
    const expected = destination === "composer" ? composer.button : area.button;
    await vi.waitFor(() => expect(document.activeElement).toBe(expected));
  });

  it("falls back to the main content when the whole area disappears", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const details = fixture.area("details", 3);
    details.button.focus();
    details.element.hidden = true;
    await vi.waitFor(() => expect(document.activeElement).toBe(composer.button));
  });

  it("focuses a side chat's message input when the panel opens on it", () => {
    using fixture = setup();
    const panel = fixture.area("panel", 3);
    const content = document.createElement("div");
    content.setAttribute("data-right-panel-surface-content", "");
    const bringBack = document.createElement("button");
    bringBack.textContent = "Bring back";
    content.append(bringBack);
    panel.element.append(content);
    const timeline = conversationScroller(50);
    timeline.append(Object.assign(document.createElement("div"), { style: "height: 400px" }));
    fixture.area("conversation", 1, content).element.append(timeline);
    const composer = fixture.area("composer", 2, content);
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    composer.element.append(editor);
    expect(fixture.controller.focus("panel")).toBe(true);
    expect(document.activeElement).toBe(editor);
    // F6 from the message input moves on to the panel's own controls.
    expect(fixture.controller.move(1)).toBe(true);
    expect(document.activeElement).toBe(bringBack);
  });

  it("visits a side chat's areas in the panel's place in the cycle", () => {
    using fixture = setup();
    const sidebar = fixture.area("sidebar", 0);
    const conversation = fixture.area("conversation", 1);
    const composer = fixture.area("composer", 2);
    const panel = fixture.area("panel", 4);
    const pane = panel.element.appendChild(document.createElement("div"));
    const sideConversation = fixture.area("conversation", 1, pane);
    const sideComposer = fixture.area("composer", 2, pane);
    const terminal = fixture.area("terminal", 5);
    const cycle = [
      sidebar.button,
      conversation.element,
      composer.button,
      sideConversation.element,
      sideComposer.button,
      panel.button,
      terminal.button,
    ];
    sidebar.button.focus();
    for (const expected of [...cycle.slice(1), sidebar.button]) {
      fixture.controller.move(1);
      expect(document.activeElement).toBe(expected);
    }
    for (const expected of cycle.toReversed()) {
      fixture.controller.move(-1);
      expect(document.activeElement).toBe(expected);
    }
  });

  it("waits for a requested area to mount", async () => {
    using fixture = setup();
    fixture.area("composer", 2);
    fixture.controller.request({ area: "pull-requests" });
    const list = fixture.area("pull-requests", 1);
    await vi.waitFor(() => expect(document.activeElement).toBe(list.button));
  });

  it("drops the palette's queued area move for a focus request made after it", async () => {
    using fixture = setup();
    using _app = { [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never) };
    using _frames = fakeTimers();
    fixture.area("sidebar", 0).button.focus();
    const terminal = fixture.area("terminal", 5);
    fixture.area("panel", 6);
    // "Focus Next Workspace Area" runs, then a shortcut opens the terminal before the palette closes.
    queueWorkspaceFocusFromPalette(1);
    requestWorkspaceFocus({ area: "terminal" });
    restoreWorkspaceFocusFromPalette();
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).toBe(terminal.button);
  });

  it("drops a request on a key that a shortcut stops at the window", async () => {
    using fixture = setup();
    using _frames = fakeTimers();
    fixture.area("composer", 2);
    fixture.controller.request({ area: "pull-requests" });
    await Promise.resolve();
    // Shortcuts such as Mod+B take the key at the window, so the document never sees it.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "b" }));
    const list = fixture.area("pull-requests", 1);
    await Promise.resolve();
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).not.toBe(list.button);
  });

  it("recovers focus inside the side chat that lost it", async () => {
    using fixture = setup();
    const composer = fixture.area("composer", 2);
    const sideComposer = fixture.area("composer", 2, fixture.area("panel", 4).element);
    const stop = () => {
      const button = document.createElement("button");
      button.setAttribute("aria-label", "Stop generation");
      return button;
    };
    // The side chat's turn ends while the main chat's still runs, with the same Stop label.
    composer.element.append(stop());
    const sideStop = stop();
    sideComposer.element.append(sideStop);
    sideStop.focus();
    sideStop.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(sideComposer.button));
  });

  it.each([
    ["side chat prompt", "removed"],
    ["side chat Send button", "disabled"],
    ["main Send button", "disabled"],
  ])("keeps recovery from a %s that is %s in its own chat", async (source, change) => {
    using fixture = setup();
    const chat = (parent: HTMLElement) => {
      const conversation = fixture.area("conversation", 1, parent);
      const composer = fixture.area("composer", 2, parent);
      const send = document.createElement("button");
      send.setAttribute("aria-label", "Send message");
      composer.element.append(send);
      return { conversation, composer, send };
    };
    const main = chat(fixture.append("<div></div>"));
    const side = chat(fixture.area("panel", 4).element);
    const own = source.startsWith("main") ? main : side;
    const control = source.endsWith("prompt")
      ? own.conversation.element.appendChild(document.createElement("button"))
      : own.send;
    control.focus();
    if (change === "disabled") control.disabled = true;
    else control.remove();
    await vi.waitFor(() => expect(document.activeElement).toBe(own.composer.button));
  });

  it.each([false, true])(
    "returns to a file tree's row, not its shadow host (tree remounted: %s)",
    async (remount) => {
      using fixture = setup();
      const sidebar = fixture.area("sidebar", 0);
      const panel = fixture.area("panel", 4);
      // Rows are named by file name, so only their path tells two index.ts rows apart.
      const tree = () => {
        const host = document.createElement("file-tree-container");
        const rows = ["src/lib/index.ts", "src/index.ts"].map((path) => {
          const row = document.createElement("button");
          row.setAttribute("aria-label", "index.ts");
          row.dataset.itemPath = path;
          return row;
        });
        host.attachShadow({ mode: "open" }).append(...rows);
        panel.element.append(host);
        return { host, rows, row: rows[1]! };
      };
      const first = tree();
      // Entering on one row and arrowing to the next stays inside the shadow root, so the
      // document sees no focusin for the second row.
      first.rows[0]!.focus();
      first.row.focus();
      // The page reports the host as focused, so that is what a caller saves.
      const saved = document.activeElement as HTMLElement;
      sidebar.button.focus();
      // Unmounting the tree empties its shadow root before its host goes.
      if (remount) {
        first.host.shadowRoot!.replaceChildren();
        first.host.remove();
      }
      const { host, row } = remount ? tree() : first;
      fixture.controller.request({ area: "panel", returnTo: saved });
      await vi.waitFor(() => expect(host.shadowRoot!.activeElement).toBe(row));
    },
  );
});
