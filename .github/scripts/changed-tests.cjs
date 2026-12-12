// Usage, from a package directory: node changed-tests.cjs <base> -- <`vp test run` arguments>
// Runs the tests Vitest's --changed reaches from <base> (it selects all when a config, setup file
// or package.json changes), plus every test that reads files or spawns processes, which can depend
// on a file no import reaches. Anything unexpected runs the whole suite.
const childProcess = require("node:child_process");
const fs = require("node:fs");

const READS_OUTSIDE_IMPORTS =
  /node:(fs|child_process|worker_threads)|from ["'](fs|fs\/promises|child_process)["']|import\.meta\.(glob|url|dirname|filename)|\?(raw|url|inline|worker)["']|readFileSync|readdirSync|new Worker\(/;
const TEST_FILE_PATTERN = /\.(test|spec|story)\.[cm]?[jt]sx?$/;

function listFiles(args) {
  const result = childProcess.spawnSync("vp", ["test", "list", "--filesOnly", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`vp test list exited ${result.status}`);
  return result.stdout
    .split("\n")
    .map((line) => line.replace(/^\[[^\]]+\] /, "").trim())
    .filter((line) => TEST_FILE_PATTERN.test(line));
}

/** The tests to run, or null for the whole suite. */
function select({ all, reached, readsOutsideImports }) {
  const selected = new Set(reached);
  for (const file of all) if (readsOutsideImports(file)) selected.add(file);
  if (selected.size >= new Set(all).size) return null;
  return all.filter((file) => selected.has(file));
}

function summarize(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function main() {
  const separator = process.argv.indexOf("--");
  const base = process.argv[2];
  const args = separator === -1 ? [] : process.argv.slice(separator + 1);
  if (!base || separator !== 3) throw new Error("Usage: changed-tests.cjs <base> -- <args>");
  const listArgs = args.filter((arg, index) => arg !== "--shard" && args[index - 1] !== "--shard");

  let files = null;
  try {
    const all = listFiles(listArgs);
    const reached = listFiles([...listArgs, "--changed", base]);
    files = select({
      all,
      reached,
      readsOutsideImports: (file) => READS_OUTSIDE_IMPORTS.test(fs.readFileSync(file, "utf8")),
    });
    summarize(
      files === null
        ? `Running all ${all.length} test files: the change reaches all of them.`
        : files.length === 0
          ? `Running none of ${all.length} test files: the change reaches none of them.`
          : `Running ${files.length} of ${all.length} test files: ${reached.length} reached by the change since ${base}, the rest read files or spawn processes.`,
    );
  } catch (error) {
    summarize(`Running every test file: could not select them (${error.message}).`);
  }
  // With no file filters Vitest would run everything.
  if (files?.length === 0) return;
  const run = childProcess.spawnSync(
    "vp",
    ["test", "run", "--passWithNoTests", ...args, ...(files ?? [])],
    { stdio: "inherit" },
  );
  process.exit(run.status ?? 1);
}

if (require.main === module) main();

module.exports = { select, READS_OUTSIDE_IMPORTS, TEST_FILE_PATTERN };
