// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone git sync CLI runs synchronously outside Effect
// Merges everything new in t3code (the `upstream` remote) into Onicode in one go.
// See docs/operations/upstream-sync.md. A plain `git merge upstream/main` conflicts everywhere
// because Onicode renamed the code, so this renames upstream's side first.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

// The rebrand's own rules, so upstream text lines up with ours. Protected spans stay verbatim.
const PROTECT =
  /[Tt]3[ _-]?[Cc]onnect|T3CONNECT|T3_CONNECT|[Tt]3[ _.-]?[Cc]hat|T3CHAT|T3_CHAT|pingdotgg\/(?:t3code|audio\.cpp|pierre|enriched-markdown|react-native-screens)|\bt3-20\d\d\.\d+\.\d+|-t3\.\d+|t3\.codes|T3 Tools Inc\.?/g;
const unescaped = (source: string) => new RegExp(String.raw`(?<!(?<!\\)\\(?:\\\\)*)` + source, "g");
const afterEscape = (source: string) =>
  new RegExp(String.raw`(?<=(?<!\\)(?:\\\\)*\\[nrt])` + source, "g");
const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\w.])com\.t3tools\.t3code/g, "dev.aislopware.onicode"],
  [/(?<![\w.])com\/t3tools\/t3code/g, "dev/aislopware/onicode"],
  [/(?<![\w.])com\.t3tools\.T3Code/g, "dev.onicode.Onicode"],
  [/(?<![\w.])com\.t3tools\./g, "dev.onicode."],
  [/(?<![\w.])com\/t3tools\//g, "dev/onicode/"],
  [/@t3tools\//g, "@onicode/"],
  [/T3CODE_/g, "ONICODE_"],
  [/\bT3_(?=[A-Z0-9])/g, "ONICODE_"],
  [/T3[ -]Code/g, "Onicode"],
  [/t3-code/g, "onicode"],
  [/T3Code/g, "Onicode"],
  [/t3code/g, "onicode"],
  [/T3CODE/g, "ONICODE"],
  [/t3Code/g, "onicode"],
  [/T3Tools/g, "Onicode"],
  [/t3tools/g, "onicode"],
  [/(?<=_)t3_code(?=_)/g, "onicode"],
  [/(?<=_)T3(?=[A-Z_])/g, "ONI"],
  [/(?<=_)t3(?=[A-Za-z_/-])/g, "oni"],
  [/(?<=_)t3\b/g, "onicode"],
  // String escapes like `\nT3.workflow` put a lowercase escape letter right before `T3`.
  [afterEscape(String.raw`T3_(?=[A-Z0-9])`), "ONICODE_"],
  [afterEscape(String.raw`T3(?=[A-Z][a-z])`), "Oni"],
  [afterEscape(String.raw`T3(?=[A-Z])`), "ONI"],
  [afterEscape(String.raw`T3\b`), "Onicode"],
  [/(?<=[a-z])T3(?=[A-Z]|\b)/g, "Oni"],
  [/\bT3(?=[A-Z][a-z])/g, "Oni"],
  [/\bT3(?=[A-Z])/g, "ONI"],
  // An odd run of backslashes before it makes the t an escape, as in `\t3`.
  [unescaped(String.raw`\bt3(?=[A-Z])`), "oni"],
  [/(?<=\\[nrt])t3(?=[A-Z])/g, "oni"],
  [unescaped(String.raw`\bt3(?=[a-z])`), "oni"],
  [unescaped(String.raw`\bt3_`), "oni_"],
  [unescaped(String.raw`\bt3-`), "oni-"],
  [unescaped(String.raw`\bt3\b`), "onicode"],
  [/\bT3\b/g, "Onicode"],
];
const REPO_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /https:\/\/t3\.codes\/install\.(sh|ps1)/g,
    "https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.$1",
  ],
  [
    /https:\/\/t3\.codes\/download/g,
    "https://github.com/aislopware/onicode/blob/main/docs/user/install.md",
  ],
  [/pingdotgg\/t3code/g, "aislopware/onicode"],
  [/PingDotGG\/(?:T3Code|T3code|Onicode)/g, "AislopWare/OniCode"],
  [/codething-mvp/g, "sample-app"],
  [/\bpingdotgg\b/g, "aislopware"],
  [/([A-Za-z0-9._-]+)@t3\.codes/g, "$1@onicode.dev"],
  [/https:\/\/t3\.codes(?![A-Za-z0-9./-])/g, "https://github.com/aislopware/onicode"],
];

const applyRules = (text: string, rules: ReadonlyArray<readonly [RegExp, string]>) =>
  rules.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);

const rebrand = (text: string) => {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(PROTECT)) {
    out += applyRules(text.slice(last, match.index), RULES) + match[0];
    last = match.index + match[0].length;
  }
  return out + applyRules(text.slice(last), RULES);
};

const translateAll = (text: string) => applyRules(rebrand(text), REPO_RULES);
// Upstream issue, PR and commit references keep pointing upstream, except in tests, whose
// fixtures pair them with repository names and queries the rules translate.
const UPSTREAM_REF =
  /(pingdotgg\/t3code)(?=#\d|\/(?:(?:pull|issues|discussions)\/\d|commit\/[0-9a-f]))/i;
const isTestFile = (path: string) => /\.test\.[^/]+$/.test(path);

export const translateText = (text: string, path = "") =>
  isTestFile(path)
    ? translateAll(text)
    : text
        .split(UPSTREAM_REF)
        .map((part, index) => (index % 2 === 1 ? part : translateAll(part)))
        .join("");
export const translatePath = (path: string) => path.split("/").map(rebrand).join("/");

// Paths are literal: a name like `src/[id].tsx` must not match `src/i.tsx`.

const STATE = "scripts/upstream-sync.json";
const FORK_TESTS = "scripts/onicode-tests.txt";
const MIGRATIONS = "apps/server/src/persistence/Migrations.ts";
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const LOCALE_FILE = /^(apps\/[^/]+)\/src\/i18n\/translations\/([^/]+)\.json$/;

// Written by a tool from the merged source instead of merged as text.
const isGenerated = (path: string) =>
  path === "pnpm-lock.yaml" ||
  path === "packages/shared/src/htmlRender/assets.generated.ts" ||
  LOCALE_FILE.test(path);

const run = (command: string, args: ReadonlyArray<string>, input?: string | Buffer) =>
  NodeChildProcess.execFileSync(command, args, {
    cwd: repoRoot,
    input,
    maxBuffer: 2 ** 31 - 1,
    stdio: ["pipe", "pipe", "inherit"],
  });
const git = (...args: ReadonlyArray<string>) => run("git", args).toString("utf8").trim();
const gitList = (...args: ReadonlyArray<string>) =>
  run("git", args).toString("utf8").split("\0").filter(Boolean);
const show = (command: string, args: ReadonlyArray<string>, cwd = repoRoot) =>
  NodeChildProcess.execFileSync(command, args, { cwd, stdio: "inherit" });
const absolute = (path: string) => NodePath.join(repoRoot, path);

interface TreeFile {
  readonly mode: string;
  readonly oid: string;
}
const readTree = (rev: string) =>
  new Map<string, TreeFile>(
    gitList("ls-tree", "-rz", rev).map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      const [mode = "", , oid = ""] = meta.split(" ");
      return [path, { mode, oid }];
    }),
  );

const readBlobs = (oids: Iterable<string>) => {
  const wanted = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (wanted.length === 0) return blobs;
  const raw = run("git", ["cat-file", "--batch"], `${wanted.join("\n")}\n`);
  let offset = 0;
  for (const oid of wanted) {
    const newline = raw.indexOf(10, offset);
    const size = Number(raw.subarray(offset, newline).toString("utf8").split(" ")[2]);
    blobs.set(oid, raw.subarray(newline + 1, newline + 1 + size));
    offset = newline + size + 2;
  }
  return blobs;
};

// A conflict resolved once is resolved the same way when it comes back.
const MERGE_OPTIONS = [
  "merge.directoryRenames=false",
  "merge.conflictStyle=zdiff3",
  "rerere.enabled=true",
  "rerere.autoUpdate=true",
].flatMap((option) => ["-c", option]);

const isBinary = (data: Buffer) => data.subarray(0, 8192).includes(0);

interface Content {
  readonly path: string;
  readonly mode: string;
  readonly data: Buffer;
}

/** Upstream's version of a file in Onicode's names. A symlink's blob is a path, not text. */
const translateFile = (path: string, mode: string, data: Buffer): Content => ({
  path: translatePath(path),
  mode,
  data:
    mode === "120000"
      ? Buffer.from(translatePath(data.toString("utf8")))
      : isBinary(data)
        ? data
        : Buffer.from(translateText(data.toString("utf8"), path)),
});

/** Formats the files a rename changed: shorter names make lines fit that did not before. */
const format = (files: ReadonlyArray<Content>, original: (index: number) => Buffer) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(repoRoot, ".upstream-sync-"));
  try {
    const written = files.flatMap((file, index) => {
      if (file.mode === "120000" || isBinary(file.data) || file.data.equals(original(index)))
        return [];
      const target = NodePath.join(directory, String(index), file.path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, file.data);
      return [[index, target] as const];
    });
    if (written.length === 0) return files;
    run("vp", [
      "fmt",
      "--no-error-on-unmatched-pattern",
      "--ignore-path=/dev/null",
      NodePath.relative(repoRoot, directory),
    ]);
    const formatted = new Map(
      written.map(([index, target]) => [index, NodeFS.readFileSync(target)] as const),
    );
    return files.map((file, index) => ({ ...file, data: formatted.get(index) ?? file.data }));
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

const MIGRATION_ENTRY =
  /\[\s*(\d+),\s*"(\w+)",\s*\(\)\s*=>\s*import\(\s*"\.\/Migrations\/[^"]+"\s*\),?\s*\],?/g;
const MIGRATION_LIST = /(const migrationEntries = \[\n)([\s\S]*?)(\] as const;)/;
const LONG_MIGRATIONS = /(LONG_MIGRATION_IDS[^[]*\(\[)([\s\S]*?)(\]\))/;

const migrationIds = (registry: string) =>
  new Map(
    [...registry.matchAll(MIGRATION_ENTRY)].map(([, id, name]) => [name!, Number(id)] as const),
  );
const numbers = (text: string) => (text.match(/\d+/g) ?? []).map(Number);
const migrationFile = (id: number, name: string) => `${String(id).padStart(3, "0")}_${name}`;

/**
 * Onicode numbered its migrations apart from upstream, and installed databases skip any id below
 * the highest they recorded. So a migration Onicode already has keeps its id, found by name, and a
 * new one takes the next free id.
 */
export const renumberMigrations = (ours: string, before: string, after: string) => {
  const ourIds = migrationIds(ours);
  const known = migrationIds(before);
  const ids = new Map(ourIds);
  const idByUpstream = new Map<number, number>();
  let head = Math.max(...ourIds.values());
  const added: Array<string> = [];
  for (const [name, upstreamId] of [...migrationIds(after)].sort((a, b) => a[1] - b[1])) {
    if (!ids.has(name) && !known.has(name)) {
      ids.set(name, ++head);
      added.push(
        `  [${head}, "${name}", () => import("./Migrations/${migrationFile(head, name)}.ts")],\n`,
      );
    }
    const id = ids.get(name);
    if (id !== undefined) idByUpstream.set(upstreamId, id);
  }
  const ourHead = Math.max(...ourIds.values());
  const ourList = MIGRATION_LIST.exec(ours)![2]!;
  const ourLong = LONG_MIGRATIONS.exec(ours)![2]!;
  const wasLong = new Set(numbers(LONG_MIGRATIONS.exec(before)![2]!));
  const newLong = numbers(LONG_MIGRATIONS.exec(after)![2]!)
    .filter((id) => !wasLong.has(id))
    .flatMap((id) => idByUpstream.get(id) ?? []);
  const registry = (text: string, list: string, long: string) =>
    text
      .replace(MIGRATION_LIST, (_match, open, _list, close) => open + list + close)
      .replace(LONG_MIGRATIONS, (_match, open, _long, close) => open + long + close);
  return {
    before: registry(before, ourList, ourLong),
    after: registry(
      after,
      ourList + added.join(""),
      newLong.length === 0
        ? ourLong
        : `${ourLong.trimEnd().replace(/,?$/, ",")} ${newLong.join(", ")},\n`,
    ),
    path: (path: string) =>
      path.replace(/(\/Migrations\/)\d+_(\w+)/, (match, directory, name) => {
        const id = ids.get(name);
        return id === undefined ? match : `${directory}${migrationFile(id, name)}`;
      }),
    /** The numbers other files use: imports, `[id, "Name"]` rows, and how far a test migrates. */
    text: (text: string) =>
      text
        .replace(/(?<![\w])\d{3}_([A-Z]\w+)/g, (match, name) => {
          const id = ids.get(name);
          return id === undefined ? match : migrationFile(id, name);
        })
        .replace(/\[(\d+), "(\w+)"\]/g, (match, _id, name) => {
          const id = ids.get(name);
          return id === undefined ? match : `[${id}, "${name}"]`;
        })
        .replace(/(toMigrationInclusive: )(\d+)/g, (_match, label, upstreamId) => {
          // Stopping right before a new migration must include Onicode's own ones too.
          const next = idByUpstream.get(Number(upstreamId) + 1);
          const id = idByUpstream.get(Number(upstreamId)) ?? Number(upstreamId);
          return label + (next !== undefined && next > ourHead ? next - 1 : id);
        }),
  };
};

type Json = { readonly [key: string]: unknown };
const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies upstream's changes to a package.json key by key, so a version bump next to a dependency
 * Onicode dropped is no conflict. What Onicode removed stays removed, and Onicode keeps its own
 * version, name, and scripts where both sides changed them.
 */
export const mergeManifest = (ours: Json, before: Json, after: Json, scope = ""): Json => {
  const merged = Object.entries(ours).flatMap(([key, mine]): Array<[string, unknown]> => {
    const old = before[key];
    const theirs = after[key];
    if (sameJson(old, theirs)) return [[key, mine]];
    if (isJson(mine) && isJson(theirs))
      return [[key, mergeManifest(mine, isJson(old) ? old : {}, theirs, key)]];
    const keepsOurs =
      (scope === "" && key === "version") ||
      (!/dependencies$/i.test(scope) && !sameJson(mine, old)) ||
      String(mine).startsWith("workspace:");
    if (keepsOurs) return [[key, mine]];
    return theirs === undefined ? [] : [[key, theirs]];
  });
  const keys = Object.keys(after);
  for (const [index, key] of keys.entries()) {
    if (key in ours || key in before) continue;
    const previous = merged.findIndex(([name]) => name === keys[index - 1]);
    merged.splice(previous === -1 ? merged.length : previous + 1, 0, [key, after[key]]);
  }
  return Object.fromEntries(merged);
};

const parentsOf = function* (path: string) {
  let parent = NodePath.posix.dirname(path);
  while (parent !== ".") {
    yield parent;
    parent = NodePath.posix.dirname(parent);
  }
};
const directoriesOf = (paths: Iterable<string>) => {
  const directories = new Set<string>();
  for (const path of paths) for (const parent of parentsOf(path)) directories.add(parent);
  return directories;
};

/** Whether a new upstream file belongs to a folder Onicode removed. */
export const inRemovedFolder = (
  path: string,
  upstreamFolders: ReadonlySet<string>,
  ourFolders: ReadonlySet<string>,
) => {
  for (const parent of parentsOf(path))
    if (upstreamFolders.has(parent)) return !ourFolders.has(parent);
  return false;
};

/** Commits upstream's files before and after the change, in Onicode's names, for git to merge. */
const commitTrees = (before: ReadonlyArray<Content>, after: ReadonlyArray<Content>) => {
  const chunks: Array<Buffer> = [];
  const commit = (ref: string, files: ReadonlyArray<Content>, parent?: string) => {
    chunks.push(
      Buffer.from(
        `commit ${ref}\ncommitter upstream-sync <upstream-sync@localhost> 0 +0000\ndata 0\n` +
          (parent === undefined ? "" : `from ${parent}\n`) +
          "deleteall\n",
      ),
    );
    for (const { path, mode, data } of files)
      chunks.push(
        Buffer.from(`M ${mode} inline ${JSON.stringify(path)}\ndata ${data.length}\n`),
        data,
        Buffer.from("\n"),
      );
  };
  commit("refs/upstream-sync/before", before);
  commit("refs/upstream-sync/after", after, "refs/upstream-sync/before");
  run("git", ["fast-import", "--quiet", "--force"], Buffer.concat(chunks));
};

/** Builds both sides of the merge and returns the changed files Onicode does not have. */
const prepare = (from: string, to: string) => {
  const ours = readTree("HEAD");
  const upstreamBefore = readTree(from);
  const upstreamAfter = readTree(to);
  const [ourRegistry, registryBefore, registryAfter] = [
    ours.get(MIGRATIONS)!.oid,
    upstreamBefore.get(MIGRATIONS)!.oid,
    upstreamAfter.get(MIGRATIONS)!.oid,
  ];
  const registries = readBlobs([ourRegistry, registryBefore, registryAfter]);
  const migrations = renumberMigrations(
    registries.get(ourRegistry)!.toString("utf8"),
    translateText(registries.get(registryBefore)!.toString("utf8")),
    translateText(registries.get(registryAfter)!.toString("utf8")),
  );
  const ourPath = (path: string) => migrations.path(translatePath(path));
  const upstreamFolders = directoriesOf([...upstreamBefore.keys()].map(ourPath));
  const ourFolders = directoriesOf(ours.keys());

  const missing: Array<string> = [];
  const sides: Record<"before" | "after", Array<{ path: string } & TreeFile>> = {
    before: [],
    after: [],
  };
  const fields = gitList("diff-tree", "-r", "-M", "-z", "--name-status", from, to);
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]!;
    const source = fields[index++]!;
    const target = status.startsWith("R") ? fields[index++]! : source;
    const existed = status !== "A";
    const here = ourPath(source);
    if (isGenerated(here)) continue;
    if (existed ? !ours.has(here) : inRemovedFolder(here, upstreamFolders, ourFolders)) {
      if (!inRemovedFolder(here, upstreamFolders, ourFolders)) missing.push(here);
      continue;
    }
    if (existed) sides.before.push({ path: source, ...upstreamBefore.get(source)! });
    if (status !== "D") sides.after.push({ path: target, ...upstreamAfter.get(target)! });
  }

  const all = [...sides.before, ...sides.after];
  const isManifest = (path: string) => /(^|\/)package\.json$/.test(path);
  const blobs = readBlobs(
    all.flatMap(({ path, oid }) => [
      oid,
      ...(isManifest(path) ? [upstreamBefore, ours].map((tree) => tree.get(path)?.oid ?? oid) : []),
    ]),
  );
  const original = (index: number) => blobs.get(all[index]!.oid)!;
  const renamed = all.map(({ path, mode, oid }, index): Content => {
    const file = translateFile(path, mode, original(index));
    const text = (value: string): Content => ({
      ...file,
      path: migrations.path(file.path),
      data: Buffer.from(value),
    });
    const isBefore = index < sides.before.length;
    if (file.path === MIGRATIONS) return text(isBefore ? migrations.before : migrations.after);
    if (file.path.startsWith("apps/server/src/persistence/") && !isBinary(file.data))
      return text(migrations.text(file.data.toString("utf8")));
    const [oldManifest, ourManifest] = [upstreamBefore, ours].map((tree) => tree.get(path)?.oid);
    if (isManifest(path) && oldManifest !== undefined && ourManifest !== undefined) {
      const mine = blobs.get(ourManifest)!.toString("utf8");
      if (isBefore) return text(mine);
      const parse = (id: string) =>
        JSON.parse(translateText(blobs.get(id)!.toString("utf8"))) as Json;
      const merged = mergeManifest(JSON.parse(mine) as Json, parse(oldManifest), parse(oid));
      return text(`${JSON.stringify(merged, null, 2)}\n`);
    }
    return file;
  });
  const formatted = format(renamed, original);
  commitTrees(formatted.slice(0, sides.before.length), formatted.slice(sides.before.length));
  return missing;
};

const parseCatalog = (text: string) => JSON.parse(text) as Json;

/**
 * A catalog key is a hash of the English text, so renaming the brand in the text moves the key.
 * Each key of the regenerated English catalog takes Onicode's translation, or upstream's for the
 * same text, or upstream's newer one where Onicode never changed it.
 */
export const mergeCatalog = (input: {
  readonly english: Json;
  readonly ours: Json;
  readonly before: Json;
  readonly after: Json;
  readonly upstreamEnglish: Json;
}) => {
  const byText = new Map(
    Object.entries(input.upstreamEnglish).map(([key, text]) => [JSON.stringify(text), key]),
  );
  const untranslated: Array<string> = [];
  const translate = (key: string) => {
    const text = input.english[key];
    const upstreamKey = key in input.after ? key : byText.get(JSON.stringify(text));
    const theirs = upstreamKey === undefined ? undefined : input.after[upstreamKey];
    const mine = input.ours[key];
    if (mine !== undefined)
      return theirs !== undefined && sameJson(mine, input.before[upstreamKey!]) ? theirs : mine;
    if (theirs === undefined) untranslated.push(key);
    return theirs ?? text;
  };
  // Keep the file's own order, so only new and changed strings show in the diff.
  const order = Object.keys(input.ours).filter((key) => key in input.english);
  const keys = Object.keys(input.english);
  for (const [index, key] of keys.entries())
    if (!(key in input.ours)) order.splice(order.indexOf(keys[index - 1] ?? "") + 1, 0, key);
  const merged = Object.fromEntries(order.map((key) => [key, translate(key)]));
  return { merged, untranslated };
};

const mergeCatalogs = (from: string, to: string) => {
  const upstreamPaths = [...readTree(to).keys()].filter((path) =>
    NodeFS.existsSync(absolute(path)) ? LOCALE_FILE.test(path) : false,
  );
  const catalogAt = (rev: string, path: string) =>
    parseCatalog(translateText(git("show", `${rev}:${path}`)));
  for (const app of new Set(upstreamPaths.map((path) => LOCALE_FILE.exec(path)![1]!))) {
    const changed = upstreamPaths.filter((path) => path.startsWith(`${app}/`));
    const ours = new Map(
      changed.map((path) => [path, parseCatalog(NodeFS.readFileSync(absolute(path), "utf8"))]),
    );
    show("vp", ["run", "i18n:generate"], absolute(app));
    const englishPath = `${app}/src/i18n/translations/en.json`;
    const english = parseCatalog(NodeFS.readFileSync(absolute(englishPath), "utf8"));
    const upstreamEnglish = catalogAt(to, englishPath);
    for (const path of changed) {
      if (path === englishPath) continue;
      const { merged, untranslated } = mergeCatalog({
        english,
        ours: ours.get(path)!,
        before: catalogAt(from, path),
        after: catalogAt(to, path),
        upstreamEnglish,
      });
      NodeFS.writeFileSync(absolute(path), `${JSON.stringify(merged, null, 2)}\n`);
      if (untranslated.length > 0)
        console.log(`${path}: ${untranslated.length} string(s) stay in English`);
    }
  }
};

/** The tests Onicode added or changed. t3code already ran the others on the same code. */
const listForkTests = (to: string) => {
  const upstream = [...readTree(to)].filter(([path]) => TEST_FILE.test(path));
  const blobs = readBlobs(upstream.map(([, { oid }]) => oid));
  const files = upstream.map(([path, { mode, oid }]) => translateFile(path, mode, blobs.get(oid)!));
  const present = files.flatMap((file, index) =>
    NodeFS.existsSync(absolute(file.path)) ? [{ file, oid: upstream[index]![1].oid }] : [],
  );
  const formatted = format(
    present.map(({ file }) => file),
    (index) => blobs.get(present[index]!.oid)!,
  );
  const unchanged = new Set(
    formatted
      .filter(({ path, data }) => data.equals(NodeFS.readFileSync(absolute(path))))
      .map(({ path }) => path),
  );
  return gitList("ls-files", "-z").filter(
    (path) =>
      TEST_FILE.test(path) &&
      !path.startsWith(".repos/") &&
      !unchanged.has(path) &&
      NodeFS.existsSync(absolute(path)),
  );
};

const readState = (text: string) => (JSON.parse(text) as { readonly synced: string }).synced;

const finish = (openPullRequest: boolean) => {
  if (git("diff", "--name-only", "--diff-filter=U") !== "")
    throw new Error("Resolve the conflicts and `git add` them first.");
  const from = readState(git("show", `HEAD:${STATE}`));
  const to = readState(NodeFS.readFileSync(absolute(STATE), "utf8"));
  if (from === to) throw new Error("No sync in progress.");
  show("vp", ["install", "--no-frozen-lockfile"]);
  mergeCatalogs(from, to);
  show("vp", ["run", "html-render:generate"]);
  git("add", "-A");
  NodeFS.writeFileSync(absolute(FORK_TESTS), `${listForkTests(to).join("\n")}\n`);
  git("add", "-A");

  const leftovers = git("diff", "--cached", "-U0", "HEAD", "--", ":!*/i18n/translations/*")
    .split("\n")
    .filter((line) =>
      /^\+(?!\+\+).*(?:(?:^|[^A-Za-z0-9\\])[Tt]3(?:[^0-9]|$)|pingdotgg)/.test(line),
    );
  if (leftovers.length > 0)
    console.log(`\nAdded lines that still name T3:\n${leftovers.slice(0, 20).join("\n")}\n`);

  const count = git("rev-list", "--count", "--no-merges", `${from}..${to}`);
  const title = `chore: sync t3code to ${to.slice(0, 10)}`;
  const body =
    `Merges ${count} t3code commits.\n\n` +
    `https://github.com/pingdotgg/t3code/compare/${from.slice(0, 10)}...${to.slice(0, 10)}`;
  show("git", ["commit", "-q", "-m", title, "-m", body]);
  console.log(`Committed: ${title} (${count} commits)`);
  if (!openPullRequest) return;
  const branch = git("branch", "--show-current");
  show("git", ["push", "-u", "origin", branch]);
  show("gh", ["pr", "create", "--title", title, "--body", body, "--head", branch]);
  show("gh", ["pr", "merge", "--auto", "--merge", branch]);
};

/** Takes upstream's edits to a document, and Onicode's wording where both rewrote the same lines. */
const keepOurWording = (paths: ReadonlyArray<string>) => {
  for (const path of paths) {
    if (!/\.mdx?$/.test(path) || git("ls-files", "-u", "--", path).split("\n").length !== 3)
      continue;
    const directory = NodeFS.mkdtempSync(NodePath.join(repoRoot, ".upstream-sync-"));
    const [ours, before, theirs] = [2, 1, 3].map((stage) => {
      const file = NodePath.join(directory, String(stage));
      NodeFS.writeFileSync(file, run("git", ["show", `:${stage}:${path}`]));
      return file;
    });
    NodeFS.writeFileSync(
      absolute(path),
      run("git", ["merge-file", "-p", "--ours", ours!, before!, theirs!]),
    );
    NodeFS.rmSync(directory, { recursive: true, force: true });
    git("add", "--", path);
    console.log(`Kept Onicode's wording where both sides changed ${path}`);
  }
};

const sync = (target: string, openPullRequest: boolean) => {
  if (git("status", "--porcelain") !== "") throw new Error("Commit or stash your changes first.");
  git("fetch", "--quiet", "upstream", "main");
  const from = readState(git("show", `HEAD:${STATE}`));
  const to = git("rev-parse", `${target}^{commit}`);
  if (from === to) {
    console.log("Already up to date with t3code.");
    return;
  }
  const branch = `sync/t3code-${to.slice(0, 10)}`;
  if (git("branch", "--show-current") === "main") show("git", ["switch", "-c", branch]);
  const missing = prepare(from, to);
  if (missing.length > 0)
    console.log(`Left out, Onicode does not have these files:\n  ${missing.join("\n  ")}`);
  const merge = NodeChildProcess.spawnSync(
    "git",
    [...MERGE_OPTIONS, "cherry-pick", "--no-commit", "--allow-empty", "refs/upstream-sync/after"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const unmerged = () => git("diff", "--name-only", "--diff-filter=U");
  // Git also reports failure when it replayed earlier fixes for every conflict, with the result staged.
  if (merge.status !== 0 && git("diff", "--cached", "--name-only") === "")
    throw new Error(merge.stderr);
  keepOurWording(unmerged().split("\n").filter(Boolean));
  const conflicts = unmerged();
  NodeFS.writeFileSync(absolute(STATE), `{ "synced": "${to}" }\n`);
  git("add", STATE);
  if (conflicts !== "") {
    console.log(
      `\nConflicts to resolve:\n${conflicts}\n\nFix them, \`git add\` them, then run:\n` +
        `  node scripts/upstream-sync.ts --continue${openPullRequest ? " --pr" : ""}`,
    );
    process.exitCode = 1;
    return;
  }
  finish(openPullRequest);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const openPullRequest = args.includes("--pr");
  const target = args.find((arg) => !arg.startsWith("--")) ?? "upstream/main";
  if (args.includes("--continue")) finish(openPullRequest);
  else sync(target, openPullRequest);
}
