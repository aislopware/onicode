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
}

export const initialInstructionsEditorState = (
  entry: SavedInstructions,
): InstructionsEditorState => ({
  draft: entry.text,
  base: { text: entry.text, updatedAt: entry.updatedAt },
  observedUpdatedAt: entry.updatedAt,
});

/**
 * A newer read replaces an untouched draft and leaves an edited one alone, whose save then
 * fails as a conflict. Returns `state` itself when nothing changes.
 */
export function observeInstructionsEntry(
  state: InstructionsEditorState,
  entry: SavedInstructions,
): InstructionsEditorState {
  if (entry.updatedAt === state.observedUpdatedAt) return state;
  const untouched = state.draft === state.base.text;
  return untouched && entry.updatedAt !== state.base.updatedAt
    ? initialInstructionsEditorState(entry)
    : { ...state, observedUpdatedAt: entry.updatedAt };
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
  };
}
