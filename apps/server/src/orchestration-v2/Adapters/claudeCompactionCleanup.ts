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
import { field } from "../unknownField.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  createUnusedClaudeCompactionScanner,
} from "./claudePreparedCompaction.ts";

/**
 * Minimum untouched age before an unreferenced Claude background-compaction fork is considered
 * orphaned. Exceeds `CLAUDE_BACKGROUND_COMPACTION_TIMEOUT` (20 minutes) by 3x and matches
 * `ORPHAN_WORKTREE_GRACE_MS`; committed `/compact` copies clear their compaction title on commit.
 */
export const STALE_CLAUDE_COMPACTION_GRACE_MS = 60 * 60 * 1_000;

const TAIL_PRECHECK_BYTES = 64 * 1_024;
const SCAN_CHUNK_BYTES = 64 * 1_024;
const MAX_SCAN_LINE_CHARS = 64 * 1_024 * 1_024;
const MAX_NON_COMPACTION_CACHE_ENTRIES = 32_768;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

export interface ClaudeCompactionCleanupResult {
  readonly sessions: number;
  readonly files: number;
  readonly bytes: number;
}

const isStaleMtime = (mtimeMs: number | undefined, now: number, graceMs: number): boolean =>
  mtimeMs !== undefined && Number.isFinite(mtimeMs) && now - mtimeMs >= graceMs;

const fileFingerprint = (info: FileSystem.File.Info): string | null => {
  const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
  if (mtimeMs === undefined || !Number.isFinite(mtimeMs)) return null;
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
          const tailText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            tailBytes.subarray(firstNewline + 1),
          );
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
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      const remainderParts: Array<string> = [];
      let remainderChars = 0;
      const flushLine = (tail: string): string => {
        if (remainderParts.length === 0) return tail;
        remainderParts.push(tail);
        const line = remainderParts.join("");
        remainderParts.length = 0;
        remainderChars = 0;
        return line;
      };
      while (true) {
        const chunk = yield* file.readAlloc(SCAN_CHUNK_BYTES);
        if (Option.isNone(chunk)) break;
        const decoded = decoder.decode(chunk.value, { stream: true });
        let start = 0;
        while (start < decoded.length) {
          const newline = decoded.indexOf("\n", start);
          if (newline === -1) {
            const part = decoded.slice(start);
            remainderChars += part.length;
            if (remainderChars > MAX_SCAN_LINE_CHARS) {
              return { _tag: "error" as const };
            }
            remainderParts.push(part);
            break;
          }
          const segmentLen = newline - start;
          if (remainderChars + segmentLen > MAX_SCAN_LINE_CHARS) {
            return { _tag: "error" as const };
          }
          const line = flushLine(decoded.slice(start, newline));
          if (!scanner.push(line)) {
            const midStat = yield* file.stat;
            return fileFingerprint(midStat) !== expectedFingerprint
              ? { _tag: "changed" as const }
              : { _tag: "not-unused" as const };
          }
          start = newline + 1;
        }
      }
      const trailing = decoder.decode();
      if (remainderChars + trailing.length > MAX_SCAN_LINE_CHARS) {
        return { _tag: "error" as const };
      }
      const finalLine = flushLine(trailing);
      if (finalLine.length > 0 && !scanner.push(finalLine)) {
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
  | {
      readonly _tag: "removable";
      readonly files: number;
      readonly bytes: number;
      readonly fingerprint: string;
    };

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
  const rootFingerprint = fileFingerprint(rootStat.info);
  if (rootFingerprint === null) return { _tag: "fresh" };

  let files = 0;
  let bytes = 0;
  const isStale = (info: FileSystem.File.Info) =>
    isStaleMtime(Option.getOrUndefined(info.mtime)?.getTime(), now, graceMs);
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
  return { _tag: "removable", files, bytes, fingerprint: rootFingerprint };
});

const isRelativeConfigDir = (rawDir: string, path: Path.Path): boolean =>
  rawDir.length > 0 && !rawDir.startsWith("~") && !path.isAbsolute(rawDir);

const configuredConfigDirs = (
  serverSettings: Pick<ServerSettings, "providerInstances">,
  hostEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  const dirs: Array<string> = [];
  const hostConfigDir = envValue(hostEnvironment, "CLAUDE_CONFIG_DIR", platform)?.trim() ?? "";
  if (hostConfigDir.length > 0) {
    dirs.push(hostConfigDir);
  }
  for (const instance of Object.values(serverSettings.providerInstances)) {
    if (instance.driver !== "claudeAgent") continue;
    const rawEnvDir = instance.environment?.findLast((variable) =>
      platform === "win32"
        ? variable.name.toUpperCase() === "CLAUDE_CONFIG_DIR"
        : variable.name === "CLAUDE_CONFIG_DIR",
    )?.value;
    const instanceEnvDir = typeof rawEnvDir === "string" ? rawEnvDir.trim() : "";
    if (instanceEnvDir.length > 0) {
      dirs.push(instanceEnvDir);
    }
  }
  return dirs;
};

/**
 * Discovers deduplicated canonical `<configDir>/projects` directories across the default Claude
 * home, inherited `CLAUDE_CONFIG_DIR`, all configured `claudeAgent` provider instances (enabled or
 * disabled), and existing managed Claude regional zone directories.
 */
export const collectClaudeCompactionProjectDirs = Effect.fn(
  "claudeCompactionCleanup.collectProjectDirs",
)(function* (
  serverSettings: Pick<ServerSettings, "providerInstances">,
  workspaceCwds: ReadonlyArray<string> = [],
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;

  const candidateHomes: Array<string> = [path.resolve(path.join(homeDirectory, ".claude"))];
  const pushConfigDir = (rawDir: string) => {
    if (rawDir.length === 0) return;
    if (rawDir.startsWith("~")) {
      candidateHomes.push(path.resolve(rawDir));
      candidateHomes.push(path.resolve(expandHomePath(rawDir, homeDirectory)));
      return;
    }
    if (path.isAbsolute(rawDir)) {
      candidateHomes.push(path.resolve(rawDir));
      return;
    }
    candidateHomes.push(path.resolve(rawDir));
    for (const cwd of workspaceCwds) {
      if (cwd.length > 0) {
        candidateHomes.push(path.resolve(cwd, rawDir));
      }
    }
  };

  for (const rawDir of configuredConfigDirs(serverSettings, hostEnvironment, platform)) {
    pushConfigDir(rawDir);
  }

  for (const instance of Object.values(serverSettings.providerInstances)) {
    if (instance.driver !== "claudeAgent") continue;
    const config = decodeClaudeSettings(instance.config ?? {});
    const rawHomePath = Option.isSome(config)
      ? config.value.homePath
      : field(instance.config, "homePath");
    const configuredHome = typeof rawHomePath === "string" ? rawHomePath.trim() : "";
    if (configuredHome.length > 0) {
      candidateHomes.push(path.resolve(expandHomePath(configuredHome, homeDirectory)));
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
 * Skips dev homes, in-flight prepares, active/held compactions, and retained SQLite sessions.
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

    // Size-bounded cache of transcripts verified not to be unused compactions (filePath -> fingerprint).
    const nonCompactionCache = new Map<string, string>();
    const isCachedNonCompaction = (filePath: string, fingerprint: string) =>
      nonCompactionCache.get(filePath) === fingerprint;
    const rememberNonCompaction = (filePath: string, fingerprint: string) => {
      if (
        !nonCompactionCache.has(filePath) &&
        nonCompactionCache.size >= MAX_NON_COMPACTION_CACHE_ENTRIES
      ) {
        const oldest = nonCompactionCache.keys().next().value;
        if (oldest !== undefined) nonCompactionCache.delete(oldest);
      }
      nonCompactionCache.set(filePath, fingerprint);
    };

    // Mirrors ProjectionMaintenance + CheckpointRefCleanup retention so deleted fork ancestors,
    // pending merge-back sources, live-parent subagents, and in-flight outbox work stay protected.
    const referencedClaudeNativeThreadIds = Effect.fn(
      "claudeCompactionCleanup.referencedNativeIds",
    )(function* () {
      const rows = yield* sql<{ readonly nativeId: unknown }>`
        WITH RECURSIVE retained_threads(thread_id) AS (
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
          UNION
          SELECT transfer.source_thread_id
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS target
            ON target.thread_id = transfer.target_thread_id
          WHERE transfer.type = 'merge_back'
            AND transfer.status = 'pending'
            AND target.deleted_at IS NULL
          UNION
          SELECT CASE
            WHEN json_valid(fork.payload_json)
            THEN json_extract(fork.payload_json, '$.forkedFrom.threadId')
          END
          FROM retained_threads
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = retained_threads.thread_id
          WHERE CASE
            WHEN json_valid(fork.payload_json)
            THEN json_extract(fork.payload_json, '$.forkedFrom.type')
          END = 'run'
            AND CASE
              WHEN json_valid(fork.payload_json)
              THEN json_extract(fork.payload_json, '$.forkedFrom.threadId')
            END IS NOT NULL
        )
        SELECT native_id AS "nativeId"
        FROM (
          SELECT
            CASE
              WHEN json_valid(pt.payload_json)
              THEN json_extract(pt.payload_json, '$.nativeThreadRef.nativeId')
            END AS native_id
          FROM orchestration_v2_projection_provider_threads AS pt
          LEFT JOIN orchestration_v2_projection_threads AS t
            ON t.thread_id = pt.thread_id
          WHERE (
              t.thread_id IS NULL
              OR t.deleted_at IS NULL
              OR t.thread_id IN (SELECT thread_id FROM retained_threads)
              OR EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_subagents AS task
                JOIN orchestration_v2_projection_threads AS parent
                  ON parent.thread_id = task.thread_id
                WHERE (task.child_thread_id = t.thread_id OR task.provider_thread_id = pt.provider_thread_id)
                  AND parent.deleted_at IS NULL
              )
              OR EXISTS (
                SELECT 1
                FROM orchestration_v2_effect_outbox AS effect
                WHERE effect.thread_id = t.thread_id
                  AND effect.status IN ('pending', 'running')
              )
            )
        )
        WHERE native_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      const ids = new Set<string>();
      for (const row of rows) {
        if (typeof row.nativeId === "string" && row.nativeId.length > 0) {
          ids.add(row.nativeId);
        }
      }
      return ids;
    });

    const knownWorkspaceCwds = Effect.fnUntraced(function* (): Effect.fn.Return<
      ReadonlyArray<string>,
      SqlError.SqlError
    > {
      const rows = yield* sql<{ readonly cwd: string | null }>`
        SELECT DISTINCT cwd FROM (
          SELECT workspace_root AS cwd
          FROM projection_projects
          WHERE workspace_root IS NOT NULL AND workspace_root != ''
          UNION
          SELECT CASE
            WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.worktreePath')
          END AS cwd
          FROM orchestration_v2_projection_threads
        )
        WHERE cwd IS NOT NULL AND cwd != ''
      `.pipe(NodeSqliteClient.readOnly);
      const cwds: Array<string> = [];
      for (const row of rows) {
        if (typeof row.cwd === "string" && row.cwd.length > 0) {
          cwds.push(row.cwd);
        }
      }
      return cwds;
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

      const hasRelativeConfig = configuredConfigDirs(
        serverSettings,
        hostEnvironment,
        hostPlatform,
      ).some((rawDir) => isRelativeConfigDir(rawDir, path));
      const workspaceCwds = hasRelativeConfig ? yield* knownWorkspaceCwds() : [];

      const projectsDirs = yield* collectClaudeCompactionProjectDirs(
        serverSettings,
        workspaceCwds,
      ).pipe(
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
            if (!isStaleMtime(mtimeMs, now, graceMs)) continue;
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

            // Remove the sibling directory BEFORE unlinking the `.jsonl` transcript so a transient
            // sibling removal error leaves the transcript on disk for the next sweep to rediscover,
            // revalidate, and retry both cleanly.
            if (siblingInspection._tag === "removable") {
              const currentSibling = yield* fileSystem.lstat(siblingDir).pipe(
                Effect.map((info) => ({ _tag: "found" as const, info })),
                Effect.catchReason("PlatformError", "NotFound", () =>
                  Effect.succeed({ _tag: "not-found" as const }),
                ),
                Effect.orElseSucceed(() => ({ _tag: "error" as const })),
              );
              if (currentSibling._tag === "error") continue;
              if (currentSibling._tag === "found") {
                if (
                  currentSibling.info.type !== "Directory" ||
                  fileFingerprint(currentSibling.info) !== siblingInspection.fingerprint
                ) {
                  continue;
                }
                const siblingOutcome = yield* fileSystem
                  .remove(siblingDir, { recursive: true })
                  .pipe(
                    Effect.as("removed" as const),
                    Effect.catchReason("PlatformError", "NotFound", () =>
                      Effect.succeed("missing" as const),
                    ),
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "storage cleanup could not remove orphaned Claude compaction directory",
                        { error },
                      ).pipe(Effect.as("failed" as const)),
                    ),
                  );
                if (siblingOutcome === "failed") continue;
                if (siblingOutcome === "removed") {
                  files += siblingInspection.files;
                  bytes += siblingInspection.bytes;
                }
              }

              const recheckedStat = yield* fileSystem
                .lstat(filePath)
                .pipe(Effect.orElseSucceed(() => null));
              if (
                recheckedStat === null ||
                recheckedStat.type !== "File" ||
                fileFingerprint(recheckedStat) !== fingerprint
              ) {
                continue;
              }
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
          }
        }
      }

      if (sessions > 0 || files > 0) {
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
