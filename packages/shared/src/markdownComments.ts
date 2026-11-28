import { HTML_COMMENT } from "./htmlSyntax.ts";

const COMMENT = new RegExp(HTML_COMMENT, "gu");

/**
 * True when a Markdown body shows nothing: only HTML comments and whitespace, none of them opening
 * a line four columns in, where it is an indented code block that shows the comment.
 */
export function rendersEmptyMarkdown(body: string): boolean {
  if (body.replace(COMMENT, "").trim().length > 0) return false;
  let lineStart = 0;
  let scanned = 0;
  let previousEnd = 0;
  for (const comment of body.matchAll(COMMENT)) {
    for (; scanned < comment.index; scanned += 1) {
      if (body[scanned] === "\n" || body[scanned] === "\r") lineStart = scanned + 1;
    }
    // Only whitespace sits between a comment and the next, so this line starts with the comment.
    if (lineStart >= previousEnd) {
      let column = 0;
      for (let index = lineStart; index < comment.index; index += 1) {
        column = body[index] === "\t" ? column + 4 - (column % 4) : column + 1;
      }
      if (column >= 4) return false;
    }
    previousEnd = comment.index + comment[0].length;
  }
  return true;
}
