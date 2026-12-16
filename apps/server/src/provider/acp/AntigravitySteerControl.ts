// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and O_NOFOLLOW read native session files safely.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { ThreadId } from "@onicode/contracts";
import type {
  AcpNativeMessageDeliveryState,
  AcpSteerNowBackgroundSnapshot,
  AcpSteerNowBeforeCancelResult,
  AcpSteerNowCancelOutcome,
  AcpSteerNowUncertainDelete,
} from "@onicode/provider-acp/server/adapter";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { HubExecControl } from "../../codeMode/HubExecControl.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import { parseAntigravityLocalHttpPort } from "./AntigravityAcpSupport.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_USER_INPUT in agy's native trajectory database.
const USER_INPUT_STEP_TYPE = 14;
const NATIVE_ID = /^[\w-]+$/;
const TRANSCRIPT_CHUNK_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_REMAINDER_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_HEADER_BYTES = 256 * 1024;
const MAX_MESSAGE_PREFIX_BYTES = 4 * 1024;
const MAX_READ_RECEIPTS_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_LOG_PREFIX_BYTES = 256 * 1024;
const MAX_UNDELIVERED_FILES = 256;
const LOCAL_RPC_TIMEOUT_MS = 3_000;
const LOCAL_RPC_TIMEOUT = Duration.millis(LOCAL_RPC_TIMEOUT_MS);
const STEP_INDEX_FIELD = /"step_index"\s*:\s*(\d+)/;
const TYPE_USER_INPUT_FIELD = /"type"\s*:\s*"USER_INPUT"/;
const LARGE_TRANSCRIPT_PAYLOAD_KEY = /"(?:content|thinking|tool_calls|output|result)"\s*:/;
const ALREADY_DELIVERED_ERROR = /already been delivered|not found/i;
const UNIMPLEMENTED_ERROR = /unimplemented/i;

const ACTIVE_STEP_STATUSES: ReadonlySet<string> = new Set([
  "CORTEX_STEP_STATUS_RUNNING",
  "CORTEX_STEP_STATUS_PENDING",
]);
const ANY_OPEN_STEP_STATUSES: ReadonlySet<string> = new Set([
  "CORTEX_STEP_STATUS_RUNNING",
  "CORTEX_STEP_STATUS_PENDING",
  "CORTEX_STEP_STATUS_WAITING",
]);
const GENERATING_PLANNER_STATUSES: ReadonlySet<string> = new Set([
  "CORTEX_STEP_STATUS_GENERATING",
  "CORTEX_STEP_STATUS_RUNNING",
]);
const NON_TOOL_STEP_TYPES: ReadonlySet<string> = new Set([
  "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  "CORTEX_STEP_TYPE_USER_INPUT",
  "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
  "CORTEX_STEP_TYPE_ERROR_MESSAGE",
  "CORTEX_STEP_TYPE_CHECKPOINT",
]);
// Subagent, swarm, schedule, and workflow tools outlive the current step and must not be killed by Send now.
const NON_CANCELLABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "swarm",
  "schedule",
  "run_workflow",
]);

const TranscriptStepLine = Schema.Struct({
  step_index: Schema.Int,
  type: Schema.optionalKey(Schema.String),
});
const decodeTranscriptStepLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(TranscriptStepLine),
);

const UndeliveredMessageRecord = Schema.Struct({
  sender: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
});
const decodeUndeliveredMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(UndeliveredMessageRecord),
);
const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const RunCommandArguments = Schema.Struct({
  IsDaemon: Schema.optionalKey(Schema.Boolean),
});
const decodeRunCommandArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(RunCommandArguments),
);

const TrajectoryStepToolCall = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  argumentsJson: Schema.optionalKey(Schema.String),
});

const TrajectoryStep = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(
    Schema.Struct({
      toolCall: Schema.optionalKey(TrajectoryStepToolCall),
    }),
  ),
});
export type AntigravityTrajectoryStep = typeof TrajectoryStep.Type;

const TrajectoryStepsResponse = Schema.Struct({
  steps: Schema.optionalKey(Schema.Array(TrajectoryStep)),
});

const DeleteAgentMessageBody = Schema.fromJsonString(
  Schema.Struct({
    recipient: Schema.String,
    messageId: Schema.String,
  }),
);
const encodeDeleteAgentMessageBody = Schema.encodeSync(DeleteAgentMessageBody);

export type AntigravitySteerNowAction =
  | { readonly kind: "cancel_steps"; readonly stepIndices: ReadonlyArray<number> }
  | { readonly kind: "interrupt_planner" }
  | { readonly kind: "waiting_for_user" }
  | { readonly kind: "deferred_background" }
  | { readonly kind: "noop" };

const SENDER_USER_HEADER = /"sender"\s*:\s*"user"/;
const TIMESTAMP_HEADER = /"timestamp"\s*:\s*"([^"]+)"/;

function openReadOnlyNoFollow(filePath: string) {
  return NodeFSP.open(filePath, NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0));
}

function readDbMaxStepIndex(databasePath: string): number | undefined {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 0");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    if (!hasSteps) return -1;
    const row = database.prepare("SELECT max(idx) AS idx FROM steps").get();
    return typeof row?.idx === "number" ? row.idx : -1;
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

function readDbUserInputsAfter(
  databasePath: string,
  baselineStepIndex: number,
): number | undefined {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 0");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    if (!hasSteps) return 0;
    const row = database
      .prepare("SELECT count(*) AS count FROM steps WHERE idx > ? AND step_type = ?")
      .get(baselineStepIndex, USER_INPUT_STEP_TYPE);
    return typeof row?.count === "number" ? row.count : undefined;
  } catch {
    return undefined;
  } finally {
    database?.close();
  }
}

function parseUserInputStepIndex(rawLine: string): number | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed.includes('"USER_INPUT"')) return undefined;
  const decoded = Option.getOrUndefined(decodeTranscriptStepLine(trimmed));
  if (decoded !== undefined) {
    return decoded.type === "USER_INPUT" ? decoded.step_index : undefined;
  }
  // Real agy transcript lines put fields like "source" between "step_index" and "type".
  const prefix = trimmed.slice(0, 512);
  const payloadBoundary = LARGE_TRANSCRIPT_PAYLOAD_KEY.exec(prefix);
  const header = payloadBoundary === null ? prefix : prefix.slice(0, payloadBoundary.index);
  if (!TYPE_USER_INPUT_FIELD.test(header)) return undefined;
  const match = STEP_INDEX_FIELD.exec(header);
  if (match?.[1] === undefined) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function readTranscriptTailMaxStepIndex(transcriptPath: string): Promise<
  | {
      readonly maxStepIndex: number;
      readonly size: number;
      readonly dev: number;
      readonly ino: number;
    }
  | undefined
> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await openReadOnlyNoFollow(transcriptPath);
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size === 0) {
      return { maxStepIndex: -1, size: 0, dev: stat.dev, ino: stat.ino };
    }
    let maxStepIndex = -1;
    for (const windowBytes of [64 * 1024, 512 * 1024, 4 * 1024 * 1024]) {
      const start = Math.max(0, stat.size - windowBytes);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim();
        if (!line) continue;
        const decoded = Option.getOrUndefined(decodeTranscriptStepLine(line));
        if (decoded !== undefined) {
          maxStepIndex = decoded.step_index;
          break;
        }
      }
      if (maxStepIndex !== -1 || start === 0) break;
    }
    if (maxStepIndex === -1) return undefined;
    return { maxStepIndex, size: stat.size, dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface AntigravitySteerDeliveryWatcher {
  readonly readDeliveredCount: Effect.Effect<number | undefined>;
  readonly inspectNativeMessageState?: (
    nativeMessageId: string,
  ) => Effect.Effect<AcpNativeMessageDeliveryState>;
  readonly turnStartStepIndex?: number;
}

/**
 * Watches `agy`'s native session transcript (with SQLite fallback) for `USER_INPUT` steps appended
 * after the turn started. `agy` writes each mid-turn steer's `USER_INPUT` step at the exact moment
 * `MessageDeliveryHook` dequeues it for the model, before the next `PLANNER_RESPONSE` begins.
 */
export const watchAntigravitySteerDelivery = Effect.fn("AntigravitySteerControl.watchDelivery")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
    readonly isContinuationTurn: boolean;
  }): Effect.fn.Return<AntigravitySteerDeliveryWatcher> {
    const unavailable: AntigravitySteerDeliveryWatcher = {
      readDeliveredCount: Effect.undefined,
    };
    if (!NATIVE_ID.test(input.sessionId)) return unavailable;

    const transcriptSegments = [
      "antigravity-acp",
      "brain",
      input.sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    ] as const;
    const databaseSegments = ["antigravity-acp", "conversations", `${input.sessionId}.db`] as const;

    const initial = yield* Effect.tryPromise({
      try: async () => {
        const profileRoot = await antigravityProfileRoot(input.profileDirectory);
        if (profileRoot === undefined) return undefined;
        const [transcriptEntry, dbEntry] = await Promise.all([
          antigravityManagedPath(profileRoot, transcriptSegments, "file"),
          antigravityManagedPath(profileRoot, databaseSegments, "file"),
        ]);
        const transcriptTail =
          transcriptEntry === undefined
            ? undefined
            : await readTranscriptTailMaxStepIndex(transcriptEntry.path);
        const dbMax = dbEntry === undefined ? undefined : readDbMaxStepIndex(dbEntry.path);
        // If existing session files could not yield a baseline, fail closed to unavailable so prior
        // turns' USER_INPUTs are never miscounted as deliveries for this turn.
        if (
          (transcriptEntry !== undefined || dbEntry !== undefined) &&
          transcriptTail === undefined &&
          dbMax === undefined
        ) {
          return undefined;
        }
        if (
          dbEntry !== undefined &&
          dbMax === undefined &&
          (transcriptTail === undefined || transcriptTail.maxStepIndex === -1)
        ) {
          return undefined;
        }
        const baselineStepIndex = Math.max(transcriptTail?.maxStepIndex ?? -1, dbMax ?? -1);
        return {
          profileRoot,
          baselineStepIndex,
          allowDbFallback: dbEntry === undefined || dbMax !== undefined,
          readOffset: transcriptTail?.size ?? transcriptEntry?.info.size ?? 0,
          identity:
            transcriptTail !== undefined
              ? { dev: transcriptTail.dev, ino: transcriptTail.ino }
              : transcriptEntry !== undefined
                ? { dev: transcriptEntry.info.dev, ino: transcriptEntry.info.ino }
                : undefined,
        };
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));

    if (initial === undefined) return unavailable;

    const readPermit = yield* Semaphore.make(1);
    const initialPromptUserInputs = input.isContinuationTurn ? 0 : 1;
    const { profileRoot, baselineStepIndex, allowDbFallback } = initial;
    let readOffset = initial.readOffset;
    let identity = initial.identity;
    let remainder = "";
    let discardingOversizedLine = false;
    const seenUserInputSteps = new Set<number>();

    const readDeliveredFromDb = async (): Promise<number | undefined> => {
      if (!allowDbFallback) return undefined;
      const dbEntry = await antigravityManagedPath(profileRoot, databaseSegments, "file");
      if (dbEntry === undefined) return undefined;
      const dbCount = readDbUserInputsAfter(dbEntry.path, baselineStepIndex);
      return dbCount === undefined ? undefined : Math.max(0, dbCount - initialPromptUserInputs);
    };

    const readDeliveredAsync = async (): Promise<number | undefined> => {
      const transcriptEntry = await antigravityManagedPath(profileRoot, transcriptSegments, "file");
      if (transcriptEntry !== undefined) {
        let handle: NodeFSP.FileHandle | undefined;
        let truncatedScan = false;
        try {
          handle = await openReadOnlyNoFollow(transcriptEntry.path);
          const stat = await handle.stat();
          if (!stat.isFile()) return undefined;
          const sameIdentity =
            identity !== undefined && identity.dev === stat.dev && identity.ino === stat.ino;
          if (!sameIdentity || stat.size < readOffset) {
            identity = { dev: stat.dev, ino: stat.ino };
            readOffset = 0;
            remainder = "";
            discardingOversizedLine = false;
            seenUserInputSteps.clear();
          }
          if (stat.size > readOffset) {
            truncatedScan = stat.size - readOffset > MAX_TRANSCRIPT_SCAN_BYTES;
            const toRead = Math.min(stat.size - readOffset, MAX_TRANSCRIPT_SCAN_BYTES);
            let remaining = toRead;
            while (remaining > 0) {
              const chunkSize = Math.min(remaining, TRANSCRIPT_CHUNK_BYTES);
              const buffer = Buffer.allocUnsafe(chunkSize);
              const { bytesRead } = await handle.read(buffer, 0, chunkSize, readOffset);
              if (bytesRead <= 0) break;
              const chunk = buffer.toString("utf8", 0, bytesRead);
              let text = remainder;
              let nextDiscarding = discardingOversizedLine;
              if (nextDiscarding) {
                const newline = chunk.indexOf("\n");
                if (newline === -1) {
                  readOffset += bytesRead;
                  remaining -= bytesRead;
                  continue;
                }
                nextDiscarding = false;
                text = chunk.slice(newline + 1);
              } else {
                text += chunk;
              }
              const lastNewline = text.lastIndexOf("\n");
              if (lastNewline !== -1) {
                const complete = text.slice(0, lastNewline);
                text = text.slice(lastNewline + 1);
                for (const rawLine of complete.split("\n")) {
                  const stepIndex = parseUserInputStepIndex(rawLine);
                  if (stepIndex !== undefined && stepIndex > baselineStepIndex) {
                    seenUserInputSteps.add(stepIndex);
                  }
                }
              }
              if (text.length > MAX_TRANSCRIPT_REMAINDER_BYTES) {
                const stepIndex = parseUserInputStepIndex(text.slice(0, 512));
                if (stepIndex !== undefined && stepIndex > baselineStepIndex) {
                  seenUserInputSteps.add(stepIndex);
                }
                text = "";
                nextDiscarding = true;
              }
              // Commit cursor and partial-line state together per chunk so a later read error cannot split them.
              readOffset += bytesRead;
              remainder = text;
              discardingOversizedLine = nextDiscarding;
              remaining -= bytesRead;
            }
          }
          const transcriptDelivered = Math.max(
            0,
            seenUserInputSteps.size - initialPromptUserInputs,
          );
          if (truncatedScan) {
            const dbDelivered = await readDeliveredFromDb();
            if (dbDelivered !== undefined) return Math.max(transcriptDelivered, dbDelivered);
          }
          return transcriptDelivered;
        } catch {
          // Fall through to SQLite if transcript read failed transiently.
        } finally {
          await handle?.close().catch(() => undefined);
        }
      }

      return await readDeliveredFromDb();
    };

    const messagesSegments = [
      "antigravity-acp",
      "brain",
      input.sessionId,
      ".system_generated",
      "messages",
    ] as const;

    const inspectNativeMessageStateAsync = async (
      nativeMessageId: string,
    ): Promise<AcpNativeMessageDeliveryState> => {
      if (!NATIVE_ID.test(nativeMessageId)) return "unknown";
      const messagesDir = await inspectManagedEntry(profileRoot, messagesSegments, "directory");
      if (messagesDir.status !== "ok") return "unknown";

      const readEntry = await inspectManagedEntry(
        profileRoot,
        [...messagesSegments, "read.json"],
        "file",
      );
      if (readEntry.status === "unavailable") return "unknown";
      if (readEntry.status === "ok") {
        let handle: NodeFSP.FileHandle | undefined;
        try {
          handle = await openReadOnlyNoFollow(readEntry.path);
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_READ_RECEIPTS_BYTES) return "unknown";
          const buffer = Buffer.allocUnsafe(stat.size);
          const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
          const decoded = Option.getOrUndefined(
            decodeReadReceipts(buffer.toString("utf8", 0, bytesRead)),
          );
          if (decoded === undefined) return "unknown";
          if (decoded[nativeMessageId] === true) return "delivered";
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return "unknown";
        } finally {
          await handle?.close().catch(() => undefined);
        }
      }

      const [undeliveredEntry, payloadEntry] = await Promise.all([
        inspectManagedEntry(
          profileRoot,
          [...messagesSegments, "undelivered", nativeMessageId],
          "file",
        ),
        inspectManagedEntry(profileRoot, [...messagesSegments, `${nativeMessageId}.json`], "file"),
      ]);
      if (undeliveredEntry.status === "ok") return "queued";
      if (undeliveredEntry.status === "unavailable" || payloadEntry.status === "unavailable") {
        return "unknown";
      }
      // Delivered messages keep `<id>.json` and record `read.json[id] === true`; only
      // `DeleteAgentMessage` removes both `undelivered/<id>` and `<id>.json` without a receipt.
      if (undeliveredEntry.status === "missing" && payloadEntry.status === "missing") {
        return "deleted";
      }
      return "unknown";
    };

    return {
      turnStartStepIndex: Math.max(0, baselineStepIndex + 1),
      readDeliveredCount: readPermit.withPermit(
        Effect.tryPromise({
          try: readDeliveredAsync,
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined)),
      ),
      inspectNativeMessageState: (nativeMessageId) =>
        readPermit.withPermit(
          Effect.tryPromise({
            try: () => inspectNativeMessageStateAsync(nativeMessageId),
            catch: () => "unknown" as const,
          }).pipe(Effect.orElseSucceed((): AcpNativeMessageDeliveryState => "unknown")),
        ),
    };
  },
);

async function readLocalHttpPortPrefix(logFile: string): Promise<number | undefined> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await openReadOnlyNoFollow(logFile);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    const prefixSize = Math.min(stat.size, MAX_LOCAL_LOG_PREFIX_BYTES);
    const buffer = Buffer.allocUnsafe(prefixSize);
    const { bytesRead } = await handle.read(buffer, 0, prefixSize, 0);
    return parseAntigravityLocalHttpPort(buffer.toString("utf8", 0, bytesRead));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export const readAntigravityLocalHttpPort = Effect.fn("AntigravitySteerControl.readLocalHttpPort")(
  function* (logFile: string) {
    return yield* Effect.tryPromise({
      try: () => readLocalHttpPortPrefix(logFile),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  },
);

function isDaemonRunCommand(argumentsJson: string | undefined): boolean {
  if (argumentsJson === undefined || !argumentsJson.includes("IsDaemon")) return false;
  return Option.getOrUndefined(decodeRunCommandArguments(argumentsJson))?.IsDaemon === true;
}

function isCancellableForegroundStep(
  step: AntigravityTrajectoryStep,
  backgroundToolCallIds: ReadonlySet<string>,
  subagentToolCallIds: ReadonlySet<string>,
): boolean {
  if (step.status === undefined || !ACTIVE_STEP_STATUSES.has(step.status)) return false;
  if (step.type !== undefined && NON_TOOL_STEP_TYPES.has(step.type)) return false;
  const toolCall = step.metadata?.toolCall;
  if (toolCall?.id !== undefined) {
    if (backgroundToolCallIds.has(toolCall.id) || subagentToolCallIds.has(toolCall.id)) {
      return false;
    }
  }
  if (toolCall?.name !== undefined) {
    if (NON_CANCELLABLE_TOOL_NAMES.has(toolCall.name)) return false;
    if (toolCall.name === "run_command" && isDaemonRunCommand(toolCall.argumentsJson)) {
      return false;
    }
  }
  return true;
}

/**
 * Classifies what blocks `agy` from delivering a queued steer right now. Only steps strictly after
 * the latest `PLANNER_RESPONSE` can be foreground blocking tools; earlier active steps belong to
 * background daemons or commands from prior model calls and must stay untouched.
 */
export function selectAntigravitySteerNowAction(input: {
  readonly steps: ReadonlyArray<AntigravityTrajectoryStep>;
  readonly stepOffset?: number;
  readonly hasBackgroundWork: boolean;
  readonly backgroundToolCallIds: ReadonlySet<string>;
  readonly subagentToolCallIds: ReadonlySet<string>;
}): AntigravitySteerNowAction {
  const { steps, hasBackgroundWork, backgroundToolCallIds, subagentToolCallIds } = input;
  const stepOffset = Math.max(0, input.stepOffset ?? 0);
  let lastPlannerIndex = -1;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]?.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      lastPlannerIndex = index;
      break;
    }
  }
  if (lastPlannerIndex === -1) return { kind: "noop" };

  const cancellableIndices: Array<number> = [];
  let hasWaitingStep = false;
  for (let index = lastPlannerIndex + 1; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    if (step.status === "CORTEX_STEP_STATUS_WAITING") {
      hasWaitingStep = true;
      continue;
    }
    if (isCancellableForegroundStep(step, backgroundToolCallIds, subagentToolCallIds)) {
      cancellableIndices.push(stepOffset + index);
    }
  }
  if (cancellableIndices.length > 0) {
    return { kind: "cancel_steps", stepIndices: cancellableIndices };
  }
  if (hasWaitingStep) {
    return { kind: "waiting_for_user" };
  }

  const latestPlanner = steps[lastPlannerIndex];
  if (
    latestPlanner?.status !== undefined &&
    GENERATING_PLANNER_STATUSES.has(latestPlanner.status)
  ) {
    const hasEarlierOpenStep = steps
      .slice(0, lastPlannerIndex)
      .some((step) => step.status !== undefined && ANY_OPEN_STEP_STATUSES.has(step.status));
    return hasBackgroundWork || hasEarlierOpenStep
      ? { kind: "deferred_background" }
      : { kind: "interrupt_planner" };
  }

  return { kind: "noop" };
}

const runLocalRpc = <A, E>(
  port: number,
  method: string,
  payload: unknown,
  handleResponse: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
) =>
  HttpClient.post(
    `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/${method}`,
    {
      headers: { "Connect-Protocol-Version": "1" },
      body: HttpBody.text(JSON.stringify(payload), "application/json"),
    },
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(handleResponse),
    Effect.timeoutOption(LOCAL_RPC_TIMEOUT),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(FetchHttpClient.layer),
  );

const fetchAntigravityTrajectorySteps = Effect.fn("AntigravitySteerControl.fetchTrajectorySteps")(
  function* (port: number, sessionId: string, stepOffset = 0) {
    const normalizedOffset = Math.max(0, Math.trunc(stepOffset));
    const payload = {
      cascadeId: sessionId,
      trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
      ...(normalizedOffset > 0 ? { stepOffset: normalizedOffset } : {}),
    };
    const result = yield* runLocalRpc(
      port,
      "GetCascadeTrajectorySteps",
      payload,
      HttpClientResponse.schemaBodyJson(TrajectoryStepsResponse),
    ).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(result) ? (result.value.steps ?? []) : undefined;
  },
);

const cancelAntigravityCascadeSteps = Effect.fn("AntigravitySteerControl.cancelCascadeSteps")(
  function* (port: number, sessionId: string, stepIndices: ReadonlyArray<number>) {
    if (stepIndices.length === 0) return false;
    const result = yield* runLocalRpc(
      port,
      "CancelCascadeSteps",
      { cascadeId: sessionId, stepIndices: [...stepIndices] },
      () => Effect.succeed(true),
    ).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.contains(result, true);
  },
);

const deleteAntigravityAgentMessage = Effect.fn("AntigravitySteerControl.deleteAgentMessage")(
  function* (
    port: number,
    sessionId: string,
    messageId: string,
    timeout: Duration.Input = LOCAL_RPC_TIMEOUT,
  ): Effect.fn.Return<"deleted" | "rejected" | "error"> {
    const outcome = yield* HttpClient.post(
      `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/DeleteAgentMessage`,
      {
        headers: { "Connect-Protocol-Version": "1" },
        body: HttpBody.text(
          encodeDeleteAgentMessageBody({ recipient: sessionId, messageId }),
          "application/json",
        ),
      },
    ).pipe(
      Effect.flatMap((response) => {
        if (response.status >= 200 && response.status < 300) {
          return Effect.succeed<"deleted" | "rejected" | "error">("deleted");
        }
        return response.text.pipe(
          Effect.orElseSucceed(() => ""),
          Effect.map((body): "deleted" | "rejected" | "error" => {
            if (response.status === 501 || UNIMPLEMENTED_ERROR.test(body)) return "error";
            // agy 1.5.27 returns HTTP 500 with "message has already been delivered" on race.
            if (
              ALREADY_DELIVERED_ERROR.test(body) ||
              response.status === 404 ||
              response.status === 409
            ) {
              return "rejected";
            }
            return "error";
          }),
        );
      }),
      Effect.timeoutOption(timeout),
      Effect.map((result): "deleted" | "rejected" | "error" =>
        Option.isSome(result) ? result.value : "error",
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
      Effect.orElseSucceed((): "deleted" | "rejected" | "error" => "error"),
    );
    return outcome;
  },
);

async function inspectManagedEntry(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<
  | { readonly status: "ok"; readonly path: string }
  | { readonly status: "missing" }
  | { readonly status: "unavailable" }
> {
  let current = profileRoot;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    let info: NodeFS.Stats;
    try {
      info = await NodeFSP.lstat(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT"
        ? { status: "missing" }
        : { status: "unavailable" };
    }
    const expectFile = kind === "file" && index === segments.length - 1;
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return { status: "unavailable" };
    }
  }
  const real = await NodeFSP.realpath(current).catch(() => undefined);
  return real === current ? { status: "ok", path: current } : { status: "unavailable" };
}

async function readUndeliveredUserMessageMeta(
  filePath: string,
): Promise<
  | { readonly status: "ok"; readonly isUser: boolean; readonly timestampMs: number }
  | { readonly status: "missing" }
  | { readonly status: "unavailable" }
> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await openReadOnlyNoFollow(filePath);
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: "unavailable" };
    if (stat.size <= MAX_MESSAGE_HEADER_BYTES) {
      const buffer = Buffer.allocUnsafe(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
      const decoded = Option.getOrUndefined(
        decodeUndeliveredMessage(buffer.toString("utf8", 0, bytesRead)),
      );
      if (decoded === undefined) return { status: "unavailable" };
      const parsedTime =
        decoded.timestamp === undefined ? Number.NaN : Date.parse(decoded.timestamp);
      return {
        status: "ok",
        isUser: decoded.sender === "user",
        timestampMs: Number.isNaN(parsedTime) ? 0 : parsedTime,
      };
    }
    const prefixSize = Math.min(stat.size, MAX_MESSAGE_PREFIX_BYTES);
    const buffer = Buffer.allocUnsafe(prefixSize);
    const { bytesRead } = await handle.read(buffer, 0, prefixSize, 0);
    const raw = buffer.toString("utf8", 0, bytesRead);
    const payloadIndex = raw.indexOf('"stepPayload"');
    const header = payloadIndex === -1 ? raw : raw.slice(0, payloadIndex);
    const timestampMatch = TIMESTAMP_HEADER.exec(header)?.[1];
    const parsedTime = timestampMatch === undefined ? Number.NaN : Date.parse(timestampMatch);
    return {
      status: "ok",
      isUser: SENDER_USER_HEADER.test(header),
      timestampMs: Number.isNaN(parsedTime) ? 0 : parsedTime,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "missing" }
      : { status: "unavailable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function listUndeliveredUserMessageIds(
  profileDirectory: string,
  sessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  if (!NATIVE_ID.test(sessionId)) return undefined;
  const profileRoot = await antigravityProfileRoot(profileDirectory);
  if (profileRoot === undefined) return undefined;
  const messagesSegments = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const undeliveredEntry = await inspectManagedEntry(
    profileRoot,
    [...messagesSegments, "undelivered"],
    "directory",
  );
  if (undeliveredEntry.status === "missing") return [];
  if (undeliveredEntry.status === "unavailable") return undefined;
  let names: ReadonlyArray<string>;
  try {
    names = await NodeFSP.readdir(undeliveredEntry.path);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : undefined;
  }
  if (names.length === 0) return [];
  if (names.length > MAX_UNDELIVERED_FILES) return undefined;

  const userMessages: Array<{ readonly id: string; readonly timestampMs: number }> = [];
  for (const name of names) {
    if (!NATIVE_ID.test(name)) continue;
    const messageEntry = await inspectManagedEntry(
      profileRoot,
      [...messagesSegments, `${name}.json`],
      "file",
    );
    if (messageEntry.status === "missing") continue;
    if (messageEntry.status === "unavailable") return undefined;
    const meta = await readUndeliveredUserMessageMeta(messageEntry.path);
    if (meta.status === "missing") continue;
    if (meta.status === "unavailable") return undefined;
    if (meta.isUser) {
      userMessages.push({ id: name, timestampMs: meta.timestampMs });
    }
  }
  // Oldest first matches agy's DeliverMessages order so an active delivery races on the first delete.
  userMessages.sort((left, right) => left.timestampMs - right.timestampMs);
  return userMessages.map((entry) => entry.id);
}

export interface AntigravityDeleteUndeliveredResult {
  readonly status: "deleted" | "already_delivered" | "unavailable";
  readonly totalFound: number;
  readonly deletedIndices: ReadonlyArray<number>;
  readonly uncertainDeletes?: ReadonlyArray<AcpSteerNowUncertainDelete>;
}

/**
 * Deletes undelivered user steers from `agy`'s inbox before interrupting an active planner step.
 * `agy`'s `FileStore.Delete` fails if a message was already dequeued, preventing double delivery.
 */
const deleteAntigravityUndeliveredUserSteers = Effect.fn(
  "AntigravitySteerControl.deleteUndeliveredUserSteers",
)(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly port: number;
  readonly expectedCount?: number;
}): Effect.fn.Return<AntigravityDeleteUndeliveredResult> {
  const messageIds = yield* Effect.tryPromise({
    try: () => listUndeliveredUserMessageIds(input.profileDirectory, input.sessionId),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> | undefined => undefined));
  if (messageIds === undefined) {
    return { status: "unavailable", totalFound: 0, deletedIndices: [] };
  }
  if (messageIds.length === 0) {
    return { status: "already_delivered", totalFound: 0, deletedIndices: [] };
  }
  // Abort before deleting anything if the inbox does not match our frozen in-flight steer groups
  // (e.g. an untracked steer or a newly dispatched steer not yet written to disk).
  if (input.expectedCount !== undefined && messageIds.length !== input.expectedCount) {
    return { status: "unavailable", totalFound: messageIds.length, deletedIndices: [] };
  }
  const deletedIndices: Array<number> = [];
  const uncertainDeletes: Array<AcpSteerNowUncertainDelete> = [];
  const batchDeadlineMs = (yield* Clock.currentTimeMillis) + LOCAL_RPC_TIMEOUT_MS;
  for (let index = 0; index < messageIds.length; index += 1) {
    const remainingMs = batchDeadlineMs - (yield* Clock.currentTimeMillis);
    if (remainingMs <= 0) {
      if (deletedIndices.length === 0) {
        return {
          status: "unavailable",
          totalFound: messageIds.length,
          deletedIndices: [],
          ...(uncertainDeletes.length > 0 ? { uncertainDeletes } : {}),
        };
      }
      break;
    }
    const messageId = messageIds[index]!;
    const result = yield* deleteAntigravityAgentMessage(
      input.port,
      input.sessionId,
      messageId,
      Duration.millis(remainingMs),
    );
    if (result === "deleted") {
      deletedIndices.push(index);
    } else {
      if (result === "error") uncertainDeletes.push({ index, nativeMessageId: messageId });
      if (deletedIndices.length === 0) {
        return {
          status: uncertainDeletes.length > 0 ? "unavailable" : "already_delivered",
          totalFound: messageIds.length,
          deletedIndices: [],
          ...(uncertainDeletes.length > 0 ? { uncertainDeletes } : {}),
        };
      }
      // Stop on the first ambiguous failure so Send now does not stall the settlement gate
      // across multiple timeouts; leave remaining inbox entries untouched.
      if (result === "error") {
        break;
      }
    }
  }
  return {
    status: "deleted",
    totalFound: messageIds.length,
    deletedIndices,
    ...(uncertainDeletes.length > 0 ? { uncertainDeletes } : {}),
  };
});

export const performAntigravitySteerNow = Effect.fn("AntigravitySteerControl.steerNow")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sessionId: string;
    readonly profileDirectory: string | undefined;
    readonly turnStartStepIndex?: number | undefined;
    readonly getHttpPort: Effect.Effect<number | undefined>;
    readonly getBackgroundState: Effect.Effect<AcpSteerNowBackgroundSnapshot>;
    readonly hubExecControl?: Pick<
      HubExecControl["Service"],
      "hasForegroundExec" | "stopForeground"
    >;
    readonly cancelPromptAndResendPendingSteers: (
      beforeCancel: (expectedInboxCount: number) => Effect.Effect<AcpSteerNowBeforeCancelResult>,
    ) => Effect.Effect<AcpSteerNowCancelOutcome>;
  }) {
    if (input.hubExecControl !== undefined) {
      const hadForegroundExec = yield* input.hubExecControl.hasForegroundExec(input.threadId);
      yield* input.hubExecControl.stopForeground(input.threadId, "steer_now");
      if (hadForegroundExec) {
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: "stopped_run_code",
        });
        return;
      }
    }

    const port = yield* input.getHttpPort;
    if (port === undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
        outcome: "unavailable",
      });
      return;
    }

    const stepOffset = Math.max(0, input.turnStartStepIndex ?? 0);
    const steps = yield* fetchAntigravityTrajectorySteps(port, input.sessionId, stepOffset);
    if (steps === undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
        outcome: "unavailable",
      });
      return;
    }

    const background = yield* input.getBackgroundState;
    if (background.hasPendingUserRequest === true) {
      yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
        outcome: "deferred_waiting",
      });
      return;
    }
    const action = selectAntigravitySteerNowAction({
      steps,
      stepOffset,
      hasBackgroundWork: background.hasBackgroundWork,
      backgroundToolCallIds: background.backgroundToolCallIds,
      subagentToolCallIds: background.subagentToolCallIds,
    });

    switch (action.kind) {
      case "cancel_steps": {
        const cancelled = yield* cancelAntigravityCascadeSteps(
          port,
          input.sessionId,
          action.stepIndices,
        );
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: cancelled ? "cancelled_steps" : "unavailable",
        });
        return;
      }
      case "interrupt_planner": {
        if (input.profileDirectory === undefined) {
          yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
            outcome: "unavailable",
          });
          return;
        }
        const profileDirectory = input.profileDirectory;
        let recheckMetricOutcome:
          | "cancelled_steps"
          | "deferred_waiting"
          | "deferred_background"
          | "unavailable"
          | undefined;
        const outcome = yield* input.cancelPromptAndResendPendingSteers((expectedInboxCount) =>
          Effect.gen(function* () {
            const deletion = yield* deleteAntigravityUndeliveredUserSteers({
              profileDirectory,
              sessionId: input.sessionId,
              port,
              expectedCount: expectedInboxCount,
            });
            if (deletion.status !== "deleted") {
              return {
                status: deletion.status,
                ...(deletion.uncertainDeletes === undefined
                  ? {}
                  : { uncertainDeletes: deletion.uncertainDeletes }),
              } as const;
            }
            const partialDelete = deletion.deletedIndices.length < deletion.totalFound;
            return {
              status: "proceed" as const,
              deletedSelection: {
                totalFound: deletion.totalFound,
                deletedIndices: deletion.deletedIndices,
              },
              ...(deletion.uncertainDeletes === undefined
                ? {}
                : { uncertainDeletes: deletion.uncertainDeletes }),
              ...(partialDelete ? { skipCancel: true } : {}),
              // Untraced: runs inside AntigravitySteerControl.steerNow's span.
              confirmBeforeCancel: Effect.fnUntraced(function* () {
                const latestSteps = yield* fetchAntigravityTrajectorySteps(
                  port,
                  input.sessionId,
                  stepOffset,
                );
                if (latestSteps === undefined) {
                  recheckMetricOutcome = "unavailable";
                  return false;
                }
                // Read adapter background + open user-request state after the HTTP fetch so an
                // intervening permission card or detached task prevents session/cancel.
                const latestBg = yield* input.getBackgroundState;
                if (latestBg.hasPendingUserRequest === true) {
                  recheckMetricOutcome = "deferred_waiting";
                  return false;
                }
                if (latestBg.hasBackgroundWork) {
                  recheckMetricOutcome = "deferred_background";
                  return false;
                }
                const latestAction = selectAntigravitySteerNowAction({
                  steps: latestSteps,
                  stepOffset,
                  hasBackgroundWork: latestBg.hasBackgroundWork,
                  backgroundToolCallIds: latestBg.backgroundToolCallIds,
                  subagentToolCallIds: latestBg.subagentToolCallIds,
                });
                if (latestAction.kind === "cancel_steps") {
                  const cancelled = yield* cancelAntigravityCascadeSteps(
                    port,
                    input.sessionId,
                    latestAction.stepIndices,
                  );
                  recheckMetricOutcome = cancelled ? "cancelled_steps" : "unavailable";
                  return false;
                }
                if (latestAction.kind === "waiting_for_user") {
                  recheckMetricOutcome = "deferred_waiting";
                  return false;
                }
                if (latestAction.kind === "deferred_background") {
                  recheckMetricOutcome = "deferred_background";
                  return false;
                }
                if (latestAction.kind === "noop") {
                  recheckMetricOutcome = "unavailable";
                  return false;
                }
                return true;
              }),
            };
          }),
        );
        const metricOutcome =
          recheckMetricOutcome ?? (outcome === "interrupted" ? "interrupted_planner" : outcome);
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: metricOutcome,
        });
        return;
      }
      case "waiting_for_user": {
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: "deferred_waiting",
        });
        return;
      }
      case "deferred_background": {
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: "deferred_background",
        });
        return;
      }
      case "noop": {
        yield* FeatureMetrics.count(FeatureMetrics.antigravitySteerNow, {
          outcome: "unavailable",
        });
        return;
      }
    }
  },
);
