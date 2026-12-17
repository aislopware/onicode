// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type {
  HostDiskSnapshot,
  HostPressure,
  HostPressureAgent,
  HostPressureLevel,
  HostPressureSevereSince,
  HostResourcesSnapshot,
} from "@onicode/contracts";
import {
  CALM_HOST_PRESSURE,
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
  ThreadId,
} from "@onicode/contracts";
import * as AgentScope from "@onicode/shared/AgentScope";
import * as HostProcess from "@onicode/shared/HostProcess";
import { windowsPowerShellPath } from "@onicode/shared/windowsSystem";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Config from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { hostCpuLoad } from "./hostCpuLoad.ts";
import { macAgentUsage } from "./Model.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import { readWindowsFixedDrivesNative, type WindowsFixedDrive } from "./windowsFixedDrives.ts";

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /** The latest pressure, sampling once when nobody listens. */
    readonly readPressure: Effect.Effect<HostPressure>;
  }
>()("onicode/resourceTelemetry/HostResources") {}

interface HostCpuSample {
  readonly times: {
    readonly user: number;
    readonly nice: number;
    readonly sys: number;
    readonly idle: number;
    readonly irq: number;
  };
}

interface HostStatfsSample {
  readonly blocks: number;
  readonly bsize: number;
  readonly bavail: number;
}

export const HostSystemProbes = Context.Reference<{
  readonly stat?: (path: string) => Promise<{ readonly dev: number }>;
  readonly statfs: (path: string) => Promise<HostStatfsSample>;
  readonly realpath: (path: string) => Promise<string>;
  readonly cpus: () => ReadonlyArray<HostCpuSample>;
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
}>("onicode/resourceTelemetry/HostResources/HostSystemProbes", {
  defaultValue: () => ({
    stat: (path) => NodeFSP.stat(path),
    statfs: (path) => NodeFSP.statfs(path),
    realpath: (path) => NodeFSP.realpath(path),
    cpus: () => NodeOS.cpus(),
    totalmem: () => NodeOS.totalmem(),
    freemem: () => NodeOS.freemem(),
    loadavg: () => NodeOS.loadavg(),
    availableParallelism: () => NodeOS.availableParallelism(),
  }),
});

// Linux CPU list syntax, as in Cpus_allowed_list: "0-3,8,10-11".
function parseCpuList(list: string): ReadonlySet<number> | null {
  const cpus = new Set<number>();
  for (const range of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    if (!match) return null;
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.add(cpu);
  }
  return cpus;
}

// os.cpus() compacts online CPUs, so its indices are not CPU ids; /proc/stat lines are keyed.
function pinnedCpu(stat: string, allowed: ReadonlySet<number>) {
  const cpu = { idle: 0, total: 0, count: 0 };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
  }
  return cpu.count > 0 ? cpu : null;
}

function readCpu(getCpus: () => ReadonlyArray<HostCpuSample>) {
  const cpus = getCpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

interface HostCpu extends ReturnType<typeof readCpu> {
  readonly at: number;
  /** Idle and total CPU time, each decayed with the 1-minute load average's time constant. */
  readonly recent: { readonly idle: number; readonly total: number } | null;
}

interface CpuLimit {
  /** CPUs the cgroup's cpu.max allows, and the cgroup's usage_usec. */
  readonly quota: number | null;
  readonly usage: number | null;
}

/** CPU time so far on the CPUs the server may use, and what its own cgroup has used of its quota. */
type CpuReading = ReturnType<typeof readCpu> &
  CpuLimit & {
    /** Cgroups above the server's that have a cpu.max, by path: their limit holds the server too. */
    readonly ancestors: ReadonlyMap<string, CpuLimit>;
    readonly at: number;
  };

interface ServerCpu extends CpuReading {
  readonly recent: HostCpu["recent"];
}

/**
 * Share of CPU time idle between two readings. A cgroup at its quota has none left however idle
 * the host is, so the smallest share among the host, the server's cgroup and those above it counts.
 */
function cpuIdleBetween(before: CpuReading | null, after: CpuReading | null): number | null {
  if (
    before === null ||
    after === null ||
    after.at - before.at > CPU_SAMPLE_MAX_AGE_MS ||
    before.count !== after.count ||
    after.total <= before.total ||
    after.idle < before.idle
  ) {
    return null;
  }
  const elapsedMicros = (after.at - before.at) * 1000;
  const idleUnder = (earlier: CpuLimit | undefined, limit: CpuLimit) =>
    limit.quota === null ||
    limit.usage === null ||
    earlier === undefined ||
    earlier.usage === null ||
    elapsedMicros <= 0
      ? 1
      : 1 - (limit.usage - earlier.usage) / elapsedMicros / Math.min(limit.quota, after.count);
  return Math.max(
    0,
    Math.min(
      (after.idle - before.idle) / (after.total - before.total),
      idleUnder(before, after),
      ...Array.from(after.ancestors, ([path, limit]) =>
        idleUnder(before.ancestors.get(path), limit),
      ),
    ),
  );
}

function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat excludes speculative from free; add it once, without overlapping purgeable pages.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

/** A PSI file's `some` or `full` average over 10 or 60 s, in percent. */
function psiAverage(text: string, kind: "some" | "full", window: "avg10" | "avg60"): number | null {
  const value = new RegExp(`^${kind} .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

export interface PressureSample {
  /** Linux PSI avg10 percentages for memory: the host's, or the server cgroup's without the slice. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux MemAvailable over MemTotal. */
  readonly memoryAvailableShare: number | null;
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  readonly darwinMemoryLevel: number | null;
  /** Linux PSI avg60 percentages; a minute, so a build's burst is not an overload. */
  readonly cpuSome: number | null;
  readonly ioFull: number | null;
  /** The lower of the 1- and 5-minute load averages per host CPU, where PSI is missing. */
  readonly loadPerCpu: number | null;
  /** Where neither PSI nor the macOS level is readable. */
  readonly availableMemoryBytes: number | null;
  readonly totalMemoryBytes: number | null;
  /** Share of CPU time idle, decayed over about a minute like the load average it qualifies. */
  readonly cpuIdle: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
}

export interface PressureLevels {
  readonly memory: HostPressureLevel;
  readonly cpu: HostPressureLevel;
  readonly io: HostPressureLevel;
  readonly disk: HostPressureLevel;
}

export const CALM: PressureLevels = { memory: "none", cpu: "none", io: "none", disk: "none" };

const RANK = { none: 0, elevated: 1, severe: 2 } as const;
// A level is left only well below where it was entered, so it does not flicker.
const EXIT_RATIO = 0.4;
const SATURATED_CPU_IDLE = 0.1;
const SHORT_MEMORY_SHARE = 0.1;
const GiB = 1024 ** 3;

const worst = (levels: ReadonlyArray<HostPressureLevel>): HostPressureLevel =>
  levels.reduce((left, right) => (RANK[right] > RANK[left] ? right : left), "none");

function grade(
  previous: HostPressureLevel,
  value: number | null,
  elevated: number,
  severe: number,
): HostPressureLevel {
  if (value === null) return "none";
  const holds = (level: HostPressureLevel, threshold: number) =>
    value >= (RANK[previous] >= RANK[level] ? threshold * EXIT_RATIO : threshold);
  if (holds("severe", severe)) return "severe";
  return holds("elevated", elevated) ? "elevated" : "none";
}

const cpuPsiLevel = (previous: HostPressureLevel, cpuSome: number) =>
  grade(previous, cpuSome, 25, 60);

/**
 * Waiting work counts as CPU overload only while the CPUs are nearly all busy, with the same
 * hysteresis. Load also counts disk waits, and host PSI also counts a cgroup outside Onicode held at
 * its own cpu.max.
 */
function whileCpusBusy(
  previous: HostPressureLevel,
  level: HostPressureLevel,
  idle: number,
): HostPressureLevel {
  const busy = (at: HostPressureLevel) =>
    idle < (RANK[previous] >= RANK[at] ? SATURATED_CPU_IDLE / EXIT_RATIO : SATURATED_CPU_IDLE);
  if (level === "severe" && busy("severe")) return "severe";
  return level !== "none" && busy("elevated") ? "elevated" : "none";
}

function lowLevel(
  previous: HostPressureLevel,
  free: number,
  severe: number,
  elevated: number,
): HostPressureLevel {
  const below = (level: HostPressureLevel, limit: number) =>
    free < (RANK[previous] >= RANK[level] ? limit * 1.25 : limit);
  if (below("severe", severe)) return "severe";
  return below("elevated", elevated) ? "elevated" : "none";
}

const diskLevel = (previous: HostPressureLevel, free: number, total: number) =>
  lowLevel(previous, free, Math.min(5 * GiB, total * 0.05), Math.min(20 * GiB, total * 0.15));

const memoryLevel = (previous: HostPressureLevel, available: number, total: number) =>
  lowLevel(previous, available, Math.min(2 * GiB, total * 0.05), Math.min(4 * GiB, total * 0.1));

/**
 * `full` means every task waited. The agents slice is throttled first, so it gets looser
 * thresholds. Host PSI also rises for a cgroup outside Onicode stalled at its own limit, so beside
 * the slice it counts only while memory is short. An unreadable kind keeps its level.
 */
export function nextPressureLevels(
  previous: PressureLevels,
  sample: PressureSample,
): PressureLevels {
  const memoryRead =
    sample.memorySome !== null ||
    sample.memoryFull !== null ||
    sample.agentsMemoryFull !== null ||
    sample.darwinMemoryLevel !== null;
  // No hysteresis: the memory level also follows the agents slice, so it cannot hold this gate open.
  const hostMemoryCounts =
    sample.agentsMemoryFull === null ||
    sample.memoryAvailableShare === null ||
    sample.memoryAvailableShare < SHORT_MEMORY_SHARE;
  const memory = memoryRead
    ? worst([
        hostMemoryCounts
          ? grade(previous.memory, sample.memorySome, 10, Number.POSITIVE_INFINITY)
          : "none",
        hostMemoryCounts ? grade(previous.memory, sample.memoryFull, 2, 10) : "none",
        grade(previous.memory, sample.agentsMemoryFull, 5, 20),
        sample.darwinMemoryLevel === null
          ? "none"
          : sample.darwinMemoryLevel >= 4
            ? "severe"
            : sample.darwinMemoryLevel >= 2
              ? "elevated"
              : "none",
      ])
    : sample.availableMemoryBytes !== null && sample.totalMemoryBytes !== null
      ? memoryLevel(previous.memory, sample.availableMemoryBytes, sample.totalMemoryBytes)
      : previous.memory;
  const cpu =
    sample.cpuSome !== null
      ? sample.cpuIdle === null
        ? cpuPsiLevel(previous.cpu, sample.cpuSome)
        : whileCpusBusy(previous.cpu, cpuPsiLevel(previous.cpu, sample.cpuSome), sample.cpuIdle)
      : sample.loadPerCpu !== null && sample.cpuIdle !== null
        ? whileCpusBusy(
            previous.cpu,
            grade(previous.cpu, sample.loadPerCpu, 1.5, 3),
            sample.cpuIdle,
          )
        : previous.cpu;
  const io = sample.ioFull === null ? previous.io : grade(previous.io, sample.ioFull, 10, 30);
  const disk =
    sample.diskFreeBytes === null || sample.diskTotalBytes === null
      ? previous.disk
      : diskLevel(previous.disk, sample.diskFreeBytes, sample.diskTotalBytes);
  return { memory, cpu, io, disk };
}

const PRESSURE_INTERVAL_ACTIVE = Duration.seconds(5);
const PRESSURE_INTERVAL_IDLE = Duration.seconds(30);
const MAC_MEMORY_WARNING_BYTES = 8 * 1024 ** 3;
// Sampling slows while backgrounded and stops while nobody listens; allow a full idle sample
// interval before assuming a previous severe episode cleared.
const EPISODE_GAP_MS = 60_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 6;
const HEAVIEST_AGENT_COUNT = 3;
// Exceeds PRESSURE_INTERVAL_IDLE (30s spaced after sample completion) so backgrounded samples do
// not treat every consecutive CPU delta as stale.
const CPU_SAMPLE_MAX_AGE_MS = 60_000;
const LOAD_AVERAGE_MS = 60_000;
const VOLUME_REFRESH_MS = 60_000;
// Below a quarter core is idle noise (keepalives, epoll wakeups), not CPU overload.
const MIN_REPORTED_CPU_CORES = 0.25;

/** Up to about an eighth coarser, so ordinary growth does not push an update every sample. */
function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

/** Half a core below two cores, whole cores above; below a quarter core reads as 0. */
function roundCores(cores: number): number {
  if (!Number.isFinite(cores) || cores < MIN_REPORTED_CPU_CORES) return 0;
  return cores < 2 ? Math.round(cores * 2) / 2 : Math.round(cores);
}

/** Ranked by exact size: rounding first would tie close agents and could drop the largest. */
function heaviestAgents(
  agents: ReadonlyArray<HostPressureAgent>,
  by: "memory" | "cpu",
): ReadonlyArray<HostPressureAgent> {
  const size = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes : (agent.cpuCores ?? 0);
  const included = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes > 0 : (agent.cpuCores ?? 0) >= MIN_REPORTED_CPU_CORES;
  return agents
    .filter(included)
    .toSorted((left, right) => size(right) - size(left))
    .slice(0, HEAVIEST_AGENT_COUNT)
    .map((agent) => ({
      ...agent,
      memoryBytes: roundCoarsely(agent.memoryBytes),
      cpuCores: agent.cpuCores === null ? null : roundCores(agent.cpuCores),
    }));
}

const CGROUP_ROOT = "/sys/fs/cgroup";
const MAX_REPORTED_DISKS = 16;
// Node's default libuv threadpool has 4 workers; cap uncancelable native FS probes at 2 primary
// (for baseDir + worktreesDir) + 1 optional so stalled mounts never starve pressure checks or `/proc` I/O.
const MAX_IN_FLIGHT_PRIMARY_PROBES = 2;
const MAX_IN_FLIGHT_OPTIONAL_PROBES = 1;

export interface DiscoveredMount {
  readonly mount: string;
  readonly label?: string;
  readonly isOnicodeStorage: boolean;
}

const LINUX_STORAGE_FS_TYPES = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "bcachefs",
  "apfs",
  "hfs",
  "hfsplus",
  "ufs",
  "nilfs2",
  "drvfs",
]);

const LINUX_IGNORED_MOUNT_PREFIXES = [
  "/boot",
  "/efi",
  "/recovery",
  "/snap",
  "/dev",
  "/proc",
  "/sys",
  "/run",
  "/etc",
  "/usr",
  "/var/lib/docker",
  "/var/lib/containers",
  "/var/lib/kubelet",
  "/var/lib/snapd",
  "/var/snap",
] as const;

const unescapeMountField = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

const normalizePosixPath = (path: string) =>
  path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;

const posixPathContains = (parent: string, target: string) => {
  const base = normalizePosixPath(parent);
  const child = normalizePosixPath(target);
  return base === "/" || child === base || child.startsWith(`${base}/`);
};

const linuxMountDedupKey = (
  majorMinor: string,
  fsType: string,
  mountSource: string,
  mountPoint: string,
) => {
  if (majorMinor && (!majorMinor.startsWith("0:") || fsType === "9p")) return `dev:${majorMinor}`;
  if (mountSource.startsWith("/dev/")) return `src:${mountSource}`;
  return `mount:${mountPoint}`;
};

const prefersMountCandidate = (
  candidate: { readonly mount: string; readonly root: string },
  current: { readonly mount: string; readonly root: string },
) => {
  if ((candidate.mount === "/") !== (current.mount === "/")) return candidate.mount === "/";
  if ((candidate.root === "/") !== (current.root === "/")) return candidate.root === "/";
  if (candidate.mount.length !== current.mount.length) {
    return candidate.mount.length < current.mount.length;
  }
  return candidate.mount < current.mount;
};

/**
 * Local storage mounts from Linux `/proc/self/mountinfo`, deduplicated across bind mounts and
 * btrfs subvolumes. Matches `oniDirs` before deduplicating so a bind mount such as
 * `~/.onicode -> /work/.onicode` maps back to `/work`.
 */
export function parseLinuxMounts(
  mountInfo: string,
  oniDirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawLinuxMount {
    readonly mount: string;
    readonly root: string;
    readonly fsType: string;
    readonly source: string;
    readonly options: ReadonlyArray<string>;
    readonly superOptions: ReadonlyArray<string>;
    readonly key: string;
  }

  const visibleByMount = new Map<string, RawLinuxMount>();
  for (const line of mountInfo.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const majorMinor = fields[2] ?? "";
    const root = unescapeMountField(fields[3] ?? "");
    const mount = normalizePosixPath(unescapeMountField(fields[4] ?? ""));
    if (!mount.startsWith("/")) continue;
    const options = (fields[5] ?? "").split(",");
    const fsType = fields[separator + 1] ?? "";
    const source = unescapeMountField(fields[separator + 2] ?? "");
    const superOptions = (fields[separator + 3] ?? "").split(/[,;]/);
    visibleByMount.set(mount, {
      mount,
      root,
      fsType,
      source,
      options,
      superOptions,
      key: linuxMountDedupKey(majorMinor, fsType, source, mount),
    });
  }
  const visible = [...visibleByMount.values()];

  const oniKeys = new Set<string>();
  for (const dir of oniDirs) {
    let deepest: RawLinuxMount | null = null;
    for (const entry of visible) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) oniKeys.add(deepest.key);
  }

  const kept = new Map<string, RawLinuxMount>();
  for (const entry of visible) {
    const isWslDrive =
      entry.fsType === "9p" &&
      entry.superOptions.includes("aname=drvfs") &&
      entry.superOptions.some((option) => /^path=[A-Za-z]:\\?$/.test(option));
    if (!LINUX_STORAGE_FS_TYPES.has(entry.fsType) && !isWslDrive) continue;
    if (/^\/dev\/(?:loop|zram|ram|sr)\d*/.test(entry.source)) continue;
    if (entry.options.includes("ro") && entry.mount !== "/") continue;
    const isOni = oniKeys.has(entry.key);
    if (
      !isOni &&
      !posixPathContains("/run/media", entry.mount) &&
      LINUX_IGNORED_MOUNT_PREFIXES.some((prefix) => posixPathContains(prefix, entry.mount))
    ) {
      continue;
    }
    const existing = kept.get(entry.key);
    if (existing === undefined || prefersMountCandidate(entry, existing)) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => ({
    mount: entry.mount,
    isOnicodeStorage: oniKeys.has(entry.key),
  }));
}

const darwinMountDedupKey = (device: string, fsType: string) => {
  if (fsType === "apfs") {
    const container = /^\/dev\/(disk\d+)s\d+/.exec(device)?.[1];
    if (container) return `apfs:${container}`;
  }
  return device;
};

/**
 * Local storage mounts from macOS `/sbin/mount`. Excludes `nobrowse` system/simulator volumes
 * and read-only disk images, and collapses volumes that share an APFS container.
 */
export function parseDarwinMounts(
  output: string,
  oniDirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawDarwinMount {
    readonly device: string;
    readonly mount: string;
    readonly fsType: string;
    readonly flags: ReadonlySet<string>;
    readonly key: string;
  }

  const parsed: Array<RawDarwinMount> = [];
  for (const line of output.split("\n")) {
    const match = /^(.+?) on (\/.*) \(([^()]+)\)$/.exec(line.trim());
    if (!match) continue;
    const device = match[1]!;
    const mount = normalizePosixPath(match[2]!);
    const parts = match[3]!.split(",").map((part) => part.trim());
    const fsType = parts[0] ?? "";
    const flags = new Set(parts.slice(1));
    parsed.push({
      device,
      mount,
      fsType,
      flags,
      key: darwinMountDedupKey(device, fsType),
    });
  }

  const oniKeys = new Set<string>();
  for (const dir of oniDirs) {
    let deepest: RawDarwinMount | null = null;
    for (const entry of parsed) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) oniKeys.add(deepest.key);
  }

  const kept = new Map<string, RawDarwinMount>();
  for (const entry of parsed) {
    if (!entry.device.startsWith("/dev/")) continue;
    if (!entry.flags.has("local")) continue;
    if (entry.flags.has("nobrowse")) continue;
    if (entry.flags.has("read-only") && entry.mount !== "/") continue;
    const isOni = oniKeys.has(entry.key);
    if (entry.mount !== "/" && !entry.mount.startsWith("/Volumes/") && !isOni) continue;
    const existing = kept.get(entry.key);
    if (
      existing === undefined ||
      prefersMountCandidate({ mount: entry.mount, root: "/" }, { mount: existing.mount, root: "/" })
    ) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => {
    const volumeName = entry.mount.startsWith("/Volumes/")
      ? entry.mount.slice("/Volumes/".length).trim()
      : "";
    return {
      mount: entry.mount,
      ...(volumeName ? { label: volumeName } : {}),
      isOnicodeStorage: oniKeys.has(entry.key),
    };
  });
}

const windowsDriveLetter = (path: string) => /^([A-Za-z]):/.exec(path.trim())?.[1]?.toUpperCase();

function buildWindowsMounts(
  drives: ReadonlyArray<WindowsFixedDrive>,
  oniDirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const oniLetters = new Set<string>();
  for (const dir of oniDirs) {
    const letter = windowsDriveLetter(dir);
    if (letter) oniLetters.add(letter);
  }
  const kept = new Map<string, DiscoveredMount>();
  for (const drive of drives) {
    const rawMount = drive.mount.trim();
    const rawLabel = drive.label.trim();
    if (!/^[A-Za-z]:\\?$/.test(rawMount)) continue;
    const letter = rawMount[0]!.toUpperCase();
    if (kept.has(letter)) continue;
    kept.set(letter, {
      mount: `${letter}:\\`,
      ...(rawLabel ? { label: rawLabel } : {}),
      isOnicodeStorage: oniLetters.has(letter),
    });
  }
  return [...kept.values()];
}

/** Local fixed drives from PowerShell `[System.IO.DriveInfo]::GetDrives()` TSV output. */
function parseWindowsDrives(
  output: string,
  oniDirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const drives: Array<WindowsFixedDrive> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const tab = rawLine.indexOf("\t");
    const mount = (tab === -1 ? rawLine : rawLine.slice(0, tab)).trim();
    const label = tab === -1 ? "" : rawLine.slice(tab + 1).trim();
    drives.push({ mount, label });
  }
  return buildWindowsMounts(drives, oniDirs);
}

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

/**
 * Where `/proc/self/mountinfo` mounts cgroup v2. systemd's hybrid layout keeps the v1 controllers
 * under `/sys/fs/cgroup` and mounts v2, the only one with per-cgroup PSI, at
 * `/sys/fs/cgroup/unified`.
 */
function cgroup2MountPoint(mountInfo: string): string {
  const mounts = [...mountInfo.matchAll(/^(?:\S+ ){4}(\S+) .* - cgroup2 /gm)].map((match) =>
    unescapeMountField(match[1]!),
  );
  return mounts.includes(CGROUP_ROOT) ? CGROUP_ROOT : (mounts[0] ?? CGROUP_ROOT);
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope.AgentScope;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const probes = yield* HostSystemProbes;
  const config = yield* Config.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const scope = yield* Scope.Scope;
  const levels = yield* Ref.make(CALM);
  const severeSince = yield* Ref.make<HostPressureSevereSince>({});
  const macWarning = yield* Ref.make<{ since: number; lastSeen: number; critical: boolean } | null>(
    null,
  );
  const lastSampledAt = yield* Ref.make<number | null>(null);
  const unreadSamples = yield* Ref.make({ memory: 0, cpu: 0, io: 0, disk: 0 });
  const lastHostCpu = yield* Ref.make<HostCpu | null>(null);
  const lastServerCpu = yield* Ref.make<ServerCpu | null>(null);
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

  const cgroupRoot = yield* Effect.cached(
    readFile("/proc/self/mountinfo").pipe(Effect.map(cgroup2MountPoint)),
  );

  const readCpuLimit = Effect.fnUntraced(function* (cgroup: string | null) {
    const cpuMax = cgroup
      ? /^(\d+) (\d+)$/.exec((yield* readFile(`${cgroup}/cpu.max`)).trim())
      : null;
    return {
      quota: cpuMax ? Number(cpuMax[1]) / Number(cpuMax[2]) : null,
      usage: cpuMax
        ? cgroupNumber(yield* readFile(`${cgroup}/cpu.stat`), /^usage_usec (\d+)$/m)
        : null,
    } satisfies CpuLimit;
  });

  const readServerCpu = Effect.fnUntraced(function* (
    cgroup: string | null,
    options?: { readonly ancestors: boolean },
  ) {
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;
    const cpu =
      (allowedCpus ? pinnedCpu(yield* readFile("/proc/stat"), allowedCpus) : null) ??
      readCpu(probes.cpus);
    const ancestors = new Map<string, CpuLimit>();
    if (cgroup !== null && options?.ancestors) {
      const root = yield* cgroupRoot;
      for (
        let parent = cgroup.slice(0, cgroup.lastIndexOf("/"));
        parent.length >= root.length;
        parent = parent.slice(0, parent.lastIndexOf("/"))
      ) {
        const limit = yield* readCpuLimit(parent);
        if (limit.quota !== null) ancestors.set(parent, limit);
      }
    }
    return {
      ...cpu,
      ...(yield* readCpuLimit(cgroup)),
      ancestors,
      at: yield* Clock.currentTimeMillis,
    } satisfies CpuReading;
  });

  // libuv cannot cancel a started `stat`, so a hung mount gets at most one in flight.
  const pendingCalls = new Set<string>();
  const onceInFlight = <A>(key: string, call: () => Promise<A>) =>
    Effect.promise((): Promise<A | null> => {
      if (pendingCalls.has(key)) return Promise.resolve(null);
      pendingCalls.add(key);
      // An unreadable volume is reported as unknown, not as an error.
      return call()
        .catch(() => null)
        .finally(() => pendingCalls.delete(key));
    }).pipe(
      // A hung network mount must not hold the sample.
      Effect.timeoutOption("1 second"),
      Effect.map((result) => (result._tag === "Some" ? result.value : null)),
    );

  // One directory per volume that Onicode or its agents write to.
  const findVolumeDirectories = Effect.gen(function* () {
    const worktrees = yield* settings.getSettings.pipe(
      Effect.map((current) =>
        resolveWorktreesDirectory(current.worktreesDirectory, config.worktreesDir, path, home),
      ),
      Effect.orElseSucceed(() => null),
    );
    const projectRoots = yield* projects.listShells().pipe(
      Effect.map((shells) =>
        shells.flatMap((project) => (project.archivedAt ? [] : [project.workspaceRoot])),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const directories = [
      ...new Set([
        config.baseDir,
        config.worktreesDir,
        ...(worktrees === null ? [] : [worktrees]),
        home,
        ...projectRoots,
      ]),
    ];
    const devices = yield* Effect.forEach(
      directories,
      (directory) =>
        onceInFlight(`stat:${directory}`, () => (probes.stat ?? NodeFSP.stat)(directory)).pipe(
          Effect.map((stats) => [stats?.dev, directory] as const),
        ),
      { concurrency: 8 },
    );
    const byDevice = new Map<number, string>();
    for (const [device, directory] of devices) {
      if (device !== undefined && !byDevice.has(device)) byDevice.set(device, directory);
    }
    return [...byDevice.values()];
  });
  const volumeCache = yield* Ref.make<{
    readonly at: number;
    readonly directories: ReadonlyArray<string>;
  } | null>(null);
  const volumeLock = yield* Semaphore.make(1);
  const volumeDirectories = volumeLock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = yield* Ref.get(volumeCache);
      if (cached !== null && now - cached.at < VOLUME_REFRESH_MS) return cached.directories;
      const directories = yield* findVolumeDirectories;
      // No volume means every stat failed: keep the last list and look again next sample.
      if (directories.length === 0) return cached?.directories ?? directories;
      yield* Ref.set(volumeCache, { at: now, directories });
      return directories;
    }),
  );

  // libuv cannot cancel started `statfs`/`realpath` calls; keep separate bounded budgets for primary
  // Onicode storage (2) and optional discovery (1) so total probes stay below libuv's 4-worker default.
  type StatfsResult = {
    readonly blocks: number;
    readonly bsize: number;
    readonly bavail: number;
  } | null;
  const pendingStatfs = new Map<
    string,
    { readonly promise: Promise<StatfsResult>; timedOut: boolean }
  >();
  const pendingRealPath = new Set<string>();
  let inFlightPrimaryProbes = 0;
  let inFlightOptionalProbes = 0;

  const readDiskSpace = (directory: string, options?: { readonly optional?: boolean }) => {
    const optional = options?.optional === true;
    return Effect.suspend(() => {
      const existing = pendingStatfs.get(directory);
      if (existing !== undefined) {
        if (existing.timedOut) return Effect.succeed(null);
        return Effect.promise(() => existing.promise).pipe(
          Effect.timeoutOption("1 second"),
          Effect.map((stats) => (stats._tag === "Some" ? stats.value : null)),
        );
      }
      if (
        (optional && pendingRealPath.has(directory)) ||
        (optional
          ? inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
          : inFlightPrimaryProbes >= MAX_IN_FLIGHT_PRIMARY_PROBES)
      ) {
        return Effect.succeed(null);
      }
      if (optional) inFlightOptionalProbes++;
      else inFlightPrimaryProbes++;
      // An unreadable volume is reported as unknown, not as an error.
      const entry = {
        promise: probes
          .statfs(directory)
          .catch(() => null)
          .finally(() => {
            pendingStatfs.delete(directory);
            if (optional) inFlightOptionalProbes--;
            else inFlightPrimaryProbes--;
          }),
        timedOut: false,
      };
      pendingStatfs.set(directory, entry);
      return Effect.promise(() => entry.promise).pipe(
        // A hung network mount must not hold the sample.
        Effect.timeoutOption("1 second"),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            entry.timedOut = true;
          }),
        ),
        Effect.map((stats) => {
          if (stats._tag === "None") {
            entry.timedOut = true;
            return null;
          }
          return stats.value;
        }),
      );
    }).pipe(
      Effect.map((stats) => {
        if (stats === null) return null;
        const total = Math.round(stats.blocks * stats.bsize);
        const free = Math.min(total, Math.max(0, Math.round(stats.bavail * stats.bsize)));
        if (!Number.isSafeInteger(total) || !Number.isSafeInteger(free) || total <= 0 || free < 0) {
          return null;
        }
        return { free, total };
      }),
    );
  };

  const pickWorstDiskSpace = (
    previous: HostPressureLevel,
    volumes: ReadonlyArray<{ readonly free: number; readonly total: number } | null>,
  ) => {
    const rank = (volume: { readonly free: number; readonly total: number }) =>
      RANK[diskLevel(previous, volume.free, volume.total)];
    return volumes.reduce<{ readonly free: number; readonly total: number } | null>(
      (chosen, volume) =>
        volume !== null &&
        (chosen === null ||
          rank(volume) > rank(chosen) ||
          (rank(volume) === rank(chosen) && volume.free < chosen.free))
          ? volume
          : chosen,
      null,
    );
  };

  const oniDiskDirs = [...new Set([config.baseDir, config.worktreesDir])];

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const volumes = yield* Effect.forEach(yield* volumeDirectories, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    return pickWorstDiskSpace(previous, volumes);
  });

  const resolvedStorageDirs = new Map<string, string>();

  // Resolve symlinked storage dirs (e.g. `~/.onicode -> /work/.onicode`) once per discovery TTL before matching mounts.
  const resolveStorageDir = (directory: string) =>
    Effect.promise<string | null>(() => {
      if (
        pendingRealPath.has(directory) ||
        pendingStatfs.has(directory) ||
        inFlightOptionalProbes >= MAX_IN_FLIGHT_OPTIONAL_PROBES
      ) {
        return Promise.resolve(null);
      }
      pendingRealPath.add(directory);
      inFlightOptionalProbes++;
      return probes
        .realpath(directory)
        .catch(() => null)
        .finally(() => {
          pendingRealPath.delete(directory);
          inFlightOptionalProbes--;
        });
    }).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((result) => {
        if (result._tag === "Some" && result.value !== null) {
          resolvedStorageDirs.set(directory, result.value);
          return result.value;
        }
        return resolvedStorageDirs.get(directory) ?? directory;
      }),
    );

  const discoverSubprocessMounts = Effect.fn("HostResources.discoverMounts")(function* () {
    const resolvedDirs = yield* Effect.forEach(oniDiskDirs, resolveStorageDir, { concurrency: 1 });
    if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/sbin/mount", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      return parseDarwinMounts(output, resolvedDirs);
    }
    if (platform === "win32") {
      const nativeDrives = yield* readWindowsFixedDrivesNative();
      if (nativeDrives !== null) {
        return buildWindowsMounts(nativeDrives, resolvedDirs);
      }
      const output = yield* spawner
        .string(
          ChildProcess.make(
            windowsPowerShellPath(hostEnv),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { \"$($_.Name)`t$($_.VolumeLabel)\" }",
            ],
            { stdin: "ignore", stderr: "ignore" },
          ),
        )
        .pipe(
          // Windows PowerShell often needs several seconds to cold-start.
          Effect.timeout("15 seconds"),
          Effect.orElseSucceed(() => ""),
        );
      return parseWindowsDrives(output, resolvedDirs);
    }
    return [] as ReadonlyArray<DiscoveredMount>;
  });

  // Cache subprocess discovery on macOS/Windows (short TTL when empty so a slow cold start recovers).
  const subprocessMountCache = yield* Cache.makeWith(
    (_key: "mounts") => discoverSubprocessMounts(),
    {
      capacity: 1,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.length > 0 && platform === "win32"
          ? Duration.minutes(5)
          : Duration.seconds(30),
    },
  );

  const discoverMounts = Effect.gen(function* () {
    if (platform === "linux") {
      // Read Linux mountinfo fresh so unmounted drives disappear immediately instead of probing their parent.
      const resolvedDirs = yield* Effect.forEach(oniDiskDirs, resolveStorageDir, {
        concurrency: 1,
      });
      return parseLinuxMounts(yield* readFile("/proc/self/mountinfo"), resolvedDirs);
    }
    // Await from a scope-owned fiber: the sample deadline would otherwise interrupt the lookup, so a
    // slow PowerShell start would never be cached and Windows would never list its other drives.
    const lookup = yield* Cache.get(subprocessMountCache, "mounts").pipe(Effect.forkIn(scope));
    return yield* Fiber.join(lookup);
  });

  const sampleDisks = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const primaryStats = yield* Effect.forEach(oniDiskDirs, (dir) => readDiskSpace(dir), {
      concurrency: MAX_IN_FLIGHT_PRIMARY_PROBES,
    });
    const disk = pickWorstDiskSpace(previous, primaryStats);
    const statsByPath = new Map(
      oniDiskDirs.map((dir, index) => [dir, primaryStats[index] ?? null]),
    );
    let mounts: ReadonlyArray<DiscoveredMount> = [];
    // Reserve primary slots strictly for `oniDiskDirs`; run all optional discovery and mount probes
    // (Onicode-first) under one shared deadline so slow drives never starve pressure checks or the 5 s RPC.
    yield* Effect.gen(function* () {
      const discovered = yield* discoverMounts;
      mounts = [
        ...discovered.filter((entry) => entry.isOnicodeStorage),
        ...discovered.filter((entry) => !entry.isOnicodeStorage),
      ].slice(0, MAX_REPORTED_DISKS);
      const optionalMounts = mounts
        .filter((entry) => !statsByPath.has(entry.mount))
        .map((entry) => entry.mount);
      yield* Effect.forEach(
        optionalMounts,
        (mount) =>
          readDiskSpace(mount, { optional: true }).pipe(
            Effect.tap((stats) =>
              Effect.sync(() => {
                statsByPath.set(mount, stats);
              }),
            ),
          ),
        { concurrency: MAX_IN_FLIGHT_OPTIONAL_PROBES, discard: true },
      );
    }).pipe(Effect.timeoutOption(platform === "win32" ? "2 seconds" : "1500 millis"));
    const disks: Array<HostDiskSnapshot> = [];
    for (const entry of mounts) {
      const stats = statsByPath.get(entry.mount) ?? null;
      if (stats === null || stats.total <= 0) continue;
      disks.push({
        mount: entry.mount,
        ...(entry.label ? { label: entry.label } : {}),
        freeBytes: stats.free,
        totalBytes: stats.total,
        ...(entry.isOnicodeStorage ? { isOnicodeStorage: true } : {}),
      });
    }
    disks.sort((left, right) => {
      const oniDelta =
        Number(right.isOnicodeStorage === true) - Number(left.isOnicodeStorage === true);
      if (oniDelta !== 0) return oniDelta;
      if (right.totalBytes !== left.totalBytes) return right.totalBytes - left.totalBytes;
      return left.mount.localeCompare(right.mount);
    });
    return { disk, disks };
  });

  // cgroup v2 only; the server's own cgroup, which is `/` inside a container.
  const ownCgroup = Effect.gen(function* () {
    if (platform !== "linux") return null;
    const cgroupPath = /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1];
    return cgroupPath === undefined ? null : `${yield* cgroupRoot}${cgroupPath.replace(/\/$/, "")}`;
  });

  const linuxAvailableMemory = Effect.map(readFile("/proc/meminfo"), (meminfo) => {
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    return available === undefined ? null : Number(available) * 1024;
  });

  const withinCgroupMemory = Effect.fnUntraced(function* (
    cgroup: string | null,
    total: number,
    available: number,
  ) {
    // Agents in a slice outside the server's cgroup use host memory, not the server's memory.max.
    const agents = cgroup ? yield* agentScope.controlGroups : undefined;
    const agentsOutsideServer =
      agents !== undefined && !`${yield* cgroupRoot}${agents.slice}/`.startsWith(`${cgroup}/`);
    const memoryMax =
      cgroup && !agentsOutsideServer
        ? cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m)
        : null;
    const memoryCurrent =
      memoryMax === null
        ? null
        : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
    // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
    if (memoryMax === null || memoryCurrent === null) return { total, available };
    // inactive_file is page cache the kernel reclaims before hitting memory.max.
    const stat = yield* readFile(`${cgroup}/memory.stat`);
    const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
    return {
      total: Math.min(total, memoryMax),
      available: Math.min(available, memoryMax - (memoryCurrent - reclaimable)),
    };
  });

  // Not on macOS: os.freemem() leaves out reclaimable pages there, and vm_stat would need a spawn.
  const fallbackMemory = Effect.gen(function* () {
    if (platform === "win32") {
      // libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
      return { total: probes.totalmem(), available: probes.freemem() };
    }
    if (platform !== "linux") return null;
    const available = yield* linuxAvailableMemory;
    if (available === null) return null;
    return yield* withinCgroupMemory(yield* ownCgroup, probes.totalmem(), available);
  });

  const readHostCpu = Effect.map(Clock.currentTimeMillis, (at): HostCpu => ({
    ...readCpu(probes.cpus),
    at,
    recent: null,
  }));
  // Decayed, so one idler window of a bursty build does not end an overload the load still shows.
  const sampleHostCpu = Effect.gen(function* () {
    const last = yield* Ref.get(lastHostCpu);
    // Without a recent reading, as on a one-off read or a new watch, pair one as `sample` does.
    const before = last ?? (yield* readHostCpu.pipe(Effect.tap(Effect.sleep("200 millis"))));
    const cpu = yield* readHostCpu;
    const idle = cpu.idle - before.idle;
    const total = cpu.total - before.total;
    const decay = Math.exp(-(cpu.at - before.at) / LOAD_AVERAGE_MS);
    return {
      ...cpu,
      recent:
        before.count === cpu.count && total > 0 && idle >= 0
          ? {
              idle: (before.recent?.idle ?? 0) * decay + idle,
              total: (before.recent?.total ?? 0) * decay + total,
            }
          : null,
    } satisfies HostCpu;
  });

  // Decayed like sampleHostCpu; the share idle on the host and under every cpu.max that holds the
  // server.
  const sampleServerCpu = Effect.fnUntraced(function* (cgroup: string | null) {
    const read = readServerCpu(cgroup, { ancestors: true });
    const last = yield* Ref.get(lastServerCpu);
    let before: CpuReading | null = last;
    let cpu = yield* read;
    let idle = cpuIdleBetween(before, cpu);
    if (idle === null) {
      // No recent reading to compare with, as on the first sample: take a second one now.
      before = cpu;
      yield* Effect.sleep("200 millis");
      cpu = yield* read;
      idle = cpuIdleBetween(before, cpu);
    }
    const carried = before === last ? last?.recent : null;
    const elapsed = before === null ? 0 : cpu.at - before.at;
    const decay = Math.exp(-elapsed / LOAD_AVERAGE_MS);
    return {
      ...cpu,
      recent:
        idle === null
          ? null
          : {
              idle: (carried?.idle ?? 0) * decay + idle * elapsed,
              total: (carried?.total ?? 0) * decay + elapsed,
            },
    } satisfies ServerCpu;
  });

  // Untraced: it runs every few seconds while a client listens.
  const samplePressure = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    const sampledBefore = yield* Ref.getAndSet(lastSampledAt, now);
    const unwatched = sampledBefore === null || now - sampledBefore > EPISODE_GAP_MS;
    // After a gap nobody watched, the last watch's levels and CPU reading are stale; grade afresh.
    if (unwatched) {
      yield* Ref.set(levels, CALM);
      yield* Ref.set(lastHostCpu, null);
      yield* Ref.set(lastServerCpu, null);
      yield* Ref.set(severeSince, {});
      yield* Ref.set(unreadSamples, { memory: 0, cpu: 0, io: 0, disk: 0 });
    }
    const linux = platform === "linux";
    const root = linux ? yield* cgroupRoot : CGROUP_ROOT;
    const agents = linux ? yield* agentScope.controlGroups : undefined;
    // Without the agents slice, agents run in the server's cgroup (the container, in one), and
    // host PSI also counts other cgroups stalled at their own limits, so that cgroup's PSI counts.
    const serverCgroupPath = linux && agents === undefined ? yield* ownCgroup : null;
    const serverMemoryPsi =
      serverCgroupPath === null ? "" : yield* readFile(`${serverCgroupPath}/memory.pressure`);
    const memoryPsi = linux ? serverMemoryPsi || (yield* readFile("/proc/pressure/memory")) : "";
    const cpuPsi = linux ? yield* readFile("/proc/pressure/cpu") : "";
    // Host I/O PSI counts threads idling on io_uring (e.g. Ghostty) as stalled with the disk idle.
    const ioCgroup = agents === undefined ? serverCgroupPath : `${root}${agents.slice}`;
    const ioPsi = linux
      ? (ioCgroup === null ? "" : yield* readFile(`${ioCgroup}/io.pressure`)) ||
        (yield* readFile(`${root}/io.pressure`)) ||
        (yield* readFile("/proc/pressure/io"))
      : "";
    const agentsPsi =
      agents === undefined ? "" : yield* readFile(`${root}${agents.slice}/memory.pressure`);
    const memoryAvailable = agents === undefined ? null : yield* linuxAvailableMemory;
    const memoryTotal = NodeOS.totalmem();
    // The running sidecar reads it: under pressure a newly spawned `sysctl` may never start.
    const darwinMemoryLevel =
      platform === "darwin"
        ? yield* nativeTelemetry.memoryPressureLevel.pipe(Effect.orElseSucceed(() => null))
        : null;
    const memorySome = psiAverage(memoryPsi, "some", "avg10");
    const memoryFull = psiAverage(memoryPsi, "full", "avg10");
    const agentsMemoryFull = psiAverage(agentsPsi, "full", "avg10");
    const memory =
      memorySome === null &&
      memoryFull === null &&
      agentsMemoryFull === null &&
      darwinMemoryLevel === null
        ? yield* fallbackMemory
        : null;
    const cpuSome = psiAverage(cpuPsi, "some", "avg60");
    // Windows reports a zero load average, which would read as calm.
    const hostLoad = cpuSome === null && platform !== "win32" ? hostCpuLoad(probes) : null;
    const loadPerCpu = hostLoad === null ? null : hostLoad.load / hostLoad.cpuCount;
    const previous = yield* Ref.get(levels);
    // Host PSI also counts tasks a cgroup outside Onicode holds back at its own cpu.max, so a level it
    // would raise is checked against the CPUs and the quotas the server itself has.
    const cgroup =
      cpuSome !== null && cpuPsiLevel(previous.cpu, cpuSome) !== "none"
        ? yield* ownCgroup
        : undefined;
    // Load can far exceed busy CPUs (Linux counts disk waits; a swapping Mac read 9.6 on 8 cores
    // at 85% idle), so it means work waits for a CPU only while the CPUs are nearly all busy.
    const hostCpu = loadPerCpu === null ? null : yield* sampleHostCpu;
    yield* Ref.set(lastHostCpu, hostCpu);
    const serverCpu = cgroup === undefined ? null : yield* sampleServerCpu(cgroup);
    yield* Ref.set(lastServerCpu, serverCpu);
    const recentCpu = hostCpu?.recent ?? serverCpu?.recent;
    const cpuIdle = recentCpu && recentCpu.total > 0 ? recentCpu.idle / recentCpu.total : null;
    const disk = yield* diskSpace;
    const sample: PressureSample = {
      memorySome,
      memoryFull,
      agentsMemoryFull,
      memoryAvailableShare:
        memoryAvailable === null || memoryTotal === 0 ? null : memoryAvailable / memoryTotal,
      darwinMemoryLevel,
      cpuSome,
      ioFull: psiAverage(ioPsi, "full", "avg60"),
      loadPerCpu,
      availableMemoryBytes: memory?.available ?? null,
      totalMemoryBytes: memory?.total ?? null,
      cpuIdle,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
    };
    const unread = yield* Ref.updateAndGet(unreadSamples, (counts) => ({
      memory:
        memorySome === null &&
        memoryFull === null &&
        agentsMemoryFull === null &&
        darwinMemoryLevel === null &&
        memory === null
          ? counts.memory + 1
          : 0,
      cpu: cpuSome === null && (loadPerCpu === null || cpuIdle === null) ? counts.cpu + 1 : 0,
      io: sample.ioFull === null ? counts.io + 1 : 0,
      disk: disk === null ? counts.disk + 1 : 0,
    }));
    const graded = nextPressureLevels(previous, sample);
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory: unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
      cpu: unread.cpu >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.cpu,
      io: unread.io >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.io,
      disk: unread.disk >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.disk,
    } satisfies PressureLevels;
    yield* Ref.set(levels, next);
    const since = yield* Ref.updateAndGet(severeSince, (previous) =>
      Object.fromEntries(
        HOST_PRESSURE_KINDS.flatMap((kind) =>
          next[kind] === "severe" ? [[kind, previous[kind] ?? now] as const] : [],
        ),
      ),
    );

    // CPU use is a difference of two readings, so it is read every sample while the scopes exist.
    const cpuUsage = new Map(
      agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`${root}${scope.path}/cpu.stat`).pipe(
              Effect.map(
                (stat) => [scope.path, cgroupNumber(stat, /^usage_usec (\d+)$/m)] as const,
              ),
            ),
          ),
    );
    const previousCpu = yield* Ref.getAndSet(lastAgentCpu, {
      at: now,
      usage: new Map(
        [...cpuUsage].flatMap(([path, usage]) => (usage === null ? [] : [[path, usage] as const])),
      ),
    });
    const elapsedMicros =
      previousCpu === null || now - previousCpu.at > CPU_SAMPLE_MAX_AGE_MS
        ? null
        : (now - previousCpu.at) * 1000;
    const macMemory = platform === "darwin" && next.memory !== "none";
    const footprints =
      macMemory && nativeTelemetry.processFootprints
        ? yield* nativeTelemetry.processFootprints.pipe(Effect.orElseSucceed(() => []))
        : [];
    const appBytes = footprints.reduce((total, row) => total + (row.footprintBytes ?? 0), 0);
    const overLimit = appBytes > MAC_MEMORY_WARNING_BYTES;
    const roots = agentScope.processes?.roots;
    const macAgents = overLimit && roots?.size ? macAgentUsage(roots, footprints) : [];
    // One normal poll can be a blip. Two clear the dismissal even inside the episode gap.
    if (platform === "darwin" && previous.memory === "none" && next.memory === "none") {
      yield* Ref.set(macWarning, null);
    }
    const critical = next.memory === "severe";
    const warning = overLimit
      ? yield* Ref.updateAndGet(macWarning, (last) => ({
          since:
            !last || now - last.lastSeen > EPISODE_GAP_MS || (critical && !last.critical)
              ? now
              : last.since,
          lastSeen: now,
          critical,
        }))
      : null;
    const agentUsage =
      agents === undefined || (next.memory === "none" && next.cpu === "none")
        ? macAgents
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`${root}${scope.path}/memory.current`).pipe(
              Effect.map((text): HostPressureAgent => {
                const usage = cpuUsage.get(scope.path);
                const before = previousCpu?.usage.get(scope.path);
                return {
                  threadId: scope.threadId === undefined ? null : ThreadId.make(scope.threadId),
                  agent: scope.agent,
                  memoryBytes: Number(text.trim()) || 0,
                  cpuCores:
                    elapsedMicros === null ||
                    elapsedMicros <= 0 ||
                    usage === null ||
                    usage === undefined ||
                    before === undefined
                      ? null
                      : Math.max(0, usage - before) / elapsedMicros,
                };
              }),
            ),
          );
    const pressure = {
      ...next,
      ...(macMemory
        ? {
            macOSMemory: warning
              ? {
                  since: warning.since,
                  agentBytes:
                    macAgents.length === 0
                      ? null
                      : roundCoarsely(macAgents.reduce((sum, agent) => sum + agent.memoryBytes, 0)),
                }
              : null,
          }
        : {}),
      diskFreeBytes: next.disk === "none" || disk === null ? null : roundCoarsely(disk.free),
      severeSince: since,
    };
    return {
      ...pressure,
      heaviestAgents: heaviestAgents(agentUsage, hostPressureRanking(pressure)),
    } satisfies HostPressure;
  });

  const sample = Effect.fn("HostResources.sample")(function* () {
    const cgroup = yield* ownCgroup;
    const previousCpu = yield* readServerCpu(cgroup);
    yield* Effect.sleep("200 millis");
    const cpu = yield* readServerCpu(cgroup);
    const elapsedMicros = (cpu.at - previousCpu.at) * 1000;
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    let cpuCount = cpu.count;
    const hostUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    let cpuUtilization = hostUtilization;
    if (cpu.quota !== null) {
      const capacity = Math.min(cpu.quota, cpu.count);
      cpuCount = Math.max(1, Math.floor(capacity));
      const cgroupIdle =
        previousCpu.usage !== null && cpu.usage !== null && elapsedMicros > 0
          ? capacity - (cpu.usage - previousCpu.usage) / elapsedMicros
          : null;
      // Agents can run in sibling cgroups (agentScope.ts), so a busy host still counts.
      const hostIdle = hostUtilization === null ? null : cpu.count * (1 - hostUtilization);
      const idle =
        cgroupIdle === null || hostIdle === null
          ? (cgroupIdle ?? hostIdle)
          : Math.min(cgroupIdle, hostIdle);
      cpuUtilization = idle === null ? null : Math.min(1, Math.max(0, 1 - idle / capacity));
    }

    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let hostAvailableMemory = probes.freemem();
    if (platform === "linux") {
      hostAvailableMemory = (yield* linuxAvailableMemory) ?? hostAvailableMemory;
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      hostAvailableMemory = darwinAvailableMemory(output) ?? hostAvailableMemory;
    }
    const memory = yield* withinCgroupMemory(cgroup, probes.totalmem(), hostAvailableMemory);
    // libuv reports zeros on Windows, which keeps no load average.
    const [oneMinute = 0, fiveMinutes = 0] = probes.loadavg();
    const { disk, disks } = yield* sampleDisks;
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: Math.min(memory.total, Math.max(0, memory.available)),
      totalMemoryBytes: memory.total,
      ...(platform === "win32" ? {} : { loadAverage: { oneMinute, fiveMinutes } }),
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
      ...(disks.length > 0 ? { disks } : {}),
    };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  const backgroundPolicy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
  const nextPressureDelay =
    backgroundPolicy._tag === "None"
      ? Effect.succeed(PRESSURE_INTERVAL_ACTIVE)
      : Effect.map(backgroundPolicy.value.shouldRunOpportunisticWork, (active) =>
          active ? PRESSURE_INTERVAL_ACTIVE : PRESSURE_INTERVAL_IDLE,
        );
  const pressure = yield* Stream.concat(
    Stream.fromEffect(samplePressure()),
    Stream.fromEffect(
      nextPressureDelay.pipe(
        Effect.flatMap((delay) => Effect.sleep(delay)),
        Effect.andThen(samplePressure()),
      ),
    ).pipe(Stream.forever),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const readPressure = Stream.runHead(pressure).pipe(
    Effect.map((latest) => (latest._tag === "Some" ? latest.value : CALM_HOST_PRESSURE)),
  );
  return HostResources.of({ read: Cache.get(cache, "host"), pressure, readPressure });
});

export const layer = Layer.effect(HostResources, make());
