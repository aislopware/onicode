import { normalizeScenarioPriorityPath } from "./scenario-shards.ts";

export type ScenarioSuiteMode = "pr" | "full";

export interface Tier1ScenarioManifest {
  readonly categories: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface FeatureAreaRule {
  readonly id: string;
  readonly sourcePattern: RegExp;
  readonly scenarioPattern: RegExp;
}

export interface ScenarioSelectionInput {
  readonly allDesktopFiles: ReadonlyArray<string>;
  readonly tier1Files: ReadonlyArray<string>;
  readonly changedPaths?: ReadonlyArray<string>;
  readonly suite: ScenarioSuiteMode;
  readonly maxAreaMatched?: number;
}

export interface ScenarioSelectionResult {
  readonly selected: Array<string>;
  readonly tier1Included: Array<string>;
  readonly changedIncluded: Array<string>;
  readonly areaMatched: Array<string>;
  readonly matchedAreas: Array<string>;
  readonly cappedAreaCount: number;
}

/** Caps extra area-matched PR scenarios; Tier-1 and PR-changed scenarios are never capped. */
export const DEFAULT_MAX_AREA_MATCHED = 40;

/** PR suites use 3 shards up to this threshold and scale to 6 shards for large diffs or full runs. */
export const PR_SHARD_SCALE_THRESHOLD = 90;

const TARGETS_IOS = /from\s+["']\.\/oni-mobile\.ts["']|\bIOS\b|platforms\s*:\s*\[\s*["']ios["']/;
const TARGETS_DESKTOP = /from\s+["']\.\/desktop\.ts["']|\bWEB\b|platforms\s*:\s*\[\s*["']web["']/;

/** Returns true when a scenario file targets iOS only and should be excluded from desktop shards. */
export function isIosOnlyScenarioSource(source: string): boolean {
  return TARGETS_IOS.test(source) && !TARGETS_DESKTOP.test(source);
}

export const FEATURE_AREA_RULES: ReadonlyArray<FeatureAreaRule> = [
  {
    id: "office-previews",
    sourcePattern:
      /^apps\/web\/src\/components\/files\/(office\/|Office|OpenXml|DocumentPages|DelimitedTable|VirtualTable|Notebook|Epub|epub|diskImage|documentPreview|extendedDocument|officeArchive|officePreview|officeEncryption|openDocument|readBounded|LargeText|LargeFile|largeText|archiveImage|Pdf|pdf)/,
    scenarioPattern:
      /^scenarios\/(docx-|epub-|large-csv-|large-log-|notebook-|ods-|odt-|rtf-|semicolon-csv-|xlsx-|archive-|renamed-gzip-tar-|html-report-)/,
  },
  {
    id: "terminal",
    sourcePattern:
      /^(apps\/server\/src\/terminal\/|apps\/web\/src\/components\/terminal\/|apps\/web\/src\/components\/ThreadTerminalDrawer|native\/libghostty-vt\/)/,
    scenarioPattern: /^scenarios\/(terminal-|idle-terminal-|pending-terminal-)/,
  },
  {
    id: "provider-acp",
    sourcePattern:
      /^(packages\/provider-acp\/|packages\/provider-acp-registry\/|packages\/effect-acp\/|apps\/server\/src\/provider\/)/,
    scenarioPattern: /^scenarios\/(acp-|failed-acp-|pi-catalog-|opencode-|hermes-|volta-)/,
  },
  {
    id: "git-and-worktrees",
    sourcePattern:
      /^(apps\/server\/src\/git\/|apps\/server\/src\/vcs\/|apps\/server\/src\/checkpointing\/|apps\/server\/src\/worktreesDirectory|apps\/web\/src\/components\/(Branch|Worktree|Git|Diff))/,
    scenarioPattern:
      /^scenarios\/(branch-|cancelled-worktree-|changes-|checkout-|cleanup-|commit-|confirmed-push-|delete-worktree-|diff-|expanding-visible-diffs-|failed-background-worktree-|failed-commit-|failed-new-branch-commit-|feature-commit-|first-commit-|ident-diff-|inside-repository-diff-|nested-pr-worktree-|orphan-worktree-|partial-commit-|project-checkout-|reopened-repository-|restored-worktree-|returning-to-diff-|review-comment-|stopped-worktree-|unborn-commit-|utf16-merge-conflict-|worktree-)/,
  },
  {
    id: "issues-and-prs",
    sourcePattern:
      /^(packages\/source-control-|packages\/issue-tracker-|apps\/server\/src\/sourceControl\/|apps\/server\/src\/pullRequest\/|apps\/server\/src\/issue\/|packages\/client-runtime\/src\/pullRequest)/,
    scenarioPattern:
      /^scenarios\/(create-mr-|failed-pr-|fork-pr-|fork-request-|github-closing-|issue-|issues-|linear-|linked-items-|linked-pull-request-|long-pr-|long-search-|merged-request-|partially-removed-pull-request-|pr-|pull-request-|pull-requests-|slower-pull-request-)/,
  },
  {
    id: "browser-and-preview",
    sourcePattern:
      /^(apps\/server\/src\/preview\/|apps\/server\/src\/browserUse\/|apps\/web\/src\/components\/(Browser|preview|files\/BrowserDocumentFrame|files\/FilePreviewPanel))/,
    scenarioPattern:
      /^scenarios\/(agent-browser-|browser-|closing-untouched-browser-|preview-copy-|reopening-browser-|server-preview-)/,
  },
  {
    id: "scheduled-tasks-and-workflows",
    sourcePattern:
      /^(apps\/server\/src\/scheduledTasks\/|apps\/server\/src\/scheduling\/|apps\/server\/src\/workflows\/|apps\/web\/src\/components\/workflows\/)/,
    scenarioPattern:
      /^scenarios\/(closed-workflow-|held-scheduled-|late-workflow-|scheduled-task-|webhook-|workflow-)/,
  },
  {
    id: "voice-and-speech",
    sourcePattern:
      /^(apps\/server\/src\/speech\/|native\/apple-speech\/|apps\/web\/src\/components\/.*voice)/i,
    scenarioPattern: /^scenarios\/voice-/,
  },
  {
    id: "themes-and-appearance",
    sourcePattern:
      /^(apps\/server\/src\/environmentTheme|apps\/web\/src\/components\/CommandPaletteThemeItems)/,
    scenarioPattern:
      /^scenarios\/(appearance-|cli-theme-|rejected-theme-|restored-theme-|symlinked-themes-|theme-)/,
  },
  {
    id: "markdown-and-composer",
    sourcePattern:
      /^(apps\/web\/src\/components\/(ChatMarkdown|composer|Composer|files\/ChunkedMarkdown|files\/FileMarkdownPreview)|packages\/shared\/src\/markdown)/,
    scenarioPattern:
      /^scenarios\/(arabic-lines-|caret-onto-trigger-|composer-|copied-|markdown-|oversized-markdown-|pasted-thread-link-|proposed-plan-|rendered-markdown-|sent-message-|stash-|thread-link-paste-)/,
  },
  {
    id: "multi-environment",
    sourcePattern:
      /^(apps\/server\/src\/peer\/|apps\/server\/src\/environment\/|apps\/server\/src\/tailnet\/|apps\/server\/src\/publicAccess\/|packages\/tailscale\/)/,
    scenarioPattern:
      /^scenarios\/(auto-machine-|closed-linked-thread-|dismissed-machine-|handoff-|linked-thread-|machine-switch-|mention-finds-older-linked-thread|pairing-|reconnect-|remote-environment-|removed-environment-|removing-environment-)/,
  },
  {
    id: "search-and-find",
    sourcePattern:
      /^(apps\/web\/src\/components\/(ThreadSearchMatch|Sidebar\.search)|packages\/shared\/src\/String)/,
    scenarioPattern:
      /^scenarios\/(find-|quoted-thread-search-|sidebar-search-|thread-find-|thread-search-)/,
  },
  {
    id: "shortcuts-and-keybindings",
    sourcePattern:
      /^(apps\/server\/src\/keybindings|apps\/web\/src\/components\/(CommandPalette|UsageToggleShortcut))/,
    scenarioPattern:
      /^scenarios\/(action-shortcut-|command-palette-|dismissed-palette-|editing-default-shortcut-|holding-stash-|ime-typing-|navigation-shortcuts-|panel-conditioned-enter-|rebound-shortcut-|settings-from-palette-|shortcuts-|usage-close-)/,
  },
];

function normalizeChangedPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "").normalize("NFC");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function flattenTier1Scenarios(manifest: Tier1ScenarioManifest): Array<string> {
  const seen = new Set<string>();
  const flattened: Array<string> = [];
  for (const entries of Object.values(manifest.categories)) {
    for (const entry of entries) {
      if (!seen.has(entry)) {
        seen.add(entry);
        flattened.push(entry);
      }
    }
  }
  return flattened.sort(compareStrings);
}

/**
 * Selects which desktop scenarios to run for a suite mode:
 * - `full`: every desktop scenario.
 * - `pr`: `Tier1 ∪ PR-changed desktop scenarios ∪ feature-area-matched scenarios` (area additions capped).
 */
export function selectDesktopScenarios(input: ScenarioSelectionInput): ScenarioSelectionResult {
  const allDesktop = [...new Set(input.allDesktopFiles)].sort(compareStrings);
  const allDesktopSet = new Set(allDesktop);

  if (input.suite === "full") {
    return {
      selected: allDesktop,
      tier1Included: [],
      changedIncluded: [],
      areaMatched: [],
      matchedAreas: [],
      cappedAreaCount: 0,
    };
  }

  const tier1Included = [...new Set(input.tier1Files)]
    .filter((file) => allDesktopSet.has(file))
    .sort(compareStrings);
  const baseSet = new Set(tier1Included);

  const normalizedChanges = (input.changedPaths ?? [])
    .map(normalizeChangedPath)
    .filter((file) => file.length > 0);

  const changedSet = new Set<string>();
  for (const changedPath of normalizedChanges) {
    const scenario = normalizeScenarioPriorityPath(changedPath);
    if (scenario !== null && allDesktopSet.has(scenario)) {
      changedSet.add(scenario);
    }
  }
  const changedIncluded = [...changedSet].sort(compareStrings);
  for (const file of changedIncluded) baseSet.add(file);

  const matchedAreas: Array<string> = [];
  const areaCandidates = new Set<string>();
  for (const rule of FEATURE_AREA_RULES) {
    if (!normalizedChanges.some((changedPath) => rule.sourcePattern.test(changedPath))) {
      continue;
    }
    matchedAreas.push(rule.id);
    for (const file of allDesktop) {
      if (!baseSet.has(file) && rule.scenarioPattern.test(file)) {
        areaCandidates.add(file);
      }
    }
  }

  const maxAreaMatched = input.maxAreaMatched ?? DEFAULT_MAX_AREA_MATCHED;
  const sortedAreaCandidates = [...areaCandidates].sort(compareStrings);
  const areaMatched = sortedAreaCandidates.slice(0, Math.max(0, maxAreaMatched));
  const cappedAreaCount = sortedAreaCandidates.length - areaMatched.length;

  const selected = [...new Set([...baseSet, ...areaMatched])].sort(compareStrings);

  return {
    selected,
    tier1Included,
    changedIncluded,
    areaMatched,
    matchedAreas,
    cappedAreaCount,
  };
}

export function chooseDesktopShardCount(selectedCount: number, suite: ScenarioSuiteMode): number {
  if (selectedCount <= 0) return 1;
  if (suite === "full" || selectedCount > PR_SHARD_SCALE_THRESHOLD) {
    return Math.min(6, selectedCount);
  }
  return Math.min(3, selectedCount);
}
