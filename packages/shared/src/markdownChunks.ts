import type { RootContent } from "mdast";
import { decodeString } from "micromark-util-decode-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  FRONTMATTER_MAX_LINES,
  leadingFrontmatterLength,
  maskMarkdownFrontmatter,
} from "./markdownFrontmatter.ts";
import { markdownLinkDestinationScanner } from "./markdownLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";

// About one screen of rendered Markdown; parsing costs up to ~40 ms per KB with tables and math.
const CHUNK_TARGET_CHARS = 4 * 1024;
// A chunk past this (one huge fence or HTML block) is too slow to parse at once; show source.
export const LARGE_MARKDOWN_CHUNK_MAX_CHARS = 128 * 1024;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_OPEN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|\r?$)/;
// A thematic break, or a "---" setext underline; no paragraph stays open after either. A lone
// "===" is paragraph text unless it underlines one, so it is left out.
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*\r?$/;
const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?\r?$/;
// A column-0 paragraph, quote or table after a blank line closes any open list, quote or table.
const BLOCK_START = /^[\p{L}\p{N}`[!|>]/u;
const LIST_ITEM = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]+|(?=\r?$))/;
// Further markers on an item's first line open nested items that start on the same line.
const NESTED_LIST_MARKER = /([-*+]|\d{1,9}[.)])([ \t]+|(?=\r?$))/gy;
const BLOCK_QUOTE = /^ {0,3}>/;
const DISPLAY_MATH_OPEN = /^ {0,3}\$\$/;
const BRACKET_MATH_OPEN = /^ {0,3}\\\[[ \t]*\r?$/;
// `$$x$$ text` is a paragraph that starts with inline math, not a display math block.
const INLINE_MATH_LINE = /^ {0,3}(\${2,})[^$\r\n].*?(?<!\$)\1(?!\$)(?=[ \t]*[^ \t\r\n])/;
// Text after the closing `$$` makes the preview render the lines since `$$` as a paragraph, not display math.
// A run starts only after a non-`$` (or an escaped `$`), so a long `$` run is not retried at every offset.
const INLINE_MATH_CLOSE = /(?:^|[^\\$]|\\\$)(?:\\\\)*\${2,}(?!\$)[ \t]*[^ \t\r\n]/;
// CommonMark HTML blocks of types 1-5 and display math run past blank lines until their closer.
const SPANNING_BLOCKS: ReadonlyArray<readonly [open: RegExp, close: RegExp]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?=[ \t>]|\r?$)/i, /<\/(?:script|pre|style|textarea)>/i],
  // "<!-->" and "<!--->" close themselves, so the closer is searched from just after "<!".
  [/^ {0,3}<!(?=--)/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [DISPLAY_MATH_OPEN, /\$\$/],
  [BRACKET_MATH_OPEN, /\\\][ \t]*\r?$/],
];
// With math off, `$$` and `\[` are plain text.
const TEXT_SPANNING_BLOCKS = SPANNING_BLOCKS.filter(
  ([open]) => open !== DISPLAY_MATH_OPEN && open !== BRACKET_MATH_OPEN,
);
const spanningBlocks = (math: boolean) => (math ? SPANNING_BLOCKS : TEXT_SPANNING_BLOCKS);

// CommonMark type-6 block tags start an HTML block even with trailing text or across lines.
const HTML_BLOCK_TAG =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|\r?$)/i;
const INLINE_HTML_TAG =
  /(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>)/y;
// CommonMark type-7 HTML blocks require a complete standalone open or closing tag on the line.
const HTML_STANDALONE_TAG = new RegExp(`^ {0,3}${INLINE_HTML_TAG.source}[ \t]*\r?$`);
const BLANK_LINE = /^[ \t]*\r?$/;
// A tab after `>` is left in the content, so tab-indented quote lines never count as headings.
const QUOTE_MARKERS = /^(?: {0,3}> ?)+/;
const QUOTED_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
const QUOTED_BLANK_LINE = /^(?: {0,3}>)+[ \t]*\r?$/;
const closesAtBlankLine = (next: string) => BLANK_LINE.test(next);
const neverCloses = () => false;
const flowParser = unified().use(remarkParse).use(remarkGfm).freeze();
const HTML_FLOW_MAX_CHARS = 8 * 1024;
// Parsing is far slower than the line scan, so a whole document shares one budget.
const HTML_PARSE_BUDGET_CHARS = 16 * 1024;

// Charge for parser startup even when a block is only a few characters long.
const MIN_FLOW_PARSE_COST = 512;
const SETEXT_EQUALS = /^ {0,3}=+[ \t]*\r?$/;
// A plain line in this position cannot be a table, link definition, or block opener.
const PLAIN_PROSE = /^ {0,3}[\p{L}\p{N}][^|\r]*\r?$/u;
// "inline-code" is a paragraph line that starts inside a code span opened on an earlier line.
type FlowLineKind = "indented-code" | "paragraph" | "inline-code";

/** Classifies candidate lines in ascending, 1-based order, with one parse budget per document. */
export function markdownFlowLineLookup(source: string) {
  const knownLines = new Map<number, FlowLineKind>();
  const chunks =
    source.length <= HTML_PARSE_BUDGET_CHARS
      ? [{ text: source, lines: Infinity }]
      : scanMarkdown(source, 0, true, [], "", initialResume(source, 0, "shared"), knownLines)
          .chunks;
  let remaining = HTML_PARSE_BUDGET_CHARS;
  let precedingLines = 0;
  let chunkIndex = 0;
  let kinds: ReturnType<typeof classifyFlowLines> | undefined;

  return (line: number) => {
    const known = knownLines.get(line);
    if (known) return known;
    let chunk = chunks[chunkIndex];
    while (chunk && line > precedingLines + chunk.lines) {
      precedingLines += chunk.lines;
      chunk = chunks[++chunkIndex];
      kinds = undefined;
    }
    if (!chunk) return undefined;
    if (kinds === undefined) {
      const cost = Math.max(chunk.text.length, MIN_FLOW_PARSE_COST);
      if (cost > remaining) return undefined;
      remaining -= cost;
      kinds = classifyFlowLines(chunk.text);
    }
    return kinds.get(line - precedingLines);
  };
}

function classifyFlowLines(source: string) {
  const kinds = new Map<number, FlowLineKind>();
  const nodes = [...flowParser.parse(source).children];
  const topLevelCount = nodes.length;
  const bomOffset = source.startsWith("\uFEFF") ? 1 : 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const position = node.position;
    if (node.type === "paragraph" && position) {
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "paragraph");
      }
      if (position.end.line > position.start.line) nodes.push(...node.children);
    } else if (node.type === "inlineCode" && position) {
      for (let line = position.start.line + 1; line <= position.end.line; line++) {
        kinds.set(line, "inline-code");
      }
    } else if (node.type === "code" && position && i < topLevelCount) {
      // From the line start, so a fence indented one to three spaces counts too.
      const first = source[(position.start.offset ?? 0) - position.start.column + 1 + bomOffset];
      if (first !== " " && first !== "\t") continue;
      for (let line = position.start.line; line <= position.end.line; line++) {
        kinds.set(line, "indented-code");
      }
    } else if ("children" in node) nodes.push(...node.children);
  }
  return kinds;
}

function indentationColumn(whitespace: string, column = 0): number {
  for (const character of whitespace) {
    column += character === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}
// A streamed reply rescans its last piece on every append; only the growing flow is new text.
const htmlFlowMarkers = new Map<
  string,
  { readonly htmlStarts: readonly number[]; readonly definitionStarts: readonly number[] }
>();
const HTML_FLOW_CACHE_ENTRIES = 32;

/** Lines, from 0, where `flowText` starts an HTML node or link reference definition. */
function flowLineMarkers(
  flowText: string,
  parseWithMath = false,
): {
  readonly htmlStarts: readonly number[];
  readonly definitionStarts: readonly number[];
} {
  const cacheKey = `${parseWithMath ? "m:" : "p:"}${flowText}`;
  const cached = htmlFlowMarkers.get(cacheKey);
  if (cached) return cached;
  // Quoted display math can end before a raw HTML line that plain Remark reads as lazy text.
  const flow = parseWithMath ? parseMarkdownWithMath(flowText) : flowParser.parse(flowText);
  const htmlStarts: number[] = [];
  for (const node of flow.children) {
    if (node.type === "html" && node.position) htmlStarts.push(node.position.start.line - 1);
  }
  const definitionStarts: number[] = [];
  const nodes: RootContent[] = [...flow.children];
  for (const node of nodes) {
    if (node.type === "definition" && node.position) {
      definitionStarts.push(node.position.start.line - 1);
    } else if ("children" in node) {
      nodes.push(...node.children);
    }
  }
  const markers = { htmlStarts, definitionStarts };
  if (htmlFlowMarkers.size >= HTML_FLOW_CACHE_ENTRIES) {
    htmlFlowMarkers.delete(htmlFlowMarkers.keys().next().value!);
  }
  htmlFlowMarkers.set(cacheKey, markers);
  return markers;
}

// A <details> or <table> wraps the Markdown between its tags, across the blank lines that end
// each HTML block, so a cut waits until the ones an HTML block opened are closed.
const WRAPPER_TAG = /<(\/?)(?:details|table)(?=[\s/>]|$)/gi;
// An end tag that never comes must not make one huge piece.
const WRAPPED_MAX_CHARS = 32 * 1024;
// A wrapper may start a piece of its own, so back-to-back wrappers stay apart.
const WRAPPER_START = /^<(?:details|table)(?=[\s>]|$)/i;

/** The line outside comments, and whether a comment is still open at its end. */
function withoutComments(line: string, inComment: boolean): [kept: string, inComment: boolean] {
  let kept = "";
  let at = 0;
  if (inComment) {
    const close = line.indexOf("-->");
    if (close === -1) return ["", true];
    at = close + 3;
  }
  for (let open = line.indexOf("<!--", at); open !== -1; open = line.indexOf("<!--", at)) {
    kept += line.slice(at, open);
    // `<!-->` and `<!--->` are whole comments.
    const short = /^<!---?>/.exec(line.slice(open, open + 6))?.[0].length;
    if (short !== undefined) {
      at = open + short;
      continue;
    }
    const close = line.indexOf("-->", open + 4);
    if (close === -1) return [kept, true];
    at = close + 3;
  }
  return [kept + line.slice(at), false];
}

/** The wrapper depth after `text`, and whether its last open wrapper closed on the way. */
function wrapperDepth(
  text: string,
  closersOnly: boolean,
  depth: number,
): { readonly depth: number; readonly closed: boolean } {
  let closed = false;
  for (const [, closing] of text.matchAll(WRAPPER_TAG)) {
    if (!closing) {
      if (!closersOnly) depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      closed ||= depth === 0;
    }
  }
  return { depth, closed };
}

const COMMENT_START = /^ {0,3}<!--/;
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/;
// A backtick run is whole, so a span never starts inside a longer run.
const INLINE_CODE = /(?<!`)(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)/g;

/** Whether `text` opens a block that ends a paragraph and is not one itself. */
function opensNonParagraph(text: string, math: boolean): boolean {
  return (
    ATX_HEADING.test(text) ||
    THEMATIC_BREAK.test(text) ||
    BLOCK_QUOTE.test(text) ||
    FENCE_OPEN.test(text) ||
    HTML_BLOCK_TAG.test(text) ||
    spanningBlocks(math).some(([open]) => open.test(text))
  );
}

/** Null means the block ends on this line. Undefined means no block opens. */
function blockCloser(line: string, math: boolean): ((line: string) => boolean) | null | undefined {
  const fence = FENCE_OPEN.exec(line)?.[1];
  if (fence) {
    return (next) => {
      const match = FENCE_OPEN.exec(next);
      const closer = match?.[1];
      return (
        match !== null &&
        closer !== undefined &&
        closer[0] === fence[0] &&
        closer.length >= fence.length &&
        BLANK_LINE.test(next.slice(match[0].length))
      );
    };
  }
  for (const [open, close] of spanningBlocks(math)) {
    const opener = open.exec(line)?.[0];
    if (opener === undefined) continue;
    const rest = line.slice(opener.length);
    return close.test(rest) ? null : (next) => close.test(next);
  }
  return HTML_BLOCK_TAG.test(line) ? closesAtBlankLine : undefined;
}

export interface MarkdownChunk {
  readonly text: string;
  readonly lines: number;
  /** The line break after this piece, when there is one. */
  readonly separator?: "\n" | "\r";
  /** Footnote labels this piece references, defined or not, when footnotes are shared. */
  readonly footnoteRefs?: readonly string[];
}

// Footnotes are collected separately so body pieces do not each render their own footnote section.
const LINK_DEFINITION_START = /^ {0,3}\[(?!\^)/;
const LINK_LABEL_MAX_CHARS = 999;
const LINK_TITLE_START = /^[ \t]*(["'(])/;
// Definitions past this are not repeated into every piece; their parse cost would outweigh links.
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024;
const SHARED_FOOTNOTES_MAX_CHARS = 64 * 1024;
// Like micromark, labels end only at ASCII space, tab or line endings; other whitespace is part of them.
const FOOTNOTE_DEFINITION_START = /^ {0,3}\[\^((?:[^ \t\n\r\\[\]]|\\[^\r\n])+)\]:/;
const FOOTNOTE_CONTINUATION_INDENT = /^(?: {4}| {0,3}\t)/;
// Quote and list markers before a line's content; a definition after them belongs to a container.
const CONTAINER_MARKERS = /^(?: {0,3}(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))+/;
// Narrower than continuations: inside a list, spaces then a tab stay list content.
const BODY_CODE_INDENT = /^(?: {4}|\t)/;
const LIST_ITEM_START = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/;
const FOOTNOTE_BLOCK_INTERRUPT = /^ {0,3}(?:>|[-*+](?:[ \t]|\r?$)|\d{1,9}[.)](?:[ \t]|\r?$))/;
const definitionParser = unified().use(remarkParse);
// A one-line definition; its parse would re-run on every append while a definition run streams.
const ONE_LINE_DEFINITION =
  /^ {0,3}\[(?!\^)((?:[^\][\\]|\\.)+)\]:[ \t]*(?:<(?:[^<>\\\n]|\\.)*>|([^\s<\x00-\x1f\x7f][^\s\x00-\x1f\x7f]*))([ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\r?$/;

/** The definition `lines[index]` holds alone, when no later line could extend or undo it. */
function readOneLineDefinition(lines: readonly string[], index: number) {
  const line = lines[index]!;
  const match = ONE_LINE_DEFINITION.exec(line);
  if (!match) return;
  const [, label = "", bareDestination, title] = match;
  if (label.length > LINK_LABEL_MAX_CHARS || BLANK_LINE.test(label)) return;
  // Without a title, a next line that opens one may still belong to this definition.
  const next = lines[index + 1];
  if (title === undefined && (next === undefined || LINK_TITLE_START.test(next))) return;
  if (bareDestination !== undefined) {
    let depth = 0;
    for (let at = 0; at < bareDestination.length; at++) {
      const char = bareDestination[at];
      if (char === "\\") at++;
      else if (char === "(") depth++;
      else if (char === ")" && --depth < 0) return;
    }
    if (depth !== 0) return;
  }
  return {
    text: line.slice(line.indexOf("["), line.endsWith("\r") ? -1 : undefined),
    end: index,
    identifier: label
      .replace(/[\t\n\r ]+/g, " ")
      .replace(/^ | $/g, "")
      .toLowerCase()
      .toUpperCase()
      .toLowerCase(),
  };
}

// With footnotes kept whole, a footnote resolves only inside its own piece, so a file that
// defines one stays whole.
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\n]+\]:/m;

/**
 * `"shared"` resolves footnotes across pieces through `SplitMarkdown.footnotes`; `"whole"` keeps a
 * file that defines one as one piece, for renderers without a shared footnotes section.
 */
export type MarkdownFootnoteMode = "shared" | "whole";

interface FootnoteDefinition {
  readonly label: string;
  readonly text: string;
  readonly offset: number;
}

/** The scan state before the last chunk's first line, so a longer text rescans only from there. */
interface MarkdownSplitResume {
  readonly targetChars: number;
  /** Length of the text this split came from; set on the returned value. */
  readonly textLength: number;
  readonly start: number;
  readonly linesBefore: number;
  readonly frontmatter: number;
  /** Length of `definitions` collected before `start`. */
  readonly definitions: number;
  readonly definitionChars: number;
  readonly afterBlankLine: boolean;
  readonly afterDefinition: boolean;
  readonly afterHeading: boolean;
  /** Labels whose first definition was too large to share, so a later one must not win. */
  readonly omittedDefinitions: ReadonlySet<string>;
  /** Normalized labels already shared from earlier chunks, so later duplicates are not re-shared. */
  readonly sharedIdentifiers: ReadonlySet<string>;
  /** What is left of the document-wide budget for parsing ambiguous HTML flows. */
  readonly parseBudget: number;
  readonly footnoteMode: MarkdownFootnoteMode;
  readonly math: boolean;
  readonly mathHtmlBlocks: boolean;
  /** How many footnote definitions were captured before `start`. */
  readonly footnoteDefinitions: number;
  readonly footnoteChars: number;
  readonly footnoteCapExceeded: boolean;
  readonly inFootnoteList: boolean;
  /** Every captured footnote definition; set on the returned value. */
  readonly capturedFootnotes?: readonly FootnoteDefinition[];
}

/** The raw label of a definition starting on `lines[start]`, read through `content` of each line. */
function definitionLabel(
  lines: readonly string[],
  start: number,
  content = (line: string) => line,
): string | undefined {
  const opener = LINK_DEFINITION_START.exec(content(lines[start]!));
  if (!opener) return;

  let column = opener[0].length;
  let labelChars = 0;
  const label: string[] = [];
  for (let index = start; index < lines.length; index++) {
    const line = content(lines[index]!);
    if (BLANK_LINE.test(line)) return;
    const end = line.endsWith("\r") ? line.length - 1 : line.length;
    const from = column;
    for (; column < end && labelChars <= LINK_LABEL_MAX_CHARS; column++, labelChars++) {
      const char = line[column];
      if (char === "]") {
        label.push(line.slice(from, column));
        return line[column + 1] === ":" ? label.join("\n") : undefined;
      }
      if (char === "[") return;
      if (char === "\\" && /[\\[\]]/.test(line[column + 1] ?? "")) {
        column++;
        labelChars++;
      }
    }
    if (labelChars > LINK_LABEL_MAX_CHARS) return;
    label.push(line.slice(from, end));
    column = 0;
  }
}

const hasDefinitionLabel = (lines: readonly string[], start: number) =>
  definitionLabel(lines, start) !== undefined;

function endsDefinitionRun(line: string, texDelimiters: boolean) {
  // The preview treats display math as a block even when plain Remark would consume its opener.
  // Only web's renderer reads `\[` as math; mobile's md4c keeps it as a definition destination.
  return (
    BLANK_LINE.test(line) ||
    BLOCK_QUOTE.test(line) ||
    ATX_HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    FENCE_OPEN.test(line) ||
    DISPLAY_MATH_OPEN.test(line) ||
    (texDelimiters && BRACKET_MATH_OPEN.test(line))
  );
}

function findTitleEnd(
  lines: readonly string[],
  start: number,
  opener: RegExpExecArray,
  texDelimiters: boolean,
) {
  const closer = opener[1] === "(" ? ")" : opener[1];
  let column = opener[0].length;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]!;
    if (endsDefinitionRun(line, texDelimiters)) return;
    for (; column < line.length; column++) {
      const char = line[column];
      if (char === closer) return BLANK_LINE.test(line.slice(column + 1)) ? index : undefined;
      if (char === "\\" && (line[column + 1] === closer || line[column + 1] === "\\")) column++;
    }
    column = 0;
  }
}

function readLinkDefinitions(lines: readonly string[], start: number, texDelimiters: boolean) {
  const definitions = new Map<number, { text?: string; end: number; identifier: string }>();
  let chars = lines[start]!.length;
  if (chars >= SHARED_DEFINITIONS_MAX_CHARS) return definitions;
  let end = start + 1;
  let capped = false;
  for (; end < lines.length; end++) {
    const line = lines[end]!;
    if (endsDefinitionRun(line, texDelimiters)) break;
    chars += line.length + 1;
    if (chars >= SHARED_DEFINITIONS_MAX_CHARS) {
      capped = true;
      break;
    }
  }

  const text = lines.slice(start, end).join("\n");
  let partialTitleStart: number | undefined;
  for (const node of definitionParser.parse(text).children) {
    if (node.type !== "definition" || !node.position) break;
    const { start: from, end: to } = node.position;
    const firstLine = start + from.line - 1;
    if (!LINK_DEFINITION_START.test(lines[firstLine]!)) break;
    const lastLine = start + to.line - 1;
    definitions.set(firstLine, {
      text: text.slice(from.offset, to.offset),
      end: lastLine,
      identifier: node.identifier,
    });
    partialTitleStart =
      capped && node.title == null && LINK_TITLE_START.test(lines[lastLine + 1] ?? "")
        ? firstLine
        : undefined;
  }
  if (partialTitleStart !== undefined) {
    // Retry at the candidate's label before looking beyond the batch limit.
    if (partialTitleStart !== start) {
      definitions.delete(partialTitleStart);
    } else {
      const titleStart = definitions.get(start)!.end + 1;
      const opener = LINK_TITLE_START.exec(lines[titleStart]!)!;
      const titleEnd = findTitleEnd(lines, titleStart, opener, texDelimiters);
      if (titleEnd !== undefined && titleEnd >= end) {
        const full = definitionParser.parse(lines.slice(start, titleEnd + 1).join("\n"))
          .children[0];
        if (full?.type === "definition" && full.title != null) {
          definitions.set(start, { end: titleEnd, identifier: full.identifier });
        }
      }
    }
  }
  return definitions;
}

function isSpanningBlockOpen(line: string, math: boolean): boolean {
  const firstChar = line.trimStart()[0];
  if (firstChar !== "<" && firstChar !== "$" && firstChar !== "\\") return false;
  return spanningBlocks(math).some(([open]) => open.test(line));
}

function interruptsFootnoteDefinition(
  line: string,
  math: boolean,
  paragraphOpen: boolean,
): boolean {
  return (
    (line.includes("[^") && FOOTNOTE_DEFINITION_START.test(line)) ||
    ATX_HEADING.test(line) ||
    THEMATIC_BREAK.test(line) ||
    FENCE_OPEN.test(line) ||
    FOOTNOTE_BLOCK_INTERRUPT.test(line) ||
    HTML_BLOCK_TAG.test(line) ||
    HTML_STANDALONE_TAG.test(line) ||
    // Inline `$$` math only continues a footnote lazily when a paragraph is open to take it.
    (isSpanningBlockOpen(line, math) && !(paragraphOpen && INLINE_MATH_LINE.test(line)))
  );
}

function opensFootnoteParagraph(content: string, math: boolean): boolean {
  const block = content.trimStart();
  return block !== "" && !interruptsFootnoteDefinition(block, math, true);
}

// Mirrors micromark's normalizeIdentifier so chunks match footnotes exactly as one render would.
function footnoteLabelKey(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();
}

/** Last lines of the footnote definitions inside quotes and lists, by first line. */
function readContainedFootnotes(lines: readonly string[], start: number) {
  const found = new Map<number, number>();
  let tree;
  try {
    // Parse with math so quoted display math stays math, as in the preview. remark-math ends a
    // note at `$$x$$ text`, which the preview keeps in it, so that line's first `$` is masked.
    const parsed = lines.map((line) => {
      const content = containedContent(line);
      return INLINE_MATH_LINE.test(content)
        ? line.slice(0, line.length - content.length) + content.replace("$", "x")
        : line;
    });
    tree = parseMarkdownWithMath(parsed.join("\n"));
  } catch {
    // Deeply nested containers can exhaust the parser's stack; those definitions stay local.
    return found;
  }
  const pending: Array<readonly [node: RootContent, contained: boolean]> = tree.children.map(
    (node) => [node, false],
  );
  for (const [node, contained] of pending) {
    if (contained && node.type === "footnoteDefinition" && node.position) {
      // The definition's own end also covers the blank lines it absorbed after its content.
      const end = node.children.at(-1)?.position?.end.line ?? node.position.start.line;
      found.set(start + node.position.start.line - 1, start + end - 1);
    } else if ("children" in node) {
      const containsChildren = contained || node.type === "blockquote" || node.type === "list";
      for (const child of node.children) pending.push([child, containsChildren]);
    }
  }
  return found;
}

/** An empty list item whose content column is `column`, nesting bullets past eleven columns. */
function emptyListItemOpener(column: number): string {
  let prefix = "";
  let remaining = column;
  for (; remaining > 11; remaining -= 2) prefix += "- ";
  // An empty item's content starts one column after its marker: `-` or `1.` through `100000000.`.
  return remaining <= 2 ? `${prefix}-` : `${prefix}1${"0".repeat(remaining - 3)}.`;
}

// Quote, list and footnote openers before a line's content, so a nested definition label shows.
const CONTAINED_PREFIX =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])|\[\^(?:[^ \t\n\r\\[\]]|\\[^\r\n])+\]:))*[ \t]*/;
const containedContent = (line: string) => line.slice(CONTAINED_PREFIX.exec(line)![0].length);
// What could end or decode differently in an angle-bracket destination or a quoted title.
const DEFINITION_LITERAL_ESCAPES = /[\\<>"&]/g;
const escapeDefinitionLiteral = (value: string) =>
  value.replace(DEFINITION_LITERAL_ESCAPES, "\\$&").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");

/** Link definitions nested in quotes, lists or footnotes, rebuilt without their container markers. */
function readContainedLinks(lines: readonly string[], start: number) {
  const found = new Map<
    number,
    { text: string; identifier: string; end: number; title: boolean }
  >();
  let tree;
  try {
    tree = parseMarkdownWithMath(lines.join("\n"));
  } catch {
    // Deeply nested containers can exhaust the parser's stack.
    return;
  }
  const pending: Array<readonly [node: RootContent, contained: boolean]> = tree.children.map(
    (node) => [node, false],
  );
  for (const [node, contained] of pending) {
    if (contained && node.type === "definition" && node.position) {
      const title = node.title == null ? "" : ` "${escapeDefinitionLiteral(node.title)}"`;
      found.set(start + node.position.start.line - 1, {
        // The identifier keeps the label's escapes, so it reads back as the same label.
        text: `[${node.identifier}]: <${escapeDefinitionLiteral(node.url)}>${title}`,
        identifier: node.identifier,
        end: start + node.position.end.line - 1,
        title: node.title != null,
      });
    } else if ("children" in node) {
      const containsChildren =
        contained ||
        node.type === "blockquote" ||
        node.type === "list" ||
        node.type === "footnoteDefinition";
      for (const child of node.children) pending.push([child, containsChildren]);
    }
  }
  return found;
}

const URI_AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7f<>]*>/y;
const TABLE_EMAIL_AUTOLINK =
  /<[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/y;
const TABLE_HTML_OPEN_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>/y;
const TABLE_HTML_CLOSE_TAG = /<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>/y;
const TABLE_HTML_DECLARATION = /<![A-Za-z][^>]*>/y;
const INLINE_HTML_SPANS = [
  ["<!--", "-->"],
  ["<?", "?>"],
  ["<![CDATA[", "]]>"],
] as const;

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isDollarMathCloser(
  before: string | undefined,
  after: string | undefined,
  openWhitespace: boolean,
): boolean {
  if (before === "\r" || before === "\n") return false;
  if (isAsciiDigit(after)) return false;
  if (
    before === "," &&
    !openWhitespace &&
    after !== undefined &&
    !" \t\r\n.,;:)]}".includes(after)
  ) {
    return false;
  }
  const closeWhitespace = before === " " || before === "\t" || (before === "," && openWhitespace);
  return openWhitespace === closeWhitespace;
}

function matchStickyAt(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start;
  return pattern.exec(text) ? pattern.lastIndex : -1;
}

function tableLinkResourceEnd(text: string, parenStart: number, lastCloseParen: number): number {
  let j = parenStart + 1;
  while (text[j] === " " || text[j] === "\t") j++;
  if (text[j] === ")") return j;
  if (j > lastCloseParen) return -1;
  if (text[j] === "<") {
    for (j++; j < text.length && text[j] !== ">"; j++) {
      if (text[j] === "<") return -1;
      if (text[j] === "\\") j++;
    }
    if (text[j] !== ">") return -1;
    j++;
  } else {
    let parens = 0;
    for (; j < text.length; j++) {
      const c = text[j]!;
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "(") {
        if (++parens > 32) return -1;
        continue;
      }
      if (c === ")") {
        if (parens === 0) break;
        parens--;
        continue;
      }
      if (c === " " || c === "\t") break;
      if (c < " ") return -1;
    }
    if (parens !== 0) return -1;
  }
  const spaceStart = j;
  while (text[j] === " " || text[j] === "\t") j++;
  if (text[j] === ")") return j;
  if (j === spaceStart) return -1;
  const quote = text[j];
  if (quote !== '"' && quote !== "'" && quote !== "(") return -1;
  const closeQuote = quote === "(" ? ")" : quote;
  for (j++; j < text.length && text[j] !== closeQuote; j++) {
    if (text[j] === "\\") j++;
    else if (quote === "(" && text[j] === "(") return -1;
  }
  if (text[j] !== closeQuote) return -1;
  j++;
  while (text[j] === " " || text[j] === "\t") j++;
  return text[j] === ")" ? j : -1;
}

interface TableMathScanState {
  readonly unclosedDollarRuns: Set<number>;
  parenFailedUntil: number;
  bracketFailedUntil: number;
}

function matchTexMathEnd(
  text: string,
  start: number,
  next: "(" | "[",
  state: Pick<TableMathScanState, "parenFailedUntil" | "bracketFailedUntil">,
): number {
  if (next === "(" ? start < state.parenFailedUntil : start < state.bracketFailedUntil) {
    return -1;
  }
  const closeChar = next === "(" ? ")" : "]";
  let j = start + 2;
  for (; j < text.length; j++) {
    if (text[j] === "`") break;
    if (text[j] === "\\") {
      if (text[j + 1] === closeChar) return j + 1;
      if (text[j + 1] === "\\") j++;
    }
  }
  if (next === "(") state.parenFailedUntil = j;
  else state.bracketFailedUntil = j;
  return -1;
}

function matchTableDollarMathEnd(
  text: string,
  start: number,
  run: number,
  state: TableMathScanState,
): number {
  if (state.unclosedDollarRuns.has(run)) return -1;
  const next = text[start + run];
  if (next === undefined) return -1;
  const openWhitespace = next === " " || next === "\t" || next === ",";
  if (run === 1 && openWhitespace) return -1;
  let j = start + run;
  for (; j < text.length; j++) {
    if (text[j] === "`" || text.startsWith("://", j)) return -1;
    if (text[j] === "\\" && (text[j + 1] === "\\" || text[j + 1] === "$")) {
      j++;
      continue;
    }
    if (text[j] === "$") {
      let endRun = 1;
      while (text[j + endRun] === "$") endRun++;
      if (endRun === run) {
        return isDollarMathCloser(text[j - 1], text[j + endRun], openWhitespace)
          ? j + endRun - 1
          : -1;
      }
      j += endRun - 1;
    }
  }
  state.unclosedDollarRuns.add(run);
  return -1;
}

/** Ranges on a table row where inline parsing (`codeText`, `resource`, `autolink`, `htmlText`) suppresses math. */
function findTableRowLiteralRanges(text: string): ReadonlyArray<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  const unclosedBackticks = new Set<number>();
  const mathState: TableMathScanState = {
    unclosedDollarRuns: new Set(),
    parenFailedUntil: 0,
    bracketFailedUntil: 0,
  };
  const lastCloseParen = text.lastIndexOf(")");
  const lastCloseAngle = text.lastIndexOf(">");
  let openBrackets = 0;
  let unclosedComment = false;
  let unclosedPi = false;
  let unclosedCdata = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "(" || next === "[") {
        const closed = matchTexMathEnd(text, i, next, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "$") {
      let run = 1;
      while (text[i + run] === "$") run++;
      const closed = matchTableDollarMathEnd(text, i, run, mathState);
      i = closed !== -1 ? closed : i + run - 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      if (!unclosedBackticks.has(ticks)) {
        let j = i + ticks;
        let closed = -1;
        while (j < text.length) {
          if (text[j] === "`") {
            let run = 1;
            while (text[j + run] === "`") run++;
            if (run === ticks) {
              closed = j + run;
              break;
            }
            j += run;
            continue;
          }
          j++;
        }
        if (closed !== -1) {
          ranges.push([i, closed]);
          i = closed - 1;
          continue;
        }
        unclosedBackticks.add(ticks);
      }
      i += ticks - 1;
      continue;
    }
    if (ch === "<") {
      let end = -1;
      if (text.startsWith("<!--", i)) {
        if (!unclosedComment) {
          const close = text.indexOf("-->", i + 2);
          if (close !== -1) end = close + 3;
          else unclosedComment = true;
        }
      } else if (text.startsWith("<?", i)) {
        if (!unclosedPi) {
          const close = text.indexOf("?>", i + 2);
          if (close !== -1) end = close + 2;
          else unclosedPi = true;
        }
      } else if (text.startsWith("<![CDATA[", i)) {
        if (!unclosedCdata) {
          const close = text.indexOf("]]>", i + 9);
          if (close !== -1) end = close + 3;
          else unclosedCdata = true;
        }
      } else {
        end = matchStickyAt(URI_AUTOLINK, text, i);
        if (end === -1) end = matchStickyAt(TABLE_EMAIL_AUTOLINK, text, i);
        if (end === -1) end = matchStickyAt(TABLE_HTML_OPEN_TAG, text, i);
        if (end === -1) end = matchStickyAt(TABLE_HTML_CLOSE_TAG, text, i);
        if (end === -1 && i < lastCloseAngle) {
          end = matchStickyAt(TABLE_HTML_DECLARATION, text, i);
        }
      }
      if (end !== -1) {
        ranges.push([i, end]);
        i = end - 1;
        continue;
      }
    }
    if (ch === "[") openBrackets++;
    else if (ch === "]" && openBrackets > 0) {
      openBrackets--;
      if (text[i + 1] === "(") {
        const end = tableLinkResourceEnd(text, i + 1, lastCloseParen);
        if (end !== -1) {
          ranges.push([i + 1, end + 1]);
          i = end;
        }
      }
    }
  }
  return ranges;
}

function splitTableCells(line: string, math: boolean): string[] {
  const trimmed = line.replace(/^[ \t]+|(?<![ \t\r])[ \t\r]+$/g, "");
  const cells =
    trimmed.includes("\\") || (math && trimmed.includes("$"))
      ? scanTableCells(trimmed, math)
      : trimmed.split("|");
  return cells.slice(cells[0] === "" ? 1 : 0, cells.at(-1) === "" ? -1 : cells.length);
}

function scanTableCells(trimmed: string, math: boolean): string[] {
  const cells: string[] = [];
  let cellStart = 0;
  const mathState: TableMathScanState = {
    unclosedDollarRuns: new Set(),
    parenFailedUntil: 0,
    bracketFailedUntil: 0,
  };
  let literalRanges: ReadonlyArray<readonly [number, number]> | undefined;
  let literalCursor = 0;
  const isInLiteralRange = (pos: number) => {
    literalRanges ??= findTableRowLiteralRanges(trimmed);
    while (literalCursor < literalRanges.length && literalRanges[literalCursor]![1] <= pos) {
      literalCursor++;
    }
    return literalCursor < literalRanges.length && literalRanges[literalCursor]![0] <= pos;
  };
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (math && (next === "(" || next === "[") && !isInLiteralRange(i)) {
        const closed = matchTexMathEnd(trimmed, i, next, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i++;
      continue;
    }
    if (math && ch === "$") {
      let run = 1;
      while (trimmed[i + run] === "$") run++;
      if (!isInLiteralRange(i)) {
        const closed = matchTableDollarMathEnd(trimmed, i, run, mathState);
        if (closed !== -1) {
          i = closed;
          continue;
        }
      }
      i += run - 1;
      continue;
    }
    if (ch === "|") {
      cells.push(trimmed.slice(cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(trimmed.slice(cellStart));
  return cells;
}

function indexDollarMathClosers(text: string, singleLine: boolean): ReadonlyMap<number, number> {
  // A failed closer can still open math. Index the next run of each width before a barrier.
  const closers = new Map<number, number>();
  const previousRuns = new Map<number, number>();
  for (const { 0: marker, index } of text.matchAll(/\r\n?|\n|`|:\/\/|\\[^\r\n`:]|\$+/g)) {
    if (marker[0] === "$") {
      const previous = previousRuns.get(marker.length);
      if (previous !== undefined) closers.set(previous, index);
      previousRuns.set(marker.length, index);
    } else if (marker[0] === "\r" || marker[0] === "\n") {
      if (singleLine) previousRuns.clear();
      else previousRuns.delete(1);
    } else if (marker[0] !== "\\") {
      previousRuns.clear();
    }
  }
  return closers;
}

/**
 * Finds footnote references in body prose, skipping escapes, code spans, inline math, raw HTML
 * (tags, comments, processing instructions, CDATA, declarations), link destinations, and URI
 * autolinks; null `definedKeys` keeps every label.
 */
function extractFootnoteRefs(
  text: string,
  definedKeys: ReadonlySet<string> | null,
  math: boolean,
  tableCell = false,
): string[] {
  if (!text.includes("[^")) return [];
  const refs: string[] = [];
  let dollarMathClosers: ReadonlyMap<number, number> | undefined;
  let texMathState: Pick<TableMathScanState, "parenFailedUntil" | "bracketFailedUntil"> | undefined;
  const unclosedHtmlOpeners = new Set<string>();
  let lastCloseAngle: number | undefined;
  // Unmatched `[`; a `](` without one is literal text, not the start of a destination.
  let openBrackets = 0;
  let scanLink: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (math && (next === "(" || next === "[")) {
        texMathState ??= { parenFailedUntil: 0, bracketFailedUntil: 0 };
        const end = matchTexMathEnd(text, i, next, texMathState);
        if (end !== -1) {
          i = end;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      let j = i + ticks;
      let closed = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let run = 1;
          while (text[j + run] === "`") run++;
          if (run === ticks) {
            closed = j + run - 1;
            break;
          }
          j += run;
          continue;
        }
        j++;
      }
      if (closed !== -1) i = closed;
      else i += ticks - 1;
      continue;
    }
    if (math && ch === "$") {
      let run = 1;
      while (text[i + run] === "$") run++;
      const next = text[i + run];
      const openWhitespace = next === " " || next === "\t" || next === ",";
      if (next !== "\r" && next !== "\n" && (run > 1 || !openWhitespace)) {
        dollarMathClosers ??= indexDollarMathClosers(text, tableCell);
        const closer = dollarMathClosers.get(i);
        if (
          closer !== undefined &&
          isDollarMathCloser(text[closer - 1], text[closer + run], openWhitespace)
        ) {
          i = closer;
        }
      }
      i += run - 1;
      continue;
    }
    if (ch === "<") {
      let end = matchStickyAt(URI_AUTOLINK, text, i);
      if (end === -1) end = matchStickyAt(INLINE_HTML_TAG, text, i);
      if (end !== -1) {
        i = end - 1;
        continue;
      }
      const span = INLINE_HTML_SPANS.find(([open]) => text.startsWith(open, i));
      if (span && !unclosedHtmlOpeners.has(span[0])) {
        const close = text.indexOf(span[1], i + 2);
        if (close !== -1) {
          i = close + span[1].length - 1;
          continue;
        }
        unclosedHtmlOpeners.add(span[0]);
      }
      if (!span && i < (lastCloseAngle ??= text.lastIndexOf(">"))) {
        end = matchStickyAt(TABLE_HTML_DECLARATION, text, i);
        if (end !== -1) {
          i = end - 1;
          continue;
        }
      }
    }
    if (ch === "[" && text[i + 1] !== "^") openBrackets++;
    if (ch === "]" && openBrackets > 0) {
      openBrackets--;
      const dst = text[i + 1] === "(" && (scanLink ??= markdownLinkDestinationScanner(text))(i + 1);
      if (dst && (text[dst.hrefStart] !== "<" || text.slice(dst.hrefStart, dst.hrefEnd) === "<>")) {
        i = dst.end - 1;
        continue;
      }
    }
    if (ch === "[" && text[i + 1] === "^") {
      let j = i + 2;
      while (j < text.length) {
        const c = text[j]!;
        if (c === "\\") {
          const next = text[j + 1];
          if (next === undefined || next === "\n" || next === "\r") break;
          j += 2;
          continue;
        }
        if (c === "]" || c === "[" || /[ \t\n\r]/.test(c)) break;
        j++;
      }
      if (j > i + 2 && text[j] === "]") {
        const label = text.slice(i + 2, j);
        if (definedKeys === null || definedKeys.has(footnoteLabelKey(label))) refs.push(label);
        i = j;
      }
    }
  }
  return refs;
}

export interface MarkdownFootnotes {
  /** One-line stub definitions (`[^id]: .`) so body chunks resolve footnote references. */
  readonly stubs: string;
  /** Real footnote definitions in document order for the trailing footnotes section. */
  readonly definitions: string;
  /** Where each of `definitions` sits in the file, so edits made in the section reach the file. */
  readonly definitionSpans: readonly (readonly [offset: number, length: number])[];
  /** Referenced footnote labels in document order for each chunk (empty when a chunk has none). */
  readonly chunkRefs: readonly (readonly string[])[];
}

export interface SplitMarkdown {
  readonly chunks: readonly MarkdownChunk[];
  readonly definitions: string;
  readonly footnotes?: MarkdownFootnotes | undefined;
  /** Absent while the text is one piece. */
  readonly resume?: MarkdownSplitResume;
}

export interface SplitMarkdownOptions {
  readonly complete?: boolean;
  readonly footnoteMode?: MarkdownFootnoteMode;
  // Match the renderer: with math off, `$…$` and `\(…\)` are text and their footnotes render.
  readonly math?: boolean;
  // Web renders with remark-math, so it parses HTML flow with math too; mobile's md4c renderer does not.
  readonly mathHtmlBlocks?: boolean;
}

/**
 * Cuts Markdown into pieces of about `targetChars` at column-0 block starts; frontmatter stays in
 * the first piece. Unless the text is `complete`, its last line may still grow, so it is never a
 * cut. Link definitions are shared across pieces, and footnotes per `footnoteMode`. Duplicate
 * heading slugs restart per piece.
 */
export function splitMarkdown(
  text: string,
  targetChars = CHUNK_TARGET_CHARS,
  completeOrOptions: boolean | SplitMarkdownOptions = false,
  footnoteMode: MarkdownFootnoteMode = "shared",
  math = true,
  mathHtmlBlocks = false,
): SplitMarkdown {
  const complete =
    typeof completeOrOptions === "boolean"
      ? completeOrOptions
      : (completeOrOptions.complete ?? false);
  const resolvedFootnoteMode =
    typeof completeOrOptions === "boolean"
      ? footnoteMode
      : (completeOrOptions.footnoteMode ?? footnoteMode);
  const resolvedMath =
    typeof completeOrOptions === "boolean" ? math : (completeOrOptions.math ?? math);
  const resolvedMathHtmlBlocks =
    typeof completeOrOptions === "boolean"
      ? mathHtmlBlocks
      : (completeOrOptions.mathHtmlBlocks ?? mathHtmlBlocks);
  if (keepsWhole(text, resolvedFootnoteMode)) return wholeMarkdown(text);
  return scanMarkdown(
    text,
    targetChars,
    complete,
    [],
    "",
    initialResume(text, targetChars, resolvedFootnoteMode, resolvedMath, resolvedMathHtmlBlocks),
  );
}

function initialResume(
  text: string,
  targetChars: number,
  footnoteMode: MarkdownFootnoteMode,
  math = true,
  mathHtmlBlocks = false,
): MarkdownSplitResume {
  return {
    targetChars,
    textLength: 0,
    start: 0,
    linesBefore: 0,
    frontmatter: leadingFrontmatterLength(text),
    definitions: 0,
    definitionChars: 0,
    afterBlankLine: false,
    afterDefinition: false,
    afterHeading: false,
    omittedDefinitions: new Set(),
    sharedIdentifiers: new Set(),
    parseBudget: HTML_PARSE_BUDGET_CHARS,
    footnoteMode,
    math,
    mathHtmlBlocks,
    footnoteDefinitions: 0,
    footnoteChars: 0,
    footnoteCapExceeded: false,
    inFootnoteList: false,
  };
}

/**
 * `splitMarkdown(text, targetChars)` for a `text` that starts with the text `previous` was split
 * from. Rescans only from the start of `previous`'s last chunk and reuses every earlier chunk.
 */
export function extendMarkdownSplit(
  previous: SplitMarkdown,
  text: string,
  targetChars = CHUNK_TARGET_CHARS,
  complete = false,
  footnoteMode: MarkdownFootnoteMode = "shared",
  math = true,
  mathHtmlBlocks = false,
): SplitMarkdown {
  const resume = previous.resume;
  // Callers only append; these checks catch a shorter text, another piece size, or a lost resume.
  if (
    resume === undefined ||
    resume.targetChars !== targetChars ||
    resume.footnoteMode !== footnoteMode ||
    resume.math !== math ||
    resume.mathHtmlBlocks !== mathHtmlBlocks ||
    text.length < resume.textLength ||
    !endsLineBreak(text, resume.start) ||
    keepsWhole(text, footnoteMode)
  ) {
    return splitMarkdown(text, targetChars, complete, footnoteMode, math, mathHtmlBlocks);
  }
  // Frontmatter is settled once its closer or line cap lies before the last cut.
  const frontmatter =
    resume.frontmatter > 0 || resume.linesBefore > FRONTMATTER_MAX_LINES
      ? resume.frontmatter
      : leadingFrontmatterLength(text);
  if (frontmatter !== resume.frontmatter) {
    return splitMarkdown(text, targetChars, complete, footnoteMode, math, mathHtmlBlocks);
  }
  return scanMarkdown(
    text,
    targetChars,
    complete,
    previous.chunks.slice(0, -1),
    previous.definitions.slice(0, resume.definitions),
    resume,
  );
}

/** Whether a line break ends right before `start`, and a CR there is not half of a CRLF. */
function endsLineBreak(text: string, start: number): boolean {
  const code = text.charCodeAt(start - 1);
  return code === 10 || (code === 13 && text.charCodeAt(start) !== 10);
}

function keepsWhole(text: string, footnoteMode: MarkdownFootnoteMode): boolean {
  return (
    footnoteMode === "whole" &&
    text.length <= LARGE_MARKDOWN_CHUNK_MAX_CHARS &&
    FOOTNOTE_DEFINITION.test(text)
  );
}

// A bare CR ends a line too; CRLF lines keep their `\r`, which the patterns here allow.
function nextLineBreak(text: string, from: number): number {
  for (let at = from; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 10 || (code === 13 && text.charCodeAt(at + 1) !== 10)) return at;
  }
  return text.length;
}

/** The lines of `text` from `start`, each ending at a one-character line break. */
function splitLines(text: string, start: number): string[] {
  const body = start > 0 ? text.slice(start) : text;
  if (!body.includes("\r")) return body.split("\n");
  const lines: string[] = [];
  for (let at = 0; at <= body.length;) {
    const end = nextLineBreak(body, at);
    lines.push(body.slice(at, end));
    at = end + 1;
  }
  return lines;
}

/** The piece from `start` to the line break before `next`, which is the text's end past it. */
function markdownPiece(text: string, start: number, next: number, lines: number): MarkdownChunk {
  if (next > text.length) return { text: text.slice(start), lines };
  const separator = text[next - 1];
  const piece = { text: text.slice(start, next - 1), lines };
  return separator === "\n" || separator === "\r" ? { ...piece, separator } : piece;
}

/** The source of split pieces, with each piece's own line break between them. */
export function joinMarkdownChunks(chunks: readonly MarkdownChunk[]): string {
  return chunks
    .map((chunk, index) =>
      index + 1 < chunks.length ? `${chunk.text}${chunk.separator ?? "\n"}` : chunk.text,
    )
    .join("");
}

function wholeMarkdown(text: string): SplitMarkdown {
  return { chunks: [{ text, lines: splitLines(text, 0).length }], definitions: "" };
}

function scanMarkdown(
  text: string,
  targetChars: number,
  complete: boolean,
  chunks: MarkdownChunk[],
  definitionsBefore: string,
  from: MarkdownSplitResume,
  // Only markdownFlowLineLookup passes it; the split itself never reads it.
  knownLines?: Map<number, FlowLineKind>,
): SplitMarkdown {
  const { frontmatter, math, mathHtmlBlocks } = from;
  const definitions = definitionsBefore ? [definitionsBefore] : [];
  let definitionsLength = definitionsBefore.length;
  let { afterBlankLine, afterHeading, definitionChars } = from;
  const omittedDefinitions = new Set(from.omittedDefinitions);
  const sharedIdentifiers = new Set(from.sharedIdentifiers);
  // Later copies of a label cannot change where its references go, so only the first is shared.
  const shareDefinition = (definition: { text?: string; identifier: string }) => {
    if (sharedIdentifiers.has(definition.identifier)) return;
    if (omittedDefinitions.has(definition.identifier)) return;
    if (
      definition.text !== undefined &&
      definitionChars + definition.text.length < SHARED_DEFINITIONS_MAX_CHARS
    ) {
      sharedIdentifiers.add(definition.identifier);
      definitions.push(definition.text);
      definitionsLength += (definitionsLength > 0 ? 1 : 0) + definition.text.length;
      definitionChars += definition.text.length + 1;
    } else {
      omittedDefinitions.add(definition.identifier);
    }
  };
  // The local index of the last line of the latest definition; -1 makes line 0 follow one.
  let definitionEnd = from.afterDefinition ? -1 : -2;
  let pendingDefinitions: ReturnType<typeof readLinkDefinitions> | undefined;
  // A cut line always resets the flow, so a resumed scan starts a fresh one.
  let ambiguousHtml = false;
  let flowStart = 0;
  let parsedThrough = 0;
  let htmlStarts: Set<number> | undefined;
  let flowDefinitions: Set<number> | undefined;
  let parseBudget = from.parseBudget;
  let afterClosedBlock = false;
  let afterPlainProse = false;
  // No quote or list started before this line is still open.
  let containerBoundary = 0;
  // Content column of a list item whose fence closed, so its later lines stay in one container.
  let closedListFenceIndent = 0;
  const resetFlow = (start: number, closesContainers = true) => {
    if (closesContainers) {
      containerBoundary = start;
      closedListFenceIndent = 0;
    }
    flowStart = start;
    parsedThrough = start;
    htmlStarts = undefined;
    flowDefinitions = undefined;
  };
  let resume = from.start > 0 ? from : undefined;
  let pieceStart = from.start;
  let pieceLines = 0;
  let chars = 0;
  let closes: ((line: string) => boolean) | null = null;
  let displayMathStart = -1;
  // The content column of the block (list fence or indented code) `closes` tracks; 0 outside.
  let blockIndent = 0;
  let openedStandaloneBlock = false;
  // A cut line is outside every list and paragraph, so a resumed scan starts with neither.
  // The outermost list item's content column; a line indented less is outside every item.
  let listContentIndent = Infinity;
  const nestedListIndents: number[] = [];
  let emptyListItem = false;
  let paragraphOpen = false;
  let inTable = false;
  let previousIndent = 0;
  // Prose after a quote line may be its lazy continuation, which an underline cannot end.
  let afterQuote = false;
  // A quoted heading, break or fence leaves no paragraph for the next line to continue.
  let afterClosedQuoteLeaf = false;
  // The quote depth of the previous line when it was quoted paragraph text a setext underline can end.
  let afterQuotedTextDepth = 0;
  // List items inside a quote own its later lines, so their underlines are not quoted headings.
  let afterQuotedList = false;
  // A quoted paragraph that opens with a link definition never becomes setext heading content.
  let afterQuotedDefinition = false;
  // A `$$` inside a quoted fence is code; a shallower quote line ends the fence with its quote.
  let quotedFence: { marker: string; depth: number } | undefined;
  // Remark-math's quoted `$$` can turn the quoted lines after it into paragraph text.
  let quotedMath = false;
  // A cut needs no open wrapper, so a resumed scan starts with none.
  let openWrappers = 0;
  let wrapperStart = 0;
  // The last cut an open wrapper held back, which a piece too large to render falls back to.
  let held: {
    line: number;
    index: number;
    definitionCount: number;
    resume: MarkdownSplitResume;
  } | null = null;
  // The kind of line whose comment is still open; it does not continue into another kind.
  let commentIn: "html" | "text" | null = null;
  let inCommentBlock = false;
  let offset = from.start;
  let linesBefore = from.linesBefore;
  const textLines = splitLines(text, from.start);
  // Lines from this index on may still grow, so they are not cuts.
  const wholeLines = complete ? textLines.length : textLines.length - 1;
  // A cut line ends any footnote definition and indented code, so a resumed scan is outside both.
  const sharedFootnotes = from.footnoteMode === "shared";
  const capturedFootnotes = from.capturedFootnotes?.slice(0, from.footnoteDefinitions) ?? [];
  const seenFootnoteKeys = new Set(capturedFootnotes.map(({ label }) => footnoteLabelKey(label)));
  let { footnoteChars, footnoteCapExceeded, inFootnoteList } = from;
  let inIndentedCode = false;
  let inFootnoteDef = false;
  let activeFootnote: { label: string; offset: number; lines: string[] } | null = null;
  // A definition inside a quote or list ends where the parser ends it, as their content can be any block.
  let containedFootnoteEnd = -1;
  let containedFootnotes = new Map<number, number>();
  let containedFootnotesParsedThrough = -1;
  let containedFootnotesSkipped = false;
  let containedLinks = new Map<number, { text?: string; identifier: string }>();
  let containedLinksParsedThrough = -1;
  let pendingFootnoteBlanks: string[] = [];
  let footnoteParagraphOpen = false;
  const charsBetween = (start: number, endExclusive: number, limit = Infinity) => {
    let total = 0;
    for (let i = start; i < endExclusive; i++) {
      total += textLines[i]!.length + 1;
      if (total > limit) return total;
    }
    return total;
  };
  // Ends a container's lines; past `beforeCap` plus the cap, `capped` says a line was left out.
  const containerEnd = (fromIndex: number, beforeCap: number) => {
    let end = fromIndex + 1;
    let spanChars = textLines[fromIndex]!.length;
    while (end < textLines.length) {
      let next = end;
      let addedChars = 0;
      while (next < textLines.length && BLANK_LINE.test(textLines[next]!)) {
        addedChars += textLines[next]!.length + 1;
        next++;
      }
      const nextLine = textLines[next];
      if (nextLine === undefined) break;
      if (next === end) {
        if (
          !CONTAINER_MARKERS.test(nextLine) &&
          !INLINE_MATH_LINE.test(nextLine) &&
          opensNonParagraph(nextLine, math)
        )
          break;
      } else if (!(CONTAINER_MARKERS.test(nextLine) || /^[ \t]/.test(nextLine))) {
        // After blank lines only indented or container lines can continue it.
        break;
      }
      const nextSpanChars = spanChars + addedChars + 1 + nextLine.length;
      if (beforeCap + nextSpanChars > SHARED_FOOTNOTES_MAX_CHARS) {
        return { end, capped: next === end, spanChars };
      }
      spanChars = nextSpanChars;
      end = next + 1;
    }
    return { end, capped: false, spanChars };
  };
  // Definitions nested in containers are found by parsing the container, as the line scan cannot.
  const shareContainedLinkAt = (lineIndex: number, mayParse: boolean) => {
    const line = textLines[lineIndex]!;
    if (
      mayParse &&
      lineIndex > containedLinksParsedThrough &&
      definitionChars < SHARED_DEFINITIONS_MAX_CHARS &&
      line.includes("[") &&
      !LINK_DEFINITION_START.test(line) &&
      CONTAINED_PREFIX.exec(line)![0].length > 0
    ) {
      const label = definitionLabel(textLines, lineIndex, containedContent);
      if (label !== undefined) {
        containedLinksParsedThrough = lineIndex;
        containedLinks = new Map();
        const start = containerBoundary;
        const beforeChars = charsBetween(start, lineIndex, SHARED_FOOTNOTES_MAX_CHARS + 1);
        const { end, capped } =
          beforeChars > SHARED_FOOTNOTES_MAX_CHARS
            ? { end: lineIndex + 1, capped: false }
            : containerEnd(lineIndex, beforeChars);
        // Past the cap the container's start is unknown, so its definitions stay local.
        const found =
          beforeChars > SHARED_FOOTNOTES_MAX_CHARS
            ? undefined
            : readContainedLinks(textLines.slice(start, end), start);
        for (const [first, definition] of found ?? []) {
          // A cut window may have left out the title on the line after the definition.
          const complete =
            !capped ||
            definition.title ||
            !LINK_TITLE_START.test(containedContent(textLines[definition.end + 1] ?? ""));
          containedLinks.set(first, complete ? definition : { identifier: definition.identifier });
        }
        if (found) containedLinksParsedThrough = Math.max(lineIndex, capped ? end - 2 : end - 1);
        if (!found?.has(lineIndex) && (capped || !found)) {
          // Unknown here, so a later copy of the label must not be shared in its place.
          containedLinks.set(lineIndex, { identifier: footnoteLabelKey(label).toLowerCase() });
        }
      }
    }
    const link = containedLinks.get(lineIndex);
    if (link) shareDefinition(link);
  };
  // 0 not prose, 1 paragraph text, 2 heading or break, 3 list item or quote opener, 4 table row.
  const bodyLines = sharedFootnotes ? new Uint8Array(textLines.length) : null;
  let pieceStartIndex = 0;
  const finishFootnoteDef = () => {
    if (activeFootnote !== null && !footnoteCapExceeded) {
      const block = activeFootnote.lines.join("\n").trimEnd();
      if (footnoteChars + block.length < SHARED_FOOTNOTES_MAX_CHARS) {
        capturedFootnotes.push({
          label: activeFootnote.label,
          text: block,
          offset: activeFootnote.offset,
        });
        footnoteChars += block.length + 2;
      } else {
        footnoteCapExceeded = true;
      }
    }
    inFootnoteDef = false;
    footnoteParagraphOpen = false;
    activeFootnote = null;
    containedFootnoteEnd = -1;
    pendingFootnoteBlanks = [];
  };
  // A blank line or an indented one stays in an open footnote; another line ends it.
  const continueFootnote = (line: string): "kept" | "ended" | "interrupted" => {
    if (BLANK_LINE.test(line)) {
      pendingFootnoteBlanks.push(line);
      return "kept";
    }
    if (pendingFootnoteBlanks.length > 0) {
      if (!FOOTNOTE_CONTINUATION_INDENT.test(line)) {
        finishFootnoteDef();
        return "ended";
      }
      activeFootnote?.lines.push(...pendingFootnoteBlanks, line);
      pendingFootnoteBlanks = [];
      footnoteParagraphOpen = opensFootnoteParagraph(line, math);
      return "kept";
    }
    if (FOOTNOTE_CONTINUATION_INDENT.test(line)) {
      activeFootnote?.lines.push(line);
      footnoteParagraphOpen = opensFootnoteParagraph(line, math);
      return "kept";
    }
    if (!interruptsFootnoteDefinition(line, math, footnoteParagraphOpen)) {
      activeFootnote?.lines.push(line);
      return "kept";
    }
    finishFootnoteDef();
    return "interrupted";
  };
  const withFootnoteRefs = (piece: MarkdownChunk, start: number, end: number): MarkdownChunk => {
    if (bodyLines === null || !piece.text.includes("[^")) return piece;
    // Oversized chunks display as source, so their references have no anchors.
    if (piece.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) return piece;
    const refs: string[] = [];
    let block: string[] = [];
    const flush = () => {
      if (block.length === 0) return;
      refs.push(...extractFootnoteRefs(block.join("\n"), null, math));
      block = [];
    };
    let tableColumns = 0;
    for (let at = start; at < end; at++) {
      if (bodyLines[at] === 4) {
        flush();
        const cells = splitTableCells(textLines[at]!, math);
        if (at === start || bodyLines[at - 1] !== 4) tableColumns = cells.length;
        for (const cell of cells.slice(0, tableColumns))
          refs.push(...extractFootnoteRefs(cell, null, math, true));
        continue;
      }
      // Headings and breaks stand alone; a list item or quote ends the paragraph before it
      // but its own text can run on, so code spans cannot pair across these boundaries.
      if (bodyLines[at] === 2 || bodyLines[at] === 3) flush();
      if (bodyLines[at]) block.push(textLines[at]!);
      if (bodyLines[at] === 0 || bodyLines[at] === 2) flush();
    }
    flush();
    return refs.length > 0 ? { ...piece, footnoteRefs: refs } : piece;
  };
  for (let index = 0; index < textLines.length; index++) {
    const sourceLine = textLines[index] ?? "";
    const line = knownLines && offset === 0 ? sourceLine.replace(/^\uFEFF/u, "") : sourceLine;
    const inFrontmatter = offset < frontmatter;
    const blank = BLANK_LINE.test(line);
    const whitespace = /^[ \t]*/.exec(line)![0];
    const indent = indentationColumn(whitespace);
    const afterEmptyListItem =
      emptyListItem && !blank && indent < (nestedListIndents.at(-1) ?? listContentIndent);
    if (emptyListItem) {
      const itemIndent = nestedListIndents.at(-1) ?? listContentIndent;
      if (blank || indent < itemIndent) {
        if (nestedListIndents.length) nestedListIndents.pop();
        else listContentIndent = Infinity;
      }
      emptyListItem = false;
    }
    const continued = whitespace.includes("\t")
      ? " ".repeat(indent) + line.slice(whitespace.length)
      : line;
    if (closes && blockIndent && !blank && indent < blockIndent) {
      closes = null;
      displayMathStart = -1;
      blockIndent = 0;
      afterHeading = true;
      resetFlow(index);
    }
    const blockBefore = closes;
    const dedented = indent < listContentIndent;
    let handledAsFootnote = false;
    let skippedContainedFootnote = false;
    let interruptedFootnote = false;
    let closedBlock = false;
    let plainProse = false;
    let closedQuoteLeaf = false;
    let quotedTextDepth = 0;
    let quotedList = false;
    let quotedDefinition = false;
    let setextHeading = false;
    if (!inFrontmatter) {
      // A block at the margin after a blank line closes every quote and list.
      if (
        index > 0 &&
        BLANK_LINE.test(textLines[index - 1]!) &&
        /^[^\s>]/.test(line) &&
        !CONTAINER_MARKERS.test(line)
      ) {
        containerBoundary = index;
        closedListFenceIndent = 0;
      } else if (closedListFenceIndent > 0 && !blank && indent < closedListFenceIndent) {
        // An outdented block has left the item; a closed fence leaves no paragraph to continue lazily.
        containerBoundary = index;
        closedListFenceIndent = 0;
      }
      shareContainedLinkAt(index, closes === null && index > definitionEnd);
    }
    if (bodyLines !== null) bodyLines[index] = 0;
    if (inFootnoteDef && !inFrontmatter && closes === null && index > definitionEnd) {
      if (containedFootnoteEnd >= 0) {
        if (index <= containedFootnoteEnd) {
          activeFootnote?.lines.push(line);
          handledAsFootnote = true;
        } else {
          finishFootnoteDef();
        }
      } else {
        const step = continueFootnote(line);
        handledAsFootnote = step === "kept";
        interruptedFootnote = step === "interrupted";
      }
    }
    if (inFrontmatter) {
      // Masked to blank lines, so nothing inside is a cut, a block or a definition.
      openedStandaloneBlock = false;
    } else if (closes !== null) {
      // After a blank line the lines are separate blocks (code, lists), not one paragraph.
      if (blank) displayMathStart = -1;
      if (closes(continued)) {
        if (displayMathStart >= 0 && bodyLines !== null && INLINE_MATH_CLOSE.test(continued)) {
          for (let i = displayMathStart; i <= index; i++) {
            const candidate = textLines[i]!;
            if (!BLANK_LINE.test(candidate)) {
              bodyLines[i] = ATX_HEADING.test(candidate) ? 2 : 1;
            }
          }
        }
        // A fence closed inside a list item leaves the item open.
        const itemIndent = blockIndent;
        closes = null;
        displayMathStart = -1;
        blockIndent = 0;
        closedBlock = true;
        resetFlow(index + 1, itemIndent === 0);
        if (itemIndent > 0) closedListFenceIndent = itemIndent;
      } else if (
        knownLines &&
        !ambiguousHtml &&
        openWrappers === 0 &&
        closes === neverCloses &&
        dedented &&
        !blank
      ) {
        knownLines.set(index + 1, "indented-code");
      }
    } else if (index > definitionEnd && !handledAsFootnote) {
      // The last line may still be growing; "1" can become "1. item" and "#" "#tag".
      if (openWrappers > 0 && chars - wrapperStart >= WRAPPED_MAX_CHARS) openWrappers = 0;
      const startsDedentedBlock =
        dedented && !blank && (offset === 0 || afterBlankLine || afterHeading || afterClosedBlock);
      // Outside an open container, four columns at a block boundary start indented code.
      if (
        knownLines &&
        !ambiguousHtml &&
        openWrappers === 0 &&
        indent >= 4 &&
        !blank &&
        (startsDedentedBlock || knownLines.get(index) === "indented-code")
      ) {
        knownLines.set(index + 1, "indented-code");
      }
      const cutPoint =
        !ambiguousHtml &&
        pieceLines > 0 &&
        index < wholeLines &&
        chars >= targetChars &&
        ((line.startsWith("#") && ATX_HEADING.test(line)) ||
          (afterBlankLine &&
            ((BLOCK_START.test(line) && !LIST_ITEM.test(line)) || WRAPPER_START.test(line))) ||
          (knownLines !== undefined && startsDedentedBlock));
      if (cutPoint) {
        const at: MarkdownSplitResume = {
          targetChars,
          textLength: 0,
          start: offset,
          linesBefore,
          frontmatter,
          definitions: definitionsLength,
          definitionChars,
          afterBlankLine,
          afterDefinition: index === definitionEnd + 1,
          afterHeading,
          omittedDefinitions: new Set(omittedDefinitions),
          sharedIdentifiers: new Set(sharedIdentifiers),
          parseBudget,
          footnoteMode: from.footnoteMode,
          math,
          mathHtmlBlocks,
          footnoteDefinitions: capturedFootnotes.length,
          footnoteChars,
          footnoteCapExceeded,
          inFootnoteList,
        };
        if (openWrappers === 0) {
          chunks.push(
            withFootnoteRefs(
              markdownPiece(text, pieceStart, offset, pieceLines),
              pieceStartIndex,
              index,
            ),
          );
          resume = at;
          pieceStart = offset;
          pieceStartIndex = index;
          pieceLines = 0;
          chars = 0;
          held = null;
        } else {
          held = { line: pieceLines, index, definitionCount: definitions.length, resume: at };
        }
      }
      if (bodyLines !== null && !blank) {
        if (!(inFootnoteList ? BODY_CODE_INDENT : FOOTNOTE_CONTINUATION_INDENT).test(line)) {
          inIndentedCode = false;
          inFootnoteList = LIST_ITEM_START.test(line) || (inFootnoteList && !afterBlankLine);
        } else if (!inFootnoteList && (offset === 0 || afterBlankLine || afterHeading)) {
          inIndentedCode = true;
        }
      }
      const mayStartFootnote = bodyLines !== null && line.includes("[^");
      const containerMarkers = mayStartFootnote ? CONTAINER_MARKERS.exec(line)?.[0] : undefined;
      let footnoteStart = mayStartFootnote ? FOOTNOTE_DEFINITION_START.exec(line) : null;
      // A definition indented past three spaces can still open at a wide list item's content column.
      const listedFootnote =
        mayStartFootnote &&
        !footnoteStart &&
        !containerMarkers &&
        !dedented &&
        FOOTNOTE_DEFINITION_START.test(line.slice(whitespace.length));
      const containedStart = containerMarkers?.length ?? (listedFootnote ? whitespace.length : -1);
      let footnoteLine = line;
      let footnoteOffset = offset;
      if (containedStart >= 0 && FOOTNOTE_DEFINITION_START.test(line.slice(containedStart))) {
        if (index > containedFootnotesParsedThrough) {
          // Parse this container's lines once; past the cap its definitions stay local.
          const { end, capped, spanChars } = containerEnd(index, 0);
          // The container may continue lines above it, but a long paragraph above cannot be inside it.
          let start = flowStart;
          let totalChars = spanChars;
          if (listedFootnote) {
            // The flow restarts after blank lines, so walk back to the item's own lines.
            start = index;
            while (
              start > 0 &&
              /^(?:[ \t]|\r?$)|^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/.test(textLines[start - 1]!) &&
              totalChars + textLines[start - 1]!.length + 1 <= SHARED_FOOTNOTES_MAX_CHARS
            ) {
              start--;
              totalChars += textLines[start]!.length + 1;
            }
          } else {
            for (let i = flowStart; i < index; i++) totalChars += textLines[i]!.length + 1;
            if (totalChars > SHARED_FOOTNOTES_MAX_CHARS) {
              start = index;
              totalChars = spanChars;
              while (start > flowStart && CONTAINER_MARKERS.test(textLines[start - 1]!)) {
                start--;
                totalChars += textLines[start]!.length + 1;
              }
            }
          }
          containedFootnotesSkipped = capped || totalChars > SHARED_FOOTNOTES_MAX_CHARS;
          containedFootnotes = containedFootnotesSkipped
            ? new Map()
            : readContainedFootnotes(textLines.slice(start, end), start);
          containedFootnotesParsedThrough = end - 1;
        }
        const containedEnd = containedFootnotes.get(index);
        if (containedEnd !== undefined) {
          footnoteStart = FOOTNOTE_DEFINITION_START.exec(line.slice(containedStart));
          containedFootnoteEnd = containedEnd;
          // Rebuild the item around the definition so its later lines keep their meaning.
          // The definition goes on the line after an empty item so its extra indent survives.
          if (listedFootnote) {
            const itemColumn = nestedListIndents.findLast((column) => column <= indent);
            const opener = `${emptyListItemOpener(Math.max(itemColumn ?? listContentIndent, indent - 3))}\n`;
            footnoteLine = opener + " ".repeat(indent) + line.slice(whitespace.length);
            // Shift the span so offsets past the rebuilt indent still map to the file.
            footnoteOffset -= opener.length + indent - whitespace.length;
          }
        }
        skippedContainedFootnote = containedFootnotesSkipped;
      }
      if (footnoteStart) {
        const label = footnoteStart[1]!;
        const key = footnoteLabelKey(label);
        inFootnoteDef = true;
        footnoteParagraphOpen = opensFootnoteParagraph(
          footnoteStart.input.slice(footnoteStart[0].length),
          math,
        );
        activeFootnote = null;
        if (!seenFootnoteKeys.has(key)) {
          seenFootnoteKeys.add(key);
          activeFootnote = { label, offset: footnoteOffset, lines: [footnoteLine] };
        }
        pendingFootnoteBlanks = [];
        if (dedented) {
          listContentIndent = Infinity;
          nestedListIndents.length = 0;
        }
        paragraphOpen = false;
        afterQuote = false;
        openedStandaloneBlock = false;
        handledAsFootnote = true;
      } else {
        const afterStandaloneBlock = afterHeading && openedStandaloneBlock && dedented;
        const thematicBreak = THEMATIC_BREAK.test(line);
        // Find the item this line can continue without dropping deeper items on lazy prose.
        let survivingItems = dedented ? 0 : nestedListIndents.length;
        for (let start = 0; start < survivingItems;) {
          const middle = Math.floor((start + survivingItems) / 2);
          if (nestedListIndents[middle]! <= indent) start = middle + 1;
          else survivingItems = middle;
        }
        const contentColumn = dedented
          ? 0
          : (nestedListIndents[survivingItems - 1] ?? listContentIndent);
        const canStartBlock = indent - contentColumn <= 3;
        const content = canStartBlock ? line.slice(whitespace.length) : "";
        const staysInContainer =
          listContentIndent === Infinity ||
          (!dedented && survivingItems === nestedListIndents.length);
        const startsTable: boolean =
          !(inTable || afterQuote) &&
          paragraphOpen &&
          staysInContainer &&
          previousIndent - contentColumn <= 3 &&
          (content.includes("|") || content.includes(":")) &&
          TABLE_DELIMITER.test(content) &&
          splitTableCells(textLines[index - 1] ?? "", math).length ===
            splitTableCells(content, math).length;
        const continuesTable: boolean =
          paragraphOpen && staysInContainer && (inTable || startsTable);
        // An underline below a table row or a list item's lazy continuation is just text.
        setextHeading =
          !ambiguousHtml &&
          paragraphOpen &&
          !continuesTable &&
          !afterQuote &&
          listContentIndent === Infinity &&
          SETEXT_UNDERLINE.test(line);
        const item = thematicBreak ? null : LIST_ITEM.exec(content);
        const marker = item?.[1];
        let itemContent = item ? content.slice(item[0].length) : "";
        const itemIsEmpty = BLANK_LINE.test(itemContent);
        const opensItem: boolean =
          item !== null &&
          (!paragraphOpen ||
            (dedented && listContentIndent !== Infinity) ||
            survivingItems < nestedListIndents.length ||
            (afterQuote && !BLOCK_QUOTE.test(line)) ||
            (!itemIsEmpty && (!/^\d/.test(marker!) || /^1[.)]$/.test(marker!))));
        if (
          survivingItems < nestedListIndents.length &&
          !blank &&
          (opensItem || !paragraphOpen || afterBlankLine || opensNonParagraph(content, math))
        ) {
          // Lazy paragraph continuation can be outdented without ending the nested item.
          nestedListIndents.length = survivingItems;
        }
        let startsIndentedCode = false;
        let itemFenceIndent = 0;
        if (item && opensItem) {
          const interruptsProse = paragraphOpen && listContentIndent === Infinity;
          const markerEnd = indent + item[1]!.length;
          const paddedColumn = indentationColumn(item[2]!, markerEnd);
          emptyListItem = itemIsEmpty;
          // Empty items and items starting with indented code use one column of padding.
          startsIndentedCode = paddedColumn - markerEnd > 4;
          const itemIndent = itemIsEmpty || startsIndentedCode ? markerEnd + 1 : paddedColumn;
          if (dedented) {
            listContentIndent = itemIndent;
          } else {
            nestedListIndents.push(itemIndent);
          }
          if (!startsIndentedCode) {
            itemFenceIndent = paddedColumn;
            let nestedMarkerEnd = 0;
            let nestedMarkerColumn = 0;
            for (const [matched, nestedMarker, padding] of itemContent.matchAll(
              NESTED_LIST_MARKER,
            )) {
              // A trailing empty marker stays as paragraph text when the list interrupts prose.
              if (
                interruptsProse &&
                BLANK_LINE.test(itemContent.slice(nestedMarkerEnd + matched.length))
              )
                break;
              nestedMarkerEnd += matched.length;
              nestedMarkerColumn = itemFenceIndent + nestedMarker!.length;
              itemFenceIndent = indentationColumn(padding!, nestedMarkerColumn);
              nestedListIndents.push(itemFenceIndent);
            }
            itemContent = itemContent.slice(nestedMarkerEnd);
            if (nestedMarkerEnd && BLANK_LINE.test(itemContent)) {
              emptyListItem = true;
              nestedListIndents[nestedListIndents.length - 1] = nestedMarkerColumn + 1;
            }
          }
        } else if (
          dedented &&
          !blank &&
          (!paragraphOpen ||
            afterBlankLine ||
            afterStandaloneBlock ||
            opensNonParagraph(line, math))
        ) {
          // Dedented prose can still be a lazy continuation until a block boundary.
          listContentIndent = Infinity;
          nestedListIndents.length = 0;
        }
        const fenceIndent = itemFenceIndent || contentColumn;
        const fenceContent = itemFenceIndent
          ? itemContent
          : indent >= fenceIndent
            ? continued.slice(fenceIndent)
            : "";
        const listCloser =
          fenceIndent &&
          (FENCE_OPEN.test(fenceContent) ||
            TEXT_SPANNING_BLOCKS.some(([open]) => open.test(fenceContent)))
            ? blockCloser(fenceContent, math)
            : null;
        const indentedCode: boolean =
          !canStartBlock &&
          !blank &&
          (continuesTable ||
            (!paragraphOpen &&
              (contentColumn > 0 ||
                offset === 0 ||
                afterBlankLine ||
                afterHeading ||
                afterClosedBlock)));
        // Indented code has no closing marker. Reprocess the first dedented line outside it.
        blockIndent = indentedCode ? contentColumn + 4 : listCloser ? fenceIndent : 0;
        const closer: ReturnType<typeof blockCloser> = indentedCode
          ? neverCloses
          : listCloser
            ? (next: string) => listCloser(next.slice(fenceIndent))
            : blockCloser(line, math);
        openedStandaloneBlock =
          Boolean(listCloser) ||
          (FENCE_OPEN.test(line) && (dedented || /^ ?[`~]/.test(line))) ||
          TEXT_SPANNING_BLOCKS.some(([open]) => open.test(line));
        closes = closer ?? null;
        displayMathStart =
          !indentedCode && !listCloser && closes !== null && DISPLAY_MATH_OPEN.test(line)
            ? index
            : -1;
        closedBlock = closer === null;
        if (
          closer === null ||
          setextHeading ||
          ATX_HEADING.test(line) ||
          THEMATIC_BREAK.test(line)
        ) {
          resetFlow(index + 1);
        } else if (closer === undefined && HTML_STANDALONE_TAG.test(line)) {
          // Type-7 HTML cannot interrupt prose. Keep ambiguous tags beyond the parse
          // budget with their following lines, as a cut could expose literal HTML as Markdown.
          if (htmlStarts === undefined && index > flowStart) {
            let end = flowStart;
            let flowChars = 0;
            const maxChars = Math.min(HTML_FLOW_MAX_CHARS, parseBudget);
            for (; end < textLines.length; end++) {
              const next = textLines[end]!;
              flowChars += next.length + 1;
              if (flowChars > maxChars || BLANK_LINE.test(next)) break;
              // Include the boundary line, which can end a lazy container continuation.
              if (
                ATX_HEADING.test(next) ||
                THEMATIC_BREAK.test(next) ||
                blockCloser(next, math) !== undefined
              ) {
                end++;
                break;
              }
            }
            parsedThrough = end;
            htmlStarts = new Set();
            flowDefinitions = new Set();
            if (index < end) {
              const flowText = textLines.slice(flowStart, end).join("\n");
              parseBudget -= flowText.length;
              const markers = flowLineMarkers(flowText, mathHtmlBlocks && math);
              for (const startLine of markers.htmlStarts) htmlStarts.add(flowStart + startLine);
              for (const startLine of markers.definitionStarts) {
                flowDefinitions.add(flowStart + startLine);
              }
            }
          }
          if (index === flowStart || htmlStarts?.has(index)) closes = closesAtBlankLine;
          else if (index >= parsedThrough) ambiguousHtml = true;
        }
        if (knownLines && !ambiguousHtml && openWrappers === 0 && dedented && closes === null) {
          // An ordered list can interrupt a paragraph only when it starts at 1.
          if (afterPlainProse && item && !opensItem) knownLines.set(index + 1, "paragraph");
          if (afterPlainProse && SETEXT_EQUALS.test(line)) closedBlock = true;
          plainProse = !item && (startsDedentedBlock || afterPlainProse) && PLAIN_PROSE.test(line);
        }
        // A definition cannot interrupt a paragraph, so it follows a blank line, a heading,
        // a closing code fence or another definition.
        let startsDefinition = false;
        if (
          !ambiguousHtml &&
          (offset === 0 ||
            afterEmptyListItem ||
            flowDefinitions?.has(index) ||
            afterBlankLine ||
            index === definitionEnd + 1 ||
            afterHeading ||
            (afterClosedQuoteLeaf && !BLOCK_QUOTE.test(line)) ||
            interruptedFootnote)
        ) {
          let definition = pendingDefinitions?.get(index);
          if (!definition && definitionChars < SHARED_DEFINITIONS_MAX_CHARS) {
            definition = readOneLineDefinition(textLines, index);
            if (!definition && hasDefinitionLabel(textLines, index)) {
              pendingDefinitions = readLinkDefinitions(textLines, index, math && mathHtmlBlocks);
              definition = pendingDefinitions.get(index);
            }
          }
          if (definition) {
            startsDefinition = true;
            definitionEnd = definition.end;
            shareDefinition(definition);
          }
        }
        paragraphOpen =
          !blank &&
          !startsDefinition &&
          !setextHeading &&
          !(paragraphOpen && !dedented && SETEXT_UNDERLINE.test(content)) &&
          closes === null &&
          (canStartBlock || paragraphOpen) &&
          (item && opensItem
            ? !BLANK_LINE.test(itemContent) &&
              !startsIndentedCode &&
              !opensNonParagraph(itemContent, math)
            : !opensNonParagraph(line, math));
        inTable = continuesTable && paragraphOpen && !item;
        // Later `>` lines continue the quote's paragraph; only the first one interrupts.
        const opensQuote = BLOCK_QUOTE.test(line) && !afterQuote;
        afterQuote =
          BLOCK_QUOTE.test(line) || (afterQuote && paragraphOpen && !(item && opensItem));
        const quoted = QUOTE_MARKERS.exec(line)?.[0];
        const quotedContent = quoted === undefined ? "" : line.slice(quoted.length);
        const depth = quoted?.split(">").length ?? 0;
        const inQuotedFence = quotedFence?.depth === depth;
        if (quotedFence?.depth === depth) {
          const closer = QUOTED_FENCE_CLOSE.exec(quotedContent)?.[1];
          if (
            closer !== undefined &&
            closer[0] === quotedFence.marker[0] &&
            closer.length >= quotedFence.marker.length
          ) {
            quotedFence = undefined;
          }
        } else if (quoted === undefined) {
          quotedFence = undefined;
          quotedMath = false;
        } else {
          const marker = FENCE_OPEN.exec(quotedContent)?.[1];
          quotedFence = marker === undefined ? undefined : { marker, depth };
          quotedMath ||= math && DISPLAY_MATH_OPEN.test(quotedContent);
        }
        const quotedProse =
          quoted !== undefined && !inQuotedFence && !quotedMath && !BLANK_LINE.test(quotedContent);
        closedQuoteLeaf =
          quoted !== undefined &&
          !quotedMath &&
          (ATX_HEADING.test(quotedContent) ||
            THEMATIC_BREAK.test(quotedContent) ||
            FENCE_OPEN.test(quotedContent) ||
            (quotedProse &&
              depth === afterQuotedTextDepth &&
              SETEXT_UNDERLINE.test(quotedContent)));
        const lazyQuoteLine =
          quoted === undefined &&
          afterQuote &&
          !BLANK_LINE.test(line) &&
          !LIST_ITEM.test(line) &&
          !opensNonParagraph(line, math);
        quotedList =
          quoted === undefined
            ? lazyQuoteLine && afterQuotedList
            : afterQuotedList || LIST_ITEM.test(quotedContent);
        const quotedParagraphLine =
          quotedProse &&
          !closedQuoteLeaf &&
          !quotedList &&
          (depth === afterQuotedTextDepth || !INDENTED_CODE.test(quotedContent)) &&
          !opensNonParagraph(quotedContent, math);
        quotedDefinition =
          (quotedParagraphLine &&
            (afterQuotedDefinition ||
              (depth !== afterQuotedTextDepth && LINK_DEFINITION_START.test(quotedContent)))) ||
          (lazyQuoteLine && afterQuotedDefinition);
        if (quotedParagraphLine && !quotedDefinition) {
          quotedTextDepth = depth;
        } else if (lazyQuoteLine) {
          quotedTextDepth = afterQuotedTextDepth;
        }
        const containedFootnote =
          listContentIndent !== Infinity &&
          indent >= listContentIndent &&
          FOOTNOTE_DEFINITION_START.test(continued.slice(listContentIndent));
        if (
          bodyLines !== null &&
          closes === null &&
          !inIndentedCode &&
          !startsDefinition &&
          !containedFootnote &&
          !skippedContainedFootnote &&
          !blank &&
          !QUOTED_BLANK_LINE.test(line) &&
          (!isSpanningBlockOpen(line, math) || INLINE_MATH_LINE.test(line))
        ) {
          bodyLines[index] =
            ATX_HEADING.test(line) || thematicBreak || setextHeading
              ? 2
              : (item && opensItem) || opensQuote
                ? 3
                : 1;
          if (startsTable && bodyLines[index - 1] === 1) bodyLines[index - 1] = 4;
          if (inTable && bodyLines[index - 1] === 4) bodyLines[index] = 4;
        }
      }
    }
    // Tags outside comments open and close wrappers on HTML block and comment block lines; a
    // closer may also end a paragraph line, outside code spans. Fences, indented code and other
    // spanning blocks, such as a one-line <pre>, count nothing.
    if (!inFrontmatter) {
      const opensComment = blockBefore === null && COMMENT_START.test(line);
      const htmlLine = closes === closesAtBlankLine || inCommentBlock || opensComment;
      const textLine =
        !htmlLine &&
        blockBefore === null &&
        closes === null &&
        !spanningBlocks(math).some(([open]) => open.test(line)) &&
        !INDENTED_CODE.test(line);
      const kind = htmlLine ? "html" : textLine && !ATX_HEADING.test(line) ? "text" : null;
      if (commentIn !== kind) commentIn = null;
      if (htmlLine || textLine) {
        const [kept, stillInComment] = withoutComments(
          htmlLine ? line : line.replace(INLINE_CODE, ""),
          commentIn !== null,
        );
        const wrappers = wrapperDepth(kept, !htmlLine, openWrappers);
        // Only a wrapper open before this line can hold a cut; one opened and closed on it cannot.
        const closedOpen = openWrappers > 0 && wrappers.closed;
        if ((openWrappers === 0 || closedOpen) && wrappers.depth > 0) wrapperStart = chars;
        openWrappers = wrappers.depth;
        // A cut held inside a wrapper that has since closed would split it.
        if (closedOpen) held = null;
        commentIn = stillInComment ? kind : null;
      }
      inCommentBlock = (inCommentBlock || opensComment) && closes !== null;
      // A comment left open runs to the end of its paragraph or HTML block.
      if (blank && !inCommentBlock) commentIn = null;
    }
    pieceLines++;
    chars += sourceLine.length + 1;
    // Cuts at the held cut and rescans from it in place, as extendMarkdownSplit would resume
    // there. A growing last line may still become a cut itself, so it waits for its line break.
    if (held !== null && index < wholeLines && chars - 1 > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      chunks.push(
        withFootnoteRefs(
          markdownPiece(text, pieceStart, held.resume.start, held.line),
          pieceStartIndex,
          held.index,
        ),
      );
      pieceStart = held.resume.start;
      pieceStartIndex = held.index;
      ({ afterBlankLine, afterHeading, definitionChars, parseBudget } = held.resume);
      ({ footnoteChars, footnoteCapExceeded, inFootnoteList } = held.resume);
      capturedFootnotes.length = held.resume.footnoteDefinitions;
      seenFootnoteKeys.clear();
      for (const { label } of capturedFootnotes) seenFootnoteKeys.add(footnoteLabelKey(label));
      inIndentedCode = false;
      inFootnoteDef = false;
      footnoteParagraphOpen = false;
      activeFootnote = null;
      containedFootnoteEnd = -1;
      containedFootnotes = new Map();
      containedFootnotesParsedThrough = -1;
      containedFootnotesSkipped = false;
      containedLinks = new Map();
      containedLinksParsedThrough = -1;
      pendingFootnoteBlanks = [];
      ambiguousHtml = false;
      resetFlow(held.index);
      definitionEnd = held.resume.afterDefinition ? held.index - 1 : -2;
      omittedDefinitions.clear();
      for (const label of held.resume.omittedDefinitions) omittedDefinitions.add(label);
      sharedIdentifiers.clear();
      for (const label of held.resume.sharedIdentifiers) sharedIdentifiers.add(label);
      resume = held.resume;
      offset = held.resume.start;
      linesBefore = held.resume.linesBefore;
      definitions.length = held.definitionCount;
      definitionsLength = held.resume.definitions;
      pieceLines = 0;
      chars = 0;
      closes = null;
      displayMathStart = -1;
      blockIndent = 0;
      openedStandaloneBlock = false;
      listContentIndent = Infinity;
      nestedListIndents.length = 0;
      emptyListItem = false;
      paragraphOpen = false;
      inTable = false;
      previousIndent = 0;
      openWrappers = 0;
      wrapperStart = 0;
      commentIn = null;
      inCommentBlock = false;
      afterClosedBlock = false;
      afterPlainProse = false;
      afterClosedQuoteLeaf = false;
      afterQuotedTextDepth = 0;
      afterQuotedList = false;
      afterQuotedDefinition = false;
      quotedFence = undefined;
      quotedMath = false;
      index = held.index - 1;
      held = null;
      continue;
    }
    afterBlankLine = inFrontmatter || blank;
    afterClosedBlock = closedBlock;
    afterPlainProse = plainProse;
    previousIndent = indent;
    if (afterBlankLine) {
      ambiguousHtml = false;
      quotedFence = undefined;
      quotedMath = false;
      resetFlow(index + 1, inFrontmatter);
    }
    afterClosedQuoteLeaf = closedQuoteLeaf;
    afterQuotedTextDepth = quotedTextDepth;
    afterQuotedList = quotedList;
    afterQuotedDefinition = quotedDefinition;
    afterHeading =
      !inFrontmatter &&
      !handledAsFootnote &&
      closes === null &&
      (openedStandaloneBlock ||
        setextHeading ||
        ATX_HEADING.test(line) ||
        THEMATIC_BREAK.test(line));
    offset += sourceLine.length + 1;
    linesBefore++;
  }
  if (inFootnoteDef) finishFootnoteDef();
  chunks.push(
    withFootnoteRefs(
      markdownPiece(text, pieceStart, text.length + 1, pieceLines),
      pieceStartIndex,
      textLines.length,
    ),
  );
  const footnotes = sharedFootnotes
    ? collectFootnotes(chunks, capturedFootnotes, footnoteCapExceeded)
    : undefined;
  const split = {
    chunks,
    definitions: definitions.join("\n"),
    ...(footnotes ? { footnotes } : {}),
  };
  return resume === undefined
    ? split
    : { ...split, resume: { ...resume, textLength: text.length, capturedFootnotes } };
}

/** The footnotes a split shares, when it has more than one piece and one references a definition. */
function collectFootnotes(
  chunks: readonly MarkdownChunk[],
  captured: readonly FootnoteDefinition[],
  capExceeded: boolean,
): MarkdownFootnotes | undefined {
  if (capExceeded || chunks.length < 2 || captured.length === 0) return undefined;
  const keys = new Set(captured.map(({ label }) => footnoteLabelKey(label)));
  const chunkRefs = chunks.map(
    (chunk) => chunk.footnoteRefs?.filter((label) => keys.has(footnoteLabelKey(label))) ?? [],
  );
  if (chunkRefs.every((refs) => refs.length === 0)) return undefined;
  return {
    stubs: captured.map(({ label }) => `[^${label}]: .`).join("\n"),
    definitions: captured.map(({ text }) => text).join("\n\n"),
    definitionSpans: captured.map(({ offset, text }) => [offset, text.length] as const),
    chunkRefs,
  };
}

/** Prepends shared definitions in document order; source offsets shift by the prefix length. */
export function withMarkdownDefinitions(text: string, definitions: string): string {
  if (!definitions) return text;
  const masked = maskMarkdownFrontmatter(text);
  return masked.startsWith("\uFEFF")
    ? `\uFEFF${definitions}\n\n${masked.slice(1)}`
    : `${definitions}\n\n${masked}`;
}

/**
 * Cuts source text into runs of whole lines of about `targetChars`, cutting a longer line too,
 * so no one text view lays out a huge run. The line break between two runs is dropped.
 */
export function cutSourceLines(text: string, targetChars = CHUNK_TARGET_CHARS): string[] {
  const runs: string[] = [];
  let start = 0;
  while (text.length - start > targetChars) {
    let end = start + targetChars;
    // Searches back only within this run; lastIndexOf would rescan a long line for every run.
    let newline = end;
    while (newline > start && text.charCodeAt(newline) !== 10) newline--;
    if (newline > start) {
      runs.push(text.slice(start, newline));
      start = newline + 1;
      continue;
    }
    // Never split a surrogate pair, unless the run would be empty.
    const code = text.charCodeAt(end - 1);
    if (end - 1 > start && code >= 0xd800 && code <= 0xdbff) end--;
    runs.push(text.slice(start, end));
    start = end;
  }
  runs.push(text.slice(start));
  return runs;
}

/**
 * GitHub's heading anchor for a heading's rendered text, before duplicates are numbered.
 * GitHub keeps Ruby's \p{Word} (UTS #18 \w), spaces and hyphens.
 */
export function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-");
}

/** Numbers repeated slugs as GitHub does: `a`, `a-1`, `a-2`, skipping any id already taken. */
function headingIdNumberer(): (slug: string) => string {
  const taken = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return (slug) => {
    let count = nextSuffix.get(slug) ?? 0;
    let id = slug;
    while (taken.has(id)) {
      count += 1;
      id = `${slug}-${count}`;
    }
    nextSuffix.set(slug, count);
    taken.add(id);
    return id;
  };
}

const ATX_HEADING_TEXT = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*\r?$/;
// Lines that start a block other than a paragraph, which a setext underline cannot follow, and
// those of them that also end an open paragraph.
const NON_PARAGRAPH_LINE = /^(?: {4}|\t| {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>|\|))/;
const PARAGRAPH_INTERRUPT = /^ {0,3}(?:[-*+][ \t]|1[.)][ \t]|>)/;
const CODE_SPAN = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;

const DECODED_UNDERSCORE = "\uE000";

/** The text a heading's inline Markdown renders as, outside code spans. */
function inlinePlainText(markdown: string): string {
  return (
    markdown
      .replace(/!?\[((?:[^\]\\]|\\.)*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
      .replace(/<((?:https?|mailto):[^<>\s]*)>/gi, "$1")
      .replace(/<[^<>]*>/g, "")
      // A decoded underscore is text, so it hides from the emphasis pass.
      .replace(/&(?:[a-z][a-z\d]*|#\d+|#x[\da-f]+);/gi, (reference) =>
        decodeString(reference).replaceAll("_", DECODED_UNDERSCORE),
      )
      // Emphasis underscores sit at word edges; snake_case ones are text.
      .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")
      .replaceAll(DECODED_UNDERSCORE, "_")
  );
}

function headingPlainText(markdown: string): string {
  let text = "";
  let last = 0;
  for (const match of markdown.matchAll(CODE_SPAN)) {
    text += inlinePlainText(markdown.slice(last, match.index)) + (match[2] ?? "");
    last = match.index + match[0].length;
  }
  return text + inlinePlainText(markdown.slice(last));
}

/**
 * The slug of each ATX and setext heading in `text`, in order, as its rendered text gives it and
 * before duplicates are numbered. Headings in fences, HTML blocks and frontmatter are left out.
 */
function headingSlugs(text: string): string[] {
  const slugs: string[] = [];
  const frontmatter = leadingFrontmatterLength(text);
  let offset = 0;
  let closes: ((line: string) => boolean) | null = null;
  // Lines of the open paragraph, or null inside another block until a blank line.
  let paragraph: string[] | null = [];
  const add = (heading: string) => {
    const slug = githubHeadingSlug(headingPlainText(heading));
    if (slug) slugs.push(slug);
  };
  for (const line of splitLines(text, 0)) {
    const inFrontmatter = offset < frontmatter;
    offset += line.length + 1;
    if (inFrontmatter) continue;
    if (closes !== null) {
      if (closes(line)) {
        closes = null;
        paragraph = [];
      }
      continue;
    }
    if (BLANK_LINE.test(line)) {
      paragraph = [];
      continue;
    }
    const atx = ATX_HEADING_TEXT.exec(line);
    if (atx) {
      add(atx[1] ?? "");
      paragraph = [];
      continue;
    }
    if (paragraph !== null && paragraph.length > 0 && SETEXT_UNDERLINE.test(line)) {
      add(paragraph.join("\n"));
      paragraph = [];
      continue;
    }
    closes = blockCloser(line, true) ?? (HTML_STANDALONE_TAG.test(line) ? closesAtBlankLine : null);
    if (closes !== null || THEMATIC_BREAK.test(line)) {
      paragraph = [];
    } else if (
      paragraph !== null &&
      !(paragraph.length > 0 ? PARAGRAPH_INTERRUPT : NON_PARAGRAPH_LINE).test(line)
    ) {
      paragraph.push(line.trim());
    } else {
      paragraph = null;
    }
  }
  return slugs;
}

/**
 * The piece holding the heading GitHub anchors as `id`, numbering duplicates across the whole
 * file, with the id that piece's own render gives it, as each piece numbers duplicates anew.
 */
export function markdownHeadingPiece(
  chunks: readonly MarkdownChunk[],
  id: string | ((fileId: string) => boolean),
): { readonly index: number; readonly id: string } | null {
  const matches = typeof id === "function" ? id : (candidate: string) => candidate === id;
  const fileId = headingIdNumberer();
  for (const [index, chunk] of chunks.entries()) {
    const pieceId = headingIdNumberer();
    for (const slug of headingSlugs(chunk.text)) {
      const ownId = pieceId(slug);
      if (matches(fileId(slug))) return { index, id: ownId };
    }
  }
  return null;
}

export interface PreparedMarkdownChunk {
  readonly text: string;
  /** What `text` puts before the chunk, for renderers that prepend it themselves. */
  readonly prefix: string;
  readonly offsetShift: number;
  readonly footnotesMode?: "omit" | "omit-seeded" | undefined;
}

/**
 * Prepares one chunk of a split Markdown document with shared link definitions and, when the
 * chunk references document footnotes, stub definitions plus prior references so footnote numbers
 * and backref IDs match the whole document.
 */
export function prepareMarkdownChunk(
  chunkText: string,
  chunkIndex: number,
  definitions: string,
  footnotes?: MarkdownFootnotes,
): PreparedMarkdownChunk {
  if (!footnotes) {
    return {
      text: withMarkdownDefinitions(chunkText, definitions),
      prefix: definitions,
      offsetShift: definitions ? definitions.length + 2 : 0,
    };
  }
  const refsInChunk = footnotes.chunkRefs[chunkIndex];
  if (!refsInChunk || refsInChunk.length === 0) {
    return {
      text: withMarkdownDefinitions(chunkText, definitions),
      prefix: definitions,
      offsetShift: definitions ? definitions.length + 2 : 0,
      footnotesMode: "omit",
    };
  }
  const priorRefs: string[] = [];
  for (let i = 0; i < chunkIndex; i++) {
    const refs = footnotes.chunkRefs[i];
    if (refs) priorRefs.push(...refs);
  }
  const prefixParts: string[] = [];
  if (definitions) prefixParts.push(definitions);
  prefixParts.push(footnotes.stubs);
  if (priorRefs.length > 0) {
    prefixParts.push(priorRefs.map((label) => `[^${label}]`).join(" "));
  } else {
    // An HTML comment closes the last stub footnote so a chunk starting with 4-space indented code
    // cannot be absorbed as a continuation of that stub.
    prefixParts.push("<!-- -->");
  }
  const prefix = prefixParts.join("\n\n");
  return {
    text: withMarkdownDefinitions(chunkText, prefix),
    prefix,
    offsetShift: prefix.length + 2,
    footnotesMode: priorRefs.length > 0 ? "omit-seeded" : "omit",
  };
}

export interface MarkdownFootnotesSection {
  readonly text: string;
  /** Maps an offset in `text` to the file, or null outside the footnote definitions. */
  readonly fileOffset: (offset: number) => number | null;
}

/** Builds the Markdown source for the single trailing footnotes section of a split document. */
export function buildMarkdownFootnotesSection(
  definitions: string,
  footnotes?: MarkdownFootnotes,
): MarkdownFootnotesSection | null {
  if (!footnotes || !footnotes.definitions) return null;
  const allRefs = footnotes.chunkRefs.flat();
  if (allRefs.length === 0) return null;
  const parts: string[] = [];
  if (definitions) parts.push(definitions);
  parts.push(allRefs.map((label) => `[^${label}]`).join(" "));
  parts.push(footnotes.definitions);
  const text = parts.join("\n\n");
  const { definitionSpans } = footnotes;
  return {
    text,
    fileOffset: (offset) => {
      let start = text.length - footnotes.definitions.length;
      for (const [fileStart, length] of definitionSpans) {
        if (offset < start) return null;
        if (offset < start + length) return fileStart + offset - start;
        start += length + 2;
      }
      return null;
    },
  };
}

/** Maps a footnote backref (`fnref-<fnNumber>` / `fnref-<fnNumber>-<occurrence>`) to its chunk. */
export function findFootnoteRefChunkIndex(
  footnotes: MarkdownFootnotes,
  fnNumber: number,
  occurrence: number,
): number | null {
  if (fnNumber < 1 || occurrence < 1) return null;
  const numberByKey = new Map<string, number>();
  const countByNumber = new Map<number, number>();
  let nextNumber = 1;
  for (let chunkIndex = 0; chunkIndex < footnotes.chunkRefs.length; chunkIndex++) {
    const refs = footnotes.chunkRefs[chunkIndex];
    if (!refs) continue;
    for (const label of refs) {
      const key = footnoteLabelKey(label);
      let num = numberByKey.get(key);
      if (num === undefined) {
        num = nextNumber++;
        numberByKey.set(key, num);
      }
      const occ = (countByNumber.get(num) ?? 0) + 1;
      countByNumber.set(num, occ);
      if (num === fnNumber && occ === occurrence) {
        return chunkIndex;
      }
    }
  }
  return null;
}
