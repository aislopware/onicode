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
import { openAntigravityUsageCacheDb, type UsageCacheDb } from "../../usage/usageCacheDb.ts";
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
  }
>()("onicode/provider/Drivers/AntigravityUsage") {}

const upsertAntigravityBatch = (
  db: UsageCacheDb,
  updates: ReadonlyMap<string, CachedDatabase>,
): { readonly ok: true; readonly agyBytes: number } | { readonly ok: false } => {
  try {
    db.upsertAntigravityDatabases(updates);
    return { ok: true, agyBytes: db.getCacheByteStats().agyBlobBytes };
  } catch {
    return { ok: false };
  }
};

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  let cacheDb: UsageCacheDb | null = null;
  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);

  const ensureLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const opened = yield* Effect.sync(() =>
        openAntigravityUsageCacheDb({ stateDir: host.paths.stateDir }),
      );
      if (opened.outcome !== null) {
        yield* FeatureMetrics.count(FeatureMetrics.usageCacheMigration, {
          outcome: opened.outcome,
        });
      }
      if (opened.mode === "sqlite") {
        cacheDb = opened.db;
        const loaded = yield* Effect.sync(() => opened.db.loadAntigravityDatabases());
        for (const [canonical, entry] of loaded) {
          cache.databases.set(canonical, entry);
        }
        const stats = yield* Effect.sync(() => opened.db.getCacheByteStats());
        if (stats.agyBlobBytes > 0) {
          yield* FeatureMetrics.sample(FeatureMetrics.usageCacheBytes, stats.agyBlobBytes, {
            kind: "agy_blobs",
          });
        }
        return;
      }
      const document = yield* fileSystem.readFileString(cachePath).pipe(
        Effect.flatMap((raw) => decodeCacheFile(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
        cache.databases.set(canonical, entry);
      }
    }),
  );

  const persistNow = Effect.gen(function* () {
    if (!cache.dirty) return;
    const db = cacheDb;
    if (db !== null) {
      const dirtyKeys = [...cache.dirtyKeys];
      cache.dirtyKeys.clear();
      cache.dirty = false;
      const updates = new Map<string, CachedDatabase>();
      const sourceKeys = dirtyKeys.length > 0 ? dirtyKeys : [...cache.databases.keys()];
      for (const key of sourceKeys) {
        const entry = cache.databases.get(key);
        if (entry !== undefined) updates.set(key, entry);
      }
      const result = yield* Effect.sync(() => upsertAntigravityBatch(db, updates));
      if (result.ok) {
        yield* FeatureMetrics.sample(FeatureMetrics.usageCacheBytes, result.agyBytes, {
          kind: "agy_blobs",
        });
      } else {
        for (const key of dirtyKeys) cache.dirtyKeys.add(key);
        cache.dirty = true;
      }
      return;
    }
    cache.dirty = false;
    cache.dirtyKeys.clear();
    yield* Effect.sync(() => encodeAntigravityUsageCache(cache)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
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

  const awaitPersisted = Effect.suspend(() => {
    const waiting = debounceFiber;
    debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cache.dirty ? trackPersist(persistNow).pipe(Effect.flatMap(Fiber.await)) : Effect.void,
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

  return AntigravityUsage.of({ scan, awaitPersisted });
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
