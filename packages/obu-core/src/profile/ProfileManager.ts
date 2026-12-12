// oxlint-disable effecttsgo/node-builtin-import -- Ephemeral profile dirs use exclusive mkdir and crypto random bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import {
  copyProfile,
  liveSessionOwners,
  parseSessionDirPid,
  removeTree,
  syncBackSession,
} from "./copy.ts";
import { type HttpCacheSlot, acquireHttpCacheSlot } from "./httpCacheSlots.ts";
import { type LockHandle, type TemplateLockOptions, acquireTemplateLock } from "./locks.ts";
import * as OrphanReaper from "./OrphanReaper.ts";

const WARMED_MARKER = ".warmed";
const EPHEMERAL_MKDIR_ATTEMPTS = 5;

export class ProfileError extends Schema.TaggedError<ProfileError>()("ProfileError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface SessionProfile {
  readonly dir: string;
  readonly owned: boolean;
  readonly seasoned: boolean;
  readonly realRoot: string | undefined;
  readonly httpCacheDir: string | undefined;
  /** Syncs back (when seasoned) and removes owned state. Idempotent. */
  readonly cleanup: Effect.Effect<void>;
  /** Discards an unstarted session directory without syncing back into the template. Idempotent. */
  readonly discardUnstarted: Effect.Effect<void>;
}

export interface CreateProfileOptions {
  readonly incognito?: boolean | undefined;
}

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const makeEphemeralDir = async (
  baseTmp: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> => {
  for (let attempt = 0; attempt < EPHEMERAL_MKDIR_ATTEMPTS; attempt += 1) {
    const suffix = NodeCrypto.randomBytes(8).toString("hex");
    const candidate = NodePath.join(baseTmp, `obu-chrome-${suffix}`);
    try {
      await NodeFSP.mkdir(candidate, { mode: 0o700 });
      if (platform !== "win32") {
        await NodeFSP.chmod(candidate, 0o700).catch(() => undefined);
      }
      return candidate;
    } catch (cause) {
      if (errnoOf(cause) === "EEXIST") continue;
      return undefined;
    }
  }
  return undefined;
};

/** Returns the clone realbrowser root if `dir` is `<obuRoot>/realbrowser/<id>/profiles/sess-*`. */
export const realRootOfSessionUnder = (obuRoot: string, dir: string): string | undefined => {
  const resolvedRoot = NodePath.resolve(obuRoot, "realbrowser");
  const resolvedDir = NodePath.resolve(dir);
  const rel = NodePath.relative(resolvedRoot, resolvedDir);
  if (rel.startsWith("..") || NodePath.isAbsolute(rel)) return undefined;
  const parts = rel.split(NodePath.sep);
  if (parts.length !== 3) return undefined;
  const [bucket, profilesPart, sessionPart] = parts;
  if (
    bucket === undefined ||
    bucket.length === 0 ||
    profilesPart !== "profiles" ||
    sessionPart === undefined ||
    parseSessionDirPid(sessionPart) === undefined
  ) {
    return undefined;
  }
  return NodePath.join(resolvedRoot, bucket);
};

export class ProfileManager extends Context.Service<
  ProfileManager,
  {
    readonly create: (
      options?: CreateProfileOptions,
    ) => Effect.Effect<SessionProfile, ProfileError, Scope.Scope>;
    readonly createReal: (
      realRoot: string,
    ) => Effect.Effect<SessionProfile, ProfileError, Scope.Scope>;
    readonly claimWarming: Effect.Effect<boolean>;
    readonly releaseWarming: Effect.Effect<void>;
    readonly acquireTemplateLock: (
      root: string,
      options?: TemplateLockOptions,
    ) => Effect.Effect<LockHandle | undefined, never, Scope.Scope>;
    readonly liveOwners: (profilesDir: string) => Effect.Effect<ReadonlyArray<number>>;
    readonly realRootOfSession: (dir: string) => string | undefined;
  }
>()("@onicode/obu-core/profile/ProfileManager") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const reaper = yield* OrphanReaper.OrphanReaper;

  const activeDirs = new Set<string>();
  let nextSeq = 0;

  const allocateSessionDir = Effect.fn("ProfileManager.allocateSessionDir")(function* (
    root: string,
    profilesDir: string,
    isReal: boolean,
  ) {
    const primary = NodePath.join(profilesDir, `sess-${process.pid}`);
    if (!activeDirs.has(primary)) {
      const existing = yield* fs.lstat(primary).pipe(Effect.orElseSucceed(() => undefined));
      if (existing !== undefined) {
        // Rescue a crashed same-PID leftover (e.g. container PID reuse) before creating a new session.
        yield* reaper.reapDeadSession(root, primary, { realRoot: isReal });
        const stillThere = yield* fs.lstat(primary).pipe(Effect.orElseSucceed(() => undefined));
        if (stillThere === undefined) return primary;
      } else {
        return primary;
      }
    }
    nextSeq += 1;
    return NodePath.join(profilesDir, `sess-${process.pid}-${nextSeq}`);
  });

  const createSeasoned = Effect.fn("ProfileManager.createSeasoned")(function* (
    root: string,
    isReal: boolean,
  ): Effect.fn.Return<SessionProfile, ProfileError, Scope.Scope> {
    yield* fs
      .validateDirAncestors(root)
      .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));
    yield* fs
      .createDirAll(root)
      .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));

    if (isReal) {
      yield* OrphanReaper.restoreInterruptedRealSwap(root, fs);
    } else {
      yield* reaper.reapOrphansAt(root);
    }

    const profilesDir = NodePath.join(root, "profiles");
    yield* fs
      .createDirAll(profilesDir)
      .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));

    const sessionDir = yield* allocateSessionDir(root, profilesDir, isReal);
    yield* fs
      .createDirAll(sessionDir)
      .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));
    yield* fs
      .writeFile(NodePath.join(sessionDir, ".obu-owner"), `${process.pid}\n`)
      .pipe(Effect.ignore);
    activeDirs.add(sessionDir);

    const templateDir = NodePath.join(root, isReal ? "template" : "profile");
    const tmpDir = NodePath.join(root, isReal ? "template.sync" : ".profile.sync");
    const oldDir = NodePath.join(root, isReal ? "template.old" : ".profile.old");

    // Copy template under lock so we never read half-swapped state.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* acquireTemplateLock(root, { attempts: 5, retryIntervalMs: 100 });
        if (lock === undefined) return;
        const stat = yield* fs.lstat(templateDir).pipe(Effect.orElseSucceed(() => undefined));
        if (stat !== undefined && stat.isDirectory && !stat.isSymbolicLink) {
          yield* copyProfile(templateDir, sessionDir, fs);
        }
      }),
    );

    const cacheSlot: HttpCacheSlot | undefined = isReal
      ? undefined
      : yield* acquireHttpCacheSlot(root, fs);

    let finished = false;
    const finish = (syncBack: boolean) =>
      Effect.suspend(() => {
        if (finished) return Effect.void;
        finished = true;
        return Effect.gen(function* () {
          activeDirs.delete(sessionDir);
          if (syncBack) {
            yield* syncBackSession({
              root,
              sessionDir,
              templateDir,
              tmpDir,
              oldDir,
              profilesDir,
              ownerPid: process.pid,
              fs,
            });
          } else {
            yield* removeTree(sessionDir);
          }
          if (cacheSlot !== undefined) {
            yield* cacheSlot.release;
          }
        });
      });

    const cleanup = finish(true);
    const discardUnstarted = finish(false);
    yield* Effect.addFinalizer(() => cleanup);

    const profile: SessionProfile = {
      dir: sessionDir,
      owned: true,
      seasoned: true,
      realRoot: isReal ? root : undefined,
      httpCacheDir: cacheSlot?.dir,
      cleanup,
      discardUnstarted,
    };
    return profile;
  });

  const create = Effect.fn("ProfileManager.create")(function* (
    options?: CreateProfileOptions,
  ): Effect.fn.Return<SessionProfile, ProfileError, Scope.Scope> {
    const customDir = config.env.profileDir?.trim();
    if (customDir !== undefined && customDir.length > 0) {
      const resolved = NodePath.resolve(customDir);
      yield* fs
        .validateDirAncestors(resolved)
        .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));
      yield* fs
        .createDirAll(resolved)
        .pipe(Effect.mapError((error) => new ProfileError({ reason: error.message })));
      return {
        dir: resolved,
        owned: false,
        seasoned: false,
        realRoot: undefined,
        httpCacheDir: undefined,
        cleanup: Effect.void,
        discardUnstarted: Effect.void,
      } satisfies SessionProfile;
    }

    if (config.env.fresh === "1" || options?.incognito === true) {
      const platform = yield* HostProcess.Platform;
      const baseTmp = NodeOS.tmpdir();
      const dir = yield* Effect.promise(() => makeEphemeralDir(baseTmp, platform));
      if (dir === undefined) {
        return yield* new ProfileError({
          reason: `could not create ephemeral Chrome profile under ${baseTmp}`,
        });
      }
      yield* fs.validateDirAncestors(dir).pipe(
        Effect.tapError(() => removeTree(dir)),
        Effect.mapError((error) => new ProfileError({ reason: error.message })),
      );
      let cleaned = false;
      const drop = Effect.suspend(() => {
        if (cleaned) return Effect.void;
        cleaned = true;
        return removeTree(dir);
      });
      yield* Effect.addFinalizer(() => drop);
      return {
        dir,
        owned: true,
        seasoned: false,
        realRoot: undefined,
        httpCacheDir: undefined,
        cleanup: drop,
        discardUnstarted: drop,
      } satisfies SessionProfile;
    }

    return yield* createSeasoned(paths.root, false);
  });

  const createReal = (realRoot: string): Effect.Effect<SessionProfile, ProfileError, Scope.Scope> =>
    createSeasoned(NodePath.resolve(realRoot), true).pipe(
      Effect.withSpan("ProfileManager.createReal"),
    );

  const claimWarming = Effect.gen(function* () {
    yield* fs.createDirAll(paths.root).pipe(Effect.ignore);
    const created = yield* Effect.result(
      fs.createExclusive(NodePath.join(paths.root, WARMED_MARKER)),
    );
    return Result.isSuccess(created);
  });

  const releaseWarming = fs.remove(NodePath.join(paths.root, WARMED_MARKER)).pipe(Effect.ignore);

  return ProfileManager.of({
    create,
    createReal,
    claimWarming,
    releaseWarming,
    acquireTemplateLock,
    liveOwners: Effect.fn("ProfileManager.liveOwners")((profilesDir) =>
      liveSessionOwners(profilesDir, fs),
    ),
    realRootOfSession: (dir) => realRootOfSessionUnder(paths.root, dir),
  });
});

export const layer = Layer.effect(ProfileManager, make);
