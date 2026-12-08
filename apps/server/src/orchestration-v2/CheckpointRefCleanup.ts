import { CheckpointScopeId, type ThreadId } from "@onicode/contracts";
import { resolveWorktreeOniHome, SEEDED_DEV_DATABASE_MARKER } from "@onicode/shared/devHome";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import { isWslSharePath } from "@onicode/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as CheckpointCaptureIndex from "../vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "../vcs/GitVcsDriverCore.ts";
import { checkpointRefForScopeOrdinal } from "./CheckpointService.ts";

type RepositoryScope = { readonly id: CheckpointScopeId; readonly cwd: string };

export class CheckpointRefCleanup extends Context.Service<
  CheckpointRefCleanup,
  {
    /** Removes deleted threads' refs, except those a live fork or a queued effect still reads. */
    readonly removeDeletedThreadRefs: () => Effect.Effect<void, SqlError.SqlError>;
    /**
     * Removes one deleted thread's refs, its tracked repositories' snapshots at every ordinal
     * included, then runs `restore`, for a restore that already checked nothing reads them. No
     * sweep runs in between, so none removes a ref the restored thread writes from then on. None,
     * without running `restore`, when a repository that may hold them could not be cleaned.
     */
    readonly restoreThread: <A, E, R>(input: {
      readonly threadId: ThreadId;
      readonly repositories: ReadonlyArray<RepositoryScope>;
      readonly restore: Effect.Effect<A, E, R>;
    }) => Effect.Effect<Option.Option<A>, E | SqlError.SqlError, R>;
  }
>()("onicode/orchestration-v2/CheckpointRefCleanup") {}

// Git refuses a repository another user owns, so no run here can read refs in it either.
const isUnreadableRepositoryStderr = (stderr: string) =>
  isNonRepositoryGitStderr(stderr) || stderr.toLowerCase().includes("dubious ownership");
// Patterns per listing: a sweep can name thousands of scopes, and Windows caps a command line.
const REF_PATTERN_BATCH = 128;

/**
 * A dev server's database may be a copy of real data whose threads, and maybe copied settings,
 * point at the developer's real worktrees and repositories. The dev runner always passes --dev;
 * a git worktree's home and one migrate-dev-db marked are copies with or without it.
 */
export const makeIsDevHome = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.gen(function* () {
    return (
      config.dev ||
      (yield* resolveWorktreeOniHome(config.baseDir)) === path.resolve(config.baseDir) ||
      (yield* fs
        .exists(path.join(config.stateDir, SEEDED_DEV_DATABASE_MARKER))
        .pipe(Effect.orElseSucceed(() => false)))
    );
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.withSpan("CheckpointRefCleanup.isDevHome"),
  );
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const isDevHome = yield* makeIsDevHome;

  const ownerRows = (threadId: ThreadId | undefined) =>
    sql<{
      threadId: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
    }>`
    WITH RECURSIVE retained_checkpoint_threads(thread_id) AS (
      SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      UNION
      SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
      FROM orchestration_v2_projection_threads t
      JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
      WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
    )
    SELECT t.thread_id AS "threadId",
      json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
      p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
      json_extract(s.payload_json, '$.cwd') AS cwd
    FROM orchestration_v2_projection_threads t
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    LEFT JOIN orchestration_v2_projection_checkpoint_scopes s ON s.thread_id = t.thread_id
    WHERE t.deleted_at IS NOT NULL
      AND ${
        threadId !== undefined
          ? sql`t.thread_id = ${threadId}`
          : // Forks display their source history even after its thread is deleted. Keep
            // that ancestry, including deleted intermediate forks and archived children.
            sql`NOT EXISTS (SELECT 1 FROM retained_checkpoint_threads WHERE thread_id = t.thread_id)
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_effect_outbox e
                WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
              )`
      }
  `.pipe(NodeSqliteClient.readOnly);

  const scopeRefPrefix = (scopeId: CheckpointScopeId) =>
    checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }).pipe(
      Effect.provideService(Digest.Digest, crypto),
      Effect.map((ref) => ref.slice(0, -1)),
    );

  const addTarget = (
    targets: Map<string, Set<string>>,
    cwd: string,
    prefixes: ReadonlyArray<string>,
  ) => {
    const key = path.resolve(cwd);
    const owned = targets.get(key) ?? new Set<string>();
    for (const prefix of prefixes) owned.add(prefix);
    targets.set(key, owned);
  };

  // The folders that may hold the rows' refs, each with the ref prefixes it may hold there.
  const ownedTargets = Effect.fnUntraced(function* (
    rows: Effect.Success<ReturnType<typeof ownerRows>>,
  ) {
    const targets = new Map<string, Set<string>>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another Onicode home can own refs in the same Git repository.
      const prefixes = [`refs/onicode/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(yield* scopeRefPrefix(CheckpointScopeId.make(row.scopeId)));
      }
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd !== null && !isWslSharePath(cwd)) addTarget(targets, cwd, prefixes);
      }
    }
    return targets;
  });

  // Counts the repositories that may hold the refs and could not be inspected or cleaned.
  const removeOwnedRefs = Effect.fn("CheckpointRefCleanup.removeOwnedRefs")(function* (
    targets: ReadonlyMap<string, ReadonlySet<string>>,
  ) {
    let failures = 0;
    const failed = (message: string, repository: string) => (cause: unknown) =>
      Effect.logWarning(message, { repository, cause }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            failures += 1;
          }),
        ),
      );
    const repositories = new Map<string, { cwd: string; prefixes: Set<string> }>();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        // A folder that is gone, is no folder, or holds no repository has no refs a run there
        // could read.
        const info = yield* fs.stat(cwd).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
          Effect.catchReason("PlatformError", "BadResource", () => Effect.succeed(null)),
        );
        if (info === null || info.type !== "Directory") return;
        const result = yield* git.execute({
          operation: "CheckpointRefCleanup.checkpointRepository",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) {
          if (isUnreadableRepositoryStderr(result.stderr)) return;
          return yield* Effect.fail(result.stderr.trim());
        }
        const commonDir = yield* fs.realPath(result.stdout.trim());
        const repository = repositories.get(commonDir) ?? { cwd, prefixes: new Set<string>() };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
      }).pipe(Effect.catch(failed("checkpoint repository inspection failed", cwd)));
    }
    for (const [commonDir, { cwd, prefixes }] of repositories) {
      yield* Effect.gen(function* () {
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        const patterns = [...prefixes];
        const refs: string[] = [];
        for (let start = 0; start < patterns.length; start += REF_PATTERN_BATCH) {
          // A pattern ending in a slash lists the refs below it, so only owned refs are read.
          const result = yield* git.execute({
            operation: "CheckpointRefCleanup.listCheckpointRefs",
            cwd,
            args: [
              "for-each-ref",
              "--format=%(refname)",
              ...patterns.slice(start, start + REF_PATTERN_BATCH),
            ],
            maxOutputBytes: 16 * 1024 * 1024,
          });
          for (const ref of result.stdout.split("\n")) {
            const ordinalStart = ref.lastIndexOf("/") + 1;
            if (
              prefixes.has(ref.slice(0, ordinalStart)) &&
              /^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart))
            ) {
              refs.push(ref);
            }
          }
        }
        if (refs.length === 0) return;
        yield* git.execute({
          operation: "CheckpointRefCleanup.deleteCheckpointRefs",
          cwd,
          // Remove a symbolic checkpoint itself, never its branch/tag target.
          args: ["update-ref", "--no-deref", "-z", "--stdin"],
          stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
        });
        yield* Effect.logInfo("removed checkpoint refs", { refCount: refs.length });
      }).pipe(Effect.catch(failed("checkpoint ref cleanup failed", commonDir)));
    }
    return failures;
  });

  // A sweep reads which threads are deleted long before it removes their refs; a restore in
  // between would lose the refs its first turn writes.
  const lock = yield* Semaphore.make(1);

  return CheckpointRefCleanup.of({
    removeDeletedThreadRefs: Effect.fn("CheckpointRefCleanup.removeDeletedThreadRefs")(
      function* () {
        // A thread deleted in a seeded copy is still alive in the real home that owns its refs.
        if (yield* isDevHome) return;
        yield* lock.withPermits(1)(
          ownerRows(undefined).pipe(Effect.flatMap(ownedTargets), Effect.flatMap(removeOwnedRefs)),
        );
      },
    ),
    restoreThread: Effect.fn("CheckpointRefCleanup.restoreThread")(
      <A, E, R>(input: {
        readonly threadId: ThreadId;
        readonly repositories: ReadonlyArray<RepositoryScope>;
        readonly restore: Effect.Effect<A, E, R>;
      }) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            // The real home's live thread still uses them; this copy's runs already share them.
            if (!(yield* isDevHome)) {
              const targets = yield* ownedTargets(yield* ownerRows(input.threadId));
              // Most repository snapshots have no scope row: a turn that leaves a repository as
              // it found it records nothing, though its baseline may hold uncommitted work.
              for (const repository of input.repositories) {
                addTarget(targets, repository.cwd, [yield* scopeRefPrefix(repository.id)]);
              }
              if ((yield* removeOwnedRefs(targets)) > 0) return Option.none<A>();
            }
            return Option.some(yield* input.restore);
          }),
        ),
    ),
  });
});

export const layer = Layer.effect(CheckpointRefCleanup, make);
