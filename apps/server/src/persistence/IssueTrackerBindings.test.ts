import { IssueTrackerAccountId, IssueTrackerKind, ProjectId } from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueTrackerBindings from "./IssueTrackerBindings.ts";
import { runMigrations } from "./Migrations.ts";
import * as RepoBindings from "./RepoBindings.ts";

const makeLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(sqlite));
  const db = Layer.merge(sqlite, migrated);
  return Layer.merge(
    IssueTrackerBindings.layer.pipe(Layer.provide(db)),
    RepoBindings.layer.pipe(Layer.provide(db)),
  );
};

describe("IssueTrackerBindings portable repo-settings sync", () => {
  it.effect("exports portable bindings keyed by repoScopeKey and checks checkout consistency", () =>
    Effect.gen(function* () {
      const repoBindings = yield* RepoBindings.RepoBindingRepository;
      const issueBindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
      const linear = IssueTrackerKind.make("linear");
      const workAccount = IssueTrackerAccountId.make("work");
      const p1 = ProjectId.make("proj-1");
      const p2 = ProjectId.make("proj-2");
      const p3 = ProjectId.make("proj-3");

      yield* repoBindings.bind({
        projectId: p1,
        repoScopeKey: "github.com/aislopware/onicode",
        boundVia: "clone",
        boundAt: "2026-12-09T00:00:00.000Z",
      });
      yield* repoBindings.bind({
        projectId: p2,
        repoScopeKey: "github.com/aislopware/onicode",
        boundVia: "worktree",
        boundAt: "2026-12-09T00:00:00.000Z",
      });
      yield* repoBindings.unlink({
        projectId: p3,
        boundAt: "2026-12-09T00:00:00.000Z",
      });

      yield* issueBindings.addAccount({
        tracker: linear,
        accountId: workAccount,
        createdAt: "2026-12-09T00:00:00.000Z",
      });
      yield* issueBindings.set({
        projectId: p1,
        binding: {
          tracker: linear,
          accountId: workAccount,
          scope: "ENG",
          additionalScopes: ["OPS"],
        },
        updatedAt: "2026-12-09T00:01:00.000Z",
      });
      yield* issueBindings.set({
        projectId: p3,
        binding: { tracker: linear, scope: "LOCAL" },
        updatedAt: "2026-12-09T00:01:00.000Z",
      });

      // Only p1 is bound among the two checkouts of the repo -> consistent is false, p3 excluded.
      const partial = yield* IssueTrackerBindings.exportIssueTrackerBindingsByRepoScopeKey();
      assert.strictEqual(partial.length, 1);
      assert.strictEqual(partial[0]?.repoScopeKey, "github.com/aislopware/onicode");
      assert.isFalse(partial[0]?.consistent);
      assert.deepStrictEqual(partial[0]?.binding, {
        tracker: linear,
        accountId: workAccount,
        scope: "ENG",
        additionalScopes: ["OPS"],
      });

      yield* issueBindings.set({
        projectId: p2,
        binding: {
          tracker: linear,
          accountId: workAccount,
          scope: "ENG",
          additionalScopes: ["OPS"],
        },
        updatedAt: "2026-12-09T00:02:00.000Z",
      });
      const consistent = yield* IssueTrackerBindings.exportIssueTrackerBindingsByRepoScopeKey();
      assert.isTrue(consistent[0]?.consistent);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "applies and unbinds portable repo bindings across bound checkouts and reports missing account slugs",
    () =>
      Effect.gen(function* () {
        const repoBindings = yield* RepoBindings.RepoBindingRepository;
        const issueBindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        const linear = IssueTrackerKind.make("linear");
        const workAccount = IssueTrackerAccountId.make("work");
        const p1 = ProjectId.make("proj-a");
        const p2 = ProjectId.make("proj-b");
        const pUnlinked = ProjectId.make("proj-unlinked");

        yield* repoBindings.bind({
          projectId: p1,
          repoScopeKey: "github.com/aislopware/onicode",
          boundVia: "clone",
          boundAt: "2026-12-09T00:00:00.000Z",
        });
        yield* repoBindings.bind({
          projectId: p2,
          repoScopeKey: "github.com/aislopware/onicode",
          boundVia: "confirmed",
          boundAt: "2026-12-09T00:00:00.000Z",
        });
        yield* repoBindings.unlink({
          projectId: pUnlinked,
          boundAt: "2026-12-09T00:00:00.000Z",
        });

        // With requireAccount: true, missing slug prevents writing.
        const blocked = yield* IssueTrackerBindings.applySyncedIssueTrackerBindingForRepoScopeKey({
          repoScopeKey: "github.com/aislopware/onicode",
          binding: {
            tracker: linear,
            accountId: workAccount,
            scope: "ENG",
            additionalScopes: ["INFRA"],
          },
          updatedAt: "2026-12-09T01:00:00.000Z",
          requireAccount: true,
        });
        assert.deepStrictEqual(blocked, {
          appliedProjectIds: [],
          missingAccountSlug: workAccount,
        });
        assert.strictEqual((yield* issueBindings.list()).size, 0);

        // Without requireAccount, applies across bound checkouts and surfaces missingAccountSlug.
        const appliedWithNotice =
          yield* IssueTrackerBindings.applySyncedIssueTrackerBindingForRepoScopeKey({
            repoScopeKey: "github.com/aislopware/onicode",
            binding: {
              tracker: linear,
              accountId: workAccount,
              scope: "ENG",
              additionalScopes: ["INFRA"],
            },
            updatedAt: "2026-12-09T01:01:00.000Z",
          });
        assert.deepStrictEqual(appliedWithNotice, {
          appliedProjectIds: [p1, p2],
          missingAccountSlug: workAccount,
        });

        // Registering the account and updating clears missingAccountSlug and replaces additionalScopes.
        yield* issueBindings.addAccount({
          tracker: linear,
          accountId: workAccount,
          createdAt: "2026-12-09T01:02:00.000Z",
        });
        const clearedScopes =
          yield* IssueTrackerBindings.applySyncedIssueTrackerBindingForRepoScopeKey({
            repoScopeKey: "github.com/aislopware/onicode",
            binding: {
              tracker: linear,
              accountId: workAccount,
              scope: "ENG",
              additionalScopes: [],
            },
            updatedAt: "2026-12-09T01:03:00.000Z",
          });
        assert.deepStrictEqual(clearedScopes, { appliedProjectIds: [p1, p2] });
        const stored = yield* issueBindings.list();
        assert.deepStrictEqual(stored.get(p1), {
          tracker: linear,
          accountId: workAccount,
          scope: "ENG",
        });
        assert.deepStrictEqual(stored.get(p2), {
          tracker: linear,
          accountId: workAccount,
          scope: "ENG",
        });
        assert.isUndefined(stored.get(pUnlinked));

        // Null unbinds all bound checkouts for that repoScopeKey.
        const unbound = yield* IssueTrackerBindings.applySyncedIssueTrackerBindingForRepoScopeKey({
          repoScopeKey: "github.com/aislopware/onicode",
          binding: null,
          updatedAt: "2026-12-09T01:04:00.000Z",
        });
        assert.deepStrictEqual(unbound, { appliedProjectIds: [p1, p2] });
        assert.strictEqual((yield* issueBindings.list()).size, 0);
      }).pipe(Effect.provide(makeLayer())),
  );
});
