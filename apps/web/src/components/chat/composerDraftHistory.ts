import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { EditorState, type Plugin, Selection, type Transaction } from "@tiptap/pm/state";
import { Step } from "@tiptap/pm/transform";

import { collapseDetachedMarkdownSource } from "../../composer-markdown-source";
import { COMPOSER_UNDO_GROUP_DELAY } from "../../composer-undo-grouping";

export type ComposerEditorMode = "rich" | "plain" | "literal";

const MAX_CACHED_COMPOSER_DRAFTS = 20;

interface CachedDraftPayloads {
  readonly value: unknown;
  readonly clear: () => void;
}

interface CachedComposerDraftEntry {
  editorState: EditorState | null;
  mode: ComposerEditorMode | null;
  retained: CachedDraftPayloads | null;
}

interface HistorySnapshot {
  readonly doc: Record<string, unknown>;
  readonly selection: Record<string, unknown>;
}

interface HistoryTransition {
  readonly target: HistorySnapshot;
  readonly steps: ReadonlyArray<Record<string, unknown>>;
}

/**
 * Replaces only the minimal changed range between `state.doc` and `nextDoc` so
 * unrelated nodes (such as citation chips edited out of history) stay outside
 * the recorded step. Falls back to whole-document replacement if the schema
 * rejects the narrowed slice.
 */
export function replaceChangedRange(state: EditorState, nextDoc: ProseMirrorNode): Transaction {
  const diffStart = state.doc.content.findDiffStart(nextDoc.content);
  const diffEnd = state.doc.content.findDiffEnd(nextDoc.content);
  if (diffStart === null || diffEnd === null) return state.tr;

  let toA = diffEnd.a;
  let toB = diffEnd.b;
  const overlap = diffStart - Math.min(toA, toB);
  if (overlap > 0) {
    toA += overlap;
    toB += overlap;
  }

  try {
    const narrowed = state.tr.replace(diffStart, toA, nextDoc.slice(diffStart, toB));
    if (narrowed.doc.eq(nextDoc)) return narrowed;
  } catch {
    // Fall back to whole-document replacement when the narrowed slice is invalid.
  }
  return state.tr.replaceWith(0, state.doc.content.size, nextDoc.content);
}

function buildRehydratedTransaction(
  state: EditorState,
  nextDoc: ProseMirrorNode,
  targetSchema: Schema,
  steps: ReadonlyArray<Record<string, unknown>>,
): Transaction {
  if (steps.length > 0) {
    try {
      const tr = state.tr;
      for (const stepJson of steps) {
        tr.step(Step.fromJSON(targetSchema, stepJson));
      }
      if (tr.steps.length > 0 && tr.doc.eq(nextDoc)) return tr;
    } catch {
      // Fall back to changed-range replacement if a serialized step does not fit targetSchema.
    }
  }
  return replaceChangedRange(state, nextDoc);
}

const draftHistoryByKey = new Map<string, CachedComposerDraftEntry>();

function touchEntry(key: string, entry: CachedComposerDraftEntry): void {
  draftHistoryByKey.delete(key);
  draftHistoryByKey.set(key, entry);
}

const mountedDraftCounts = new Map<string, number>();
// Keys discarded while their composer was still mounted; skip the outgoing teardown save once.
const suppressedSaves = new Set<string>();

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

function evictOverflowEntries(protectedKey?: string): void {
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

function hasComposerHistory(state: EditorState): boolean {
  return undoDepth(state) > 0 || redoDepth(state) > 0;
}

function snapshotOf(state: EditorState): HistorySnapshot {
  return {
    doc: state.doc.toJSON() as Record<string, unknown>,
    selection: state.selection.toJSON() as Record<string, unknown>,
  };
}

function applySnapshotSelection(state: EditorState, snapshot: HistorySnapshot): EditorState {
  try {
    const selection = Selection.fromJSON(state.doc, snapshot.selection);
    return state.apply(state.tr.setSelection(selection));
  } catch {
    return state.apply(state.tr.setSelection(Selection.atEnd(state.doc)));
  }
}

/**
 * Rebuilds a saved ProseMirror history stack onto a new editor schema after remounting
 * (for example, switching between a new-thread draft and an existing thread).
 */
function rehydrateEditorState(
  savedState: EditorState,
  targetSchema: Schema,
  targetPlugins: readonly Plugin[],
): EditorState | null {
  const collapsed = collapseDetachedMarkdownSource(savedState);
  // Tiptap's appendTransaction hooks crash once the saved state's editor is destroyed.
  const cleanState = collapsed.reconfigure({
    plugins: collapsed.plugins.filter((plugin) => !plugin.spec.appendTransaction),
  });
  const pastTransitions: HistoryTransition[] = [];
  const futureTransitions: HistoryTransition[] = [];

  let cursor = cleanState;
  const maxUndo = undoDepth(cursor);
  for (let step = 0; step < maxUndo && undoDepth(cursor) > 0; step += 1) {
    const before = snapshotOf(cursor);
    let next: EditorState | null = null;
    let forwardSteps: ReadonlyArray<Record<string, unknown>> = [];
    const applied = undo(cursor, (tr) => {
      forwardSteps = tr.steps
        .map(
          (undoStep, index) => undoStep.invert(tr.docs[index]!).toJSON() as Record<string, unknown>,
        )
        .reverse();
      next = cursor.apply(tr);
    });
    if (!applied || !next) break;
    cursor = next;
    pastTransitions.push({ target: before, steps: forwardSteps });
  }
  const first = snapshotOf(cursor);

  cursor = cleanState;
  const maxRedo = redoDepth(cursor);
  for (let step = 0; step < maxRedo && redoDepth(cursor) > 0; step += 1) {
    let next: EditorState | null = null;
    let forwardSteps: ReadonlyArray<Record<string, unknown>> = [];
    const applied = redo(cursor, (tr) => {
      forwardSteps = tr.steps.map((redoStep) => redoStep.toJSON() as Record<string, unknown>);
      next = cursor.apply(tr);
    });
    if (!applied || !next) break;
    cursor = next;
    futureTransitions.push({ target: snapshotOf(cursor), steps: forwardSteps });
  }

  const transitions = [...pastTransitions.reverse(), ...futureTransitions];
  if (transitions.length === 0) return null;

  try {
    let replayed = EditorState.create({
      doc: targetSchema.nodeFromJSON(first.doc),
      plugins: [history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
    });
    replayed = applySnapshotSelection(replayed, first);

    let replayedFutureSteps = 0;
    const futureStartIndex = pastTransitions.length;
    for (let index = 0; index < transitions.length; index += 1) {
      const transition = transitions[index]!;
      const nextDoc = targetSchema.nodeFromJSON(transition.target.doc);
      if (!replayed.doc.eq(nextDoc)) {
        const tr = closeHistory(
          buildRehydratedTransaction(replayed, nextDoc, targetSchema, transition.steps),
        );
        replayed = replayed.apply(tr);
        if (index >= futureStartIndex) replayedFutureSteps += 1;
      }
      replayed = applySnapshotSelection(replayed, transition.target);
    }

    // Undo through the editor's own plugins, so state such as the markdown source's
    // detached mode comes back as a live undo leaves it, and normalizing keeps redo.
    replayed = replayed.reconfigure({ plugins: targetPlugins });
    for (let step = 0; step < replayedFutureSteps; step += 1) {
      let next: EditorState | null = null;
      const applied = undo(replayed, (tr) => {
        next = replayed.apply(tr);
      });
      if (!applied || !next) break;
      replayed = next;
    }
    // Keep post-remount edits from merging into the final rehydrated undo group.
    replayed = replayed.apply(closeHistory(replayed.tr));

    return replayed;
  } catch {
    return null;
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

function deleteEntry(key: string): void {
  const entry = draftHistoryByKey.get(key);
  if (!entry) return;
  entry.retained?.clear();
  draftHistoryByKey.delete(key);
}

export function saveComposerDraftEditorState(
  draftKey: string,
  state: EditorState,
  mode: ComposerEditorMode,
): void {
  if (draftKey.length === 0) return;
  if (suppressedSaves.delete(draftKey)) return;
  if (!hasComposerHistory(state)) {
    deleteEntry(draftKey);
    return;
  }
  const entry: CachedComposerDraftEntry = draftHistoryByKey.get(draftKey) ?? {
    editorState: null,
    mode: null,
    retained: null,
  };
  entry.editorState = state;
  entry.mode = mode;
  touchEntry(draftKey, entry);
  evictOverflowEntries();
}

export function restoreComposerDraftEditorState(input: {
  draftKey: string;
  mode: ComposerEditorMode;
  expectedValue: string;
  serialize: (state: EditorState) => string;
  targetSchema: Schema;
  targetPlugins: readonly Plugin[];
}): EditorState | null {
  const entry = draftHistoryByKey.get(input.draftKey);
  if (!entry?.editorState) {
    // No history to undo into, so deleted chips can no longer come back.
    entry?.retained?.clear();
    return null;
  }

  const savedState = entry.editorState;
  const matchesDraft =
    entry.mode === input.mode && input.serialize(savedState) === input.expectedValue;
  if (!matchesDraft) {
    // Drop the stale state and release old chip payloads in place while keeping the active slot attached.
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }

  touchEntry(input.draftKey, entry);
  if (savedState.schema === input.targetSchema) {
    return savedState.reconfigure({ plugins: input.targetPlugins });
  }

  const rehydrated = rehydrateEditorState(savedState, input.targetSchema, input.targetPlugins);
  if (!rehydrated) {
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }
  entry.editorState = rehydrated;
  return rehydrated;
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
