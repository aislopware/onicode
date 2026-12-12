// oxlint-disable effecttsgo/node-builtin-import -- Template freshness checks require nanosecond mtime stat and directory size traversal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeJsonText, isJsonObject, toJsonText } from "../cdp/json.ts";
import type { SecureFs } from "../core/SecureFs.ts";
import {
  CLONE_EXTRA_SKIP,
  IMPORT_MARKER,
  copyProfile,
  readImportGeneration,
  removeTree,
  swapIntoTemplate,
} from "../profile/copy.ts";
import { acquireTemplateLock } from "../profile/locks.ts";
import { listProfiles, sameDir } from "./profiles.ts";

export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface ProfileStamp {
  readonly maxMtimeNs: bigint;
  readonly cookiesBytes: number;
}

export interface ImportStats {
  readonly files: number;
  readonly bytes: number;
  readonly ms: number;
  readonly copiedCookies: boolean;
  readonly failedCritical: ReadonlyArray<string>;
}

export const realBrowserRootFor = (obuRoot: string, id: string): string =>
  NodePath.join(obuRoot, "realbrowser", id);

export const templateDirFor = (obuRoot: string, id: string): string =>
  NodePath.join(realBrowserRootFor(obuRoot, id), "template");

export const sourceMetaPathFor = (obuRoot: string, id: string): string =>
  NodePath.join(realBrowserRootFor(obuRoot, id), "profile-source.json");

export const hasTemplate = (obuRoot: string, id: string): boolean => {
  try {
    return NodeFS.statSync(templateDirFor(obuRoot, id)).isDirectory();
  } catch {
    return false;
  }
};

const fileMtimeNs = (path: string): bigint | undefined => {
  try {
    return NodeFS.statSync(path, { bigint: true }).mtimeNs;
  } catch {
    return undefined;
  }
};

const shallowDirMaxMtimeNs = (dir: string): bigint => {
  let maxNs = fileMtimeNs(dir) ?? 0n;
  try {
    const entries = NodeFS.readdirSync(dir).slice(0, 128);
    for (const entry of entries) {
      const ns = fileMtimeNs(NodePath.join(dir, entry));
      if (ns !== undefined && ns > maxNs) maxNs = ns;
    }
  } catch {
    // Directory missing or unreadable.
  }
  return maxNs;
};

/** Computes max nanosecond mtime across auth/storage files plus cookie DB byte size. */
export const profileStateStamp = (profileDir: string): ProfileStamp => {
  const directFiles = [
    NodePath.join(profileDir, "Cookies"),
    NodePath.join(profileDir, "Cookies-wal"),
    NodePath.join(profileDir, "Cookies-journal"),
    NodePath.join(profileDir, "Network", "Cookies"),
    NodePath.join(profileDir, "Network", "Cookies-wal"),
    NodePath.join(profileDir, "Network", "Cookies-journal"),
    NodePath.join(profileDir, "Preferences"),
  ];
  let maxMtimeNs = 0n;
  for (const file of directFiles) {
    const ns = fileMtimeNs(file);
    if (ns !== undefined && ns > maxMtimeNs) maxMtimeNs = ns;
  }
  for (const dir of [
    NodePath.join(profileDir, "Local Storage", "leveldb"),
    NodePath.join(profileDir, "Session Storage"),
    NodePath.join(profileDir, "WebStorage"),
  ]) {
    const ns = shallowDirMaxMtimeNs(dir);
    if (ns > maxMtimeNs) maxMtimeNs = ns;
  }

  let cookiesBytes = 0;
  for (const cookiePath of [
    NodePath.join(profileDir, "Network", "Cookies"),
    NodePath.join(profileDir, "Cookies"),
  ]) {
    try {
      cookiesBytes = NodeFS.statSync(cookiePath).size;
      break;
    } catch {
      // Try fallback location.
    }
  }

  return { maxMtimeNs, cookiesBytes };
};

const sourceProfileStamps = (
  root: string,
): { readonly localStateMtimeNs: bigint; readonly stamps: ReadonlyMap<string, ProfileStamp> } => {
  const localStateMtimeNs = fileMtimeNs(NodePath.join(root, "Local State")) ?? 0n;
  const stamps = new Map<string, ProfileStamp>();
  for (const profile of listProfiles(root)) {
    stamps.set(profile.key, profileStateStamp(profile.path));
  }
  return { localStateMtimeNs, stamps };
};

const profileDirForKey = (root: string, key: string): string =>
  key.length === 0 || key === "." ? root : NodePath.join(root, key);

const dirStats = (dir: string): { readonly files: number; readonly bytes: number } => {
  let files = 0;
  let bytes = 0;
  const stack: Array<string> = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += NodeFS.lstatSync(full).size;
        } catch {
          // Ignore disappeared files.
        }
      }
    }
  }
  return { files, bytes };
};

/**
 * Clears Chrome's crash-restore markers (`exit_type: "Crashed"` / `exited_cleanly: false`) inside a
 * cloned template so importing a live browser does not trigger the "Restore pages?" bubble.
 */
export const sanitizeClonedPreferences = Effect.fn("template.sanitizeClonedPreferences")(function* (
  templateRoot: string,
  fs: SecureFs["Service"],
) {
  const candidates: Array<string> = [NodePath.join(templateRoot, "Preferences")];
  const entries = yield* fs.readDir(templateRoot).pipe(Effect.orElseSucceed(() => [] as const));
  for (const entry of entries) {
    candidates.push(NodePath.join(templateRoot, entry, "Preferences"));
  }

  for (const prefPath of candidates) {
    const stat = yield* fs.lstat(prefPath).pipe(Effect.orElseSucceed(() => undefined));
    if (stat === undefined || !stat.isFile || stat.isSymbolicLink) continue;

    const raw = yield* Effect.result(fs.readFileNoFollow(prefPath));
    if (Result.isFailure(raw)) continue;
    const decoded = yield* Effect.result(decodeJsonText(new TextDecoder().decode(raw.success)));
    if (Result.isFailure(decoded) || !isJsonObject(decoded.success)) continue;
    const profileObj = decoded.success.profile;
    if (!isJsonObject(profileObj)) continue;

    let changed = false;
    const updatedProfile: Record<string, Schema.Json> = { ...profileObj };
    if (updatedProfile.exit_type === "Crashed") {
      updatedProfile.exit_type = "Normal";
      changed = true;
    }
    if (updatedProfile.exited_cleanly === false) {
      updatedProfile.exited_cleanly = true;
      changed = true;
    }
    if (changed) {
      const next: Schema.JsonObject = { ...decoded.success, profile: updatedProfile };
      yield* fs.writeFile(prefPath, toJsonText(next)).pipe(Effect.ignore);
    }
  }
});

/**
 * Atomically copies a user's real browser root into `<obuRoot>/realbrowser/<id>/template` under the
 * O_EXCL template lock, recording pre-copy freshness stamps in `profile-source.json`.
 */
export const importTemplate = Effect.fn("template.importTemplate")(function* (
  obuRoot: string,
  id: string,
  src: string,
  fs: SecureFs["Service"],
): Effect.fn.Return<ImportStats, TemplateError> {
  const srcStat = yield* fs.stat(src).pipe(Effect.orElseSucceed(() => undefined));
  if (srcStat === undefined || !srcStat.isDirectory) {
    return yield* new TemplateError({ reason: `profile dir not found: ${src}` });
  }

  const root = realBrowserRootFor(obuRoot, id);
  yield* fs
    .createDirAll(root)
    .pipe(
      Effect.mapError(
        (error) => new TemplateError({ reason: `cannot create ${root}: ${error.message}` }),
      ),
    );

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* acquireTemplateLock(root, { attempts: 1 });
      if (lock === undefined) {
        return yield* new TemplateError({
          reason:
            "browser template is busy; retry import after the current session finishes syncing",
        });
      }

      const tmp = NodePath.join(root, "template.tmp");
      yield* removeTree(tmp);

      // Snapshot stamps before copying so concurrent browser writes trigger a future refresh.
      const { localStateMtimeNs, stamps } = sourceProfileStamps(src);
      const startedMs = yield* Clock.currentTimeMillis;
      const copyReport = yield* copyProfile(src, tmp, fs, CLONE_EXTRA_SKIP);

      const tmpStat = yield* fs.lstat(tmp).pipe(Effect.orElseSucceed(() => undefined));
      if (tmpStat === undefined || !tmpStat.isDirectory) {
        return yield* new TemplateError({ reason: "profile copy produced no directory" });
      }

      yield* sanitizeClonedPreferences(tmp, fs);

      const nowNanos = yield* Clock.currentTimeNanos;
      const generation = `${nowNanos}-${process.pid}`;
      yield* fs
        .writeFile(NodePath.join(tmp, IMPORT_MARKER), generation)
        .pipe(
          Effect.mapError(
            (error) =>
              new TemplateError({ reason: `cannot mark the imported template: ${error.message}` }),
          ),
        );

      const templateDir = NodePath.join(root, "template");
      const oldDir = NodePath.join(root, "template.old");
      const swapped = yield* swapIntoTemplate(tmp, templateDir, oldDir, fs);
      if (!swapped) {
        yield* removeTree(tmp);
        return yield* new TemplateError({ reason: `cannot install template at ${templateDir}` });
      }

      const { files, bytes } = dirStats(templateDir);
      const finishedMs = yield* Clock.currentTimeMillis;

      const profileStampsJson: Record<string, Schema.Json> = {};
      for (const [key, stamp] of stamps.entries()) {
        profileStampsJson[key] = {
          max_mtime_ns: stamp.maxMtimeNs.toString(),
          cookies_bytes: stamp.cookiesBytes,
        };
      }

      const meta: Schema.JsonObject = {
        source: src,
        imported_at: Math.floor(finishedMs / 1000),
        files,
        bytes,
        copied_cookies: copyReport.copiedCookies,
        failed_critical: [...copyReport.failedCritical],
        local_state_mtime_ns: localStateMtimeNs.toString(),
        profile_stamps: profileStampsJson,
      };
      yield* fs.writeFile(sourceMetaPathFor(obuRoot, id), toJsonText(meta)).pipe(Effect.ignore);

      return {
        files,
        bytes,
        ms: Math.max(0, finishedMs - startedMs),
        copiedCookies: copyReport.copiedCookies,
        failedCritical: copyReport.failedCritical,
      } satisfies ImportStats;
    }),
  );
});

const readSourceMeta = (obuRoot: string, id: string): Schema.JsonObject | undefined => {
  try {
    const raw = NodeFS.readFileSync(sourceMetaPathFor(obuRoot, id), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const templateSource = (obuRoot: string, id: string): string | undefined => {
  const meta = readSourceMeta(obuRoot, id);
  return meta !== undefined && typeof meta.source === "string" ? meta.source : undefined;
};

export const templateMatches = (obuRoot: string, id: string, root: string): boolean => {
  if (!hasTemplate(obuRoot, id)) return false;
  const src = templateSource(obuRoot, id);
  return src !== undefined && sameDir(src, root);
};

const parseBigIntSafe = (value: unknown): bigint | undefined => {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) return undefined;
  return BigInt(value);
};

/** Returns `true` when the clone template matches `root` and source auth/storage is not newer. */
export const templateIsFresh = (
  obuRoot: string,
  id: string,
  root: string,
  profileKey: string,
): boolean => {
  if (!templateMatches(obuRoot, id, root)) return false;
  const meta = readSourceMeta(obuRoot, id);
  if (meta === undefined) return false;

  const currentLocal = fileMtimeNs(NodePath.join(root, "Local State")) ?? 0n;
  const currentProfile = profileStateStamp(profileDirForKey(root, profileKey));

  const stamps = meta.profile_stamps;
  if (isJsonObject(stamps)) {
    const savedLocal = parseBigIntSafe(meta.local_state_mtime_ns);
    if (savedLocal !== undefined && currentLocal > savedLocal) return false;
    const entry = stamps[profileKey];
    if (!isJsonObject(entry)) return false;
    const savedNs = parseBigIntSafe(entry.max_mtime_ns) ?? 0n;
    const savedCookies = typeof entry.cookies_bytes === "number" ? entry.cookies_bytes : 0;
    return currentProfile.maxMtimeNs <= savedNs && currentProfile.cookiesBytes === savedCookies;
  }

  const importedAtSecs = typeof meta.imported_at === "number" ? Math.floor(meta.imported_at) : 0;
  const importedAtNs = BigInt(Math.max(0, importedAtSecs)) * 1_000_000_000n;
  return currentLocal <= importedAtNs && currentProfile.maxMtimeNs <= importedAtNs;
};

export const templateImportGeneration = (
  obuRoot: string,
  id: string,
  fs: SecureFs["Service"],
): Effect.Effect<string | undefined> => readImportGeneration(templateDirFor(obuRoot, id), fs);

export const forgetTemplate = Effect.fn("template.forgetTemplate")(function* (
  obuRoot: string,
  id: string,
) {
  if (id.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(id)) {
    return yield* new TemplateError({ reason: `invalid browser id '${id}'` });
  }
  const root = realBrowserRootFor(obuRoot, id);
  if (!NodeFS.existsSync(root)) return false;
  yield* removeTree(root);
  return true;
});
