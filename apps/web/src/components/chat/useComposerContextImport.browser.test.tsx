import {
  collectComposerContextReferences,
  toKindScopedComposerContextId,
} from "@onicode/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";
import {
  ChatAttachmentId,
  type ComposerContextRecord,
  ComposerContextId,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@onicode/contracts";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { makeThreadRequestsResolvedAnnouncer } from "@onicode/client-runtime/state/thread-requests";
import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import {
  DraftId,
  composerFileNeedsReattach,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { rememberCopiedComposerAttachments } from "../../lib/copiedComposerAttachments";
import {
  countMovedQuestionImports,
  countQuestionAttachments,
  questionAttachmentDraftId,
} from "../../questionAttachments";
import { environmentThreadDetails } from "../../state/threads";
import { toastManager } from "../ui/toast";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { useComposerContextImport } from "./useComposerContextImport";

vi.mock("~/state/use-atom-query-runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/use-atom-query-runner")>()),
  useAtomQueryRunner: () => async () => ({ _tag: "Success", value: { relativeUrl: "/file" } }),
}));
vi.mock("../../state/use-atom-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/use-atom-command")>()),
  useAtomCommand: () => () => {},
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readPreparedConnection: () => ({ httpBaseUrl: "http://localhost" }),
}));

type ImportInput = Parameters<typeof useComposerContextImport>[0];
type Importer = ReturnType<typeof useComposerContextImport>;

function Harness({ input, ready }: { input: ImportInput; ready: (value: Importer) => void }) {
  const importer = useComposerContextImport(input);
  useEffect(() => ready(importer));
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

it.each([
  { kind: "file", edit: "delete" },
  { kind: "image", edit: "delete" },
  { kind: "image", edit: "retain" },
  { kind: "file", edit: "undo" },
  { kind: "file", edit: "retain" },
  { kind: "file", edit: "switch" },
  { kind: "image", edit: "reload" },
  { kind: "file", edit: "cached" },
  { kind: "file", edit: "marker" },
  { kind: "image", edit: "cached" },
  { kind: "file", edit: "question" },
  { kind: "image", edit: "question" },
  { kind: "file", edit: "stopped-question" },
  { kind: "image", edit: "stopped-question" },
  { kind: "image", edit: "stopped-question-last-slot" },
  { kind: "image", edit: "stopped-question-full" },
  { kind: "image", edit: "answered-question" },
  { kind: "image", edit: "annotation" },
  { kind: "image", edit: "delete-annotation" },
] as const)("settles a delayed $kind import after $edit", async ({ kind, edit }) => {
  // A stopped question returns its unsent answer, and the import, to the thread draft. One
  // answered on another device drops it, even with this composer unmounted and its ref stale.
  const stopped = edit.startsWith("stopped-question");
  const answered = edit === "answered-question";
  const question = edit === "question" || stopped || answered;
  const environmentId = EnvironmentId.make("clipboard-target");
  const thread = scopeThreadRef(environmentId, ThreadId.make(`clipboard-${kind}-${edit}`));
  const requestId = RuntimeRequestId.make("question");
  const target =
    stopped || answered
      ? questionAttachmentDraftId(environmentId, thread.threadId, requestId, "answer")
      : DraftId.make(`clipboard-${kind}-${edit}`);
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => {
      store.clearComposerContent(target);
      store.clearComposerContent(thread);
    },
  };
  const sourceEnvironmentId = EnvironmentId.make("clipboard-source");
  rememberCopiedComposerAttachments(
    sourceEnvironmentId,
    edit === "cached"
      ? new Map([
          [
            "source-attachment",
            new File(["notes"], "notes.txt", {
              type: kind === "image" ? "image/png" : "text/plain",
            }),
          ],
        ])
      : new Map(),
  );
  using _copy = {
    [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
  };
  let expectedPrompt = "";
  if (edit === "marker") {
    store.addFiles(target, [
      {
        type: "file",
        id: "marker",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: null,
      },
    ]);
  }
  using toast = vi.spyOn(toastManager, "add");
  const downloaded = deferred<Response>();
  const requested = deferred<void>();
  const settled = deferred<void>();
  const input = {
    environmentId,
    linkedEnvironments: new Map(),
    activeThread: undefined,
    activeThreadId: null,
    composerDraftTarget: target,
    attachmentDraftTarget: target,
    attachmentTargetKey: target,
    questionAttachmentTarget: question ? target : null,
    pendingUserInputs: [],
    composerContextRecords: new Map(),
    composerImages: [],
    addComposerFilesToDraft: (files: Parameters<typeof store.addFiles>[1]) =>
      store.addFiles(target, files, { appendReference: !question }),
  } satisfies ImportInput;
  let importer!: Importer;
  await using screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        importer = value;
      }}
    />,
  );
  const end = pendingDraftWork.end.bind(pendingDraftWork);
  const settledKey = stopped ? composerTargetKey(thread) : target;
  using _settled = vi.spyOn(pendingDraftWork, "end").mockImplementation((key) => {
    end(key);
    if (key === settledKey) settled.resolve();
  });
  using _fetch = stubGlobal("fetch", () => {
    requested.resolve();
    return downloaded.promise;
  });
  using reader = vi.spyOn(FileReader.prototype, "readAsDataURL");
  const contextId = ComposerContextId.make(`${kind}_source`);
  const attachmentFields = {
    version: 1 as const,
    contextId,
    label: "notes.txt",
    attachmentId: "source-attachment",
    name: "notes.txt",
    mimeType: kind === "file" ? "text/plain" : "image/png",
    sizeBytes: 5,
  };
  const attachment = (
    kind === "file"
      ? { ...attachmentFields, kind: "file" as const }
      : {
          ...attachmentFields,
          kind: "image" as const,
          source: {
            kind: "snap-shot" as const,
            appName: "Finder",
            windowTitle: "Downloads",
            capturedAt: "2026-01-01T00:00:00.000Z",
            accessibleText: "Downloads",
          },
        }
  ) satisfies ComposerContextRecord;
  const annotation = {
    version: 1,
    kind: "preview-annotation",
    contextId: ComposerContextId.make("preview-annotation_source"),
    label: "Page annotation",
    annotationId: "source",
    pageUrl: "http://localhost/page",
    pageTitle: "Page",
    comment: "Check this",
    targetSummary: "Page",
    styleChanges: [],
    screenshotContextId: contextId,
  } satisfies ComposerContextRecord;
  const annotated = edit === "annotation" || edit === "delete-annotation";
  let pastedPrompt = "";
  let pastedContextId: string | undefined;
  await act(async () => {
    const remapped = importer.importContextRecords(
      annotated ? [attachment, annotation] : [attachment],
      sourceEnvironmentId,
    );
    pastedContextId = remapped.get(contextId);
    pastedPrompt = formatInlineContextReference({
      kind: annotated ? "preview-annotation" : kind,
      contextId: remapped.get(annotated ? annotation.contextId : contextId)!,
      label: annotated ? "Page annotation" : "notes.txt",
    });
    if (question) pastedPrompt = "Question answer";
    expectedPrompt = pastedPrompt;
    store.setPrompt(target, pastedPrompt);
    if (edit !== "cached") await requested.promise;
  });
  if (edit !== "cached") expect(pendingDraftWork.has(target)).toBe(true);
  await act(() => {
    if (
      edit !== "annotation" &&
      edit !== "retain" &&
      edit !== "cached" &&
      edit !== "marker" &&
      !question &&
      edit !== "switch" &&
      edit !== "reload"
    ) {
      expectedPrompt = "Keep this edit";
      store.setPrompt(target, expectedPrompt);
    }
    if (edit === "undo") {
      expectedPrompt = pastedPrompt;
      store.setPrompt(target, pastedPrompt);
    }
    if (stopped || answered) {
      makeThreadRequestsResolvedAnnouncer(
        environmentId,
        thread.threadId,
      )([{ id: requestId, status: stopped ? "cancelled" : "resolved" }]);
      expectedPrompt = "";
    }
  });
  // The pasting composer goes away; the bytes still land in the draft that holds their chip.
  if (edit === "switch" || edit === "reload") await screen.unmount();
  // The thread's send is blocked by, and its slots count, the import that moved there.
  if (stopped) {
    expect(pendingDraftWork.has(composerTargetKey(thread))).toBe(true);
    expect(countMovedQuestionImports(composerTargetKey(thread))).toBe(1);
  }
  // Filling the thread's other slots, the import lands only while its own slot is free.
  if (edit === "stopped-question-last-slot" || edit === "stopped-question-full") {
    store.addFiles(
      thread,
      Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
        type: "file" as const,
        id: `held-${index}`,
        name: `held-${index}.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        file: new File(["x"], `held-${index}.txt`),
      })),
      { appendReference: false },
    );
  }
  if (edit === "stopped-question-full") {
    addPreparingComposerImages(composerTargetKey(thread), [
      { id: "reserved", name: "shot.png", file: new File(["png"], "shot.png"), hidden: false },
    ]);
  }
  using _preparing = {
    [Symbol.dispose]: () =>
      removePreparingComposerImages(composerTargetKey(thread), new Set(["reserved"])),
  };
  await act(async () => {
    downloaded.resolve(new Response("notes", { headers: { "Content-Type": attachment.mimeType } }));
    await settled.promise;
  });
  expect(pendingDraftWork.has(target)).toBe(false);
  expect(pendingDraftWork.has(composerTargetKey(thread))).toBe(false);
  expect(countMovedQuestionImports(composerTargetKey(thread))).toBe(0);
  if (edit !== "stopped-question-full") expect(toast).not.toHaveBeenCalled();
  // A deleted chip's image is never prepared for saving.
  if (kind === "image" && (edit === "delete" || edit === "delete-annotation")) {
    expect(reader).not.toHaveBeenCalled();
  }
  if (edit === "reload") {
    const inMemoryFile = store.getComposerDraft(target)?.images[0]?.file;
    await useComposerDraftStore.persist.rehydrate();
    const restored = store.getComposerDraft(target)?.images[0]?.file;
    expect(restored).not.toBe(inMemoryFile);
    expect(await restored?.text()).toBe("notes");
  }
  const draft = store.getComposerDraft(stopped ? thread : target);
  expect(draft?.prompt ?? "").toBe(expectedPrompt);
  const attachments = (kind === "file" ? draft?.files : draft?.images) ?? [];
  if (edit === "marker") {
    expect(draft!.files.map((file) => toKindScopedComposerContextId("file", file.id))).toEqual([
      pastedContextId,
    ]);
    expect(await draft!.files[0]?.file?.text()).toBe("notes");
  }
  if (kind === "image" && edit === "retain")
    expect(draft?.images[0]?.source).toEqual(
      attachment.kind === "image" ? attachment.source : undefined,
    );
  expect(attachments.map((file) => file.name)).toEqual(
    edit === "undo" ||
      edit === "retain" ||
      edit === "switch" ||
      edit === "reload" ||
      edit === "annotation" ||
      edit === "cached" ||
      edit === "marker" ||
      (question && !answered && edit !== "stopped-question-full")
      ? ["notes.txt"]
      : [],
  );
});

it.each([
  { held: "a pending attachment's reserved slot", marker: false },
  { held: "a reattach marker for it", marker: true },
])("settles a cached paste into a full draft holding $held", async ({ marker }) => {
  const target = DraftId.make(`cached-paste-${marker ? "marker" : "reserved"}`);
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const reattach = {
    type: "file" as const,
    id: "marker",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: null,
  };
  if (marker) store.addFiles(target, [reattach]);
  store.addFiles(
    target,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
      type: "file" as const,
      id: `held-${index}`,
      name: `held-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], `held-${index}.txt`),
    })),
  );
  if (!marker) {
    addPreparingComposerImages(target, [
      { id: "reserved", name: "shot.png", file: new File(["png"], "shot.png"), hidden: false },
    ]);
  }
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["reserved"])),
  };
  const sourceEnvironmentId = EnvironmentId.make("cached-paste-source");
  rememberCopiedComposerAttachments(
    sourceEnvironmentId,
    new Map([["source-attachment", new File(["notes"], "notes.txt", { type: "text/plain" })]]),
  );
  using _copy = {
    [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
  };
  let importer!: Importer;
  await using _screen = await render(
    <Harness
      input={{
        environmentId: EnvironmentId.make("cached-paste-target"),
        linkedEnvironments: new Map(),
        activeThread: undefined,
        activeThreadId: null,
        composerDraftTarget: target,
        attachmentDraftTarget: target,
        attachmentTargetKey: target,
        questionAttachmentTarget: null,
        pendingUserInputs: [],
        composerContextRecords: new Map(),
        composerImages: [],
        addComposerFilesToDraft: (files) => store.addFiles(target, files),
      }}
      ready={(value) => {
        importer = value;
      }}
    />,
  );

  using toasts = vi.spyOn(toastManager, "add");
  await act(() => {
    importer.importContextRecords(
      [
        {
          version: 1,
          kind: "file",
          contextId: ComposerContextId.make("file_source"),
          label: "notes.txt",
          attachmentId: "source-attachment",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ],
      sourceEnvironmentId,
    );
  });

  await vi.waitFor(() => expect(pendingDraftWork.has(target)).toBe(false));
  const notes = store.getComposerDraft(target)?.files.find(({ name }) => name === "notes.txt");
  if (marker) {
    expect(notes?.file).toBeInstanceOf(File);
    expect(toasts).not.toHaveBeenCalled();
  } else {
    expect(notes).toBeUndefined();
    expect(toasts).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining("The attachment limit has been reached."),
      }),
    );
  }
});

it("a question's image import watches its thread's requests and holds one slot while it saves", async () => {
  const environmentId = EnvironmentId.make("question-watch-target");
  const thread = scopeThreadRef(environmentId, ThreadId.make("question-watch"));
  const target = questionAttachmentDraftId(
    environmentId,
    thread.threadId,
    RuntimeRequestId.make("question-watch-request"),
    "answer",
  );
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  // Answering or stopping the question elsewhere is only seen while its requests are mounted.
  let watching = false;
  const requests = Atom.make<null>((get) => {
    watching = true;
    get.addFinalizer(() => {
      watching = false;
    });
    return null;
  }).pipe(Atom.setIdleTTL(0));
  using _requests = vi
    .spyOn(environmentThreadDetails, "pendingRequestsAtom")
    .mockImplementation((ref) => {
      expect(ref).toEqual(thread);
      return requests;
    });
  const downloaded = deferred<Response>();
  const requested = deferred<void>();
  using _fetch = stubGlobal("fetch", () => {
    requested.resolve();
    return downloaded.promise;
  });
  let slotsWhileSaving: number | undefined;
  const append = store.appendPersistedAttachments;
  using _append = vi.spyOn(store, "appendPersistedAttachments").mockImplementation((...args) => {
    slotsWhileSaving = countQuestionAttachments([target]);
    return append(...args);
  });
  const settled = deferred<void>();
  const end = pendingDraftWork.end.bind(pendingDraftWork);
  using _settled = vi.spyOn(pendingDraftWork, "end").mockImplementation((key) => {
    end(key);
    if (key === target) settled.resolve();
  });
  let importer!: Importer;
  await using screen = await render(
    <Harness
      input={{
        environmentId,
        linkedEnvironments: new Map(),
        activeThread: undefined,
        activeThreadId: thread.threadId,
        composerDraftTarget: target,
        attachmentDraftTarget: target,
        attachmentTargetKey: target,
        questionAttachmentTarget: target,
        pendingUserInputs: [],
        composerContextRecords: new Map(),
        composerImages: [],
        addComposerFilesToDraft: (files) =>
          store.addFiles(target, files, { appendReference: false }),
      }}
      ready={(value) => {
        importer = value;
      }}
    />,
  );

  await act(async () => {
    importer.importContextRecords(
      [
        {
          version: 1,
          kind: "image",
          contextId: ComposerContextId.make("image_question-watch"),
          label: "shot.png",
          attachmentId: "question-watch-shot",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ],
      EnvironmentId.make("question-watch-source"),
    );
    await requested.promise;
  });
  await screen.unmount();
  expect(watching).toBe(true);
  await act(async () => {
    downloaded.resolve(new Response("notes", { headers: { "Content-Type": "image/png" } }));
    await settled.promise;
  });

  expect(store.getComposerDraft(target)?.images.map(({ name }) => name)).toEqual(["shot.png"]);
  expect(slotsWhileSaving).toBe(1);
  await vi.waitFor(() => expect(watching).toBe(false));
});

it("lands two moved question imports that settle together in the thread's last two slots", async () => {
  const environmentId = EnvironmentId.make("moved-pair-target");
  const thread = scopeThreadRef(environmentId, ThreadId.make("moved-pair"));
  const threadKey = composerTargetKey(thread);
  const requestId = RuntimeRequestId.make("moved-pair-question");
  const target = questionAttachmentDraftId(environmentId, thread.threadId, requestId, "answer");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => {
      store.clearComposerContent(target);
      store.clearComposerContent(thread);
    },
  };
  const sourceEnvironmentId = EnvironmentId.make("moved-pair-source");
  const downloaded = deferred<void>();
  const requested = Promise.withResolvers<void>();
  let requests = 0;
  // In-memory bodies resume both downloads in one microtask checkpoint, as a real race can.
  using _fetch = stubGlobal("fetch", () => {
    if (++requests === 2) requested.resolve();
    return downloaded.promise.then(() => ({
      ok: true,
      blob: async () => new Blob(["notes"], { type: "text/plain" }),
    }));
  });
  const settled = Promise.withResolvers<void>();
  let ends = 0;
  const end = pendingDraftWork.end.bind(pendingDraftWork);
  using _settled = vi.spyOn(pendingDraftWork, "end").mockImplementation((key) => {
    end(key);
    if (key === threadKey && ++ends === 2) settled.resolve();
  });
  const input = {
    environmentId,
    linkedEnvironments: new Map(),
    activeThread: undefined,
    activeThreadId: null,
    composerDraftTarget: target,
    attachmentDraftTarget: target,
    attachmentTargetKey: target,
    questionAttachmentTarget: target,
    pendingUserInputs: [],
    composerContextRecords: new Map(),
    composerImages: [],
    addComposerFilesToDraft: (files: Parameters<typeof store.addFiles>[1]) =>
      store.addFiles(target, files, { appendReference: false }),
  } satisfies ImportInput;
  let importer!: Importer;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        importer = value;
      }}
    />,
  );
  const record = (name: string) => ({
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make(`file_${name.replace(".", "-")}`),
    label: name,
    attachmentId: name,
    name,
    mimeType: "text/plain",
    sizeBytes: 5,
  });

  await act(async () => {
    importer.importContextRecords([record("a.txt"), record("b.txt")], sourceEnvironmentId);
    await requested.promise;
  });
  await act(() => {
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      thread.threadId,
    )([{ id: requestId, status: "cancelled" }]);
  });
  expect(countMovedQuestionImports(threadKey)).toBe(2);
  store.addFiles(
    thread,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2 }, (_, index) => ({
      type: "file" as const,
      id: `held-${index}`,
      name: `held-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], `held-${index}.txt`),
    })),
    { appendReference: false },
  );
  await act(async () => {
    downloaded.resolve();
    await settled.promise;
  });

  const names = store.getComposerDraft(thread)?.files.map(({ name }) => name) ?? [];
  expect(names.slice(-2).toSorted()).toEqual(["a.txt", "b.txt"]);
});

it("pasting back a removed queued attachment counts against the queued message's limit", async () => {
  const environmentId = EnvironmentId.make("queued-restore-target");
  const target = DraftId.make("queued-restore-edit");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  // The replacement file took the slot the removed attachment left.
  store.addFiles(
    target,
    [
      {
        type: "file",
        id: "replacement",
        name: "replacement.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        file: new File(["x"], "replacement.txt"),
      },
    ],
    { appendReference: false },
  );
  const removed = {
    type: "file" as const,
    id: ChatAttachmentId.make("queued-notes"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  };
  const contextId = ComposerContextId.make("file_queued-notes");
  const onRestoreQueuedAttachment = vi.fn();
  let importer!: Importer;
  await using _screen = await render(
    <Harness
      input={{
        environmentId,
        linkedEnvironments: new Map(),
        activeThread: undefined,
        activeThreadId: null,
        composerDraftTarget: target,
        attachmentDraftTarget: target,
        attachmentTargetKey: target,
        questionAttachmentTarget: null,
        pendingUserInputs: [],
        composerContextRecords: new Map(),
        composerImages: [],
        addComposerFilesToDraft: () => ({ committedIds: [] }),
        existingAttachmentCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
        removedQueuedAttachments: [{ attachment: removed, contextIds: [contextId] }],
        onRestoreQueuedAttachment,
      }}
      ready={(value) => {
        importer = value;
      }}
    />,
  );

  using toasts = vi.spyOn(toastManager, "add");
  let remapped: ReadonlyMap<string, string> = new Map();
  await act(() => {
    remapped = importer.importContextRecords(
      [
        {
          version: 1,
          kind: "file",
          contextId,
          label: "notes.txt",
          attachmentId: removed.id,
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ],
      environmentId,
    );
  });

  expect(onRestoreQueuedAttachment).not.toHaveBeenCalled();
  expect(remapped.has(contextId)).toBe(false);
  expect(toasts).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringContaining("The attachment limit has been reached."),
    }),
  );
});

it.each([
  { kind: "file", cached: true, concurrent: false, full: false },
  { kind: "file", cached: false, concurrent: true, full: false },
  { kind: "image", cached: true, concurrent: false, full: false },
  { kind: "image", cached: false, concurrent: false, full: false },
  { kind: "image", cached: false, concurrent: false, full: true },
] as const)(
  "points a re-pasted $kind chip at the held attachment (cached: $cached, concurrent: $concurrent, full: $full)",
  async ({ kind, cached, concurrent, full }) => {
    const target = DraftId.make(`clipboard-repaste-${kind}-${cached}-${concurrent}-${full}`);
    const store = useComposerDraftStore.getState();
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
    if (full) {
      store.addFiles(
        target,
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
          type: "file" as const,
          id: `filler-${index}`,
          name: `filler-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 1,
          file: new File(["x"], `filler-${index}.txt`, { type: "text/plain" }),
        })),
      );
    }
    const sourceEnvironmentId = EnvironmentId.make("clipboard-source");
    const mimeType = kind === "file" ? "text/plain" : "image/png";
    rememberCopiedComposerAttachments(
      sourceEnvironmentId,
      new Map(
        cached ? [["source-attachment", new File(["notes"], "notes.txt", { type: mimeType })]] : [],
      ),
    );
    using _copy = {
      [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
    };
    using toast = vi.spyOn(toastManager, "add");
    using _fetch = stubGlobal(
      "fetch",
      async () => new Response("notes", { headers: { "Content-Type": mimeType } }),
    );
    const input = {
      environmentId: EnvironmentId.make("clipboard-target"),
      linkedEnvironments: new Map(),
      activeThread: undefined,
      activeThreadId: null,
      composerDraftTarget: target,
      attachmentDraftTarget: target,
      attachmentTargetKey: target,
      questionAttachmentTarget: null,
      pendingUserInputs: [],
      composerContextRecords: new Map(),
      composerImages: [],
      addComposerFilesToDraft: (files: Parameters<typeof store.addFiles>[1]) =>
        store.addFiles(target, files, { appendReference: true }),
    } satisfies ImportInput;
    let importer!: Importer;
    await using _screen = await render(
      <Harness
        input={input}
        ready={(value) => {
          importer = value;
        }}
      />,
    );
    const contextId = ComposerContextId.make(`${kind}_source`);
    const fields = {
      version: 1 as const,
      contextId,
      label: "notes.txt",
      attachmentId: "source-attachment",
      name: "notes.txt",
      mimeType,
      sizeBytes: 5,
    };
    const record = (
      kind === "file" ? { ...fields, kind: "file" as const } : { ...fields, kind: "image" as const }
    ) satisfies ComposerContextRecord;
    const paste = () => {
      const prompt = store.getComposerDraft(target)?.prompt ?? "";
      const pasted = importer.importContextRecords([record], sourceEnvironmentId).get(contextId)!;
      store.setPrompt(
        target,
        `${prompt}${formatInlineContextReference({ kind, contextId: pasted, label: "notes.txt" })} `,
      );
    };
    const settle = () => vi.waitFor(() => expect(pendingDraftWork.has(target)).toBe(false));
    await act(async () => {
      paste();
      if (!concurrent) await settle();
      paste();
      await settle();
    });
    const draft = store.getComposerDraft(target)!;
    const attachments = kind === "file" ? draft.files : draft.images;
    expect(toast).not.toHaveBeenCalled();
    expect(attachments.map((attachment) => attachment.name)).toEqual(["notes.txt"]);
    const held = toKindScopedComposerContextId(kind, attachments[0]!.id);
    expect(
      collectComposerContextReferences(draft.prompt).map((reference) => reference.contextId),
    ).toEqual([held, held]);
  },
);

it.each([
  { held: "edit", cached: true },
  { held: "edit", cached: false },
  { held: "upload", cached: true },
] as const)(
  "keeps a pasted file beside a held $held of the same size (cached: $cached)",
  async ({ held, cached }) => {
    const target = DraftId.make(`clipboard-same-size-${held}-${cached}`);
    const sourceEnvironmentId = EnvironmentId.make("clipboard-source");
    const store = useComposerDraftStore.getState();
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
    store.addFiles(target, [
      {
        type: "file",
        id: "edited",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        ...(held === "edit"
          ? { file: new File(["edits"], "notes.txt", { type: "text/plain" }) }
          : {
              file: null,
              uploadedAttachmentId: "other-upload",
              uploadEnvironmentId: sourceEnvironmentId,
            }),
      },
    ]);
    rememberCopiedComposerAttachments(
      sourceEnvironmentId,
      new Map(
        cached
          ? [["source-attachment", new File(["notes"], "notes.txt", { type: "text/plain" })]]
          : [],
      ),
    );
    using _copy = {
      [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
    };
    using toast = vi.spyOn(toastManager, "add");
    using _fetch = stubGlobal(
      "fetch",
      async () => new Response("notes", { headers: { "Content-Type": "text/plain" } }),
    );
    const input = {
      environmentId: EnvironmentId.make("clipboard-target"),
      linkedEnvironments: new Map(),
      activeThread: undefined,
      activeThreadId: null,
      composerDraftTarget: target,
      attachmentDraftTarget: target,
      attachmentTargetKey: target,
      questionAttachmentTarget: null,
      pendingUserInputs: [],
      composerContextRecords: new Map(),
      composerImages: [],
      addComposerFilesToDraft: (
        files: Parameters<typeof store.addFiles>[1],
        options?: { readonly allowDuplicates?: boolean },
      ) => store.addFiles(target, files, { ...options, appendReference: true }),
    } satisfies ImportInput;
    let importer!: Importer;
    await using _screen = await render(
      <Harness
        input={input}
        ready={(value) => {
          importer = value;
        }}
      />,
    );
    const contextId = ComposerContextId.make("file_source");
    const record = {
      version: 1,
      kind: "file",
      contextId,
      label: "notes.txt",
      attachmentId: "source-attachment",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    } satisfies ComposerContextRecord;
    await act(async () => {
      const pasted = importer.importContextRecords([record], sourceEnvironmentId).get(contextId)!;
      store.setPrompt(
        target,
        formatInlineContextReference({ kind: "file", contextId: pasted, label: "notes.txt" }),
      );
      await vi.waitFor(() => expect(pendingDraftWork.has(target)).toBe(false));
    });
    const draft = store.getComposerDraft(target)!;
    expect(toast).not.toHaveBeenCalled();
    const [reference] = collectComposerContextReferences(draft.prompt);
    const pasted = draft.files.find(
      (file) => toKindScopedComposerContextId("file", file.id) === reference?.contextId,
    );
    expect(pasted?.id).not.toBe("edited");
    expect(await pasted?.file?.text()).toBe("notes");
    expect(await Promise.all(draft.files.map((file) => file.file?.text()))).toEqual([
      held === "edit" ? "edits" : undefined,
      "notes",
    ]);
  },
);

it("replaces a reattach marker beside a same-size different-bytes active file even at the attachment cap", async () => {
  const target = DraftId.make("clipboard-same-size-reattach-cap");
  const sourceEnvironmentId = EnvironmentId.make("clipboard-source");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  store.addFiles(
    target,
    [
      {
        type: "file",
        id: "edited",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["edits"], "notes.txt", { type: "text/plain" }),
      },
      {
        type: "file",
        id: "marker",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: null,
      },
      ...Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2 }, (_, index) => ({
        type: "file" as const,
        id: `held-${index}`,
        name: `held-${index}.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        file: new File(["x"], `held-${index}.txt`, { type: "text/plain" }),
      })),
    ],
    { allowDuplicates: true },
  );
  rememberCopiedComposerAttachments(
    sourceEnvironmentId,
    new Map([["source-attachment", new File(["notes"], "notes.txt", { type: "text/plain" })]]),
  );
  using _copy = {
    [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
  };
  using toast = vi.spyOn(toastManager, "add");
  const input = {
    environmentId: EnvironmentId.make("clipboard-target"),
    linkedEnvironments: new Map(),
    activeThread: undefined,
    activeThreadId: null,
    composerDraftTarget: target,
    attachmentDraftTarget: target,
    attachmentTargetKey: target,
    questionAttachmentTarget: null,
    pendingUserInputs: [],
    composerContextRecords: new Map(),
    composerImages: [],
    addComposerFilesToDraft: (
      files: Parameters<typeof store.addFiles>[1],
      options?: { readonly allowDuplicates?: boolean },
    ) => store.addFiles(target, files, { ...options, appendReference: true }),
  } satisfies ImportInput;
  let importer!: Importer;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        importer = value;
      }}
    />,
  );
  const contextId = ComposerContextId.make("file_source");
  const record = {
    version: 1,
    kind: "file",
    contextId,
    label: "notes.txt",
    attachmentId: "source-attachment",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  } satisfies ComposerContextRecord;
  const markerChip = formatInlineContextReference({
    kind: "file",
    contextId: toKindScopedComposerContextId("file", "marker"),
    label: "notes.txt",
  });
  await act(async () => {
    const pasted = importer.importContextRecords([record], sourceEnvironmentId).get(contextId)!;
    store.setPrompt(
      target,
      `${markerChip} ${formatInlineContextReference({ kind: "file", contextId: pasted, label: "notes.txt" })}`,
    );
    await vi.waitFor(() => expect(pendingDraftWork.has(target)).toBe(false));
  });
  const draft = store.getComposerDraft(target)!;
  expect(toast).not.toHaveBeenCalled();
  expect(draft.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  expect(draft.files.some(composerFileNeedsReattach)).toBe(false);
  const references = collectComposerContextReferences(draft.prompt);
  expect(references).toHaveLength(2);
  expect(references[0]?.contextId).toBe(references[1]?.contextId);
  const pasted = draft.files.find(
    (file) => toKindScopedComposerContextId("file", file.id) === references[0]?.contextId,
  );
  expect(pasted?.id).not.toBe("edited");
  expect(pasted?.id).not.toBe("marker");
  expect(await pasted?.file?.text()).toBe("notes");
  expect(await draft.files.find((file) => file.id === "edited")?.file?.text()).toBe("edits");
});
