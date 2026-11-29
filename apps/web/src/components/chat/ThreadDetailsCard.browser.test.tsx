import { StrictMode } from "react";
import {
  EnvironmentId,
  NodeId,
  PlanId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@onicode/contracts";
import type { TaskListPlan } from "@onicode/client-runtime/state/task-list";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-a"),
};
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const popoverOpen = (threadRef: ScopedThreadRef) =>
  selectThreadPanelOpen(
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
    threadRef,
    "popover",
  );

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  overflow,
  sectionRows = 0,
  tasks,
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. Compact always takes 50px. */
  rows?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that an expanded list marked with this attribute adds, which density ignores. */
  overflow?: { readonly marker: string; readonly rows: number };
  /** Rows of 100px in a section shown at every density that leaves the content key alone. */
  sectionRows?: number;
  /** A task list, rendered as ThreadDetailsPanel does. */
  tasks?: TaskListPlan;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : 50 }}>
                Details for {threadRef.threadId}
              </p>
              <button type="button" aria-roledescription="sortable" aria-pressed="false">
                Grip
              </button>
              {density === "full" && automationRows > 0 ? (
                <section data-thread-automations-panel style={{ height: automationRows * 100 }} />
              ) : null}
              {sectionRows > 0 ? <section style={{ height: sectionRows * 100 }} /> : null}
              {density === "full" && overflow ? (
                <div {...{ [overflow.marker]: "" }} style={{ height: overflow.rows * 100 }} />
              ) : null}
              {tasks ? <ThreadDetailsTasks plan={tasks} compact={density !== "full"} /> : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("stays open once opened", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(popoverOpen(threadB)).toBe(true);
});

it("closes a popup left open when the card switches inline, and reopens from the flag", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", false);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(false);

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("does not reopen the popover when the card returns from inline mode", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", false);
  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(false);
});

it("removes the leaving thread's popup on a thread switch", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadA} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await expect.element(page.getByText("Details for thread-a")).not.toBeInTheDocument();
});

it("keeps the popover open when Escape cancels a block drag", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  const grip = page.getByRole("button", { name: "Grip" }).element();
  grip.setAttribute("aria-pressed", "true");
  grip.focus();
  await userEvent.keyboard("{Escape}");
  expect(popoverOpen(threadB)).toBe(true);
  grip.setAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => popoverOpen(threadB)).toBe(false);
});

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("returns to full density when hidden items make the content fit", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline fixture={fixture} rows={6} />);
  const card = page.getByRole("region", { name: "Thread details" });
  await expect.element(card).toHaveAttribute("data-density", "compact");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} rows={2} />);
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("returns to full density when a section that renders at every density goes away", async () => {
  using fixture = setup();
  await using screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={3} sectionRows={1} />,
  );
  const card = page.getByRole("region", { name: "Thread details" });
  await expect.element(card).toHaveAttribute("data-density", "compact");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} rows={3} />);
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("keeps full density when many automations make the content tall", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} automationRows={6} />,
  );
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it.each([
  ["the expanded server list", "data-thread-details-server-overflow"],
  ["the context breakdown", "data-thread-details-context-breakdown"],
  ["the expanded linked issues", "data-thread-details-issue-list"],
])("stays full while %s overflows", async (_name, marker) => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} overflow={{ marker, rows: 4 }} />,
  );
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("counts the task shown collapsed toward density while the list is expanded", async () => {
  using fixture = setup();
  const tasks: TaskListPlan = {
    id: PlanId.make("plan"),
    threadId: threadB.threadId,
    runId: null,
    nodeId: NodeId.make("node"),
    kind: "todo_list",
    status: "active",
    steps: [{ id: "step", text: "Write the fix", status: "running" }],
  };
  await using screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} tasks={tasks} />,
  );
  await page.getByRole("button", { name: "Expand tasks, 0 of 1 completed" }).click();
  await expect
    .element(page.getByRole("button", { name: "Collapse tasks, 0 of 1 completed" }))
    .toBeVisible();
  // Grow the details until the card is half a task row too short for them, as it measures.
  const row = page.getByRole("listitem").element() as HTMLElement;
  const content = page.getByText("Details for thread-b").element().parentElement!;
  const frame = content.closest<HTMLElement>("[data-thread-details-card]")!;
  const overflow =
    content.offsetHeight + frame.offsetHeight - frame.clientHeight - placement.height;
  await screen.rerender(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      rows={1 + (row.offsetHeight / 2 - overflow) / 100}
      tasks={tasks}
    />,
  );

  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "compact");
});

it("keeps the repository list reachable after Show more expands it", async () => {
  using fixture = setup();
  for (let index = 1; index <= 30; index++) {
    useThreadRepositoryPinsStore
      .getState()
      .pin(threadB, { repositoryPath: `/repos/repo-${index}`, name: `repo-${index}` });
  }
  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadB}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="repositories"
        >
          {(density) =>
            // As ThreadDetailsPanel does, essential density drops the repository section.
            density === "essential" ? null : (
              <ThreadRepositorySections
                environmentId={threadB.environmentId}
                threadId={threadB.threadId}
                projectId={ProjectId.make("project")}
                isServerThread={false}
                threadCwd="/repos"
                taskFolder={null}
                reachesTracked
                onTaskFolderChange={() => {}}
                explainsEmpty={false}
                showActions={false}
              />
            )
          }
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );
  await page.getByRole("button", { name: "Show 26 more" }).click();

  await expect.element(page.getByRole("button", { name: "Show fewer" })).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .not.toHaveAttribute("data-density", "essential");
});
