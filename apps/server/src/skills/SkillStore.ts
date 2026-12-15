// oxlint-disable effecttsgo/node-builtin-import -- directory watch filters staging and temp entries in the native callback.
import * as NodeFS from "node:fs";

import {
  SKILL_SLUG_PATTERN,
  SkillSource,
  SkillsError,
  ProviderDriverKind,
  type SkillInstallResult,
  type SkillPreview,
  type SkillUpdateCheck,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as HostProcess from "@onicode/shared/HostProcess";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";

import * as ServerConfig from "../config.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { SkillFetcher, type FetchedSource } from "./SkillFetcher.ts";
import {
  buildSkillManifest,
  canonicalTreeManifestHash,
  diffSkillTrees,
  nameSkillTree,
  parseSkillFrontmatter,
  readSkillFile,
  readSkillTree,
  sha256HexBytes,
  skillSlugFor,
  skillTreeHash,
  validatePortableTreePaths,
  writeSkillTree,
  type SkillManifestFileEntry,
  type SkillTreeFile,
} from "./skillTree.ts";
import type { LinkedNativeSkill } from "./providerSkills.ts";
import { recordSkillAction } from "./skillTelemetry.ts";

/** An installed Onicode skill, one a plugin registered, or one linked from a provider's folder. */
export interface StoredSkill {
  readonly slug: string;
  /** The name agents invoke it with: its folder, which is what every provider uses. */
  readonly name: string;
  readonly description?: string;
  readonly directory: string;
  readonly source: SkillSource;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly contentHash: string;
  /** True when materialized via Sync Profile approval (eligible for synced tombstone deletion). */
  readonly syncOwned?: boolean;
  /** Linked and plugin skills: the drivers that load it themselves. */
  readonly nativeTo?: ReadonlyArray<ProviderDriverKind>;
}

export interface ExportedSyncableSkill {
  readonly slug: string;
  readonly description?: string;
  readonly source: SkillSource;
  readonly contentHash: string;
  readonly syncOwned: boolean;
  readonly manifest: ReadonlyArray<SkillManifestFileEntry>;
  readonly files: ReadonlyArray<SkillTreeFile>;
}

export interface ApplySyncedSkillInput {
  readonly slug: string;
  readonly manifest: ReadonlyArray<SkillManifestFileEntry>;
  readonly readBlob: (sha256: string) => Effect.Effect<Uint8Array, SkillsError>;
  readonly syncOwned?: boolean;
  readonly description?: string;
  readonly source?: SkillSource;
}

export interface RemoveSyncedSkillResult {
  readonly removed: boolean;
  readonly reason?: "not_found" | "not_sync_owned";
}

/**
 * The drivers that load a plugin's skills from Onicode's copy of the plugin, so the store
 * delivers them only to the rest. Antigravity's copy sits in a profile every session shares, so
 * it gets them through the thread's skill view, where the thread's switches apply.
 */
export const PLUGIN_SKILL_NATIVE_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
];

export const skillStorePaths = (path: Path.Path, stateDir: string) => {
  const root = path.join(stateDir, "skills");
  return {
    root,
    manifest: path.join(root, ".onicode-skills.json"),
    staging: path.join(root, ".staging"),
    /** Synced skill staging lives strictly outside `<userdata>/skills/` so `SkillDelivery` never links it. */
    profileStaging: path.join(stateDir, "profile-staging", "skills"),
    delivery: path.join(stateDir, "skills-delivery"),
  };
};

const ManifestEntry = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  source: SkillSource,
  /** What to fetch again for an update. */
  input: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(Schema.String),
  /** The name the source declares, which may differ from the folder after a rename. */
  sourceSkillName: Schema.String,
  installedAt: Schema.String,
  updatedAt: Schema.String,
  contentHash: Schema.String,
  /** True when installed via Sync Profile approval. */
  syncOwned: Schema.optionalKey(Schema.Boolean),
  /** POSIX-executable relative paths preserved across non-POSIX filesystems (Windows NTFS). */
  execPaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
type ManifestEntry = typeof ManifestEntry.Type;
const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  skills: Schema.Record(Schema.String, Schema.Unknown),
});
const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeUnknownOption(ManifestJson);
const decodeEntry = Schema.decodeUnknownOption(ManifestEntry);
const encodeManifest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      skills: Schema.Record(Schema.String, ManifestEntry),
    }),
  ),
);

/** How long a fetched source waits for its install. */
const PREVIEW_TTL_MS = 15 * 60_000;
const MAX_HELD_PREVIEWS = 8;

interface HeldPreview {
  readonly fetched: FetchedSource;
  readonly stagingDirectory: string;
  readonly expiresAt: number;
}

interface HeldUpdate {
  readonly slug: string;
  readonly files: ReadonlyArray<SkillTreeFile>;
  readonly contentHash: string;
  readonly baseHash: string;
  readonly description?: string;
  readonly source: SkillSource;
  readonly expiresAt: number;
}

export interface SkillFileRead {
  readonly text: string;
  readonly truncated: boolean;
  readonly files: ReadonlyArray<string>;
}

const isSkillEntry = (path: string) => path.toLowerCase() === "skill.md";

/** `base`, or `base-2`, `base-3`… when `taken` has it; the result is added to `taken`. */
function uniqueSlug(base: string, taken: Set<string>): string {
  let slug = base;
  for (let index = 2; taken.has(slug); index++) slug = `${base.slice(0, 60)}-${index}`;
  taken.add(slug);
  return slug;
}

const notFound = (slug: string) =>
  new SkillsError({ reason: "not-found", message: `No Onicode skill is called ${slug}.` });
const isSkillsError = Schema.is(SkillsError);

const io = (message: string) => (cause: unknown) =>
  new SkillsError({ reason: "io", message, cause });

/**
 * Onicode's own skills: folders in `<userdata>/skills/` plus a provenance manifest, and the skills
 * installed plugins register. Providers get them through `SkillDelivery`.
 */
export class SkillStore extends Context.Service<
  SkillStore,
  {
    /** Installed skills, then plugins' skills, by name. */
    readonly list: Effect.Effect<ReadonlyArray<StoredSkill>>;
    readonly get: (slug: string) => Effect.Effect<Option.Option<StoredSkill>>;
    /** A file of a stored skill, SKILL.md by default. */
    readonly read: (slug: string, file?: string) => Effect.Effect<SkillFileRead, SkillsError>;
    readonly preview: (input: {
      readonly source: string;
      readonly ref?: string | undefined;
    }) => Effect.Effect<SkillPreview, SkillsError>;
    readonly install: (input: {
      readonly token: string;
      readonly skills?: ReadonlyArray<string> | undefined;
      readonly rename?: Readonly<Record<string, string>> | undefined;
    }) => Effect.Effect<SkillInstallResult, SkillsError>;
    readonly checkUpdate: (slug: string) => Effect.Effect<SkillUpdateCheck, SkillsError>;
    readonly applyUpdate: (slug: string, token: string) => Effect.Effect<void, SkillsError>;
    readonly remove: (slug: string) => Effect.Effect<void, SkillsError>;
    /** Copies a provider's own skill folder into the store; the original is never touched. */
    readonly importNative: (input: {
      readonly skillFile: string;
      readonly driver: ProviderDriverKind;
      readonly slug?: string | undefined;
    }) => Effect.Effect<SkillInstallResult, SkillsError>;
    /**
     * For plugins (workstream F): lists a plugin's skills and delivers them where a provider has no
     * native plugins. The files stay the plugin's; registering again replaces the set.
     */
    readonly registerPluginSkills: (
      plugin: { readonly id: string; readonly name: string },
      skills: ReadonlyArray<{
        readonly name: string;
        readonly directory: string;
        readonly isRootSkill?: boolean;
        readonly pluginContentHash?: string;
      }>,
    ) => Effect.Effect<void, SkillsError>;
    readonly unregisterPluginSkills: (pluginId: string) => Effect.Effect<void>;
    /** Replaces the skills linked read-only from providers' own folders, which the registry finds. */
    readonly linkNative: (skills: ReadonlyArray<LinkedNativeSkill>) => Effect.Effect<void>;
    /** Reconciles external disk edits inside `<userdata>/skills/` into the manifest and notifies sync. */
    readonly reloadFromDisk: () => Effect.Effect<boolean>;
    /** Stages a synced skill outside `<userdata>/skills/` and atomically swaps it in on approval. */
    readonly applySyncedSkill: (
      input: ApplySyncedSkillInput,
    ) => Effect.Effect<StoredSkill, SkillsError>;
    /** Removes a synced skill on tombstone only when it is `syncOwned: true` (never deletes local/native skills). */
    readonly removeSyncedSkill: (
      slug: string,
    ) => Effect.Effect<RemoveSyncedSkillResult, SkillsError>;
    /** Exports syncable installed skills (excluding read-only native and plugin skills) with canonical manifests. */
    readonly exportSyncableSkills: () => Effect.Effect<
      ReadonlyArray<ExportedSyncableSkill>,
      SkillsError
    >;
    /** Publishes whenever managed skills change via API or debounced `<userdata>/skills/` watch. */
    readonly subscribeSyncChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    readonly revision: Effect.Effect<number>;
    /** The revision, now and after every change. */
    readonly changes: Stream.Stream<number>;
  }
>()("onicode/skills/SkillStore") {}

const MAX_SYNCED_SKILL_FILES = 2_000;
const MAX_SYNCED_SKILL_BYTES = 8 * 1024 * 1024;

function isIgnoredSkillWatchName(filename: string | null): boolean {
  if (filename === null) return false;
  const normalized = filename.replaceAll("\\", "/");
  const segments = normalized.split("/");
  return segments.some(
    (segment) =>
      segment === ".staging" ||
      segment.endsWith(".tmp") ||
      segment.startsWith(".onicode-skills.json"),
  );
}

const watchSkillDirectoryEvents = (root: string): Stream.Stream<void, never> => {
  const watchError = (cause: unknown) =>
    PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      pathOrDescriptor: root,
      cause,
    });
  return Stream.callback<void, PlatformError.PlatformError>(
    (events) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const onEvent = (_event: string, filename: string | Buffer | null) => {
              const name =
                typeof filename === "string"
                  ? filename
                  : filename !== null
                    ? filename.toString("utf8")
                    : null;
              if (isIgnoredSkillWatchName(name)) return;
              Queue.offerUnsafe(events, undefined);
            };
            let watcher: NodeFS.FSWatcher;
            try {
              watcher = NodeFS.watch(root, { recursive: true }, onEvent);
            } catch {
              watcher = NodeFS.watch(root, onEvent);
            }
            watcher.on("error", (error) =>
              Queue.failCauseUnsafe(events, Cause.fail(watchError(error))),
            );
            watcher.on("close", () => Queue.endUnsafe(events));
            return watcher;
          },
          catch: watchError,
        }),
        (watcher) => Effect.sync(() => watcher.close()),
      ),
    { bufferSize: 1, strategy: "sliding" },
  ).pipe(Stream.ignoreCause({ log: false }));
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fetcher = yield* SkillFetcher;
  const paths = skillStorePaths(path, config.stateDir);
  const lock = yield* Semaphore.make(1);
  const revision = yield* SubscriptionRef.make(0);
  const syncChanges = yield* PubSub.sliding<void>(16);
  const previews = yield* Ref.make(new Map<string, HeldPreview>());
  const updates = yield* Ref.make(new Map<string, HeldUpdate>());
  const plugins = yield* Ref.make(new Map<string, ReadonlyArray<StoredSkill>>());
  const linked = yield* Ref.make<ReadonlyArray<StoredSkill>>([]);

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const withFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const readTree = (
    directory: string,
    options?: {
      readonly preservedExecPaths?: ReadonlySet<string>;
      readonly skipDependencyDirs?: boolean;
    },
  ) => withFs(readSkillTree(directory, options));
  const writeTree = (directory: string, files: ReadonlyArray<SkillTreeFile>) =>
    withFs(writeSkillTree(directory, files));
  const notifySync = PubSub.publish(syncChanges, undefined).pipe(Effect.asVoid);
  const bump = SubscriptionRef.update(revision, (value) => value + 1).pipe(
    Effect.andThen(notifySync),
  );

  yield* fs.makeDirectory(paths.root, { recursive: true }).pipe(Effect.ignore);
  // Staging left by a crash holds nothing anyone waits for.
  yield* fs.remove(paths.staging, { recursive: true, force: true }).pipe(Effect.ignore);

  const writeManifest = Effect.fn("SkillStore.writeManifest")(function* (
    entries: ReadonlyMap<string, ManifestEntry>,
  ) {
    const temp = `${paths.manifest}.${yield* randomUuidV4}.tmp`;
    yield* fs.writeFileString(
      temp,
      `${encodeManifest({ version: 1, skills: Object.fromEntries(entries) })}\n`,
    );
    yield* fs
      .rename(temp, paths.manifest)
      .pipe(Effect.onError(() => fs.remove(temp).pipe(Effect.ignore)));
  });

  /** The manifest, reconciled with the folders: a folder someone copied in by hand is adopted. */
  const loadManifest = Effect.fn("SkillStore.loadManifest")(function* () {
    const raw = yield* fs.readFileString(paths.manifest).pipe(Effect.option);
    const parsed = Option.flatMap(raw, decodeManifest);
    const entries = new Map<string, ManifestEntry>();
    if (Option.isSome(parsed)) {
      for (const [slug, value] of Object.entries(parsed.value.skills)) {
        const entry = decodeEntry(value);
        if (SKILL_SLUG_PATTERN.test(slug) && Option.isSome(entry)) entries.set(slug, entry.value);
      }
    } else if (Option.isSome(raw)) {
      yield* Effect.logError("The skill store manifest is unreadable; rebuilding it.", {
        manifest: paths.manifest,
      });
    }
    const folders = yield* fs
      .readDirectory(paths.root)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    let changed = Option.isSome(raw) && Option.isNone(parsed);
    for (const slug of entries.keys()) {
      if (!folders.includes(slug)) {
        entries.delete(slug);
        changed = true;
      }
    }
    for (const folder of folders) {
      if (entries.has(folder) || !SKILL_SLUG_PATTERN.test(folder)) continue;
      const directory = path.join(paths.root, folder);
      const tree = yield* readTree(directory).pipe(Effect.option);
      const skillFile = Option.flatMap(tree, (files) =>
        Option.fromNullishOr(files.find((file) => isSkillEntry(file.path))),
      );
      if (Option.isNone(tree) || Option.isNone(skillFile)) continue;
      const front = parseSkillFrontmatter(new TextDecoder().decode(skillFile.value.bytes));
      const now = yield* nowIso;
      entries.set(folder, {
        name: folder,
        ...(front.description === undefined ? {} : { description: front.description }),
        source: { _tag: "local", path: directory },
        sourceSkillName: front.name ?? folder,
        installedAt: now,
        updatedAt: now,
        contentHash: skillTreeHash(tree.value),
      });
      changed = true;
    }
    if (changed) yield* writeManifest(entries).pipe(Effect.ignore);
    return entries;
  });

  const manifest = yield* Ref.make(yield* loadManifest());

  const toStored = (slug: string, entry: ManifestEntry): StoredSkill => ({
    slug,
    name: slug,
    ...(entry.description === undefined ? {} : { description: entry.description }),
    directory: path.join(paths.root, slug),
    source: entry.source,
    installedAt: entry.installedAt,
    updatedAt: entry.updatedAt,
    contentHash: entry.contentHash,
    ...(entry.syncOwned === true ? { syncOwned: true } : {}),
  });

  const list = Effect.gen(function* () {
    const installed = [...(yield* Ref.get(manifest)).entries()].map(([slug, entry]) =>
      toStored(slug, entry),
    );
    const names = new Set(installed.map((skill) => skill.name.toLowerCase()));
    // Two plugins may ship a skill of the same name: the first keeps it, as against the store.
    const registered = [...(yield* Ref.get(plugins)).values()].flat().filter((skill) => {
      const key = skill.name.toLowerCase();
      if (names.has(key)) return false;
      names.add(key);
      return true;
    });
    // A linked skill's slug is unique only among linked ones; reads and removals go by slug.
    const slugs = new Set([...installed, ...registered].map((skill) => skill.slug));
    const natives = (yield* Ref.get(linked))
      .filter((skill) => !names.has(skill.name.toLowerCase()))
      .map((skill) => {
        const slug = uniqueSlug(skill.slug, slugs);
        return slug === skill.slug ? skill : { ...skill, slug };
      });
    return [...installed, ...registered, ...natives].toSorted((left, right) =>
      left.name.localeCompare(right.name),
    );
  });

  const get = (slug: string) =>
    Effect.map(list, (skills) => Option.fromNullishOr(skills.find((skill) => skill.slug === slug)));

  const stagingDirectory = Effect.gen(function* () {
    const directory = path.join(paths.staging, yield* randomUuidV4);
    yield* fs
      .makeDirectory(directory, { recursive: true })
      .pipe(Effect.mapError(io("Couldn't create the skill staging folder.")));
    return directory;
  });

  const dropStaging = (directory: string) =>
    fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);

  const releasePreview = (held: HeldPreview) =>
    held.fetched.dispose.pipe(Effect.andThen(dropStaging(held.stagingDirectory)));

  /** Expired previews are disposed, and the oldest when too many are held. */
  const prunePreviews = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const held = yield* Ref.get(previews);
    const sorted = [...held.entries()].toSorted(
      (left, right) => left[1].expiresAt - right[1].expiresAt,
    );
    const drop = sorted.filter(
      ([, value], index) => value.expiresAt <= now || sorted.length - index > MAX_HELD_PREVIEWS - 1,
    );
    // Held updates keep their files in memory, so they expire on their own.
    yield* Ref.update(
      updates,
      (map) => new Map([...map].filter(([, value]) => value.expiresAt > now)),
    );
    if (drop.length === 0) return;
    yield* Ref.update(previews, (map) => {
      const next = new Map(map);
      for (const [token] of drop) next.delete(token);
      return next;
    });
    yield* Effect.forEach(drop, ([, value]) => releasePreview(value), { discard: true });
  });

  const read = Effect.fn("SkillStore.read")(function* (slug: string, file?: string) {
    const skill = yield* get(slug);
    if (Option.isNone(skill)) return yield* notFound(slug);
    return yield* withFs(readSkillFile(skill.value.directory, file));
  });

  const preview = Effect.fn("SkillStore.preview")(function* (input: {
    readonly source: string;
    readonly ref?: string | undefined;
  }) {
    yield* prunePreviews;
    const staging = yield* stagingDirectory;
    const fetched = yield* fetcher
      .fetch({
        source: expandHomePath(input.source, yield* HostProcess.HomeDirectory),
        ref: input.ref,
        cwd: staging,
      })
      .pipe(Effect.onError(() => dropStaging(staging)));
    if (fetched.skills.length === 0) {
      yield* fetched.dispose;
      yield* dropStaging(staging);
      return yield* new SkillsError({
        reason: "no-skills",
        message: `${input.source} has no skills: each needs a SKILL.md with a name and description.`,
      });
    }
    const token = yield* randomUuidV4;
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(previews, (map) =>
      new Map(map).set(token, {
        fetched,
        stagingDirectory: staging,
        expiresAt: now + PREVIEW_TTL_MS,
      }),
    );
    const taken = yield* Ref.get(manifest);
    return {
      token,
      source: fetched.source,
      skills: fetched.skills.map((skill) => {
        const slug = skillSlugFor(skill.name);
        return {
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          ...(skill.path === undefined ? {} : { path: skill.path }),
          slug,
          slugTaken: taken.has(slug),
          ...((skill.description?.length ?? 0) > 1_024 ? { longDescription: true } : {}),
        };
      }),
    } satisfies SkillPreview;
  });

  /** Moves a staged folder into the store under `slug`, replacing nothing. */
  const adopt = Effect.fn("SkillStore.adopt")(function* (
    slug: string,
    files: ReadonlyArray<SkillTreeFile>,
  ) {
    const staged = path.join(paths.staging, `${slug}.${yield* randomUuidV4}`);
    yield* writeTree(staged, files).pipe(Effect.mapError(io(`Couldn't write ${slug}.`)));
    yield* fs.rename(staged, path.join(paths.root, slug)).pipe(
      Effect.mapError(io(`Couldn't add ${slug} to the skill store.`)),
      Effect.onError(() => dropStaging(staged)),
    );
  });

  /** Lands a claimed preview's chosen skills; runs under `lock`. */
  const installHeld = Effect.fn("SkillStore.installHeld")(function* (
    held: HeldPreview,
    input: {
      readonly skills?: ReadonlyArray<string> | undefined;
      readonly rename?: Readonly<Record<string, string>> | undefined;
    },
  ) {
    const wanted = input.skills ?? held.fetched.skills.map((skill) => skill.name);
    const unknown = wanted.find(
      (name) => !held.fetched.skills.some((skill) => skill.name === name),
    );
    if (unknown !== undefined) {
      return yield* new SkillsError({
        reason: "not-found",
        message: `The source has no skill called ${unknown}.`,
      });
    }
    const rename = input.rename ?? {};
    // Own keys only: a skill named `toString` is not renamed by Object.prototype.
    const slugs = wanted.map((name) =>
      Object.hasOwn(rename, name) ? rename[name]! : skillSlugFor(name),
    );
    const entries = new Map(yield* Ref.get(manifest));
    const clash = slugs.find((slug, index) => entries.has(slug) || slugs.indexOf(slug) !== index);
    if (clash !== undefined) {
      return yield* new SkillsError({
        reason: "slug-taken",
        message: `An Onicode skill called ${clash} is already installed. Give the new one another name.`,
      });
    }
    // A folder of its own per attempt, so a retry after a failure copies again.
    const copied = yield* held.fetched.copyInto(
      path.join(held.stagingDirectory, `install-${yield* randomUuidV4}`),
      wanted,
    );
    // Every tree is read before any lands, and a failure part way takes the landed back out.
    const trees = yield* Effect.forEach(wanted, (name, index) =>
      Effect.gen(function* () {
        const slug = slugs[index]!;
        const folder = copied.find((entry) => entry.name === name)?.directory;
        if (folder === undefined) {
          return yield* new SkillsError({
            reason: "fetch-failed",
            message: `${name} was not copied from the source.`,
          });
        }
        return { name, slug, files: nameSkillTree(yield* readTree(folder), slug) };
      }),
    );
    const now = yield* nowIso;
    const adopted: Array<string> = [];
    yield* Effect.gen(function* () {
      for (const { name, slug, files } of trees) {
        yield* adopt(slug, files);
        adopted.push(slug);
        const declared = held.fetched.skills.find((skill) => skill.name === name);
        entries.set(slug, {
          name: slug,
          ...(declared?.description === undefined ? {} : { description: declared.description }),
          source: held.fetched.source,
          input: held.fetched.input,
          ...(held.fetched.ref === undefined ? {} : { ref: held.fetched.ref }),
          sourceSkillName: name,
          installedAt: now,
          updatedAt: now,
          contentHash: skillTreeHash(files),
        });
      }
      yield* writeManifest(entries).pipe(Effect.mapError(io("Couldn't save the skill store.")));
    }).pipe(
      Effect.onError(() =>
        Effect.forEach(
          adopted,
          (slug) => fs.remove(path.join(paths.root, slug), { recursive: true, force: true }),
          { discard: true },
        ).pipe(Effect.ignore),
      ),
    );
    yield* Ref.set(manifest, entries);
    return { installed: slugs };
  });

  const install = Effect.fn("SkillStore.install")(
    function* (input: {
      readonly token: string;
      readonly skills?: ReadonlyArray<string> | undefined;
      readonly rename?: Readonly<Record<string, string>> | undefined;
    }) {
      // Claimed under the lock, so two installs of one preview never both copy from it and a
      // prune never disposes it mid-copy. A failed install hands it back for a retry.
      const { held, result } = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const claimed = yield* Ref.modify(previews, (map) => {
            const value = map.get(input.token);
            if (value === undefined) return [undefined, map] as const;
            const next = new Map(map);
            next.delete(input.token);
            return [value, next] as const;
          });
          if (claimed === undefined || claimed.expiresAt <= now) {
            if (claimed !== undefined) yield* releasePreview(claimed);
            return yield* new SkillsError({
              reason: "stale-token",
              message: "That preview expired. Preview the source again.",
            });
          }
          const installed = yield* installHeld(claimed, input).pipe(
            Effect.onError(() =>
              Ref.update(previews, (map) => new Map(map).set(input.token, claimed)),
            ),
          );
          return { held: claimed, result: installed };
        }),
      );
      yield* releasePreview(held);
      yield* bump;
      return result;
    },
    recordSkillAction("install", "user"),
  );

  /** The tree an update would install, fetched fresh from the recorded source. */
  const fetchLatest = Effect.fn("SkillStore.fetchLatest")(function* (
    slug: string,
    entry: ManifestEntry,
  ) {
    switch (entry.source._tag) {
      case "plugin":
        return yield* new SkillsError({
          reason: "read-only",
          message: `${slug} belongs to the plugin ${entry.source.pluginName}; update the plugin.`,
        });
      case "native":
        return yield* new SkillsError({
          reason: "read-only",
          message: `${slug} lives in ${entry.source.path}, which Onicode only reads.`,
        });
      case "imported": {
        const files = yield* readTree(path.dirname(entry.source.path));
        return { files, source: entry.source };
      }
      case "local":
      case "git":
      case "registry": {
        const staging = yield* stagingDirectory;
        const fetched = yield* fetcher
          .fetch({
            source: entry.input ?? (entry.source._tag === "local" ? entry.source.path : ""),
            ref: entry.ref,
            cwd: staging,
          })
          .pipe(Effect.onError(() => dropStaging(staging)));
        return yield* Effect.gen(function* () {
          const copied = yield* fetched.copyInto(path.join(staging, "install"), [
            entry.sourceSkillName,
          ]);
          const folder = copied[0]?.directory;
          if (folder === undefined) {
            return yield* new SkillsError({
              reason: "not-found",
              message: `The source no longer has ${entry.sourceSkillName}.`,
            });
          }
          return { files: yield* readTree(folder), source: fetched.source };
        }).pipe(Effect.ensuring(fetched.dispose.pipe(Effect.andThen(dropStaging(staging)))));
      }
    }
  });

  const checkUpdate = Effect.fn("SkillStore.checkUpdate")(function* (slug: string) {
    yield* prunePreviews;
    const entry = (yield* Ref.get(manifest)).get(slug);
    if (entry === undefined) return yield* notFound(slug);
    const current = yield* readTree(path.join(paths.root, slug));
    const fetched = yield* fetchLatest(slug, entry);
    const latest = { ...fetched, files: nameSkillTree(fetched.files, slug) };
    const files = diffSkillTrees(current, latest.files);
    if (files.length === 0) return { slug, upToDate: true, files: [] } satisfies SkillUpdateCheck;
    const token = yield* randomUuidV4;
    const expiresAt = (yield* Clock.currentTimeMillis) + PREVIEW_TTL_MS;
    const skillFile = latest.files.find((file) => isSkillEntry(file.path));
    const description =
      skillFile === undefined
        ? undefined
        : parseSkillFrontmatter(new TextDecoder().decode(skillFile.bytes)).description;
    yield* Ref.update(updates, (map) =>
      new Map(map).set(token, {
        slug,
        files: latest.files,
        contentHash: skillTreeHash(latest.files),
        baseHash: skillTreeHash(current),
        ...(description === undefined ? {} : { description }),
        source: latest.source,
        expiresAt,
      }),
    );
    return { slug, upToDate: false, token, files } satisfies SkillUpdateCheck;
  });

  const applyUpdate = Effect.fn("SkillStore.applyUpdate")(
    function* (slug: string, token: string) {
      yield* prunePreviews;
      const held = (yield* Ref.get(updates)).get(token);
      if (held === undefined || held.slug !== slug) {
        return yield* new SkillsError({
          reason: "stale-token",
          message: "That update check expired. Check for updates again.",
        });
      }
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const entries = new Map(yield* Ref.get(manifest));
          const entry = entries.get(slug);
          if (entry === undefined) return yield* notFound(slug);
          const directory = path.join(paths.root, slug);
          // The diff the user approved was against this exact content.
          if (skillTreeHash(yield* readTree(directory)) !== held.baseHash) {
            return yield* new SkillsError({
              reason: "stale-token",
              message: `${slug} changed since the update was checked. Check again.`,
            });
          }
          const retired = path.join(paths.staging, `${slug}.old.${yield* randomUuidV4}`);
          yield* fs.makeDirectory(paths.staging, { recursive: true }).pipe(Effect.ignore);
          yield* fs
            .rename(directory, retired)
            .pipe(Effect.mapError(io(`Couldn't replace ${slug}.`)));
          const restore = fs
            .remove(directory, { recursive: true, force: true })
            .pipe(Effect.andThen(fs.rename(retired, directory)), Effect.ignore);
          yield* adopt(slug, held.files).pipe(
            Effect.onError(() => fs.rename(retired, directory).pipe(Effect.ignore)),
          );
          const { description: _previous, ...kept } = entry;
          entries.set(slug, {
            ...kept,
            ...(held.description === undefined ? {} : { description: held.description }),
            source: held.source,
            updatedAt: yield* nowIso,
            contentHash: held.contentHash,
          });
          // The old copy stays until the manifest describes the new one, so a failed save restores it.
          yield* writeManifest(entries).pipe(
            Effect.mapError(io("Couldn't save the skill store.")),
            Effect.onError(() => restore),
          );
          yield* Ref.set(manifest, entries);
          yield* dropStaging(retired);
        }),
      );
      yield* Ref.update(updates, (map) => {
        const next = new Map(map);
        next.delete(token);
        return next;
      });
      yield* bump;
    },
    recordSkillAction("update", "user"),
  );

  const remove = Effect.fn("SkillStore.remove")(function* (slug: string) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const entries = new Map(yield* Ref.get(manifest));
        if (!entries.has(slug)) {
          const registered = [...(yield* Ref.get(plugins)).values()]
            .flat()
            .find((skill) => skill.slug === slug);
          if (registered?.source._tag === "plugin") {
            return yield* new SkillsError({
              reason: "read-only",
              message: `${slug} belongs to the plugin ${registered.source.pluginName}; remove the plugin.`,
            });
          }
          const native = Option.getOrUndefined(yield* get(slug));
          if (native?.source._tag === "native") {
            return yield* new SkillsError({
              reason: "read-only",
              message: `${slug} lives in ${native.source.path}, which Onicode never deletes. Switch it off instead.`,
            });
          }
          return yield* notFound(slug);
        }
        entries.delete(slug);
        yield* writeManifest(entries).pipe(Effect.mapError(io("Couldn't save the skill store.")));
        yield* Ref.set(manifest, entries);
        const retired = path.join(paths.staging, `${slug}.removed.${yield* randomUuidV4}`);
        yield* fs.makeDirectory(paths.staging, { recursive: true }).pipe(Effect.ignore);
        yield* fs.rename(path.join(paths.root, slug), retired).pipe(
          Effect.andThen(dropStaging(retired)),
          Effect.catch((error) =>
            Effect.logWarning("A removed skill's folder could not be deleted.", { slug, error }),
          ),
        );
      }),
    );
    yield* bump;
  }, recordSkillAction("remove"));

  const importNative = Effect.fn("SkillStore.importNative")(
    function* (input: {
      readonly skillFile: string;
      readonly driver: ProviderDriverKind;
      readonly slug?: string | undefined;
    }) {
      if (path.basename(input.skillFile).toLowerCase() !== "skill.md") {
        return yield* new SkillsError({
          reason: "invalid-source",
          message: "Only a skill folder with a SKILL.md can be copied into Onicode.",
        });
      }
      const directory = path.dirname(path.resolve(input.skillFile));
      if (directory === paths.root || directory.startsWith(`${paths.root}${path.sep}`)) {
        return yield* new SkillsError({
          reason: "invalid-source",
          message: "That skill is already in Onicode's store.",
        });
      }
      const original = yield* readTree(directory);
      const skillFile = original.find((file) => file.path.toLowerCase() === "skill.md");
      if (skillFile === undefined) {
        return yield* new SkillsError({
          reason: "invalid-source",
          message: `${directory} has no SKILL.md.`,
        });
      }
      const front = parseSkillFrontmatter(new TextDecoder().decode(skillFile.bytes));
      const slug = input.slug ?? skillSlugFor(path.basename(directory));
      const files = nameSkillTree(original, slug);
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const entries = new Map(yield* Ref.get(manifest));
          if (entries.has(slug)) {
            return yield* new SkillsError({
              reason: "slug-taken",
              message: `An Onicode skill called ${slug} is already installed. Give the copy another name.`,
            });
          }
          yield* adopt(slug, files);
          const now = yield* nowIso;
          entries.set(slug, {
            name: slug,
            ...(front.description === undefined ? {} : { description: front.description }),
            source: { _tag: "imported", driver: input.driver, path: path.resolve(input.skillFile) },
            sourceSkillName: front.name ?? path.basename(directory),
            installedAt: now,
            updatedAt: now,
            contentHash: skillTreeHash(files),
          });
          // Unsaved, the folder would come back at the next start as a hand-copied skill.
          yield* writeManifest(entries).pipe(
            Effect.mapError(io("Couldn't save the skill store.")),
            Effect.onError(() =>
              fs
                .remove(path.join(paths.root, slug), { recursive: true, force: true })
                .pipe(Effect.ignore),
            ),
          );
          yield* Ref.set(manifest, entries);
        }),
      );
      yield* bump;
      return { installed: [slug] };
    },
    recordSkillAction("import", "imported"),
  );

  const registerPluginSkills = Effect.fn("SkillStore.registerPluginSkills")(function* (
    plugin: { readonly id: string; readonly name: string },
    skills: ReadonlyArray<{
      readonly name: string;
      readonly directory: string;
      readonly isRootSkill?: boolean;
      readonly pluginContentHash?: string;
    }>,
  ) {
    const now = yield* nowIso;
    const previous = (yield* Ref.get(plugins)).get(plugin.id) ?? [];
    const slugs = new Set<string>();
    const stored = yield* Effect.forEach(skills, (skill) =>
      Effect.gen(function* () {
        let front: ReturnType<typeof parseSkillFrontmatter>;
        let contentHash: string;
        if (skill.isRootSkill === true) {
          // A root-level plugin skill lives alongside the entire plugin tree (including node_modules
          // or prebuilds). Read only SKILL.md and combine with the plugin's contentHash so large
          // plugins never trip readTree's file/size caps.
          const skillMdBytes = yield* fs.readFile(path.join(skill.directory, "SKILL.md")).pipe(
            Effect.map((bytes) => Uint8Array.from(bytes)),
            Effect.catch((cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.succeed<Uint8Array | undefined>(undefined)
                : Effect.fail(
                    new SkillsError({
                      reason: "io",
                      message: `Couldn't read ${skill.name}'s SKILL.md.`,
                      cause,
                    }),
                  ),
            ),
          );
          front =
            skillMdBytes === undefined
              ? {}
              : parseSkillFrontmatter(new TextDecoder().decode(skillMdBytes));
          const suffix = new TextEncoder().encode(`\0${skill.pluginContentHash ?? ""}`);
          const hashInput = new Uint8Array((skillMdBytes?.byteLength ?? 0) + suffix.byteLength);
          if (skillMdBytes !== undefined) hashInput.set(skillMdBytes, 0);
          hashInput.set(suffix, skillMdBytes?.byteLength ?? 0);
          contentHash = sha256HexBytes(hashInput);
        } else {
          // Plugin skills stay in place; skip dependency/cache dirs so hashing doesn't blow the cap.
          const files = yield* readTree(skill.directory, { skipDependencyDirs: true });
          const skillFile = files.find((file) => isSkillEntry(file.path));
          front =
            skillFile === undefined
              ? {}
              : parseSkillFrontmatter(new TextDecoder().decode(skillFile.bytes));
          contentHash = skillTreeHash(files);
        }
        // Two of one plugin's skills may share a slug, and views link each folder by its slug.
        const slug = uniqueSlug(skillSlugFor(skill.name), slugs);
        const directory = path.resolve(skill.directory);
        const earlier = previous.find((entry) => entry.directory === directory);
        return {
          slug,
          name: slug,
          ...(front.description === undefined ? {} : { description: front.description }),
          directory,
          source: { _tag: "plugin", pluginId: plugin.id, pluginName: plugin.name },
          installedAt: earlier?.installedAt ?? now,
          updatedAt:
            earlier !== undefined && earlier.contentHash === contentHash ? earlier.updatedAt : now,
          contentHash,
          nativeTo: PLUGIN_SKILL_NATIVE_DRIVERS,
        } satisfies StoredSkill;
      }),
    );
    const same =
      stored.length === previous.length &&
      stored.every((skill, index) => {
        const other = previous[index]!;
        return (
          skill.slug === other.slug &&
          skill.directory === other.directory &&
          skill.contentHash === other.contentHash &&
          skill.description === other.description &&
          other.source._tag === "plugin" &&
          skill.source.pluginName === other.source.pluginName
        );
      });
    if (same) return;
    yield* Ref.update(plugins, (map) => new Map(map).set(plugin.id, stored));
    yield* bump;
  });

  const linkNative = Effect.fn("SkillStore.linkNative")(function* (
    skills: ReadonlyArray<LinkedNativeSkill>,
  ) {
    const now = yield* nowIso;
    const changed = yield* Ref.modify(linked, (current) => {
      const slugs = new Set<string>();
      const next = skills.map((skill): StoredSkill => {
        const previous = current.find((entry) => entry.directory === skill.directory);
        const slug = uniqueSlug(skillSlugFor(skill.name), slugs);
        return {
          slug,
          name: skill.name,
          ...(skill.description === undefined ? {} : { description: skill.description }),
          directory: skill.directory,
          source: { _tag: "native", driver: skill.driver, path: skill.path },
          installedAt: previous?.installedAt ?? now,
          updatedAt: previous?.updatedAt ?? now,
          contentHash: `native:${skill.path}`,
          nativeTo: skill.nativeTo,
        };
      });
      const same =
        next.length === current.length &&
        next.every((skill, index) => {
          const other = current[index]!;
          return (
            skill.slug === other.slug &&
            skill.directory === other.directory &&
            skill.description === other.description &&
            skill.nativeTo?.join() === other.nativeTo?.join()
          );
        });
      return [!same, same ? current : next] as const;
    });
    if (changed) yield* bump;
  });

  const unregisterPluginSkills = (pluginId: string) =>
    Ref.modify(plugins, (map) => {
      if (!map.has(pluginId)) return [false, map] as const;
      const next = new Map(map);
      next.delete(pluginId);
      return [true, next] as const;
    }).pipe(Effect.flatMap((changed) => (changed ? bump : Effect.void)));

  const reloadFromDisk = Effect.fn("SkillStore.reloadFromDisk")(function* () {
    const changed = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(manifest);
        const folders = yield* fs
          .readDirectory(paths.root)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        const folderSet = new Set(folders.filter((name) => SKILL_SLUG_PATTERN.test(name)));
        const next = new Map(current);
        let dirty = false;

        for (const slug of current.keys()) {
          if (!folderSet.has(slug)) {
            next.delete(slug);
            dirty = true;
          }
        }
        for (const slug of folderSet) {
          const directory = path.join(paths.root, slug);
          const existing = next.get(slug);
          const tree = yield* readTree(
            directory,
            existing?.execPaths !== undefined && existing.execPaths.length > 0
              ? { preservedExecPaths: new Set(existing.execPaths) }
              : undefined,
          ).pipe(Effect.option);
          if (Option.isNone(tree)) continue;
          const skillFile = tree.value.find((file) => isSkillEntry(file.path));
          if (skillFile === undefined) continue;
          const hash = skillTreeHash(tree.value);
          if (existing !== undefined && existing.contentHash === hash) continue;
          const execPaths = tree.value
            .filter((file) => file.executable === true)
            .map((file) => file.path);
          const front = parseSkillFrontmatter(new TextDecoder().decode(skillFile.bytes));
          const now = yield* nowIso;
          if (existing === undefined) {
            next.set(slug, {
              name: slug,
              ...(front.description === undefined ? {} : { description: front.description }),
              source: { _tag: "local", path: directory },
              sourceSkillName: front.name ?? slug,
              installedAt: now,
              updatedAt: now,
              contentHash: hash,
              ...(execPaths.length > 0 ? { execPaths } : {}),
            });
          } else {
            const { description: _prev, execPaths: _prevExec, ...rest } = existing;
            next.set(slug, {
              ...rest,
              ...(front.description === undefined ? {} : { description: front.description }),
              updatedAt: now,
              contentHash: hash,
              ...(execPaths.length > 0 ? { execPaths } : {}),
            });
          }
          dirty = true;
        }
        if (!dirty) return false;
        yield* writeManifest(next).pipe(Effect.ignore);
        yield* Ref.set(manifest, next);
        return true;
      }),
    );
    if (changed) yield* bump;
    return changed;
  });

  const applySyncedSkill = Effect.fn("SkillStore.applySyncedSkill")(function* (
    input: ApplySyncedSkillInput,
  ) {
    if (!SKILL_SLUG_PATTERN.test(input.slug)) {
      return yield* new SkillsError({
        reason: "invalid-source",
        message: `Invalid synced skill slug: ${input.slug}`,
      });
    }
    if (input.manifest.length === 0 || input.manifest.length > MAX_SYNCED_SKILL_FILES) {
      return yield* new SkillsError({
        reason: input.manifest.length === 0 ? "invalid-source" : "too-large",
        message: `Synced skill ${input.slug} has an invalid file count (${input.manifest.length}).`,
      });
    }
    const pathError = validatePortableTreePaths(input.manifest.map((item) => item.path));
    if (pathError !== null) {
      return yield* new SkillsError({ reason: "invalid-source", message: pathError });
    }
    if (!input.manifest.some((item) => isSkillEntry(item.path))) {
      return yield* new SkillsError({
        reason: "invalid-source",
        message: `Synced skill ${input.slug} is missing SKILL.md.`,
      });
    }

    const files: Array<SkillTreeFile> = [];
    let totalBytes = 0;
    for (const item of input.manifest) {
      const bytes = yield* input.readBlob(item.sha256);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_SYNCED_SKILL_BYTES) {
        return yield* new SkillsError({
          reason: "too-large",
          message: `Synced skill ${input.slug} exceeds ${MAX_SYNCED_SKILL_BYTES / 1024 / 1024} MiB.`,
        });
      }
      const actualHash = sha256HexBytes(bytes);
      if (actualHash !== item.sha256) {
        return yield* new SkillsError({
          reason: "invalid-source",
          message: `Blob digest mismatch for ${item.path} in synced skill ${input.slug}.`,
        });
      }
      files.push({
        path: item.path,
        bytes,
        ...(item.exec ? { executable: true } : {}),
      });
    }

    const expectedHash = canonicalTreeManifestHash(input.manifest);
    const skillFile = files.find((file) => isSkillEntry(file.path));
    const front =
      skillFile === undefined
        ? {}
        : parseSkillFrontmatter(new TextDecoder().decode(skillFile.bytes));
    const effectiveDescription = input.description ?? front.description;

    // Stage strictly outside `<userdata>/skills/` so `SkillDelivery` never links unapproved trees.
    yield* fs
      .makeDirectory(paths.profileStaging, { recursive: true })
      .pipe(Effect.mapError(io("Couldn't create the synced skill staging folder.")));
    const staged = path.join(paths.profileStaging, `${input.slug}.${yield* randomUuidV4}`);
    yield* writeTree(staged, files).pipe(
      Effect.mapError((error) =>
        isSkillsError(error) ? error : io(`Couldn't stage synced skill ${input.slug}.`)(error),
      ),
      Effect.onError(() => dropStaging(staged)),
    );

    const saved = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const entries = new Map(yield* Ref.get(manifest));
        const existing = entries.get(input.slug);
        const liveDir = path.join(paths.root, input.slug);
        const hadLive = yield* fs.exists(liveDir).pipe(Effect.orElseSucceed(() => false));
        // Never overwrite a pre-existing local or native skill that was not installed by sync.
        if (
          (existing !== undefined && existing.syncOwned !== true) ||
          (existing === undefined && hadLive)
        ) {
          if (hadLive && existing !== undefined) {
            const liveFiles = yield* readTree(
              liveDir,
              existing.execPaths !== undefined && existing.execPaths.length > 0
                ? { preservedExecPaths: new Set(existing.execPaths) }
                : undefined,
            ).pipe(Effect.orElseSucceed(() => null));
            if (
              liveFiles !== null &&
              canonicalTreeManifestHash(buildSkillManifest(liveFiles)) === expectedHash
            ) {
              yield* dropStaging(staged);
              return toStored(input.slug, existing);
            }
          }
          yield* dropStaging(staged);
          return yield* new SkillsError({
            reason: "slug-taken",
            message: `Refusing to overwrite locally installed skill "${input.slug}".`,
          });
        }
        const retired = path.join(paths.profileStaging, `${input.slug}.old.${yield* randomUuidV4}`);

        if (hadLive) {
          yield* fs.rename(liveDir, retired).pipe(
            Effect.mapError(io(`Couldn't replace ${input.slug}.`)),
            Effect.onError(() => dropStaging(staged)),
          );
        }
        const rollbackLive = Effect.gen(function* () {
          yield* fs.remove(liveDir, { recursive: true, force: true }).pipe(Effect.ignore);
          if (hadLive) yield* fs.rename(retired, liveDir).pipe(Effect.ignore);
          yield* dropStaging(staged);
        });
        yield* fs.rename(staged, liveDir).pipe(
          Effect.mapError(io(`Couldn't activate synced skill ${input.slug}.`)),
          Effect.onError(() => rollbackLive),
        );

        const execPaths = input.manifest.filter((item) => item.exec).map((item) => item.path);
        const now = yield* nowIso;
        const nextEntry: ManifestEntry = {
          name: input.slug,
          ...(effectiveDescription === undefined ? {} : { description: effectiveDescription }),
          source: input.source ?? { _tag: "local", path: liveDir },
          sourceSkillName: front.name ?? input.slug,
          installedAt: existing?.installedAt ?? now,
          updatedAt: now,
          contentHash: expectedHash,
          syncOwned: input.syncOwned ?? true,
          ...(execPaths.length > 0 ? { execPaths } : {}),
        };
        entries.set(input.slug, nextEntry);
        yield* writeManifest(entries).pipe(
          Effect.mapError(io("Couldn't save the skill store.")),
          Effect.onError(() => rollbackLive),
        );
        yield* Ref.set(manifest, entries);
        if (hadLive) yield* dropStaging(retired);
        return toStored(input.slug, nextEntry);
      }),
    );
    yield* bump;
    return saved;
  });

  const removeSyncedSkill = Effect.fn("SkillStore.removeSyncedSkill")(function* (slug: string) {
    const result = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const entries = new Map(yield* Ref.get(manifest));
        const existing = entries.get(slug);
        if (existing === undefined) {
          return { removed: false, reason: "not_found" } satisfies RemoveSyncedSkillResult;
        }
        // Never delete a locally installed or native skill that shares a slug with a synced tombstone.
        if (existing.syncOwned !== true) {
          return { removed: false, reason: "not_sync_owned" } satisfies RemoveSyncedSkillResult;
        }
        entries.delete(slug);
        yield* writeManifest(entries).pipe(Effect.mapError(io("Couldn't save the skill store.")));
        yield* Ref.set(manifest, entries);
        yield* fs.makeDirectory(paths.profileStaging, { recursive: true }).pipe(Effect.ignore);
        const retired = path.join(paths.profileStaging, `${slug}.removed.${yield* randomUuidV4}`);
        yield* fs.rename(path.join(paths.root, slug), retired).pipe(
          Effect.andThen(dropStaging(retired)),
          Effect.catch((error) =>
            Effect.logWarning("A removed synced skill folder could not be deleted.", {
              slug,
              error,
            }),
          ),
        );
        return { removed: true } satisfies RemoveSyncedSkillResult;
      }),
    );
    if (result.removed) yield* bump;
    return result;
  });

  const exportSyncableSkills = Effect.fn("SkillStore.exportSyncableSkills")(function* () {
    const entries = yield* Ref.get(manifest);
    const out: Array<ExportedSyncableSkill> = [];
    for (const [slug, entry] of [...entries.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
      if (entry.source._tag === "native" || entry.source._tag === "plugin") continue;
      const files = yield* readTree(
        path.join(paths.root, slug),
        entry.execPaths !== undefined && entry.execPaths.length > 0
          ? { preservedExecPaths: new Set(entry.execPaths) }
          : undefined,
      );
      const skillManifest = buildSkillManifest(files);
      out.push({
        slug,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        source: entry.source,
        contentHash: canonicalTreeManifestHash(skillManifest),
        syncOwned: entry.syncOwned === true,
        manifest: skillManifest,
        files,
      });
    }
    return out as ReadonlyArray<ExportedSyncableSkill>;
  });

  // Watch `<userdata>/skills/` with debounce (skipping `.staging` and `.tmp`) for external auto-updaters like unslop.
  yield* watchDirectoryPath(paths.root, watchSkillDirectoryEvents(paths.root)).pipe(
    Stream.debounce("250 millis"),
    Stream.runForEach(() => reloadFromDisk().pipe(Effect.ignore)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.forkScoped,
  );

  return SkillStore.of({
    list,
    get,
    read,
    preview,
    install,
    checkUpdate,
    applyUpdate,
    remove,
    importNative,
    registerPluginSkills,
    unregisterPluginSkills,
    linkNative,
    reloadFromDisk,
    applySyncedSkill,
    removeSyncedSkill,
    exportSyncableSkills,
    subscribeSyncChanges: PubSub.subscribe(syncChanges).pipe(Effect.map(Stream.fromSubscription)),
    revision: SubscriptionRef.get(revision),
    changes: SubscriptionRef.changes(revision),
  });
});

export const layer = Layer.effect(SkillStore, make);
