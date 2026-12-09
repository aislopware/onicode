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
});
