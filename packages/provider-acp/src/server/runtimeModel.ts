import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpSchemaV1 from "effect-acp/schema-v1";
import {
  deriveToolActivityPresentation,
  mergeToolActivityData,
} from "@onicode/shared/toolActivity";
import { ONICODE_MCP_TOOL_NAMES } from "@onicode/shared/oniMcpToolPresentation";
import { graphemeFloor } from "@onicode/shared/String";
import {
  acpChangedPathsOfToolCall,
  mergeAcpChangedPaths,
  type AcpChangedPaths,
} from "./clientPolicy.ts";
import {
  type OrchestrationV2ProviderThreadNativeMetadata,
  type ThreadTokenUsageSnapshot,
  type ToolLifecycleItemType,
  RUN_CODE_TOOL_NAME,
} from "@onicode/contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

import {
  parseSessionModeState,
  type AcpSessionMode,
  type AcpSessionModeState,
  type AcpSessionSetupResponse,
} from "./sessionConfig.ts";
export { parseSessionModeState, type AcpSessionMode, type AcpSessionModeState };

// Modes were removed from ACP v2, so the v1 wire schema is the source of truth.
const isSessionModeState = Schema.is(EffectAcpSchemaV1.SessionModeState);

export interface AcpToolCallState {
  readonly toolCallId: string;
  readonly kind?: string;
  readonly title?: string;
  readonly status?: "pending" | "inProgress" | "requiresAction" | "completed" | "failed";
  readonly command?: string;
  readonly detail?: string;
  readonly data: Record<string, unknown>;
  /**
   * Every path any notification of this call named, as sent, or unknown; absent when none did.
   * It only grows: `data.locations` is what the tool card shows and a later update replaces it.
   */
  readonly changedPaths?: AcpChangedPaths;
  /** Full verbatim command kept in memory for ID-only approval cards while `data.rawInput` stays bounded. */
  readonly approvalCommand?: string;
}

export interface AcpAgentTerminalState {
  readonly command?: string;
  readonly cwd?: string;
  readonly output: string;
  /** UTF-8 byte length of `output`, so appending a chunk never re-encodes the buffer. */
  readonly outputBytes: number;
  readonly exitStatus?: EffectAcpSchema.TerminalExitStatus;
  readonly pendingOutputBytes?: Uint8Array;
}

type AcpAgentTerminalUpdate = Extract<
  EffectAcpSchema.SessionUpdate,
  { readonly sessionUpdate: "terminal_update" | "terminal_output_chunk" }
>;

// CommandOutputHub reads the last 256 KiB; retain more so its display cut stays unchanged.
export const MAX_AGENT_TERMINAL_OUTPUT_CHARS = 320 * 1024;
// A UTF-16 code unit is at most 3 UTF-8 bytes, so the post-trim floor still holds the projected tail.
const MAX_ACP_TERMINAL_OUTPUT_BYTES = 4 * MAX_AGENT_TERMINAL_OUTPUT_CHARS;
const ACP_TERMINAL_OUTPUT_TRIM_BYTES = 256 * 1024;
const MAX_ACP_TERMINAL_FRAME_BYTES = 16 * 1024 * 1024;

function decodeBase64TerminalFrame(encoded: string): Uint8Array | undefined {
  if (encoded.length > Math.ceil(MAX_ACP_TERMINAL_FRAME_BYTES / 3) * 4) {
    return undefined;
  }
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const dataLength = encoded.length - padding;
  if (
    encoded.length % 4 === 1 ||
    (padding > 0 && encoded.length % 4 !== 0) ||
    (padding === 1 && dataLength % 4 !== 3) ||
    (padding === 2 && dataLength % 4 !== 2)
  ) {
    return undefined;
  }
  if (/[^A-Za-z0-9+/]/.test(encoded.slice(0, dataLength))) return undefined;
  const decoded = Buffer.from(encoded, "base64");
  return decoded.byteLength <= MAX_ACP_TERMINAL_FRAME_BYTES ? decoded : undefined;
}

function trailingIncompleteUtf8Start(bytes: Uint8Array): number {
  if (bytes.length === 0) return bytes.length;
  let leadIndex = bytes.length - 1;
  while (leadIndex >= 0 && (bytes[leadIndex]! & 0xc0) === 0x80) {
    leadIndex -= 1;
  }
  if (leadIndex < 0) return bytes.length;
  const lead = bytes[leadIndex]!;
  const expectedLength =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 1;
  return bytes.length - leadIndex < expectedLength ? leadIndex : bytes.length;
}

function decodeTerminalOutputChunk(
  pending: Uint8Array | undefined,
  encoded: string,
): { readonly text: string; readonly pendingOutputBytes?: Uint8Array } | undefined {
  const frame = decodeBase64TerminalFrame(encoded);
  if (frame === undefined) return undefined;
  const bytes = Buffer.concat([...(pending === undefined ? [] : [Buffer.from(pending)]), frame]);
  const completeEnd = trailingIncompleteUtf8Start(bytes);
  const text = bytes.subarray(0, completeEnd).toString("utf8");
  return completeEnd === bytes.length
    ? { text }
    : { text, pendingOutputBytes: Uint8Array.from(bytes.subarray(completeEnd)) };
}

// Drop an extra batch at UTF-8 boundaries so flattening the retained string is amortized.
function appendTerminalOutput(
  output: string,
  outputBytes: number,
  text: string,
): Pick<AcpAgentTerminalState, "output" | "outputBytes"> {
  const combined = `${output}${text}`;
  const combinedBytes = outputBytes + Buffer.byteLength(text, "utf8");
  const excess = combinedBytes - MAX_ACP_TERMINAL_OUTPUT_BYTES;
  if (excess <= 0) return { output: combined, outputBytes: combinedBytes };
  // Bytes equal code units only for ASCII, where every unit is one byte.
  if (combinedBytes === combined.length) {
    const start = excess + ACP_TERMINAL_OUTPUT_TRIM_BYTES;
    return { output: combined.slice(start), outputBytes: combinedBytes - start };
  }
  let start = 0;
  let dropped = 0;
  while (dropped < excess + ACP_TERMINAL_OUTPUT_TRIM_BYTES) {
    const codePoint = combined.codePointAt(start)!;
    dropped += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    start += codePoint < 0x10000 ? 1 : 2;
  }
  return { output: combined.slice(start), outputBytes: combinedBytes - dropped };
}

export function applyAcpAgentTerminalUpdate(
  previous: AcpAgentTerminalState | undefined,
  update: AcpAgentTerminalUpdate,
): AcpAgentTerminalState {
  const current = previous ?? { output: "", outputBytes: 0 };
  if (update.sessionUpdate === "terminal_output_chunk") {
    const decoded = decodeTerminalOutputChunk(current.pendingOutputBytes, update.data);
    if (decoded === undefined) return current;
    const { pendingOutputBytes: _pendingOutputBytes, ...withoutPendingOutputBytes } = current;
    return {
      ...withoutPendingOutputBytes,
      ...appendTerminalOutput(current.output, current.outputBytes, decoded.text),
      ...(decoded.pendingOutputBytes === undefined
        ? {}
        : { pendingOutputBytes: decoded.pendingOutputBytes }),
    };
  }
  let next: AcpAgentTerminalState = current;
  if (update.command === null) {
    const { command: _command, ...withoutCommand } = next;
    next = withoutCommand;
  } else if (update.command !== undefined) {
    next = { ...next, command: update.command };
  }
  if (update.cwd === null) {
    const { cwd: _cwd, ...withoutCwd } = next;
    next = withoutCwd;
  } else if (update.cwd !== undefined) {
    next = { ...next, cwd: update.cwd };
  }
  if (update.output !== undefined) {
    const decoded =
      update.output === null
        ? { text: "" }
        : decodeTerminalOutputChunk(undefined, update.output.data);
    if (decoded !== undefined) {
      const { pendingOutputBytes: _pendingOutputBytes, ...withoutPendingOutputBytes } = next;
      next = {
        ...withoutPendingOutputBytes,
        ...appendTerminalOutput("", 0, decoded.text),
        ...(decoded.pendingOutputBytes === undefined
          ? {}
          : { pendingOutputBytes: decoded.pendingOutputBytes }),
      };
    }
  }
  if (update.exitStatus === null) {
    const { exitStatus: _exitStatus, ...withoutExitStatus } = next;
    next = withoutExitStatus;
  } else if (update.exitStatus !== undefined) {
    const pendingText =
      next.pendingOutputBytes === undefined
        ? ""
        : Buffer.from(next.pendingOutputBytes).toString("utf8");
    const { pendingOutputBytes: _pendingOutputBytes, ...withoutPendingOutputBytes } = next;
    next = {
      ...withoutPendingOutputBytes,
      ...appendTerminalOutput(next.output, next.outputBytes, pendingText),
      exitStatus: update.exitStatus,
    };
  }
  return next;
}

export type AcpPlanUpdate =
  | {
      readonly nativePlanId: string;
      readonly kind: "items";
      readonly explanation?: string | null;
      readonly plan: ReadonlyArray<{
        readonly step: string;
        readonly status:
          | "pending"
          | "inProgress"
          | "completed"
          | "cancelled"
          | "skipped"
          | "failed";
      }>;
    }
  | { readonly nativePlanId: string; readonly kind: "markdown"; readonly markdown: string }
  | { readonly nativePlanId: string; readonly kind: "file"; readonly uri: string }
  | { readonly nativePlanId: string; readonly kind: "unknown"; readonly contentType: string }
  | { readonly nativePlanId: string; readonly kind: "removed" };

export interface AcpPermissionRequest {
  readonly kind: string | "unknown";
  readonly detail?: string;
  readonly toolCall?: AcpToolCallState;
}

export type AcpParsedSessionEvent =
  | {
      readonly _tag: "ModeChanged";
      readonly modeId: string;
    }
  | {
      readonly _tag: "AvailableCommandsUpdated";
      readonly availableCommands: ReadonlyArray<EffectAcpSchema.AvailableCommand>;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ConfigOptionsUpdated";
      readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "AssistantItemStarted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "AssistantItemCompleted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "PlanUpdated";
      readonly payload: AcpPlanUpdate;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ToolCallUpdated";
      readonly toolCall: AcpToolCallState;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ContentDelta";
      readonly itemId?: string;
      readonly messageId?: string;
      readonly text: string;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ThoughtDelta";
      readonly text: string;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "UsageUpdated";
      readonly usage: ThreadTokenUsageSnapshot;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "SessionInfoUpdated";
      readonly metadata: OrchestrationV2ProviderThreadNativeMetadata;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "NoticeReceived";
      readonly severity: string;
      readonly title: string;
      readonly description?: string;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "UnknownUpdate";
      readonly updateType: string;
      readonly rawPayload: unknown;
    };

function headOf(text: string, limit: number): string {
  return text.slice(0, graphemeFloor(text, limit));
}

const boundedContentMetadata = (value: string | null | undefined, maximumLength: number): string =>
  value === null || value === undefined ? "" : headOf(value.trim(), maximumLength);

const MAX_ACP_CONTENT_TEXT_LENGTH = 65_536;

const boundedContentText = (value: string): string => headOf(value, MAX_ACP_CONTENT_TEXT_LENGTH);

const boundedContentUri = (value: string | null | undefined): string => {
  const uri = boundedContentMetadata(value, 4_096);
  return uri.toLowerCase().startsWith("data:") ? "" : uri;
};

export function acpContentBlockDisplayText(
  content: EffectAcpSchema.ContentBlock,
): string | undefined {
  switch (content.type) {
    case "text":
      return boundedContentText(content.text);
    case "resource_link": {
      const label =
        boundedContentMetadata(content.title, 512) ||
        boundedContentMetadata(content.name, 512) ||
        "resource";
      const description = boundedContentMetadata(content.description, 2_048);
      const uri = boundedContentUri(content.uri);
      return `${description ? `${label}: ${description}` : label}${uri ? `\n${uri}` : ""}`;
    }
    case "resource": {
      if ("text" in content.resource) {
        return boundedContentText(content.resource.text);
      }
      const mimeType = boundedContentMetadata(content.resource.mimeType, 256);
      const uri = boundedContentUri(content.resource.uri);
      return `[ACP binary resource${mimeType ? ` (${mimeType})` : ""}${uri ? `: ${uri}` : ""}]`;
    }
    case "image": {
      const mimeType = boundedContentMetadata(content.mimeType, 256) || "unknown type";
      const uri = boundedContentUri(content.uri);
      return `[ACP image (${mimeType})${uri ? `: ${uri}` : ""}]`;
    }
    case "audio": {
      const mimeType = boundedContentMetadata(content.mimeType, 256) || "unknown type";
      return `[ACP audio (${mimeType})]`;
    }
    case "_oni_unknown":
      return `[Unsupported ACP content: ${boundedContentMetadata(content.originalType, 128) || "unknown"}]`;
  }
}

function sanitizeAcpToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  return content.map((entry) => {
    switch (entry.type) {
      case "content":
        return {
          type: "content",
          content: {
            type: "text",
            text: acpContentBlockDisplayText(entry.content) ?? "",
          },
        };
      case "diff":
        if ("changes" in entry) {
          return {
            type: "diff",
            changes: entry.changes,
            ...(entry.patch === undefined ? {} : { patch: entry.patch }),
          };
        }
        return {
          type: "diff",
          path: entry.path,
          ...(entry.oldText !== undefined ? { oldText: entry.oldText } : {}),
          newText: entry.newText,
        };
      case "terminal":
        return { type: "terminal", terminalId: entry.terminalId };
      case "_oni_unknown":
        return {
          type: "_oni_unknown",
          originalType: boundedContentMetadata(entry.originalType, 128) || "unknown",
          raw: null,
        };
    }
  });
}

type AcpToolCallUpdate = Extract<
  EffectAcpSchema.SessionNotification["update"],
  { readonly sessionUpdate: "tool_call" | "tool_call_update" }
>;

type AcpSelectConfigOption = Extract<
  EffectAcpSchema.SessionConfigOption,
  { readonly type: "select" }
>;

// ACP resolves options in the same category by array order.
export function findModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): AcpSelectConfigOption | undefined {
  return configOptions?.find(
    (option): option is AcpSelectConfigOption =>
      option.category === "model" && option.type === "select" && option.id.trim().length > 0,
  );
}

export function extractModelConfigId(sessionResponse: AcpSessionSetupResponse): string | undefined {
  return findModelConfigOption(sessionResponse.configOptions)?.id.trim();
}

export function findSessionConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  configId: string,
): EffectAcpSchema.SessionConfigOption | undefined {
  if (!configOptions) {
    return undefined;
  }
  const normalizedConfigId = configId.trim();
  if (!normalizedConfigId) {
    return undefined;
  }
  return configOptions.find((option) => option.id.trim() === normalizedConfigId);
}

export function collectSessionConfigOptionValues(
  configOption: EffectAcpSchema.SessionConfigOption,
): ReadonlyArray<string> {
  if (configOption.type !== "select") {
    return [];
  }
  return configOption.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function normalizePlanStepStatus(
  raw: unknown,
): "pending" | "inProgress" | "completed" | "cancelled" | "skipped" | "failed" {
  switch (raw) {
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "failed":
      return "failed";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    default:
      return "pending";
  }
}

function normalizeToolCallStatus(
  raw: unknown,
  fallback?: "pending" | "inProgress" | "completed" | "failed",
): "pending" | "inProgress" | "completed" | "failed" | undefined {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return fallback;
  }
}

// `verbatim` keeps each string as the agent sent it. An approval shows that text, edges included.
function normalizeCommandValue(value: unknown, verbatim = false): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return verbatim ? value : value.trim();
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: Array<string> = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const part = entry.trim();
      if (part.length > 0) {
        parts.push(verbatim ? entry : part);
      }
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractCommandFromTitle(title: string | undefined, verbatim = false): string | undefined {
  if (!title) {
    return undefined;
  }
  const command = /`([^`]+)`/.exec(title)?.[1];
  if (!command?.trim()) return undefined;
  return verbatim ? command : command.trim();
}

function extractToolCallCommand(
  rawInput: unknown,
  title: string | undefined,
  kind: string | undefined,
  verbatim = false,
): string | undefined {
  if (isRecord(rawInput)) {
    const directCommand = normalizeCommandValue(rawInput.command, verbatim);
    if (directCommand) {
      return directCommand;
    }
    const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
    const args = normalizeCommandValue(rawInput.args, verbatim);
    if (executable && args) {
      return `${executable} ${args}`;
    }
    if (executable) {
      return executable;
    }
  }
  // Only execute tools may treat titles as commands.
  if (kind !== "execute") {
    return undefined;
  }
  return extractCommandFromTitle(title, verbatim);
}

function filePathFromToolValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.trim().length > 0 ? value : undefined;
}

function locationsFromToolCallInput(input: {
  readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
  readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}): ReadonlyArray<EffectAcpSchema.ToolCallLocation> | undefined {
  if (input.locations === null || input.locations?.length === 0) {
    return [];
  }
  const locations: EffectAcpSchema.ToolCallLocation[] = [];
  const seen = new Set<string>();
  const pushLocation = (location: EffectAcpSchema.ToolCallLocation) => {
    const path = filePathFromToolValue(location.path);
    if (!path || seen.has(path)) {
      return;
    }
    seen.add(path);
    locations.push({ ...location, path });
  };
  const pushPath = (value: unknown) => {
    const path = filePathFromToolValue(value);
    if (!path || seen.has(path)) {
      return;
    }
    seen.add(path);
    locations.push({ path });
  };

  if (input.locations) {
    for (const location of input.locations) {
      pushLocation(location);
    }
  }
  if (input.content) {
    for (const entry of input.content) {
      if (entry.type === "diff") {
        if ("path" in entry) {
          pushPath(entry.path);
        } else {
          for (const change of entry.changes) {
            if ("path" in change) {
              pushPath(change.path);
            }
          }
        }
      }
    }
  }
  if (isRecord(input.rawInput)) {
    pushPath(input.rawInput.path);
    pushPath(input.rawInput.filePath);
    pushPath(input.rawInput.file_path);
  }
  if (isRecord(input.rawOutput)) {
    pushPath(input.rawOutput.path);
    pushPath(input.rawOutput.filePath);
    pushPath(input.rawOutput.file_path);
  }

  if (locations.length > 0) {
    return locations;
  }
  return input.locations !== undefined ? [] : undefined;
}

// Agents resend cumulative output; bound it to avoid flooding event ingestion.
const TOOL_CALL_CONTENT_MAX_CHARS = 8_000;
const TOOL_CALL_CONTENT_TRUNCATION_MARKER = "[Earlier output truncated]\n\n";

/** The tail to keep, or undefined when the text fits or an adapter already bounded it. */
function retainedToolCallOutputTail(text: string): string | undefined {
  if (
    text.length <= TOOL_CALL_CONTENT_MAX_CHARS ||
    (text.startsWith(TOOL_CALL_CONTENT_TRUNCATION_MARKER) &&
      text.length <= TOOL_CALL_CONTENT_MAX_CHARS + TOOL_CALL_CONTENT_TRUNCATION_MARKER.length)
  ) {
    return undefined;
  }
  // A tail starting inside a surrogate pair is invalid Unicode.
  return text.slice(-TOOL_CALL_CONTENT_MAX_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
}

function boundToolCallOutputText(text: string): string {
  const tail = retainedToolCallOutputTail(text);
  return tail === undefined ? text : `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${tail}`;
}

const RAW_OUTPUT_TEXT_FIELDS = ["content", "stdout", "stderr", "output"] as const;

// rawOutput can duplicate cumulative output and bypass content limits.
function boundToolCallRawOutput(rawOutput: unknown): unknown {
  if (!isRecord(rawOutput)) {
    return rawOutput;
  }
  let changed = false;
  const bounded: Record<string, unknown> = { ...rawOutput };
  for (const field of RAW_OUTPUT_TEXT_FIELDS) {
    const value = rawOutput[field];
    if (typeof value === "string" && value.length > TOOL_CALL_CONTENT_MAX_CHARS) {
      bounded[field] = boundToolCallOutputText(value);
      changed = true;
    }
  }
  return changed ? bounded : rawOutput;
}

interface ExtractedToolCallContent {
  readonly text: string | undefined;
  readonly content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined;
}

function toolCallContentText(entry: EffectAcpSchema.ToolCallContent): string | undefined {
  if (entry.type !== "content" || entry.content.type !== "text") {
    return undefined;
  }
  return entry.content.text;
}

function boundToolCallContentEntries(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  let changed = false;
  const bounded = content.map((entry) => {
    const text = toolCallContentText(entry);
    if (text === undefined || text.length <= TOOL_CALL_CONTENT_MAX_CHARS) {
      return entry;
    }
    changed = true;
    const trimmed = text.trim();
    return {
      type: "content",
      content: {
        type: "text",
        text: boundToolCallOutputText(trimmed.length > 0 ? trimmed : text),
      },
    } as const;
  });
  return changed ? bounded : content;
}

function extractTextContentFromToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): ExtractedToolCallContent {
  if (!content) {
    return { text: undefined, content: undefined };
  }
  const chunks: Array<string> = [];
  for (const entry of content) {
    const text = toolCallContentText(entry)?.trim();
    if (text) {
      chunks.push(text);
    }
  }
  if (chunks.length === 0) {
    return { text: undefined, content: boundToolCallContentEntries(content) };
  }
  const joined = chunks.join("\n");
  const tail = retainedToolCallOutputTail(joined);
  if (tail === undefined) {
    return { text: joined, content: boundToolCallContentEntries(content) };
  }
  return {
    text: `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${tail}`,
    content: distributeRetainedTailAcrossContent(content, tail),
  };
}

function distributeRetainedTailAcrossContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
  tail: string,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  const textRanges: Array<
    | {
        readonly start: number;
        readonly end: number;
        readonly text: string;
      }
    | undefined
  > = Array.from({ length: content.length });
  let offset = 0;
  let seenText = false;
  for (const [index, entry] of content.entries()) {
    const text = toolCallContentText(entry)?.trim();
    if (!text) {
      continue;
    }
    if (seenText) {
      offset += 1;
    }
    seenText = true;
    const start = offset;
    const end = offset + text.length;
    textRanges[index] = { start, end, text };
    offset = end;
  }
  const tailStart = Math.max(0, offset - tail.length);
  let markerPending = true;
  return content.flatMap((entry, index) => {
    if (toolCallContentText(entry) === undefined) {
      return [entry];
    }
    const range = textRanges[index];
    if (range === undefined) {
      return [];
    }
    const overlapStart = Math.max(range.start, tailStart);
    const overlapEnd = Math.min(range.end, offset);
    if (overlapEnd <= overlapStart) {
      return [];
    }
    let piece = range.text.slice(overlapStart - range.start, overlapEnd - range.start);
    if (markerPending) {
      piece = `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${piece}`;
      markerPending = false;
    }
    return [{ type: "content", content: { type: "text", text: piece } } as const];
  });
}

function normalizeToolKind(kind: unknown): string | undefined {
  return typeof kind === "string" && kind.trim().length > 0 ? kind.trim() : undefined;
}

function canonicalItemTypeFromAcpToolKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "read":
      return "dynamic_tool_call";
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

const TOOL_FALLBACK_SUMMARY = "Tool";

function makeToolCallState(
  input: {
    readonly toolCallId: string;
    readonly name?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly kind?: EffectAcpSchema.ToolKind | null | undefined;
    readonly status?: EffectAcpSchema.ToolCallStatus | null | undefined;
    readonly rawInput?: unknown;
    readonly rawOutput?: unknown;
    readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
    readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
    readonly _meta?: unknown;
  },
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  const toolCallId = input.toolCallId.trim();
  if (!toolCallId) {
    return undefined;
  }
  const title = input.title?.trim() || undefined;
  const kind = normalizeToolKind(input.kind);
  const command = extractToolCallCommand(input.rawInput, title, kind);
  const extractedContent = extractTextContentFromToolCallContent(input.content);
  const textContent = extractedContent.text;
  const normalizedTitle =
    title && title.toLowerCase() !== "terminal" && title.toLowerCase() !== "tool call"
      ? title
      : undefined;
  const data: Record<string, unknown> = { toolCallId };
  // ACP v2 clears a field set to null; mergeToolCallState consumes these markers.
  const clearable = {
    name: input.name,
    title: input.title,
    kind: input.kind,
    status: input.status,
    content: input.content,
    rawInput: input.rawInput,
    meta: input._meta,
  };
  for (const [key, value] of Object.entries(clearable)) {
    if (value === null) data[key] = null;
  }
  if (input.name != null) data.name = input.name;
  if (kind) {
    data.kind = kind;
  }
  if (title) {
    // Identity checks need the verbatim title; presentation summarizes the state title.
    data.title = title;
  }
  if (command) {
    data.command = command;
  }
  if (input.rawInput !== undefined) {
    data.rawInput = input.rawInput;
  }
  if (isRecord(input._meta)) {
    // goose, qwen, and claude-acp may identify MCP calls only in metadata.
    data.meta = input._meta;
  }
  if (input.rawOutput !== undefined) {
    data.rawOutput = boundToolCallRawOutput(input.rawOutput);
  }
  if (input.content != null) {
    data.content = sanitizeAcpToolCallContent(extractedContent.content ?? input.content);
  }
  const locations = locationsFromToolCallInput(input);
  if (locations !== undefined) {
    data.locations = locations;
  }
  if (isRecord(input._meta)) {
    data.meta = input._meta;
  }
  const fallbackDetail = command ?? normalizedTitle ?? textContent;
  const hasPresentationSeed =
    title !== undefined ||
    kind !== undefined ||
    command !== undefined ||
    normalizedTitle !== undefined ||
    textContent !== undefined;
  const presentation = hasPresentationSeed
    ? deriveToolActivityPresentation({
        itemType: canonicalItemTypeFromAcpToolKind(kind),
        title,
        detail: fallbackDetail,
        data,
        fallbackSummary: title ?? TOOL_FALLBACK_SUMMARY,
      })
    : undefined;
  // A titleless update omits an unchanged title; the generic fallback must not replace it.
  const presentationTitle =
    title === undefined && presentation?.summary === TOOL_FALLBACK_SUMMARY
      ? undefined
      : presentation?.summary;
  const status = normalizeToolCallStatus(input.status, options?.fallbackStatus);
  return {
    toolCallId,
    ...(kind ? { kind } : {}),
    ...(presentationTitle ? { title: presentationTitle } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(presentation?.detail ? { detail: presentation.detail } : {}),
    data,
    ...changedPathsField(acpChangedPathsOfToolCall(input)),
  };
}

function changedPathsField(changedPaths: AcpChangedPaths): Pick<AcpToolCallState, "changedPaths"> {
  return changedPaths === "unknown" || changedPaths.length > 0 ? { changedPaths } : {};
}

function parseTypedToolCallState(
  event: AcpToolCallUpdate,
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  return makeToolCallState(
    {
      toolCallId: event.toolCallId,
      name: event.name,
      title: event.title,
      kind: event.kind,
      status: event.status,
      rawInput: event.rawInput,
      rawOutput: event.rawOutput,
      content: event.content,
      locations: event.locations,
      _meta: event._meta,
    },
    options,
  );
}

export function mergeToolCallState(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): AcpToolCallState {
  const nextKind = next.kind ?? (typeof next.data.kind === "string" ? next.data.kind : undefined);
  const kind = next.data.kind === null ? nextKind : (nextKind ?? previous?.kind);
  const title = next.data.title === null ? next.title : (next.title ?? previous?.title);
  const status = next.data.status === null ? next.status : (next.status ?? previous?.status);
  const command = next.command ?? previous?.command;
  const detail = next.detail ?? previous?.detail;
  const approvalCommand =
    next.data.rawInput === null ||
    (next.data.rawInput !== undefined && !isEmptyRecord(next.data.rawInput))
      ? next.approvalCommand
      : (next.approvalCommand ?? previous?.approvalCommand);
  const data = mergeToolActivityData(previous?.data, next.data) ?? next.data;
  return {
    toolCallId: next.toolCallId,
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(detail ? { detail } : {}),
    ...(approvalCommand ? { approvalCommand } : {}),
    data,
    ...changedPathsField(mergeAcpChangedPaths(previous?.changedPaths, next.changedPaths)),
  };
}

// Bounded terminal tails still shift on each redraw; coalesce those updates.
const TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS = 256;
const TOOL_CALL_UPDATE_COALESCE_LIMIT = 10;

export interface AcpToolCallEmitDecisionInput {
  readonly previous: AcpToolCallState | undefined;
  readonly next: AcpToolCallState;
  readonly lastEmittedDetailLength: number | undefined;
  readonly skippedSinceEmit: number;
}

export interface AcpToolCallEmitDecision {
  readonly emit: boolean;
  readonly skippedSinceEmit: number;
}

function toolCallOutputUnchanged(previous: AcpToolCallState, next: AcpToolCallState): boolean {
  return (
    previous.data.content === next.data.content && previous.data.rawOutput === next.data.rawOutput
  );
}

// Command detail is static; measure stdout in content/rawOutput to detect progress.
export function toolCallProgressLength(state: AcpToolCallState): number {
  let contentChars = 0;
  const content = state.data.content;
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (!isRecord(entry)) {
        continue;
      }
      const text = toolCallContentText(entry as EffectAcpSchema.ToolCallContent);
      if (text) {
        contentChars += text.length;
      }
    }
  }
  let rawOutputChars = 0;
  const rawOutput = state.data.rawOutput;
  if (isRecord(rawOutput)) {
    for (const field of RAW_OUTPUT_TEXT_FIELDS) {
      const value = rawOutput[field];
      if (typeof value === "string") {
        rawOutputChars += value.length;
      }
    }
  }
  return Math.max(state.detail?.length ?? 0, contentChars, rawOutputChars);
}

function toolCallContentTexts(state: AcpToolCallState): string {
  const content = state.data.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) =>
      isRecord(entry) ? (toolCallContentText(entry as EffectAcpSchema.ToolCallContent) ?? "") : "",
    )
    .join("\u0000");
}

function toolCallLocationsChanged(previous: AcpToolCallState, next: AcpToolCallState): boolean {
  const before = previous.data.locations;
  const after = next.data.locations;
  return before !== after && JSON.stringify(before) !== JSON.stringify(after);
}

export function toolCallVisibleOutputChanged(
  previous: AcpToolCallState,
  next: AcpToolCallState,
): boolean {
  return (
    previous.detail !== next.detail ||
    toolCallLocationsChanged(previous, next) ||
    toolCallContentTexts(previous) !== toolCallContentTexts(next) ||
    JSON.stringify(previous.data.rawOutput) !== JSON.stringify(next.data.rawOutput)
  );
}

export function decideToolCallUpdateEmission(
  input: AcpToolCallEmitDecisionInput,
): AcpToolCallEmitDecision {
  const { previous, next, lastEmittedDetailLength, skippedSinceEmit } = input;
  if (next.status === "completed" || next.status === "failed") {
    return { emit: true, skippedSinceEmit: 0 };
  }
  if (
    previous === undefined ||
    previous.title !== next.title ||
    previous.status !== next.status ||
    toolCallLocationsChanged(previous, next)
  ) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  if (previous.detail === next.detail && toolCallOutputUnchanged(previous, next)) {
    return { emit: false, skippedSinceEmit };
  }
  const progressLength = toolCallProgressLength(next);
  const grewMeaningfully =
    lastEmittedDetailLength === undefined ||
    Math.abs(progressLength - lastEmittedDetailLength) >= TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS;
  if (grewMeaningfully || skippedSinceEmit + 1 >= TOOL_CALL_UPDATE_COALESCE_LIMIT) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  return { emit: false, skippedSinceEmit: skippedSinceEmit + 1 };
}

export interface AcpMcpToolCallIdentity {
  readonly server: string;
  readonly tool: string;
  readonly input?: Record<string, unknown>;
}

const SHELL_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ACP_MCP_FALLBACK_CANDIDATE = /acp-mcp-call|ONICODE_ACP_MCP_CALL/i;
const MAX_SHELL_NESTING_DEPTH = 4;
const ACP_MCP_CALL_WORD = /(?:^|[\\/])acp-mcp-call(?:\.(?:cmd|bat|exe|sh))?$/i;
const ACP_MCP_CALL_ENV_REF =
  /^(?:\$\{?ONICODE_ACP_MCP_CALL(?::[-+?][^}]*)?\}?|\$env:ONICODE_ACP_MCP_CALL|%ONICODE_ACP_MCP_CALL%)$/i;
const ACP_MCP_LAUNCHER_BASENAME =
  /^(?:node|nodejs|bun|deno|electron|onicode(?:[-_ ]?dev)?)(?:\.(?:exe|cmd|bat))?$/i;
const ACP_MCP_NODE_ENV_REF =
  /ONICODE_ACP_MCP_NODE|^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*(?:[:#%/][^}]*)?\}?|\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)$/i;
const SHELL_INTERPRETER_BASENAME = /^(?:sh|bash|zsh|dash|ash|ksh|mksh|fish)(?:\.exe)?$/i;
const WINDOWS_CMD_BASENAME = /^cmd(?:\.exe)?$/i;
const POWERSHELL_BASENAME = /^(?:pwsh|powershell)(?:\.exe)?$/i;
const SHELL_CONTROL_PREFIXES = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "{",
  "!",
]);
const SUDO_VALUE_FLAGS = new Set([
  "-u",
  "-g",
  "-C",
  "-D",
  "-h",
  "-p",
  "-r",
  "-t",
  "-T",
  "-U",
  "--user",
  "--group",
  "--chdir",
  "--close-from",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--command-timeout",
  "--other-user",
]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const LAUNCHER_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--env-file",
  "--conditions",
  "-C",
  "--config",
  "--cwd",
  "--preload",
  "--inspect-port",
]);
const LAUNCHER_NON_EXEC_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-h",
  "--help",
  "-v",
  "--version",
]);

function acpMcpFallbackInput(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const candidates = [
    trimmed,
    ...(trimmed.startsWith("'") && trimmed.endsWith("'") ? [trimmed.slice(1, -1)] : []),
  ];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const unwrapped = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
      if (isRecord(unwrapped)) return unwrapped;
    } catch {
      // Unknown shell quoting retains MCP identity but omits unparseable input.
    }
  }
  return undefined;
}

/** Onicode's server, also as agy names it when it comes from Onicode's profile plugin. */
const ONICODE_SERVER_NAME = /^(?:onicode(?:_onicode)?|oni[-_ ]?code)$/i;

// Known Onicode inventory gates matches, so server-name separators can stay loose. Kiro titles "@onicode/<tool>".
const ONICODE_MCP_TITLE_CALL =
  /^(?:@|mcp[-_]{1,2})?(?:onicode(?:_onicode)?|oni[-_ ]?code)[-_.:/ ]{1,3}(?<tool>[A-Za-z0-9][A-Za-z0-9_.-]*)(?::.*)?$/i;

const ONICODE_MCP_COMMAND_CALL = /^\s*(?<program>mcp__[A-Za-z0-9_.-]+)(?<args>(?:\s[\s\S]*)?)$/;

const ONICODE_MCP_TITLE_SUFFIX_CALL =
  /^(?<tool>[A-Za-z0-9][A-Za-z0-9_.-]*?)(?: \((?:onicode(?:_onicode)?|oni[-_ ]?code) MCP Server\)(?::|$)|[-_.](?:onicode(?:_onicode)?|oni[-_ ]?code)$)/i;

/**
 * glm and Kimi use bare names. Kimi appends streamed JSON arguments. Require a
 * name or JSON opening brace so built-ins titled "<tool>: <description>" cannot
 * impersonate an inventory entry.
 */
const ONICODE_MCP_BARE_TITLE_CALL = /^(?<tool>[A-Za-z0-9_]+)(?::\s*\{|$)/;

// Antigravity titles calls "Running <tool>" or, from agy 1.5.8, "Run mcp_<server>_<tool>"; prompts end in "?".
const ANTIGRAVITY_TOOL_TITLE = /^Run(?:ning)? (?<name>[^\s?]+)\??$/;

// Antigravity's call_mcp_tool; a directly called tool's arguments may carry the same field names.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

/**
 * A permission request for Onicode's own `run_code`, read from the tracked call when the agent sent
 * one: Onicode judges the script at entry and asks on its own card.
 */
export function isOnicodeRunCodeRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): boolean {
  // A sparse `tool_call` notice can leave the MCP identity to the permission request itself.
  const incoming = makeToolCallState({
    toolCallId: params.toolCall.toolCallId,
    title: params.toolCall.title,
    kind: params.toolCall.kind,
    rawInput: params.toolCall.rawInput,
    _meta: params.toolCall._meta,
  });
  const toolCall = incoming === undefined ? tracked : mergeToolCallState(tracked, incoming);
  // Auto-allowed, so only what the agent states counts: never a tool's arguments or a command.
  const identity =
    toolCall === undefined ? undefined : extractMcpToolCallIdentity(toolCall, { strict: true });
  return (
    identity !== undefined &&
    ONICODE_SERVER_NAME.test(identity.server) &&
    identity.tool === RUN_CODE_TOOL_NAME
  );
}

/** ACP lacks typed MCP calls; recognize provider metadata and terminal fallback commands. */
export function extractMcpToolCallIdentity(
  toolCall: AcpToolCallState,
  options?: {
    readonly embeddedTerminalCommands?: ReadonlyArray<string>;
    /**
     * Reads only metadata and titles that name the server: never a shell command or a shell
     * call's title, a bare tool name, or call_mcp_tool's fields under another title.
     */
    readonly strict?: boolean;
  },
): AcpMcpToolCallIdentity | undefined {
  const strict = options?.strict === true;
  const commandFallbacks = !strict;
  const rawInput = isRecord(toolCall.data.rawInput) ? toolCall.data.rawInput : undefined;
  const meta = isRecord(toolCall.data.meta) ? toolCall.data.meta : undefined;
  const server = typeof rawInput?.server === "string" ? rawInput.server.trim() : "";
  const tool = typeof rawInput?.tool === "string" ? rawInput.tool.trim() : "";
  if (meta?.is_mcp_tool_call === true && server.length > 0 && tool.length > 0) {
    return { server, tool };
  }
  // Antigravity reaches MCP tools its context budget left out through call_mcp_tool, an execute
  // call titled "MCP Tool <tool>" whose rawInput names the server, tool, and arguments.
  const proxiedServer = typeof rawInput?.ServerName === "string" ? rawInput.ServerName.trim() : "";
  const proxiedTool = typeof rawInput?.ToolName === "string" ? rawInput.ToolName.trim() : "";
  const title = typeof toolCall.data.title === "string" ? toolCall.data.title : "";
  if (
    proxiedServer.length > 0 &&
    proxiedTool.length > 0 &&
    (!strict || ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool === proxiedTool)
  ) {
    const input = isRecord(rawInput?.Arguments) ? rawInput.Arguments : undefined;
    return { server: proxiedServer, tool: proxiedTool, ...(input === undefined ? {} : { input }) };
  }
  // Kiro names the server in `_meta.kiro.serverName` and the call in `rawInput.tool_id`
  // ("<server>::<tool>"), with the tool's own input under `rawInput.arguments`.
  const kiroServer = isRecord(meta?.kiro) ? meta.kiro.serverName : undefined;
  const kiroToolId = typeof rawInput?.tool_id === "string" ? rawInput.tool_id.trim() : "";
  if (
    typeof kiroServer === "string" &&
    kiroServer.length > 0 &&
    kiroToolId.startsWith(`${kiroServer}::`) &&
    kiroToolId.length > kiroServer.length + 2
  ) {
    return { server: kiroServer, tool: kiroToolId.slice(kiroServer.length + 2) };
  }
  const claudeCode = isRecord(meta?.claudeCode) ? meta.claudeCode : undefined;
  const gooseToolCall = isRecord(meta?.goose)
    ? isRecord(meta.goose.toolCall)
      ? meta.goose.toolCall
      : undefined
    : undefined;
  const metaServerId = typeof meta?.serverId === "string" ? meta.serverId.trim() : "";
  const metaToolName = typeof meta?.toolName === "string" ? meta.toolName.trim() : "";
  if (ONICODE_SERVER_NAME.test(metaServerId) && metaToolName.length > 0) {
    for (const knownTool of ONICODE_MCP_TOOL_NAMES) {
      const boundary = metaToolName.length - knownTool.length - 1;
      if (
        metaToolName === knownTool ||
        (metaToolName.endsWith(knownTool) &&
          boundary >= 0 &&
          !/[A-Za-z0-9]/.test(metaToolName.charAt(boundary)))
      ) {
        return { server: "onicode", tool: knownTool };
      }
    }
  }
  const gooseExtension =
    typeof gooseToolCall?.extensionName === "string" ? gooseToolCall.extensionName.trim() : "";
  const assertsForeignOrigin =
    (metaServerId.length > 0 && !ONICODE_SERVER_NAME.test(metaServerId)) ||
    (gooseExtension.length > 0 && !ONICODE_SERVER_NAME.test(gooseExtension));
  // goose metadata also tags built-ins; retain their command/file projections instead of classifying as MCP.
  if (assertsForeignOrigin) {
    if (metaServerId.length === 0 || metaToolName.length === 0) return undefined;
    const prefix = [`mcp__${metaServerId}__`, `mcp::${metaServerId}::`].find((prefix) =>
      metaToolName.startsWith(prefix),
    );
    const tool = prefix === undefined ? metaToolName : metaToolName.slice(prefix.length);
    return tool ? { server: metaServerId, tool } : undefined;
  }
  // OMP mounts MCP tools as xd://mcp__<server>_<tool> devices and calls them by writing JSON
  // args; a read of the same path only fetches the tool's docs.
  const devicePath = typeof rawInput?.path === "string" ? rawInput.path : "";
  if (devicePath.startsWith("xd://") && typeof rawInput?.content === "string") {
    const deviceTool = ONICODE_MCP_TITLE_CALL.exec(devicePath.slice("xd://".length))?.groups?.tool;
    if (deviceTool !== undefined && ONICODE_MCP_TOOL_NAMES.has(deviceTool)) {
      const input = acpMcpFallbackInput(rawInput.content);
      return { server: "onicode", tool: deviceTool, ...(input === undefined ? {} : { input }) };
    }
  }
  // Agents may expose MCP tools as shell commands named after the tool (`mcp__onicode_<tool> args`);
  // checked before titles so a `__` inside an argument cannot pass for a foreign server name.
  const commandCall = commandFallbacks
    ? ONICODE_MCP_COMMAND_CALL.exec(toolCall.command ?? "")?.groups
    : undefined;
  if (commandCall?.program !== undefined && !/^\s*(?:--help|-h)\s*$/.test(commandCall.args ?? "")) {
    const commandTool = ONICODE_MCP_TITLE_CALL.exec(commandCall.program)?.groups?.tool;
    if (commandTool !== undefined && ONICODE_MCP_TOOL_NAMES.has(commandTool)) {
      return { server: "onicode", tool: commandTool };
    }
  }
  // pi-acp titles a shell call with its command line.
  const shellCall = toolCall.command !== undefined || toolCall.kind === "execute";
  const candidates: ReadonlyArray<{ readonly value: string; readonly allowBare: boolean }> = [
    ...(typeof toolCall.data.name === "string"
      ? [{ value: toolCall.data.name, allowBare: false }]
      : []),
    ...[
      meta?.toolName,
      claudeCode?.toolName,
      gooseToolCall?.toolName,
      ...(commandFallbacks || !shellCall ? [toolCall.data.title] : []),
    ]
      .filter((value): value is string => typeof value === "string")
      .map((value) => ({ value, allowBare: !strict })),
  ];
  for (const candidate of candidates) {
    const trimmed = candidate.value.trim();
    const qualified = /^mcp__(.+?)__(.+)$/i.exec(trimmed);
    // Hermes renames client MCP servers to editor_<sanitized name>_<8 hex of a per-session hash>.
    if (
      qualified?.[1] &&
      qualified[2] &&
      /^editor_oni_?code_[0-9a-f]{8}$/.test(qualified[1]) &&
      ONICODE_MCP_TOOL_NAMES.has(qualified[2])
    ) {
      return { server: "onicode", tool: qualified[2] };
    }
    if (qualified?.[1] && qualified[2] && !ONICODE_SERVER_NAME.test(qualified[1]))
      return { server: qualified[1], tool: qualified[2] };
    const name = ANTIGRAVITY_TOOL_TITLE.exec(trimmed)?.groups?.name ?? trimmed;
    const qualifiedMatch =
      ONICODE_MCP_TITLE_CALL.exec(name) ?? ONICODE_MCP_TITLE_SUFFIX_CALL.exec(name);
    // A bare name may be another server's tool of the same name.
    const match =
      qualifiedMatch ?? (candidate.allowBare ? ONICODE_MCP_BARE_TITLE_CALL.exec(name) : null);
    const candidateTool = match?.groups?.tool;
    if (candidateTool !== undefined && ONICODE_MCP_TOOL_NAMES.has(candidateTool)) {
      return { server: "onicode", tool: candidateTool };
    }
  }
  if (!commandFallbacks) return undefined;
  const commands = [
    ...(toolCall.command === undefined ? [] : [toolCall.command]),
    // pi-acp reports the exec command line only as the verbatim title.
    ...(typeof toolCall.data.title === "string" ? [toolCall.data.title] : []),
    ...(options?.embeddedTerminalCommands ?? []),
  ];
  for (const command of commands) {
    const identity = acpMcpFallbackCall(command);
    if (identity !== undefined) return identity;
  }
  return undefined;
}

interface ShellWord {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly value: string;
}

type ShellStdinSource =
  | { readonly kind: "heredoc"; body: string }
  | { readonly kind: "hereString"; readonly body: string }
  | { readonly kind: "other" };

interface ShellSimpleCommand {
  readonly words: Array<ShellWord>;
  stdin: ShellStdinSource | undefined;
  readonly substitutions: Array<string>;
}

interface PendingShellHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly target: { readonly kind: "heredoc"; body: string } | undefined;
}

function isShellWordBreak(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")"
  );
}

/** Finds the matching `)` for a `$(`, `$((`, `<(`, or `>(` group, skipping quotes and heredocs. */
function findCommandSubstitutionEnd(command: string, openParen: number): number {
  const stack: Array<"paren" | "dquote"> = ["paren"];
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  let i = openParen + 1;
  while (i < command.length && stack.length > 0) {
    const ch = command[i]!;
    if (stack.at(-1) === "dquote") {
      if (ch === "\\" && i + 1 < command.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        stack.push("paren");
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "#" && (i === openParen + 1 || isShellWordBreak(command[i - 1]!))) {
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n") {
      i += 1;
      while (pendingHeredocs.length > 0 && i <= command.length) {
        const heredoc = pendingHeredocs.shift()!;
        while (i < command.length) {
          const nl = command.indexOf("\n", i);
          const rawLine = nl === -1 ? command.slice(i) : command.slice(i, nl);
          i = nl === -1 ? command.length : nl + 1;
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          const comparable = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
          if (comparable === heredoc.delimiter) break;
        }
      }
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const stripTabs = command[i + 2] === "-";
      i = skipShellHorizontalSpace(command, i + (stripTabs ? 3 : 2));
      if (i < command.length && !isShellWordBreak(command[i]!)) {
        const delimStart = i;
        let delimiter = "";
        while (i < command.length && !isShellWordBreak(command[i]!)) {
          const dch = command[i]!;
          if (dch === "'") {
            i += 1;
            const litStart = i;
            while (i < command.length && command[i] !== "'") i += 1;
            delimiter += command.slice(litStart, i);
            if (i < command.length) i += 1;
          } else if (dch === '"') {
            i += 1;
            while (i < command.length && command[i] !== '"') {
              if (command[i] === "\\" && i + 1 < command.length) {
                delimiter += command[i + 1]!;
                i += 2;
              } else {
                delimiter += command[i]!;
                i += 1;
              }
            }
            if (i < command.length) i += 1;
          } else if (dch === "\\" && i + 1 < command.length) {
            delimiter += command[i + 1]!;
            i += 2;
          } else {
            delimiter += dch;
            i += 1;
          }
        }
        if (i > delimStart) {
          pendingHeredocs.push({ delimiter, stripTabs });
        }
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < command.length && command[i] !== "'") i += 1;
      if (i < command.length) i += 1;
      continue;
    }
    if (ch === '"') {
      stack.push("dquote");
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      stack.push("paren");
      i += 1;
      continue;
    }
    if (ch === ")") {
      stack.pop();
      if (stack.length === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return command.length;
}

function readShellWord(
  command: string,
  start: number,
  substitutions: Array<string>,
): { readonly word: ShellWord; readonly next: number } {
  let i = start;
  let value = "";
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "'") {
      i += 1;
      const litStart = i;
      while (i < command.length && command[i] !== "'") i += 1;
      value += command.slice(litStart, i);
      if (i < command.length) i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < command.length && command[i] !== '"') {
        const inner = command[i]!;
        if (inner === "\\" && i + 1 < command.length) {
          const next = command[i + 1]!;
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && command[i + 2] === "\n") {
            i += 3;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            value += next;
            i += 2;
            continue;
          }
        }
        if (inner === "$" && command[i + 1] === "(") {
          const closeParen = findCommandSubstitutionEnd(command, i + 1);
          if (command[i + 2] !== "(") {
            substitutions.push(command.slice(i + 2, closeParen));
          }
          const after = Math.min(closeParen + 1, command.length);
          value += command.slice(i, after);
          i = after;
          continue;
        }
        value += inner;
        i += 1;
      }
      if (i < command.length) i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === "\n") {
          i += 2;
          continue;
        }
        if (next === "\r" && command[i + 2] === "\n") {
          i += 3;
          continue;
        }
        value += next;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const closeParen = findCommandSubstitutionEnd(command, i + 1);
      if (command[i + 2] !== "(") {
        substitutions.push(command.slice(i + 2, closeParen));
      }
      const after = Math.min(closeParen + 1, command.length);
      value += command.slice(i, after);
      i = after;
      continue;
    }
    if (isShellWordBreak(ch)) break;
    value += ch;
    i += 1;
  }
  return {
    word: { start, end: i, raw: command.slice(start, i), value },
    next: i,
  };
}

function skipShellHorizontalSpace(command: string, index: number): number {
  let i = index;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
    } else if (ch === "\\" && command[i + 1] === "\n") {
      i += 2;
    } else if (ch === "\\" && command[i + 1] === "\r" && command[i + 2] === "\n") {
      i += 3;
    } else {
      break;
    }
  }
  return i;
}

function extractPipedCatStdin(command: ShellSimpleCommand): ShellStdinSource | undefined {
  if (command.stdin === undefined || command.stdin.kind === "other") return undefined;
  const pos = skipShellCommandPrefixes(command.words);
  const head = command.words[pos];
  if (head === undefined || wordBasename(head.value) !== "cat") return undefined;
  const rest = command.words.slice(pos + 1);
  if (rest.length === 0 || (rest.length === 1 && rest[0]!.value === "-")) {
    return command.stdin;
  }
  return undefined;
}

function parseShellSimpleCommands(command: string): ReadonlyArray<ShellSimpleCommand> {
  const commands: Array<ShellSimpleCommand> = [];
  const pendingHeredocs: Array<PendingShellHeredoc> = [];
  let current: ShellSimpleCommand = { words: [], stdin: undefined, substitutions: [] };
  let expectRedirectTarget = false;

  const finishCommand = () => {
    if (
      current.words.length > 0 ||
      current.stdin !== undefined ||
      current.substitutions.length > 0
    ) {
      commands.push(current);
      current = { words: [], stdin: undefined, substitutions: [] };
    }
    expectRedirectTarget = false;
  };

  let i = 0;
  while (i < command.length) {
    i = skipShellHorizontalSpace(command, i);
    if (i >= command.length) break;
    const ch = command[i]!;

    if (ch === "#") {
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "\n") {
      finishCommand();
      i += 1;
      while (pendingHeredocs.length > 0 && i <= command.length) {
        const heredoc = pendingHeredocs.shift()!;
        const bodyLines: Array<string> = [];
        while (i < command.length) {
          const nl = command.indexOf("\n", i);
          const rawLine = nl === -1 ? command.slice(i) : command.slice(i, nl);
          i = nl === -1 ? command.length : nl + 1;
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          const comparable = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
          if (comparable === heredoc.delimiter) break;
          bodyLines.push(line);
        }
        if (heredoc.target !== undefined) {
          heredoc.target.body = bodyLines.join("\n");
        }
      }
      continue;
    }

    // Shell command separators.
    if (ch === ";" || ch === "(" || ch === ")") {
      finishCommand();
      i += 1;
      continue;
    }
    if (ch === "|") {
      const isLogicalOr = command[i + 1] === "|";
      const pipedSource = !isLogicalOr ? extractPipedCatStdin(current) : undefined;
      finishCommand();
      if (pipedSource !== undefined) {
        current.stdin = pipedSource;
      }
      i += isLogicalOr || command[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === ">") {
        i += command[i + 2] === ">" ? 3 : 2;
        expectRedirectTarget = true;
        continue;
      }
      finishCommand();
      i += command[i + 1] === "&" ? 2 : 1;
      continue;
    }

    // Process substitution `<(...)` / `>(...)` expands to a path argument, not a redirection.
    if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
      const closeParen = findCommandSubstitutionEnd(command, i + 1);
      current.substitutions.push(command.slice(i + 2, closeParen));
      const after = Math.min(closeParen + 1, command.length);
      if (expectRedirectTarget) {
        expectRedirectTarget = false;
      } else {
        const raw = command.slice(i, after);
        current.words.push({ start: i, end: after, raw, value: raw });
      }
      i = after;
      continue;
    }

    // Optional file-descriptor prefix immediately before `<` or `>` (e.g. `2>&1`, `3<<EOF`, `0>&3`).
    let fdEnd = i;
    while (fdEnd < command.length && command[fdEnd]! >= "0" && command[fdEnd]! <= "9") {
      fdEnd += 1;
    }
    const hasExplicitFd = fdEnd > i && (command[fdEnd] === "<" || command[fdEnd] === ">");
    const redirAt = hasExplicitFd ? fdEnd : i;
    const redirCh = command[redirAt];
    if (redirCh === "<" || redirCh === ">") {
      const fd = hasExplicitFd ? Number(command.slice(i, fdEnd)) : undefined;
      const isStdin = fd === 0 || (redirCh === "<" && fd === undefined);
      if (redirCh === "<" && command[redirAt + 1] === "<") {
        if (command[redirAt + 2] === "<") {
          // Here-string `<<< word`
          i = skipShellHorizontalSpace(command, redirAt + 3);
          if (i < command.length && !isShellWordBreak(command[i]!)) {
            const { word, next } = readShellWord(command, i, current.substitutions);
            if (isStdin) {
              current.stdin = { kind: "hereString", body: word.value };
            }
            i = next;
          }
          expectRedirectTarget = false;
          continue;
        }
        // Heredoc `<<` or `<<-`
        const stripTabs = command[redirAt + 2] === "-";
        i = skipShellHorizontalSpace(command, redirAt + (stripTabs ? 3 : 2));
        if (i < command.length && !isShellWordBreak(command[i]!)) {
          const { word, next } = readShellWord(command, i, current.substitutions);
          if (word.raw.length > 0) {
            const target: { readonly kind: "heredoc"; body: string } | undefined = isStdin
              ? { kind: "heredoc", body: "" }
              : undefined;
            if (target !== undefined) current.stdin = target;
            pendingHeredocs.push({ delimiter: word.value, stripTabs, target });
          }
          i = next;
        }
        expectRedirectTarget = false;
        continue;
      }
      if (isStdin) {
        current.stdin = { kind: "other" };
      }
      const nextCh = command[redirAt + 1];
      i = redirAt + (nextCh === ">" || nextCh === "<" || nextCh === "&" || nextCh === "|" ? 2 : 1);
      expectRedirectTarget = true;
      continue;
    }

    const { word, next } = readShellWord(command, i, current.substitutions);
    i = next;
    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      continue;
    }
    current.words.push(word);
  }
  finishCommand();
  return commands;
}

function stripOuterShellQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw.at(-1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function wordBasename(text: string): string {
  const slash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return slash === -1 ? text : text.slice(slash + 1);
}

function wordTextCandidates(word: ShellWord): ReadonlyArray<string> {
  if (!word.raw.includes("\\")) return [word.value];
  const rawUnquoted = stripOuterShellQuotes(word.raw);
  return rawUnquoted === word.value ? [word.value] : [word.value, rawUnquoted];
}

function isAcpMcpCallWord(word: ShellWord): boolean {
  return wordTextCandidates(word).some(
    (text) => ACP_MCP_CALL_WORD.test(text) || ACP_MCP_CALL_ENV_REF.test(text),
  );
}

function isAcpMcpLauncherWord(word: ShellWord): boolean {
  return wordTextCandidates(word).some(
    (text) => ACP_MCP_NODE_ENV_REF.test(text) || ACP_MCP_LAUNCHER_BASENAME.test(wordBasename(text)),
  );
}

function findShellWrapperCommandPos(
  words: ReadonlyArray<ShellWord>,
  pos: number,
): number | undefined {
  const head = words[pos];
  if (head === undefined) return undefined;
  const bases = wordTextCandidates(head).map(wordBasename);
  if (bases.some((base) => SHELL_INTERPRETER_BASENAME.test(base))) {
    let i = pos + 1;
    let hasCommandFlag = false;
    while (i < words.length) {
      const flag = words[i]!;
      if (flag.value === "--") {
        i += 1;
        break;
      }
      if (flag.value === "-o" || flag.value === "+o") {
        i += 2;
        continue;
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag.value)) {
        hasCommandFlag = true;
        i += 1;
        continue;
      }
      if (flag.value.startsWith("-") || flag.value.startsWith("+")) {
        i += 1;
        continue;
      }
      break;
    }
    return hasCommandFlag && i < words.length ? i : undefined;
  }
  if (bases.some((base) => WINDOWS_CMD_BASENAME.test(base))) {
    let i = pos + 1;
    while (i < words.length) {
      const flag = words[i]!.value.toLowerCase();
      if (flag === "/c" || flag === "/k") {
        return i + 1 < words.length ? i + 1 : undefined;
      }
      if (/^\/[a-z]/.test(flag)) {
        i += 1;
        continue;
      }
      break;
    }
    return undefined;
  }
  if (bases.some((base) => POWERSHELL_BASENAME.test(base))) {
    let i = pos + 1;
    while (i < words.length) {
      const flag = words[i]!.value.toLowerCase();
      if (flag === "-c" || flag === "-command") {
        return i + 1 < words.length ? i + 1 : undefined;
      }
      if (flag === "-executionpolicy" || flag === "-ep" || flag === "-workingdirectory") {
        i += 2;
        continue;
      }
      if (flag.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    return undefined;
  }
  return undefined;
}

function skipShellCommandPrefixes(words: ReadonlyArray<ShellWord>, start = 0): number {
  let pos = start;
  while (pos < words.length) {
    const word = words[pos]!;
    if (SHELL_ENV_ASSIGNMENT.test(word.raw)) {
      pos += 1;
      continue;
    }
    if (word.raw === word.value && SHELL_CONTROL_PREFIXES.has(word.value)) {
      pos += 1;
      continue;
    }
    const base = wordBasename(word.value);
    if (base === "env") {
      pos += 1;
      while (pos < words.length) {
        const flag = words[pos]!;
        if (flag.value === "--") {
          pos += 1;
          break;
        }
        if (flag.value === "-u" || flag.value === "-C" || flag.value === "-S") {
          pos += 2;
          continue;
        }
        if (flag.value.startsWith("-") || SHELL_ENV_ASSIGNMENT.test(flag.raw)) {
          pos += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (word.value === "command" || word.value === "exec") {
      const isExec = word.value === "exec";
      let nextPos = pos + 1;
      let isLookup = false;
      while (nextPos < words.length) {
        const flag = words[nextPos]!;
        if (flag.value === "--") {
          nextPos += 1;
          break;
        }
        if (!isExec && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(flag.value)) {
          isLookup = true;
          break;
        }
        if (isExec && flag.value === "-a") {
          nextPos += 2;
          continue;
        }
        if (flag.value.startsWith("-")) {
          nextPos += 1;
          continue;
        }
        break;
      }
      if (isLookup) break;
      pos = nextPos;
      continue;
    }
    if (base === "sudo") {
      pos += 1;
      while (pos < words.length) {
        const flag = words[pos]!;
        if (flag.value === "--") {
          pos += 1;
          break;
        }
        if (SUDO_VALUE_FLAGS.has(flag.value)) {
          pos += 2;
          continue;
        }
        if (flag.value.startsWith("-") || SHELL_ENV_ASSIGNMENT.test(flag.raw)) {
          pos += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      pos += 1;
      while (pos < words.length) {
        const flag = words[pos]!;
        if (flag.value === "--") {
          pos += 1;
          break;
        }
        if (TIMEOUT_VALUE_FLAGS.has(flag.value)) {
          pos += 2;
          continue;
        }
        if (flag.value.startsWith("-")) {
          pos += 1;
          continue;
        }
        break;
      }
      // Consume the timeout duration argument (e.g. `60`, `30s`).
      if (pos < words.length) pos += 1;
      continue;
    }
    if (base === "nohup" || word.value === "time" || base === "nice") {
      const isNice = base === "nice";
      pos += 1;
      if (isNice && words[pos]?.value === "-n") pos += 2;
      else if (isNice && words[pos]?.value.startsWith("-")) pos += 1;
      else if (words[pos]?.value === "-p") pos += 1;
      continue;
    }
    break;
  }
  return pos;
}

function findLauncherCallIndex(
  words: ReadonlyArray<ShellWord>,
  headPos: number,
): number | undefined {
  const head = words[headPos]!;
  let argPos = headPos + 1;
  while (argPos < words.length) {
    const flag = words[argPos]!;
    if (flag.value === "--") {
      argPos += 1;
      break;
    }
    if (LAUNCHER_NON_EXEC_FLAGS.has(flag.value)) {
      return undefined;
    }
    if (LAUNCHER_VALUE_FLAGS.has(flag.value)) {
      argPos += 2;
      continue;
    }
    if (flag.value.startsWith("-")) {
      argPos += 1;
      continue;
    }
    break;
  }
  const isBunOrDeno = wordTextCandidates(head).some((text) =>
    /^(?:bun|deno)(?:\.exe)?$/i.test(wordBasename(text)),
  );
  if (isBunOrDeno && words[argPos]?.value === "run") {
    argPos += 1;
    while (argPos < words.length) {
      const flag = words[argPos]!;
      if (flag.value === "--") {
        argPos += 1;
        break;
      }
      if (LAUNCHER_NON_EXEC_FLAGS.has(flag.value)) return undefined;
      if (LAUNCHER_VALUE_FLAGS.has(flag.value)) {
        argPos += 2;
        continue;
      }
      if (flag.value.startsWith("-")) {
        argPos += 1;
        continue;
      }
      break;
    }
  }
  const first = words[argPos];
  if (first === undefined) return undefined;
  if (isAcpMcpCallWord(first)) return argPos;
  const second = words[argPos + 1];
  if (!first.value.startsWith("-") && second !== undefined && isAcpMcpCallWord(second)) {
    return argPos + 1;
  }
  return undefined;
}

// The first `acp-mcp-call <Onicode tool>` in command position. Quoted text, heredoc bodies,
// comments, and arguments to other programs (`grep "acp-mcp-call" notes.txt`, `echo ...`) are not
// Onicode calls, and each command's JSON argument is isolated from trailing commands/redirections.
function acpMcpFallbackCall(command: string, depth = 0): AcpMcpToolCallIdentity | undefined {
  if (depth > MAX_SHELL_NESTING_DEPTH || !ACP_MCP_FALLBACK_CANDIDATE.test(command)) {
    return undefined;
  }
  for (const simple of parseShellSimpleCommands(command)) {
    let pos = 0;
    let callIndex: number | undefined;
    for (let unwrap = 0; unwrap <= MAX_SHELL_NESTING_DEPTH; unwrap += 1) {
      pos = skipShellCommandPrefixes(simple.words, pos);
      const head = simple.words[pos];
      if (head === undefined) break;

      const wrapperScriptPos = findShellWrapperCommandPos(simple.words, pos);
      if (wrapperScriptPos !== undefined) {
        const scriptWord = simple.words[wrapperScriptPos]!;
        const nested = acpMcpFallbackCall(scriptWord.value, depth + 1);
        if (nested !== undefined) return nested;
        if (simple.words.length > wrapperScriptPos + 1) {
          pos = wrapperScriptPos;
          continue;
        }
        break;
      }

      if (isAcpMcpCallWord(head)) {
        callIndex = pos;
      } else if (isAcpMcpLauncherWord(head)) {
        callIndex = findLauncherCallIndex(simple.words, pos);
      }
      break;
    }

    if (callIndex !== undefined) {
      const tool = simple.words[callIndex + 1]?.value;
      if (tool !== undefined && ONICODE_MCP_TOOL_NAMES.has(tool)) {
        const argWords = simple.words.slice(callIndex + 2);
        const firstArg = argWords[0];
        let input: Record<string, unknown> | undefined;
        if (firstArg?.value === "-") {
          input =
            simple.stdin !== undefined && simple.stdin.kind !== "other"
              ? acpMcpFallbackInput(simple.stdin.body)
              : undefined;
        } else if (firstArg !== undefined) {
          input =
            acpMcpFallbackInput(firstArg.value) ??
            acpMcpFallbackInput(firstArg.raw) ??
            (argWords.length > 1
              ? acpMcpFallbackInput(command.slice(firstArg.start, argWords.at(-1)!.end))
              : undefined);
        }
        return { server: "onicode", tool, ...(input === undefined ? {} : { input }) };
      }
    }

    for (const sub of simple.substitutions) {
      const nested = acpMcpFallbackCall(sub, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/** Capture IDs before resolveEmbeddedTerminalContent replaces them with text, to recover commands later. */
export function embeddedTerminalIdsFromSessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): { readonly toolCallId: string; readonly terminalIds: ReadonlyArray<string> } | undefined {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  const terminalIds = (update.content ?? [])
    .filter((entry) => entry.type === "terminal")
    .map((entry) => entry.terminalId);
  return terminalIds.length === 0 ? undefined : { toolCallId: update.toolCallId, terminalIds };
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

function isAcpToolCallLocation(value: unknown): value is EffectAcpSchema.ToolCallLocation {
  return isRecord(value) && typeof value.path === "string" && value.path.trim().length > 0;
}

function isAcpToolCallContent(value: unknown): value is EffectAcpSchema.ToolCallContent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "diff":
      return typeof value.path === "string" || Array.isArray(value.changes);
    case "content":
      return isRecord(value.content) && typeof value.content.type === "string";
    case "terminal":
      return typeof value.terminalId === "string";
    case "_oni_unknown":
      return typeof value.originalType === "string";
    default:
      return false;
  }
}

/** ACP lets a permission request name its tool call by ID only; omitted (not null) fields come from the tracked call. */
export function withTrackedPermissionToolCall(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  if (tracked === undefined) return params;
  const { title, kind, rawInput, locations, content } = params.toolCall;
  const missingRawInput =
    rawInput === undefined ||
    (isEmptyRecord(rawInput) &&
      tracked.data.rawInput !== null &&
      !isEmptyRecord(tracked.data.rawInput));
  const inheritKind =
    kind === undefined &&
    tracked.kind !== undefined &&
    (params.subject?.type !== "command" || tracked.kind === "execute");
  const inheritedLocations =
    locations === undefined && Array.isArray(tracked.data.locations)
      ? tracked.data.locations.filter(isAcpToolCallLocation)
      : [];
  // Omit synthetic path-less diffs added by normalizers unless the tracked call itself was unknown.
  const inheritedContent =
    content === undefined && Array.isArray(tracked.data.content)
      ? tracked.data.content
          .filter(isAcpToolCallContent)
          .filter(
            (entry) =>
              tracked.changedPaths === "unknown" ||
              acpChangedPathsOfToolCall({ content: [entry] }) !== "unknown",
          )
      : [];
  return {
    ...params,
    toolCall: {
      ...params.toolCall,
      ...(title === undefined && typeof tracked.data.title === "string"
        ? { title: tracked.data.title }
        : {}),
      ...(inheritKind ? { kind: tracked.kind } : {}),
      ...(missingRawInput && tracked.data.rawInput !== undefined
        ? { rawInput: tracked.data.rawInput }
        : {}),
      ...(inheritedLocations.length > 0 ? { locations: inheritedLocations } : {}),
      ...(inheritedContent.length > 0 ? { content: inheritedContent } : {}),
    },
  };
}

/** A location entry no path can be read from, so the changed paths of a request carrying it are unknown. */
const UNREADABLE_LOCATION: EffectAcpSchema.ToolCallLocation = { path: "" };

/**
 * The request with the changed paths of its tracked tool call added to its locations, so policy
 * reads one request and sees every path either of them named. `tracked` must be the call of the
 * session that sent the request. Paths the tracked call could not fully name stay unknown here.
 */
export function withTrackedChangedPaths(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  const seen = tracked?.changedPaths;
  if (seen === undefined || (seen !== "unknown" && seen.length === 0)) return params;
  const own: unknown = params.toolCall.locations;
  const locations =
    seen === "unknown" || (own !== undefined && own !== null && !Array.isArray(own))
      ? [UNREADABLE_LOCATION]
      : [...(params.toolCall.locations ?? []), ...seen.map((path) => ({ path }))];
  return { ...params, toolCall: { ...params.toolCall, locations } };
}

const TOOL_CALL_SESSION_UPDATES: ReadonlySet<unknown> = new Set([
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
]);

/**
 * What can still be read of a dropped notification that may have described a tool call: the
 * session and tool call it named, each absent when it is not a non-empty string. Undefined for
 * a notification of another method or of a kind that is not a tool call; a kind that cannot be
 * read counts, because it may have been one.
 */
export function unreadToolCallUpdate(
  method: string,
  payload: unknown,
): { readonly sessionId?: string; readonly toolCallId?: string } | undefined {
  if (method !== "session/update") return undefined;
  const update = isRecord(payload) ? payload.update : undefined;
  const kind = isRecord(update) ? update.sessionUpdate : undefined;
  if (typeof kind === "string" && !TOOL_CALL_SESSION_UPDATES.has(kind)) return undefined;
  const sessionId = isRecord(payload) ? payload.sessionId : undefined;
  const toolCallId = isRecord(update) ? update.toolCallId : undefined;
  return {
    ...(typeof sessionId === "string" && sessionId.length > 0 ? { sessionId } : {}),
    ...(typeof toolCallId === "string" && toolCallId.length > 0 ? { toolCallId } : {}),
  };
}

/** Past this many tool calls with an unread notification, every tool call counts as one. */
const MAX_UNREAD_TOOL_CALLS = 4096;

/**
 * The tool calls of one provider session that had a notification dropped before it was read,
 * so the paths they changed are not all known. Entries are never removed.
 */
export interface AcpUnreadToolCalls {
  /** Records the tool calls a dropped notification may have described. */
  readonly add: (
    unread: { readonly sessionId?: string; readonly toolCallId?: string },
    /** The tool calls tracked for that session, used when the notification names none. */
    trackedToolCallIds: Iterable<string>,
  ) => void;
  readonly has: (sessionId: string, toolCallId: string) => boolean;
}

export function makeAcpUnreadToolCalls(): AcpUnreadToolCalls {
  // A notification whose session cannot be read is recorded for every session.
  const ANY_SESSION = Symbol("any session");
  const bySession = new Map<string | typeof ANY_SESSION, Set<string>>();
  let size = 0;
  return {
    add: (unread, trackedToolCallIds) => {
      const session = unread.sessionId ?? ANY_SESSION;
      const ids = bySession.get(session) ?? new Set<string>();
      bySession.set(session, ids);
      for (const id of unread.toolCallId === undefined ? trackedToolCallIds : [unread.toolCallId]) {
        if (ids.has(id)) continue;
        if (size < MAX_UNREAD_TOOL_CALLS) ids.add(id);
        size += 1;
      }
    },
    has: (sessionId, toolCallId) =>
      size > MAX_UNREAD_TOOL_CALLS ||
      bySession.get(sessionId)?.has(toolCallId) === true ||
      bySession.get(ANY_SESSION)?.has(toolCallId) === true,
  };
}

/** The tracked tool call as policy should read it when one of its notifications was dropped. */
export function withUnknownChangedPaths(
  tracked: AcpToolCallState | undefined,
  toolCallId: string,
): AcpToolCallState {
  return { ...(tracked ?? { toolCallId, data: {} }), changedPaths: "unknown" };
}

const PERMISSION_RAW_INPUT_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "relativePath",
  "filename",
  "fileName",
  "newPath",
  "oldPath",
] as const;

const GENERIC_TOOL_SUMMARIES = new Set([
  "Ran command",
  "Changed files",
  "Read file",
  "Searched files",
  TOOL_FALLBACK_SUMMARY,
]);

function dedupPermissionPathKey(path: string): string {
  return path.startsWith("file://") ? path.slice("file://".length) : path;
}

function isGenericReadTitle(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === "read file" || normalized === "read files";
}

function titleNamesReadPath(title: string, path: string): boolean {
  if (isGenericReadTitle(title)) {
    return false;
  }
  const key = dedupPermissionPathKey(path);
  if (key.length === 0 || path !== path.trim() || key !== key.trim()) {
    return false;
  }
  let fromIndex = 0;
  while (fromIndex <= title.length - key.length) {
    const index = title.indexOf(key, fromIndex);
    if (index === -1) return false;
    const before = index === 0 ? undefined : title[index - 1];
    const after = title[index + key.length];
    const nextAfter = title[index + key.length + 1];
    const beforeOk = before === undefined || /[\s"'`([]/u.test(before);
    const afterOk =
      after === undefined ||
      /[\s"'`)\]:,;?!]/u.test(after) ||
      (after === "." && (nextAfter === undefined || /[\s"'`)\]]/u.test(nextAfter)));
    if (beforeOk && afterOk) return true;
    fromIndex = index + 1;
  }
  return false;
}

/**
 * Every file path named by a permission request's tool call (locations, diff content, and standard
 * rawInput keys), deduplicated in display order while preserving exact string edges.
 */
export function extractPermissionFilePaths(
  toolCall: EffectAcpSchema.ToolCallUpdate,
): ReadonlyArray<string> {
  const entries: Array<string> = [];
  const seen = new Set<string>();
  const addPath = (value: unknown) => {
    const path = filePathFromToolValue(value);
    if (path === undefined) return;
    const key = dedupPermissionPathKey(path);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(path);
  };
  const addMove = (oldValue: unknown, newValue: unknown) => {
    const oldPath = filePathFromToolValue(oldValue);
    const newPath = filePathFromToolValue(newValue);
    if (oldPath === undefined || newPath === undefined) return false;
    const oldKey = dedupPermissionPathKey(oldPath);
    const newKey = dedupPermissionPathKey(newPath);
    if (seen.has(oldKey) || seen.has(newKey)) return false;
    seen.add(oldKey);
    seen.add(newKey);
    entries.push(`${oldPath} -> ${newPath}`);
    return true;
  };

  if (Array.isArray(toolCall.content)) {
    for (const entry of toolCall.content) {
      if (entry.type !== "diff" || !("changes" in entry) || !Array.isArray(entry.changes)) continue;
      for (const change of entry.changes) {
        if (change.operation === "move") {
          addMove(change.oldPath, change.path);
        }
      }
    }
  }
  if (toolCall.kind === "move" && isRecord(toolCall.rawInput)) {
    addMove(toolCall.rawInput.oldPath, toolCall.rawInput.newPath);
  }
  if (Array.isArray(toolCall.locations)) {
    for (const location of toolCall.locations) {
      addPath(location.path);
    }
  }
  if (Array.isArray(toolCall.content)) {
    for (const entry of toolCall.content) {
      if (entry.type !== "diff") continue;
      if ("changes" in entry && Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (change.operation === "move") {
            addPath(change.oldPath);
          }
          addPath(change.path);
        }
      } else if ("path" in entry) {
        addPath(entry.path);
      }
    }
  }
  if (isRecord(toolCall.rawInput)) {
    for (const key of PERMISSION_RAW_INPUT_PATH_KEYS) {
      addPath(toolCall.rawInput[key]);
    }
  }
  return entries;
}

const MAX_PERMISSION_LOCATION_LINES = 20;

export function joinPermissionPaths(paths: ReadonlyArray<string>, prefix = ""): string {
  const lines = paths.slice(0, MAX_PERMISSION_LOCATION_LINES).map((path) => `${prefix}${path}`);
  const remaining = paths.length - lines.length;
  if (remaining > 0) lines.push(`+${remaining} more`);
  return lines.join("\n");
}

export function parsePermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionRequest {
  const toolCall = makeToolCallState(
    {
      toolCallId: params.toolCall.toolCallId,
      name: params.toolCall.name,
      title: params.toolCall.title,
      kind: params.toolCall.kind,
      status: params.toolCall.status,
      rawInput: params.toolCall.rawInput,
      rawOutput: params.toolCall.rawOutput,
      content: params.toolCall.content,
      locations: params.toolCall.locations,
      _meta: params.toolCall._meta,
    },
    { fallbackStatus: "pending" },
  );
  const kind =
    params.subject?.type === "command"
      ? "execute"
      : (normalizeToolKind(params.toolCall.kind) ?? "unknown");
  // The person approves the command, path, or title as the agent sent it, so the card gets its
  // edges too: a trailing carriage return is part of what would run.
  const subjectCommand =
    params.subject?.type === "command" &&
    typeof params.subject.command === "string" &&
    params.subject.command.trim().length > 0
      ? params.subject.command
      : undefined;
  const rawTitle = params.toolCall.title ?? params.title ?? undefined;
  const sentTitle =
    typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle : undefined;
  const fileChangePaths =
    kind === "edit" || kind === "delete" || kind === "move"
      ? extractPermissionFilePaths(params.toolCall)
      : [];
  const readPaths = kind === "read" ? extractPermissionFilePaths(params.toolCall) : [];
  const readDetail =
    readPaths.length === 1 &&
    sentTitle !== undefined &&
    titleNamesReadPath(sentTitle, readPaths[0]!)
      ? sentTitle
      : readPaths.length > 0
        ? joinPermissionPaths(readPaths, "Read ")
        : undefined;
  const specificPresentationTitle =
    toolCall?.title !== undefined && !GENERIC_TOOL_SUMMARIES.has(toolCall.title)
      ? toolCall.title === sentTitle?.trim()
        ? sentTitle
        : toolCall.title
      : undefined;
  const detail =
    subjectCommand ??
    (toolCall?.command === undefined
      ? undefined
      : (extractToolCallCommand(params.toolCall.rawInput, sentTitle, toolCall.kind, true) ??
        toolCall.command)) ??
    (fileChangePaths.length > 0 ? joinPermissionPaths(fileChangePaths) : undefined) ??
    readDetail ??
    specificPresentationTitle ??
    sentTitle ??
    toolCall?.detail ??
    toolCall?.title ??
    (typeof params.sessionId === "string" ? `Session ${params.sessionId}` : undefined);
  return {
    kind,
    ...(detail ? { detail } : {}),
    ...(toolCall ? { toolCall } : {}),
  };
}

export function sessionUpdateIsReplay(params: EffectAcpSchema.SessionNotification): boolean {
  const meta = params._meta;
  return isRecord(meta) && meta.isReplay === true;
}

export function sessionUpdateCountsAsLoadReplayActivity(
  params: EffectAcpSchema.SessionNotification,
  gatedSessionId?: string,
): boolean {
  if (gatedSessionId !== undefined && params.sessionId !== gatedSessionId) {
    return false;
  }
  if (sessionUpdateIsReplay(params)) return true;
  const update = params.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return (acpContentBlockDisplayText(update.content)?.length ?? 0) > 0;
    case "agent_message":
    case "agent_thought":
      return (update.content ?? []).some(
        (content) => (acpContentBlockDisplayText(content)?.length ?? 0) > 0,
      );
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "plan_update":
    case "plan_removed":
    case "available_commands_update":
    case "current_mode_update":
    case "config_option_update":
    case "session_info_update":
    case "usage_update":
    case "compaction_update":
    case "compaction_summary_chunk":
      return true;
    default:
      return false;
  }
}

export interface SessionLoadGate {
  readonly active: boolean;
  readonly sessionId: string;
  readonly lastActivityAtMillis: number | undefined;
  readonly idleGap: Duration.Duration;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly candidateConfigOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
}

export const waitForSessionLoadReplayIdle = Effect.fn(
  "AcpRuntimeModel.waitForSessionLoadReplayIdle",
)(function* (input: {
  readonly gateRef: Ref.Ref<Option.Option<SessionLoadGate>>;
}): Effect.fn.Return<EffectAcpSchema.LoadSessionResponse, never> {
  const pollInterval = Duration.millis(25);
  while (true) {
    const gate = yield* Ref.get(input.gateRef);
    if (Option.isSome(gate) && gate.value.active && gate.value.lastActivityAtMillis !== undefined) {
      const idleGapMillis = Duration.toMillis(gate.value.idleGap);
      const nowMillis = yield* Clock.currentTimeMillis;
      if (nowMillis - gate.value.lastActivityAtMillis >= idleGapMillis) {
        return syntheticLoadSessionResponseFromInitialize(gate.value.initializeResult);
      }
    }
    yield* Effect.sleep(pollInterval);
  }
});

export function syntheticLoadSessionResponseFromInitialize(
  initializeResult: EffectAcpSchema.InitializeResponse,
): EffectAcpSchema.LoadSessionResponse {
  const meta = initializeResult._meta;
  const modeState = isRecord(meta) ? meta.modeState : undefined;

  const modes = isSessionModeState(modeState) ? modeState : undefined;

  return {
    ...(modes ? { modes } : {}),
    _meta: {
      oniSessionLoadReady: "replay_idle",
    },
  };
}

// Persisted rawPayload must not bypass cumulative output limits.
function boundToolCallRawPayload(
  params: EffectAcpSchema.SessionNotification,
  update: AcpToolCallUpdate,
  toolCall: AcpToolCallState,
): unknown {
  const boundedContent = toolCall.data.content;
  const boundedRawOutput = toolCall.data.rawOutput;
  const contentBounded = update.content !== undefined && boundedContent !== update.content;
  const rawOutputBounded = update.rawOutput !== undefined && boundedRawOutput !== update.rawOutput;
  if (!contentBounded && !rawOutputBounded) {
    return params;
  }
  return {
    ...params,
    update: {
      ...update,
      ...(contentBounded ? { content: boundedContent } : {}),
      ...(rawOutputBounded ? { rawOutput: boundedRawOutput } : {}),
    },
  };
}

function safeAcpTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  const count = Math.round(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

export function parseSessionUpdateEvent(params: EffectAcpSchema.SessionNotification): {
  readonly modeId?: string;
  readonly events: ReadonlyArray<AcpParsedSessionEvent>;
} {
  const upd = params.update;
  const events: Array<AcpParsedSessionEvent> = [];
  let modeId: string | undefined;

  switch (upd.sessionUpdate) {
    case "config_option_update": {
      const modes = parseSessionModeState({ configOptions: upd.configOptions });
      if (modes !== undefined) {
        modeId = modes.currentModeId;
        events.push({ _tag: "ModeChanged", modeId });
      }
      events.push({
        _tag: "ConfigOptionsUpdated",
        configOptions: upd.configOptions,
        rawPayload: params,
      });
      break;
    }
    case "available_commands_update": {
      events.push({
        _tag: "AvailableCommandsUpdated",
        availableCommands: upd.availableCommands,
        rawPayload: params,
      });
      break;
    }
    case "current_mode_update": {
      // An empty ID is a mode an agent can advertise; a whitespace-only ID is not.
      modeId = upd.currentModeId === "" ? "" : upd.currentModeId.trim() || undefined;
      if (modeId) {
        events.push({
          _tag: "ModeChanged",
          modeId,
        });
      }
      break;
    }
    case "plan": {
      const plan = upd.entries.map((entry, index) => ({
        step: entry.content.trim().length > 0 ? entry.content.trim() : `Step ${index + 1}`,
        status: normalizePlanStepStatus(entry.status),
      }));
      events.push({
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "legacy",
          kind: "items",
          plan,
        },
        rawPayload: params,
      });
      break;
    }
    case "plan_update": {
      const nativePlanId = upd.plan.planId.trim();
      if (nativePlanId.length === 0) {
        break;
      }
      if (upd.plan.type === "items" && "entries" in upd.plan && Array.isArray(upd.plan.entries)) {
        const entries: ReadonlyArray<unknown> = upd.plan.entries;
        const plan = entries.flatMap((entry, index) => {
          if (!isRecord(entry) || typeof entry.content !== "string") return [];
          const status = typeof entry.status === "string" ? entry.status : "pending";
          return [
            {
              step: entry.content.trim().length > 0 ? entry.content.trim() : `Step ${index + 1}`,
              status: normalizePlanStepStatus(status),
            },
          ];
        });
        events.push({
          _tag: "PlanUpdated",
          payload: { nativePlanId, kind: "items", plan },
          rawPayload: params,
        });
      } else if (
        upd.plan.type === "markdown" &&
        "content" in upd.plan &&
        typeof upd.plan.content === "string"
      ) {
        events.push({
          _tag: "PlanUpdated",
          payload: { nativePlanId, kind: "markdown", markdown: upd.plan.content },
          rawPayload: params,
        });
      } else if (
        upd.plan.type === "file" &&
        "uri" in upd.plan &&
        typeof upd.plan.uri === "string"
      ) {
        events.push({
          _tag: "PlanUpdated",
          payload: { nativePlanId, kind: "file", uri: upd.plan.uri },
          rawPayload: params,
        });
      } else {
        events.push({
          _tag: "PlanUpdated",
          payload: { nativePlanId, kind: "unknown", contentType: upd.plan.type },
          rawPayload: params,
        });
      }
      break;
    }
    case "plan_removed": {
      const nativePlanId = upd.planId.trim();
      if (nativePlanId.length > 0) {
        events.push({
          _tag: "PlanUpdated",
          payload: { nativePlanId, kind: "removed" },
          rawPayload: params,
        });
      }
      break;
    }
    case "tool_call": {
      const toolCall = parseTypedToolCallState(upd, {
        fallbackStatus: "pending",
      });
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: boundToolCallRawPayload(params, upd, toolCall),
        });
      }
      break;
    }
    case "tool_call_update": {
      const toolCall = parseTypedToolCallState(upd);
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: boundToolCallRawPayload(params, upd, toolCall),
        });
      }
      break;
    }
    case "agent_message_chunk": {
      const text = acpContentBlockDisplayText(upd.content);
      if (text !== undefined && text.length > 0) {
        events.push({
          _tag: "ContentDelta",
          ...(upd.messageId ? { messageId: upd.messageId } : {}),
          text,
          rawPayload: params,
        });
      }
      break;
    }
    case "agent_thought_chunk": {
      if (upd.content.type === "text" && upd.content.text.length > 0) {
        events.push({
          _tag: "ThoughtDelta",
          text: upd.content.text,
          rawPayload: params,
        });
      }
      break;
    }
    case "compaction_update": {
      const summary = (upd.summary ?? [])
        .flatMap((content) => {
          const text = acpContentBlockDisplayText(content);
          return text === undefined || text.length === 0 ? [] : [text];
        })
        .join("\n");
      const status =
        upd.status === "completed"
          ? ("completed" as const)
          : upd.status === "failed" || upd.status === "cancelled"
            ? ("failed" as const)
            : ("inProgress" as const);
      const toolCall = makeToolCallState({
        toolCallId: `acp-compaction:${upd.compactionId}`,
        title: "Compact context",
        kind: "think",
        status,
        rawOutput: upd.summary === undefined ? undefined : summary || null,
        _meta: upd._meta,
      });
      if (toolCall !== undefined) {
        // Summary and error are independent patches; null clears only its own field.
        events.push({
          _tag: "ToolCallUpdated",
          toolCall:
            upd.error === undefined
              ? toolCall
              : { ...toolCall, data: { ...toolCall.data, compactionError: upd.error } },
          rawPayload: params,
        });
      }
      break;
    }
    case "compaction_summary_chunk": {
      const text = acpContentBlockDisplayText(upd.content);
      const toolCall = makeToolCallState({
        toolCallId: `acp-compaction:${upd.compactionId}`,
        title: "Compact context",
        kind: "think",
        status: "inProgress",
        ...(text === undefined ? {} : { rawOutput: text }),
        _meta: upd._meta,
      });
      if (toolCall !== undefined) {
        events.push({ _tag: "ToolCallUpdated", toolCall, rawPayload: params });
      }
      break;
    }
    case "usage_update": {
      // Zero-token frames (usage limits, errors) carry no context reading and must not reset it.
      const usedTokens = safeAcpTokenCount(upd.used);
      if (usedTokens === undefined || usedTokens <= 0) {
        break;
      }
      const maxTokens = safeAcpTokenCount(upd.size);
      const currency = boundedContentMetadata(upd.cost?.currency, 32);
      events.push({
        _tag: "UsageUpdated",
        usage: {
          usedTokens,
          ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
          ...(upd.cost && Number.isFinite(upd.cost.amount) && currency
            ? { cost: { amount: upd.cost.amount, currency } }
            : {}),
        },
        rawPayload: params,
      });
      break;
    }
    case "session_info_update": {
      const title = boundedContentMetadata(upd.title, 1_024);
      const updatedAt = boundedContentMetadata(upd.updatedAt, 128);
      events.push({
        _tag: "SessionInfoUpdated",
        metadata: {
          ...(upd.title === null ? { title: null } : title ? { title } : {}),
          ...(upd.updatedAt === null ? { updatedAt: null } : updatedAt ? { updatedAt } : {}),
        },
        rawPayload: params,
      });
      break;
    }
    case "notice": {
      const title = boundedContentMetadata(upd.title, 1_024);
      const description = boundedContentMetadata(upd.description, 4_096);
      if (title.length === 0) break;
      events.push({
        _tag: "NoticeReceived",
        severity: boundedContentMetadata(upd.severity, 64) || "info",
        title,
        ...(description ? { description } : {}),
        rawPayload: params,
      });
      break;
    }
    case "_oni_unknown": {
      events.push({
        _tag: "UnknownUpdate",
        updateType: boundedContentMetadata(upd.originalSessionUpdate, 128) || "unknown",
        rawPayload: params,
      });
      break;
    }
    default:
      break;
  }

  return { ...(modeId !== undefined ? { modeId } : {}), events };
}
