import type { UsageProviderKind } from "@onicode/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@onicode/provider-core/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

export const USAGE_SCAN_CACHE_VERSION = 21 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v21.json";
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  "usage-scan-cache-v20.json",
  "usage-scan-cache-v19.json",
  "usage-scan-cache-v18.json",
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache-v10.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  cacheCreation1hTokens?: number,
  modelCalls?: number,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  readonly t: readonly SerializedRecord[];
  readonly mr: number;
  readonly mt?: readonly number[];
  /**
   * In place of `mt`: the dates after those the scan state `cs` holds. An older server reads such
   * an entry as undated and re-parses the file, keeping its records.
   */
  readonly mx?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

type StateMalformedReaders = ReadonlyMap<
  UsageProviderKind,
  (state: unknown) => readonly number[] | undefined
>;

/** Dates a valid saved scan state holds, for formats that keep them there. */
function makeStateMalformedReaders(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): StateMalformedReaders {
  const isValidState = makeStateValidators(formats);
  return new Map(
    [...formats].map(([provider, format]) => {
      const isValid = isValidState.get(provider)!;
      return [
        provider,
        (state: unknown) =>
          state === null || format.readMalformedRecords === undefined || !isValid(state)
            ? undefined
            : format.readMalformedRecords(state),
      ] as const;
    }),
  );
}

// The dates the scan state holds are left out of `mt`, so a long rollout's are saved once.
function serializeMalformedRecords(
  entry: CachedFile,
  inState: StateMalformedReaders,
): Pick<SerializedFile, "mt" | "mx"> {
  const dates = entry.malformedRecords;
  if (dates.length === 0) return {};
  const held = inState.get(entry.provider)?.(entry.position.state) ?? [];
  const prefix =
    held.length > 0 &&
    held.length <= dates.length &&
    held.every((date, index) => dates[index] === date);
  return prefix ? { mx: dates.slice(held.length) } : { mt: dates };
}

function serializeFile(
  entry: CachedFile,
  tables: InternTables,
  inState: StateMalformedReaders,
): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? ([
          record.unresolvedServiceTierTurnId ?? null,
          record.cacheCreation1hTokens ?? 0,
          record.modelCalls,
        ] as const)
      : record.cacheCreation1hTokens !== undefined
        ? ([record.unresolvedServiceTierTurnId ?? null, record.cacheCreation1hTokens] as const)
        : record.unresolvedServiceTierTurnId !== undefined
          ? ([record.unresolvedServiceTierTurnId] as const)
          : ([] as const)),
  ];
  return {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    t: entry.tailRecords.map(serializeRecord),
    mr: entry.malformedRecords.length,
    ...serializeMalformedRecords(entry, inState),
    ...(entry.position.fileId === undefined ? {} : { fi: entry.position.fileId }),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function makeScanCacheWriter(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>> = new Map(),
): (cache: ScanCache, extra: Readonly<Record<string, unknown>>) => Iterable<string> {
  const tables = makeInternTables();
  const inState = makeStateMalformedReaders(formats);
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    yield '{"files":{';
    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables, inState))}`;
    }
    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export interface CachedFileBlobCodec {
  readonly encode: (entry: CachedFile) => string;
  readonly decode: (raw: string, expectedProvider?: UsageProviderKind) => CachedFile | null;
}

function decodeSerializedRecords(
  rows: readonly unknown[],
  provider: UsageProviderKind,
  version: number,
  models: readonly string[],
  sessions: readonly string[],
): UsageRecord[] | null {
  const records: UsageRecord[] = [];
  const isClaude = provider === "claude";
  const isLegacyGrok = provider === "grok" && version < 17;
  const supportsUnresolvedTier = version >= 7;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < 11) return null;
    const timestampMs = row[0];
    const modelIndex = row[1];
    const sessionIndex = row[2];
    const uncached = row[3];
    const cached = row[4];
    const cacheCreation = row[5];
    const output = row[6];
    const reasoning = row[7];
    const dedupeKey = row[8];
    const reportedCostUsd = row[9];
    const speedIndex = row[10];
    const rateModelIndex = row[11];
    const unresolvedServiceTierTurnId = row[12];
    const cacheCreation1h = row.length > 13 && row[13] !== undefined ? row[13] : 0;
    const modelCalls = row.length > 14 && row[14] !== undefined ? row[14] : 1;

    const speed = typeof speedIndex === "number" ? SPEEDS[speedIndex] : undefined;
    const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
    const rateModel = typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
    if (
      typeof timestampMs !== "number" ||
      !Number.isFinite(timestampMs) ||
      model === undefined ||
      (unresolvedServiceTierTurnId != null && typeof unresolvedServiceTierTurnId !== "string") ||
      typeof cacheCreation1h !== "number" ||
      !Number.isFinite(cacheCreation1h) ||
      typeof modelCalls !== "number" ||
      !Number.isFinite(modelCalls) ||
      modelCalls < 0 ||
      (rateModelIndex != null && rateModel === undefined) ||
      typeof uncached !== "number" ||
      !Number.isFinite(uncached) ||
      typeof cached !== "number" ||
      !Number.isFinite(cached) ||
      typeof cacheCreation !== "number" ||
      !Number.isFinite(cacheCreation) ||
      typeof output !== "number" ||
      !Number.isFinite(output) ||
      typeof reasoning !== "number" ||
      !Number.isFinite(reasoning) ||
      speed === undefined
    ) {
      return null;
    }

    // Unchanged and deleted transcripts may only exist in the cache, so the
    // parser cannot remove their previously saved local placeholders.
    if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;

    const calls = Math.trunc(modelCalls);
    const record: {
      provider: UsageProviderKind;
      timestampMs: number;
      model: string;
      rateModel?: string;
      sessionId: string;
      totals: {
        uncachedInputTokens: number;
        cachedInputTokens: number;
        cacheCreationTokens: number;
        outputTokens: number;
        reasoningTokens: number;
      };
      cacheCreation1hTokens?: number;
      reportedCostUsd: number | null;
      speed: UsageSpeed;
      modelCalls?: number;
      unresolvedServiceTierTurnId?: string;
      dedupeKey: string | null;
    } = {
      provider,
      timestampMs,
      model,
      sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: cacheCreation,
        outputTokens: output,
        reasoningTokens: reasoning,
      },
      reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
      speed,
      dedupeKey:
        typeof dedupeKey !== "string"
          ? null
          : // Saved copies of moved transcripts must still match the re-parsed v17 key.
            isLegacyGrok &&
              dedupeKey.endsWith(`:${model}`) &&
              !dedupeKey.endsWith(`:${timestampMs}:${model}`)
            ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
            : dedupeKey,
    };
    if (rateModel !== undefined) record.rateModel = rateModel;
    if (cacheCreation1h > 0) record.cacheCreation1hTokens = cacheCreation1h;
    if (calls > 1) record.modelCalls = calls;
    if (supportsUnresolvedTier && unresolvedServiceTierTurnId != null) {
      record.unresolvedServiceTierTurnId = unresolvedServiceTierTurnId;
    }
    records.push(record);
  }
  return records;
}

function decodeSerializedFile(
  raw: unknown,
  version: number,
  models: readonly string[],
  sessions: readonly string[],
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  isValidState: ReadonlyMap<UsageProviderKind, (value: unknown) => boolean>,
  inState: StateMalformedReaders,
): CachedFile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Partial<SerializedFile>;
  if (typeof entry.s !== "number" || typeof entry.m !== "number") return null;
  if (entry.p === undefined) return null;
  const format = formats.get(entry.p);
  if (format === undefined) return null;
  if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) return null;
  const malformedCount = entry.mr === undefined ? 0 : entry.mr;
  if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) return null;
  const after = entry.mt === undefined && Array.isArray(entry.mx) ? entry.mx : undefined;
  const held = after === undefined ? undefined : inState.get(entry.p)?.(entry.cs);
  const malformedRecords =
    entry.mt ??
    (held === undefined || after === undefined ? undefined : [...held, ...after]) ??
    (malformedCount === 0 ? [] : undefined);
  if (
    malformedRecords !== undefined &&
    (!Array.isArray(malformedRecords) ||
      malformedRecords.length !== malformedCount ||
      !malformedRecords.every(Number.isFinite))
  ) {
    return null;
  }
  // A count saved without dates cannot be limited to a window, so the file re-parses whole.
  const undated = malformedRecords === undefined;
  // Position fields feed byte offsets and a Buffer allocation in the reader,
  // so anything outside their real ranges must reject the entry: a bogus
  // guard length would otherwise fail every parse of the file, silently
  // dropping its usage instead of costing the documented cold re-parse.
  if (
    typeof entry.o !== "number" ||
    !Number.isSafeInteger(entry.o) ||
    entry.o < 0 ||
    typeof entry.gl !== "number" ||
    !Number.isSafeInteger(entry.gl) ||
    entry.gl < 0 ||
    entry.gl > GUARD_LENGTH ||
    entry.gl > entry.o ||
    typeof entry.gh !== "number" ||
    !Number.isFinite(entry.gh)
  ) {
    return null;
  }
  // Keep history for deleted rollouts, but re-parse incompatible reducer state: v13 Claude 1h
  // cache writes, v17 time-keyed Grok turns, v19 Grok modelCalls, v20 Claude thinking tokens,
  // v21 Grok negative model costs.
  // A v15 Codex reducer billed re-emitted snapshots twice; v16 and v17 kept its unchanged entries without their state.
  const legacy =
    (entry.p === "claude" && version < 20) ||
    (entry.p === "grok" && version < 21) ||
    (format.state !== undefined &&
      (version < 6 ||
        (entry.p === "codex" && (version < 16 || (version < 18 && entry.cs === null)))));
  // A corrupt state disqualifies the entry: resuming with it would attach
  // appended usage to the wrong model or replay fork-copied history.
  if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) return null;
  const resumable = !legacy && !undated;

  const provider = entry.p;
  const records = decodeSerializedRecords(entry.r, provider, version, models, sessions);
  const tailRecords = decodeSerializedRecords(entry.t, provider, version, models, sessions);
  if (records === null || tailRecords === null) return null;

  return {
    size: legacy || undated ? -1 : entry.s,
    mtimeMs: entry.m,
    provider,
    records,
    tailRecords,
    malformedRecords: malformedRecords ?? [],
    position: resumable
      ? {
          ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
          resumeOffset: entry.o,
          guardLength: entry.gl,
          guardHash: entry.gh,
          state: entry.cs,
        }
      : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
  };
}

/** Per-file JSON codec with local string interning, stored zstd-compressed in usage-cache.sqlite. */
export function makeCachedFileBlobCodec(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>> = new Map(),
): CachedFileBlobCodec {
  const isValidState = makeStateValidators(formats);
  const inState = makeStateMalformedReaders(formats);
  return {
    encode: (entry) => {
      const tables = makeInternTables();
      const file = serializeFile(entry, tables, inState);
      return JSON.stringify({
        version: USAGE_SCAN_CACHE_VERSION,
        models: tables.models,
        sessions: tables.sessions,
        file,
      });
    },
    decode: (raw, expectedProvider) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      if (typeof parsed !== "object" || parsed === null) return null;
      const doc = parsed as {
        readonly version?: unknown;
        readonly models?: unknown;
        readonly sessions?: unknown;
        readonly file?: unknown;
      };
      if (
        typeof doc.version !== "number" ||
        doc.version < SPEED_COMPATIBLE_SINCE_VERSION ||
        doc.version > USAGE_SCAN_CACHE_VERSION ||
        !isRecordArray(doc.models) ||
        !isRecordArray(doc.sessions) ||
        !doc.models.every((value): value is string => typeof value === "string") ||
        !doc.sessions.every((value): value is string => typeof value === "string")
      ) {
        return null;
      }
      const decoded = decodeSerializedFile(
        doc.file,
        doc.version,
        doc.models,
        doc.sessions,
        formats,
        isValidState,
        inState,
      );
      if (decoded === null) return null;
      if (expectedProvider !== undefined && decoded.provider !== expectedProvider) return null;
      return decoded;
    },
  };
}

export function encodeCachedFilePayload(
  entry: CachedFile,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>> = new Map(),
): string {
  return makeCachedFileBlobCodec(formats).encode(entry);
}

export function decodeCachedFilePayload(
  raw: string,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  expectedProvider?: UsageProviderKind,
): CachedFile | null {
  return makeCachedFileBlobCodec(formats).decode(raw, expectedProvider);
}

export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);
  const inState = makeStateMalformedReaders(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  for (const [path, raw] of Object.entries(root.files)) {
    const decoded = decodeSerializedFile(
      raw,
      version,
      models,
      sessions,
      formats,
      isValidState,
      inState,
    );
    if (decoded !== null) cache.set(path, decoded);
  }

  return cache;
}

function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);
      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
