import {
  type ChatAttachment,
  CommandId,
  type ExecId,
  MessageId,
  NodeId,
  oniError,
  type OniError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type RunCodeEnvelope,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import { MAX_TOOL_OUTPUT_IMAGES } from "@onicode/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/** The wake is a prompt, not a tool result, so it may carry more than an MCP reply. */
export const WAKE_RESULT_MAX_BYTES = 32 * 1024;
export const PROGRESS_REFRESH_MS = 30_000;
const TITLE_MAX_CHARS = 60;

export interface CodeExecStart {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly execId: ExecId;
  readonly code: string;
  /** Waiting for a background slot or memory. */
  readonly queued: boolean;
}

export type CodeExecProgress = "pending" | "running" | "waiting";

export interface CodeExecEnd {
  readonly status: "completed" | "failed" | "cancelled";
  readonly envelope?: RunCodeEnvelope | undefined;
  readonly callCount: number;
  /** The exec read untrusted content: its wake names the spill and carries nothing else. */
  readonly tainted: boolean;
  /** Writes the final result to the exec's spill file. */
  readonly spill: (value: unknown) => Effect.Effect<{ readonly path: string }, OniError>;
}

interface Recorded {
  readonly start: CodeExecStart;
  readonly title: string;
  readonly startedAt: number;
  readonly turnItemId: TurnItemId;
  readonly nodeId: NodeId;
  status: CodeExecProgress;
  callCount: number;
  refreshedAt: number;
  writes: number;
}

export class CodeExecRecorder extends Context.Service<
  CodeExecRecorder,
  {
    /** Creates the exec's `exec:` item in the run that launched it; fails when it could not. */
    readonly started: (input: CodeExecStart) => Effect.Effect<void, OniError>;
    /** State changes at once; call-count refreshes at most every 30 s. */
    readonly progress: (
      execId: ExecId,
      update: { readonly status?: CodeExecProgress; readonly callCount: number },
    ) => Effect.Effect<void>;
    /** Ends the item; a completed or failed exec wakes the thread, a cancelled one does not. */
    readonly ended: (execId: ExecId, end: CodeExecEnd) => Effect.Effect<void>;
    /** Drops an exec whose item someone else ended or removed. */
    readonly forget: (execId: ExecId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeExecRecorder") {}

/** `Script: <first comment line or first 60 chars>`. */
export const codeExecTitle = (code: string): string => {
  const firstLine = code
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const comment = firstLine?.match(/^(?:\/\/+|\/\*+|\*)\s*(.*?)\s*(?:\*\/)?$/)?.[1];
  const text = (comment !== undefined && comment.length > 0 ? comment : code.trim()).replace(
    /\s+/g,
    " ",
  );
  const short = text.length > TITLE_MAX_CHARS ? `${text.slice(0, TITLE_MAX_CHARS - 1)}…` : text;
  return `Script: ${short.length > 0 ? short : "background script"}`;
};

export const formatExecDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
};

const encoder = new TextEncoder();
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const withoutInlineImages = (envelope: RunCodeEnvelope): RunCodeEnvelope =>
  envelope.images === undefined
    ? envelope
    : { ...envelope, images: envelope.images.map(({ data: _data, ...image }) => image) };

/**
 * The wake text and attachments for an exec that completed or failed. A tainted exec's wake
 * carries only the status line and the spill path: it arrives with the user's authority, so
 * content the script read from an untrusted source reaches the model only through a tool call.
 */
export const buildWake = Effect.fn("CodeExecRecorder.buildWake")(function* (input: {
  readonly execId: ExecId;
  readonly end: CodeExecEnd;
  readonly elapsedMs: number;
  readonly attachmentPath: (attachmentId: string) => string | null;
}) {
  const { end } = input;
  const finished = end.status === "completed" ? "finished" : "failed";
  const statusLine = `Background script exec:${input.execId} ${finished} after ${formatExecDuration(input.elapsedMs)}, ${end.callCount} ${end.callCount === 1 ? "call" : "calls"}.`;
  const envelope = end.envelope;
  if (envelope === undefined) return { text: statusLine, attachments: [] };
  if (end.tainted) {
    const spilled = yield* end.spill(envelope);
    return {
      text: `${statusLine}\nIt read untrusted content, so its result is only in ${spilled.path}; read it with a tool call.`,
      attachments: [],
    };
  }
  const images = envelope.images ?? [];
  const attachments: Array<ChatAttachment> = [];
  const imageNotes: Array<string> = [];
  for (const image of images) {
    if (
      attachments.length < MAX_TOOL_OUTPUT_IMAGES &&
      image.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    ) {
      attachments.push({
        type: "image",
        id: image.attachmentId,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      });
    } else {
      const path = input.attachmentPath(image.attachmentId);
      imageNotes.push(`Image ${image.name}: ${path ?? image.attachmentId}`);
    }
  }
  const json = yield* encodeJson(withoutInlineImages(envelope)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const body =
    json !== undefined && encoder.encode(json).byteLength <= WAKE_RESULT_MAX_BYTES
      ? json
      : `The result is larger than 32 KB; it is in ${(yield* end.spill(envelope)).path}.`;
  return {
    text: [statusLine, body, ...imageNotes].join("\n"),
    attachments,
  };
});

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const config = yield* ServerConfig.ServerConfig;
  const execs = new Map<ExecId, Recorded>();

  const dispatch = (
    recorded: Recorded,
    fields: {
      readonly status: "pending" | "running" | "waiting" | "completed" | "failed" | "interrupted";
      readonly output: unknown;
      readonly wake?: {
        readonly text: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
      };
    },
  ) => {
    recorded.writes += 1;
    const { execId, threadId, runId, code } = recorded.start;
    return threads
      .dispatch({
        type: "code_exec.record",
        commandId: CommandId.make(`code-exec:${execId}:${recorded.writes}`),
        threadId,
        runId,
        nodeId: recorded.nodeId,
        turnItemId: recorded.turnItemId,
        execId,
        status: fields.status,
        title: recorded.title,
        input: { code, background: true },
        output: fields.output,
        ...(fields.wake === undefined
          ? {}
          : {
              wake: {
                messageId: MessageId.make(`message:code-exec:${execId}`),
                text: fields.wake.text,
                notification: {
                  source: { kind: "background_task" },
                  outcome: fields.status === "completed" ? "completed" : "failed",
                  summary:
                    fields.status === "completed"
                      ? "Background script finished"
                      : "Background script failed",
                },
                ...(fields.wake.attachments.length === 0
                  ? {}
                  : { attachments: fields.wake.attachments }),
              },
            }),
      })
      .pipe(Effect.asVoid);
  };

  const logFailure =
    (execId: ExecId) =>
    <E>(effect: Effect.Effect<void, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("code exec record failed", { execId, cause }),
        ),
      );

  const activeOutput = (recorded: Recorded) => ({
    execId: recorded.start.execId,
    status: recorded.status,
    callCount: recorded.callCount,
    startedAt: recorded.startedAt,
  });

  const started = Effect.fn("CodeExecRecorder.started")(function* (input: CodeExecStart) {
    const now = yield* Clock.currentTimeMillis;
    const recorded: Recorded = {
      start: input,
      title: codeExecTitle(input.code),
      startedAt: now,
      turnItemId: TurnItemId.make(`exec-item:${input.execId}`),
      nodeId: NodeId.make(`exec-node:${input.execId}`),
      status: input.queued ? "pending" : "running",
      callCount: 0,
      refreshedAt: now,
      writes: 0,
    };
    execs.set(input.execId, recorded);
    yield* dispatch(recorded, { status: recorded.status, output: activeOutput(recorded) }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => execs.delete(input.execId)).pipe(
          Effect.andThen(Effect.logWarning("code exec item could not be created", { cause })),
          Effect.andThen(
            Effect.fail(
              oniError("internal", "The script's item could not be recorded, so it was stopped.", {
                tool: "run_code",
                data: { execId: input.execId },
              }),
            ),
          ),
        ),
      ),
    );
  });

  const progress = Effect.fn("CodeExecRecorder.progress")(function* (
    execId: ExecId,
    update: { readonly status?: CodeExecProgress; readonly callCount: number },
  ) {
    const recorded = execs.get(execId);
    if (recorded === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const changed = update.status !== undefined && update.status !== recorded.status;
    if (
      !changed &&
      (update.callCount === recorded.callCount || now - recorded.refreshedAt < PROGRESS_REFRESH_MS)
    ) {
      return;
    }
    if (update.status !== undefined) recorded.status = update.status;
    recorded.callCount = update.callCount;
    recorded.refreshedAt = now;
    yield* dispatch(recorded, { status: recorded.status, output: activeOutput(recorded) }).pipe(
      logFailure(execId),
    );
  });

  const ended = Effect.fn("CodeExecRecorder.ended")(function* (execId: ExecId, end: CodeExecEnd) {
    const recorded = execs.get(execId);
    if (recorded === undefined) return;
    execs.delete(execId);
    if (end.status === "cancelled") {
      yield* dispatch(recorded, {
        status: "interrupted",
        output: {
          execId,
          status: "cancelled",
          callCount: end.callCount,
          startedAt: recorded.startedAt,
        },
      }).pipe(logFailure(execId));
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const wake = yield* buildWake({
      execId,
      end,
      elapsedMs: now - recorded.startedAt,
      attachmentPath: (attachmentId) =>
        resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId }),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("code exec wake could not be built", { execId, cause }).pipe(
          Effect.as({
            text: `Background script exec:${execId} ${end.status === "completed" ? "finished" : "failed"}; its result could not be saved.`,
            attachments: [],
          }),
        ),
      ),
    );
    yield* dispatch(recorded, {
      status: end.status,
      output: {
        ...(end.envelope === undefined
          ? { execId, ok: end.status === "completed" }
          : withoutInlineImages(end.envelope)),
        callCount: end.callCount,
      },
      wake,
    }).pipe(logFailure(execId));
  });

  return CodeExecRecorder.of({
    started,
    progress,
    ended,
    forget: Effect.fn("CodeExecRecorder.forget")((execId: ExecId) =>
      Effect.sync(() => {
        execs.delete(execId);
      }),
    ),
  });
});

export const layer = Layer.effect(CodeExecRecorder, make);
