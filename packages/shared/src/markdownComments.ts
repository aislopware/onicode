import { HTML_COMMENT } from "./htmlSyntax.ts";

const COMMENT = new RegExp(HTML_COMMENT, "gu");

/** True when a Markdown body shows nothing: only HTML comments and whitespace. */
export const rendersEmptyMarkdown = (body: string): boolean =>
  body.replace(COMMENT, "").trim().length === 0;
