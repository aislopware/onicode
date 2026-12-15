// oxlint-disable effecttsgo/node-builtin-import -- a view's folder name is a sha256 of what it holds,
// and Effect's symlink has no type argument for Windows junctions.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { SkillsError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Cause from "effect/Cause";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { OnicodeSessionSkill } from "@onicode/provider-core/server/mcpSession";
import { fromLenientJson } from "@onicode/shared/schemaJson";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { skillStorePaths } from "./SkillStore.ts";
import { skillCatalogBytes } from "./skillTelemetry.ts";

/** Claude lists skills in 1% of the context window (4 characters a token) unless told otherwise. */
const CLAUDE_DEFAULT_LISTING_FRACTION = 0.01;
const CLAUDE_MAX_LISTING_FRACTION = 0.02;
const CLAUDE_LISTING_CONTEXT_TOKENS = 200_000;
const CLAUDE_MAX_DESCRIPTION_CHARS = 1_536;

export interface ListedSkill {
  readonly name: string;
  readonly description?: string | undefined;
}

/**
 * The fraction of the context window Claude needs to list every skill with its description, when
 * that is more than its default and than `configured`, the user's own setting; undefined when
 * those fit. Measured on 2.1.337: past the budget Claude cuts descriptions, plugin and `--add-dir`
 * skills first.
 */
export function claudeSkillListingFraction(
  skills: ReadonlyArray<ListedSkill>,
  configured?: number,
): number | undefined {
  const chars = skills.reduce(
    (total, skill) =>
      total +
      skill.name.length +
      Math.min(skill.description?.length ?? 0, CLAUDE_MAX_DESCRIPTION_CHARS) +
      4,
    0,
  );
  const needed = chars / (CLAUDE_LISTING_CONTEXT_TOKENS * 4);
  if (needed <= CLAUDE_DEFAULT_LISTING_FRACTION) return undefined;
  const raised = Math.min(CLAUDE_MAX_LISTING_FRACTION, Math.ceil(needed * 1.1 * 1000) / 1000);
  // `--settings` outranks the user's files, so passing a lower budget would cut theirs.
  return configured !== undefined && configured >= raised ? undefined : raised;
}

const decodeListingSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ skillListingBudgetFraction: Schema.optionalKey(Schema.Unknown) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/**
 * The skill listing budget the user's own Claude settings set: the value in the first of `files`,
 * highest precedence first, that sets a positive number. Read only; a missing or unreadable file
 * sets nothing.
 */
export const claudeConfiguredListingFraction = Effect.fn(
  "SkillDelivery.claudeConfiguredListingFraction",
)(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  for (const file of files) {
    const value = yield* fs.readFileString(file).pipe(
      Effect.flatMap(decodeListingSettings),
      Effect.map((settings) => settings.skillListingBudgetFraction),
      Effect.orElseSucceed(() => undefined),
    );
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
});

export interface ClaudeSkillDelivery {
  /** Passed as an additional directory; holds `.claude/skills/<slug>`. */
  readonly directory: string;
  /** Delivered names, so dispatch and the composer treat them as Claude's own. */
  readonly names: ReadonlyArray<string>;
  /** The view and the store, which Claude's own tools must not write. */
  readonly readOnly: ReadonlyArray<string>;
}

export interface AntigravityDeliveredSkill {
  readonly slug: string;
  readonly name: string;
}

export interface AntigravitySkillDelivery {
  /** Passed as `--add-dir`; holds `.agents/skills/<slug>` (or `.agents/skills.json` when exclude-only). */
  readonly directory: string;
  /** Separate `--add-dir` holding `.agents/skills.json` so toggling disabled skills keeps skill paths stable. */
  readonly excludeDirectory?: string;
  /** Ordered `--add-dir` folders to pass to agy. */
  readonly addDirs: ReadonlyArray<string>;
  /** Skills successfully materialized into `.agents/skills/<slug>` for this view. */
  readonly deliveredSkills: ReadonlyArray<AntigravityDeliveredSkill>;
}

/**
 * Read-only, content-addressed folders that hand Onicode's skills to providers: one per distinct set,
 * built once and shared by every session that needs the same set. A store change makes a new set,
 * so a running session keeps reading the view it started with.
 */
export class SkillDelivery extends Context.Service<
  SkillDelivery,
  {
    readonly claude: (input: {
      readonly skills: ReadonlyArray<OnicodeSessionSkill>;
      /** Names Claude already lists for the thread's folder: a clash is left out, not doubled. */
      readonly nativeNames: ReadonlyArray<string>;
    }) => Effect.Effect<ClaudeSkillDelivery | undefined, SkillsError>;
    readonly antigravity: (input: {
      readonly skills: ReadonlyArray<OnicodeSessionSkill>;
      /** Every name switched off for the thread, native and Onicode alike. */
      readonly disabled: ReadonlyArray<string>;
    }) => Effect.Effect<AntigravitySkillDelivery | undefined, SkillsError>;
    /**
     * Codex's one extra skills root for its app-server, holding a link per skill: Codex scans a
     * root recursively, so only these skills, not their folders' siblings, reach it.
     */
    readonly codex: (
      skills: ReadonlyArray<OnicodeSessionSkill>,
    ) => Effect.Effect<string | undefined, SkillsError>;
    /** The store's root, which skill views link into. */
    readonly storeRoot: string;
    /** Where every view lives, for providers that serve file reads themselves. */
    readonly viewsRoot: string;
  }
>()("onicode/skills/SkillDelivery") {}

function viewKey(parts: ReadonlyArray<string>): string {
  return NodeCrypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
}

const lower = (name: string) => name.toLowerCase();

const encodeSkillsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ exclude: Schema.Array(Schema.String) })),
);

/** Bounds for dereferenced Antigravity skill copies so symlink loops or linked deps cannot bloat views. */
const MAX_SKILL_COPY_FILES = 2_000;
const MAX_SKILL_COPY_BYTES = 32 * 1024 * 1024;
const MAX_SKILL_FINGERPRINT_DEPTH = 16;
const SKIPPED_SKILL_ENTRY_NAMES: ReadonlySet<string> = new Set([".git", ".DS_Store", "__MACOSX"]);
const DEPENDENCY_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", ".venv", "__pycache__"]);

const isInsideRoot = (realRoot: string, target: string): boolean => {
  const rel = NodePath.relative(realRoot, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
};

const MAX_SKILL_FINGERPRINT_CACHE = 512;
const MAX_SKILL_FINGERPRINT_WATCHED_PATHS = 64;
const SKILL_FINGERPRINT_CACHE_TTL_MS = 30_000;
const SKILL_FINGERPRINT_MTIME_SETTLE_MS = 2_000;
const ANTIGRAVITY_CACHE_DIR = "antigravity-cache-v1";
const MAX_ANTIGRAVITY_CACHE_ENTRIES = 256;
const ANTIGRAVITY_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const ANTIGRAVITY_CACHE_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

interface CachedSkillFingerprint {
  readonly at: number;
  readonly stamps: ReadonlyArray<readonly [string, string]>;
  readonly hash: string;
}

async function statStamp(
  filePath: string,
): Promise<{ readonly stamp: string; readonly mtimeMs: number | undefined }> {
  try {
    const stat = await NodeFSP.stat(filePath);
    const mtimeMs = Math.trunc(stat.mtimeMs);
    return { stamp: `${stat.size}:${mtimeMs}`, mtimeMs };
  } catch {
    return { stamp: "missing", mtimeMs: undefined };
  }
}

/**
 * Cheap tree fingerprint (`relPath`, `size`, `mtimeMs`) so in-place edits to native or store
 * skills produce a fresh Antigravity view without restarting the server. Memoized per-service
 * against settled stamps of all walked directories and files (up to a bounded cap) so repeated
 * session startups skip directory scans and symlink resolution while catching nested edits immediately.
 */
async function fingerprintSkillTree(
  rootDir: string,
  now: number,
  cache: Map<string, CachedSkillFingerprint>,
): Promise<string> {
  const realRoot = await NodeFSP.realpath(rootDir);
  const cached = cache.get(realRoot);
  if (
    cached !== undefined &&
    now >= cached.at &&
    now - cached.at < SKILL_FINGERPRINT_CACHE_TTL_MS
  ) {
    let valid = true;
    for (const [watchedPath, expectedStamp] of cached.stamps) {
      const current = await statStamp(watchedPath);
      if (
        current.stamp !== expectedStamp ||
        (current.mtimeMs !== undefined && now - current.mtimeMs < SKILL_FINGERPRINT_MTIME_SETTLE_MS)
      ) {
        valid = false;
        break;
      }
    }
    if (valid) {
      cache.delete(realRoot);
      cache.set(realRoot, cached);
      return cached.hash;
    }
  }
  const rootStat = await NodeFSP.stat(realRoot);
  const rootMtimeMs = Math.trunc(rootStat.mtimeMs);
  const watchedStamps: Array<readonly [string, string]> = [
    [realRoot, `${rootStat.size}:${rootMtimeMs}`],
  ];
  let stampsCacheable = now - rootMtimeMs >= SKILL_FINGERPRINT_MTIME_SETTLE_MS;
  const recordWatched = (entryPath: string, stat: NodeFS.Stats) => {
    if (!stampsCacheable) return;
    if (watchedStamps.length >= MAX_SKILL_FINGERPRINT_WATCHED_PATHS) {
      stampsCacheable = false;
      return;
    }
    const mtimeMs = Math.trunc(stat.mtimeMs);
    if (now - mtimeMs < SKILL_FINGERPRINT_MTIME_SETTLE_MS) {
      stampsCacheable = false;
      return;
    }
    watchedStamps.push([entryPath, `${stat.size}:${mtimeMs}`]);
  };
  const ancestors = new Set<string>([realRoot]);
  const entries: Array<string> = [];
  let fileCount = 0;

  async function walk(dir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_FINGERPRINT_DEPTH || fileCount >= MAX_SKILL_COPY_FILES) return;
    const dirents = await NodeFSP.readdir(dir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (fileCount >= MAX_SKILL_COPY_FILES) break;
      if (SKIPPED_SKILL_ENTRY_NAMES.has(dirent.name) || DEPENDENCY_DIR_NAMES.has(dirent.name)) {
        continue;
      }
      const full = NodePath.join(dir, dirent.name);
      const rel = relPrefix === "" ? dirent.name : `${relPrefix}/${dirent.name}`;
      let stat: NodeFS.Stats;
      let realTarget: string;
      try {
        stat = await NodeFSP.stat(full);
        realTarget = await NodeFSP.realpath(full);
      } catch {
        continue;
      }
      if (!isInsideRoot(realRoot, realTarget)) continue;
      recordWatched(full, stat);
      if (stat.isDirectory()) {
        if (ancestors.has(realTarget)) continue;
        ancestors.add(realTarget);
        try {
          await walk(full, rel, depth + 1);
        } finally {
          ancestors.delete(realTarget);
        }
      } else if (stat.isFile()) {
        fileCount += 1;
        entries.push(`${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      }
    }
  }

  await walk(realRoot, "", 0);
  const hash = NodeCrypto.createHash("sha256")
    .update(entries.join("\0"))
    .digest("hex")
    .slice(0, 16);
  if (stampsCacheable) {
    cache.delete(realRoot);
    if (cache.size >= MAX_SKILL_FINGERPRINT_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(realRoot, { at: now, stamps: watchedStamps, hash });
  } else {
    cache.delete(realRoot);
  }
  return hash;
}

/**
 * Copies one skill into `destDir` with confined dereferencing, ancestor cycle detection,
 * dependency-dir skipping, and file/byte caps using copy-on-write when supported.
 */
async function copySkillTree(srcDir: string, destDir: string): Promise<void> {
  const realRoot = await NodeFSP.realpath(srcDir);
  const ancestors = new Set<string>([realRoot]);
  let files = 0;
  let bytes = 0;

  async function walkCopy(src: string, dst: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_FINGERPRINT_DEPTH) {
      throw new Error(`Skill directory depth exceeded ${MAX_SKILL_FINGERPRINT_DEPTH}.`);
    }
    await NodeFSP.mkdir(dst, { recursive: true });
    const dirents = await NodeFSP.readdir(src, { withFileTypes: true });
    for (const dirent of dirents) {
      if (SKIPPED_SKILL_ENTRY_NAMES.has(dirent.name) || DEPENDENCY_DIR_NAMES.has(dirent.name)) {
        continue;
      }
      const srcChild = NodePath.join(src, dirent.name);
      const dstChild = NodePath.join(dst, dirent.name);
      let stat: NodeFS.Stats;
      let realTarget: string;
      try {
        stat = await NodeFSP.stat(srcChild);
        realTarget = await NodeFSP.realpath(srcChild);
      } catch {
        // Skip broken symlinks or unreadable entries rather than dropping the entire skill.
        continue;
      }
      if (!isInsideRoot(realRoot, realTarget)) {
        continue;
      }
      if (stat.isDirectory()) {
        if (ancestors.has(realTarget)) {
          throw new Error(`Symlink cycle detected in skill at ${dirent.name}.`);
        }
        ancestors.add(realTarget);
        try {
          await walkCopy(srcChild, dstChild, depth + 1);
        } finally {
          ancestors.delete(realTarget);
        }
      } else if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
        if (files > MAX_SKILL_COPY_FILES) {
          throw new Error(`Skill exceeded ${MAX_SKILL_COPY_FILES} files.`);
        }
        if (bytes > MAX_SKILL_COPY_BYTES) {
          throw new Error(`Skill exceeded ${MAX_SKILL_COPY_BYTES} bytes.`);
        }
        await NodeFSP.copyFile(srcChild, dstChild, NodeFS.constants.COPYFILE_FICLONE);
      }
    }
  }

  await walkCopy(realRoot, destDir, 0);
}

/** Copies a cached skill tree with CoW clones so writes in a view never mutate the shared cache. */
async function cloneTree(srcDir: string, dstDir: string): Promise<void> {
  await NodeFSP.mkdir(dstDir, { recursive: true });
  const dirents = await NodeFSP.readdir(srcDir, { withFileTypes: true });
  for (const dirent of dirents) {
    const srcChild = `${srcDir}/${dirent.name}`;
    const dstChild = `${dstDir}/${dirent.name}`;
    if (dirent.isDirectory()) {
      await cloneTree(srcChild, dstChild);
    } else if (dirent.isFile()) {
      await NodeFSP.copyFile(srcChild, dstChild, NodeFS.constants.COPYFILE_FICLONE);
    }
  }
}

async function lstatKindAndMtime(
  targetPath: string,
): Promise<{ readonly isDirectory: boolean; readonly mtimeMs: number } | undefined> {
  try {
    const stat = await NodeFSP.lstat(targetPath);
    return { isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const paths = skillStorePaths(path, config.stateDir);
  const lock = yield* Semaphore.make(1);
  const fingerprintCache = new Map<string, CachedSkillFingerprint>();
  const cacheRoot = path.join(paths.delivery, ANTIGRAVITY_CACHE_DIR);
  const startupNowMs = yield* Clock.currentTimeMillis;

  // Drop transient per-run views and old cache versions while keeping the current copy cache warm.
  const deliveryEntries = yield* fs
    .readDirectory(paths.delivery)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  for (const entry of deliveryEntries) {
    if (entry === ANTIGRAVITY_CACHE_DIR) continue;
    yield* fs
      .remove(path.join(paths.delivery, entry), { recursive: true, force: true })
      .pipe(Effect.ignore);
  }
  const cacheRootInfo = yield* Effect.promise(() => lstatKindAndMtime(cacheRoot));
  if (cacheRootInfo !== undefined && !cacheRootInfo.isDirectory) {
    // Never follow a symlink or leave a colliding file at cacheRoot.
    yield* fs.remove(cacheRoot, { recursive: true, force: true }).pipe(Effect.ignore);
  } else if (cacheRootInfo !== undefined) {
    const cacheEntries = yield* fs
      .readDirectory(cacheRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const retainedCache: Array<{ readonly dir: string; readonly mtimeMs: number }> = [];
    for (const entry of cacheEntries) {
      const dir = path.join(cacheRoot, entry);
      if (entry.startsWith(".")) {
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
        continue;
      }
      const info = yield* Effect.promise(() => lstatKindAndMtime(dir));
      if (info === undefined || !info.isDirectory) {
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
        continue;
      }
      let mtimeMs = info.mtimeMs;
      if (mtimeMs > startupNowMs) {
        const clampedSec = Math.floor(startupNowMs / 1000);
        yield* fs.utimes(dir, clampedSec, clampedSec).pipe(Effect.ignore);
        mtimeMs = startupNowMs;
      }
      if (startupNowMs - mtimeMs > ANTIGRAVITY_CACHE_MAX_AGE_MS) {
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
        continue;
      }
      retainedCache.push({ dir, mtimeMs });
    }
    if (retainedCache.length > MAX_ANTIGRAVITY_CACHE_ENTRIES) {
      retainedCache.sort((left, right) => right.mtimeMs - left.mtimeMs);
      for (const stale of retainedCache.slice(MAX_ANTIGRAVITY_CACHE_ENTRIES)) {
        yield* fs.remove(stale.dir, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    }
  }

  /** Builds `<delivery>/<provider>/<key>` once: a temp folder renamed into place. */
  const ensureView = Effect.fn("SkillDelivery.ensureView")(function* (
    provider: string,
    key: string,
    build: (directory: string) => Effect.Effect<void, PlatformError | Cause.UnknownError>,
  ) {
    const directory = path.join(paths.delivery, provider, key);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false))) return directory;
        const temp = path.join(paths.delivery, provider, `.${key}.${yield* randomUuidV4}`);
        yield* fs.makeDirectory(temp, { recursive: true });
        yield* build(temp).pipe(
          Effect.andThen(fs.rename(temp, directory)),
          Effect.onError(() =>
            fs.remove(temp, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
        return directory;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new SkillsError({
              reason: "io",
              message: `Couldn't prepare Onicode's skills for ${provider}.`,
              cause,
            }),
        ),
      ),
    );
  });

  const recordCatalog = Effect.fnUntraced(function* (
    provider: FeatureMetrics.ProviderKind,
    skills: ReadonlyArray<OnicodeSessionSkill>,
  ) {
    const bytes = skillCatalogBytes(skills);
    yield* Effect.annotateCurrentSpan({
      "skills.count": skills.length,
      "skills.catalog_bytes": bytes,
    });
    yield* FeatureMetrics.sample(FeatureMetrics.contextBytes, bytes, {
      provider,
      part: "skills_catalog",
    });
  });

  /** Links each skill folder under `skillsDir`; agents follow the links, the store stays the only copy. */
  const linkSkills = Effect.fn("SkillDelivery.linkSkills")(function* (
    skillsDir: string,
    skills: ReadonlyArray<OnicodeSessionSkill>,
  ) {
    yield* fs.makeDirectory(skillsDir, { recursive: true });
    const linked = new Set<string>();
    for (const skill of skills) {
      if (linked.has(lower(skill.slug))) continue;
      linked.add(lower(skill.slug));
      const link = path.join(skillsDir, skill.slug);
      // Directory symlinks need elevation or Developer Mode on Windows; junctions do not.
      yield* Effect.tryPromise({
        try: () =>
          NodeFSP.symlink(skill.directory, link, platform === "win32" ? "junction" : "dir"),
        catch: (cause) => new Cause.UnknownError(cause, "Could not link a skill folder."),
      });
    }
  });

  const claude = Effect.fn("SkillDelivery.claude")(function* (input: {
    readonly skills: ReadonlyArray<OnicodeSessionSkill>;
    readonly nativeNames: ReadonlyArray<string>;
  }) {
    const native = new Set(input.nativeNames.map(lower));
    const skills = input.skills
      .filter((skill) => !native.has(lower(skill.name)))
      .toSorted((left, right) => left.slug.localeCompare(right.slug));
    yield* recordCatalog("claudeAgent", skills);
    if (skills.length === 0) return undefined;
    const key = viewKey(
      skills.map((skill) => `${skill.slug}@${skill.contentHash}@${skill.directory}`),
    );
    const directory = yield* ensureView("claude", key, (temp) =>
      linkSkills(path.join(temp, ".claude", "skills"), skills),
    );
    return {
      directory,
      names: skills.map((skill) => skill.name),
      readOnly: [directory, paths.root],
    } satisfies ClaudeSkillDelivery;
  });

  const touchAntigravityCacheDir = Effect.fnUntraced(function* (cacheDir: string, nowMs: number) {
    const info = yield* Effect.promise(() => lstatKindAndMtime(cacheDir));
    if (info === undefined || !info.isDirectory) return;
    if (nowMs - info.mtimeMs > ANTIGRAVITY_CACHE_TOUCH_INTERVAL_MS || info.mtimeMs > nowMs) {
      const nowSec = Math.floor(nowMs / 1000);
      yield* fs.utimes(cacheDir, nowSec, nowSec).pipe(Effect.ignore);
    }
  });

  /**
   * Ensures one skill copy exists in `<delivery>/antigravity-cache-v1/<key>` and CoW-clones it into
   * `skillsDir/<slug>`. Isolated per skill so one unreadable/cyclic skill cannot drop the whole view.
   */
  const materializeAntigravitySkill = Effect.fn("SkillDelivery.materializeAntigravitySkill")(
    function* (skillsDir: string, skill: OnicodeSessionSkill, fingerprint: string, nowMs: number) {
      const cacheKey = viewKey([skill.slug, fingerprint, skill.directory]);
      const cacheDir = path.join(cacheRoot, cacheKey);
      const ready = yield* Effect.gen(function* () {
        const existing = yield* Effect.promise(() => lstatKindAndMtime(cacheDir));
        if (existing === undefined || !existing.isDirectory) {
          if (existing !== undefined) {
            // Remove a colliding file or symlink before renaming the freshly copied directory into place.
            yield* fs.remove(cacheDir, { recursive: true, force: true }).pipe(Effect.ignore);
          }
          const rootInfo = yield* Effect.promise(() => lstatKindAndMtime(cacheRoot));
          if (rootInfo !== undefined && !rootInfo.isDirectory) {
            yield* fs.remove(cacheRoot, { recursive: true, force: true }).pipe(Effect.ignore);
          }
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const temp = path.join(cacheRoot, `.${cacheKey}.${yield* randomUuidV4}`);
          yield* Effect.tryPromise({
            try: () => copySkillTree(skill.directory, temp),
            catch: (cause) => new Cause.UnknownError(cause, "Could not copy a skill folder."),
          }).pipe(
            Effect.andThen(fs.rename(temp, cacheDir)),
            Effect.onError(() =>
              fs.remove(temp, { recursive: true, force: true }).pipe(Effect.ignore),
            ),
          );
        } else {
          yield* touchAntigravityCacheDir(cacheDir, nowMs);
        }
        const targetDir = path.join(skillsDir, skill.slug);
        yield* Effect.tryPromise({
          try: () => cloneTree(cacheDir, targetDir),
          catch: (cause) => new Cause.UnknownError(cause, "Could not materialize a skill view."),
        }).pipe(
          Effect.onError(() =>
            fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Skipped a skill that could not be copied for Antigravity.", {
            slug: skill.slug,
            cause,
          }).pipe(
            Effect.andThen(
              FeatureMetrics.count(FeatureMetrics.skillsCopyFailed, { provider: "antigravity" }),
            ),
            Effect.as(false),
          ),
        ),
      );
      return { copied: ready };
    },
  );

  const antigravity = Effect.fn("SkillDelivery.antigravity")(function* (input: {
    readonly skills: ReadonlyArray<OnicodeSessionSkill>;
    readonly disabled: ReadonlyArray<string>;
  }) {
    const disabled = new Set(input.disabled.map(lower));
    const skills = input.skills
      .filter((skill) => !disabled.has(lower(skill.name)))
      .toSorted((left, right) => left.slug.localeCompare(right.slug));
    const exclude = [...new Set(input.disabled)].toSorted();
    yield* recordCatalog("antigravity", skills);
    if (skills.length === 0 && exclude.length === 0) return undefined;
    const now = yield* Clock.currentTimeMillis;

    let skillsDirectory: string | undefined;
    const deliveredSkills: Array<AntigravityDeliveredSkill> = [];
    if (skills.length > 0) {
      const fingerprinted = yield* Effect.forEach(skills, (skill) =>
        Effect.tryPromise({
          try: () => fingerprintSkillTree(skill.directory, now, fingerprintCache),
          catch: () => skill.contentHash,
        }).pipe(
          Effect.orElseSucceed(() => skill.contentHash),
          Effect.map((treeHash) => ({ skill, fingerprint: `${skill.contentHash}#${treeHash}` })),
        ),
      );
      const skillsKey = viewKey(
        fingerprinted.map(
          ({ skill, fingerprint }) => `${skill.slug}@${fingerprint}@${skill.directory}`,
        ),
      );
      skillsDirectory = yield* ensureView("antigravity", skillsKey, (temp) =>
        Effect.gen(function* () {
          const skillsDir = path.join(temp, ".agents", "skills");
          yield* fs.makeDirectory(skillsDir, { recursive: true });
          const seen = new Set<string>();
          for (const { skill, fingerprint } of fingerprinted) {
            if (seen.has(lower(skill.slug))) continue;
            seen.add(lower(skill.slug));
            yield* materializeAntigravitySkill(skillsDir, skill, fingerprint, now);
          }
        }),
      );
      // Keep active cache entries fresh across long server uptimes even on warm view hits.
      const touched = new Set<string>();
      for (const { skill, fingerprint } of fingerprinted) {
        const slugKey = lower(skill.slug);
        if (touched.has(slugKey)) continue;
        touched.add(slugKey);
        const cacheDir = path.join(cacheRoot, viewKey([skill.slug, fingerprint, skill.directory]));
        yield* touchAntigravityCacheDir(cacheDir, now);
      }
      const materialized = new Set(
        (yield* fs
          .readDirectory(path.join(skillsDirectory, ".agents", "skills"))
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).map(lower),
      );
      const seenDelivered = new Set<string>();
      for (const skill of skills) {
        const keySlug = lower(skill.slug);
        if (seenDelivered.has(keySlug) || !materialized.has(keySlug)) continue;
        seenDelivered.add(keySlug);
        deliveredSkills.push({ slug: skill.slug, name: skill.name });
      }
    }

    // A top-level exclude in an added folder's skills.json hides repo, user and skills.json
    // skills for this process; kept in its own view so toggling disabled skills keeps skill paths stable.
    let excludeDirectory: string | undefined;
    if (exclude.length > 0) {
      const excludeKey = viewKey(["--exclude--", ...exclude]);
      excludeDirectory = yield* ensureView("antigravity-exclude", excludeKey, (temp) =>
        Effect.gen(function* () {
          const agentsDir = path.join(temp, ".agents");
          yield* fs.makeDirectory(agentsDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(agentsDir, "skills.json"),
            `${encodeSkillsJson({ exclude })}\n`,
          );
        }),
      );
    }

    const addDirs = [
      ...(skillsDirectory === undefined ? [] : [skillsDirectory]),
      ...(excludeDirectory === undefined ? [] : [excludeDirectory]),
    ];
    const directory = skillsDirectory ?? excludeDirectory!;
    const separateExcludeDirectory =
      skillsDirectory !== undefined && excludeDirectory !== undefined
        ? excludeDirectory
        : undefined;
    return {
      directory,
      ...(separateExcludeDirectory === undefined
        ? {}
        : { excludeDirectory: separateExcludeDirectory }),
      addDirs,
      deliveredSkills,
    } satisfies AntigravitySkillDelivery;
  });

  const codex = Effect.fn("SkillDelivery.codex")(function* (
    input: ReadonlyArray<OnicodeSessionSkill>,
  ) {
    const skills = input.toSorted((left, right) => left.slug.localeCompare(right.slug));
    if (skills.length === 0) return undefined;
    const key = viewKey(
      skills.map((skill) => `${skill.slug}@${skill.contentHash}@${skill.directory}`),
    );
    return yield* ensureView("codex", key, (temp) => linkSkills(temp, skills));
  });

  return SkillDelivery.of({
    claude,
    antigravity,
    codex,
    storeRoot: paths.root,
    viewsRoot: paths.delivery,
  });
});

export const layer = Layer.effect(SkillDelivery, make);
