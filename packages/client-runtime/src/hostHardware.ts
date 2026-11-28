import {
  CALM_HOST_PRESSURE,
  type HostHardwareSnapshot,
  type HostHardwareVolume,
  type HostHardwareVolumeUse,
  type HostPressure,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  type ServerConfig,
} from "@onicode/contracts";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatCapacity } from "./byteSize.ts";
import { formatConjunctionList } from "./listFormat.ts";

export interface HostHardwareGauge {
  readonly kind: "cpu" | "memory" | "storage";
  /** Unique within one view. */
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  /** What is left, such as "175 GB available"; null when the server could not measure it. */
  readonly value: string | null;
  /** The share in use, 0 to 1. */
  readonly fraction: number | null;
  readonly level: HostPressureLevel;
}

export interface HostHardwareView {
  readonly name: string;
  readonly facts: ReadonlyArray<string>;
  readonly gauges: ReadonlyArray<HostHardwareGauge>;
}

function capitalize(text: string, locale: string | undefined): string {
  return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

function formatUptime(seconds: number, resolve: MFunctionType): string {
  if (seconds >= 86_400) {
    return resolve(
      msg("{count, plural, one {Up {count} day} other {Up {count} days}}", {
        count: Math.floor(seconds / 86_400),
      }),
    );
  }
  if (seconds >= 3_600) {
    return resolve(
      msg("{count, plural, one {Up {count} hour} other {Up {count} hours}}", {
        count: Math.floor(seconds / 3_600),
      }),
    );
  }
  return resolve(
    msg("{count, plural, one {Up {count} minute} other {Up {count} minutes}}", {
      count: Math.max(1, Math.floor(seconds / 60)),
    }),
  );
}

const GiB = 1024 ** 3;

interface LowLimit {
  readonly share: number;
  readonly capBytes: number;
}

/**
 * The server's limits (HostResources.ts), for servers that do not report pressure. A share alone
 * would call a 1 TB disk low with 100 GB free, so each limit is capped in bytes.
 */
const LOW_LIMITS = {
  memory: {
    elevated: { share: 0.1, capBytes: 4 * GiB },
    severe: { share: 0.05, capBytes: 2 * GiB },
  },
  storage: {
    elevated: { share: 0.15, capBytes: 20 * GiB },
    severe: { share: 0.05, capBytes: 5 * GiB },
  },
} as const;

const RANK = { none: 0, elevated: 1, severe: 2 } as const;

const lower = (left: HostPressureLevel, right: HostPressureLevel) =>
  RANK[left] <= RANK[right] ? left : right;

function lowLevel(
  totalBytes: number,
  availableBytes: number,
  limits: { readonly elevated: LowLimit; readonly severe: LowLimit },
): HostPressureLevel {
  if (totalBytes <= 0) return "none";
  const below = (limit: LowLimit) =>
    availableBytes < Math.min(totalBytes * limit.share, limit.capBytes);
  return below(limits.severe) ? "severe" : below(limits.elevated) ? "elevated" : "none";
}

/** Runnable tasks per logical CPU; above 1, work waits for a processor. */
const LOAD_LIMITS = { elevated: 1.5, severe: 3 } as const;

/**
 * The lower of the 1- and 5-minute averages, so a build that fills every core for a minute or
 * two raises nothing, and a warning clears within a minute or so of the load passing.
 */
function sustainedLoad(usage: HostResourcesSnapshot): number | null {
  const load = usage.loadAverage;
  return load === undefined ? null : Math.min(load.oneMinute, load.fiveMinutes);
}

function loadLevel(load: number | null, cpus: number): HostPressureLevel {
  if (load === null || cpus <= 0) return "none";
  const perCpu = load / cpus;
  return perCpu >= LOAD_LIMITS.severe
    ? "severe"
    : perCpu >= LOAD_LIMITS.elevated
      ? "elevated"
      : "none";
}

/** The volume the server grades disk pressure by: the worst level, then the least free space. */
function fullestVolume(
  volumes: ReadonlyArray<HostHardwareVolume>,
): { readonly volume: HostHardwareVolume; readonly level: HostPressureLevel } | null {
  let fullest: { volume: HostHardwareVolume; level: HostPressureLevel } | null = null;
  for (const volume of volumes) {
    const level = lowLevel(volume.totalBytes, volume.availableBytes, LOW_LIMITS.storage);
    if (
      fullest === null ||
      RANK[level] > RANK[fullest.level] ||
      (level === fullest.level && volume.availableBytes < fullest.volume.availableBytes)
    ) {
      fullest = { volume, level };
    }
  }
  return fullest;
}

/** A server's pressure report, calm until it sends one; null from servers that predate it. */
export function reportedHostPressure(
  config: Pick<ServerConfig, "environment" | "hostPressure"> | null | undefined,
): HostPressure | null {
  if (config?.environment.capabilities.hostPressure !== true) return null;
  return config.hostPressure ?? CALM_HOST_PRESSURE;
}

/**
 * Pressure graded from a hardware reading, for servers that report none. Without PSI or the macOS
 * memory level, it uses the server's own fallbacks: available memory and the load average.
 */
export function hostPressureFromHardware(hardware: HostHardwareSnapshot): HostPressure {
  const { usage } = hardware;
  const fullest = fullestVolume(hardware.volumes);
  const disk = fullest?.level ?? "none";
  return {
    memory: lowLevel(usage.totalMemoryBytes, usage.availableMemoryBytes, LOW_LIMITS.memory),
    cpu: loadLevel(sustainedLoad(usage), hardware.cpu.logicalCores),
    io: "none",
    disk,
    diskFreeBytes: disk === "none" || fullest === null ? null : fullest.volume.availableBytes,
    heaviestAgents: [],
  };
}

function formatLoad(load: number): string {
  return String(Number(load.toFixed(load >= 10 ? 0 : 1)));
}

function usedFraction(total: number, available: number): number | null {
  return total > 0 ? Math.min(1, Math.max(0, 1 - available / total)) : null;
}

function describeCores(
  hardware: HostHardwareSnapshot,
  resolve: MFunctionType,
  locale: string | undefined,
): string {
  const { logicalCores, physicalCores, coreGroups } = hardware.cpu;
  const cores = physicalCores ?? logicalCores;
  // A container quota or CPU affinity leaves the server fewer CPUs than the machine has.
  const usableCpus = hardware.usage.cpuCount;
  const usable = usableCpus > 0 && usableCpus < logicalCores ? usableCpus : null;
  if (coreGroups.length > 0) {
    const groups = formatConjunctionList(
      coreGroups.map((group) =>
        resolve(
          msg(
            "{name, select, performance {{cores} performance} efficiency {{cores} efficiency} other {{cores} {name}}}",
            {
              name: group.name.toLowerCase(),
              cores: group.cores,
              $context: "cores of one kind in a hybrid CPU, such as 10 performance",
            },
          ),
        ),
      ),
      locale,
      resolve,
    );
    return usable === null
      ? resolve(
          msg("{cores, plural, one {{cores} core ({groups})} other {{cores} cores ({groups})}}", {
            cores,
            groups,
          }),
        )
      : resolve(
          msg(
            "{cores, plural, one {{cores} core ({groups}), {usable} usable} other {{cores} cores ({groups}), {usable} usable}}",
            { cores, groups, usable, $context: "usable: CPUs this server may use" },
          ),
        );
  }
  if (physicalCores !== null && logicalCores > physicalCores) {
    return usable === null
      ? resolve(
          msg(
            "{cores, plural, one {{cores} core, {threads, plural, one {{threads} thread} other {{threads} threads}}} other {{cores} cores, {threads, plural, one {{threads} thread} other {{threads} threads}}}}",
            { cores, threads: logicalCores },
          ),
        )
      : resolve(
          msg(
            "{cores, plural, one {{cores} core, {threads, plural, one {{threads} thread} other {{threads} threads}}, {usable} usable} other {{cores} cores, {threads, plural, one {{threads} thread} other {{threads} threads}}, {usable} usable}}",
            {
              cores,
              threads: logicalCores,
              usable,
              $context: "usable: CPUs this server may use",
            },
          ),
        );
  }
  return usable === null
    ? resolve(msg("{cores, plural, one {{cores} core} other {{cores} cores}}", { cores }))
    : resolve(
        msg(
          "{cores, plural, one {{cores} core, {usable} usable} other {{cores} cores, {usable} usable}}",
          { cores, usable, $context: "usable: CPUs this server may use" },
        ),
      );
}

const VOLUME_USE_LABELS: Record<HostHardwareVolumeUse, string> = {
  home: msg("home", { $context: "what a disk holds: the home folder" }),
  data: msg("Onicode data", { $context: "what a disk holds" }),
  worktrees: msg("worktrees", { $context: "what a disk holds" }),
  projects: msg("projects", { $context: "what a disk holds" }),
};

function describeVolumeUses(
  uses: ReadonlyArray<HostHardwareVolumeUse>,
  resolve: MFunctionType,
  locale: string | undefined,
): string {
  return capitalize(
    formatConjunctionList(
      uses.map((use) => resolve(VOLUME_USE_LABELS[use])),
      locale,
      resolve,
    ),
    locale,
  );
}

/**
 * One layout for desktop and mobile: the machine's name, a few facts, and a gauge per resource.
 * `locale` is the app's formatting locale; undefined formats in the host's. Gauges take their
 * level from `pressure`, the server's report, so they agree with its warning; where it is null,
 * from the reading itself.
 */
export function describeHostHardware(
  hardware: HostHardwareSnapshot,
  resolve: MFunctionType,
  locale: string | undefined,
  pressure: HostPressure | null,
): HostHardwareView {
  const { usage } = hardware;
  const name = hardware.model ?? hardware.hostname ?? hardware.os;
  const facts = [
    hardware.os,
    hardware.hostname,
    hardware.uptimeSeconds > 0 ? formatUptime(hardware.uptimeSeconds, resolve) : null,
  ].filter((fact): fact is string => fact !== null && fact !== name);

  const memoryTotal = usage.totalMemoryBytes > 0 ? usage.totalMemoryBytes : hardware.memoryBytes;
  const memoryFraction =
    usage.totalMemoryBytes > 0
      ? usedFraction(usage.totalMemoryBytes, usage.availableMemoryBytes)
      : null;
  // A container's memory limit shows as a smaller usable total; sizes round, so allow 1%.
  const memoryLimited = memoryTotal < hardware.memoryBytes * 0.99;

  // The load average counts the whole machine, so it is measured against all of its CPUs.
  const load = sustainedLoad(usage);
  const levels = pressure ?? hostPressureFromHardware(hardware);
  // Storage stalls slow work down like a CPU queue, so the processor carries the worse of the two.
  const cpuLevel = RANK[levels.io] > RANK[levels.cpu] ? levels.io : levels.cpu;
  const fullest = fullestVolume(hardware.volumes)?.volume;
  const memoryUsed = formatCapacity(memoryTotal - usage.availableMemoryBytes, locale, resolve);

  const gauges: Array<HostHardwareGauge> = [
    {
      kind: "cpu",
      key: "cpu",
      title: hardware.cpu.model ?? resolve(msg("Processor", { $context: "hardware gauge title" })),
      detail: [
        describeCores(hardware, resolve, locale),
        load === null
          ? null
          : resolve(msg("Load {load}", { load: formatLoad(load), $context: "CPU load average" })),
      ]
        .filter((part) => part !== null)
        .join(" · "),
      value:
        usage.cpuUtilization === null
          ? null
          : resolve(msg("{percent}% in use", { percent: Math.round(usage.cpuUtilization * 100) })),
      // Busy is fine; agents and builds keep every core busy. Work queueing for them is not.
      fraction: usage.cpuUtilization,
      level: cpuLevel,
    },
    {
      kind: "memory",
      key: "memory",
      title: resolve(
        msg("{capacity} memory", {
          capacity: formatCapacity(hardware.memoryBytes, locale, resolve),
        }),
      ),
      detail:
        memoryFraction === null
          ? resolve(msg("Usage unavailable"))
          : memoryLimited
            ? resolve(
                msg("{used} used of {usable} usable", {
                  used: memoryUsed,
                  usable: formatCapacity(memoryTotal, locale, resolve),
                }),
              )
            : resolve(msg("{used} used", { used: memoryUsed })),
      value:
        memoryFraction === null
          ? null
          : resolve(
              msg("{capacity} available", {
                capacity: formatCapacity(usage.availableMemoryBytes, locale, resolve),
              }),
            ),
      fraction: memoryFraction,
      level: levels.memory,
    },
    ...hardware.volumes.map((volume): HostHardwareGauge => {
      const fraction = usedFraction(volume.totalBytes, volume.availableBytes);
      const used = resolve(
        msg("{used} used", {
          used: formatCapacity(volume.totalBytes - volume.availableBytes, locale, resolve),
        }),
      );
      const total = formatCapacity(volume.totalBytes, locale, resolve);
      const available = formatCapacity(volume.availableBytes, locale, resolve);
      // The server grades only the fullest volume; no other one is worse than it.
      const level =
        volume === fullest
          ? levels.disk
          : lower(
              lowLevel(volume.totalBytes, volume.availableBytes, LOW_LIMITS.storage),
              levels.disk,
            );
      return {
        kind: "storage",
        key: `storage:${volume.mountPoint}`,
        title: resolve(msg("{capacity} storage", { capacity: total })),
        // One volume needs no name; several are told apart by where they mount and what they hold.
        detail:
          hardware.volumes.length === 1
            ? used
            : `${used} · ${volume.mountPoint} · ${describeVolumeUses(volume.uses, resolve, locale)}`,
        value: resolve(msg("{capacity} available", { capacity: available })),
        fraction,
        level,
      };
    }),
  ];

  return { name, facts, gauges };
}
