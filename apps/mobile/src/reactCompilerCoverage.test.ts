import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  createMobileCompiler,
  MOBILE_REACT_COMPILER_WORKER_KIND,
  type CompiledFileReport,
  type WorkerPayload,
} from "../test/reactCompilerCoverage.test-support.mts";

const mobileRoot = NodePath.resolve(__dirname, "..");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));

// Remove bailout entries and manual memoization when compilation starts; this check rejects stale entries.
const KNOWN_BAILOUTS: Record<string, string> = {
  "src/components/ui/Menu.tsx": "ref read during render",
  "src/features/diffs/nativeReviewDiffSurface.ts": "ref read during render",
  "src/features/home/thread-swipe-actions.tsx": "ref read during render",
  "src/features/threads/ThreadArrangementSheet.tsx": "ref read during render",
  "src/features/voice-input/useVoiceInputController.ts": "ref read during render",
  "src/native/OniComposerEditor.ios.tsx": "ref read during render",
  "src/native/OniComposerEditor.native.tsx": "ref read during render",
};

const sourceFiles = NodeFS.readdirSync(NodePath.join(mobileRoot, "src"), { recursive: true })
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file))
  .map((file) => `src/${file.split(NodePath.sep).join("/")}`)
  .sort();

const CACHED_CALL_TARGETS: Record<string, ReadonlyArray<string>> = {
  "src/features/threads/ThreadFeed.tsx": ["deriveThreadFeedPresentation"],
  "src/features/threads/new-task-flow-provider.tsx": [
    "buildModelOptions",
    "repositoryGroupingKeyOf",
  ],
  "src/features/layout/AdaptiveWorkspaceLayout.tsx": ["registerWorkspaceInspector"],
};

// What each of these builds on every render, outside the compiler's cache. They render on each
// update of a working thread or once per list row, so a new handler or element here re-renders
// what it is passed to. Lower a number when it drops; raising one needs a reason in review.
const RENDER_ALLOCATION_BUDGETS: Record<string, number> = {
  "src/features/threads/ThreadRouteScreen.tsx#ThreadRouteContent": 0,
  "src/features/threads/ThreadDetailScreen.tsx#ThreadDetailBody": 0,
  "src/features/threads/ThreadHeader.tsx#ThreadHeader": 0,
  "src/features/threads/ThreadFeed.tsx#ThreadFeed": 3,
  "src/features/threads/ThreadComposer.tsx#ThreadComposer": 0,
  "src/features/threads/floating-working-control.tsx#FloatingWorkingControl": 0,
  "src/components/ComposerEditor.tsx#ComposerEditor": 3,
  "src/state/use-thread-composer-state.ts#useThreadComposerState": 0,
  "src/features/threads/thread-list-items.tsx#ThreadListRow": 24,
  "src/features/threads/thread-list-items.tsx#ThreadListPendingRow": 10,
};

const ALLOCATION_FILES = [
  ...new Set(Object.keys(RENDER_ALLOCATION_BUDGETS).map((target) => target.split("#")[0]!)),
];
const ALLOCATION_FILE_SET = new Set(ALLOCATION_FILES);

const reportsByFile = new Map<string, CompiledFileReport>();
let fallbackCompiler: ReturnType<typeof createMobileCompiler> | undefined;

function reportFor(file: string): CompiledFileReport {
  const cached = reportsByFile.get(file);
  if (cached) return cached;
  fallbackCompiler ??= createMobileCompiler(mobileRoot);
  const report = fallbackCompiler(file, {
    cachedCallCallees: CACHED_CALL_TARGETS[file],
    collectAllocations: ALLOCATION_FILE_SET.has(file),
  });
  reportsByFile.set(file, report);
  return report;
}

async function compileAllFilesInParallel(): Promise<void> {
  // Cap concurrency to avoid starving sibling Vitest workers and V8 GC under CI load.
  const workerCount = Math.max(1, Math.min(NodeOS.availableParallelism(), 6, sourceFiles.length));
  if (workerCount <= 1) {
    for (const file of sourceFiles) reportFor(file);
    return;
  }

  // Balance buckets by file byte size (LPT) so huge screens like ThreadFeed.tsx start first.
  const weighted = sourceFiles
    .map((file) => ({ file, size: NodeFS.statSync(NodePath.join(mobileRoot, file)).size }))
    .toSorted((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1));
  const buckets: string[][] = Array.from({ length: workerCount }, () => []);
  const loads = Array.from({ length: workerCount }, () => 0);
  for (const item of weighted) {
    let lightest = 0;
    for (let index = 1; index < workerCount; index++) {
      if (loads[index]! < loads[lightest]!) lightest = index;
    }
    buckets[lightest]!.push(item.file);
    loads[lightest] = loads[lightest]! + item.size;
  }

  const workerUrl = new URL("../test/reactCompilerCoverage.test-support.mts", import.meta.url);
  const activeWorkers: NodeWorkerThreads.Worker[] = [];
  try {
    const allReports = await Promise.all(
      buckets
        .filter((files) => files.length > 0)
        .map(
          (files) =>
            new Promise<ReadonlyArray<CompiledFileReport>>((resolve, reject) => {
              const payload: WorkerPayload = {
                kind: MOBILE_REACT_COMPILER_WORKER_KIND,
                mobileRoot,
                files,
                cachedCallTargets: CACHED_CALL_TARGETS,
                allocationFiles: ALLOCATION_FILES,
              };
              const worker = new NodeWorkerThreads.Worker(workerUrl, { workerData: payload });
              activeWorkers.push(worker);
              let settled = false;
              worker.once("message", (reports: ReadonlyArray<CompiledFileReport>) => {
                settled = true;
                resolve(reports);
              });
              worker.once("error", (error) => {
                if (!settled) {
                  settled = true;
                  reject(error);
                }
              });
              worker.once("exit", (code) => {
                if (!settled) {
                  settled = true;
                  reject(new Error(`React Compiler worker exited with code ${code}`));
                }
              });
            }),
        ),
    );
    for (const reports of allReports) {
      for (const report of reports) reportsByFile.set(report.file, report);
    }
  } finally {
    await Promise.allSettled(activeWorkers.map((worker) => worker.terminate()));
  }
}

describe("React Compiler coverage", () => {
  beforeAll(compileAllFilesInParallel);

  it("Metro's transformer applies the compiler", async () => {
    const metroConfig: Promise<{ transformer: { babelTransformerPath: string } }> =
      requireFromMobile("./metro.config.js");
    const { transformer } = await metroConfig;
    const metroTransformer = requireFromMobile(transformer.babelTransformerPath);
    const filename = NodePath.join(
      mobileRoot,
      "src/features/archive/ArchivedThreadsRouteScreen.tsx",
    );
    const transformed = (reactCompiler: string) => {
      const { ast } = metroTransformer.transform({
        filename,
        src: NodeFS.readFileSync(filename, "utf8"),
        plugins: [],
        options: {
          dev: false,
          hot: false,
          platform: "ios",
          projectRoot: mobileRoot,
          type: "module",
          enableBabelRCLookup: false,
          experimentalImportSupport: false,
          customTransformOptions: { reactCompiler, routerRoot: "app" },
        },
      });
      return JSON.stringify(ast.program.body);
    };
    expect(transformed("true")).toContain("react/compiler-runtime");
    expect(transformed("false")).not.toContain("react/compiler-runtime");
  });

  it.each(sourceFiles)("compiles %s", (file) => {
    const bailouts = reportFor(file).bailouts;
    if (file in KNOWN_BAILOUTS) {
      expect(bailouts, `${file} compiles now; remove it from KNOWN_BAILOUTS`).not.toEqual([]);
    } else {
      expect(bailouts).toEqual([]);
    }
  });

  // The compiler once silently dropped this cache, so every
  // ThreadFeed render rebuilt the feed and handed LegendList a new data array.
  it("caches the thread feed derivation", () => {
    expect(
      reportFor("src/features/threads/ThreadFeed.tsx").cachedCalls?.deriveThreadFeedPresentation,
    ).toEqual([true]);
  });

  // The compiler once silently dropped these caches, so the new-task context
  // value changed on every provider render and re-rendered every consumer.
  it("caches the new-task model options and host environments", () => {
    const report = reportFor("src/features/threads/new-task-flow-provider.tsx");
    expect(report.cachedCalls?.buildModelOptions).toEqual([true]);
    expect(report.cachedCalls?.repositoryGroupingKeyOf).toEqual([true, true]);
  });

  // An uncached registration would re-register the workspace inspector on every render.
  it("registers the workspace inspector only when its renderer changes", () => {
    expect(
      reportFor("src/features/layout/AdaptiveWorkspaceLayout.tsx").cachedCalls
        ?.registerWorkspaceInspector,
    ).toEqual([true]);
  });

  it.each(Object.entries(RENDER_ALLOCATION_BUDGETS))(
    "%s builds %i values on every render",
    (target, budget) => {
      const [file = "", name = ""] = target.split("#");
      const allocations = reportFor(file).allocations?.[name];
      expect(allocations, `${target} is not a compiled function`).toBeDefined();
      expect(allocations, `built on every render: ${allocations?.join(" ")}`).toHaveLength(budget);
    },
  );

  it("lists only files that exist", () => {
    expect(Object.keys(KNOWN_BAILOUTS).filter((file) => !sourceFiles.includes(file))).toEqual([]);
  });
});
