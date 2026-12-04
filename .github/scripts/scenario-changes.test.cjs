const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

const { decide, resolveWorkflowPlan } = require("./scenario-changes.cjs");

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
          "scripts/scenarios/tier1-pr.json",
          "scripts/lib/scenario-selection.ts",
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

  it("keeps pull_request and push 100% Linux (ios=false, suite=pr) while failing open for desktop", () => {
    for (const eventName of ["pull_request", "push"]) {
      assert.deepStrictEqual(
        resolveWorkflowPlan({
          eventName,
          files: ["scripts/scenarios/replay-turn-streams.e2e.ts"],
        }),
        { desktop: true, ios: false, suite: "pr" },
      );
      assert.deepStrictEqual(
        resolveWorkflowPlan({
          eventName,
          files: [".github/workflows/scenarios.yml"],
        }),
        { desktop: true, ios: false, suite: "pr" },
      );
      assert.deepStrictEqual(
        resolveWorkflowPlan({
          eventName,
          files: ["scripts/scenarios/mobile-opens-a-seeded-thread.e2e.ts"],
        }),
        { desktop: false, ios: false, suite: "pr" },
      );
      assert.deepStrictEqual(
        resolveWorkflowPlan({
          eventName,
          files: null,
        }),
        { desktop: true, ios: false, suite: "pr" },
      );
    }
  });

  it("runs full desktop + iOS on schedule and honors workflow_dispatch target/suite inputs", () => {
    assert.deepStrictEqual(resolveWorkflowPlan({ eventName: "schedule" }), {
      desktop: true,
      ios: true,
      suite: "full",
    });
    assert.deepStrictEqual(
      resolveWorkflowPlan({
        eventName: "workflow_dispatch",
        inputSuite: "full",
        inputTarget: "all",
      }),
      { desktop: true, ios: true, suite: "full" },
    );
    assert.deepStrictEqual(
      resolveWorkflowPlan({
        eventName: "workflow_dispatch",
        inputSuite: "pr",
        inputTarget: "desktop",
      }),
      { desktop: true, ios: false, suite: "pr" },
    );
    assert.deepStrictEqual(
      resolveWorkflowPlan({
        eventName: "workflow_dispatch",
        inputSuite: "full",
        inputTarget: "ios",
      }),
      { desktop: false, ios: true, suite: "full" },
    );
  });
});
