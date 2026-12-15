import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as SkillDelivery from "./SkillDelivery.ts";

const withDelivery = <A, E, R>(
  use: (delivery: SkillDelivery.SkillDelivery["Service"], home: string) => Effect.Effect<A, E, R>,
  before?: (home: string) => Effect.Effect<void, PlatformError, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-skill-delivery-" });
    if (before !== undefined) yield* Effect.orDie(before(home));
    return yield* Effect.gen(function* () {
      return yield* use(yield* SkillDelivery.SkillDelivery, home);
    }).pipe(
      Effect.provide(
        SkillDelivery.layer.pipe(Layer.provide(Layer.fresh(ServerConfig.layerTest(home, home)))),
      ),
    );
  });

const skillIn = Effect.fn(function* (home: string, slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(home, "skills", slug);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, "SKILL.md"), `---\nname: ${slug}\n---\n`);
  return { slug, name: slug, directory, contentHash: `${slug}-1` };
});

it.layer(NodeServices.layer)("SkillDelivery", (it) => {
  it.effect(
    "gives Claude one shared view, without names it lists itself, view and store read-only",
    () =>
      withDelivery((delivery) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = path.dirname(delivery.storeRoot);
          const deploy = yield* skillIn(home, "deploy");
          const review = yield* skillIn(home, "review");
          const catalog: Array<unknown> = [];
          const view = yield* delivery
            .claude({ skills: [review, deploy], nativeNames: ["Review"] })
            .pipe(
              Effect.provideService(FeatureMetrics.FeatureMetricSink, {
                count: () => {},
                distribution: (name, value, { attributes }) =>
                  catalog.push([name, value, attributes]),
              }),
            );
          // Only the skill Claude does not list itself counts: "deploy" plus its separators.
          assert.deepStrictEqual(catalog, [
            ["context.bytes", 10, { provider: "claudeAgent", part: "skills_catalog" }],
          ]);
          assert.isDefined(view);
          assert.deepStrictEqual(view!.names, ["deploy"]);
          assert.deepStrictEqual(
            yield* fs.readDirectory(path.join(view!.directory, ".claude", "skills")),
            ["deploy"],
          );
          assert.include(
            yield* fs.readFileString(
              path.join(view!.directory, ".claude", "skills", "deploy", "SKILL.md"),
            ),
            "name: deploy",
          );
          assert.deepStrictEqual(view!.readOnly, [view!.directory, delivery.storeRoot]);
          const same = yield* delivery.claude({
            skills: [deploy, review],
            nativeNames: ["review"],
          });
          assert.strictEqual(same?.directory, view!.directory);
          const updated = yield* delivery.claude({
            skills: [{ ...deploy, contentHash: "deploy-2" }],
            nativeNames: [],
          });
          assert.notStrictEqual(updated?.directory, view!.directory);
          assert.isUndefined(yield* delivery.claude({ skills: [review], nativeNames: ["review"] }));
        }),
      ),
  );

  it.effect(
    "gives Antigravity the thread's skills in a view decoupled from disabled exclusions",
    () =>
      withDelivery((delivery) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = path.dirname(delivery.storeRoot);
          const deploy = yield* skillIn(home, "deploy");
          const review = yield* skillIn(home, "review");
          const view = yield* delivery.antigravity({
            skills: [deploy, review],
            disabled: ["review", "grill-me"],
          });
          assert.isDefined(view);
          assert.isDefined(view!.excludeDirectory);
          assert.deepStrictEqual(view!.addDirs, [view!.directory, view!.excludeDirectory!]);
          assert.deepStrictEqual(
            yield* fs.readDirectory(path.join(view!.directory, ".agents", "skills")),
            ["deploy"],
          );
          assert.isFalse(yield* fs.exists(path.join(view!.directory, ".agents", "skills.json")));
          assert.deepStrictEqual(
            JSON.parse(
              yield* fs.readFileString(
                path.join(view!.excludeDirectory!, ".agents", "skills.json"),
              ),
            ),
            {
              exclude: ["grill-me", "review"],
            },
          );
          // Changing a disabled native skill leaves the delivered skills view path byte-identical.
          const toggled = yield* delivery.antigravity({
            skills: [deploy, review],
            disabled: ["review", "grill-me", "other-native"],
          });
          assert.strictEqual(toggled?.directory, view!.directory);
          assert.notStrictEqual(toggled?.excludeDirectory, view!.excludeDirectory);
          // Exclude-only views still return a single --add-dir holding skills.json.
          const excludeOnly = yield* delivery.antigravity({
            skills: [],
            disabled: ["grill-me"],
          });
          assert.isDefined(excludeOnly);
          assert.deepStrictEqual(excludeOnly!.addDirs, [excludeOnly!.directory]);
          assert.deepStrictEqual(excludeOnly!.deliveredSkills, []);
          assert.deepStrictEqual(
            JSON.parse(
              yield* fs.readFileString(path.join(excludeOnly!.directory, ".agents", "skills.json")),
            ),
            { exclude: ["grill-me"] },
          );
          assert.isUndefined(yield* delivery.antigravity({ skills: [], disabled: [] }));
        }),
      ),
  );

  it.effect("gives Codex a root of the listed skills only, not their folders' siblings", () =>
    withDelivery((delivery) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = path.dirname(delivery.storeRoot);
        const deploy = yield* skillIn(home, "deploy");
        // Switched off in its provider's settings: never linked, though it sits beside deploy.
        yield* skillIn(home, "blocked");
        const root = yield* delivery.codex([deploy]);
        assert.deepStrictEqual(yield* fs.readDirectory(root!), ["deploy"]);
        assert.include(
          yield* fs.readFileString(path.join(root!, "deploy", "SKILL.md")),
          "name: deploy",
        );
        assert.isUndefined(yield* delivery.codex([]));
      }),
    ),
  );

  it.effect(
    "reads the user's listing budget from Claude's settings, highest precedence first",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-listing-" });
        const user = path.join(home, "config", "settings.json");
        const project = path.join(home, "repo", ".claude", "settings.json");
        const local = path.join(home, "repo", ".claude", "settings.local.json");
        yield* fs.makeDirectory(path.dirname(user), { recursive: true });
        yield* fs.makeDirectory(path.dirname(project), { recursive: true });
        // Claude tolerates comments and trailing commas in hand-edited settings.
        yield* fs.writeFileString(user, '{\n  // mine\n  "skillListingBudgetFraction": 0.04,\n}\n');
        yield* fs.writeFileString(project, '{ "skillListingBudgetFraction": "high" }');
        const files = [local, project, user];
        assert.strictEqual(yield* SkillDelivery.claudeConfiguredListingFraction(files), 0.04);
        yield* fs.writeFileString(local, '{ "skillListingBudgetFraction": 0.03 }');
        assert.strictEqual(yield* SkillDelivery.claudeConfiguredListingFraction(files), 0.03);
        assert.isUndefined(yield* SkillDelivery.claudeConfiguredListingFraction([project]));
      }),
  );

  it.effect(
    "links one folder per name, drops stale views on startup, and retains warm antigravity-cache",
    () => {
      let staleView = "";
      let warmCache = "";
      let strayTemp = "";
      let expiredCache = "";
      return withDelivery(
        (delivery) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            assert.isFalse(yield* fs.exists(staleView));
            assert.isTrue(yield* fs.exists(warmCache));
            assert.isFalse(yield* fs.exists(strayTemp));
            assert.isFalse(yield* fs.exists(expiredCache));
            const home = path.dirname(delivery.storeRoot);
            const review = yield* skillIn(home, "review");
            // Two plugins' skills of one name: the first wins, the view still builds.
            const view = yield* delivery.claude({
              skills: [review, { ...review, directory: path.join(home, "elsewhere") }],
              nativeNames: [],
            });
            assert.deepStrictEqual(
              yield* fs.readDirectory(path.join(view!.directory, ".claude", "skills")),
              ["review"],
            );
          }),
        (home) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const nowMs = 1_800_000_000_000;
            yield* TestClock.setTime(nowMs);
            const config = yield* ServerConfig.ServerConfig.pipe(
              Effect.provide(ServerConfig.layerTest(home, home)),
            );
            const deliveryRoot = path.join(config.stateDir, "skills-delivery");
            staleView = path.join(deliveryRoot, "claude", "old-view");
            warmCache = path.join(deliveryRoot, "antigravity-cache", "warm-skill-entry");
            strayTemp = path.join(deliveryRoot, "antigravity-cache", ".partial-temp");
            expiredCache = path.join(deliveryRoot, "antigravity-cache", "expired-skill-entry");
            yield* fs.makeDirectory(staleView, { recursive: true });
            yield* fs.makeDirectory(warmCache, { recursive: true });
            yield* fs.makeDirectory(strayTemp, { recursive: true });
            yield* fs.makeDirectory(expiredCache, { recursive: true });
            yield* fs.writeFileString(path.join(warmCache, "SKILL.md"), "cached");
            const nowSec = Math.floor(nowMs / 1000);
            const thirtyDaysAgoSec = nowSec - 30 * 24 * 60 * 60;
            yield* fs.utimes(warmCache, nowSec, nowSec);
            yield* fs.utimes(expiredCache, thirtyDaysAgoSec, thirtyDaysAgoSec);
          }).pipe(Effect.orDie),
      );
    },
  );

  it.effect(
    "delivers Antigravity skills as confined real files, handles DAGs/dangling links/deps, refreshes in-place edits, and isolates cycles",
    () =>
      withDelivery((delivery, home) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const secretPath = path.join(home, "outside-secret.txt");
          yield* fs.writeFileString(secretPath, "TOP-SECRET");

          const storeDir = path.join(home, "store-unslop");
          yield* fs.makeDirectory(path.join(storeDir, "shared"), { recursive: true });
          yield* fs.makeDirectory(path.join(storeDir, "node_modules", "pkg"), { recursive: true });
          yield* fs.writeFileString(
            path.join(storeDir, "SKILL.md"),
            "---\nname: Unslop\n---\nv1\n",
          );
          yield* fs.writeFileString(path.join(storeDir, "shared", "ref.md"), "shared-doc");
          yield* fs.writeFileString(
            path.join(storeDir, "node_modules", "pkg", "index.js"),
            "module.exports = 1;",
          );
          // Internal DAG symlink, broken symlink, and escaping symlink should not drop the skill.
          yield* fs.symlink(path.join(storeDir, "shared"), path.join(storeDir, "alias-a"));
          yield* fs.symlink(path.join(storeDir, "shared"), path.join(storeDir, "alias-b"));
          yield* fs.symlink(path.join(storeDir, "does-not-exist"), path.join(storeDir, "broken"));
          yield* fs.symlink(secretPath, path.join(storeDir, "escape.txt"));
          const storeSkill = {
            slug: "unslop",
            name: "Unslop",
            directory: storeDir,
            contentHash: "stored-hash-1",
          };

          const cyclicDir = path.join(home, "cyclic-skill");
          yield* fs.makeDirectory(cyclicDir, { recursive: true });
          yield* fs.writeFileString(path.join(cyclicDir, "SKILL.md"), "---\nname: cyclic\n---\n");
          yield* fs.symlink(cyclicDir, path.join(cyclicDir, "loop"));
          const cyclicSkill = {
            slug: "cyclic",
            name: "cyclic",
            directory: cyclicDir,
            contentHash: "cyclic-1",
          };

          const first = yield* delivery.antigravity({
            skills: [storeSkill, cyclicSkill],
            disabled: [],
          });
          assert.isDefined(first);
          assert.deepStrictEqual(first!.deliveredSkills, [{ slug: "unslop", name: "Unslop" }]);
          const deliveredRoot = path.join(first!.directory, ".agents", "skills", "unslop");
          const deliveredSkillMd = path.join(deliveredRoot, "SKILL.md");
          const stat = yield* fs.stat(deliveredSkillMd);
          assert.strictEqual(stat.type, "File");
          assert.include(yield* fs.readFileString(deliveredSkillMd), "v1");
          // Both DAG aliases materialized; dependency dir and escaping symlink omitted.
          assert.isTrue(yield* fs.exists(path.join(deliveredRoot, "alias-a", "ref.md")));
          assert.isTrue(yield* fs.exists(path.join(deliveredRoot, "alias-b", "ref.md")));
          assert.isFalse(yield* fs.exists(path.join(deliveredRoot, "node_modules")));
          assert.isFalse(yield* fs.exists(path.join(deliveredRoot, "escape.txt")));

          // In-place edit (even on a store skill with fixed contentHash) refreshes the Antigravity view.
          yield* fs.writeFileString(
            path.join(storeDir, "SKILL.md"),
            "---\nname: Unslop\n---\nv2 updated content\n",
          );
          const second = yield* delivery.antigravity({
            skills: [storeSkill],
            disabled: [],
          });
          assert.isDefined(second);
          assert.notStrictEqual(second!.directory, first!.directory);
          const secondSkillMd = path.join(
            second!.directory,
            ".agents",
            "skills",
            "unslop",
            "SKILL.md",
          );
          assert.include(yield* fs.readFileString(secondSkillMd), "v2 updated content");

          // Editing a nested helper file inside a settled skill tree also refreshes the view immediately.
          const helperDir = path.join(storeDir, "scripts");
          const helperFile = path.join(helperDir, "helper.py");
          yield* fs.makeDirectory(helperDir, { recursive: true });
          yield* fs.writeFileString(helperFile, "print('v1')\n");
          const pastSeconds = Math.floor(((yield* Clock.currentTimeMillis) - 10_000) / 1000);
          for (const target of [storeDir, path.join(storeDir, "SKILL.md"), helperDir, helperFile]) {
            yield* fs.utimes(target, pastSeconds, pastSeconds);
          }
          const settledView = yield* delivery.antigravity({
            skills: [storeSkill],
            disabled: [],
          });
          assert.isDefined(settledView);
          yield* fs.writeFileString(helperFile, "print('v2-nested-edit')\n");
          const refreshedView = yield* delivery.antigravity({
            skills: [storeSkill],
            disabled: [],
          });
          assert.isDefined(refreshedView);
          assert.notStrictEqual(refreshedView!.directory, settledView!.directory);
          assert.include(
            yield* fs.readFileString(
              path.join(
                refreshedView!.directory,
                ".agents",
                "skills",
                "unslop",
                "scripts",
                "helper.py",
              ),
            ),
            "v2-nested-edit",
          );
        }),
      ),
  );
});

describe("claudeSkillListingFraction", () => {
  it("keeps Claude's default until the listing outgrows it, then raises it with headroom", () => {
    const skills = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(400),
      }));
    expect(SkillDelivery.claudeSkillListingFraction(skills(10))).toBeUndefined();
    expect(SkillDelivery.claudeSkillListingFraction(skills(30))).toBe(0.017);
    expect(SkillDelivery.claudeSkillListingFraction(skills(500))).toBe(0.02);
    // The user's own higher budget stays; a lower one is raised.
    expect(SkillDelivery.claudeSkillListingFraction(skills(30), 0.05)).toBeUndefined();
    expect(SkillDelivery.claudeSkillListingFraction(skills(30), 0.017)).toBeUndefined();
    expect(SkillDelivery.claudeSkillListingFraction(skills(30), 0.012)).toBe(0.017);
  });
});
