import { decodeString } from "micromark-util-decode-string";
import { HTML_COMMENT, HTML_TAG_ATTRIBUTES } from "./htmlSyntax.ts";
import { markdownMathRanges } from "./markdownMath.ts";
import { parseUrl } from "./url.ts";

export interface PastedTextRun {
  readonly text: string;
  /** The `href` of the anchor this text is the label of, as the clipboard wrote it. */
  readonly href?: string | undefined;
  /** Nearest enclosing list item, so plain-text list markers are skipped once per item. */
  readonly listItem?: object | undefined;
}

// Prose that would read as inline Markdown once pasted back: a backslash before punctuation,
// backticks, brackets, tag or autolink starts, character references, and emphasis or strikethrough
// runs (user remark-gfm sets singleTilde: false). `\[…\]` reads as display math, so a closing
// bracket stays bare and a label's brackets go out as character references.
const INLINE_MARKDOWN =
  /\\(?=[!-/:-@[-`{-~\n]|$)|[`[\]]|<(?=[A-Za-z/!?])|&(?=#?[A-Za-z0-9]+;)|\*+|_+|~{2,}/g;
const PROSE_MARKERS = new RegExp(`${INLINE_MARKDOWN.source}|\\$`, "g");

// A drive path shows backslash escapes as written, and `\[` there still reads as math.
const DRIVE_PATH_MARKUP = /(?<!\\)\\*(?:[[\]`]|$)/g;
// Matches the start of a drive path inside a whitespace-free word (`\S+`) in linear time.
const DRIVE_PATH_START = /(?:^|\W)[A-Za-z]:(?:[\\/]|$)/;
export const DRIVE_COLON = /(^|\W)([A-Za-z]):(?=[\\/])/g;
const ODD_BACKSLASH = /(?:^|[^\\])(?:\\\\)*\\$/;

const CHARACTER_REFERENCE: Record<string, string> = {
  "\\": "&#92;",
  "[": "&#91;",
  "]": "&#93;",
  "`": "&#96;",
};

const characterReferences = (text: string) =>
  text.replace(/[\\[\]`]/g, (character) => CHARACTER_REFERENCE[character]!);

/** The paragraph's raw text before and after the text being escaped. */
export interface ProseParagraph {
  readonly before: string;
  readonly after: string;
}

/**
 * Keeps a drive path as written while no backslash in it pairs with a bracket as math. In a link
 * label, `label` also keeps what would end or nest the label, or open code, from doing so.
 */
function escapeDrivePath(
  path: string,
  label: boolean,
  last: boolean,
  pairsAsMath: (mark: "[" | "]", start: number, end: number) => boolean,
): string {
  return path.replace(DRIVE_PATH_MARKUP, (run, offset: number) => {
    const mark = run.at(-1);
    if (mark === "[" || mark === "]") {
      if (label) return characterReferences(run);
      return run.length > 1 && pairsAsMath(mark, offset, offset + run.length)
        ? characterReferences(run.slice(0, -1)) + mark
        : run;
    }
    if (mark === "`") return label && run.length % 2 === 1 ? characterReferences(run) : run;
    // A label's closing bracket would be escaped by a backslash that ends it.
    return label && last ? characterReferences(run) : run;
  });
}

function escapeMarkdownWords(
  text: string,
  {
    label,
    readParagraph,
    escapeDollars,
  }: {
    readonly label: boolean;
    readonly readParagraph: () => ProseParagraph | undefined;
    readonly escapeDollars: boolean;
  },
): string {
  const markers = escapeDollars ? PROSE_MARKERS : INLINE_MARKDOWN;
  return text.replace(/\S+/g, (word, wordOffset: number) => {
    // Check each word once; testing every escape's growing prefix would be quadratic.
    const drive = DRIVE_PATH_START.exec(word);
    const driveStart = drive ? drive.index + drive[0].search(/[A-Za-z]/) + 2 : word.length;
    let bypassDrive = false;
    let prefix = "";
    let prefixCursor = 0;
    const escaped = word.replace(markers, (match: string, offset: number) => {
      if (match === "]" && !label) return match;
      const before = text[wordOffset + offset - 1];
      const after = text[wordOffset + offset + match.length];
      if (match === "\\" && after !== undefined && /[^\S\n]/.test(after)) return match;
      // A text node's edge may touch another node's markers, so it counts as neither.
      const between = (pattern: RegExp) =>
        before !== undefined && after !== undefined && pattern.test(before) && pattern.test(after);
      if (/[*_~]/.test(match[0]!) && between(/\s/)) return match;
      if (match[0] === "_" && between(/[\p{L}\p{N}]/u)) return match;
      const replacement =
        label && (match === "[" || match === "]")
          ? characterReferences(match)
          : match.replace(/[\s\S]/g, "\\$&");
      if (offset < driveStart) {
        prefix += word.slice(prefixCursor, offset) + replacement;
        prefixCursor = offset + match.length;
      } else if (!(label && (match === "[" || match === "]" || match === "`"))) {
        bypassDrive ||=
          match === "\\"
            ? !label && (after === undefined || after === "\n")
            : !(match.length === 1 && ODD_BACKSLASH.test(word.slice(0, offset)));
      }
      return replacement;
    });
    if (driveStart === word.length || bypassDrive) {
      return escaped === word ? word : escaped.replace(DRIVE_COLON, "$1$2\\:");
    }
    const prose = prefix + word.slice(prefixCursor, driveStart);
    const last = wordOffset + word.length === text.length;
    const pathStart = wordOffset + driveStart;
    // Prose `[` goes out as `\[`, so any `[` before a drive path's `\]` may open math it closes.
    const pairsAsMath = (mark: "[" | "]", start: number, end: number) =>
      mark === "["
        ? text.includes("\\]", pathStart + end) || readParagraph()?.after.includes("\\]") === true
        : text.lastIndexOf("[", pathStart + start - 1) !== -1 ||
          readParagraph()?.before.includes("[") === true;
    return prose + escapeDrivePath(word.slice(driveStart), label, last, pairsAsMath);
  });
}

/**
 * Escapes rendered prose so it parses back to the same text, leaving runs that cannot open or close.
 * In a link label, `label` also escapes what would end or nest the label. `paragraph` is the text
 * around `text`, which a drive path's `\[` or `\]` or a `$` could pair with as math.
 */
export function escapeMarkdownProse(
  text: string,
  {
    label = false,
    paragraph,
  }: { readonly label?: boolean; readonly paragraph?: () => ProseParagraph } = {},
): string {
  let cachedParagraph: ProseParagraph | undefined;
  let paragraphRead = false;
  const readParagraph = () => {
    if (!paragraphRead) {
      paragraphRead = true;
      cachedParagraph = paragraph?.();
    }
    return cachedParagraph;
  };
  if (!text.includes("$")) {
    return escapeMarkdownWords(text, { label, readParagraph, escapeDollars: false });
  }
  const surrounding = readParagraph();
  if (surrounding?.before.includes("$") || surrounding?.after.includes("$")) {
    return escapeMarkdownWords(text, { label, readParagraph, escapeDollars: true });
  }
  // Check math on the already-escaped output so `\$x$` (which escapes to `\\$x$`) and cascading
  // pairs (`$a $b$c$`) are escaped, while lone `$` and non-math prices stay bare.
  const withoutDollarEscapes = escapeMarkdownWords(text, {
    label,
    readParagraph,
    escapeDollars: false,
  });
  return markdownMathRanges(withoutDollarEscapes).length > 0
    ? escapeMarkdownWords(text, { label, readParagraph, escapeDollars: true })
    : withoutDollarEscapes;
}

// Checked by shape, not with URL: React Native's URL validates nothing, and both clients must agree.
const LINK_DESTINATION =
  /^(?:https?:\/\/(?:[^\s/?#@]*@)?(?:\[[\d:A-Fa-f.]+\]|[^\s/?#@:[\]]+)(?::\d*)?(?:[/?#]|$)|mailto:\S)/i;

function linkDestination(href: string): string | undefined {
  const trimmed = href.trim();
  if (!LINK_DESTINATION.test(trimmed)) return undefined;
  // Lowercase like URL would: the renderer's sanitizer matches schemes case-sensitively.
  return trimmed
    .replace(/^[a-z]+:/i, (scheme) => scheme.toLowerCase())
    .replace(/[\s\p{Cc}<>]/gu, encodeURIComponent);
}

const sameWebUrl = (label: string, href: string): boolean =>
  /^https?:\/\/[^\s\p{C}<>`"\\]+(?<![?!.,:*_~';)])$/iu.test(label) &&
  parseUrl(label)?.href === (parseUrl(href)?.href ?? null);

export const autolinksBare = (label: string, href: string): boolean =>
  /^https?:/i.test(href) ? sameWebUrl(label, href) : label === href;

const GFM_TRAILING_PUNCTUATION = /^[?!.,:*_~']+$/;

function bareWebUrlEndsBefore(following: string): boolean {
  const suffix = /^[^ \t\r\n<]*/.exec(following)?.[0];
  return !suffix || GFM_TRAILING_PUNCTUATION.test(suffix);
}

const LIST_MARKER = /(?:\d{1,9}[.)]|[•◦▪‣·*+-])(?=\s)/y;

/**
 * Restores link destinations only when the visible runs and the plain clipboard describe the
 * same text. The plain rendition owns line breaks and spacing.
 */
export function restoreMarkdownLinkRuns(
  plain: string,
  runs: Iterable<PastedTextRun>,
  options?: {
    readonly isBareWebUrl?: (label: string, href: string, following: () => string) => boolean;
  },
): string {
  const characters = /\S/g;
  const markedItems = new Set<object>();
  const parts: string[] = [];
  let resultEnd = 0;
  for (const run of runs) {
    let start: number | undefined;
    let end = 0;
    for (const character of run.text.matchAll(/\S/g)) {
      let match = characters.exec(plain);
      // List markers are not HTML text, but some apps write them into the plain text.
      const item = run.listItem;
      if (match && match[0] !== character[0] && item && !markedItems.has(item)) {
        LIST_MARKER.lastIndex = match.index;
        if (LIST_MARKER.test(plain)) {
          characters.lastIndex = LIST_MARKER.lastIndex;
          match = characters.exec(plain);
        }
      }
      if (item) markedItems.add(item);
      if (match?.[0] !== character[0]) return plain;
      start ??= match.index;
      end = match.index + 1;
    }
    if (run.href === undefined || start === undefined) continue;
    const href = linkDestination(run.href);
    if (href === undefined) continue;
    const label = plain.slice(start, end);
    const bare = options?.isBareWebUrl
      ? options.isBareWebUrl(label, href, () => plain.slice(end))
      : autolinksBare(label, href) &&
        (!/^https?:/i.test(href) || bareWebUrlEndsBefore(plain.slice(end)));
    if (bare) continue;
    const prefix = plain.slice(resultEnd, start).replace(/(?<!\\)((?:\\\\)*)([!\\])$/, "$1\\$2");
    const destination = href.replaceAll("&", "&amp;").replace(/[\\()]/g, "\\$&");
    parts.push(
      prefix,
      label.replace(
        /\S(?:[^\n]*\S)?/g,
        (line, lineOffset: number) =>
          `[${escapeMarkdownProse(line, {
            label: true,
            paragraph: () => ({
              before: plain.slice(0, start + lineOffset),
              after: plain.slice(start + lineOffset + line.length),
            }),
          })}](${destination})`,
      ),
    );
    resultEnd = end;
  }
  if (characters.exec(plain) || parts.length === 0) return plain;
  return parts.join("") + plain.slice(resultEnd);
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const TOKEN = new RegExp(
  String.raw`${HTML_COMMENT}|<[!?][^>]*>?|<(\/?)([A-Za-z][^\s/>]*)(${HTML_TAG_ATTRIBUTES})(?:>|$)|[^<]+|<`,
  "gy",
);
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

interface OpenElement {
  readonly name: string;
  readonly removed: boolean;
  readonly invisible: boolean;
  readonly code: boolean;
  anchor?: { readonly href: string; text: string; readonly listItem?: object | undefined };
}

// micromark decodes character references; doubling backslashes keeps its escapes from applying.
const decodeHtml = (text: string) => decodeString(text.replaceAll("\\", "\\\\"));

function inlineStyle(style: string | undefined) {
  let display: string | undefined;
  let visibility: string | undefined;
  for (const declaration of style?.split(";") ?? []) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .replace(/!\s*important\s*$/i, "")
      .trim()
      .toLowerCase();
    if (property === "display") display = value;
    else if (property === "visibility") visibility = value;
  }
  return { display, visibility };
}

/**
 * The visible text of clipboard HTML in document order, each link's label as one run. Clipboard
 * HTML is serialized by a browser, so a tag stack is enough without a full HTML parser.
 */
function pastedHtmlTextRuns(html: string): PastedTextRun[] {
  const runs: PastedTextRun[] = [];
  const stack: OpenElement[] = [];
  const close = (index: number) => {
    for (const element of stack.splice(index).reverse()) {
      if (element.anchor) runs.push(element.anchor);
    }
  };
  TOKEN.lastIndex = 0;
  for (let token = TOKEN.exec(html); token; token = TOKEN.exec(html)) {
    const [raw, closing, rawName, rawAttributes = ""] = token;
    if (rawName === undefined) {
      const parent = stack.at(-1);
      if (raw.startsWith("<!") || raw.startsWith("<?") || parent?.removed || parent?.invisible)
        continue;
      const text = decodeHtml(raw);
      const anchor = stack.findLast((element) => element.anchor)?.anchor;
      if (anchor) anchor.text += text;
      else
        runs.push({
          text,
          listItem: stack.findLast((element) => element.name === "li"),
        });
      continue;
    }
    const name = rawName.toLowerCase();
    if (closing) {
      const index = stack.findLastIndex((element) => element.name === name);
      if (index >= 0) close(index);
      continue;
    }
    if (name === "script" || name === "style") {
      const end = html.slice(TOKEN.lastIndex).search(new RegExp(`</${name}[\\s/>]`, "i"));
      TOKEN.lastIndex = end < 0 ? html.length : TOKEN.lastIndex + end;
      continue;
    }
    if (VOID_ELEMENTS.has(name)) continue;
    const attributes = new Map<string, string>();
    for (const [, key, double, single, unquoted] of rawAttributes.matchAll(ATTRIBUTE)) {
      const attribute = key!.toLowerCase();
      if (!attributes.has(attribute))
        attributes.set(attribute, decodeHtml(double ?? single ?? unquoted ?? ""));
    }
    if (name === "a") {
      // An anchor cannot nest; the parser closes the open one first.
      const open = stack.findLastIndex((element) => element.name === "a");
      if (open >= 0) close(open);
    }
    const parent = stack.at(-1);
    const { display, visibility } = inlineStyle(attributes.get("style"));
    // Visibility inherits, but a visible descendant can override a hidden ancestor.
    const inheritsHidden = parent?.invisible ?? false;
    const element: OpenElement = {
      name,
      removed:
        (parent?.removed ?? false) ||
        name === "template" ||
        attributes.has("hidden") ||
        display === "none",
      invisible:
        visibility === "hidden" ||
        visibility === "collapse" ||
        (inheritsHidden && visibility !== "visible" && visibility !== "initial"),
      code: (parent?.code ?? false) || name === "pre" || name === "code",
    };
    const href = attributes.get("href");
    // Linked identifiers in API docs code samples must stay literal code.
    if (name === "a" && href !== undefined && !element.code && !element.removed)
      element.anchor = {
        href,
        text: "",
        listItem: stack.findLast((open) => open.name === "li"),
      };
    stack.push(element);
  }
  close(0);
  return runs;
}

/** Restores pasted link destinations from clipboard HTML without a DOM, for clients that have none. */
export function restorePastedHtmlLinks(text: string, html: string): string {
  // Old Mac apps end lines with a bare carriage return, which Markdown lines must not contain.
  const plain = text.replace(/\r\n?/g, "\n");
  if (!plain || !/<a[\s>]/i.test(html)) return plain;
  return restoreMarkdownLinkRuns(plain, pastedHtmlTextRuns(html));
}
