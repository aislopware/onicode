// oxlint-disable effecttsgo/node-builtin-import -- appends the script's log and checks its runtime files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import { type ExecId, OniError, OniErrorCode, oniError, type ThreadId } from "@onicode/contracts";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as BunChild from "../bun/BunChild.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { type BunBinary, makeBunBinary } from "./bunBinary.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { type ExecContext, ScriptCallAbort } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import { codeModeExecTag, codeModeThreadDirs, MCP_TOOLS_FILE } from "./codeModePaths.ts";
import { registerCodeModePid, unregisterCodeModePid } from "./codeModeProcesses.ts";
import { MCP_TOOLS_ENV, makeCodeModePreload } from "./codeModePreload.ts";
import { spillQuota } from "./CodeModeSpills.ts";
import { mapScriptStack, scriptEntry, scriptPosition } from "./scriptEntry.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";
import { ScriptCallNote } from "./upstream/UpstreamMcpAdapter.ts";

/** A foreground exec's deadline, from its start. */
export const FOREGROUND_WALL_MS = 60 * 60 * 1000;
/** A background exec's deadline, from its arrival. */
export const BACKGROUND_WALL_MS = 6 * 60 * 60 * 1000;
/** Log plus value, in characters, above which the log is cut to its head and tail. */
export const RESULT_TEXT_CHARS = 24_000;
/** The log keeps at least this much when the value alone fills the result. */
const LOG_MIN_CHARS = 4_000;
const LOG_TAIL_CHARS = 2_000;
const STOP: BunChild.StopBunChildOptions = { message: { t: "stop" } };
const BUNFIG = "# Onicode code mode's own Bun config: the checkout's bunfig.toml stays out.\n";

export interface GateMessage {
  readonly execId: ExecId;
  readonly seq: number;
  readonly op: string;
  readonly args: unknown;
}

export type GateReply =
  | { readonly _tag: "Json"; readonly value: unknown; readonly note?: string | undefined }
  | { readonly _tag: "Bytes"; readonly value: Uint8Array };

export interface ExecInput {
  readonly ctx: ExecContext;
  /** The script's TypeScript, as the model wrote it. */
  readonly source: string;
  readonly hardEndAt: number;
}

export interface RunLog {
  /** stdout and stderr in arrival order, cut to head and tail when long, mapped to `script.ts`. */
  readonly text: string;
  /** The whole log, `<spills>/<tag>.log`. */
  readonly path: string;
  readonly cut: boolean;
}

export interface RunOutcome {
  readonly _tag: "Returned";
  /** The return value as JSON; `undefined` when it returned nothing. */
  readonly value: unknown;
  readonly log: RunLog;
  readonly exit: { readonly code: number | null; readonly signal: string | null };
  readonly durationMs: number;
  /** The top level settled with work still holding the process, which its forced exit ended. */
  readonly cut?: true;
}

export class CodeModeRunner extends Context.Service<
  CodeModeRunner,
  {
    /**
     * Runs one script in a fresh Bun process in the exec's checkout. A script error is an
     * `OniError` carrying the log in `data.log`; interrupting the fiber stops the process tree.
     */
    readonly exec: (input: ExecInput) => Effect.Effect<RunOutcome, OniError, Scope.Scope>;
    /** Moves a running exec's deadline. Unknown or ended exec: no-op. */
    readonly extendDeadline: (execId: ExecId, endAt: number) => Effect.Effect<void>;
    /** Starts installing Bun in the background, if it is missing. Never fails. */
    readonly warm: Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeRunner") {}

/** One script run, below `exec`: what the process runs with and where its calls go. */
export interface RunInput {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly source: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly endAt: number;
  readonly gate: (message: GateMessage) => Effect.Effect<GateReply, OniError>;
}

type ScriptError =
  | {
      readonly kind: "oni";
      readonly error: unknown;
      readonly stack?: string;
    }
  | {
      readonly kind: "threw";
      readonly name: string;
      readonly message: string;
      readonly stack?: string;
      readonly stderr?: string;
      readonly stdout?: string;
      readonly diagnosis?: string;
    };

type ChildMessage =
  | { readonly t: "ready" }
  | { readonly t: "call"; readonly seq: number; readonly op: string; readonly args: string }
  | { readonly t: "call"; readonly seq: number; readonly op: string; readonly argsValue: unknown }
  | { readonly t: "cancel"; readonly seq: number }
  /** The script called `process.exit` before it finished; the exit code says with what. */
  | { readonly t: "exit" }
  /** After `done`: work still held the process, so the preload ends it. */
  | { readonly t: "cut" }
  | {
      readonly t: "done";
      readonly ok: boolean;
      readonly json?: string;
      readonly error?: ScriptError;
    };

type ChildEvent =
  | { readonly _tag: "message"; readonly message: ChildMessage }
  | { readonly _tag: "exit" }
  | { readonly _tag: "error"; readonly error: Error };

type ExitInfo = BunChild.BunChildExit;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const childMessage = (value: unknown): ChildMessage | undefined => {
  if (!isRecord(value)) return undefined;
  switch (value.t) {
    case "ready":
      return { t: "ready" };
    case "call":
      if (typeof value.seq !== "number" || typeof value.op !== "string") return undefined;
      if ("argsValue" in value) {
        return { t: "call", seq: value.seq, op: value.op, argsValue: value.argsValue };
      }
      return typeof value.args === "string"
        ? { t: "call", seq: value.seq, op: value.op, args: value.args }
        : undefined;
    case "cancel":
      return typeof value.seq === "number" ? { t: "cancel", seq: value.seq } : undefined;
    case "exit":
      return { t: "exit" };
    case "cut":
      return { t: "cut" };
    case "done":
      return {
        t: "done",
        ok: value.ok === true,
        ...(typeof value.json === "string" ? { json: value.json } : {}),
        ...(isRecord(value.error) ? { error: value.error as unknown as ScriptError } : {}),
      };
    default:
      return undefined;
  }
};

const errorCode = Schema.is(OniErrorCode);
const isOniError = Schema.is(OniError);

const toOniError = (value: unknown, data: Readonly<Record<string, unknown>>): OniError => {
  const fields = isRecord(value) ? value : {};
  const code = errorCode(fields.code) ? fields.code : "internal";
  const message = typeof fields.message === "string" ? fields.message : "The script failed.";
  const own = fields.data;
  return oniError(code, message, {
    ...(typeof fields.reason === "string" ? { reason: fields.reason } : {}),
    ...(typeof fields.tool === "string" ? { tool: fields.tool } : {}),
    ...(typeof fields.hint === "string" ? { hint: fields.hint } : {}),
    data: { ...(isRecord(own) ? own : own === undefined ? {} : { data: own }), ...data },
  });
};

/** `error` with the run's log added to its data, so the result can show what the script printed. */
export const withLog = (error: OniError, log: RunLog): OniError =>
  toOniError(
    {
      code: error.code,
      message: error.message,
      reason: error.reason,
      tool: error.tool,
      hint: error.hint,
      data: error.data,
    },
    { log },
  );

/** The log's character budget once the value has used `used` of the result. */
export const logBudget = (used: number) => Math.max(LOG_MIN_CHARS, RESULT_TEXT_CHARS - used);

export const deadlineError = () =>
  oniError("unavailable", "The script ran past its deadline.", {
    reason: "exec_deadline",
    tool: "run_code",
  });

/** A process that ended without `done`, exit code 0 or a `process.exit` of its script (§2.7). */
export const exitFailure = (
  exit: { readonly code: number | null; readonly signal: string | null },
  logTail: string,
): OniError =>
  oniError(
    "internal",
    exit.signal === null
      ? `The script exited with code ${exit.code} before it finished.`
      : `The script's process was killed by ${exit.signal}.`,
    {
      reason: "worker_crashed",
      tool: "run_code",
      data: { exitCode: exit.code, signal: exit.signal, logTail },
    },
  );

/** The script ended its own process with a nonzero code: `process.exit(n)`, or a returned value. */
const scriptExitFailure = (code: number, logTail: string, returned?: { readonly value: unknown }) =>
  oniError(
    "internal",
    returned === undefined
      ? `The script called process.exit(${code}).`
      : `The script returned, but set exit code ${code}.`,
    {
      reason: "script_exited",
      tool: "run_code",
      data: {
        exitCode: code,
        signal: null,
        logTail,
        ...(returned?.value === undefined ? {} : { value: returned.value }),
      },
    },
  );

const replyMessage = (seq: number, exit: Exit.Exit<GateReply, OniError>, callNote?: string) => {
  if (Exit.isSuccess(exit)) {
    if (exit.value._tag === "Bytes") {
      return { t: "reply", seq, ok: true, b64: Buffer.from(exit.value.value).toString("base64") };
    }
    const note = exit.value.note ?? callNote;
    return {
      t: "reply",
      seq,
      ok: true,
      value: exit.value.value ?? null,
      ...(typeof note === "string" && note.length > 0 ? { note } : {}),
    };
  }
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  const error =
    failure !== undefined && failure._tag === "Fail" && isOniError(failure.error)
      ? failure.error
      : oniError("internal", "The call failed.", {});
  return {
    t: "reply",
    seq,
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      ...(error.data === undefined ? {} : { data: error.data }),
    },
  };
};

const newlines = (text: string) => {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
};

/**
 * Cuts `text` (whose full length and line count are `total` and `lines`; `head` and `tail` are its
 * start and end) to `budget` characters on line boundaries, naming what was cut and where it is.
 */
export const cutLog = (input: {
  readonly head: string;
  readonly tail: string;
  readonly total: number;
  readonly lines: number;
  readonly budget: number;
  readonly path: string;
}): { readonly text: string; readonly cut: boolean } => {
  if (input.total <= input.budget) return { text: input.head, cut: false };
  const half = Math.floor(input.budget / 2);
  const headEnd = input.head.lastIndexOf("\n", half);
  const head = input.head.slice(0, headEnd > 0 ? headEnd : graphemeFloor(input.head, half));
  const tailSource = input.tail.slice(graphemeCeil(input.tail, input.tail.length - half));
  const tailStart = tailSource.indexOf("\n");
  const tail =
    tailStart >= 0 && tailStart < tailSource.length - 1
      ? tailSource.slice(tailStart + 1)
      : tailSource;
  const chars = input.total - head.length - tail.length;
  const lines = input.lines - newlines(head) - newlines(tail);
  return {
    text: `${head}\n… ${chars} characters (${lines} lines) cut; full output: ${input.path}\n${tail}`,
    cut: true,
  };
};

const realPath = (path: string) => {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return path;
  }
};

const LOG_FILE_MAX_BYTES = 16 * 1024 * 1024;
const LOG_CAPPED_NOTE = Buffer.from(
  `\n… the log file stops at ${LOG_FILE_MAX_BYTES / 1024 / 1024} MiB; later output is not saved.\n`,
);

/**
 * stdout and stderr in arrival order: the whole in a file up to a cap, head and tail in memory.
 * On close, a log no view named is deleted, and a kept one counts against the spill quota.
 */
const makeLogSink = (
  path: string,
  roots: ReadonlyArray<string>,
  enforceQuota: (dir: string, keep: ReadonlySet<string>) => Effect.Effect<void, PlatformError>,
) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        // Append mode: when the spill quota rewrites a live log, later writes land at its new end.
        return NodeFS.openSync(path, "a", 0o600);
      },
      catch: (cause) =>
        oniError("internal", "The script's log could not be created.", {
          reason: "io_failed",
          data: { cause: String(cause) },
        }),
    }).pipe(
      Effect.map((fd) => {
        let open = true;
        let named = false;
        let written = 0;
        let head = "";
        let headFull = false;
        let tail = "";
        let total = 0;
        let lines = 0;
        const decoders = {
          out: new NodeStringDecoder.StringDecoder("utf8"),
          err: new NodeStringDecoder.StringDecoder("utf8"),
        };
        const add = (text: string) => {
          if (text.length === 0) return;
          total += text.length;
          lines += newlines(text);
          if (!headFull) {
            const room = RESULT_TEXT_CHARS - head.length;
            headFull = text.length >= room;
            head += headFull ? text.slice(0, graphemeFloor(text, room)) : text;
          }
          tail += text;
          if (tail.length > 2 * RESULT_TEXT_CHARS) {
            tail = tail.slice(graphemeCeil(tail, tail.length - RESULT_TEXT_CHARS));
          }
        };
        return {
          path,
          fd: () => (open ? fd : undefined),
          append: (stream: "out" | "err", chunk: Buffer) => {
            if (open && written <= LOG_FILE_MAX_BYTES) {
              const room = LOG_FILE_MAX_BYTES - written;
              written += chunk.byteLength;
              try {
                if (written <= LOG_FILE_MAX_BYTES) NodeFS.writeSync(fd, chunk);
                else
                  NodeFS.writeSync(fd, Buffer.concat([chunk.subarray(0, room), LOG_CAPPED_NOTE]));
              } catch {
                // A full disk loses the file copy; the in-memory head and tail still reach it.
              }
            }
            add(decoders[stream].write(chunk));
          },
          flush: () => {
            add(decoders.out.end());
            add(decoders.err.end());
          },
          view: (budget: number, line1Offset: number): RunLog => {
            const cut = cutLog({ head, tail, total, lines, budget, path });
            named ||= cut.cut;
            return { text: mapScriptStack(cut.text, line1Offset, roots), path, cut: cut.cut };
          },
          tail: (chars: number, line1Offset: number) =>
            mapScriptStack(tail.slice(graphemeCeil(tail, tail.length - chars)), line1Offset, roots),
          /** Whether the file stays: a cut view names it, and nothing else does. */
          close: () => {
            if (!open) return named;
            open = false;
            NodeFS.closeSync(fd);
            if (!named) NodeFS.rmSync(path, { force: true });
            return named;
          },
        };
      }),
    ),
    (sink) =>
      Effect.try({ try: () => sink.close(), catch: () => "close_failed" as const }).pipe(
        Effect.flatMap((kept) =>
          kept
            ? enforceQuota(NodePath.dirname(path), new Set([NodePath.basename(path)]))
            : Effect.void,
        ),
        Effect.ignore,
      ),
  );

type LogSink = Effect.Success<ReturnType<typeof makeLogSink>>;

const JsonUnknown = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(JsonUnknown);
const decodeJsonOption = Schema.decodeUnknownOption(JsonUnknown);

interface Child extends BunChild.BunChild {
  readonly events: Queue.Queue<ChildEvent>;
}

// Untraced: `BunChild.spawn` is this operation's span.
const spawnBun = Effect.fnUntraced(function* (input: {
  readonly bun: string;
  readonly runtimeDir: string;
  readonly entry: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly log: LogSink;
}) {
  const events = yield* Queue.unbounded<ChildEvent>();
  let registeredPid: number | undefined;
  const clearPid = () => {
    if (registeredPid !== undefined) {
      unregisterCodeModePid(registeredPid);
      registeredPid = undefined;
    }
  };
  // Registered before spawnBunChild so LIFO finalization unregisters only after stopBunChild finishes.
  yield* Effect.addFinalizer(() => Effect.sync(clearPid));
  const child = yield* BunChild.spawnBunChild({
    bun: input.bun,
    // --no-orphans reaps subprocesses; --install=fallback + --config pin the managed cache; --no-env-file avoids workspace .env secrets.
    args: [
      "--no-orphans",
      "--install=fallback",
      "--no-env-file",
      `--config=${NodePath.join(input.runtimeDir, "bunfig.toml")}`,
      "--preload",
      NodePath.join(input.runtimeDir, "preload.js"),
      "-",
    ],
    cwd: input.cwd,
    env: { ...input.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdin: input.entry,
    onStdout: (chunk) => input.log.append("out", chunk),
    onStderr: (chunk) => input.log.append("err", chunk),
    onMessage: (raw) => {
      const message = childMessage(raw);
      if (message !== undefined) Queue.offerUnsafe(events, { _tag: "message", message });
    },
    onError: (error) => {
      clearPid();
      Queue.offerUnsafe(events, { _tag: "error", error });
    },
    onExit: () => {
      clearPid();
      Queue.offerUnsafe(events, { _tag: "exit" });
    },
    stop: STOP,
  }).pipe(
    Effect.catchTags({
      BunChildSpawnError: (error) =>
        Effect.fail(
          oniError("unavailable", "Code mode's Bun runtime could not start.", {
            reason: "runtime_unavailable",
            tool: "run_code",
            data: { detail: String(error.cause) },
          }),
        ),
    }),
    Effect.tapError((error) => Effect.logError("code mode could not start Bun", { error })),
  );
  if (child.pid !== undefined && !(yield* Deferred.isDone(child.exited))) {
    registeredPid = child.pid;
    registerCodeModePid(child.pid);
  }
  return { ...child, events } satisfies Child;
});

type ExitKind = "done" | "exit0" | "exit_nonzero" | "signal" | "killed";

interface Done {
  readonly _tag: "Done";
  readonly message: Extract<ChildMessage, { readonly t: "done" }>;
  /** The preload's `cut` already came in with the `done`. */
  readonly cut: boolean;
}

export const makeProcessRunner = Effect.fn("CodeModeRunner.make")(function* (
  options: { readonly bun?: BunBinary } = {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const enforceQuota = spillQuota(yield* FileSystem.FileSystem, yield* Path.Path);
  const layerScope = yield* Effect.scope;
  const bun = options.bun ?? (yield* makeBunBinary({ baseDir: config.baseDir }));
  const preload = makeCodeModePreload({
    // A direct-only op can never run from a script, so a script never sees it.
    opNames: CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly !== true).map((op) => op.op),
    surfaces: UI_SURFACES,
  });
  const buildHash = NodeCrypto.createHash("sha256")
    .update(preload)
    .update("\0")
    .update(BUNFIG)
    .digest("hex")
    .slice(0, 16);
  const runtimeRoot = NodePath.join(config.stateDir, "code-mode-runtime");
  const runtimeDir = NodePath.join(runtimeRoot, buildHash);
  const runtimeLock = yield* Semaphore.make(1);
  let runtimeReady = false;
  const deadlines = new Map<ExecId, { endAt: number }>();

  const runtimePresent = () =>
    runtimeReady && NodeFS.existsSync(NodePath.join(runtimeDir, "preload.js"));

  // Rechecked per run, and its mtime moved so a server of another build sees it in use.
  const ensureRuntime = Effect.gen(function* () {
    if (!runtimePresent()) {
      yield* runtimeLock.withPermit(
        Effect.suspend(() =>
          runtimePresent()
            ? Effect.void
            : BunChild.materializeRuntime({
                root: runtimeRoot,
                buildHash,
                files: { "preload.js": preload, "bunfig.toml": BUNFIG },
              }).pipe(
                Effect.catchTags({
                  BunRuntimeWriteError: (error) =>
                    Effect.fail(
                      oniError("internal", "Code mode's runtime files could not be written.", {
                        reason: "io_failed",
                        data: { cause: String(error.cause) },
                      }),
                    ),
                }),
                Effect.tap(() => Effect.sync(() => (runtimeReady = true))),
              ),
        ),
      );
    }
    yield* BunChild.touchRuntime(runtimeDir);
    return runtimeDir;
  });

  const run = Effect.fn("CodeModeRunner.run")(function* (input: RunInput) {
    const entry = scriptEntry(input.source);
    if (isOniError(entry)) return yield* entry;
    if (input.cwd.length === 0) {
      return yield* oniError("unavailable", "The thread has no working directory to run in.", {
        reason: "runtime_unavailable",
        tool: "run_code",
      });
    }
    if (!NodeFS.statSync(input.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return yield* oniError(
        "not_found",
        `The thread's working directory ${input.cwd} does not exist.`,
        { tool: "run_code" },
      );
    }
    // Registered before the first-use install, so a detach during the download extends it.
    const cell = { endAt: input.endAt };
    deadlines.set(input.execId, cell);
    const [binary, dir] = yield* Effect.all([bun.executable, ensureRuntime]).pipe(
      Effect.onError(() => Effect.sync(() => deadlines.delete(input.execId))),
    );
    const parent = yield* Effect.scope;
    const scope = yield* Scope.fork(parent, "sequential");
    const release = Effect.suspend(() => {
      deadlines.delete(input.execId);
      return Scope.close(scope, Exit.void);
    });
    return yield* Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const roots = [...new Set([input.cwd, realPath(input.cwd)])];
      const log = yield* makeLogSink(
        NodePath.join(
          codeModeThreadDirs(config.stateDir, input.threadId).spills,
          `${codeModeExecTag(input.execId)}.log`,
        ),
        roots,
        enforceQuota,
      ).pipe(Scope.provide(scope));
      const child = yield* spawnBun({
        bun: binary,
        runtimeDir: dir,
        entry: entry.entry,
        cwd: input.cwd,
        env: {
          ...input.env,
          [MCP_TOOLS_ENV]: NodePath.join(
            codeModeThreadDirs(config.stateDir, input.threadId).mcpDocs,
            MCP_TOOLS_FILE,
          ),
        },
        log,
      }).pipe(Scope.provide(scope));
      const calls = yield* FiberMap.make<number>().pipe(Scope.provide(scope));
      const aborts = new Map<number, { aborted: boolean }>();
      const failWith = (error: OniError, used: number) =>
        Effect.fail(withLog(error, log.view(logBudget(used), entry.line1Offset)));
      const recordExit = Effect.fn("CodeModeRunner.recordExit")(function* (
        kind: ExitKind,
        exit: ExitInfo,
      ) {
        yield* FeatureMetrics.count(FeatureMetrics.codeModeRunnerExit, { kind });
        yield* Effect.annotateCurrentSpan({
          "code_mode.exit_code": exit.code ?? -1,
          "code_mode.signal": exit.signal ?? "none",
        });
      });
      /** Waits for Bun to exit after `done`, killing it after the grace, and for its output. */
      const settled = Effect.gen(function* () {
        const exit = yield* Deferred.await(child.exited).pipe(
          Effect.timeoutOption(BunChild.STOP_GRACE),
        );
        if (Option.isSome(exit)) return { exit: exit.value, killed: false };
        if (child.pid !== undefined) yield* BunChild.killTree(child.pid, true);
        // A failed kill (taskkill can fail) must not hold back the `done` already received.
        const killed = yield* Deferred.await(child.exited).pipe(
          Effect.timeoutOption(BunChild.STOP_GRACE),
        );
        return {
          exit: Option.getOrElse(killed, (): ExitInfo => ({ code: null, signal: null })),
          killed: true,
        };
      }).pipe(
        Effect.tap(() =>
          Deferred.await(child.closed).pipe(Effect.timeoutOption(BunChild.CLOSE_GRACE)),
        ),
        Effect.tap(() => Effect.sync(() => log.flush())),
      );

      const scriptFailure = (error: ScriptError) => {
        const stack = mapScriptStack(error.stack ?? "", entry.line1Offset, roots);
        if (error.kind === "oni") {
          return {
            error: toOniError(error.error, stack.length === 0 ? {} : { stack }),
            used: stack.length,
          };
        }
        const at = scriptPosition(error.stack ?? "", entry.line1Offset);
        const message = mapScriptStack(error.message, entry.line1Offset, roots);
        const stderr =
          typeof error.stderr === "string" && error.stderr.length > 0
            ? mapScriptStack(error.stderr, entry.line1Offset, roots)
            : undefined;
        const stdout =
          typeof error.stdout === "string" && error.stdout.length > 0
            ? mapScriptStack(error.stdout, entry.line1Offset, roots)
            : undefined;
        const diagnosis = typeof error.diagnosis === "string" ? error.diagnosis : undefined;
        return {
          error: oniError("internal", message, {
            reason: "script_threw",
            tool: "run_code",
            data: {
              name: error.name,
              message,
              stack,
              ...at,
              ...(stderr === undefined ? {} : { stderr }),
              ...(stdout === undefined ? {} : { stdout }),
              ...(diagnosis === undefined ? {} : { diagnosis }),
            },
          }),
          used: message.length + stack.length + (stderr?.length ?? 0) + (stdout?.length ?? 0),
        };
      };

      const onDone = Effect.fnUntraced(function* (done: Done) {
        const { message } = done;
        const { exit, killed } = yield* settled;
        // The preload's `cut` comes on the way out, after `done`: read the channel to its end.
        yield* Deferred.await(child.disconnected).pipe(Effect.timeoutOption(BunChild.CLOSE_GRACE));
        const cut =
          done.cut ||
          (yield* Queue.clear(child.events)).some(
            (event) => event._tag === "message" && event.message.t === "cut",
          );
        yield* recordExit(killed ? "killed" : "done", exit);
        const ended = yield* Clock.currentTimeMillis;
        if (!message.ok) {
          const failure = scriptFailure(
            message.error ?? { kind: "threw", name: "Error", message: "The script failed." },
          );
          return yield* failWith(failure.error, failure.used);
        }
        const value =
          message.json === undefined
            ? undefined
            : yield* decodeJson(message.json).pipe(
                Effect.mapError(() =>
                  oniError("internal", "The script's result could not be read.", {
                    reason: "worker_crashed",
                    tool: "run_code",
                  }),
                ),
              );
        // `process.exitCode` set by the script: the value stands, but the run did not end clean.
        // Not after our own kill: a Windows `taskkill` leaves exit code 1 and no signal.
        if (!killed && exit.code !== null && exit.code !== 0) {
          return yield* failWith(
            scriptExitFailure(exit.code, log.tail(LOG_TAIL_CHARS, entry.line1Offset), { value }),
            (message.json?.length ?? 0) + LOG_TAIL_CHARS,
          );
        }
        return {
          _tag: "Returned",
          value,
          log: log.view(logBudget(message.json?.length ?? 0), entry.line1Offset),
          exit: { code: exit.code, signal: exit.signal },
          durationMs: ended - started,
          ...(cut ? { cut: true as const } : {}),
        } satisfies RunOutcome;
      });

      const loop = Effect.gen(function* () {
        let first = true;
        let calledExit = false;
        for (;;) {
          const event = yield* Queue.take(child.events);
          if (first && event._tag === "message") {
            first = false;
            yield* FeatureMetrics.sample(
              FeatureMetrics.codeModeRunnerSpawn,
              (yield* Clock.currentTimeMillis) - started,
              {},
            );
          }
          if (event._tag === "error") {
            yield* Effect.logError("code mode's Bun process failed", { error: event.error });
            return yield* failWith(
              oniError("unavailable", "Code mode's Bun runtime could not start.", {
                reason: "runtime_unavailable",
                tool: "run_code",
                data: { detail: event.error.message },
              }),
              0,
            );
          }
          if (event._tag === "exit") {
            // The exit can be seen before the channel's last messages: read them first.
            yield* Deferred.await(child.disconnected).pipe(
              Effect.timeoutOption(BunChild.CLOSE_GRACE),
            );
            const rest = (yield* Queue.clear(child.events)).flatMap((queued) =>
              queued._tag === "message" ? [queued.message] : [],
            );
            const done = rest.find((queued): queued is Done["message"] => queued.t === "done");
            if (done !== undefined) {
              const cut = rest.some((queued) => queued.t === "cut");
              return { _tag: "Done", message: done, cut } satisfies Done;
            }
            if (rest.some((queued) => queued.t === "exit")) calledExit = true;
            break;
          }
          const message = event.message;
          switch (message.t) {
            case "ready":
              break;
            case "call": {
              // The preload sends decoded JSON in `argsValue` (or legacy stringified JSON in `args`).
              const args =
                "argsValue" in message
                  ? message.argsValue
                  : Option.getOrNull(decodeJsonOption(message.args));
              const abort = { aborted: false };
              const noteCell: { note?: string } = {};
              aborts.set(message.seq, abort);
              yield* input
                .gate({ execId: input.execId, seq: message.seq, op: message.op, args })
                .pipe(
                  Effect.exit,
                  Effect.flatMap((exit) =>
                    Effect.sync(() => child.send(replyMessage(message.seq, exit, noteCell.note))),
                  ),
                  Effect.ensuring(Effect.sync(() => aborts.delete(message.seq))),
                  Effect.provideService(ScriptCallAbort, abort),
                  Effect.provideService(ScriptCallNote, noteCell),
                  FiberMap.run(calls, message.seq),
                );
              break;
            }
            case "cancel": {
              const abort = aborts.get(message.seq);
              if (abort !== undefined) abort.aborted = true;
              yield* FiberMap.remove(calls, message.seq);
              break;
            }
            case "exit":
              calledExit = true;
              break;
            case "cut":
              break;
            case "done":
              return { _tag: "Done", message, cut: false } satisfies Done;
          }
        }
        // Bun exited without `done`: `process.exit`, a crash, or a kill from outside.
        const { exit } = yield* settled;
        const ended = yield* Clock.currentTimeMillis;
        if (exit.code === 0) {
          yield* recordExit("exit0", exit);
          return {
            _tag: "Returned",
            value: undefined,
            log: log.view(RESULT_TEXT_CHARS, entry.line1Offset),
            exit: { code: 0, signal: null },
            durationMs: ended - started,
          } satisfies RunOutcome;
        }
        yield* recordExit(exit.signal === null ? "exit_nonzero" : "signal", exit);
        if (calledExit && exit.code !== null) {
          return yield* failWith(
            scriptExitFailure(exit.code, log.tail(LOG_TAIL_CHARS, entry.line1Offset)),
            LOG_TAIL_CHARS,
          );
        }
        if (exit.signal === "SIGILL") {
          yield* Effect.logError("code mode's Bun died with SIGILL; the CPU may lack AVX2");
          return yield* failWith(
            oniError("unavailable", "Code mode's Bun runtime cannot run on this CPU.", {
              reason: "runtime_unavailable",
              tool: "run_code",
              data: { cause: "cpu", signal: exit.signal },
            }),
            0,
          );
        }
        if (exit.signal !== null) {
          yield* Effect.logError("code mode's Bun process died", { signal: exit.signal });
        }
        return yield* failWith(
          exitFailure(exit, log.tail(LOG_TAIL_CHARS, entry.line1Offset)),
          LOG_TAIL_CHARS,
        );
      });

      // The host owns the deadline, so moving it needs no message to the process.
      const deadline = Effect.gen(function* () {
        for (;;) {
          const now = yield* Clock.currentTimeMillis;
          if (now >= cell.endAt) break;
          yield* Effect.sleep(cell.endAt - now);
        }
        return { _tag: "Deadline" } as const;
      });

      // Both ends finish past the race: a `done` already received is never turned into a
      // deadline by the exit grace, and a deadline's log holds what Bun printed on its way out.
      const raced = yield* Effect.raceFirst(loop, deadline);
      if (raced._tag === "Done") return yield* onDone(raced);
      if (raced._tag === "Deadline") {
        yield* BunChild.stopBunChild(child, STOP);
        log.flush();
        return yield* failWith(deadlineError(), 0);
      }
      return raced;
    }).pipe(Effect.ensuring(release));
  });

  const extendDeadline = Effect.fn("CodeModeRunner.extendDeadline")(
    (execId: ExecId, endAt: number) =>
      Effect.sync(() => {
        const cell = deadlines.get(execId);
        if (cell !== undefined) cell.endAt = endAt;
      }),
  );

  const warm = Effect.all([bun.executable, ensureRuntime], { discard: true }).pipe(
    Effect.ignore,
    Effect.forkIn(layerScope),
    Effect.asVoid,
  );

  return { run, extendDeadline, warm };
});

/** A background exec runs to its hard end; a foreground one for at most an hour from its start. */
export const execEndAt = (input: ExecInput, now: number) =>
  input.ctx.isBackground() ? input.hardEndAt : Math.min(now + FOREGROUND_WALL_MS, input.hardEndAt);

/** Production: one Bun process per exec, its calls through the interpreter's gate. */
export const layer = Layer.effect(
  CodeModeRunner,
  Effect.gen(function* () {
    const runner = yield* makeProcessRunner();
    const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
    return CodeModeRunner.of({
      exec: Effect.fn("CodeModeRunner.exec")(function* (input: ExecInput) {
        const { ctx } = input;
        const now = yield* Clock.currentTimeMillis;
        return yield* runner.run({
          execId: ctx.execId,
          threadId: ctx.threadId,
          source: input.source,
          cwd: ctx.cwd,
          env: ctx.env,
          endAt: execEndAt(input, now),
          gate: (message) => interpreter.gate(ctx, message),
        });
      }),
      extendDeadline: runner.extendDeadline,
      warm: runner.warm,
    });
  }),
);
