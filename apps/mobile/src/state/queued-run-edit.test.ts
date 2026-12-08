import { describe, expect, it, vi } from "vite-plus/test";
import { Atom } from "effect/reactivity";
import { formatComposerContextReference } from "@onicode/shared/composerContextReferences";
import {
  ChatAttachmentId,
  ComposerContextId,
  MessageId,
  RunId,
  type ChatAttachment,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@onicode/contracts";

import { appAtomRegistry } from "./atom-registry";
import {
  beginQueuedRunEdit,
  composerDraftKeyForThread,
  endQueuedRunEdit,
  getQueuedRunEdit,
  queuedEditDraftKey,
  removeQueuedRunEditAttachment,
  resolveQueuedEditPayload,
  type QueuedRunEdit,
} from "./queued-run-edit";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  threadEnvironment: { setModelSelection: {} },
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

const image = (id: string): ChatAttachment => ({
  type: "image",
  id: ChatAttachmentId.make(id),
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
});

const file = (id: string): ChatAttachment => ({
  type: "file",
  id: ChatAttachmentId.make(id),
  name: `${id}.txt`,
  mimeType: "text/plain",
  sizeBytes: 10,
});

function edit(attachments: ReadonlyArray<ChatAttachment>): QueuedRunEdit {
  return {
    runId: RunId.make("run-1"),
    messageId: MessageId.make("message-1"),
    originalText: "original",
    existingAttachments: attachments,
  };
}

function record(attachment: ChatAttachment, index: number): ComposerContextRecord {
  const binding = {
    version: 1,
    contextId: ComposerContextId.make(`ctx-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  } as const;
  return attachment.type === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" };
}

function context(attachmentIds: ReadonlyArray<string>): OrchestrationMessageContext {
  return { version: 1, records: attachmentIds.map((id, index) => record(image(id), index)) };
}

describe("resolveQueuedEditPayload", () => {
  it("resends the kept server attachments ahead of the newly uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: undefined,
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept", "uploaded"]);
  });

  it("clears the queued context when the edit removed every chip", () => {
    // The server keeps a queued message's context when an edit omits it.
    const gone = record(file("gone"), 0);
    const payload = resolveQueuedEditPayload({
      edit: {
        ...edit([file("gone")]),
        originalText: formatComposerContextReference(gone),
        context: { version: 1, records: [gone] },
      },
      draftContext: undefined,
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload).toEqual({ attachments: [], context: { version: 1, records: [] } });
  });

  it("rebinds context records from the draft's ids to the uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([]),
      draftContext: context(["draft-1"]),
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.context?.records).toEqual([
      expect.objectContaining({ attachmentId: "uploaded" }),
    ]);
  });

  it("drops the record of an attachment the user removed", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: context(["kept", "gone"]),
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept"]);
    expect(payload.context?.records).toEqual([expect.objectContaining({ attachmentId: "kept" })]);
  });
});

describe("beginQueuedRunEdit", () => {
  it("silently drops an untouched edit when its run starts", () => {
    const threadKey = "env-exit:thread-untouched";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
  });

  it("recovers changed text into an empty thread draft", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-changed-recover";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "revised");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("revised");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started. Your edit is back in the composer.",
    );
  });

  it("ends a changed edit when its run starts, without the thread's composer mounted", () => {
    const threadKey = "env-exit:thread-exit";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started, so the edit was discarded.",
    );
  });

  it("drops a removed screenshot from its annotation's context right away", () => {
    const threadKey = "env-exit:thread-removed-screenshot";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    const screenshot = context(["shot"]).records[0]!;
    const annotationId = ComposerContextId.make("ctx-annotation");
    const withAnnotation: OrchestrationMessageContext = {
      version: 1,
      records: [
        screenshot,
        {
          version: 1,
          kind: "preview-annotation",
          contextId: annotationId,
          label: "Checkout",
          annotationId: "ann_1",
          pageUrl: "http://localhost:3000/checkout",
          pageTitle: "Checkout",
          comment: "Make this bigger",
          targetSummary: "1 selected element",
          styleChanges: [],
          screenshotContextId: screenshot.contextId,
        },
      ],
    };
    const chip = formatComposerContextReference({
      kind: "preview-annotation",
      contextId: annotationId,
      label: "Checkout",
    });
    beginQueuedRunEdit(
      threadKey,
      { ...edit([image("shot")]), originalText: `fix ${chip}`, context: withAnnotation },
      runs,
    );

    removeQueuedRunEditAttachment(threadKey, "shot");

    const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId));
    const records = draft.context?.records;
    expect(records?.map((record) => record.contextId)).toEqual([annotationId]);
    expect(records?.[0]).not.toHaveProperty("screenshotContextId");
  });
});

describe("composerDraftKeyForThread", () => {
  it("targets the queued edit's draft only while an edit is open", () => {
    const threadKey = "env:thread-outside-insert";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    expect(composerDraftKeyForThread(threadKey)).toBe(threadKey);

    beginQueuedRunEdit(threadKey, edit([]), runs);
    expect(composerDraftKeyForThread(threadKey)).toBe(queuedEditDraftKey(threadKey, runId));

    endQueuedRunEdit(threadKey);
    expect(composerDraftKeyForThread(threadKey)).toBe(threadKey);
  });
});
