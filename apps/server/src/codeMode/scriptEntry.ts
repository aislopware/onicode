// oxlint-disable effecttsgo/node-builtin-import -- oxc-parser is a native CLI runtime external, loaded with require.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { type OniError, oniError } from "@onicode/contracts";
import type * as OxcParser from "oxc-parser";

/** The name a script's own positions are reported under. */
const SCRIPT_FILE = "script.ts";
const OPEN = "globalThis.__oni.main(async () => {";
const CLOSE = "\n});";
const TOP_LEVEL_RETURN = "A 'return' statement can only be used within a function body.";

// oxc is a native CLI runtime external; a single executable loads it from disk only with require.
const requireOxc = NodeModule.createRequire(import.meta.url);
let parseSync: typeof OxcParser.parseSync | undefined;
export const parseScriptSource = (code: string) =>
  (parseSync ??= (requireOxc("oxc-parser") as typeof OxcParser).parseSync)(SCRIPT_FILE, code, {
    lang: "ts",
    sourceType: "module",
  });
const parse = parseScriptSource;

/**
 * The stdin entry Bun runs: every line keeps its number, and line 1 starts with the hoisted
 * imports and the wrapper, so a column there is `line1Offset` larger than in the script.
 */
export interface ScriptEntry {
  readonly entry: string;
  readonly line1Offset: number;
}

interface Span {
  readonly start: number;
  readonly end: number;
}
interface Statement extends Span {
  readonly type: string;
  readonly expression?: Span;
  readonly directive?: string | null;
  readonly declaration?: (Span & { readonly type: string; readonly id?: unknown }) | null;
  readonly exportKind?: string;
}

const HOISTED: ReadonlySet<string> = new Set(["ImportDeclaration", "TSImportEqualsDeclaration"]);
/**
 * Statements that do no work where they stand, so a trailing expression before them still
 * returns: types, and function declarations, which are hoisted.
 */
const INERT: ReadonlySet<string> = new Set([
  "EmptyStatement",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "FunctionDeclaration",
  "TSDeclareFunction",
]);
const DROPPED_EXPORTS: ReadonlySet<string> = new Set([
  "ExportAllDeclaration",
  "TSExportAssignment",
  "TSNamespaceExportDeclaration",
]);
/** So `main()` followed by `async function main() {}` or `export {}` still returns main's promise. */
const isInert = (statement: Statement) => {
  const { type } = statement;
  if (INERT.has(type) || HOISTED.has(type) || DROPPED_EXPORTS.has(type)) return true;
  if (type !== "ExportNamedDeclaration" && type !== "ExportDefaultDeclaration") return false;
  const declaration = statement.declaration;
  if (declaration == null) return type === "ExportNamedDeclaration";
  return INERT.has(declaration.type);
};

const newlines = (text: string) => text.split("\n").length - 1;
const blank = (text: string) => text.replace(/[^\n]/g, " ");

const lineStarts = (code: string) => {
  const starts = [0];
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
};

const positionOf = (starts: ReadonlyArray<number>, offset: number) => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low]! + 1 };
};

const CODEFRAME_MAX_CHARS = 1_500;
const CODEFRAME_MAX_LINE_CHARS = 200;
const FALLBACK_WINDOW_CHARS = 160;

const windowedLine = (lineText: string, column: number) => {
  const idx = Math.max(0, Math.min(column - 1, lineText.length));
  if (lineText.length <= FALLBACK_WINDOW_CHARS) {
    return { text: lineText, caretCol: idx };
  }
  let start = Math.max(0, idx - Math.floor(FALLBACK_WINDOW_CHARS / 2));
  let end = Math.min(lineText.length, start + FALLBACK_WINDOW_CHARS);
  if (end - start < FALLBACK_WINDOW_CHARS) {
    start = Math.max(0, end - FALLBACK_WINDOW_CHARS);
  }
  const lead = start > 0 ? "…" : "";
  const trail = end < lineText.length ? "…" : "";
  return {
    text: `${lead}${lineText.slice(start, end)}${trail}`,
    caretCol: lead.length + (idx - start),
  };
};

const fallbackCodeframe = (
  source: string,
  starts: ReadonlyArray<number>,
  at: { readonly line: number; readonly column: number },
  openedAt?: { readonly line: number; readonly column: number },
): string => {
  const rawLines = source.split("\n");
  const gutterWidth = String(at.line).length;
  const padNum = (n: number) => String(n).padStart(gutterWidth, " ");
  const out: Array<string> = [`${SCRIPT_FILE}:${at.line}:${at.column}`];
  if (at.line > 1) {
    const prev = rawLines[at.line - 2] ?? "";
    const clipped =
      prev.length <= FALLBACK_WINDOW_CHARS ? prev : `${prev.slice(0, FALLBACK_WINDOW_CHARS - 1)}…`;
    out.push(`${padNum(at.line - 1)} | ${clipped}`);
  }
  const cur = rawLines[at.line - 1] ?? "";
  const win = windowedLine(cur, at.column);
  out.push(`${padNum(at.line)} | ${win.text}`);
  out.push(`${" ".repeat(gutterWidth)} | ${" ".repeat(win.caretCol)}^`);
  if (openedAt !== undefined && (openedAt.line !== at.line || openedAt.column !== at.column)) {
    out.push(`opened at ${SCRIPT_FILE}:${openedAt.line}:${openedAt.column}`);
  }
  void starts;
  return out.join("\n");
};

const formatOxcCodeframe = (
  source: string,
  starts: ReadonlyArray<number>,
  error: {
    readonly message: string;
    readonly codeframe?: string | null;
    readonly helpMessage?: string | null;
    readonly labels: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  },
  at?: { readonly line: number; readonly column: number },
): string | undefined => {
  const raw = typeof error.codeframe === "string" ? error.codeframe : "";
  // Drop leading blank lines and oxc's `  x <message>` line, which repeats the error message.
  const trimmedLines = raw.replace(/^\n+/, "").split("\n");
  if (trimmedLines[0] !== undefined && /^\s*[×x]\s/.test(trimmedLines[0])) {
    trimmedLines.shift();
  }
  while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1] === "") {
    trimmedLines.pop();
  }
  const cleaned = trimmedLines.join("\n");
  const tooLong =
    cleaned.length === 0 ||
    cleaned.length > CODEFRAME_MAX_CHARS ||
    trimmedLines.some((line) => line.length > CODEFRAME_MAX_LINE_CHARS);
  let frame = cleaned;
  if (tooLong && at !== undefined) {
    const second = error.labels[1];
    const openedAt = second === undefined ? undefined : positionOf(starts, second.start);
    frame = fallbackCodeframe(source, starts, at, openedAt);
  }
  if (frame.length === 0) return undefined;
  const help =
    typeof error.helpMessage === "string" && error.helpMessage.trim().length > 0
      ? `\nhelp: ${error.helpMessage.trim()}`
      : "";
  return `${frame}${help}`;
};

const compileError = (
  message: string,
  at?: { readonly line: number; readonly column: number },
  codeframe?: string,
) =>
  oniError("invalid_arguments", message, {
    reason: "compile_error",
    tool: "run_code",
    ...(at === undefined && codeframe === undefined
      ? {}
      : {
          data: {
            ...at,
            ...(codeframe === undefined ? {} : { codeframe }),
          },
        }),
  });

/**
 * Builds the stdin entry: top-level imports move to line 1 (their old spans blanked), the rest runs
 * inside `__oni.main`, a trailing expression statement becomes its return, and `export` keywords
 * go so exported declarations still run. Bun strips the TypeScript itself.
 */
export const scriptEntry = (source: string): ScriptEntry | OniError => {
  const parsed = parse(source);
  const realErrors = parsed.errors.filter((candidate) => candidate.message !== TOP_LEVEL_RETURN);
  const error = realErrors[0];
  if (error !== undefined) {
    const starts = lineStarts(source);
    const label = error.labels[0];
    const at = label === undefined ? undefined : positionOf(starts, label.start);
    const extraCount = realErrors.length - 1;
    const message = extraCount > 0 ? `${error.message} (+${extraCount} more)` : error.message;
    const codeframe = formatOxcCodeframe(source, starts, error, at);
    return compileError(message, at, codeframe);
  }
  const program = parsed.program as unknown as {
    readonly body: ReadonlyArray<Statement>;
    readonly hashbang?: Span | null;
  };
  const comments = parsed.comments;
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  const replace = (span: Span, text: string) => {
    const missing = newlines(source.slice(span.start, span.end)) - newlines(text);
    edits.push({ ...span, text: missing > 0 ? text + "\n".repeat(missing) : text });
  };
  const hoisted: Array<string> = [];
  const blankSpan = (span: Span) => replace(span, blank(source.slice(span.start, span.end)));
  if (program.hashbang) blankSpan(program.hashbang);

  const body = program.body;
  let last = body.length - 1;
  while (last >= 0 && isInert(body[last]!)) last -= 1;

  body.forEach((statement, index) => {
    if (HOISTED.has(statement.type)) {
      let one = source.slice(statement.start, statement.end);
      for (const comment of comments) {
        if (comment.start >= statement.start && comment.end <= statement.end) {
          const from = comment.start - statement.start;
          const to = comment.end - statement.start;
          one = one.slice(0, from) + " ".repeat(to - from) + one.slice(to);
        }
      }
      hoisted.push(
        `${one
          .replace(/\s*\n\s*/g, " ")
          .trim()
          .replace(/;$/, "")};`,
      );
      blankSpan(statement);
      return;
    }
    const trailing = index === last;
    switch (statement.type) {
      case "ExpressionStatement":
        // A lone string is a directive to the parser, but only "use …" ones are meant as such.
        if (
          trailing &&
          statement.expression !== undefined &&
          (statement.directive == null || !statement.directive.startsWith("use "))
        ) {
          const expression = source.slice(statement.expression.start, statement.expression.end);
          replace(statement, `return (${expression});`);
        }
        return;
      case "ExportNamedDeclaration": {
        const declaration = statement.declaration;
        blankSpan(
          declaration == null ? statement : { start: statement.start, end: declaration.start },
        );
        return;
      }
      case "ExportDefaultDeclaration": {
        const declaration = statement.declaration;
        if (declaration == null) return;
        const named =
          declaration.id != null &&
          (declaration.type.endsWith("Declaration") || declaration.type === "TSDeclareFunction");
        if (named) {
          blankSpan({ start: statement.start, end: declaration.start });
          return;
        }
        // An anonymous declared overload is types only.
        if (declaration.type.startsWith("TS")) {
          blankSpan(statement);
          return;
        }
        // `abstract` only types a class; with it, an anonymous class is no expression.
        const text = source.slice(declaration.start, declaration.end);
        const inner =
          declaration.type === "ClassDeclaration"
            ? text.replace(/^abstract\b/, " ".repeat("abstract".length))
            : text;
        if (trailing && !declaration.type.endsWith("Declaration")) {
          replace(statement, `return (${inner});`);
        } else {
          // A leading `;`: a previous line without one would call this as a function.
          replace(statement, `;(${inner});`);
        }
        return;
      }
      default:
        if (DROPPED_EXPORTS.has(statement.type)) blankSpan(statement);
    }
  });

  let out = source;
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  const head = `${hoisted.join("")}${OPEN}`;
  return { entry: `${head}${out}${CLOSE}`, line1Offset: head.length };
};

const STDIN_POSITION = /(?:file:\/\/)?[^\s()'"`]*\[stdin\]:(\d+):(\d+)/g;
const STDIN_PATH = /(?:file:\/\/)?[^\s()'"`]*\[stdin\]/g;
const FRAME = /^\s+at /;

const mappedColumn = (line: number, column: number, line1Offset: number) =>
  line === 1 ? Math.max(1, column - line1Offset) : column;

/** A frame in the generated head of line 1: the wrapper's own call, not the script's. */
const isWrapperFrame = (text: string, line1Offset: number) => {
  if (!FRAME.test(text)) return false;
  const match = new RegExp(STDIN_POSITION.source).exec(text);
  return match !== null && match[1] === "1" && Number(match[2]) <= line1Offset;
};

const STDIN = "[stdin]";

/** Drops a checkout path the pattern cannot bound: one with spaces or parentheses. */
const withoutRoots = (text: string, roots: ReadonlyArray<string>) =>
  roots.reduce(
    (out, root) =>
      root.length === 0 ? out : out.split(`${root}${NodePath.sep}${STDIN}`).join(STDIN),
    text,
  );

/**
 * Rewrites every `<cwd>/[stdin]:L:C` in Bun's text to `script.ts:L:C` in the script's columns,
 * dropping the wrapper's frames. `roots` are the checkout's paths as Bun may print them.
 */
export const mapScriptStack = (
  text: string,
  line1Offset: number,
  roots: ReadonlyArray<string> = [],
): string =>
  withoutRoots(text, roots)
    .split("\n")
    .filter((line) => !isWrapperFrame(line, line1Offset))
    .join("\n")
    .replace(STDIN_POSITION, (_match, line: string, column: string) => {
      const at = Number(line);
      return `${SCRIPT_FILE}:${at}:${mappedColumn(at, Number(column), line1Offset)}`;
    })
    .replace(STDIN_PATH, SCRIPT_FILE);

/** The script position of the first `[stdin]` frame outside the wrapper, if any. */
export const scriptPosition = (
  stack: string,
  line1Offset: number,
): { readonly line: number; readonly column: number } | undefined => {
  for (const text of stack.split("\n")) {
    if (isWrapperFrame(text, line1Offset)) continue;
    const match = new RegExp(STDIN_POSITION.source).exec(text);
    if (match === null) continue;
    const line = Number(match[1]);
    return { line, column: mappedColumn(line, Number(match[2]), line1Offset) };
  }
  return undefined;
};
