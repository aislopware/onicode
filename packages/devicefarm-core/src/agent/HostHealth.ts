import * as HostProcess from "@onicode/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  type HostDisk,
  type HostHealth,
  MemoryPressure,
} from "@onicode/devicefarm-contracts/domain";

import * as CommandRunner from "./CommandRunner.ts";
import { textLines } from "./drivers/parsers.ts";

export const DEFAULT_WARN_MIN_AVAIL_PCT = 20;
export const DEFAULT_CRITICAL_MIN_AVAIL_PCT = 10;
export const DEFAULT_PRESSURE_CLEAR_SECS = 60;

export type MemoryPressureLevel = "normal" | "warn" | "critical";
export type PressureStep = "none" | "warming_paused" | "new_devices_paused";

export interface MemorySample {
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly level: MemoryPressureLevel | undefined;
}

export const pressureStepToWire = (step: PressureStep): number => {
  switch (step) {
    case "none":
      return MemoryPressure.normal;
    case "warming_paused":
      return MemoryPressure.warmingPaused;
    case "new_devices_paused":
      return MemoryPressure.newDevicesPaused;
  }
};

export const pressureStepLabel = (step: PressureStep): string => {
  switch (step) {
    case "none":
      return "None";
    case "warming_paused":
      return "WarmingPaused";
    case "new_devices_paused":
      return "NewDevicesPaused";
  }
};

export const availablePercent = (sample: MemorySample): number => {
  if (sample.totalBytes <= 0) return 0;
  const avail = BigInt(Math.max(0, Math.trunc(sample.availableBytes)));
  const total = BigInt(Math.trunc(sample.totalBytes));
  return Math.min(100, Number((avail * 100n) / total));
};

interface HoldState {
  active: boolean;
  clearSince: number | undefined;
}

const updateHold = (
  hold: HoldState,
  triggered: boolean,
  nowSecs: number,
  clearAfterSecs: number,
): void => {
  if (triggered) {
    hold.active = true;
    hold.clearSince = undefined;
    return;
  }
  if (!hold.active) return;
  if (hold.clearSince === undefined) {
    if (clearAfterSecs === 0) {
      hold.active = false;
    } else {
      hold.clearSince = nowSecs;
    }
  } else if (nowSecs - hold.clearSince >= clearAfterSecs) {
    hold.active = false;
    hold.clearSince = undefined;
  }
};

/**
 * Hysteresis tracker for host memory pressure: steps up immediately on Warn (<20% free) or
 * Critical (<10% free), and clears only after `clearAfterSecs` (60s) of continuous healthy samples.
 */
export class MemoryPressureTracker {
  readonly #warnMinAvailPct: number;
  readonly #criticalMinAvailPct: number;
  readonly #clearAfterSecs: number;
  readonly #warming: HoldState = { active: false, clearSince: undefined };
  readonly #newDevices: HoldState = { active: false, clearSince: undefined };

  constructor(
    warnMinAvailPct: number = DEFAULT_WARN_MIN_AVAIL_PCT,
    criticalMinAvailPct: number = DEFAULT_CRITICAL_MIN_AVAIL_PCT,
    clearAfterSecs: number = DEFAULT_PRESSURE_CLEAR_SECS,
  ) {
    this.#warnMinAvailPct = warnMinAvailPct;
    this.#criticalMinAvailPct = criticalMinAvailPct;
    this.#clearAfterSecs = Math.max(0, clearAfterSecs);
  }

  observe(sample: MemorySample, nowSecs: number): PressureStep {
    const pct = availablePercent(sample);
    const hitsCritical =
      sample.level === "critical" ||
      (this.#criticalMinAvailPct > 0 && pct < this.#criticalMinAvailPct);
    const hitsWarn =
      hitsCritical ||
      sample.level === "warn" ||
      (this.#warnMinAvailPct > 0 && pct < this.#warnMinAvailPct);

    updateHold(this.#newDevices, hitsCritical, nowSecs, this.#clearAfterSecs);
    updateHold(this.#warming, hitsWarn, nowSecs, this.#clearAfterSecs);
    return this.step();
  }

  step(): PressureStep {
    if (this.#newDevices.active) return "new_devices_paused";
    if (this.#warming.active) return "warming_paused";
    return "none";
  }
}

const parseNonNegativeInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
};

/** Parses macOS `memory_pressure -Q` stdout into OS pressure level and free percentage. */
export const parseMacosMemoryPressure = (
  stdout: string,
): {
  readonly level: MemoryPressureLevel | undefined;
  readonly freePct: number | undefined;
} => {
  const lower = stdout.toLowerCase();
  const level: MemoryPressureLevel | undefined = lower.includes("critical")
    ? "critical"
    : lower.includes("warn")
      ? "warn"
      : lower.includes("normal")
        ? "normal"
        : undefined;

  let freePct: number | undefined;
  for (const line of textLines(stdout)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (!line.toLowerCase().includes("free percentage")) continue;
    const raw = line
      .slice(colon + 1)
      .trim()
      .replace(/%+$/, "")
      .trim();
    const parsed = parseNonNegativeInt(raw);
    if (parsed !== undefined) freePct = Math.min(100, parsed);
  }
  return { level, freePct };
};

/** Parses Linux `/proc/meminfo` into `[totalBytes, availableBytes]`. */
export const parseProcMeminfo = (
  contents: string,
): readonly [totalBytes: number, availableBytes: number] | undefined => {
  let totalKib: number | undefined;
  let availKib: number | undefined;
  let freeKib = 0;
  let buffersKib = 0;
  let cachedKib = 0;

  for (const line of textLines(contents)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const firstToken = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/)[0];
    const value = parseNonNegativeInt(firstToken);
    if (value === undefined) continue;
    switch (key) {
      case "MemTotal":
        totalKib = value;
        break;
      case "MemAvailable":
        availKib = value;
        break;
      case "MemFree":
        freeKib = value;
        break;
      case "Buffers":
        buffersKib = value;
        break;
      case "Cached":
        cachedKib = value;
        break;
      default:
        break;
    }
  }
  if (totalKib === undefined) return undefined;
  const avail = availKib ?? freeKib + buffersKib + cachedKib;
  return [totalKib * 1024, avail * 1024];
};

/** Parses POSIX `df -kP <path>` stdout into `[totalBytes, availableBytes]`. */
export const parseDfUsageBytes = (
  stdout: string,
): readonly [totalBytes: number, availableBytes: number] | undefined => {
  const lines = textLines(stdout);
  const dataLine = lines.slice(1).find((line) => line.trim() !== "");
  if (dataLine === undefined) return undefined;
  const cols = dataLine.trim().split(/\s+/);
  const totalKib = parseNonNegativeInt(cols[1]);
  const availKib = parseNonNegativeInt(cols[3]);
  if (totalKib === undefined || availKib === undefined) return undefined;
  return [totalKib * 1024, availKib * 1024];
};

export const parseDfAvailableBytes = (stdout: string): number | undefined =>
  parseDfUsageBytes(stdout)?.[1];

/** Samples host memory via `sysctl` + `memory_pressure -Q` on macOS, or `/proc/meminfo` on Linux. */
export const sampleHostMemory = Effect.fn("HostHealth.sampleHostMemory")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "darwin") {
    const runner = yield* CommandRunner.CommandRunner;
    const memOut = yield* Effect.option(
      runner.run({
        program: "/usr/sbin/sysctl",
        args: ["-n", "hw.memsize"],
        timeout: Duration.seconds(5),
      }),
    );
    if (memOut._tag === "None" || !CommandRunner.succeeded(memOut.value)) return undefined;
    const totalBytes = parseNonNegativeInt(CommandRunner.stdoutText(memOut.value).trim());
    if (totalBytes === undefined) return undefined;

    const mpOut = yield* Effect.option(
      runner.run({
        program: "/usr/bin/memory_pressure",
        args: ["-Q"],
        timeout: Duration.seconds(5),
      }),
    );
    const { level, freePct } =
      mpOut._tag === "Some" && CommandRunner.succeeded(mpOut.value)
        ? parseMacosMemoryPressure(CommandRunner.stdoutText(mpOut.value))
        : { level: undefined, freePct: undefined };
    const availableBytes =
      freePct === undefined
        ? Math.floor(totalBytes / 2)
        : Number((BigInt(totalBytes) * BigInt(freePct)) / 100n);
    return { totalBytes, availableBytes, level } satisfies MemorySample;
  }

  const fs = yield* FileSystem.FileSystem;
  const meminfo = yield* Effect.option(fs.readFileString("/proc/meminfo"));
  if (meminfo._tag === "None") return undefined;
  const parsed = parseProcMeminfo(meminfo.value);
  if (parsed === undefined) return undefined;
  return {
    totalBytes: parsed[0],
    availableBytes: parsed[1],
    level: undefined,
  } satisfies MemorySample;
});

/** Queries `[totalBytes, availableBytes]` for `targetPath` via `df -kP` (avoids GNU line wrapping). */
export const diskUsageBytes = Effect.fn("HostHealth.diskUsageBytes")(function* (
  targetPath: string,
) {
  const runner = yield* CommandRunner.CommandRunner;
  const out = yield* Effect.option(
    runner.run({
      program: "df",
      args: ["-kP", targetPath],
      timeout: Duration.seconds(5),
    }),
  );
  if (out._tag === "None" || !CommandRunner.succeeded(out.value)) return undefined;
  return parseDfUsageBytes(CommandRunner.stdoutText(out.value));
});

export const sampleDisks = Effect.fn("HostHealth.sampleDisks")(function* (
  paths: ReadonlyArray<string>,
) {
  const targets = paths.length === 0 ? ["/"] : paths;
  const disks: Array<HostDisk> = [];
  for (const target of targets) {
    const usage = yield* diskUsageBytes(target);
    if (usage !== undefined) {
      disks.push({ path: target, total_bytes: usage[0], available_bytes: usage[1] });
    }
  }
  return disks;
});

export const collectHostHealth = Effect.fn("HostHealth.collectHostHealth")(function* (
  mem: MemorySample | undefined,
  step: PressureStep,
  diskPaths: ReadonlyArray<string>,
) {
  const disks = yield* sampleDisks(diskPaths);
  return {
    ...(mem === undefined
      ? {}
      : {
          memory_total_bytes: mem.totalBytes,
          memory_available_bytes: mem.availableBytes,
        }),
    memory_pressure: pressureStepToWire(step),
    disks,
  } satisfies HostHealth;
});
