// Decides which scenario suites (desktop / ios) and desktop suite mode (pr / full) a workflow run needs.
// PRs and routine pushes run 100% Linux (never iOS) with the fast Tier-1 + impacted desktop suite.
// Nightly schedule and workflow_dispatch run full desktop and/or iOS suites on demand.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const DESKTOP_ONLY_EXACT = new Set([
  "scripts/scenarios/desktop-main.ts",
  "scripts/scenarios/desktop.ts",
  "scripts/scenarios/shard-weights.json",
  "scripts/scenarios/tier1-pr.json",
  "scripts/scenario-shard.ts",
  "scripts/lib/scenario-selection.ts",
  "apps/desktop/scripts/dev-electron.mjs",
  "apps/desktop/src/app/DesktopEnvironment.ts",
]);

const IOS_ONLY_EXACT = new Set([
  "scripts/scenarios/oni-mobile.ts",
  "scripts/mobile-native-client.ts",
  ".github/scripts/create-ios-scenario-simulator.sh",
  ".github/scripts/reset-ios-scenarios.sh",
]);

// Classify by platform target: iOS scenarios import `./oni-mobile.ts` (even when importing
// helpers from `./onicode.ts`), desktop scenarios target `WEB`/`./desktop.ts`. Anything else
// (deleted, unreadable, or matching both/neither) fails open to both suites.
const TARGETS_IOS = /from\s+["']\.\/oni-mobile\.ts["']|\bIOS\b|platforms\s*:\s*\[\s*["']ios["']/;
const TARGETS_DESKTOP = /from\s+["']\.\/desktop\.ts["']|\bWEB\b|platforms\s*:\s*\[\s*["']web["']/;

function classifyScenarioFile(file, readFile) {
  const content = readFile(file);
  if (content === null) return "both";
  const hasIos = TARGETS_IOS.test(content);
  const hasDesktop = TARGETS_DESKTOP.test(content);
  if (hasIos && !hasDesktop) return "ios";
  if (hasDesktop && !hasIos) return "desktop";
  return "both";
}

function classifyPath(file, readFile) {
  if (DESKTOP_ONLY_EXACT.has(file)) return "desktop";
  if (IOS_ONLY_EXACT.has(file)) return "ios";
  if (/^scripts\/scenarios\/[^/]+\.e2e\.ts$/.test(file)) {
    return classifyScenarioFile(file, readFile);
  }
  return "both";
}

function defaultReadFile(file) {
  try {
    return fs.readFileSync(path.join(root, file), "utf8");
  } catch {
    return null;
  }
}

function decide(files, full, readFile = defaultReadFile) {
  if (full || files === null) return { desktop: true, ios: true };
  let desktop = false;
  let ios = false;
  for (const file of files) {
    const kind = classifyPath(file, readFile);
    if (kind === "desktop") desktop = true;
    else if (kind === "ios") ios = true;
    else return { desktop: true, ios: true };
  }
  // If the workflow was triggered (by GitHub paths filter or dispatch) with no classified hit,
  // fail open rather than silently skipping everything.
  if (!desktop && !ios) return { desktop: true, ios: true };
  return { desktop, ios };
}

function resolveWorkflowPlan({
  eventName,
  files = null,
  inputSuite = "",
  inputTarget = "",
  readFile = defaultReadFile,
}) {
  if (eventName === "schedule") {
    return { desktop: true, ios: true, suite: "full" };
  }
  if (eventName === "workflow_dispatch") {
    const suite = inputSuite === "pr" ? "pr" : "full";
    const target = inputTarget === "desktop" || inputTarget === "ios" ? inputTarget : "all";
    return {
      desktop: target !== "ios",
      ios: target !== "desktop",
      suite,
    };
  }
  if (eventName === "pull_request" || eventName === "push") {
    const classified = decide(files, false, readFile);
    return {
      desktop: classified.desktop,
      ios: false,
      suite: "pr",
    };
  }
  // Unknown event fails open to full Linux desktop coverage without waking macOS runners.
  return { desktop: true, ios: false, suite: "full" };
}

function main() {
  let pathsFile = null;
  let full = false;
  let eventName = null;
  let inputSuite = "";
  let inputTarget = "";
  for (let index = 2; index < process.argv.length; index++) {
    const arg = process.argv[index];
    if (arg === "--paths") pathsFile = process.argv[++index];
    else if (arg === "--full") full = true;
    else if (arg === "--event") eventName = process.argv[++index];
    else if (arg === "--suite") inputSuite = process.argv[++index] || "";
    else if (arg === "--target") inputTarget = process.argv[++index] || "";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const files =
    pathsFile === null
      ? null
      : fs
          .readFileSync(pathsFile, "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
  const outputs =
    eventName !== null
      ? resolveWorkflowPlan({ eventName, files, inputSuite, inputTarget })
      : decide(files, full);
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}

if (require.main === module) main();

module.exports = { classifyPath, decide, resolveWorkflowPlan };
