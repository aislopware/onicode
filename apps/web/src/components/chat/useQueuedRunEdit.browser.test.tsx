import { scopedThreadKey } from "@onicode/client-runtime/environment";
import type { ThreadStructure } from "@onicode/client-runtime/state/shell";
import {
  EnvironmentId,
  ChatAttachmentId,
  ComposerContextId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type ScopedThreadRef,
} from "@onicode/contracts";
import { useImperativeHandle, type RefObject } from "react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextRecord,
} from "@onicode/shared/composerContextReferences";
import { toastManager } from "../ui/toast";

import { act, render } from "../../../test/render";
import { useComposerDraftStore, useComposerThreadDraft } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { INLINE_TERMINAL_CONTEXT_PLACEHOLDER } from "../../lib/terminalContext";
import {
  environmentContextRecord,
  environmentContextReference,
  responseContextRecord,
  responseContextReference,
  terminalContextRecord,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { deriveComposerSendState } from "../ChatView.logic";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { resolveDictationDraftTarget, useQueuedRunEdit } from "./useQueuedRunEdit";
import type { ChatComposerHandle } from "./ChatComposer";
import { readAttachmentUpload, useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";

interface RunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly activeAttemptId?: string;
}

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    promoteQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" }>>(),
    resumeThreadQueue: vi.fn<(value: unknown) => Promise<unknown>>(),
    promoteCommand: {},
    resumeCommand: {},
    cancelQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    cancelCommand: {},
    // The projection's runs per thread, written by each test to stand in for the server.
    threadRuns: Atom.family((_key: string) =>
      Atom.make<ReadonlyArray<RunStatus> | null>(null).pipe(Atom.keepAlive),
    ),
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === mocks.promoteCommand
      ? mocks.promoteQueuedRun
      : command === mocks.resumeCommand
        ? mocks.resumeThreadQueue
        : command === mocks.cancelCommand
          ? mocks.cancelQueuedRun
          : mocks.editQueuedRun,
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
}));

const runsKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const key = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;
  return {
    threadEnvironment: {
      snapshotAtom: () => Atom.make(null),
      editQueuedRun: {},
      promoteQueuedRun: mocks.promoteCommand,
      resumeThreadQueue: mocks.resumeCommand,
      cancelQueuedRun: mocks.cancelCommand,
    },
    environmentThreadDetails: {
      statusAtom: () => Atom.make("ready"),
      quietThreadAtom: (ref: ScopedThreadRef) =>
        Atom.make((get) => {
          const runs = get(mocks.threadRuns(key(ref)));
          if (runs === null) return null;
          // A Claude-like session whose running turn takes steering.
          return {
            projection: {
              thread: { id: ref.threadId, activeProviderThreadId: null },
              runs,
              messages: [],
              turnItems: [],
              providerThreads: [],
              providerSessions: [
                {
                  id: "session",
                  status: "running",
                  capabilities: { turns: { supportsActiveSteering: true } },
                },
              ],
              providerTurns: runs.flatMap((run) =>
                run.activeAttemptId
                  ? [{ runAttemptId: run.activeAttemptId, status: "running" }]
                  : [],
              ),
            },
          };
        }),
    },
    environmentThreadShells: {
      threadShellAtom: () => Atom.make(null),
    },
  };
});

const ENV = EnvironmentId.make("env-1");
const THREAD_A: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-a") };
const THREAD_B: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-b") };
const RUN = RunId.make("run-1");

type HookResult = ReturnType<typeof useQueuedRunEdit>;
type ComposerRefs = Pick<
  Parameters<typeof useQueuedRunEdit>[0],
  "promptRef" | "composerRef" | "currentRouteThreadKeyRef"
>;

function projection(runs: ReadonlyArray<RunStatus>, messages: ReadonlyArray<unknown>) {
  return {
    runs,
    messages,
    thread: {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "current-model" },
    },
  } as unknown as ThreadStructure;
}

function setRuns(ref: ScopedThreadRef, status: string) {
  appAtomRegistry.set(mocks.threadRuns(runsKey(ref)), [{ id: RUN, status }]);
}

function Harness(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runStatus: string;
  readonly hookRef: RefObject<HookResult | null>;
  readonly messages: ReadonlyArray<unknown>;
  readonly refs: ComposerRefs | undefined;
}) {
  const result = useQueuedRunEdit({
    environmentId: ENV,
    routeThreadRef: props.threadRef,
    threadDraftTarget: props.threadRef,
    activeThreadId: props.threadRef.threadId,
    serverProjection: projection(
      [{ id: RUN, status: props.runStatus, modelSelection: savedContent("").modelSelection }],
      props.messages,
    ),
    promptRef: { current: "" },
    composerRef: { current: null },
    currentRouteThreadKeyRef: { current: scopedThreadKey(props.threadRef) },
    ...props.refs,
  });
  useImperativeHandle(props.hookRef, () => result);
  const draft = useComposerThreadDraft(result.draftTarget);
  const sendState = deriveComposerSendState({
    prompt: draft.prompt,
    imageCount: draft.images.length + draft.files.length,
    existingAttachmentCount: result.editingAttachments?.length ?? 0,
    terminalContexts: draft.terminalContexts,
  });
  return result.isEditing ? (
    <ComposerPrimaryActions
      compact={false}
      canOperateThread
      pendingAction={null}
      isRunning={false}
      canInterrupt={false}
      isSendBusy={result.isSaving}
      sendDisabledReason={null}
      isEnvironmentUnavailable={false}
      isPreparingWorktree={false}
      hasSendableContent={sendState.hasSendableContent}
      isEditingQueuedMessage
      onSubmitMessage={() => void result.saveEdit(savedContent(draft.prompt), () => {})}
      onPreviousPendingQuestion={() => {}}
      onInterrupt={() => {}}
    />
  ) : null;
}

function view(
  threadRef: ScopedThreadRef,
  runStatus: string,
  hook: { current: HookResult | null },
  messages: ReadonlyArray<unknown> = [],
  refs?: ComposerRefs,
) {
  return (
    <AppAtomRegistryProvider>
      <Harness
        threadRef={threadRef}
        runStatus={runStatus}
        hookRef={hook}
        messages={messages}
        refs={refs}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.editQueuedRun.mockReset();
  mocks.promoteQueuedRun.mockReset();
  mocks.resumeThreadQueue.mockReset();
  mocks.cancelQueuedRun.mockReset();
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setRuns(THREAD_A, "queued");
  setRuns(THREAD_B, "queued");
  return { hook: { current: null as HookResult | null } };
}

function requireHook(hook: { current: HookResult | null }): HookResult {
  if (hook.current === null) throw new Error("hook did not render");
  return hook.current;
}

async function beginChangedEdit(hook: { current: HookResult | null }) {
  await act(() =>
    requireHook(hook).beginEdit({
      runId: RUN,
      messageId: MessageId.make("message-1"),
      text: "original",
      attachments: [],
    }),
  );
  await act(() =>
    useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "changed"),
  );
}

const savedContent = (prompt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  prompt,
  images: [],
  files: [],
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [],
  environmentContexts: [],
});

const REPLY = responseContextRecord({
  citation: {
    version: 1,
    environmentId: ENV,
    threadId: THREAD_A.threadId,
    messageId: MessageId.make("message-answer"),
    text: "Done.",
    start: 0,
    end: 5,
    prefix: "",
    suffix: "",
  },
  itemId: TurnItemId.make("item-answer"),
  subagents: [],
});
const REPLY_REFERENCE = formatInlineContextReference(responseContextReference(REPLY));

const promptOf = (ref: ScopedThreadRef) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

describe("useQueuedRunEdit", () => {
  it("reopens a message ending in a skill with the space that keeps it a chip", async () => {
    const { hook } = setup();
    await using _screen = await render(view(THREAD_A, "queued", hook));
    using toast = vi.spyOn(toastManager, "add");
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: "polish it $ui-taste",
        attachments: [],
      }),
    );
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("polish it $ui-taste ");
    await act(() => setRuns(THREAD_A, "running"));
    expect(toast).not.toHaveBeenCalled();
  });
  it.each(["", "Ultrathink:\n"])(
    "opens attachment-only edits without the placeholder and preserves effort on save (%j)",
    async (prefix) => {
      const { hook } = setup();
      mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
      await using screen = await render(view(THREAD_A, "queued", hook));
      using toast = vi.spyOn(toastManager, "add");
      const attachments = [
        {
          type: "image" as const,
          id: ChatAttachmentId.make("kept"),
          name: "kept.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ];
      const request = {
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments,
      };
      await act(() => requireHook(hook).beginEdit(request));
      expect(
        useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt ??
          "",
      ).toBe(prefix.trimEnd());
      expect(requireHook(hook).editingAttachments?.map(({ attachment }) => attachment)).toEqual(
        attachments,
      );
      await act(() =>
        useComposerDraftStore
          .getState()
          .setRuntimeMode(requireHook(hook).draftTarget, "full-access"),
      );
      await act(() => setRuns(THREAD_A, "running"));
      expect(toast).not.toHaveBeenCalled();
      expect(requireHook(hook).isEditing).toBe(false);
      await act(() => setRuns(THREAD_A, "queued"));
      await act(() => requireHook(hook).beginEdit(request));
      const update = screen.getByRole("button", { name: "Update queued message" });
      await expect.element(update).toBeEnabled();
      await update.click();
      await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
      expect(mocks.editQueuedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            edit: expect.objectContaining({ attachments }),
          }),
        }),
      );
    },
  );

  it.each([
    // Cmd+Enter or Cmd-click with Queue as the default: save, then steer.
    { dispatchMode: "steer", submissionIntent: "alternate", steers: true },
    // Enter or the Update button with Steer as the default: save in place only.
    { dispatchMode: "steer", submissionIntent: "foreground", steers: false },
    // Cmd+Enter with Steer as the default queues, so the message stays queued.
    { dispatchMode: "queue", submissionIntent: "alternate", steers: false },
    // The turn ended during the save: like the row's Send now, it starts the message.
    { dispatchMode: "steer", submissionIntent: "alternate", steers: true, turnEnds: true },
    // Another run took the turn first; the closed edit leaves the failure to a toast.
    { dispatchMode: "steer", submissionIntent: "alternate", steers: true, turnEnds: "taken" },
  ] as const)(
    "a saved edit sent as $submissionIntent/$dispatchMode steers: $steers",
    async (submission) => {
      const { hook } = setup();
      mocks.promoteQueuedRun.mockResolvedValue({ _tag: "Success" });
      mocks.resumeThreadQueue.mockResolvedValue(
        "turnEnds" in submission && submission.turnEnds === "taken"
          ? AsyncResult.failure(Cause.fail(new Error("Another run started")))
          : { _tag: "Success" },
      );
      using toast = vi.spyOn(toastManager, "add");
      const activeRun = RunId.make("run-active");
      mocks.editQueuedRun.mockImplementation(async () => {
        if ("turnEnds" in submission) {
          appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [{ id: RUN, status: "queued" }]);
        }
        return { _tag: "Success" };
      });
      appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
        { id: activeRun, status: "running", activeAttemptId: "attempt-1" },
        { id: RUN, status: "queued" },
      ]);
      await using _screen = await render(view(THREAD_A, "queued", hook));
      await beginChangedEdit(hook);
      await act(() => requireHook(hook).saveEdit(savedContent("changed"), () => {}, submission));
      expect(mocks.editQueuedRun).toHaveBeenCalledOnce();
      if (!submission.steers) {
        expect(mocks.promoteQueuedRun).not.toHaveBeenCalled();
        return;
      }
      if ("turnEnds" in submission) {
        expect(mocks.promoteQueuedRun).not.toHaveBeenCalled();
        expect(mocks.resumeThreadQueue).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV,
          input: { threadId: THREAD_A.threadId, runId: RUN },
        });
        expect(toast).toHaveBeenCalledTimes(submission.turnEnds === "taken" ? 1 : 0);
        return;
      }
      expect(mocks.promoteQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV,
        input: { threadId: THREAD_A.threadId, queuedRunId: RUN, targetRunId: activeRun },
      });
      expect(mocks.editQueuedRun.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.promoteQueuedRun.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each([
    {
      result: "Success",
      replaced: false,
      typed: false,
      moved: true,
      cleared: 1,
      prompt: undefined,
    },
    {
      result: "Failure",
      replaced: false,
      typed: false,
      moved: false,
      cleared: 0,
      prompt: "changed",
    },
    // The edit was cancelled and begun again while the cancel was in flight.
    { result: "Success", replaced: true, typed: false, moved: true, cleared: 0, prompt: "changed" },
    // Text typed while the cancel was in flight is not in the stash entry.
    { result: "Success", replaced: false, typed: true, moved: true, cleared: 0, prompt: "newer" },
  ] as const)(
    "moving an edit to the stash after a $result cancel (replaced: $replaced, typed: $typed)",
    async ({ result, replaced, typed, moved, cleared, prompt }) => {
      const { hook } = setup();
      let settleCancel = (_value: { readonly _tag: "Success" | "Failure" }) => {};
      mocks.cancelQueuedRun.mockImplementation(
        () => new Promise((resolve) => (settleCancel = resolve)),
      );
      const composer: ComposerRefs = {
        promptRef: { current: "changed" },
        composerRef: { current: null },
        currentRouteThreadKeyRef: { current: scopedThreadKey(THREAD_A) },
      };
      await using _screen = await render(view(THREAD_A, "queued", hook, [], composer));
      await beginChangedEdit(hook);
      const editTarget = requireHook(hook).draftTarget;
      const move = { unstash: vi.fn(), clearComposer: vi.fn() };
      const stashedFile = new File(["report"], "report.pdf", { type: "application/pdf" });
      if (typed) {
        useComposerDraftStore.getState().addFiles(editTarget, [
          {
            type: "file",
            id: "stashed-file",
            name: stashedFile.name,
            mimeType: stashedFile.type,
            sizeBytes: stashedFile.size,
            file: stashedFile,
          },
        ]);
      }

      let removal: Promise<boolean> | undefined;
      await act(() => {
        removal = requireHook(hook).moveEditToStash(move);
      });
      if (replaced) {
        await act(() => requireHook(hook).cancelEdit());
        await beginChangedEdit(hook);
      }
      if (typed) {
        await act(() => useComposerDraftStore.getState().setPrompt(editTarget, "newer"));
      }
      await act(() => settleCancel({ _tag: result }));

      expect(await removal).toBe(moved);
      expect(move.unstash).toHaveBeenCalledTimes(moved ? 0 : 1);
      expect(move.clearComposer).toHaveBeenCalledTimes(cleared);
      expect(requireHook(hook).isEditing).toBe(prompt !== undefined);
      expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe(prompt);
      // The stash entry owns the file, so the run-left-queue recovery must not release it.
      if (typed) {
        expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.files).toEqual([]);
      }
      expect(mocks.cancelQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: THREAD_A.environmentId,
        input: { threadId: THREAD_A.threadId, runId: RUN },
      });
    },
  );

  it("lets an edit move to the stash only when the stash can hold all of the message", async () => {
    const { hook } = setup();
    const thread = threadContextRecord(THREAD_B, "Kept in the draft");
    const terminalDraft = {
      id: "terminal-1",
      threadId: THREAD_A.threadId,
      createdAt: "2026-01-01T00:00:00.000Z",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "npm test",
    };
    const terminal = terminalContextRecord(terminalDraft);
    const reply = responseContextRecord({
      citation: {
        version: 1,
        environmentId: ENV,
        threadId: THREAD_A.threadId,
        messageId: MessageId.make("message-answer"),
        text: "Done.",
        start: 0,
        end: 5,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item-answer"),
      subagents: [],
    });
    const threadOnly = MessageId.make("message-thread");
    const withStaleReply = MessageId.make("message-stale-reply");
    const withTerminal = MessageId.make("message-terminal");
    const withReply = MessageId.make("message-reply");
    const threadText = `see ${formatInlineContextReference(threadContextReference(thread))}`;
    // A save keeps a terminal or unreferenced reply record even after its chip left the text; the stash cannot.
    const terminalText = "see the output";
    const replyText = `${formatInlineContextReference(responseContextReference(reply))} do that`;
    const messages = [
      { id: threadOnly, text: threadText, context: { version: 1, records: [thread] } },
      { id: withStaleReply, text: "check the tests", context: { version: 1, records: [REPLY] } },
      { id: withTerminal, text: terminalText, context: { version: 1, records: [terminal] } },
      { id: withReply, text: replyText, context: { version: 1, records: [reply] } },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));

    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: threadOnly,
        text: threadText,
        attachments: [],
      }),
    );
    expect(requireHook(hook).canMoveEditToStash).toBe(true);

    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: withStaleReply,
        text: "check the tests",
        attachments: [],
      }),
    );
    expect(requireHook(hook).canMoveEditToStash).toBe(false);

    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: withTerminal,
        text: terminalText,
        attachments: [],
      }),
    );
    expect(requireHook(hook).canMoveEditToStash).toBe(false);

    // The reply leaves the text for the draft's reply slot, which the stash keeps.
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: withReply,
        text: replyText,
        attachments: [],
      }),
    );
    expect(requireHook(hook).canMoveEditToStash).toBe(true);

    // A save in flight owns the edit, and Mod+S reaches the stash past the inert composer.
    let finishSave!: (result: { readonly _tag: "Success" }) => void;
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(requireHook(hook).isSaving).toBe(true));
    expect(requireHook(hook).canMoveEditToStash).toBe(false);
    finishSave({ _tag: "Success" });
    await act(() => saved);
  });

  it("saves an effort-only prompt without claiming removed attachments remain", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using screen = await render(view(THREAD_A, "queued", hook));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("removed"),
            name: "removed.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
      }),
    );
    await act(() => requireHook(hook).removeEditingAttachment("removed"));
    await screen.getByRole("button", { name: "Update queued message" }).click();
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: "Ultrathink:",
          edit: expect.objectContaining({ attachments: [] }),
        }),
      }),
    );
  });

  it("saves nothing when the edit leaves only its reply, as the disabled button says", async () => {
    const { hook } = setup();
    const messageId = MessageId.make("message-1");
    const text = `${REPLY_REFERENCE} Fix the login form`;
    const messages = [{ id: messageId, text, context: { version: 1, records: [REPLY] } }];
    await using screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() => requireHook(hook).beginEdit({ runId: RUN, messageId, text, attachments: [] }));
    const target = requireHook(hook).draftTarget;
    await act(() => useComposerDraftStore.getState().setPrompt(target, "   "));
    await expect
      .element(screen.getByRole("button", { name: "Update queued message" }))
      .toBeDisabled();

    // Enter hands `saveEdit` the prompt with the reply's reference in front, as `onSend` builds it.
    await requireHook(hook).saveEdit(
      { ...savedContent(`${REPLY_REFERENCE}    `), replyTo: REPLY },
      () => {},
      { dispatchMode: "steer", submissionIntent: "foreground" },
    );

    expect(mocks.editQueuedRun).not.toHaveBeenCalled();
    expect(requireHook(hook).isEditing).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.replyTo).toEqual(REPLY);
  });

  it("saves the reply and image of an edit whose text is deleted", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make("image-1"),
      name: "a.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    const messageId = MessageId.make("message-1");
    const text = `${REPLY_REFERENCE} Look at this`;
    const messages = [{ id: messageId, text, context: { version: 1, records: [REPLY] } }];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({ runId: RUN, messageId, text, attachments: [image] }),
    );
    await act(() => useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, ""));
    await requireHook(hook).saveEdit(
      { ...savedContent(`${REPLY_REFERENCE} `), replyTo: REPLY },
      () => {},
    );

    const edit = { attachments: [image], context: { version: 1, records: [REPLY] } };
    expect(mocks.editQueuedRun.mock.calls).toMatchObject([
      [{ input: { text: REPLY_REFERENCE, edit } }],
    ]);
  });

  it("opens an edit with only the thread and machine records its text still mentions", async () => {
    const { hook } = setup();
    const thread = threadContextRecord(THREAD_B, "Support Any File Uploads");
    const machine = environmentContextRecord(ENV, "Build box");
    const unreferenced = threadContextRecord(THREAD_A, "Removed earlier");
    const messageId = MessageId.make("message-1");
    const text = `wait for ${formatInlineContextReference(threadContextReference(thread))} on ${formatInlineContextReference(environmentContextReference(machine))}`;
    const messages = [
      { id: messageId, text, context: { version: 1, records: [thread, machine, unreferenced] } },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));

    await act(() => requireHook(hook).beginEdit({ runId: RUN, messageId, text, attachments: [] }));

    const draft = useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget);
    expect(draft?.prompt).toBe(text);
    expect(draft?.threadContexts).toEqual([thread]);
    expect(draft?.environmentContexts).toEqual([machine]);
  });

  it("saves only the thread mentions and attachments still in the edited message", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const kept = threadContextRecord(THREAD_B, "Kept");
    const removed = threadContextRecord(THREAD_A, "Removed");
    const removedImageId = ChatAttachmentId.make("server-image-removed");
    const keptFileId = ChatAttachmentId.make("server-file-kept");
    const removedImageContextId = ComposerContextId.make("image_local-removed");
    const keptFileContextId = ComposerContextId.make("file_local-kept");
    const removedImage = {
      type: "image" as const,
      id: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFile = {
      type: "file" as const,
      id: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const removedImageRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: removedImageContextId,
      label: "image.png",
      attachmentId: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFileRecord = {
      version: 1 as const,
      kind: "file" as const,
      contextId: keptFileContextId,
      label: "legacy.pdf",
      attachmentId: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const messageId = MessageId.make("message-1");
    const text = [
      formatInlineContextReference(threadContextReference(kept)),
      formatInlineContextReference(threadContextReference(removed)),
      formatInlineContextReference({
        kind: "image",
        contextId: removedImageContextId,
        label: "image.png",
      }),
    ].join(" and ");
    const messages = [
      {
        id: messageId,
        text,
        context: { version: 1, records: [kept, removed, removedImageRecord, keptFileRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [removedImage, keptFile],
      }),
    );
    const target = requireHook(hook).draftTarget;
    await act(() => {
      useComposerDraftStore.getState().setThreadContexts(target, [kept]);
      requireHook(hook).removeEditingAttachment(removedImageId);
    });

    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.prompt).not.toContain(removedImageContextId);
    await requireHook(hook).saveEdit(
      { ...savedContent(draft?.prompt ?? ""), threadContexts: draft?.threadContexts ?? [] },
      () => {},
    );

    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: draft?.prompt,
          edit: expect.objectContaining({
            attachments: [keptFile],
            context: { version: 1, records: [keptFileRecord, kept] },
          }),
        }),
      }),
    );
  });

  it("adds terminal context to the queued message being edited", async () => {
    const { hook } = setup();
    await using _screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    const target = requireHook(hook).draftTarget;
    const inserted = useComposerDraftStore.getState().insertTerminalContext(
      target,
      `changed${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`,
      {
        id: "terminal-context-1",
        threadId: THREAD_A.threadId,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 3,
        lineEnd: 3,
        text: "hello",
      },
      0,
    );
    expect(inserted).toBe(true);
    expect(
      useComposerDraftStore.getState().getComposerDraft(target)?.terminalContexts,
    ).toHaveLength(1);
  });

  it("keeps an open edit when the user leaves the thread and comes back", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(requireHook(hook).isEditing).toBe(false);
    await screen.rerender(view(THREAD_A, "queued", hook));

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("changed");
  });

  it("keeps an emptied edit as the place for dictated words while it stays open", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    const target = requireHook(hook).draftTarget;
    await act(() => useComposerDraftStore.getState().setPrompt(target, ""));
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("");

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(resolveDictationDraftTarget(target)).toBe(target);
    await screen.rerender(view(THREAD_A, "queued", hook));
    await act(() => requireHook(hook).cancelEdit());

    expect(resolveDictationDraftTarget(target)).toBeNull();
  });

  it("moves a changed edit into the thread draft when its run starts while the user is away", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(promptOf(THREAD_A)).toBe("");
    await act(() => setRuns(THREAD_A, "running"));

    expect(promptOf(THREAD_A)).toBe("changed");
  });

  it("leaves the composer on screen alone when a save from another thread lands", async () => {
    const { hook } = setup();
    let finishSave: (result: { readonly _tag: "Success" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    const composer = { resetCursorState: vi.fn(), focusAtEnd: vi.fn() };
    const refs = {
      promptRef: { current: "" },
      composerRef: { current: composer as unknown as ChatComposerHandle },
      currentRouteThreadKeyRef: { current: scopedThreadKey(THREAD_A) },
    };
    await using screen = await render(view(THREAD_A, "queued", hook, [], refs));
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    await beginChangedEdit(hook);
    // Not inside act(): act would hold the rerender until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    refs.currentRouteThreadKeyRef.current = scopedThreadKey(THREAD_B);
    await screen.rerender(view(THREAD_B, "queued", hook, [], refs));
    refs.promptRef.current = "typing in B";
    composer.focusAtEnd.mockClear();
    finishSave({ _tag: "Success" });
    await act(() => saved);

    expect(refs.promptRef.current).toBe("typing in B");
    expect(composer.resetCursorState).not.toHaveBeenCalled();
    expect(composer.focusAtEnd).not.toHaveBeenCalled();
    await screen.rerender(view(THREAD_A, "queued", hook, [], refs));
    expect(requireHook(hook).isEditing).toBe(false);
  });

  it("skips the focus frame when the thread changes before it runs", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const composer = { resetCursorState: vi.fn(), focusAtEnd: vi.fn() };
    const refs = {
      promptRef: { current: "" },
      composerRef: { current: composer as unknown as ChatComposerHandle },
      currentRouteThreadKeyRef: { current: scopedThreadKey(THREAD_A) },
    };
    await using screen = await render(view(THREAD_A, "queued", hook, [], refs));
    const frames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    await beginChangedEdit(hook);
    const saveFrame = frames.length;
    await act(() => requireHook(hook).saveEdit(savedContent("changed"), () => {}));
    // The save landed on screen, so it asked for focus on the next frame.
    expect(composer.resetCursorState).toHaveBeenCalledOnce();

    refs.currentRouteThreadKeyRef.current = scopedThreadKey(THREAD_B);
    await screen.rerender(view(THREAD_B, "queued", hook, [], refs));
    for (const frame of frames.slice(saveFrame)) frame(0);
    expect(composer.focusAtEnd).not.toHaveBeenCalled();
  });

  it("does not copy a saved edit into the thread draft when the run starts mid-save", async () => {
    const { hook } = setup();
    let finishSave: (result: { readonly _tag: "Success" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    // Not inside act(): act would hold the projection update until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    // The server applied the edit and then started the run; the projection
    // reports the start before the edit's acknowledgement arrives.
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook));
    finishSave({ _tag: "Success" });
    await act(() => saved);

    expect(requireHook(hook).isEditing).toBe(false);
    expect(promptOf(THREAD_A)).toBe("");
  });

  it.each([
    { transition: "cancel", result: "Success" },
    { transition: "recover", result: "Failure" },
    { transition: "replace", result: "Success" },
  ] as const)(
    "settles saved attachments after $transition and $result",
    async ({ transition, result }) => {
      const { hook } = setup();
      let finishSave!: (result: { readonly _tag: "Success" | "Failure" }) => void;
      let started!: () => void;
      const saving = new Promise<{ readonly _tag: "Success" | "Failure" }>((resolve) => {
        finishSave = resolve;
      });
      const requested = new Promise<void>((resolve) => {
        started = resolve;
      });
      mocks.editQueuedRun.mockImplementation(() => {
        started();
        return saving;
      });
      await using _screen = await render(view(THREAD_A, "queued", hook));
      await beginChangedEdit(hook);
      const image = {
        type: "image" as const,
        id: "saved-image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 5,
        file: new File(["image"], "image.png", { type: "image/png" }),
        previewUrl: "blob:saved-image",
      };
      using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      await act(() =>
        useComposerDraftStore.getState().addImage(requireHook(hook).draftTarget, image),
      );
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          [image.id]: { status: "ready", environmentId: ENV, attachmentId: "saved-upload" },
        },
      });
      const target = requireHook(hook).draftTarget;
      const saved = requireHook(hook).saveEdit(
        { ...savedContent("changed"), images: [image] },
        () => {},
      );
      await act(() => requested);
      expect(requireHook(hook).isSaving).toBe(true);
      if (transition === "cancel") await act(() => requireHook(hook).cancelEdit());
      if (transition === "recover") await act(() => setRuns(THREAD_A, "running"));
      if (transition === "replace") {
        await beginChangedEdit(hook);
        await act(() =>
          useComposerDraftStore.getState().addImage(requireHook(hook).draftTarget, image),
        );
      }
      expect(readAttachmentUpload(image.id)).toBeDefined();
      expect(revoke).not.toHaveBeenCalled();
      finishSave({ _tag: result });
      await act(() => saved);
      if (transition === "cancel") {
        expect(readAttachmentUpload(image.id)).toBeUndefined();
        expect(revoke).toHaveBeenCalledWith(image.previewUrl);
        expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();
      } else {
        expect(readAttachmentUpload(image.id)).toBeDefined();
        expect(revoke).not.toHaveBeenCalled();
        const owner = transition === "recover" ? THREAD_A : target;
        expect(useComposerDraftStore.getState().getComposerDraft(owner)?.images).toEqual([image]);
      }
    },
  );

  it("leaves a newer edit alone when a save from before navigation finishes", async () => {
    const { hook } = setup();
    let finishSave: (result: { readonly _tag: "Success" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    // Not inside act(): act would hold the rerenders until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());

    // Leaving the thread unmounts the chat view; coming back mounts a new one.
    await screen.rerender(<AppAtomRegistryProvider>{null}</AppAtomRegistryProvider>);
    await screen.rerender(view(THREAD_A, "queued", hook));
    expect(requireHook(hook).isSaving).toBe(true);
    await beginChangedEdit(hook);
    await act(() =>
      useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "newer"),
    );

    finishSave({ _tag: "Success" });
    await act(() => saved);

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(requireHook(hook).isSaving).toBe(false);
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("newer");
  });
});

it.each([false, true])(
  "pins a following queued message only after a model pick: %s",
  async (pick) => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using _screen = await render(
      view(THREAD_A, "queued", hook, [
        { id: MessageId.make("message-1"), followsThreadSelection: true },
      ]),
    );
    await beginChangedEdit(hook);
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "chosen-model" };
    const target = requireHook(hook).draftTarget;
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.activeProvider).toBeNull();
    if (pick)
      await act(() =>
        useComposerDraftStore.getState().setModelSelection(target, selection, { explicit: true }),
      );
    await requireHook(hook).saveEdit(
      { ...savedContent("changed"), modelSelection: selection },
      () => {},
    );
    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining(
          pick ? { modelSelection: selection } : { threadId: THREAD_A.threadId },
        ),
      }),
    );
    if (!pick)
      expect(mocks.editQueuedRun.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          input: expect.not.objectContaining({ modelSelection: expect.anything() }),
        }),
      );
  },
);
