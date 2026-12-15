import {
  parseInstructionSections as parseSharedInstructionSections,
  splitInstructionsBySelection,
  type ParsedInstructionSection,
} from "@onicode/client-runtime/instructions/share-sections";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

export type { ParsedInstructionSection };
export { splitInstructionsBySelection };

/**
 * Splits a Markdown instruction document into sections by `## ` headings, auto-unticking
 * sections that mention machine-specific hostnames, IPs, `ssh`, or local filesystem paths.
 */
export function parseInstructionSections(
  markdown: string,
): ReadonlyArray<ParsedInstructionSection> {
  return parseSharedInstructionSections(markdown, {
    introduction: m(msg("Introduction")),
    untitled: m(msg("Untitled section")),
  });
}
