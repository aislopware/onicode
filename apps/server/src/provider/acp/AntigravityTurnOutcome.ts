// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@onicode/contracts";
import {
  ACP_PERMISSION_DENIED_MAX_RESUMES,
  ACP_PERMISSION_DENIED_TURN_ABORT_CODE,
  acpPermissionDeniedResumePrompt,
} from "@onicode/provider-acp/server/adapter";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityPlannerStepHasToolCalls } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { ANTIGRAVITY_CORRUPTED_MEDIA_CODE, isCorruptedMediaErrorText } from "../corruptedMedia.ts";

// CORTEX_STEP_TYPE_USER_INPUT: the user's prompt was persisted in the trajectory.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// CORTEX_STEP_STATUS_ERROR: failed tool call (including permission denial).
const ERROR_STEP_STATUS = 7;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const MAX_TRAILING_PERMISSION_STEPS = 16;
const PERMISSION_DENIED_PREFIX = "permission check failed for ";
const PERMISSION_DENIED_SUFFIX = ": user denied permission";
const MAX_PERMISSION_DENIED_SPAN = 4_096;
// Match AntigravityChildWork's per-step cap when inspecting a planner response for tool calls.
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const CAPACITY_REASON = /\b(MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED)\b/;
const ANTIGRAVITY_CAPACITY_MAX_RETRIES = 5;
const ANTIGRAVITY_NETWORK_MAX_RETRIES = 5;
// Claude and Gemini reject a saved thinking/thought block without a valid signature. It sits in
// the native history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const GEMINI_INVALID_THOUGHT_SIGNATURE =
  /\b(?:corrupted|invalid|missing|malformed)\s+(?:a\s+)?thought[_\s]signature\b|\bthought[_\s]signature\b[^\n]{0,80}\b(?:corrupted|invalid|missing|required|mismatch)\b/i;
const UNKNOWN_MODEL_KEY =
  /\bunknown model key\b|\b(?:unknown|unsupported|invalid)\s+model\b[^\n]{0,60}\bMODEL_PLACEHOLDER_[A-Z0-9_]+\b/i;
// Gemini refuses the whole request for one tool whose declaration it cannot read, such as an
// array schema without `items`.
const REJECTED_TOOL_DECLARATION =
  /\bGenerateContentRequest\.tools\[\d+\]\.function_declarations\[\d+\]/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly sawModelProgress: boolean;
  readonly promptReceived: boolean;
  readonly promptAbsent: boolean;
  readonly permissionDeniedAbort: boolean;
  readonly plannerFinal: boolean;
}

function hasPermissionDeniedToolError(text: string): boolean {
  let from = 0;
  while (true) {
    const start = text.indexOf(PERMISSION_DENIED_PREFIX, from);
    if (start === -1) return false;
    const afterPrefix = start + PERMISSION_DENIED_PREFIX.length;
    const end = text.indexOf(PERMISSION_DENIED_SUFFIX, afterPrefix);
    if (end === -1) return false;
    if (end - afterPrefix <= MAX_PERMISSION_DENIED_SPAN) return true;
    from = afterPrefix;
  }
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (
    index: number,
    turnStartIndex: number,
    requiredUserInputs: number,
    requiredTurnUserInputs: number,
  ) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasFormat = columns.has("step_format");
    const row = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           ${hasFormat ? "step_format" : "NULL"} AS format,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const status = typeof row.status === "number" ? row.status : null;
    // A DONE planner step with tool calls still expects tool execution, not turn completion.
    let plannerFinal = row.type === PLANNER_RESPONSE_STEP_TYPE && status === DONE_STEP_STATUS;
    // A steer's reply only counts once agy has read every expected steer prompt.
    if (plannerFinal && (requiredUserInputs > 0 || requiredTurnUserInputs > 0)) {
      const countUserInputsAfter = (afterIndex: number) => {
        if (typeof row.idx !== "number") return 0;
        const count = database
          .prepare(
            "SELECT count(*) AS count FROM steps WHERE idx > ? AND idx < ? AND step_type = ?",
          )
          .get(afterIndex, row.idx, USER_INPUT_STEP_TYPE)?.count;
        return typeof count === "number" ? count : 0;
      };
      if (requiredUserInputs > 0 && countUserInputsAfter(index) < requiredUserInputs) {
        plannerFinal = false;
      }
      if (
        plannerFinal &&
        requiredTurnUserInputs > 0 &&
        countUserInputsAfter(turnStartIndex) < requiredTurnUserInputs
      ) {
        plannerFinal = false;
      }
    }
    if (plannerFinal && hasFormat) {
      if (row.format !== 0 || typeof row.idx !== "number") {
        plannerFinal = false;
      } else {
        const full = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
          )
          .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
        plannerFinal =
          full?.payload instanceof Uint8Array &&
          antigravityPlannerStepHasToolCalls(full.payload) === false;
      }
    }
    // Turn-wide: a 404 after the model answered earlier in the turn is transient, not an unknown model.
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    // Prompt-scoped: receipt and model progress are checked only in this prompt's trajectory window.
    const sawModelProgress =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(index, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    const hasUserInput =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(index, USER_INPUT_STEP_TYPE) !== undefined;
    const promptReceived = sawModelProgress || hasUserInput;
    const hasNonErrorStep =
      promptReceived ||
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type != ? LIMIT 1")
        .get(index, ERROR_STEP_TYPE) !== undefined;
    const promptAbsent = !hasNonErrorStep;
    let permissionDeniedAbort = false;
    if (hasStatus && row.type !== ERROR_STEP_TYPE && row.type !== PLANNER_RESPONSE_STEP_TYPE) {
      const lastPlanner = database
        .prepare("SELECT max(idx) AS idx FROM steps WHERE idx > ? AND step_type = ?")
        .get(index, PLANNER_RESPONSE_STEP_TYPE)?.idx;
      const tailStart = typeof lastPlanner === "number" ? lastPlanner : index;
      const trailingSteps = database
        .prepare(
          `SELECT substr(step_payload, 1, ?) AS head,
             CASE WHEN length(step_payload) > ? THEN substr(step_payload, -?) ELSE NULL END AS tail
           FROM steps
           WHERE idx > ? AND status = ${ERROR_STEP_STATUS}
           ORDER BY idx DESC LIMIT ?`,
        )
        .all(
          MAX_ERROR_PAYLOAD_BYTES,
          MAX_ERROR_PAYLOAD_BYTES,
          MAX_ERROR_PAYLOAD_BYTES,
          tailStart,
          MAX_TRAILING_PERMISSION_STEPS,
        );
      const decoder = new TextDecoder();
      permissionDeniedAbort = trailingSteps.some(
        (entry) =>
          (entry.head instanceof Uint8Array &&
            hasPermissionDeniedToolError(decoder.decode(entry.head))) ||
          (entry.tail instanceof Uint8Array &&
            hasPermissionDeniedToolError(decoder.decode(entry.tail))),
      );
    }
    return {
      type: row.type,
      status,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
      sawModelProgress,
      promptReceived,
      promptAbsent,
      permissionDeniedAbort,
      plannerFinal,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
      readonly maxResumes?: number;
      readonly retryDelayMs?: number | null;
      readonly sawModelProgress?: boolean;
      readonly unknownPromptDelivery?: boolean;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // agy aborts the turn with end_turn after a denied permission instead of letting the model reply.
  if (
    errorText === undefined &&
    stopReason !== "refusal" &&
    stopReason !== "cancelled" &&
    stopReason !== "error" &&
    step?.permissionDeniedAbort === true
  ) {
    return {
      failure: makeProviderFailure({
        class: "permission_error",
        message: "Antigravity stopped this turn after a tool permission was denied.",
        code: ACP_PERMISSION_DENIED_TURN_ABORT_CODE,
        retryable: false,
      }),
      threadDisposition: "reusable",
      resumeWith: acpPermissionDeniedResumePrompt("policy"),
      maxResumes: ACP_PERMISSION_DENIED_MAX_RESUMES,
      retryDelayMs: null,
    };
  }
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, now) ?? null,
        limitKind: "quota",
      }),
    );
  }
  const isBadRequestApiError =
    apiError === null ||
    apiError[1] === "400" ||
    apiError[3] === "INVALID_ARGUMENT" ||
    /\binvalid_request_error\b/.test(text);
  if (
    INVALID_THINKING_SIGNATURE.test(text) ||
    (isBadRequestApiError && GEMINI_INVALID_THOUGHT_SIGNATURE.test(text))
  ) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  if (
    isCorruptedMediaErrorText(text) &&
    (apiError?.[1] === "400" ||
      apiError?.[3] === "INVALID_ARGUMENT" ||
      /\binvalid_request_error\b/.test(text))
  ) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity rejected corrupted or malformed media in this session. Send another message to continue in a fresh session with this thread's context.",
        code: ANTIGRAVITY_CORRUPTED_MEDIA_CODE,
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  if (REJECTED_TOOL_DECLARATION.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: `Gemini rejected an MCP tool's input schema: ${apiError?.[2]?.trim() ?? REJECTED_TOOL_DECLARATION.exec(text)![0]}`,
        code: "INVALID_TOOL_SCHEMA",
        retryable: false,
      }),
    );
  }
  const isTransportWrappedApiError =
    apiError === null ||
    Number(apiError[1]) >= 500 ||
    apiError[3] === "INTERNAL" ||
    apiError[3] === "UNAVAILABLE";
  if (isTransportWrappedApiError) {
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      const failure = makeProviderFailure({
        class: "transport_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        code: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        retryable: true,
      });
      if (step?.promptReceived === true) {
        return {
          failure,
          threadDisposition: "reusable",
          resumeWith: "continue",
          maxResumes: ANTIGRAVITY_NETWORK_MAX_RETRIES,
          ...(step.sawModelProgress ? { sawModelProgress: true } : {}),
        };
      }
      if (step?.promptAbsent === true) {
        return {
          failure,
          threadDisposition: "reusable",
          resumeWith: "resend",
          maxResumes: ANTIGRAVITY_NETWORK_MAX_RETRIES,
        };
      }
      return {
        ...reusable(failure),
        unknownPromptDelivery: true,
      };
    }
  }
  const capacityReason = CAPACITY_REASON.exec(text)?.[1];
  const isModelRejectionApiError =
    isBadRequestApiError || apiError?.[1] === "404" || apiError?.[3] === "NOT_FOUND";
  if (capacityReason === undefined && isModelRejectionApiError && UNKNOWN_MODEL_KEY.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message:
          apiError?.[2]?.trim() ||
          "Antigravity rejected the selected model key. Pick another model and retry.",
        code: "UNKNOWN_MODEL",
        retryable: false,
      }),
    );
  }
  if (apiError === null) {
    const failure = makeProviderFailure({
      class: "provider_error",
      message: "Antigravity stopped this turn because of an error.",
      ...(capacityReason === undefined ? {} : { code: capacityReason, retryable: true }),
    });
    return capacityReason === undefined
      ? reusable(failure)
      : {
          failure,
          threadDisposition: "reusable",
          resumeWith: "continue",
          maxResumes: ANTIGRAVITY_CAPACITY_MAX_RETRIES,
        };
  }
  const [, httpStatus, message, status] = apiError;
  const capacityOverloaded =
    capacityReason !== undefined || httpStatus === "503" || status === "UNAVAILABLE";
  const rateLimited =
    !capacityOverloaded && (httpStatus === "429" || status === "RESOURCE_EXHAUSTED");
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const hasQuotaResetHint =
    RESET_TIMESTAMP.test(text) || RESET_DELAY.test(text) || RESETS_IN.test(text);
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: capacityReason ?? status ?? null,
    retryable: rateLimited || capacityOverloaded || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
    ...(rateLimited ? { limitKind: hasQuotaResetHint ? "quota" : "throttle" } : {}),
  });
  if (capacityOverloaded) {
    return {
      failure,
      threadDisposition: "reusable",
      resumeWith: "continue",
      maxResumes: ANTIGRAVITY_CAPACITY_MAX_RETRIES,
    };
  }
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: {
    readonly retired?: boolean;
    readonly expectedUserInputs?: number;
    readonly expectedTurnUserInputs?: number;
  },
) => Effect.Effect<ReturnType<typeof turnFailure> | "completed">;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
}

// Where each check's prompt started, so a prompt-steer can read the whole turn.
const promptBaselines = new WeakMap<PromptOutcomeCheck, PromptBaseline>();

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  turnStart?: PromptOutcomeCheck,
) {
  const typedOnly: PromptOutcomeCheck = (result) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const turnBaseline = turnStart === undefined ? undefined : promptBaselines.get(turnStart);
  const hasTurnBaseline =
    turnBaseline !== undefined &&
    turnBaseline.root === before.root &&
    turnBaseline.sessionId === sessionId &&
    turnBaseline.startIndex <= startIndex &&
    (turnBaseline.identity === undefined ||
      (before.identity !== undefined &&
        turnBaseline.identity.dev === before.identity.dev &&
        turnBaseline.identity.ino === before.identity.ino));
  const turnStartIndex = hasTurnBaseline ? turnBaseline.startIndex : startIndex;
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: {
      readonly retired?: boolean;
      readonly expectedUserInputs?: number;
      readonly expectedTurnUserInputs?: number;
    },
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const requiredUserInputs =
      options?.expectedUserInputs !== undefined
        ? Math.max(0, options.expectedUserInputs)
        : turnStart !== undefined
          ? 1
          : 0;
    const requiredTurnUserInputs =
      options?.expectedTurnUserInputs !== undefined && (turnStart === undefined || hasTurnBaseline)
        ? Math.max(0, options.expectedTurnUserInputs)
        : 0;
    const step = sameFile
      ? yield* readSteps(
          after.path,
          lastStepAfter(startIndex, turnStartIndex, requiredUserInputs, requiredTurnUserInputs),
        ).pipe(
          Effect.tapError(() =>
            Effect.logWarning("Could not read the Antigravity session log after the prompt."),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    // A retired prompt's check runs long after the error, so a relative delay has no anchor.
    const retired = options?.retired === true;
    const now = retired ? undefined : yield* DateTime.now;
    const failure = turnFailure(result.stopReason, step, now);
    // The reply finished but session/prompt never answered.
    const finished = retired && failure === undefined && step?.plannerFinal === true;
    return finished ? ("completed" as const) : failure;
  });
  promptBaselines.set(check, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});
