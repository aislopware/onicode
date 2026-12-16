import type {
  Definition,
  FootnoteDefinition,
  FootnoteReference,
  Image,
  ImageReference,
  Paragraph,
  Root,
  RootContent,
} from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import { remarkKeepWindowsProsePaths } from "@onicode/shared/markdownWindowsPaths";
import {
  isBareLink,
  remarkEndAutolinksAtScriptPunctuation,
} from "@onicode/shared/markdownScriptPunctuationAutolinks";
import {
  absoluteFilePathMatches,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  parseMarkdownFileLink,
} from "@onicode/shared/markdownLinks";
import { HTML_COMMENT } from "@onicode/shared/htmlSyntax";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "@onicode/shared/path";
import {
  buildMarkdownFootnotesSection,
  prepareMarkdownChunk,
  type SplitMarkdown,
} from "@onicode/shared/markdownChunks";

// CJK emphasis flanking matches desktop and the native renderer's `md4cFlags.cjkFriendly`.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough)
  .use(remarkKeepWindowsProsePaths);
export type MarkdownNode = Root | RootContent;

// A message usually reaches native unchanged by the HTML pass, so the file link pass after it
// would parse the same text again (~20 ms for a long reply on Android). These passes only read
// the tree; parseMarkdownDocument hands its tree out, so it parses its own.
let lastParse: { readonly markdown: string; readonly root: Root } | null = null;
function parse(markdown: string): Root {
  if (lastParse?.markdown !== markdown) lastParse = { markdown, root: parser.parse(markdown) };
  return lastParse.root;
}

interface MarkdownEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/** remark-parse omits one initial BOM from its source offsets, so they index the text after it. */
export function splitLeadingBom(markdown: string): readonly [bom: string, source: string] {
  return markdown.startsWith("\uFEFF") ? ["\uFEFF", markdown.slice(1)] : ["", markdown];
}

function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const [bom, source] = splitLeadingBom(markdown);
  const parts: string[] = [bom];
  let offset = 0;
  // AST traversal emits disjoint edits in source order.
  for (const edit of edits) {
    parts.push(source.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(source.slice(offset));
  return parts.join("");
}

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return entity;
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      if (decimal) {
        return decodeCodePoint(Number.parseInt(decimal, 10), entity);
      }
      if (hexadecimal) {
        return decodeCodePoint(Number.parseInt(hexadecimal, 16), entity);
      }
      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&apos;":
          return "'";
        case "&gt;":
          return ">";
        case "&lt;":
          return "<";
        case "&nbsp;":
          return "\u00a0";
        case "&quot;":
          return '"';
        default:
          return entity;
      }
    },
  );
}

// A quote opens a value only right after `=`, and the lookahead and backreference keep that
// value atomic.
const HTML_TAG = new RegExp(
  String.raw`${HTML_COMMENT}|<\/?[a-z](?:[^>=]|=(?=(\s*(?!\s)(?:"[^"]*"|'[^']*'|(?!["'])[^\s>]*)))\1)*>`,
  "gi",
);

function attribute(tag: string, name: string): string | null {
  const attributes = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(attributes)) {
    if (match[1]?.toLowerCase() === name) {
      return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return null;
}

function markdownDestination(url: string): string {
  const normalized = url.replace(/[\r\n]/g, "");
  const escaped = normalized.replace(/&/g, isWindowsAbsolutePath(normalized) ? "&amp;" : "\\&");
  return `<${escaped.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}>`;
}

// Tags that end an open `<p>`, whose line endings are spaces.
const PARAGRAPH_END =
  /^<\/?(?:p|div|details|summary|table|thead|tbody|tr|td|th|ul|ol|li|dl|dt|dd|h[1-6]|hr|pre|blockquote|section|article|address|aside|dialog|fieldset|figcaption|figure|footer|form|header|hgroup|main|menu|nav|search)(?=[\s/>]|$)/i;
const PARAGRAPH_START = /^<p(?=[\s/>]|$)/i;

const ANCHOR_TAG = /^<\/?a[\s/>]/i;

/** Replacements for the anchor tags still ahead, how many emitted links are open, and whether the label's output ends a line. */
type AnchorState = { readonly pending: string[]; open: number; lineEnd?: boolean };

// Code spans keep their text; an odd trailing backslash would escape the closing "]".
function escapeLinkLabel(text: string): string {
  return text
    .replace(/(`+)[\s\S]*?\1|\\*[[\]]/g, (match) =>
      match.startsWith("`") || match.length % 2 === 0
        ? match
        : `${match.slice(0, -1)}\\${match.slice(-1)}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 ? `${slashes}\\` : slashes));
}

// A blank line inside a link label would end the paragraph before its "]", so after a line end
// the label drops the whitespace and writes a `<br>` as a `\` break, which is not blank.
function labelOutput(output: string, anchors: AnchorState): string {
  const label = anchors.lineEnd ? output.replace(/^[ \t\r\n]+$|^(?:[ \t]*[\r\n])+/, "") : output;
  if (label) anchors.lineEnd = /[\r\n][ \t]*$/.test(label);
  return label;
}

// An unescaped "!" before the inserted "[" would turn the link into an image.
function bangBefore(text: string, index: number): boolean {
  if (text[index - 1] !== "!") return false;
  let backslashes = 0;
  while (text[index - 2 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 0;
}

/**
 * Pairs `<a>` tags in order. Only a closed anchor with an http(s) or mailto href becomes a
 * Markdown link; any other anchor keeps its text unlinked.
 */
function anchorMarkdown(tags: readonly string[]): AnchorState {
  const replacements = tags.map(() => "");
  const open: Array<{ index: number; href: string | undefined }> = [];
  tags.forEach((tag, index) => {
    if (tag[1] !== "/") {
      const href = attribute(tag, "href")?.trim();
      open.push({ index, href: href && /^(?:https?|mailto):/i.test(href) ? href : undefined });
      return;
    }
    const opening = open.pop();
    if (!opening?.href) return;
    replacements[opening.index] = "[";
    replacements[index] = `](${markdownDestination(opening.href)})`;
  });
  return { pending: replacements, open: 0 };
}

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function isLineStart(content: string, index: number): boolean {
  let pos = index;
  while (pos > 0 && content[pos - 1] === " " && index - pos < 3) pos -= 1;
  return pos === 0 || content[pos - 1] === "\n" || content[pos - 1] === "\r";
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray): boolean {
  if (opening[0].length < 3 || !isLineStart(content, opening.index)) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const codeRanges: Array<{ start: number; end: number }> = [];
  const tags = [...content.matchAll(HTML_TAG)];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  let tagIndex = 0;
  let lastCodeEnd = 0;
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    while (
      tags[tagIndex] &&
      (tags[tagIndex]!.index + tags[tagIndex]![0].length <= opening.index ||
        tags[tagIndex]!.index < lastCodeEnd)
    ) {
      tagIndex += 1;
    }
    if (tags[tagIndex] && opening.index >= tags[tagIndex]!.index) continue;
    const fenced = isFenceOpening(content, opening);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    let closingIndex = -1;
    for (let candidate = index + 1; candidate < delimiters.length; candidate += 1) {
      const closing = delimiters[candidate]!;
      if (!fenced && isFenceOpening(content, closing)) break;
      if (!fenced && closing[0] === opener) {
        closingIndex = candidate;
        break;
      }
      if (!fenced || closing[0][0] !== opener[0] || closing[0].length < opener.length) continue;
      REST_OF_LINE_BLANK.lastIndex = closing.index + closing[0].length;
      if (isLineStart(content, closing.index) && REST_OF_LINE_BLANK.test(content)) {
        closingIndex = candidate;
        break;
      }
    }
    if (closingIndex === -1) {
      if (!fenced) continue;
      // An unclosed fence runs to the end of the content, so no later opener matters.
      codeRanges.push({ start: opening.index, end: content.length });
      break;
    }
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    codeRanges.push({ start: openerStart, end: lastCodeEnd });
    index = closingIndex;
  }
  return tags.filter(
    (tag) => !codeRanges.some((range) => tag.index >= range.start && tag.index < range.end),
  );
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: { readonly anchors?: AnchorState; readonly inTableCell?: boolean } = {},
): string {
  const tags = markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  let result = "";
  let end = 0;
  let inParagraph = false;
  const textTo = (to?: number) => {
    const text = content.slice(end, to);
    return inParagraph ? text.replace(/[ \t]*\r?\n[ \t]*/g, " ") : text;
  };
  for (const match of tags) {
    const text = textTo(match.index);
    if (PARAGRAPH_END.test(match[0])) inParagraph = PARAGRAPH_START.test(match[0]);
    result += anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text;
    const replacement = htmlTagMarkdown(match[0], anchors, options);
    if (replacement === "[" && bangBefore(result, result.length))
      result = `${result.slice(0, -1)}\\!`;
    result +=
      anchors.open > 0
        ? labelOutput(
            // A block tag's lone space is dropped here, but a `<br>` needs both spaces of "  \n".
            /[\s[]/.test(result.at(-1) ?? "") ? replacement.replace(/^ (?! )/, "") : replacement,
            anchors,
          )
        : replacement;
    end = match.index + match[0].length;
  }
  const text = textTo();
  return result + (anchors.open > 0 ? labelOutput(escapeLinkLabel(text), anchors) : text);
}

function htmlTagMarkdown(
  tag: string,
  anchors: AnchorState,
  options: { readonly inTableCell?: boolean },
): string {
  if (tag.startsWith("<!--")) return "";
  if (ANCHOR_TAG.test(tag)) {
    const replacement = anchors.pending.shift() ?? "";
    if (replacement === "[") anchors.open += 1;
    else if (replacement) anchors.open -= 1;
    return replacement;
  }
  if (/^<img(?=[\s/>]|$)/i.test(tag)) {
    const src = attribute(tag, "src");
    if (!src) return "";
    const alt = (attribute(tag, "alt") ?? "").replace(/[\\[\]&]/g, "\\$&");
    return `![${alt}](${markdownDestination(src)})`;
  }
  // A raw newline would end the table row; both parsers decode this reference to one inside the cell.
  const cellBreak = "&#10;";
  // A blank line inside an open link label would end the paragraph before its "]".
  const blockBreak = anchors.open > 0 ? " " : options.inTableCell ? cellBreak : "\n\n";
  if (/^<summary(?=[\s/>]|$)/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  // An HTML parser reads `</br>` as `<br>`.
  if (/^<\/?br(?=[\s/>]|$)/i.test(tag))
    return options.inTableCell ? cellBreak : anchors.open > 0 && anchors.lineEnd ? "\\\n" : "  \n";
  if (/^<\/?(?:p|div|details)(?=[\s/>]|$)/i.test(tag)) return blockBreak;
  return "";
}

export function markdownWithHtml(markdown: string): string {
  if (!/<(?:!--|\/?[a-z])/i.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, inTableCell: boolean, inLink: boolean) => {
    if (!("children" in node)) return;
    inTableCell ||= node.type === "tableCell";
    const children: readonly MarkdownNode[] = node.children;
    // Inline HTML arrives one tag per node, so anchors pair across phrasing siblings.
    const anchors =
      node.type === "root" || node.type === "blockquote" || node.type === "listItem"
        ? undefined
        : anchorMarkdown(
            children.flatMap((child) =>
              child.type === "html"
                ? markdownHtmlTags(child.value)
                    .map((tag) => tag[0])
                    .filter((tag) => ANCHOR_TAG.test(tag))
                : [],
            ),
          );
    for (const child of children) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      if (child.type === "text") {
        if (linkLabel && start !== undefined && end !== undefined) {
          const escaped = escapeLinkLabel(source.slice(start, end));
          const content = anchors?.open ? labelOutput(escaped, anchors) : escaped;
          if (content !== source.slice(start, end)) edits.push({ start, end, content });
        }
        continue;
      }
      if (child.type !== "html") {
        if (anchors) anchors.lineEnd = child.type === "break";
        visit(child, inTableCell, linkLabel);
        continue;
      }
      const content = markdownHtmlContent(child.value, { anchors, inTableCell });
      if (start === undefined || end === undefined) continue;
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(source, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end, content });
    }
  };
  visit(parse(markdown), false, false);
  return applyMarkdownEdits(markdown, edits);
}

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  // Flattened as the renderer does it: a raw HTML block hides the definitions inside it.
  const flattened = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(flattened);
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "definition") {
      // A wrapped definition drops its indent and the enclosing quotes' markers, not a literal ">".
      const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "g");
      definitions.push(
        source.slice(node.position?.start.offset, node.position?.end.offset).replace(wrap, " "),
      );
    }
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(parse(flattened), 0);
  return definitions;
}

/**
 * A reply split into folds and cards renders each fragment as its own document, so each one
 * carries the reply's definitions. The first definition of a label wins, so the fragment's own
 * lead: the renderer then prefers them by its own label matching, with none reimplemented here.
 */
export function withReferenceDefinitions(
  fragment: string,
  replyDefinitions: ReadonlyArray<string>,
): string {
  if (replyDefinitions.length === 0 || !fragment.includes("[")) return fragment;
  const definitions = new Set([...markdownReferenceDefinitions(fragment), ...replyDefinitions]);
  return `${[...definitions].join("\n")}\n\n${fragment}`;
}

// Start only at the beginning of a backtick run to avoid retrying every suffix.
const INLINE_CODE_SPAN = /(?<!`)`+([^`]+)(?=`)/g;
const INLINE_CODE_LINE_ENDING = /\r\n|[\r\n]/g;
const INLINE_CODE_SOURCE_CONTINUATION = /(?:\r\n|[\r\n])(?:[ \t]*>[ \t]?)*/g;

export function markdownWithInlineFileLinks(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdown, fileLink, false);
}

function transformNativeMarkdown(
  markdown: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
): string {
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  let linkFiles = false;
  if (fileLink) {
    for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
      if (
        isInlineCodeFileLink(code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim(), fileLink)
      ) {
        linkFiles = true;
        break;
      }
    }
  }
  // The host's drive path capability is in which inline code pattern the caller chose.
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  const linkProseFiles =
    fileLink !== undefined && absoluteFilePathMatches(markdown, drivePaths).length > 0;
  if (!linkFiles && !linkProseFiles && !breakTables) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode) => {
    if (linkFiles && node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const code = node.value.replace(INLINE_CODE_LINE_ENDING, " ");
      const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
      if (
        start !== undefined &&
        end !== undefined &&
        fileLink !== undefined &&
        isInlineCodeFileLink(code, fileLink) &&
        parseMarkdownFileLink(code) !== null &&
        !/[<>]/.test(code)
      ) {
        const edit = {
          start,
          end,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
        if (code.includes("|")) rewritesPipe = true;
      }
    } else if (
      linkProseFiles &&
      node.type === "text" &&
      node.position?.start.offset !== undefined
    ) {
      const start = node.position.start.offset;
      const raw = source.slice(start, node.position.end.offset);
      for (const { index, path } of absoluteFilePathMatches(raw, drivePaths)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding. A drive
        // path's `\` is a separator, never an escape.
        if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
        const escaped = path.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node)
      node.children.forEach((child, index) => {
        const previous = node.children[index - 1];
        const start = child.position?.start;
        if (
          breakTables &&
          child.type === "table" &&
          previous?.type === "paragraph" &&
          start?.offset !== undefined &&
          previous.position?.end.line === start.line - 1
        ) {
          let lineStart = start.offset;
          while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
          // Replace only the container prefix, leaving cell edits disjoint from the table break.
          const [, header = "", , ending = "\n", markers = ""] =
            /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(source.slice(lineStart)) ?? [];
          edits.push({
            start: lineStart,
            end: lineStart + header.length,
            content: `${markers.trimEnd()}${ending}${markers}`,
          });
        }
        visit(child);
      });
  };
  visit(parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  return applyMarkdownEdits(markdown, edits);
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/** md4c starts tables only at paragraph starts; insert breaks to match GFM. */
export function markdownWithTableBreaks(markdown: string): string {
  return transformNativeMarkdown(markdown, undefined, true);
}

// `>` covers a destination continued on a blockquote line.
const WINDOWS_DESTINATION = /\](?:\(|:)[\s>]*<?(?:[A-Za-z]:[\\/]|\\\\)/;

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

/**
 * Markdown reads `C:\work\.onicode` as `C:\work.onicode`. Web keeps authored Windows destinations
 * literally (see `remarkKeepWindowsPaths` in shared), so escape their backslashes to give
 * both parsers here the same path.
 * Expects authored Markdown: already escaped output would be escaped twice.
 */
function markdownWithWindowsPathDestinations(markdown: string): string {
  // Skips the extra parse for the common message that has no Windows destination.
  if (!WINDOWS_DESTINATION.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  function record(
    this: { resume(): string; sliceSerialize(token: DestinationToken): string },
    token: DestinationToken,
  ) {
    this.resume();
    const authored = this.sliceSerialize(token);
    if (!isWindowsAbsolutePath(authored) || !authored.includes("\\") || /[<>]/.test(authored))
      return;
    const start = token.start.offset;
    const end = token.end.offset;
    const escaped = authored.replaceAll("\\", "\\\\");
    // A bare destination ends at an unescaped `)`, so wrap it to keep `\)` inside.
    const angled = source[start - 1] === "<";
    edits.push({ start, end, content: angled ? escaped : `<${escaped}>` });
  }
  unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(function (this: Processor) {
      (this.data().fromMarkdownExtensions ??= []).push({
        exit: { resourceDestinationString: record, definitionDestinationString: record },
      });
    })
    .parse(markdown);
  return applyMarkdownEdits(markdown, edits);
}

// Only a bare image paragraph gets a native image slot; a linked one would draw full width.
const isImage = (node: MarkdownNode) => node.type === "image" || node.type === "imageReference";
const isSpace = (node: MarkdownNode) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

/**
 * Native Markdown sizes an image as a block only when it starts its paragraph. These are the
 * images web puts on their own line: one alone on its source line, and the images that end a
 * paragraph after its text, like a screenshot after its caption. A row of those can't sit side
 * by side natively, so each gets its own paragraph.
 */
function markdownWithImageParagraphs(markdown: string): string {
  if (!markdown.includes("![")) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits = new Map<number, MarkdownEdit>();
  const split = (start: number, gap: string) => {
    const ending = /\r\n?|\n/.exec(gap)?.[0] ?? "\n";
    edits.set(start, { start, end: start + gap.length, content: ending.repeat(2) });
  };
  for (const block of parse(markdown).children) {
    const blockStart = block.position?.start.offset;
    const blockEnd = block.position?.end.offset;
    if (block.type !== "paragraph" || blockStart === undefined || blockEnd === undefined) continue;
    let trailingStart: number | undefined;
    for (let index = block.children.length - 1; index >= 0; index--) {
      const child = block.children[index]!;
      if (isImage(child)) trailingStart = index;
      else if (!isSpace(child)) break;
    }
    block.children.forEach((child, index) => {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (!isImage(child) || start === undefined || end === undefined) return;
      const before = source.slice(blockStart, start);
      const after = source.slice(end, blockEnd);
      const ownsLine = /(?:^|\r|\n)[ \t]*$/.test(before) && /^[ \t]*\\?(?:\r\n?|\n|$)/.test(after);
      if (before.trim() && (ownsLine || (trailingStart !== undefined && index >= trailingStart))) {
        const gap = /[ \t]*(?:\\?(?:\r\n?|\n)[ \t]*)?$/.exec(before)![0];
        split(start - gap.length, gap);
      }
      if (ownsLine && after.trim()) split(end, /^[ \t]*\\?(?:\r\n?|\n)[ \t]*/.exec(after)![0]);
    });
  }
  return applyMarkdownEdits(
    markdown,
    [...edits.values()].sort((a, b) => a.start - b.start),
  );
}

// HTML wrappers can expose Markdown that wasn't in the first AST, so normalize them first.
function normalizedMarkdown(markdown: string): string {
  return markdownWithWindowsPathDestinations(markdownWithHtml(markdown));
}

const SUPERSCRIPT_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/** Columns of leading whitespace, with tabs to the next multiple of four. */
function stripColumns(line: string, columns: number): string {
  let column = 0;
  let index = 0;
  while (index < line.length && column < columns) {
    if (line[index] === " ") column += 1;
    else if (line[index] === "\t") column += 4 - (column % 4);
    else break;
    index += 1;
  }
  return line.slice(index);
}

const columnWidth = (text: string) =>
  [...text].reduce((column, char) => column + (char === "\t" ? 4 - (column % 4) : 1), 0);

// md4c would put text appended after an unclosed top-level fence inside the code block.
function closingFence(source: string, last: MarkdownNode | undefined): string {
  if (last?.type !== "code" || last.position?.start.offset === undefined) return "";
  const code = source.slice(last.position.start.offset, last.position.end.offset);
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(code)?.[1];
  if (!fence) return "";
  const lines = code.split(/\r\n|\r|\n/);
  const closer = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}[ \\t]*$`);
  return lines.length > 1 && closer.test(lines.at(-1)!) ? "" : `\n${fence}`;
}

/**
 * md4c has no footnotes. References become superscript numbers, and the definitions they use
 * move to one list at the end, numbered and ordered as GitHub and desktop do. `section: false`
 * drops the definitions for a piece whose list renders elsewhere; references before
 * `hiddenRefsBefore` only seed the numbering.
 */
export function markdownWithFootnotes(
  markdown: string,
  options: { readonly section?: boolean; readonly hiddenRefsBefore?: number } = {},
): string {
  if (!markdown.includes("[^")) return markdown;
  const [bom, source] = splitLeadingBom(markdown);
  const root = parser.parse(markdown);
  const definitions = new Map<string, { node: FootnoteDefinition; quotes: number }>();
  const definitionNodes: FootnoteDefinition[] = [];
  const references: FootnoteReference[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "footnoteDefinition") {
      definitionNodes.push(node);
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, { node, quotes });
    } else if (node.type === "footnoteReference") references.push(node);
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(root, 0);
  if (definitionNodes.length === 0) return markdown;
  const start = (node: MarkdownNode) => node.position?.start.offset ?? 0;
  const end = (node: MarkdownNode) => node.position?.end.offset ?? 0;
  const lineStart = (node: MarkdownNode) =>
    Math.max(source.lastIndexOf("\n", start(node) - 1), source.lastIndexOf("\r", start(node) - 1)) +
    1;
  const inside = (node: MarkdownNode, outer: MarkdownNode) =>
    start(node) >= start(outer) && end(node) <= end(outer);
  // A definition renders its own references, and drops the definitions nested in it, as desktop does.
  const owner = (node: MarkdownNode) => {
    let found: FootnoteDefinition | null = null;
    for (const definition of definitionNodes) {
      if (definition === node || !inside(node, definition)) continue;
      if (found === null || inside(definition, found)) found = definition;
    }
    return found;
  };
  // A definition alone on its lines goes with them and the blank lines after it.
  const removal = (definition: FootnoteDefinition): MarkdownEdit => {
    const from = lineStart(definition);
    if (source.slice(from, start(definition)).trim()) {
      return { start: start(definition), end: end(definition), content: "" };
    }
    const to =
      end(definition) + /^(?:[ \t]*(?:\r\n|\r|\n))*/.exec(source.slice(end(definition)))![0].length;
    // Without a blank line before, the text above would run into the text below.
    const before = source.slice(0, from);
    const content = before && !/(?:^|\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)$/.test(before) ? "\n" : "";
    return { start: from, end: to, content };
  };
  const numbers = new Map<string, number>();
  const superscript = (reference: FootnoteReference) => {
    if (!numbers.has(reference.identifier)) numbers.set(reference.identifier, numbers.size + 1);
    return String(numbers.get(reference.identifier)).replace(
      /\d/g,
      (digit) => SUPERSCRIPT_DIGITS[Number(digit)]!,
    );
  };
  const hidden = (options.hiddenRefsBefore ?? 0) - bom.length;
  const edits: MarkdownEdit[] = [];
  for (const reference of references) {
    if (owner(reference) !== null) continue;
    const content = superscript(reference);
    edits.push({
      start: start(reference),
      end: end(reference),
      content: start(reference) < hidden ? "" : content,
    });
  }
  for (const definition of definitionNodes) {
    if (owner(definition) === null) edits.push(removal(definition));
  }
  edits.sort((a, b) => a.start - b.start);
  const body = applyMarkdownEdits(markdown, edits);
  if (options.section === false || numbers.size === 0) return body;
  // A note's own references number after the body's, as its definition is listed.
  const order = [...numbers.keys()];
  for (let index = 0; index < order.length; index += 1) {
    const definition = definitions.get(order[index]!)!.node;
    for (const reference of references) {
      if (owner(reference) !== definition || numbers.has(reference.identifier)) continue;
      superscript(reference);
      order.push(reference.identifier);
    }
  }
  const items = order.map((identifier, index) => {
    const { node, quotes } = definitions.get(identifier)!;
    const marker = `${index + 1}. `;
    const blocks = node.children.filter((child) => child.type !== "footnoteDefinition");
    const first = blocks[0];
    const last = blocks.at(-1);
    if (!first || !last) return marker.trimEnd();
    const from = start(first);
    const to = end(last);
    const text = applyMarkdownEdits(
      source.slice(from, to),
      [
        ...references
          .filter((reference) => owner(reference) === node)
          .map((reference) => ({
            start: start(reference),
            end: end(reference),
            content: superscript(reference),
          })),
        ...definitionNodes
          .filter((nested) => owner(nested) === node && start(nested) > from && end(nested) <= to)
          .map(removal),
      ]
        .map((edit) => ({ ...edit, start: edit.start - from, end: Math.min(edit.end, to) - from }))
        .sort((a, b) => a.start - b.start),
    ).replace(/\s+$/, "");
    const quoteMarkers = new RegExp(`^(?:[ \\t]*>){0,${quotes}}`);
    const indent =
      columnWidth(source.slice(lineStart(node), start(node)).replace(quoteMarkers, "")) + 4;
    return text
      .split(/\r\n|\r|\n/)
      .map((line, lineIndex) => {
        if (lineIndex === 0) return marker + line;
        const content = stripColumns(line.replace(quoteMarkers, ""), indent);
        return content.trim() ? " ".repeat(marker.length) + content : "";
      })
      .join("\n");
  });
  const kept = body.replace(/\s+$/, "");
  const closed = kept + closingFence(source, root.children.at(-1));
  return `${closed}${closed ? "\n\n" : ""}---\n\n${items.join("\n")}`;
}

/** One piece of a split file, its footnotes numbered for the whole file and listed after the last. */
export function splitMarkdownPiece(split: SplitMarkdown, index: number): string {
  const prepared = prepareMarkdownChunk(
    split.chunks[index]!.text,
    index,
    split.definitions,
    split.footnotes,
  );
  return prepared.footnotesMode
    ? markdownWithFootnotes(prepared.text, {
        section: false,
        hiddenRefsBefore: prepared.prefix.length,
      })
    : prepared.text;
}

/** The list of a split file's footnotes, when its pieces share one. */
export function splitMarkdownFootnotes(split: SplitMarkdown): string | null {
  const section = buildMarkdownFootnotesSection(split.definitions, split.footnotes);
  if (!section || !split.footnotes) return null;
  return markdownWithFootnotes(section.text, {
    hiddenRefsBefore: section.text.length - split.footnotes.definitions.length,
  });
}

const autolinkParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkKeepWindowsProsePaths)
  .use(remarkEndAutolinksAtScriptPunctuation);

// md4c links a bare URL only between whitespace and ASCII punctuation; ASCII neighbors it already handles.
const blocksNativeAutolink = (text: string | undefined) =>
  text !== undefined && /[^\0-\x7f\s]/u.test(text);

function mayNeedNativeAutolinks(markdown: string): boolean {
  if (!/[^\0-\x7f]/u.test(markdown)) return false;
  // A bare URL matches its source and contains no whitespace. Let the parser decide
  // where it ends if any non-ASCII text follows the scheme before the next space.
  for (const match of markdown.matchAll(/https?:\/\/\S*/gi)) {
    if (blocksNativeAutolink(markdown[match.index - 1]) || blocksNativeAutolink(match[0])) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps bare URLs that touch CJK text or full-width punctuation as `<url>` so md4c links them,
 * ending each where web does.
 */
export function markdownWithNativeAutolinks(
  markdown: string,
  options?: { readonly mathTokenPrefix?: string },
): string {
  if (!mayNeedNativeAutolinks(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const mathTokenPrefix = options?.mathTokenPrefix;
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "link") {
      const label = node.children.length === 1 ? node.children[0] : undefined;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        label?.type === "text" &&
        label.value === node.url &&
        /^https?:\/\/[^\s<>\\]+$/i.test(node.url) &&
        start !== undefined &&
        end !== undefined &&
        isBareLink(node, source) &&
        (blocksNativeAutolink(source[start - 1]) || blocksNativeAutolink(source[end]))
      ) {
        edits.push({ start, end, content: `<${node.url}>` });
      }
      return;
    }
    // md4c may read `$`, `\(` or `\[` as math when math rendering is on, and a URL inside math is not a link.
    const inlineBlock =
      node.type === "paragraph" || node.type === "heading" || node.type === "tableCell";
    if (inlineBlock) {
      const slice = source.slice(node.position?.start.offset, node.position?.end.offset);
      if (
        /\$|\\[([]/.test(slice) ||
        (mathTokenPrefix !== undefined && slice.includes(mathTokenPrefix))
      )
        return;
    }
    if (node.type !== "linkReference" && "children" in node) node.children.forEach(visit);
  };
  visit(autolinkParser.runSync(autolinkParser.parse(source), source));
  return applyMarkdownEdits(markdown, edits);
}

export function markdownForNativeParsing(
  markdown: string,
  options?: { readonly mathTokenPrefix?: string },
): string {
  // Before raw HTML flattens to Markdown, so a call inside it stays literal as on desktop and
  // GitHub, and as in the pieces of a split reply or file, which number before rendering.
  return markdownWithImageParagraphs(
    markdownWithNativeAutolinks(normalizedMarkdown(markdownWithFootnotes(markdown)), options),
  );
}

export function parseMarkdownDocument(markdown: string): Root {
  return parser.parse(normalizedMarkdown(markdown));
}

export function parseNativeMarkdownDocument(nativeMarkdown: string): Root {
  return parser.parse(nativeMarkdown);
}

export function markdownForNativeRendering(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdownForNativeParsing(markdown), fileLink, true);
}

const IMAGE_REVISION = /#oni-image=[0-9a-z]+$/;

/** The href an image was written with, before `markdownWithImageRevisions` marked it. */
export const withoutImageRevision = (href: string) => href.replace(IMAGE_REVISION, "");

const ADMONITION_LINE = /^\[!(?:note|tip|important|warning|caution)\](?:\r\n?|\n)$/i;

/**
 * Native gives an image its own block, drawn by `renderImage`, only as the one child of a
 * paragraph in the document or a quote, never in a list (`BlockSlots.cpp`). An admonition's
 * `[!NOTE]` line is not part of its first paragraph there.
 */
function isImageSlot(paragraph: Paragraph, admonition: boolean): boolean {
  const [first] = paragraph.children;
  const children =
    admonition && first?.type === "text" && ADMONITION_LINE.test(first.value)
      ? paragraph.children.slice(1)
      : paragraph.children;
  return children.length === 1 && isImage(children[0]!);
}

interface InlineImage {
  readonly node: Image | ImageReference;
  readonly url: string;
  readonly definition?: Definition;
}

/** The images native draws inside text, which it loads once per href. */
function inlineImages(root: Root): InlineImage[] {
  const definitions = new Map<string, Definition>();
  const images: Array<Image | ImageReference> = [];
  const visit = (node: MarkdownNode, inList: boolean) => {
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
      return;
    }
    if (node.type === "image" || node.type === "imageReference") {
      images.push(node);
      return;
    }
    if (!("children" in node)) return;
    const listed = inList || node.type === "listItem";
    const slots = !listed && (node.type === "root" || node.type === "blockquote");
    node.children.forEach((child, index) => {
      const admonition =
        node.type === "blockquote" &&
        index === 0 &&
        child.position?.start.line === node.position?.start.line;
      if (slots && child.type === "paragraph" && isImageSlot(child, admonition)) return;
      visit(child, listed);
    });
  };
  visit(root, false);
  return images.flatMap((node): InlineImage[] => {
    if (node.type === "image") return [{ node, url: node.url }];
    const definition = definitions.get(node.identifier);
    return definition ? [{ node, url: definition.url, definition }] : [];
  });
}

export function inlineMarkdownImageHrefs(markdown: string): string[] {
  if (!markdown.includes("![")) return [];
  return [...new Set(inlineImages(parser.parse(markdown)).map((image) => image.url))];
}

// Where each destination is written, so a rewrite keeps its escapes and Windows backslashes.
const writtenDestinations = new WeakMap<object, readonly [start: number, end: number]>();

function recordDestination(
  this: { resume(): string; readonly stack: ReadonlyArray<object> },
  token: DestinationToken,
) {
  // The destination is buffered on its own stack entry, so take it before reading its node.
  const url = this.resume();
  const node = this.stack.at(-1) as { url: string };
  node.url = url;
  writtenDestinations.set(node, [token.start.offset, token.end.offset]);
}

const destinationParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough)
  .use(remarkKeepWindowsProsePaths)
  .use(function (this: Processor) {
    (this.data().fromMarkdownExtensions ??= []).push({
      exit: {
        resourceDestinationString: recordDestination,
        definitionDestinationString: recordDestination,
      },
    });
  });

/**
 * Native loads an inline image once per href, so an image whose file changed gets a new href:
 * `href#oni-image=<revision>`, which `withoutImageRevision` undoes.
 */
export function markdownWithImageRevisions(
  markdown: string,
  revisions: ReadonlyMap<string, string>,
): string {
  if (revisions.size === 0) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  for (const image of inlineImages(destinationParser.parse(markdown))) {
    const revision = revisions.get(image.url);
    const written = writtenDestinations.get(image.definition ?? image.node);
    if (revision === undefined || written === undefined) continue;
    const mark = `#oni-image=${revision}`;
    if (!image.definition) {
      edits.push({ start: written[1], end: written[1], content: mark });
      continue;
    }
    // The definition may also serve links and block images, so only this reference changes.
    const start = image.node.position?.start.offset;
    const end = image.node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const destination = source.slice(written[0], written[1]) + mark;
    const href = source[written[0] - 1] === "<" ? `<${destination}>` : destination;
    const alt = (image.node.alt ?? "").replace(/[\\[\]`*_~|&<>]/g, "\\$&");
    const { title } = image.definition;
    const quoted = title
      ? ` "${title.replace(/["\\&]/g, "\\$&").replace(/\s*(?:\r\n?|\n)\s*/g, " ")}"`
      : "";
    edits.push({ start, end, content: `![${alt}](${href}${quoted})` });
  }
  return applyMarkdownEdits(
    markdown,
    edits.sort((a, b) => a.start - b.start),
  );
}

/** Native media slots only cover standalone images; nested file embeds must become links. */
export function markdownWithFileEmbeds(
  markdown: string,
  label: (href: string, standalone: boolean) => string | null,
): { markdown: string; fileHrefs: ReadonlySet<string> } {
  const fileHrefs = new Set<string>();
  if (!markdown.includes("![")) return { markdown, fileHrefs };
  const root = parse(markdown);
  const topLevelBlocks = new Set<MarkdownNode>(root.children);
  const definitions = new Map<string, string>();
  const collect = (node: MarkdownNode) => {
    if (node.type === "definition") {
      const identifier = node.identifier.toUpperCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if ("children" in node) node.children.forEach(collect);
  };
  collect(root);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, standalone = false, insideLink = false) => {
    if (node.type === "image" || node.type === "imageReference") {
      const href =
        node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
      const name = href === undefined ? null : label(href, standalone);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (href !== undefined && name !== null && start !== undefined && end !== undefined) {
        const text = name.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
        const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
        edits.push({ start, end, content: insideLink ? text : `[${text}](<${url}>)` });
        fileHrefs.add(href);
      }
    }
    if ("children" in node)
      node.children.forEach((child) =>
        visit(
          child,
          node.type === "paragraph" && node.children.length === 1 && topLevelBlocks.has(node),
          insideLink || node.type === "link" || node.type === "linkReference",
        ),
      );
  };
  visit(root);
  return { markdown: applyMarkdownEdits(markdown, edits), fileHrefs };
}
