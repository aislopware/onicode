import { type AntigravitySettings, ProviderInstanceId, UsageReadError } from "@onicode/contracts";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
} from "@onicode/provider-core/server/usage";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import {
  hasPendingLegacyUsageJsonFiles,
  isSqliteBusyError,
  isSqliteCorruptionOrIoError,
  isSqliteFullError,
  isSqliteTransientWriteError,
  openAntigravityUsageCacheDb,
  quarantineUsageCacheDb,
  readUsageCacheRevision,
  safeCloseUsageCacheDb,
  USAGE_CACHE_DB_FILE_NAME,
  UsageCacheDb,
} from "../../usage/usageCacheDb.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
  type CachedDatabase,
} from "./antigravityUsageReader.ts";

const PERSIST_DEBOUNCE_MS = 2_000;

class AntigravityUsageSqliteError extends Schema.TaggedError<AntigravityUsageSqliteError>()(
  "AntigravityUsageSqliteError",
  { cause: Schema.Defect() },
) {}
const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      /** Configured instances that are off or not allowed; their Onicode-managed profiles stay unread. */
      readonly unreadInstanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly windowStartMs: number;
      readonly fromMemory?: boolean;
      readonly maxStaleMs?: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
    readonly getCacheGeneration: Effect.Effect<number>;
    readonly getPersistedCacheGeneration: Effect.Effect<number>;
    readonly notifyCombinedMigrationFailed: Effect.Effect<void>;
  }
>()("onicode/provider/Drivers/AntigravityUsage") {}

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const usageCacheDbPath = path.join(host.paths.stateDir, USAGE_CACHE_DB_FILE_NAME);
  let cacheDb: UsageCacheDb | null = null;
  let loadedMode: "none" | "sqlite" | "deferred-json" | "fallback-json" = "none";
  let combinedMigrationFailed = false;
  let persistedGeneration = 0;
  const loadLock = yield* Semaphore.make(1);
  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);

  const handleSqliteError = Effect.fn("AntigravityUsage.handleSqliteError")(function* (
    failedDb: UsageCacheDb | null,
    cause: unknown,
  ) {
    if (isSqliteTransientWriteError(cause)) {
      yield* Effect.logWarning(
        isSqliteFullError(cause)
          ? "usage-cache.sqlite disk full in AntigravityUsage; keeping dirty entries queued for retry"
          : "usage-cache.sqlite temporarily busy in AntigravityUsage",
        { cause },
      );
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (failedDb !== null && cacheDb === failedDb) {
      cacheDb = null;
    }
    loadedMode = "fallback-json";
    if (isSqliteCorruptionOrIoError(cause)) {
      const quarantined = yield* Effect.sync(() =>
        quarantineUsageCacheDb(usageCacheDbPath, nowMs, failedDb),
      );
      yield* FeatureMetrics.count(FeatureMetrics.usageCacheMigration, { outcome: "failed" });
      yield* Effect.logWarning(
        "quarantined corrupt usage-cache.sqlite in AntigravityUsage; falling back to JSON cache",
        { quarantined, cause },
      );
    } else {
      yield* Effect.sync(() => safeCloseUsageCacheDb(failedDb));
      yield* FeatureMetrics.count(FeatureMetrics.usageCacheMigration, { outcome: "failed" });
      yield* Effect.logWarning(
        "usage-cache.sqlite failed in AntigravityUsage; falling back to JSON cache",
        { cause },
      );
    }
  });

  const loadLegacyJsonIntoCache = Effect.gen(function* () {
    const document = yield* fileSystem.readFileString(cachePath).pipe(
      Effect.flatMap((raw) => decodeCacheFile(raw)),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
      if (!cache.databases.has(canonical)) {
        cache.databases.set(canonical, entry);
      }
    }
  });

  /** Must be called while holding `loadLock`. */
  const tryPromoteDeferredToSqliteUnlocked = Effect.gen(function* () {
    if (loadedMode !== "deferred-json" || cacheDb !== null) return false;
    const readyForSqlite = yield* Effect.try({
      try: () =>
        !hasPendingLegacyUsageJsonFiles(host.paths.stateDir) &&
        readUsageCacheRevision(usageCacheDbPath) !== null,
      catch: (cause) => new AntigravityUsageSqliteError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
    if (!readyForSqlite) return false;

    const openedResult = yield* Effect.try({
      try: () => {
        const db = UsageCacheDb.open(usageCacheDbPath);
        try {
          if (db.getImportState() !== "complete") {
            db.close();
            return null;
          }
          const loaded = db.loadAntigravityDatabases();
          const stats = db.getCacheByteStats();
          return { db, loaded, stats };
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) => new AntigravityUsageSqliteError({ cause }),
    }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch(({ cause }) =>
        isSqliteTransientWriteError(cause)
          ? Effect.logWarning(
              isSqliteFullError(cause)
                ? "usage-cache.sqlite disk full while promoting deferred AntigravityUsage"
                : "usage-cache.sqlite temporarily busy while promoting deferred AntigravityUsage",
              { cause },
            ).pipe(Effect.as({ ok: false as const }))
          : handleSqliteError(null, cause).pipe(Effect.as({ ok: false as const })),
      ),
    );
    if (!openedResult.ok || openedResult.value === null) return false;

    const { db, loaded, stats } = openedResult.value;
    // Preserve fresher in-memory / dirty entries and mark them dirty so they merge into SQLite,
    // while adopting any SQLite-only migrated rows into memory.
    for (const [canonical, memEntry] of cache.databases) {
      const dbEntry = loaded.get(canonical);
      if (
        dbEntry === undefined ||
        cache.dirtyKeys.has(canonical) ||
        dbEntry.fingerprint !== memEntry.fingerprint ||
        (dbEntry.goneAt ?? null) !== (memEntry.goneAt ?? null)
      ) {
        cache.dirtyKeys.add(canonical);
      }
    }
    let adoptedAny = false;
    for (const [canonical, dbEntry] of loaded) {
      if (!cache.databases.has(canonical)) {
        cache.databases.set(canonical, dbEntry);
        adoptedAny = true;
      }
    }
    if (adoptedAny) {
      cache.resolved = undefined;
      cache.generation += 1;
    }
    if (cache.dirtyKeys.size > 0) {
      cache.dirty = true;
      if (persistedGeneration === cache.generation) {
        persistedGeneration = -1;
      }
    } else {
      persistedGeneration = cache.generation;
    }
    cacheDb = db;
    loadedMode = "sqlite";
    if (stats.agyBlobBytes > 0) {
      yield* FeatureMetrics.sample(FeatureMetrics.usageCacheBytes, stats.agyBlobBytes, {
        kind: "agy_blobs",
      });
    }
    return true;
  });

  const persistNow = Effect.gen(function* () {
    // Check whether a deferred combined migration has completed before persisting so we switch
    // to SQLite and merge dirtyKeys instead of writing a split-brain legacy JSON file.
    if (loadedMode === "deferred-json") {
      yield* loadLock.withPermit(tryPromoteDeferredToSqliteUnlocked);
    }
    if (loadedMode === "deferred-json") {
      // Keep dirty entries in memory until combined migration finishes so we never recreate
      // the legacy JSON file after UsageService imports and deletes it.
      return;
    }
    if (!cache.dirty) return;
    const db = cacheDb;
    if (db !== null) {
      const snapshotGeneration = cache.generation;
      const dirtyKeys = [...cache.dirtyKeys];
      cache.dirtyKeys.clear();
      cache.dirty = false;
      const updates = new Map<string, CachedDatabase>();
      const sourceKeys = dirtyKeys.length > 0 ? dirtyKeys : [...cache.databases.keys()];
      for (const key of sourceKeys) {
        const entry = cache.databases.get(key);
        if (entry !== undefined) updates.set(key, entry);
      }
      const result = yield* Effect.try({
        try: () => {
          db.upsertAntigravityDatabases(updates);
          return db.getCacheByteStats().agyBlobBytes;
        },
        catch: (cause) => new AntigravityUsageSqliteError({ cause }),
      }).pipe(
        Effect.map((agyBytes) => ({ ok: true as const, agyBytes })),
        Effect.catch(({ cause }) =>
          handleSqliteError(db, cause).pipe(Effect.as({ ok: false as const })),
        ),
      );
      if (result.ok) {
        persistedGeneration = snapshotGeneration;
        if (result.agyBytes > 0) {
          yield* FeatureMetrics.sample(FeatureMetrics.usageCacheBytes, result.agyBytes, {
            kind: "agy_blobs",
          });
        }
        return;
      }
      for (const key of dirtyKeys) cache.dirtyKeys.add(key);
      cache.dirty = true;
      // Transient busy/full keeps cacheDb attached for retry; detached corruption falls through to JSON.
      if (cacheDb !== null) return;
    }
    if (!cache.dirty) return;
    const snapshotGeneration = cache.generation;
    cache.dirty = false;
    cache.dirtyKeys.clear();
    yield* Effect.sync(() => encodeAntigravityUsageCache(cache)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
      Effect.tap(() =>
        Effect.sync(() => {
          persistedGeneration = snapshotGeneration;
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          cache.dirty = true;
        }),
      ),
    );
  }).pipe(persistLock.withPermit, Effect.withSpan("AntigravityUsage.persist"));

  let debounceFiber: Fiber.Fiber<void> | undefined;
  const pendingPersists = new Set<Fiber.Fiber<void>>();

  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        pendingPersists.add(fiber);
        fiber.addObserver(() => pendingPersists.delete(fiber));
        return fiber;
      }),
    );

  const schedulePersist = Effect.suspend(() => {
    if (!cache.dirty || debounceFiber !== undefined) return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            debounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistNow)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        debounceFiber = fiber;
      }),
    );
  });

  const ensureLoaded = loadLock
    .withPermit(
      Effect.gen(function* () {
        if (loadedMode === "sqlite" || loadedMode === "fallback-json") return;
        if (loadedMode === "deferred-json") {
          yield* tryPromoteDeferredToSqliteUnlocked;
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const openWarnings: Array<{
          readonly message: string;
          readonly details?: Readonly<Record<string, unknown>>;
        }> = [];
        const openAttempt = yield* Effect.try({
          try: () =>
            openAntigravityUsageCacheDb({
              stateDir: host.paths.stateDir,
              nowMs,
              onWarning: (message, details) => {
                openWarnings.push(details === undefined ? { message } : { message, details });
              },
            }),
          catch: (cause) => new AntigravityUsageSqliteError({ cause }),
        }).pipe(
          Effect.map((opened) => ({ ok: true as const, opened })),
          Effect.catch(({ cause }) => {
            if (isSqliteBusyError(cause)) {
              return Effect.fail(
                new UsageReadError({
                  reason: "scanFailed",
                  detail: "Usage cache database is temporarily locked.",
                  cause,
                }),
              );
            }
            return handleSqliteError(null, cause).pipe(Effect.as({ ok: false as const }));
          }),
        );
        for (const warning of openWarnings) {
          yield* warning.details === undefined
            ? Effect.logWarning(warning.message)
            : Effect.logWarning(warning.message, warning.details);
        }
        if (!openAttempt.ok) {
          yield* loadLegacyJsonIntoCache;
          return;
        }
        const { opened } = openAttempt;
        if (opened.outcome !== null) {
          yield* FeatureMetrics.count(FeatureMetrics.usageCacheMigration, {
            outcome: opened.outcome,
          });
        }
        if (opened.mode === "sqlite") {
          const loadAttempt = yield* Effect.try({
            try: () => {
              const loaded = opened.db.loadAntigravityDatabases();
              const stats = opened.db.getCacheByteStats();
              return { loaded, stats };
            },
            catch: (cause) => new AntigravityUsageSqliteError({ cause }),
          }).pipe(
            Effect.map((value) => ({ ok: true as const, value })),
            Effect.catch(({ cause }) => {
              if (isSqliteBusyError(cause)) {
                safeCloseUsageCacheDb(opened.db);
                return Effect.fail(
                  new UsageReadError({
                    reason: "scanFailed",
                    detail: "Usage cache database is temporarily locked.",
                    cause,
                  }),
                );
              }
              return handleSqliteError(opened.db, cause).pipe(Effect.as({ ok: false as const }));
            }),
          );
          if (!loadAttempt.ok) {
            yield* loadLegacyJsonIntoCache;
            return;
          }
          cacheDb = opened.db;
          loadedMode = "sqlite";
          for (const [canonical, entry] of loadAttempt.value.loaded) {
            cache.databases.set(canonical, entry);
          }
          if (loadAttempt.value.stats.agyBlobBytes > 0) {
            yield* FeatureMetrics.sample(
              FeatureMetrics.usageCacheBytes,
              loadAttempt.value.stats.agyBlobBytes,
              { kind: "agy_blobs" },
            );
          }
          return;
        }
        // Deferred migration (`outcome === null`) remains eligible for SQLite promotion on later calls
        // unless UsageService has already reported combined migration failure for this process.
        loadedMode =
          opened.outcome === null && !combinedMigrationFailed ? "deferred-json" : "fallback-json";
        yield* loadLegacyJsonIntoCache;
      }),
    )
    .pipe(Effect.tap(() => (cacheDb !== null && cache.dirty ? schedulePersist : Effect.void)));

  const getCacheGeneration = Effect.sync(() => cache.generation);
  const getPersistedCacheGeneration = Effect.sync(() => persistedGeneration);

  const notifyCombinedMigrationFailed = loadLock
    .withPermit(
      Effect.gen(function* () {
        if (loadedMode === "sqlite") return;
        // Never fall back to writing legacy JSON if SQLite migration already succeeded cleanly.
        const hasCompletedCleanSqlite = yield* Effect.try({
          try: () =>
            !hasPendingLegacyUsageJsonFiles(host.paths.stateDir) &&
            readUsageCacheRevision(usageCacheDbPath) !== null,
          catch: (cause) => new AntigravityUsageSqliteError({ cause }),
        }).pipe(Effect.orElseSucceed(() => false));
        if (hasCompletedCleanSqlite) {
          if (loadedMode === "deferred-json") {
            yield* tryPromoteDeferredToSqliteUnlocked;
          }
          return;
        }
        combinedMigrationFailed = true;
        if (loadedMode === "deferred-json") {
          loadedMode = "fallback-json";
        }
      }),
    )
    .pipe(
      Effect.tap(() =>
        loadedMode === "fallback-json" && cache.dirty ? schedulePersist : Effect.void,
      ),
    );

  const awaitPersisted = Effect.suspend(() => {
    const waiting = debounceFiber;
    debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cache.dirty || loadedMode === "deferred-json"
            ? trackPersist(persistNow).pipe(Effect.flatMap(Fiber.await))
            : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() =>
    awaitPersisted.pipe(
      Effect.andThen(
        Effect.sync(() => {
          cacheDb?.close();
          cacheDb = null;
        }),
      ),
    ),
  );

  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const configured = environment["ANTIGRAVITY_DATA_DIR"]
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const defaults = [
      ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
        path.join(home, ".gemini", name),
      ),
      path.join(home, ".config", "antigravity"),
    ];
    const canonical = new Set<string>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      canonical.add(
        yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
    }
    return [...canonical];
  });

  const profileDirectory = (instanceId: ProviderInstanceId) =>
    resolveAntigravityInstanceDirectories(host.paths.stateDir, instanceId).pipe(
      Effect.map((directories) => directories.profile),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Antigravity profile directory could not be resolved.",
            cause,
          }),
      ),
    );

  const buildScanned = (
    dirs: readonly string[],
    result: {
      readonly files: readonly {
        readonly root: string;
        readonly path: string;
        readonly records: readonly import("@onicode/provider-core/server/usage").UsageRecord[];
      }[];
      readonly errors: readonly string[];
      readonly existingDirs: ReadonlySet<string>;
    },
    markRefreshing: boolean,
  ): ProviderUsageScan[] => {
    const scanned: ProviderUsageScan[] = [];
    for (const dir of dirs) {
      const exists = result.existingDirs.has(dir);
      const failed = result.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      const matchingFiles = result.files.filter((file) => file.root === dir);
      const filesForDir = !exists && !failed && matchingFiles.length === 0 ? null : matchingFiles;
      const hasRecords =
        filesForDir !== null && filesForDir.some((file) => file.records.length > 0);
      scanned.push({
        dir,
        files: filesForDir,
        status: failed ? "partial" : "ok",
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
        ...(markRefreshing && hasRecords ? { refreshing: true as const } : {}),
      });
    }
    return scanned;
  };

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    unreadInstanceIds,
    windowStartMs,
    fromMemory = false,
    maxStaleMs,
  }) {
    // No allowed instance means nothing to count, not even Onicode's own Antigravity profiles.
    if (instances.length === 0) return [];
    yield* ensureLoaded;
    const roots: Array<string> = [];
    for (const instance of instances) roots.push(...(yield* dataRoots(instance.environment)));
    for (const { instanceId } of instances) {
      roots.push(path.join(yield* profileDirectory(instanceId), "antigravity-acp"));
    }
    const unreadProfiles = new Set<string>();
    for (const instanceId of unreadInstanceIds)
      unreadProfiles.add(yield* profileDirectory(instanceId));
    // Profiles of removed or renamed instances keep their history on disk; keep counting it.
    const profilesDir = path.join(host.paths.stateDir, "providers", "antigravity");
    const profiles = yield* fileSystem
      .readDirectory(profilesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const profile of profiles) {
      const profileDir = path.join(profilesDir, profile);
      if (!unreadProfiles.has(profileDir)) roots.push(path.join(profileDir, "antigravity-acp"));
    }
    const conversationDirs = new Set<string>();
    for (const root of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      conversationDirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    const dirs = [...conversationDirs];
    const rootsKey = dirs.join("\0");

    if (fromMemory && (cache.resolved?.rootsKey === rootsKey || cache.databases.size > 0)) {
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      if (cachedResult.files.some((file) => file.records.length > 0)) {
        return buildScanned(dirs, cachedResult, true);
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      cache.resolved?.rootsKey === rootsKey &&
      cache.lastScannedAtMs > 0 &&
      nowMs - cache.lastScannedAtMs <= maxStaleMs
    ) {
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      return buildScanned(dirs, cachedResult, false);
    }

    return yield* scanLock.withPermit(
      Effect.gen(function* () {
        const insideNowMs = yield* Clock.currentTimeMillis;
        if (
          maxStaleMs !== undefined &&
          maxStaleMs > 0 &&
          cache.resolved?.rootsKey === rootsKey &&
          cache.lastScannedAtMs > 0 &&
          insideNowMs - cache.lastScannedAtMs <= maxStaleMs
        ) {
          const cachedResult = yield* readAntigravityUsageFromCache(
            dirs,
            windowStartMs,
            cache,
          ).pipe(Effect.provideService(Path.Path, path));
          return buildScanned(dirs, cachedResult, false);
        }
        const result = yield* readAntigravityUsage(dirs, windowStartMs, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Never mark a partial scan fresh; a transient DB lock must retry on the next read.
        cache.lastScannedAtMs = result.errors.length === 0 ? yield* Clock.currentTimeMillis : 0;
        if (cache.dirty) yield* schedulePersist;
        return buildScanned(dirs, result, false);
      }),
    );
  });

  return AntigravityUsage.of({
    scan,
    awaitPersisted,
    getCacheGeneration,
    getPersistedCacheGeneration,
    notifyCombinedMigrationFailed,
  });
});

export const layer = Layer.effect(AntigravityUsage, make);

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  rateModel: antigravityRateModel,
  awaitPersisted: () => AntigravityUsage.pipe(Effect.flatMap((usage) => usage.awaitPersisted)),
  scan: ({ instances, settings, windowStartMs, fromMemory, maxStaleMs }) => {
    const read = new Set(instances.map(({ instanceId }) => instanceId));
    const unreadInstanceIds = Object.entries(settings.providerInstances)
      .filter(
        ([id, instance]) =>
          instance.driver === "antigravity" && !read.has(ProviderInstanceId.make(id)),
      )
      .map(([id]) => ProviderInstanceId.make(id));
    return AntigravityUsage.pipe(
      Effect.flatMap((usage) =>
        usage.scan({
          instances,
          unreadInstanceIds,
          windowStartMs,
          ...(fromMemory === undefined ? {} : { fromMemory }),
          ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
        }),
      ),
    );
  },
};
