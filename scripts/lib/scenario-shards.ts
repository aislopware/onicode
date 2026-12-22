import type { TestFilter } from "e2e";

/** Seconds a scenario with no recorded weight is taken to run: the median of those under 15 s. */
const DEFAULT_WEIGHT = 9;

/**
 * Normalizes a changed file path (either repo-relative like `scripts/scenarios/foo.e2e.ts`
 * or scripts-relative like `scenarios/foo.e2e.ts`) into the `scenarios/<name>.e2e.ts` key used
 * by `shardScenarios`. Returns `null` for non-scenario or empty paths.
 */
export function normalizeScenarioPriorityPath(rawPath: string): string | null {
  const normalized = rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "").normalize("NFC");
  if (normalized.length === 0) return null;
  const candidate = normalized.startsWith("scripts/scenarios/")
    ? normalized.slice("scripts/".length)
    : normalized;
  if (!candidate.startsWith("scenarios/") || !candidate.endsWith(".e2e.ts")) {
    return null;
  }
  return candidate;
}

function normalizePriorityScenarioSet(priorityFiles?: ReadonlyArray<string>): ReadonlySet<string> {
  if (!priorityFiles || priorityFiles.length === 0) return new Set();
  const set = new Set<string>();
  for (const rawPath of priorityFiles) {
    if (typeof rawPath !== "string") continue;
    const normalized = normalizeScenarioPriorityPath(rawPath);
    if (normalized !== null) set.add(normalized);
  }
  return set;
}

/**
 * Balances scenario files across shards by recorded run time (longest first to lightest shard).
 * Matching `priorityFiles` keep their exact shard assignment and are ordered first in that shard.
 */
export function shardScenarios(
  files: ReadonlyArray<string>,
  weights: Readonly<Record<string, number>>,
  shard: string,
  priorityFiles?: ReadonlyArray<string>,
) {
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count) {
    throw new Error("Shard must be index/count with 1 <= index <= count");
  }
  const weight = (file: string) => weights[file] ?? DEFAULT_WEIGHT;
  const shards = Array.from({ length: count }, () => ({ total: 0, files: [] as Array<string> }));
  const ordered = [...new Set(files)].sort(
    (a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const file of ordered) {
    const lightest = shards.reduce((best, next) => (next.total < best.total ? next : best));
    lightest.total += weight(file);
    lightest.files.push(file);
  }
  const prioritySet = normalizePriorityScenarioSet(priorityFiles);
  return shards[index - 1]!.files.sort((a, b) => {
    const aPriority = prioritySet.has(a.normalize("NFC")) ? 0 : 1;
    const bPriority = prioritySet.has(b.normalize("NFC")) ? 0 : 1;
    return aPriority - bPriority || (a < b ? -1 : a > b ? 1 : 0);
  });
}

function projectRelativeChangedScenarioSet(
  changedFiles: ReadonlyArray<string>,
  projectRoot: string,
  repoRoot: string,
): ReadonlySet<string> {
  const normRepo = repoRoot.replaceAll("\\", "/").replace(/\/+$/, "").normalize("NFC");
  const normProject = projectRoot.replaceAll("\\", "/").replace(/\/+$/, "").normalize("NFC");
  const prefix =
    normProject === normRepo
      ? ""
      : normProject.startsWith(`${normRepo}/`)
        ? `${normProject.slice(normRepo.length + 1)}/`
        : null;

  const set = new Set<string>();
  for (const rawFile of changedFiles) {
    const file = rawFile.replaceAll("\\", "/").normalize("NFC");
    let relative: string | null = null;
    if (prefix === "") {
      relative = file;
    } else if (prefix !== null && file.startsWith(prefix)) {
      relative = file.slice(prefix.length);
    } else {
      relative = normalizeScenarioPriorityPath(file);
    }
    if (relative !== null && relative.endsWith(".e2e.ts")) {
      set.add(relative);
    }
  }
  return set;
}

/**
 * Ranks PR-changed scenario files first via e2e's native relevance bands without excluding any test.
 * `e2e` ignores CLI positional file order during collection (sorting discovered files by code
 * point), so this filter ensures `--changed-since` actually executes touched scenarios first.
 */
export function createChangedScenarioPriorityFilter(): TestFilter {
  return {
    name: "prioritize-changed-scenarios",
    filter(tests, context) {
      const prioritySet = projectRelativeChangedScenarioSet(
        context.changes.files,
        context.projectRoot,
        context.changes.root,
      );
      const relevance: Record<string, number> = {};
      for (const candidate of tests) {
        if (prioritySet.has(candidate.file.normalize("NFC"))) {
          relevance[candidate.id] = 1;
        }
      }
      const prioritized = Object.keys(relevance).length;
      return {
        exclude: {},
        ...(prioritized > 0
          ? {
              relevance,
              note: `prioritizing ${prioritized} changed scenario${prioritized === 1 ? "" : "s"} first`,
            }
          : {}),
      };
    },
  };
}
