import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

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
});
