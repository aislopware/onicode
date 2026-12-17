import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "./persistence/Sqlite.ts";
import { STALE_CLAUDE_COMPACTION_GRACE_MS } from "./orchestration-v2/Adapters/claudeCompactionCleanup.ts";
import { CLAUDE_COMPACTION_TITLE } from "./orchestration-v2/Adapters/claudePreparedCompaction.ts";
import { DEFAULT_SERVER_SETTINGS, type WorktreeKeepWhen } from "@onicode/contracts";
import { SEEDED_DEV_DATABASE_MARKER } from "@onicode/shared/devHome";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  codeModeRoots,
  codeModeThreadDirs,
  codeModeThreadSegment,
} from "./codeMode/codeModePaths.ts";
import * as CodeModeDirs from "./codeMode/CodeModeDirs.ts";
import * as CodeModeDocs from "./codeMode/CodeModeDocs.ts";
import * as FeatureMetrics from "./observability/FeatureMetrics.ts";
import {
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "./provider/Drivers/antigravityUsageReader.ts";
import type {
  AntigravitySessionGcInput,
  AntigravitySessionGcResult,
} from "./provider/acp/AntigravitySessionGc.ts";
import { USAGE_CACHE_DB_FILE_NAME, UsageCacheDb } from "./usage/usageCacheDb.ts";
import * as ServerConfig from "./config.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { STORAGE_RETENTION_GRACE_FILE } from "./storageRetentionGrace.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapter.ts";
import {
  canonicalize,
  withTurnStartLease,
  withWorkspaceLease,
} from "./workspace/workspaceLease.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import {
  NOW_MS,
  DAY_MS,
  at,
  shell,
  allocatedBytes,
  ALL_OFF_STORAGE_CLEANUP,
  cleanupFixture,
  pausedMeasurementFixture,
  cleanupTestLayer,
  annexWorktree,
  runCleanupTest,
  submoduleCleanupFixture,
} from "./storageCleanup.testkit.ts";

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent", "a live thread in a subdirectory"] as const)(
    "cleans up a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...ALL_OFF_STORAGE_CLEANUP,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        const shared = scenario === "a live thread in a subdirectory";
        if (shared) {
          const checkoutPath = `${fixture.worktree}/packages/app`;
          yield* fixture.fs.makeDirectory(checkoutPath, { recursive: true });
          yield* fixture.fs.writeFileString(`${checkoutPath}/app.txt`, "app\n");
          yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
          const id = ThreadId.make("subdirectory-thread");
          fixture.setThreads([
            shell({
              id,
              worktreePath: checkoutPath,
              lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            }),
          ]);
        } else {
          fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: shared ? "kept" : "removed",
          reason: shared ? "Shared by 2 threads" : "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("inspects a dirty worktree shared by deleted threads once per sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const owner = parent(fixture.worktree);
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner, subagent(owner, { deletedAt: at(-DAY_MS) })]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "uncommitted\n");

      const report = yield* fixture.service.runNow;
      expect(fixture.statusCommands()).toBe(1);
      expect(report.entries.filter((entry) => entry.path === fixture.worktree)).toMatchObject([
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
      ]);

      yield* fixture.command(fixture.worktree, ["restore", "tracked.txt"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilities,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    { name: "removes", entry: { outcome: "removed" } },
    {
      name: "keeps, with a scheduled task,",
      scheduled: true,
      entry: { outcome: "kept", reason: "Thread has a scheduled task" },
    },
    {
      name: "keeps, as a symbolic link,",
      symlink: true,
      entry: { outcome: "kept", reason: "Folder is a symbolic link" },
    },
    { name: "leaves, for another project's thread,", otherProject: true, entry: null },
  ] as const)(
    "$name a deleted No project thread's scratch folder",
    ({
      scheduled,
      symlink,
      otherProject,
      entry,
    }: {
      readonly scheduled?: boolean;
      readonly symlink?: boolean;
      readonly otherProject?: boolean;
      readonly entry: { readonly outcome: string; readonly reason?: string } | null;
    }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...ALL_OFF_STORAGE_CLEANUP,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
          worktreeKeepWhen: "tracked-changes",
        });
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        const target = symlink ? `${fixture.config.baseDir}/elsewhere` : folder;
        yield* fixture.fs.makeDirectory(target, { recursive: true });
        yield* fixture.fs.writeFileString(`${target}/notes.md`, "scratch\n");
        if (symlink) {
          yield* fixture.fs.makeDirectory(scratchRoot, { recursive: true });
          yield* fixture.fs.symlink(target, folder);
        }
        fixture.setProjectRoots([scratchRoot, fixture.repo]);
        fixture.setStoredWorktreePaths([folder]);
        fixture.setThreads([]);
        if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
        fixture.setDeletedThreads([
          shell({
            projectId: ProjectId.make(otherProject ? "project-2" : "project-1"),
            worktreePath: folder,
            branch: null,
            deletedAt: at(-DAY_MS),
          }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
        ).toEqual(entry === null ? [] : [expect.objectContaining({ path: folder, ...entry })]);
        expect(yield* fixture.fs.exists(`${target}/notes.md`)).toBe(entry?.outcome !== "removed");
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...ALL_OFF_STORAGE_CLEANUP,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...ALL_OFF_STORAGE_CLEANUP,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("orphan worktree reports", () => {
  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live("uses the worktree-path index and tolerates malformed payloads", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let query = "";
        const fixture = yield* cleanupFixture(
          undefined,
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const text = args[0].join("");
              if (text.includes("SELECT DISTINCT") && text.includes('AS "worktreePath"'))
                query = text;
              return Reflect.apply(target, thisArg, args);
            },
          }),
        );
        const timestamp = DateTime.formatIso(at(0));
        for (const [id, payload] of [
          ["referenced", JSON.stringify({ worktreePath: fixture.worktree })],
          ["malformed", "{not-json"],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, payload_json)
            VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                    ${timestamp}, ${timestamp}, ${timestamp}, ${payload})
          `;
        }
        fixture.setThreads([]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(
          report.entries
            .filter((entry) => entry.kind === "worktree" && entry.threadId === null)
            .map((entry) => entry.path),
        ).toEqual([orphan]);
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_idx",
        );
        expect(details).not.toContain("TEMP B-TREE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, seeded: false, customFolderOutcome: "removed" },
    {
      home: "a git worktree's dev",
      worktreeHome: true,
      seeded: false,
      customFolderOutcome: "kept",
    },
    // A plain clone's home seeded with migrate-dev-db.
    { home: "a seeded dev", worktreeHome: false, seeded: true, customFolderOutcome: "kept" },
    // A plain clone's dev server on its own `--home-dir`, seeded before the marker existed.
    { home: "a dev server's", dev: "own", customFolderOutcome: "kept" },
    // A plain clone's dev server keeps its state in `<home>/dev`, beside an install's.
    { home: "an install's shared dev", dev: "shared", customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome = false, seeded = false, dev, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.onicode` : config.baseDir;
          if (seeded) {
            yield* fs.makeDirectory(config.stateDir, { recursive: true });
            yield* fs.writeFileString(`${config.stateDir}/${SEEDED_DEV_DATABASE_MARKER}`, "");
          }
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
              dev: dev !== undefined,
              ...(dev === "shared" ? { stateDir: `${baseDir}/dev` } : {}),
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          // The worktrees folder of a home shared with an install is the install's.
          expect(yield* fs.exists(fixture.worktree)).toBe(dev === "shared");
        }),
      ),
  );

  it.live("retries a failed orphan measurement and keeps the last size on a failed refresh", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadable: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(
                directory === unreadable ? `${directory}/missing-directory` : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        const build = `${orphan}/build`;
        const bundle = `${build}/bundle.js`;
        yield* fs.makeDirectory(build, { recursive: true });
        yield* fs.writeFileString(bundle, "build output");
        yield* fs.utimes(orphan, 1, 1);
        const size = yield* allocatedBytes(fs, bundle);
        const orphanBytes = Effect.map(
          fixture.service.runNow,
          (report) => report.entries.find((entry) => entry.path === orphan)?.bytes,
        );
        unreadable = build;
        expect(yield* orphanBytes).toBeNull();
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(size);
        yield* fs.remove(bundle);
        unreadable = build;
        expect(yield* orphanBytes).toBe(size);
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(0);
      }),
    ),
  );

  it.live.each([
    ["win32", "cwd"],
    ["win32", "worktreePath"],
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live("keeps a worktree while its thread's settle script is queued", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPendingSettleScripts([shell().id]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settle script is queued",
        });
        fixture.setPendingSettleScripts([]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect("automatically removes an eligible archived thread checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [
            {
              threadId: "thread-1",
              path: fixture.worktree,
              outcome: "removed",
              reason: "Inactive for 30 days",
            },
          ],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect(
    "keeps a worktree another thread reaches through a destination retargeted into it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const outside = `${fixture.worktree.slice(0, fixture.worktree.lastIndexOf("/", fixture.worktree.lastIndexOf("/") - 1))}/outside`;
          const destination = `${outside}/destination`;
          const alias = `${outside}/alias`;
          yield* fixture.fs.makeDirectory(destination, { recursive: true });
          yield* fixture.fs.symlink(destination, alias);
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/src`);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
            shell({
              id: ThreadId.make("thread-2"),
              lineage: {
                rootThreadId: ThreadId.make("thread-2"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              worktreePath: alias,
            }),
          ]);
          let retargeted = false;
          // After the sweep resolved the alias, its destination becomes a link into the worktree.
          fixture.setTaskFolders({
            find: () =>
              Effect.gen(function* () {
                if (!retargeted) {
                  retargeted = true;
                  yield* fixture.fs.rename(destination, `${outside}/moved`);
                  yield* fixture.fs.symlink(`${fixture.worktree}/src`, destination);
                }
                return null;
              }).pipe(Effect.orDie),
            remove: () => Effect.succeed({ removed: [], kept: [] }),
          });
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === "thread-1")).toMatchObject({
            outcome: "kept",
            reason: "Shared by 2 threads",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps a scratch folder when a project root symlink is retargeted into it before final removal",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          const nestedProject = `${folder}/project`;
          const outside = `${fixture.config.baseDir}/outside-project`;
          const projectLink = `${fixture.config.baseDir}/linked-project`;
          yield* fixture.fs.makeDirectory(nestedProject, { recursive: true });
          yield* fixture.fs.makeDirectory(outside, { recursive: true });
          yield* fixture.fs.symlink(outside, projectLink);
          fixture.setProjectRoots([scratchRoot, projectLink]);
          fixture.setStoredWorktreePaths([]);
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          fixture.setOpenSessionCwd(folder);
          fixture.setSessionLive(false);
          let retargeted = false;
          // Retarget after pre-lease screening cached `projectLink -> outside`, before the leased check.
          fixture.setOnLiveCheck(
            Effect.gen(function* () {
              if (retargeted) return;
              retargeted = true;
              yield* fixture.fs.remove(projectLink);
              yield* fixture.fs.symlink(nestedProject, projectLink);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Contains a project checkout",
            }),
          ]);
          expect(yield* fixture.fs.exists(nestedProject)).toBe(true);
        }),
      ),
  );
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
        fixture.setProjectRoots([scratchRoot]);
        fixture.setStoredWorktreePaths([]);
        // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: folder, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(folder)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a Git repository of its own",
      policy: "tracked-changes",
      repository: ".git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
    {
      name: "a thread of another project",
      policy: "tracked-changes",
      otherProject: true,
      reason: "Thread has no branch",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      otherProject,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly otherProject?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot, fixture.repo]);
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({
              projectId: ProjectId.make(otherProject ? "project-2" : "project-1"),
              worktreePath: folder,
              settledAt: at(-20 * DAY_MS),
              status: "completed",
            }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        setPolicy("tracked-changes");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.live("never probes a WSL share", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
        const probed: Array<string> = [];
        const probe = <A>(target: string, result: A) =>
          Effect.sync(() => {
            probed.push(target);
            return result;
          });
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, sql).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target.includes("wsl.localhost") ? probe(target, false) : fs.exists(target),
            realPath: (target) =>
              target.includes("wsl.localhost") ? probe(target, target) : fs.realPath(target),
          }),
        );
        setProjectRoots([repo, wslRoot]);
        const timestamp = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-wsl",
          title: "app",
          workspace_root: wslRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-wsl",
          project_id: "project-wsl",
          title: "app",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify(
            shell({
              id: ThreadId.make("thread-wsl"),
              branch: "wsl-feature",
              worktreePath: `${wslRoot}-worktree`,
            }),
          ),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
          provider_session_id: "session-wsl",
          provider: "codex",
          status: "error",
          updated_at: timestamp,
          payload_json: JSON.stringify({
            id: "session-wsl",
            driver: "codex",
            providerInstanceId: "codex",
            status: "error",
            cwd: wslRoot,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError: null,
          }),
        })}`;
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(probed).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: 1, reason: "Inactive for 1 of 1 day" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...ALL_OFF_STORAGE_CLEANUP,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withTurnStartLease(
          fixture.fs,
          yield* Path.Path,
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes an eligible worktree whose ignored files take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const walking = yield* Deferred.make<void>();
        let slowPath: string | undefined;
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (target === slowPath) {
                  yield* Deferred.succeed(walking, undefined);
                  yield* Effect.sleep("31 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(`${fixture.worktree}/node_modules/pkg`, { recursive: true });
        yield* fs.writeFileString(`${fixture.worktree}/node_modules/pkg/index.js`, "export {};\n");
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(walking);
        yield* TestClock.adjust("31 seconds");
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
    [
      "an archived thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({
          id: ThreadId.make("thread-2"),
          branch: "feature",
          worktreePath: worktree,
          archivedAt: at(-DAY_MS),
        }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a branch's merge autostash when git status is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["commit", "--allow-empty", "-m", "topic"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        // An empty pick stops with a clean tree and the rest of the sequence still to apply.
        yield* command(worktree, ["cherry-pick", "topic", "topic"]).pipe(Effect.ignore);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["cherry-pick", "--abort"]);
        yield* command(worktree, ["checkout", "feature"]);
        yield* command(worktree, ["merge", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("keeps a worktree whose branch ref was deleted instead of failing", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["update-ref", "-d", "refs/heads/feature"]);
        expect((yield* command(worktree, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(
          "refs/heads/feature",
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({
          kind: "worktree",
          outcome: "kept",
        });
      }),
    ),
  );
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "removed"],
    ["tracked-changes", ".env", "removed"],
    ["any-local-files", "notes.txt", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["any-local-files", "tracked.txt", "kept"],
    ["uncommitted-changes", "tracked.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: outcome === "removed" ? bytes : null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(outcome === "removed" ? bytes : 0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...ALL_OFF_STORAGE_CLEANUP,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.effect.each(["thread", "subagent"] as const)(
    "removes a settled %s worktree whose commits landed on the default branch by cherry-pick",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture({
            ...ALL_OFF_STORAGE_CLEANUP,
            worktreeOnMerge: true,
            worktreeUnchanged: true,
            worktreeAfterDays: null,
          });
          const { repo, worktree, command, fs } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${repo}/other.txt`, "someone else's work\n");
          yield* command(repo, ["add", "other.txt"]);
          yield* command(repo, ["commit", "-m", "other work"]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "landed work\n");
          yield* command(worktree, ["commit", "-am", "landed work"]);
          yield* command(repo, ["cherry-pick", "feature"]);
          yield* command(repo, ["push", "origin", "main"]);
          expect((yield* command(worktree, ["cherry", "origin/main", "HEAD"])).stdout).toMatch(
            /^- /,
          );
          const parent = shell({
            branch: "parent-branch",
            status: "completed",
            settledAt: at(-DAY_MS),
          });
          const thread = shell({
            id: ThreadId.make("landed"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            ...(kind === "subagent"
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    rootThreadId: parent.id,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });
          fixture.setThreads(kind === "subagent" ? [thread, parent] : [thread]);

          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === thread.id)).toMatchObject({
            outcome: "removed",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...ALL_OFF_STORAGE_CLEANUP,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live("asks the forge about an unmerged branch only when its worktree is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads, pullRequestLookups } =
          yield* cleanupFixture({
            ...ALL_OFF_STORAGE_CLEANUP,
            worktreeOnMerge: true,
          });
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
        yield* command(worktree, ["commit", "-am", "unmerged work"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "uncommitted work\n");

        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(pullRequestLookups()).toBe(0);

        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(pullRequestLookups()).toBe(1);
      }),
    ),
  );
  it.live("keeps all files when a late tracked edit blocks removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
        expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("ignored\n");
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  // macOS and Windows file systems reject names that are not valid UTF-8.
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const screenshot = `${config.browserArtifactsDir}/one.png`;
        const video = `${config.browserArtifactsDir}/two.webm`;
        const currentLog = `${config.logsDir}/server.log`;
        const rotatedLog = `${currentLog}.1`;
        yield* fs.writeFileString(screenshot, "capture");
        yield* fs.writeFileString(video, "start");
        yield* fs.truncate(video, 1024 * 1024);
        yield* fs.writeFileString(currentLog, "current");
        yield* fs.writeFileString(rotatedLog, "log");
        yield* fs.link(currentLog, `${currentLog}.2`);
        for (const file of [screenshot, video, currentLog, rotatedLog]) {
          yield* fs.utimes(file, 1, 1);
        }
        const artifactBytes =
          (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
        const logBytes = yield* allocatedBytes(fs, rotatedLog);
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: artifactBytes,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: logBytes,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(artifactBytes + logBytes);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.readFileString(currentLog)).toBe("current");
        expect(yield* fs.exists(rotatedLog)).toBe(false);
        expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
  it.live(
    "removes a tracked-changes worktree even when listing untracked paths would exceed 1 MB",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          // A tracked sibling makes normal status list each untracked path individually.
          const deepDir = [
            "deep",
            "a".repeat(180),
            "b".repeat(180),
            "c".repeat(180),
            "d".repeat(180),
          ].join("/");
          yield* fs.makeDirectory(`${worktree}/${deepDir}`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/${deepDir}/keep.txt`, "tracked\n");
          yield* command(worktree, ["add", `${deepDir}/keep.txt`]);
          yield* command(worktree, ["commit", "-m", "add deep tracked dir"]);
          yield* Effect.forEach(
            Array.from({ length: 1_450 }, (_, index) => index),
            (index) =>
              fs.writeFileString(
                `${worktree}/${deepDir}/untracked-${String(index).padStart(4, "0")}.tmp`,
                "",
              ),
            { concurrency: 32 },
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "streams past 64 KB of ignored node_modules entries including quoted paths and still detects other ignored files",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("any-local-files");
          const base = ["pkgs", "a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/");
          const packageNames = [
            ...Array.from({ length: 130 }, (_, index) => `pkg-${String(index).padStart(3, "0")}`),
            ...(platform === "win32" ? [] : ['pkg-z"quoted"']),
          ];
          yield* Effect.forEach(
            packageNames,
            (name) =>
              Effect.gen(function* () {
                const pkgDir = `${worktree}/${base}/${name}`;
                yield* fs.makeDirectory(`${pkgDir}/node_modules`, { recursive: true });
                yield* fs.writeFileString(`${pkgDir}/keep.txt`, "tracked\n");
                yield* fs.writeFileString(`${pkgDir}/node_modules/index.js`, "export {};\n");
              }),
            { concurrency: 16 },
          );
          yield* command(worktree, ["add", "pkgs"]);
          yield* command(worktree, ["commit", "-m", "add workspace packages"]);

          const ignoredRelPath =
            platform === "win32" ? `${base}/pkg-129/.env` : `${base}/pkg-z"quoted"/.env`;
          yield* fs.writeFileString(`${worktree}/${ignoredRelPath}`, "SECRET=1\n");
          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Has ignored files (${ignoredRelPath})`,
          });

          yield* fs.remove(`${worktree}/${ignoredRelPath}`);
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "removes a clean worktree past the byte-count entry limit while still catching nested repositories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hugeCacheDir: string | undefined;
          const { service, worktree, command, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                directory === hugeCacheDir
                  ? Effect.succeed(Array.from({ length: 2_000_001 }, () => "entry"))
                  : fs.readDirectory(directory, options),
            }),
          );
          setPolicy("tracked-changes");
          const realWorktree = yield* fs.realPath(worktree);
          hugeCacheDir = `${realWorktree}/dist/cache`;
          yield* fs.makeDirectory(`${hugeCacheDir}/nested`, { recursive: true });
          yield* command(`${hugeCacheDir}/nested`, ["init", "-b", "main"]);

          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.exists(worktree)).toBe(true);

          yield* fs.remove(`${hugeCacheDir}/nested/.git`, { recursive: true });
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "reports submodule inspection truncation cleanly instead of throwing on output overflow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, worktree } = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                input.operation === "StorageCleanup.submodules" && input.args[0] === "submodule"
                  ? git.execute({
                      ...input,
                      args: [
                        "submodule",
                        "foreach",
                        "--recursive",
                        "--quiet",
                        `printf "%s%070000d\\0" "$toplevel/$sm_path" 0`,
                      ],
                    })
                  : git.execute(input),
            }),
          );
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Submodule inspection exceeded the limit",
          });
        }),
      ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect("holds every checkout's lease while it removes a task folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          storageCleanup: {
            ...ALL_OFF_STORAGE_CLEANUP,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        const projectPath = `${fixture.worktree}/app`;
        const sibling = `${fixture.worktree}/api`;
        const removing = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath,
              projectIsWorktree: true,
              repositories: [
                { repositoryPath: `${fixture.repo}-api`, worktreePath: sibling, name: "api" },
              ],
            }),
          remove: () =>
            Deferred.succeed(removing, undefined).pipe(
              Effect.andThen(Deferred.await(proceed)),
              Effect.as({ removed: [], kept: [] }),
            ),
        });
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(removing);
        // A repository being added holds the project folder's lease, a turn start its thread's.
        const calls: string[] = [];
        const path = yield* Path.Path;
        // Keys resolved first, so a synchronous realPath leaves each waiting by the assertion.
        const syncRealPath = FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) });
        const waiting = yield* Effect.forEach([projectPath, sibling], (checkout) =>
          canonicalize(fixture.fs, path, checkout).pipe(
            Effect.flatMap((key) =>
              withWorkspaceLease(
                syncRealPath,
                path,
                key,
                Effect.sync(() => calls.push(checkout)),
              ).pipe(Effect.forkChild({ startImmediately: true })),
            ),
          ),
        );
        expect(calls).toEqual([]);
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.joinAll(waiting);
        yield* Fiber.join(run);
        expect(calls.toSorted()).toEqual([projectPath, sibling].toSorted());
      }),
    ),
  );
  it.effect("keeps a task folder that gained a checkout before its leases were held", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          storageCleanup: {
            ...ALL_OFF_STORAGE_CLEANUP,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        const projectPath = `${fixture.worktree}/app`;
        let repositories: Array<{ repositoryPath: string; worktreePath: string; name: string }> =
          [];
        const read = yield* Deferred.make<void>();
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Deferred.succeed(read, undefined).pipe(
              Effect.as({
                root: fixture.worktree,
                projectId: ProjectId.make("project-1"),
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath,
                projectIsWorktree: true,
                repositories,
              }),
            ),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        // An add holds the project folder's lease and records its checkout before letting go.
        const added = yield* Deferred.make<void>();
        const holding = yield* Deferred.make<void>();
        const adding = yield* withWorkspaceLease(
          fixture.fs,
          yield* Path.Path,
          projectPath,
          Deferred.succeed(holding, undefined).pipe(
            Effect.andThen(Deferred.await(added)),
            Effect.andThen(
              Effect.sync(() => {
                repositories = [
                  {
                    repositoryPath: `${fixture.repo}-api`,
                    worktreePath: `${fixture.worktree}/api`,
                    name: "api",
                  },
                ];
              }),
            ),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(holding);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(read);
        yield* Deferred.succeed(added, undefined);
        yield* Fiber.join(adding);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Task folder changed since check",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...ALL_OFF_STORAGE_CLEANUP,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

describe("orphaned Claude background compaction cleanup", () => {
  it.effect(
    "sweeps stale orphaned Claude compaction transcripts during StorageCleanup and counts freed bytes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const sql = yield* SqlClient.SqlClient;
          const path = yield* Path.Path;
          const fixture = yield* cleanupFixture(ALL_OFF_STORAGE_CLEANUP, sql);
          const projectDir = path.join(fixture.homeDir, ".claude", "projects", "-workspace");
          yield* fixture.fs.makeDirectory(projectDir, { recursive: true });

          const orphanId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
          const orphanPath = path.join(projectDir, `${orphanId}.jsonl`);
          const orphanSiblingDir = path.join(projectDir, orphanId);
          const orphanSiblingFile = path.join(orphanSiblingDir, "subagents", "agent-1.jsonl");
          const orphanText = `${[
            JSON.stringify({
              type: "user",
              uuid: "u-1",
              parentUuid: null,
              sessionId: orphanId,
              forkedFrom: { sessionId: "src-1", messageUuid: "m-1" },
              message: { role: "user", content: "hi" },
            }),
            JSON.stringify({
              type: "custom-title",
              sessionId: orphanId,
              customTitle: CLAUDE_COMPACTION_TITLE,
            }),
            JSON.stringify({
              type: "system",
              subtype: "compact_boundary",
              uuid: "cb-1",
              parentUuid: null,
              sessionId: orphanId,
            }),
            JSON.stringify({
              type: "user",
              uuid: "sum-1",
              parentUuid: "cb-1",
              isCompactSummary: true,
              sessionId: orphanId,
              message: { role: "user", content: "summary" },
            }),
          ].join("\n")}\n`;
          const siblingText = '{"sub":true}\n';
          yield* fixture.fs.writeFileString(orphanPath, orphanText);
          yield* fixture.fs.makeDirectory(path.dirname(orphanSiblingFile), { recursive: true });
          yield* fixture.fs.writeFileString(orphanSiblingFile, siblingText);

          const staleStamp = DateTime.toDateUtc(
            DateTime.makeUnsafe(NOW_MS - STALE_CLAUDE_COMPACTION_GRACE_MS - 60_000),
          );
          for (const target of [
            orphanPath,
            orphanSiblingFile,
            path.dirname(orphanSiblingFile),
            orphanSiblingDir,
          ]) {
            yield* fixture.fs.utimes(target, staleStamp, staleStamp);
          }

          // While a compaction is reserved/preparing, StorageCleanup leaves the orphan alone.
          const start = {
            appThreadId: ThreadId.make("thread-bg-cleanup"),
            providerThreadId: ProviderThreadId.make("pt-bg-cleanup"),
          };
          expect(yield* fixture.compactions.reserve(start)).toBe(true);
          const skipped = yield* fixture.service.runNow;
          expect(skipped.bytesFreed).toBe(0);
          expect(skipped.claudeCompactions).toBeUndefined();
          expect(yield* fixture.fs.exists(orphanPath)).toBe(true);

          // Once preparing completes/drops, the next sweep removes both the transcript and sibling dir.
          yield* fixture.compactions.dropWhere(() => true);
          const cleaned = yield* fixture.service.runNow;
          const expectedBytes = Buffer.byteLength(orphanText) + Buffer.byteLength(siblingText);
          expect(cleaned.bytesFreed).toBe(expectedBytes);
          expect(cleaned.claudeCompactions).toEqual({
            sessions: 1,
            files: 2,
            bytes: expectedBytes,
          });
          expect(yield* fixture.fs.exists(orphanPath)).toBe(false);
          expect(yield* fixture.fs.exists(orphanSiblingDir)).toBe(false);

          const secondPass = yield* fixture.service.runNow;
          expect(secondPass.claudeCompactions).toBeUndefined();
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );
});

describe("storage retention defaults, grace window, idle code-mode sweep, and provider session GC", () => {
  it.effect(
    "defers automatic destructive deletions during the 7-day grace window while allowing manual cleanup and running after expiry",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const gcCalls: Array<AntigravitySessionGcInput> = [];
          const fakeGc = (input: AntigravitySessionGcInput) =>
            Effect.sync((): AntigravitySessionGcResult => {
              gcCalls.push(input);
              return {
                profileRoot: input.profileDirectory,
                dryRun: input.dryRun === true,
                summaryDbAvailable: true,
                families: [],
                evictedFamilyCount: 2,
                skippedFamilyCount: 1,
                errorFamilyCount: 0,
                recoveredJournalEntries: 0,
                removedTmpFiles: 0,
                removedDbBytes: 400,
                removedBrainSystemBytes: 100,
                removedTmpBytes: 50,
                keptUserBytes: 1234,
              };
            });

          const profileDir = path.join(config.stateDir, "providers", "antigravity", "profile-a");
          yield* fs.makeDirectory(path.join(profileDir, "antigravity-acp"), { recursive: true });
          yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
          yield* fs.makeDirectory(config.logsDir, { recursive: true });
          const oldCapture = path.join(config.browserArtifactsDir, "old.png");
          const oldLog = path.join(config.logsDir, "server.log.1");
          yield* fs.writeFileString(oldCapture, "capture-bytes");
          yield* fs.writeFileString(oldLog, "log-bytes");
          const oldDate = DateTime.toDateUtc(DateTime.makeUnsafe(NOW_MS - 40 * DAY_MS));
          yield* fs.utimes(oldCapture, oldDate, oldDate);
          yield* fs.utimes(oldLog, oldDate, oldDate);

          const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup).pipe(
            Effect.provideService(StorageCleanup.AntigravitySessionGcRunner, fakeGc),
          );
          yield* fixture.activate(Stream.empty);
          const [firstAuto] = yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          yield* fixture.service.drain;

          // Automatic sweep within the 7-day grace window defers all destructive deletions.
          expect(firstAuto?.trigger).toBe("automatic");
          expect(firstAuto?.graceDelayed).toBe(true);
          expect(firstAuto?.graceUntil).toBe(DateTime.formatIso(at(7 * DAY_MS)));
          expect(firstAuto?.providerSessions).toBeUndefined();
          expect(yield* fs.exists(oldCapture)).toBe(true);
          expect(yield* fs.exists(oldLog)).toBe(true);
          expect(gcCalls).toHaveLength(0);
          expect(yield* fs.exists(path.join(config.stateDir, STORAGE_RETENTION_GRACE_FILE))).toBe(
            true,
          );

          // Manual "Delete now" runs immediately even while inside the 7-day grace window.
          const manual = yield* fixture.service.runNow;
          expect(manual.trigger).toBe("manual");
          expect(manual.graceDelayed).toBeUndefined();
          expect(yield* fs.exists(oldCapture)).toBe(false);
          expect(yield* fs.exists(oldLog)).toBe(false);
          expect(gcCalls).toHaveLength(1);
          expect(gcCalls[0]?.knownAfterDays).toBe(14);
          expect(gcCalls[0]?.unknownAfterDays).toBe(30);
          expect(manual.providerSessions).toEqual({
            bytes: 550,
            familiesRemoved: 2,
            familiesSkipped: 1,
            keptUserBytes: 1234,
          });
          expect(manual.antigravityKeptUserBytes).toBe(1234);
          // Closed entry kinds: only worktree, browser-artifacts, and logs ever appear in entries.
          expect(
            manual.entries.every(
              (entry) =>
                entry.kind === "worktree" ||
                entry.kind === "browser-artifacts" ||
                entry.kind === "logs",
            ),
          ).toBe(true);

          // Recreate expired files, move past the 7-day grace window, drain the already-armed
          // pre-expiry tick, then advance 1 hour for a post-expiry automatic sweep.
          yield* fs.writeFileString(oldCapture, "capture-2");
          yield* fs.utimes(oldCapture, oldDate, oldDate);
          yield* TestClock.setTime(NOW_MS + 7 * DAY_MS);
          yield* fixture.service.drain;
          yield* TestClock.adjust("1 hour");
          yield* fixture.service.drain;
          const afterGrace = yield* fixture.service.latestReport;
          expect(afterGrace?.trigger).toBe("automatic");
          expect(afterGrace?.graceDelayed).toBeUndefined();
          expect(yield* fs.exists(oldCapture)).toBe(false);
          expect(gcCalls.length).toBeGreaterThanOrEqual(2);
        }),
      ),
  );

  it.effect(
    "sweeps idle non-archived threads' code-mode files and call journals through CodeModeDirs while protecting active and recent threads",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const sentMetrics: Array<{
            readonly name: string;
            readonly value: number;
            readonly attributes: Record<string, string>;
          }> = [];
          const metricSink: FeatureMetrics.SentryMetricsApi = {
            count: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
            distribution: () => {},
          };
          const docsLayer = Layer.succeed(
            CodeModeDocs.CodeModeDocs,
            CodeModeDocs.CodeModeDocs.of({
              ensure: () =>
                Effect.succeed({
                  dir: `${config.stateDir}/code-mode-docs`,
                  index: `${config.stateDir}/code-mode-docs/index.d.ts`,
                  signatures: "# sigs",
                  coreSignatures: "# core",
                  surfaceSignatures: "",
                }),
            }),
          );
          const codeModeDirsContext = yield* Layer.build(
            CodeModeDirs.layer.pipe(Layer.provide(docsLayer)),
          );
          const codeModeDirs = Context.get(codeModeDirsContext, CodeModeDirs.CodeModeDirs);

          const fixture = yield* cleanupFixture(
            {
              ...ALL_OFF_STORAGE_CLEANUP,
              codeModeArtifactsAfterDays: 7,
            },
            sql,
          ).pipe(
            Effect.provideService(CodeModeDirs.CodeModeDirs, codeModeDirs),
            Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
          );

          const idleOldId = ThreadId.make("thread-idle-old");
          const idleRecentId = ThreadId.make("thread-idle-recent");
          const activeOldId = ThreadId.make("thread-active-old");
          fixture.setThreads([
            shell({
              id: idleOldId,
              createdAt: at(-20 * DAY_MS),
              updatedAt: at(-10 * DAY_MS),
              latestRunCompletedAt: at(-10 * DAY_MS),
            }),
            shell({
              id: idleRecentId,
              createdAt: at(-20 * DAY_MS),
              updatedAt: at(-2 * DAY_MS),
              latestRunCompletedAt: at(-2 * DAY_MS),
            }),
            shell({
              id: activeOldId,
              status: "running",
              activeRunId: RunId.make("run-active"),
              createdAt: at(-20 * DAY_MS),
              updatedAt: at(-10 * DAY_MS),
              latestRunCompletedAt: at(-10 * DAY_MS),
            }),
          ]);

          // Insert matching SQL thread rows so orphan cleanup recognizes all three as live threads.
          for (const [id, updatedAt] of [
            [idleOldId, at(-10 * DAY_MS)],
            [idleRecentId, at(-2 * DAY_MS)],
            [activeOldId, at(-10 * DAY_MS)],
          ] as const) {
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: id,
              project_id: "project-1",
              title: id,
              default_provider: "codex",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: DateTime.formatIso(at(-20 * DAY_MS)),
              updated_at: DateTime.formatIso(updatedAt),
              archived_at: null,
              deleted_at: null,
              payload_json: "{}",
            })}`;
            const dirs = yield* codeModeDirs.forThread(id);
            yield* fs.writeFileString(`${dirs.spills}/out.txt`, "1234567890");
            const sha = `${id === idleOldId ? "aa" : id === idleRecentId ? "bb" : "cc"}${"0".repeat(62)}`;
            const blobDir = `${config.stateDir}/code-mode-state/blobs/${sha.slice(0, 2)}`;
            yield* fs.makeDirectory(blobDir, { recursive: true });
            yield* fs.writeFileString(`${blobDir}/${sha}`, "12345");
            yield* sql`INSERT INTO code_mode_calls ${sql.insert({
              thread_id: id,
              exec_id: `exec-${id}`,
              run_id: `run-${id}`,
              commit_seq: 0,
              seq: 1,
              op: "oni.threads.read",
              status: "ok",
              result_blob_sha256: sha,
              blob_bytes: 5,
              size_bytes: 5,
              started_at: DateTime.formatIso(updatedAt),
              completed_at: DateTime.formatIso(updatedAt),
            })}`;
          }

          const report = yield* fixture.service.runNow.pipe(
            Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
          );

          const roots = codeModeRoots(config.stateDir);
          expect(yield* fs.exists(`${roots.spills}/${codeModeThreadSegment(idleOldId)}`)).toBe(
            false,
          );
          expect(yield* fs.exists(`${roots.spills}/${codeModeThreadSegment(idleRecentId)}`)).toBe(
            true,
          );
          expect(yield* fs.exists(`${roots.spills}/${codeModeThreadSegment(activeOldId)}`)).toBe(
            true,
          );
          expect(report.codeModeArtifacts).toEqual({
            bytes: 15,
            threads: 1,
            files: 1,
            blobs: 1,
          });
          expect(report.codeModeState).toEqual({ bytes: 10, threads: 2, blobs: 2 });
          expect(
            sentMetrics.some(
              (metric) =>
                metric.name === "storage.cleanup_bytes" &&
                metric.attributes.category === "code_mode_spills" &&
                metric.attributes.trigger === "manual" &&
                metric.value === 10,
            ),
          ).toBe(true);
          expect(
            sentMetrics.some(
              (metric) =>
                metric.name === "storage.cleanup_bytes" &&
                metric.attributes.category === "code_mode_journal" &&
                metric.attributes.trigger === "manual" &&
                metric.value === 5,
            ),
          ).toBe(true);

          // CodeModeDirs cache was invalidated on cleanupThread so forThread recreates the dirs.
          const recreated = yield* codeModeDirs.forThread(idleOldId);
          expect(yield* fs.exists(recreated.spills)).toBe(true);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.effect(
    "runs real AntigravitySessionGc with custom instance IDs, unreadable live shells, multi-row provider threads, and omits empty providerSessions",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* ServerConfig.ServerConfig;

          const sentMetrics: Array<{
            readonly name: string;
            readonly value: number;
            readonly attributes: Record<string, string>;
          }> = [];
          const metricSink: FeatureMetrics.SentryMetricsApi = {
            count: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
            distribution: () => {},
          };

          const profileDir = path.join(config.stateDir, "providers", "antigravity", "profile-real");
          const acpDir = path.join(profileDir, "antigravity-acp");
          const conversationsDir = path.join(acpDir, "conversations");
          yield* fs.makeDirectory(conversationsDir, { recursive: true });

          const varint = (value: number): number[] => {
            const out: number[] = [];
            let current = value;
            while (current >= 0x80) {
              out.push((current & 0x7f) | 0x80);
              current = Math.floor(current / 0x80);
            }
            return [...out, current];
          };
          const protoNum = (field: number, value: number) => [
            ...varint(field * 8),
            ...varint(value),
          ];
          const protoBytes = (field: number, value: ReadonlyArray<number>) => [
            ...varint(field * 8 + 2),
            ...varint(value.length),
            ...value,
          ];
          const protoText = (field: number, value: string) =>
            protoBytes(field, [...new TextEncoder().encode(value)]);

          const oldDate = DateTime.toDateUtc(at(-20 * DAY_MS));
          const seedConversationDb = (conversationId: string) =>
            Effect.gen(function* () {
              const dbPath = path.join(conversationsDir, `${conversationId}.db`);
              yield* Effect.sync(() => {
                const db = new NodeSqlite.DatabaseSync(dbPath);
                try {
                  db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
                  const usage = [
                    ...protoNum(1, 1026),
                    ...protoNum(2, 100),
                    ...protoNum(3, 25),
                    ...protoText(11, conversationId),
                  ];
                  const stamp = [...protoNum(1, 1790000000), ...protoNum(2, 0)];
                  db.prepare("INSERT INTO steps VALUES (?, ?)").run(
                    0,
                    new Uint8Array([...protoBytes(9, usage), ...protoBytes(8, stamp)]),
                  );
                } finally {
                  db.close();
                }
              });
              yield* fs.utimes(dbPath, oldDate, oldDate);
              return dbPath;
            });

          const pinnedConv = "conv-custom-pinned";
          const unreadableConv = "conv-unreadable-shell";
          const multiRowConv = "conv-multi-row-pinned";
          const evictConv = "conv-custom-evict";

          const pinnedDb = yield* seedConversationDb(pinnedConv);
          const unreadableDb = yield* seedConversationDb(unreadableConv);
          const multiRowDb = yield* seedConversationDb(multiRowConv);
          const evictDb = yield* seedConversationDb(evictConv);

          yield* Effect.sync(() => {
            const summaryDb = new NodeSqlite.DatabaseSync(
              path.join(conversationsDir, "conversation_summaries.db"),
            );
            try {
              summaryDb.exec(
                "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT)",
              );
              const insert = summaryDb.prepare(
                "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
              );
              for (const id of [pinnedConv, unreadableConv, multiRowConv, evictConv]) {
                insert.run(id, null, id);
              }
            } finally {
              summaryDb.close();
            }
          });

          const usageCache = makeAntigravityUsageCache();
          const canonicalConversations = yield* fs.realPath(conversationsDir);
          yield* readAntigravityUsage(canonicalConversations, 0, usageCache);
          yield* Effect.sync(() => {
            const db = UsageCacheDb.open(path.join(config.stateDir, USAGE_CACHE_DB_FILE_NAME));
            try {
              db.upsertAntigravityDatabases(usageCache.databases);
              db.setMeta("import_state", "complete");
            } finally {
              db.close();
            }
          });

          const fixture = yield* cleanupFixture(
            {
              ...ALL_OFF_STORAGE_CLEANUP,
              providerSessionsAfterDays: 14,
            },
            sql,
          ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink));
          fixture.setSessionLive(false);

          const pinnedThreadId = ThreadId.make("thread-agy-custom-pinned");
          const unreadableThreadId = ThreadId.make("thread-agy-unreadable");
          const multiPinnedThreadId = ThreadId.make("thread-agy-multi-pinned");
          const multiIdleThreadId = ThreadId.make("thread-agy-multi-idle");
          const evictThreadId = ThreadId.make("thread-agy-custom-evict");

          // Note: unreadableThreadId is intentionally omitted from fixture.setThreads so
          // projections.getThreadShell returns null while its SQL row still has deleted_at IS NULL.
          fixture.setThreads([
            shell({
              id: pinnedThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity-work"),
              pinnedAt: at(-5 * DAY_MS),
            }),
            shell({
              id: multiPinnedThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity-work"),
              pinnedAt: at(-5 * DAY_MS),
            }),
            shell({
              id: multiIdleThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity-work"),
            }),
            shell({
              id: evictThreadId,
              providerInstanceId: ProviderInstanceId.make("antigravity-work"),
              archivedAt: at(-20 * DAY_MS),
            }),
          ]);

          const oldIso = DateTime.formatIso(at(-20 * DAY_MS));
          for (const id of [
            pinnedThreadId,
            unreadableThreadId,
            multiPinnedThreadId,
            multiIdleThreadId,
            evictThreadId,
          ]) {
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: id,
              project_id: "project-1",
              title: id,
              default_provider: "antigravity-work",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: oldIso,
              updated_at: oldIso,
              archived_at: id === evictThreadId ? oldIso : null,
              deleted_at: null,
              payload_json: id === unreadableThreadId ? "{corrupt" : "{}",
            })}`;
          }

          const insertProviderThread = (
            providerThreadId: string,
            threadId: ThreadId,
            nativeId: string,
          ) =>
            sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
              provider_thread_id: providerThreadId,
              thread_id: threadId,
              owner_node_id: null,
              provider: "antigravity-work",
              driver: "antigravity",
              provider_instance_id: "antigravity-work",
              provider_session_id: null,
              status: "idle",
              first_run_ordinal: 1,
              last_run_ordinal: 1,
              updated_at: oldIso,
              payload_json: JSON.stringify({
                id: providerThreadId,
                driver: "antigravity",
                providerInstanceId: "antigravity-work",
                status: "idle",
                nativeThreadRef: {
                  driver: "antigravity",
                  nativeId,
                  strength: "strong",
                },
              }),
            })}`;

          yield* insertProviderThread("pt-custom-pinned", pinnedThreadId, pinnedConv);
          yield* insertProviderThread("pt-unreadable", unreadableThreadId, unreadableConv);
          // Insert pinned row BEFORE idle row so a single-row overwrite would have lost pinned!
          yield* insertProviderThread("pt-multi-1", multiPinnedThreadId, multiRowConv);
          yield* insertProviderThread("pt-multi-2", multiIdleThreadId, multiRowConv);
          // Insert TWO provider_threads rows for the evicted custom-instance conversation.
          yield* insertProviderThread("pt-evict-1", evictThreadId, evictConv);
          yield* insertProviderThread("pt-evict-2", evictThreadId, evictConv);

          const report = yield* fixture.service.runNow.pipe(
            Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
          );

          // Pinned custom-instance family, unreadable-shell family, and multi-row pinned family survive.
          expect(yield* fs.exists(pinnedDb)).toBe(true);
          expect(yield* fs.exists(unreadableDb)).toBe(true);
          expect(yield* fs.exists(multiRowDb)).toBe(true);
          // Eligible custom-instance family is evicted.
          expect(yield* fs.exists(evictDb)).toBe(false);
          expect(report.providerSessions).toMatchObject({
            familiesRemoved: 1,
            familiesSkipped: 3,
          });
          expect(report.providerSessions?.bytes).toBeGreaterThan(0);

          // Verify exact skip/evict reasons via aggregated Sentry metrics.
          const familyMetrics = sentMetrics.filter(
            (m) => m.name === FeatureMetrics.storageAgyGcFamilies.name,
          );
          expect(
            familyMetrics.find(
              (m) => m.attributes.outcome === "skipped" && m.attributes.reason === "pinned",
            )?.value,
          ).toBe(2);
          expect(
            familyMetrics.find(
              (m) => m.attributes.outcome === "skipped" && m.attributes.reason === "pending",
            )?.value,
          ).toBe(1);
          expect(
            familyMetrics.find(
              (m) => m.attributes.outcome === "evicted" && m.attributes.reason === "eligible",
            )?.value,
          ).toBe(1);

          // Verify BOTH matching provider_threads rows for evictConv were marked status = 'error',
          // while pinned rows remained 'idle'.
          const statusRows = yield* sql<{
            readonly providerThreadId: string;
            readonly status: string;
          }>`
            SELECT provider_thread_id AS "providerThreadId", status
            FROM orchestration_v2_projection_provider_threads
            ORDER BY provider_thread_id
          `;
          const statusById = new Map(statusRows.map((row) => [row.providerThreadId, row.status]));
          expect(statusById.get("pt-evict-1")).toBe("error");
          expect(statusById.get("pt-evict-2")).toBe("error");
          expect(statusById.get("pt-custom-pinned")).toBe("idle");

          // Removing all remaining DBs leaves an empty profile -> providerSessions omitted from report.
          yield* fs.remove(pinnedDb, { force: true });
          yield* fs.remove(unreadableDb, { force: true });
          yield* fs.remove(multiRowDb, { force: true });
          const emptyReport = yield* fixture.service.runNow;
          expect(emptyReport.providerSessions).toBeUndefined();
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.effect(
    "pauses code-mode global spills, media, and state-blob caps during the 7-day automatic grace window",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const docsLayer = Layer.succeed(
            CodeModeDocs.CodeModeDocs,
            CodeModeDocs.CodeModeDocs.of({
              ensure: () =>
                Effect.succeed({
                  dir: `${config.stateDir}/code-mode-docs`,
                  index: `${config.stateDir}/code-mode-docs/index.d.ts`,
                  signatures: "# sigs",
                  coreSignatures: "# core",
                  surfaceSignatures: "",
                }),
            }),
          );
          const codeModeDirsContext = yield* Layer.build(
            CodeModeDirs.layer.pipe(Layer.provide(docsLayer)),
          );
          const codeModeDirs = Context.get(codeModeDirsContext, CodeModeDirs.CodeModeDirs);

          const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, sql).pipe(
            Effect.provideService(CodeModeDirs.CodeModeDirs, codeModeDirs),
            Effect.provideService(StorageCleanup.CodeModeCleanupCaps, {
              spillsCapBytes: 10,
              mediaCapBytes: 10,
              stateCapBytes: 10,
            }),
          );
          fixture.setSessionLive(false);

          const threadId = ThreadId.make("thread-grace-overcap");
          fixture.setThreads([
            shell({
              id: threadId,
              createdAt: at(-3 * DAY_MS),
              updatedAt: at(-2 * DAY_MS),
              latestRunCompletedAt: at(-2 * DAY_MS),
            }),
          ]);
          const recentIso = DateTime.formatIso(at(-2 * DAY_MS));
          yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
            thread_id: threadId,
            project_id: "project-1",
            title: threadId,
            default_provider: "codex",
            runtime_mode: "full-access",
            interaction_mode: "default",
            created_at: DateTime.formatIso(at(-3 * DAY_MS)),
            updated_at: recentIso,
            archived_at: null,
            deleted_at: null,
            payload_json: "{}",
          })}`;
          const dirs = yield* codeModeDirs.forThread(threadId);
          yield* fs.writeFileString(`${dirs.spills}/big.txt`, "s".repeat(128));
          yield* fs.writeFileString(`${dirs.media}/big.png`, "m".repeat(128));
          const sha = `dd${"0".repeat(62)}`;
          const blobDir = `${config.stateDir}/code-mode-state/blobs/${sha.slice(0, 2)}`;
          yield* fs.makeDirectory(blobDir, { recursive: true });
          yield* fs.writeFileString(`${blobDir}/${sha}`, "b".repeat(128));
          yield* sql`INSERT INTO code_mode_calls ${sql.insert({
            thread_id: threadId,
            exec_id: "exec-grace-overcap",
            run_id: "run-grace-overcap",
            commit_seq: 0,
            seq: 1,
            op: "oni.threads.read",
            status: "ok",
            result_blob_sha256: sha,
            blob_bytes: 128,
            size_bytes: 128,
            started_at: recentIso,
            completed_at: recentIso,
          })}`;

          // Automatic sweep inside 7-day grace window MUST NOT evict over-cap spills, media, or state.
          yield* fixture.activate(Stream.empty);
          const [autoReport] = yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          yield* fixture.service.drain;
          expect(autoReport?.graceDelayed).toBe(true);
          expect(yield* fs.exists(`${dirs.spills}/big.txt`)).toBe(true);
          expect(yield* fs.exists(`${dirs.media}/big.png`)).toBe(true);
          const rowsDuringGrace = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM code_mode_calls WHERE thread_id = ${threadId}
          `;
          expect(rowsDuringGrace[0]?.count).toBe(1);

          // Manual sweep bypasses grace delay and enforces global caps.
          const manual = yield* fixture.service.runNow;
          expect(manual.graceDelayed).toBeUndefined();
          expect(yield* fs.exists(`${dirs.spills}/big.txt`)).toBe(false);
          expect(yield* fs.exists(`${dirs.media}/big.png`)).toBe(false);
          expect(yield* fs.exists(dirs.spills)).toBe(true);
          expect(yield* fs.exists(dirs.media)).toBe(true);
          const rowsAfterManual = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM code_mode_calls WHERE thread_id = ${threadId}
          `;
          expect(rowsAfterManual[0]?.count).toBe(0);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.effect(
    "protects code-mode artifacts and state blobs for threads with live provider sessions or mid-sweep activation",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const docsLayer = Layer.succeed(
            CodeModeDocs.CodeModeDocs,
            CodeModeDocs.CodeModeDocs.of({
              ensure: () =>
                Effect.succeed({
                  dir: `${config.stateDir}/code-mode-docs`,
                  index: `${config.stateDir}/code-mode-docs/index.d.ts`,
                  signatures: "# sigs",
                  coreSignatures: "# core",
                  surfaceSignatures: "",
                }),
            }),
          );
          const codeModeDirsContext = yield* Layer.build(
            CodeModeDirs.layer.pipe(Layer.provide(docsLayer)),
          );
          const baseCodeModeDirs = Context.get(codeModeDirsContext, CodeModeDirs.CodeModeDirs);

          const liveSessionThreadId = ThreadId.make("thread-live-session-cm");
          const midwalkThreadId = ThreadId.make("thread-midwalk-activate-cm");
          const idleEvictThreadId = ThreadId.make("thread-idle-evict-cm");

          const oldIso = DateTime.formatIso(at(-20 * DAY_MS));
          const initialThreads = [
            shell({
              id: liveSessionThreadId,
              createdAt: at(-25 * DAY_MS),
              updatedAt: at(-20 * DAY_MS),
              latestRunCompletedAt: at(-20 * DAY_MS),
            }),
            shell({
              id: idleEvictThreadId,
              createdAt: at(-25 * DAY_MS),
              updatedAt: at(-20 * DAY_MS),
              latestRunCompletedAt: at(-20 * DAY_MS),
            }),
            shell({
              id: midwalkThreadId,
              createdAt: at(-25 * DAY_MS),
              updatedAt: at(-20 * DAY_MS),
              latestRunCompletedAt: at(-20 * DAY_MS),
            }),
          ];

          let activateMidwalk: () => void = () => {};
          const hookingDirs = CodeModeDirs.CodeModeDirs.of({
            forThread: baseCodeModeDirs.forThread,
            cleanupThread: (threadId) =>
              Effect.sync(() => {
                // While cleaning the first idle thread, activate midwalkThreadId before its turn!
                if (threadId === idleEvictThreadId) {
                  activateMidwalk();
                }
              }).pipe(Effect.andThen(baseCodeModeDirs.cleanupThread(threadId))),
          });

          const fixture = yield* cleanupFixture(
            {
              ...ALL_OFF_STORAGE_CLEANUP,
              codeModeArtifactsAfterDays: 7,
            },
            sql,
          ).pipe(
            Effect.provideService(CodeModeDirs.CodeModeDirs, hookingDirs),
            Effect.provideService(StorageCleanup.CodeModeCleanupCaps, {
              spillsCapBytes: 0,
              mediaCapBytes: 0,
              stateCapBytes: 0,
            }),
          );
          fixture.setSessionLive(true);
          fixture.setThreads(initialThreads);
          activateMidwalk = () => {
            fixture.setThreads(
              initialThreads.map((thread) =>
                thread.id === midwalkThreadId
                  ? { ...thread, status: "running", activeRunId: RunId.make("run-midwalk") }
                  : thread,
              ),
            );
          };

          for (const [index, id] of [
            liveSessionThreadId,
            idleEvictThreadId,
            midwalkThreadId,
          ].entries()) {
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: id,
              project_id: "project-1",
              title: id,
              default_provider: "codex",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: DateTime.formatIso(at(-25 * DAY_MS)),
              updated_at: oldIso,
              archived_at: null,
              deleted_at: null,
              payload_json: "{}",
            })}`;
            const dirs = yield* baseCodeModeDirs.forThread(id);
            yield* fs.writeFileString(`${dirs.spills}/spill.txt`, "s".repeat(64));
            yield* fs.writeFileString(`${dirs.media}/shot.png`, "m".repeat(64));
            const sha = `e${index}${"0".repeat(62)}`;
            const blobDir = `${config.stateDir}/code-mode-state/blobs/${sha.slice(0, 2)}`;
            yield* fs.makeDirectory(blobDir, { recursive: true });
            yield* fs.writeFileString(`${blobDir}/${sha}`, "b".repeat(64));
            yield* sql`INSERT INTO code_mode_calls ${sql.insert({
              thread_id: id,
              exec_id: `exec-${id}`,
              run_id: `run-${id}`,
              commit_seq: 0,
              seq: 1,
              op: "oni.threads.read",
              status: "ok",
              result_blob_sha256: sha,
              blob_bytes: 64,
              size_bytes: 64,
              started_at: oldIso,
              completed_at: oldIso,
            })}`;
          }

          // Attach a live provider session ONLY to liveSessionThreadId.
          yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
            provider_session_id: "session-live-cm",
            thread_id: liveSessionThreadId,
            provider: "codex",
            status: "ready",
            model: null,
            updated_at: oldIso,
            payload_json: JSON.stringify({
              id: "session-live-cm",
              driver: "codex",
              providerInstanceId: "codex",
              status: "ready",
              cwd: fixture.repo,
              model: null,
              capabilities: CodexProviderCapabilities,
              createdAt: oldIso,
              updatedAt: oldIso,
              lastError: null,
            }),
          })}`;

          yield* fixture.service.runNow;

          // idleEvictThreadId was evicted.
          expect(
            yield* fs.exists(codeModeThreadDirs(config.stateDir, idleEvictThreadId).spills),
          ).toBe(false);
          // liveSessionThreadId was protected by providerSessions.isLive.
          expect(
            yield* fs.exists(
              `${codeModeThreadDirs(config.stateDir, liveSessionThreadId).spills}/spill.txt`,
            ),
          ).toBe(true);
          expect(
            yield* fs.exists(
              `${codeModeThreadDirs(config.stateDir, liveSessionThreadId).media}/shot.png`,
            ),
          ).toBe(true);
          // midwalkThreadId was protected by live isCodeModeThreadActive recheck before eviction!
          expect(
            yield* fs.exists(
              `${codeModeThreadDirs(config.stateDir, midwalkThreadId).spills}/spill.txt`,
            ),
          ).toBe(true);
          expect(
            yield* fs.exists(
              `${codeModeThreadDirs(config.stateDir, midwalkThreadId).media}/shot.png`,
            ),
          ).toBe(true);

          const remainingCalls = yield* sql<{ readonly thread_id: string }>`
            SELECT DISTINCT thread_id FROM code_mode_calls ORDER BY thread_id
          `;
          expect(remainingCalls.map((row) => row.thread_id)).toEqual(
            [liveSessionThreadId, midwalkThreadId].toSorted(),
          );
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );
});
