interface OrderableDiffFile {
  readonly additionLines: ReadonlyArray<string>;
  readonly deletionLines: ReadonlyArray<string>;
}

type DiffFileTier = "source" | "test" | "generated";

const GENERATED_FILE_NAMES = new Set([
  "pnpm-lock.yaml",
  "yarn.lock",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
  "Cargo.lock",
  "go.sum",
  "go.work.sum",
  "gradle.lockfile",
  "composer.lock",
  "Gemfile.lock",
  "packages.lock.json",
  "Pipfile.lock",
  "poetry.lock",
  "pdm.lock",
  "uv.lock",
  "pixi.lock",
  "flake.lock",
  "Podfile.lock",
  "MODULE.bazel.lock",
  "Package.resolved",
  "pubspec.lock",
  "mix.lock",
  ".terraform.lock.hcl",
]);
const GENERATED_DIRECTORIES = new Set([
  "__snapshots__",
  "__generated__",
  "dist",
  "build",
  "vendor",
]);
const TEST_DIRECTORIES = new Set(["__tests__", "tests", "test"]);
// `_test` (Go, Python, Dart, Elixir), `_spec` (RSpec) and pytest's `test_x.py` name tests.
const AFFIXED_TEST_NAME = /_test\.(?:go|py|dart|exs)$|_spec\.rb$|^test_(.+)\.py$/;
// `.mts` also ends in `.ts`, so longer extensions come first.
const MODULE_EXTENSIONS = [".mts", ".cts", ".mjs", ".cjs", ".tsx", ".jsx", ".ts", ".js"];

function diffFileTier(path: string): DiffFileTier {
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  if (
    GENERATED_FILE_NAMES.has(name) ||
    name.endsWith(".snap") ||
    name.endsWith(".min.js") ||
    name.endsWith(".min.css") ||
    /\.generated\./.test(name) ||
    segments.slice(0, -1).some((segment) => GENERATED_DIRECTORIES.has(segment))
  ) {
    return "generated";
  }
  if (
    /\.(?:test|spec)\./.test(name) ||
    AFFIXED_TEST_NAME.test(name) ||
    segments.slice(0, -1).some((segment) => TEST_DIRECTORIES.has(segment))
  ) {
    return "test";
  }
  return "source";
}

function stripExtension(path: string): string {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  return dot > slash ? path.slice(0, dot) : path;
}

function baseName(path: string): string {
  return stripExtension(path.split("/").at(-1) ?? "");
}

// Import specifiers omit module extensions but keep dotted names such as `b.logic`, so module-map
// keys strip only the extensions an import could omit.
function stripModuleExtension(path: string): string {
  const extension = MODULE_EXTENSIONS.find((candidate) => path.endsWith(candidate));
  return extension === undefined ? path : path.slice(0, -extension.length);
}

function moduleName(path: string): string {
  return stripModuleExtension(path.split("/").at(-1) ?? "");
}

function resolveRelative(fromPath: string, specifier: string): string | null {
  const segments = fromPath.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join("/");
}

const IMPORT_SPECIFIER = /(?:\bfrom|\bimport|\brequire\s*\()\s*\(?\s*["']([^"']+)["']/g;

function importedPaths(
  path: string,
  files: ReadonlyArray<OrderableDiffFile>,
  exactPaths: ReadonlySet<string>,
  byModulePath: ReadonlyMap<string, string>,
  byModuleName: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const imported = new Set<string>();
  const scan = (line: string) => {
    if (!line.includes('"') && !line.includes("'")) return;
    for (const match of line.matchAll(IMPORT_SPECIFIER)) {
      // Bundler queries such as `?worker` or `?url` name the same file.
      const specifier = (match[1] ?? "").replace(/\?.*$/, "");
      const isRelative = specifier.startsWith(".");
      const resolvedPath = isRelative ? resolveRelative(path, specifier) : specifier;
      if (specifier === "" || resolvedPath === null) continue;
      const resolved = stripModuleExtension(resolvedPath);
      // `.` or `..` that lands on the repository root can only mean its index file.
      const target =
        resolvedPath === ""
          ? byModulePath.get("index")
          : ((exactPaths.has(resolvedPath) ? resolvedPath : undefined) ??
            byModulePath.get(resolved) ??
            byModulePath.get(`${resolved}/index`) ??
            (isRelative ? undefined : byModuleName.get(moduleName(resolved))));
      if (target !== undefined && target !== path) imported.add(target);
    }
  };
  for (const file of files) {
    file.additionLines.forEach(scan);
    file.deletionLines.forEach(scan);
  }
  return imported;
}

function orderByImports(
  paths: ReadonlyArray<string>,
  imports: ReadonlyMap<string, ReadonlySet<string>>,
): Array<string> {
  // Each step takes the first path in sorted order whose dependencies are all placed, or the
  // first unplaced path when a cycle leaves none ready. Nodes are ranks into `sorted`.
  const sorted = [...new Set(paths)].sort((left, right) => left.localeCompare(right));
  const rankOf = new Map(sorted.map((path, rank) => [path, rank]));
  const pending = sorted.map(() => 0);
  const dependents = sorted.map((): Array<number> => []);
  sorted.forEach((path, rank) => {
    for (const dependency of imports.get(path) ?? []) {
      const dependencyRank = rankOf.get(dependency);
      if (dependencyRank === undefined) continue;
      pending[rank] = pending[rank]! + 1;
      dependents[dependencyRank]!.push(rank);
    }
  });

  const ready = new RankHeap();
  pending.forEach((count, rank) => {
    if (count === 0) ready.push(rank);
  });
  const placed = sorted.map(() => false);
  const ordered: Array<string> = [];
  let lowestUnplaced = 0;
  while (ordered.length < sorted.length) {
    let next = ready.pop();
    if (next === undefined) {
      while (placed[lowestUnplaced]) lowestUnplaced++;
      next = lowestUnplaced;
    }
    placed[next] = true;
    ordered.push(sorted[next]!);
    for (const dependent of dependents[next]!) {
      pending[dependent] = pending[dependent]! - 1;
      // A path placed to break a cycle reaches zero later and must not be placed twice.
      if (pending[dependent] === 0 && !placed[dependent]) ready.push(dependent);
    }
  }
  return ordered;
}

class RankHeap {
  private readonly items: Array<number> = [];

  push(rank: number): void {
    const items = this.items;
    let index = items.length;
    items.push(rank);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (items[parent]! <= rank) break;
      items[index] = items[parent]!;
      index = parent;
    }
    items[index] = rank;
  }

  pop(): number | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (top === undefined || last === undefined || items.length === 0) return top;
    let index = 0;
    while (true) {
      const left = 2 * index + 1;
      if (left >= items.length) break;
      const right = left + 1;
      const child = right < items.length && items[right]! < items[left]! ? right : left;
      if (items[child]! >= last) break;
      items[index] = items[child]!;
      index = child;
    }
    items[index] = last;
    return top;
  }
}

// `a.logic.test.ts` covers `a.logic.ts` while `a.browser.test.ts` covers `a.ts`, so the longest
// dotted prefix that names a source file wins, and a source beside the test wins over a same-named
// one in another folder.
function testedSourcePosition(
  path: string,
  sourcePositions: ReadonlyMap<string, number>,
  pathPositions: ReadonlyMap<string, number>,
): number {
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  const name = (path.split("/").at(-1) ?? "")
    .replace(/\.(?:test|spec)\..*$/, "")
    .replace(AFFIXED_TEST_NAME, "$1");
  return (
    longestPrefixPosition(name, (prefix) => pathPositions.get(directory + prefix)) ??
    longestPrefixPosition(name, (prefix) => sourcePositions.get(prefix)) ??
    Number.MAX_SAFE_INTEGER
  );
}

function longestPrefixPosition(
  name: string,
  positionOf: (prefix: string) => number | undefined,
): number | undefined {
  for (let prefix = name; ;) {
    const position = positionOf(prefix);
    if (position !== undefined) return position;
    const dot = prefix.lastIndexOf(".");
    if (dot <= 0) return undefined;
    prefix = prefix.slice(0, dot);
  }
}

function orderByImportsAndTier<F extends OrderableDiffFile>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  // A type change (file to symlink) is a delete and an add under one path; keep both.
  const byPath = new Map<string, F[]>();
  for (const file of files) {
    const path = pathOf(file);
    byPath.set(path, [...(byPath.get(path) ?? []), file]);
  }
  const tiers = new Map<string, DiffFileTier>();
  for (const path of byPath.keys()) tiers.set(path, diffFileTier(path));

  const sourcePaths = [...byPath.keys()].filter((path) => tiers.get(path) === "source");
  const exactPaths = new Set(sourcePaths);
  const byModulePath = new Map<string, string>();
  const ambiguousModuleNames = new Set<string>();
  const byModuleName = new Map<string, string>();
  for (const path of sourcePaths) {
    byModulePath.set(stripModuleExtension(path), path);
    const name = moduleName(path);
    if (byModuleName.has(name)) ambiguousModuleNames.add(name);
    byModuleName.set(name, path);
  }
  for (const name of ambiguousModuleNames) byModuleName.delete(name);

  // `./z` also names `z.d.ts` when the diff holds no real `z` module.
  for (const path of sourcePaths) {
    const typed = /^(.+)\.d\.[cm]?ts$/.exec(path)?.[1];
    if (typed !== undefined && !byModulePath.has(typed) && !byModulePath.has(`${typed}/index`)) {
      byModulePath.set(typed, path);
    }
  }

  const imports = new Map<string, ReadonlySet<string>>();
  for (const path of sourcePaths) {
    imports.set(
      path,
      importedPaths(path, byPath.get(path)!, exactPaths, byModulePath, byModuleName),
    );
  }
  const orderedSource = orderByImports(sourcePaths, imports);

  const sourcePositions = new Map<string, number>();
  const pathPositions = new Map<string, number>();
  orderedSource.forEach((path, index) => {
    const base = baseName(path);
    if (!sourcePositions.has(base)) sourcePositions.set(base, index);
    const stem = stripExtension(path);
    if (!pathPositions.has(stem)) pathPositions.set(stem, index);
  });
  const orderedTests = [...byPath.keys()]
    .filter((path) => tiers.get(path) === "test")
    .map((path) => ({ path, position: testedSourcePosition(path, sourcePositions, pathPositions) }))
    .sort((left, right) => left.position - right.position || left.path.localeCompare(right.path))
    .map(({ path }) => path);

  const orderedGenerated = [...byPath.keys()]
    .filter((path) => tiers.get(path) === "generated")
    .sort((left, right) => left.localeCompare(right));

  return [...orderedSource, ...orderedTests, ...orderedGenerated].flatMap((path) =>
    byPath.get(path)!,
  );
}

/** Where each file, and each directory (with a trailing slash), first appears in `paths`. */
export function diffFileTreePositions(paths: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  paths.forEach((path, index) => {
    positions.set(path, index);
    let directory = "";
    for (const segment of path.split("/").slice(0, -1)) {
      directory += `${segment}/`;
      if (!positions.has(directory)) positions.set(directory, index);
    }
  });
  return positions;
}

function orderLikeTree<F>(files: ReadonlyArray<F>, pathOf: (file: F) => string): ReadonlyArray<F> {
  const paths = files.map(pathOf);
  const positions = diffFileTreePositions(paths);
  const keys = paths.map((path) => {
    const key: number[] = [];
    let directory = "";
    for (const segment of path.split("/").slice(0, -1)) {
      directory += `${segment}/`;
      key.push(positions.get(directory)!);
    }
    key.push(positions.get(path)!);
    return key;
  });
  return files
    .map((file, index) => ({ file, key: keys[index]! }))
    .sort((left, right) => {
      const length = Math.min(left.key.length, right.key.length);
      for (let index = 0; index < length; index++) {
        const difference = left.key[index]! - right.key[index]!;
        if (difference !== 0) return difference;
      }
      return left.key.length - right.key.length;
    })
    .map(({ file }) => file);
}

/**
 * Review order shared by every client: dependencies before dependents, tests after their source,
 * generated files last, then regrouped so each directory stays contiguous and a file tree built
 * from `diffFileTreePositions` lists files in the same order.
 */
export function orderDiffFilesForReview<F extends OrderableDiffFile>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  return orderLikeTree(orderByImportsAndTier(files, pathOf), pathOf);
}
