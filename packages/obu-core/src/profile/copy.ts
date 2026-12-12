// oxlint-disable effecttsgo/node-builtin-import -- Profile copy and atomic template swap require Node fs O_NOFOLLOW writes and recursive cleanup.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { SecureFs } from "../core/SecureFs.ts";
import { acquireTemplateLock, isPidAlive } from "./locks.ts";

/** Maximum directory nesting depth copied from a profile; prevents symlink/self-referential blowups. */
export const MAX_COPY_DEPTH = 32;

export const IMPORT_MARKER = ".obu-import";

/** Files and directories excluded from seasoned/clone profile copy-in and sync-back (parity with Rust obu v4.15.0). */
export const SKIP_ON_COPY: ReadonlySet<string> = new Set([
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "lockfile",
  ".obu-owner",
  "Crashpad",
  "Crash Reports",
  "RunningChromeVersion",
  "DevToolsActivePort",
  "BrowserMetrics-spare.pma",
  "CrashpadMetrics-active.pma",
  "CrashpadMetrics.pma",
  "Cache",
  "Code Cache",
  "GPUCache",
  "GPUPersistentCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GraphiteDawnCache",
  "GrShaderCache",
  "ShaderCache",
  "Media Cache",
  "CacheStorage",
  "ScriptCache",
  "blob_storage",
  "component_crx_cache",
  "extensions_crx_cache",
  "WasmTtsEngine",
  "Safe Browsing",
  "BrowserMetrics",
  "OnDeviceHeadSuggestModel",
  "OptGuideOnDeviceModel",
  "OptimizationGuideModelsManifest",
  "OptimizationGuidePredictionModels",
  "OptimizationHints",
  "CertificateRevocation",
  "ActorSafetyLists",
  "Crowd Deny",
  "Subresource Filter",
  "PKIMetadata",
  "ZxcvbnData",
  "SafetyTips",
  "MEIPreload",
  "hyphen-data",
  "Snapshots",
  "Sync Data",
  "Web Applications",
  "WebApps",
  "PreferredApps",
  ".obu-xdg-data",
  "PersistentOriginTrials",
  "Shared Dictionary",
  "Segmentation Platform",
]);

/** Session-restore files excluded when cloning a user's real browser so cloned launches open clean. */
export const CLONE_EXTRA_SKIP: ReadonlySet<string> = new Set([
  "Current Session",
  "Current Tabs",
  "Last Session",
  "Last Tabs",
  "Sessions",
  "Sessions_Encrypted",
]);

/** Auth-critical filenames whose copy failures are surfaced to the caller. */
export const CRITICAL_AUTH_FILES: ReadonlySet<string> = new Set([
  "Cookies",
  "Cookies-wal",
  "Cookies-journal",
  "Local State",
  "Preferences",
]);

export interface CopyReport {
  readonly truncatedDirs: number;
  readonly firstTruncated: string | undefined;
  readonly copiedCookies: boolean;
  readonly failedCritical: ReadonlyArray<string>;
}

const NOFOLLOW = NodeFS.constants.O_NOFOLLOW ?? 0;
const WRITE_FLAGS =
  NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC | NOFOLLOW;

const writeFileNoFollow = async (path: string, data: Uint8Array): Promise<boolean> => {
  try {
    const handle = await NodeFSP.open(path, WRITE_FLAGS, 0o600);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    return true;
  } catch {
    return false;
  }
};

export const removeTree = (path: string): Effect.Effect<void> =>
  Effect.promise(() =>
    NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined),
  ).pipe(Effect.withSpan("profileCopy.removeTree"));

/**
 * Copies a browser profile directory from `src` to `dst` enforcing `SKIP_ON_COPY`, optional
 * `extraSkip`, `MAX_COPY_DEPTH`, symlink refusal (`lstat` + `O_NOFOLLOW`), and 0700/0600 modes.
 */
export const copyProfile = Effect.fn("profileCopy.copyProfile")(function* (
  src: string,
  dst: string,
  fs: SecureFs["Service"],
  extraSkip?: ReadonlySet<string>,
) {
  let truncatedDirs = 0;
  let firstTruncated: string | undefined;
  let copiedCookies = false;
  const failedCritical: Array<string> = [];

  yield* fs.createDirAll(dst).pipe(Effect.ignore);

  // Untraced: called per subdirectory inside copyProfile's span.
  const copyDir = Effect.fnUntraced(function* (
    currentSrc: string,
    currentDst: string,
    relPrefix: string,
    depth: number,
  ): Effect.fn.Return<void> {
    const entries = yield* fs.readDir(currentSrc).pipe(Effect.orElseSucceed(() => [] as const));
    for (const name of entries) {
      if (SKIP_ON_COPY.has(name) || extraSkip?.has(name) === true) continue;
      const srcPath = NodePath.join(currentSrc, name);
      const dstPath = NodePath.join(currentDst, name);
      const relPath = relPrefix.length === 0 ? name : `${relPrefix}/${name}`;

      const stat = yield* fs.lstat(srcPath).pipe(Effect.orElseSucceed(() => undefined));
      if (stat === undefined || stat.isSymbolicLink) continue;

      if (stat.isDirectory) {
        if (depth >= MAX_COPY_DEPTH) {
          truncatedDirs += 1;
          if (firstTruncated === undefined) firstTruncated = relPath;
          continue;
        }
        const made = yield* Effect.result(fs.createDirAll(dstPath));
        if (Result.isFailure(made)) continue;
        yield* copyDir(srcPath, dstPath, relPath, depth + 1);
        continue;
      }

      if (!stat.isFile) continue;

      const bytes = yield* Effect.result(fs.readFileNoFollow(srcPath));
      if (Result.isFailure(bytes)) {
        if (CRITICAL_AUTH_FILES.has(name)) failedCritical.push(relPath);
        continue;
      }

      const written = yield* Effect.promise(() => writeFileNoFollow(dstPath, bytes.success));
      if (!written) {
        if (CRITICAL_AUTH_FILES.has(name)) failedCritical.push(relPath);
        continue;
      }

      if (name === "Cookies") copiedCookies = true;
    }
  });

  yield* copyDir(src, dst, "", 0);

  return {
    truncatedDirs,
    firstTruncated,
    copiedCookies,
    failedCritical,
  } satisfies CopyReport;
});

/** Reads `.obu-import` generation tag from `dir`, or `undefined` when absent. */
export const readImportGeneration = Effect.fn("profileCopy.readImportGeneration")(function* (
  dir: string,
  fs: SecureFs["Service"],
) {
  const bytes = yield* Effect.result(fs.readFileNoFollow(NodePath.join(dir, IMPORT_MARKER)));
  if (Result.isFailure(bytes)) {
    const missing: string | undefined = undefined;
    return missing;
  }
  const text = new TextDecoder().decode(bytes.success).trim();
  const value: string | undefined = text.length > 0 ? text : undefined;
  return value;
});

/** Atomically promotes `tmp` into `template` via `old`, restoring `old` if promotion fails. */
export const swapIntoTemplate = Effect.fn("profileCopy.swapIntoTemplate")(function* (
  tmp: string,
  template: string,
  old: string,
  fs: SecureFs["Service"],
) {
  yield* removeTree(old);
  const hadTemplate =
    (yield* fs.lstat(template).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
  if (hadTemplate) {
    const movedOld = yield* Effect.result(fs.rename(template, old));
    if (Result.isFailure(movedOld)) return false;
  }

  const promoted = yield* Effect.result(fs.rename(tmp, template));
  if (Result.isFailure(promoted)) {
    if (hadTemplate) {
      yield* fs.rename(old, template).pipe(Effect.ignore);
    }
    return false;
  }

  yield* removeTree(old);
  return true;
});

/** Parses the owner PID from a `sess-<pid>` (or `sess-<pid>-<seq>`) directory name. */
export const parseSessionDirPid = (entryName: string): number | undefined => {
  const match = /^sess-(\d+)(?:-\d+)?$/u.exec(entryName);
  if (match?.[1] === undefined) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/** Lists PIDs of currently alive `sess-<pid>` owners under `profilesDir`. */
export const liveSessionOwners = Effect.fn("profileCopy.liveSessionOwners")(function* (
  profilesDir: string,
  fs: SecureFs["Service"],
  options?: { readonly pidAlive?: ((pid: number) => boolean) | undefined },
) {
  const pidAlive = options?.pidAlive ?? isPidAlive;
  const entries = yield* fs.readDir(profilesDir).pipe(Effect.orElseSucceed(() => [] as const));
  const owners: Array<number> = [];
  for (const entry of entries) {
    const pid = parseSessionDirPid(entry);
    if (pid !== undefined && pidAlive(pid)) owners.push(pid);
  }
  return owners as ReadonlyArray<number>;
});

export interface SyncBackOptions {
  readonly root: string;
  readonly sessionDir: string;
  readonly templateDir: string;
  readonly tmpDir: string;
  readonly oldDir: string;
  readonly profilesDir: string;
  readonly ownerPid: number;
  readonly fs: SecureFs["Service"];
  readonly extraSkip?: ReadonlySet<string> | undefined;
  readonly pidAlive?: ((pid: number) => boolean) | undefined;
}

export interface SyncBackResult {
  readonly synced: boolean;
  readonly reason:
    | "synced"
    | "other-live-sessions"
    | "lock-busy"
    | "generation-mismatch"
    | "swap-failed";
}

/**
 * Sole-survivor sync-back of a session directory into its shared template, guarded by the O_EXCL
 * template lock and `.obu-import` generation match. Always removes `sessionDir` when finished.
 */
export const syncBackSession = Effect.fn("profileCopy.syncBackSession")(function* (
  options: SyncBackOptions,
): Effect.fn.Return<SyncBackResult> {
  const { root, sessionDir, templateDir, tmpDir, oldDir, profilesDir, ownerPid, fs } = options;
  const hasOtherOwners = (owners: ReadonlyArray<number>): boolean =>
    owners.some((pid) => pid !== ownerPid);

  const initialOwners = yield* liveSessionOwners(
    profilesDir,
    fs,
    options.pidAlive === undefined ? undefined : { pidAlive: options.pidAlive },
  );
  if (hasOtherOwners(initialOwners)) {
    yield* removeTree(sessionDir);
    return { synced: false, reason: "other-live-sessions" };
  }

  const outcome = yield* Effect.scoped(
    Effect.gen(function* () {
      const lock = yield* acquireTemplateLock(root, {
        attempts: 5,
        retryIntervalMs: 100,
        ...(options.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
      });
      if (lock === undefined) return "lock-busy" as const;

      const ownersUnderLock = yield* liveSessionOwners(
        profilesDir,
        fs,
        options.pidAlive === undefined ? undefined : { pidAlive: options.pidAlive },
      );
      if (hasOtherOwners(ownersUnderLock)) return "other-live-sessions" as const;

      const templateGen = yield* readImportGeneration(templateDir, fs);
      const sessionGen = yield* readImportGeneration(sessionDir, fs);
      if (templateGen !== undefined && templateGen !== sessionGen) {
        return "generation-mismatch" as const;
      }

      yield* removeTree(tmpDir);
      yield* copyProfile(sessionDir, tmpDir, fs, options.extraSkip);
      const swapped = yield* swapIntoTemplate(tmpDir, templateDir, oldDir, fs);
      if (!swapped) {
        yield* removeTree(tmpDir);
        return "swap-failed" as const;
      }
      return "synced" as const;
    }),
  );

  yield* removeTree(sessionDir);
  return { synced: outcome === "synced", reason: outcome };
});
