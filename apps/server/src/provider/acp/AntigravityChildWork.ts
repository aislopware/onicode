// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite reads the native session database read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  parseRunCodeHeader,
  type OrchestrationV2NativeChildStep,
  type OrchestrationV2NativeChildWork,
} from "@onicode/contracts";
import type {
  AcpOutlivingSubagentFailure,
  AcpOutlivingSubagentFailureReport,
  AcpOutlivingSubagentState,
  AcpPromptBackgroundActivity,
  AcpSubagentTranscriptEntry,
} from "@onicode/provider-acp/server/adapter";
import type { AcpToolCallState } from "@onicode/provider-acp/server/runtimeModel";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { resolveOniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import {
  boundAntigravityToolText,
  comparableAntigravityToolText,
  isCutAntigravityToolText,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";

// Field numbers from the runtime's trajectory protos (exa.cortex_pb).
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_TOOL_CALLS = 7;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
const INVOKE_SUBAGENT_STEP_TYPE = 127;

// One open reads at most this much; past any bound the batch view stays as it was.
const MAX_STEP_BYTES = 1024 * 1024;
// Large inbox files (such as user messages carrying multi-megabyte base64 `stepPayload`
// attachments) are streamed in bounded chunks while skipping unused fields like `stepPayload`.
const MAX_LARGE_INBOX_MESSAGE_BYTES = 64 * 1024 * 1024;
const INBOX_STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_LARGE_INBOX_KEY_CHARS = 128;
const MAX_LARGE_INBOX_SCALAR_CHARS = 4_096;
const MAX_LARGE_INBOX_CONTENT_CHARS = 65_536;
const MAX_LARGE_INBOX_JSON_DEPTH = 64;
const MAX_DESCENDANT_DEPTH = 4;
const MAX_DESCENDANT_NODES = 128;
const MAX_INVOKE_ROWS = 200;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const MAX_MESSAGE_FILES = 8_192;
const MAX_INBOX_DIRECTORY_FILES = 16_384;
const MAX_DETACHED_CHILDREN = 1_024;
const INBOX_READ_CONCURRENCY = 32;

/** Onicode's title for a batch whose launch text it never saw. */
export const ANTIGRAVITY_SUBAGENT_BATCH_TITLE = "Antigravity subagent batch";

interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

const LaunchInput = Schema.Struct({ Role: Schema.String, Prompt: Schema.String });
const SwarmAddInput = Schema.Struct({
  action: Schema.String,
  name: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  n: Schema.optional(Schema.Number),
  tasks: Schema.optional(Schema.Array(Schema.String)),
});
// agy 1.5 launches one child per call with a flat input; earlier releases send a batch.
const decodeLaunchInput = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ Subagents: Schema.NonEmptyArray(LaunchInput) }), LaunchInput]),
);
const decodeSwarmAddInput = Schema.decodeUnknownOption(SwarmAddInput);

// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = Option.getOrUndefined(decodeSwarmAddInput(input));
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    decoded.n !== undefined && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleSuffix =
    decoded.role !== undefined && decoded.role.trim().length > 0 && decoded.role !== "worker"
      ? ` (${decoded.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const classic = Option.getOrUndefined(
    Option.map(decodeLaunchInput(input), (decoded) =>
      ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) => ({
        role: entry.Role,
        prompt: entry.Prompt,
      })),
    ),
  );
  return classic ?? swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// Keep a leading byte order mark: Onicode stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
}

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => ({
    conversationId: text(result, 1) ?? "",
    logUri: text(result, 2) ?? "",
  }));
  if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

/** Whether a protobuf `PLANNER_RESPONSE` step payload contains tool calls; `undefined` if unreadable. */
export const antigravityPlannerStepHasToolCalls = safely((payload): boolean | undefined => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return undefined;
  return messages(planner, PLANNER_TOOL_CALLS).length > 0;
});

const plannerInvokeCallIds = safely((payload): ReadonlyArray<string> => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return [];
  return messages(planner, PLANNER_TOOL_CALLS).flatMap((call) => {
    const id = text(call, 1);
    return text(call, 2) === "invoke_subagent" && id !== undefined ? [id] : [];
  });
});

const payloadOf = (row: unknown) =>
  row !== null &&
  typeof row === "object" &&
  "step_payload" in row &&
  row.step_payload instanceof Uint8Array
    ? row.step_payload
    : undefined;

interface BatchLaunch {
  readonly title: string | null;
  readonly prompt: string;
}

const plannerCallIdsAt = (database: NodeSqlite.DatabaseSync, plannerIdx: number) => {
  const planner = payloadOf(
    database
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES),
  );
  return planner === undefined ? undefined : plannerInvokeCallIds(planner);
};

/**
 * Auto-approved calls carry `<sessionId>:<plannerStep>`; the record with that planner call's id
 * is the proof. Permission prompts carry a random id, so the launch text must match one record
 * no auto-approved sibling claims, and no sibling may share the text.
 */
function findInvokeRecord(
  database: NodeSqlite.DatabaseSync,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): InvokeRecord | undefined {
  const plannerIdxOf = (nativeTaskId: string) => {
    const stepId = /^(.+):(\d+)$/.exec(nativeTaskId);
    return stepId === null ? undefined : stepId[1] === input.rootSessionId ? Number(stepId[2]) : -1;
  };
  const plannerIdx = plannerIdxOf(input.nativeTaskId);
  if (plannerIdx !== undefined) {
    if (plannerIdx < 0) return undefined;
    const callIds = plannerCallIdsAt(database, plannerIdx) ?? [];
    const [callId] = callIds;
    if (callIds.length !== 1) return undefined;
    // The record follows the planner step that issued the call.
    let rows = 0;
    let bytes = 0;
    for (const row of database
      .prepare(
        // SQLite returns only in-bound payloads, so an oversized row never reaches this process.
        "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx",
      )
      .iterate(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx)) {
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      rows += 1;
      bytes += size;
      if (rows > MAX_INVOKE_ROWS || size > MAX_STEP_BYTES || bytes > MAX_SCAN_BYTES)
        return undefined;
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      if (record !== undefined && record.toolCallId === callId) return complete(record);
    }
    return undefined;
  }
  const totals = database
    .prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(step_payload)), 0) AS bytes, coalesce(max(length(step_payload)), 0) AS largest, sum(step_format != 0) AS other FROM steps WHERE step_type = ?",
    )
    .get(INVOKE_SUBAGENT_STEP_TYPE);
  const total = (key: string) =>
    totals !== undefined && key in totals ? Number(totals[key as keyof typeof totals] ?? 0) : 0;
  const sameText = (launch: BatchLaunch) =>
    launch.title === input.launch.title &&
    comparableAntigravityToolText(launch.prompt) ===
      comparableAntigravityToolText(input.launch.prompt);
  if (
    input.siblings.some(sameText) ||
    total("rows") > MAX_INVOKE_ROWS ||
    total("bytes") > MAX_SCAN_BYTES ||
    total("largest") > MAX_STEP_BYTES ||
    total("other") > 0
  ) {
    return undefined;
  }
  const claimed = new Set<string>();
  for (const sibling of input.siblings) {
    const idx = plannerIdxOf(sibling.nativeTaskId);
    // A sibling whose launch text is missing, or cut under the same roles, or whose planner step
    // is unreadable, cannot be ruled out.
    if (idx === undefined) {
      if (
        sibling.title === ANTIGRAVITY_SUBAGENT_BATCH_TITLE ||
        (sibling.title !== null && isCutAntigravityToolText(sibling.title)) ||
        (isCutAntigravityToolText(sibling.prompt) &&
          (sibling.title === null || sibling.title === input.launch.title))
      )
        return undefined;
      continue;
    }
    if (idx < 0) continue;
    const callIds = plannerCallIdsAt(database, idx);
    if (callIds === undefined || callIds.length === 0) return undefined;
    for (const callId of callIds) claimed.add(callId);
  }
  const matches: Array<InvokeRecord> = [];
  for (const row of database
    .prepare("SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx")
    .iterate(INVOKE_SUBAGENT_STEP_TYPE)) {
    const payload = payloadOf(row);
    const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
    // An unreadable record could be an identical launch, so uniqueness is unproven.
    if (record === undefined) return undefined;
    if (record.toolCallId !== undefined && claimed.has(record.toolCallId)) continue;
    // Onicode stored the launch from the bounded tool payload, so bound the record the same way.
    const described = describeAntigravitySubagentLaunches(
      record.launches.map((launch) => ({
        role: boundAntigravityToolText(launch.role),
        prompt: boundAntigravityToolText(launch.prompt),
      })),
    );
    if (sameText(described)) {
      matches.push(record);
    }
  }
  const [match] = matches;
  return matches.length === 1 && match !== undefined ? complete(match) : undefined;
}

const complete = (record: InvokeRecord) =>
  record.launches.length === record.children.length && record.children.length <= MAX_CHILDREN
    ? record
    : undefined;

const TranscriptLine = Schema.Struct({
  step_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  source: Schema.optional(Schema.String),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
});
type TranscriptStep = typeof TranscriptLine.Type;
const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

const REASONING_TEXT_CAP = 16_000;
const ASSISTANT_TEXT_CAP = 32_000;
const TOOL_OUTPUT_CAP = 8_000;

const READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
]);
const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const EXECUTE_TOOL_NAMES = new Set(["run_command", "bash", "shell"]);
const FILE_SEARCH_TOOL_NAMES = new Set(["grep_search", "find_by_name", "glob", "ripgrep"]);
const WEB_SEARCH_TOOL_NAMES = new Set(["search_web", "web_search"]);
const WEB_FETCH_TOOL_NAMES = new Set(["read_url_content", "fetch_url"]);

const NON_TOOL_RESULT_STEP_TYPES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

function parseTranscriptTimestamp(value: string | undefined): DateTime.Utc | undefined {
  return value === undefined ? undefined : Option.getOrUndefined(DateTime.make(value));
}

function stringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function rawStringField(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

// Linear scan: transcript content is untrusted and can be hundreds of KiB, so no backtracking regex.
function deliveredSystemMessageBody(content: string): string | undefined {
  const openTag = "<SYSTEM_MESSAGE>";
  for (
    let open = content.indexOf(openTag);
    open !== -1;
    open = content.indexOf(openTag, open + 1)
  ) {
    let start = open + openTag.length;
    let sawNewline = false;
    while (start < content.length && /\s/u.test(content[start]!)) {
      if (content[start] === "\n") sawNewline = true;
      start += 1;
    }
    if (!sawNewline || !content.startsWith("[Message]", start)) continue;
    const close = content.indexOf("</SYSTEM_MESSAGE>", start);
    return content.slice(start, close === -1 ? undefined : close).trim();
  }
  return undefined;
}

/** Extracts the delivered body from an inter-agent `<SYSTEM_MESSAGE>[Message] ... content=...</SYSTEM_MESSAGE>`. */
function extractDeliveredSystemMessage(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const inner =
    deliveredSystemMessageBody(content) ??
    (content.trimStart().startsWith("[Message]") ? content.trim() : undefined);
  if (inner === undefined) return undefined;
  const contentMarker = " content=";
  const contentIndex = inner.indexOf(contentMarker);
  if (contentIndex === -1) return undefined;
  const text = inner.slice(contentIndex + contentMarker.length).trim();
  return text.length > 0 ? text : undefined;
}

/** Strips Antigravity's repeated `Created At:` / `Completed At:` header lines from `GENERIC` outputs. */
function cleanToolResultContent(content: string | undefined): string | undefined {
  if (content === undefined) return undefined;
  const lines = content.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  const cleaned = lines.slice(index).join("\n").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function transcriptStepToolStatus(
  resultStep: TranscriptStep | undefined,
  finalize: boolean,
): {
  readonly status: NonNullable<AcpToolCallState["status"]>;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  if (resultStep === undefined) {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  const normalized = resultStep.status?.trim().toUpperCase();
  if (
    normalized === "ERROR" ||
    normalized === "FAILED" ||
    normalized === "CANCELED" ||
    normalized === "CANCELLED"
  ) {
    return { status: "failed" };
  }
  if (normalized === "RUNNING" || normalized === "PENDING" || normalized === "IN_PROGRESS") {
    return finalize
      ? { status: "failed", projectedStatus: "interrupted" }
      : { status: "inProgress" };
  }
  return { status: "completed" };
}

function boundTranscriptToolOutput(outputText: string): string {
  if (outputText.length <= TOOL_OUTPUT_CAP) return outputText;
  if (parseRunCodeHeader(outputText) !== undefined) {
    const headerEnd = outputText.indexOf("\n");
    if (headerEnd > 0) {
      const header = outputText.slice(0, headerEnd);
      const marker = "\n[Earlier output truncated]\n\n";
      const available = TOOL_OUTPUT_CAP - header.length - marker.length;
      if (available > 64) {
        return `${header}${marker}${outputText.slice(graphemeCeil(outputText, outputText.length - available))}`;
      }
    }
  }
  return boundAntigravityToolText(outputText, TOOL_OUTPUT_CAP);
}

function transcriptToolCallToAcpState(input: {
  readonly toolCallId: string;
  readonly call: NonNullable<TranscriptStep["tool_calls"]>[number];
  readonly resultStep: TranscriptStep | undefined;
  readonly finalize: boolean;
}): {
  readonly toolCall: AcpToolCallState;
  readonly projectedStatus?: "interrupted" | undefined;
} {
  const decodedArgs = toolArguments(input.call.args);
  const rawInput = Predicate.isObject(decodedArgs)
    ? (decodedArgs as Record<string, unknown>)
    : undefined;
  const { status, projectedStatus } = transcriptStepToolStatus(input.resultStep, input.finalize);
  const errorText = input.resultStep?.error?.trim();
  const contentText = cleanToolResultContent(input.resultStep?.content);
  const outputText =
    status === "failed" ? errorText || contentText : (contentText ?? (errorText || undefined));
  const boundedOutput =
    outputText === undefined ? undefined : boundTranscriptToolOutput(outputText);
  const sanitizedInput = sanitizeAntigravityToolPayload(rawInput ?? decodedArgs);
  const sanitizedInputRecord = Predicate.isObject(sanitizedInput)
    ? (sanitizedInput as Record<string, unknown>)
    : undefined;
  const toolSummary = stringField(rawInput, ["toolSummary"]);
  const name = input.call.name.trim();
  const lower = name.toLowerCase();

  if (READ_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "AbsolutePath",
      "File",
      "DirectoryPath",
      "path",
      "file_path",
      "filePath",
    ]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "read",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
        },
      },
    };
  }

  if (EDIT_TOOL_NAMES.has(lower)) {
    const targetPath = stringField(rawInput, [
      "Path",
      "TargetFile",
      "AbsolutePath",
      "path",
      "file_path",
      "filePath",
    ]);
    const oldText = rawStringField(rawInput, ["Target", "TargetContent", "old_str", "oldText"]);
    const newText = rawStringField(rawInput, [
      "Replacement",
      "ReplacementContent",
      "Content",
      "CodeContent",
      "new_str",
      "newText",
    ]);
    const diffContent =
      targetPath !== undefined && newText !== undefined
        ? [
            {
              type: "diff",
              path: targetPath,
              ...(oldText === undefined
                ? {}
                : { oldText: boundAntigravityToolText(oldText, TOOL_OUTPUT_CAP) }),
              newText: boundAntigravityToolText(newText, TOOL_OUTPUT_CAP),
            },
          ]
        : undefined;
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "edit",
        status,
        ...(targetPath === undefined ? { title: toolSummary ?? name } : {}),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(targetPath === undefined ? {} : { locations: [{ path: targetPath }] }),
          ...(diffContent === undefined ? {} : { content: diffContent }),
        },
      },
    };
  }

  if (EXECUTE_TOOL_NAMES.has(lower)) {
    const command = stringField(rawInput, [
      "CommandLine",
      "command_line",
      "commandLine",
      "command",
    ]);
    const cwd = stringField(rawInput, [
      "Cwd",
      "WorkingDirectory",
      "working_dir",
      "workingDir",
      "cwd",
    ]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "execute",
        status,
        title: toolSummary ?? command ?? name,
        ...(command === undefined ? {} : { command }),
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(command === undefined ? {} : { command }),
          ...(cwd === undefined ? {} : { cwd }),
        },
      },
    };
  }

  if (FILE_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["Query", "Pattern", "query", "pattern"]);
    const searchPath = stringField(rawInput, [
      "SearchPath",
      "SearchDirectory",
      "DirectoryPath",
      "path",
      "Path",
    ]);
    const normalizedInput = {
      ...sanitizedInputRecord,
      ...(query === undefined ? {} : { query, pattern: query }),
      ...(searchPath === undefined ? {} : { path: searchPath }),
    };
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        ...(toolSummary === undefined ? {} : { title: toolSummary }),
        data: {
          rawInput: normalizedInput,
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(searchPath === undefined ? {} : { locations: [{ path: searchPath }] }),
        },
      },
    };
  }

  if (WEB_SEARCH_TOOL_NAMES.has(lower)) {
    const query = stringField(rawInput, ["query", "Query", "search_query", "q"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "search",
        status,
        title: "Web search",
        data: {
          title: "Web search",
          rawInput: {
            ...sanitizedInputRecord,
            ...(query === undefined ? {} : { query }),
          },
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
        },
      },
    };
  }

  if (WEB_FETCH_TOOL_NAMES.has(lower)) {
    const url = stringField(rawInput, ["Url", "url", "URL"]);
    return {
      projectedStatus,
      toolCall: {
        toolCallId: input.toolCallId,
        kind: "fetch",
        status,
        title: toolSummary ?? name,
        data: {
          ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
          ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
          ...(url === undefined ? {} : { locations: [{ path: url }] }),
        },
      },
    };
  }

  const proxiedServer =
    lower === "call_mcp_tool" ? stringField(rawInput, ["ServerName"]) : undefined;
  const proxiedTool = lower === "call_mcp_tool" ? stringField(rawInput, ["ToolName"]) : undefined;
  const resolvedOniTool = name.startsWith("mcp_")
    ? resolveOniMcpToolId(name)
    : proxiedServer !== undefined && proxiedTool !== undefined
      ? resolveOniMcpToolId(`${proxiedServer}.${proxiedTool}`)
      : null;
  const title =
    proxiedServer !== undefined && proxiedTool !== undefined
      ? `MCP Tool ${proxiedTool}`
      : name.startsWith("mcp_")
        ? `Run ${name}`
        : (toolSummary ?? name);
  return {
    projectedStatus,
    toolCall: {
      toolCallId: input.toolCallId,
      kind: "other",
      status,
      title,
      data: {
        title,
        ...(name.startsWith("mcp_") ? { name } : {}),
        ...(resolvedOniTool === null
          ? {}
          : { meta: { serverId: "onicode", toolName: resolvedOniTool } }),
        ...(sanitizedInput === undefined ? {} : { rawInput: sanitizedInput }),
        ...(boundedOutput === undefined ? {} : { rawOutput: boundedOutput }),
      },
    },
  };
}

/**
 * Index of the last step of the runtime's opening system messages that end with the launch prompt
 * the view already shows, or -1. A swarm worker's prompt arrives after a board-wake notice, and the
 * runtime orders its task and brief differently from the launch text, so each part must appear.
 */
function openingEnvelopeEnd(steps: ReadonlyArray<TranscriptStep>, launchPrompt: string): number {
  if (steps[0]?.step_index !== 0) return -1;
  if (launchPrompt === "") return steps[0].type === "SYSTEM_MESSAGE" ? 0 : -1;
  const parts = launchPrompt
    .split("\n\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.type === "CHECKPOINT") continue;
    if (step.type !== "SYSTEM_MESSAGE") return -1;
    const content = step.content ?? "";
    if (parts.every((part) => content.includes(part))) return index;
  }
  return -1;
}

/**
 * Projects an Antigravity child conversation's `transcript.jsonl` into standard ACP subagent
 * timeline entries (thinking, typed tool calls paired with their results, follow-up user messages,
 * assistant messages, and errors).
 */
export function transcriptToSubagentEntries(
  contents: string,
  options: {
    readonly prompt: string;
    readonly childPrefix?: string | undefined;
    readonly childLabel?: string | undefined;
    readonly finalize?: boolean | undefined;
    /** `contents` is a tail whose earlier steps were cut off. */
    readonly truncated?: boolean | undefined;
  },
): ReadonlyArray<AcpSubagentTranscriptEntry> {
  const steps = contents.split("\n").flatMap((line) => {
    const decoded = decodeTranscriptLine(line);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
  const prefix = options.childPrefix ?? "";
  const label = options.childLabel?.trim() || undefined;
  const finalize = options.finalize === true;
  const launchPrompt = options.prompt.trim();
  const entries: Array<AcpSubagentTranscriptEntry> = [];
  let headCutOff = options.truncated === true;
  const openingEnd = openingEnvelopeEnd(steps, launchPrompt);

  for (let index = openingEnd + 1; index < steps.length; index += 1) {
    const step = steps[index]!;
    const createdAt = parseTranscriptTimestamp(step.created_at);

    if (step.type === "CHECKPOINT") continue;

    // Results at the head of a tail belong to a planner step that was cut off, so a failed one
    // is that step's failed tool call and not an error of its own.
    if (headCutOff && !NON_TOOL_RESULT_STEP_TYPES.has(step.type)) continue;
    headCutOff = false;

    if (step.type === "SYSTEM_MESSAGE") {
      const delivered = extractDeliveredSystemMessage(step.content);
      if (delivered !== undefined) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(delivered, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "USER_INPUT") {
      const text = step.content?.trim();
      if (text) {
        entries.push({
          kind: "user_message",
          itemId: `${prefix}step:${step.step_index}:user`,
          text: capText(text, ASSISTANT_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "ERROR_MESSAGE") {
      const message = (step.error ?? step.content ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const thinking = step.thinking?.trim();
      if (thinking) {
        const stepStatus = step.status?.trim().toUpperCase();
        const running =
          !finalize &&
          (stepStatus === "RUNNING" || stepStatus === "PENDING" || stepStatus === "IN_PROGRESS");
        entries.push({
          kind: "reasoning",
          itemId: `${prefix}step:${step.step_index}:thinking`,
          title: label ? `${label} · Thinking` : "Thinking",
          text: capText(thinking, REASONING_TEXT_CAP),
          status: running ? "running" : "completed",
          createdAt,
        });
      }

      const content = step.content?.trim();
      if (content) {
        const capped = capText(content, ASSISTANT_TEXT_CAP);
        entries.push({
          kind: "assistant_message",
          itemId: `${prefix}step:${step.step_index}:assistant`,
          text: label ? `**${label}**\n\n${capped}` : capped,
          createdAt,
        });
      }

      const calls = step.tool_calls ?? [];
      if (calls.length > 0) {
        // Pair each tool call 1-to-1 with the following tool-result steps until the next turn boundary.
        const resultSteps: Array<TranscriptStep> = [];
        let cursor = index + 1;
        while (cursor < steps.length && resultSteps.length < calls.length) {
          const candidate = steps[cursor]!;
          if (candidate.type === "CHECKPOINT") {
            cursor += 1;
            continue;
          }
          if (NON_TOOL_RESULT_STEP_TYPES.has(candidate.type)) break;
          resultSteps.push(candidate);
          cursor += 1;
        }
        index = cursor - 1;

        for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
          const call = calls[callIndex]!;
          const resultStep = resultSteps[callIndex];
          const itemId = `${prefix}step:${step.step_index}:tool:${callIndex}`;
          const { toolCall, projectedStatus } = transcriptToolCallToAcpState({
            toolCallId: itemId,
            call,
            resultStep,
            finalize,
          });
          entries.push({
            kind: "tool",
            itemId,
            toolCall,
            ...(projectedStatus === undefined ? {} : { projectedStatus }),
            createdAt: parseTranscriptTimestamp(resultStep?.created_at) ?? createdAt,
          });
        }
      }
      continue;
    }

    // Any standalone error step outside a planner response still surfaces visibly.
    if (step.status?.trim().toUpperCase() === "ERROR") {
      const message = (step.error ?? cleanToolResultContent(step.content) ?? "").trim();
      if (message) {
        entries.push({
          kind: "error",
          itemId: `${prefix}step:${step.step_index}:error`,
          message: capText(message, STEP_TEXT_CAP),
          createdAt,
        });
      }
    }
  }

  return entries;
}

// The runtime records each tool argument value as JSON text.
const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const toolArguments = (args: unknown) =>
  Predicate.isObject(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});

const capText = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, graphemeFloor(value, limit))}…`;

/** Skips the runtime's opening envelope around the launch prompt the view already shows. */
function transcriptSteps(
  contents: string,
  prompt: string,
): ReadonlyArray<OrchestrationV2NativeChildStep> {
  const launchPrompt = prompt.trim();
  return contents.split("\n").flatMap((line) =>
    Option.match(decodeTranscriptLine(line), {
      onNone: () => [],
      onSome: (step) =>
        step.step_index === 0 &&
        step.type === "SYSTEM_MESSAGE" &&
        launchPrompt !== "" &&
        step.content?.includes(launchPrompt) === true
          ? []
          : [
              {
                index: step.step_index,
                type: step.type,
                status: step.status ?? null,
                text:
                  step.content !== undefined || step.error !== undefined
                    ? capText(step.content ?? step.error ?? "", STEP_TEXT_CAP)
                    : null,
                toolCalls: (step.tool_calls ?? []).map((call) => ({
                  name: call.name,
                  input: capText(JSON.stringify(toolArguments(call.args)), TOOL_INPUT_CAP),
                })),
              },
            ],
    }),
  );
}

/** Reads the tail of the transcript at the named child's own unlinked profile path. */
async function readChildTranscriptRaw(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  byteCap: number,
) {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        child.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (child.logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(child.logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) return { contents: "", truncated: true };
      lineStart = newline + 1;
    }
    const contents = bytes.toString("utf8", lineStart);
    return { contents, truncated: tailStart > 0 };
  } finally {
    await handle.close();
  }
}

async function readChildTranscript(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  prompt: string,
  byteCap: number,
) {
  const raw = await readChildTranscriptRaw(profileRoot, child, byteCap);
  if (raw === undefined) return undefined;
  return {
    steps: raw.contents.length === 0 ? [] : transcriptSteps(raw.contents, prompt),
    truncated: raw.truncated,
  };
}

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

async function resolveAntigravityInvokeRecord(
  profileRoot: string,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): Promise<InvokeRecord | undefined> {
  const detached = await findDetachedInvokeRecord(
    profileRoot,
    input.rootSessionId,
    input.nativeTaskId,
  );
  if (detached !== undefined) return detached;
  if (input.childSessionId != null && NATIVE_ID.test(input.childSessionId)) {
    return {
      toolCallId: input.nativeTaskId,
      launches: [{ role: input.launch.title ?? "", prompt: input.launch.prompt }],
      children: [{ conversationId: input.childSessionId }],
    };
  }
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return findInvokeRecord(database, input);
  } finally {
    database.close();
  }
}

interface SubagentTranscript {
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | undefined;
}

/** agy names the model a session ran only on its `PLANNER_RESPONSE` transcript steps. */
function latestPlannerModel(contents: string): string | undefined {
  const lines = contents.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
    const model = step?.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
    if (model) return model;
  }
  return undefined;
}

/**
 * Reads standard timeline entries (thinking, typed tool calls, messages, errors) from the native
 * Antigravity child transcript(s) launched by a subagent call. Fails closed to an empty array.
 */
export const readAntigravitySubagentTranscript = Effect.fn("readAntigravitySubagentTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly finalize?: boolean | undefined;
  }): Effect.fn.Return<SubagentTranscript> {
    if (!NATIVE_ID.test(input.rootSessionId)) return { entries: [] };
    const read = async (): Promise<SubagentTranscript> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return { entries: [] };
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (record === undefined) return { entries: [] };
      const { launches, children } = record;
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      const multiChild = children.length > 1;
      const perChild = await Promise.all(
        children.map(async (child, index) => {
          const raw = await readChildTranscriptRaw(profileRoot, child, byteCap).catch(
            () => undefined,
          );
          if (raw === undefined || raw.contents.length === 0)
            return { entries: [], model: undefined };
          const launch = launches[index];
          // Prefix even a lone child, so its item ids hold when a sibling appears later.
          const entries = transcriptToSubagentEntries(raw.contents, {
            prompt: launch?.prompt ?? input.launch.prompt,
            childPrefix: `${child.conversationId}:`,
            childLabel: multiChild ? launch?.role || child.conversationId : undefined,
            finalize: input.finalize,
            truncated: raw.truncated,
          }).map((entry) => ({ ...entry, childKey: child.conversationId }));
          return { entries, model: latestPlannerModel(raw.contents) };
        }),
      );
      // A batch's children share one subagent record, so it names a model only when they agree.
      const models = new Set(perChild.flatMap((child) => child.model ?? []));
      const model = models.size === 1 ? [...models][0] : undefined;
      if (!multiChild) return { entries: perChild.flatMap((child) => child.entries), model };
      // Undated entries inherit their child's previous timestamp so the comparator stays total.
      const entries = perChild
        .flatMap((child) => {
          let lastMs = 0;
          return child.entries.map((entry) => {
            lastMs =
              entry.createdAt === undefined ? lastMs : DateTime.toEpochMillis(entry.createdAt);
            return { entry, ms: lastMs };
          });
        })
        .map((keyed, position) => ({ ...keyed, position }))
        .sort((left, right) => left.ms - right.ms || left.position - right.position)
        .map(({ entry }) => entry);
      return { entries, model };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): SubagentTranscript => ({ entries: [] })));
  },
);

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const resolved = yield* Effect.tryPromise({
    try: async () => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const record = await resolveAntigravityInvokeRecord(profileRoot, input);
      return record === undefined ? undefined : { profileRoot, record };
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
  if (resolved === undefined) return [];
  const { profileRoot } = resolved;
  const { launches, children } = resolved.record;
  // One budget for the whole batch, so the response stays small however many children ran.
  const byteCap = Math.min(
    TRANSCRIPT_BYTE_CAP,
    Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
  );
  return yield* Effect.forEach(
    children,
    (child, index) =>
      Effect.tryPromise({
        try: async (): Promise<OrchestrationV2NativeChildWork> => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        },
        catch: (cause) => new AntigravityChildWorkReadError({ cause }),
      }),
    { concurrency: "unbounded" },
  );
});

const ChildMessageSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  sender: Schema.String,
  priority: Schema.optional(Schema.String),
  timestamp: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  sourceMetadata: Schema.optional(
    Schema.Struct({
      conversationId: Schema.optional(Schema.NullOr(Schema.String)),
      stepIndex: Schema.optional(Schema.NullOr(Schema.Number)),
      tool: Schema.optional(
        Schema.Struct({
          conversationId: Schema.optional(Schema.NullOr(Schema.String)),
          toolCall: Schema.optional(
            Schema.Struct({
              id: Schema.String,
              name: Schema.String,
              argumentsJson: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});

const decodeChildMessage = Schema.decodeUnknownOption(ChildMessageSchema);

const decodeDetachedSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      subagentDescriptor: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

/** Reads one direct file inside an already-verified managed directory without following links. */
async function readManagedChildFile(
  directoryPath: string,
  name: string,
  maxBytes = MAX_STEP_BYTES,
): Promise<string | undefined> {
  const filePath = NodePath.join(directoryPath, name);
  const info = await NodeFSP.lstat(filePath).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat().catch(() => undefined);
    if (stat === undefined || !stat.isFile() || stat.size > maxBytes) return undefined;
    return await handle.readFile("utf8").catch(() => undefined);
  } finally {
    await handle.close();
  }
}

const OVERSIZED_JSON_VALUE = Symbol("OVERSIZED_JSON_VALUE");

const isJsonWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

/**
 * Streams a top-level JSON object from an already-opened inbox message file in bounded chunks,
 * retaining only the fields read by `ChildMessageSchema` / unread-priority checks and skipping
 * oversized payloads such as `stepPayload` in O(1) memory.
 */
async function readLargeInboxMessageObject(
  handle: NodeFSP.FileHandle,
): Promise<Record<string, unknown>> {
  const chunkBuffer = Buffer.allocUnsafe(INBOX_STREAM_CHUNK_BYTES);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buf = "";
  let pos = 0;
  let eof = false;
  let totalBytesRead = 0;

  const ensure = async (): Promise<boolean> => {
    while (pos >= buf.length) {
      if (eof) return false;
      const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, null);
      if (bytesRead === 0) {
        eof = true;
        buf = decoder.decode();
        pos = 0;
        if (buf.length === 0) return false;
      } else {
        totalBytesRead += bytesRead;
        if (totalBytesRead > MAX_LARGE_INBOX_MESSAGE_BYTES) {
          throw new Error("Inbox message too large");
        }
        buf = decoder.decode(chunkBuffer.subarray(0, bytesRead), { stream: true });
        pos = 0;
      }
    }
    return true;
  };

  const peek = async (): Promise<string | undefined> => ((await ensure()) ? buf[pos] : undefined);

  const next = async (): Promise<string | undefined> => {
    if (!(await ensure())) return undefined;
    const ch = buf[pos];
    pos += 1;
    return ch;
  };

  const skipWhitespace = async (): Promise<void> => {
    while (await ensure()) {
      while (pos < buf.length && isJsonWhitespace(buf[pos]!)) {
        pos += 1;
      }
      if (pos < buf.length) return;
    }
  };

  const readString = async (
    maxRawChars: number,
    truncate: boolean,
  ): Promise<string | typeof OVERSIZED_JSON_VALUE> => {
    if ((await next()) !== '"') throw new Error("Expected JSON string");
    let raw = "";
    let capturing = true;
    let truncated = false;
    let escaped = false;
    let unicodeLeft = 0;
    let closed = false;
    while (!closed && (await ensure())) {
      if (!capturing) {
        while (pos < buf.length) {
          const ch = buf[pos++]!;
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            closed = true;
            break;
          }
        }
        continue;
      }
      const chunkStart = pos;
      let captureEnd = -1;
      while (pos < buf.length) {
        const ch = buf[pos++]!;
        if (!escaped && ch === '"') {
          captureEnd = pos - 1;
          closed = true;
          break;
        }
        if (
          capturing &&
          !escaped &&
          unicodeLeft === 0 &&
          raw.length + (pos - 1 - chunkStart) >= maxRawChars
        ) {
          captureEnd = pos - 1;
          capturing = false;
          truncated = true;
        }
        if (escaped) {
          escaped = false;
          if (ch === "u") unicodeLeft = 4;
        } else if (unicodeLeft > 0) {
          unicodeLeft -= 1;
        } else if (ch === "\\") {
          escaped = true;
        }
        if (!capturing) {
          while (pos < buf.length) {
            const skipCh = buf[pos++]!;
            if (escaped) {
              escaped = false;
            } else if (skipCh === "\\") {
              escaped = true;
            } else if (skipCh === '"') {
              closed = true;
              break;
            }
          }
          break;
        }
      }
      raw += buf.slice(chunkStart, captureEnd === -1 ? pos : captureEnd);
    }
    if (!closed) throw new Error("Unterminated JSON string");
    if (truncated && !truncate) return OVERSIZED_JSON_VALUE;
    const parsed: unknown = JSON.parse(`"${raw}"`);
    if (typeof parsed !== "string") throw new Error("Invalid JSON string");
    if (truncated && parsed.length > 0) {
      const last = parsed.charCodeAt(parsed.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        return parsed.slice(0, -1);
      }
    }
    return parsed;
  };

  const skipValue = async (): Promise<void> => {
    await skipWhitespace();
    const first = await peek();
    if (first === undefined) throw new Error("Unexpected EOF in JSON value");
    if (first === '"') {
      await next();
      let escaped = false;
      while (await ensure()) {
        while (pos < buf.length) {
          const ch = buf[pos++]!;
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            return;
          }
        }
      }
      throw new Error("Unterminated JSON string");
    }
    if (first === "{" || first === "[") {
      await next();
      let depth = 1;
      let inString = false;
      let escaped = false;
      while (depth > 0 && (await ensure())) {
        while (depth > 0 && pos < buf.length) {
          const ch = buf[pos++]!;
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inString = false;
            }
          } else if (ch === '"') {
            inString = true;
          } else if (ch === "{" || ch === "[") {
            depth += 1;
            if (depth > MAX_LARGE_INBOX_JSON_DEPTH) throw new Error("JSON nesting too deep");
          } else if (ch === "}" || ch === "]") {
            depth -= 1;
          }
        }
      }
      if (depth !== 0) throw new Error("Unterminated JSON container");
      return;
    }
    let consumed = 0;
    while (await ensure()) {
      let stopped = false;
      while (pos < buf.length) {
        const ch = buf[pos]!;
        if (isJsonWhitespace(ch) || ch === "," || ch === "}" || ch === "]") {
          stopped = true;
          break;
        }
        pos += 1;
        consumed += 1;
      }
      if (stopped) break;
    }
    if (consumed === 0) throw new Error("Invalid JSON primitive");
  };

  const readBoundedValue = async (
    maxRawChars: number,
  ): Promise<unknown | typeof OVERSIZED_JSON_VALUE> => {
    await skipWhitespace();
    const first = await peek();
    if (first === undefined) throw new Error("Unexpected EOF in JSON value");
    if (first === '"') {
      return await readString(maxRawChars, false);
    }
    if (first === "{" || first === "[") {
      await next();
      let raw = first;
      let capturing = true;
      let depth = 1;
      let inString = false;
      let escaped = false;
      while (depth > 0 && (await ensure())) {
        const chunkStart = pos;
        while (depth > 0 && pos < buf.length) {
          const ch = buf[pos++]!;
          if (capturing && raw.length + (pos - chunkStart) > maxRawChars) {
            capturing = false;
            raw = "";
          }
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inString = false;
            }
          } else if (ch === '"') {
            inString = true;
          } else if (ch === "{" || ch === "[") {
            depth += 1;
            if (depth > MAX_LARGE_INBOX_JSON_DEPTH) throw new Error("JSON nesting too deep");
          } else if (ch === "}" || ch === "]") {
            depth -= 1;
          }
        }
        if (capturing) {
          raw += buf.slice(chunkStart, pos);
        }
      }
      if (depth !== 0) throw new Error("Unterminated JSON container");
      return capturing ? JSON.parse(raw) : OVERSIZED_JSON_VALUE;
    }
    let raw = "";
    let oversized = false;
    while (await ensure()) {
      const chunkStart = pos;
      let stopped = false;
      while (pos < buf.length) {
        const ch = buf[pos]!;
        if (isJsonWhitespace(ch) || ch === "," || ch === "}" || ch === "]") {
          stopped = true;
          break;
        }
        pos += 1;
      }
      if (!oversized) {
        const slice = buf.slice(chunkStart, pos);
        if (raw.length + slice.length <= maxRawChars) {
          raw += slice;
        } else {
          oversized = true;
          raw = "";
        }
      }
      if (stopped) break;
    }
    if (oversized) return OVERSIZED_JSON_VALUE;
    if (raw.length === 0) throw new Error("Invalid JSON primitive");
    return JSON.parse(raw);
  };

  const readJsonObject = async (
    onField: (key: string | typeof OVERSIZED_JSON_VALUE) => Promise<void>,
  ): Promise<void> => {
    await skipWhitespace();
    if ((await next()) !== "{") throw new Error("Expected JSON object");
    await skipWhitespace();
    if ((await peek()) === "}") {
      await next();
      return;
    }
    while (true) {
      await skipWhitespace();
      const key = await readString(MAX_LARGE_INBOX_KEY_CHARS, false);
      await skipWhitespace();
      if ((await next()) !== ":") throw new Error("Expected ':' after JSON object key");
      await skipWhitespace();
      await onField(key);
      await skipWhitespace();
      const sep = await next();
      if (sep === "}") return;
      if (sep !== ",") throw new Error("Expected ',' or '}' in JSON object");
    }
  };

  /**
   * Parses `sourceMetadata` field-by-field so an oversized `tool.toolCall.argumentsJson` (e.g. a
   * >1 MB launch prompt) never drops `toolCall.id`, `toolCall.name`, `conversationId`, or `stepIndex`.
   */
  const readSourceMetadataValue = async (): Promise<unknown> => {
    await skipWhitespace();
    if ((await peek()) !== "{") {
      return await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
    }
    const meta: Record<string, unknown> = {};
    await readJsonObject(async (key) => {
      if (key === "conversationId" || key === "stepIndex") {
        const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
        if (value === OVERSIZED_JSON_VALUE) throw new Error("Oversized sourceMetadata header");
        meta[key] = value;
      } else if (key === "tool") {
        if ((await peek()) !== "{") {
          const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
          if (value !== OVERSIZED_JSON_VALUE) meta.tool = value;
          return;
        }
        const tool: Record<string, unknown> = {};
        await readJsonObject(async (toolKey) => {
          if (toolKey === "conversationId") {
            const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
            if (value === OVERSIZED_JSON_VALUE) throw new Error("Oversized tool conversationId");
            tool.conversationId = value;
          } else if (toolKey === "toolCall") {
            if ((await peek()) !== "{") {
              const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
              if (value !== OVERSIZED_JSON_VALUE) tool.toolCall = value;
              return;
            }
            const toolCall: Record<string, unknown> = {};
            await readJsonObject(async (callKey) => {
              if (callKey === "id" || callKey === "name") {
                const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
                if (value === OVERSIZED_JSON_VALUE) throw new Error("Oversized toolCall field");
                toolCall[callKey] = value;
              } else if (callKey === "argumentsJson") {
                const value = await readBoundedValue(MAX_STEP_BYTES);
                if (value !== OVERSIZED_JSON_VALUE) toolCall.argumentsJson = value;
              } else {
                await skipValue();
              }
            });
            tool.toolCall = toolCall;
          } else {
            await skipValue();
          }
        });
        meta.tool = tool;
      } else {
        await skipValue();
      }
    });
    return meta;
  };

  const result: Record<string, unknown> = {};
  await readJsonObject(async (key) => {
    if (key === "id" || key === "sender" || key === "priority" || key === "timestamp") {
      const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
      if (value === OVERSIZED_JSON_VALUE) throw new Error("Oversized inbox header field");
      result[key] = value;
    } else if (key === "content") {
      const first = await peek();
      if (first === '"') {
        const value = await readString(MAX_LARGE_INBOX_CONTENT_CHARS, true);
        if (value !== OVERSIZED_JSON_VALUE) result[key] = value;
      } else {
        const value = await readBoundedValue(MAX_LARGE_INBOX_SCALAR_CHARS);
        if (value !== OVERSIZED_JSON_VALUE) result[key] = value;
      }
    } else if (key === "sourceMetadata") {
      const value = await readSourceMetadataValue();
      if (value !== OVERSIZED_JSON_VALUE) result[key] = value;
    } else {
      await skipValue();
    }
  });
  await skipWhitespace();
  if ((await peek()) !== undefined) throw new Error("Trailing content after JSON object");
  return result;
}

/**
 * Reads one inbox JSON message inside an already-verified managed directory without following links.
 * Files up to `MAX_STEP_BYTES` parse directly; larger files (e.g., user prompts with multi-megabyte
 * `stepPayload` attachments) stream in bounded chunks so they never poison inbox reconciliation.
 */
async function readManagedInboxMessage(
  directoryPath: string,
  name: string,
): Promise<unknown | undefined> {
  const filePath = NodePath.join(directoryPath, name);
  const info = await NodeFSP.lstat(filePath).catch(() => undefined);
  if (
    info === undefined ||
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.size > MAX_LARGE_INBOX_MESSAGE_BYTES
  ) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat().catch(() => undefined);
    if (stat === undefined || !stat.isFile() || stat.size > MAX_LARGE_INBOX_MESSAGE_BYTES) {
      return undefined;
    }
    if (stat.size <= MAX_STEP_BYTES) {
      const raw = await handle.readFile("utf8").catch(() => undefined);
      if (raw === undefined) return undefined;
      return JSON.parse(raw);
    }
    return await readLargeInboxMessageObject(handle);
  } finally {
    await handle.close();
  }
}

type ChildMessage = Option.Option.Value<ReturnType<typeof decodeChildMessage>>;

/**
 * Streams a conversation's inbox in bounded batches. Throws past a bound or on an unreadable file,
 * so nothing is proven; skips a message whose shape it does not know.
 */
async function forEachInboxMessage(
  profileRoot: string,
  conversationId: string,
  onMessage: (message: ChildMessage) => void,
): Promise<void> {
  const directory = ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return;
  // `read.json` is the runtime's read receipts, not a message.
  const names = (await NodeFSP.readdir(inbox.path)).filter(
    (name) => name.endsWith(".json") && name !== "read.json",
  );
  if (names.length > MAX_MESSAGE_FILES) throw new Error("Too many messages");
  for (let offset = 0; offset < names.length; offset += INBOX_READ_CONCURRENCY) {
    const batch = await Promise.all(
      names.slice(offset, offset + INBOX_READ_CONCURRENCY).map(async (name) => {
        const parsed = await readManagedInboxMessage(inbox.path, name);
        if (parsed === undefined) throw new Error("Unreadable");
        return Option.getOrUndefined(decodeChildMessage(parsed));
      }),
    );
    for (const message of batch) {
      if (message !== undefined) onMessage(message);
    }
  }
}

/** A conversation's inbox. Throws past a bound or on a file it cannot read, so nothing is proven. */
async function readInbox(
  profileRoot: string,
  conversationId: string,
): Promise<ReadonlyArray<ChildMessage>> {
  const messages: Array<ChildMessage> = [];
  await forEachInboxMessage(profileRoot, conversationId, (message) => {
    messages.push(message);
  });
  return messages;
}

async function listDetachedChildIds(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const children = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"],
    "directory",
  );
  if (children === undefined) return undefined;
  const entries = await NodeFSP.readdir(children.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const childIds = entries.flatMap((name) =>
    name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
  );
  return childIds.length > MAX_DETACHED_CHILDREN ? undefined : childIds;
}

function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
  const tool = message.sourceMetadata?.tool;
  const call = tool?.toolCall;
  return message.sender === rootSessionId &&
    (tool?.conversationId ?? rootSessionId) === rootSessionId &&
    (call?.name === "invoke_subagent" || call?.name === "swarm")
    ? call
    : undefined;
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            conversation_id: Schema.optional(Schema.String),
            role: Schema.optional(Schema.String),
            killed: Schema.optional(Schema.Boolean),
            desired_state: Schema.optional(Schema.String),
            phase: Schema.optional(Schema.String),
            wake_mode: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
  readonly stopped: boolean;
  readonly failed: boolean;
  readonly working: boolean;
}

const BACKGROUND_TASK_STARTED = /^Tool is running as a background task with task id: (\S+)$/mu;
const BACKGROUND_TASK_FINISHED = /^Task id "([^"]+)" finished with result:/u;
const BACKGROUND_TASK_CANCELLED =
  /^(?:Created At: .*\nCompleted At: .*\n)*Task "([^"]+)" cancelled\.\s*$/u;
const RUNNING_STEP_STATUSES = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]);
const isRunningStep = (step: TranscriptStep) =>
  RUNNING_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
const recordedSince = (step: TranscriptStep, agentStartedAt: number) => {
  const createdAt = parseTranscriptTimestamp(step.created_at);
  return createdAt !== undefined && DateTime.toEpochMillis(createdAt) >= agentStartedAt;
};

/**
 * The task a system finish notice is from. The notice's header is its first `[Message] ` line,
 * and the task sends it itself, so the sender is the task id. The result text after it can quote
 * anything.
 */
function finishedBackgroundTask(content: string) {
  const start = content.startsWith("[Message] ") ? 0 : content.indexOf("\n[Message] ") + 1;
  if (start === 0 && !content.startsWith("[Message] ")) return undefined;
  const end = content.indexOf("\n", start);
  const header = content.slice(start, end === -1 ? undefined : end);
  const contentAt = header.indexOf(" content=");
  if (contentAt === -1) return undefined;
  const sender = header
    .slice(0, contentAt)
    .split(" ")
    .find((field) => field.startsWith("sender="))
    ?.slice("sender=".length);
  const taskId = BACKGROUND_TASK_FINISHED.exec(header.slice(contentAt + " content=".length))?.[1];
  return taskId !== undefined && taskId === sender ? taskId : undefined;
}

/**
 * agy returns a backgrounded command to the model as a `RUNNING` step that names a task id,
 * and never rewrites that step. The end arrives later as a system finish notice or as the result
 * of a `manage_task` cancel call. A task announced before `agentStartedAt` belonged to an earlier
 * agent process and died with it.
 */
function hasLiveBackgroundTask(steps: ReadonlyArray<TranscriptStep>, agentStartedAt: number) {
  const live = new Set<string>();
  let calls: ReadonlyArray<string | undefined> = [];
  let resultIndex = 0;
  for (const step of steps) {
    if (step.type === "CHECKPOINT") continue;
    // Results pair 1-to-1 with the planner's calls in order, as in the transcript projection.
    if (NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
      calls =
        step.type === "PLANNER_RESPONSE" ? (step.tool_calls ?? []).map((call) => call.name) : [];
      resultIndex = 0;
      const finished =
        step.type === "SYSTEM_MESSAGE" && step.content !== undefined
          ? finishedBackgroundTask(step.content)
          : undefined;
      if (finished !== undefined) live.delete(finished);
      continue;
    }
    const call = calls[resultIndex];
    resultIndex += 1;
    const content = step.content;
    if (content === undefined) continue;
    if (call === "manage_task") {
      const cancelled = BACKGROUND_TASK_CANCELLED.exec(content)?.[1];
      if (cancelled !== undefined) live.delete(cancelled);
      continue;
    }
    if (!isRunningStep(step) || !recordedSince(step, agentStartedAt)) continue;
    const taskId = BACKGROUND_TASK_STARTED.exec(content)?.[1];
    if (taskId !== undefined) live.add(taskId);
  }
  return live.size > 0;
}

async function readDiskSwarmMembersByConversationId(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, DiskSwarmMember>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmRoster(raw));
  const members = decoded?.members;
  if (members === undefined) return new Map();
  const byConversation = new Map<string, DiskSwarmMember>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id;
    if (convId === undefined || convId === rootSessionId || !NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const failed = member.desired_state === "FAILED" || member.phase === "FAILED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    const working =
      !killed &&
      !stopped &&
      !failed &&
      member.wake_mode === "working" &&
      (member.desired_state === undefined || member.desired_state === "RUNNING") &&
      (member.phase === undefined || member.phase === "RUNNING");
    byConversation.set(convId, { name, role, killed, parked, stopped, failed, working });
  }
  return byConversation;
}

async function readDetachedSubagent(profileRoot: string, rootSessionId: string, childId: string) {
  const file = await antigravityManagedPath(
    profileRoot,
    [
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
      `${childId}.json`,
    ],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
  const contents = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  const record = Option.getOrUndefined(decodeDetachedSubagent(contents));
  return record !== undefined &&
    (record.conversationId === undefined || record.conversationId === childId)
    ? record
    : undefined;
}

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, rootSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  for (const childId of childIds) {
    const messages = await readInbox(profileRoot, childId).catch(() => undefined);
    // An unreadable or oversized sibling inbox could also claim this id, so uniqueness is unproven.
    if (messages === undefined) return undefined;
    const launchMessage = messages.find(
      (message) => detachedLaunchCall(message, rootSessionId)?.id === nativeTaskId,
    );
    if (launchMessage === undefined) continue;
    const subagent = await readDetachedSubagent(profileRoot, rootSessionId, childId);
    if (subagent === undefined) return undefined;
    const call = launchMessage.sourceMetadata?.tool?.toolCall;
    const isSwarm = call?.name === "swarm";
    const argumentsJson = call?.argumentsJson;
    const parsedArgs =
      argumentsJson === undefined
        ? undefined
        : Option.getOrUndefined(decodeArgument(argumentsJson));
    const argLaunches = antigravitySubagentLaunches(parsedArgs);
    const descriptorLabel = swarmRoleLabel(subagent.subagentDescriptor?.role);
    const matchedLaunch =
      isSwarm && descriptorLabel !== undefined
        ? (argLaunches?.find((entry) => entry.role.startsWith(descriptorLabel)) ?? {
            role: descriptorLabel,
            prompt: launchMessage.content ?? argLaunches?.[0]?.prompt ?? "",
          })
        : argLaunches?.[0];
    matches.push({
      isSwarm,
      toolCallId: nativeTaskId,
      launches: [
        matchedLaunch ?? {
          role: descriptorLabel ?? subagent.subagentDescriptor?.role ?? "",
          prompt: launchMessage.content ?? "",
        },
      ],
      children: [{ conversationId: childId }],
    });
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1 && matches.every((entry) => entry.isSwarm)) {
    const ordered = [...matches].sort((left, right) =>
      (left.launches[0]?.role ?? "").localeCompare(right.launches[0]?.role ?? "", undefined, {
        numeric: true,
      }),
    );
    return {
      toolCallId: nativeTaskId,
      launches: ordered.flatMap((entry) => entry.launches),
      children: ordered.flatMap((entry) => entry.children),
    };
  }
  return undefined;
}

const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";

/**
 * agy wakes a conversation for a high-priority message only. A low one waits for the next wake;
 * every message agy delivers names its priority, and a transcript step naming none is its reminder.
 */
const wakesConversation = (priority: string | undefined) => priority === HIGH_PRIORITY_MESSAGE;

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxPriorityMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.optional(Schema.String),
    priority: Schema.optional(Schema.String),
    timestamp: Schema.optional(Schema.String),
  }),
);

/** Whether a high-priority message waits unread; `undefined` when the inbox cannot be read in full. */
async function readUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
  /** Whether a message counts as unread in an inbox with no read.json at all. */
  unreceiptedIsUnread: boolean,
  collectTimestamps?: Array<number>,
): Promise<boolean | undefined> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0) return false;
  if (messageNames.length > MAX_INBOX_DIRECTORY_FILES) return undefined;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const rawReceipts = await readManagedChildFile(inbox.path, "read.json");
    if (rawReceipts === undefined) return undefined;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return undefined;
    readReceipts = decodedReceipts.value;
  } else if (!unreceiptedIsUnread) {
    return false;
  }
  const unreadNames = messageNames.filter((name) => readReceipts[name.slice(0, -5)] !== true);
  if (unreadNames.length === 0) return false;
  if (unreadNames.length > MAX_MESSAGE_FILES) return undefined;
  let unreadable = false;
  for (const name of unreadNames) {
    const parsed = await readManagedInboxMessage(inbox.path, name).catch(() => undefined);
    const decoded = parsed === undefined ? Option.none() : decodeInboxPriorityMessage(parsed);
    if (Option.isNone(decoded)) {
      unreadable = true;
      continue;
    }
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (!wakesConversation(decoded.value.priority)) continue;
    if (collectTimestamps !== undefined) {
      const parsedTimestamp =
        decoded.value.timestamp === undefined ? Number.NaN : Date.parse(decoded.value.timestamp);
      if (Number.isFinite(parsedTimestamp)) {
        collectTimestamps.push(parsedTimestamp);
      }
      continue;
    }
    return true;
  }
  return unreadable ? undefined : false;
}

async function hasUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
  unreceiptedIsUnread: boolean,
): Promise<boolean> {
  return (await readUnreadWakingInboxMessage(profileRoot, sessionId, unreceiptedIsUnread)) === true;
}

function isWithinRecencyWindow(
  timestampMs: number,
  minTimestampMs: number,
  nowMillis: number,
  maxAgeMillis: number,
): boolean {
  return (
    Number.isFinite(timestampMs) &&
    timestampMs >= minTimestampMs &&
    timestampMs <= nowMillis &&
    nowMillis - timestampMs < maxAgeMillis
  );
}

async function readTrailingTranscriptSteps(
  profileRoot: string,
  sessionId: string,
  limit = 8,
): Promise<ReadonlyArray<TranscriptStep>> {
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (transcript === undefined) return [];
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return [];
    for (const byteCap of [PENDING_REPLY_TAIL_BYTES, TRANSCRIPT_BYTE_CAP]) {
      const tailStart = Math.max(0, stat.size - byteCap);
      // One extra byte tells whether the retained tail starts on a line boundary.
      const readStart = Math.max(0, tailStart - 1);
      const buffer = Buffer.alloc(stat.size - readStart);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
      let end = bytesRead;
      while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
        end -= 1;
      }
      if (end === 0) {
        if (tailStart === 0) return [];
        continue;
      }
      const trimmed = buffer.subarray(0, end);
      let lineStart = 0;
      if (tailStart > 0) {
        const firstNewline = trimmed.indexOf(0x0a);
        if (firstNewline === -1) continue;
        lineStart = firstNewline + 1;
      }
      const chunk = trimmed.toString("utf8", lineStart);
      const lines = chunk.split("\n");
      const decoded: Array<TranscriptStep> = [];
      let hitCorruptGap = false;
      for (let index = lines.length - 1; index >= 0 && decoded.length < limit; index -= 1) {
        const line = lines[index]?.trim();
        if (!line) continue;
        const step = Option.getOrUndefined(decodeTranscriptLine(line));
        if (step !== undefined) {
          decoded.push(step);
        } else if (decoded.length === 0) {
          // The trailing line itself failed to decode; fail closed rather than looking past it.
          return [];
        } else {
          // Stop scanning at a corrupt gap so we never pair a step with an unrelated earlier one.
          hitCorruptGap = true;
          break;
        }
      }
      if (
        !hitCorruptGap &&
        decoded.length < limit &&
        tailStart > 0 &&
        byteCap < TRANSCRIPT_BYTE_CAP
      ) {
        continue;
      }
      return decoded.reverse();
    }
    return [];
  } finally {
    await handle.close();
  }
}

async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
): Promise<typeof TranscriptLine.Type | undefined> {
  return (await readTrailingTranscriptSteps(profileRoot, sessionId, 1)).at(-1);
}

const CANCELED_STEP_STATUSES = new Set(["CANCELED", "CANCELLED"]);
const FAILED_OR_CANCELED_STEP_STATUSES = new Set(["ERROR", "FAILED", "CANCELED", "CANCELLED"]);

function isCanceledStep(step: TranscriptStep): boolean {
  return CANCELED_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
}

function isFailedOrCanceledStep(step: TranscriptStep): boolean {
  return FAILED_OR_CANCELED_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");
}

function isCompactUserInput(content: string | undefined): boolean {
  if (content === undefined) return false;
  let body = content.trim();
  const openTag = "<USER_REQUEST>";
  const openIdx = body.indexOf(openTag);
  if (openIdx !== -1) {
    const closeIdx = body.indexOf("</USER_REQUEST>", openIdx + openTag.length);
    body = body.slice(openIdx + openTag.length, closeIdx === -1 ? undefined : closeIdx).trim();
  }
  return /^\/compact(?:\s|$)/i.test(body);
}

function transcriptTailHasPendingReply(
  steps: ReadonlyArray<TranscriptStep>,
  betweenSteps: boolean,
): boolean {
  const lastStep = steps.at(-1);
  if (lastStep === undefined) return false;
  if (lastStep.type === "SYSTEM_MESSAGE") {
    // One step can deliver a batch of messages, each with its own priority.
    return [...(lastStep.content ?? "").matchAll(/\bpriority=(\w+)/g)].some(([, priority]) =>
      wakesConversation(priority),
    );
  }
  if (!betweenSteps) return false;
  if (lastStep.type === "PLANNER_RESPONSE") {
    if (isFailedOrCanceledStep(lastStep)) return false;
    return isRunningStep(lastStep) || (lastStep.tool_calls?.length ?? 0) > 0;
  }
  if (lastStep.type === "CHECKPOINT") {
    if (isFailedOrCanceledStep(lastStep)) return false;
    for (let index = steps.length - 2; index >= 0; index -= 1) {
      const previous = steps[index]!;
      if (previous.type === "CHECKPOINT") continue;
      if (previous.type === "USER_INPUT") {
        return !isCanceledStep(previous) && !isCompactUserInput(previous.content);
      }
      return transcriptTailHasPendingReply(steps.slice(0, index + 1), true);
    }
    // Predecessor exceeded the 256 KiB tail window (typically a large tool result that triggered compaction).
    return true;
  }
  if (NON_TOOL_RESULT_STEP_TYPES.has(lastStep.type)) return false;
  return !isCanceledStep(lastStep);
}

/**
 * agy keeps a stopped child ALIVE and resumes it only on a waking message, whatever its last step.
 * So a child is stopped when its newest step predates the stop notice and nothing woke it since.
 * `created_at` has whole seconds: a step in the notice's second, or an unreadable record, stays at work.
 */
async function stoppedByNotice(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  stoppedAt: number | undefined,
): Promise<boolean> {
  if (stoppedAt === undefined) return false;
  const stoppedSecond = Math.floor(stoppedAt / 1000) * 1000;
  // A low-priority notice (e.g. its killed task's report) arrives after the stop without waking it.
  const wokenSince = childInbox.some(
    (message) =>
      message.priority !== LOW_PRIORITY_MESSAGE &&
      messageTime(message, Number.POSITIVE_INFINITY) >= stoppedSecond,
  );
  if (wokenSince) return false;
  const lastStep = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  const stepAt = parseTranscriptTimestamp(lastStep?.created_at);
  if (lastStep === undefined || stepAt === undefined) return false;
  if (DateTime.toEpochMillis(stepAt) >= stoppedSecond) return false;
  const unreadWake = await readUnreadWakingInboxMessage(profileRoot, childId, true).catch(
    () => undefined,
  );
  if (unreadWake !== false) return false;
  // A wake dequeued between the two reads leaves no unread message but appends a step.
  const stepAfterInbox = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  return (
    stepAfterInbox?.step_index === lastStep.step_index &&
    stepAfterInbox.type === lastStep.type &&
    stepAfterInbox.status === lastStep.status
  );
}

/**
 * The model named on the latest `PLANNER_RESPONSE` since the last user prompt in the session's
 * `transcript.jsonl` tail. agy reports the model it ran only there, not over ACP.
 */
export const readAntigravityExecutedModel = Effect.fn("readAntigravityExecutedModel")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return undefined;
    const read = async (): Promise<string | undefined> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const transcript = await antigravityManagedPath(
        profileRoot,
        [
          "antigravity-acp",
          "brain",
          input.sessionId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ],
        "file",
      );
      if (transcript === undefined) return undefined;
      const handle = await NodeFSP.open(
        transcript.path,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) return undefined;
        const start = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
        const buffer = Buffer.alloc(stat.size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          const step = Option.getOrUndefined(decodeTranscriptLine(lines[index]!));
          if (step === undefined) continue;
          if (step.type === "USER_INPUT") return undefined;
          const model = step.type === "PLANNER_RESPONSE" ? step.model?.trim() : undefined;
          if (model) return model;
        }
        return undefined;
      } finally {
        await handle.close();
      }
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

/**
 * True when `agy` has a high-priority wake queued or dequeued without a reply yet; when
 * `betweenSteps` is true, also counts a trailing `CHECKPOINT`, non-cancelled tool result, or
 * running/tool-calling `PLANNER_RESPONSE`. Missing/corrupt records fail closed; I/O errors surface.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
    readonly betweenSteps?: boolean | undefined;
  }) {
    if (!NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      if (await hasUnreadWakingInboxMessage(profileRoot, input.sessionId, true)) return true;
      const steps = await readTrailingTranscriptSteps(
        profileRoot,
        input.sessionId,
        input.betweenSteps === true ? 8 : 1,
      );
      return transcriptTailHasPendingReply(steps, input.betweenSteps === true);
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    });
  },
);

/**
 * Identifies a trailing compaction `CHECKPOINT` step in `transcript.jsonl` so the ACP adapter can
 * recognize compaction `usage_update` frames (whose pre-compaction token counts do not drop) and
 * deduplicate them by step index. Fails closed on missing, linked, failed, or cancelled steps.
 */
export const readAntigravityPendingCompaction = Effect.fn("readAntigravityPendingCompaction")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return undefined;
    const read = async (): Promise<
      { readonly compactionId: string; readonly continuesReply: boolean } | undefined
    > => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return undefined;
      const steps = await readTrailingTranscriptSteps(profileRoot, input.sessionId);
      const lastStep = steps.at(-1);
      if (
        lastStep?.type !== "CHECKPOINT" ||
        isFailedOrCanceledStep(lastStep) ||
        isRunningStep(lastStep)
      ) {
        return undefined;
      }
      return {
        compactionId: `checkpoint:${lastStep.step_index}`,
        continuesReply: transcriptTailHasPendingReply(steps, true),
      };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

/**
 * Bounded idle-release hold for silent post-wake work (such as a wake that triggered >2m internal
 * compaction before emitting any ACP output). Only holds when the pending wake or transcript tail
 * is both recent (< `maxAgeMillis`) and recorded since the live runtime started, so abandoned or
 * pre-restart sessions never pin idle release.
 */
export const readAntigravityIdleHold = Effect.fn("readAntigravityIdleHold")(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly runtimeStartedAt: number;
  readonly maxAgeMillis: number;
}) {
  if (
    !NATIVE_ID.test(input.sessionId) ||
    !Number.isFinite(input.runtimeStartedAt) ||
    !Number.isFinite(input.maxAgeMillis) ||
    input.maxAgeMillis <= 0
  )
    return false;
  const minInboxTimestampMs = input.runtimeStartedAt;
  const minStepTimestampMs = Math.floor(input.runtimeStartedAt / 1000) * 1000;
  const read = async (): Promise<{
    readonly inboxTimestamps: ReadonlyArray<number>;
    readonly stepTimestampMs: number | undefined;
  }> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) {
      return { inboxTimestamps: [], stepTimestampMs: undefined };
    }
    const inboxTimestamps: Array<number> = [];
    await readUnreadWakingInboxMessage(profileRoot, input.sessionId, true, inboxTimestamps);
    const steps = await readTrailingTranscriptSteps(profileRoot, input.sessionId);
    let stepTimestampMs: number | undefined;
    if (transcriptTailHasPendingReply(steps, true)) {
      const stepAt = parseTranscriptTimestamp(steps.at(-1)?.created_at);
      if (stepAt !== undefined) {
        stepTimestampMs = DateTime.toEpochMillis(stepAt);
      }
    }
    return { inboxTimestamps, stepTimestampMs };
  };
  const snapshot = yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (snapshot === undefined) return false;
  const nowMillis = yield* Clock.currentTimeMillis;
  if (
    snapshot.inboxTimestamps.some((timestampMs) =>
      isWithinRecencyWindow(timestampMs, minInboxTimestampMs, nowMillis, input.maxAgeMillis),
    )
  ) {
    return true;
  }
  return (
    snapshot.stepTimestampMs !== undefined &&
    isWithinRecencyWindow(
      snapshot.stepTimestampMs,
      minStepTimestampMs,
      nowMillis,
      input.maxAgeMillis,
    )
  );
});

type ChildReportKind = "message" | "idle" | "silent_idle" | "canceled" | "error";

interface MessageInstant {
  readonly ms: number;
  /** Sub-millisecond nanoseconds (0..999_999) for ordering agy's microsecond/nanosecond timestamps. */
  readonly subMsNanos: number;
}

interface ChildReport extends MessageInstant {
  readonly childId: string;
  readonly kind: ChildReportKind;
  readonly error?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly noticeId?: string | undefined;
  readonly stepIndex?: number | undefined;
}

const SUBAGENT_ERROR_PREFIX = "The subagent ";
const SUBAGENT_EXPLICIT_CANCEL_RE =
  /^Subagent "([A-Za-z0-9-]{1,64})" has been explicitly canceled by the user\b/;
const TIMESTAMP_FRACTION_RE = /:\d{2}\.(\d+)/;

/**
 * Classifies what a parent-inbox message reports about a child: its own message, or one of agy's
 * `sender: "system"` terminal child notices (idle with/without reply, explicit cancel, or error).
 * Every system template is anchored at the start of `content` so quoted child prose inside an idle
 * notice cannot spoof another child's terminal report or error.
 */
function classifyParentInboxChildReport(message: ChildMessage):
  | {
      readonly childId: string;
      readonly kind: ChildReportKind;
      readonly error?: string | undefined;
    }
  | undefined {
  if (message.sender !== "system") {
    return { childId: message.sender, kind: "message" };
  }
  const content = message.content ?? "";
  const metaChildId = message.sourceMetadata?.conversationId;
  const validMetaChildId =
    typeof metaChildId === "string" && NATIVE_ID.test(metaChildId) ? metaChildId : undefined;

  if (validMetaChildId !== undefined) {
    if (content.startsWith(`Subagent ${validMetaChildId} has gone idle`)) {
      return { childId: validMetaChildId, kind: "idle" };
    }
    if (content.startsWith(`Subagent ${validMetaChildId} went idle without reporting`)) {
      return { childId: validMetaChildId, kind: "silent_idle" };
    }
    if (content.startsWith(SUBAGENT_ERROR_PREFIX)) {
      const marker = ` with id "${validMetaChildId}" encountered an error and has either stopped or failed to start execution:`;
      const markerIndex = content.indexOf(marker);
      if (
        markerIndex >= SUBAGENT_ERROR_PREFIX.length - 1 &&
        !content.slice(SUBAGENT_ERROR_PREFIX.length - 1, markerIndex).includes("\n")
      ) {
        const detail = content.slice(markerIndex + marker.length).trim();
        return {
          childId: validMetaChildId,
          kind: "error",
          error: detail.length > 0 ? detail : "Subagent encountered an error and stopped.",
        };
      }
    }
  }

  const cancelMatch = SUBAGENT_EXPLICIT_CANCEL_RE.exec(content);
  if (cancelMatch !== null) {
    const childId = cancelMatch[1]!;
    if (metaChildId == null || metaChildId === childId) {
      return { childId, kind: "canceled" };
    }
  }

  return undefined;
}

/** An untimed message takes `untimed`, so an untimed report stands and wakes nothing. */
function messageTime(message: ChildMessage, untimed: number): number {
  const time = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
  return Number.isNaN(time) ? untimed : time;
}

function messageInstant(message: ChildMessage, untimed: number): MessageInstant {
  const ms = messageTime(message, untimed);
  if (!Number.isFinite(ms) || message.timestamp === undefined) {
    return { ms, subMsNanos: 0 };
  }
  const digits = TIMESTAMP_FRACTION_RE.exec(message.timestamp)?.[1];
  if (digits === undefined || digits.length <= 3) {
    return { ms, subMsNanos: 0 };
  }
  const padded = digits.padEnd(9, "0");
  return { ms, subMsNanos: Number.parseInt(padded.slice(3, 9), 10) };
}

function compareInstant(left: MessageInstant, right: MessageInstant): number {
  return left.ms !== right.ms ? left.ms - right.ms : left.subMsNanos - right.subMsNanos;
}

const REPORT_KIND_TIE_PRIORITY: Readonly<Record<ChildReportKind, number>> = {
  silent_idle: 0,
  idle: 1,
  message: 2,
  canceled: 3,
  error: 4,
};

function isNewerChildReport(candidate: ChildReport, current: ChildReport): boolean {
  const cmp = compareInstant(candidate, current);
  if (cmp !== 0) return cmp > 0;
  const kindDiff =
    REPORT_KIND_TIE_PRIORITY[candidate.kind] - REPORT_KIND_TIE_PRIORITY[current.kind];
  if (kindDiff !== 0) return kindDiff > 0;
  const stepDiff = (candidate.stepIndex ?? -1) - (current.stepIndex ?? -1);
  if (stepDiff !== 0) return stepDiff > 0;
  if ((candidate.error ?? "") !== (current.error ?? "")) {
    return (candidate.error ?? "") > (current.error ?? "");
  }
  if ((candidate.noticeId ?? "") !== (current.noticeId ?? "")) {
    return (candidate.noticeId ?? "") > (current.noticeId ?? "");
  }
  return (candidate.timestamp ?? "") > (current.timestamp ?? "");
}

// agy writes one of these to the parent when a server restart, user Stop, or timeout ends every
// subagent and background task (leaving their records ALIVE). It also writes a separate
// `[Notice] All your background tasks have been stopped due to ...` notice when subagents are
// being resumed automatically, so only the subagents-included prefix counts as stopping children.
const SUBAGENTS_STOPPED_NOTICE_PREFIX =
  "[Notice] All your subagents and background tasks have been stopped due to ";

// A child's idle report quotes its last response, so only a notice that names no child counts.
const isStopNotice = (message: ChildMessage) =>
  message.sender === "system" &&
  message.sourceMetadata?.conversationId == null &&
  (message.content ?? "").startsWith(SUBAGENTS_STOPPED_NOTICE_PREFIX);

/**
 * Latest report per child in the parent's inbox (an undated report counts as the latest), latest
 * system halt (`error`/`canceled`) per child so undated board posts never shadow swarm errors,
 * and when agy last told the parent that it stopped all of its subagents.
 */
async function readParentInbox(profileRoot: string, rootSessionId: string) {
  const reported = new Map<string, ChildReport>();
  const undatedReported = new Map<string, ChildReport>();
  const systemHalts = new Map<string, ChildReport>();
  const latestDatedMessage = new Map<string, MessageInstant>();
  let stoppedAt: number | undefined;
  await forEachInboxMessage(profileRoot, rootSessionId, (message) => {
    const classified = classifyParentInboxChildReport(message);
    if (classified !== undefined) {
      const instant = messageInstant(message, Number.POSITIVE_INFINITY);
      const noticeId = message.id?.trim();
      const next: ChildReport = {
        ...classified,
        ...instant,
        ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
        ...(noticeId !== undefined && noticeId.length > 0 ? { noticeId } : {}),
        ...(typeof message.sourceMetadata?.stepIndex === "number"
          ? { stepIndex: message.sourceMetadata.stepIndex }
          : {}),
      };
      // Dated reports form a total order; undated reports only stand when no dated report exists,
      // so an undated reply can never shadow a dated error or block a newer dated wake.
      const target = Number.isFinite(instant.ms) ? reported : undatedReported;
      const existing = target.get(classified.childId);
      if (existing === undefined || isNewerChildReport(next, existing)) {
        target.set(classified.childId, next);
      }
      if (next.kind === "error" || next.kind === "canceled") {
        const existingHalt = systemHalts.get(classified.childId);
        if (existingHalt === undefined || isNewerChildReport(next, existingHalt)) {
          systemHalts.set(classified.childId, next);
        }
      } else if (next.kind === "message" && Number.isFinite(instant.ms)) {
        const existingDated = latestDatedMessage.get(classified.childId);
        if (existingDated === undefined || compareInstant(instant, existingDated) > 0) {
          latestDatedMessage.set(classified.childId, instant);
        }
      }
    }
    const noticeAt = isStopNotice(message) ? messageTime(message, Number.NaN) : Number.NaN;
    if (!Number.isNaN(noticeAt)) stoppedAt = Math.max(stoppedAt ?? noticeAt, noticeAt);
  });
  for (const [childId, undated] of undatedReported) {
    if (!reported.has(childId)) {
      reported.set(childId, undated);
    }
  }
  // A strictly newer dated message from a worker proves it resumed past an earlier system halt,
  // while undated board posts never shadow dated halts.
  for (const [childId, halt] of systemHalts) {
    const dated = latestDatedMessage.get(childId);
    if (dated !== undefined && compareInstant(dated, halt) > 0) {
      systemHalts.delete(childId);
    }
  }
  return { reported, systemHalts, stoppedAt };
}

type ParentInbox = Awaited<ReturnType<typeof readParentInbox>>;

function parentInboxReader(profileRoot: string, rootSessionId: string) {
  let inbox: Promise<ParentInbox | null> | undefined;
  // Fail closed for classic children without discarding confirmed roster matches.
  return () => (inbox ??= readParentInbox(profileRoot, rootSessionId).catch(() => null));
}

function childReportToFailure(report: ChildReport): AcpOutlivingSubagentFailure {
  const occurredAt = parseTranscriptTimestamp(report.timestamp);
  const keySuffix =
    report.noticeId ??
    (report.stepIndex !== undefined ? `step:${report.stepIndex}` : undefined) ??
    report.timestamp ??
    "notice";
  return {
    message: capText(report.error ?? "Subagent encountered an error and stopped.", STEP_TEXT_CAP),
    childKey: report.childId,
    ...(occurredAt === undefined ? {} : { occurredAt }),
    itemId: `${report.childId}:error:${keySuffix}`,
  };
}

/**
 * A reported child is at work again once a waking message (or an unprioritized parent `send_message`)
 * arrives after its latest report, or — for clean reports — an earlier waking message is still
 * unread in its inbox. Error and cancel notices halt execution, so an unread trigger from before
 * the failure does not keep the stopped child at work; only a newer waking message revives it.
 */
async function childAtWorkSinceReport(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  reportedAt: ReadonlyMap<string, ChildReport>,
  rootSessionId: string,
): Promise<boolean> {
  const lastReport = reportedAt.get(childId);
  if (lastReport === undefined) return true;
  let lastWake: MessageInstant = { ms: Number.NEGATIVE_INFINITY, subMsNanos: 0 };
  for (const message of childInbox) {
    if (
      message.sender === childId ||
      !(
        wakesConversation(message.priority) ||
        (message.priority === undefined && message.sender === rootSessionId)
      )
    ) {
      continue;
    }
    const instant = messageInstant(message, Number.NEGATIVE_INFINITY);
    if (compareInstant(instant, lastWake) > 0) {
      lastWake = instant;
    }
  }
  if (compareInstant(lastWake, lastReport) > 0) return true;
  if (lastReport.kind === "error" || lastReport.kind === "canceled") return false;
  // A follow-up sent during the child's turn predates that turn's report yet stays queued.
  // Only read.json shows one queued: without it, a handled follow-up would never settle.
  return await hasUnreadWakingInboxMessage(profileRoot, childId, false);
}

/**
 * A reported child may only have sent an interim update while subagents it launched (recorded under
 * its own `subagents/`) still work; agy kills that whole tree when the root runtime recycles.
 * Propagates ancestor `stoppedAt` notices down the tree and bounds total visited nodes per walk.
 */
async function hasDescendantAtWork(
  profileRoot: string,
  parentId: string,
  options: {
    readonly inheritedStoppedAt?: number | undefined;
    readonly depth?: number;
    readonly state?: { readonly visited: Set<string>; remaining: number };
    readonly rootSessionId?: string;
  } = {},
): Promise<boolean> {
  const depth = options.depth ?? 0;
  if (depth >= MAX_DESCENDANT_DEPTH) return false;
  const state = options.state ?? {
    visited: new Set(
      options.rootSessionId === undefined ? [parentId] : [options.rootSessionId, parentId],
    ),
    remaining: MAX_DESCENDANT_NODES,
  };
  if (state.remaining <= 0) return false;
  const childIds = await listDetachedChildIds(profileRoot, parentId);
  if (childIds === undefined || childIds.length === 0) return false;
  let parent: ParentInbox | undefined;
  for (const childId of childIds) {
    if (state.remaining <= 0) return false;
    if (state.visited.has(childId)) continue;
    state.visited.add(childId);
    state.remaining -= 1;
    const record = await readDetachedSubagent(profileRoot, parentId, childId);
    if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
    parent ??= await readParentInbox(profileRoot, parentId).catch(() => undefined);
    if (parent === undefined) return false;
    const childInbox = await readInbox(profileRoot, childId).catch(() => undefined);
    if (childInbox === undefined) continue;
    const effectiveStoppedAt =
      options.inheritedStoppedAt === undefined
        ? parent.stoppedAt
        : parent.stoppedAt === undefined
          ? options.inheritedStoppedAt
          : Math.max(options.inheritedStoppedAt, parent.stoppedAt);
    if (await stoppedByNotice(profileRoot, childId, childInbox, effectiveStoppedAt)) {
      continue;
    }
    const report = parent.reported.get(childId);
    const working =
      (await childAtWorkSinceReport(profileRoot, childId, childInbox, parent.reported, parentId)) ||
      (report?.kind !== "error" &&
        report?.kind !== "canceled" &&
        (await hasDescendantAtWork(profileRoot, childId, {
          inheritedStoppedAt: effectiveStoppedAt,
          depth: depth + 1,
          state,
        })));
    if (working) return true;
  }
  return false;
}

const EMPTY_OUTLIVING_WORK_STATE: AcpOutlivingSubagentState = {
  atWork: [],
  parked: [],
  ended: [],
  failed: new Map(),
};

/**
 * Outliving agy 1.5 children still at work (`atWork`), live swarm workers on `swarm_wait` (`parked`),
 * explicitly killed/stopped tasks (`ended`), plus stopped ones whose latest report is an error
 * notice (or whose swarm roster marks `FAILED`). Fails closed to empty state when records prove nothing.
 */
export const readAntigravityChildrenWorkState = Effect.fn("readAntigravityChildrenWorkState")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
  }): Effect.fn.Return<AcpOutlivingSubagentState> {
    if (!NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) {
      return EMPTY_OUTLIVING_WORK_STATE;
    }
    const read = async (): Promise<AcpOutlivingSubagentState> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return EMPTY_OUTLIVING_WORK_STATE;
      const detachedChildIds =
        input.parkedChildrenOnly === true
          ? undefined
          : await listDetachedChildIds(profileRoot, input.rootSessionId);
      const swarmMembers = await readDiskSwarmMembersByConversationId(
        profileRoot,
        input.rootSessionId,
      );
      if (detachedChildIds === undefined && swarmMembers.size === 0) {
        return EMPTY_OUTLIVING_WORK_STATE;
      }
      const toolCallIdSet = new Set(input.toolCallIds);
      const taskIdsByChildSessionId = new Map<string, Array<string>>();
      const workerIds = new Map<string, Array<string>>();
      const dead = new Set<string>();
      for (const taskId of input.toolCallIds) {
        const ids =
          input.childSessionIds?.get(taskId) ??
          (taskId.startsWith("swarm:") ? [taskId.slice(6)] : []);
        for (const id of ids) {
          if (!NATIVE_ID.test(id)) continue;
          const tasks = taskIdsByChildSessionId.get(id) ?? [];
          tasks.push(taskId);
          taskIdsByChildSessionId.set(id, tasks);
        }
        if (input.parkedChildrenOnly || input.parkedTaskIds?.includes(taskId)) {
          workerIds.set(taskId, [...ids]);
        }
      }
      const directTaskIds = (childId: string) => [...(taskIdsByChildSessionId.get(childId) ?? [])];
      const rememberWorker = (taskId: string, childId: string) => {
        const ids = workerIds.get(taskId) ?? [];
        if (!ids.includes(childId)) ids.push(childId);
        workerIds.set(taskId, ids);
      };
      const launchTaskIds = (messages: ReadonlyArray<ChildMessage>) =>
        messages.flatMap((message) => {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          return launch !== undefined && toolCallIdSet.has(launch.id) ? [launch.id] : [];
        });
      const directIds = new Set(
        [...taskIdsByChildSessionId.values()]
          .flat()
          .concat(input.toolCallIds.filter((taskId) => taskId.startsWith("swarm:"))),
      );
      // A dead worker's inbox only matters for a task no worker is directly known for.
      let launchLookups = input.toolCallIds.some((taskId) => !directIds.has(taskId))
        ? MAX_DETACHED_CHILDREN
        : 0;
      const ended = new Set<string>();
      const markEnded = async (childId: string) => {
        dead.add(childId);
        const direct = directTaskIds(childId);
        if (!input.parkedChildrenOnly && direct.length === 0 && launchLookups > 0) {
          launchLookups -= 1;
          direct.push(...launchTaskIds(await readInbox(profileRoot, childId).catch(() => [])));
        }
        for (const taskId of direct) ended.add(taskId);
      };
      const parkedTaskIds = new Set(input.parkedTaskIds);
      const childIds = new Set<string>();
      let swarmCount = 0;
      for (const [convId, member] of swarmMembers) {
        // A wake poll uses the bindings learned at discovery. Never scan unrelated inboxes.
        if (input.parkedChildrenOnly && !taskIdsByChildSessionId.has(convId)) continue;
        if (member.killed || (member.stopped && !member.failed)) {
          await markEnded(convId);
          continue;
        }
        if (member.parked || member.failed) continue;
        if (!member.working) continue;
        if (swarmCount >= MAX_DETACHED_CHILDREN) break;
        swarmCount += 1;
        childIds.add(convId);
      }
      for (const convId of detachedChildIds ?? []) {
        childIds.add(convId);
      }
      // Include tracked non-killed swarm members (including parked/failed, even if also marked
      // STOPPED) without letting historical rows crowd live working members past MAX_DETACHED_CHILDREN.
      const hasOpaqueLaunchIds = [...toolCallIdSet].some((id) => !id.startsWith("swarm:"));
      let extraSwarmCount = 0;
      for (const [convId, member] of swarmMembers) {
        if (input.parkedChildrenOnly && !taskIdsByChildSessionId.has(convId)) continue;
        if (member.killed || (member.stopped && !member.failed)) continue;
        if (!member.failed && !member.parked && !member.working) continue;
        if (toolCallIdSet.has(`swarm:${convId}`) || taskIdsByChildSessionId.has(convId)) {
          childIds.add(convId);
        } else if (
          !input.parkedChildrenOnly &&
          hasOpaqueLaunchIds &&
          (member.failed || member.parked) &&
          !childIds.has(convId) &&
          extraSwarmCount < MAX_DETACHED_CHILDREN
        ) {
          // Multi-worker / sharded `swarm add` calls report one launch toolCallId rather than
          // `swarm:<convId>`; include bounded failed/parked members so collectTaskIds can match
          // them via their inbox detachedLaunchCall.
          extraSwarmCount += 1;
          childIds.add(convId);
        }
      }
      const getParent = parentInboxReader(profileRoot, input.rootSessionId);
      const collectTaskIds = async (
        childId: string,
        swarmMember: DiskSwarmMember | undefined,
        existingMessages: ReadonlyArray<ChildMessage> | undefined,
      ): Promise<ReadonlyArray<string>> => {
        const matched = new Set<string>();
        for (const taskId of directTaskIds(childId)) {
          matched.add(taskId);
        }
        if (swarmMember !== undefined && matched.size > 0) return [...matched];
        if (input.parkedChildrenOnly) return [...matched];
        let messages = existingMessages;
        if (messages === undefined) {
          try {
            messages = await readInbox(profileRoot, childId);
          } catch {
            return [...matched];
          }
        }
        for (const message of messages) {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          if (launch === undefined || !toolCallIdSet.has(launch.id)) continue;
          if (
            swarmMember === undefined &&
            (launch.name === "swarm" || parkedTaskIds.has(launch.id))
          ) {
            continue;
          }
          matched.add(launch.id);
        }
        return [...matched];
      };
      const atWork = new Set<string>();
      const parked = new Set<string>();
      const failedByTask = new Map<string, Array<AcpOutlivingSubagentFailure>>();
      const cleanSiblingKeysByTask = new Map<string, Array<string>>();
      const settledNonErrorTasks = new Set<string>();
      const recordFailure = (
        taskIds: ReadonlyArray<string>,
        failure: AcpOutlivingSubagentFailure,
      ) => {
        for (const taskId of taskIds) {
          const list = failedByTask.get(taskId);
          if (list === undefined) failedByTask.set(taskId, [failure]);
          else list.push(failure);
        }
      };
      const recordSettled = async (
        childId: string,
        swarmMember: DiskSwarmMember | undefined,
        messages: ReadonlyArray<ChildMessage> | undefined,
        expectReply: boolean,
      ) => {
        for (const taskId of await collectTaskIds(childId, swarmMember, messages)) {
          settledNonErrorTasks.add(taskId);
          if (!expectReply) continue;
          const list = cleanSiblingKeysByTask.get(taskId);
          if (list === undefined) cleanSiblingKeysByTask.set(taskId, [childId]);
          else list.push(childId);
        }
      };
      for (const childId of [...childIds].sort()) {
        const swarmMember = swarmMembers.get(childId);
        if (swarmMember?.killed === true) {
          await markEnded(childId);
          continue;
        }
        if (
          swarmMember !== undefined &&
          !swarmMember.parked &&
          !swarmMember.working &&
          !swarmMember.failed &&
          !swarmMember.stopped
        ) {
          continue;
        }
        // `manage_subagents` kill only marks the record; a killed child never reports.
        const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
        if (subagent?.state === "SUBAGENT_STATE_KILLED") {
          await markEnded(childId);
          continue;
        }
        if (swarmMember?.failed === true) {
          const parentInbox = await getParent();
          const halt = parentInbox?.systemHalts.get(childId);
          // While the roster itself marks FAILED, keep the latest error notice's detail & stable itemId
          // instead of falling back to a generic failure if a routine board message arrived later.
          const failure: AcpOutlivingSubagentFailure =
            halt?.kind === "error"
              ? childReportToFailure(halt)
              : { message: "Swarm worker failed.", childKey: childId };
          const taskIds = await collectTaskIds(childId, swarmMember, undefined);
          for (const taskId of taskIds) rememberWorker(taskId, childId);
          recordFailure(taskIds, failure);
          await markEnded(childId);
          continue;
        }
        if (swarmMember?.stopped === true) {
          await recordSettled(childId, swarmMember, undefined, false);
          await markEnded(childId);
          continue;
        }
        const direct = directTaskIds(childId);
        // A parked worker the roster does not list (unreadable or malformed) proves nothing.
        if (swarmMember === undefined && direct.some((taskId) => parkedTaskIds.has(taskId))) {
          continue;
        }
        let childMessages: ReadonlyArray<ChildMessage> | undefined;
        // Swarm workers report board notices into the coordinator inbox while still active;
        // live roster state in members.json takes precedence over board messages, while an
        // unrevived system halt notice (`error`/`canceled`) or stop notice still settles them.
        if (swarmMember !== undefined) {
          const parentInbox = await getParent();
          const halt = parentInbox?.systemHalts.get(childId);
          if (parentInbox !== null && halt !== undefined) {
            childMessages = await readInbox(profileRoot, childId).catch(() => undefined);
            if (
              childMessages !== undefined &&
              !(await childAtWorkSinceReport(
                profileRoot,
                childId,
                childMessages,
                parentInbox.systemHalts,
                input.rootSessionId,
              ))
            ) {
              const taskIds = await collectTaskIds(childId, swarmMember, childMessages);
              for (const taskId of taskIds) rememberWorker(taskId, childId);
              if (halt.kind === "error") {
                recordFailure(taskIds, childReportToFailure(halt));
              } else {
                await recordSettled(childId, swarmMember, childMessages, false);
              }
              await markEnded(childId);
              continue;
            }
          }
          if (swarmMember.working && parentInbox !== null && parentInbox.stoppedAt !== undefined) {
            childMessages ??= await readInbox(profileRoot, childId).catch(() => undefined);
            if (
              childMessages !== undefined &&
              (await stoppedByNotice(profileRoot, childId, childMessages, parentInbox.stoppedAt))
            ) {
              await recordSettled(childId, swarmMember, childMessages, false);
              await markEnded(childId);
              continue;
            }
          }
          if (swarmMember.parked) {
            const taskIds = await collectTaskIds(childId, swarmMember, childMessages);
            for (const taskId of taskIds) {
              rememberWorker(taskId, childId);
              parked.add(taskId);
              settledNonErrorTasks.add(taskId);
              const list = cleanSiblingKeysByTask.get(taskId);
              if (list === undefined) cleanSiblingKeysByTask.set(taskId, [childId]);
              else list.push(childId);
            }
            continue;
          }
        } else {
          const parentInbox = await getParent();
          if (parentInbox === null) continue;
          const { reported, stoppedAt } = parentInbox;
          try {
            childMessages = await readInbox(profileRoot, childId);
          } catch {
            continue;
          }
          const report = reported.get(childId);
          const working =
            (await childAtWorkSinceReport(
              profileRoot,
              childId,
              childMessages,
              reported,
              input.rootSessionId,
            )) ||
            (report?.kind !== "error" &&
              report?.kind !== "canceled" &&
              (await hasDescendantAtWork(profileRoot, childId, {
                inheritedStoppedAt: stoppedAt,
                rootSessionId: input.rootSessionId,
              }).catch(() => false)));
          if (!working) {
            if (report?.kind === "error") {
              recordFailure(
                await collectTaskIds(childId, undefined, childMessages),
                childReportToFailure(report),
              );
            } else {
              await recordSettled(
                childId,
                undefined,
                childMessages,
                report?.kind === "idle" || report?.kind === "message",
              );
            }
            continue;
          }
          if (
            stoppedAt !== undefined &&
            (await stoppedByNotice(profileRoot, childId, childMessages, stoppedAt))
          ) {
            await recordSettled(childId, undefined, childMessages, false);
            continue;
          }
        }
        for (const taskId of await collectTaskIds(childId, swarmMember, childMessages)) {
          if (swarmMember !== undefined) rememberWorker(taskId, childId);
          atWork.add(taskId);
        }
      }
      const failed = new Map<string, AcpOutlivingSubagentFailureReport>();
      const failedPendingCleanCheck = [...failedByTask.keys()].filter(
        (taskId) => !atWork.has(taskId),
      );
      const failedTaskSet = new Set(failedPendingCleanCheck);
      const settledClean = new Set<string>();
      for (const taskId of settledNonErrorTasks) {
        if (!failedTaskSet.has(taskId) && !atWork.has(taskId)) {
          settledClean.add(taskId);
        }
      }
      for (const taskId of failedPendingCleanCheck) {
        failed.set(taskId, {
          failures: failedByTask.get(taskId)!,
          cleanSiblingChildKeys: cleanSiblingKeysByTask.get(taskId) ?? [],
        });
      }
      // One launch can add several workers; the task is at work while any of them is.
      return {
        atWork: [...atWork],
        parked: [...parked].filter((taskId) => !atWork.has(taskId)),
        ended: [...ended].filter(
          (taskId) =>
            !atWork.has(taskId) &&
            !parked.has(taskId) &&
            (workerIds.get(taskId)?.every((id) => dead.has(id)) ?? true),
        ),
        ...(workerIds.size > 0 ? { workerIds } : {}),
        failed,
        ...(settledClean.size > 0 ? { settledClean } : {}),
      };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => EMPTY_OUTLIVING_WORK_STATE));
  },
);

/** Launching tool call ids for Antigravity children still at work, parked, or explicitly ended. */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
  }) {
    const state = yield* readAntigravityChildrenWorkState(input);
    return {
      atWork: state.atWork,
      parked: state.parked ?? [],
      ended: state.ended ?? [],
      ...(state.workerIds === undefined ? {} : { workerIds: state.workerIds }),
    };
  },
);

/**
 * `invoke_subagent` children and swarm workers of the session still alive, keyed by their launching
 * tool call id. Children outlive Onicode's process and the run that launched them; agy resumes them
 * after a restart and wakes them on `send_message` or a board post, so a later run adopts them from
 * these records. `parked` marks a launch whose workers all wait on `swarm_wait`.
 */
export const readAntigravityDetachedChildrenAtWork = Effect.fn(
  "readAntigravityDetachedChildrenAtWork",
)(function* (input: { readonly profileDirectory: string; readonly rootSessionId: string }) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  const read = async () => {
    const children: Array<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
      parked: boolean;
    }> = [];
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return children;
    const childIds = await listDetachedChildIds(profileRoot, input.rootSessionId);
    if (childIds === undefined || childIds.length === 0) return children;
    const swarmMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    const launchIds = new Map<string, (typeof children)[number]>();
    const getParent = parentInboxReader(profileRoot, input.rootSessionId);
    for (const childId of childIds) {
      const record = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
      if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
      const swarmMember = swarmMembers.get(childId);
      if (swarmMember?.killed || swarmMember?.stopped || swarmMember?.failed) continue;
      if (swarmMember !== undefined && !swarmMember.parked && !swarmMember.working) continue;
      const childInbox = await readInbox(profileRoot, childId).catch(() => undefined);
      if (childInbox === undefined) continue;
      // Board posts are not completion notices. The roster decides for swarm workers unless halted.
      if (swarmMember !== undefined) {
        const parent = await getParent();
        const halt = parent?.systemHalts.get(childId);
        if (
          parent !== null &&
          halt !== undefined &&
          !(await childAtWorkSinceReport(
            profileRoot,
            childId,
            childInbox,
            parent.systemHalts,
            input.rootSessionId,
          ))
        ) {
          continue;
        }
        if (
          swarmMember.working &&
          parent !== null &&
          parent.stoppedAt !== undefined &&
          (await stoppedByNotice(profileRoot, childId, childInbox, parent.stoppedAt))
        ) {
          continue;
        }
      } else {
        const parent = await getParent();
        if (parent === null) continue;
        const report = parent.reported.get(childId);
        const working =
          (await childAtWorkSinceReport(
            profileRoot,
            childId,
            childInbox,
            parent.reported,
            input.rootSessionId,
          )) ||
          (report?.kind !== "error" &&
            report?.kind !== "canceled" &&
            (await hasDescendantAtWork(profileRoot, childId, {
              inheritedStoppedAt: parent.stoppedAt,
              rootSessionId: input.rootSessionId,
            }).catch(() => false)));
        if (!working) {
          continue;
        }
        if (await stoppedByNotice(profileRoot, childId, childInbox, parent.stoppedAt)) continue;
      }
      const launchName = swarmMember === undefined ? "invoke_subagent" : "swarm";
      const launchMessage = childInbox.find(
        (message) => detachedLaunchCall(message, input.rootSessionId)?.name === launchName,
      );
      const call = launchMessage?.sourceMetadata?.tool?.toolCall;
      if (launchMessage === undefined || call === undefined) continue;
      const parked = swarmMember?.parked === true;
      // One `swarm add` can launch several workers that share a task; it is parked only if all are.
      const sibling = launchIds.get(call.id);
      if (sibling !== undefined) {
        sibling.parked &&= parked;
        continue;
      }
      const args =
        call.argumentsJson === undefined
          ? undefined
          : Option.getOrUndefined(decodeArgument(call.argumentsJson));
      const launches = antigravitySubagentLaunches(args) ?? [
        {
          role: record.subagentDescriptor?.role ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
          prompt: launchMessage.content ?? "",
        },
      ];
      const child = {
        nativeTaskId: call.id,
        childSessionId: childId,
        ...describeAntigravitySubagentLaunches(launches),
        parked,
      };
      launchIds.set(call.id, child);
      children.push(child);
    }
    return children;
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => []));
});

interface WorkerTranscriptProgress {
  readonly bytes: number;
  readonly lastStepIndex: number;
  readonly hasOpenToolCall: boolean;
  /** A command the worker started is still running, also while the worker is parked. */
  readonly hasRunningCommand: boolean;
  /** A running command with no timestamp, which counts as progress but holds nothing. */
  readonly hasUntimedRunningCommand: boolean;
}

async function readWorkerTranscriptProgress(
  profileRoot: string,
  conversationId: string,
  agentStartedAt: number,
): Promise<WorkerTranscriptProgress | undefined> {
  const empty = {
    lastStepIndex: -1,
    hasOpenToolCall: false,
    hasRunningCommand: false,
    hasUntimedRunningCommand: false,
  };
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  // A missing or unverifiable transcript gives a constant token, which never extends the deadline.
  if (transcript === undefined) return { bytes: 0, ...empty };
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size === 0) return { bytes: 0, ...empty };
    const tailStart = Math.max(0, stat.size - TRANSCRIPT_BYTE_CAP);
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) {
        return { bytes: stat.size, ...empty };
      }
      lineStart = newline + 1;
    }
    const steps = bytes
      .toString("utf8", lineStart)
      .split("\n")
      .flatMap((line) => {
        const decoded = decodeTranscriptLine(line);
        return Option.isSome(decoded) ? [decoded.value] : [];
      });
    const lastStepIndex = steps.at(-1)?.step_index ?? -1;
    const resultSteps: Array<TranscriptStep> = [];
    let planner: TranscriptStep | undefined;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]!;
      if (step.type === "CHECKPOINT") continue;
      if (!NON_TOOL_RESULT_STEP_TYPES.has(step.type)) {
        resultSteps.unshift(step);
        continue;
      }
      if (step.type === "PLANNER_RESPONSE") planner = step;
      break;
    }
    // Results pair 1-to-1 with the planner's calls in order. `swarm_wait` waits on peers and
    // holds nothing. Without its planner in the tail a result's call is unknown. A call planned
    // before the current agent process started died with it; an untimed one only counts as progress.
    const calls = planner?.tool_calls ?? [];
    const current = planner !== undefined && recordedSince(planner, agentStartedAt);
    const hasOpenToolCall =
      current &&
      calls.some((call, callIndex) => {
        if (call.name === "swarm_wait") return false;
        const result = resultSteps[callIndex];
        return result === undefined || isRunningStep(result);
      });
    const runsCommand = calls.some((call, callIndex) => {
      const result = resultSteps[callIndex];
      return call.name === "run_command" && result !== undefined && isRunningStep(result);
    });
    return {
      bytes: stat.size,
      lastStepIndex,
      hasOpenToolCall,
      hasRunningCommand: (current && runsCommand) || hasLiveBackgroundTask(steps, agentStartedAt),
      hasUntimedRunningCommand: runsCommand && planner?.created_at === undefined,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Native swarm work the watchdog cannot see over ACP. A worker the roster marks working counts by
 * its transcript progress and open tool call; any live worker counts while a command it started
 * runs. A parked roster entry alone reports nothing. Fails closed to `undefined`.
 */
export const readAntigravityPromptBackgroundActivity = Effect.fn(
  "readAntigravityPromptBackgroundActivity",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  /** Clock millis when the current agent process started. */
  readonly agentStartedAt: number;
}): Effect.fn.Return<AcpPromptBackgroundActivity | undefined> {
  if (!NATIVE_ID.test(input.rootSessionId)) return undefined;
  const read = async (): Promise<AcpPromptBackgroundActivity | undefined> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    if (profileRoot === undefined) return undefined;
    const swarmMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    const liveMembers = [...swarmMembers.entries()].filter(
      ([, member]) => !member.killed && !member.stopped,
    );
    const scopedMembers =
      liveMembers.length > MAX_DETACHED_CHILDREN
        ? liveMembers.filter(([, member]) => member.working)
        : liveMembers;
    const memberIds = scopedMembers.map(([conversationId]) => conversationId).sort();
    if (memberIds.length === 0 || memberIds.length > MAX_DETACHED_CHILDREN) return undefined;
    const parentInbox = await readParentInbox(profileRoot, input.rootSessionId).catch(() => null);
    const haltedByInbox = new Set<string>();
    const transcripts: Array<[string, WorkerTranscriptProgress]> = [];
    for (const conversationId of memberIds) {
      const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, conversationId);
      if (subagent?.state === "SUBAGENT_STATE_KILLED") continue;
      let workerInbox: ReadonlyArray<ChildMessage> | undefined;
      if (parentInbox !== null && parentInbox.systemHalts.has(conversationId)) {
        workerInbox = await readInbox(profileRoot, conversationId).catch(() => undefined);
        if (
          workerInbox !== undefined &&
          !(await childAtWorkSinceReport(
            profileRoot,
            conversationId,
            workerInbox,
            parentInbox.systemHalts,
            input.rootSessionId,
          ))
        ) {
          haltedByInbox.add(conversationId);
        }
      }
      if (parentInbox !== null && parentInbox.stoppedAt !== undefined) {
        workerInbox ??= await readInbox(profileRoot, conversationId).catch(() => undefined);
        // A global stop notice stops both subagents and background tasks, so drop the worker completely.
        if (
          workerInbox !== undefined &&
          (await stoppedByNotice(profileRoot, conversationId, workerInbox, parentInbox.stoppedAt))
        ) {
          continue;
        }
      }
      // Still read halted workers' transcripts so a live background command continues to hold the deadline.
      const transcript = await readWorkerTranscriptProgress(
        profileRoot,
        conversationId,
        input.agentStartedAt,
      ).catch(() => undefined);
      if (transcript !== undefined) transcripts.push([conversationId, transcript]);
    }
    // A worker woken during the reads counts; one parked or halted in both samples stays inert
    // unless a command it started is still running.
    const latestMembers = await readDiskSwarmMembersByConversationId(
      profileRoot,
      input.rootSessionId,
    );
    let holdsDeadline = false;
    let atWork = false;
    const progressTokens: Array<string> = [];
    for (const [conversationId, transcript] of transcripts) {
      let haltedByNotice = haltedByInbox.has(conversationId);
      // A wake can arrive between the initial inbox read and the final roster sample; recheck the
      // worker inbox when latestMembers shows working so a real wake is not masked by a stale halt.
      if (
        haltedByNotice &&
        parentInbox !== null &&
        latestMembers.get(conversationId)?.working === true
      ) {
        const latestWorkerInbox = await readInbox(profileRoot, conversationId).catch(
          () => undefined,
        );
        if (
          latestWorkerInbox !== undefined &&
          (await childAtWorkSinceReport(
            profileRoot,
            conversationId,
            latestWorkerInbox,
            parentInbox.systemHalts,
            input.rootSessionId,
          ))
        ) {
          haltedByNotice = false;
        }
      }
      const rosterFailed =
        (swarmMembers.get(conversationId)?.failed === true &&
          latestMembers.get(conversationId)?.working !== true) ||
        latestMembers.get(conversationId)?.failed === true;
      const halted = haltedByNotice || rosterFailed;
      const working =
        !halted &&
        (swarmMembers.get(conversationId)?.working === true ||
          latestMembers.get(conversationId)?.working === true);
      const tracked = working || (!halted && transcript.hasUntimedRunningCommand);
      if (!tracked && !transcript.hasRunningCommand) continue;
      atWork = true;
      holdsDeadline ||= transcript.hasRunningCommand || (working && transcript.hasOpenToolCall);
      if (tracked) {
        progressTokens.push(`${conversationId}:${transcript.bytes}:${transcript.lastStepIndex}`);
      }
    }
    if (!atWork) return undefined;
    return { holdsDeadline, progressTokens };
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));
});
