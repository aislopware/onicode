import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@onicode/contracts";

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const NON_ASCII = /[^\x00-\x7f]/;
// Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
const EXTENDER = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;
const PREPEND =
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}\u{111C3}\u{113D1}\u{1193F}\u{11941}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;
const CONTROL = /^(?:[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]|(?=\p{Cn})\p{Default_Ignorable_Code_Point})$/u;
// UAX #29 GB4/GB5 (Control | CR | LF): excludes Extend (ZWNJ, tag chars, EXTENDER), ZWJ, and Prepend.
const isBreakControl = (cp: number) => {
  if (cp === 0x200c || cp === 0x200d || (cp >= 0xe0020 && cp <= 0xe007f)) return false;
  const ch = String.fromCodePoint(cp);
  return CONTROL.test(ch) && !PREPEND.test(ch) && !EXTENDER.test(ch);
};
// UAX #29 GB9c: an Indic consonant after a virama joins the previous consonant's cluster.
const CONJUNCT_LINKER = /[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D]/u;
const CONJUNCT_CONSONANT =
  /[\u0915-\u0939\u0958-\u095F\u0978-\u097F\u0995-\u09A8\u09AA-\u09B0\u09B2\u09B6-\u09B9\u09DC\u09DD\u09DF\u09F0\u09F1\u0A95-\u0AA8\u0AAA-\u0AB0\u0AB2\u0AB3\u0AB5-\u0AB9\u0AF9\u0B15-\u0B28\u0B2A-\u0B30\u0B32\u0B33\u0B35-\u0B39\u0B5C\u0B5D\u0B5F\u0B71\u0C15-\u0C28\u0C2A-\u0C39\u0C58-\u0C5A\u0D15-\u0D3A]/u;
// Indic_Conjunct_Break=Extend: grapheme extenders and ZWJ, but not ZWNJ, which explicitly breaks the conjunct.
const CONJUNCT_EXTEND = /(?!\u200c)[\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u;

// Hermes has no Intl.Segmenter; there marks, skin tones, ZWJ joins and tag-sequence flags stay
// with their base.
let segmenter: Intl.Segmenter | null | undefined;
const graphemes = () =>
  (segmenter ??=
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? // oxlint-disable-next-line onicode/no-hermes-unsupported-apis -- feature-detected above
        new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null);
// Segmenting only around a cut keeps long text cheap; real clusters are far shorter.
const GRAPHEME_WINDOW = 64;
// U+1F1E6 to U+1F1FF, as UTF-16.
const isRegionalIndicator = (text: string, at: number) => {
  const low = text.charCodeAt(at + 1);
  return at >= 0 && text.charCodeAt(at) === 0xd83c && low >= 0xdde6 && low <= 0xddff;
};
const splitsPair = (text: string, at: number) =>
  isLowSurrogate(text.charCodeAt(at)) && isHighSurrogate(text.charCodeAt(at - 1));
const codePointStart = (text: string, at: number) => (splitsPair(text, at) ? at - 1 : at);
const codePointEnd = (text: string, at: number) => at + (splitsPair(text, at + 1) ? 2 : 1);
const isUnicodeMark = (text: string, at: number) =>
  /\p{M}/u.test(String.fromCodePoint(text.codePointAt(at) ?? 0));
const isConjunctLinked = (text: string, at: number) => {
  const cp = text.codePointAt(at);
  if (cp === undefined || !CONJUNCT_CONSONANT.test(String.fromCodePoint(cp))) return false;
  let pos = at;
  let linked = false;
  while (pos > 0) {
    pos = codePointStart(text, pos - 1);
    const ch = String.fromCodePoint(text.codePointAt(pos) ?? 0);
    if (CONJUNCT_EXTEND.test(ch)) {
      linked ||= CONJUNCT_LINKER.test(ch);
      continue;
    }
    return linked && CONJUNCT_CONSONANT.test(ch);
  }
  return false;
};
const joinsPrevious = (text: string, at: number) => {
  const point = text.codePointAt(at) ?? 0;
  const prevPoint = text.codePointAt(codePointStart(text, at - 1)) ?? 0;
  // UAX #29 GB3: CR × LF
  if (point === 0x0a && prevPoint === 0x0d) return true;
  // UAX #29 GB4 & GB5: (Control | CR | LF) ÷ and ÷ (Control | CR | LF)
  if (isBreakControl(prevPoint) || isBreakControl(point)) return false;
  return (
    point === 0x200c ||
    point === 0x200d ||
    // UAX #29 GB11: ZWJ does not join a following regional indicator.
    (prevPoint === 0x200d && !isRegionalIndicator(text, at)) ||
    // Thai/Lao AM vowels (U+0E33, U+0EB3) are Lo letters with SpacingMark grapheme-break class.
    point === 0x0e33 ||
    point === 0x0eb3 ||
    (point >= 0x1f3fb && point <= 0x1f3ff) ||
    (point >= 0xe0020 && point <= 0xe007f) ||
    /\p{M}/u.test(String.fromCodePoint(point)) ||
    isConjunctLinked(text, at)
  );
};

/** Trims a cut prefix, also dropping trailing Prepend characters that would join `next` (UAX #29 GB9b). */
export function trimCutPrefix(prefix: string, next: string): string {
  const trimmed = prefix.trimEnd();
  const after = trimmed.length < prefix.length ? prefix.slice(trimmed.length) : next;
  const cp = after.codePointAt(0);
  if (cp === undefined || isBreakControl(cp)) return trimmed;
  let end = trimmed.length;
  while (end > 0) {
    const ch = Array.from(trimmed.slice(Math.max(0, end - 2), end)).at(-1) ?? "";
    if (!PREPEND.test(ch)) break;
    end -= ch.length;
  }
  return end === trimmed.length
    ? trimmed
    : trimCutPrefix(trimmed.slice(0, end), trimmed.slice(end));
}

function segmentClusterAt(
  segments: Intl.Segmenter,
  text: string,
  index: number,
): { start: number; end: number } {
  for (let reach = GRAPHEME_WINDOW; ; reach *= 2) {
    let from = Math.max(0, index - reach);
    if (splitsPair(text, from)) from--;
    // Flags pair regional indicators from the start of their run, so the window starts on a pair.
    if (isRegionalIndicator(text, from)) {
      let run = from;
      while (isRegionalIndicator(text, run - 2)) run -= 2;
      if ((from - run) % 4 !== 0) from -= 2;
    }
    let to = Math.min(text.length, index + reach);
    if (splitsPair(text, to)) to++;
    const window = segments.segment(text.slice(from, to));
    const cluster = window.containing(index - from);
    if (cluster === undefined) return { start: index, end: index };
    const start = from + cluster.index;
    const end = start + cluster.segment.length;
    // Cut-off left context can only end the window's first segment early, so a cluster that is
    // its first or second segment, or reaches its end, may run on outside it: widen and retry.
    const firstEnd = window.containing(0)?.segment.length ?? 0;
    if ((from === 0 || cluster.index > firstEnd) && (to === text.length || end < to)) {
      return { start, end };
    }
  }
}

const joinsMarkBackward = (text: string, at: number) =>
  at > 0 &&
  isUnicodeMark(text, at) &&
  !isBreakControl(text.codePointAt(codePointStart(text, at - 1)) ?? 0);

const joinsMarkForward = (text: string, at: number) =>
  at < text.length &&
  isUnicodeMark(text, at) &&
  !isBreakControl(text.codePointAt(codePointStart(text, at - 1)) ?? 0);

/** Start of the user-perceived character holding `text[index]`, for `0 < index < length`. */
function graphemeStart(text: string, index: number): number {
  // Cluster start depends only on context through the code point at `index`, never trailing text.
  const prefix = text.slice(0, codePointEnd(text, index));
  const segments = graphemes();
  if (segments === null) {
    let start = codePointStart(prefix, index);
    while (start > 0 && joinsPrevious(prefix, start)) start = codePointStart(prefix, start - 1);
    if (isRegionalIndicator(prefix, start)) {
      let run = start;
      while (isRegionalIndicator(prefix, run - 2)) run -= 2;
      if ((start - run) % 4 !== 0) start -= 2;
    }
    return start;
  }
  let { start } = segmentClusterAt(segments, prefix, index);
  // UAX #29 leaves some spacing marks (such as Myanmar U+102B) in their own cluster; keep them
  // with their base without crossing GB4 control/CR/LF boundaries, matching the fallback above.
  while (joinsMarkBackward(prefix, start)) {
    while (joinsMarkBackward(prefix, start)) {
      start = codePointStart(prefix, start - 1);
    }
    if (start === 0 || isUnicodeMark(prefix, start)) break;
    const previous = segmentClusterAt(segments, prefix, start).start;
    if (previous >= start) break;
    start = previous;
  }
  return start;
}

/** End of the user-perceived character starting at `start < index` and holding `text[index]`. */
function graphemeEnd(text: string, index: number, start: number): number {
  const segments = graphemes();
  if (segments === null) {
    let end =
      isRegionalIndicator(text, start) && isRegionalIndicator(text, start + 2)
        ? start + 4
        : codePointEnd(text, start);
    while (end < text.length && joinsPrevious(text, end)) end = codePointEnd(text, end);
    return end;
  }
  let { end } = segmentClusterAt(segments, text, index);
  while (joinsMarkForward(text, end)) {
    let lastMark = end;
    while (joinsMarkForward(text, end)) {
      lastMark = end;
      end = codePointEnd(text, end);
    }
    const next = segmentClusterAt(segments, text, lastMark).end;
    if (next > end) end = next;
  }
  return end;
}

// Nothing below U+0300, in Katakana (U+30A0..U+30FF), or in basic Han (U+4E00..U+9FFF)
// joins its neighbor, except CR LF. Combining voice marks U+3099/U+309A are below U+30A0.
const isSimpleCode = (code: number) =>
  code < 0x300 || (code >= 0x30a0 && code <= 0x30ff) || (code >= 0x4e00 && code <= 0x9fff);
const surelySplits = (text: string, index: number) => {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return isSimpleCode(before) && isSimpleCode(after) && !(before === 13 && after === 10);
};

/**
 * `index`, or the start of the character it falls inside, so cutting `text` there keeps
 * surrogate pairs, combining marks, skin tones, flags and ZWJ emoji whole.
 */
export function graphemeFloor(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return surelySplits(text, index) ? index : graphemeStart(text, index);
}

/** `index`, or the end of the character it falls inside; `graphemeFloor` mirrored. */
export function graphemeCeil(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (surelySplits(text, index)) return index;
  const start = graphemeStart(text, index);
  return start < index ? graphemeEnd(text, index, start) : index;
}

/** `text` trimmed to at most `maxLength` code points plus "...", never inside a character. */
export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  if (
    Number.isInteger(maxLength) &&
    maxLength >= 0 &&
    !NON_ASCII.test(trimmed.slice(0, maxLength + 1))
  ) {
    return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength).trimEnd() + "...";
  }
  let end = 0;
  for (let kept = 0; kept < maxLength && end < trimmed.length; kept++) {
    end = codePointEnd(trimmed, end);
  }
  if (end >= trimmed.length) return trimmed;
  const cut = graphemeFloor(trimmed, end);
  return `${trimCutPrefix(trimmed.slice(0, cut), trimmed.slice(cut))}...`;
}

const isWhitespace = (text: string, at: number) => /\s/.test(text.charAt(at));

/**
 * Where to end the start of `text` kept within `limit` UTF-16 units: before its last whitespace
 * run, unless that keeps half or less (text such as Chinese has no spaces to cut at), else at the
 * limit, never inside a character.
 */
export function wordCutEnd(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  let end = limit;
  while (end > 0 && !isWhitespace(text, end)) end--;
  while (end > 0 && isWhitespace(text, end - 1)) end--;
  if (end > limit / 2) return end;
  end = graphemeFloor(text, limit);
  while (end > 1 && isWhitespace(text, end - 1)) end--;
  return end;
}

/** Where to start the end of `text` kept within `limit` UTF-16 units; `wordCutEnd` mirrored. */
export function wordCutStart(text: string, limit: number): number {
  const from = Math.max(0, text.length - limit);
  if (from === 0) return 0;
  let start = from;
  if (!isWhitespace(text, from - 1)) {
    while (start < text.length && !isWhitespace(text, start)) start++;
  }
  while (start < text.length && isWhitespace(text, start)) start++;
  if (start < from + limit / 2) return start;
  start = graphemeCeil(text, from);
  while (start < text.length - 1 && isWhitespace(text, start)) start++;
  return start;
}

/** Trims a thread search query and cuts it to the contract limit without splitting a grapheme. */
export function normalizeThreadSearchQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length <= THREAD_SEARCH_QUERY_MAX_LENGTH) return trimmed;
  const cut = graphemeFloor(trimmed, THREAD_SEARCH_QUERY_MAX_LENGTH);
  return trimCutPrefix(trimmed.slice(0, cut), trimmed.slice(cut));
}
