import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@onicode/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  composerDraftHoldsOnlyText,
  composerHoldsNoAttachedContext,
  composerPanelCommand,
  environmentsReadingEveryThread,
  multipleModelSendBlock,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("composerHoldsNoAttachedContext", () => {
  const empty = {
    images: [],
    files: [],
    preparingImageCount: 0,
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
  };
  it("counts what a send delivers: compressing images, not expired terminal contexts", () => {
    expect(composerHoldsNoAttachedContext(empty)).toBe(true);
    expect(composerHoldsNoAttachedContext({ ...empty, terminalContexts: [{ text: "" }] })).toBe(
      true,
    );
    expect(composerHoldsNoAttachedContext({ ...empty, terminalContexts: [{ text: "$ ls" }] })).toBe(
      false,
    );
    expect(composerHoldsNoAttachedContext({ ...empty, preparingImageCount: 1 })).toBe(false);
  });

  it("lets a stored draft whose only extra is an expired terminal context open a panel", () => {
    const draft = { ...empty, terminalContexts: [{ text: "" }], replyTo: null };
    expect(composerDraftHoldsOnlyText(draft, 0)).toBe(true);
    expect(composerDraftHoldsOnlyText(draft, 1)).toBe(false);
    expect(composerDraftHoldsOnlyText({ ...draft, replyTo: {} }, 0)).toBe(false);
    expect(composerDraftHoldsOnlyText(null, 0)).toBe(true);
    expect(composerDraftHoldsOnlyText(null, 1)).toBe(false);
  });
});

describe("composerPanelCommand", () => {
  it.each([
    { usageLimits: true, sessionView: null, expected: { type: "usage-limits" } },
    {
      usageLimits: false,
      sessionView: "status",
      expected: { type: "session-view", view: "status" },
    },
    { usageLimits: false, sessionView: null, expected: null },
  ])("opens the panel for an attached send (%o)", ({ expected, ...input }) => {
    expect(composerPanelCommand({ ...input, detached: false })).toEqual(expected);
  });

  it.each([
    { usageLimits: true, sessionView: null },
    { usageLimits: false, sessionView: "status" },
  ])("keeps a detached send's command in its draft (%o)", (input) => {
    expect(composerPanelCommand({ ...input, detached: true })).toEqual({ type: "keep-draft" });
  });

  it("sends a detached prompt that opens no panel", () => {
    expect(
      composerPanelCommand({ usageLimits: false, sessionView: null, detached: true }),
    ).toBeNull();
  });
});

describe("environmentsReadingEveryThread", () => {
  const remote = EnvironmentId.make("remote");
  const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
  const readers = (
    threadContexts: ReadonlyArray<typeof localThread>,
    draftEnvironmentId: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) =>
    environmentsReadingEveryThread({
      threadContexts,
      candidateEnvironmentIds: [local, remote],
      draftEnvironmentId,
      linkedEnvironments: new Map(linked.map((id) => [id, id])),
    });

  it("keeps only a machine holding every thread, even when the draft's machine links to it", () => {
    expect(readers([remoteThread], local, [remote])).toEqual([remote]);
  });

  it("counts the draft's machine through its links when the threads are split", () => {
    expect(readers([localThread, remoteThread], local, [remote])).toEqual([local]);
    expect(readers([localThread, remoteThread], local, [])).toEqual([]);
    expect(readers([localThread, remoteThread], remote, [])).toEqual([]);
  });
});
