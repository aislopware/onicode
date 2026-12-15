import {
  type ImageRef,
  oniError,
  type OniError,
  type OpAccess,
  type ThreadId,
} from "@onicode/contracts";
import { mcpAppToolResourceUri } from "@onicode/shared/mcpApp";
import { graphemeFloor } from "@onicode/shared/String";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpClientError, McpSchema } from "effect/ai";

import { McpSignInNotices } from "../../mcp/McpSignInNotices.ts";
import { isOpWithheld } from "../../mcp/McpToolExposure.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import { type ExecContext, ScriptCallNote } from "../CodeModeContext.ts";
import { CodeModeMcpApps } from "../CodeModeMcpApps.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpMeta, OpSpec } from "../CodeModeRegistry.ts";
import { admitReply } from "../CodeModeSpills.ts";
import { HubApprovalRegistry, unsupportedInputRequest } from "../HubApprovalRegistry.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { UpstreamMcpPool } from "./UpstreamMcpPool.ts";
import {
  parseUpstreamOp,
  RESOURCES_LIST,
  RESOURCES_READ,
  type ReadArgs,
  unwrapRawTool,
  upstreamListingError,
  upstreamOpMeta,
  upstreamOpMetas,
} from "./upstreamOps.ts";

const ERROR_TEXT_MAX = 4_096;
/** A server that answers every retry with another input request is broken, not slow. */
const INPUT_ROUNDS_MAX = 16;
/** Bounds the `ui://` read an app call adds to the script's call. */
const MCP_APP_CAPTURE_TIMEOUT = "20 seconds";
/** Bounds auto-following a truncated preview's `resource_link`. */
const LINK_FOLLOW_TIMEOUT = "20 seconds";
/** Caps auto-followed resource reads below the 12 MiB spill threshold; explicit `$resources.read` uses the normal spill path. */
export const RESOURCE_READ_MAX_BYTES = 8 * 1024 * 1024;
const LINK_FOLLOW_PREVIEW_LENGTH_THRESHOLD = 4_096;
const LINK_FOLLOW_MARKER_TAIL_CHARS = 2_048;
const DISPLAY_URI_MAX_CHARS = 200;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const HTTP_URI = /^https?:\/\//i;
const TRUNCATION_BRACKET_NOTICE =
  /\b(?:truncat(?:ed|ion)|omitted|elided|snipped|cropped|abbreviated|shortened|cut\s+at\s+\d|capped\s+at\s+\d|trimmed\s+to\s+\d|showing\s+(?:first\s+)?\d[\d,]*|first\s+\d[\d,]*\s+(?:chars?|characters?|bytes?|lines?|items?|rows?|entries)|\d[\d,]*\+?\s*more\s+(?:chars?|characters?|bytes?|lines?|items?|rows?|entries)|(?:full|whole|complete)\s+(?:output|result|response|payload|content|text)|read\s+(?:the\s+)?resource)\b/iu;
const TRUNCATION_LINE_START =
  /^(?:output\s+)?(?:truncat(?:ed|ion)|cut\s+at\s+\d|omitted|showing\s+(?:first\s+)?\d[\d,]*|full\s+(?:output|result)|the\s+(?:whole|full)\s+result)\b/iu;
const TRUNCATION_CONTINUATION_LINE =
  /^(?:read\s+(?:the\s+)?resource|see\s+(?:the\s+)?resource|fetch\s+(?:the\s+)?resource|use\s+|(?:the\s+)?(?:full|whole|complete)\s+(?:output|result|response|payload|content|text)|narrower\s+arguments|truncat(?:ed|ion)|omitted|showing\s+(?:first\s+)?\d[\d,]*)\b/iu;
const LEADING_ELLIPSIS = /^(?:\.\.\.|…)+/u;
const TRAILING_ELLIPSIS = /(?:\.\.\.|…)+$/u;
const UNICODE_WHITESPACE_CHAR = /\s/u;
const utf8Encoder = new TextEncoder();
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface RawMcpResourceLink {
  readonly uri: string;
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface RawMcpToolResult {
  readonly value: unknown;
  readonly content: ReadonlyArray<unknown>;
  readonly links: ReadonlyArray<RawMcpResourceLink>;
  readonly images: ReadonlyArray<ImageRef>;
  readonly structuredContent?: unknown;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

interface DroppedBlockCounts {
  readonly image: number;
  readonly link: number;
  readonly resource: number;
  readonly audio: number;
}

const NO_DROPPED_BLOCKS: DroppedBlockCounts = { image: 0, link: 0, resource: 0, audio: 0 };

const hasDroppedBlocks = (counts: DroppedBlockCounts): boolean =>
  counts.image > 0 || counts.link > 0 || counts.resource > 0 || counts.audio > 0;

const mcpServerExpr = (server: string): string =>
  IDENTIFIER.test(server) ? `mcp.${server}` : `mcp[${JSON.stringify(server)}]`;

const mcpToolExpr = (server: string, tool: string): string =>
  `${mcpServerExpr(server)}${IDENTIFIER.test(tool) ? `.${tool}` : `[${JSON.stringify(tool)}]`}`;

const truncateDisplayUri = (uri: string): string =>
  uri.length <= DISPLAY_URI_MAX_CHARS
    ? uri
    : `${uri.slice(0, graphemeFloor(uri, DISPLAY_URI_MAX_CHARS - 1))}…`;

/**
 * Parses single text block as JSON (guarding bare numbers for lossless round-trip so IDs/timestamps
 * stay strings) or multiple blocks as a JSON array when all parse as containers, else joined text.
 */
export const parseTextValue = (
  texts: ReadonlyArray<string>,
): { readonly value: unknown; readonly shape: "json" | "text" } => {
  if (texts.length === 1) {
    const raw = texts[0]!;
    const decoded = decodeJsonText(raw);
    if (Option.isSome(decoded)) {
      if (typeof decoded.value === "number") {
        const trimmed = raw.trim();
        if (String(Number(trimmed)) === trimmed) {
          return { value: decoded.value, shape: "json" };
        }
        return { value: raw, shape: "text" };
      }
      return { value: decoded.value, shape: "json" };
    }
    return { value: raw, shape: "text" };
  }
  const parsedContainers: Array<unknown> = [];
  let allJsonContainers = true;
  for (const raw of texts) {
    const decoded = decodeJsonText(raw);
    if (Option.isSome(decoded) && typeof decoded.value === "object" && decoded.value !== null) {
      parsedContainers.push(decoded.value);
    } else {
      allJsonContainers = false;
      break;
    }
  }
  if (allJsonContainers) {
    return { value: parsedContainers, shape: "json" };
  }
  return { value: texts.join("\n"), shape: "text" };
};

const matchingOpenBracket = (close: string): string | undefined =>
  close === "]" ? "[" : close === ")" ? "(" : close === ">" ? "<" : undefined;

const isBracketTruncationInner = (inner: string): boolean => {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return false;
  // Never mistake JSON arrays/objects/quoted/primitive lists (e.g. `[{"type":"resource"}]`,
  // `[null, "output truncated"]`, or `[1,234,"truncated"]`) for truncation notices, while still
  // allowing thousands-grouped counts like `(1,000 more lines omitted)` or `[1,500+ more lines]`.
  const first = trimmed[0];
  if (
    first === '"' ||
    first === "{" ||
    first === "[" ||
    /^(?:(?:true|false|null)\s*,|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:\s+,|,(?!\d{3}(?:,\d{3})*(?:\+|\s))))/u.test(
      trimmed,
    )
  ) {
    return false;
  }
  return TRUNCATION_BRACKET_NOTICE.test(trimmed);
};

/**
 * Finds a balanced trailing `[...]`/`(...)`/`<...>` truncation notice at the end of `text` in
 * linear time, allowing nested brackets inside the notice (e.g. `{ items: string[] }`).
 */
const extractTrailingBracketNotice = (text: string): number | undefined => {
  if (text.length < 3) return undefined;
  const close = text[text.length - 1]!;
  const open = matchingOpenBracket(close);
  if (open === undefined) return undefined;
  const minStart = Math.max(0, text.length - LINK_FOLLOW_MARKER_TAIL_CHARS);
  let depth = 0;
  for (let index = text.length - 1; index >= minStart; index -= 1) {
    const ch = text[index];
    if (ch === close) {
      depth += 1;
    } else if (ch === open) {
      depth -= 1;
      if (depth === 0) {
        return isBracketTruncationInner(text.slice(index + 1, text.length - 1)) ? index : undefined;
      }
    }
  }
  return undefined;
};

const isBracketTruncationNotice = (text: string): boolean =>
  text.length <= LINK_FOLLOW_MARKER_TAIL_CHARS && extractTrailingBracketNotice(text) === 0;

const hasNewlineBefore = (text: string, index: number): boolean => {
  let cursor = index - 1;
  while (cursor >= 0) {
    const code = text.charCodeAt(cursor);
    if (code === 10 || code === 13) return true;
    if (!isWhitespaceAt(text, cursor)) return false;
    cursor -= 1;
  }
  return true;
};

/**
 * True when an unmatched suffix at the end of a preview consists solely of truncation ellipses
 * and/or a bounded truncation notice (e.g. `[Cut at 20,000 of 41,669 characters. ...]`,
 * `[truncated]`, `(100 more lines omitted)`, or `Output truncated...`). Linear time, zero ReDoS.
 */
const isTruncationTailNotice = (
  rawTail: string,
  boundary: { readonly precededByWhitespace: boolean; readonly precededByNewline: boolean },
): boolean => {
  const leadTrimmed = rawTail.trimStart();
  let tail = leadTrimmed.trimEnd();
  if (tail.length === 0) return true;
  if (tail.length > LINK_FOLLOW_MARKER_TAIL_CHARS) return false;
  const startsWithEllipsis = LEADING_ELLIPSIS.test(tail);
  const startsWithBracket = tail[0] === "[" || tail[0] === "(" || tail[0] === "<";
  const leadHasNewline =
    boundary.precededByNewline ||
    rawTail.slice(0, rawTail.length - leadTrimmed.length).includes("\n");
  if (
    !startsWithEllipsis &&
    !startsWithBracket &&
    !boundary.precededByWhitespace &&
    !leadHasNewline
  ) {
    return false;
  }
  let strippedEllipsis = false;
  for (let pass = 0; pass < 3; pass += 1) {
    const before = tail;
    const withoutLead = tail.replace(LEADING_ELLIPSIS, "").trim();
    if (withoutLead.length !== tail.length) strippedEllipsis = true;
    tail = withoutLead;
    tail = tail.replace(TRAILING_ELLIPSIS, "").trim();
    if (tail.length === 0) return true;
    if (isBracketTruncationNotice(tail)) return true;
    // Handle a trailing balanced bracketed notice preceded by a short ellipsis/separator line.
    const openIdx = extractTrailingBracketNotice(tail);
    if (openIdx !== undefined && openIdx > 0) {
      tail = tail.slice(0, openIdx).trim();
      continue;
    }
    if (tail === before) break;
  }
  if (tail.length === 0) return true;
  if (!leadHasNewline && !strippedEllipsis) return false;
  const lines = tail
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || lines.length > 3) return false;
  if (!TRUNCATION_LINE_START.test(lines[0]!)) return false;
  return lines
    .slice(1)
    .every(
      (line) =>
        TRUNCATION_CONTINUATION_LINE.test(line) ||
        isBracketTruncationNotice(line) ||
        line.replace(LEADING_ELLIPSIS, "").trim().length === 0,
    );
};

const hasExplicitTrailingTruncationMarker = (text: string): boolean => {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return false;
  const tail = trimmed.slice(Math.max(0, trimmed.length - LINK_FOLLOW_MARKER_TAIL_CHARS));
  if (extractTrailingBracketNotice(tail) !== undefined) return true;
  const lines = tail.split(/\r?\n/u);
  const nonEmpty: Array<string> = [];
  for (let index = lines.length - 1; index >= 0 && nonEmpty.length < 4; index -= 1) {
    const line = lines[index]!.trim();
    if (line.length > 0) nonEmpty.push(line);
  }
  // Require at least one preceding body line so single-line prose cannot falsely trigger.
  if (nonEmpty.length < 2) return false;
  // `nonEmpty` is reversed (index 0 is the final line). Accept a 1..3-line notice whose first line
  // starts a truncation notice and every following line is a valid truncation/resource continuation.
  const maxNoticeLines = Math.min(3, nonEmpty.length - 1);
  for (let startOffset = 0; startOffset < maxNoticeLines; startOffset += 1) {
    if (!TRUNCATION_LINE_START.test(nonEmpty[startOffset]!)) continue;
    let continuationsValid = true;
    for (let follow = startOffset - 1; follow >= 0; follow -= 1) {
      const line = nonEmpty[follow]!;
      if (
        !TRUNCATION_CONTINUATION_LINE.test(line) &&
        !isBracketTruncationNotice(line) &&
        line.replace(LEADING_ELLIPSIS, "").trim().length > 0
      ) {
        continuationsValid = false;
        break;
      }
    }
    if (continuationsValid) return true;
  }
  return false;
};

/** True when a resource_link URI is non-empty and not an external http(s) URL. */
export const isFollowableResourceUri = (uri: string): boolean => {
  const trimmed = uri.trim();
  return trimmed.length > 0 && !HTTP_URI.test(trimmed);
};

/**
 * True when a tool's text blocks look like a truncated preview eligible for `resource_link`
 * auto-follow: never fires when the text already parses as complete JSON, avoids short prose, and
 * triggers on broken JSON starting with `{`/`[`, previews >= 4 KiB, or explicit truncation markers.
 */
export const shouldTriggerResourceLinkFollow = (textBlocks: ReadonlyArray<string>): boolean => {
  if (textBlocks.length === 0) return false;
  const previewText = textBlocks.join("\n");
  if (Option.isSome(decodeJsonText(previewText))) return false;
  if (textBlocks.length > 1 && textBlocks.every((block) => Option.isSome(decodeJsonText(block)))) {
    return false;
  }
  const trimmedStart = previewText.trimStart();
  if (trimmedStart.startsWith("{") || trimmedStart.startsWith("[")) return true;
  if (previewText.length >= LINK_FOLLOW_PREVIEW_LENGTH_THRESHOLD) return true;
  return hasExplicitTrailingTruncationMarker(previewText);
};

const isWhitespaceAt = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index);
  if (code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 11) {
    return true;
  }
  return code > 127 && UNICODE_WHITESPACE_CHAR.test(text[index]!);
};

/**
 * Adopts a followed resource iff the preview prefix-matches the resource (ignoring whitespace),
 * allowing only trailing truncation ellipses / notices (such as `jm360-mcp`'s `[Cut at ...]`) in
 * the unmatched preview tail. Runs in O(preview.length) without allocating copies of large
 * resources.
 */
export const matchesResourcePrefix = (previewText: string, resourceText: string): boolean => {
  let pi = 0;
  let ri = 0;
  let matched = 0;
  const plen = previewText.length;
  const rlen = resourceText.length;

  while (true) {
    while (pi < plen && isWhitespaceAt(previewText, pi)) pi += 1;
    while (ri < rlen && isWhitespaceAt(resourceText, ri)) ri += 1;
    if (pi >= plen || ri >= rlen) break;
    if (previewText.charCodeAt(pi) !== resourceText.charCodeAt(ri)) break;
    pi += 1;
    ri += 1;
    matched += 1;
  }

  if (matched === 0) return false;
  if (pi >= plen) return true;
  // Resource ran out before preview body finished; never adopt a shorter resource unless the
  // remaining preview tail is purely a truncation marker and the resource matched the full body.
  // Also handle a truncation delimiter (`.` of `...`, `…`, or opening `[`/`(`/`<`) that happened
  // to match the next character of the full resource at the exact truncation boundary.
  const tailMatchesAt = (index: number) =>
    isTruncationTailNotice(previewText.slice(index), {
      precededByWhitespace: index === 0 || isWhitespaceAt(previewText, index - 1),
      precededByNewline: index === 0 || hasNewlineBefore(previewText, index),
    });
  if (tailMatchesAt(pi)) return true;
  // Recover when a trailing balanced bracket truncation notice shares a multi-character prefix
  // with the resource at the truncation boundary (e.g. `{"items": [truncated]` vs `{"items": [true,false]}`).
  // Because `pi` only advances across matched non-whitespace characters, `noticeStart <= pi`
  // guarantees 100% of the preview before `noticeStart` matched the resource.
  const trimmedPreview = previewText.trimEnd();
  const trailingNoticeStart = extractTrailingBracketNotice(trimmedPreview);
  if (
    trailingNoticeStart !== undefined &&
    trailingNoticeStart <= pi &&
    trimmedPreview.slice(0, trailingNoticeStart).trim().length > 0
  ) {
    return true;
  }
  let cursor = pi - 1;
  let backtrackedChars = 0;
  while (cursor >= 0 && backtrackedChars < 3 && backtrackedChars + 1 < matched) {
    while (cursor >= 0 && isWhitespaceAt(previewText, cursor)) cursor -= 1;
    if (cursor < 0) break;
    const ch = previewText[cursor];
    backtrackedChars += 1;
    if (ch === "." || ch === "…" || ch === "[" || ch === "(" || ch === "<") {
      if (tailMatchesAt(cursor)) return true;
    } else {
      break;
    }
    cursor -= 1;
  }
  return false;
};

const resourceContentsBytes = (
  contents: McpSchema.ReadResourceResult["contents"],
  cap: number,
): number => {
  let total = 0;
  for (const entry of contents) {
    if ("text" in entry && typeof entry.text === "string") {
      // UTF-8 byte length is always >= UTF-16 code unit length, so avoid encoding oversized text.
      if (entry.text.length > cap - total) return cap + 1;
      total += utf8Encoder.encode(entry.text).byteLength;
    } else if ("blob" in entry && entry.blob instanceof Uint8Array) {
      total += entry.blob.byteLength;
    }
    if (total > cap) return total;
  }
  return total;
};

const formatDroppedSummary = (counts: DroppedBlockCounts): string => {
  const parts: Array<string> = [];
  if (counts.image > 0) parts.push(`${counts.image} ${counts.image === 1 ? "image" : "images"}`);
  if (counts.link > 0) parts.push(`${counts.link} ${counts.link === 1 ? "link" : "links"}`);
  if (counts.resource > 0) {
    parts.push(
      `${counts.resource} ${counts.resource === 1 ? "embedded resource" : "embedded resources"}`,
    );
  }
  if (counts.audio > 0) {
    parts.push(`${counts.audio} ${counts.audio === 1 ? "audio block" : "audio blocks"}`);
  }
  return parts.join(", ");
};

const rawHint = (toolPath: string, isWrite: boolean): string =>
  isWrite ? `note: calling ${toolPath}.$raw(args) re-runs the tool` : `use ${toolPath}.$raw(args)`;

const formatDroppedNote = (
  server: string,
  tool: string,
  counts: DroppedBlockCounts,
  isWrite: boolean,
): string => {
  const toolPath = mcpToolExpr(server, tool);
  return `${toolPath}: also returned ${formatDroppedSummary(counts)}; ${rawHint(toolPath, isWrite)}`;
};

const formatFollowFallbackNote = (input: {
  readonly server: string;
  readonly tool: string;
  readonly uri: string;
  readonly reason: Exclude<FeatureMetrics.McpLinkFollowOutcome, "adopted">;
  readonly canReadResource: boolean;
  readonly otherDropped: DroppedBlockCounts;
  readonly isWrite: boolean;
}): string => {
  const toolPath = mcpToolExpr(input.server, input.tool);
  const serverPath = mcpServerExpr(input.server);
  const displayUri = truncateDisplayUri(input.uri);
  const quotedUri = JSON.stringify(displayUri);
  const uriTruncated = displayUri !== input.uri;
  const parts: Array<string> = [
    input.reason === "skipped"
      ? `${toolPath}: skipped auto-follow for resource_link ${quotedUri}`
      : `${toolPath}: could not auto-follow resource_link ${quotedUri} (${input.reason})`,
  ];
  if (input.canReadResource) {
    parts.push(
      uriTruncated
        ? `read it with ${serverPath}.$resources.read({ uri })`
        : `read it with ${serverPath}.$resources.read({ uri: ${quotedUri} })`,
    );
  }
  const hasOther = hasDroppedBlocks(input.otherDropped);
  if (hasOther) {
    parts.push(`also returned ${formatDroppedSummary(input.otherDropped)}`);
  }
  if (!input.canReadResource || uriTruncated || hasOther) {
    parts.push(rawHint(toolPath, input.isWrite));
  }
  return parts.join("; ");
};

const isTextResource = (
  block: McpSchema.EmbeddedResource,
): block is McpSchema.EmbeddedResource & { readonly resource: McpSchema.TextResourceContents } =>
  "text" in block.resource && typeof block.resource.text === "string";

const textOf = (content: ReadonlyArray<McpSchema.ContentBlock>) => {
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return text.slice(0, graphemeFloor(text, ERROR_TEXT_MAX));
};

/** Scripts get JSON: bytes the schema decoded go back as the base64 the server sent. */
export const jsonNative = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return Base64.encode(value);
  if (Array.isArray(value)) return value.map(jsonNative);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonNative(item)]));
  }
  return value;
};

/** `Retry-After` as delta-seconds or an HTTP-date; absent when it is neither. */
const retryAfterMs = (header: string | undefined, now: number): number | undefined => {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
};

export class UpstreamMcpAdapter extends Context.Service<
  UpstreamMcpAdapter,
  {
    /** Synchronous: a long script keeps resolving its ops after the thread's list expires. */
    readonly op: (threadId: ThreadId, name: string) => OpSpec | undefined;
    /**
     * `op`, listing the server's tools first when its list lacks the name: servers connect on a
     * script's first call, and a tool added since the last listing is found by one re-list.
     */
    readonly resolve: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<OpSpec | undefined, OniError>;
    /** The thread's upstream ops, or one server's, from the last listings. */
    readonly ops: (threadId: ThreadId, server?: string) => ReadonlyArray<OpMeta>;
    /** Explains a missing `mcp.<server>.<tool>` op with closest tool names or available servers. */
    readonly describeMissing?: (
      threadId: ThreadId,
      server: string,
      tool: string,
    ) => Effect.Effect<OniError | undefined>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpAdapter") {}

const splitWords = (name: string): ReadonlySet<string> =>
  new Set(
    name
      .replace(/([a-z])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((word) => word.length > 0),
  );

const levenshtein = (a: string, b: string): number => {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const prev = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, diag + cost);
      diag = prev;
    }
  }
  return dp[b.length]!;
};

const closestToolNames = (query: string, candidates: ReadonlyArray<string>, limit = 5) => {
  const lower = query.toLowerCase();
  const queryWords = splitWords(query);
  return candidates
    .map((name) => {
      const candidateLower = name.toLowerCase();
      const substringScore =
        candidateLower.includes(lower) || lower.includes(candidateLower) ? 100 : 0;
      const candWords = splitWords(name);
      let overlap = 0;
      for (const word of queryWords) {
        if (candWords.has(word)) overlap += 1;
      }
      const distance = levenshtein(lower, candidateLower);
      return { name, substringScore, overlap, distance };
    })
    .toSorted(
      (left, right) =>
        right.substringScore - left.substringScore ||
        right.overlap - left.overlap ||
        left.distance - right.distance ||
        left.name.localeCompare(right.name),
    )
    .slice(0, limit)
    .map((entry) => entry.name);
};

const make = Effect.gen(function* () {
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  const approvals = yield* Effect.serviceOption(HubApprovalRegistry);
  const hub = yield* Effect.serviceOption(HubExecControl);
  const notices = yield* Effect.serviceOption(McpSignInNotices);
  const media = yield* CodeModeMedia;
  const mcpApps = yield* CodeModeMcpApps;

  const failure = (
    code: OniError["code"],
    message: string,
    server: string,
    tool: string,
    extra: { readonly reason?: string; readonly data?: Record<string, unknown> } = {},
  ) =>
    oniError(code, message, {
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      tool: `mcp.${server}.${tool}`,
      data: { server, tool, ...extra.data },
    });

  const mapError = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    error: McpClientError.McpClientError,
  ) {
    const reason = error.reason;
    switch (reason._tag) {
      case "HttpError": {
        if (reason.status === 401) {
          if (Option.isSome(notices)) yield* notices.value.announce(ctx.threadId, server);
          return failure("unavailable", `${server} needs you to sign in again.`, server, tool, {
            reason: "sign_in_required",
          });
        }
        if (reason.status === 429) {
          const wait = retryAfterMs(reason.retryAfter, yield* Clock.currentTimeMillis);
          return failure(
            "rate_limited",
            `${server} is rate limiting calls.`,
            server,
            tool,
            wait === undefined ? {} : { data: { retryAfterMs: wait } },
          );
        }
        return failure("upstream_error", `${server}: ${reason.message}`, server, tool, {
          data: { status: reason.status },
        });
      }
      case "TimeoutError":
        return failure("unavailable", `${server} did not answer in time.`, server, tool, {
          reason: "upstream_timeout",
        });
      case "TransportError":
      case "ClosedError":
        return failure("unavailable", `${server} is unreachable: ${reason.message}`, server, tool, {
          reason: "upstream_unreachable",
        });
      case "ToolError":
        return failure("upstream_error", `${server}/${tool} failed.`, server, tool, {
          data: { text: textOf(reason.result.content) },
        });
      case "InputRequiredError":
        return failure(
          "upstream_error",
          `${server} asked for input where Onicode cannot answer it.`,
          server,
          tool,
          { reason: "unsupported_input_request" },
        );
      default:
        return failure("upstream_error", `${server}: ${reason.message}`, server, tool);
    }
  });

  const failWith = (
    ctx: ExecContext,
    server: string,
    tool: string,
    error: McpClientError.McpClientError,
  ): Effect.Effect<never, OniError> =>
    Effect.flatMap(mapError(ctx, server, tool, error), Effect.fail);

  /** An image type the media store does not keep reaches the script as the server sent it. */
  const imageOf = (ctx: ExecContext, bytes: Uint8Array, mimeType: string) =>
    media.ingestBytes(ctx, bytes, mimeType).pipe(
      Effect.map((ref): ImageRef | undefined => ref),
      Effect.catchIf(
        (error) => error.code === "invalid_arguments",
        () => Effect.undefined,
      ),
    );

  const emitNote = Effect.fnUntraced(function* (note: string) {
    const cell = yield* ScriptCallNote;
    if (cell !== undefined) cell.note = note;
  });

  const recordDroppedBlocks = Effect.fnUntraced(function* (counts: DroppedBlockCounts) {
    if (counts.image > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.codeModeMcpDroppedBlocks,
        { kind: "image" },
        counts.image,
      );
    }
    if (counts.link > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.codeModeMcpDroppedBlocks,
        { kind: "link" },
        counts.link,
      );
    }
    if (counts.resource > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.codeModeMcpDroppedBlocks,
        { kind: "resource" },
        counts.resource,
      );
    }
    if (counts.audio > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.codeModeMcpDroppedBlocks,
        { kind: "audio" },
        counts.audio,
      );
    }
  });

  const readResourceRaw = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    uri: string,
  ) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, RESOURCES_READ, {
        reason: "upstream_unreachable",
      });
    }
    return yield* pool.value
      .readResource(ctx.threadId, server, uri)
      .pipe(Effect.catch((error) => failWith(ctx, server, RESOURCES_READ, error)));
  });

  const canFollowResourceRead = (ctx: ExecContext, server: string): boolean => {
    if (Option.isNone(pool)) return false;
    const readMeta = upstreamOpMeta(
      pool.value.listed(ctx.threadId),
      `mcp.${server}.${RESOURCES_READ}`,
    );
    return readMeta !== undefined && !isOpWithheld(ctx.capabilities(), readMeta);
  };

  /** Depth-1 auto-follow of a truncated preview's `resource_link`. Never throws. */
  const followResourceLink = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    previewText: string,
    uri: string,
  ): Effect.fn.Return<
    | { readonly _tag: "Adopted"; readonly parsed: ReturnType<typeof parseTextValue> }
    | {
        readonly _tag: "Fallback";
        readonly outcome: Exclude<FeatureMetrics.McpLinkFollowOutcome, "adopted" | "skipped">;
      }
  > {
    const attempt = yield* readResourceRaw(ctx, server, uri).pipe(
      Effect.timeoutOption(LINK_FOLLOW_TIMEOUT),
      Effect.result,
    );
    if (attempt._tag === "Failure") {
      const error = attempt.failure;
      const outcome =
        error.code === "result_too_large"
          ? ("too_large" as const)
          : error.reason === "upstream_timeout"
            ? ("timeout" as const)
            : ("read_failed" as const);
      return { _tag: "Fallback", outcome };
    }
    if (Option.isNone(attempt.success)) {
      return { _tag: "Fallback", outcome: "timeout" };
    }
    const contents = attempt.success.value.contents;
    if (resourceContentsBytes(contents, RESOURCE_READ_MAX_BYTES) > RESOURCE_READ_MAX_BYTES) {
      return { _tag: "Fallback", outcome: "too_large" };
    }
    const textParts = contents.flatMap((entry) =>
      "text" in entry && typeof entry.text === "string" ? [entry.text] : [],
    );
    const hasBlobs = contents.some(
      (entry) => "blob" in entry && entry.blob instanceof Uint8Array && entry.blob.byteLength > 0,
    );
    const resourceText = textParts.join("\n");
    if (resourceText.trim().length === 0) {
      return { _tag: "Fallback", outcome: hasBlobs ? "binary_resource" : "empty_resource" };
    }
    if (!matchesResourcePrefix(previewText, resourceText)) {
      return { _tag: "Fallback", outcome: "prefix_mismatch" };
    }
    const parsed = parseTextValue([resourceText]);
    if (!admitReply(parsed.value).admitted) {
      return { _tag: "Fallback", outcome: "too_large" };
    }
    return { _tag: "Adopted", parsed };
  });

  const mapRawResult = Effect.fnUntraced(function* (
    ctx: ExecContext,
    result: McpSchema.CallToolResult,
  ): Effect.fn.Return<RawMcpToolResult, OniError> {
    yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpRawCall, {});
    const images: Array<ImageRef> = [];
    const content: Array<unknown> = [];
    const links: Array<RawMcpResourceLink> = [];
    const textBlocks: Array<McpSchema.TextContent> = [];
    const textResources: Array<string> = [];
    for (const block of result.content) {
      if (block.type === "image") {
        const ref = yield* imageOf(ctx, block.data, block.mimeType);
        if (ref !== undefined) {
          images.push(ref);
          content.push(ref);
        } else {
          content.push(jsonNative(block));
        }
      } else {
        if (block.type === "text") {
          textBlocks.push(block);
        } else if (block.type === "resource_link") {
          links.push({
            uri: block.uri,
            ...(block.name === undefined ? {} : { name: block.name }),
            ...(block.title === undefined ? {} : { title: block.title }),
            ...(block.description === undefined ? {} : { description: block.description }),
            ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
          });
        } else if (block.type === "resource" && isTextResource(block)) {
          textResources.push(block.resource.text);
        }
        content.push(jsonNative(block));
      }
    }
    let value: unknown;
    if (result.structuredContent !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "structured" });
      value = result.structuredContent;
    } else if (textBlocks.length > 0) {
      const parsed = parseTextValue(textBlocks.map((block) => block.text));
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: parsed.shape });
      value = parsed.value;
    } else if (textResources.length > 0) {
      const parsed = parseTextValue(textResources);
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, {
        shape: "resource_text",
      });
      value = parsed.value;
    } else if (images.length > 0) {
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "images" });
      value = images;
    } else {
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "empty" });
      value = null;
    }
    return {
      value,
      content,
      links,
      images,
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: result.structuredContent }),
      ...(result._meta === undefined ? {} : { _meta: result._meta }),
    };
  });

  const mapResult = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    result: McpSchema.CallToolResult,
    options: { readonly raw: boolean; readonly access: OpAccess },
  ) {
    if (result.isError === true) {
      return yield* failure("upstream_error", `${server}/${tool} failed.`, server, tool, {
        data: { text: textOf(result.content) },
      });
    }
    if (options.raw) {
      return yield* mapRawResult(ctx, result);
    }

    const isWrite = options.access !== "read";
    const textBlocks: Array<McpSchema.TextContent> = [];
    const resourceLinks: Array<McpSchema.ResourceLink> = [];
    const textResources: Array<string> = [];
    const imageBlocks: Array<McpSchema.ImageContent> = [];
    let blobResourceCount = 0;
    let audioCount = 0;
    for (const block of result.content) {
      switch (block.type) {
        case "text":
          textBlocks.push(block);
          break;
        case "resource_link":
          resourceLinks.push(block);
          break;
        case "resource":
          if (isTextResource(block)) textResources.push(block.resource.text);
          else blobResourceCount += 1;
          break;
        case "image":
          imageBlocks.push(block);
          break;
        case "audio":
          audioCount += 1;
          break;
      }
    }
    const embeddedResourceCount = textResources.length + blobResourceCount;

    const noteDropped = (counts: DroppedBlockCounts) =>
      hasDroppedBlocks(counts)
        ? recordDroppedBlocks(counts).pipe(
            Effect.andThen(emitNote(formatDroppedNote(server, tool, counts, isWrite))),
          )
        : Effect.void;

    // Rung 1: structuredContent
    if (result.structuredContent !== undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "structured" });
      yield* noteDropped({
        image: imageBlocks.length,
        link: resourceLinks.length,
        resource: embeddedResourceCount,
        audio: audioCount,
      });
      return result.structuredContent;
    }

    // Rung 2: text blocks (with optional depth-1 auto-follow of a single truncated resource_link)
    if (textBlocks.length > 0) {
      const otherDropped: DroppedBlockCounts = {
        image: imageBlocks.length,
        link: 0,
        resource: embeddedResourceCount,
        audio: audioCount,
      };
      if (resourceLinks.length > 0) {
        const textStrings = textBlocks.map((block) => block.text);
        const previewText = textStrings.join("\n");
        const singleLink = resourceLinks.length === 1 ? resourceLinks[0] : undefined;
        const triggered = shouldTriggerResourceLinkFollow(textStrings);
        const isNonHttp = singleLink !== undefined && isFollowableResourceUri(singleLink.uri);
        const canRead = isNonHttp && canFollowResourceRead(ctx, server);

        if (singleLink !== undefined && isNonHttp && triggered && canRead) {
          const followed = yield* followResourceLink(ctx, server, previewText, singleLink.uri);
          if (followed._tag === "Adopted") {
            yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpLinkFollow, {
              outcome: "adopted",
            });
            yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, {
              shape: followed.parsed.shape,
            });
            yield* noteDropped(otherDropped);
            return followed.parsed.value;
          }
          yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpLinkFollow, {
            outcome: followed.outcome,
          });
          const parsed = parseTextValue(textStrings);
          yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, {
            shape: parsed.shape,
          });
          yield* recordDroppedBlocks({ ...otherDropped, link: resourceLinks.length });
          yield* emitNote(
            formatFollowFallbackNote({
              server,
              tool,
              uri: singleLink.uri,
              reason: followed.outcome,
              canReadResource: true,
              otherDropped,
              isWrite,
            }),
          );
          return parsed.value;
        }

        yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpLinkFollow, { outcome: "skipped" });
        const parsed = parseTextValue(textStrings);
        yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, {
          shape: parsed.shape,
        });
        const dropped: DroppedBlockCounts = { ...otherDropped, link: resourceLinks.length };
        if (triggered && singleLink !== undefined) {
          yield* recordDroppedBlocks(dropped);
          yield* emitNote(
            formatFollowFallbackNote({
              server,
              tool,
              uri: singleLink.uri,
              reason: "skipped",
              canReadResource: canRead,
              otherDropped,
              isWrite,
            }),
          );
        } else {
          yield* noteDropped(dropped);
        }
        return parsed.value;
      }

      const parsed = parseTextValue(textBlocks.map((block) => block.text));
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: parsed.shape });
      yield* noteDropped(otherDropped);
      return parsed.value;
    }

    // Rung 3: embedded resource block(s) with text
    if (textResources.length > 0) {
      const parsed = parseTextValue(textResources);
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, {
        shape: "resource_text",
      });
      yield* noteDropped({
        image: imageBlocks.length,
        link: resourceLinks.length,
        resource: blobResourceCount,
        audio: audioCount,
      });
      return parsed.value;
    }

    // Rung 4: image-only blocks (supported mime types -> ImageRef[], always an array)
    if (imageBlocks.length > 0) {
      const supportedImages: Array<ImageRef> = [];
      let unsupportedImageCount = 0;
      for (const block of imageBlocks) {
        const ref = yield* imageOf(ctx, block.data, block.mimeType);
        if (ref !== undefined) supportedImages.push(ref);
        else unsupportedImageCount += 1;
      }
      if (supportedImages.length > 0) {
        yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "images" });
        yield* noteDropped({
          image: unsupportedImageCount,
          link: resourceLinks.length,
          resource: blobResourceCount,
          audio: audioCount,
        });
        return supportedImages;
      }
      // Only unsupported images remained; fall through to Rung 5 without leaking base64.
      yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "empty" });
      yield* noteDropped({
        image: unsupportedImageCount,
        link: resourceLinks.length,
        resource: blobResourceCount,
        audio: audioCount,
      });
      return null;
    }

    // Rung 5: empty / non-value blocks only
    yield* FeatureMetrics.count(FeatureMetrics.codeModeMcpResultShapes, { shape: "empty" });
    yield* noteDropped({
      ...NO_DROPPED_BLOCKS,
      link: resourceLinks.length,
      resource: blobResourceCount,
      audio: audioCount,
    });
    return null;
  });

  /** A tool that declares an MCP App (`_meta.ui.resourceUri`) puts its app on the script's item. */
  const captureApp = (
    ctx: ExecContext,
    server: string,
    tool: string,
    args: unknown,
    result: McpSchema.CallToolResult,
  ): Effect.Effect<void> => {
    if (Option.isNone(pool) || result.isError === true) return Effect.void;
    const listed = pool.value.listed(ctx.threadId).get(server);
    const resourceUri = mcpAppToolResourceUri(
      listed?.tools.find((candidate) => candidate.name === tool)?._meta,
    );
    if (resourceUri === undefined) return Effect.void;
    return pool.value.readResource(ctx.threadId, server, resourceUri).pipe(
      Effect.timeout(MCP_APP_CAPTURE_TIMEOUT),
      Effect.flatMap(({ contents }) =>
        mcpApps.capture(ctx, {
          server,
          tool,
          resourceUri,
          contents: contents.map(jsonNative),
          arguments: args,
          result: jsonNative(result),
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read an MCP app; the call keeps its plain result.", {
          server,
          resourceUri,
          cause,
        }),
      ),
    );
  };

  const call = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    args: unknown,
    options: { readonly raw: boolean; readonly access: OpAccess } = {
      raw: false,
      access: "write",
    },
  ) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, tool, {
        reason: "upstream_unreachable",
      });
    }
    let inputResponses: Record<string, McpSchema.McpInputResponse> | undefined;
    let requestState: string | undefined;
    for (let round = 0; ; round += 1) {
      const attempt = yield* pool.value
        .call({
          threadId: ctx.threadId,
          server,
          tool,
          args,
          ...(inputResponses === undefined ? {} : { inputResponses }),
          ...(requestState === undefined ? {} : { requestState }),
        })
        .pipe(Effect.result);
      if (attempt._tag === "Success") {
        const value = yield* mapResult(ctx, server, tool, attempt.success, options);
        yield* captureApp(ctx, server, tool, args, attempt.success);
        return value;
      }
      const reason = attempt.failure.reason;
      if (reason._tag !== "InputRequiredError" || Option.isNone(approvals)) {
        return yield* failWith(ctx, server, tool, attempt.failure);
      }
      if (round >= INPUT_ROUNDS_MAX) {
        return yield* failure(
          "upstream_error",
          `${server}/${tool} kept asking for input.`,
          server,
          tool,
          { reason: "unsupported_input_request" },
        );
      }
      const requests = Object.entries(reason.result.inputRequests ?? {});
      // Refused in the foreground: a request no card can answer must not move the script first.
      for (const [, request] of requests) {
        const refused = unsupportedInputRequest({ server, tool, request });
        if (refused !== undefined) return yield* refused;
      }
      // Canon 46: a foreground script moves to the background in place before anyone is asked.
      // A call made while another call's detach is still under way waits for that detach too,
      // so its card lands on the script's item.
      if (Option.isSome(hub)) {
        const detached = yield* hub.value
          .detach(ctx.execId, "input_request", { server, tool })
          .pipe(Effect.result);
        if (detached._tag === "Failure") {
          return yield* failure(
            "unavailable",
            `${server}/${tool} asked for input, but too many background scripts are running to wait for it. The script continues; retry the call later.`,
            server,
            tool,
            { reason: "background_full" },
          );
        }
      }
      const answers: Record<string, McpSchema.McpInputResponse> = {};
      const askAll = Effect.forEach(
        requests,
        ([key, request]) =>
          approvals.value
            .ask({
              execId: ctx.execId,
              threadId: ctx.threadId,
              runId: ctx.runId,
              server,
              tool,
              request,
            })
            .pipe(
              Effect.tap((answer) =>
                Effect.sync(() => {
                  answers[key] = answer;
                }),
              ),
            ),
        { discard: true },
      );
      yield* Option.isSome(hub) ? hub.value.waitingOnUser(ctx.execId, askAll) : askAll;
      inputResponses = answers;
      requestState = reason.result.requestState;
    }
  });

  const listResources = Effect.fnUntraced(function* (ctx: ExecContext, server: string) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, RESOURCES_LIST, {
        reason: "upstream_unreachable",
      });
    }
    const resources = yield* pool.value
      .listResources(ctx.threadId, server)
      .pipe(Effect.catch((error) => failWith(ctx, server, RESOURCES_LIST, error)));
    return resources.map(jsonNative);
  });

  const readResource = Effect.fnUntraced(function* (ctx: ExecContext, server: string, uri: string) {
    const result = yield* readResourceRaw(ctx, server, uri);
    return yield* Effect.forEach(result.contents, (entry): Effect.Effect<unknown, OniError> => {
      const blob = "blob" in entry ? entry.blob : undefined;
      const mimeType = entry.mimeType;
      if (blob === undefined || mimeType === undefined || !mimeType.startsWith("image/")) {
        return Effect.succeed(jsonNative(entry));
      }
      return imageOf(ctx, blob, mimeType).pipe(
        Effect.map((image) =>
          image === undefined ? jsonNative(entry) : { uri: entry.uri, mimeType, image },
        ),
      );
    });
  });

  const op = (threadId: ThreadId, name: string): OpSpec | undefined => {
    if (Option.isNone(pool)) return undefined;
    const meta = upstreamOpMeta(pool.value.listed(threadId), name);
    const parsed = parseUpstreamOp(name);
    if (meta === undefined || parsed === undefined) return undefined;
    const { server, tool } = parsed;
    if (tool === RESOURCES_LIST) return { ...meta, run: (ctx) => listResources(ctx, server) };
    if (tool === RESOURCES_READ) {
      // The interpreter decoded `args` with `ReadArgs` before `run`.
      return {
        ...meta,
        run: (ctx, args) => readResource(ctx, server, (args as typeof ReadArgs.Type).uri),
      };
    }
    const unwrapped = unwrapRawTool(tool);
    return {
      ...meta,
      run: (ctx, args) =>
        call(ctx, server, unwrapped.tool, args, { raw: unwrapped.raw, access: meta.access }),
    };
  };

  const resolve = Effect.fn("UpstreamMcpAdapter.resolve")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    const known = op(threadId, name);
    const parsed = parseUpstreamOp(name);
    if (known !== undefined || parsed === undefined || Option.isNone(pool)) return known;
    const { server } = parsed;
    if (!(yield* pool.value.serversForThread(threadId)).includes(server)) return undefined;
    const list = (options?: { readonly refresh: true }) =>
      pool.value.tools(threadId, server, options).pipe(
        Effect.tapError((error) =>
          error.reason._tag === "HttpError" && error.reason.status === 401 && Option.isSome(notices)
            ? notices.value.announce(threadId, server)
            : Effect.void,
        ),
        Effect.mapError((error) => upstreamListingError(server, error)),
      );
    const before = pool.value.listed(threadId).get(server)?.tools;
    const tools = yield* list();
    const listed = op(threadId, name);
    // A cached list may predate the tool; a list fetched just now is current.
    if (listed !== undefined || tools !== before) return listed;
    yield* list({ refresh: true });
    return op(threadId, name);
  });

  const describeMissing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    server: string,
    tool: string,
  ) {
    if (Option.isNone(pool)) return undefined;
    const servers = yield* pool.value.serversForThread(threadId);
    const fullOp = `mcp.${server}.${tool}`;
    const unwrapped = unwrapRawTool(tool);
    if (!servers.includes(server)) {
      const sorted = [...servers].toSorted();
      const suffix =
        sorted.length === 0 ? " No MCP servers are enabled." : ` Servers: ${sorted.join(", ")}.`;
      return oniError("not_found", `No MCP server "${server}" in this thread.${suffix}`, {
        tool: fullOp,
        data: { server, tool: unwrapped.tool },
      });
    }
    const listing = pool.value.listed(threadId).get(server);
    if (listing === undefined) return undefined;
    const names = listing.tools.map((entry) => entry.name).filter((name) => !name.startsWith("$"));
    const closest = closestToolNames(unwrapped.tool, names);
    const hint =
      closest.length > 0
        ? `Closest tools on ${server} (${names.length} total): ${closest.join(", ")}.`
        : `${server} lists ${names.length} tools.`;
    return oniError("not_found", `${server} has no tool "${unwrapped.tool}" in this thread.`, {
      tool: fullOp,
      hint,
      data: { server, tool: unwrapped.tool },
    });
  });

  return UpstreamMcpAdapter.of({
    op,
    resolve,
    ops: (threadId, server) =>
      Option.isNone(pool) ? [] : upstreamOpMetas(pool.value.listed(threadId), server),
    describeMissing,
  });
});

export const layer = Layer.effect(UpstreamMcpAdapter, make);
