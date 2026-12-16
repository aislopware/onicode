import { githubHeadingSlug } from "@onicode/shared/markdownChunks";

// Footnotes, container directives and display math can tie blocks together.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?::::|\$\$|\\\[)|\[\^/m;
// So can a raw HTML block, which is only code when a fence holds it.
const HTML_BLOCK_PATTERN = /^ {0,3}<[A-Za-z!?/]/m;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
// A fence inside a list can also open on the marker line or past column three.
const FENCE_PATTERN = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}(?![^`\n]*`)|~{3,})/;
// Raw HTML that closes or scopes a paragraph in wordsHast can stay open past the next blank line.
const UNCLOSED_HTML_PATTERN =
  /<(?:address|applet|article|aside|blockquote|button|caption|center|d[dlt]|details|dialog|dir|div|fieldset|fig(?:caption|ure)|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|marquee|menu|nav|object|ol|p|plaintext|pre|search|section|summary|t[dh]|table|template|ul|xmp)(?![\w:-])/i;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
const LIST_ITEM_PATTERN = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const continuesBlock = (line: string) => /^[ \t]/.test(line) || LIST_ITEM_PATTERN.test(line);
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
// An ATX heading, also inside a list item or blockquote; group 1 is its text.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
// An in-text link to a fragment: `[a](#b)`, `[a](<#b>)` or raw `href="#b"`.
const HEADING_LINK_PATTERN = /\]\(\s*<?#|href\s*=\s*["']?#/i;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

// The finished blocks of a streamed reply, so the next chunk only rescans from the last block start.
interface StreamBlockCheckpoint {
  readonly prefix: string;
  readonly finishedBlocks: ReadonlyArray<string>;
  readonly headingKeys: ReadonlySet<string>;
  readonly hadFormattedHeading: boolean;
  readonly checkedHeadings: boolean;
  readonly mayHaveHtml: boolean;
}

const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_PREFIX_CHARS = 512_000;
const EMPTY_FINISHED_BLOCKS: ReadonlyArray<string> = [];
const EMPTY_HEADING_KEYS: ReadonlySet<string> = new Set();
const streamCheckpoints: Array<StreamBlockCheckpoint> = [];
let cachedPrefixChars = 0;

export interface MarkdownStreamBlocks {
  /** Completed prefix blocks; keeps its array identity across ticks until another block closes. */
  readonly finished: ReadonlyArray<string>;
  /** Character offset where `tail` begins in the full text. */
  readonly finishedLength: number;
  /** The active tail block still receiving streamed text. */
  readonly tail: string;
}

function saveStreamCheckpoint(replacedIndex: number, next: StreamBlockCheckpoint) {
  if (replacedIndex !== -1) {
    cachedPrefixChars -= streamCheckpoints.splice(replacedIndex, 1)[0]!.prefix.length;
  }
  if (next.prefix.length > MAX_CACHED_PREFIX_CHARS) return;
  while (
    streamCheckpoints.length >= MAX_CACHED_STREAMS ||
    cachedPrefixChars + next.prefix.length > MAX_CACHED_PREFIX_CHARS
  ) {
    cachedPrefixChars -= streamCheckpoints.shift()!.prefix.length;
  }
  streamCheckpoints.push(next);
  cachedPrefixChars += next.prefix.length;
}

const ASCII_PUNCTUATION = /[!"#$%&'()*+,-./:;<=>?@[\\\]^_`{|}~]/;
// CommonMark §6.5/§6.6: raw HTML tags/comments/PIs/declarations/CDATA and URI autolinks start
// with `<` followed by `[A-Za-z!?]`; email autolinks may also start with other local-part chars
// when `@` appears on the same line.
const HTML_OR_AUTOLINK_START = /[A-Za-z!?]/;
const EMAIL_LOCAL_START = /[0-9.#$%&'*+/=?^_`{|}~-]/;
// GFM bare URL autolinks (parsed before code spans in Words) can consume a backtick before whitespace.
const BARE_URL_START = /(?:(?:https?|ftp):\/\/|www\.)/iy;

interface ScannedCodeSpans {
  readonly stripped: string;
  readonly hasUnmatchedBacktick: boolean;
  readonly hasInlineBacktickConsumer: boolean;
  readonly hasInlineBacktickConsumerBeforeBacktick: boolean;
}

// Scans a line left-to-right for code spans (CommonMark §6.1: an odd run of backslashes escapes
// one backtick of an opening run; closing runs are never escaped). Also records unescaped raw
// HTML/autolink openers (`<…`) and inline link/image openers (`](`) outside code spans because
// they can consume a backtick before code-span matching runs.
function scanLineCodeSpans(line: string): ScannedCodeSpans {
  const runsByLength = new Map<number, Array<{ readonly start: number; readonly end: number }>>();
  for (const match of line.matchAll(/`+/g)) {
    const start = match.index;
    const length = match[0].length;
    let list = runsByLength.get(length);
    if (list === undefined) {
      list = [];
      runsByLength.set(length, list);
    }
    list.push({ start, end: start + length });
  }
  const hasAt = line.includes("@");
  const hasBacktick = line.includes("`");
  const cursorByLength = new Map<number, number>();
  let kept = "";
  let from = 0;
  let hasUnmatchedBacktick = false;
  let hasInlineBacktickConsumer = false;
  let hasInlineBacktickConsumerBeforeBacktick = false;
  let bareUrlCheckedUntil = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && ASCII_PUNCTUATION.test(line[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "<") {
      const next = line[i + 1];
      if (
        next !== undefined &&
        (HTML_OR_AUTOLINK_START.test(next) || (hasAt && EMAIL_LOCAL_START.test(next)))
      ) {
        hasInlineBacktickConsumer = true;
      }
      i += 1;
      continue;
    }
    if (ch === "]" && line[i + 1] === "(") {
      hasInlineBacktickConsumer = true;
      i += 2;
      continue;
    }
    if (
      hasBacktick &&
      !hasInlineBacktickConsumerBeforeBacktick &&
      i >= bareUrlCheckedUntil &&
      (ch === "h" || ch === "H" || ch === "f" || ch === "F" || ch === "w" || ch === "W")
    ) {
      BARE_URL_START.lastIndex = i;
      if (BARE_URL_START.test(line)) {
        let k = BARE_URL_START.lastIndex;
        while (k < line.length && !/\s/.test(line[k]!) && line[k] !== "`") k += 1;
        bareUrlCheckedUntil = k;
        if (line[k] === "`") {
          hasInlineBacktickConsumer = true;
          hasInlineBacktickConsumerBeforeBacktick = true;
        }
      }
    }
    if (ch === "`") {
      if (hasInlineBacktickConsumer) hasInlineBacktickConsumerBeforeBacktick = true;
      let j = i + 1;
      while (j < line.length && line[j] === "`") j += 1;
      const length = j - i;
      const runs = runsByLength.get(length);
      if (runs !== undefined) {
        let cursor = cursorByLength.get(length) ?? 0;
        while (cursor < runs.length && runs[cursor]!.start < j) cursor += 1;
        cursorByLength.set(length, cursor);
        if (cursor < runs.length) {
          const closeEnd = runs[cursor]!.end;
          kept += line.slice(from, i);
          from = closeEnd;
          i = closeEnd;
          continue;
        }
      }
      hasUnmatchedBacktick = true;
      i = j;
      continue;
    }
    i += 1;
  }
  return {
    stripped: kept + line.slice(from),
    hasUnmatchedBacktick,
    hasInlineBacktickConsumer,
    hasInlineBacktickConsumerBeforeBacktick,
  };
}

interface ScanResult {
  readonly blocks: MarkdownStreamBlocks;
  readonly checkpoint: StreamBlockCheckpoint | null;
}

function scanMarkdownBlocks(text: string, base: StreamBlockCheckpoint | null): ScanResult | null {
  const startOffset = base?.prefix.length ?? 0;
  const source = startOffset === 0 ? text : text.slice(startOffset);
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (
    (startOffset === 0 && source.startsWith("\ufeff")) ||
    source.includes("\r") ||
    DOCUMENT_WIDE_SYNTAX.test(source) ||
    REFERENCE_DEFINITION_PATTERN.test(source)
  ) {
    return null;
  }

  let finishedBlocks: Array<string> | null = null;
  let blockStart = 0;
  let lineStart = 0;
  const hasFences = source.includes("```") || source.includes("~~~");
  let fence: string | null = null;
  let fenceIndent = 0;
  let list: "item" | "fence" | null = null;
  let afterBlankLine = false;
  let insightIndent: string | null = null;
  let headingKeys: Set<string> | null = null;
  let hadFormattedHeading = base?.hadFormattedHeading ?? false;
  let checkpointStart = 0;
  let checkpointHadFormattedHeading = hadFormattedHeading;
  // Whether a "<" sits outside code fences, where it may be raw HTML.
  let mayHaveHtml = base?.mayHaveHtml ?? false;
  let checkpointMayHaveHtml = mayHaveHtml;
  const keysSinceCheckpoint: Array<string> = [];

  const getClonedHeadingKeys = (): Set<string> | null => headingKeys;

  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    // Simple code and bold identifiers keep the same slug because it drops backticks and stars.
    const remainingSyntax = headingText.replace(/`[\w.-]+`|\*\*[a-zA-Z0-9.-]+\*\*/g, "x");
    if (remainingSyntax !== headingText) hadFormattedHeading = true;
    if (/[`*_~[\]<&\\!$]|:(?!\s|$)/.test(remainingSyntax)) return true;
    const key = githubHeadingSlug(headingText);
    if (!key) return false;
    if (headingKeys !== null ? headingKeys.has(key) : base?.headingKeys.has(key) === true) {
      return true;
    }
    if (headingKeys === null) {
      headingKeys = base ? new Set(base.headingKeys) : new Set();
    }
    headingKeys.add(key);
    keysSinceCheckpoint.push(key);
    return false;
  };
  // Mid-stream, heading ids reach the user only through a link to one; the full render that
  // ends the stream numbers them anyway, so other replies keep the incremental render.
  const linksToHeading = HEADING_LINK_PATTERN.test(text);
  const headingNeedsWholeDocument = (line: string, mayUnderline = true) =>
    linksToHeading &&
    ((mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) ||
      needsWholeHeading(ATX_HEADING_PATTERN.exec(line)?.[1]));
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  // Code spans can cross soft line breaks within a non-blank chunk; if an earlier line left an
  // unmatched backtick, treat raw HTML on a later line as potentially exposed.
  let chunkHasUnmatchedBacktick = false;
  let previousLine = "";
  for (const line of source.split("\n")) {
    const match: RegExpExecArray | null =
      hasFences && (!fence || line.includes(fence)) ? FENCE_PATTERN.exec(line) : null;
    const opener: string | undefined = match && /^ {0,3}$/.test(match[1]!) ? match[2] : undefined;
    // An insight's fences are left to the renderer, which quotes them.
    const isFencedCode = fence !== null && insightIndent === null;
    const mayUnderline = afterContentLine;
    afterContentLine = false;
    if (fence !== null) {
      const closer =
        match &&
        match[2]!.startsWith(fence) &&
        BLANK_LINE_PATTERN.test(match[1]!) &&
        BLANK_LINE_PATTERN.test(line.slice(match[0].length));
      // The scan doesn't track list depth. An indented fence can be a closer
      // for a missed opener, or end at a deeper closer or an outdent.
      if (
        (fenceIndent > 0 && /^ *[^ \t]/.test(line.slice(0, fenceIndent))) ||
        (fenceIndent >= 2 && (list === "fence" || (list === "item" && closer && !opener)))
      ) {
        const rest = source.slice(lineStart);
        if (HTML_BLOCK_PATTERN.test(rest) || UNCLOSED_HTML_PATTERN.test(rest)) return null;
        mayHaveHtml ||= rest.includes("<");
        for (const restLine of rest.split("\n")) {
          if (headingNeedsWholeDocument(restLine)) return null;
        }
        break;
      }
      if (opener && closer) fence = null;
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      chunkHasUnmatchedBacktick = false;
      afterBlankLine = true;
    } else {
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !continuesBlock(line) &&
        // A block starting with a BOM would treat it as the document's leading one.
        !line.startsWith("\ufeff")
      ) {
        if (finishedBlocks === null) {
          finishedBlocks = base ? [...base.finishedBlocks] : [];
        }
        finishedBlocks.push(source.slice(blockStart, lineStart));
        blockStart = lineStart;
        checkpointStart = lineStart;
        keysSinceCheckpoint.length = 0;
        checkpointHadFormattedHeading = hadFormattedHeading;
        checkpointMayHaveHtml = mayHaveHtml;
      }
      // A trailing dash below a dash item starts its sibling. Keep the whole document for
      // possible raw HTML, whose ids can change the slugs of earlier headings.
      const opensEmptyItem =
        lineStart + line.length === source.length &&
        !mayHaveHtml &&
        /^-[ \t]*$/.test(line) &&
        /^-(?:[ \t]|$)/.test(previousLine);
      if (headingNeedsWholeDocument(line, mayUnderline && !opensEmptyItem)) return null;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      const scanned =
        line.includes("`") || line.includes("<") || line.includes("](")
          ? scanLineCodeSpans(line)
          : null;
      if (UNCLOSED_HTML_PATTERN.test(line)) {
        if (
          chunkHasUnmatchedBacktick ||
          scanned === null ||
          scanned.hasInlineBacktickConsumerBeforeBacktick ||
          UNCLOSED_HTML_PATTERN.test(scanned.stripped)
        ) {
          return null;
        }
      }
      if (opener !== undefined) {
        chunkHasUnmatchedBacktick = false;
      } else if (!chunkHasUnmatchedBacktick && scanned !== null) {
        // Unmatched backticks can open a multi-line code span; raw HTML/autolink openers and
        // inline link/image `](` outside code spans can consume a backtick on this or a later line.
        chunkHasUnmatchedBacktick =
          scanned.hasInlineBacktickConsumer || scanned.hasUnmatchedBacktick;
      }
      if (hasFences) {
        // An outdent ends a nested fence, but wrapped prose can still belong
        // to the same item until a blank line separates it from the list.
        if (list && /^ ?[^ \t]/.test(line)) list = afterBlankLine ? null : "item";
        if (!list && LIST_ITEM_PATTERN.test(line)) list = "item";
        if (list && match && !opener) list = "fence";
      }
      afterContentLine = opener === undefined;
      afterBlankLine = false;
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    if (!isFencedCode && line.includes("<")) {
      if (HTML_BLOCK_PATTERN.test(line)) return null;
      mayHaveHtml = true;
    }
    lineStart += line.length + 1;
    previousLine = line;
  }
  // Raw HTML can supply its own ids, which renumber the slugs the formatted headings were given.
  if (hadFormattedHeading && mayHaveHtml) return null;
  const tail = blockStart === 0 ? source : source.slice(blockStart);

  if (checkpointStart > 0 && finishedBlocks !== null) {
    const clonedHeadingKeys = getClonedHeadingKeys();
    if (clonedHeadingKeys !== null) {
      for (const key of keysSinceCheckpoint) {
        clonedHeadingKeys.delete(key);
      }
    }
    const newBlockStart = startOffset + checkpointStart;
    const checkpoint: StreamBlockCheckpoint = {
      prefix: text.slice(0, newBlockStart),
      finishedBlocks,
      headingKeys: clonedHeadingKeys ?? base?.headingKeys ?? EMPTY_HEADING_KEYS,
      hadFormattedHeading: checkpointHadFormattedHeading,
      checkedHeadings: linksToHeading,
      mayHaveHtml: checkpointMayHaveHtml,
    };
    return {
      blocks: { finished: finishedBlocks, finishedLength: newBlockStart, tail },
      checkpoint,
    };
  }
  return {
    blocks: {
      finished: base?.finishedBlocks ?? EMPTY_FINISHED_BLOCKS,
      finishedLength: startOffset,
      tail,
    },
    checkpoint: base,
  };
}

// The cut is only valid while the line after it still starts a new block, which streaming can undo.
function findMatchingCheckpoint(text: string): number {
  let bestIndex = -1;
  let bestLength = 0;
  for (let index = streamCheckpoints.length - 1; index >= 0; index--) {
    const { prefix } = streamCheckpoints[index]!;
    if (
      prefix.length > bestLength &&
      text.length > prefix.length &&
      text.charCodeAt(0) === prefix.charCodeAt(0) &&
      text.charCodeAt(prefix.length - 1) === prefix.charCodeAt(prefix.length - 1) &&
      // Slice + strict equality uses V8's SIMD memcmp and avoids startsWith's scalar scan.
      text.slice(0, prefix.length) === prefix
    ) {
      const firstNewline = text.indexOf("\n", prefix.length);
      const firstLine = text.slice(prefix.length, firstNewline === -1 ? undefined : firstNewline);
      if (
        !BLANK_LINE_PATTERN.test(firstLine) &&
        !continuesBlock(firstLine) &&
        !firstLine.startsWith("\ufeff")
      ) {
        bestIndex = index;
        bestLength = prefix.length;
      }
    }
  }
  return bestIndex;
}

/**
 * Cuts Markdown at blank lines that close every open block, preserving a stable `finished` prefix
 * array across streaming chunks until the next block closes.
 */
export function splitMarkdownStreamBlocks(text: string): MarkdownStreamBlocks | null {
  const matchIndex = findMatchingCheckpoint(text);
  const candidate = matchIndex === -1 ? null : streamCheckpoints[matchIndex]!;
  // A checkpoint built before a heading link appeared did not record earlier heading keys.
  const matched =
    candidate !== null && (!HEADING_LINK_PATTERN.test(text) || candidate.checkedHeadings)
      ? candidate
      : null;
  const result = scanMarkdownBlocks(text, matched);
  if (result === null) return null;
  if (result.checkpoint !== null && result.checkpoint !== matched) {
    saveStreamCheckpoint(matched === null ? -1 : matchIndex, result.checkpoint);
  }
  return result.blocks;
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks, such as
 * headings with the same slug, whose ids are numbered across the whole text.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  const split = splitMarkdownStreamBlocks(text);
  return split === null ? null : [...split.finished, split.tail];
}
