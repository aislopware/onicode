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
import { codeModeExecTag, codeModeThreadDirs } from "./codeModePaths.ts";

const SPILL_REPLY_MAX_BYTES = 12 * 1024 * 1024;
const SPILL_THREAD_MAX_BYTES = 64 * 1024 * 1024;
/** A purged spill is overwritten with this line, so reading it as JSON says what happened. */
export const spillTombstone = (bytes: number) =>
  `${JSON.stringify({ purged: true, bytes, reason: "spill_purged" })}\n`;
const TOMBSTONE_MAX_BYTES = 128;
const isOniError = Schema.is(OniError);

/** Whether a gate reply goes back over the IPC: a JSON-size estimate against the 12 MiB cap. */
export const admitReply = (value: unknown) => {
  const estimate = value instanceof Uint8Array ? value.byteLength : jsonLength(value);
  return { admitted: estimate <= SPILL_REPLY_MAX_BYTES, estimate };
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

/**
 * The value to write: an array as JSONL; a value whose largest array dominates, split in two, its
 * envelope naming the sidecar by `pathOf`, the path the script reads it from.
 */
const spillFiles = (value: unknown, base: string, pathOf: (name: string) => string) => {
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
        [largest.key]: { spilledTo: pathOf(sidecar), items: largest.items.length },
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

/**
 * LRU by mtime: the oldest spills in `dir` go first, each overwritten by its tombstone. `keep`, the
 * files just written, are never purged: their paths are about to be handed out.
 */
export const spillQuota = (fs: FileSystem.FileSystem, path: Path.Path) =>
  Effect.fnUntraced(function* (dir: string, keep: ReadonlySet<string> = new Set()) {
    const names = yield* fs.readDirectory(dir);
    const files = yield* Effect.forEach(names, (name) =>
      fs.stat(path.join(dir, name)).pipe(
        Effect.map((info) => ({
          name,
          size: Number(info.size),
          mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
        })),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const present = files.filter((file) => file !== undefined);
    let total = present.reduce((sum, file) => sum + file.size, 0);
    const live = present
      .filter((file) => file.size > TOMBSTONE_MAX_BYTES && !keep.has(file.name))
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
    for (const file of live) {
      if (total <= SPILL_THREAD_MAX_BYTES) break;
      const tombstone = spillTombstone(file.size);
      yield* fs.writeFileString(path.join(dir, file.name), tombstone);
      total -= file.size - tombstone.length;
    }
  });

export class CodeModeSpills extends Context.Service<
  CodeModeSpills,
  {
    readonly admit: typeof admitReply;
    readonly spill: (owner: SpillOwner, value: unknown) => Effect.Effect<RunCodeSpill, OniError>;
    /** Writes a script's whole result text, cut from what the model reads; returns its path. */
    readonly writeText: (owner: SpillOwner, text: string) => Effect.Effect<string, OniError>;
    /**
     * Writes a script's whole result text and, when `value` is given, a companion raw value file
     * (`.value.json` or `.value.txt`) under the same base name so scripts can parse it without the
     * `[ok · ...]` header line.
     */
    readonly writeTextWithValue: (
      owner: SpillOwner,
      text: string,
      value?: { readonly kind: "json" | "text"; readonly content: string },
    ) => Effect.Effect<{ readonly text: string; readonly value?: string }, OniError>;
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

  const enforceQuota = spillQuota(fs, path);

  // Leading counter ages same-millisecond spills in order; 8-char hash avoids collisions across restarts.
  const nextBase = (owner: SpillOwner) => {
    counter += 1;
    return `${String(counter).padStart(6, "0")}-${codeModeExecTag(owner.execId)}`;
  };

  const spill = Effect.fn("CodeModeSpills.spill")(
    function* (owner: SpillOwner, value: unknown) {
      const dir = dirOf(owner.threadId);
      const plan = spillFiles(value, nextBase(owner), (name) => path.join(dir, name));
      yield* fs.makeDirectory(dir, { recursive: true });
      let bytes = 0;
      for (const [name, data] of plan.files) {
        yield* fs.writeFile(path.join(dir, name), data);
        bytes += data.byteLength;
      }
      yield* enforceQuota(dir, new Set(plan.files.map(([name]) => name)));
      return { path: path.join(dir, plan.main), bytes, format: plan.format };
    },
    Effect.mapError((error) => (isOniError(error) ? error : writeFailed(error))),
  );

  const writeTextWithValue = Effect.fn("CodeModeSpills.writeTextWithValue")(function* (
    owner: SpillOwner,
    text: string,
    value?: { readonly kind: "json" | "text"; readonly content: string },
  ) {
    const dir = dirOf(owner.threadId);
    const base = nextBase(owner);
    const textName = `${base}.txt`;
    const textFile = path.join(dir, textName);
    const keep = new Set<string>([textName]);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(textFile, text);
    let valueFile: string | undefined;
    if (value !== undefined) {
      const valueName = `${base}.value.${value.kind === "json" ? "json" : "txt"}`;
      valueFile = path.join(dir, valueName);
      keep.add(valueName);
      yield* fs.writeFileString(valueFile, value.content);
    }
    yield* enforceQuota(dir, keep);
    return valueFile === undefined ? { text: textFile } : { text: textFile, value: valueFile };
  }, Effect.mapError(writeFailed));

  const writeText = Effect.fn("CodeModeSpills.writeText")(function* (
    owner: SpillOwner,
    text: string,
  ) {
    return (yield* writeTextWithValue(owner, text)).text;
  });

  return CodeModeSpills.of({
    admit: admitReply,
    spill,
    writeText,
    writeTextWithValue,
  });
});

export const layer = Layer.effect(CodeModeSpills, make);
