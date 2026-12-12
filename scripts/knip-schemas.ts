// oxlint-disable effecttsgo/node-builtin-import -- Knip preprocessors resolve paths synchronously.
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { Preprocessor } from "knip";
// TypeScript 7 exposes its checker only through this API, which drives the native compiler.
import { API, isStringLiteralType, SymbolFlags } from "typescript-native/unstable/sync";

const schemaTypeId = "~effect/Schema/Schema";

// Repo-relative with "/" on every platform.
const repoPath = (cwd: string, file: string) =>
  NodePath.relative(cwd, NodePath.resolve(cwd, file)).split(NodePath.sep).join("/");

// Returns, per tsconfig project, each file with those of its names that are Effect schemas, and
// every file outside node_modules that the project loaded to decide it. Only the names the issues
// mention are checked: inferring the type of every export costs seconds.
function findSchemas(cwd: string, files: ReadonlyMap<string, ReadonlySet<string>>) {
  const api = new API();
  try {
    // Each open file loads the tsconfig project that contains it, or an inferred one.
    const snapshot = api.updateSnapshot({
      openFiles: [...files.keys()].map((filePath) => NodePath.resolve(cwd, filePath)),
    });
    const projects = new Map<
      string,
      { sources: Array<string>; files: Array<readonly [string, ReadonlyArray<string>]> }
    >();
    for (const [filePath, names] of files) {
      const file = NodePath.resolve(cwd, filePath);
      const project = snapshot.getDefaultProjectForFile(file);
      if (!project) continue;
      const { checker } = project;
      const source = project.program.getSourceFile(file);
      const module = source && checker.getSymbolAtLocation(source);
      if (!source || !module) continue;
      const schemas = checker
        .getExportsOfModule(module)
        .filter((symbol) => names.has(symbol.name))
        .filter((symbol) => {
          const exported =
            symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
          const target =
            exported.flags & SymbolFlags.Value
              ? exported
              : checker.resolveName(symbol.name, SymbolFlags.Value, source, false);
          const type = target && checker.getTypeOfSymbol(target);
          const marker = type && checker.getPropertyOfType(type, schemaTypeId);
          const markerType = marker && checker.getTypeOfSymbol(marker);
          return (
            markerType !== undefined &&
            isStringLiteralType(markerType) &&
            markerType.value === schemaTypeId
          );
        })
        .map((symbol) => symbol.name);
      let result = projects.get(project.id);
      if (!result) {
        result = {
          sources: project.program
            .getSourceFileNames()
            .filter((name) => !name.includes("/node_modules/"))
            .map((name) => repoPath(cwd, name)),
          files: [],
        };
        projects.set(project.id, result);
      }
      result.files.push([filePath, schemas]);
    }
    return [...projects.values()];
  } finally {
    api.close();
  }
}

// knip-check.ts passes these; plain `knip` passes none and runs uncached.
const PreprocessorOptions = Schema.Struct({
  // Unused exports are reported in these workspaces only.
  exportWorkspaces: Schema.optional(Schema.Array(Schema.String)),
  // Where schema verdicts are kept between runs.
  verdicts: Schema.optional(Schema.String),
});
const decodeOptions = Schema.decodeUnknownEffect(Schema.fromJsonString(PreprocessorOptions));

// One type check's verdicts: whether each export name it was asked about is a
// schema, with the hash of every file it loaded. They hold while those files
// are unchanged; knip-check.ts discards the cache when resolution, a tsconfig
// or an installed package changes.
const Verdicts = Schema.Array(
  Schema.Struct({
    sources: Schema.Record(Schema.String, Schema.String),
    files: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
  }),
);
const VerdictsJson = Schema.fromJsonString(Verdicts);
const decodeVerdicts = Schema.decodeUnknownEffect(VerdictsJson);
const encodeVerdicts = Schema.encodeEffect(VerdictsJson);

const EXPORT_CATEGORIES = [
  "exports",
  "nsExports",
  "types",
  "nsTypes",
  "enumMembers",
  "namespaceMembers",
  "duplicates",
] as const;

// Drops unused-export issues whose every symbol is an Effect schema.
const dropSchemas = Effect.fn("knipSchemas.dropSchemas")(function* (
  options: Parameters<Preprocessor>[0],
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const { exportWorkspaces, verdicts: verdictsPath } = options.preprocessorOptions
    ? yield* decodeOptions(options.preprocessorOptions)
    : {};

  if (exportWorkspaces) {
    for (const category of EXPORT_CATEGORIES) {
      for (const [filePath, issues] of Object.entries(options.issues[category])) {
        const file = repoPath(options.cwd, filePath);
        if (exportWorkspaces.some((dir) => file.startsWith(`${dir}/`))) continue;
        options.counters[category] -= Object.keys(issues).length;
        delete options.issues[category][filePath];
      }
    }
  }

  const categories = ["exports", "nsExports", "duplicates"] as const;
  const files = new Map<string, Set<string>>();
  for (const category of categories) {
    for (const [filePath, issues] of Object.entries(options.issues[category])) {
      if (Object.keys(issues).length === 0) continue;
      const names = files.get(filePath) ?? new Set<string>();
      for (const issue of Object.values(issues)) {
        for (const { symbol } of issue.symbols ?? [{ symbol: issue.symbol }]) names.add(symbol);
      }
      files.set(filePath, names);
    }
  }
  if (files.size === 0) return options;

  const hashes = new Map<string, string>();
  const hashAll = (paths: ReadonlyArray<string>) =>
    Effect.forEach(
      [...new Set(paths)].filter((file) => !hashes.has(file)),
      (file) =>
        fs.readFile(NodePath.resolve(options.cwd, file)).pipe(
          Effect.flatMap((bytes) => digest.digestHex(Digest.sha256, bytes)),
          Effect.orElseSucceed(() => "missing"),
          Effect.map((hash) => hashes.set(file, hash)),
        ),
      { concurrency: 32, discard: true },
    );

  // An unreadable or malformed cache is the same as none.
  const stored = verdictsPath
    ? yield* fs.readFileString(verdictsPath).pipe(
        Effect.flatMap(decodeVerdicts),
        Effect.orElseSucceed(() => []),
      )
    : [];
  yield* hashAll(stored.flatMap((verdict) => Object.keys(verdict.sources)));
  const kept = stored
    .filter((verdict) =>
      Object.entries(verdict.sources).every(([file, hash]) => hashes.get(file) === hash),
    )
    .map((verdict) => ({ sources: verdict.sources, files: { ...verdict.files } }));

  const schemas: Array<readonly [string, ReadonlyArray<string>]> = [];
  const unknown = new Map<string, Set<string>>();
  for (const [filePath, names] of files) {
    const key = repoPath(options.cwd, filePath);
    const known = kept.find(
      (verdict) =>
        Object.hasOwn(verdict.files, key) &&
        [...names].every((name) => Object.hasOwn(verdict.files[key]!, name)),
    )?.files[key];
    if (known) schemas.push([filePath, [...names].filter((name) => known[name])]);
    else unknown.set(filePath, names);
  }

  if (unknown.size > 0) {
    const results = findSchemas(options.cwd, unknown);
    yield* hashAll(results.flatMap((result) => result.sources));
    for (const result of results) {
      schemas.push(...result.files);
      const verdictFiles: Record<string, Record<string, boolean>> = {};
      for (const [filePath, found] of result.files) {
        const key = repoPath(options.cwd, filePath);
        // The new verdict replaces whatever an older check recorded for this file.
        for (const verdict of kept) delete verdict.files[key];
        const names = [...(unknown.get(filePath) ?? [])];
        verdictFiles[key] = Object.fromEntries(names.map((name) => [name, found.includes(name)]));
      }
      kept.push({
        sources: Object.fromEntries(result.sources.map((file) => [file, hashes.get(file)!])),
        files: verdictFiles,
      });
    }
  }
  if (verdictsPath && (unknown.size > 0 || kept.length !== stored.length)) {
    // Renamed into place so a concurrent run never reads half a file. The
    // cache only saves time, so failing to write it must not fail the check.
    yield* Effect.gen(function* () {
      const directory = NodePath.dirname(verdictsPath);
      yield* fs.makeDirectory(directory, { recursive: true });
      const temp = NodePath.join(yield* fs.makeTempDirectoryScoped({ directory }), "schemas.json");
      yield* fs.writeFileString(
        temp,
        yield* encodeVerdicts(kept.filter((verdict) => Object.keys(verdict.files).length > 0)),
      );
      yield* fs.rename(temp, verdictsPath);
    }).pipe(Effect.scoped, Effect.ignore);
  }

  for (const [filePath, names] of schemas) {
    for (const category of categories) {
      const issues = options.issues[category][filePath];
      if (!issues) continue;
      for (const [key, issue] of Object.entries(issues)) {
        const symbols = issue.symbols ?? [{ symbol: issue.symbol }];
        if (symbols.length > 0 && symbols.every(({ symbol }) => names.includes(symbol))) {
          delete issues[key];
          options.counters[category]--;
        }
      }
      if (Object.keys(issues).length === 0) delete options.issues[category][filePath];
    }
  }
  return options;
});

const preprocess = (options: Parameters<Preprocessor>[0]) =>
  Effect.runPromise(
    dropSchemas(options).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

export default preprocess;
