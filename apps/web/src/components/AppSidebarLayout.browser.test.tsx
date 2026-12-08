import { Outlet } from "@tanstack/react-router";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { usePanelAnimationSettings, usePanelNavigationSuppression } from "../panelAnimations";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@onicode/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
    { key: "f6", command: "workspace.focusNext" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; the shortcut lives in the shell around it.
vi.mock(import("./Sidebar"), () => ({ default: (() => null) as never }));

import { AppSidebarLayout } from "./AppSidebarLayout";

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });
});

describe("pull requests Escape", () => {
  it("leaves the page only for an Escape no IME composition owns", async () => {
    await using screen = await render(
      <AppSidebarLayout>
        <textarea aria-label="Review comment" />
      </AppSidebarLayout>,
      { router: "/pull-requests" },
    );
    const comment = screen.getByRole("textbox", { name: "Review comment" });
    await userEvent.click(comment);
    // Safari ends the composition just before the confirming keydown, reporting only keyCode 229.
    for (const [init, leaves] of [
      [{ isComposing: true }, false],
      [{ keyCode: 229 }, false],
      [{}, true],
    ] as const) {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        ...init,
        bubbles: true,
        cancelable: true,
      });
      await act(() => comment.element().dispatchEvent(event));
      expect(event.defaultPrevented, JSON.stringify(init)).toBe(leaves);
    }
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/"));
  });
});

describe("workspace focus F6", () => {
  it("leaves a keydown an IME composition owns to the input", async () => {
    await using screen = await render(
      <AppSidebarLayout>
        <textarea aria-label="Message" />
      </AppSidebarLayout>,
    );
    const input = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(input);
    for (const [init, moves] of [
      [{ isComposing: true }, false],
      [{ keyCode: 229 }, false],
      [{}, true],
    ] as const) {
      const event = new KeyboardEvent("keydown", {
        key: "F6",
        ...init,
        bubbles: true,
        cancelable: true,
      });
      await act(() => input.element().dispatchEvent(event));
      expect(event.defaultPrevented, JSON.stringify(init)).toBe(moves);
    }
  });
});

function PanelAnimationReader() {
  return (
    <output data-panel-animation-reader="">{String(usePanelAnimationSettings().active)}</output>
  );
}

function SuppressionProbe(props: { readonly navigationKey: string; readonly animated: boolean }) {
  return (
    <output>{String(usePanelNavigationSuppression(props.navigationKey, props.animated))}</output>
  );
}

function ShellRoute() {
  return (
    <AppSidebarLayout>
      <PanelAnimationReader />
      <Outlet />
    </AppSidebarLayout>
  );
}

/** Every value `read` took on after this call, in order; frames may pass between assertions. */
function recordChanges(target: Element, read: () => string | null) {
  const seen: Array<string | null> = [];
  let last = read();
  const observer = new MutationObserver(() => {
    const next = read();
    if (next !== last) seen.push(next);
    last = next;
  });
  observer.observe(target, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  return { seen, [Symbol.dispose]: () => observer.disconnect() };
}

