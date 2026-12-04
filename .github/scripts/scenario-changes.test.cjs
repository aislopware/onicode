const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

const { decide } = require("./scenario-changes.cjs");

describe("scenario-changes", () => {
  it("runs only desktop when a PR changes desktop-only scenario or desktop harness files", () => {
    assert.deepStrictEqual(decide(["scripts/scenarios/replay-turn-streams.e2e.ts"], false), {
      desktop: true,
      ios: false,
    });
    assert.deepStrictEqual(
      decide(
        [
          "scripts/scenarios/desktop-main.ts",
          "scripts/scenarios/shard-weights.json",
          "apps/desktop/scripts/dev-electron.mjs",
        ],
        false,
      ),
      { desktop: true, ios: false },
    );
  });

  it("runs only iOS when a PR changes iOS-only scenarios (even without mobile in the filename) or iOS harness files", () => {
    assert.deepStrictEqual(
      decide(["scripts/scenarios/git-menu-branch-keeps-whole-characters.e2e.ts"], false),
      { desktop: false, ios: true },
    );
    assert.deepStrictEqual(
      decide(
        [
          "scripts/scenarios/oni-mobile.ts",
          "scripts/mobile-native-client.ts",
          ".github/scripts/create-ios-scenario-simulator.sh",
        ],
        false,
      ),
      { desktop: false, ios: true },
    );
  });

  it("fails open to both suites on shared harness, workflow, deleted, or unknown files", () => {
    for (const files of [
      null,
      [],
      ["scripts/scenarios/onicode.ts"],
      ["scripts/scenarios/start-app.ts"],
      ["scripts/e2e.config.ts"],
      ["scripts/lib/scenario-shards.ts"],
      ["scripts/dev-runner.ts"],
      [".github/workflows/scenarios.yml"],
      ["scripts/scenarios/deleted-scenario.e2e.ts"],
      ["apps/server/src/environment/ServerEnvironmentLabel.ts"],
    ]) {
      assert.deepStrictEqual(decide(files, false), { desktop: true, ios: true });
    }
    assert.deepStrictEqual(decide(["scripts/scenarios/replay-turn-streams.e2e.ts"], true), {
      desktop: true,
      ios: true,
    });
  });

  it("runs both suites when desktop and iOS files both change", () => {
    assert.deepStrictEqual(
      decide(
        [
          "scripts/scenarios/replay-turn-streams.e2e.ts",
          "scripts/scenarios/mobile-opens-a-seeded-thread.e2e.ts",
        ],
        false,
      ),
      { desktop: true, ios: true },
    );
  });
});
