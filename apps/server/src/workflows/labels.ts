import { splitsSurrogatePair } from "@onicode/shared/assistantCitations";
import { graphemeFloor } from "@onicode/shared/String";

import type { WorkflowDefinition } from "./workflow.ts";

// Kept apart from workflow.ts so the runtime can name runs without loading `effect/workflow`.

// Cut between grapheme clusters so a flag, joined emoji, or combining mark is never split.
export const cutGraphemes = (text: string, maxLength: number): string => {
  if (maxLength <= 0 || !text) return "";
  if (text.length <= maxLength) return text;
  const end = graphemeFloor(text, maxLength);
  if (end > 0) return text.slice(0, end);
  return text.slice(0, splitsSurrogatePair(text, maxLength) ? maxLength - 1 : maxLength);
};

const DETAIL_KEPT = 2_000;
export const detailCut = (text: string) => cutGraphemes(text, DETAIL_KEPT);

/** An error as one line for a person, with what caused it when the error only wraps something. */
export const text = (error: unknown): string => {
  if (typeof error === "string") return detailCut(error);
  if (typeof error !== "object" || error === null) return String(error);
  // Also an error that came back from the journal, which is its fields and no longer an Error.
  const fields = error as {
    readonly message?: unknown;
    readonly reason?: unknown;
    cause?: unknown;
  };
  const message =
    typeof fields.message === "string" && fields.message !== ""
      ? fields.message
      : typeof fields.reason === "string"
        ? fields.reason
        : "Unknown error";
  return detailCut(fields.cause === undefined ? message : `${message}: ${text(fields.cause)}`);
};

export const engineTag = (definition: Pick<WorkflowDefinition, "name" | "version">) =>
  `${definition.name}@${definition.version}`;
