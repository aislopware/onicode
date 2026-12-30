import { EnvironmentId, RunId, ThreadId } from "@onicode/contracts/baseSchemas";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { AtomCommandResult } from "@onicode/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  startedTurn: null as ReturnType<typeof deferred<unknown>> | null,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => async (value: { readonly input: unknown }) => {
    state.startedTurn?.resolve(value.input);
    return AsyncResult.success(undefined);
  }) as never,
}));

import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { ProviderPoolId } from "@onicode/contracts/providerPool";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerResume } from "./useComposerResume";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const startedTurn = deferred<unknown>();
  state.startedTurn = startedTurn;
  return { startedTurn };
}

const threadA = ThreadId.make("thread:a");
const threadAModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const threadBModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };

function composerShowing(selectedModelSelection: typeof threadAModel) {
  return { getSendContext: () => ({ selectedModelSelection }) } as never;
}

function ResumeButton(props: {
  readonly threadModel: typeof threadAModel;
  readonly composerRef: ComposerHandleRef;
  readonly persistSettings: () => Promise<AtomCommandResult<void, unknown>>;
}) {
  const { onResume } = useComposerResume({
    environmentId: EnvironmentId.make("environment:test"),
    routeThreadKey: "environment:test:thread:a",
    currentRouteThreadKeyRef: { current: "environment:test:thread:a" },
    activeThread: { id: threadA, modelSelection: props.threadModel } as never,
    resumableRunId: RunId.make("run:interrupted"),
    hasHeldQueuedRuns: false,
    canResume: true,
    isSendBusy: false,
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    runtimeMode: "full-access",
    localCheckoutBranchMismatch: null,
    composerRef: props.composerRef,
    persistThreadSettingsForNextTurn: props.persistSettings,
    clearUsageLimitsFor: () => undefined,
    scrollToEnd: () => undefined,
    setThreadError: () => undefined,
  });
  return (
    <button type="button" onClick={() => void onResume()}>
      Resume
    </button>
  );
}

it.each([
  { name: "the composer's model once the thread's own is gone", threadModel: threadBModel },
  { name: "whatever account the server has the thread on", threadModel: threadAModel },
])("continues on $name, also after the composer moves to another thread", async (testCase) => {
  const { startedTurn } = setup();
  const settingsPersisted = deferred<AtomCommandResult<void, unknown>>();
  // ChatView keeps one composer across thread routes, so its ref follows navigation.
  const composerRef: ComposerHandleRef = { current: composerShowing(threadAModel) };
  await using screen = await render(
    <ResumeButton
      threadModel={testCase.threadModel}
      composerRef={composerRef}
      persistSettings={() => settingsPersisted.promise}
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();
  composerRef.current = composerShowing(threadBModel);
  settingsPersisted.resolve(AsyncResult.success(undefined));

  const turn = await startedTurn.promise;
  expect(turn).toMatchObject({
    threadId: threadA,
    manualContinuationOfRunId: "run:interrupted",
  });
  expect((turn as { readonly modelSelection?: unknown }).modelSelection).toEqual(
    testCase.threadModel === threadAModel ? undefined : threadAModel,
  );
});

it("continues on the account the user just picked, and drops the pick", async () => {
  const { startedTurn } = setup();
  const threadRef = scopeThreadRef(EnvironmentId.make("environment:test"), threadA);
  const accountRouting = { mode: "pinned", poolId: ProviderPoolId.make("claude") } as const;
  useComposerDraftStore
    .getState()
    .setModelSelection(threadRef, threadBModel, { explicit: true, accountRouting });
  await using screen = await render(
    <ResumeButton
      threadModel={threadAModel}
      composerRef={{ current: composerShowing(threadBModel) }}
      persistSettings={async () => AsyncResult.success(undefined)}
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  expect(await startedTurn.promise).toMatchObject({ modelSelection: threadBModel, accountRouting });
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.modelSelectionExplicit,
    ).toBeUndefined(),
  );
});
