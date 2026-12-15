import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import type { PlatformError } from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as SkillFetcher from "./SkillFetcher.ts";
import * as SkillStore from "./SkillStore.ts";
import { sha256HexBytes } from "./skillTree.ts";

const writeSkill = Effect.fn(function* (directory: string, name: string, body = "Do the thing.") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} helps.\n---\n\n${body}\n`,
  );
});

/** A fresh store over its own state folder; `before` runs on that folder first. */
const withStore = <A, E, R>(
  use: (store: SkillStore.SkillStore["Service"], root: string) => Effect.Effect<A, E, R>,
  before?: (root: string) => Effect.Effect<void, PlatformError, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-store-" });
    const config = Layer.fresh(ServerConfig.layerTest(base, base));
    const root = yield* Effect.gen(function* () {
      const resolved = yield* ServerConfig.ServerConfig;
      return SkillStore.skillStorePaths(path, resolved.stateDir).root;
    }).pipe(Effect.provide(config));
    if (before !== undefined) yield* Effect.orDie(before(root));
    return yield* Effect.gen(function* () {
      return yield* use(yield* SkillStore.SkillStore, root);
    }).pipe(
      Effect.provide(
        SkillStore.layer.pipe(Layer.provide(SkillFetcher.layer), Layer.provide(config)),
      ),
    );
  });

it.layer(NodeServices.layer)("SkillStore", (it) => {
  it.effect("installs a previewed folder and refuses a taken name unless renamed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-source-" });
      yield* writeSkill(path.join(source, "review"), "review");
      const actions: Array<object> = [];
      yield* withStore((store, root) =>
        Effect.gen(function* () {
          const preview = yield* store.preview({ source: path.join(source, "review") });
          assert.deepStrictEqual(
            preview.skills.map((skill) => [skill.name, skill.slug, skill.slugTaken]),
            [["review", "review", false]],
          );
          assert.strictEqual(preview.source._tag, "local");
          assert.deepStrictEqual((yield* store.install({ token: preview.token })).installed, [
            "review",
          ]);
          const [installed] = yield* store.list;
          assert.strictEqual(installed?.directory, path.join(root, "review"));
          assert.strictEqual(installed?.description, "review helps.");
          assert.include((yield* store.read("review")).text, "Do the thing.");

          const again = yield* store.preview({ source: path.join(source, "review") });
          assert.isTrue(again.skills[0]?.slugTaken);
          const taken = yield* store.install({ token: again.token }).pipe(Effect.flip);
          assert.strictEqual(taken.reason, "slug-taken");
          const renamed = yield* store.install({
            token: again.token,
            rename: { review: "review-two" },
          });
          assert.deepStrictEqual(renamed.installed, ["review-two"]);
          // Every provider lists the folder name, so SKILL.md says it too.
          assert.include((yield* store.read("review-two")).text, "name: review-two");
          const spent = yield* store.install({ token: again.token }).pipe(Effect.flip);
          assert.strictEqual(spent.reason, "stale-token");
        }),
      ).pipe(
        Effect.provideService(FeatureMetrics.FeatureMetricSink, {
          count: (name, _value, { attributes }) => {
            if (name === "skills.action") actions.push(attributes);
          },
          distribution: () => {},
        }),
      );
      const ok = { action: "install", outcome: "ok", sourceKind: "user" };
      const failed = (reason: string) => ({
        action: "install",
        outcome: "failed",
        sourceKind: "user",
        errorTag: "SkillsError",
        reason,
      });
      assert.deepStrictEqual(actions, [ok, failed("slug-taken"), ok, failed("stale-token")]);
    }),
  );

  it.effect("shows an update's diff and applies it only over the content it was checked on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-source-" });
      const folder = path.join(source, "deploy");
      yield* writeSkill(folder, "deploy", "Version one.");
      yield* withStore((store, root) =>
        Effect.gen(function* () {
          const preview = yield* store.preview({ source: folder });
          yield* store.install({ token: preview.token });
          assert.isTrue((yield* store.checkUpdate("deploy")).upToDate);

          yield* writeSkill(folder, "deploy", "Version two.");
          const check = yield* store.checkUpdate("deploy");
          assert.isFalse(check.upToDate);
          assert.deepStrictEqual(
            check.files.map((file) => [file.path, file.status]),
            [["SKILL.md", "changed"]],
          );
          assert.include(check.files[0]?.diff ?? "", "+Version two.");

          // The stored copy changed after the check: the approved diff no longer describes it.
          yield* fs.writeFileString(path.join(root, "deploy", "notes.md"), "local edit");
          const stale = yield* store.applyUpdate("deploy", check.token!).pipe(Effect.flip);
          assert.strictEqual(stale.reason, "stale-token");
          yield* fs.remove(path.join(root, "deploy", "notes.md"));

          // A manifest that can't be saved leaves the old copy in place.
          const manifestPath = path.join(root, ".onicode-skills.json");
          yield* fs.remove(manifestPath);
          yield* fs.makeDirectory(path.join(manifestPath, "blocked"), { recursive: true });
          const unsaved = yield* store.applyUpdate("deploy", check.token!).pipe(Effect.flip);
          assert.strictEqual(unsaved.reason, "io");
          assert.include((yield* store.read("deploy")).text, "Version one.");
          yield* fs.remove(manifestPath, { recursive: true });

          yield* store.applyUpdate("deploy", check.token!);
          assert.include((yield* store.read("deploy")).text, "Version two.");
          assert.isTrue((yield* store.checkUpdate("deploy")).upToDate);

          // A held update expires like a preview, and the stored description follows the source.
          yield* fs.writeFileString(
            path.join(folder, "SKILL.md"),
            "---\nname: deploy\ndescription: Deploys version three.\n---\n\nVersion three.\n",
          );
          const late = yield* store.checkUpdate("deploy");
          yield* TestClock.adjust("16 minutes");
          const expired = yield* store.applyUpdate("deploy", late.token!).pipe(Effect.flip);
          assert.strictEqual(expired.reason, "stale-token");
          yield* store.applyUpdate("deploy", (yield* store.checkUpdate("deploy")).token!);
          assert.strictEqual((yield* store.list)[0]?.description, "Deploys version three.");
        }),
      );
    }),
  );

  it.effect("takes back what landed when an install fails part way, and can install again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-source-" });
      yield* writeSkill(path.join(source, "skills", "alpha"), "alpha");
      yield* writeSkill(path.join(source, "skills", "beta"), "beta");
      yield* withStore((store, root) =>
        Effect.gen(function* () {
          const preview = yield* store.preview({ source });
          // A file where beta's folder goes makes the second skill fail to land.
          yield* fs.writeFileString(path.join(root, "beta"), "in the way");
          const failed = yield* store.install({ token: preview.token }).pipe(Effect.flip);
          assert.strictEqual(failed.reason, "io");
          assert.isFalse(yield* fs.exists(path.join(root, "alpha")));
          assert.deepStrictEqual(yield* store.list, []);

          yield* fs.remove(path.join(root, "beta"));
          // Two installs of one preview at once: one lands it, the other finds it spent.
          const outcomes = (yield* Effect.forEach(
            [0, 1],
            () => Effect.result(store.install({ token: preview.token })),
            { concurrency: "unbounded" },
          )).map((result) =>
            Result.isSuccess(result) ? result.success.installed.toSorted() : result.failure.reason,
          );
          assert.sameDeepMembers(outcomes, [["alpha", "beta"], "stale-token"]);
        }),
      );
    }),
  );

  it.effect("imports a copy of a provider's skill and never touches the original", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-home-" });
      const original = path.join(home, ".claude", "skills", "Notes");
      yield* writeSkill(original, "Notes");
      yield* withStore((store, root) =>
        Effect.gen(function* () {
          const imported = yield* store.importNative({
            skillFile: path.join(original, "SKILL.md"),
            driver: ProviderDriverKind.make("claudeAgent"),
          });
          assert.deepStrictEqual(imported.installed, ["notes"]);
          const [skill] = yield* store.list;
          assert.strictEqual(skill?.source._tag, "imported");
          assert.include((yield* store.read("notes")).text, "name: notes");

          yield* store.remove("notes");
          assert.isFalse(yield* fs.exists(path.join(root, "notes")));
          assert.include(yield* fs.readFileString(path.join(original, "SKILL.md")), "name: Notes");
          const again = yield* store
            .importNative({
              skillFile: path.join(root, "x", "SKILL.md"),
              driver: ProviderDriverKind.make("codex"),
            })
            .pipe(Effect.flip);
          assert.strictEqual(again.reason, "invalid-source");
        }),
      );
    }),
  );

  it.effect("lists plugin and linked skills without owning their files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-home-" });
      const pluginSkill = path.join(home, "plugin", "skills", "lint");
      const nativeSkill = path.join(home, ".agents", "skills", "triage");
      const otherSkill = path.join(home, "other", "skills", "lint");
      yield* writeSkill(pluginSkill, "lint");
      yield* writeSkill(otherSkill, "lint");
      yield* writeSkill(nativeSkill, "triage");
      // A provider's own skill may link a shared file; viewing it follows the link.
      yield* fs.writeFileString(path.join(home, "shared.md"), "Shared steps.");
      yield* fs.symlink(path.join(home, "shared.md"), path.join(nativeSkill, "shared.md"));
      yield* withStore((store) =>
        Effect.gen(function* () {
          yield* store.registerPluginSkills({ id: "acme", name: "Acme" }, [
            { name: "lint", directory: pluginSkill },
          ]);
          const registeredAt = yield* store.revision;
          // Registering the same set again (every plugin commit does) is no change.
          yield* store.registerPluginSkills({ id: "acme", name: "Acme" }, [
            { name: "lint", directory: pluginSkill },
          ]);
          assert.strictEqual(yield* store.revision, registeredAt);
          // A second plugin's skill of the same name stays out, so no two share a slug.
          yield* store.registerPluginSkills({ id: "other", name: "Other" }, [
            { name: "lint", directory: otherSkill },
          ]);
          yield* store.linkNative([
            {
              name: "triage",
              directory: nativeSkill,
              path: path.join(nativeSkill, "SKILL.md"),
              driver: ProviderDriverKind.make("codex"),
              nativeTo: [ProviderDriverKind.make("codex")],
            },
          ]);
          const revision = yield* store.revision;
          // Linking the same set again is no change.
          yield* store.linkNative([
            {
              name: "triage",
              directory: nativeSkill,
              path: path.join(nativeSkill, "SKILL.md"),
              driver: ProviderDriverKind.make("codex"),
              nativeTo: [ProviderDriverKind.make("codex")],
            },
          ]);
          assert.strictEqual(yield* store.revision, revision);
          const shared = yield* store.read("triage", "shared.md");
          assert.strictEqual(shared.text, "Shared steps.");
          assert.deepStrictEqual(shared.files, ["SKILL.md", "shared.md"]);
          const listed = yield* store.list;
          assert.deepStrictEqual(
            listed.map((skill) => [skill.slug, skill.source._tag, skill.directory]),
            [
              ["lint", "plugin", pluginSkill],
              ["triage", "native", nativeSkill],
            ],
          );
          // Claude, Antigravity and Codex load plugin skills from their copy of the plugin.
          assert.deepStrictEqual(listed[0]?.nativeTo, SkillStore.PLUGIN_SKILL_NATIVE_DRIVERS);
          assert.strictEqual((yield* store.remove("lint").pipe(Effect.flip)).reason, "read-only");
          assert.strictEqual((yield* store.remove("triage").pipe(Effect.flip)).reason, "read-only");
          assert.isTrue(yield* fs.exists(nativeSkill));

          yield* store.unregisterPluginSkills("acme");
          assert.deepStrictEqual(
            (yield* store.list).map((skill) => [skill.slug, skill.directory]),
            [
              ["lint", otherSkill],
              ["triage", nativeSkill],
            ],
          );

          // A linked skill whose name slugs like a plugin's gets a slug of its own.
          const banged = path.join(home, ".claude", "skills", "lint-bang");
          yield* writeSkill(banged, "Lint!", "Native lint steps.");
          yield* store.linkNative([
            {
              name: "Lint!",
              directory: banged,
              path: path.join(banged, "SKILL.md"),
              driver: ProviderDriverKind.make("claudeAgent"),
              nativeTo: [ProviderDriverKind.make("claudeAgent")],
            },
          ]);
          assert.deepStrictEqual(
            (yield* store.list).map((skill) => [skill.slug, skill.directory]),
            [
              ["lint", otherSkill],
              ["lint-2", banged],
            ],
          );
          assert.include((yield* store.read("lint-2")).text, "Native lint steps.");
        }),
      );
    }),
  );

  it.effect("rebuilds a lost manifest from the folders and adopts a hand-copied skill", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* withStore(
        (store) =>
          Effect.gen(function* () {
            const listed = yield* store.list;
            assert.deepStrictEqual(
              listed.map((skill) => [skill.slug, skill.source._tag, skill.description]),
              [
                ["handmade", "local", "handmade helps."],
                ["lower", "local", "Named in lowercase."],
              ],
            );
            assert.include((yield* store.read("lower")).text, "Lowercase body.");
          }),
        (root) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* writeSkill(path.join(root, "handmade"), "handmade");
            yield* fs.makeDirectory(path.join(root, "lower"));
            yield* fs.writeFileString(
              path.join(root, "lower", "skill.md"),
              "---\nname: lower\ndescription: Named in lowercase.\n---\n\nLowercase body.\n",
            );
            yield* fs.makeDirectory(path.join(root, "Not A Slug"), { recursive: true });
            yield* fs.writeFileString(path.join(root, ".onicode-skills.json"), "{ not json");
          }),
      );
    }),
  );

  it.effect(
    "stages synced skills outside skills/, enforces syncOwned on tombstone delete, and exports canonical manifests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* withStore((store, root) =>
          Effect.gen(function* () {
            // Local skill should never be deleted by a synced tombstone of the same slug.
            yield* writeSkill(path.join(root, "local-one"), "local-one", "Local body.");
            yield* store.reloadFromDisk();
            const refused = yield* store.removeSyncedSkill("local-one");
            assert.deepStrictEqual(refused, { removed: false, reason: "not_sync_owned" });
            assert.isTrue(yield* fs.exists(path.join(root, "local-one", "SKILL.md")));

            const skillBytes = new TextEncoder().encode(
              "---\nname: unslop\ndescription: Synced skill.\n---\n\nSynced instructions.\n",
            );
            const helperBytes = new TextEncoder().encode("#!/bin/sh\necho ok\n");
            const blobs = new Map<string, Uint8Array>([
              [sha256HexBytes(skillBytes), skillBytes],
              [sha256HexBytes(helperBytes), helperBytes],
            ]);

            // Unsafe path rejected before touching `<userdata>/skills/`.
            const unsafe = yield* store
              .applySyncedSkill({
                slug: "bad-skill",
                manifest: [
                  { path: "SKILL.md", exec: false, sha256: sha256HexBytes(skillBytes) },
                  { path: "../escape.sh", exec: true, sha256: sha256HexBytes(helperBytes) },
                ],
                readBlob: (hash) => Effect.succeed(blobs.get(hash)!),
              })
              .pipe(Effect.flip);
            assert.strictEqual(unsafe.reason, "invalid-source");
            assert.isFalse(yield* fs.exists(path.join(root, "bad-skill")));

            // Approved synced skill stages outside `skills/` and swaps atomically into `skills/unslop`.
            const installed = yield* store.applySyncedSkill({
              slug: "unslop",
              manifest: [
                { path: "SKILL.md", exec: false, sha256: sha256HexBytes(skillBytes) },
                { path: "scripts/run.sh", exec: true, sha256: sha256HexBytes(helperBytes) },
              ],
              readBlob: (hash) => Effect.succeed(blobs.get(hash)!),
              syncOwned: true,
            });
            assert.strictEqual(installed.slug, "unslop");
            assert.isTrue(installed.syncOwned);
            assert.include((yield* store.read("unslop")).text, "Synced instructions.");

            const exported = yield* store.exportSyncableSkills();
            const exportedUnslop = exported.find((entry) => entry.slug === "unslop");
            assert.isDefined(exportedUnslop);
            assert.isTrue(exportedUnslop?.syncOwned);
            assert.strictEqual(exportedUnslop?.manifest.length, 2);

            const removed = yield* store.removeSyncedSkill("unslop");
            assert.deepStrictEqual(removed, { removed: true });
            assert.isFalse(yield* fs.exists(path.join(root, "unslop")));
          }),
        );
      }),
  );

  it.effect(
    "registers a root-level plugin skill via SKILL.md + pluginContentHash without walking large plugin trees",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pluginRoot = yield* fs.makeTempDirectoryScoped({ prefix: "oni-root-plugin-skill-" });
        yield* writeSkill(pluginRoot, "big-plugin", "Root plugin skill.");
        // Exceed MAX_SKILL_FILES (200) in the plugin root to verify readTree is bypassed.
        const assetsDir = path.join(pluginRoot, "assets");
        yield* fs.makeDirectory(assetsDir, { recursive: true });
        for (let i = 0; i < 210; i += 1) {
          yield* fs.writeFileString(path.join(assetsDir, `f-${i}.txt`), "x");
        }
        yield* withStore((store) =>
          Effect.gen(function* () {
            yield* store.registerPluginSkills({ id: "big-plugin", name: "Big Plugin" }, [
              {
                name: "big-plugin",
                directory: pluginRoot,
                isRootSkill: true,
                pluginContentHash: "hash-v1",
              },
            ]);
            const listed = yield* store.list;
            const entry = listed.find((s) => s.slug === "big-plugin");
            assert.isDefined(entry);
            assert.strictEqual(entry?.description, "big-plugin helps.");
            const hashV1 = entry?.contentHash;

            // Changing pluginContentHash bumps the registered skill's contentHash.
            yield* store.registerPluginSkills({ id: "big-plugin", name: "Big Plugin" }, [
              {
                name: "big-plugin",
                directory: pluginRoot,
                isRootSkill: true,
                pluginContentHash: "hash-v2",
              },
            ]);
            const updated = (yield* store.list).find((s) => s.slug === "big-plugin");
            assert.notStrictEqual(updated?.contentHash, hashV1);
          }),
        );
      }),
  );
});
