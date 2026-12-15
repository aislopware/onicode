import type { EditorState } from "@tiptap/pm/state";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

export interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
}

export const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

export function touchEntry(key: string, entry: CachedComposerDraftEntry): void {
  draftHistoryByKey.delete(key);
  draftHistoryByKey.set(key, entry);
}

const mountedDraftCounts = new Map<string, number>();
// Keys discarded while their composer was still mounted; skip the outgoing teardown save once.
export const suppressedSaves = new Set<string>();

/** Keeps a shown draft's chip payloads out of eviction, since its live undo can still need them. */
export function markComposerDraftMounted(draftKey: string): () => void {
  suppressedSaves.delete(draftKey);
  mountedDraftCounts.set(draftKey, (mountedDraftCounts.get(draftKey) ?? 0) + 1);
  return () => {
    const count = (mountedDraftCounts.get(draftKey) ?? 1) - 1;
    if (count > 0) {
      mountedDraftCounts.set(draftKey, count);
    } else {
      mountedDraftCounts.delete(draftKey);
      suppressedSaves.delete(draftKey);
      const entry = draftHistoryByKey.get(draftKey);
      if (entry) {
        touchEntry(draftKey, entry);
      }
      evictOverflowEntries(draftKey);
    }
  };
}

export function evictOverflowEntries(protectedKey?: string): void {
  let unmountedCount = 0;
  for (const key of draftHistoryByKey.keys()) {
    if (!mountedDraftCounts.has(key)) unmountedCount += 1;
  }
  if (unmountedCount <= MAX_CACHED_COMPOSER_DRAFTS) return;
  for (const [key, entry] of draftHistoryByKey) {
    if (unmountedCount <= MAX_CACHED_COMPOSER_DRAFTS) return;
    if (key === protectedKey || mountedDraftCounts.has(key)) continue;
    entry.retained?.clear();
    draftHistoryByKey.delete(key);
    unmountedCount -= 1;
  }
}

export function getOrCreateComposerDraftPayloads<T>(
  draftKey: string,
  create: () => T,
  clear: (payloads: T) => void,
): T {
  const existing = draftHistoryByKey.get(draftKey);
  if (existing?.retained) {
    touchEntry(draftKey, existing);
    return existing.retained.value as T;
  }
  const payloads = create();
  const entry: CachedComposerDraftEntry = existing ?? {
    editorState: null,
    mode: null,
    retained: null,
  };
  entry.retained = { value: payloads, clear: () => clear(payloads) };
  touchEntry(draftKey, entry);
  evictOverflowEntries(draftKey);
  return payloads;
}

export function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

export function clearComposerDraftHistory(draftKey: string): void {
  if (mountedDraftCounts.has(draftKey)) suppressedSaves.add(draftKey);
  deleteEntry(draftKey);
}

/**
 * Drops the saved history of a draft whose content was cleared. Its chip payloads stay, since a
 * mounted editor keeps its live history and can still undo the clear.
 */
export function forgetComposerDraftEditorState(draftKey: string): void {
  const entry = draftHistoryByKey.get(draftKey);
  if (!entry) return;
  entry.editorState = null;
  entry.mode = null;
}

export function clearComposerDraftHistoryWhere(matches: (draftKey: string) => boolean): void {
  for (const key of mountedDraftCounts.keys()) {
    if (matches(key)) suppressedSaves.add(key);
  }
  for (const key of draftHistoryByKey.keys()) {
    if (matches(key)) deleteEntry(key);
  }
}

export function clearAllComposerDraftHistory(): void {
  suppressedSaves.clear();
  for (const entry of draftHistoryByKey.values()) {
    entry.retained?.clear();
  }
  draftHistoryByKey.clear();
}
