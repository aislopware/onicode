import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, ThreadId } from "@onicode/contracts";
import { toKindScopedComposerContextId } from "@onicode/shared/composerContextReferences";
import { formatInlineContextReference } from "~/lib/composerContextReferences";
import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { BackgroundThreadContext } from "./backgroundThread";
import { composerFloatingLayerProps } from "./composerEventScope";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  verifyStashedAttachmentUpload: async ({ attachmentId }: { attachmentId: string }) =>
    attachmentId.startsWith("expired-")
      ? { status: "missing" as const }
      : { status: "verified" as const },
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
    linkedEnvironments: new Map(),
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

// The side chat's shortcut hook, which records the pane whose composer opened a portalled popup.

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
          <PopoverPopup {...composerFloatingLayerProps}>
            <input aria-label="Search branches" />
          </PopoverPopup>
        </Popover>
      </div>
      <BackgroundThreadContext value>
        <div data-side-chat-pane="stash-side-portal-thread">
          <Harness input={sideInput} />
          <Popover open>
            <PopoverTrigger>Model</PopoverTrigger>
            <PopoverPopup {...composerFloatingLayerProps}>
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
    const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
      atCancel = {
        entries: usePromptStashStore.getState().entries.map((entry) => entry.prompt),
        prompt: promptRef.current,
      };
      if (cancelled) move.clearComposer();
      else move.unstash();
      return cancelled;
    });
    await using _screen = await render(
      <Harness
        input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
      />,
    );

    await act(pressStashShortcut);

    await vi.waitFor(() => expect(onMovedToStash).toHaveBeenCalledOnce());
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

it("keeps a stashed prompt in the stash until its images finish saving", async () => {
  const target = DraftId.make("stash-restore-while-saving");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const [screenshot] = hydrateImagesFromPersisted([
    {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const held = Promise.withResolvers<() => void>();
  FileReader.prototype.readAsDataURL = function (blob) {
    FileReader.prototype.readAsDataURL = read;
    held.resolve(() => read.call(this, blob));
  };
  using _reader = {
    [Symbol.dispose]: () => {
      FileReader.prototype.readAsDataURL = read;
    },
  };
  const promptRef = { current: "Look at this screenshot" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...stashInput(target, promptRef),
          readAttachmentDraft: () => ({ images: [screenshot!], files: [] }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  const finishReading = await held.promise;
  expect(promptRef.current).toBe("");

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Look at this screenshot",
  ]);
  expect(promptRef.current).toBe("");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Restore this prompt once its images are saved.");
  });

  finishReading();
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries[0]?.attachments.map((image) => image.id)).toEqual(
      ["stashed-screenshot"],
    );
  });
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Look at this screenshot");
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.id),
  ).toEqual(["stashed-screenshot"]);
});

it("keeps a stashed thread mention from an unlinked environment in the stash", async () => {
  const target = DraftId.make("stash-restore-foreign-thread");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const foreignThread = {
    version: 1 as const,
    kind: "thread" as const,
    contextId: toKindScopedComposerContextId("thread", "foreign"),
    label: "Foreign thread",
    title: "Foreign thread",
    environmentId: EnvironmentId.make("other-env"),
    threadId: ThreadId.make("foreign-thread"),
  };
  const mentionedPrompt = `Compare with ${formatInlineContextReference({
    kind: "thread",
    contextId: foreignThread.contextId,
    label: foreignThread.label,
  })}`;
  const promptRef = { current: mentionedPrompt };
  const importContextRecords = vi.fn(() => new Map());
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...stashInput(target, promptRef),
          composerThreadContexts: [foreignThread],
          importContextRecords,
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(promptRef.current).toBe(""));

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Stashed thread mentions belong to another environment",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    mentionedPrompt,
  ]);
  expect(promptRef.current).toBe("");
  expect(importContextRecords).not.toHaveBeenCalled();
});

it("restores a stashed prompt when a foreign thread record is no longer referenced in the prompt", async () => {
  const target = DraftId.make("stash-restore-stale-foreign-thread");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const staleForeignThread = {
    version: 1 as const,
    kind: "thread" as const,
    contextId: toKindScopedComposerContextId("thread", "stale-foreign"),
    label: "Foreign thread",
    title: "Foreign thread",
    environmentId: EnvironmentId.make("other-env"),
    threadId: ThreadId.make("foreign-thread"),
  };
  const promptRef = { current: "Plain text without any thread chip" };
  const importContextRecords = vi.fn(() => new Map());
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...stashInput(target, promptRef),
          composerThreadContexts: [staleForeignThread],
          importContextRecords,
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(promptRef.current).toBe(""));

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(promptRef.current).toBe("Plain text without any thread chip");
  });
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(importContextRecords).toHaveBeenCalled();
});

it("leaves the composer draft alone on Mod+S while a file editor outside the composer has focus", async () => {
  const target = DraftId.make("stash-outside-editor");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Draft in composer" };
  await using screen = await render(<Harness input={stashInput(target, promptRef)} />);
  // The file editor is a contenteditable inside a shadow root, so its key events target the host.
  const host = document.createElement("diffs-container");
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  (host.shadowRoot ?? host.attachShadow({ mode: "open" })).append(editor);
  screen.container.append(host);
  editor.focus();

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await act(() => {
    editor.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);

  promptRef.current = "Draft stashed from the composer";
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft stashed from the composer",
    ]);
  });
});
