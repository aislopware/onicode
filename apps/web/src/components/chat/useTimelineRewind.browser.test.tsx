import { scopedThreadKey } from "@onicode/client-runtime/environment";
import { EnvironmentId, RunId, type ScopedThreadRef, ThreadId } from "@onicode/contracts";
import { useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { useTimelineRewind } from "./useTimelineRewind";

const mocks = vi.hoisted(() => ({
  waitForThreadShell: vi.fn<(threadRef: ScopedThreadRef) => Promise<boolean>>(),
  fork: vi.fn<(input: unknown) => Promise<unknown>>(),
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  waitForThreadShell: mocks.waitForThreadShell,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (input: unknown) => mocks.fork(input)) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => async () => undefined) as never,
}));

vi.mock(import("../../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => async () => undefined) as never,
}));

const environmentId = EnvironmentId.make("fork-environment");
const sourceThreadId = ThreadId.make("source");
const otherThreadId = ThreadId.make("other");
const sourcePath = `/${environmentId}/${sourceThreadId}`;
const otherPath = `/${environmentId}/${otherThreadId}`;

function ForkButton({ onFinished }: { onFinished: () => void }) {
  // Like ChatView, the rendered thread follows the committed match, not a pending navigation.
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const routeThreadRef = {
    environmentId,
    threadId: pathname === sourcePath ? sourceThreadId : otherThreadId,
  };
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  const { onForkFromRunStable } = useTimelineRewind({
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread: makeThreadFixture({ ...routeThreadRef, title: "Source chat" }),
    serverProjection: null,
    timelineMessages: [],
    phase: "ready",
    isSendBusy: false,
    isRevertingCheckpoint: false,
    supportsConversationRollback: true,
    activeEnvironmentUnavailable: false,
    activeEnvironmentUnavailableLabel: null,
    promptRef: { current: "" },
    composerRef: { current: null },
    composerDraftTarget: routeThreadRef,
    setThreadError: () => {},
  });
  return (
    <button
      type="button"
      onClick={() =>
        void onForkFromRunStable({ sourceThreadId, runId: RunId.make("reply") }).then(onFinished)
      }
    >
      Fork from this response
    </button>
  );
}

it.each([
  ["while a response fork syncs", false],
  ["before a response fork starts", true],
])("stays in the chat the user starts opening %s", async (_, openFirst) => {
  const otherLoaded = Promise.withResolvers<void>();
  const waitingForShell = Promise.withResolvers<void>();
  const shellReady = Promise.withResolvers<boolean>();
  const finished = Promise.withResolvers<void>();
  mocks.fork.mockResolvedValue({ _tag: "Success", value: undefined });
  mocks.waitForThreadShell.mockImplementation(() => {
    waitingForShell.resolve();
    return shellReady.promise;
  });
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  const router = screen.router!;
  router.routeTree.update({
    beforeLoad: ({ location }: { location: { pathname: string } }) =>
      location.pathname === otherPath ? otherLoaded.promise : undefined,
  });
  const open = () => void router.navigate({ to: otherPath });
  if (openFirst) open();
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await waitingForShell.promise;
  if (!openFirst) open();

  await act(() => shellReady.resolve(true));
  await finished.promise;
  await act(() => otherLoaded.resolve());

  await vi.waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe(otherPath));
});

it("stays on Settings when the user leaves while the fork request is in flight", async () => {
  const created = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  mocks.fork.mockImplementation(async () => {
    await created.promise;
    return { _tag: "Success", value: undefined };
  });
  mocks.waitForThreadShell.mockResolvedValue(true);
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await screen.router!.navigate({ to: "/settings/general" });
  created.resolve();
  await finished.promise;

  expect(screen.router!.state.location.pathname).toBe("/settings/general");
});

it("opens the response fork when the user stays in its source chat", async () => {
  const finished = Promise.withResolvers<void>();
  mocks.fork.mockResolvedValue({ _tag: "Success", value: undefined });
  mocks.waitForThreadShell.mockResolvedValue(true);
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await finished.promise;

  const [forkRef] = mocks.waitForThreadShell.mock.lastCall!;
  expect(screen.router!.state.location.pathname).toBe(
    `/${forkRef.environmentId}/${forkRef.threadId}`,
  );
});
