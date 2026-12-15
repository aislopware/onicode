// oxlint-disable-next-line effecttsgo/node-builtin-import -- detached daemon processes require node:child_process
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- detached log file descriptors require node:fs
import * as NodeFS from "node:fs";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { concatBytes } from "../adb/ByteChannel.ts";

export interface CommandSpec {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  /** Added to the inherited environment, or the whole environment with `envClear`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly envClear?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly stdin?: Uint8Array | undefined;
  readonly timeout?: Duration.Input | undefined;
  /**
   * When true, a timeout stops the process cleanly (`SIGINT` with 2s `SIGKILL` escalation)
   * and returns the stdout/stderr collected so far with `status: 0` instead of `CommandTimeoutError`.
   */
  readonly captureOnTimeout?: boolean | undefined;
}

export interface CommandOutput {
  /** The exit code, or `-1` when a signal ended the process. */
  readonly status: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/** A long-lived process (adb server, emulator, agent-device proxy) that outlives the agent call. */
export interface DetachedSpec {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly envClear?: boolean | undefined;
  readonly cwd?: string | undefined;
  /** Receives stdout and stderr; created or truncated with mode 0600. */
  readonly logFile: string;
}

export class CommandSpawnError extends Schema.TaggedError<CommandSpawnError>()(
  "CommandSpawnError",
  { program: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to run ${this.program}.`;
  }
}

export class CommandTimeoutError extends Schema.TaggedError<CommandTimeoutError>()(
  "CommandTimeoutError",
  { program: Schema.String, timeoutMs: Schema.Number },
) {
  override get message(): string {
    return `${this.program} timed out after ${Math.round(this.timeoutMs / 1000)}s.`;
  }
}

export class CommandUnexpectedError extends Schema.TaggedError<CommandUnexpectedError>()(
  "CommandUnexpectedError",
  { program: Schema.String, args: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `FakeCommandRunner: unexpected command: ${[this.program, ...this.args].join(" ")}`;
  }
}

export type CommandError = CommandSpawnError | CommandTimeoutError | CommandUnexpectedError;

export class CommandRunner extends Context.Service<
  CommandRunner,
  {
    readonly run: (spec: CommandSpec) => Effect.Effect<CommandOutput, CommandError>;
    /** Starts a process in its own group and returns its pid without waiting for it. */
    readonly spawnDetached: (spec: DetachedSpec) => Effect.Effect<number, CommandSpawnError>;
    /** Signals a detached process group; a group that is already gone is not an error. */
    readonly killGroup: (pid: number, signal?: NodeJS.Signals) => Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/agent/CommandRunner") {}

const lossy = new TextDecoder();

export const ok = (stdout: Uint8Array | string = new Uint8Array(0)): CommandOutput => ({
  status: 0,
  stdout: typeof stdout === "string" ? new TextEncoder().encode(stdout) : stdout,
  stderr: new Uint8Array(0),
});

export const fail = (status: number, stderr: Uint8Array | string = ""): CommandOutput => ({
  status,
  stdout: new Uint8Array(0),
  stderr: typeof stderr === "string" ? new TextEncoder().encode(stderr) : stderr,
});

export const succeeded = (output: CommandOutput): boolean => output.status === 0;
export const stdoutText = (output: CommandOutput): string => lossy.decode(output.stdout);
export const stderrText = (output: CommandOutput): string => lossy.decode(output.stderr);

const DEFAULT_TIMEOUT = Duration.minutes(10);
const CAPTURE_ON_TIMEOUT_MAX_BYTES = 16 << 20;

const childEnv = (spec: {
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly envClear?: boolean | undefined;
}) =>
  spec.envClear === true
    ? { env: { ...spec.env }, extendEnv: false }
    : spec.env === undefined
      ? {}
      : { env: { ...spec.env }, extendEnv: true };

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(Effect.map(concatBytes));

const drainInto = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  chunks: Array<Uint8Array>,
  maxBytes: number,
) => {
  let total = 0;
  return Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (total >= maxBytes) return;
      const remaining = maxBytes - total;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      total += slice.byteLength;
    }),
  );
};

const makeReal = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const spawnChild = (spec: CommandSpec) => {
    const toSpawnError = (cause: unknown) =>
      new CommandSpawnError({ program: spec.program, cause });
    return spawner
      .spawn(
        ChildProcess.make(spec.program, [...spec.args], {
          ...childEnv(spec),
          ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
          // A plain child, so the timeout's signal reaches it and nothing else.
          detached: false,
          killSignal: spec.captureOnTimeout === true ? "SIGINT" : "SIGKILL",
          ...(spec.captureOnTimeout === true ? { forceKillAfter: Duration.seconds(2) } : {}),
          stdin: spec.stdin === undefined ? "ignore" : Stream.make(spec.stdin),
        }),
      )
      .pipe(
        Effect.mapError(toSpawnError),
        Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
      );
  };

  const runOnce = Effect.fnUntraced(function* (spec: CommandSpec) {
    const toSpawnError = (cause: unknown) =>
      new CommandSpawnError({ program: spec.program, cause });
    const handle = yield* spawnChild(spec);
    const [stdout, stderr, exit] = yield* Effect.all(
      [collect(handle.stdout), collect(handle.stderr), handle.exitStatus],
      { concurrency: "unbounded" },
    ).pipe(Effect.mapError(toSpawnError));
    return {
      status: exit._tag === "Exited" ? exit.code : -1,
      stdout,
      stderr,
    } satisfies CommandOutput;
  });

  const runCaptureOnTimeout = Effect.fnUntraced(function* (
    spec: CommandSpec,
    timeout: Duration.Duration,
  ) {
    const toSpawnError = (cause: unknown) =>
      new CommandSpawnError({ program: spec.program, cause });
    const stdoutChunks: Array<Uint8Array> = [];
    const stderrChunks: Array<Uint8Array> = [];
    const outcome = yield* Effect.gen(function* () {
      const handle = yield* spawnChild(spec);
      const [, , exit] = yield* Effect.all(
        [
          drainInto(handle.stdout, stdoutChunks, CAPTURE_ON_TIMEOUT_MAX_BYTES),
          drainInto(handle.stderr, stderrChunks, CAPTURE_ON_TIMEOUT_MAX_BYTES),
          handle.exitStatus,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(toSpawnError));
      return exit._tag === "Exited" ? exit.code : -1;
    }).pipe(Effect.scoped, Effect.timeoutOption(timeout));
    return {
      status: outcome._tag === "Some" ? outcome.value : 0,
      stdout: concatBytes(stdoutChunks),
      stderr: concatBytes(stderrChunks),
    } satisfies CommandOutput;
  });

  const run = Effect.fn("CommandRunner.run")(function* (spec: CommandSpec) {
    yield* Effect.annotateCurrentSpan("command.program", spec.program.replace(/^.*\//, ""));
    const timeout = Duration.fromInputUnsafe(spec.timeout ?? DEFAULT_TIMEOUT);
    if (spec.captureOnTimeout === true) {
      return yield* runCaptureOnTimeout(spec, timeout);
    }
    const output = yield* runOnce(spec).pipe(Effect.scoped, Effect.timeoutOption(timeout));
    if (output._tag === "None") {
      return yield* new CommandTimeoutError({
        program: spec.program,
        timeoutMs: Duration.toMillis(timeout),
      });
    }
    return output.value;
  });

  const spawnDetached = Effect.fn("CommandRunner.spawnDetached")(function* (spec: DetachedSpec) {
    const baseEnv = yield* HostProcess.Environment;
    return yield* Effect.try({
      try: () => {
        const log = NodeFS.openSync(spec.logFile, "w", 0o600);
        try {
          const child = NodeChildProcess.spawn(spec.program, [...spec.args], {
            detached: true,
            stdio: ["ignore", log, log],
            ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
            env: spec.envClear === true ? { ...spec.env } : { ...baseEnv, ...spec.env },
          });
          child.on("error", () => undefined);
          child.unref();
          if (child.pid === undefined) throw `spawn ${spec.program} returned no pid`;
          return child.pid;
        } finally {
          NodeFS.closeSync(log);
        }
      },
      catch: (cause) => new CommandSpawnError({ program: spec.program, cause }),
    });
  });

  const killGroup = (pid: number, signal: NodeJS.Signals = "SIGTERM") =>
    Effect.sync(() => {
      try {
        globalThis.process.kill(-pid, signal);
      } catch {
        // ESRCH: the group already exited.
      }
    });

  return CommandRunner.of({ run, spawnDetached, killGroup });
});

/** Runs real processes through the environment's `ChildProcessSpawner`. */
export const layerReal = Layer.effect(CommandRunner, makeReal);

type FakeResult = CommandOutput | CommandError;

interface FakeRule {
  readonly matches: (spec: CommandSpec) => boolean;
  readonly respond: (spec: CommandSpec) => FakeResult;
  readonly once: boolean;
}

export interface FakeCommandRunner {
  readonly service: CommandRunner["Service"];
  readonly layer: Layer.Layer<CommandRunner>;
  /** Fallback results, consumed in FIFO order when no rule matches. */
  readonly push: (result: FakeResult) => void;
  readonly pushOk: (stdout?: Uint8Array | string) => void;
  readonly pushFail: (status: number, stderr?: Uint8Array | string) => void;
  /** A reusable rule matching `program` and an `args` prefix. */
  readonly onPrefix: (
    program: string,
    argsPrefix: ReadonlyArray<string>,
    result: FakeResult,
  ) => void;
  readonly onPrefixOnce: (
    program: string,
    argsPrefix: ReadonlyArray<string>,
    result: FakeResult,
  ) => void;
  readonly onMatch: (
    matches: (spec: CommandSpec) => boolean,
    respond: (spec: CommandSpec) => FakeResult,
    once?: boolean,
  ) => void;
  readonly recorded: () => ReadonlyArray<CommandSpec>;
  readonly clearRecorded: () => void;
  readonly detached: () => ReadonlyArray<DetachedSpec>;
  readonly signals: () => ReadonlyArray<readonly [number, NodeJS.Signals]>;
}

const isOutput = (result: FakeResult): result is CommandOutput => "status" in result;

/** Deterministic runner for driver tests: rules in insertion order, then the FIFO queue. */
export const makeFake = (): FakeCommandRunner => {
  const rules: Array<FakeRule> = [];
  const queue: Array<FakeResult> = [];
  const recorded: Array<CommandSpec> = [];
  const detached: Array<DetachedSpec> = [];
  const signals: Array<readonly [number, NodeJS.Signals]> = [];
  let nextPid = 40_000;

  const resolve = (spec: CommandSpec): FakeResult => {
    recorded.push(spec);
    const index = rules.findIndex((rule) => rule.matches(spec));
    const rule = rules[index];
    if (rule !== undefined) {
      if (rule.once) rules.splice(index, 1);
      return rule.respond(spec);
    }
    return (
      queue.shift() ?? new CommandUnexpectedError({ program: spec.program, args: [...spec.args] })
    );
  };

  const prefixRule = (
    program: string,
    argsPrefix: ReadonlyArray<string>,
    result: FakeResult,
    once: boolean,
  ): FakeRule => ({
    matches: (spec) =>
      spec.program === program &&
      spec.args.length >= argsPrefix.length &&
      argsPrefix.every((arg, index) => spec.args[index] === arg),
    respond: () => result,
    once,
  });

  const service = CommandRunner.of({
    run: Effect.fn("CommandRunner.run")((spec: CommandSpec) =>
      Effect.suspend(() => {
        const result = resolve(spec);
        return isOutput(result) ? Effect.succeed(result) : Effect.fail(result);
      }),
    ),
    spawnDetached: Effect.fn("CommandRunner.spawnDetached")((spec: DetachedSpec) =>
      Effect.sync(() => {
        detached.push(spec);
        nextPid += 1;
        return nextPid;
      }),
    ),
    killGroup: Effect.fn("CommandRunner.killGroup")(
      (pid: number, signal: NodeJS.Signals = "SIGTERM") =>
        Effect.sync(() => void signals.push([pid, signal])),
    ),
  });

  return {
    service,
    layer: Layer.succeed(CommandRunner, service),
    push: (result) => void queue.push(result),
    pushOk: (stdout) => void queue.push(ok(stdout)),
    pushFail: (status, stderr) => void queue.push(fail(status, stderr)),
    onPrefix: (program, argsPrefix, result) =>
      void rules.push(prefixRule(program, argsPrefix, result, false)),
    onPrefixOnce: (program, argsPrefix, result) =>
      void rules.push(prefixRule(program, argsPrefix, result, true)),
    onMatch: (matches, respond, once = false) => void rules.push({ matches, respond, once }),
    recorded: () => [...recorded],
    clearRecorded: () => void recorded.splice(0),
    detached: () => [...detached],
    signals: () => [...signals],
  };
};
