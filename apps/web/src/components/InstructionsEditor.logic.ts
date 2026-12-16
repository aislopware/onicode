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
 * Splits markdown instructions into atomic blocks, keeping fenced code blocks intact so closing
 * fences, horizontal rules, or repeated delimiters are never stripped during deduplication.
 */
function splitInstructionBlocks(text: string): ReadonlyArray<string> {
  const lines = text.split(/\r?\n/);
  const blocks: Array<string> = [];
  let current: Array<string> = [];
  let openFence: { readonly char: "`" | "~"; readonly length: number } | null = null;

  const flush = () => {
    const joined = current
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
    if (joined.length > 0) {
      blocks.push(joined);
    }
    current = [];
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (openFence !== null) {
      current.push(line);
      if (
        fenceMatch !== null &&
        fenceMatch[1]![0] === openFence.char &&
        fenceMatch[1]!.length >= openFence.length &&
        line.trim().slice(fenceMatch[1]!.length).trim().length === 0
      ) {
        openFence = null;
      }
      continue;
    }
    if (fenceMatch !== null) {
      openFence = { char: fenceMatch[1]![0] as "`" | "~", length: fenceMatch[1]!.length };
      current.push(line);
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * Returns markdown blocks from `peerText` not already present in `sharedText` (preserving fenced
 * code blocks as atomic units), and the resulting merged shared text if promoted.
 */
export function diffNewInstructionLines(
  peerText: string,
  sharedText: string,
): {
  readonly newLines: ReadonlyArray<string>;
  readonly mergedSharedText: string;
} {
  const existingBlocks = new Set(splitInstructionBlocks(sharedText));
  const newBlocks: Array<string> = [];
  for (const block of splitInstructionBlocks(peerText)) {
    if (existingBlocks.has(block)) continue;
    existingBlocks.add(block);
    newBlocks.push(block);
  }
  const base = sharedText.trimEnd();
  const addition = newBlocks.join("\n\n");
  const mergedSharedText =
    addition.length === 0
      ? sharedText
      : base.length === 0
        ? `${addition}\n`
        : `${base}\n\n${addition}\n`;
  return { newLines: newBlocks, mergedSharedText };
}
