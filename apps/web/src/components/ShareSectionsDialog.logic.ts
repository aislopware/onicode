import {
  parseInstructionSections as parseSharedInstructionSections,
  splitInstructionsBySelection,
  type ParsedInstructionSection,
} from "@onicode/client-runtime/instructions/share-sections";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export type { ParsedInstructionSection };
export { splitInstructionsBySelection };

/**
 * Splits a Markdown instruction document into sections by `## ` headings, auto-unticking
 * sections that mention machine-specific hostnames, IPs, `ssh`, or local filesystem paths.
 */
export function parseInstructionSections(
  markdown: string,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ParsedInstructionSection> {
  return parseSharedInstructionSections(markdown, {
    introduction: resolve(msg("Introduction")),
    untitled: resolve(msg("Untitled section")),
  });
}
