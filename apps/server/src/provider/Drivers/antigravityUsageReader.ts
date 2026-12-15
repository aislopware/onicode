// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs stats (ctime), dirent walks, direct readonly node:sqlite reads, and node:zlib zstd verification for high-throughput conversation scanning.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import { pipe } from "effect/Function";

import type { UsageRecord } from "@onicode/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const statFile = NodeUtil.promisify(NodeFS.stat);
const STAT_CONCURRENCY = 32;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    const first = bytes[offset++];
    if (first === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (wanted !== undefined && !wanted.has(number)) continue;
    const entries = result.get(number);
    if (entries === undefined) result.set(number, [value]);
    else entries.push(value);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : utf8Decoder.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

// Effort and routing variants share the base model's price. `-h` is
// Gemini-only: LiteLLM prices other `-h` ids (e.g. glm-4.7-h) separately.
export const antigravityRateModel = (model: string) => {
  const base =
    model.startsWith("gemini-") && model.endsWith("-h")
      ? model.slice(0, -2)
      : model.replace(
          /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
          "",
        );
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : model === "gemini-pro-orchestrator-neon"
        ? "gemini-4-neon"
        : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
          ? "gemini-4-argon"
          : model === "gemini-pro-orchestrator"
            ? "gemini-4-carbon"
            : base === "gemini-3-flash"
              ? "gemini-3-flash-preview"
              : base;
};

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) models.set(id, model);
  else if (
    previous !== model &&
    (previous === null ||
      model === null ||
      antigravityRateModel(previous) !== antigravityRateModel(model))
  )
    models.set(id, null);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ??
        timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestamp(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

export interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/** Batch rows while capping per-page blob bytes so multi-MB rows cannot stall the event loop. */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 256;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  return yield* Effect.acquireUseRelease(
    decode(() => {
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        db.exec("PRAGMA busy_timeout = 100");
        db.exec("BEGIN");
        return db;
      } catch (cause) {
        try {
          db.close();
        } catch {}
        throw cause;
      }
    }),
    (db) =>
      Effect.gen(function* () {
        const tables = yield* decode(
          () =>
            new Set(
              db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => row["name"]),
            ),
        );
        // Not a conversation store, e.g. agy's conversation_summaries.db index.
        if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
        // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
        const readMetadata = Effect.fnUntraced(function* (
          query: string,
          pageRows: number,
          step: boolean,
        ) {
          const statement = yield* decode(() => db.prepare(query));
          const entries: Array<{ idx: number; entry: Metadata }> = [];
          let after = -Infinity;
          while (true) {
            const page = yield* decode(() => {
              const rows = statement.all(after, pageRows);
              let lastRowId = after;
              for (const row of rows) {
                const rowId = row["row_id"];
                if (typeof rowId === "number") lastRowId = rowId;
                // Filter outside SQL to bound scans to one page, including rows without metadata.
                const data = row["data"];
                if (step && data === null) continue;
                const idx = row["idx"];
                if (typeof idx !== "number") {
                  throw new Error("Invalid Antigravity metadata idx");
                }
                entries.push({ idx, entry: metadata(blob(data), step) });
              }
              return { count: rows.length, lastRowId };
            });
            if (page.count < pageRows) break;
            after = page.lastRowId;
            yield* Effect.yieldNow;
          }
          return entries.sort((a, b) => a.idx - b.idx);
        });
        const generations = tables.has("gen_metadata")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
              GENERATION_PAGE_ROWS,
              false,
            )
          : [];
        let trajectoryTimestamp: number | null = null;
        if (tables.has("trajectory_metadata_blob")) {
          const rows = yield* decode(() =>
            db.prepare("SELECT data FROM trajectory_metadata_blob").all(),
          );
          for (const row of rows) {
            trajectoryTimestamp ??= yield* decode(() =>
              pipe(
                blob(row["data"]),
                (bytes) => fields(bytes, TRAJECTORY_FIELDS),
                (message) => nested(message, 2, TIMESTAMP_FIELDS),
                timestamp,
              ),
            );
          }
        }
        const steps = tables.has("steps")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
              STEP_PAGE_ROWS,
              true,
            )
          : [];
        return yield* decode(() => {
          const models = new Map<number, string | null>();
          for (const { entry } of [...generations, ...steps]) {
            if (entry.modelId > 0 && isConcreteModel(entry.model))
              rememberModel(models, entry.modelId, entry.model);
          }
          return {
            candidates: usageCandidates(
              sessionId,
              generations,
              steps,
              trajectoryTimestamp,
              fallbackTimestamp,
            ),
            models,
          };
        });
      }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK");
        } catch {}
        try {
          db.close();
        } catch {}
      }),
  );
});

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

export type AntigravityDatabaseData = Effect.Success<ReturnType<typeof readDatabase>>;

export interface CachedDatabase {
  readonly root?: string;
  readonly fingerprint: string;
  readonly data: AntigravityDatabaseData;
  readonly goneAt?: number | null;
}

export interface AntigravityUsageFile {
  readonly root: string;
  readonly path: string;
  readonly records: readonly UsageRecord[];
}

export interface AntigravityResolvedSnapshot {
  readonly rootsKey: string;
  readonly signature: string;
  readonly files: readonly AntigravityUsageFile[];
  readonly errors: readonly string[];
  readonly existingDirs: ReadonlySet<string>;
}

export interface AntigravityUsageCache {
  readonly databases: Map<string, CachedDatabase>;
  /** Canonical DB paths updated since the last persist, for incremental SQLite writes. */
  readonly dirtyKeys: Set<string>;
  resolved: AntigravityResolvedSnapshot | undefined;
  lastScannedAtMs: number;
  /** Monotonic counter incremented whenever cached DB usage changes. */
  generation: number;
  dirty: boolean;
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => ({
  databases: new Map(),
  dirtyKeys: new Set(),
  resolved: undefined,
  lastScannedAtMs: 0,
  generation: 0,
  dirty: false,
});

export const ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
export const ANTIGRAVITY_CACHE_VERSION = 2 as const;
const USAGE_CACHE_SQLITE_FILE_NAME = "usage-cache.sqlite";

type SerializedCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: readonly string[],
];

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly n?: true;
  readonly m?: readonly (readonly [number, number | null])[];
  readonly c?: readonly SerializedCandidate[];
}

function serializeDatabaseEntry(
  entry: CachedDatabase,
  intern: (value: string) => number,
): SerializedDatabaseEntry {
  if (entry.data === null) {
    return { f: entry.fingerprint, n: true };
  }
  const models: Array<readonly [number, number | null]> = [];
  for (const [id, model] of entry.data.models) {
    models.push([id, model === null ? null : intern(model)]);
  }
  return {
    f: entry.fingerprint,
    m: models,
    c: entry.data.candidates.map((candidate) => [
      candidate.record.timestampMs,
      intern(candidate.record.model),
      intern(candidate.record.sessionId),
      candidate.record.totals.uncachedInputTokens,
      candidate.record.totals.cachedInputTokens,
      candidate.record.totals.cacheCreationTokens,
      candidate.record.totals.outputTokens,
      candidate.record.totals.reasoningTokens,
      candidate.record.dedupeKey,
      candidate.modelId,
      candidate.modelQuality,
      candidate.timestampQuality,
      candidate.keys,
    ]),
  };
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function deserializeDatabaseEntry(
  raw: unknown,
  stringAt: (index: unknown) => string | undefined,
): Pick<CachedDatabase, "fingerprint" | "data"> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Partial<SerializedDatabaseEntry>;
  if (typeof entry.f !== "string") return null;
  if (entry.n === true) {
    return { fingerprint: entry.f, data: null };
  }
  if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) return null;
  const models = new Map<number, string | null>();
  for (const row of entry.m) {
    if (!Array.isArray(row) || row.length !== 2 || !isFiniteNumber(row[0])) return null;
    const value = row[1] === null ? null : stringAt(row[1]);
    if (row[1] !== null && value === undefined) return null;
    models.set(row[0], value ?? null);
  }
  const candidates: UsageCandidate[] = [];
  for (const row of entry.c) {
    if (!Array.isArray(row) || row.length !== 13) return null;
    const [
      timestampMs,
      modelIndex,
      sessionIndex,
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      dedupeKey,
      modelId,
      modelQuality,
      timestampQuality,
      keys,
    ] = row as readonly unknown[];
    const model = stringAt(modelIndex);
    const sessionId = stringAt(sessionIndex);
    if (
      !isFiniteNumber(timestampMs) ||
      model === undefined ||
      sessionId === undefined ||
      !isNonNegativeInt(uncachedInputTokens) ||
      !isNonNegativeInt(cachedInputTokens) ||
      !isNonNegativeInt(cacheCreationTokens) ||
      !isNonNegativeInt(outputTokens) ||
      !isNonNegativeInt(reasoningTokens) ||
      (dedupeKey !== null && typeof dedupeKey !== "string") ||
      !isNonNegativeInt(modelId) ||
      !isNonNegativeInt(modelQuality) ||
      !isNonNegativeInt(timestampQuality) ||
      !Array.isArray(keys) ||
      !keys.every((key): key is string => typeof key === "string")
    ) {
      return null;
    }
    candidates.push({
      record: {
        provider: "antigravity",
        sessionId,
        timestampMs,
        model,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey,
      },
      modelId,
      modelQuality,
      keys,
      timestampQuality,
    });
  }
  return { fingerprint: entry.f, data: { candidates, models } };
}

/** Encodes a single database entry with local string interning for zstd storage in `agy_database`. */
export function encodeAntigravityDatabasePayload(entry: CachedDatabase): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  return JSON.stringify({
    version: ANTIGRAVITY_CACHE_VERSION,
    strings,
    database: serializeDatabaseEntry(entry, intern),
  });
}

export function decodeAntigravityDatabasePayload(
  raw: string,
): Pick<CachedDatabase, "fingerprint" | "data"> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const root = parsed as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly database?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== ANTIGRAVITY_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string")
  ) {
    return null;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;
  return deserializeDatabaseEntry(root.database, stringAt);
}

export function encodeAntigravityUsageCache(cache: AntigravityUsageCache): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  const databases: Record<string, SerializedDatabaseEntry> = {};
  for (const [canonical, entry] of cache.databases) {
    databases[canonical] = serializeDatabaseEntry(entry, intern);
  }
  return JSON.stringify({ version: ANTIGRAVITY_CACHE_VERSION, strings, databases });
}

export function decodeAntigravityUsageCache(document: unknown): Map<string, CachedDatabase> {
  const databases = new Map<string, CachedDatabase>();
  if (typeof document !== "object" || document === null) return databases;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== ANTIGRAVITY_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return databases;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;

  for (const [canonical, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    const decoded = deserializeDatabaseEntry(raw, stringAt);
    if (decoded !== null) databases.set(canonical, decoded);
  }
  return databases;
}

function isWithinNativePath(filePath: string, root: string): boolean {
  const relative = NodePath.relative(root, filePath);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
}

function verifyAntigravityDatabaseRowBlob(data: unknown, expectedRowFingerprint: string): boolean {
  if (!(data instanceof Uint8Array) || data.byteLength === 0) return false;
  try {
    const json = NodeZlib.zstdDecompressSync(data).toString("utf8");
    const decoded = decodeAntigravityDatabasePayload(json);
    return decoded !== null && decoded.fingerprint === expectedRowFingerprint;
  } catch {
    return false;
  }
}

/**
 * Checks whether a conversation DB's usage is committed in `usage-cache.sqlite`'s `agy_database`
 * table so Antigravity GC can verify historical usage is preserved before removing the DB.
 * Requires an exact `expectedFingerprint`, `meta.import_state = 'complete'` inside the same
 * SQLite read transaction, and a cleanly decodable zstd payload matching that fingerprint.
 */
export function isAntigravityDbUsageSaved(
  stateDir: string,
  dbPath: string,
  options: { readonly expectedFingerprint: string },
): boolean {
  const expectedFingerprint = options.expectedFingerprint;
  if (expectedFingerprint.length === 0) return false;
  const cacheDbPath = NodePath.join(stateDir, USAGE_CACHE_SQLITE_FILE_NAME);
  if (!NodeFS.existsSync(cacheDbPath)) return false;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(cacheDbPath, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 5000");
    const candidates = new Set<string>([dbPath]);
    try {
      candidates.add(NodeFS.realpathSync(dbPath));
    } catch {}
    db.exec("BEGIN");
    try {
      const importStateRow = db
        .prepare("SELECT value FROM meta WHERE key = 'import_state'")
        .get() as { readonly value?: unknown } | undefined;
      if (importStateRow?.value !== "complete") {
        db.exec("COMMIT");
        return false;
      }
      const stmt = db.prepare("SELECT fingerprint, data FROM agy_database WHERE path = ?");
      let matched = false;
      for (const candidate of candidates) {
        const row = stmt.get(candidate) as
          | { readonly fingerprint?: unknown; readonly data?: unknown }
          | undefined;
        if (
          row !== undefined &&
          typeof row.fingerprint === "string" &&
          row.fingerprint === expectedFingerprint &&
          verifyAntigravityDatabaseRowBlob(row.data, row.fingerprint)
        ) {
          matched = true;
          break;
        }
      }
      db.exec("COMMIT");
      return matched;
    } catch (cause) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {}
      throw cause;
    }
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Lists conversation DB paths and their committed fingerprints from `usage-cache.sqlite`'s
 * `agy_database` table, enforcing `meta.import_state = 'complete'` and valid zstd payload decode.
 */
export function listSavedAntigravityDbFingerprints(
  stateDir: string,
  options?: { readonly root?: string; readonly includeGone?: boolean },
): ReadonlyMap<string, string> {
  const saved = new Map<string, string>();
  const cacheDbPath = NodePath.join(stateDir, USAGE_CACHE_SQLITE_FILE_NAME);
  if (!NodeFS.existsSync(cacheDbPath)) return saved;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(cacheDbPath, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 5000");
    const filterRoot = options?.root;
    let canonicalFilterRoot = filterRoot;
    if (filterRoot !== undefined) {
      try {
        canonicalFilterRoot = NodeFS.realpathSync(filterRoot);
      } catch {}
    }
    db.exec("BEGIN");
    try {
      const importStateRow = db
        .prepare("SELECT value FROM meta WHERE key = 'import_state'")
        .get() as { readonly value?: unknown } | undefined;
      if (importStateRow?.value !== "complete") {
        db.exec("COMMIT");
        return saved;
      }
      const includeGone = options?.includeGone ?? true;
      const rows = db
        .prepare(
          includeGone
            ? "SELECT path, root, fingerprint, data FROM agy_database"
            : "SELECT path, root, fingerprint, data FROM agy_database WHERE gone_at IS NULL",
        )
        .all() as Array<{
        readonly path?: unknown;
        readonly root?: unknown;
        readonly fingerprint?: unknown;
        readonly data?: unknown;
      }>;
      for (const row of rows) {
        if (
          typeof row.path !== "string" ||
          typeof row.root !== "string" ||
          typeof row.fingerprint !== "string" ||
          row.fingerprint.length === 0
        ) {
          continue;
        }
        if (
          filterRoot !== undefined &&
          row.root !== filterRoot &&
          row.root !== canonicalFilterRoot &&
          !isWithinNativePath(row.path, filterRoot) &&
          (canonicalFilterRoot === undefined || !isWithinNativePath(row.path, canonicalFilterRoot))
        ) {
          continue;
        }
        if (!verifyAntigravityDatabaseRowBlob(row.data, row.fingerprint)) {
          continue;
        }
        saved.set(row.path, row.fingerprint);
      }
      db.exec("COMMIT");
      return saved;
    } catch (cause) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {}
      throw cause;
    }
  } catch {
    return saved;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Lists conversation DB paths committed in `usage-cache.sqlite`'s `agy_database` table,
 * enforcing `meta.import_state = 'complete'` and valid zstd payload decode.
 */
export function listSavedAntigravityDbPaths(
  stateDir: string,
  options?: { readonly root?: string; readonly includeGone?: boolean },
): ReadonlySet<string> {
  return new Set(listSavedAntigravityDbFingerprints(stateDir, options).keys());
}

const resolveCandidates = Effect.fn("readAntigravityUsage.resolveCandidates")(function* (
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
) {
  const models = new Map<number, string | null>();
  for (const { data } of pending) {
    for (const [id, model] of data.models) rememberModel(models, id, model);
  }
  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = pending.map(
    ({ root, path }) => ({ root, path, records: [] }),
  );
  const identities = new Map<string, number>();
  const groups: Array<
    UsageCandidate & { parent: number; size: number; owner: number; fileIndex: number }
  > = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (candidate: UsageCandidate, fileIndex: number) => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };
  for (const [fileIndex, { data }] of pending.entries()) {
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality:
            candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }
  for (const [index, group] of groups.entries()) {
    if (group.parent === index) {
      files[group.fileIndex]!.records.push(withRateModel(group.record));
    }
  }
  return files as readonly AntigravityUsageFile[];
});

function filterFilesBySinceMs(
  files: readonly AntigravityUsageFile[],
  sinceMs: number,
): readonly AntigravityUsageFile[] {
  if (sinceMs <= 0) return files;
  return files.map((file) => ({
    root: file.root,
    path: file.path,
    records: file.records.filter((record) => record.timestampMs >= sinceMs),
  }));
}

interface DiscoveredDb {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
}

interface StattedDb extends DiscoveredDb {
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function statDatabases(discovered: readonly DiscoveredDb[]): Promise<readonly StattedDb[]> {
  const results: Array<StattedDb | undefined> = Array.from({ length: discovered.length });
  const queue = discovered.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      try {
        const stat = await statFile(item.path);
        const mainPart = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let walPart = "-";
        try {
          const wal = await statFile(`${item.path}-wal`);
          // Our own read-only open creates an empty WAL; it holds no commits, so match a missing one.
          if (wal.size > 0) walPart = `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
        } catch {}
        results[index] = {
          ...item,
          fingerprint: `${mainPart}/${walPart}`,
          mtimeMs: stat.mtimeMs,
        };
      } catch {
        results[index] = { ...item, fingerprint: null, mtimeMs: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, discovered.length) }, worker));
  return results as readonly StattedDb[];
}

export const readAntigravityUsageFromCache = Effect.fn("readAntigravityUsageFromCache")(function* (
  roots: readonly string[],
  sinceMs: number,
  cache: AntigravityUsageCache,
) {
  const pathService = yield* Path.Path;
  const rootsKey = roots.join("\0");
  if (cache.resolved?.rootsKey === rootsKey) {
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs: cache.resolved.existingDirs,
    };
  }
  // Build a provisional view from disk-loaded databases without touching the filesystem.
  const isWithin = (filePath: string, root: string) => {
    const relative = pathService.relative(root, filePath);
    return (
      relative !== ".." &&
      !relative.startsWith(`..${pathService.sep}`) &&
      !pathService.isAbsolute(relative)
    );
  };
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const compareSegments = (a: readonly string[], b: readonly string[]) => {
    const min = Math.min(a.length, b.length);
    for (let index = 0; index < min; index += 1) {
      const cmp = a[index]!.localeCompare(b[index]!);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  };
  for (const root of roots) {
    // Match readAntigravityUsage's depth-first entry-name walk order so equal-quality dedupe
    // tie-breaks assign the exact same owner model and session as a fresh disk scan.
    const withinRoot: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const canonical of cache.databases.keys()) {
      if (visited.has(canonical) || !isWithin(canonical, root)) continue;
      withinRoot.push({
        canonical,
        segments: pathService.relative(root, canonical).split(pathService.sep),
      });
    }
    withinRoot.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinRoot) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry?.data !== null && entry?.data !== undefined) {
        pending.push({ root, path: canonical, data: entry.data });
      }
    }
  }
  const files = yield* resolveCandidates(pending);
  return {
    files: filterFilesBySinceMs(files, sinceMs),
    errors: [] as readonly string[],
    existingDirs,
  };
});

export interface AntigravityWalkFs {
  readonly readdir: typeof NodeFSP.readdir;
  readonly lstat: typeof NodeFSP.lstat;
}

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
  options?: { readonly walkFs?: AntigravityWalkFs },
) {
  const walkFs: AntigravityWalkFs = options?.walkFs ?? NodeFSP;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const nowMs = yield* Clock.currentTimeMillis;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const rootsKey = roots.join("\0");
  const errors: string[] = [];
  const rootWalkErrors = new Set<string>();
  const existingDirs = new Set<string>();
  const walkedRoots = new Set<string>();
  const canonicalRootByRoot = new Map<string, string>();
  const visited = new Set<string>();
  const discovered: DiscoveredDb[] = [];

  const isWithin = (filePath: string, root: string) => {
    const relative = pathService.relative(root, filePath);
    return (
      relative !== ".." &&
      !relative.startsWith(`..${pathService.sep}`) &&
      !pathService.isAbsolute(relative)
    );
  };
  const compareSegments = (a: readonly string[], b: readonly string[]) => {
    const min = Math.min(a.length, b.length);
    for (let index = 0; index < min; index += 1) {
      const cmp = a[index]!.localeCompare(b[index]!);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  };

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    root: string,
    canonicalDirectory: string,
  ): Effect.fn.Return<void> {
    interface ListedEntry {
      readonly name: string;
      readonly isSymlink: boolean;
      readonly isDir: boolean;
      readonly isFile: boolean;
      readonly typeKnown: boolean;
    }
    const entries = yield* Effect.promise(async (): Promise<ListedEntry[] | null> => {
      try {
        const dirents = await walkFs.readdir(directory, { withFileTypes: true });
        return dirents.map((entry) => {
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          const typeKnown =
            isDir ||
            isFile ||
            entry.isFIFO() ||
            entry.isSocket() ||
            entry.isBlockDevice() ||
            entry.isCharacterDevice();
          return {
            name: entry.name,
            isSymlink: entry.isSymbolicLink(),
            isDir,
            isFile,
            typeKnown,
          };
        });
      } catch (cause: unknown) {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause
            ? (cause as { readonly code?: unknown }).code
            : undefined;
        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === "ENOENT") {
          try {
            const names = await walkFs.readdir(directory);
            return names.map((name) => ({
              name,
              isSymlink: false,
              isDir: false,
              isFile: false,
              typeKnown: false,
            }));
          } catch (retryCause: unknown) {
            const retryCode =
              typeof retryCause === "object" && retryCause !== null && "code" in retryCause
                ? (retryCause as { readonly code?: unknown }).code
                : undefined;
            if (retryCode !== "ENOENT") {
              errors.push(directory);
              rootWalkErrors.add(root);
            }
            return null;
          }
        }
        errors.push(directory);
        rootWalkErrors.add(root);
        return null;
      }
    });
    if (entries === null) return;
    if (directory === root) existingDirs.add(root);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      if (entry.isSymlink) continue;
      const entryPath = pathService.join(directory, entry.name);
      let { isDir, isFile, typeKnown } = entry;
      if (!typeKnown) {
        const statResult = yield* Effect.promise(async () => {
          try {
            return { ok: true as const, stat: await walkFs.lstat(entryPath) };
          } catch (cause: unknown) {
            const code =
              typeof cause === "object" && cause !== null && "code" in cause
                ? (cause as { readonly code?: unknown }).code
                : undefined;
            return { ok: false as const, code };
          }
        });
        if (statResult.ok) {
          if (statResult.stat.isSymbolicLink()) continue;
          isDir = statResult.stat.isDirectory();
          isFile = statResult.stat.isFile();
          typeKnown = true;
        } else {
          // A non-ENOENT lstat failure (e.g. EACCES / EIO) means this root walk is incomplete;
          // mark rootWalkErrors so cached DBs below this root are not falsely stamped gone_at.
          if (statResult.code !== "ENOENT") {
            errors.push(entryPath);
            rootWalkErrors.add(root);
          }
          continue;
        }
      }
      if (isDir) {
        const nextCanonical = pathService.join(canonicalDirectory, entry.name);
        yield* walk(entryPath, root, nextCanonical);
      } else if ((isFile || !typeKnown) && entry.name.endsWith(".db")) {
        const canonical = pathService.join(canonicalDirectory, entry.name);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        discovered.push({ root, path: entryPath, canonical });
      }
    }
  });

  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    canonicalRootByRoot.set(root, canonicalRoot);
    yield* walk(root, root, canonicalRoot);
    if (existingDirs.has(root) && !rootWalkErrors.has(root)) {
      walkedRoots.add(root);
    }
  }

  const statted = yield* Effect.promise(() => statDatabases(discovered));

  let allCacheHit = cache?.resolved?.rootsKey === rootsKey;

  interface ResolvedDbEntry {
    readonly root: string;
    readonly canonicalRoot: string;
    readonly path: string;
    readonly canonical: string;
    readonly fingerprint: string;
    readonly goneAt: number | null;
    readonly data: AntigravityDatabaseData;
  }
  const resolvedByRoot = new Map<string, ResolvedDbEntry[]>();
  const resolvedCanonicals = new Set<string>();
  const pushResolved = (entry: ResolvedDbEntry) => {
    resolvedCanonicals.add(entry.canonical);
    let bucket = resolvedByRoot.get(entry.root);
    if (bucket === undefined) {
      bucket = [];
      resolvedByRoot.set(entry.root, bucket);
    }
    bucket.push(entry);
  };

  for (const item of statted) {
    const canonicalRoot = canonicalRootByRoot.get(item.root) ?? item.root;
    const cached = cache?.databases.get(item.canonical);
    if (item.fingerprint === null) {
      errors.push(item.path);
      allCacheHit = false;
      // Never evict previously cached usage on a failed stat; keep reporting prior totals.
      if (cached !== undefined) {
        pushResolved({
          root: item.root,
          canonicalRoot,
          path: item.path,
          canonical: item.canonical,
          fingerprint: cached.fingerprint,
          goneAt: cached.goneAt ?? null,
          data: cached.data,
        });
      }
      continue;
    }
    let data: AntigravityDatabaseData;
    if (cached?.fingerprint === item.fingerprint) {
      data = cached.data;
      if (cached.goneAt != null) {
        cache!.databases.set(item.canonical, {
          root: item.root,
          fingerprint: item.fingerprint,
          data,
          goneAt: null,
        });
        cache!.dirtyKeys.add(item.canonical);
        cache!.generation += 1;
        cache!.dirty = true;
        allCacheHit = false;
      } else if (cached.root === undefined) {
        cache!.databases.set(item.canonical, {
          ...cached,
          root: item.root,
        });
      }
    } else {
      allCacheHit = false;
      const read = yield* readDatabase(
        item.path,
        pathService.basename(item.path, ".db"),
        item.mtimeMs,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => {
          errors.push(item.path);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!read.ok) {
        // Never evict an existing cached row when a DB is temporarily locked or corrupted.
        if (cached !== undefined) {
          pushResolved({
            root: item.root,
            canonicalRoot,
            path: item.path,
            canonical: item.canonical,
            fingerprint: cached.fingerprint,
            goneAt: cached.goneAt ?? null,
            data: cached.data,
          });
        }
        continue;
      }
      data = read.value;
      if (cache !== undefined) {
        cache.databases.set(item.canonical, {
          root: item.root,
          fingerprint: item.fingerprint,
          data,
          goneAt: null,
        });
        cache.dirtyKeys.add(item.canonical);
        cache.generation += 1;
        cache.dirty = true;
      }
    }
    pushResolved({
      root: item.root,
      canonicalRoot,
      path: item.path,
      canonical: item.canonical,
      fingerprint: item.fingerprint,
      goneAt: null,
      data,
    });
  }

  // Missing DBs under a successfully walked root are stamped with `gone_at` instead of deleted,
  // and stay included in returned usage so GC never erases historical Antigravity spend.
  if (cache !== undefined) {
    for (const root of roots) {
      const canonicalRoot = canonicalRootByRoot.get(root) ?? root;
      const walked = walkedRoots.has(root);
      for (const [canonical, cached] of cache.databases) {
        if (visited.has(canonical) || resolvedCanonicals.has(canonical)) continue;
        const belongsToRoot =
          cached.root === root ||
          cached.root === canonicalRoot ||
          isWithin(canonical, canonicalRoot) ||
          isWithin(canonical, root);
        if (!belongsToRoot) continue;
        let goneAt = cached.goneAt ?? null;
        if (walked && goneAt === null) {
          goneAt = nowMs;
          cache.databases.set(canonical, {
            root: cached.root ?? root,
            fingerprint: cached.fingerprint,
            data: cached.data,
            goneAt,
          });
          cache.dirtyKeys.add(canonical);
          cache.generation += 1;
          cache.dirty = true;
          allCacheHit = false;
        }
        pushResolved({
          root,
          canonicalRoot,
          path: canonical,
          canonical,
          fingerprint: cached.fingerprint,
          goneAt,
          data: cached.data,
        });
      }
    }
  }

  // Keep deterministic depth-first path-segment order across live and gone DBs so equal-quality
  // cross-file dedupe tie-breaks remain unchanged after a DB is deleted.
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const signatureParts: string[] = [];
  for (const root of roots) {
    const entries = resolvedByRoot.get(root);
    if (entries === undefined || entries.length === 0) continue;
    const sorted = entries
      .map((entry) => ({
        entry,
        segments: pathService.relative(entry.canonicalRoot, entry.canonical).split(pathService.sep),
      }))
      .sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { entry } of sorted) {
      signatureParts.push(
        `${entry.root}\0${entry.canonical}\0${entry.fingerprint}\0${entry.goneAt ?? ""}`,
      );
      if (entry.data !== null) {
        pending.push({ root: entry.root, path: entry.path, data: entry.data });
      }
    }
  }

  const signature = `${errors.join("\0")}\u0001${signatureParts.join("\u0002")}`;

  if (allCacheHit && cache?.resolved !== undefined && cache.resolved.signature === signature) {
    cache.resolved = { ...cache.resolved, rootsKey, existingDirs };
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs,
    };
  }

  const allFiles = yield* resolveCandidates(pending);
  if (cache !== undefined) {
    cache.resolved = {
      rootsKey,
      signature,
      files: allFiles,
      errors: [...errors],
      existingDirs,
    };
  }
  return { files: filterFilesBySinceMs(allFiles, sinceMs), errors, existingDirs };
});
