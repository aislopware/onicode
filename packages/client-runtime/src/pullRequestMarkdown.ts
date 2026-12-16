import { markdownFlowLineLookup } from "@onicode/shared/markdownChunks";
import { markdownLinkDestinationScanner } from "@onicode/shared/markdownLinks";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { GITHUB_EMOJI_ALIASES } from "./githubEmojiAliases.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** `id` is positional on purpose: the same attachment can be embedded twice in one body. */
export type PullRequestBodySegment =
  | {
      readonly id: string;
      readonly kind: "markdown";
      readonly text: string;
      /**
       * `sourceOffset + i` is where `text[i]` sits in the body, so an edit can be written back.
       * Holds past the body's reference definitions, which `text` may lead with.
       */
      readonly sourceOffset: number;
    }
  | {
      readonly id: string;
      readonly kind: "attachment";
      readonly url: string;
      readonly media: "video" | "image" | "unknown";
      readonly label?: string;
    }
  | {
      readonly id: string;
      readonly kind: "table";
      readonly rows: ReadonlyArray<ReadonlyArray<PullRequestBodyTableCell>>;
    };

type PullRequestBodyTableCell = {
  readonly header: boolean;
  readonly segments: ReadonlyArray<PullRequestBodySegment>;
};

// `.` stops at the `\r` of a CRLF body, which is how GitHub stores one written in its web editor.
// The marker is the whole run, so a line that is no fence is given up on in one pass.
// A fence may open right after a list marker: `- ```ts` starts code inside the item. Indentation
// is checked against the enclosing list item's content, so any amount matches here.
const FENCE_PATTERN = /^[ \t]*((?:[-+*]|\d{1,9}[.)]) {1,4})?(`{3,}(?!`)|~{3,}(?!~))(.*)\r?$/u;
const LIST_ITEM_PATTERN = /^[ \t]*([-+*]|\d{1,9}[.)])( +)(?=\S)/u;
const THEMATIC_BREAK_PATTERN = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/u;

/** Tabs advance to the next multiple of four, as Markdown measures indentation. */
function indentColumns(line: string): number {
  let column = 0;
  for (const char of /^[ \t]*/u.exec(line)![0]) column += char === "\t" ? 4 - (column % 4) : 1;
  return column;
}

/**
 * How far a `<video>` tag may reach for its closing tag. Real embeds are one to three lines,
 * and the bound keeps an unclosed tag from making each one rescan the rest of the body.
 */
const VIDEO_TAG_MAX_LINES = 8;

// A tab after up to three spaces still reaches the fourth column.
const INDENTED_CODE_PATTERN = /^(?: {4}| {0,3}\t)/u;
const HTML_COMMENT_START_PATTERN = /^ {0,3}<!--/u;
const BACKTICK_RUN_PATTERN = /`+/gu;
const HTML_PRE_START_PATTERN = /^ {0,3}<pre(?=[ \t>]|\r?$)/iu;
const HTML_PRE_END_PATTERN = /<\/pre>/iu;
const BARE_URL_PATTERN = /^<?(https?:\/\/\S+?)>?$/u;
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|svg)$/iu;
// A destination unescapes backslashed ASCII punctuation and decodes character references
// (`&amp;`); a link with a reference stays Markdown so its parser decodes it.
const MARKDOWN_DESTINATION_TOKEN_PATTERN =
  /\\([!-/:-@[-`{-~])|&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[A-Za-z][A-Za-z\d]{1,31});/gu;
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v|ogv)$/iu;

/**
 * A tag's attributes, up to its `>`. A quote opens a value only after `=`, as in HTML, so
 * `data-x=it's` is unquoted. Each piece starts on characters the others cannot and an unquoted
 * run stops at the next `<`, so a run of unterminated tags stays linear.
 */
const TAG_ATTRIBUTES = String.raw`(?:[^<>=]|=\s*(?:"[^"]*"|'[^']*'|[^\s<>"'][^\s<>]*(?![^\s<>]))|=(?=\s*[<>]))*`;
// Consume comments as a unit (including HTML5 abrupt-closing `<!-->` / `<!--->`) so a disabled
// <source> cannot win over a live one. An unclosed comment consumes to the end in one linear pass.
const HTML_COMMENT_UNIT = String.raw`<!--(?:>|->|[^-]*(?:-(?!->)[^-]*)*(?:-->|$))`;
const VIDEO_SOURCE_TAG_PATTERN = new RegExp(
  String.raw`${HTML_COMMENT_UNIT}|<(?:video|source)(?=[\s/>])(${TAG_ATTRIBUTES})>`,
  "giu",
);
const HTML_ATTRIBUTE_PATTERN = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
const HTML_AMPERSAND_REFERENCE_PATTERN = /&(?:amp|AMP|#0*38|#[xX]0*26);/gu;

function videoTagSource(html: string): string | undefined {
  for (const tag of html.matchAll(VIDEO_SOURCE_TAG_PATTERN)) {
    if (tag[1] === undefined) continue;
    for (const attribute of tag[1].matchAll(HTML_ATTRIBUTE_PATTERN)) {
      if (attribute[1]!.toLowerCase() !== "src") continue;
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (value) return value.replace(HTML_AMPERSAND_REFERENCE_PATTERN, "&");
    }
  }
  return undefined;
}

type OpenComment = "block" | "inline";

/**
 * The HTML comment still open after `line`, given the one open before it. Outside a comment a
 * code span hides an opener, and as in CommonMark a span closes only on a run of its own length.
 */
function commentAfter(line: string, before: OpenComment | null): OpenComment | null {
  if (before !== null && !line.includes("-->")) return before;
  const runs = Array.from(line.matchAll(BACKTICK_RUN_PATTERN), (run) => ({
    start: run.index,
    end: run.index + run[0].length,
  }));
  // The next run of each run's length, found in one backward pass so pairing stays linear.
  const closers: number[] = [];
  const nextOfLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const length = runs[index]!.end - runs[index]!.start;
    closers[index] = nextOfLength.get(length) ?? -1;
    nextOfLength.set(length, index);
  }
  const blockAt =
    before === null && HTML_COMMENT_START_PATTERN.test(line) ? line.indexOf("<!--") : -1;
  let open = before;
  let cursor = 0;
  let run = 0;
  let opener = -1;
  for (;;) {
    if (open !== null) {
      const at = line.indexOf("-->", cursor);
      if (at === -1) return open;
      cursor = at + 3;
      open = null;
      continue;
    }
    if (opener < cursor) opener = line.indexOf("<!--", cursor);
    if (opener === -1) return null;
    while (run < runs.length && runs[run]!.start < cursor) run += 1;
    if (run < runs.length && runs[run]!.start < opener) {
      // A run with no closer is literal text.
      const last = closers[run] === -1 ? run : closers[run]!;
      cursor = runs[last]!.end;
      run = last + 1;
      continue;
    }
    // A comment that closed on this line ended its block, so a later opener is inline.
    open = opener === blockAt ? "block" : "inline";
    // From the opener's dashes, so `<!-->` closes itself as it does in HTML.
    cursor = opener + 2;
  }
}

const STANDALONE_VIDEO_TAG_PATTERN = /^\s*<video\b/iu;
const VIDEO_TAG_END_PATTERN = /<\/video>\s*$/iu;
const VIDEO_TAG_CLOSE_PATTERN = /<\/video>/iu;

/** Bounded like `VIDEO_TAG_MAX_LINES`; room for a before/after table with several rows. */
const TABLE_MAX_LINES = 64;
const TABLE_START_PATTERN = /^\s*<table\b/iu;
const TABLE_END_PATTERN = /<\/table>\s*$/iu;
const TABLE_OPEN_PATTERN = /<table\b/giu;
const TABLE_CLOSE_PATTERN = /<\/table\s*>/giu;
/** Quoted attribute values may hold `>`. */
const TABLE_STRUCTURE_TAG_PATTERN = new RegExp(
  String.raw`<(\/?)(table|thead|tbody|tfoot|tr|td|th)\b(${TAG_ATTRIBUTES})>`,
  "giu",
);
/** Rows are laid out independently, so a spanning cell would shift the cells after it. */
const CELL_SPAN_PATTERN = /\b(?:col|row)span\b/iu;

function webUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

/** Index just past the code span opened at `start`, or past the backtick run when none closes it. */
function codeSpanEnd(text: string, start: number): number {
  let open = start;
  while (text[open] === "`") open += 1;
  for (let index = open; index < text.length;) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let close = index;
    while (text[close] === "`") close += 1;
    if (close - index === open - start) return close;
    index = close;
  }
  return open;
}

/**
 * How many lines a code span is followed back and ahead of a media line. Bounded like
 * `VIDEO_TAG_MAX_LINES`, so a run of media lines never rescans the whole paragraph each.
 */
const CODE_SPAN_MAX_LINES = 16;
// Only spaces and tabs make a Markdown blank line; a no-break space is paragraph text.
const BLANK_LINE_PATTERN = /^[ \t]*\r?$/u;
// An HTML tag, comment or autolink with a backtick before its `>`.
const TAG_WITH_BACKTICK_PATTERN = /<[A-Za-z/!?][^<>`]*`[^<>]*>/u;

/**
 * Whether a backtick run on an earlier line of `lines[index]`'s paragraph closes after that line
 * starts. `first` is the earliest line still pending as Markdown. Runs pair as Markdown pairs
 * them, so a paragraph whose code spans all closed costs no parse and keeps its media.
 */
function mayStartInCodeSpan(lines: ReadonlyArray<string>, first: number, index: number): boolean {
  let start = index;
  const earliest = Math.max(first, index - CODE_SPAN_MAX_LINES);
  while (start > earliest && !BLANK_LINE_PATTERN.test(lines[start - 1]!)) start -= 1;
  const before = lines.slice(start, index).join("\n");
  if (!before.includes("`")) return false;
  // Raw HTML, autolinks and link destinations or titles consume their backticks, which the
  // pairing below cannot see, so a backtick inside one is left to the parse.
  if (TAG_WITH_BACKTICK_PATTERN.test(before)) return true;
  const destination = markdownLinkDestinationScanner(before);
  for (let at = before.indexOf("]("); at >= 0; at = before.indexOf("](", at + 2)) {
    const link = destination(at + 1);
    if (link !== null && before.slice(at + 1, link.end).includes("`")) return true;
  }
  let end = index + 1;
  const latest = Math.min(lines.length, end + CODE_SPAN_MAX_LINES);
  while (end < latest && !BLANK_LINE_PATTERN.test(lines[end]!)) end += 1;
  const text = `${before}\n${lines.slice(index, end).join("\n")}`;
  // Each backtick run as its start and the index just past it.
  const runs: Array<readonly [start: number, end: number]> = [];
  for (let at = text.indexOf("`"); at >= 0;) {
    let runEnd = at + 1;
    while (text[runEnd] === "`") runEnd += 1;
    runs.push([at, runEnd]);
    at = text.indexOf("`", runEnd);
  }
  // The run that closes each one: the next of its length, or one shorter when a backslash
  // escapes its first backtick.
  const closers: Array<number | undefined> = [];
  const nearest = new Map<number, number>();
  for (let run = runs.length - 1; run >= 0; run -= 1) {
    const [at, runEnd] = runs[run]!;
    let slashes = 0;
    while (text[at - 1 - slashes] === "\\") slashes += 1;
    closers[run] = nearest.get(runEnd - at - (slashes % 2));
    nearest.set(runEnd - at, run);
  }
  for (let run = 0; run < runs.length && runs[run]![0] < before.length;) {
    const closer = closers[run];
    if (closer === undefined) run += 1;
    else if (runs[closer]![0] > before.length) return true;
    else run = closer + 1;
  }
  return false;
}

/** Whether the body defines a reference label, matched as CommonMark matches labels. */
type IsDefinedLabel = (label: string) => boolean;

const LINK_LABEL_PATTERN = /\[((?:[^\\[\]]|\\.){0,999})\]/uy;
const DEFINITION_LABEL_PATTERN = /^\s*\[((?:[^\\[\]]|\\.){1,999})\]:/u;

function normalizedLabel(label: string): string {
  return label
    .replace(/[\t\n\r ]+/gu, " ")
    .replace(/^ | $/gu, "")
    .toLowerCase()
    .toUpperCase();
}

function standaloneMarkdownLink(
  trimmed: string,
  isDefined: IsDefinedLabel,
): { label: string; url: string } | null {
  if (!trimmed.startsWith("[")) return null;
  const scanDestination = markdownLinkDestinationScanner(trimmed);
  // A label may nest balanced brackets; an escaped `\]` or one inside a code span never closes it.
  // An inner bracket holding another cannot be a reference label.
  const openers: { start: number; image: boolean; nested: boolean }[] = [];
  let escaped = -1;
  let closeBracket = -1;
  for (let index = 1; index < trimmed.length && closeBracket < 0; index += 1) {
    const character = trimmed[index];
    if (character === "\\") escaped = ++index;
    else if (character === "`") index = codeSpanEnd(trimmed, index) - 1;
    else if (character === "[") {
      if (openers.length > 0) openers.at(-1)!.nested = true;
      const image = trimmed[index - 1] === "!" && escaped < index - 1;
      openers.push({ start: index, image, nested: false });
    } else if (character === "]" && openers.length === 0) closeBracket = index;
    else if (character === "]") {
      const opener = openers.pop()!;
      let end = scanDestination(index + 1)?.end;
      if (end === undefined) {
        // A full reference names its label, while a collapsed `[]` or shortcut reuses the text.
        LINK_LABEL_PATTERN.lastIndex = index + 1;
        const reference = LINK_LABEL_PATTERN.exec(trimmed);
        const label =
          reference?.[1] ||
          (opener.nested || index - opener.start > 1000
            ? undefined
            : trimmed.slice(opener.start + 1, index));
        if (label !== undefined && isDefined(label)) {
          end = reference === null ? index + 1 : reference.index + reference[0].length;
        }
      }
      if (end === undefined) continue;
      // A link cannot contain a link, so one in the label leaves these brackets as text.
      if (!opener.image) return null;
      index = end - 1;
    }
  }
  if (closeBracket < 0 || trimmed[closeBracket + 1] !== "(") return null;
  const destination = scanDestination(closeBracket + 1);
  if (destination === null || destination.end !== trimmed.length) return null;
  let hasCharacterReference = false;
  const url = trimmed
    .slice(destination.hrefStart, destination.hrefEnd)
    .replace(MARKDOWN_DESTINATION_TOKEN_PATTERN, (token, escaped: string | undefined) => {
      if (escaped !== undefined) return escaped;
      hasCharacterReference = true;
      return token;
    });
  return url && !hasCharacterReference ? { label: trimmed.slice(1, closeBracket), url } : null;
}

function attachmentFromLine(
  line: string,
  isDefined: IsDefinedLabel,
): Omit<Extract<PullRequestBodySegment, { kind: "attachment" }>, "id" | "kind"> | null {
  const trimmed = line.trim();
  const link = standaloneMarkdownLink(trimmed, isDefined);
  const url = link?.url ?? BARE_URL_PATTERN.exec(trimmed)?.[1];
  if (url === undefined) return null;
  // Only the path names the file: `report?file=demo.mp4` is a page, not a video.
  const path = webUrl(url)?.pathname;
  if (path === undefined) return null;
  const media = VIDEO_EXTENSION_PATTERN.test(path)
    ? "video"
    : IMAGE_EXTENSION_PATTERN.test(path)
      ? "image"
      : sourceControlClients.mediaUrl(url)?.kind;
  if (media === undefined) return null;
  const label = link?.label.trim();
  return label ? { url, media, label } : { url, media };
}

export function makePullRequestMediaKindAtom(
  fetchMedia: (
    url: string,
    options: { headers: Record<string, string>; signal: AbortSignal },
  ) => Promise<Pick<Response, "ok" | "headers" | "body">>,
) {
  return Atom.family((url: string | null) =>
    Atom.make(
      Effect.promise(async (signal) => {
        if (url === null) return null;
        try {
          const response = await fetchMedia(url, { headers: { Range: "bytes=0-0" }, signal });
          void response.body?.cancel().catch(() => undefined);
          if (!response.ok) return null;
          const type = response.headers.get("content-type")?.trim().toLowerCase();
          if (type?.startsWith("image/")) return "image" as const;
          if (type?.startsWith("video/")) return "video" as const;
          return null;
        } catch {
          return null;
        }
      }),
    ),
  );
}

type TableRows = ReadonlyArray<ReadonlyArray<PullRequestBodyTableCell>>;

/**
 * Cells of a table made only of rows and cells, or null when anything else is in it: a caption,
 * text between cells, a nested table. Cell contents are split on their own, so tables never nest.
 */
function tableRows(html: string, htmlOffset: number, isDefined: IsDefinedLabel): TableRows | null {
  const rows: PullRequestBodyTableCell[][] = [];
  let row: PullRequestBodyTableCell[] | null = null;
  let cell: { tag: string; contentStart: number } | null = null;
  let opened = false;
  let closed = false;
  let cursor = 0;
  for (const match of html.matchAll(TABLE_STRUCTURE_TAG_PATTERN)) {
    const closing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    if (cell !== null) {
      if (!closing || tag !== cell.tag) return null;
      const content = html.slice(cell.contentStart, match.index);
      // Indented HTML would render as a code block once the cell is markdown on its own.
      if (content.split("\n").some((line) => INDENTED_CODE_PATTERN.test(line) && line.trim()))
        return null;
      row!.push({
        header: tag === "th",
        segments: splitBodyAt(content, htmlOffset + cell.contentStart, isDefined),
      });
      cell = null;
    } else {
      if (html.slice(cursor, match.index).trim().length > 0) return null;
      const tableOpen = opened && !closed;
      if (tag === "table") {
        if (closing ? !tableOpen || row !== null : opened) return null;
        opened = true;
        closed = closing;
      } else if (tag === "tr") {
        if (!tableOpen || closing === (row === null)) return null;
        if (closing) rows.push(row!);
        row = closing ? null : [];
      } else if (tag === "td" || tag === "th") {
        if (closing || row === null || CELL_SPAN_PATTERN.test(match[3]!)) return null;
        cell = { tag, contentStart: match.index + match[0].length };
      } else if (!tableOpen || row !== null) {
        return null;
      }
    }
    cursor = match.index + match[0].length;
  }
  if (!closed || html.slice(cursor).trim().length > 0) return null;
  return rows.filter((cells) => cells.length > 0);
}

/**
 * The table opening at `start`, through its matching close. `end` is the last line looked at
 * even when the table is not usable, so the caller never re-reads an inner table on its own.
 */
function mediaTableAt(
  lines: ReadonlyArray<string>,
  start: number,
  startOffset: number,
  isDefined: IsDefinedLabel,
): { end: number; rows: TableRows | null } {
  const lastCandidate = Math.min(start + TABLE_MAX_LINES, lines.length) - 1;
  let depth = 0;
  let end = start;
  for (; ; end += 1) {
    const line = lines[end]!;
    depth +=
      (line.match(TABLE_OPEN_PATTERN)?.length ?? 0) -
      (line.match(TABLE_CLOSE_PATTERN)?.length ?? 0);
    if (depth <= 0 || end === lastCandidate) break;
  }
  if (depth !== 0 || !TABLE_END_PATTERN.test(lines[end]!)) return { end, rows: null };
  // Lifting attachment links out of a table's cells would tear the table apart.
  const rows = tableRows(lines.slice(start, end + 1).join("\n"), startOffset, isDefined);
  const hasMedia = rows?.some((cells) =>
    cells.some((cell) => cell.segments.some((segment) => segment.kind === "attachment")),
  );
  return { end, rows: hasMedia ? rows : null };
}

/**
 * Each markdown segment renders as its own document, so it leads with the body's definitions.
 * Leading, they win over a later redefinition in the segment, as the first one does in the body.
 */
function withDefinitions(
  segment: PullRequestBodySegment,
  definitions: string,
): PullRequestBodySegment {
  if (segment.kind === "attachment") return segment;
  if (segment.kind === "table") {
    return {
      ...segment,
      rows: segment.rows.map((cells) =>
        cells.map((cell) => ({
          ...cell,
          segments: cell.segments.map((inner) => withDefinitions(inner, definitions)),
        })),
      ),
    };
  }
  if (!segment.text.includes("[")) return segment;
  const bomLength = segment.sourceOffset === 0 && segment.text.startsWith("\uFEFF") ? 1 : 0;
  return {
    ...segment,
    text: definitions + segment.text.slice(bomLength),
    sourceOffset: segment.sourceOffset + bomLength - definitions.length,
  };
}

/**
 * The first definition of each label in a body, each on one line so it stands outside the quote or
 * list it was written in, as the client's Markdown parser reads them.
 */
export type FindReferenceDefinitions = (body: string) => ReadonlyArray<string>;

/** How much text the body's definitions may add across all the segments that lead with them. */
const DEFINITIONS_MAX_ADDED_LENGTH = 256 * 1024;

function segmentsWithReferences(segments: ReadonlyArray<PullRequestBodySegment>): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.kind === "markdown") count += segment.text.includes("[") ? 1 : 0;
    else if (segment.kind === "table") {
      for (const cells of segment.rows)
        for (const cell of cells) count += segmentsWithReferences(cell.segments);
    }
  }
  return count;
}

export function splitPullRequestBody(
  body: string,
  findDefinitions: FindReferenceDefinitions,
): ReadonlyArray<PullRequestBodySegment> {
  // Found only once something needs them: most bodies define nothing a media line could use.
  let found: ReadonlyArray<string> | undefined;
  const bodyDefinitions = () => (found ??= body.includes("]:") ? findDefinitions(body) : []);
  let labels: ReadonlySet<string> | undefined;
  const isDefined = (label: string) => {
    labels ??= new Set(
      bodyDefinitions().map((definition) =>
        normalizedLabel(DEFINITION_LABEL_PATTERN.exec(definition)?.[1] ?? ""),
      ),
    );
    const key = normalizedLabel(label);
    return key !== "" && labels.has(key);
  };
  const segments = splitBodyAt(body, 0, isDefined);
  // One markdown segment is the whole body, which resolves its own references.
  const whole = segments.length === 1 && segments[0]!.kind === "markdown";
  if (whole || !body.includes("]:")) return segments;
  const definitions = bodyDefinitions();
  if (definitions.length === 0) return segments;
  const leading = `${definitions.join("\n")}\n\n`;
  // Past the budget the body renders as one document: its media stays links, its references resolve.
  if (leading.length * segmentsWithReferences(segments) > DEFINITIONS_MAX_ADDED_LENGTH) {
    const text = body.replace(/^(?:\r|\n)+/u, "");
    return [
      {
        id: "markdown:0",
        kind: "markdown",
        text: text.trimEnd(),
        sourceOffset: body.length - text.length,
      },
    ];
  }
  return segments.map((segment) => withDefinitions(segment, leading));
}

/** `baseOffset` is where `body` starts in the whole body, so a table cell's edits write back. */
function splitBodyAt(
  body: string,
  baseOffset: number,
  isDefined: IsDefinedLabel,
): ReadonlyArray<PullRequestBodySegment> {
  const segments: PullRequestBodySegment[] = [];
  const markdown: string[] = [];
  let markdownStart = 0;
  let openFence: {
    readonly marker: string;
    /** Content column of the list item it opened in; a less indented line ends item and fence. */
    readonly indent: number;
  } | null = null;
  /** Content columns of the list items a line may continue, innermost last. */
  const listItems: number[] = [];
  // A comment opened mid-line is inline HTML, so it hides nothing past the end of its paragraph.
  let openComment: OpenComment | null = null;
  let openPre = false;

  // Blank lines around a run are dropped, but never leading spaces: four of them open an
  // indented code block, so trimming a run would silently turn code into prose.
  const flushMarkdown = () => {
    const joined = markdown.join("\n");
    const text = joined.replace(/^(?:\r?\n)+/u, "");
    const sourceOffset = markdownStart + joined.length - text.length;
    markdown.length = 0;
    if (text.trim().length > 0) {
      segments.push({
        id: `markdown:${segments.length}`,
        kind: "markdown",
        text: text.trimEnd(),
        sourceOffset,
      });
    }
  };

  const lines = body.replace(/\r(?!\n)/gu, "\n").split("\n");
  let flowLine: ReturnType<typeof markdownFlowLineLookup> | undefined;
  let tableScannedThrough = -1;
  let lineStart = baseOffset;
  for (let index = 0; index < lines.length; lineStart += lines[index]!.length + 1, index += 1) {
    const line = lines[index]!;
    // A UTF-8 BOM at the start of the body is ignored by Markdown parsers, so syntax on line 0
    // (fences, lists, indented code, comments, bare media) matches after it while keeping `line`
    // intact for segment offsets.
    const scanLine =
      index === 0 && baseOffset === 0 && line.startsWith("\uFEFF") ? line.slice(1) : line;
    if (markdown.length === 0) markdownStart = lineStart;
    if (openPre) {
      openPre = !HTML_PRE_END_PATTERN.test(scanLine);
      markdown.push(line);
      continue;
    }
    if (openComment !== null) {
      openComment =
        openComment === "inline" && scanLine.trim().length === 0
          ? null
          : commentAfter(scanLine, openComment);
      markdown.push(line);
      continue;
    }
    const indent = indentColumns(scanLine);
    const blank = scanLine.trim().length === 0;
    if (openFence !== null && !blank && indent < openFence.indent) openFence = null;
    const fenceMatch = FENCE_PATTERN.exec(scanLine);
    // Only a list starting at 1 can interrupt a paragraph, so `2. ~~~` there is prose.
    const ordered = openFence === null ? /^\d+/u.exec(fenceMatch?.[1] ?? "")?.[0] : undefined;
    const orderedKind =
      ordered && ordered !== "1" ? (flowLine ??= markdownFlowLineLookup(body))(index + 1) : null;
    if (orderedKind === "paragraph" || orderedKind === "inline-code") {
      markdown.push(line);
      continue;
    }
    if (openFence === null && !blank) {
      while (indent < (listItems.at(-1) ?? 0)) listItems.pop();
      const item = THEMATIC_BREAK_PATTERN.test(scanLine) ? null : LIST_ITEM_PATTERN.exec(scanLine);
      if (item !== null && indent - (listItems.at(-1) ?? 0) <= 3) {
        listItems.push(indent + item[1]!.length + (item[2]!.length > 4 ? 1 : item[2]!.length));
      }
    }
    if (openFence !== null) {
      // A fence closes only on the same marker, at least as long as the one that opened it, with
      // nothing after it and at most three columns past its item's content: `~~~` cannot end a
      // ``` block, ```` ```ts ```` opens a nested fence, and a tab-indented ``` is content.
      if (
        fenceMatch !== null &&
        fenceMatch[1] === undefined &&
        fenceMatch[2]![0] === openFence.marker[0] &&
        fenceMatch[2]!.length >= openFence.marker.length &&
        fenceMatch[3]!.trim().length === 0 &&
        indent - openFence.indent <= 3
      ) {
        openFence = null;
      }
      markdown.push(line);
      continue;
    }
    // On a list marker `indent` is the marker's, left of the content of the item it opened.
    const container = listItems.at(-1) ?? 0;
    if (fenceMatch !== null && indent - container <= 3) {
      const fence = fenceMatch[2]!;
      // A backtick fence's info string cannot hold a backtick, so ```` ```npm test``` ```` is text,
      // not an opener that would flip every later fence. Media in a span it opens is kept below.
      const isText = fence[0] === "`" && fenceMatch[3]!.includes("`");
      if (!isText) {
        openFence = { marker: fence, indent: container };
        markdown.push(line);
        continue;
      }
    }
    if (INDENTED_CODE_PATTERN.test(scanLine)) {
      markdown.push(line);
      continue;
    }
    if (scanLine.includes("<!--")) {
      openComment = commentAfter(scanLine, null);
      if (openComment !== null || HTML_COMMENT_START_PATTERN.test(scanLine)) {
        markdown.push(line);
        continue;
      }
    }
    if (HTML_PRE_START_PATTERN.test(scanLine)) {
      openPre = !HTML_PRE_END_PATTERN.test(scanLine);
      markdown.push(line);
      continue;
    }

    if (index > tableScannedThrough && TABLE_START_PATTERN.test(scanLine)) {
      const table = mediaTableAt(lines, index, lineStart, isDefined);
      tableScannedThrough = table.end;
      if (table.rows !== null) {
        flushMarkdown();
        segments.push({ id: `table:${segments.length}`, kind: "table", rows: table.rows });
        for (; index < table.end; index += 1) lineStart += lines[index]!.length + 1;
        continue;
      }
    }

    const bareAttachment = attachmentFromLine(scanLine, isDefined);
    const isVideoTag = STANDALONE_VIDEO_TAG_PATTERN.test(scanLine);
    // Media inside a code span that opened on an earlier line is part of the example. The parse
    // settles it; past its budget the line is lifted as before.
    if (
      (bareAttachment !== null || isVideoTag) &&
      mayStartInCodeSpan(lines, index - markdown.length, index) &&
      (flowLine ??= markdownFlowLineLookup(body))(index + 1) === "inline-code"
    ) {
      markdown.push(line);
      continue;
    }
    if (bareAttachment !== null) {
      flushMarkdown();
      segments.push({ id: `attachment:${segments.length}`, kind: "attachment", ...bareAttachment });
      continue;
    }

    if (!isVideoTag) {
      markdown.push(line);
      continue;
    }
    const lastCandidate = Math.min(index + VIDEO_TAG_MAX_LINES, lines.length) - 1;
    let cursor = index;
    while (cursor < lastCandidate && !VIDEO_TAG_CLOSE_PATTERN.test(lines[cursor]!)) {
      cursor += 1;
    }
    const source = VIDEO_TAG_END_PATTERN.test(lines[cursor]!)
      ? videoTagSource(lines.slice(index, cursor + 1).join("\n"))
      : undefined;
    if (source !== undefined && webUrl(source) !== null) {
      flushMarkdown();
      segments.push({
        id: `attachment:${segments.length}`,
        kind: "attachment",
        url: source,

        media: "video",
      });
      for (; index < cursor; index += 1) lineStart += lines[index]!.length + 1;
    } else {
      // Unclosed, or nothing linkable in it: prose. Only this line is consumed, so the
      // lines that were looked at are still parsed on their own terms.
      markdown.push(line);
    }
  }

  flushMarkdown();
  return segments;
}
let githubEmojiByAlias: ReadonlyMap<string, string> | undefined;
const githubEmojiAlias = /:([a-z\d_+-]+)(?=:)/gu;

/** GitHub's `:alias:` emoji in `text`; a colon closes one alias only, so `:tada:tada:` has one. */
export function githubEmojiAliases(
  text: string,
): ReadonlyArray<{ readonly index: number; readonly text: string; readonly emoji: string }> {
  githubEmojiByAlias ??= new Map(
    GITHUB_EMOJI_ALIASES.trim()
      .split("\n")
      .map((line) => {
        const space = line.indexOf(" ");
        return [line.slice(0, space), line.slice(space + 1)] as const;
      }),
  );
  const found: { index: number; text: string; emoji: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(githubEmojiAlias)) {
    const emoji = githubEmojiByAlias.get(match[1]!);
    if (emoji === undefined || match.index < end) continue;
    end = match.index + match[0].length + 1;
    found.push({ index: match.index, text: `${match[0]}:`, emoji });
  }
  return found;
}

export function expandGithubEmojiAliases(text: string): string {
  let expanded = "";
  let start = 0;
  for (const alias of githubEmojiAliases(text)) {
    expanded += text.slice(start, alias.index) + alias.emoji;
    start = alias.index + alias.text.length;
  }
  return start === 0 ? text : expanded + text.slice(start);
}
