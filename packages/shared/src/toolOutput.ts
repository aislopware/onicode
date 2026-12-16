import {
  isProviderSendTurnSupportedImageMimeType,
  parseRunCodeHeader,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  RUN_CODE_META_KEY,
  RUN_CODE_NOTE_LINE,
  RUN_CODE_TOOL_NAME,
  runCodeEnvelopeFromText,
  type RunCodeImage,
} from "@onicode/contracts";
import * as Predicate from "effect/Predicate";

import {
  HTML_RENDER_TOOL_NAME,
  readHtmlRenderReference,
  type HtmlRenderReference,
} from "./htmlRender.ts";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "./mcpApp.ts";
import { resolveOniMcpToolId } from "./oniMcpToolPresentation.ts";

export const SEND_TO_USER_TOOL_NAME = "send_to_user";
// 4,000 UTF-16 units stay inside MAX_PARSED_BYTES even as 3-byte characters.
export const SEND_TO_USER_MAX_LENGTH = 4_000;

const MAX_PARSED_BYTES = 16_384;
// A run_code result carries up to 32 KB of text; an older one escaped it in a JSON envelope.
const RUN_CODE_PARSED_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 8_192;
const MAX_ID_LENGTH = 256;
const MAX_THREADS = 100;
const MAX_PULL_REQUEST_ITEMS = 100;
const MAX_CONTENT_BLOCKS = 32;
const MAX_ENVELOPE_DEPTH = 4;
const MAX_ENVELOPE_NODES = 128;
const encoder = new TextEncoder();
const NON_ASCII = /[\u0080-\uffff]/;
const JSON_ENVELOPE_START = /^[\t\n\r ]*[{["]/;
// Antigravity's terminal tool prefixes an `acp-mcp-call` result's stdout with timestamps and exit status.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";
const TERMINAL_HEADER_MAX_LENGTH = 1_024;

interface ResultReadBudget {
  remainingBytes: number;
  remainingNodes: number;
  exceeded: boolean;
}

interface ResultEnvelope {
  data?: Record<PropertyKey, unknown>;
  failed: boolean;
}

interface CompactToolOutput {
  isError?: true;
  threadId?: string;
  messageId?: string;
  taskId?: string;
  scheduledTaskId?: string;
  status?: "rolled_back" | "declined" | "unchanged";
  /** A plugin tool's plugin, a confirmed skill install's slugs, an applied skill update. */
  plugin?: { id: string };
  installed?: string[];
  applied?: true;
  htmlRender?: HtmlRenderReference;
  /** All HTML renders produced by a `run_code` script, in call order. */
  htmlRenders?: HtmlRenderReference[];
  /** Delegated task ids spawned by a `run_code` script (`oni.tasks.delegate`). */
  delegatedTaskIds?: string[];
  /** True when a `run_code` script only performed `oni.tasks.delegate` calls. */
  onlyDelegation?: true;
  [MCP_APP_OUTPUT_KEY]?: McpAppReference;
  thread?: { threadId: string; title?: string; link?: string };
  threads?: Array<{ threadId?: string; status?: "rolled_back" }>;
  linkedCount?: number;
  unlinkedCount?: number;
  created?: boolean;
  state?: "open" | "closed" | "merged";
  prOutcomeOp?: "oni.pullRequests.create" | "oni.pullRequests.update" | "oni.pullRequests.merge";
  guides?: Array<{ outcome: "started" | "running" | "failed" }>;
  checks?: Array<{ rerun: boolean }>;
  sentMessage?: string;
  memory?: MemorySaved[];
}

/** A memory note a save or update wrote, which its transcript row can undo. */
export interface MemorySaved {
  readonly scope: string;
  readonly name: string;
  readonly revisionId?: string;
  /** The note as the save left it; Undo refuses once it changed. */
  readonly updatedAt?: string;
}

const MEMORY_SAVE_TOOLS = new Set(["oni_memory_save", "oni_memory_update"]);

// The marker follows a short timestamp and exit-status header; a longer remainder fails the
// string budget by length before it is encoded.
function terminalResult(output: unknown): string | undefined {
  if (typeof output !== "string") return undefined;
  const marker = output.slice(0, TERMINAL_HEADER_MAX_LENGTH).indexOf(TERMINAL_OUTPUT_MARKER);
  return marker === -1 ? undefined : output.slice(marker + TERMINAL_OUTPUT_MARKER.length);
}

function readResult(value: unknown, budget: ResultReadBudget, depth = 0): ResultEnvelope {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) {
    budget.exceeded = true;
    return { failed: false };
  }
  if (typeof value === "string") {
    if (value.length > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    const bytes = NON_ASCII.test(value) ? encoder.encode(value).byteLength : value.length;
    if (bytes > budget.remainingBytes) {
      budget.exceeded = true;
      return { failed: false };
    }
    budget.remainingBytes -= bytes;
    if (!JSON_ENVELOPE_START.test(value)) return { failed: false };
    try {
      return readResult(JSON.parse(value), budget, depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTENT_BLOCKS) {
      budget.exceeded = true;
      return { failed: false };
    }
    let data: ResultEnvelope["data"];
    let failed = false;
    for (const block of value) {
      const text = Predicate.isObject(block) ? block.text : undefined;
      const result = readResult(
        Predicate.isObject(text) ? (text.text ?? text) : text,
        budget,
        depth + 1,
      );
      data ??= result.data;
      failed ||= result.failed;
      if (budget.exceeded) break;
    }
    return { ...(data === undefined ? {} : { data }), failed };
  }
  if (!Predicate.isObject(value)) return { failed: false };
  const failed =
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    value.error != null;
  const content = value.structuredContent ?? value.content ?? terminalResult(value.output);
  if (content !== undefined) {
    const nested = readResult(content, budget, depth + 1);
    return { ...nested, failed: failed || nested.failed };
  }
  return { data: value, failed };
}

// `[ok · 1.25 s]`: the first line of a script's result text in the first Bun builds, which still
// wrapped it in a JSON envelope; the header since then also names the exec.
const RUN_CODE_STATUS_LINE = /^\[([^\]\n]{1,64}) · \d+(?:\.\d+)? s\](?:\n|$)/;

const RUN_CODE_OK_HEADER_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "detached",
  "running",
  "queued",
]);

export type RunCodeItemStatus = "completed" | "failed" | "interrupted";

function runCodeHeaderStatus(text: string): string | undefined {
  const header = parseRunCodeHeader(text);
  if (header !== undefined) return header.status;
  return RUN_CODE_STATUS_LINE.exec(text)?.[1];
}

function statusFromRunCodeHeader(headerStatus: string): RunCodeItemStatus {
  if (RUN_CODE_OK_HEADER_STATUSES.has(headerStatus)) return "completed";
  if (headerStatus === "stopped") return "interrupted";
  return "failed";
}

function statusFromRunCodeEnvelope(
  envelope: Record<PropertyKey, unknown>,
  text?: string,
): RunCodeItemStatus {
  if (envelope.ok === true) return "completed";
  const error = Predicate.isObject(envelope.error) ? envelope.error : undefined;
  if (error?.reason === "stopped") return "interrupted";
  const headerText = typeof envelope.text === "string" ? envelope.text : text;
  if (headerText !== undefined && runCodeHeaderStatus(headerText) === "stopped") {
    return "interrupted";
  }
  return "failed";
}

/**
 * The JSON a script returned, out of its result text. That text is a header, the script's
 * output, its value pretty-printed, then only note lines such as `Images: …`. Pretty-printed,
 * an object or array opens alone on an unindented line and closes on one, or is `{}` or `[]`.
 * Older results held only the value's JSON.
 */
function runCodeValueText(text: string): string {
  if (parseRunCodeHeader(text) === undefined && !RUN_CODE_STATUS_LINE.test(text)) return text;
  const lineEnd = text.indexOf("\n");
  const lines = lineEnd === -1 ? [] : text.slice(lineEnd + 1).split("\n");
  let last = lines.length - 1;
  while (last >= 0 && RUN_CODE_NOTE_LINE.test(lines[last]!)) last--;
  const close = lines[last];
  if (close === "{}" || close === "[]") return close;
  const open = close === "}" ? "{" : close === "]" ? "[" : undefined;
  const start = open === undefined ? -1 : lines.lastIndexOf(open, last);
  return start === -1 ? "" : lines.slice(start, last + 1).join("\n");
}

const isRunCodeEnvelope = (
  value: unknown,
): value is Record<PropertyKey, unknown> & { readonly ok: boolean; readonly execId: string } =>
  Predicate.isObject(value) && typeof value.ok === "boolean" && typeof value.execId === "string";

/** The first text a result shows: itself, its first text block, or its content's. */
function firstText(value: unknown, depth = 0): string | undefined {
  if (depth > MAX_ENVELOPE_DEPTH) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const block of value.slice(0, MAX_CONTENT_BLOCKS)) {
      const text = firstText(block, depth + 1);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  if (!Predicate.isObject(value)) return undefined;
  if (value.type === "text" || value.type === "Text") {
    return typeof value.text === "string" ? value.text : undefined;
  }
  if (value.type === "content") {
    return firstText(value.content, depth + 1);
  }
  if (value.type === undefined) {
    for (const key of ["content", "text", "result", "structuredContent"] as const) {
      if (key in value) {
        const text = firstText(value[key], depth + 1);
        if (text !== undefined) return text;
      }
    }
  }
  return undefined;
}

/**
 * A `run_code` result's envelope and text: the envelope under `_meta`, an older result's JSON
 * envelope (`parsed`), or, where a provider kept neither, what the text's header says.
 */
function runCodeResultOf(value: unknown, parsed?: Record<PropertyKey, unknown>) {
  const meta =
    Predicate.isObject(value) && Predicate.isObject(value._meta)
      ? value._meta[RUN_CODE_META_KEY]
      : undefined;
  if (isRunCodeEnvelope(meta)) {
    return {
      envelope: meta,
      text: typeof meta.text === "string" ? meta.text : firstText(value),
      returned: meta.returned === true,
    };
  }
  if (isRunCodeEnvelope(parsed)) {
    return {
      envelope: parsed,
      text: typeof parsed.text === "string" ? parsed.text : undefined,
      returned: undefined,
    };
  }
  const text = firstText(value);
  const envelope = text === undefined ? undefined : runCodeEnvelopeFromText(text);
  return envelope === undefined
    ? undefined
    : { envelope: { ...envelope }, text, returned: undefined };
}

const runCodeMcpAppOf = (envelope: Record<PropertyKey, unknown> | undefined) => {
  const call = envelope?.mcpApp;
  return Predicate.isObject(call) ? call : undefined;
};

const runCodeEffectsOf = (envelope: Record<PropertyKey, unknown> | undefined) => {
  const effects = envelope?.effects;
  return Predicate.isObject(effects) ? effects : undefined;
};

/** The envelope of a `run_code` result or turn item, by `_meta` or by its text's header. */
export function readRunCodeEnvelope(value: unknown): Record<PropertyKey, unknown> | undefined {
  return runCodeResultOf(value)?.envelope;
}

/**
 * Turn item status for a `run_code` envelope or raw tool output.
 * Returns `undefined` when `value` carries neither a `run_code` envelope nor a result header.
 */
export function runCodeItemStatus(value: unknown): RunCodeItemStatus | undefined {
  return runCodeItemStatusAtDepth(value, 0);
}

function runCodeItemStatusAtDepth(value: unknown, depth: number): RunCodeItemStatus | undefined {
  if (depth > 2) return undefined;
  if (isRunCodeEnvelope(value)) {
    return statusFromRunCodeEnvelope(value);
  }
  const meta =
    Predicate.isObject(value) && Predicate.isObject(value._meta)
      ? value._meta[RUN_CODE_META_KEY]
      : undefined;
  if (isRunCodeEnvelope(meta)) {
    return statusFromRunCodeEnvelope(
      meta,
      typeof meta.text === "string" ? meta.text : firstText(value),
    );
  }
  const text = firstText(value);
  if (text === undefined) return undefined;
  const headerStatus = runCodeHeaderStatus(text);
  if (headerStatus !== undefined) {
    return statusFromRunCodeHeader(headerStatus);
  }
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && text.length <= RUN_CODE_PARSED_BYTES) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Predicate.isObject(parsed)) {
        return runCodeItemStatusAtDepth(parsed, depth + 1);
      }
    } catch {
      // Plain text that happens to start with `{`.
    }
  }
  return undefined;
}

/**
 * A `run_code` result's envelope carries the script's return value in its text, so the readers
 * find a returned tool result's fields there; `ok: false` is the script's failure.
 */
function readToolResult(value: unknown, toolName: string | null | undefined, maxBytes: number) {
  const runsCode = resolveOniMcpToolId(toolName) === RUN_CODE_TOOL_NAME;
  const budget: ResultReadBudget = {
    remainingBytes: runsCode ? RUN_CODE_PARSED_BYTES : maxBytes,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(value, budget);
  if (!runsCode) return { result, budget };
  // An oversized text still leaves the `_meta` envelope, which says what the script saved.
  const found = runCodeResultOf(value, budget.exceeded ? undefined : result.data);
  if (found === undefined) return { result, budget };
  const runCodeStatus = statusFromRunCodeEnvelope(found.envelope, found.text);
  const failed =
    runCodeStatus === "interrupted" ? false : result.failed || found.envelope.ok === false;
  const { text } = found;
  // The value is a slice of the text the read above already counted.
  const valueBudget: ResultReadBudget = {
    remainingBytes: RUN_CODE_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: budget.exceeded || (text !== undefined && text.length > RUN_CODE_PARSED_BYTES),
  };
  // `_meta` says whether the script returned; a text-only result's last JSON block is a guess.
  const valueText =
    text !== undefined &&
    !failed &&
    found.envelope.ok !== false &&
    !valueBudget.exceeded &&
    found.returned !== false
      ? runCodeValueText(text)
      : "";
  const returned = valueText === "" ? undefined : readResult(valueText, valueBudget, 1).data;
  return {
    result: { ...(returned === undefined ? {} : { data: returned }), failed },
    budget: valueBudget,
    envelope: found.envelope,
  };
}

/**
 * A `run_code` turn item's output: the provider's report with its image blocks replaced by
 * every image the script attached, and the envelope under `_meta` for the readers above.
 */
export function runCodeItemOutput(
  output: unknown,
  envelope: {
    readonly ok: boolean;
    readonly images?: ReadonlyArray<RunCodeImage> | undefined;
    readonly [key: string]: unknown;
  },
): unknown {
  const images = envelope.images ?? [];
  const reported = Array.isArray(output)
    ? output
    : Predicate.isObject(output)
      ? Array.isArray(output.content)
        ? output.content
        : typeof output.content === "string"
          ? [{ type: "text", text: output.content }]
          : []
      : typeof output === "string"
        ? [{ type: "text", text: output }]
        : [];
  const itemStatus = statusFromRunCodeEnvelope(envelope, firstText(output));
  const baseOutput = Predicate.isObject(output) ? output : undefined;
  const restOutput =
    baseOutput !== undefined && itemStatus === "interrupted" && baseOutput.isError === true
      ? Object.fromEntries(Object.entries(baseOutput).filter(([key]) => key !== "isError"))
      : (baseOutput ?? {});
  return {
    ...restOutput,
    ...(itemStatus === "failed" ? { isError: true } : {}),
    content: [
      ...reported.filter((block) => readToolOutputImage(block) === null),
      ...images.map((image) => ({
        type: "image",
        mimeType: image.mimeType,
        attachmentId: image.attachmentId,
        ...(image.data === undefined ? {} : { data: image.data }),
      })),
    ],
    _meta: {
      ...(Predicate.isObject(output) && Predicate.isObject(output._meta) ? output._meta : {}),
      [RUN_CODE_META_KEY]: {
        ...envelope,
        ...(images.length === 0
          ? {}
          : { images: images.map(({ data: _data, ...image }) => image) }),
      },
    },
  };
}

function readMemorySaved(entry: { readonly [key: string]: unknown }): MemorySaved | undefined {
  const scope = boundedId(entry.scope);
  const name = boundedId(entry.name);
  if (scope === undefined || name === undefined) return undefined;
  const revisionId = boundedId(entry.revisionId);
  const updatedAt = boundedId(entry.updatedAt);
  return {
    scope,
    name,
    ...(revisionId === undefined ? {} : { revisionId }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

/**
 * The notes a direct save or update wrote, or those a script lists in its envelope; an
 * already-compacted output keeps them under `memory`. A script's `data` is the value it
 * returned, which may list notes it only read.
 */
function memorySavedOf(
  data: Record<PropertyKey, unknown> | undefined,
  envelope: Record<PropertyKey, unknown> | undefined,
  toolName: string | null | undefined,
  failed: boolean,
): MemorySaved[] | undefined {
  const listed = envelope === undefined ? data?.memory : envelope.memory;
  if (listed !== undefined) return readEntries(listed, readMemorySaved);
  if (failed || data === undefined || !MEMORY_SAVE_TOOLS.has(resolveOniMcpToolId(toolName) ?? "")) {
    return undefined;
  }
  const saved = readMemorySaved(data);
  return saved === undefined ? undefined : [saved];
}

/** What the "Memory saved · Undo" chip of a transcript row undoes; empty when it has none. */
export function memorySavedOfToolOutput(output: unknown): ReadonlyArray<MemorySaved> {
  if (!Predicate.isObject(output)) return [];
  return readEntries(output.memory, readMemorySaved) ?? [];
}

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || value.trim() === "") {
    return undefined;
  }
  return Array.from(value).join("");
}

function readIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PULL_REQUEST_ITEMS) return undefined;
  const ids = value.map(boundedId);
  return ids.every((id): id is string => id !== undefined) ? ids : undefined;
}

// All or nothing: a partial list would make the summary report wrong counts.
function readEntries<T>(
  value: unknown,
  read: (entry: { readonly [key: string]: unknown }) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PULL_REQUEST_ITEMS) return undefined;
  const entries: T[] = [];
  for (const entry of value) {
    const compact = Predicate.isObject(entry) ? read(entry) : undefined;
    if (compact === undefined) return undefined;
    entries.push(compact);
  }
  return entries;
}

export function compactDynamicToolOutput(
  value: unknown,
  toolName?: string | null,
): CompactToolOutput | undefined {
  const readsThread = resolveOniMcpToolId(toolName) === "oni_thread_read";
  // Thread-read pages can exceed the generic envelope budget before JSON escaping.
  const read = readToolResult(value, toolName, readsThread ? 128 * 1024 : MAX_PARSED_BYTES);
  const { result, budget } = read;
  const output: CompactToolOutput = result.failed ? { isError: true } : {};
  const data = budget.exceeded ? undefined : result.data;
  // A script's envelope parsed within budget even when the text it returned did not.
  const envelope = "envelope" in read ? read.envelope : undefined;
  const memory =
    budget.exceeded && envelope === undefined
      ? undefined
      : memorySavedOf(data, envelope, toolName, result.failed);
  if (memory !== undefined && memory.length > 0) output.memory = memory;
  // A script's app comes from its envelope, never from the value it returned.
  const mcpApp = readMcpAppReference(
    (envelope === undefined ? data : runCodeMcpAppOf(envelope))?.[MCP_APP_OUTPUT_KEY],
  );
  if (mcpApp !== undefined) output[MCP_APP_OUTPUT_KEY] = mcpApp;
  const effects = runCodeEffectsOf(envelope);
  const hasEnvelopePrOutcome = Predicate.isObject(effects?.prOutcome);
  if (effects !== undefined && !result.failed) {
    if (Array.isArray(effects.delegated)) {
      const delegatedTaskIds: string[] = [];
      for (const entry of effects.delegated) {
        if (!Predicate.isObject(entry)) continue;
        const taskId = boundedId(entry.taskId);
        if (taskId !== undefined && !delegatedTaskIds.includes(taskId)) {
          delegatedTaskIds.push(taskId);
        }
      }
      if (delegatedTaskIds.length > 0) {
        output.delegatedTaskIds = delegatedTaskIds;
        const onlyTaskId = delegatedTaskIds.length === 1 ? delegatedTaskIds[0] : undefined;
        if (onlyTaskId !== undefined) output.taskId = onlyTaskId;
      }
    }
    if (effects.onlyDelegation === true && output.delegatedTaskIds !== undefined) {
      output.onlyDelegation = true;
    }
    if (Array.isArray(effects.htmlRenders)) {
      const renders: HtmlRenderReference[] = [];
      for (const entry of effects.htmlRenders) {
        const ref = readHtmlRenderReference(entry);
        if (ref !== undefined) renders.push(ref);
      }
      const firstRender = renders[0];
      if (firstRender !== undefined) {
        output.htmlRenders = renders;
        output.htmlRender = firstRender;
      }
    }
    if (Predicate.isObject(effects.threadRead)) {
      const threadId = boundedId(effects.threadRead.threadId);
      if (threadId !== undefined) {
        const title =
          typeof effects.threadRead.title === "string" ? effects.threadRead.title.trim() : "";
        const link =
          typeof effects.threadRead.link === "string" && effects.threadRead.link.length <= 2048
            ? effects.threadRead.link
            : undefined;
        output.thread = {
          threadId,
          ...(title.length > 0 && title.length <= 1024 ? { title } : {}),
          ...(link === undefined ? {} : { link }),
        };
      }
    }
    if (Predicate.isObject(effects.prOutcome)) {
      if (
        effects.prOutcome.op === "oni.pullRequests.create" ||
        effects.prOutcome.op === "oni.pullRequests.update" ||
        effects.prOutcome.op === "oni.pullRequests.merge"
      ) {
        output.prOutcomeOp = effects.prOutcome.op;
      }
      if (typeof effects.prOutcome.created === "boolean") {
        output.created = effects.prOutcome.created;
      }
      if (
        effects.prOutcome.state === "open" ||
        effects.prOutcome.state === "closed" ||
        effects.prOutcome.state === "merged"
      ) {
        output.state = effects.prOutcome.state;
      }
    }
  }
  if (data !== undefined) {
    for (const key of ["threadId", "messageId", "taskId", "scheduledTaskId"] as const) {
      const id = boundedId(data[key]);
      if (id !== undefined && output[key] === undefined) output[key] = id;
    }
    const status = data.status;
    if (status === "rolled_back" || status === "declined" || status === "unchanged") {
      output.status = status;
    }
    const pluginId = boundedId(Predicate.isObject(data.plugin) ? data.plugin.id : undefined);
    if (pluginId !== undefined) output.plugin = { id: pluginId };
    const installed = readIds(data.installed);
    if (installed !== undefined) output.installed = installed;
    if (data.applied === true) output.applied = true;
    for (const key of ["linkedCount", "unlinkedCount"] as const) {
      const count = data[key];
      if (typeof count === "number" && Number.isSafeInteger(count)) output[key] = count;
    }
    if (
      envelope === undefined &&
      output.prOutcomeOp === undefined &&
      (data.prOutcomeOp === "oni.pullRequests.create" ||
        data.prOutcomeOp === "oni.pullRequests.update" ||
        data.prOutcomeOp === "oni.pullRequests.merge")
    ) {
      output.prOutcomeOp = data.prOutcomeOp;
    }
    if (
      !hasEnvelopePrOutcome &&
      typeof data.created === "boolean" &&
      output.created === undefined
    ) {
      output.created = data.created;
    }
    if (
      !hasEnvelopePrOutcome &&
      output.state === undefined &&
      (data.state === "open" || data.state === "closed" || data.state === "merged")
    ) {
      output.state = data.state;
    }
    const guides = readEntries(data.guides, (entry) =>
      entry.outcome === "started" || entry.outcome === "running" || entry.outcome === "failed"
        ? ({ outcome: entry.outcome } as const)
        : undefined,
    );
    if (guides !== undefined) output.guides = guides;
    const checks = readEntries(data.checks, (entry) =>
      typeof entry.rerun === "boolean" ? { rerun: entry.rerun } : undefined,
    );
    if (checks !== undefined) output.checks = checks;
    if (
      typeof data.sentMessage === "string" &&
      data.sentMessage.length <= SEND_TO_USER_MAX_LENGTH &&
      data.sentMessage.trim() !== ""
    ) {
      output.sentMessage = data.sentMessage;
    }
    if (output.delegatedTaskIds === undefined) {
      const delegatedTaskIds = readIds(data.delegatedTaskIds);
      if (delegatedTaskIds !== undefined && delegatedTaskIds.length > 0) {
        output.delegatedTaskIds = delegatedTaskIds;
      }
    }
    if (
      envelope === undefined &&
      data.onlyDelegation === true &&
      output.delegatedTaskIds !== undefined
    ) {
      output.onlyDelegation = true;
    }
    if (output.htmlRenders === undefined && Array.isArray(data.htmlRenders)) {
      const renders: HtmlRenderReference[] = [];
      for (const entry of data.htmlRenders) {
        const ref = readHtmlRenderReference(entry);
        if (ref !== undefined) renders.push(ref);
      }
      const firstRender = renders[0];
      if (firstRender !== undefined) {
        output.htmlRenders = renders;
        if (output.htmlRender === undefined) output.htmlRender = firstRender;
      }
    }
    if (output.htmlRender === undefined) {
      const htmlRender = readHtmlRenderReference(data.htmlRender);
      if (htmlRender !== undefined) output.htmlRender = htmlRender;
    }
    const thread = Predicate.isObject(data.thread) ? data.thread : undefined;
    const nestedThreadId = boundedId(thread?.threadId);
    if (nestedThreadId !== undefined && output.thread === undefined) {
      output.thread = { threadId: nestedThreadId };
      if ((readsThread || runsScript(toolName)) && !result.failed && thread !== undefined) {
        const title = typeof thread.title === "string" ? thread.title.trim() : "";
        if (title.length > 0 && title.length <= 1024) output.thread.title = title;
        if (typeof thread.link === "string" && thread.link.length <= 2048) {
          output.thread.link = thread.link;
        }
      }
    }

    if (Array.isArray(data.threads)) {
      let complete = data.threads.length <= MAX_THREADS;
      const threads: NonNullable<CompactToolOutput["threads"]> = [];
      if (complete) {
        for (const entry of data.threads) {
          if (!Predicate.isObject(entry)) {
            complete = false;
            break;
          }
          const threadId = boundedId(entry.threadId);
          const rolledBack = entry.status === "rolled_back";
          if (threadId === undefined && !rolledBack) {
            complete = false;
            break;
          }
          threads.push({
            ...(threadId === undefined ? {} : { threadId }),
            ...(rolledBack ? { status: "rolled_back" as const } : {}),
          });
        }
      }
      if (complete) output.threads = threads;
      else {
        // Partial batches or top-level ids make the summary parser report a false creation count.
        delete output.threadId;
        delete output.status;
      }
    }
  }
  if (Object.keys(output).length === 0) return undefined;
  const oversized = () => encoder.encode(JSON.stringify(output)).byteLength > MAX_METADATA_BYTES;
  if (!oversized()) {
    return output;
  }
  delete output.threads;
  delete output.threadId;
  delete output.status;
  delete output.installed;
  delete output.guides;
  delete output.checks;
  const app = output[MCP_APP_OUTPUT_KEY];
  if (app?.csp !== undefined && oversized()) {
    const { csp: _csp, ...rest } = app;
    output[MCP_APP_OUTPUT_KEY] = rest;
  }
  if (oversized()) delete output[MCP_APP_OUTPUT_KEY];
  if (oversized()) delete output.memory;
  if (output.thread && oversized()) {
    output.thread = { threadId: output.thread.threadId };
  }
  if (oversized() && output.htmlRenders && output.htmlRenders.length > 0) {
    output.htmlRenders = output.htmlRenders.map((render) => ({
      attachmentId: render.attachmentId,
      title: render.title,
      height: render.height,
    }));
  }
  if (oversized() && output.htmlRenders && output.htmlRenders.length > 0) {
    output.htmlRenders = output.htmlRenders.map((render) => ({
      attachmentId: render.attachmentId,
      title: render.title.slice(0, 32),
      height: render.height,
    }));
  }
  if (oversized() && output.htmlRenders && output.htmlRenders.length > 1) {
    output.htmlRenders = output.htmlRenders.slice(0, 1);
  }
  return Object.keys(output).length === 0 ? undefined : output;
}

// OpenCode 2 Code Mode reports a script's nested Onicode tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

const runsScript = (toolName: string | null | undefined) =>
  toolName === OPENCODE_CODE_MODE_TOOL_NAME || resolveOniMcpToolId(toolName) === RUN_CODE_TOOL_NAME;

export function htmlRendersFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): ReadonlyArray<HtmlRenderReference> {
  if (!runsScript(item.toolName) && resolveOniMcpToolId(item.toolName) !== HTML_RENDER_TOOL_NAME) {
    return [];
  }
  // Read un-trimmed `effects.htmlRenders` directly when present on a raw run_code envelope so
  // attachment retention keeps all renders even if wire metadata trimming caps `output.htmlRenders`.
  if (runsScript(item.toolName)) {
    const rawEnvelope = readRunCodeEnvelope(item.output);
    const rawEffects = rawEnvelope?.effects;
    const rawRenders =
      Predicate.isObject(rawEffects) && Array.isArray(rawEffects.htmlRenders)
        ? rawEffects.htmlRenders
        : undefined;
    const rawStatus =
      rawEnvelope === undefined
        ? undefined
        : statusFromRunCodeEnvelope(rawEnvelope, firstText(item.output));
    const rawFailed =
      rawStatus === "failed" ||
      (rawStatus !== "interrupted" &&
        Predicate.isObject(item.output) &&
        item.output.isError === true);
    if (rawEnvelope !== undefined && !rawFailed && rawRenders !== undefined) {
      const renders: HtmlRenderReference[] = [];
      for (const entry of rawRenders) {
        const ref = readHtmlRenderReference(entry);
        if (ref !== undefined) renders.push(ref);
      }
      if (renders.length > 0) return renders;
    }
  }
  const output = compactDynamicToolOutput(item.output, item.toolName);
  if (output?.isError) return [];
  if (output?.htmlRenders !== undefined && output.htmlRenders.length > 0) {
    return output.htmlRenders;
  }
  return output?.htmlRender === undefined ? [] : [output.htmlRender];
}

export function htmlRenderFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): HtmlRenderReference | undefined {
  return htmlRendersFromToolItem(item)[0];
}

/** The text `send_to_user` showed the user, which clients render as the agent's own words. */
export function sentMessageFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (!runsScript(item.toolName) && resolveOniMcpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output, item.toolName);
  return output?.isError ? undefined : output?.sentMessage;
}

/**
 * Whether a completed `run_code` item that produced HTML render(s) or a sent message also did
 * other notable work (memory save, MCP app, delegation, thread read, PR mutation, or extra ops)
 * and should keep its script work row alongside companion render/message entries.
 */
export function runCodeShouldKeepCompanionRow(
  item: {
    readonly toolName: string | null | undefined;
    readonly output?: unknown;
    readonly codeModeSummary?:
      | {
          readonly actions?: ReadonlyArray<{ readonly kind: string; readonly op?: string }>;
          readonly totalActions: number;
        }
      | undefined;
  },
  counts: { readonly htmlRenderCount: number; readonly hasSentMessage: boolean },
): boolean {
  if (!runsScript(item.toolName)) return false;
  const output = compactDynamicToolOutput(item.output, item.toolName);
  if (
    (output?.memory?.length ?? 0) > 0 ||
    output?.[MCP_APP_OUTPUT_KEY] !== undefined ||
    (output?.delegatedTaskIds?.length ?? 0) > 0 ||
    output?.thread !== undefined ||
    output?.prOutcomeOp !== undefined ||
    output?.created !== undefined ||
    output?.state !== undefined
  ) {
    return true;
  }
  if (counts.htmlRenderCount > 0 && counts.hasSentMessage) return true;
  const summary = item.codeModeSummary;
  if (summary === undefined) return false;
  if (summary.actions !== undefined) {
    if (summary.totalActions > summary.actions.length) return true;
    return summary.actions.some(
      (action) =>
        !(
          action.kind === "oni_op" &&
          action.op === "oni.html.render" &&
          counts.htmlRenderCount > 0
        ),
    );
  }
  const specialOps = (counts.htmlRenderCount > 0 ? 1 : 0) + (counts.hasSentMessage ? 1 : 0);
  return summary.totalActions > specialOps;
}

/** The thread-owned file `preview_recording_stop` stored for the agent. */
export function previewRecordingIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  const resolved = resolveOniMcpToolId(item.toolName);
  if (resolved !== "preview_recording_stop" && resolved !== RUN_CODE_TOOL_NAME) return undefined;
  const { result, budget } = readToolResult(item.output, item.toolName, MAX_PARSED_BYTES);
  return result.failed || budget.exceeded ? undefined : boundedId(result.data?.id);
}

/**
 * Compact structured result an Onicode MCP tool carries on its turn item.
 * Preserves every metadata field clients, summaries, and attachment retention read.
 */
export function compactOniMcpToolOutput(
  toolName: string | null | undefined,
  value: unknown,
): Record<string, unknown> | undefined {
  const resolved = resolveOniMcpToolId(toolName);
  if (resolved === null) return undefined;
  const compact = compactDynamicToolOutput(value, resolved);
  if (resolved === "preview_recording_stop" && !compact?.isError) {
    const recordingId = previewRecordingIdFromToolItem({ toolName: resolved, output: value });
    if (recordingId !== undefined) {
      return { ...compact, id: recordingId };
    }
  }
  return compact === undefined ? undefined : { ...compact };
}

/**
 * A script's app from its envelope, which only Onicode writes; a direct tool call's only when
 * server and tool match the item, so tools cannot impersonate another app source.
 */
export function mcpAppFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): McpAppReference | undefined {
  // Valid MCP app tool names always carry a server qualifier (`server.tool` or `mcp__server__tool`),
  // except Onicode's `run_code` script envelope which embeds its app directly.
  const toolName = item.toolName;
  const runsCode = resolveOniMcpToolId(toolName) === RUN_CODE_TOOL_NAME;
  if (
    item.output == null ||
    !toolName ||
    (!runsCode && !toolName.includes(".") && !toolName.startsWith("mcp__"))
  ) {
    return undefined;
  }
  const app = compactDynamicToolOutput(item.output, runsCode ? toolName : undefined)?.[
    MCP_APP_OUTPUT_KEY
  ];
  return app !== undefined &&
    (runsCode ||
      toolName === `${app.server}.${app.tool}` ||
      toolName === claudeMcpToolName(app.server, app.tool))
    ? app
    : undefined;
}

/** The call an app view hands its app: the script's app call, or the item's own input and result. */
export function mcpAppToolCallFromItem(item: {
  readonly toolName: string | null | undefined;
  readonly input?: unknown;
  readonly output?: unknown;
}): { readonly arguments: unknown; readonly result: unknown } {
  if (resolveOniMcpToolId(item.toolName) === RUN_CODE_TOOL_NAME) {
    // A background script's item holds its envelope as the output itself.
    const { output } = item;
    const call = runCodeMcpAppOf(
      runCodeResultOf(output, isRunCodeEnvelope(output) ? output : undefined)?.envelope,
    );
    return { arguments: call?.arguments, result: call?.result };
  }
  return {
    arguments: item.input,
    result: Predicate.isObject(item.output) ? item.output.result : undefined,
  };
}

// A superset of every needle below, so most outputs are rejected by this single scan.
const FAILURE_HINT =
  /enoent|no such|no files found|not found|commandnotfound|not recognized|cannot (?:find path|be found)|exit/i;

/** Some providers report completion even when command output describes a failure. */
export function toolOutputIndicatesFailure(text: string): boolean {
  return (
    FAILURE_HINT.test(text) &&
    (/file not found|no files found|enoent|no such file|commandnotfoundexception|command not found|is not recognized as the name of a cmdlet|a parameter cannot be found that matches parameter name/i.test(
      text,
    ) ||
      (/cannot find path/i.test(text) && /because it does not exist/i.test(text)) ||
      (/is not recognized/i.test(text) && /the term '/i.test(text)) ||
      /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
      /^[ \t]*(?:(?:command|process)[ \t]+)?exit(?:ed)? with code[ \t]+[1-9]\d*\.?[ \t]*\r?$/im.test(
        text,
      ) ||
      /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text))
  );
}

/** Whether a command failed. A reported exit code outranks text in its output. */
export function commandIndicatesFailure(command: {
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly output?: string | undefined;
}): boolean {
  if (command.exitCode !== undefined) return command.exitCode !== 0;
  const output = command.output ?? "";
  // Exit markers print last, so check the tail as well as the head.
  return (
    command.outputIndicatesFailure === true ||
    toolOutputIndicatesFailure(output.slice(0, 32_768)) ||
    (output.length > 32_768 && toolOutputIndicatesFailure(output.slice(-32_768)))
  );
}

export interface ToolOutputImage {
  readonly mimeType: string;
  readonly data?: string;
  /** A `run_code` image kept in the attachment store, served from there when `data` is gone. */
  readonly attachmentId?: string;
}

/** Raster types only, so agent SVG/HTML cannot be served inline. */
export function readToolOutputImage(block: unknown): ToolOutputImage | null {
  if (!Predicate.isObject(block) || block.type !== "image") return null;
  const source = Predicate.isObject(block.source) ? block.source : undefined;
  if (source !== undefined && source.type !== "base64") return null;
  const mimeType = source === undefined ? block.mimeType : source.media_type;
  const data = source === undefined ? block.data : source.data;
  if (typeof mimeType !== "string" || !isProviderSendTurnSupportedImageMimeType(mimeType)) {
    return null;
  }
  const attachmentId = boundedId(block.attachmentId);
  return {
    mimeType: mimeType.toLowerCase(),
    ...(typeof data === "string" ? { data } : {}),
    ...(attachmentId === undefined ? {} : { attachmentId }),
  };
}

function outputBlocks(value: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(value)) return value;
  if (Predicate.isObject(value) && Array.isArray(value.content)) return value.content;
  return [value];
}

export const MAX_TOOL_OUTPUT_IMAGES = 8;

export const MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH =
  Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;

export function toolOutputImageBlocks(value: unknown): ReadonlyArray<unknown> {
  const blocks: unknown[] = [];
  for (const block of outputBlocks(value)) {
    if (readToolOutputImage(block) === null) continue;
    blocks.push(block);
    if (blocks.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return blocks;
}

/** Order defines the shared tool-output-image asset index. */
export function toolOutputImages(value: unknown): ReadonlyArray<ToolOutputImage> {
  return toolOutputImageBlocks(value).flatMap((block) => readToolOutputImage(block) ?? []);
}

export function mcpToolResultOutput(result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): unknown {
  const structuredContent =
    (Array.isArray(result.structuredContent) || Predicate.isObject(result.structuredContent)) &&
    Object.keys(result.structuredContent).length === 0
      ? undefined
      : result.structuredContent;
  if (structuredContent != null && toolOutputImages(result.content).length > 0) {
    return { content: result.content, structuredContent };
  }
  return structuredContent ?? result.content;
}

export function omitToolOutputImageData(value: unknown): unknown {
  const omit = (block: unknown) => {
    const image = readToolOutputImage(block);
    if (image?.data === undefined) return block;
    return {
      type: "image",
      mimeType: image.mimeType,
      ...(image.attachmentId === undefined ? {} : { attachmentId: image.attachmentId }),
    };
  };
  if (Array.isArray(value)) return value.map(omit);
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return { ...value, content: value.content.map(omit) };
  }
  return omit(value);
}
