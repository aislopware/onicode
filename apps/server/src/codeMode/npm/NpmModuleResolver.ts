// @effect-diagnostics nodeBuiltinImport:off -- SRI is a synchronous sha512 over a tarball in memory; rolldown loads through createRequire.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import { oniError, OniError } from "@onicode/contracts";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Rolldown from "rolldown";
import * as Semver from "semver";

import { ServerConfig } from "../../config.ts";
import { canonicalJson, sha256Hex } from "../codeModeHash.ts";
import { NPM_REGISTRY_ORIGIN, SafeHttpFetch } from "../SafeHttpFetch.ts";
import { readNpmTarball, type TarFile } from "./tar.ts";

// rolldown is a CLI runtime external; a single executable loads externals only through require.
const requireExternal = NodeModule.createRequire(import.meta.url);

const NPM_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const NPM_MAX_CLOSURE = 200;
const NPM_RESOLVE_BUDGET_MS = 20_000;
const NPM_LOAD_BUDGET_MS = 60_000;
const NPM_BUNDLE_MAX_BYTES = 4 * 1024 * 1024;
const NPM_TYPES_MAX_BYTES = 4 * 1024 * 1024;
const NPM_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const METADATA_MAX_BYTES = 64 * 1024 * 1024;
const TARBALL_MAX_BYTES = 32 * 1024 * 1024;
const METADATA_TTL_MS = 5 * 60 * 1000;
const METADATA_CACHE_ENTRIES = 256;

/** One member of a resolved closure; the thread's lock is the latest row per name. */
export interface NpmPackage {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
}

/** A script's `import … from "<specifier>"`, split. */
export interface NpmSpecifier {
  readonly specifier: string;
  readonly name: string;
  /** `undefined` for a bare name; an exact version or a range otherwise. */
  readonly range: string | undefined;
  /** `""` or `/sub/path`. */
  readonly subpath: string;
}

export interface NpmResolution {
  /** The whole closure, sorted by name: what the lock rows and the grant hash cover. */
  readonly packages: ReadonlyArray<NpmPackage>;
  /** The packages the script imports: what the card lists. */
  readonly topLevel: ReadonlyArray<NpmPackage>;
  readonly imports: ReadonlyArray<NpmSpecifier & { readonly version: string }>;
  /** Registry facts load needs; never hashed or stored. */
  readonly tarballs: Readonly<Record<string, string>>;
}

export interface NpmLoaded {
  /** Import specifier, as the script wrote it → the bundled ESM the VM's loader serves. */
  readonly modules: Readonly<Record<string, string>>;
  /** Declaration trees for the host type-check, at `node_modules/<name>/<relPath>` (canon 28). */
  readonly dtsFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  /** Imported package names that ship no usable types; they check as `any`. */
  readonly untyped: ReadonlyArray<string>;
}

const NODE_BUILTINS = new Set(NodeModule.builtinModules);

const isNodeBuiltin = (source: string) =>
  source.startsWith("node:") || NODE_BUILTINS.has(source.split("/")[0]!);

const NAME_PART = /^[a-z0-9][a-z0-9._~-]*$/;

/** `name` or `@scope/name`: the names the registry serves and `node_modules/` holds. */
const isNpmName = (name: string) => {
  const parts = name.startsWith("@") ? name.slice(1).split("/") : [name];
  return (
    parts.length === (name.startsWith("@") ? 2 : 1) && parts.every((part) => NAME_PART.test(part))
  );
};

const unavailable = (message: string, data?: Record<string, unknown>) =>
  oniError("unavailable", message, { reason: "package_unavailable", tool: "import", data });
const needsNode = (message: string, data?: Record<string, unknown>) =>
  oniError("invalid_arguments", message, { reason: "package_needs_node", tool: "import", data });
const tooLarge = (message: string, data?: Record<string, unknown>) =>
  oniError("invalid_arguments", message, { reason: "package_too_large", tool: "import", data });

/**
 * `name`, `name@range`, `name/sub`, `name@range/sub`, scoped likewise. Relative, absolute and URL
 * specifiers, and Node builtins, are refused.
 */
export const parseNpmSpecifier = (specifier: string): NpmSpecifier | OniError => {
  if (isNodeBuiltin(specifier)) {
    return needsNode(`"${specifier}" is a Node built-in; scripts run without Node.`, {
      specifier,
    });
  }
  const scoped = specifier.startsWith("@");
  const parts = specifier.split("/");
  const head = scoped ? parts.slice(0, 2) : parts.slice(0, 1);
  const rest = scoped ? parts.slice(2) : parts.slice(1);
  const last = head[head.length - 1] ?? "";
  const at = last.indexOf("@");
  const base = at === -1 ? last : last.slice(0, at);
  const range = at === -1 ? undefined : last.slice(at + 1);
  const nameParts = scoped ? [head[0]!.slice(1), base] : [base];
  const valid =
    (scoped ? head.length === 2 : head.length === 1) &&
    nameParts.every((part) => NAME_PART.test(part)) &&
    (range === undefined || (range !== "" && Semver.validRange(range) !== null)) &&
    rest.every((segment) => segment !== "" && segment !== "." && segment !== "..");
  if (!valid) {
    return oniError(
      "invalid_arguments",
      `Scripts import npm packages by name ("pkg", "pkg@1.2", "@scope/pkg/sub"); "${specifier}" is not one.`,
      {
        reason: "manifest_rejected",
        tool: "import",
        data: { why: "not_an_npm_specifier", specifier },
      },
    );
  }
  return {
    specifier,
    name: scoped ? `@${nameParts[0]}/${base}` : base,
    range,
    subpath: rest.length === 0 ? "" : `/${rest.join("/")}`,
  };
};

/** The specifier the type-check and the cache see: the version part dropped. */
const npmImportPath = (specifier: NpmSpecifier) => `${specifier.name}${specifier.subpath}`;

const PackumentVersion = Schema.Struct({
  version: Schema.String,
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependenciesMeta: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ optional: Schema.optional(Schema.Boolean) })),
  ),
  dist: Schema.Struct({
    tarball: Schema.String,
    integrity: Schema.optional(Schema.String),
  }),
});
const Packument = Schema.Struct({
  name: Schema.String,
  "dist-tags": Schema.optional(Schema.Record(Schema.String, Schema.String)),
  versions: Schema.Record(Schema.String, Schema.Unknown),
  time: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodePackument = Schema.decodeEffect(Schema.fromJsonString(Packument));

interface VersionFacts {
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly tarball: string;
  readonly integrity: string | undefined;
  readonly publishedAt: number | undefined;
}

interface PackageFacts {
  readonly name: string;
  readonly latest: string | undefined;
  readonly versions: ReadonlyMap<string, VersionFacts>;
}

const decodeVersion = Schema.decodeUnknownOption(PackumentVersion);

const factsFrom = (document: typeof Packument.Type): PackageFacts => {
  const versions = new Map<string, VersionFacts>();
  for (const [version, raw] of Object.entries(document.versions)) {
    const decoded = decodeVersion(raw);
    if (decoded._tag === "None" || Semver.valid(version) === null) continue;
    const entry = decoded.value;
    const optionalPeers = entry.peerDependenciesMeta ?? {};
    const peers = Object.fromEntries(
      Object.entries(entry.peerDependencies ?? {}).filter(
        ([peer]) => optionalPeers[peer]?.optional !== true,
      ),
    );
    const published = Date.parse(document.time?.[version] ?? "");
    versions.set(version, {
      version,
      dependencies: { ...peers, ...entry.dependencies },
      tarball: entry.dist.tarball,
      integrity: entry.dist.integrity,
      // An unreadable time is not a day old: NaN would pass every age check.
      publishedAt: Number.isFinite(published) ? published : undefined,
    });
  }
  return { name: document.name, latest: document["dist-tags"]?.latest, versions };
};

const isExactVersion = (range: string | undefined) =>
  range !== undefined && Semver.valid(range) !== null;

/**
 * Newest version that satisfies every range, published at least 24 h ago, unless a range pins an
 * exact version (any age). A bare name never goes past `latest`.
 */
const pickVersion = (
  facts: PackageFacts,
  ranges: ReadonlyArray<string | undefined>,
  now: number,
): VersionFacts | undefined => {
  const exact = ranges.find(isExactVersion);
  const candidates = [...facts.versions.values()].filter((entry) => {
    if (exact !== undefined) {
      return (
        entry.version === Semver.clean(exact) &&
        ranges.every(
          (range) =>
            range === undefined ||
            range === "*" ||
            range === "latest" ||
            Semver.satisfies(entry.version, range),
        )
      );
    }
    if (entry.publishedAt === undefined || now - entry.publishedAt < NPM_MIN_AGE_MS) return false;
    const bare = ranges.every(
      (range) => range === undefined || range === "*" || range === "latest",
    );
    if (bare && facts.latest !== undefined && Semver.gt(entry.version, facts.latest)) return false;
    return ranges.every((range) =>
      range === undefined || range === "latest"
        ? Semver.prerelease(entry.version) === null
        : Semver.satisfies(entry.version, range),
    );
  });
  return candidates.sort((a, b) => Semver.rcompare(a.version, b.version))[0];
};

const sriMatches = (integrity: string, bytes: Uint8Array) => {
  const sha512 = integrity
    .split(/\s+/)
    .filter((entry) => entry.startsWith("sha512-"))
    .map((entry) => entry.slice("sha512-".length));
  if (sha512.length === 0) return false;
  const actual = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
  return sha512.includes(actual);
};

const packumentUrl = (name: string) =>
  `${NPM_REGISTRY_ORIGIN}/${name.split("/").map(encodeURIComponent).join("%2f").replace(/^%40/, "@")}`;

const closureKey = (packages: ReadonlyArray<NpmPackage>, imports: ReadonlyArray<string>) =>
  sha256Hex(
    canonicalJson({
      packages: packages.map((entry) => [entry.name, entry.version, entry.integrity]),
      imports: [...imports].sort(),
    }),
  );

const DECLARATION = /\.d\.[mc]?ts$/;
const PACKAGE_JSON_TYPE_FIELDS = [
  "name",
  "version",
  "type",
  "main",
  "types",
  "typings",
  "typesVersions",
  "exports",
] as const;

interface CacheManifest {
  readonly modules: Readonly<Record<string, string>>;
  readonly dtsFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  readonly untyped: ReadonlyArray<string>;
}
const CacheManifestJson = Schema.fromJsonString(
  Schema.Struct({
    modules: Schema.Record(Schema.String, Schema.String),
    dtsFiles: Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String })),
    untyped: Schema.Array(Schema.String),
  }),
);
const decodeManifest = Schema.decodeUnknownOption(CacheManifestJson);
const encodeManifest = Schema.encodeEffect(CacheManifestJson);
const isOniError = Schema.is(OniError);
let buildSequence = 0;

export class NpmModuleResolver extends Context.Service<
  NpmModuleResolver,
  {
    /**
     * Resolves the script's imports against the thread's lock (kept when it still satisfies the
     * import), then the registry. Runs at the boundary, before the card, and again at entry.
     */
    readonly resolve: (input: {
      readonly lock: ReadonlyArray<NpmPackage>;
      readonly specifiers: ReadonlyArray<string>;
    }) => Effect.Effect<NpmResolution, OniError>;
    /** Downloads (SRI first), unpacks, bundles and caches the closure; serves the bundles and types. */
    readonly load: (resolution: NpmResolution) => Effect.Effect<NpmLoaded, OniError>;
  }
>()("onicode/codeMode/npm/NpmModuleResolver") {}

const make = Effect.gen(function* () {
  const safe = yield* SafeHttpFetch;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const client = safe.httpClient("npm");
  const cacheRoot = path.join(config.providerStatusCacheDir, "code-mode-npm");
  const metadata = new Map<string, { readonly at: number; readonly facts: PackageFacts }>();
  // One build per closure at a time; evict passes over the folders being built.
  const builds = yield* KeyedLock.make<string>();
  const building = new Set<string>();

  /** The body, or `undefined` once it passes `max`: reading stops there. */
  const readBounded = (response: HttpClientResponse.HttpClientResponse, max: number) =>
    Effect.suspend(() => {
      const chunks: Array<Uint8Array> = [];
      let bytes = 0;
      return response.stream.pipe(
        Stream.takeUntil((chunk) => {
          bytes += chunk.byteLength;
          if (bytes <= max) chunks.push(chunk);
          return bytes > max;
        }),
        Stream.runDrain,
        Effect.map(() => (bytes > max ? undefined : new Uint8Array(Buffer.concat(chunks)))),
      );
    });

  const download = Effect.fn("NpmModuleResolver.download")(function* (url: string, max: number) {
    const response = yield* client.get(url, { headers: { accept: "application/json" } });
    if (response.status !== 200) {
      return yield* unavailable(`${url} answered ${response.status}.`, { url });
    }
    const bytes = yield* readBounded(response, max);
    if (bytes === undefined) return yield* tooLarge(`${url} is larger than ${max} bytes.`, { url });
    return bytes;
  });

  const packageFacts = Effect.fn("NpmModuleResolver.packageFacts")(function* (name: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = metadata.get(name);
    if (cached !== undefined && now - cached.at < METADATA_TTL_MS) return cached.facts;
    const bytes = yield* download(packumentUrl(name), METADATA_MAX_BYTES);
    const document = yield* decodePackument(new TextDecoder().decode(bytes)).pipe(
      Effect.mapError(() => unavailable(`The registry's answer for ${name} is unreadable.`)),
    );
    if (document.name !== name) {
      return yield* unavailable(`The registry answered ${document.name} for ${name}.`, {
        package: name,
      });
    }
    const facts = factsFrom(document);
    metadata.delete(name);
    metadata.set(name, { at: now, facts });
    while (metadata.size > METADATA_CACHE_ENTRIES) metadata.delete(metadata.keys().next().value!);
    return facts;
  });

  const resolveClosure = Effect.fn("NpmModuleResolver.resolveClosure")(function* (
    lock: ReadonlyArray<NpmPackage>,
    roots: ReadonlyArray<NpmSpecifier>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const locked = new Map(lock.map((entry) => [entry.name, entry]));
    // Names whose ranges disagreed in an earlier round: picked against every range seen.
    const forced = new Map<string, string>();
    for (let round = 0; round < 8; round++) {
      const chosen = new Map<string, VersionFacts>();
      const ranges = new Map<string, Array<string | undefined>>();
      const conflicts = new Set<string>();
      const queue: Array<readonly [string, string | undefined]> = roots.map((root) => [
        root.name,
        root.range,
      ]);
      while (queue.length > 0) {
        const [name, range] = queue.shift()!;
        const seen = ranges.get(name) ?? [];
        seen.push(range);
        ranges.set(name, seen);
        const current = chosen.get(name);
        if (current !== undefined) {
          if (
            !isExactVersion(range) &&
            (range === undefined || Semver.satisfies(current.version, range))
          ) {
            continue;
          }
          if (isExactVersion(range) && current.version === Semver.clean(range!)) continue;
          conflicts.add(name);
          continue;
        }
        const facts = yield* packageFacts(name);
        const pinned = forced.get(name) ?? locked.get(name)?.version;
        const fromPin =
          pinned === undefined
            ? undefined
            : facts.versions.get(pinned) !== undefined &&
                (range === undefined ||
                  (isExactVersion(range)
                    ? Semver.clean(range) === pinned
                    : Semver.satisfies(pinned, range)))
              ? facts.versions.get(pinned)
              : undefined;
        const lockedEntry = locked.get(name);
        if (
          fromPin !== undefined &&
          lockedEntry?.version === fromPin.version &&
          fromPin.integrity !== lockedEntry.integrity
        ) {
          return yield* unavailable(
            `${name}@${fromPin.version} on the registry no longer matches the thread's lock.`,
            { package: name, why: "integrity_changed" },
          );
        }
        const version = fromPin ?? pickVersion(facts, [range], now);
        if (version === undefined) {
          return yield* unavailable(
            `No published version of ${name}${range === undefined ? "" : `@${range}`} is at least a day old.`,
            { package: name, range },
          );
        }
        chosen.set(name, version);
        if (chosen.size > NPM_MAX_CLOSURE) {
          return yield* tooLarge(`The packages need more than ${NPM_MAX_CLOSURE} dependencies.`);
        }
        for (const [dependency, dependencyRange] of Object.entries(version.dependencies)) {
          // A dependency's name becomes a registry URL and a folder: only real names go on.
          if (!isNpmName(dependency)) {
            return yield* unavailable(
              `${name}@${version.version} depends on "${dependency}", which is not an npm package name.`,
              { package: name, dependency },
            );
          }
          queue.push([dependency, dependencyRange]);
        }
      }
      if (conflicts.size === 0) return chosen;
      for (const name of conflicts) {
        const facts = yield* packageFacts(name);
        const version = pickVersion(facts, ranges.get(name) ?? [], now);
        if (version === undefined) {
          return yield* unavailable(
            `${name} is needed at versions no single release satisfies (${(ranges.get(name) ?? []).join(", ")}).`,
            { package: name },
          );
        }
        forced.set(name, version.version);
      }
    }
    return yield* unavailable("The package versions did not settle.");
  });

  const resolve = Effect.fn("NpmModuleResolver.resolve")(
    function* (input: {
      readonly lock: ReadonlyArray<NpmPackage>;
      readonly specifiers: ReadonlyArray<string>;
    }) {
      const roots: Array<NpmSpecifier> = [];
      for (const specifier of input.specifiers) {
        const parsed = parseNpmSpecifier(specifier);
        if (!("specifier" in parsed)) return yield* parsed;
        roots.push(parsed);
      }
      const chosen = yield* resolveClosure(input.lock, roots);
      const packages: Array<NpmPackage> = [];
      const tarballs: Record<string, string> = {};
      for (const [name, version] of chosen) {
        if (version.integrity === undefined || !version.integrity.includes("sha512-")) {
          return yield* unavailable(`${name}@${version.version} has no sha512 integrity.`, {
            package: name,
          });
        }
        packages.push({ name, version: version.version, integrity: version.integrity });
        tarballs[`${name}@${version.version}`] = version.tarball;
      }
      packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const byName = new Map(packages.map((entry) => [entry.name, entry]));
      const topNames = [...new Set(roots.map((root) => root.name))].sort();
      return {
        packages,
        topLevel: topNames.map((name) => byName.get(name)!),
        imports: roots.map((root) => ({ ...root, version: byName.get(root.name)!.version })),
        tarballs,
      } satisfies NpmResolution;
    },
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: NPM_RESOLVE_BUDGET_MS,
        orElse: () => Effect.fail(unavailable("Resolving the npm packages took longer than 20 s.")),
      }),
    Effect.mapError((error) =>
      isOniError(error)
        ? error
        : unavailable(`The npm registry could not be reached: ${error.message}`),
    ),
  );

  const unpack = Effect.fn("NpmModuleResolver.unpack")(function* (
    entry: NpmPackage,
    tarball: string,
  ) {
    const bytes = yield* download(tarball, TARBALL_MAX_BYTES);
    if (!sriMatches(entry.integrity, bytes)) {
      return yield* unavailable(`${entry.name}@${entry.version} does not match its integrity.`, {
        package: entry.name,
        why: "integrity_mismatch",
      });
    }
    const read = readNpmTarball(bytes);
    switch (read._tag) {
      case "Ok":
        break;
      case "TooLarge":
      case "TooManyFiles":
        return yield* tooLarge(`${entry.name}@${entry.version} is too large to unpack.`, {
          package: entry.name,
        });
      case "Link":
      case "Special":
      case "UnsafePath":
        return yield* unavailable(
          `${entry.name}@${entry.version} contains a link or unsafe path (${read.path}).`,
          { package: entry.name, why: read._tag },
        );
      case "Corrupt":
        return yield* unavailable(`${entry.name}@${entry.version} is not a valid tarball.`, {
          package: entry.name,
          why: read.message,
        });
    }
    const native = read.files.find(
      (file) => file.path.endsWith(".node") || file.path.split("/").at(-1) === "binding.gyp",
    );
    if (native !== undefined) {
      return yield* needsNode(`${entry.name} ships a native addon (${native.path}).`, {
        package: entry.name,
      });
    }
    return read.files;
  });

  const typesOf = (
    name: string,
    files: ReadonlyArray<TarFile>,
  ):
    | { readonly files: ReadonlyArray<{ path: string; text: string }>; readonly bytes: number }
    | undefined => {
    const decoder = new TextDecoder();
    const declarations = files.filter((file) => DECLARATION.test(file.path));
    if (declarations.length === 0) return undefined;
    const manifestFile = files.find((file) => file.path === "package.json");
    const out: Array<{ path: string; text: string }> = [];
    let bytes = 0;
    if (manifestFile !== undefined) {
      const parsed = (() => {
        try {
          return JSON.parse(decoder.decode(manifestFile.bytes)) as Record<string, unknown>;
        } catch {
          return {};
        }
      })();
      const kept = Object.fromEntries(
        PACKAGE_JSON_TYPE_FIELDS.filter((field) => parsed[field] !== undefined).map((field) => [
          field,
          parsed[field],
        ]),
      );
      const text = JSON.stringify({ ...kept, name });
      bytes += text.length;
      out.push({ path: `node_modules/${name}/package.json`, text });
    }
    for (const file of declarations) {
      bytes += file.bytes.byteLength;
      out.push({ path: `node_modules/${name}/${file.path}`, text: decoder.decode(file.bytes) });
    }
    return { files: out, bytes };
  };

  const bundle = Effect.fn("NpmModuleResolver.bundle")(function* (
    root: string,
    specifier: string,
    entry: string,
  ) {
    const rolldown = requireExternal("rolldown") as typeof Rolldown;
    let refusal: OniError | undefined;
    const guard: Rolldown.Plugin = {
      name: "onicode-npm-closure",
      async resolveId(source, importer, options) {
        if (source.startsWith("\0")) return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved !== null && !resolved.external) {
          const relative = path.relative(root, resolved.id);
          if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
            refusal ??= unavailable(`"${source}" resolved outside the package closure.`);
            throw new Error(refusal.message);
          }
          return resolved;
        }
        refusal ??= isNodeBuiltin(source)
          ? needsNode(`A package imports the Node built-in "${source}".`, { module: source })
          : unavailable(`A package imports "${source}", which is not in its dependencies.`, {
              module: source,
            });
        throw new Error(refusal.message);
      },
    };
    const output = yield* Effect.tryPromise({
      try: async () => {
        const build = await rolldown.rolldown({
          input: { entry },
          cwd: root,
          platform: "neutral",
          logLevel: "silent",
          resolve: {
            conditionNames: ["import", "module", "browser", "default"],
            mainFields: ["module", "browser", "main"],
          },
          transform: { define: { "process.env.NODE_ENV": '"production"' } },
          plugins: [guard],
        });
        try {
          const generated = await build.generate({ format: "esm", codeSplitting: false });
          return generated.output[0].code;
        } finally {
          await build.close();
        }
      },
      catch: (cause) =>
        refusal ??
        unavailable(`Bundling "${specifier}" failed: ${String(cause).slice(0, 500)}`, {
          specifier,
        }),
    });
    if (new TextEncoder().encode(output).byteLength > NPM_BUNDLE_MAX_BYTES) {
      return yield* tooLarge(`"${specifier}" bundles to more than 4 MiB.`, { specifier });
    }
    return output;
  });

  const directorySize = (dir: string): Effect.Effect<number> =>
    fs.readDirectory(dir, { recursive: true }).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, (entry) =>
          fs.stat(path.join(dir, entry)).pipe(
            Effect.map((info) => (info.type === "File" ? Number(info.size) : 0)),
            Effect.orElseSucceed(() => 0),
          ),
        ),
      ),
      Effect.map((sizes) => sizes.reduce((total, size) => total + size, 0)),
      Effect.orElseSucceed(() => 0),
    );

  const evict = Effect.fn("NpmModuleResolver.evict")(function* () {
    const names = yield* fs.readDirectory(cacheRoot).pipe(Effect.orElseSucceed(() => []));
    const done = names.filter((name) => !building.has(path.join(cacheRoot, name)));
    const entries = yield* Effect.forEach(done, (name) =>
      Effect.gen(function* () {
        const dir = path.join(cacheRoot, name);
        const info = yield* fs.stat(path.join(dir, "manifest.json")).pipe(Effect.option);
        const used =
          info._tag === "Some" ? (Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0) : 0;
        return { dir, used, bytes: yield* directorySize(dir) };
      }),
    );
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of entries.toSorted((a, b) => a.used - b.used)) {
      if (total <= NPM_CACHE_MAX_BYTES) break;
      yield* fs.remove(entry.dir, { recursive: true }).pipe(Effect.ignore);
      total -= entry.bytes;
    }
  });

  const build = Effect.fn("NpmModuleResolver.build")(function* (
    resolution: NpmResolution,
    dir: string,
  ) {
    const work = `${dir}.tmp-${process.pid}-${++buildSequence}`;
    building.add(work);
    yield* Effect.addFinalizer(() =>
      fs
        .remove(work, { recursive: true })
        .pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => building.delete(work)))),
    );
    const types: Array<{ path: string; text: string }> = [];
    const typed = new Set<string>();
    let typeBytes = 0;
    for (const entry of resolution.packages) {
      const tarball = resolution.tarballs[`${entry.name}@${entry.version}`];
      if (tarball === undefined) return yield* unavailable(`No tarball for ${entry.name}.`);
      const files = yield* unpack(entry, tarball);
      const packageRoot = path.join(work, "node_modules", entry.name);
      for (const file of files) {
        const target = path.join(packageRoot, file.path);
        const relative = path.relative(packageRoot, target);
        if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
          return yield* unavailable(`${entry.name} has a file outside its folder (${file.path}).`, {
            package: entry.name,
          });
        }
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFile(target, file.bytes);
      }
      const packageTypes = typesOf(entry.name, files);
      if (packageTypes !== undefined && typeBytes + packageTypes.bytes <= NPM_TYPES_MAX_BYTES) {
        typeBytes += packageTypes.bytes;
        types.push(...packageTypes.files);
        typed.add(entry.name);
      }
    }
    const modules: Record<string, string> = {};
    for (const entry of resolution.imports) {
      modules[entry.specifier] = yield* bundle(work, entry.specifier, npmImportPath(entry));
    }
    const manifest: CacheManifest = {
      modules,
      dtsFiles: types,
      untyped: resolution.topLevel.map((entry) => entry.name).filter((name) => !typed.has(name)),
    };
    yield* fs.remove(path.join(work, "node_modules"), { recursive: true });
    yield* fs.writeFileString(path.join(work, "manifest.json"), yield* encodeManifest(manifest));
    yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore);
    yield* fs.rename(work, dir);
    return manifest;
  }, Effect.scoped);

  const load = Effect.fn("NpmModuleResolver.load")(
    function* (resolution: NpmResolution) {
      if (resolution.imports.length === 0) return { modules: {}, dtsFiles: [], untyped: [] };
      const key = closureKey(
        resolution.packages,
        resolution.imports.map((entry) => entry.specifier),
      );
      const dir = path.join(cacheRoot, key);
      const manifestPath = path.join(dir, "manifest.json");
      const cachedManifest = Effect.gen(function* () {
        const cached = yield* fs.readFileString(manifestPath).pipe(
          Effect.map(decodeManifest),
          Effect.orElseSucceed(() => ({ _tag: "None" }) as const),
        );
        if (cached._tag === "None") return undefined;
        const seconds = (yield* Clock.currentTimeMillis) / 1000;
        yield* fs.utimes(manifestPath, seconds, seconds).pipe(Effect.ignore);
        return cached.value satisfies NpmLoaded;
      });
      const hit = yield* cachedManifest;
      if (hit !== undefined) return hit;
      // A second load of the same closure waits for the first build, then reads its result.
      const manifest = yield* builds.withLock(
        key,
        Effect.gen(function* () {
          const built = yield* cachedManifest;
          if (built !== undefined) return built;
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          return yield* build(resolution, dir);
        }),
      );
      yield* evict();
      return manifest satisfies NpmLoaded;
    },
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: NPM_LOAD_BUDGET_MS,
        orElse: () => Effect.fail(unavailable("Preparing the npm packages took longer than 60 s.")),
      }),
    Effect.mapError((error) =>
      isOniError(error)
        ? error
        : unavailable(`Preparing the npm packages failed: ${error.message}`),
    ),
  );

  return NpmModuleResolver.of({ resolve, load });
});

export const layer = Layer.effect(NpmModuleResolver, make);
