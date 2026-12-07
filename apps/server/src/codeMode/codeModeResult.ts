import {
  type ExecId,
  type ExecJournal,
  oniError,
  type OniError,
  RunCodeEnvelope,
  type RunCodeImage,
  type ThreadId,
} from "@onicode/contracts";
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
  antigravity: 8 * 1024,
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
}

export interface BuiltResult {
  readonly envelope: RunCodeEnvelope;
  readonly callToolResult: McpSchema.CallToolResult;
  /** Every attached image, `data` set on those sent inline: what the turn item records. */
  readonly images: ReadonlyArray<RunCodeImage>;
  /** The text was cut to fit; its whole is in the file the cut line names. */
  readonly cut: boolean;
}

const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(RunCodeEnvelope));
const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(2)} s`;

const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));

const withoutTrailingNewline = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text);

const recordOf = (data: unknown): Readonly<Record<string, unknown>> =>
  typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};

/** Error data the result text shows instead. */
const SHOWN_IN_TEXT: ReadonlySet<string> = new Set(["log", "stack", "logTail"]);

/** How a failed script ended, for its status line. */
const failedStatus = (error: OniError) => {
  const data = recordOf(error.data);
  if (error.reason === "exec_deadline") return "timed out";
  if (error.reason === "stopped") return "stopped";
  if (typeof data.exitCode === "number" && data.exitCode !== 0) return `exit ${data.exitCode}`;
  if (typeof data.signal === "string") return data.signal;
  return "error";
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

/** Status line, then log, then the rest, with where the log's cut line and the rest start. */
const assemble = (
  status: string,
  log: { readonly text: string; readonly path?: unknown; readonly cut: boolean },
  rest: string | undefined,
) => {
  const logText = withoutTrailingNewline(log.text);
  let text = status;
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

/**
 * Spec v2 §7: the status and duration, then the script's interleaved stdout and stderr, then its
 * value, or its error with the stack at the script's own lines. The envelope's error keeps
 * neither the log nor the stack, which the text already carries.
 */
const scriptText = (
  result: ExecResult,
): ReturnType<typeof assemble> & { readonly error?: OniError | undefined } => {
  if (result._tag === "Returned") {
    const { outcome } = result;
    return assemble(
      `[ok · ${seconds(outcome.durationMs)}]`,
      outcome.log,
      outcome.value === undefined ? undefined : valueText(outcome.value),
    );
  }
  const { error } = result;
  const data = recordOf(error.data);
  // The runner adds the run's log (a `RunLog`) to a script error; `logTail` repeats its end.
  const log = recordOf(data.log);
  const { stack } = data;
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !SHOWN_IN_TEXT.has(key)));
  return {
    ...assemble(
      `[${failedStatus(error)} · ${seconds(result.durationMs ?? 0)}]`,
      {
        text: typeof log.text === "string" ? log.text : "",
        path: log.path,
        cut: log.cut === true,
      },
      typeof stack === "string" && stack.length > 0
        ? withoutTrailingNewline(stack)
        : `${error.code}: ${error.message}`,
    ),
    error: oniError(error.code, error.message, {
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      ...(Object.keys(rest).length === 0 ? {} : { data: rest }),
    }),
  };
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
) => {
  const headMax = inner?.start ?? text.length;
  const tailMin = inner?.end ?? 0;
  let budget = maxChars;
  for (;;) {
    const half = Math.floor(budget / 2);
    const headEnd = text.lastIndexOf("\n", Math.min(half, headMax));
    const tailStart = text.indexOf("\n", Math.max(text.length - half, tailMin - 1));
    const head = text.slice(0, headEnd > 0 ? headEnd : Math.min(half, headMax));
    const tail = text.slice(
      tailStart > 0 ? tailStart + 1 : Math.max(text.length - half, tailMin, head.length),
    );
    const middle = text.slice(head.length, text.length - tail.length);
    let chars = middle.length;
    let lines = newlines(middle);
    if (inner?.chars !== undefined && inner.lines !== undefined) {
      const replaced = text.slice(inner.start, inner.end);
      chars += inner.chars - replaced.length;
      lines += inner.lines - newlines(replaced);
    }
    const cut = `${head}\n… ${chars} characters (${lines} lines) cut; full output: ${fullPath}\n${tail}`;
    if (byteLength(cut) <= maxBytes || budget < 64) {
      return { text: cut, tailStart: text.length - tail.length };
    }
    budget = Math.floor(budget * 0.75);
  }
};

/** Claude Code's cost for one image after its own resize, plus its note. */
const claudeImageTokens = (width: number, height: number) => {
  const scale = Math.min(1, CLAUDE_IMAGE_MAX_EDGE / Math.max(width, height, 1));
  const tiles = Math.ceil((width * scale) / 28) * Math.ceil((height * scale) / 28);
  return Math.min(tiles, CLAUDE_IMAGE_MAX_TILES) + CLAUDE_IMAGE_NOTE_TOKENS;
};

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** §3.11: text then images, never `structuredContent`, always `isError: false`. */
export const buildRunCodeResult = Effect.fn("CodeMode.buildResult")(function* (input: ResultInput) {
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const media = yield* CodeModeMedia.CodeModeMedia;
  const maxBytes = RESULT_TEXT_MAX_BYTES[input.provider];

  const ran = input.result._tag === "Returned" || input.result.durationMs !== undefined;
  const script = ran ? scriptText(input.result) : undefined;
  const failure =
    input.result._tag === "Failed" ? (script?.error ?? input.result.error) : undefined;
  let text = script?.text;
  // The runner already cuts a long log to its head and tail.
  let cut = script?.cut ?? false;
  if (
    script !== undefined &&
    text !== undefined &&
    (text.length > RESULT_TEXT_CHARS || byteLength(text) > maxBytes)
  ) {
    // Cut once more around the runner's cut, which then names the whole log; while the value or
    // stack after the log stays whole, that log is the full output.
    const { logCut, restStart } = script;
    const merged =
      logCut === undefined
        ? undefined
        : cutText(text, RESULT_TEXT_CHARS, maxBytes, logCut.path, logCut);
    if (merged !== undefined && merged.tailStart <= restStart) {
      text = merged.text;
      cut = true;
    } else {
      const fullPath = yield* spills
        .writeText({ threadId: input.threadId, execId: input.execId }, text)
        .pipe(Effect.option);
      text = cutText(
        text,
        RESULT_TEXT_CHARS,
        maxBytes,
        fullPath._tag === "Some" ? fullPath.value : "(not saved)",
        logCut === undefined ? undefined : { start: logCut.start, end: logCut.end },
      ).text;
      cut ||= fullPath._tag === "Some";
    }
  }
  let envelope: RunCodeEnvelope = {
    ok: failure === undefined,
    execId: input.execId,
    ...(text === undefined ? {} : { text }),
    ...(failure === undefined ? {} : { error: failure }),
  };
  if (input.journal !== undefined) envelope = { ...envelope, journal: input.journal };
  if (input.memory !== undefined && input.memory.length > 0) {
    envelope = { ...envelope, memory: input.memory };
  }
  if (input.images.length > 0) envelope = { ...envelope, images: input.images };

  const envelopeText = yield* encodeEnvelope(envelope).pipe(
    Effect.orElseSucceed(() => `{"ok":${envelope.ok},"execId":"${envelope.execId}"}`),
  );
  const inline: Array<{ readonly image: RunCodeImage; readonly bytes: Uint8Array }> = [];
  const offWire: Array<{ readonly image: RunCodeImage; readonly path: string }> = [];
  if (input.provider === "claude") {
    let tokens = Math.ceil(envelopeText.length / 3.5);
    let base64 = 0;
    for (const image of input.images) {
      if (inline.length >= MAX_TOOL_OUTPUT_IMAGES) break;
      const bytes = yield* media.attachedBytes(image).pipe(Effect.option);
      if (bytes._tag === "None") continue;
      const size = CodeModeMedia.imageDimensions(bytes.value);
      const cost =
        size === undefined ? CLAUDE_IMAGE_MAX_TILES : claudeImageTokens(size.width, size.height);
      const encoded = base64Length(bytes.value.byteLength);
      if (tokens + cost > CLAUDE_RESULT_TOKENS || base64 + encoded >= CLAUDE_BASE64_MAX_BYTES)
        break;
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
        image.sizeBytes <= AGY_INLINE_IMAGE_MAX_BYTES
          ? yield* media.attachedBytes(image).pipe(Effect.option)
          : undefined;
      if (bytes !== undefined && bytes._tag === "Some") inline.push({ image, bytes: bytes.value });
      else offWire.push({ image, path: media.attachedPath(image) });
    }
  }

  const content: Array<McpSchema.ContentBlock> = [{ type: "text", text: envelopeText }];
  if (offWire.length > 0) {
    content.push({
      type: "text",
      text: [
        input.provider === "generic"
          ? "Images too large to show here; open each file:"
          : "Images too large to show here; read each with read_file:",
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
    callToolResult: new McpSchema.CallToolResult({ isError: false, content }),
    images: input.images.map((image) => {
      const bytes = inlined.get(image.attachmentId);
      return bytes === undefined
        ? image
        : { ...image, data: Buffer.from(bytes).toString("base64") };
    }),
  } satisfies BuiltResult;
});
