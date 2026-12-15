import { splitsSurrogatePair } from "./assistantCitations.ts";

export interface GrepOutputResult {
  readonly fileName: string;
  readonly line?: number;
  readonly preview?: string;
}

// Search results ride the timeline wire, so matched text shares one budget; later matches keep
// their file and line without the text.
const PREVIEW_BUDGET_CHARS = 8_000;
const NOTE_MAX_CHARS = 500;

const SUMMARY_LINE = /^(?:Found \d+ (?:match|file)|No (?:files|matches) found)/i;
const NOTE_LINE = /^\(.*\)$/;
const FILE_HEADING = /^File: (.+)$/;
// OpenCode and Gemini put a space after the colon; ripgrep's `--heading` lines start right after it.
const NUMBERED_LINE = /^\s*(?:(?:Line |L)(\d+): ?|(\d+):)(.*)$/;
const CONTEXT_LINE = /^\s*\d+-/;
const COLON_HEADING = /^(\S.*):$/;
const OPENCODE_NUMBERED_LINE = /^\s+Line \d+:/;
const RIPGREP_NUMBERED_LINE = /^\d+:/;

interface InlineGrepMatch {
  readonly fileName: string;
  readonly line: number;
  readonly text: string;
}

function parseLeadingLineNumber(
  text: string,
): { readonly line: number; readonly rest: string } | null {
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) break;
    i += 1;
  }
  if (i === 0 || text.charCodeAt(i) !== 58) return null;
  return { line: Number(text.slice(0, i)), rest: text.slice(i + 1) };
}

/** Linear-time `path:line:text` parser; avoids regex backtracking and prefers a known searched file. */
function parseInlineGrepMatch(line: string, searchedRoot?: string): InlineGrepMatch | null {
  if (
    searchedRoot !== undefined &&
    searchedRoot.length > 0 &&
    line.startsWith(`${searchedRoot}:`)
  ) {
    const parsed = parseLeadingLineNumber(line.slice(searchedRoot.length + 1));
    if (parsed !== null) {
      return { fileName: searchedRoot, line: parsed.line, text: parsed.rest };
    }
  }
  if (line.length === 0 || /\s/.test(line[0]!)) return null;
  let firstZeroMatch: InlineGrepMatch | null = null;
  let colon = line.indexOf(":", 1);
  while (colon !== -1) {
    let i = colon + 1;
    let hasNonZero = false;
    while (i < line.length) {
      const code = line.charCodeAt(i);
      if (code < 48 || code > 57) break;
      if (code !== 48) hasNonZero = true;
      i += 1;
    }
    if (i > colon + 1 && line.charCodeAt(i) === 58) {
      const match: InlineGrepMatch = {
        fileName: line.slice(0, colon),
        line: Number(line.slice(colon + 1, i)),
        text: line.slice(i + 1),
      };
      if (hasNonZero) return match;
      firstZeroMatch ??= match;
      colon = i;
      continue;
    }
    colon = line.indexOf(":", i);
  }
  return firstZeroMatch;
}

/**
 * Grep tool text as one result per matched line, from ripgrep's `path:line:text` and `--heading`
 * forms, OpenCode's `path:` / `Line N: text`, and Gemini's `File: path` / `LN: text`. Returns
 * undefined unless every line fits, so listings, errors, and prose stay as the provider wrote them.
 * Parenthesized notes such as truncation warnings stay, as one line-less result on `root`.
 */
export function parseGrepOutput(
  output: string,
  root: string,
  options?: { readonly searchedFile?: boolean },
): ReadonlyArray<GrepOutputResult> | undefined {
  const matches: Array<{ fileName: string; line: number; text: string }> = [];
  const notes: string[] = [];
  let file: string | undefined;
  let ripgrepFormat: "heading" | "inline" | undefined;
  const lines = output.split(/\r?\n/);
  const searchedRoot = options?.searchedFile === true ? root : undefined;
  // `searchedFile`: `root` is one file, which ripgrep prints no name for unless `-H` repeats `root`.
  // Recognize leading context so it reaches the raw fallback below instead of becoming a heading.
  if (
    options?.searchedFile === true &&
    lines.every(
      (line) =>
        !line.trim() ||
        ((RIPGREP_NUMBERED_LINE.test(line) || CONTEXT_LINE.test(line) || line === "--") &&
          line !== root &&
          !line.startsWith(`${root}:`)),
    )
  ) {
    file = root;
  }
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      // ripgrep separates file groups with a blank line. OpenCode also uses blanks within a group.
      if (ripgrepFormat === "heading") file = undefined;
      continue;
    }
    if (trimmed === "--" || trimmed === "---" || SUMMARY_LINE.test(trimmed)) continue;
    const heading = FILE_HEADING.exec(trimmed);
    if (heading) {
      file = heading[1];
      ripgrepFormat = undefined;
      continue;
    }
    const nextLine = lines[index + 1] ?? "";
    const inline = parseInlineGrepMatch(line, searchedRoot);
    // Check for path-N-text context before a numeric filename can be read as a line number.
    if (
      inline &&
      ((inline.line > 1 &&
        lines[index - 1]?.startsWith(`${inline.fileName}-${inline.line - 1}-`)) ||
        nextLine.startsWith(`${inline.fileName}-${inline.line + 1}-`))
    ) {
      return undefined;
    }
    const numbered = file === undefined ? null : NUMBERED_LINE.exec(line);
    if (file !== undefined && numbered) {
      const lineNumber = numbered[1] ?? numbered[2];
      matches.push({ fileName: file, line: Number(lineNumber), text: numbered[3] ?? "" });
      continue;
    }
    // ripgrep context lines (`N-text`) can't be told apart from a file named like one.
    if (file !== undefined && CONTEXT_LINE.test(line)) return undefined;
    // `dir/a:12:b.txt:` is both an inline match and an OpenCode heading; an indented `Line N:` next decides.
    const colonHeading = COLON_HEADING.exec(line.trimEnd());
    if (ripgrepFormat !== "inline" && RIPGREP_NUMBERED_LINE.test(nextLine)) {
      // Two inline rows can also look like a bare heading and its numbered match.
      if (
        ripgrepFormat === undefined &&
        (options?.searchedFile !== true || line !== root) &&
        parseInlineGrepMatch(nextLine, searchedRoot) !== null &&
        parseInlineGrepMatch(trimmed, searchedRoot) !== null
      ) {
        return undefined;
      }
      file = line;
      ripgrepFormat = "heading";
      continue;
    }
    if (inline && !(colonHeading && OPENCODE_NUMBERED_LINE.test(nextLine))) {
      ripgrepFormat = "inline";
      matches.push(inline);
      continue;
    }
    if (colonHeading) {
      file = colonHeading[1];
      ripgrepFormat = undefined;
      continue;
    }
    if (NOTE_LINE.test(trimmed)) {
      notes.push(trimmed);
      continue;
    }
    // With no numbered match after it, only a space-free bare path can be a heading.
    if (!/\s/.test(line.trimEnd())) {
      file = line;
      ripgrepFormat = undefined;
      continue;
    }
    return undefined;
  }
  if (matches.length === 0 || matches.some((match) => match.line < 1 || !match.fileName.trim())) {
    return undefined;
  }
  const joinedNotes = notes.join("\n");
  const note = joinedNotes.slice(
    0,
    splitsSurrogatePair(joinedNotes, NOTE_MAX_CHARS) ? NOTE_MAX_CHARS - 1 : NOTE_MAX_CHARS,
  );
  let budget = PREVIEW_BUDGET_CHARS - note.length;
  const results: GrepOutputResult[] = matches.map((match) => {
    const fits = match.text.length <= budget;
    if (fits) budget -= match.text.length;
    return { fileName: match.fileName, line: match.line, ...(fits ? { preview: match.text } : {}) };
  });
  return note ? [...results, { fileName: root, preview: note }] : results;
}
