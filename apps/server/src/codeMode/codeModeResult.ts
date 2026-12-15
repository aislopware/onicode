import {
  type ExecId,
  type ExecJournal,
  formatRunCodeHeader,
  oniError,
  type OniError,
  RUN_CODE_AWAITING_APPROVAL_FLAG,
  RUN_CODE_META_KEY,
  RunCodeEnvelope,
  type RunCodeImage,
  type ThreadId,
  waitingOnFlag,
} from "@onicode/contracts";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import { MAX_TOOL_OUTPUT_IMAGES } from "@onicode/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import type { CodeModeProvider } from "./CodeModeContext.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import { RESULT_TEXT_CHARS, type RunOutcome } from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";

/** Design §5: a larger final text is cut, its whole kept in a file, and the call still succeeds. */
const RESULT_TEXT_MAX_BYTES: Readonly<Record<CodeModeProvider, number>> = {
  claude: 32 * 1024,
  // Measured on agy 1.5.29: MCP text results <= 10_000 bytes stay inline while >= 12_000 bytes
  // are spilled by agy to a file, hiding inline content. 9 KiB leaves >1 KiB margin for JSON
  // string escaping of newlines/quotes. AntigravityProtocol keeps the run_code header in preview.
  antigravity: 9 * 1024,
  generic: 16 * 1024,
};
/** Design §7: agy shows an image inline only up to this size; larger ones are read from disk. */
const AGY_INLINE_IMAGE_MAX_BYTES = 10_240;
const CLAUDE_RESULT_TOKENS = 24_000;
const CLAUDE_BASE64_MAX_BYTES = 12 * 1024 * 1024;
const CLAUDE_IMAGE_MAX_EDGE = 2_000;
const CLAUDE_IMAGE_MAX_TILES = 4_784;
const CLAUDE_IMAGE_NOTE_TOKENS = 160;
/** Tier 2: images inline while their raw bytes fit this, the rest by path. */
const GENERIC_INLINE_IMAGES_MAX_BYTES = 4 * 1024 * 1024;
/** The newest calls a failed or detached script's text lists. */
const JOURNAL_ROWS_SHOWN = 5;
/** What the log, value and error keep of a provider's cap however long the lines after them. */
const BODY_MIN_BYTES = 2 * 1024;

export type ExecResult =
  | { readonly _tag: "Returned"; readonly outcome: RunOutcome }
  | {
      readonly _tag: "Failed";
      readonly error: OniError;
      /** Set when the script's process ran: its error then reads with its output and stack. */
      readonly durationMs?: number | undefined;
    };

export interface ResultInput {
  readonly threadId: ThreadId;
  readonly execId: ExecId;
  readonly provider: CodeModeProvider;
  readonly result: ExecResult;
  readonly images: ReadonlyArray<RunCodeImage>;
  readonly journal?: ExecJournal | undefined;
  readonly memory?: RunCodeEnvelope["memory"] | undefined;
  readonly mcpApp?: RunCodeEnvelope["mcpApp"] | undefined;
  readonly effects?: RunCodeEnvelope["effects"] | undefined;
}

export interface BuiltResult {
  readonly envelope: RunCodeEnvelope;
  /** The envelope as it goes on the wire, under the result's `_meta`. */
  readonly encoded: typeof RunCodeEnvelope.Encoded;
  readonly callToolResult: McpSchema.CallToolResult;
  /** Every attached image, `data` set on those sent inline: what the turn item records. */
  readonly images: ReadonlyArray<RunCodeImage>;
  /** The text was cut to fit; its whole is in the file the cut line names. */
  readonly cut: boolean;
}

const encodeEnvelope = Schema.encodeEffect(RunCodeEnvelope);
const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));

const withoutTrailingNewline = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text);

const recordOf = (data: unknown): Readonly<Record<string, unknown>> =>
  typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};

/** Error data always shown outside `data`: the run log, its tail, and stack frames. */
const SHOWN_IN_TEXT: ReadonlySet<string> = new Set(["log", "stack", "logTail"]);
/** Extra keys hidden only on `script_threw` (rendered directly by `errorText` or counted as metrics). */
const SCRIPT_THREW_HIDDEN_KEYS: ReadonlySet<string> = new Set(["stderr", "stdout", "diagnosis"]);
const SHOWN_IN_HEADER: ReadonlySet<string> = new Set(["exitCode", "signal"]);

const isHiddenErrorDataKey = (error: OniError, key: string): boolean =>
  SHOWN_IN_TEXT.has(key) ||
  (error.reason === "script_threw" && SCRIPT_THREW_HIDDEN_KEYS.has(key)) ||
  (error.reason === "compile_error" && key === "codeframe");
const STACK_FRAME = /^\s*at /;

/** How a script ended, for its header. */
const failedStatus = (error: OniError) => {
  const data = recordOf(error.data);
  if (error.reason === "exec_deadline") return "timed out";
  if (error.reason === "stopped") return "stopped";
  if (typeof data.exitCode === "number" && data.exitCode !== 0) return `exit ${data.exitCode}`;
  if (typeof data.signal === "string") return data.signal;
  return "error";
};

const shellOutputAlreadyLogged = (output: string, logText: string) => {
  if (logText.length === 0) return false;
  const probe = output.slice(-120).trim();
  return probe.length > 0 && logText.includes(probe);
};

/**
 * A thrown error as Bun printed it; an `OniError` as its code, reason, message, hint and the
 * data it carries, then the frames of its stack at the script's lines.
 */
const errorText = (error: OniError, logText = "") => {
  const data = recordOf(error.data);
  const stack = typeof data.stack === "string" ? withoutTrailingNewline(data.stack) : "";
  if (error.reason === "script_threw") {
    const base =
      stack.length > 0
        ? stack
        : `${typeof data.name === "string" ? data.name : "Error"}: ${error.message}`;
    const shellLines: Array<string> = [];
    if (
      typeof data.stderr === "string" &&
      data.stderr.length > 0 &&
      !shellOutputAlreadyLogged(data.stderr, logText)
    ) {
      shellLines.push(`stderr:\n${data.stderr}`);
    } else if (
      typeof data.stdout === "string" &&
      data.stdout.length > 0 &&
      !shellOutputAlreadyLogged(data.stdout, logText)
    ) {
      shellLines.push(`stdout:\n${data.stdout}`);
    }
    return shellLines.length === 0 ? base : `${base}\n${shellLines.join("\n")}`;
  }
  const toolSuffix = error.tool === undefined ? "" : ` [${error.tool}]`;
  const lines = [
    `OniError ${error.code}${error.reason === undefined ? "" : ` (${error.reason})`}${toolSuffix}: ${error.message}`,
  ];
  if (error.hint !== undefined) lines.push(`hint: ${error.hint}`);
  const rest = Object.fromEntries(
    Object.entries(data).filter(
      ([key, value]) =>
        !isHiddenErrorDataKey(error, key) &&
        !SHOWN_IN_HEADER.has(key) &&
        !(key === "message" && value === error.message),
    ),
  );
  if (Object.keys(rest).length > 0) {
    const json = JSON.stringify(rest);
    if (json !== undefined) lines.push(`data: ${json}`);
  }
  if (typeof data.codeframe === "string" && data.codeframe.length > 0) {
    lines.push(data.codeframe);
  }
  lines.push(...stack.split("\n").filter((line) => STACK_FRAME.test(line)));
  return lines.join("\n");
};

/** The runner's cut line in a result text: where it is, and what it stands for in its log. */
interface LogCut {
  readonly start: number;
  readonly end: number;
  readonly chars: number;
  readonly lines: number;
  readonly path: string;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Header, then log, then the rest, with where the log's cut line and the rest start. */
const assemble = (
  header: string,
  log: { readonly text: string; readonly path?: unknown; readonly cut: boolean },
  rest: string | undefined,
) => {
  const logText = withoutTrailingNewline(log.text);
  let text = header;
  let logCut: LogCut | undefined;
  if (logText.length > 0) {
    const logStart = text.length + 1;
    text += `\n${logText}`;
    const path = log.cut && typeof log.path === "string" ? log.path : undefined;
    const line =
      path === undefined
        ? null
        : new RegExp(
            `\\n… (\\d+) characters \\((\\d+) lines\\) cut; full output: ${escapeRegExp(path)}(?:\\n|$)`,
          ).exec(logText);
    if (path !== undefined && line !== null) {
      logCut = {
        start: logStart + line.index,
        end: logStart + line.index + line[0].length,
        chars: Number(line[1]),
        lines: Number(line[2]),
        path,
      };
    }
  }
  const restStart = rest === undefined ? text.length : text.length + 1;
  if (rest !== undefined) text += `\n${rest}`;
  return { text, cut: log.cut, logCut, restStart };
};

const CUT_LINE =
  "The script's top level ended while work it started was still running; that work was stopped. Await it.";

/**
 * Spec v2 §7: the header, then the script's interleaved stdout and stderr, then its value, or
 * its error with the stack at the script's own lines. The envelope's error keeps neither the
 * log nor the stack, which the text already carries.
 */
const scriptText = (execId: ExecId, result: ExecResult) => {
  if (result._tag === "Returned") {
    const { outcome } = result;
    const value = outcome.value === undefined ? undefined : valueText(outcome.value);
    // Before the value: readers find the value at the end, above the note lines.
    const rest =
      outcome.cut === true ? [CUT_LINE, ...(value === undefined ? [] : [value])].join("\n") : value;
    return {
      ...assemble(
        formatRunCodeHeader({ status: "ok", durationMs: outcome.durationMs, execId }),
        outcome.log,
        rest,
      ),
      error: undefined,
    };
  }
  const { error } = result;
  const data = recordOf(error.data);
  // The runner adds the run's log (a `RunLog`) to a script error; `logTail` repeats its end.
  const log = recordOf(data.log);
  const rest = Object.fromEntries(
    Object.entries(data).filter(([key]) => !isHiddenErrorDataKey(error, key)),
  );
  const logText = typeof log.text === "string" ? log.text : "";
  return {
    ...assemble(
      formatRunCodeHeader({ status: failedStatus(error), durationMs: result.durationMs, execId }),
      {
        text: logText,
        path: log.path,
        cut: log.cut === true,
      },
      errorText(error, logText),
    ),
    error: oniError(error.code, error.message, {
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      ...(Object.keys(rest).length === 0 ? {} : { data: rest }),
    }),
  };
};

const journalLines = (journal: ExecJournal | undefined, label: string) => {
  const rows = journal?.rows.slice(-JOURNAL_ROWS_SHOWN) ?? [];
  return rows.length === 0
    ? []
    : [
        `${label} (seq op outcome time):`,
        ...rows.map((row) => `${row.seq} ${row.op} ${row.outcome} ${row.ms}ms`),
      ];
};

/** Short lines after the result, each only when it has something to say. */
const trailerLines = (input: ResultInput, failure: OniError | undefined) => {
  const lines: Array<string> = [];
  const data = recordOf(failure?.data);
  if (typeof data.spilled === "string" && failure?.message.includes(data.spilled) !== true) {
    const format = typeof data.format === "string" ? ` (${data.format})` : "";
    lines.push(`Spilled reply${format}: ${data.spilled}`);
  }
  if (input.images.length > 0) {
    lines.push(`Images: ${input.images.map((image) => image.name).join(", ")}`);
  }
  const memory = input.memory ?? [];
  if (memory.length > 0) {
    // The scope as the memory ops take it back, not the internal id Undo needs.
    const scope = (id: string) => (id === "global" ? "global" : "project");
    lines.push(
      `Memory saved: ${memory.map((note) => `${note.name} (${scope(note.scope)})`).join(", ")}`,
    );
  }
  if (failure !== undefined) lines.push(...journalLines(input.journal, "Last Onicode calls"));
  return lines;
};

const newlines = (text: string) => text.split("\n").length - 1;

/**
 * Head and tail on line boundaries within `maxChars` and `maxBytes`, joined by the line that
 * says what was cut and where the whole is. `inner`, an earlier cut line, always falls in what is
 * cut, so the text shows one; with its counts, the new line counts what it stood for too.
 */
export const cutText = (
  text: string,
  maxChars: number,
  maxBytes: number,
  fullPath: string,
  inner?: {
    readonly start: number;
    readonly end: number;
    readonly chars?: number | undefined;
    readonly lines?: number | undefined;
  },
  valuePath?: string,
) => {
  const headMax = inner?.start ?? text.length;
  const tailMin = inner?.end ?? 0;
  let budget = maxChars;
  const valueSuffix = valuePath === undefined ? "" : `; value: ${valuePath}`;
  for (;;) {
    const half = Math.floor(budget / 2);
    const headEnd = text.lastIndexOf("\n", Math.min(half, headMax));
    const tailStart = text.indexOf("\n", Math.max(text.length - half, tailMin - 1));
    const head = text.slice(
      0,
      headEnd > 0 ? headEnd : graphemeFloor(text, Math.min(half, headMax)),
    );
    const tail = text.slice(
      tailStart > 0
        ? tailStart + 1
        : graphemeCeil(text, Math.max(text.length - half, tailMin, head.length)),
    );
    const middle = text.slice(head.length, text.length - tail.length);
    let chars = middle.length;
    let lines = newlines(middle);
    if (inner?.chars !== undefined && inner.lines !== undefined) {
      const replaced = text.slice(inner.start, inner.end);
      chars += inner.chars - replaced.length;
      lines += inner.lines - newlines(replaced);
    }
    const cut = `${head}\n… ${chars} characters (${lines} lines) cut; full output: ${fullPath}${valueSuffix}\n${tail}`;
    const actualBytes = byteLength(cut);
    if (actualBytes <= maxBytes || budget <= 64) {
      return { text: cut, tailStart: text.length - tail.length };
    }
    const contentBytes = Math.max(1, byteLength(head) + byteLength(tail));
    const overheadBytes = actualBytes - contentBytes;
    const availableBytes = Math.max(0, maxBytes - overheadBytes);
    const scaled = Math.floor((budget * availableBytes) / contentBytes);
    budget = Math.max(64, Math.min(budget - 1, scaled));
  }
};

/** Claude Code's cost for one image after its own resize, plus its note. */
const claudeImageTokens = (width: number, height: number) => {
  const scale = Math.min(1, CLAUDE_IMAGE_MAX_EDGE / Math.max(width, height, 1));
  const tiles = Math.ceil((width * scale) / 28) * Math.ceil((height * scale) / 28);
  return Math.min(tiles, CLAUDE_IMAGE_MAX_TILES) + CLAUDE_IMAGE_NOTE_TOKENS;
};

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

/**
 * §3.11: the model reads the text blocks and images; the envelope rides in `_meta`, never in
 * `structuredContent`, and the result is always `isError: false`.
 */
const toolResult = Effect.fnUntraced(function* (
  envelope: RunCodeEnvelope,
  content: ReadonlyArray<McpSchema.ContentBlock>,
) {
  const encoded: typeof RunCodeEnvelope.Encoded = yield* encodeEnvelope(envelope).pipe(
    Effect.orElseSucceed(() => ({
      ok: envelope.ok,
      execId: envelope.execId,
      ...(envelope.text === undefined ? {} : { text: envelope.text }),
    })),
  );
  return {
    encoded,
    callToolResult: new McpSchema.CallToolResult({
      isError: false,
      content,
      _meta: { [RUN_CODE_META_KEY]: encoded },
    }),
  };
});

const AWAITING_APPROVAL_LINE =
  "The script has not started: it is waiting for the user to approve it. Its result, or the decline, arrives as a new message.";
const DETACHED_LINE =
  "The script runs on in the background. Its result arrives as a new message when it ends: end your turn now rather than waiting on it.";

/**
 * The answer to a call whose script runs on: launched in the background, or detached from the
 * call. A detach lists the calls so far, as the log is not read until the script ends.
 */
export const buildAnsweredResult = Effect.fn("CodeMode.buildAnsweredResult")(function* (
  answered: RunCodeEnvelope,
) {
  const header = formatRunCodeHeader({
    status: answered.status ?? "running",
    execId: answered.execId,
    flags:
      answered.status === undefined
        ? [
            "detached",
            ...(answered.waitingOn === undefined ? [] : [waitingOnFlag(answered.waitingOn)]),
            ...(answered.awaitingApproval === true ? [RUN_CODE_AWAITING_APPROVAL_FLAG] : []),
          ]
        : [
            "background",
            ...(answered.awaitingApproval === true ? [RUN_CODE_AWAITING_APPROVAL_FLAG] : []),
          ],
  });
  const text = [
    header,
    ...(answered.awaitingApproval === true
      ? [AWAITING_APPROVAL_LINE]
      : answered.status === undefined
        ? [DETACHED_LINE]
        : []),
    ...journalLines(answered.journal, "Onicode calls so far"),
  ].join("\n");
  const envelope: RunCodeEnvelope = { ...answered, text };
  return { envelope, ...(yield* toolResult(envelope, [{ type: "text", text }])) };
});

export const buildRunCodeResult = Effect.fn("CodeMode.buildResult")(function* (input: ResultInput) {
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const media = yield* CodeModeMedia.CodeModeMedia;

  const script = scriptText(input.execId, input.result);
  const failure = script.error;
  const trailer = trailerLines(input, failure).join("\n");
  const maxBytes = Math.max(
    BODY_MIN_BYTES,
    RESULT_TEXT_MAX_BYTES[input.provider] - (trailer.length === 0 ? 0 : byteLength(trailer) + 1),
  );
  let body = script.text;
  // The runner already cuts a long log to its head and tail.
  let cut = script.cut;
  if (body.length > RESULT_TEXT_CHARS || byteLength(body) > maxBytes) {
    // Cut once more around the runner's cut, which then names the whole log; while the value or
    // stack after the log stays whole, that log is the full output.
    const { logCut, restStart } = script;
    const merged =
      logCut === undefined
        ? undefined
        : cutText(body, RESULT_TEXT_CHARS, maxBytes, logCut.path, logCut);
    if (merged !== undefined && merged.tailStart <= restStart) {
      body = merged.text;
      cut = true;
    } else {
      // Only write a companion raw value file when the script succeeded and the cut actually clipped the returned value.
      const innerCut = logCut === undefined ? undefined : { start: logCut.start, end: logCut.end };
      const valueClipped =
        input.result._tag === "Returned" &&
        input.result.outcome.value !== undefined &&
        cutText(body, RESULT_TEXT_CHARS, maxBytes, "", innerCut).tailStart > restStart;
      const returnedValue = valueClipped
        ? typeof input.result.outcome.value === "string"
          ? { kind: "text" as const, content: input.result.outcome.value }
          : { kind: "json" as const, content: valueText(input.result.outcome.value) }
        : undefined;
      const saved = yield* spills
        .writeTextWithValue({ threadId: input.threadId, execId: input.execId }, body, returnedValue)
        .pipe(Effect.option);
      body = cutText(
        body,
        RESULT_TEXT_CHARS,
        maxBytes,
        saved._tag === "Some" ? saved.value.text : "(not saved)",
        innerCut,
        saved._tag === "Some" ? saved.value.value : undefined,
      ).text;
      cut ||= saved._tag === "Some";
    }
  }
  const text = trailer.length === 0 ? body : `${body}\n${trailer}`;
  let envelope: RunCodeEnvelope = {
    ok: failure === undefined,
    execId: input.execId,
    text,
    ...(failure === undefined ? {} : { error: failure }),
  };
  if (input.result._tag === "Returned" && input.result.outcome.value !== undefined) {
    envelope = { ...envelope, returned: true };
  }
  if (input.journal !== undefined) envelope = { ...envelope, journal: input.journal };
  if (input.memory !== undefined && input.memory.length > 0) {
    envelope = { ...envelope, memory: input.memory };
  }
  if (input.images.length > 0) envelope = { ...envelope, images: input.images };
  if (input.mcpApp !== undefined) envelope = { ...envelope, mcpApp: input.mcpApp };
  if (input.effects !== undefined) envelope = { ...envelope, effects: input.effects };

  const inline: Array<{ readonly image: RunCodeImage; readonly bytes: Uint8Array }> = [];
  const offWire: Array<{ readonly image: RunCodeImage; readonly path: string }> = [];
  if (input.provider === "claude") {
    let tokens = Math.ceil(text.length / 3.5);
    let base64 = 0;
    // An image past a cap goes by path, and a smaller one after it may still fit.
    for (const image of input.images) {
      const bytes =
        inline.length < MAX_TOOL_OUTPUT_IMAGES
          ? yield* media.attachedBytes(image).pipe(Effect.option)
          : undefined;
      const size = bytes?._tag === "Some" ? CodeModeMedia.imageDimensions(bytes.value) : undefined;
      const cost =
        size === undefined ? CLAUDE_IMAGE_MAX_TILES : claudeImageTokens(size.width, size.height);
      const encoded = bytes?._tag === "Some" ? base64Length(bytes.value.byteLength) : 0;
      if (
        bytes?._tag !== "Some" ||
        tokens + cost > CLAUDE_RESULT_TOKENS ||
        base64 + encoded >= CLAUDE_BASE64_MAX_BYTES
      ) {
        offWire.push({ image, path: media.attachedPath(image) });
        continue;
      }
      tokens += cost;
      base64 += encoded;
      inline.push({ image, bytes: bytes.value });
    }
  } else if (input.provider === "generic") {
    let total = 0;
    for (const image of input.images) {
      const fits =
        inline.length < MAX_TOOL_OUTPUT_IMAGES &&
        total + image.sizeBytes <= GENERIC_INLINE_IMAGES_MAX_BYTES;
      const bytes = fits ? yield* media.attachedBytes(image).pipe(Effect.option) : undefined;
      if (bytes !== undefined && bytes._tag === "Some") {
        total += bytes.value.byteLength;
        inline.push({ image, bytes: bytes.value });
      } else {
        offWire.push({ image, path: media.attachedPath(image) });
      }
    }
  } else {
    for (const image of input.images) {
      const bytes =
        inline.length < MAX_TOOL_OUTPUT_IMAGES && image.sizeBytes <= AGY_INLINE_IMAGE_MAX_BYTES
          ? yield* media.attachedBytes(image).pipe(Effect.option)
          : undefined;
      if (bytes !== undefined && bytes._tag === "Some") inline.push({ image, bytes: bytes.value });
      else offWire.push({ image, path: media.attachedPath(image) });
    }
  }

  const content: Array<McpSchema.ContentBlock> = [{ type: "text", text }];
  if (offWire.length > 0) {
    content.push({
      type: "text",
      text: [
        input.provider === "antigravity"
          ? "Images too large to show here; read each with read_file:"
          : "Images too large to show here; open each file:",
        ...offWire.map((entry) => `- ${entry.path}`),
      ].join("\n"),
    });
  }
  for (const entry of inline) {
    content.push({ type: "image", data: entry.bytes, mimeType: entry.image.mimeType });
  }
  const inlined = new Map(inline.map((entry) => [entry.image.attachmentId, entry.bytes]));
  return {
    envelope,
    cut,
    ...(yield* toolResult(envelope, content)),
    images: input.images.map((image) => {
      const bytes = inlined.get(image.attachmentId);
      return bytes === undefined
        ? image
        : { ...image, data: Buffer.from(bytes).toString("base64") };
    }),
  } satisfies BuiltResult;
});
