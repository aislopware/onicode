import { ProjectId } from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { runMigrations } from "./Migrations.ts";
import * as RepoBindings from "./RepoBindings.ts";

const makeLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(sqlite));
  return RepoBindings.layer.pipe(Layer.provide(Layer.merge(sqlite, migrated)));
};

describe("RepoBindingRepository", () => {
  it.effect("binds, lists by repoScopeKey, and preserves explicit unlinks", () =>
    Effect.gen(function* () {
      const repo = yield* RepoBindings.RepoBindingRepository;
      const p1 = ProjectId.make("project-1");
      const p2 = ProjectId.make("project-2");

      assert.isTrue(Option.isNone(yield* repo.get(p1)));

      const bound1 = yield* repo.bind({
        projectId: p1,
        repoScopeKey: "github.com/aislopware/onicode",
        boundVia: "clone",
        boundAt: "2026-12-09T00:00:00.000Z",
        remoteUrlAtBind: "git@github.com:aislopware/onicode.git",
      });
      assert.strictEqual(bound1.repoScopeKey, "github.com/aislopware/onicode");
      assert.strictEqual(bound1.boundVia, "clone");
      assert.strictEqual(bound1.remoteUrlAtBind, "git@github.com:aislopware/onicode.git");

      yield* repo.bind({
        projectId: p2,
        repoScopeKey: "github.com/aislopware/onicode",
        boundVia: "worktree",
        boundAt: "2026-12-09T00:01:00.000Z",
      });

      const byScope = yield* repo.listByRepoScopeKey("github.com/aislopware/onicode");
      assert.deepStrictEqual(
        byScope.map((entry) => entry.projectId),
        [p1, p2],
      );

      const unlinked = yield* repo.unlink({
        projectId: p1,
        boundAt: "2026-12-09T00:02:00.000Z",
      });
      assert.isNull(unlinked.repoScopeKey);
      assert.strictEqual(unlinked.boundVia, "unlinked");

      const loaded = yield* repo.get(p1);
      assert.isTrue(Option.isSome(loaded));
      if (Option.isSome(loaded)) {
        assert.isNull(loaded.value.repoScopeKey);
        assert.strictEqual(loaded.value.boundVia, "unlinked");
      }

      const afterUnlink = yield* repo.listByRepoScopeKey("github.com/aislopware/onicode");
      assert.deepStrictEqual(
        afterUnlink.map((entry) => entry.projectId),
        [p2],
      );

      yield* repo.remove(p1);
      assert.isTrue(Option.isNone(yield* repo.get(p1)));
      assert.strictEqual((yield* repo.list()).length, 1);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "re-binding updates canonical scope key and remoteUrlAtBind cleanly without resurrecting unlinked rows",
    () =>
      Effect.gen(function* () {
        const repo = yield* RepoBindings.RepoBindingRepository;
        const p1 = ProjectId.make("project-rebind");

        yield* repo.bind({
          projectId: p1,
          repoScopeKey: "github.com/acme/original",
          boundVia: "grandfathered",
          boundAt: "2026-12-09T00:00:00.000Z",
          remoteUrlAtBind: "https://github.com/acme/original.git",
        });

        const rebound = yield* repo.bind({
          projectId: p1,
          repoScopeKey: "github.com/acme/renamed",
          boundVia: "confirmed",
          boundAt: "2026-12-09T01:00:00.000Z",
          remoteUrlAtBind: "git@github.com:acme/renamed.git",
        });
        assert.strictEqual(rebound.repoScopeKey, "github.com/acme/renamed");
        assert.strictEqual(rebound.boundVia, "confirmed");
        assert.strictEqual(rebound.remoteUrlAtBind, "git@github.com:acme/renamed.git");
        assert.deepStrictEqual(
          (yield* repo.listByRepoScopeKey("github.com/acme/original")).map((b) => b.projectId),
          [],
        );
        assert.deepStrictEqual(
          (yield* repo.listByRepoScopeKey("github.com/acme/renamed")).map((b) => b.projectId),
          [p1],
        );
      }).pipe(Effect.provide(makeLayer())),
  );
});
