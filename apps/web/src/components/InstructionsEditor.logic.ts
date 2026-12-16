import { InstructionsError, instructionsByteLength } from "@onicode/contracts";
import * as Schema from "effect/Schema";

export interface InstructionsDraftStatus {
  readonly bytes: number;
  readonly oversized: boolean;
  readonly dirty: boolean;
  /** Saving this draft deletes the scope's instructions. */
  readonly removes: boolean;
}

export function instructionsDraftStatus(
  draft: string,
  saved: string,
  warnBytes: number,
): InstructionsDraftStatus {
  const bytes = instructionsByteLength(draft);
  return {
    bytes,
    oversized: bytes > warnBytes,
    dirty: draft !== saved,
    // The server stores whitespace-only text as none.
    removes: saved !== "" && draft.trim() === "",
  };
}

export type InstructionsSaveFailure =
  | { readonly kind: "conflict" }
  | { readonly kind: "project-missing" }
  | { readonly kind: "failed"; readonly message: string | null };

const isInstructionsError = Schema.is(InstructionsError);

export function instructionsSaveFailure(failure: unknown): InstructionsSaveFailure {
  if (isInstructionsError(failure)) {
    if (failure.reason === "conflict") return { kind: "conflict" };
    if (failure.reason === "project_not_found") return { kind: "project-missing" };
  }
  return {
    kind: "failed",
    message: failure instanceof Error && failure.message !== "" ? failure.message : null,
  };
}

interface SavedInstructions {
  readonly text: string;
  readonly updatedAt: string | null;
}

/** The draft, the saved text it started from, and the newest save the read has shown. */
export interface InstructionsEditorState {
  readonly draft: string;
  readonly base: SavedInstructions;
  readonly observedUpdatedAt: string | null;
  /** The read showed a save other than `base` while the draft was edited. */
  readonly changedElsewhere: boolean;
}

export const initialInstructionsEditorState = (
  entry: SavedInstructions,
): InstructionsEditorState => ({
  draft: entry.text,
  base: { text: entry.text, updatedAt: entry.updatedAt },
  observedUpdatedAt: entry.updatedAt,
  changedElsewhere: false,
});

/**
 * A newer read replaces an untouched draft and leaves an edited one alone, marking it changed
 * elsewhere so the editor offers to load the save or keep the draft; once the edits are undone,
 * the read replaces it. Returns `state` itself when nothing changes.
 */
export function observeInstructionsEntry(
  state: InstructionsEditorState,
  entry: SavedInstructions,
): InstructionsEditorState {
  const untouched = state.draft === state.base.text;
  if (entry.updatedAt === state.observedUpdatedAt && !(untouched && state.changedElsewhere)) {
    return state;
  }
  const elsewhere = entry.updatedAt !== state.base.updatedAt;
  return untouched && elsewhere
    ? initialInstructionsEditorState(entry)
    : { ...state, observedUpdatedAt: entry.updatedAt, changedElsewhere: elsewhere };
}

/** After a save of `sent`, keeping anything typed while it was in flight. */
export function savedInstructionsEditorState(
  state: InstructionsEditorState,
  sent: string,
  saved: SavedInstructions,
): InstructionsEditorState {
  return {
    draft: state.draft === sent ? saved.text : state.draft,
    base: { text: saved.text, updatedAt: saved.updatedAt },
    observedUpdatedAt: state.observedUpdatedAt,
    changedElsewhere: false,
  };
}

/**
 * Returns lines from `peerText` not already present in `sharedText` (ignoring blank-line noise
 * and trimming trailing whitespace), and the resulting merged shared text if promoted.
 */
export function diffNewInstructionLines(
  peerText: string,
  sharedText: string,
): {
  readonly newLines: ReadonlyArray<string>;
  readonly mergedSharedText: string;
} {
  const existingLines = new Set(
    sharedText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  const newLines: Array<string> = [];
  for (const rawLine of peerText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || existingLines.has(trimmed)) continue;
    existingLines.add(trimmed);
    newLines.push(rawLine.trimEnd());
  }
  const base = sharedText.trimEnd();
  const addition = newLines.join("\n");
  const mergedSharedText =
    addition.length === 0
      ? sharedText
      : base.length === 0
        ? `${addition}\n`
        : `${base}\n\n${addition}\n`;
  return { newLines, mergedSharedText };
}
