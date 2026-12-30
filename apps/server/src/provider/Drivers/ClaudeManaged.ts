import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@onicode/contracts/providerUsageLimits";
import type { ServerProviderManagedPool } from "@onicode/contracts/server";
import { collectUint8StreamText } from "@onicode/provider-core/server/collectStreamText";
import { clampPercent } from "@onicode/provider-core/server/usageLimits";
import * as HostProcess from "@onicode/shared/HostProcess";
import { tokenizeCliArgs } from "@onicode/shared/cliArgs";
import { fromLenientJson } from "@onicode/shared/schemaJson";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@onicode/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";

const MANAGED_LAUNCHER_MARKER = ".claude-managed";
const MANAGED_ZONES_SEGMENTS = [".config", "claude-managed", "zones"] as const;
export const MANAGED_STATUS_CACHE_FILENAME = "claude-managed-status.json";
const MANAGED_STATUS_TIMEOUT_MS = 10_000;
const MANAGED_STATUS_CACHE_TTL_MS = 60_000;
const MAX_SERVER_URL_LENGTH = 2_048;
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const REGIONAL_ZONE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

export const ClaudeManagedFleetUsageWindow = Schema.Struct({
  window: Schema.String,
  utilization: Schema.Number,
  resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ClaudeManagedFleetUsageWindow = typeof ClaudeManagedFleetUsageWindow.Type;

export const ClaudeManagedFleetUsageLimit = Schema.Struct({
  kind: Schema.String,
  scope: Schema.String,
  utilization: Schema.Number,
  resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ClaudeManagedFleetUsageLimit = typeof ClaudeManagedFleetUsageLimit.Type;

export const ClaudeManagedFleetUsage = Schema.Struct({
  accounts: Schema.optional(Schema.Number),
  windows: Schema.optional(Schema.Array(ClaudeManagedFleetUsageWindow)),
  limits: Schema.optional(Schema.Array(ClaudeManagedFleetUsageLimit)),
  observedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ClaudeManagedFleetUsage = typeof ClaudeManagedFleetUsage.Type;

export const ClaudeManagedPoolStatus = Schema.Struct({
  name: Schema.String,
  kind: Schema.optional(Schema.Literals(["personal", "team"])),
  isDefault: Schema.optional(Schema.Boolean),
  egressZone: Schema.String,
  countryCode: Schema.optional(Schema.NullOr(Schema.String)),
  activeAccounts: Schema.optional(Schema.Number),
  fleetUsage: Schema.optional(Schema.NullOr(ClaudeManagedFleetUsage)),
});
export type ClaudeManagedPoolStatus = typeof ClaudeManagedPoolStatus.Type;

export const ClaudeManagedStatus = Schema.Struct({
  serverUrl: Schema.optional(Schema.String),
  launcherVersion: Schema.optional(Schema.String),
  publishedLauncherVersion: Schema.optional(Schema.NullOr(Schema.String)),
  launcherUpgradeAvailable: Schema.optional(Schema.Boolean),
  publishedVersion: Schema.optional(Schema.NullOr(Schema.String)),
  pools: Schema.optional(Schema.Array(ClaudeManagedPoolStatus)),
});
export type ClaudeManagedStatus = typeof ClaudeManagedStatus.Type;

const decodeManagedStatus = Schema.decodeUnknownOption(fromLenientJson(ClaudeManagedStatus));

function isValidRegionalZone(zone: string): boolean {
  return zone !== "default" && REGIONAL_ZONE_PATTERN.test(zone);
}

export function managedPoolSlug(pool: string): string | undefined {
  const slug = pool
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : undefined;
}

/** Root directory where `shareable-claude-code` keeps per-zone isolated `CLAUDE_CONFIG_DIR` trees. */
function managedZonesRoot(homeDirectory: string, path: Pick<Path.Path, "join">): string {
  return path.join(homeDirectory, ...MANAGED_ZONES_SEGMENTS);
}

/**
 * Mirrors `regional_home::is_managed_zone_config_dir` in `shareable-claude-code`:
 * true when `candidate` points at or inside `<home>/.config/claude-managed/zones`.
 */
function normalizeZonePath(raw: string, win32: boolean): string {
  const unified = raw.replaceAll("\\", "/");
  const drivePrefix = win32 ? (unified.match(/^[a-zA-Z]:/u)?.[0]?.toLowerCase() ?? "") : "";
  const rest = drivePrefix ? unified.slice(drivePrefix.length) : unified;
  const leadingSlash = rest.startsWith("/");
  const segments: Array<string> = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!leadingSlash) {
        segments.push("..");
      }
      continue;
    }
    segments.push(win32 ? part.toLowerCase() : part);
  }
  return `${drivePrefix}${leadingSlash ? "/" : ""}${segments.join("/")}`;
}

export function isManagedZoneConfigDir(
  candidate: string | undefined,
  homeDirectory: string,
  platform: NodeJS.Platform,
  _path: Pick<Path.Path, "join" | "resolve">,
): boolean {
  const trimmed = candidate?.trim() ?? "";
  if (trimmed.length === 0) return false;
  const win32 = platform === "win32";
  const root = normalizeZonePath(`${homeDirectory}/${MANAGED_ZONES_SEGMENTS.join("/")}`, win32);
  const resolved = normalizeZonePath(trimmed, win32);
  return resolved === root || resolved.startsWith(`${root}/`);
}

export function managedZoneConfigDir(
  homeDirectory: string,
  zone: string,
  path: Pick<Path.Path, "join" | "resolve">,
): string | undefined {
  if (!isValidRegionalZone(zone)) return undefined;
  return path.resolve(path.join(managedZonesRoot(homeDirectory, path), zone));
}

/** Strips every inherited `SCC_*` variable and any inherited managed zone `CLAUDE_CONFIG_DIR`. */
export function stripManagedHostVariables(
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
  platform: NodeJS.Platform,
  path: Pick<Path.Path, "join" | "resolve">,
): void {
  for (const key of Object.keys(environment)) {
    const upper = key.toUpperCase();
    if (upper.startsWith("SCC_")) {
      environment[key] = undefined;
    } else if (
      upper === "CLAUDE_CONFIG_DIR" &&
      isManagedZoneConfigDir(environment[key], homeDirectory, platform, path)
    ) {
      environment[key] = undefined;
    }
  }
}

/** True when `launchArgs` contains `--pool` or `--pool=...` before `--`. */
export function hasManagedPoolLaunchArg(launchArgs: string | ReadonlyArray<string>): boolean {
  const tokens = typeof launchArgs === "string" ? tokenizeCliArgs(launchArgs) : launchArgs;
  for (const token of tokens) {
    if (token === "--") break;
    if (token === "--pool" || token.startsWith("--pool=")) {
      return true;
    }
  }
  return false;
}

/** Resolves `binaryPath` and checks for the sibling `.claude-managed` launcher marker. */
export const detectManagedClaudeBinary = Effect.fn("ClaudeManaged.detectBinary")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  { readonly isManaged: boolean; readonly resolvedPath: string | undefined },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved =
    (yield* HostProcess.Platform) === "win32"
      ? yield* resolveClaudeSdkExecutablePath(binaryPath, environment).pipe(
          Effect.map((entry) => (path.isAbsolute(entry) ? entry : null)),
        )
      : path.isAbsolute(binaryPath)
        ? binaryPath
        : yield* resolveCommandPath(binaryPath, { env: environment }).pipe(
            Effect.provideService(CommandResolutionCache, new Map()),
          );
  if (resolved === null) {
    return { isManaged: false, resolvedPath: undefined };
  }
  const hasMarker = yield* fileSystem
    .exists(path.join(path.dirname(resolved), MANAGED_LAUNCHER_MARKER))
    .pipe(Effect.orElseSucceed(() => false));
  return { isManaged: hasMarker, resolvedPath: resolved };
});

interface CachedStatusEntry {
  readonly expiresAt: number;
  readonly value: ClaudeManagedStatus;
}

type ManagedStatusWaitOutcome =
  | { readonly _tag: "resolved"; readonly value: ClaudeManagedStatus | undefined }
  | { readonly _tag: "interrupted" };

const managedStatusCache = new Map<string, CachedStatusEntry>();
const managedStatusInFlight = new Map<string, Deferred.Deferred<ManagedStatusWaitOutcome>>();

/** Reads the last persisted good `claude managed status` snapshot from disk (read-only, 0 spawns). */
const readPersistedClaudeManagedStatus = Effect.fn("ClaudeManaged.readPersistedStatus")(function* (
  cacheFilePath: string,
): Effect.fn.Return<ClaudeManagedStatus | undefined, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem
    .readFileString(cacheFilePath)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (raw === undefined) return undefined;
  return Option.getOrUndefined(decodeManagedStatus(raw.trim()));
});

const encodeManagedStatusJson = Schema.encodeSync(Schema.fromJsonString(ClaudeManagedStatus));

const persistClaudeManagedStatus = Effect.fn("ClaudeManaged.persistStatus")(function* (
  cacheFilePath: string,
  status: ClaudeManagedStatus,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(cacheFilePath), { recursive: true }).pipe(
    Effect.andThen(
      writeFileStringAtomically({
        filePath: cacheFilePath,
        contents: encodeManagedStatusJson(status),
      }),
    ),
    Effect.ignore,
  );
});

/**
 * Dates each pool's usage no later than the start of the read that returned it, so a cached answer
 * or a gateway clock running ahead never makes old usage look newer than a refusal.
 */
function withObservedAt(status: ClaudeManagedStatus, startedAtMs: number): ClaudeManagedStatus {
  if (status.pools === undefined) return status;
  const observedAt = (value: string | null | undefined) => {
    const parsed = Date.parse(value ?? "");
    return DateTime.formatIso(
      DateTime.makeUnsafe(Number.isFinite(parsed) ? Math.min(parsed, startedAtMs) : startedAtMs),
    );
  };
  return {
    ...status,
    pools: status.pools.map((pool) =>
      pool.fleetUsage
        ? {
            ...pool,
            fleetUsage: { ...pool.fleetUsage, observedAt: observedAt(pool.fleetUsage.observedAt) },
          }
        : pool,
    ),
  };
}

/**
 * Queries `claude managed status` with 60s caching + interruptible singleflight deduplication +
 * persisted last-good fallback. Never overwrites a good cache entry with a failure.
 * Uses `BootstrapIntent::Reach` inside the launcher (0 placement reservations, 0 Anthropic calls).
 */
export const readClaudeManagedStatus = Effect.fn("ClaudeManaged.readStatus")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  options?: {
    readonly bypassCache?: boolean;
    readonly cacheFilePath?: string | undefined;
  },
): Effect.fn.Return<
  ClaudeManagedStatus | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const { isManaged, resolvedPath } = yield* detectManagedClaudeBinary(binaryPath, environment);
  if (!isManaged || resolvedPath === undefined) return undefined;

  const fallbackFromCacheOrDisk = Effect.gen(function* () {
    const previous = managedStatusCache.get(resolvedPath);
    if (previous !== undefined) return previous.value;
    if (options?.cacheFilePath !== undefined) {
      return yield* readPersistedClaudeManagedStatus(options.cacheFilePath);
    }
    return undefined;
  });

  while (true) {
    const now = yield* Clock.currentTimeMillis;
    const cached = managedStatusCache.get(resolvedPath);
    if (!options?.bypassCache && cached !== undefined && cached.expiresAt > now) {
      return cached.value;
    }
    // One answer covers every pool, so a fresh read joins a running one too.
    const existing = managedStatusInFlight.get(resolvedPath);
    if (existing !== undefined) {
      const outcome = yield* Deferred.await(existing);
      if (outcome._tag === "interrupted") continue;
      return outcome.value ?? (yield* fallbackFromCacheOrDisk);
    }

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;

    const cleanEnv: NodeJS.ProcessEnv = { ...environment };
    stripManagedHostVariables(cleanEnv, homeDirectory, platform, path);

    const runProbe = Effect.gen(function* () {
      const command = yield* resolveSpawnCommand(resolvedPath, ["managed", "status"], {
        env: cleanEnv,
      });
      const child = yield* spawner.spawn(
        ChildProcess.make(command.command, command.args, {
          env: cleanEnv,
          extendEnv: false,
          shell: command.shell,
          stdin: "ignore",
          stderr: "ignore",
          forceKillAfter: "2 seconds",
        }),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) return undefined;
      return Option.getOrUndefined(decodeManagedStatus(stdout.text.trim()));
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(MANAGED_STATUS_TIMEOUT_MS),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((status) => status && withObservedAt(status, now)),
      Effect.tap((status) =>
        status === undefined
          ? Effect.logWarning("Managed Claude status read failed.")
          : Effect.void,
      ),
    );

    const waiter = yield* Deferred.make<ManagedStatusWaitOutcome>();
    managedStatusInFlight.set(resolvedPath, waiter);

    return yield* runProbe.pipe(
      Effect.flatMap((value) =>
        Effect.gen(function* () {
          if (value !== undefined) {
            const completedAt = yield* Clock.currentTimeMillis;
            managedStatusCache.set(resolvedPath, {
              expiresAt: completedAt + MANAGED_STATUS_CACHE_TTL_MS,
              value,
            });
            if (options?.cacheFilePath !== undefined) {
              yield* persistClaudeManagedStatus(options.cacheFilePath, value);
            }
            return value;
          }
          // Never overwrite a good cache entry with a transient failure.
          return yield* fallbackFromCacheOrDisk;
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (managedStatusInFlight.get(resolvedPath) === waiter) {
            managedStatusInFlight.delete(resolvedPath);
          }
          const outcome: ManagedStatusWaitOutcome = Exit.isSuccess(exit)
            ? { _tag: "resolved", value: exit.value }
            : Cause.hasInterruptsOnly(exit.cause)
              ? { _tag: "interrupted" }
              : { _tag: "resolved", value: undefined };
          yield* Deferred.succeed(waiter, outcome).pipe(Effect.ignore);
        }),
      ),
    );
  }
});

/** Read-only discovery of existing regional zone directories under `~/.config/claude-managed/zones/`. */
export const listExistingManagedZoneHomes = Effect.fn("ClaudeManaged.listExistingZoneHomes")(
  function* (): Effect.fn.Return<
    ReadonlyArray<{ readonly zone: string; readonly dir: string }>,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const root = managedZonesRoot(homeDirectory, path);
    const entries = yield* fileSystem
      .readDirectory(root)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const zones: Array<{ readonly zone: string; readonly dir: string }> = [];
    for (const entry of entries) {
      if (!isValidRegionalZone(entry)) continue;
      const dir = path.resolve(path.join(root, entry));
      const stat = yield* fileSystem.stat(dir).pipe(Effect.option);
      if (Option.isSome(stat) && stat.value.type === "Directory") {
        zones.push({ zone: entry, dir });
      }
    }
    return zones;
  },
);

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

const FLEET_WINDOW_META: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: {
    id: "five_hour",
    kind: "session",
    label: "Session",
    windowDurationMins: SESSION_MINS,
  },
  seven_day: { id: "seven_day", kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/**
 * Converts `shareable-claude-code` `FleetUsage` (utilization in 0.0..10.0 ratio)
 * into Onicode's `ServerProviderUsageLimits` without spawning a Claude SDK probe.
 */
export function managedFleetUsageToServerLimits(
  fleetUsage: ClaudeManagedFleetUsage,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const entry of fleetUsage.windows ?? []) {
    if (!Number.isFinite(entry.utilization)) continue;
    const meta = FLEET_WINDOW_META[entry.window];
    if (!meta) continue;
    const resetsAt = isoFromString(entry.resetsAt);
    windows.push({
      ...meta,
      usedPercent: clampPercent(entry.utilization * 100),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  for (const limit of fleetUsage.limits ?? []) {
    if (!Number.isFinite(limit.utilization) || limit.scope.trim().length === 0) continue;
    const scopeToken = limit.scope
      .trim()
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/gu, "_");
    const resetsAt = isoFromString(limit.resetsAt);
    windows.push({
      id: `seven_day_${scopeToken}`,
      kind: "weekly",
      label: `Weekly · ${limit.scope.trim()}`,
      windowDurationMins: WEEK_MINS,
      usedPercent: clampPercent(limit.utilization * 100),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) return undefined;
  return {
    checkedAt: isoFromString(fleetUsage.observedAt) ?? checkedAt,
    windows,
  };
}

export function buildServerProviderManagedPool(input: {
  readonly status: ClaudeManagedStatus | undefined;
  readonly poolName: string;
  readonly poolInfo: ClaudeManagedPoolStatus | undefined;
  readonly egressZone: string | undefined;
}): ServerProviderManagedPool | undefined {
  const pool = input.poolName.trim();
  if (pool.length === 0) return undefined;
  const rawServerUrl = input.status?.serverUrl?.trim();
  const serverUrl =
    rawServerUrl && rawServerUrl.length <= MAX_SERVER_URL_LENGTH ? rawServerUrl : undefined;
  const egressZone = input.egressZone?.trim();
  const launcherVersion = input.status?.launcherVersion?.trim();
  const countryCode = input.poolInfo?.countryCode?.trim();
  return {
    ...(serverUrl ? { serverUrl } : {}),
    pool,
    ...(egressZone ? { egressZone } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(input.poolInfo?.kind ? { kind: input.poolInfo.kind } : {}),
    ...(typeof input.poolInfo?.activeAccounts === "number" &&
    Number.isInteger(input.poolInfo.activeAccounts) &&
    input.poolInfo.activeAccounts >= 0
      ? { activeAccounts: input.poolInfo.activeAccounts }
      : {}),
    ...(launcherVersion ? { launcherVersion } : {}),
  };
}
