// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^assets\/readme\//,
  /^assets\/README\.md$/,
  /^\.(agents|cursor|vscode|devcontainer|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  // Review/security bot configs and repo metadata do not affect runtime code or tests.
  /^(cubic\.yaml|greptile\.json|socket\.yml|\.coderabbit\.(?:yaml|yml|config\.ts))$/,
  /^\.github\/(?:ISSUE_TEMPLATE|codeql)\//,
  /^\.github\/(?:pull_request_template|SECURITY)\.md$/,
  /^\.github\/workflows\/(?:codeql|cache-prune|farm-release|desktop-windows|windows-tests|mobile-fingerprint-check|toolchain-cache|ios-dev-client|release)\.yml$/,
  // Self-hosted runner setup, applied by hand on the runner hosts.
  /^infra\/ci-runners\//,
];

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [
    /^scripts\/lib\//,
    ["@onicode/desktop", "@onicode/mobile", "@onicode/web", "onicode", "@onicode/push-gateway"],
  ],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@onicode/scripts"]],
  // The apps' builds read the server's and desktop's versions from their manifests.
  [/^apps\/server\/package\.json$/, ["@onicode/desktop", "@onicode/mobile", "@onicode/web"]],
  [/^apps\/desktop\/package\.json$/, ["@onicode/web"]],
  [/^native\/browser-secret\//, ["@onicode/desktop"]],
  [/^native\/kde-snap-shot\//, ["@onicode/desktop"]],
  [/^native\/libghostty-vt\//, ["@onicode/web"]],
  // Brand icons and tiles consumed via scripts/lib/brand-assets.ts by desktop, mobile, web, and scripts.
  [
    /^assets\/(?:dev|prod)\//,
    ["@onicode/desktop", "@onicode/mobile", "@onicode/web", "@onicode/scripts"],
  ],
  // apps/server/src/triage/triagePrompt.test.ts verifies PLAYBOOK.md matches the bundled copy.
  [/^\.github\/triage\//, ["onicode"]],
  // Standalone workflow helper scripts (codeql-changes is tested under @onicode/scripts).
  [/^\.github\/scripts\/(?:codeql-changes|scenario-changes)\./, ["@onicode/scripts"]],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text, the client's file link
  // lookup to grade file links, and both apps' thread search.
  "@onicode/evals": ["onicode", "@onicode/client-runtime", "@onicode/web", "@onicode/mobile"],
  // ThreadLiveEventCoalescer.test.ts checks against the client's own projection.
  onicode: ["@onicode/client-runtime"],
  "@onicode/provider-pi": ["@onicode/client-runtime"],
  "@onicode/scripts": [
    "@onicode/desktop",
    "@onicode/mobile",
    "@onicode/web",
    "onicode",
    "@onicode/provider-cursor",
  ],
};
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { onicode: ["@onicode/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^native\/apple-speech\/.*\.swift$|^apps\/mobile\/modules\/[^/]+\/tests\/(run-(ios|android)\.sh|ios\/|android\/)|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//s;

// Every t3code sync moves this commit, and nothing else does. t3code already ran its own tests on
// the code a sync brings in, so only the tests Onicode added or changed run (scripts/onicode-tests.txt).
const SYNC_STATE = "scripts/upstream-sync.json";

const OWN_TEST_JOB = new Set(["onicode", "@onicode/web", "@onicode/monorepo"]);
// Packages whose `test` task lives in vite.config.ts (for Vite+ caching) rather than package.json scripts.
const VITE_TASK_TEST_PACKAGES = new Set([
  "@onicode/client-runtime",
  "@onicode/contracts",
  "@onicode/desktop",
  "@onicode/evals",
  "@onicode/issue-tracker-jira",
  "@onicode/issue-tracker-linear",
  "@onicode/mobile",
  "@onicode/oxlint-plugin-onicode",
  "@onicode/provider-acp",
  "@onicode/provider-acp-registry",
  "@onicode/provider-copilot",
  "@onicode/provider-core",
  "@onicode/provider-cursor",
  "@onicode/provider-fx",
  "@onicode/provider-kiro",
  "@onicode/provider-muse",
  "@onicode/provider-opencode",
  "@onicode/provider-pi",
  "@onicode/provider-testing",
  "@onicode/secret-provider-core",
  "@onicode/secret-provider-onepassword",
  "@onicode/shared",
  "@onicode/source-control-azure-devops",
  "@onicode/source-control-bitbucket",
  "@onicode/source-control-bitbucket-data-center",
  "@onicode/source-control-core",
  "@onicode/source-control-cursor-origin",
  "@onicode/source-control-forgejo",
  "@onicode/source-control-gitcafe",
  "@onicode/source-control-github",
  "@onicode/source-control-gitlab",
  "@onicode/source-control-tanstack-source",
  "@onicode/ssh",
  "@onicode/tailscale",
  "effect-acp",
  "effect-codex-app-server",
]);

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test) || VITE_TASK_TEST_PACKAGES.has(manifest.name),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, packages) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // The root manifest sets the toolchain and workspace scripts. A package's own manifest can only
  // change what pnpm-lock.yaml (which runs everything) does not: its scripts, exports and version,
  // which its dependents see through the dependency graph.
  if (file === "package.json") return null;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@onicode/scripts", ...extra];

  const owner = packages
    .filter((pkg) => file.startsWith(`${pkg.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return [owner.name, ...extra];
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  let affected = new Set();
  let everything = full || files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    const owners = ownersOf(file, packages);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) affected.add(owner);
    }
  }

  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  const isSync = files?.includes(SYNC_STATE) ?? false;

  return {
    affected: [...affected].sort(),
    outputs: {
      build: has("@onicode/desktop") || has("onicode") || has("@onicode/web"),
      test: !isSync && tested.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_web: !isSync && has("@onicode/web"),
      test_server: !isSync && has("onicode"),
      test_onicode: isSync,
      rust: (everything && !isSync) || rust,
      // Pull requests may run only the web and mobile tests their change reaches (changed-tests.cjs).
      select_tests: !everything,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  // NUL-separated (`git diff -z`): newline-separated output quotes unusual paths.
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\0")
          .filter(Boolean);
  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { readWorkspace, decide };

if (require.main === module) main();
