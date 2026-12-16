// Decides which CodeQL languages a diff can affect so PRs and main pushes skip
// irrelevant scanners (e.g., JS/TS changes skip `actions`, workflow-only changes
// skip `javascript-typescript`, and test/doc/config changes skip CodeQL entirely).
const fs = require("node:fs");

const ALL_LANGUAGES = ["javascript-typescript", "actions"];

const JS_TS_EXTENSION = /\.(?:[cm]?[jt]sx?|html?)$/i;

// Keep aligned with `.github/codeql/codeql-config.yml` `paths-ignore`.
const JS_TS_IGNORED = [
  /^\.repos\//,
  /^third-party-licenses\//,
  /(?:^|\/)(?:dist|dist-electron|build)\//,
  /\.(?:test|spec|story|testkit|bench)\.[^/]+$/i,
  /(?:^|\/)(?:__tests__|__mocks__|test|tests|testkit|testing|fixtures|stories|replays|benchmarks)\//,
  /^scripts\/(?:scenarios|fixtures)\//,
  /^evals\//,
  /^oxlint-plugin-onicode\//,
  /^packages\/(?:provider-testing|source-control-testing)\//,
  /^apps\/mobile\/deps\//,
  /(?:^|\/)_generated\//,
  /(?:\.gen|\.graphql)\.ts$/i,
  /(?:^|\/)routeTree\.gen\.ts$/,
  /^\.coderabbit\.config\.ts$/,
];

const CODEQL_CONFIG_FILES =
  /^\.github\/(?:codeql\/|workflows\/codeql\.yml$|scripts\/codeql-changes\.cjs$)/;

const ACTIONS_FILES = /^\.github\/(?:workflows|actions)\//;

function affectsJavaScript(file) {
  if (CODEQL_CONFIG_FILES.test(file)) return true;
  if (!JS_TS_EXTENSION.test(file)) return false;
  return !JS_TS_IGNORED.some((pattern) => pattern.test(file));
}

function affectsActions(file) {
  return ACTIONS_FILES.test(file) || CODEQL_CONFIG_FILES.test(file);
}

/**
 * Returns the CodeQL matrix languages needed for `files`, or all languages on
 * schedule/dispatch/fail-open (`files === null`).
 */
function decide(files, { eventName = "pull_request" } = {}) {
  if (eventName !== "pull_request" || files === null) {
    return { languages: [...ALL_LANGUAGES], hasLanguages: true };
  }
  const languages = [];
  if (files.some(affectsJavaScript)) languages.push("javascript-typescript");
  if (files.some(affectsActions)) languages.push("actions");
  return { languages, hasLanguages: languages.length > 0 };
}

function main() {
  const args = process.argv.slice(2);
  const eventIndex = args.indexOf("--event");
  const eventName = eventIndex !== -1 ? args[eventIndex + 1] : process.env.GITHUB_EVENT_NAME || "";
  const pathsIndex = args.indexOf("--paths");
  const delimiter = args.includes("--nul") ? "\0" : "\n";
  let files = null;
  if (pathsIndex !== -1 && args[pathsIndex + 1]) {
    try {
      files = fs
        .readFileSync(args[pathsIndex + 1], "utf8")
        .split(delimiter)
        .filter(Boolean);
    } catch {
      // Fail open to all CodeQL languages when the changed-paths file cannot be read.
      files = null;
    }
  }
  const { languages, hasLanguages } = decide(files, { eventName });
  console.log(`languages=${JSON.stringify(languages)}`);
  console.log(`has_languages=${hasLanguages}`);
}

module.exports = { ALL_LANGUAGES, affectsActions, affectsJavaScript, decide };

if (require.main === module) main();
