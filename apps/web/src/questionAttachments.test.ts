import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@onicode/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeProjectRef } from "@onicode/client-runtime/environment";
import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@onicode/contracts";
import { threadContextRecord } from "@onicode/shared/composerContextReferences";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  countPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { DraftId, queuedRunEditDraftId, useComposerDraftStore } from "./composerDraftStore";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import { threadContextReference } from "./lib/composerContextRecords";
import {
  captureQuestionAnswerSend,
  createPendingUserInputVoicePersistentDraft,
  questionAttachmentDraftId,
  changeQuestionAttachmentPreparation,
  clearQuestionAttachmentDraft,
  holdQuestionAttachmentPreparation,
  onUnrestoredQuestionAttachments,
  setQuestionAttachmentsAside,
  trackPendingUserInputRequest,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  useQuestionAttachmentPreparation,
} from "./questionAttachments";

const { release, startUpload, awaitUploads } = vi.hoisted(() => ({
  release: vi.fn(),
  startUpload: vi.fn(),
  awaitUploads: vi.fn<() => Promise<void>>(),
}));
vi.mock("./lib/attachmentUploadQueue", () => ({
  releaseDraftAttachments: release,
  startAttachmentUpload: startUpload,
  awaitAttachmentUploads: awaitUploads,
}));
const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = ApprovalRequestId.make("request-1");
beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useQuestionAttachmentPreparation.setState({ counts: {} });
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  release.mockClear();
  startUpload.mockClear();
  awaitUploads.mockReset().mockResolvedValue(undefined);
});
it("keeps question files separate from the normal draft and other questions", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  store.setPrompt({ environmentId, threadId }, "Unsent prompt");
  const image = {
    type: "image" as const,
    id: "image-1",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:question-image",
    file: new File(["image"], "image.png", { type: "image/png" }),
  };
  store.addImages(first, [image]);
  store.addFiles(second, [
    {
      type: "file",
      id: "file-1",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], "spec.txt", { type: "text/plain" }),
    },
  ]);
  changeQuestionAttachmentPreparation(first, 1);
  expect(store.getComposerDraft(first)?.images).toHaveLength(1);
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  clearQuestionAttachmentDraft(first);
  expect(store.getComposerDraft(first)).toBeNull();
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  expect(store.getComposerDraft({ environmentId, threadId })?.prompt).toBe("Unsent prompt");
  expect(useQuestionAttachmentPreparation.getState().counts[first]).toBeUndefined();
  expect(release).toHaveBeenCalledWith([image]);
  expect(revoke).toHaveBeenCalledWith(image.previewUrl);
  revoke.mockRestore();
});

it("keeps a download held before its attachments were set aside out of the next answer", () => {
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const stale = holdQuestionAttachmentPreparation(key);
  expect(
    setQuestionAttachmentsAside(key, { environmentId, threadId }, { environmentId, threadId }),
  ).toEqual([]);
  const current = holdQuestionAttachmentPreparation(key);

  expect(stale.owns()).toBe(false);
  stale.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key]).toBe(1);
  expect(current.owns()).toBe(true);
  current.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key] ?? 0).toBe(0);
});

// Finished attachments go to the composer's draft and images still preparing to the thread's, so
// each needs room only for its share, unless both are one draft, as on a draft thread's route.
it.each([
  { target: "queued edit", full: "queued edit", ready: 1, preparing: 1, setAside: true },
  { target: "queued edit", full: "thread", ready: 2, preparing: 0, setAside: true },
  { target: "draft thread", full: "draft thread", ready: 1, preparing: 1, setAside: false },
] as const)(
  "answering from a $target while the $full is one short of the limit sets aside: $setAside",
  ({ target, full, ready, preparing, setAside }) => {
    const store = useComposerDraftStore.getState();
    const thread = { environmentId, threadId };
    const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
    onTestFinished(() => {
      cancelPreparingComposerImages(key);
      cancelPreparingComposerImages(scopedThreadKey(thread));
    });
    const draftThread = DraftId.make("draft-1");
    if (target === "draft thread") {
      store.setProjectDraftThreadId(
        scopeProjectRef(environmentId, ProjectId.make("project-1")),
        draftThread,
        { threadId },
      );
    }
    const drafts = {
      thread,
      "queued edit": queuedRunEditDraftId(thread, "run-1"),
      "draft thread": draftThread,
    };
    const file = (id: string) => ({
      type: "file" as const,
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], `${id}.txt`, { type: "text/plain" }),
    });
    const filler = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, i) =>
      file(`filler-${i}`),
    );
    store.addFiles(drafts[full], filler);
    const readyIds = Array.from({ length: ready }, (_, i) => `ready-${i}`);
    store.addFiles(key, readyIds.map(file));
    const preparingIds = Array.from({ length: preparing }, (_, i) => `preparing-${i}`);
    addPreparingComposerImages(
      key,
      preparingIds.map((id) => ({
        id,
        name: `${id}.png`,
        file: new File(["p"], id),
        hidden: false,
      })),
    );

    expect(setQuestionAttachmentsAside(key, drafts[target], thread)).toEqual(
      setAside ? [...readyIds, ...preparingIds] : null,
    );
    const landed = store.getComposerDraft(drafts[target])?.files.map(({ id }) => id) ?? [];
    expect(landed.filter((id) => id.startsWith("ready-"))).toEqual(setAside ? readyIds : []);
    expect(countPreparingComposerImages(scopedThreadKey(thread))).toBe(setAside ? preparing : 0);
  },
);

it("sets question attachments aside when neither the queued edit nor the thread has a stored draft yet", () => {
  const store = useComposerDraftStore.getState();
  const thread = { environmentId, threadId };
  const queuedEdit = queuedRunEditDraftId(thread, "run-1");
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  onTestFinished(() => {
    cancelPreparingComposerImages(key);
    cancelPreparingComposerImages(scopedThreadKey(thread));
  });
  addPreparingComposerImages(
    scopedThreadKey(thread),
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, i) => ({
      id: `thread-preparing-${i}`,
      name: `thread-preparing-${i}.png`,
      file: new File(["t"], `thread-preparing-${i}.png`),
      hidden: false,
    })),
  );
  store.addFiles(key, [
    {
      type: "file",
      id: "ready-0",
      name: "ready-0.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], "ready-0.txt", { type: "text/plain" }),
    },
  ]);
  addPreparingComposerImages(key, [
    {
      id: "preparing-0",
      name: "preparing-0.png",
      file: new File(["p"], "preparing-0.png"),
      hidden: false,
    },
  ]);
  expect(store.getComposerDraft(queuedEdit)).toBeNull();
  expect(store.getComposerDraft(thread)).toBeNull();

  expect(setQuestionAttachmentsAside(key, queuedEdit, thread)).toEqual(["ready-0", "preparing-0"]);
  expect(store.getComposerDraft(queuedEdit)?.files.map(({ id }) => id)).toEqual(["ready-0"]);
  expect(countPreparingComposerImages(scopedThreadKey(thread))).toBe(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  );
});

it("clears attachment drafts for requests the thread resolved, wherever they were answered", () => {
  const store = useComposerDraftStore.getState();
  const pending = RuntimeRequestId.make("pending");
  const resolved = RuntimeRequestId.make("resolved");
  const otherThread = ThreadId.make("thread-2");
  const keep = questionAttachmentDraftId(environmentId, threadId, pending, "first");
  const drop = questionAttachmentDraftId(environmentId, threadId, resolved, "first");
  const elsewhere = questionAttachmentDraftId(environmentId, otherThread, resolved, "first");
  for (const key of [keep, drop, elsewhere]) store.setPrompt(key, "Answer context");
  changeQuestionAttachmentPreparation(drop, 1);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, resolved)]: { first: { customAnswer: "Sent" } },
  });

  // The thread's projection synchronizes with only `pending` left, e.g. after
  // `resolved` was answered on another device while no composer showed it.
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([
    { id: pending, status: "pending" },
    { id: resolved, status: "resolved" },
  ]);

  expect(store.getComposerDraft(keep)?.prompt).toBe("Answer context");
  expect(store.getComposerDraft(drop)).toBeNull();
  expect(store.getComposerDraft(elsewhere)?.prompt).toBe("Answer context");
  expect(useQuestionAttachmentPreparation.getState().counts[drop]).toBeUndefined();
  // An answered question's text was sent, so it does not come back as a draft.
  expect(store.getComposerDraft({ environmentId, threadId })).toBeNull();
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});

// Stop cancels an open question; a provider timeout expires it. Neither sends the answer.
it.each(["cancelled", "expired"] as const)(
  "returns typed answers and their thread chips to the thread draft when a question is %s",
  (status) => {
    const store = useComposerDraftStore.getState();
    const request = RuntimeRequestId.make("stopped");
    const reference = threadContextRecord(
      { environmentId, threadId: ThreadId.make("reference-thread") },
      "Reference work",
    );
    const answer = `Purple, like ${formatInlineContextReference(threadContextReference(reference))}`;
    store.setPrompt({ environmentId, threadId }, "Earlier draft");
    const questionDraft = questionAttachmentDraftId(environmentId, threadId, request, "first");
    store.setThreadContexts(questionDraft, [reference]);
    store.addFiles(questionDraft, [
      {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["notes"], "notes.txt", { type: "text/plain" }),
      },
    ]);
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:photo",
      file: new File(["photo"], "photo.png", { type: "image/png" }),
    };
    store.addImages(questionDraft, [photo]);
    const savedPhoto = {
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      dataUrl: "data:image/png;base64,cGhvdG8=",
    };
    void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: answer },
        second: { customAnswer: "  " },
        third: { customAnswer: "Also this" },
      },
    });

    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([{ id: request, status }]);

    expect(store.getComposerDraft({ environmentId, threadId })).toMatchObject({
      prompt: `Earlier draft\n\n${answer}\n\nAlso this`,
      threadContexts: [reference],
      files: [expect.objectContaining({ name: "notes.txt" })],
      images: [expect.objectContaining({ id: "photo" })],
      persistedAttachments: [savedPhoto],
    });
    expect(usePendingUserInputAnswers.getState()).toEqual({});
  },
);

it("names a stopped question's attachments the full thread draft could not take", () => {
  const store = useComposerDraftStore.getState();
  const request = RuntimeRequestId.make("stopped");
  const file = (name: string) => ({
    type: "file" as const,
    id: name,
    name,
    mimeType: "text/plain",
    sizeBytes: 1,
    file: new File(["x"], name, { type: "text/plain" }),
  });
  store.addFiles(
    { environmentId, threadId },
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => file(`${index}.txt`)),
  );
  store.addFiles(questionAttachmentDraftId(environmentId, threadId, request, "first"), [
    file("notes.txt"),
  ]);
  const unrestored = vi.fn();
  using _listener = { [Symbol.dispose]: onUnrestoredQuestionAttachments(unrestored) };

  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: request, status: "cancelled" }]);

  expect(unrestored).toHaveBeenCalledWith(["notes.txt"]);
});

it.each([
  { settles: "never", sends: 1 },
  { settles: "before it sends", sends: 0 },
  { settles: "while its attachments upload", sends: 0 },
])("a captured answer sends $sends times when its question settles $settles", async (row) => {
  const captured = RuntimeRequestId.make(`captured-${row.settles}`);
  const indexKey = userInputDraftKey(environmentId, threadId, captured);
  const uploaded = Promise.withResolvers<void>();
  awaitUploads.mockReturnValue(uploaded.promise);
  const settle = () =>
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: captured, status: "resolved" }]);
  const advance = vi.fn();
  const send = captureQuestionAnswerSend({
    environmentId,
    threadId,
    requestId: captured,
    questionKeys: [questionAttachmentDraftId(environmentId, threadId, captured, "first")],
    // Settling prunes the stored position, so a closed question reads as its first one.
    questionIndex: () => usePendingUserInputQuestionIndex.getState()[indexKey] ?? 0,
    advance,
  });

  if (row.settles === "before it sends") settle();
  send();
  if (row.settles === "while its attachments upload") settle();
  uploaded.resolve();
  await uploaded.promise;

  expect(advance).toHaveBeenCalledTimes(row.sends);
});

it("a captured answer uploads the image and file that landed after its composer left", () => {
  const captured = RuntimeRequestId.make("captured-late-attachments");
  const key = questionAttachmentDraftId(environmentId, threadId, captured, "first");
  const send = captureQuestionAnswerSend({
    environmentId,
    threadId,
    requestId: captured,
    questionKeys: [key],
    questionIndex: () => 0,
    advance: () => {},
  });
  const store = useComposerDraftStore.getState();
  const file = (id: string, bytes: File | null) => ({
    type: "file" as const,
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
    file: bytes,
  });
  store.addImages(key, [
    {
      type: "image",
      id: "late-image",
      name: "late.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:late-image",
      file: new File(["image"], "late.png", { type: "image/png" }),
    },
  ]);
  // A file whose bytes are gone waits to be attached again, so it cannot upload.
  store.addFiles(key, [file("late-file", new File(["late"], "late.txt")), file("marker", null)]);

  send();

  expect(startUpload.mock.calls.map(([upload]) => upload.image.id)).toEqual([
    "late-image",
    "late-file",
  ]);
});

it("persists question voice drafts while pending and stops writing once resolved", () => {
  const request = RuntimeRequestId.make("voice-question");
  const requestKey = userInputDraftKey(environmentId, threadId, request);
  const question = {
    id: "q2",
    options: [{ label: "Option A", value: "a" }],
    initialAnswer: "seed",
  };
  const onOpen = vi.fn();
  trackPendingUserInputRequest(environmentId, threadId, request);
  const draft = createPendingUserInputVoicePersistentDraft({
    environmentId,
    threadId,
    requestId: request,
    question,
    questionIndex: 1,
    onOpen,
  });

  expect(draft.readStoredText()).toBe("seed");
  usePendingUserInputAnswers.setState({
    [requestKey]: { q2: { customAnswer: "", selectedOptionValues: ["a"] } },
  });
  expect(draft.readStoredText()).toBe("");
  draft.commitStoredText("dictated answer");
  expect(usePendingUserInputAnswers.getState()[requestKey]?.q2).toEqual({
    customAnswer: "dictated answer",
  });

  draft.open();
  expect(usePendingUserInputQuestionIndex.getState()[requestKey]).toBe(1);
  expect(onOpen).toHaveBeenCalledOnce();

  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: request, status: "resolved" }]);
  expect(draft.readStoredText()).toBeNull();
  draft.commitStoredText("ignored after resolved announcement");
  expect(usePendingUserInputAnswers.getState()[requestKey]).toBeUndefined();
});

it("routes late dictation for a cancelled question to the thread draft while keeping answers closed", () => {
  const request = RuntimeRequestId.make("cancelled-voice-question");
  const requestKey = userInputDraftKey(environmentId, threadId, request);
  const question = {
    id: "q1",
    options: [{ label: "Option A", value: "a" }],
  };
  trackPendingUserInputRequest(environmentId, threadId, request);
  const draft = createPendingUserInputVoicePersistentDraft({
    environmentId,
    threadId,
    requestId: request,
    question,
    questionIndex: 0,
    onOpen: vi.fn(),
  });

  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: request, status: "cancelled" }]);

  expect(draft.retired()).toBe(true);
  expect(draft.readStoredText()).toBe("");
  draft.commitStoredText("late dictated answer");
  expect(usePendingUserInputAnswers.getState()[requestKey]).toBeUndefined();
  expect(
    useComposerDraftStore.getState().getComposerDraft({ environmentId, threadId })?.prompt,
  ).toBe("late dictated answer");
  // Consumed once: subsequent reads treat the cancelled request as gone.
  expect(draft.readStoredText()).toBeNull();
});
