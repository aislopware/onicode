import {
  type ExecId,
  type ExecJournal,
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
import * as CodeModeSpills from "./CodeModeSpills.ts";

/** Design §5: a larger final text is spilled and the call still succeeds. */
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
  | { readonly _tag: "Returned"; readonly value: unknown; readonly logs: string }
  | { readonly _tag: "Failed"; readonly error: OniError };

export interface ResultInput {
  readonly threadId: ThreadId;
  readonly execId: ExecId;
  readonly provider: CodeModeProvider;
  readonly result: ExecResult;
  readonly images: ReadonlyArray<RunCodeImage>;
  readonly journal?: ExecJournal | undefined;
  /** 3b: what the exec read and saved, at most 1 KB on the wire. */
  readonly state?: RunCodeEnvelope["state"] | undefined;
  readonly packages?: RunCodeEnvelope["packages"] | undefined;
  readonly memory?: RunCodeEnvelope["memory"] | undefined;
}

export interface BuiltResult {
  readonly envelope: RunCodeEnvelope;
  readonly callToolResult: McpSchema.CallToolResult;
  /** Every attached image, `data` set on those sent inline: what the turn item records. */
  readonly images: ReadonlyArray<RunCodeImage>;
}

const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(RunCodeEnvelope));
const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

const STATE_MAX_BYTES = 1024;

/** Drops names from the end of the longest list until the state fits its 1 KB (§2.2). */
const boundedState = (
  state: NonNullable<RunCodeEnvelope["state"]>,
): NonNullable<RunCodeEnvelope["state"]> => {
  let hydrated = Object.entries(state.hydrated);
  let saved = [...state.saved];
  let notPersisted = Object.entries(state.notPersisted);
  let conflicts = [...(state.conflicts ?? [])];
  const assemble = () => ({
    hydrated: Object.fromEntries(hydrated),
    saved,
    notPersisted: Object.fromEntries(notPersisted),
    ...(conflicts.length === 0 ? {} : { conflicts }),
    ...(state.failedAt === undefined ? {} : { failedAt: state.failedAt }),
  });
  let out = assemble();
  while (byteLength(JSON.stringify(out)) > STATE_MAX_BYTES) {
    const longest = Math.max(hydrated.length, saved.length, notPersisted.length, conflicts.length);
    if (longest === 0) break;
    if (saved.length === longest) saved = saved.slice(0, -1);
    else if (hydrated.length === longest) hydrated = hydrated.slice(0, -1);
    else if (notPersisted.length === longest) notPersisted = notPersisted.slice(0, -1);
    else conflicts = conflicts.slice(0, -1);
    out = assemble();
  }
  return out;
};

const resultText = (value: unknown, logs: string) => {
  const body =
    value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : (JSON.stringify(value, null, 2) ?? String(value));
  if (logs.length === 0) return body;
  return body.length === 0 ? `Console:\n${logs}` : `${body}\n\nConsole:\n${logs}`;
};

/** The longest prefix of `text` within `maxBytes` that does not split a UTF-16 pair. */
const headWithin = (text: string, maxBytes: number) => {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const code = text.charCodeAt(low - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, low - 1) : text.slice(0, low);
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

  let envelope: RunCodeEnvelope;
  if (input.result._tag === "Returned") {
    const { value, logs } = input.result;
    const text = resultText(value, logs);
    const bytes = byteLength(text);
    if (bytes <= maxBytes) {
      envelope = {
        ok: true,
        execId: input.execId,
        ...(text.length === 0 ? {} : { text }),
      };
    } else {
      const spilled = yield* spills
        .spill(
          { threadId: input.threadId, execId: input.execId },
          value === undefined ? text : logs.length === 0 ? value : { value, console: logs },
        )
        .pipe(Effect.result);
      if (spilled._tag === "Failure") {
        envelope = { ok: false, execId: input.execId, error: spilled.failure };
      } else {
        const note = `\n… ${bytes} bytes in all; the whole result is in ${spilled.success.path}`;
        envelope = {
          ok: true,
          execId: input.execId,
          text: `${headWithin(text, Math.max(0, maxBytes - byteLength(note)))}${note}`,
          spilled: spilled.success,
        };
      }
    }
  } else {
    envelope = { ok: false, execId: input.execId, error: input.result.error };
  }
  if (input.journal !== undefined) envelope = { ...envelope, journal: input.journal };
  if (input.state !== undefined) envelope = { ...envelope, state: boundedState(input.state) };
  if (input.packages !== undefined && input.packages.length > 0) {
    envelope = { ...envelope, packages: input.packages };
  }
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
    callToolResult: new McpSchema.CallToolResult({ isError: false, content }),
    images: input.images.map((image) => {
      const bytes = inlined.get(image.attachmentId);
      return bytes === undefined
        ? image
        : { ...image, data: Buffer.from(bytes).toString("base64") };
    }),
  } satisfies BuiltResult;
});
