import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../test/render";
import { SidebarFooter, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";
import { __setClientSettingsForTests } from "../hooks/useSettings";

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

  it("aligns the sidebar toggle icon with the sidebar icon column on Linux", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    document.documentElement.classList.add("wco");
    const previousFontSize = document.documentElement.style.fontSize;
    try {
      await using screen = await render(
        <AppSidebarLayout>
          <div className="fixed bottom-0 left-0 w-64">
            <SidebarFooter>
              <SidebarMenu className="flex-row items-center">
                <SidebarMenuItem>
                  <SidebarMenuButton aria-label="Settings" size="icon">
                    <svg className="size-4" data-testid="footer-icon" />
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarFooter>
          </div>
        </AppSidebarLayout>,
      );

      const triggerIcon = screen.container.querySelector<SVGElement>(
        '[data-sidebar="trigger"] svg',
      )!;
      const footerIcon = screen.container.querySelector<SVGElement>('[data-testid="footer-icon"]')!;

      for (const fontSize of [16, 18]) {
        document.documentElement.style.fontSize = `${fontSize}px`;
        await vi.waitFor(() => {
          const triggerRect = triggerIcon.getBoundingClientRect();
          const footerRect = footerIcon.getBoundingClientRect();
          expect(triggerRect.left + triggerRect.width / 2).toBeCloseTo(
            footerRect.left + footerRect.width / 2,
            1,
          );
        });
      }

      document.documentElement.style.fontSize = "16px";
      await page.viewport(375, 800);
      await vi.waitFor(() => {
        const mobileTriggerRect = triggerIcon.getBoundingClientRect();
        const mobileFooterRect = footerIcon.getBoundingClientRect();
        expect(mobileTriggerRect.left + mobileTriggerRect.width / 2).toBeCloseTo(
          mobileFooterRect.left + mobileFooterRect.width / 2,
          1,
        );
      });
    } finally {
      document.documentElement.classList.remove("wco");
      document.documentElement.style.fontSize = previousFontSize;
    }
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

/** Every value `read` took on after this call, in order; frames may pass between assertions. */
