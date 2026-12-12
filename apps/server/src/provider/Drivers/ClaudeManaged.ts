import {
  type ServerProviderManagedPool,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@onicode/contracts";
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
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";

const MANAGED_LAUNCHER_MARKER = ".claude-managed";
const MANAGED_ZONES_SEGMENTS = [".config", "claude-managed", "zones"] as const;
const MANAGED_STATUS_TIMEOUT_MS = 10_000;
const MANAGED_STATUS_CACHE_TTL_MS = 60_000;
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
export function isManagedZoneConfigDir(
  candidate: string | undefined,
  homeDirectory: string,
  platform: NodeJS.Platform,
  path: Pick<Path.Path, "join" | "resolve">,
): boolean {
  const trimmed = candidate?.trim() ?? "";
  if (trimmed.length === 0) return false;
  const root = path.resolve(managedZonesRoot(homeDirectory, path));
  if (platform === "win32") {
    const normalize = (value: string) =>
      value.replaceAll("/", "\\").replace(/\\+$/u, "").toLowerCase();
    const rootNorm = normalize(root);
    const candNorm = normalize(trimmed);
    return candNorm === rootNorm || candNorm.startsWith(`${rootNorm}\\`);
  }
  const candResolved = path.resolve(trimmed);
  return candResolved === root || candResolved.startsWith(`${root}/`);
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
    if (key.toUpperCase().startsWith("SCC_")) {
      environment[key] = undefined;
    }
  }
  if (isManagedZoneConfigDir(environment.CLAUDE_CONFIG_DIR, homeDirectory, platform, path)) {
    environment.CLAUDE_CONFIG_DIR = undefined;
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
  readonly value: ClaudeManagedStatus | undefined;
}

const managedStatusCache = new Map<string, CachedStatusEntry>();
const managedStatusInFlight = new Map<string, Promise<ClaudeManagedStatus | undefined>>();

/**
 * Queries `claude managed status` with 60s caching + singleflight deduplication.
 * Uses `BootstrapIntent::Reach` inside the launcher (0 placement reservations, 0 Anthropic calls).
 */
export const readClaudeManagedStatus = Effect.fn("ClaudeManaged.readStatus")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  options?: { readonly bypassCache?: boolean },
): Effect.fn.Return<
  ClaudeManagedStatus | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const { isManaged, resolvedPath } = yield* detectManagedClaudeBinary(binaryPath, environment);
  if (!isManaged || resolvedPath === undefined) return undefined;

  const now = yield* Clock.currentTimeMillis;
  if (!options?.bypassCache) {
    const cached = managedStatusCache.get(resolvedPath);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.value;
    }
    const existing = managedStatusInFlight.get(resolvedPath);
    if (existing !== undefined) {
      return yield* Effect.promise(() => existing);
    }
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
  );

  let resolveWaiter!: (value: ClaudeManagedStatus | undefined) => void;
  const waiter = new Promise<ClaudeManagedStatus | undefined>((resolve) => {
    resolveWaiter = resolve;
  });
  managedStatusInFlight.set(resolvedPath, waiter);

  return yield* runProbe.pipe(
    Effect.tap((value) =>
      Clock.currentTimeMillis.pipe(
        Effect.tap((completedAt) =>
          Effect.sync(() => {
            managedStatusCache.set(resolvedPath, {
              expiresAt: completedAt + MANAGED_STATUS_CACHE_TTL_MS,
              value,
            });
          }),
        ),
      ),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        if (managedStatusInFlight.get(resolvedPath) === waiter) {
          managedStatusInFlight.delete(resolvedPath);
        }
      }),
    ),
    Effect.tap((value) => Effect.sync(() => resolveWaiter(value))),
    Effect.onInterrupt(() => Effect.sync(() => resolveWaiter(undefined))),
  );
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
}): ServerProviderManagedPool {
  const serverUrl = input.status?.serverUrl?.trim();
  const launcherVersion = input.status?.launcherVersion?.trim();
  const countryCode = input.poolInfo?.countryCode?.trim();
  return {
    ...(serverUrl ? { serverUrl } : {}),
    pool: input.poolName,
    ...(input.egressZone ? { egressZone: input.egressZone } : {}),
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
