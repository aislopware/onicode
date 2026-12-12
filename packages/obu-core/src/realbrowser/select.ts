// oxlint-disable effecttsgo/node-builtin-import -- Absolute profile path resolution inspects directory layout via node:fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { endpointOwnedByOwnBrowser } from "../browser/processTree.ts";
import {
  type BrowserSpec,
  brandDisplayName,
  brandFromBinaryPath,
  discoverBrowsers,
  validateBinaryOverride,
} from "./browsers.ts";
import { type ProfileInfo, devtoolsListening, devtoolsPortLive, listProfiles } from "./profiles.ts";

/** Personal lane supports attach-first with automatic clone fallback (no Profile mode). */
export type RealBrowserMode = "attach" | "clone";

export class SelectionError extends Schema.TaggedError<SelectionError>()("SelectionError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export type PersonalTargetPlan =
  | {
      readonly mode: "attach";
      readonly port: number;
      readonly base: string;
      readonly source: "fixed-port" | "devtools-active-port";
      readonly spec?: BrowserSpec | undefined;
      readonly profile?: ProfileInfo | undefined;
    }
  | {
      readonly mode: "clone";
      readonly spec: BrowserSpec;
      readonly profile: ProfileInfo;
      readonly profileDirectory: string | undefined;
    };

const isDirSync = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const isFileSync = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Index of the first maximum in `values` so ties keep the earlier browser in preference order. */
export const pickRecencyIndex = (values: ReadonlyArray<number>): number | undefined => {
  let bestIdx: number | undefined;
  let bestVal = -1;
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val === undefined) continue;
    if (bestIdx === undefined || val > bestVal) {
      bestIdx = i;
      bestVal = val;
    }
  }
  return bestIdx;
};

/**
 * Resolves an absolute profile path: either a profile subdir (`Default`, `Profile 1`, ...) re-rooted
 * to its parent user-data-dir, a flat-root profile (`.`), or a Chrome user-data root.
 */
export const resolveAbsProfile = (absPath: string): Result.Result<ProfileInfo, string> => {
  if (!isDirSync(absPath)) {
    return Result.fail(`profile dir not found: ${absPath}`);
  }
  if (isFileSync(NodePath.join(absPath, "Preferences"))) {
    const dirName = NodePath.basename(absPath);
    const parent = NodePath.dirname(absPath);
    const looksLikeSubdir = dirName === "Default" || dirName.startsWith("Profile ");
    const parentIsChromeRoot =
      parent !== absPath &&
      (isFileSync(NodePath.join(parent, "Local State")) ||
        looksLikeSubdir ||
        isFileSync(NodePath.join(parent, "Default", "Preferences")));
    if (parentIsChromeRoot) {
      return Result.succeed({
        key: dirName,
        name: dirName,
        path: absPath,
        root: parent,
        lastUsed: 0,
      });
    }
    return Result.succeed({
      key: ".",
      name: "Default",
      path: absPath,
      root: absPath,
      lastUsed: 0,
    });
  }
  const profiles = listProfiles(absPath);
  const first = profiles[0];
  if (first !== undefined) {
    return Result.succeed({
      key: first.key,
      name: first.name,
      path: first.path,
      root: absPath,
      lastUsed: first.lastUsed,
    });
  }
  return Result.succeed({
    key: "Default",
    name: "Default",
    path: NodePath.join(absPath, "Default"),
    root: absPath,
    lastUsed: 0,
  });
};

export interface ResolveSelectionOptions {
  readonly browserId?: string | undefined;
  readonly binaryOverride?: string | undefined;
  readonly profileSelector?: string | undefined;
  readonly browsers?: ReadonlyArray<BrowserSpec> | undefined;
  readonly listProfilesFor?: ((root: string) => ReadonlyArray<ProfileInfo>) | undefined;
  readonly probeRootLivePort?: ((root: string) => Effect.Effect<number | undefined>) | undefined;
}

/** Picks the real browser and profile to attach to or clone. */
export const resolveSelection = Effect.fn("realbrowser.resolveSelection")(function* (
  options?: ResolveSelectionOptions,
): Effect.fn.Return<{ readonly spec: BrowserSpec; readonly profile: ProfileInfo }, SelectionError> {
  const browsers = options?.browsers ?? discoverBrowsers();
  const getProfiles = options?.listProfilesFor ?? listProfiles;
  const probeLive = options?.probeRootLivePort ?? devtoolsPortLive;
  const rawBinary = options?.binaryOverride?.trim();
  const binaryOverride = rawBinary !== undefined && rawBinary.length > 0 ? rawBinary : undefined;

  let spec: BrowserSpec;
  if (browsers.length === 0) {
    if (binaryOverride === undefined) {
      return yield* new SelectionError({
        reason:
          "no Chromium-family browser found. Install one (Chromium, Chrome, Brave, Helium, Arc, Edge, Vivaldi, Opera, Thorium) or configure a custom browser path.",
      });
    }
    const validated = validateBinaryOverride(binaryOverride);
    if (Result.isFailure(validated)) {
      return yield* new SelectionError({ reason: validated.failure });
    }
    const brand = brandFromBinaryPath(validated.success) ?? "Chromium";
    const root =
      options?.profileSelector !== undefined && NodePath.isAbsolute(options.profileSelector)
        ? options.profileSelector
        : "";
    spec = {
      id: options?.browserId ?? "custom",
      name: `${brandDisplayName(brand)} (custom)`,
      brand,
      binary: validated.success,
      profileRoot: root,
    };
  } else if (options?.browserId !== undefined && options.browserId.length > 0) {
    const matched = browsers.find((candidate) => candidate.id === options.browserId);
    if (matched === undefined) {
      const avail = browsers.map((candidate) => candidate.id).join(", ");
      return yield* new SelectionError({
        reason: `browser '${options.browserId}' not found. Available: ${avail}`,
      });
    }
    spec = matched;
  } else {
    const usable: Array<BrowserSpec> = [];
    for (const candidate of browsers) {
      if (
        binaryOverride !== undefined ||
        candidate.binary.length > 0 ||
        (yield* probeLive(candidate.profileRoot)) !== undefined
      ) {
        usable.push(candidate);
      }
    }
    const pool = usable.length > 0 ? usable : browsers;
    const recency = pool.map((candidate) => getProfiles(candidate.profileRoot)[0]?.lastUsed ?? 0);
    const bestIdx = pickRecencyIndex(recency) ?? 0;
    const chosen = pool[bestIdx];
    if (chosen === undefined) {
      return yield* new SelectionError({ reason: "no Chromium-family browser found" });
    }
    spec = chosen;
  }

  if (binaryOverride !== undefined) {
    const validated = validateBinaryOverride(binaryOverride);
    if (Result.isFailure(validated)) {
      return yield* new SelectionError({ reason: validated.failure });
    }
    const inferredBrand = brandFromBinaryPath(validated.success);
    spec = {
      ...spec,
      binary: validated.success,
      ...(inferredBrand === undefined ? {} : { brand: inferredBrand }),
    };
  }

  const selector = options?.profileSelector?.trim();
  if (selector !== undefined && selector.length > 0 && NodePath.isAbsolute(selector)) {
    const resolved = resolveAbsProfile(selector);
    if (Result.isFailure(resolved)) {
      return yield* new SelectionError({ reason: resolved.failure });
    }
    return { spec, profile: resolved.success };
  }

  const profiles = getProfiles(spec.profileRoot);
  if (selector !== undefined && selector.length > 0) {
    const matched = profiles.find((candidate) => candidate.key === selector);
    if (matched === undefined) {
      const avail = profiles.length === 0 ? "(none)" : profiles.map((p) => p.key).join(", ");
      return yield* new SelectionError({
        reason: `profile '${selector}' not found in ${spec.profileRoot}. Available: ${avail}`,
      });
    }
    return { spec, profile: matched };
  }

  const first = profiles[0];
  if (first === undefined) {
    return yield* new SelectionError({
      reason: isDirSync(spec.profileRoot)
        ? `no profiles found under ${spec.profileRoot}`
        : `profile root ${spec.profileRoot} does not exist yet. Launch ${spec.name} once so it creates one`,
    });
  }
  return { spec, profile: first };
});

/** Testable fixed-port attach probe: uses `port` only when a live browser DevTools endpoint answers on it. */
export const fixedAttachPortWith = Effect.fn("realbrowser.fixedAttachPortWith")(function* (
  port: number | null | undefined,
  isLive: (candidatePort: number) => Effect.Effect<boolean>,
) {
  if (port === undefined || port === null || !Number.isInteger(port) || port < 1 || port > 65535) {
    const none: number | undefined = undefined;
    return none;
  }
  const ok = yield* isLive(port);
  const result: number | undefined = ok ? port : undefined;
  return result;
});

const defaultFixedPortLive = (port: number): Effect.Effect<boolean> =>
  endpointOwnedByOwnBrowser(port) ? devtoolsListening(port) : Effect.succeed(false);

export interface SelectPersonalTargetOptions extends ResolveSelectionOptions {
  /** Personal browser port from `WorkerConfig.personal?.port` (never from `realbrowser.json`). */
  readonly personalPort?: number | null | undefined;
  readonly probeFixedPortLive?: ((port: number) => Effect.Effect<boolean>) | undefined;
}

/**
 * Selects the personal-lane target using attach-first with automatic clone fallback:
 * 1. Live DevTools on `personalPort` (from `WorkerConfig.personal?.port`) -> `attach`.
 * 2. Live `DevToolsActivePort` (or Linux cmdline port) on the selected browser root -> `attach`.
 * 3. Otherwise -> `clone` (Profile mode is intentionally unsupported).
 */
export const selectPersonalTarget = Effect.fn("realbrowser.selectPersonalTarget")(function* (
  options?: SelectPersonalTargetOptions,
): Effect.fn.Return<PersonalTargetPlan, SelectionError> {
  const fixedPort = yield* fixedAttachPortWith(
    options?.personalPort,
    options?.probeFixedPortLive ?? defaultFixedPortLive,
  );
  if (fixedPort !== undefined) {
    return {
      mode: "attach",
      port: fixedPort,
      base: `127.0.0.1:${fixedPort}`,
      source: "fixed-port",
    };
  }

  const { spec, profile } = yield* resolveSelection(options);
  const probeRootLive = options?.probeRootLivePort ?? devtoolsPortLive;
  const activePort = yield* probeRootLive(profile.root);
  if (activePort !== undefined) {
    return {
      mode: "attach",
      port: activePort,
      base: `127.0.0.1:${activePort}`,
      source: "devtools-active-port",
      spec,
      profile,
    };
  }

  const profileDirectory = profile.key.length > 0 && profile.key !== "." ? profile.key : undefined;
  return {
    mode: "clone",
    spec,
    profile,
    profileDirectory,
  };
});
