import { describe, expect, it } from "vite-plus/test";

import {
  abortComposerDraftOperations,
  nativeImagePasteCount,
  nativeImagePasteKey,
  nativeImagePastePending,
  onNativeImagePastesChanged,
  startComposerDraftOperation,
  startNativeImagePaste,
} from "./composerDraftOperations";

describe("composer draft operations", () => {
  it("aborts every running operation for the draft and leaves other drafts alone", () => {
    const first = startComposerDraftOperation("thread-a");
    const second = startComposerDraftOperation("thread-a");
    const other = startComposerDraftOperation("thread-b");

    abortComposerDraftOperations("thread-a");

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    other.finish();
  });

  it("holds a send for a pick that counts no images until the pick itself finishes", () => {
    const key = nativeImagePasteKey("thread-e");
    // Placeholders show the count, so each change of it is told, not only start and settle.
    const counts: Array<number> = [];
    using _listener = {
      [Symbol.dispose]: onNativeImagePastesChanged(() => counts.push(nativeImagePasteCount(key))),
    };
    const pick = startNativeImagePaste("thread-e", 0);
    const paste = startNativeImagePaste("thread-e", 2);
    expect(nativeImagePasteCount(key)).toBe(2);

    paste(true);
    expect(nativeImagePastePending(key)).toBe(true);
    expect(nativeImagePasteCount(key)).toBe(0);
    pick(true);
    expect(nativeImagePastePending(key)).toBe(false);
    expect(counts).toEqual([0, 2, 0, 0]);
  });
});
