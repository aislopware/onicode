import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@onicode/contracts";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { BackgroundThreadContext } from "./backgroundThread";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { ToastProvider, toastManager } from "../ui/toast";
import { useComposerStash } from "./useComposerStash";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";

vi.mock("../../lib/attachmentUploadQueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/attachmentUploadQueue")>()),
  verifyStashedAttachmentUpload: async () => ({ status: "verified" }),
}));

type StashInput = Parameters<typeof useComposerStash>[0];
type Stash = ReturnType<typeof useComposerStash>;

function Harness({ input, ready }: { input: StashInput; ready?: (stash: Stash) => void }) {
  const stash = useComposerStash(input);
  useEffect(() => ready?.(stash));
  return null;
}

function stashInput(target: DraftId, promptRef: { current: string }) {
  const environmentId = EnvironmentId.make("stash-env");
  return {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
  } satisfies StashInput;
}

function preparingImage(id: string) {
  return { id, name: `${id}.png`, file: new File(["png"], `${id}.png`), hidden: false };
}

it("keeps the draft when stashing while a pasted image is still compressing", async () => {
  const target = DraftId.make("stash-preparing-image");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  addPreparingComposerImages(target, [preparingImage("pasted")]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  const promptRef = { current: "Describe this screenshot" };
  const input = stashInput(target, promptRef);
  await using _screen = await render(<Harness input={input} />);

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  await act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
    );
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Describe this screenshot");
  expect(countPreparingComposerImages(target)).toBe(1);
});

it("leaves the prompt of a composer a maximized panel made inert", async () => {
  const target = DraftId.make("stash-inert-composer");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Hidden behind the panel" };
  const input = {
    ...stashInput(target, promptRef),
    composerEditorRef: { current: { isInert: () => true } as ComposerPromptEditorHandle },
  } satisfies StashInput;
  await using _screen = await render(<Harness input={input} />);

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    window.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(true);
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Hidden behind the panel");
});

it("restores only into slots no pending attachment has reserved", async () => {
  const target = DraftId.make("stash-reserved-slot");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  store.addFiles(
    target,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 3 }, (_, index) => ({
      type: "file" as const,
      id: `held-${index}`,
      name: `held-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], `held-${index}.txt`),
    })),
  );
  addPreparingComposerImages(target, [preparingImage("reserved")]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["reserved"])),
  };
  const input = stashInput(target, { current: "" });
  const image = (id: string) => ({
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 8,
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
  });
  usePromptStashStore.getState().stashEntry({
    id: "entry",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Stashed",
    attachments: [image("first"), image("second")],
    files: [
      {
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "notes-upload",
        environmentId: input.environmentId,
      },
    ],
    droppedImageNames: [],
  });
  let stash!: Stash;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        stash = value;
      }}
    />,
  );

  await act(() => stash.restoreStashEntryStable(usePromptStashStore.getState().entries[0]!));

  const draft = store.getComposerDraft(target);
  expect(draft?.files.at(-1)?.name).toBe("notes.txt");
  expect(draft?.images.map(({ name }) => name)).toEqual(["first.png"]);
});

it("matches reattach markers in the draft it restores into, not an open answer's", async () => {
  const target = DraftId.make("stash-answer-marker");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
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
  addPreparingComposerImages(target, [preparingImage("reserved")]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["reserved"])),
  };
  const notes = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
  // An open question's answer draft holds a marker for the stashed file.
  const input = {
    ...stashInput(target, { current: "" }),
    readAttachmentDraft: () => ({
      images: [],
      files: [{ type: "file" as const, id: "marker", ...notes, file: null }],
    }),
  };
  usePromptStashStore.getState().stashEntry({
    id: "entry",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Stashed",
    attachments: [],
    files: [
      { id: "notes", ...notes, attachmentId: "notes-upload", environmentId: input.environmentId },
    ],
    droppedImageNames: [],
  });
  let stash!: Stash;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        stash = value;
      }}
    />,
  );

  await act(() => stash.restoreStashEntryStable(usePromptStashStore.getState().entries[0]!));

  expect(store.getComposerDraft(target)?.files).toHaveLength(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
  );
});

it("stashes a side chat's prompt when Mod+S is pressed inside its pane", async () => {
  const target = DraftId.make("stash-side-chat");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Side chat question" };
  const baseInput = stashInput(target, promptRef);
  const input = {
    ...baseInput,
    routeThreadRef: {
      environmentId: baseInput.environmentId,
      threadId: ThreadId.make("stash-side-thread"),
    },
  } satisfies StashInput;
  // SideThreadPane renders an on-screen side chat this way.
  await using screen = await render(
    <BackgroundThreadContext value>
      <div data-side-chat-pane="stash-side-thread">
        <textarea aria-label="Side chat composer" />
        <Harness input={input} />
      </div>
    </BackgroundThreadContext>,
  );

  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    composer.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(true);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat question",
    ]);
  });
});

it("stashes the side chat's prompt when Mod+S is pressed inside its portaled popover", async () => {
  const mainTarget = DraftId.make("stash-main-chat-portal");
  const sideTarget = DraftId.make("stash-side-chat-portal");
  using _drafts = {
    [Symbol.dispose]: () => {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(mainTarget);
      store.clearComposerContent(sideTarget);
    },
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const mainPromptRef = { current: "Main chat prompt" };
  const sidePromptRef = { current: "Side chat question" };
  const mainInput = stashInput(mainTarget, mainPromptRef);
  const sideBaseInput = stashInput(sideTarget, sidePromptRef);
  const sideInput = {
    ...sideBaseInput,
    routeThreadRef: {
      environmentId: sideBaseInput.environmentId,
      threadId: ThreadId.make("stash-side-portal-thread"),
    },
  } satisfies StashInput;

  await using screen = await render(
    <>
      <div id="stash-main-pane">
        <textarea id="stash-main-composer" aria-label="Main chat composer" />
        <Harness input={mainInput} />
        <Popover open>
          <PopoverTrigger>Branch</PopoverTrigger>
          <PopoverPopup>
            <input aria-label="Search branches" />
          </PopoverPopup>
        </Popover>
      </div>
      <BackgroundThreadContext value>
        <div data-side-chat-pane="stash-side-portal-thread">
          <Harness input={sideInput} />
          <Popover open>
            <PopoverTrigger>Model</PopoverTrigger>
            <PopoverPopup>
              <input aria-label="Search models" />
            </PopoverPopup>
          </Popover>
        </div>
      </BackgroundThreadContext>
    </>,
  );

  await expect.element(page.getByLabelText("Search models")).toBeVisible();
  await expect.element(page.getByLabelText("Search branches")).toBeVisible();
  const mainComposer = screen.getByLabelText("Main chat composer").element();
  const searchInput = page.getByLabelText("Search models").element() as HTMLInputElement;
  expect(isInSideChatPane(mainComposer)).toBe(false);
  expect(isInSideChatPane(page.getByLabelText("Search branches").element())).toBe(false);
  expect(isInSideChatPane(searchInput)).toBe(true);
  expect(searchInput.closest("[data-side-chat-pane]")).toBeNull();
  searchInput.focus();
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    searchInput.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(true);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat question",
    ]);
  });
  expect(mainPromptRef.current).toBe("Main chat prompt");
  expect(sidePromptRef.current).toBe("");
});

function queuedEditInput(
  target: DraftId,
  promptRef: { current: string },
  editingQueuedMessage: NonNullable<StashInput["editingQueuedMessage"]>,
): StashInput {
  return { ...stashInput(target, promptRef), editingQueuedMessage };
}

function pressStashShortcut() {
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
  );
}

it.each([
  { cancelled: true, entries: ["Queued follow-up, edited"], prompt: "" },
  { cancelled: false, entries: [], prompt: "Queued follow-up, edited" },
])(
  "moves an edited queued message to the stash only once it is cancelled: $cancelled",
  async ({ cancelled, entries, prompt }) => {
    const target = DraftId.make("stash-queued-edit");
    using _draft = {
      [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
    };
    using _stash = {
      [Symbol.dispose]: () => {
        writePromptStashStorageForTest("");
        removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      },
    };
    const promptRef = { current: "Queued follow-up, edited" };
    let atCancel: unknown;
    const moveToStash = vi.fn(async (clearStashedDraft: () => void) => {
      atCancel = {
        entries: usePromptStashStore.getState().entries.map((entry) => entry.prompt),
        prompt: promptRef.current,
      };
      if (cancelled) clearStashedDraft();
      return cancelled;
    });
    await using _screen = await render(
      <Harness input={queuedEditInput(target, promptRef, { canMoveToStash: true, moveToStash })} />,
    );

    await act(pressStashShortcut);

    await vi.waitFor(() => expect(moveToStash).toHaveBeenCalledOnce());
    // The stash holds the text before the cancel, and the composer keeps it until the cancel lands.
    expect(atCancel).toEqual({
      entries: ["Queued follow-up, edited"],
      prompt: "Queued follow-up, edited",
    });
    await vi.waitFor(() => {
      expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual(entries);
    });
    expect(promptRef.current).toBe(prompt);
  },
);

it("leaves an edited queued message alone when the stash cannot hold all of it", async () => {
  const target = DraftId.make("stash-queued-edit-attachments");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up with a screenshot" };
  const moveToStash = vi.fn(async () => true);
  await using _screen = await render(
    <Harness input={queuedEditInput(target, promptRef, { canMoveToStash: false, moveToStash })} />,
  );

  await act(pressStashShortcut);

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(moveToStash).not.toHaveBeenCalled();
  expect(promptRef.current).toBe("Queued follow-up with a screenshot");
});

it("reports a failed file upload instead of asking to wait when stashing", async () => {
  const target = DraftId.make("stash-failed-upload");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  const environmentId = EnvironmentId.make("stash-env");
  const file = {
    id: "stash-failed-file",
    type: "file" as const,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: new File(["notes"], "notes.txt", { type: "text/plain" }),
  };
  const uploadingFile = { ...file, id: "stash-uploading-file" };
  const previousUploads = useAttachmentUploadStore.getState().uploadsByImageId;
  using _uploads = {
    [Symbol.dispose]: () =>
      useAttachmentUploadStore.setState({ uploadsByImageId: previousUploads }),
  };
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [uploadingFile.id]: { status: "uploading", environmentId, progress: 0 },
      [file.id]: { status: "failed", environmentId, reason: "Upload failed" },
    },
  });
  const promptRef = { current: "Summarize these notes" };
  const input: StashInput = {
    ...stashInput(target, promptRef),
    readAttachmentDraft: () => ({ images: [], files: [uploadingFile, file] }),
  };
  await using _screen = await render(<Harness input={input} />);
  using toast = vi.spyOn(toastManager, "add").mockImplementation(() => "stash-toast");

  await act(pressStashShortcut);

  expect(toast).toHaveBeenCalledWith({
    type: "error",
    title: "Retry or remove failed file uploads before stashing this prompt",
  });
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Summarize these notes");
});

it("restores a stashed code fragment with its first-line indentation", async () => {
  const target = DraftId.make("stash-leading-indent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const original = '    if ready:\n        print("go")';
  const promptRef = { current: original };
  await using _screen = await render(<Harness input={stashInput(target, promptRef)} />);

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([original]);
  });
  expect(promptRef.current).toBe("");

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe(original);
});

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
      Restore
    </button>
  );
}

it("keeps a stashed prompt in the stash and preserves the thread draft while a question is open", async () => {
  const target = DraftId.make("stash-restore-during-question");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  useComposerDraftStore.getState().setPrompt(target, "Unsent draft before question");
  usePromptStashStore.getState().stashEntry({
    id: "stash-plain-during-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Follow up after the question",
    attachments: [],
    droppedImageNames: [],
  });
  const promptRef = { current: "" };
  const input: StashInput = {
    ...stashInput(target, promptRef),
    pendingUserInputs: [
      {
        requestId: RuntimeRequestId.make("request-stash-question"),
        createdAt: "2026-01-01T00:00:00.000Z",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which file should change?",
            options: [{ label: "Strict", description: "Strict schema" }],
            multiSelect: false,
          },
        ],
        responseCapability: "live",
        dismissible: false,
      },
    ],
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Restore this prompt after the agent's question is answered.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Follow up after the question",
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
    "Unsent draft before question",
  );
  expect(promptRef.current).toBe("");
});
