import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  ScheduledTaskId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { serializeRevision } from "./MemoryFiles.ts";
import {
  GLOBAL_SCOPE,
  isSyncableMemoryScope,
  make,
  repoScope,
  type SyncedMemoryNote,
} from "./MemoryStore.ts";

const sampleNote = (overrides: Partial<SyncedMemoryNote> = {}): SyncedMemoryNote => ({
  name: "prefer-pnpm",
  type: "feedback",
  title: "Prefer pnpm",
  description: "Use pnpm instead of npm",
  writer: "user",
  updatedAt: "2026-12-09T00:00:00.000Z",
  body: "Always use pnpm.",
  ...overrides,
});

describe("MemoryStore sync hooks", () => {
  it.effect(
    "applies synced batches, updates cache, writes .purged, merges tombstones into knownNames, and records LWW losers as op=update",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* make(dir);
        const repo = repoScope("github.com/aislopware/onicode");
        const localOnly = repoScope("local:/Users/dev/scratch");

        assert.isTrue(isSyncableMemoryScope(GLOBAL_SCOPE));
        assert.isTrue(isSyncableMemoryScope(repo));
        assert.isFalse(isSyncableMemoryScope(localOnly));

        // Seed a local-only note and config.json — both must be excluded from exportSyncableNotes.
        yield* store.ensureScope({ scope: localOnly, label: "Scratch" });
        yield* store.write(localOnly, sampleNote({ name: "local-secret" }), "save");
        yield* store.updateConfig((cfg) => ({ ...cfg }));

        const first = yield* store.applySyncedBatch([
          {
            scope: GLOBAL_SCOPE,
            name: "prefer-pnpm",
            deleted: 0,
            note: sampleNote({
              originEnvironmentId: "env-mac-mini",
              originMemberId: "member-1",
            }),
          },
          {
            scope: repo,
            scopeLabel: "aislopware/onicode",
            name: "repo-style",
            deleted: 0,
            note: sampleNote({
              name: "repo-style",
              title: "Repo Style",
              body: "Winner body.",
              originEnvironmentId: "env-mbp",
            }),
            loserNote: sampleNote({
              name: "repo-style",
              title: "Repo Style (Loser)",
              body: "Loser body.",
            }),
          },
          {
            scope: repo,
            name: "never-seen-deleted",
            deleted: 1,
          },
          {
            scope: localOnly,
            name: "ignored-local",
            deleted: 0,
            note: sampleNote({ name: "ignored-local" }),
          },
        ]);

        assert.deepStrictEqual(first, { applied: 2, deleted: 1, purged: 0, skipped: 1 });

        // Cache reflects applied notes directly without needing a separate disk refresh.
        const globalNotes = yield* store.notes(GLOBAL_SCOPE);
        assert.strictEqual(globalNotes.length, 1);
        assert.strictEqual(globalNotes[0]?.name, "prefer-pnpm");

        // LWW loser recorded as op: "update" (old-mobile safe).
        const revisions = yield* store.revisions(repo, "repo-style");
        assert.strictEqual(revisions.length, 1);
        assert.strictEqual(revisions[0]?.op, "update");
        assert.strictEqual(revisions[0]?.title, "Repo Style (Loser)");

        // Synced tombstone merged into knownNames so native import never resurrects it,
        // while not fabricating an empty entry in `deleted()`.
        const known = yield* store.knownNames(repo);
        assert.isTrue(known.has("never-seen-deleted"));
        assert.deepStrictEqual(yield* store.deleted(repo), []);

        // Export includes global + bound repo with origin metadata, excludes repo:local:* and config.json.
        const exported = yield* store.exportSyncableNotes();
        assert.strictEqual(exported.length, 2);
        assert.strictEqual(exported[0]?.scope, GLOBAL_SCOPE);
        assert.strictEqual(exported[0]?.note.originEnvironmentId, "env-mac-mini");
        assert.strictEqual(exported[0]?.note.originMemberId, "member-1");
        assert.strictEqual(exported[1]?.scope, repo);
        assert.strictEqual(exported[1]?.note.originEnvironmentId, "env-mbp");

        // Hard purge (`deleted === 2`) deletes file + revisions and writes `.purged` marker.
        const purged = yield* store.applySyncedBatch([
          { scope: repo, name: "repo-style", deleted: 2 },
        ]);
        assert.deepStrictEqual(purged, { applied: 0, deleted: 0, purged: 1, skipped: 0 });
        assert.strictEqual((yield* store.notes(repo)).length, 0);
        assert.strictEqual((yield* store.revisions(repo, "repo-style")).length, 0);
        assert.isTrue((yield* store.knownNames(repo)).has("repo-style"));
        const repoDir = (yield* fs.readDirectory(path.join(dir, "repos")))[0]!;
        assert.isTrue(
          yield* fs.exists(path.join(dir, "repos", repoDir, ".history", "repo-style", ".purged")),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps ensureScope lazy on reads and writes scope.json before the first note in write, writeMany, and applySyncedBatch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* make(dir);
        const repoWrite = repoScope("github.com/acme/write-first");
        const repoBatch = repoScope("github.com/acme/write-many");
        const repoSynced = repoScope("github.com/acme/synced-first");

        // Registering labels and reading empty scopes must not create repos/ or any scope.json.
        yield* store.ensureScope({ scope: repoWrite, label: "acme/write-first" });
        yield* store.ensureScope({ scope: repoBatch, label: "acme/write-many" });
        assert.deepStrictEqual(yield* store.notes(repoWrite), []);
        assert.isUndefined(yield* store.read(repoWrite, "missing"));
        assert.deepStrictEqual(yield* store.deleted(repoWrite), []);
        assert.strictEqual((yield* store.knownNames(repoWrite)).size, 0);
        assert.deepStrictEqual(yield* store.usage(repoWrite), {});
        assert.isFalse(yield* fs.exists(path.join(dir, "repos")));
        assert.deepStrictEqual(
          (yield* store.scopes).map((entry) => entry.scope),
          [GLOBAL_SCOPE],
        );

        // First write persists scope.json with the registered desired label.
        yield* store.write(repoWrite, sampleNote({ name: "first-note" }), "save");
        const afterWrite = yield* store.scopes;
        assert.deepStrictEqual(
          afterWrite.find((entry) => entry.scope === repoWrite),
          { scope: repoWrite, label: "acme/write-first" },
        );

        // First writeMany persists scope.json with the registered desired label.
        const failed = yield* store.writeMany(
          repoBatch,
          [sampleNote({ name: "imported-note" })],
          "import",
        );
        assert.deepStrictEqual(failed, []);
        assert.deepStrictEqual(
          (yield* store.scopes).find((entry) => entry.scope === repoBatch),
          { scope: repoBatch, label: "acme/write-many" },
        );

        // First synced batch write persists scope.json so a fresh store instance discovers it.
        const synced = yield* store.applySyncedBatch([
          {
            scope: repoSynced,
            scopeLabel: "acme/synced-first",
            name: "synced-note",
            deleted: 0,
            note: sampleNote({ name: "synced-note" }),
          },
        ]);
        assert.deepStrictEqual(synced, { applied: 1, deleted: 0, purged: 0, skipped: 0 });
        const reopened = yield* make(dir);
        assert.deepStrictEqual(
          (yield* reopened.scopes).find((entry) => entry.scope === repoSynced),
          { scope: repoSynced, label: "acme/synced-first" },
        );
        assert.strictEqual(
          (yield* reopened.exportSyncableNotes()).some((entry) => entry.scope === repoSynced),
          true,
        );

        // Updating desired label does not touch disk until the next write, then updates scope.json.
        yield* store.ensureScope({ scope: repoWrite, label: "acme/renamed" });
        assert.strictEqual(
          (yield* store.scopes).find((entry) => entry.scope === repoWrite)?.label,
          "acme/write-first",
        );
        yield* store.write(repoWrite, sampleNote({ name: "second-note" }), "save");
        assert.strictEqual(
          (yield* store.scopes).find((entry) => entry.scope === repoWrite)?.label,
          "acme/renamed",
        );

        // Local day-bucketed usage sidecar persists without modifying note frontmatter or sync exports.
        yield* store.recordUsage(repoWrite, ["first-note", "first-note"], "2026-12-11");
        assert.deepStrictEqual(yield* store.usage(repoWrite), {
          "first-note": { "2026-12-11": 2 },
        });
        const repoDirs = yield* fs.readDirectory(path.join(dir, "repos"));
        const writeDir = repoDirs.find((entry) => entry.includes("write-first"))!;
        const noteContents = yield* fs.readFileString(
          path.join(dir, "repos", writeDir, "first-note.md"),
        );
        assert.notInclude(noteContents, "2026-12-11");
        assert.isTrue(yield* fs.exists(path.join(dir, "usage.json")));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "screens inbound synced peer notes for secrets, invisible/bidi chars, and size limits, snapshotting rejects (P1-2)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* make(dir);
        const repo = repoScope("github.com/acme/screened");

        // Seed an existing safe live note that must NOT be overwritten by a malicious peer update.
        yield* store.ensureScope({ scope: repo, label: "acme/screened" });
        yield* store.write(
          repo,
          sampleNote({
            name: "protected-note",
            title: "Safe local title",
            description: "Safe local description",
            body: "Safe local body.",
          }),
          "save",
        );

        const result = yield* store.applySyncedBatch([
          // 1. Secret-bearing peer note attempting to overwrite an existing live note -> rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "protected-note",
            deleted: 0,
            note: sampleNote({
              name: "protected-note",
              title: "Leaked key",
              description: "Peer note with AWS key",
              body: "Use AKIAIOSFODNN7EXAMPLE in CI.",
            }),
          },
          // 2. Zero-width-obfuscated secret on a brand-new note -> stripped first, secret detected, rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "obfuscated-secret",
            deleted: 0,
            note: sampleNote({
              name: "obfuscated-secret",
              title: "Obfuscated",
              description: "ZWSP inside AWS key",
              body: "Key: AKIA\u200BIOSFODNN7EXAMPLE",
            }),
          },
          // 3. Bidi + zero-width + Unicode tag chars on an otherwise valid note -> sanitized before disk write.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "bidi-cleaned",
            deleted: 0,
            note: sampleNote({
              name: "bidi-cleaned",
              title: "Use\u200B pnpm\u202E",
              description: "No\u2066 npm",
              body: "Run pnpm\u{E0041} only.",
            }),
          },
          // 4. Title consisting solely of invisible/bidi chars -> empty after stripping, rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "invisible-only-title",
            deleted: 0,
            note: sampleNote({
              name: "invisible-only-title",
              title: "\u200B\u202E\u2066",
              description: "Valid description",
              body: "Valid body.",
            }),
          },
          // 5. Oversized body (> MEMORY_BODY_MAX_BYTES) -> rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "oversized-body",
            deleted: 0,
            note: sampleNote({
              name: "oversized-body",
              title: "Too large body",
              description: "Exceeds 16 KB",
              body: "x".repeat(MEMORY_BODY_MAX_BYTES + 1),
            }),
          },
          // 6. Oversized title -> rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "oversized-title",
            deleted: 0,
            note: sampleNote({
              name: "oversized-title",
              title: "t".repeat(MEMORY_TITLE_MAX_LENGTH + 1),
              description: "Valid description",
              body: "Valid body.",
            }),
          },
          // 7. Oversized description -> rejected & snapshotted.
          {
            scope: repo,
            scopeLabel: "acme/screened",
            name: "oversized-desc",
            deleted: 0,
            note: sampleNote({
              name: "oversized-desc",
              title: "Valid title",
              description: "d".repeat(MEMORY_DESCRIPTION_MAX_LENGTH + 1),
              body: "Valid body.",
            }),
          },
        ]);

        assert.deepStrictEqual(result, { applied: 1, deleted: 0, purged: 0, skipped: 6 });

        // Existing live note was NOT overwritten, while the rejected peer update was preserved as a revision.
        const liveProtected = yield* store.read(repo, "protected-note");
        assert.strictEqual(liveProtected?.body, "Safe local body.");
        const protectedRevs = yield* store.revisions(repo, "protected-note");
        assert.strictEqual(protectedRevs.length, 1);
        assert.strictEqual(protectedRevs[0]?.title, "Leaked key");

        // Brand-new rejected notes were NOT written to live disk, but each has a forensic revision.
        for (const rejectedName of [
          "obfuscated-secret",
          "invisible-only-title",
          "oversized-body",
          "oversized-title",
          "oversized-desc",
        ]) {
          assert.isUndefined(yield* store.read(repo, rejectedName));
          const revs = yield* store.revisions(repo, rejectedName);
          assert.strictEqual(revs.length, 1, `expected forensic revision for ${rejectedName}`);
        }

        // Valid note containing bidi/zero-width chars was sanitized before writing to disk.
        const cleaned = yield* store.read(repo, "bidi-cleaned");
        assert.strictEqual(cleaned?.title, "Use pnpm");
        assert.strictEqual(cleaned?.description, "No npm");
        assert.strictEqual(cleaned?.body, "Run pnpm only.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "updates the consolidation .ready gate when applySyncedBatch mutates notes (P1-5)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* make(dir);
        const repo = repoScope("github.com/acme/gated");
        const gateFile = store.consolidationGateFile(repo);

        yield* store.updateConfig((cfg) => ({
          ...cfg,
          consolidation: { "github.com/acme/gated": ScheduledTaskId.make("task-gated") },
        }));
        assert.isFalse(yield* fs.exists(gateFile));

        // Syncing 18 repo facts compacts the turn index -> opens the consolidation .ready gate.
        yield* store.applySyncedBatch(
          Array.from({ length: 18 }, (_, i) => ({
            scope: repo,
            scopeLabel: "acme/gated",
            name: `synced-fact-${i}`,
            deleted: 0 as const,
            note: sampleNote({
              name: `synced-fact-${i}`,
              type: "project",
              title: `Synced Fact ${i}`,
              description: `Description ${i}`,
              body: `Body ${i}`,
            }),
          })),
        );
        assert.isTrue(yield* fs.exists(gateFile));

        // Synced deletes that bring the repo back below threshold & compaction clear the gate.
        yield* store.applySyncedBatch(
          Array.from({ length: 16 }, (_, i) => ({
            scope: repo,
            name: `synced-fact-${i}`,
            deleted: 1 as const,
          })),
        );
        assert.isFalse(yield* fs.exists(gateFile));

        // Synced global facts that compact the combined turn index also open the configured repo gate.
        yield* store.applySyncedBatch(
          Array.from({ length: 18 }, (_, i) => ({
            scope: GLOBAL_SCOPE,
            name: `global-fact-${i}`,
            deleted: 0 as const,
            note: sampleNote({
              name: `global-fact-${i}`,
              type: "reference",
              title: `Global Fact ${i}`,
              description: `Global Description ${i}`,
              body: `Global Body ${i}`,
            }),
          })),
        );
        assert.isTrue(yield* fs.exists(gateFile));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rekey falls back to snapshot on revision collision, skips markers, rekeys across multiple targets, and prunes expired usage (P2-16/17/18)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        yield* TestClock.setTime(Date.UTC(2026, 11, 15, 12, 0, 0));
        const store = yield* make(dir);

        const local = repoScope("local:/work/rekey-src");
        const repoA = repoScope("github.com/acme/repo-a");
        const repoB = repoScope("github.com/acme/repo-b");

        // P2-16: seed colliding `-999.md` revision in both `local` and `repoA`, plus `.purged`/`.tombstone` markers in `local`.
        yield* store.ensureScope({ scope: local, label: "Local" });
        yield* store.ensureScope({ scope: repoA, label: "acme/repo-a" });
        yield* store.write(local, sampleNote({ name: "shared-note", body: "Local live." }), "save");
        yield* store.write(repoA, sampleNote({ name: "shared-note", body: "RepoA live." }), "save");

        const repoDirs = yield* fs.readDirectory(path.join(dir, "repos"));
        const localDir = repoDirs.find((entry) => entry.includes("rekey-src"))!;
        const repoADir = repoDirs.find((entry) => entry.includes("repo-a"))!;
        const localHistA = path.join(dir, "repos", localDir, ".history", "shared-note");
        const targetHistA = path.join(dir, "repos", repoADir, ".history", "shared-note");
        const localHistMarker = path.join(dir, "repos", localDir, ".history", "marker-only");
        yield* fs.makeDirectory(localHistA, { recursive: true });
        yield* fs.makeDirectory(targetHistA, { recursive: true });
        yield* fs.makeDirectory(localHistMarker, { recursive: true });

        const collidingId = "20261210000000-999.md";
        yield* fs.writeFileString(
          path.join(localHistA, collidingId),
          serializeRevision(
            sampleNote({ name: "shared-note", title: "Local Colliding Rev", body: "From local." }),
            "update",
            "2026-12-10T00:00:00.000Z",
          ),
        );
        yield* fs.writeFileString(
          path.join(targetHistA, collidingId),
          serializeRevision(
            sampleNote({ name: "shared-note", title: "Target Colliding Rev", body: "From repoA." }),
            "update",
            "2026-12-11T00:00:00.000Z",
          ),
        );
        yield* fs.writeFileString(path.join(localHistMarker, ".purged"), "");
        yield* fs.writeFileString(path.join(localHistMarker, ".tombstone"), "");

        // P2-18: seed buckets from 2026-11-10 (expired on 2026-12-15) and 2026-11-20 (within 30-day
        // window on 2026-12-15). Recording 2026-11-20 keeps 2026-11-10 on disk (only 10 days apart),
        // proving `rekey` itself prunes expired buckets instead of resurrecting them.
        yield* store.recordUsage(local, ["shared-note"], "2026-11-10");
        yield* store.recordUsage(local, ["shared-note"], "2026-11-20");
        yield* store.recordUsage(repoA, ["shared-note"], "2026-11-10");
        yield* store.recordUsage(repoA, ["shared-note"], "2026-11-20");
        assert.deepStrictEqual(yield* store.usage(local), {
          "shared-note": { "2026-11-10": 1, "2026-11-20": 1 },
        });
        assert.deepStrictEqual(yield* store.usage(repoA), {
          "shared-note": { "2026-11-10": 1, "2026-11-20": 1 },
        });

        yield* store.rekey(local, { scope: repoA, label: "acme/repo-a" });

        // Both colliding revisions + the displaced local live note are preserved in `repoA`.
        const revs = yield* store.revisions(repoA, "shared-note");
        const revTitles = revs.map((r) => r.title);
        assert.include(revTitles, "Target Colliding Rev");
        assert.include(revTitles, "Local Colliding Rev");
        assert.isFalse(
          yield* fs.exists(path.join(dir, "repos", repoADir, ".history", "marker-only", ".purged")),
        );
        assert.isFalse(
          yield* fs.exists(
            path.join(dir, "repos", repoADir, ".history", "marker-only", ".tombstone"),
          ),
        );

        // P2-18: usage older than 30 days ("2026-11-10") was pruned during rekey merge; recent day merged.
        const mergedUsage = yield* store.usage(repoA);
        assert.deepStrictEqual(mergedUsage, {
          "shared-note": { "2026-11-20": 2 },
        });

        // P2-17: after `rekey(local -> repoA)`, re-seeding `local` (even directly via a new note) and
        // calling `rekey(local -> repoB)` must NOT be skipped as a no-op.
        yield* store.write(local, sampleNote({ name: "second-bind", body: "For repoB." }), "save");
        yield* store.rekey(local, { scope: repoB, label: "acme/repo-b" });
        assert.strictEqual((yield* store.read(repoB, "second-bind"))?.body, "For repoB.");

        // Also verify `rekey(local -> repoA)` followed directly by `rekey(local -> repoB)` when a file
        // appears in `local` without an intermediate `store.write` (tests `(from, to.scope)` keying).
        const localDirPath = path.join(dir, "repos", localDir);
        yield* fs.makeDirectory(localDirPath, { recursive: true });
        yield* fs.writeFileString(
          path.join(localDirPath, "direct-note.md"),
          "---\nname: direct-note\ndescription: Direct disk note\nmetadata:\n  type: project\n---\n\nDirect body.\n",
        );
        const repoC = repoScope("github.com/acme/repo-c");
        yield* store.rekey(local, { scope: repoC, label: "acme/repo-c" });
        assert.strictEqual((yield* store.read(repoC, "direct-note"))?.body, "Direct body.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rekey repairs missing or stale scope.json when retrying after a completed directory move (M7DVM2K)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const reposRoot = path.join(dir, "repos");

        // Case 1: moved target directory is missing scope.json altogether.
        const initial = yield* make(dir);
        const localMissing = repoScope("local:/work/crash-missing");
        const repoMissing = repoScope("github.com/acme/crash-missing");
        yield* initial.ensureScope({ scope: localMissing, label: "Local Missing" });
        yield* initial.write(
          localMissing,
          sampleNote({ name: "recovered-note", body: "Survived crash." }),
          "save",
        );
        yield* initial.write(repoMissing, sampleNote({ name: "placeholder" }), "save");

        const dirs1 = yield* fs.readDirectory(reposRoot);
        const localMissingDir = path.join(
          reposRoot,
          dirs1.find((entry) => entry.includes("crash-missing") && entry.includes("local"))!,
        );
        const repoMissingDir = path.join(
          reposRoot,
          dirs1.find((entry) => entry.includes("crash-missing") && !entry.includes("local"))!,
        );
        yield* fs.remove(repoMissingDir, { recursive: true, force: true });
        yield* fs.rename(localMissingDir, repoMissingDir);
        yield* fs.remove(path.join(repoMissingDir, "scope.json"), { force: true });

        const retriedMissing = yield* make(dir);
        assert.isFalse((yield* retriedMissing.scopes).some((entry) => entry.scope === repoMissing));

        yield* retriedMissing.rekey(localMissing, {
          scope: repoMissing,
          label: "acme/crash-missing",
        });

        assert.deepStrictEqual(
          (yield* retriedMissing.scopes).find((entry) => entry.scope === repoMissing),
          { scope: repoMissing, label: "acme/crash-missing" },
        );
        assert.deepStrictEqual(
          JSON.parse(yield* fs.readFileString(path.join(repoMissingDir, "scope.json"))),
          { key: "github.com/acme/crash-missing", label: "acme/crash-missing" },
        );
        assert.strictEqual(
          (yield* retriedMissing.read(repoMissing, "recovered-note"))?.body,
          "Survived crash.",
        );

        // Case 2: moved target directory still holds the old local scope.json from before a crash.
        const localStale = repoScope("local:/work/crash-stale");
        const repoStale = repoScope("github.com/acme/crash-stale");
        yield* retriedMissing.ensureScope({ scope: localStale, label: "Local Stale" });
        yield* retriedMissing.write(
          localStale,
          sampleNote({ name: "stale-scope-note", body: "Stale scope repaired." }),
          "save",
        );
        yield* retriedMissing.write(repoStale, sampleNote({ name: "placeholder" }), "save");

        const dirs2 = yield* fs.readDirectory(reposRoot);
        const localStaleDir = path.join(
          reposRoot,
          dirs2.find((entry) => entry.includes("crash-stale") && entry.includes("local"))!,
        );
        const repoStaleDir = path.join(
          reposRoot,
          dirs2.find((entry) => entry.includes("crash-stale") && !entry.includes("local"))!,
        );
        yield* fs.remove(repoStaleDir, { recursive: true, force: true });
        yield* fs.rename(localStaleDir, repoStaleDir);

        const retriedStale = yield* make(dir);
        assert.isFalse((yield* retriedStale.scopes).some((entry) => entry.scope === repoStale));

        yield* retriedStale.rekey(localStale, { scope: repoStale, label: "acme/crash-stale" });

        assert.deepStrictEqual(
          (yield* retriedStale.scopes).find((entry) => entry.scope === repoStale),
          { scope: repoStale, label: "acme/crash-stale" },
        );
        assert.strictEqual(
          (yield* retriedStale.read(repoStale, "stale-scope-note"))?.body,
          "Stale scope repaired.",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
