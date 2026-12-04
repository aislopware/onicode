import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

const items: ComposerCommandItem[] = Array.from({ length: 12 }, (_, index) => ({
  id: `command-${index}`,
  type: "slash-command",
  command: "clear",
  label: `/command-${index}`,
  description: "Description",
}));

const LONG = "A description long enough to be cut off in a narrow menu row";
const longItems: ComposerCommandItem[] = Array.from({ length: 30 }, (_, index) => ({
  id: `command:${index}`,
  type: "slash-command",
  command: "model",
  label: `/command-${index}`,
  description: `${LONG} ${index}`,
}));

it("keeps the list still for a row the pointer highlights and scrolls to one the keyboard reaches", async () => {
  const onHighlight = vi.fn();
  const menu = (activeItemId: string | null) => (
    <div data-scroller style={{ height: 60, overflow: "auto" }}>
      <ComposerCommandMenu
        listId="suggestions"
        items={items}
        resolvedTheme="light"
        isLoading={false}
        triggerKind="slash-command"
        activeItemId={activeItemId}
        onHighlightedItemChange={onHighlight}
        onSelect={vi.fn()}
      />
    </div>
  );
  await using screen = await render(menu(null));
  const scroller = screen.container.querySelector<HTMLElement>("[data-scroller]")!;
  const row = (index: number) =>
    scroller.querySelector<HTMLElement>(`[data-composer-item-id="command-${index}"]`)!;
  const edge = scroller.getBoundingClientRect().bottom;
  const cutOff = items.findIndex((_, index) => row(index).getBoundingClientRect().bottom > edge);

  await act(() => row(cutOff).dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));
  expect(onHighlight).toHaveBeenLastCalledWith(`command-${cutOff}`);
  await screen.rerender(menu(`command-${cutOff}`));
  expect(scroller.scrollTop).toBe(0);

  await screen.rerender(menu(`command-${cutOff + 1}`));
  expect(scroller.scrollTop).toBeGreaterThan(0);

  // The keyboard coming back to the row the pointer highlighted earlier still reveals it.
  await screen.rerender(menu("command-11"));
  await screen.rerender(menu(`command-${cutOff}`));
  expect(row(cutOff).getBoundingClientRect().top).toBeGreaterThanOrEqual(
    Math.floor(scroller.getBoundingClientRect().top),
  );
});

function Menu(props: { activeItemId: string | null; loading?: boolean }) {
  return (
    <div className="w-80">
      <ComposerCommandMenu
        listId="suggestions"
        items={props.loading ? [] : longItems}
        resolvedTheme="light"
        isLoading={props.loading ?? false}
        triggerKind="slash-command"
        activeItemId={props.activeItemId}
        onHighlightedItemChange={() => {}}
        onSelect={() => {}}
      />
    </div>
  );
}

const tooltipText = () =>
  document.querySelector('[data-slot="tooltip-popup"]:not([data-ending-style])')?.textContent ??
  null;
const viewport = () => document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

it("closes the highlighted row's description tooltip when the menu scrolls", async () => {
  await using _screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  viewport().scrollTop = 40;
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("keeps the tooltip open when highlighting scrolls a row into view", async () => {
  await using screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  const onScroll = vi.fn();
  viewport().addEventListener("scroll", onScroll);
  await screen.rerender(<Menu activeItemId="command:25" />);
  await vi.waitFor(() => expect(onScroll).toHaveBeenCalled());
  expect(tooltipText()).toBe(`${LONG} 25`);
});

it("closes the highlighted row's description tooltip when a modal dialog opens over the menu", async () => {
  await using screen = await render(<Menu activeItemId="command:0" />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await screen.rerender(
    <>
      <Menu activeItemId="command:0" />
      <Dialog open>
        <DialogPopup>
          <DialogTitle>Usage</DialogTitle>
        </DialogPopup>
      </Dialog>
    </>,
  );
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("closes the highlighted row's description tooltip when focus leaves the composer and reopens on return", async () => {
  await using screen = await render(
    <>
      <div>Outside</div>
      <input aria-label="Composer" aria-controls="suggestions" />
      <button type="button">Stash</button>
      <Menu activeItemId="command:0" />
    </>,
  );
  const composer = screen.getByRole("textbox", { name: "Composer" });
  await userEvent.click(composer);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.click(screen.getByRole("button", { name: "Stash" }));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());

  await userEvent.click(composer);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  await userEvent.click(screen.getByText("Outside"));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

function HoverMenu(props: { activeItemId?: string }) {
  const [activeItemId, setActiveItemId] = useState<string | null>("command:0");
  return (
    <>
      <div>Outside</div>
      <input aria-label="Composer" aria-controls="suggestions" />
      <div className="w-80 **:data-[slot=scroll-area-viewport]:max-h-68" data-testid="menu-host">
        <ComposerCommandMenu
          listId="suggestions"
          items={longItems}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="slash-command"
          activeItemId={props.activeItemId ?? activeItemId}
          onHighlightedItemChange={setActiveItemId}
          onSelect={() => {}}
        />
      </div>
    </>
  );
}

it("closes a hovered row's description tooltip when the pointer leaves the menu", async () => {
  await using screen = await render(<HoverMenu />);
  await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
  await userEvent.hover(screen.getByText("/command-2", { exact: true }));
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 2`));

  await userEvent.hover(screen.getByText("Outside"));
  await vi.waitFor(() => expect(tooltipText()).toBeNull());

  await userEvent.hover(screen.getByText("/command-2", { exact: true }));
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 2`));
});

it("does not scroll the menu when the pointer lands on a partly hidden row", async () => {
  await using screen = await render(<HoverMenu />);
  const host = screen.getByTestId("menu-host");
  const scrollViewport = viewport();
  expect(scrollViewport.scrollTop).toBe(0);

  const rows = Array.from(scrollViewport.querySelectorAll<HTMLElement>("[data-composer-item-id]"));
  const viewportBottom = scrollViewport.getBoundingClientRect().bottom;
  const clippedIndex = rows.findIndex((row) => {
    const rect = row.getBoundingClientRect();
    return rect.top < viewportBottom - 4 && rect.bottom > viewportBottom;
  });
  expect(clippedIndex).toBeGreaterThan(0);

  const clippedRow = rows[clippedIndex]!;
  const nextRow = rows[clippedIndex + 1]!;
  await userEvent.hover(host, {
    position: {
      x: 24,
      y: Math.floor(
        (clippedRow.getBoundingClientRect().top + viewportBottom) / 2 -
          host.element().getBoundingClientRect().top,
      ),
    },
  });
  expect(clippedRow.getAttribute("aria-selected")).toBe("true");
  expect(scrollViewport.scrollTop).toBe(0);

  await screen.rerender(<HoverMenu activeItemId={nextRow.dataset.composerItemId!} />);
  expect(nextRow.getAttribute("aria-selected")).toBe("true");
  expect(scrollViewport.scrollTop).toBeGreaterThan(0);

  scrollViewport.scrollTop = scrollViewport.scrollHeight;
  const scrolledAway = scrollViewport.scrollTop;
  await screen.rerender(<HoverMenu activeItemId={clippedRow.dataset.composerItemId!} />);
  expect(scrollViewport.scrollTop).toBeLessThan(scrolledAway);
});

it("keeps descriptions closed when slash search results arrive after focus leaves", async () => {
  const tree = (loading: boolean) => (
    <>
      <input aria-label="Composer" aria-controls={loading ? undefined : "suggestions"} />
      <button type="button">Outside the composer</button>
      <Menu activeItemId={loading ? null : "command:0"} loading={loading} />
    </>
  );
  await using screen = await render(tree(true));
  const outside = screen.getByRole("button", { name: "Outside the composer" });
  await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
  await expect.element(screen.getByText("Searching workspace skills…")).toBeVisible();
  await userEvent.tab();
  await expect.element(outside).toHaveFocus();

  await screen.rerender(tree(false));
  await expect.element(screen.getByText("/command-0", { exact: true })).toBeVisible();
  await expect.element(outside).toHaveFocus();
  expect(tooltipText()).toBeNull();
});
