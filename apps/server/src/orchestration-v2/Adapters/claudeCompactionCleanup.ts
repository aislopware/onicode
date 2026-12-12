import { ClaudeSettings, type ServerSettings } from "@onicode/contracts";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { listExistingManagedZoneHomes } from "../../provider/Drivers/ClaudeManaged.ts";
import * as BackgroundCompactionService from "../BackgroundCompactionService.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  createUnusedClaudeCompactionScanner,
} from "./claudePreparedCompaction.ts";

/**
 * Minimum untouched age before an unreferenced Claude background-compaction fork is considered
 * orphaned. Exceeds `CLAUDE_BACKGROUND_COMPACTION_TIMEOUT` (20 minutes) by 3x and matches
 * `ORPHAN_WORKTREE_GRACE_MS` so co-located servers sharing `~/.claude` never collide mid-prepare.
 */
export const STALE_CLAUDE_COMPACTION_GRACE_MS = 60 * 60 * 1_000;

const TAIL_PRECHECK_BYTES = 64 * 1_024;
const SCAN_CHUNK_BYTES = 64 * 1_024;
const MAX_NON_COMPACTION_CACHE_ENTRIES = 8_192;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

export interface ClaudeCompactionCleanupResult {
  readonly sessions: number;
  readonly files: number;
  readonly bytes: number;
}

const fileFingerprint = (info: FileSystem.File.Info): string | null => {
  const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
  if (mtimeMs === undefined) return null;
  return `${info.dev}:${Option.getOrUndefined(info.ino) ?? ""}:${mtimeMs}:${info.size}`;
};

const envValue = (
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform !== "win32") return environment[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
};

const isInside = (root: string, target: string, path: Path.Path, isWindows: boolean): boolean => {
  const key = (value: string) => {
    const resolved = path.resolve(value);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const relative = path.relative(key(root), key(target));
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const readBytes = Effect.fnUntraced(function* (file: FileSystem.File, maxBytes: number) {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (total < maxBytes) {
    const chunk = yield* file.readAlloc(maxBytes - total);
    if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
    chunks.push(chunk.value);
    total += chunk.value.byteLength;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
});

type CandidateInspection =
  | { readonly _tag: "unused"; readonly sessionIds: ReadonlySet<string> }
  | { readonly _tag: "not-unused" }
  | { readonly _tag: "changed" }
  | { readonly _tag: "error" };

const inspectCandidateFile = Effect.fn("claudeCompactionCleanup.inspectCandidate")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  expectedFingerprint: string,
  expectedSize: number,
): Effect.fn.Return<CandidateInspection> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, { flag: "r" });
      const initialStat = yield* file.stat;
      if (initialStat.type !== "File" || fileFingerprint(initialStat) !== expectedFingerprint) {
        return { _tag: "changed" as const };
      }
      // Fast reject for large normal and user-forked transcripts: a single 64 KiB tail read
      // rejects any transcript whose recent entries are non-compaction turns or a different title,
      // while remaining 100% sound (every line in an unused compaction must be valid and allowed).
      if (expectedSize > TAIL_PRECHECK_BYTES) {
        yield* file.seek(BigInt(expectedSize - TAIL_PRECHECK_BYTES), "start");
        const tailBytes = yield* readBytes(file, TAIL_PRECHECK_BYTES);
        const afterTailStat = yield* file.stat;
        if (
          fileFingerprint(afterTailStat) !== expectedFingerprint ||
          tailBytes.byteLength !== TAIL_PRECHECK_BYTES
        ) {
          return { _tag: "changed" as const };
        }
        const firstNewline = tailBytes.indexOf(10);
        if (firstNewline !== -1) {
          const tailText = new TextDecoder().decode(tailBytes.subarray(firstNewline + 1));
          const tailScanner = createUnusedClaudeCompactionScanner();
          for (const line of tailText.split("\n")) {
            if (!tailScanner.push(line)) {
              return { _tag: "not-unused" as const };
            }
          }
          if (
            tailScanner.sawCustomTitle() &&
            tailScanner.lastCustomTitle() !== CLAUDE_COMPACTION_TITLE
          ) {
            return { _tag: "not-unused" as const };
          }
        }
        yield* file.seek(0n, "start");
      }

      const scanner = createUnusedClaudeCompactionScanner();
      const decoder = new TextDecoder();
      let remainder = "";
      while (true) {
        const chunk = yield* file.readAlloc(SCAN_CHUNK_BYTES);
        if (Option.isNone(chunk)) break;
        const text = remainder + decoder.decode(chunk.value, { stream: true });
        let start = 0;
        while (true) {
          const newline = text.indexOf("\n", start);
          if (newline === -1) break;
          if (!scanner.push(text.slice(start, newline))) {
            const midStat = yield* file.stat;
            return fileFingerprint(midStat) !== expectedFingerprint
              ? { _tag: "changed" as const }
              : { _tag: "not-unused" as const };
          }
          start = newline + 1;
        }
        remainder = text.slice(start);
      }
      remainder += decoder.decode();
      if (remainder.length > 0 && !scanner.push(remainder)) {
        const endStat = yield* file.stat;
        return fileFingerprint(endStat) !== expectedFingerprint
          ? { _tag: "changed" as const }
          : { _tag: "not-unused" as const };
      }
      const finalStat = yield* file.stat;
      if (fileFingerprint(finalStat) !== expectedFingerprint) {
        return { _tag: "changed" as const };
      }
      if (!scanner.isUnused()) {
        return { _tag: "not-unused" as const };
      }
      return { _tag: "unused" as const, sessionIds: scanner.sessionIds() };
    }),
  ).pipe(Effect.orElseSucceed((): CandidateInspection => ({ _tag: "error" })));
});

type SiblingDirectoryInspection =
  | { readonly _tag: "absent" }
  | { readonly _tag: "skip" }
  | { readonly _tag: "fresh" }
  | { readonly _tag: "unsafe" }
  | { readonly _tag: "removable"; readonly files: number; readonly bytes: number };

const inspectSiblingDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  isWindows: boolean,
  projectPath: string,
  siblingDir: string,
  now: number,
  graceMs: number,
): Effect.fn.Return<SiblingDirectoryInspection> {
  if (!isInside(projectPath, siblingDir, path, isWindows)) {
    return { _tag: "skip" };
  }
  const rootStat = yield* fileSystem.lstat(siblingDir).pipe(
    Effect.map((info) => ({ _tag: "found" as const, info })),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ _tag: "not-found" as const }),
    ),
    Effect.orElseSucceed(() => ({ _tag: "error" as const })),
  );
  if (rootStat._tag === "not-found") return { _tag: "absent" };
  if (rootStat._tag === "error") return { _tag: "unsafe" };
  if (rootStat.info.type !== "Directory") return { _tag: "skip" };

  let files = 0;
  let bytes = 0;
  const isStale = (info: FileSystem.File.Info) => {
    const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
    return mtimeMs !== undefined && now - mtimeMs >= graceMs;
  };
  if (!isStale(rootStat.info)) return { _tag: "fresh" };

  const visit: (directory: string) => Effect.Effect<"ok" | "fresh" | "error"> = Effect.fnUntraced(
    function* (directory: string) {
      const entries = yield* fileSystem
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed(() => null));
      if (entries === null) return "error" as const;
      for (const name of entries) {
        const entryPath = path.join(directory, name);
        if (!isInside(siblingDir, entryPath, path, isWindows)) return "error" as const;
        const stat = yield* fileSystem.lstat(entryPath).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) return "error" as const;
        if (!isStale(stat)) return "fresh" as const;
        if (stat.type === "Directory") {
          const nested = yield* visit(entryPath);
          if (nested !== "ok") return nested;
        } else if (stat.type === "File") {
          files += 1;
          bytes += Number(stat.size);
        }
      }
      return "ok" as const;
    },
  );

  const walkResult = yield* visit(siblingDir);
  if (walkResult === "fresh") return { _tag: "fresh" };
  if (walkResult === "error") return { _tag: "unsafe" };
  return { _tag: "removable", files, bytes };
});

/**
 * Discovers deduplicated canonical `<configDir>/projects` directories across the default Claude
 * home, inherited `CLAUDE_CONFIG_DIR`, all configured `claudeAgent` provider instances (enabled or
 * disabled), and existing managed Claude regional zone directories.
 */
export const collectClaudeCompactionProjectDirs = Effect.fn(
  "claudeCompactionCleanup.collectProjectDirs",
)(function* (
  serverSettings: Pick<ServerSettings, "providerInstances">,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;

  const candidateHomes: Array<string> = [path.resolve(path.join(homeDirectory, ".claude"))];
  const hostConfigDir = envValue(hostEnvironment, "CLAUDE_CONFIG_DIR", platform)?.trim() ?? "";
  if (hostConfigDir.length > 0) {
    candidateHomes.push(path.resolve(hostConfigDir));
  }

  for (const instance of Object.values(serverSettings.providerInstances)) {
    if (instance.driver !== "claudeAgent") continue;
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      const configuredHome = config.value.homePath.trim();
      if (configuredHome.length > 0) {
        candidateHomes.push(path.resolve(expandHomePath(configuredHome, homeDirectory)));
      }
    }
    const rawEnvDir = instance.environment?.findLast((variable) =>
      platform === "win32"
        ? variable.name.toUpperCase() === "CLAUDE_CONFIG_DIR"
        : variable.name === "CLAUDE_CONFIG_DIR",
    )?.value;
    const instanceEnvDir = typeof rawEnvDir === "string" ? rawEnvDir.trim() : "";
    if (instanceEnvDir.length > 0) {
      candidateHomes.push(path.resolve(instanceEnvDir));
      if (instanceEnvDir.startsWith("~")) {
        candidateHomes.push(path.resolve(expandHomePath(instanceEnvDir, homeDirectory)));
      }
    }
  }

  for (const zone of yield* listExistingManagedZoneHomes()) {
    candidateHomes.push(zone.dir);
  }

  const seen = new Set<string>();
  const projectDirs: Array<string> = [];
  for (const home of candidateHomes) {
    const projectsDir = path.join(home, "projects");
    const realProjectsDir = yield* fileSystem
      .realPath(projectsDir)
      .pipe(Effect.orElseSucceed(() => null));
    if (realProjectsDir === null) continue;
    const stat = yield* fileSystem.stat(realProjectsDir).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "Directory") continue;
    const key = platform === "win32" ? realProjectsDir.toLowerCase() : realProjectsDir;
    if (seen.has(key)) continue;
    seen.add(key);
    projectDirs.push(realProjectsDir);
  }
  return projectDirs;
});

/**
 * Builds a stateful sweeper for stale orphaned Claude background-compaction forks.
 * Skips dev homes, in-flight prepares, active/held compactions, and live/archived SQLite sessions.
 */
export const makeClaudeCompactionCleanup = Effect.fn("claudeCompactionCleanup.make")(
  function* (options: {
    readonly isDevHome: Effect.Effect<boolean>;
    readonly graceMs?: number;
  }): Effect.fn.Return<
    (
      serverSettings: Pick<ServerSettings, "providerInstances">,
      now: number,
    ) => Effect.Effect<ClaudeCompactionCleanupResult, SqlError.SqlError>,
    never,
    | FileSystem.FileSystem
    | Path.Path
    | SqlClient.SqlClient
    | BackgroundCompactionService.BackgroundCompactions
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const hostPlatform = yield* HostProcess.Platform;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const isWindows = hostPlatform === "win32";
    const graceMs = options.graceMs ?? STALE_CLAUDE_COMPACTION_GRACE_MS;

    // Bounded LRU of transcripts already verified not to be unused compactions (filePath -> fingerprint).
    const nonCompactionCache = new Map<string, string>();
    const isCachedNonCompaction = (filePath: string, fingerprint: string) => {
      const cached = nonCompactionCache.get(filePath);
      if (cached !== fingerprint) return false;
      nonCompactionCache.delete(filePath);
      nonCompactionCache.set(filePath, fingerprint);
      return true;
    };
    const rememberNonCompaction = (filePath: string, fingerprint: string) => {
      if (nonCompactionCache.has(filePath)) {
        nonCompactionCache.delete(filePath);
      } else if (nonCompactionCache.size >= MAX_NON_COMPACTION_CACHE_ENTRIES) {
        const oldest = nonCompactionCache.keys().next().value;
        if (oldest !== undefined) nonCompactionCache.delete(oldest);
      }
      nonCompactionCache.set(filePath, fingerprint);
    };

    const referencedClaudeNativeThreadIds = Effect.fn(
      "claudeCompactionCleanup.referencedNativeIds",
    )(function* () {
      const rows = yield* sql<{ readonly nativeId: unknown }>`
      SELECT json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId"
      FROM orchestration_v2_projection_provider_threads AS pt
      LEFT JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = pt.thread_id
      WHERE (pt.driver = 'claudeAgent' OR pt.driver IS NULL)
        AND (t.thread_id IS NULL OR t.deleted_at IS NULL)
        AND json_valid(pt.payload_json)
        AND json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
      const ids = new Set<string>();
      for (const row of rows) {
        if (typeof row.nativeId === "string" && row.nativeId.length > 0) {
          ids.add(row.nativeId);
        }
      }
      return ids;
    });

    return Effect.fn("claudeCompactionCleanup.sweep")(function* (
      serverSettings: Pick<ServerSettings, "providerInstances">,
      now: number,
    ): Effect.fn.Return<ClaudeCompactionCleanupResult, SqlError.SqlError> {
      if (yield* options.isDevHome) {
        return { sessions: 0, files: 0, bytes: 0 };
      }
      // Check in-memory BackgroundCompactions BEFORE querying SQLite so the overlap with
      // `BackgroundCompactions.hold` -> SQLite commit guarantees zero unprotected handoff window.
      const activeAtStart = yield* compactions.activeState;
      if (activeAtStart.hasPreparing) {
        return { sessions: 0, files: 0, bytes: 0 };
      }
      const referencedIds = yield* referencedClaudeNativeThreadIds();
      const protectedIds = new Set<string>([...activeAtStart.nativeThreadIds, ...referencedIds]);

      const projectsDirs = yield* collectClaudeCompactionProjectDirs(serverSettings).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      );

      let sessions = 0;
      let files = 0;
      let bytes = 0;

      for (const projectsDir of projectsDirs) {
        const projectEntries = yield* fileSystem
          .readDirectory(projectsDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        for (const projectName of projectEntries) {
          const projectPath = path.join(projectsDir, projectName);
          if (!isInside(projectsDir, projectPath, path, isWindows)) continue;
          const projectStat = yield* fileSystem
            .lstat(projectPath)
            .pipe(Effect.orElseSucceed(() => null));
          if (projectStat === null || projectStat.type !== "Directory") continue;

          const fileEntries = yield* fileSystem
            .readDirectory(projectPath)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          for (const fileName of fileEntries) {
            if (!fileName.endsWith(".jsonl")) continue;
            const sessionId = fileName.slice(0, -".jsonl".length);
            if (sessionId.length === 0 || protectedIds.has(sessionId)) continue;

            const filePath = path.join(projectPath, fileName);
            if (!isInside(projectPath, filePath, path, isWindows)) continue;
            const stat = yield* fileSystem.lstat(filePath).pipe(Effect.orElseSucceed(() => null));
            if (stat === null || stat.type !== "File") continue;
            const mtimeMs = Option.getOrUndefined(stat.mtime)?.getTime();
            if (mtimeMs === undefined || now - mtimeMs < graceMs) continue;
            const fingerprint = fileFingerprint(stat);
            if (fingerprint === null) continue;
            if (isCachedNonCompaction(filePath, fingerprint)) continue;

            const size = Number(stat.size);
            const inspection = yield* inspectCandidateFile(fileSystem, filePath, fingerprint, size);
            if (inspection._tag === "not-unused") {
              rememberNonCompaction(filePath, fingerprint);
              continue;
            }
            if (inspection._tag !== "unused") continue;

            let referencesProtected = false;
            for (const candidateId of inspection.sessionIds) {
              if (protectedIds.has(candidateId)) {
                referencesProtected = true;
                break;
              }
            }
            if (referencesProtected) continue;

            const siblingDir = filePath.slice(0, -".jsonl".length);
            const siblingInspection = yield* inspectSiblingDirectory(
              fileSystem,
              path,
              isWindows,
              projectPath,
              siblingDir,
              now,
              graceMs,
            );
            if (siblingInspection._tag === "fresh" || siblingInspection._tag === "unsafe") continue;

            // Final pre-delete TOCTOU checks: no prepare started, no active compaction owns it,
            // and the file on disk is still the exact non-symlink inode and version we scanned.
            const latestActive = yield* compactions.activeState;
            if (latestActive.hasPreparing) {
              return { sessions, files, bytes };
            }
            if (latestActive.nativeThreadIds.has(sessionId)) continue;
            let activeInternal = false;
            for (const candidateId of inspection.sessionIds) {
              if (latestActive.nativeThreadIds.has(candidateId)) {
                activeInternal = true;
                break;
              }
            }
            if (activeInternal) continue;

            const currentStat = yield* fileSystem
              .lstat(filePath)
              .pipe(Effect.orElseSucceed(() => null));
            if (
              currentStat === null ||
              currentStat.type !== "File" ||
              fileFingerprint(currentStat) !== fingerprint
            ) {
              continue;
            }

            const removedFile = yield* fileSystem.remove(filePath).pipe(
              Effect.as(true),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
              Effect.catch((error) =>
                Effect.logWarning(
                  "storage cleanup could not remove orphaned Claude compaction transcript",
                  { error },
                ).pipe(Effect.as(false)),
              ),
            );
            if (!removedFile) continue;

            sessions += 1;
            files += 1;
            bytes += size;

            if (siblingInspection._tag === "removable") {
              const currentSibling = yield* fileSystem
                .lstat(siblingDir)
                .pipe(Effect.orElseSucceed(() => null));
              if (currentSibling !== null && currentSibling.type === "Directory") {
                const removedSibling = yield* fileSystem
                  .remove(siblingDir, { recursive: true, force: true })
                  .pipe(
                    Effect.as(true),
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "storage cleanup could not remove orphaned Claude compaction directory",
                        { error },
                      ).pipe(Effect.as(false)),
                    ),
                  );
                if (removedSibling) {
                  files += siblingInspection.files;
                  bytes += siblingInspection.bytes;
                }
              }
            }
          }
        }
      }

      if (sessions > 0) {
        yield* Effect.logInfo("storage cleanup removed orphaned Claude compaction transcripts", {
          sessions,
          files,
          bytes,
        });
      }
      return { sessions, files, bytes };
    });
  },
);
