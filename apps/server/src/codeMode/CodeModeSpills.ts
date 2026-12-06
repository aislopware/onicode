import {
  type ExecId,
  OniError,
  oniError,
  type RunCodeSpill,
  type ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import {
  type FsLinesResult,
  type FsReadResult,
  readFileLines,
  readFileSlice,
} from "./fileReads.ts";

export const SPILL_REPLY_MAX_BYTES = 12 * 1024 * 1024;
export const SPILL_THREAD_MAX_BYTES = 64 * 1024 * 1024;
const TOMBSTONE_SUFFIX = ".purged";
const isOniError = Schema.is(OniError);

/**
 * Whether a gate reply fits the VM: a JSON-size estimate against the 12 MiB cap and the exec's
 * heap headroom (a string costs about twice its JSON size in the VM, objects more).
 */
export const admitReply = (
  value: unknown,
  input: { readonly allocated?: number | undefined; readonly heapBytes: number },
) => {
  const estimate = value instanceof Uint8Array ? value.byteLength : jsonLength(value);
  const headroom = input.heapBytes - (input.allocated ?? 0);
  return { admitted: estimate <= SPILL_REPLY_MAX_BYTES && estimate * 4 <= headroom, estimate };
};

const jsonLength = (value: unknown) => {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

interface SpillOwner {
  readonly threadId: ThreadId;
  readonly execId: ExecId;
}

/** The value to write: an array as JSONL; a value whose largest array dominates, split in two. */
const spillFiles = (value: unknown, base: string) => {
  const encoder = new TextEncoder();
  const lines = (items: ReadonlyArray<unknown>) =>
    encoder.encode(items.map((item) => JSON.stringify(item)).join("\n") + "\n");
  if (Array.isArray(value)) {
    return {
      main: `${base}.jsonl`,
      format: "jsonl" as const,
      files: [[`${base}.jsonl`, lines(value)] as const],
    };
  }
  const whole = encoder.encode(JSON.stringify(value) ?? "null");
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    let largest: { key: string; items: ReadonlyArray<unknown>; size: number } | undefined;
    for (const [key, item] of entries) {
      if (!Array.isArray(item)) continue;
      const size = jsonLength(item);
      if (largest === undefined || size > largest.size) largest = { key, items: item, size };
    }
    if (largest !== undefined && largest.size * 2 > whole.byteLength) {
      const sidecar = `${base}.${largest.key.replace(/[^A-Za-z0-9_-]/g, "_")}.jsonl`;
      const envelope = {
        ...value,
        [largest.key]: { spilledTo: sidecar, items: largest.items.length },
      };
      return {
        main: `${base}.json`,
        format: "json" as const,
        files: [
          [`${base}.json`, encoder.encode(JSON.stringify(envelope))] as const,
          [sidecar, lines(largest.items)] as const,
        ],
      };
    }
  }
  return {
    main: `${base}.json`,
    format: "json" as const,
    files: [[`${base}.json`, whole] as const],
  };
};

export class CodeModeSpills extends Context.Service<
  CodeModeSpills,
  {
    readonly admit: typeof admitReply;
    readonly spill: (owner: SpillOwner, value: unknown) => Effect.Effect<RunCodeSpill, OniError>;
    /**
     * A fresh path in the thread's spill dir for a file the caller writes itself, such as a body
     * streamed there; the next `spill` counts it toward the quota.
     */
    readonly reserve: (owner: SpillOwner, suffix: string) => Effect.Effect<string, OniError>;
    /** Reads a file; a purged spill fails `not_found { spill_purged }`, so every oni.fs read goes here. */
    readonly read: (
      threadId: ThreadId,
      path: string,
      input: { readonly offset?: number | undefined; readonly length?: number | undefined },
    ) => Effect.Effect<FsReadResult, OniError>;
    readonly lines: (
      threadId: ThreadId,
      path: string,
      input: { readonly startLine?: number | undefined; readonly limit?: number | undefined },
    ) => Effect.Effect<FsLinesResult, OniError>;
    /** Deletes the thread's spill dir. */
    readonly purge: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeSpills") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dirOf = (threadId: ThreadId) => codeModeThreadDirs(config.stateDir, threadId).spills;
  let counter = 0;

  const writeFailed = (cause: unknown) =>
    oniError("internal", "The result could not be spilled.", { data: { cause: String(cause) } });

  /** LRU by mtime: the oldest spills go first, each leaving a tombstone. */
  const enforceQuota = Effect.fnUntraced(function* (dir: string) {
    const names = yield* fs.readDirectory(dir);
    const files = yield* Effect.forEach(
      names.filter((name) => !name.endsWith(TOMBSTONE_SUFFIX)),
      (name) =>
        fs.stat(path.join(dir, name)).pipe(
          Effect.map((info) => ({
            name,
            size: Number(info.size),
            mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
          })),
          Effect.orElseSucceed(() => undefined),
        ),
    );
    const live = files
      .filter((file) => file !== undefined)
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
    let total = live.reduce((sum, file) => sum + file.size, 0);
    for (const file of live) {
      if (total <= SPILL_THREAD_MAX_BYTES) break;
      const full = path.join(dir, file.name);
      yield* fs.remove(full, { force: true });
      yield* fs.writeFileString(`${full}${TOMBSTONE_SUFFIX}`, "");
      total -= file.size;
    }
  });

  // The counter leads the name, so spills written in the same millisecond still age in order.
  const nextBase = (owner: SpillOwner) => {
    counter += 1;
    return `${String(counter).padStart(10, "0")}-${owner.execId}`;
  };

  const reserve = Effect.fn("CodeModeSpills.reserve")(function* (
    owner: SpillOwner,
    suffix: string,
  ) {
    const dir = dirOf(owner.threadId);
    yield* fs.makeDirectory(dir, { recursive: true });
    return path.join(dir, `${nextBase(owner)}.${suffix}`);
  }, Effect.mapError(writeFailed));

  const spill = Effect.fn("CodeModeSpills.spill")(
    function* (owner: SpillOwner, value: unknown) {
      const dir = dirOf(owner.threadId);
      const plan = spillFiles(value, nextBase(owner));
      yield* fs.makeDirectory(dir, { recursive: true });
      let bytes = 0;
      for (const [name, data] of plan.files) {
        yield* fs.writeFile(path.join(dir, name), data);
        bytes += data.byteLength;
      }
      yield* enforceQuota(dir);
      return { path: path.join(dir, plan.main), bytes, format: plan.format };
    },
    Effect.mapError((error) => (isOniError(error) ? error : writeFailed(error))),
  );

  const purgedError = (target: string, tool: string) =>
    oniError("not_found", `The spill ${path.basename(target)} was purged to stay under 64 MiB.`, {
      reason: "spill_purged",
      tool,
    });

  const whenPresent = <A>(target: string, tool: string, read: Effect.Effect<A, OniError>) =>
    read.pipe(
      Effect.catchIf(
        (error) => error.code === "not_found",
        (error) =>
          fs.exists(`${target}${TOMBSTONE_SUFFIX}`).pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((purged) => Effect.fail(purged ? purgedError(target, tool) : error)),
          ),
      ),
    );

  return CodeModeSpills.of({
    admit: admitReply,
    spill,
    reserve,
    read: Effect.fn("CodeModeSpills.read")(function* (_threadId, target, input) {
      return yield* whenPresent(target, "oni.fs.read", readFileSlice(target, input));
    }),
    lines: Effect.fn("CodeModeSpills.lines")(function* (_threadId, target, input) {
      return yield* whenPresent(target, "oni.fs.lines", readFileLines(target, input));
    }),
    purge: Effect.fn("CodeModeSpills.purge")(function* (threadId) {
      yield* fs.remove(dirOf(threadId), { recursive: true, force: true }).pipe(Effect.ignore);
    }),
  });
});

export const layer = Layer.effect(CodeModeSpills, make);
