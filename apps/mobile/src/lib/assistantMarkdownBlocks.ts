import { splitCodexArtifactTemplateMarkdown } from "@onicode/shared/codexMarkdownDirectives";

import type { MessageResolver } from "../i18n/messages";
import { splitMarkdownDetails } from "./markdownDetails";
import { markdownReferenceDefinitions, markdownWithFootnotes } from "./markdownDocument";

function splitReply(markdown: string, resolve: MessageResolver) {
  return splitMarkdownDetails(markdown, resolve).map((block) =>
    block.kind === "details"
      ? block
      : { ...block, segments: splitCodexArtifactTemplateMarkdown(block.markdown) },
  );
}

/**
 * A reply cut at its folds and artifact cards, each piece its own document. Every piece gets
 * the reply's link definitions; footnotes number across the reply and list once after its end,
 * as desktop renders it as one document. A fold's body passes its reply's `definitions`.
 */
export function assistantMarkdownBlocks(
  markdown: string,
  resolve: MessageResolver,
  definitions?: ReadonlyArray<string>,
) {
  const blocks = splitReply(markdown, resolve);
  const [first] = blocks;
  // A reply rendered as one document resolves its own references; skip the extra parses.
  if (blocks.length === 1 && first?.kind === "markdown" && first.segments.length === 1) {
    return { blocks, definitions: definitions ?? [] };
  }
  if (definitions) return { blocks, definitions };
  const numbered = markdownWithFootnotes(markdown);
  return {
    blocks: numbered === markdown ? blocks : splitReply(numbered, resolve),
    definitions: markdownReferenceDefinitions(numbered),
  };
}
