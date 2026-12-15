import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  replaceChangedRange,
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "./composerDraftHistory";
import { clearAllComposerDraftHistory } from "./composerDraftHistoryCache";

function createTestSchema(): Schema {
  return new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "inline*", toDOM: () => ["p", 0] },
      text: { group: "inline" },
      "composer-citation": {
        group: "inline",
        inline: true,
        atom: true,
        attrs: {
          citeKey: { default: "cite-1" },
          comment: { default: "" },
        },
        toDOM: (node) => [
          "span",
          {
            "data-cite-key": String(node.attrs.citeKey),
            "data-comment": String(node.attrs.comment),
          },
        ],
      },
    },
  });
}

function serializeTestDoc(state: EditorState): string {
  const parts: string[] = [];
  state.doc.descendants((node) => {
    if (node.isText) {
      parts.push(node.text ?? "");
    } else if (node.type.name === "composer-citation") {
      parts.push(`[cite:${String(node.attrs.citeKey)}:${String(node.attrs.comment)}]`);
    }
  });
  return parts.join("");
}

function findCitationPos(state: EditorState, citeKey: string): number {
  let found = -1;
  state.doc.descendants((node, pos) => {
    if (node.type.name === "composer-citation" && node.attrs.citeKey === citeKey) {
      found = pos;
      return false;
    }
    return true;
  });
  if (found < 0) throw new Error(`Citation ${citeKey} not found`);
  return found;
}

function readCitationComment(state: EditorState, citeKey: string): string {
  const pos = findCitationPos(state, citeKey);
  return String(state.doc.nodeAt(pos)?.attrs.comment ?? "");
}

function updateCitationCommentWithoutHistory(
  state: EditorState,
  citeKey: string,
  comment: string,
): EditorState {
  const pos = findCitationPos(state, citeKey);
  const node = state.doc.nodeAt(pos)!;
  return state.apply(
    state.tr
      .setNodeMarkup(pos, undefined, { ...node.attrs, comment })
      .setMeta("addToHistory", false),
  );
}

function runUndo(state: EditorState): EditorState {
  let next: EditorState | null = null;
  const applied = undo(state, (tr) => {
    next = state.apply(tr);
  });
  expect(applied).toBe(true);
  return next!;
}

function runRedo(state: EditorState): EditorState {
  let next: EditorState | null = null;
  const applied = redo(state, (tr) => {
    next = state.apply(tr);
  });
  expect(applied).toBe(true);
  return next!;
}

afterEach(() => {
  clearAllComposerDraftHistory();
});

describe("composerDraftHistory schema remount rehydration", () => {
  it("preserves a citation comment edited with addToHistory:false when undoing a text edit after remount", () => {
    const schemaA = createTestSchema();
    const initialDoc = schemaA.node("doc", null, [
      schemaA.node("paragraph", null, [
        schemaA.node("composer-citation", { citeKey: "c1", comment: "initial" }),
        schemaA.text(" hello"),
      ]),
    ]);
    let state = EditorState.create({
      doc: initialDoc,
      plugins: [history({ newGroupDelay: 500 })],
    });

    // User types " world" after the citation chip.
    const endPos = state.doc.content.size - 1;
    state = state.apply(closeHistory(state.tr.insertText(" world", endPos)));
    expect(serializeTestDoc(state)).toBe("[cite:c1:initial] hello world");

    // Save draft and remount onto a fresh schema instance.
    saveComposerDraftEditorState("draft-1", state, "rich");
    const schemaB = createTestSchema();
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-1",
      mode: "rich",
      expectedValue: serializeTestDoc(state),
      serialize: serializeTestDoc,
      targetSchema: schemaB,
      targetPlugins: [history({ newGroupDelay: 500 })],
    });
    expect(restored).not.toBeNull();

    // After remount, user edits the citation comment (addToHistory: false), then undoes " world".
    let current = updateCitationCommentWithoutHistory(restored!, "c1", "updated comment");
    expect(readCitationComment(current, "c1")).toBe("updated comment");

    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("[cite:c1:updated comment] hello");
    expect(readCitationComment(current, "c1")).toBe("updated comment");

    // Redo restores " world" while still preserving the newer citation comment.
    current = runRedo(current);
    expect(serializeTestDoc(current)).toBe("[cite:c1:updated comment] hello world");
  });

  it("preserves a citation comment when undoing edits before or wrapped around the chip after remount", () => {
    const schemaA = createTestSchema();
    const initialDoc = schemaA.node("doc", null, [
      schemaA.node("paragraph", null, [
        schemaA.node("composer-citation", { citeKey: "c1", comment: "v1" }),
      ]),
    ]);
    let state = EditorState.create({
      doc: initialDoc,
      plugins: [history({ newGroupDelay: 500 })],
    });

    // Undo group 1: insert text before the chip.
    state = state.apply(closeHistory(state.tr.insertText("prefix ", 1)));
    // Undo group 2: non-contiguous edit wrapping the chip in one transaction.
    const chipPos = findCitationPos(state, "c1");
    state = state.apply(
      closeHistory(state.tr.insertText("[", chipPos).insertText("]", chipPos + 2)),
    );
    expect(serializeTestDoc(state)).toBe("prefix [[cite:c1:v1]]");

    saveComposerDraftEditorState("draft-2", state, "rich");
    const schemaB = createTestSchema();
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-2",
      mode: "rich",
      expectedValue: serializeTestDoc(state),
      serialize: serializeTestDoc,
      targetSchema: schemaB,
      targetPlugins: [history({ newGroupDelay: 500 })],
    });
    expect(restored).not.toBeNull();
    expect(undoDepth(restored!)).toBe(2);

    let current = updateCitationCommentWithoutHistory(restored!, "c1", "v2");

    // Undo group 2 removes the surrounding brackets without touching the citation comment.
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("prefix [cite:c1:v2]");

    // Undo group 1 removes the prefix without touching the citation comment.
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("[cite:c1:v2]");
  });

  it("preserves undo-group boundaries and redo steps across remount", () => {
    const schemaA = createTestSchema();
    const initialDoc = schemaA.node("doc", null, [
      schemaA.node("paragraph", null, [schemaA.text("a")]),
    ]);
    let state = EditorState.create({
      doc: initialDoc,
      plugins: [history({ newGroupDelay: 500 })],
    });

    // Three distinct undo groups including repeated-character edits ("a" -> "aa" -> "aa b" -> "aa b c").
    state = state.apply(closeHistory(state.tr.insertText("a", 2)));
    state = state.apply(closeHistory(state.tr.insertText(" b", 3)));
    state = state.apply(closeHistory(state.tr.insertText(" c", 5)));
    state = runUndo(state);
    expect(serializeTestDoc(state)).toBe("aa b");
    expect(undoDepth(state)).toBe(2);
    expect(redoDepth(state)).toBe(1);

    saveComposerDraftEditorState("draft-3", state, "rich");
    const schemaB = createTestSchema();
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-3",
      mode: "rich",
      expectedValue: serializeTestDoc(state),
      serialize: serializeTestDoc,
      targetSchema: schemaB,
      targetPlugins: [history({ newGroupDelay: 500 })],
    });
    expect(restored).not.toBeNull();
    expect(undoDepth(restored!)).toBe(2);
    expect(redoDepth(restored!)).toBe(1);

    // Redo restores group 3.
    let current = runRedo(restored!);
    expect(serializeTestDoc(current)).toBe("aa b c");

    // Typing immediately after remount (within newGroupDelay) stays its own undo group.
    const cursorAtEnd = TextSelection.create(current.doc, current.doc.content.size - 1);
    current = current.apply(current.tr.setSelection(cursorAtEnd).insertText("!"));
    expect(serializeTestDoc(current)).toBe("aa b c!");
    expect(undoDepth(current)).toBe(4);

    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("aa b c");
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("aa b");
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("aa");
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("a");
  });

  it("starts a fresh undo group when typing immediately after remount without redo", () => {
    const schemaA = createTestSchema();
    let state = EditorState.create({
      doc: schemaA.node("doc", null, [schemaA.node("paragraph", null, [schemaA.text("hi")])]),
      plugins: [history({ newGroupDelay: 500 })],
    });
    state = state.apply(closeHistory(state.tr.insertText(" there", 3)));

    saveComposerDraftEditorState("draft-4", state, "rich");
    const schemaB = createTestSchema();
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-4",
      mode: "rich",
      expectedValue: serializeTestDoc(state),
      serialize: serializeTestDoc,
      targetSchema: schemaB,
      targetPlugins: [history({ newGroupDelay: 500 })],
    });
    expect(restored).not.toBeNull();
    expect(undoDepth(restored!)).toBe(1);

    // Immediate edit within newGroupDelay does not collapse into the rehydrated group.
    let current = restored!.apply(restored!.tr.insertText("!", restored!.doc.content.size - 1));
    expect(undoDepth(current)).toBe(2);
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("hi there");
    current = runUndo(current);
    expect(serializeTestDoc(current)).toBe("hi");
  });

  it("replaceChangedRange narrows repeated-character edits without touching unrelated citation nodes", () => {
    const schema = createTestSchema();
    const docBefore = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.node("composer-citation", { citeKey: "c1", comment: "v1" }),
        schema.text("aa"),
      ]),
    ]);
    const docInserted = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.node("composer-citation", { citeKey: "c1", comment: "v1" }),
        schema.text("aaa"),
      ]),
    ]);
    const docDeleted = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.node("composer-citation", { citeKey: "c1", comment: "v1" }),
        schema.text("a"),
      ]),
    ]);

    let state = EditorState.create({
      doc: docBefore,
      plugins: [history({ newGroupDelay: 500 })],
    });
    state = state.apply(closeHistory(replaceChangedRange(state, docInserted)));
    state = state.apply(closeHistory(replaceChangedRange(state, docDeleted)));
    expect(serializeTestDoc(state)).toBe("[cite:c1:v1]a");

    state = updateCitationCommentWithoutHistory(state, "c1", "v2");
    state = runUndo(state);
    expect(serializeTestDoc(state)).toBe("[cite:c1:v2]aaa");
    state = runUndo(state);
    expect(serializeTestDoc(state)).toBe("[cite:c1:v2]aa");
  });
});
