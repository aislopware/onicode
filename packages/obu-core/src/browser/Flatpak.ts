// oxlint-disable effecttsgo/node-builtin-import -- Flatpak export resolution and upload staging require Node fs primitives.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SecureFs } from "../core/SecureFs.ts";
import { isPidAlive } from "./processTree.ts";

/** Chromium-family Flatpak apps in preference order (Chromium first, matching native discovery). */
export const FLATPAK_BROWSERS = [
  "org.chromium.Chromium",
  "com.google.Chrome",
  "com.brave.Browser",
  "com.microsoft.Edge",
  "com.vivaldi.Vivaldi",
  "io.github.ungoogled_software.ungoogled_chromium",
] as const;

export interface IsolatedXdgData {
  readonly dataHome: string;
  readonly dataDirs: string;
}

export interface FlatpakExport {
  readonly appId: string;
  readonly scope: "--user" | "--system" | undefined;
}

export class FlatpakStageError extends Schema.TaggedError<FlatpakStageError>()(
  "FlatpakStageError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface FlatpakLaunchCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stagingDir: string;
}

export type EnvLookup = (key: string) => string | undefined;

const hostEnv: EnvLookup = (key) => process.env[key];

const isExecutableDefault = (path: string): boolean => {
  try {
    const stat = NodeFS.statSync(path);
    if (!stat.isFile()) return false;
    return HostProcess.Platform.defaultValue() === "win32" ? true : (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

const canonicalizeSync = (path: string): string | undefined => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return undefined;
  }
};

/** Reverse-DNS app id with at least three safe parts so it is never mistaken for a CLI option. */
export const isAppId = (id: string): boolean => {
  if (!/^[A-Za-z]/u.test(id)) return false;
  const parts = id.split(".");
  return parts.length >= 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/u.test(part));
};

/** Per-user installation before system installation, matching `flatpak run` lookup order. */
export const flatpakInstallations = (
  env: EnvLookup = hostEnv,
): readonly [user: string | undefined, system: string] => {
  const nonEmpty = (key: string): string | undefined => {
    const raw = env(key);
    return raw !== undefined && raw.length > 0 ? raw : undefined;
  };
  let user = nonEmpty("FLATPAK_USER_DIR");
  if (user === undefined) {
    const xdgData = nonEmpty("XDG_DATA_HOME");
    const base =
      xdgData !== undefined && NodePath.isAbsolute(xdgData)
        ? xdgData
        : (() => {
            const home = nonEmpty("HOME");
            return home === undefined ? undefined : NodePath.join(home, ".local", "share");
          })();
    user = base === undefined ? undefined : NodePath.join(base, "flatpak");
  }
  const system = nonEmpty("FLATPAK_SYSTEM_DIR") ?? "/var/lib/flatpak";
  return [user, system];
};

/** Finds the first executable Chromium-family Flatpak export in preference order. */
export const findFlatpakBrowser = (
  env: EnvLookup = hostEnv,
  checkExecutable: (path: string) => boolean = isExecutableDefault,
): string | undefined => {
  const [user, system] = flatpakInstallations(env);
  const roots = user === undefined ? [system] : [user, system];
  for (const app of FLATPAK_BROWSERS) {
    for (const root of roots) {
      const exportPath = NodePath.join(root, "exports", "bin", app);
      if (checkExecutable(exportPath)) return exportPath;
    }
  }
  return undefined;
};

/** Recognizes `<installation>/exports/bin/<app-id>` and resolves `--user` / `--system` scope. */
export const parseFlatpakExport = (
  path: string,
  env: EnvLookup = hostEnv,
): FlatpakExport | undefined => {
  const appId = NodePath.basename(path);
  const binDir = NodePath.dirname(path);
  const exportsDir = NodePath.dirname(binDir);
  if (
    NodePath.basename(binDir) !== "bin" ||
    NodePath.basename(exportsDir) !== "exports" ||
    !isAppId(appId)
  ) {
    return undefined;
  }
  const installation = NodePath.dirname(exportsDir);
  const sameRoot = (root: string): boolean => {
    if (root === installation) return true;
    const realRoot = canonicalizeSync(root);
    const realInstall = canonicalizeSync(installation);
    return realRoot !== undefined && realInstall !== undefined && realRoot === realInstall;
  };
  const [user, system] = flatpakInstallations(env);
  const scope: "--user" | "--system" | undefined =
    user !== undefined && sameRoot(user) ? "--user" : sameRoot(system) ? "--system" : undefined;
  return { appId, scope };
};

export const isFlatpakExport = (chromePath: string, env: EnvLookup = hostEnv): boolean =>
  parseFlatpakExport(chromePath, env) !== undefined;

/** Escapes `\` and `:` so Flatpak does not parse a `:` in the path as a `:ro`/`:create` suffix. */
export const escapeFlatpakFilesystemArg = (dir: string): string => {
  let out = "--filesystem=";
  for (const ch of dir) {
    if (ch === "\\" || ch === ":") out += "\\";
    out += ch;
  }
  return out;
};

/** Builds `flatpak run` arguments sharing profile, downloads, uploads and isolated XDG env. */
export const flatpakRunArgs = (options: {
  readonly exportInfo: FlatpakExport;
  readonly userDataDir: string;
  readonly downloadsDir: string;
  readonly stagingDir: string;
  readonly xdg?: IsolatedXdgData | undefined;
}): ReadonlyArray<string> => {
  const args: Array<string> = ["run"];
  if (options.exportInfo.scope !== undefined) args.push(options.exportInfo.scope);
  args.push(
    escapeFlatpakFilesystemArg(options.userDataDir),
    escapeFlatpakFilesystemArg(options.downloadsDir),
    escapeFlatpakFilesystemArg(options.stagingDir),
  );
  if (options.xdg !== undefined) {
    args.push(
      `--env=XDG_DATA_HOME=${options.xdg.dataHome}`,
      `--env=XDG_DATA_DIRS=${options.xdg.dataDirs}`,
    );
  }
  args.push(options.exportInfo.appId);
  return args;
};

const findFlatpakBinary = (
  env: EnvLookup,
  checkExecutable: (path: string) => boolean,
): string | undefined => {
  const pathVar = env("PATH") ?? "";
  for (const dir of pathVar.split(":")) {
    if (dir.length === 0) continue;
    const full = NodePath.join(dir, "flatpak");
    if (checkExecutable(full)) return full;
  }
  for (const fallback of ["/usr/bin/flatpak", "/usr/local/bin/flatpak"]) {
    if (checkExecutable(fallback)) return fallback;
  }
  return undefined;
};

/** Prepares per-process upload staging under `<obuRoot>/uploads/<pid>` and sweeps dead PIDs. */
export const prepareUploadStaging = Effect.fn("Flatpak.prepareUploadStaging")(function* (
  uploadsRoot: string,
  pid: number,
  fs: SecureFs["Service"],
  pidAlive: (candidate: number) => boolean = isPidAlive,
) {
  const entries = yield* fs.readDir(uploadsRoot).pipe(Effect.orElseSucceed(() => [] as const));
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const other = Number(entry);
    if (other !== pid && !pidAlive(other)) {
      yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(uploadsRoot, entry), { recursive: true, force: true }).catch(
          () => undefined,
        ),
      );
    }
  }
  const own = NodePath.join(uploadsRoot, String(pid));
  yield* fs.createDirAll(own).pipe(Effect.ignore);
  return own;
});

/**
 * Wraps a Flatpak browser export into `flatpak run` sharing profile, downloads and upload staging.
 * Returns `undefined` for native binaries or when the `flatpak` CLI is missing.
 */
export const prepareFlatpakLaunch = Effect.fn("Flatpak.prepareFlatpakLaunch")(function* (options: {
  readonly chromePath: string;
  readonly userDataDir: string;
  readonly obuRoot: string;
  readonly downloadsDir: string;
  readonly xdg?: IsolatedXdgData | undefined;
  readonly fs: SecureFs["Service"];
  readonly env?: EnvLookup | undefined;
  readonly checkExecutable?: ((path: string) => boolean) | undefined;
}) {
  const env = options.env ?? hostEnv;
  const exportInfo = parseFlatpakExport(options.chromePath, env);
  if (exportInfo === undefined) {
    const none: FlatpakLaunchCommand | undefined = undefined;
    return none;
  }

  const checkExecutable = options.checkExecutable ?? isExecutableDefault;
  const flatpak = findFlatpakBinary(env, checkExecutable);
  if (flatpak === undefined) {
    yield* Effect.logWarning(
      `[obu] ${options.chromePath} is a Flatpak export but 'flatpak' was not found; launching export directly`,
    );
    const none: FlatpakLaunchCommand | undefined = undefined;
    return none;
  }

  yield* options.fs.createDirAll(options.downloadsDir).pipe(Effect.ignore);
  const stagingDir = yield* prepareUploadStaging(
    NodePath.join(options.obuRoot, "uploads"),
    process.pid,
    options.fs,
  );
  const args = flatpakRunArgs({
    exportInfo,
    userDataDir: options.userDataDir,
    downloadsDir: options.downloadsDir,
    stagingDir,
    xdg: options.xdg,
  });
  const command: FlatpakLaunchCommand = { command: flatpak, args, stagingDir };
  return command;
});

let uploadSeq = 0;

/** Copies `sourcePath` into `<stagingDir>/<seq>/<basename>` (mode 0600, preserving mtime). */
export const stageUploadFile = Effect.fn("Flatpak.stageUploadFile")(function* (
  stagingDir: string | undefined,
  sourcePath: string,
  fs: SecureFs["Service"],
) {
  if (stagingDir === undefined) return sourcePath;
  const baseName = NodePath.basename(sourcePath);
  if (baseName.length === 0) return sourcePath;
  yield* fs.createDirAll(stagingDir);

  const staged = yield* Effect.tryPromise({
    try: async () => {
      const srcHandle = await NodeFSP.open(sourcePath, "r");
      let sourceStat: NodeFS.Stats;
      let data: Buffer;
      try {
        sourceStat = await srcHandle.stat();
        data = await srcHandle.readFile();
      } finally {
        await srcHandle.close();
      }
      let slotDir = "";
      for (let attempt = 0; attempt < 32; attempt += 1) {
        uploadSeq += 1;
        const candidate = NodePath.join(stagingDir, String(uploadSeq));
        try {
          await NodeFSP.mkdir(candidate, { mode: 0o700 });
          slotDir = candidate;
          break;
        } catch (cause) {
          const code =
            typeof cause === "object" && cause !== null && "code" in cause
              ? String(cause.code)
              : "";
          if (code === "EEXIST") continue;
          throw cause;
        }
      }
      if (slotDir.length === 0) throw new Error("could not allocate upload staging slot");
      const dst = NodePath.join(slotDir, baseName);
      try {
        const handle = await NodeFSP.open(dst, "wx", 0o600);
        try {
          await handle.writeFile(data);
        } finally {
          await handle.close();
        }
        await NodeFSP.utimes(dst, sourceStat.atime, sourceStat.mtime).catch(() => undefined);
        return dst;
      } catch (cause) {
        await NodeFSP.rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
        throw cause;
      }
    },
    catch: (cause) =>
      new FlatpakStageError({
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  return staged;
});

/** Clears staged upload copies inside `stagingDir` while keeping the shared directory itself. */
export const discardStagedUploads = (stagingDir: string | undefined): Effect.Effect<void> =>
  stagingDir === undefined
    ? Effect.void
    : Effect.promise(async () => {
        try {
          const entries = await NodeFSP.readdir(stagingDir);
          for (const entry of entries) {
            await NodeFSP.rm(NodePath.join(stagingDir, entry), {
              recursive: true,
              force: true,
            }).catch(() => undefined);
          }
        } catch {
          // Staging directory absent or already cleared.
        }
      }).pipe(Effect.withSpan("Flatpak.discardStagedUploads"));
