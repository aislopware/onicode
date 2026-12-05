// @effect-diagnostics nodeBuiltinImport:off - resolves the unpacked quickjs-wasi files and starts worker_threads.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import * as NodeWorkerThreads from "node:worker_threads";

import { type ExecId, OniError, OniErrorCode, oniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as QuickJsWasi from "quickjs-wasi";

import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { CapturedValue } from "./CodeModeStateStore.ts";
import {
  CODE_MODE_VM_LIMITS,
  STATE_HISTORY_RAW_BYTES,
  STATE_RUN_RAW_BYTES,
} from "./codeModeVmLimits.ts";
import { makeCodeModePrelude } from "./codeModePrelude.ts";
import { codeModeVmSessionSource, codeModeWorkerSource } from "./codeModeWorker.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

export interface VmLimits {
  readonly stackBytes: number;
  readonly heapBytes: number;
  readonly cpuMs: number;
  /** The initial wall deadline, epoch ms on the Effect clock; `extendDeadline` moves it. */
  readonly endAt: number;
}

export { CODE_MODE_VM_LIMITS };

export interface GateMessage {
  readonly execId: ExecId;
  readonly seq: number;
  readonly op: string;
  readonly args: unknown;
  /** The exec heap in use when the call left the VM; reply admission measures against it. */
  readonly allocated?: number | undefined;
}

export type GateReply =
  | { readonly _tag: "Json"; readonly value: unknown }
  | { readonly _tag: "Bytes"; readonly value: Uint8Array }
  /** A saved value in `ValueCodec`'s encoding, rebuilt in the VM (`oni.vars.get`). */
  | { readonly _tag: "Codec"; readonly value: string };

export interface VmOutcome {
  readonly _tag: "Returned";
  /** The `__oniMain` return value, as JSON; `undefined` when it returned nothing. */
  readonly value: unknown;
  /** What the script wrote with `console`, capped in the VM. */
  readonly logs: string;
}

/** What the worker read from the script's bindings when it ended (spec §2.4 capture). */
export interface VmCapture {
  readonly values: ReadonlyArray<CapturedValue>;
  readonly notPersisted: Readonly<Record<string, string>>;
}

export interface VmRunInput {
  readonly execId: ExecId;
  readonly source: string;
  readonly limits: VmLimits;
  readonly gate: (message: GateMessage) => Effect.Effect<GateReply, OniError>;
  /** `source` line (index + 1) → the user's line, for positions in errors. */
  readonly lineMap?: ReadonlyArray<number> | undefined;
  /**
   * 3b: `source` is a module (`CodeModeStateTransform`'s `vm` text) and these are the modules it
   * imports besides the built-in `oni:capture`: `oni:thread` and the npm bundles.
   */
  readonly modules?: ReadonlyArray<{ readonly name: string; readonly source: string }> | undefined;
  /** Saved values, set on `globalThis` before the module evaluates. */
  readonly hydrated?: ReadonlyArray<{ readonly name: string; readonly text: string }> | undefined;
  /** Runs once with the capture, before `run` ends, or inside its release on Stop. */
  readonly onCapture?: ((capture: VmCapture) => Effect.Effect<void>) | undefined;
}

export class CodeModeVmRunner extends Context.Service<
  CodeModeVmRunner,
  {
    /**
     * Compiles and runs one wrapped script in one VM session. The session is acquired with a
     * release that sets the stop bit, posts `interrupt` and ends the session; interrupting the
     * fiber runs it.
     */
    readonly run: (input: VmRunInput) => Effect.Effect<VmOutcome, OniError, Scope.Scope>;
    /** Moves a running exec's wall deadline. Unknown or ended exec: no-op. */
    readonly extendDeadline: (execId: ExecId, endAt: number) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeVmRunner") {}

type SessionError =
  | { readonly kind: "oni"; readonly error: unknown }
  | {
      readonly kind: "threw";
      readonly name: string;
      readonly message: string;
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly kind: "compile";
      readonly message: string;
      readonly line?: number;
      readonly column?: number;
    }
  | { readonly kind: "crashed"; readonly message?: string }
  | { readonly kind: "cpu_limit" | "memory_limit" | "deadlock" | "stopped" };

type SessionMessage =
  | {
      readonly _tag: "gate";
      readonly seq: number;
      readonly op: string;
      readonly args: string;
      readonly allocated: number;
    }
  | { readonly _tag: "sleep"; readonly wakeAt: number | null }
  | {
      readonly _tag: "done";
      readonly ok: boolean;
      readonly json?: string;
      readonly logs?: string;
      readonly error?: SessionError;
    }
  | {
      readonly _tag: "capture";
      readonly values: ReadonlyArray<{
        readonly name: string;
        readonly kind: "final" | "overwritten";
        readonly line?: number;
        readonly col?: number;
        readonly type: string;
        readonly preview: string;
        readonly text: string;
      }>;
      readonly notPersisted: Readonly<Record<string, string>>;
    }
  | { readonly _tag: "exit"; readonly message: string };

type HostMessage =
  | {
      readonly _tag: "reply";
      readonly seq: number;
      readonly ok: boolean;
      readonly json?: string;
      readonly bytes?: Uint8Array;
      readonly codec?: string;
      readonly error?: string;
    }
  | { readonly _tag: "tick"; readonly now: number; readonly wakeAt: number }
  | { readonly _tag: "interrupt" };

interface WorkerData {
  readonly quickjsEntry: string;
  readonly wasmModule: WasmModule;
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly wasm: WasmModule }>;
  readonly prelude: Uint8Array;
  readonly source: string;
  readonly limits: Omit<VmLimits, "endAt">;
  readonly stop: SharedArrayBuffer;
  readonly state?: {
    readonly modules: ReadonlyArray<{ readonly name: string; readonly source: string }>;
    readonly hydrated: ReadonlyArray<{ readonly name: string; readonly text: string }>;
    readonly capture: {
      readonly finalMaxBytes: number;
      readonly totalMaxBytes: number;
      readonly historyMaxBytes: number;
    };
  };
}

interface Session {
  readonly post: (message: HostMessage) => void;
  readonly messages: Queue.Queue<SessionMessage>;
}

type Spawn = (data: WorkerData) => Effect.Effect<Session, never, Scope.Scope>;

const EXTENSIONS = ["url", "encoding", "headers", "crypto", "structured-clone"] as const;
const STOP_GRACE = "2 seconds";
/** Encoded finals per exec in the worker; the store keeps the 32 MiB that fit, smallest first. */
const CAPTURE_TOTAL_MAX_BYTES = 2 * STATE_RUN_RAW_BYTES;
const textEncoder = new TextEncoder();

const toCapture = (message: Extract<SessionMessage, { readonly _tag: "capture" }>): VmCapture => ({
  values: message.values.map((value) => ({
    name: value.name,
    kind: value.kind,
    line: value.line,
    col: value.col,
    type: value.type,
    preview: value.preview,
    bytes: textEncoder.encode(value.text),
  })),
  notPersisted: message.notPersisted,
});

// quickjs-wasi is a CLI runtime external; the worker loads it by absolute path from the unpacked dir.
const requireQuickJs = NodeModule.createRequire(import.meta.url);
const unpacked = (path: string) => path.replace(/\.asar([\\/])/, ".asar.unpacked$1");

const errorCode = Schema.is(OniErrorCode);
const isOniError = Schema.is(OniError);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const toOniError = (value: unknown): OniError => {
  const fields =
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const code = errorCode(fields.code) ? fields.code : "internal";
  const message = typeof fields.message === "string" ? fields.message : "The script failed.";
  return oniError(code, message, {
    ...(typeof fields.reason === "string" ? { reason: fields.reason } : {}),
    ...(typeof fields.tool === "string" ? { tool: fields.tool } : {}),
    ...(typeof fields.hint === "string" ? { hint: fields.hint } : {}),
    ...(fields.data === undefined ? {} : { data: fields.data }),
  });
};

const mapLine = (lineMap: ReadonlyArray<number> | undefined, line: number | undefined) => {
  if (line === undefined) return undefined;
  if (lineMap === undefined) return line;
  const mapped = lineMap[line - 1];
  return mapped === undefined || mapped === 0 ? undefined : mapped;
};

const position = (
  lineMap: ReadonlyArray<number> | undefined,
  error: { readonly line?: number; readonly column?: number },
) => {
  const line = mapLine(lineMap, error.line);
  return line === undefined
    ? {}
    : error.column === undefined
      ? { line }
      : { line, column: error.column };
};

const sessionError = (
  error: SessionError | undefined,
  lineMap: ReadonlyArray<number> | undefined,
) => {
  switch (error?.kind) {
    case "oni":
      return toOniError(error.error);
    case "threw":
      return oniError("internal", error.message, {
        reason: "script_threw",
        tool: "run_code",
        data: { name: error.name, message: error.message, ...position(lineMap, error) },
      });
    case "compile":
      return oniError("invalid_arguments", error.message, {
        reason: "compile_error",
        tool: "run_code",
        data: position(lineMap, error),
      });
    case "cpu_limit":
      return oniError("unavailable", "The script used more than 60 s of CPU.", {
        reason: "cpu_limit",
        tool: "run_code",
      });
    case "memory_limit":
      return oniError("unavailable", "The script used more than 256 MiB of memory.", {
        reason: "memory_limit",
        tool: "run_code",
      });
    case "deadlock":
      return oniError(
        "unavailable",
        "The script is waiting on a promise that nothing will settle: no call or timer is pending.",
        { reason: "deadlock", tool: "run_code" },
      );
    case "stopped":
      return oniError("unavailable", "The script was stopped.", {
        reason: "stopped",
        tool: "run_code",
      });
    default:
      return oniError("internal", "The script's worker crashed.", {
        reason: "worker_crashed",
        tool: "run_code",
      });
  }
};

const replyFor = (seq: number, exit: Exit.Exit<GateReply, OniError>): HostMessage => {
  if (Exit.isSuccess(exit)) {
    switch (exit.value._tag) {
      case "Bytes":
        return { _tag: "reply", seq, ok: true, bytes: exit.value.value };
      case "Codec":
        return { _tag: "reply", seq, ok: true, codec: exit.value.value };
      case "Json":
        return { _tag: "reply", seq, ok: true, json: JSON.stringify(exit.value.value ?? null) };
    }
  }
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  const error =
    failure !== undefined && failure._tag === "Fail" && isOniError(failure.error)
      ? failure.error
      : oniError("internal", "The call failed.", {});
  return {
    _tag: "reply",
    seq,
    ok: false,
    error: JSON.stringify({
      code: error.code,
      message: error.message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      ...(error.data === undefined ? {} : { data: error.data }),
    }),
  };
};

const makeRunner = (spawn: Spawn, prelude: Uint8Array, assets: Assets) => {
  const deadlines = new Map<ExecId, { endAt: number }>();

  const run = Effect.fn("CodeModeVmRunner.run")(function* (input: VmRunInput) {
    const parent = yield* Effect.scope;
    const child = yield* Scope.fork(parent, "sequential");
    const cell = { endAt: input.limits.endAt };
    deadlines.set(input.execId, cell);
    const session = yield* spawn({
      quickjsEntry: assets.quickjsEntry,
      wasmModule: assets.wasmModule,
      extensions: assets.extensions,
      prelude,
      source: input.source,
      limits: {
        stackBytes: input.limits.stackBytes,
        heapBytes: input.limits.heapBytes,
        cpuMs: input.limits.cpuMs,
      },
      stop: new SharedArrayBuffer(4),
      ...(input.modules === undefined
        ? {}
        : {
            state: {
              modules: input.modules,
              hydrated: input.hydrated ?? [],
              capture: {
                finalMaxBytes: STATE_RUN_RAW_BYTES,
                totalMaxBytes: CAPTURE_TOTAL_MAX_BYTES,
                historyMaxBytes: STATE_HISTORY_RAW_BYTES,
              },
            },
          }),
    }).pipe(Scope.provide(child));
    let captured = false;
    const commitCapture = (message: Extract<SessionMessage, { readonly _tag: "capture" }>) => {
      if (captured || input.onCapture === undefined) return Effect.void;
      captured = true;
      return input.onCapture(toCapture(message)).pipe(Effect.uninterruptible);
    };
    const calls = yield* FiberSet.make<void>().pipe(Scope.provide(child));
    let sleeper: FiberSet.FiberSet<void> | undefined;

    const loop = Effect.gen(function* () {
      for (;;) {
        const message = yield* Queue.take(session.messages);
        switch (message._tag) {
          case "gate": {
            const args = yield* decodeJson(message.args).pipe(Effect.orElseSucceed(() => null));
            yield* input
              .gate({
                execId: input.execId,
                seq: message.seq,
                op: message.op,
                args,
                allocated: message.allocated,
              })
              .pipe(
                Effect.exit,
                Effect.flatMap((exit) =>
                  Effect.sync(() => session.post(replyFor(message.seq, exit))),
                ),
                FiberSet.run(calls),
              );
            break;
          }
          case "sleep": {
            if (sleeper !== undefined) yield* FiberSet.clear(sleeper);
            const wakeAt = message.wakeAt;
            if (wakeAt === null) break;
            sleeper ??= yield* FiberSet.make<void>().pipe(Scope.provide(child));
            yield* Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (wakeAt > now) yield* Effect.sleep(wakeAt - now);
              const at = yield* Clock.currentTimeMillis;
              session.post({ _tag: "tick", now: at, wakeAt });
            }).pipe(FiberSet.run(sleeper));
            break;
          }
          case "done": {
            if (message.ok) {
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
              return { _tag: "Returned", value, logs: message.logs ?? "" } satisfies VmOutcome;
            }
            return yield* sessionError(message.error, input.lineMap);
          }
          case "capture":
            yield* commitCapture(message);
            break;
          case "exit":
            return yield* oniError("internal", "The script's worker crashed.", {
              reason: "worker_crashed",
              tool: "run_code",
              data: { message: message.message },
            });
        }
      }
    });

    // The host owns the wall deadline, so moving it needs no message to the session.
    const deadline = Effect.gen(function* () {
      for (;;) {
        const now = yield* Clock.currentTimeMillis;
        if (now >= cell.endAt) break;
        yield* Effect.sleep(cell.endAt - now);
      }
      return yield* oniError("unavailable", "The script ran past its deadline.", {
        reason: "exec_deadline",
        tool: "run_code",
      });
    });

    // On Stop the release posts `interrupt` and waits out the grace, so a capture the worker sent
    // meanwhile is already queued when the scope has closed.
    const drainCapture = Effect.gen(function* () {
      if (captured || input.onCapture === undefined) return;
      const rest = yield* Queue.clear(session.messages);
      for (const message of rest) if (message._tag === "capture") yield* commitCapture(message);
    });

    return yield* Effect.raceFirst(loop, deadline).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          deadlines.delete(input.execId);
          return Scope.close(child, Exit.void).pipe(Effect.andThen(drainCapture));
        }),
      ),
    );
  });

  return CodeModeVmRunner.of({
    run,
    extendDeadline: Effect.fn("CodeModeVmRunner.extendDeadline")((execId, endAt) =>
      Effect.sync(() => {
        const cell = deadlines.get(execId);
        if (cell !== undefined) cell.endAt = endAt;
      }),
    ),
  });
};

// The server omits DOM types, which carry TypeScript's WebAssembly declarations.
interface WasmModule {
  readonly __brand?: "WebAssembly.Module";
}
const WasmModuleConstructor = (
  globalThis as unknown as {
    readonly WebAssembly: { readonly Module: new (bytes: Uint8Array) => WasmModule };
  }
).WebAssembly.Module;

interface Assets {
  readonly quickjsEntry: string;
  readonly wasmModule: WasmModule;
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly wasm: WasmModule }>;
}

const loadAssets = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const quickjsEntry = unpacked(requireQuickJs.resolve("quickjs-wasi"));
  const packageDir = NodePath.dirname(NodePath.dirname(quickjsEntry));
  const compile = (path: string) =>
    fileSystem.readFile(path).pipe(Effect.map((bytes) => new WasmModuleConstructor(bytes)));
  const wasmModule = yield* compile(NodePath.join(packageDir, "quickjs.wasm"));
  const extensions = yield* Effect.forEach(EXTENSIONS, (name) =>
    compile(NodePath.join(packageDir, "extensions", name, `${name}.so`)).pipe(
      Effect.map((wasm) => ({ name, wasm })),
    ),
  );
  return { quickjsEntry, wasmModule, extensions } satisfies Assets;
});

/** The prelude is the same for every exec of a build, so it is compiled once per runner. */
const compilePrelude = (assets: Assets, opNames: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const { QuickJS, EvalFlags } = requireQuickJs(assets.quickjsEntry) as typeof QuickJsWasi;
    const compiler = await QuickJS.create({ wasm: assets.wasmModule });
    try {
      return compiler.compile(
        makeCodeModePrelude({ opNames, surfaces: UI_SURFACES }),
        "prelude.js",
        EvalFlags.STRICT,
      );
    } finally {
      compiler.dispose();
    }
  });

const spawnWorker: Spawn = Effect.fnUntraced(function* (data: WorkerData) {
  {
    const messages = yield* Queue.unbounded<SessionMessage>();
    const exited = yield* Deferred.make<void>();
    const worker = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const started = new NodeWorkerThreads.Worker(codeModeWorkerSource, {
          eval: true,
          workerData: data,
        });
        started.on("message", (message: SessionMessage) => Queue.offerUnsafe(messages, message));
        started.on("error", (error) =>
          Queue.offerUnsafe(messages, {
            _tag: "exit",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        started.on("exit", (code) => {
          Deferred.doneUnsafe(exited, Exit.void);
          Queue.offerUnsafe(messages, { _tag: "exit", message: `exit code ${code}` });
        });
        return started;
      }),
      (started) =>
        Effect.gen(function* () {
          Atomics.store(new Int32Array(data.stop), 0, 1);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          yield* Effect.sync(() => started.postMessage({ _tag: "interrupt" }));
          const done = yield* Deferred.await(exited).pipe(Effect.timeoutOption(STOP_GRACE));
          if (Option.isNone(done)) yield* Effect.promise(() => started.terminate());
        }),
    );
    return {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      post: (message: HostMessage) => worker.postMessage(message),
      messages,
    } satisfies Session;
  }
});

/** The same session source, on the calling fiber: its clock is the Effect clock, so TestClock drives it. */
const spawnInProcess: Spawn = Effect.fnUntraced(function* (data: WorkerData) {
  {
    const messages = yield* Queue.unbounded<SessionMessage>();
    const closed = yield* Deferred.make<void>();
    const clock = yield* Clock.Clock;
    const listeners: Array<(message: HostMessage) => void> = [];
    let isClosed = false;
    interface FakePort {
      readonly on: (event: string, listener: (message: HostMessage) => void) => void;
      readonly postMessage: (message: SessionMessage) => void;
      readonly close: () => void;
    }
    const port: FakePort = {
      on: (event, listener) => {
        if (event === "message") listeners.push(listener);
      },
      postMessage: (message) => void Queue.offerUnsafe(messages, structuredClone(message)),
      close: () => {
        isClosed = true;
        Deferred.doneUnsafe(closed, Exit.void);
      },
    };
    // Delivered on the posting fiber, so a woken TestClock sleeper's tick runs before `adjust` moves on.
    const post = (message: HostMessage) => {
      if (isClosed) return;
      for (const listener of listeners) listener(structuredClone(message));
    };
    const session = NodeVM.compileFunction(codeModeVmSessionSource, [
      "require",
      "workerData",
      "port",
      "now",
    ]) as (
      require: NodeJS.Require,
      workerData: WorkerData,
      port: FakePort,
      now: () => number,
    ) => void;
    yield* Effect.acquireRelease(
      Effect.sync(() => session(requireQuickJs, data, port, () => clock.currentTimeMillisUnsafe())),
      () =>
        Effect.gen(function* () {
          Atomics.store(new Int32Array(data.stop), 0, 1);
          post({ _tag: "interrupt" });
          yield* Deferred.await(closed);
        }),
    );
    return { post, messages } satisfies Session;
  }
});

const make = Effect.fnUntraced(function* (spawn: Spawn, opNames: ReadonlyArray<string>) {
  const assets = yield* loadAssets;
  const prelude = yield* compilePrelude(assets, opNames);
  return makeRunner(spawn, prelude, assets);
});

const catalogueOpNames = CODE_MODE_OP_CATALOGUE.map((op) => op.op);

/** Production: one `worker_threads` worker per exec, started from inline source. */
export const layerWorker = Layer.effect(CodeModeVmRunner, make(spawnWorker, catalogueOpNames));

/** Tests that call ops outside the catalogue, on the calling fiber under the Effect clock. */
export const layerInProcessWith = (opNames: ReadonlyArray<string>) =>
  Layer.effect(CodeModeVmRunner, make(spawnInProcess, opNames));
