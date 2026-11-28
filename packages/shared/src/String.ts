export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  const characters = Array.from(trimmed);
  if (characters.length <= maxLength) {
    return trimmed;
  }

  let end = Math.trunc(maxLength);
  while (end > 0 && /\p{M}/u.test(characters[end] ?? "")) {
    end -= 1;
  }

  return `${characters.slice(0, end).join("").trimEnd()}...`;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// Hermes has no Intl.Segmenter; there only surrogate pairs are kept whole.
let segmenter: Intl.Segmenter | null | undefined;
const graphemes = () =>
  (segmenter ??=
    typeof Intl.Segmenter === "function"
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

/** Bounds of the user-perceived character holding `text[index]`, for `0 < index < length`. */
function graphemeAt(text: string, index: number): { start: number; end: number } {
  const segments = graphemes();
  if (segments === null) {
    const start =
      isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))
        ? index - 1
        : index;
    const pair =
      isHighSurrogate(text.charCodeAt(start)) && isLowSurrogate(text.charCodeAt(start + 1));
    return { start, end: start + (pair ? 2 : 1) };
  }
  let from = Math.max(0, index - GRAPHEME_WINDOW);
  if (isLowSurrogate(text.charCodeAt(from)) && isHighSurrogate(text.charCodeAt(from - 1))) from--;
  // Flags pair regional indicators from the start of their run, so the window starts on a pair.
  if (isRegionalIndicator(text, from)) {
    let run = from;
    while (isRegionalIndicator(text, run - 2)) run -= 2;
    if ((from - run) % 4 !== 0) from -= 2;
  }
  const around = text.slice(from, Math.min(text.length, index + GRAPHEME_WINDOW));
  const cluster = segments.segment(around).containing(index - from);
  if (cluster === undefined) return { start: index, end: index };
  return { start: from + cluster.index, end: from + cluster.index + cluster.segment.length };
}

// Nothing below U+0300 joins the character beside it, except CR LF.
const surelySplits = (text: string, index: number) => {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before < 0x300 && after < 0x300 && !(before === 13 && after === 10);
};

/**
 * `index`, or the start of the character it falls inside, so cutting `text` there keeps
 * surrogate pairs, combining marks, skin tones, flags and ZWJ emoji whole.
 */
export function graphemeFloor(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return surelySplits(text, index) ? index : graphemeAt(text, index).start;
}

/** `index`, or the end of the character it falls inside; `graphemeFloor` mirrored. */
export function graphemeCeil(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (surelySplits(text, index)) return index;
  const { start, end } = graphemeAt(text, index);
  return start < index ? end : index;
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
