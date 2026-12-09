export interface InstructionsEntryLike {
  readonly text: string;
  readonly updatedAt: string | null;
  readonly bytes: number;
}

export interface InstructionsPatchLine {
  readonly kind: "hunk" | "add" | "remove" | "context";
  readonly text: string;
}

/** The lines a collapsed proposal card shows before "Show the whole change". */
export const INSTRUCTIONS_PATCH_PREVIEW_LINES = 40;

/** A proposal's unified-diff hunks as lines to color, the first `limit` of them unless expanded. */
export function instructionsPatchPreview(
  patch: string,
  expanded: boolean,
  limit = INSTRUCTIONS_PATCH_PREVIEW_LINES,
): { readonly lines: readonly InstructionsPatchLine[]; readonly hiddenLines: number } {
  const all = patch === "" ? [] : patch.split("\n");
  const shown = expanded ? all : all.slice(0, limit);
  return {
    lines: shown.map((text) => ({
      kind: text.startsWith("@@")
        ? "hunk"
        : text.startsWith("+")
          ? "add"
          : text.startsWith("-")
            ? "remove"
            : "context",
      text,
    })),
    hiddenLines: all.length - shown.length,
  };
}

/** Text typed over a saved entry, and the `updatedAt` it started from for conflict checks. */
export interface InstructionsDraft {
  readonly text: string;
  readonly base: string | null;
}

/** What a save returned, and the read it replaced until that read refreshes. */
export interface InstructionsWritten<T extends InstructionsEntryLike = InstructionsEntryLike> {
  readonly entry: T;
  readonly over: T | undefined;
}

/**
 * The entry an editor shows: a save's answer while the read it was made over is still the one on
 * hand, so the editor never flashes the old text between the save and the refreshed read.
 */
export function shownInstructionsEntry<T extends InstructionsEntryLike>(
  read: T | undefined,
  written: InstructionsWritten<T> | null,
): T | undefined {
  return written !== null && read === written.over ? written.entry : read;
}

/** The draft after an edit; none once the text matches what is saved again. */
export function editInstructionsDraft(
  saved: InstructionsEntryLike,
  draft: InstructionsDraft | undefined,
  text: string,
): InstructionsDraft | undefined {
  if (text === saved.text) return undefined;
  return { text, base: draft?.base ?? saved.updatedAt };
}
