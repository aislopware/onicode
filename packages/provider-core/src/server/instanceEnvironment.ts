import type { ProviderInstanceEnvironment } from "@onicode/contracts";
import { appImageRuntimeScrub } from "@onicode/shared/appImageRuntimeEnv";
import * as HostProcess from "@onicode/shared/HostProcess";
import { vendorCliInstallDirectories } from "@onicode/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * A copy of `base` that keeps reading what it has not written: the desktop's shell snapshot reaches
 * the host after drivers are built. `hidden` names read as unset; `rewrite` maps what `base` gives.
 * Names fold case on Windows. It is a Proxy, which structured clone refuses: spread it first.
 */
export const environmentView = (
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  hidden: (name: string) => boolean = () => false,
  rewrite: (name: string, value: string) => string | undefined = (_name, value) => value,
): NodeJS.ProcessEnv => {
  const windows = platform === "win32";
  const fold = (name: string) => (windows ? name.toUpperCase() : name);
  // `deleted: true` records `delete view[name]` (omitted from `ownKeys`/`in`);
  // `deleted: false, value: undefined` records `view[name] = undefined` (enumerable `undefined`,
  // so a spawn with `extendEnv: true` deletes the key from `process.env` instead of copying it back).
  const local = new Map<
    string,
    { readonly name: string; readonly value: string | undefined; readonly deleted: boolean }
  >();
  const own = (name: string) => {
    const value = Object.hasOwn(base, name) ? base[name] : undefined;
    return typeof value === "string" ? rewrite(name, value) : undefined;
  };
  const read = (name: string | symbol) => {
    if (typeof name !== "string") return undefined;
    const written = local.get(fold(name));
    if (written !== undefined) return written.value;
    if (hidden(name)) return undefined;
    const value = own(name);
    if (value !== undefined || !windows) return value;
    const spelling = Object.keys(base).find((key) => fold(key) === fold(name));
    return spelling === undefined ? undefined : own(spelling);
  };
  const write = (name: string | symbol, value: unknown, deleted: boolean) => {
    if (typeof name !== "string") return false;
    local.set(fold(name), {
      name,
      value: value === undefined ? undefined : String(value),
      deleted,
    });
    return true;
  };
  // Keys scrubbed or set to undefined stay enumerable so a spawn with extendEnv drops them
  // instead of copying the server's values back from process.env.
  const hasVisibleBaseKey = (name: string) => {
    const written = local.get(fold(name));
    if (written !== undefined) {
      // Keep every case-matching base spelling enumerable as undefined on Windows so extendEnv
      // removes mixed-case process.env spellings too.
      return !written.deleted && written.value === undefined && Object.hasOwn(base, name);
    }
    return (
      !hidden(name) &&
      Object.hasOwn(base, name) &&
      (base[name] === undefined || typeof base[name] === "string")
    );
  };
  const hasOwnUndefinedLocal = (name: string) => {
    const written = local.get(fold(name));
    return (
      written !== undefined &&
      !written.deleted &&
      written.value === undefined &&
      written.name === name
    );
  };
  return new Proxy<NodeJS.ProcessEnv>(
    {},
    {
      get: (_target, name) => read(name),
      has: (_target, name) =>
        read(name) !== undefined ||
        (typeof name === "string" && (hasVisibleBaseKey(name) || hasOwnUndefinedLocal(name))),
      set: (_target, name, value) => write(name, value, false),
      defineProperty: (_target, name, descriptor) =>
        "value" in descriptor && write(name, descriptor.value, false),
      deleteProperty: (_target, name) => write(name, undefined, true),
      ownKeys: () => {
        const baseKeys = Object.keys(base).filter(hasVisibleBaseKey);
        const baseKeySet = new Set(baseKeys);
        const localKeys: Array<string> = [];
        for (const { name, value, deleted } of local.values()) {
          if (deleted) continue;
          if (value !== undefined || !baseKeySet.has(name)) {
            localKeys.push(name);
          }
        }
        return [...baseKeys, ...localKeys];
      },
      getOwnPropertyDescriptor: (_target, name) => {
        const value = read(name);
        if (value !== undefined) {
          return { value, enumerable: true, configurable: true, writable: true };
        }
        if (typeof name === "string" && (hasVisibleBaseKey(name) || hasOwnUndefinedLocal(name))) {
          return { value: undefined, enumerable: true, configurable: true, writable: true };
        }
        return undefined;
      },
    },
  );
};

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI Onicode just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const windows = platform === "win32";
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return windows ? trimmed.toLowerCase() : trimmed;
  };
  return environmentView(env, platform, undefined, (name, value) => {
    if (windows ? name.toUpperCase() !== "PATH" : name !== "PATH") return value;
    const present = new Set(value.split(delimiter).map(normalize));
    const missing = vendorCliInstallDirectories({
      platform,
      home,
      env: installEnv,
    }).filter((directory) => !present.has(normalize(directory)));
    return missing.length === 0 ? value : [value, ...missing].join(delimiter);
  });
});

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const platform = yield* HostProcess.Platform;
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const scrub = appImageRuntimeScrub(baseEnv);
  const hostEnv =
    scrub === undefined ? baseEnv : environmentView(baseEnv, platform, undefined, scrub);
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = platform === "win32";
  const next = environmentView(hostEnv, platform);
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it — including
    // under `extendEnv: true` spawns, so keep an explicit `undefined` entry.
    if (typeof variable.value !== "string") next[name] = undefined;
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});
