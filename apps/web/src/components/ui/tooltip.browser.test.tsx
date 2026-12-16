import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "./tooltip";

function TimelineAction({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Timeline action
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>Timeline action</TooltipTrigger>
      <TooltipPopup>Description</TooltipPopup>
    </Tooltip>
  );
}

it("allows pointer selection in a path tooltip opened by a direct trigger", async () => {
  const path = "/tmp/reports/quarterly-summary.png";
  await using screen = await render(
    <div className="p-20">
      <Tooltip>
        <TooltipTrigger>Quarterly summary</TooltipTrigger>
        <TooltipPopup variant="path">{path}</TooltipPopup>
      </Tooltip>
    </div>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Quarterly summary" }));
  const filename = page.getByText("quarterly-summary.png", { exact: true });
  await expect.element(filename).toBeVisible();
  const popup = filename.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  await userEvent.tripleClick(popup);
  expect(window.getSelection()?.toString()).toBe(path);
  await expect.element(filename).toBeVisible();

  await commands.resetPointer();
  await expect.element(filename).not.toBeInTheDocument();
});

it.each([
  { shared: false, focus: "mouse", keptOpen: false },
  { shared: false, focus: "keyboard", keptOpen: true },
  { shared: true, focus: "mouse", keptOpen: false },
  { shared: true, focus: "keyboard", keptOpen: true },
])(
  "scrolling with a $focus-focused hovered trigger (shared: $shared) keeps it open: $keptOpen",
  async (c) => {
    const onScroll = vi.fn();
    await using screen = await render(
      <TooltipScrollDismissArea
        data-testid="timeline"
        onScrollCapture={onScroll}
        className="h-32 overflow-y-auto"
      >
        <TimelineAction shared={c.shared} />
        <div className="h-96" />
      </TooltipScrollDismissArea>,
    );
    const trigger = screen.getByRole("button", { name: "Timeline action" });
    if (c.focus === "mouse") {
      // A press closes the tooltip; hovering again reopens it with mouse focus kept.
      await userEvent.click(trigger);
      await userEvent.unhover(trigger);
    } else {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveFocus();
    await expect.element(page.getByText("Description")).toBeVisible();

    // One pixel keeps the pointer over the trigger, so only the scroll can close it.
    screen.getByTestId("timeline").element().scrollTop = 1;
    await vi.waitFor(() => expect(onScroll).toHaveBeenCalledOnce());

    if (c.keptOpen) await expect.element(page.getByText("Description")).toBeVisible();
    else await expect.element(page.getByText("Description")).not.toBeInTheDocument();
  },
);

it("narrows a tooltip whose text wraps to its widest line, so both sides keep the same padding", async () => {
  await using screen = await render(
    <Tooltip>
      <TooltipTrigger>Alert</TooltipTrigger>
      <TooltipPopup description="Load 25 on 14 CPUs">
        Heavy processor load on Cong’s Mac mini
      </TooltipPopup>
    </Tooltip>,
  );
  await userEvent.hover(screen.getByRole("button", { name: "Alert" }));
  await expect.element(page.getByText("Load 25 on 14 CPUs")).toBeVisible();
  const popup = document.querySelector<HTMLElement>("[data-slot='tooltip-popup']")!;
  const box = popup.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(popup.querySelector("[data-slot='tooltip-viewport'] > span")!);
  const lines = [...range.getClientRects()];
  expect(new Set(lines.map((line) => Math.round(line.top))).size).toBeGreaterThan(1);
  const start = Math.min(...lines.map((line) => line.left)) - box.left;
  const end = box.right - Math.max(...lines.map((line) => line.right));
  expect(Math.abs(end - start)).toBeLessThanOrEqual(1);
});

it("opens the trigger waiting behind an open tooltip's safe polygon when that tooltip's trigger is disabled", async () => {
  const tree = (firstDisabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="First tip"
        disabled={firstDisabled}
        render={<button type="button" />}
      >
        First
      </SharedTooltipTrigger>
      <SharedTooltipTrigger label="Second tip" render={<button type="button" />}>
        Second
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(false));
  await userEvent.hover(screen.getByRole("button", { name: "First" }));
  await expect.element(page.getByText("First tip")).toBeVisible();
  await userEvent.hover(screen.getByRole("button", { name: "Second" }));
  await screen.rerender(tree(true));
  await expect.element(page.getByText("Second tip")).toBeVisible();
});

it("shows the shared tooltip and its key chip when keyboard focus lands on a control inside a wrapper", async () => {
  const tree = (shortcut?: string, description?: string) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Maximize panel"
        shortcut={shortcut}
        description={description}
        render={<span />}
      >
        <button type="button">Maximize</button>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree("Esc", "Fills the window"));
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Maximize" })).toHaveFocus();
  await expect.element(page.getByText("Maximize panel")).toBeVisible();
  await expect.element(page.getByText("Esc", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Fills the window")).toBeVisible();

  // A chip or note the trigger drops leaves the open tooltip too.
  await screen.rerender(tree());
  await expect.element(page.getByText("Esc", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText("Fills the window")).not.toBeInTheDocument();
  await expect.element(page.getByText("Maximize panel")).toBeVisible();
});

it("closes a nested tooltip when exiting both nested and enclosing triggers directly", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="flex flex-col gap-8 p-4">
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          render={<div className="flex w-60 items-center justify-between p-2" />}
        >
          <span>Thread title</span>
          <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
            Settle
          </SharedTooltipTrigger>
        </SharedTooltipTrigger>
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Outside" }));
  await expect.element(page.getByText("Settle thread")).not.toBeInTheDocument();
});

it("keeps a held side popup in place when its trigger moves as the pointer enters the popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group flex w-80 justify-end p-2">
        {/* Like a sidebar row whose hover actions push its badge aside, then hide when the row loses hover. */}
        <SharedTooltipTrigger
          label="Linked pull request"
          side="right"
          align="start"
          sideOffset={0}
          holdPositionOnExit
          render={<button type="button" className="group-hover:mr-24" />}
        >
          Badge
        </SharedTooltipTrigger>
      </div>
    </SharedTooltipProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Badge" });
  await userEvent.hover(trigger);
  const label = page.getByText("Linked pull request");
  await expect.element(label).toBeVisible();
  const popup = label.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const triggerLeft = trigger.element().getBoundingClientRect().left;
  await vi.waitFor(() =>
    expect(popup.getBoundingClientRect().left).toBeCloseTo(
      trigger.element().getBoundingClientRect().right,
      0,
    ),
  );
  const popupLeft = popup.getBoundingClientRect().left;

  await userEvent.hover(popup);
  await vi.waitFor(() =>
    expect(trigger.element().getBoundingClientRect().left).toBeGreaterThan(triggerLeft),
  );
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
  expect(popup.getBoundingClientRect().left).toBeCloseTo(popupLeft, 0);
});

it("shows a disabled-reason tooltip on a disabled trigger that opts in", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Unavailable on another environment"
        disabled={false}
        render={<div role="option" aria-disabled="true" {...({ disabled: true } as object)} />}
      >
        Disabled item
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
  await expect.element(page.getByText("Unavailable on another environment")).toBeVisible();
});

it("opens a hovered shared tooltip when enabled changes while the pointer stays over the trigger", async () => {
  const tree = (disabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Full folder name"
        disabled={disabled}
        render={<button type="button" />}
      >
        Folder
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(true));
  const trigger = screen.getByRole("button", { name: "Folder" });
  await userEvent.hover(trigger);
  await expect.element(page.getByText("Full folder name")).not.toBeInTheDocument();

  await screen.rerender(tree(false));
  await expect.element(page.getByText("Full folder name")).toBeVisible();

  await screen.rerender(tree(true));
  await expect.element(page.getByText("Full folder name")).not.toBeInTheDocument();

  await screen.rerender(tree(false));
  await expect.element(page.getByText("Full folder name")).toBeVisible();
});
