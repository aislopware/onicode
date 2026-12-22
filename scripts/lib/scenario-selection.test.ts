// oxlint-disable effecttsgo/node-builtin-import -- reads scenario manifest files synchronously
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseDesktopShardCount,
  FEATURE_AREA_RULES,
  flattenTier1Scenarios,
  isIosOnlyScenarioSource,
  selectDesktopScenarios,
  type Tier1ScenarioManifest,
} from "./scenario-selection.ts";

const scenariosDir = NodePath.resolve(import.meta.dirname, "../scenarios");

function loadDiskDesktopScenarios(): Array<string> {
  return NodeFS.readdirSync(scenariosDir)
    .filter((name) => name.endsWith(".e2e.ts"))
    .filter((name) => {
      const source = NodeFS.readFileSync(NodePath.join(scenariosDir, name), "utf8");
      return !isIosOnlyScenarioSource(source);
    })
    .map((name) => `scenarios/${name}`)
    .sort();
}

describe("tier1-pr.json manifest", () => {
  const manifest: Tier1ScenarioManifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(scenariosDir, "tier1-pr.json"), "utf8"),
  );
  const desktopFiles = loadDiskDesktopScenarios();
  const desktopSet = new Set(desktopFiles);

  it("contains only existing desktop scenarios with no duplicates across categories", () => {
    const rawEntries = Object.values(manifest.categories).flat();
    expect(rawEntries.length).toBeGreaterThanOrEqual(30);
    expect(rawEntries.length).toBeLessThanOrEqual(45);
    expect(new Set(rawEntries).size).toBe(rawEntries.length);

    for (const entry of rawEntries) {
      expect(desktopSet.has(entry), `${entry} must exist as a desktop scenario`).toBe(true);
    }
  });

  it("keeps every feature-area rule matched against at least one real desktop scenario", () => {
    for (const rule of FEATURE_AREA_RULES) {
      const matches = desktopFiles.filter((file) => rule.scenarioPattern.test(file));
      expect(matches.length, `rule ${rule.id} has no matching scenarios`).toBeGreaterThan(0);
    }
  });
});

describe("selectDesktopScenarios", () => {
  const allDesktopFiles = [
    "scenarios/acp-mode-change-keeps-literal-choice.e2e.ts",
    "scenarios/acp-short-answer-stays-visible.e2e.ts",
    "scenarios/appearance-reaches-the-native-shell.e2e.ts",
    "scenarios/replay-turn-streams.e2e.ts",
    "scenarios/rtf-preview-decodes-gb18030.e2e.ts",
    "scenarios/terminal-drags-tmux-pane-divider.e2e.ts",
    "scenarios/terminal-runs-in-the-project-checkout.e2e.ts",
    "scenarios/xlsx-rapid-arrow-keys-advance-both-sheets.e2e.ts",
  ];
  const tier1Files = [
    "scenarios/appearance-reaches-the-native-shell.e2e.ts",
    "scenarios/replay-turn-streams.e2e.ts",
    "scenarios/terminal-runs-in-the-project-checkout.e2e.ts",
  ];

  it("returns every desktop scenario in full suite mode", () => {
    const result = selectDesktopScenarios({
      allDesktopFiles,
      tier1Files,
      changedPaths: ["apps/web/src/components/files/office/OfficeViewer.tsx"],
      suite: "full",
    });
    expect(result.selected).toEqual(allDesktopFiles);
  });

  it("unions Tier 1, PR-changed desktop scenarios, and feature-area matches in pr mode", () => {
    const result = selectDesktopScenarios({
      allDesktopFiles,
      tier1Files,
      changedPaths: [
        "apps/web/src/components/files/office/OfficeViewer.tsx",
        "scripts/scenarios/acp-short-answer-stays-visible.e2e.ts",
        "scripts/scenarios/mobile-opens-a-seeded-thread.e2e.ts",
      ],
      suite: "pr",
    });

    expect(result.tier1Included).toEqual(tier1Files);
    expect(result.changedIncluded).toEqual(["scenarios/acp-short-answer-stays-visible.e2e.ts"]);
    expect(result.matchedAreas).toEqual(["office-previews"]);
    expect(result.areaMatched).toEqual([
      "scenarios/rtf-preview-decodes-gb18030.e2e.ts",
      "scenarios/xlsx-rapid-arrow-keys-advance-both-sheets.e2e.ts",
    ]);
    expect(result.cappedAreaCount).toBe(0);
    expect(result.selected).toEqual([
      "scenarios/acp-short-answer-stays-visible.e2e.ts",
      "scenarios/appearance-reaches-the-native-shell.e2e.ts",
      "scenarios/replay-turn-streams.e2e.ts",
      "scenarios/rtf-preview-decodes-gb18030.e2e.ts",
      "scenarios/terminal-runs-in-the-project-checkout.e2e.ts",
      "scenarios/xlsx-rapid-arrow-keys-advance-both-sheets.e2e.ts",
    ]);
  });

  it("caps extra area-matched scenarios without dropping Tier 1 or PR-changed scenarios", () => {
    const result = selectDesktopScenarios({
      allDesktopFiles,
      tier1Files,
      changedPaths: [
        "apps/web/src/components/files/office/OfficeViewer.tsx",
        "apps/server/src/terminal/PtyManager.ts",
        "packages/provider-acp/src/AcpAdapter.ts",
        "scripts/scenarios/acp-short-answer-stays-visible.e2e.ts",
      ],
      suite: "pr",
      maxAreaMatched: 2,
    });

    expect(result.areaMatched).toHaveLength(2);
    expect(result.cappedAreaCount).toBe(2);
    for (const required of [...tier1Files, "scenarios/acp-short-answer-stays-visible.e2e.ts"]) {
      expect(result.selected).toContain(required);
    }
  });
});

describe("chooseDesktopShardCount and helpers", () => {
  it("uses 3 shards for normal PR runs and 6 shards for full or >90-scenario runs", () => {
    expect(chooseDesktopShardCount(0, "pr")).toBe(1);
    expect(chooseDesktopShardCount(2, "pr")).toBe(2);
    expect(chooseDesktopShardCount(40, "pr")).toBe(3);
    expect(chooseDesktopShardCount(90, "pr")).toBe(3);
    expect(chooseDesktopShardCount(91, "pr")).toBe(6);
    expect(chooseDesktopShardCount(371, "full")).toBe(6);
    expect(chooseDesktopShardCount(4, "full")).toBe(4);
  });

  it("identifies iOS-only scenarios while keeping desktop scenarios included", () => {
    expect(isIosOnlyScenarioSource(`import { IOS, test } from "./oni-mobile.ts";`)).toBe(true);
    expect(isIosOnlyScenarioSource(`import { WEB, test } from "./onicode.ts";`)).toBe(false);
    expect(isIosOnlyScenarioSource(`import { WEB, test } from "./desktop.ts";`)).toBe(false);
  });

  it("flattens and deduplicates Tier-1 categories in sorted order", () => {
    expect(
      flattenTier1Scenarios({
        categories: {
          b: ["scenarios/z.e2e.ts", "scenarios/a.e2e.ts"],
          a: ["scenarios/a.e2e.ts", "scenarios/m.e2e.ts"],
        },
      }),
    ).toEqual(["scenarios/a.e2e.ts", "scenarios/m.e2e.ts", "scenarios/z.e2e.ts"]);
  });
});
