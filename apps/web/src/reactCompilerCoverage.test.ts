// oxlint-disable effecttsgo/node-builtin-import -- compiles real source files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { transform } from "oxc-transform-react";
import { beforeAll, describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);

const webSourceFiles = NodeFS.readdirSync(NodePath.join(repoRoot, "apps/web/src"), {
  recursive: true,
})
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
  .filter((file) => !file.endsWith(".gen.ts"))
  .map((file) => `apps/web/src/${file}`);

// ChatView is ~9k lines. Compiling it takes ~9s on a fast machine and can pass the
// 15s project limit on loaded CI runners, so slow files get a 60s limit below.
const slowFiles = new Set(["apps/web/src/components/ChatView.tsx"]);

const bailoutsByFile = new Map<string, ReadonlyArray<string>>();

const compileFile = async (file: string): Promise<ReadonlyArray<string>> => {
  const cached = bailoutsByFile.get(file);
  if (cached) return cached;
  const absolute = NodePath.join(repoRoot, file);
  const result = await transform(absolute, await NodeFS.promises.readFile(absolute, "utf8"), {
    jsx: { runtime: "automatic", development: false, refresh: false },
    reactCompiler: { reportDiagnostics: true },
  });
  const bailouts = result.errors.map((error) => error.codeframe ?? error.message);
  bailoutsByFile.set(file, bailouts);
  return bailouts;
};

const compile = async (file: string) => {
  expect(await compileFile(file)).toEqual([]);
};

// Lint reports most compiler bailouts, but not every one (try/finally, throw
// inside try). A skipped file still builds, just unmemoized, so check the output.
describe("React Compiler coverage", () => {
  // oxlint-disable-next-line onicode/no-test-timeout-or-unreasoned-skip -- parallelizes CPU-bound compilation of ~1,650 source files across host cores.
  beforeAll(async () => {
    const maxConcurrency = process.env.CI ? 2 : 8;
    const concurrency = Math.max(1, Math.min(NodeOS.availableParallelism(), maxConcurrency));
    // Start the largest files (such as ChatView.tsx) first so they overlap with smaller files.
    const queue = webSourceFiles
      .map((file) => ({ file, size: NodeFS.statSync(NodePath.join(repoRoot, file)).size }))
      .toSorted((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1));
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < queue.length) {
        const next = queue[cursor++]!;
        await compileFile(next.file);
      }
    });
    await Promise.all(workers);
  }, 60_000);

  it.each(webSourceFiles.filter((file) => !slowFiles.has(file)))("compiles %s", compile);
  // oxlint-disable-next-line onicode/no-test-timeout-or-unreasoned-skip -- CPU-bound compile of a huge file, not a hidden wait.
  it.each([...slowFiles])("compiles %s", compile, 60_000);
});
