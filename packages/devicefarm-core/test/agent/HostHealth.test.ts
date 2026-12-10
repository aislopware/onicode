import * as HostProcess from "@onicode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as CommandRunner from "../../src/agent/CommandRunner.ts";
import {
  availablePercent,
  diskUsageBytes,
  MemoryPressureTracker,
  parseDfAvailableBytes,
  parseDfUsageBytes,
  parseMacosMemoryPressure,
  parseProcMeminfo,
  sampleHostMemory,
} from "../../src/agent/HostHealth.ts";
import { LeaseHealthTracker } from "../../src/agent/LeaseHealthTracker.ts";

describe("HostHealth", () => {
  it("enforces 20%/10%/60s memory pressure hysteresis", () => {
    const tracker = new MemoryPressureTracker();
    const healthy = { totalBytes: 100, availableBytes: 50, level: "normal" as const };
    const warn = { totalBytes: 100, availableBytes: 15, level: "normal" as const };
    const critical = { totalBytes: 100, availableBytes: 5, level: "critical" as const };

    expect(tracker.observe(healthy, 0)).toBe("none");
    expect(tracker.observe(warn, 5)).toBe("warming_paused");
    expect(tracker.observe(critical, 10)).toBe("new_devices_paused");
    expect(tracker.observe(healthy, 20)).toBe("new_devices_paused");
    expect(tracker.observe(healthy, 79)).toBe("new_devices_paused");
    expect(tracker.observe(healthy, 80)).toBe("none");

    // Returning pressure resets the 60s clear timer.
    expect(tracker.observe(warn, 100)).toBe("warming_paused");
    expect(tracker.observe(healthy, 110)).toBe("warming_paused");
    expect(tracker.observe(warn, 140)).toBe("warming_paused");
    expect(tracker.observe(healthy, 150)).toBe("warming_paused");
    expect(tracker.observe(healthy, 209)).toBe("warming_paused");
    expect(tracker.observe(healthy, 210)).toBe("none");
  });

  it("parses macOS memory_pressure, Linux /proc/meminfo, and POSIX df -kP output", () => {
    expect(
      parseMacosMemoryPressure(
        "The system has memory pressure.\nSystem-wide memory free percentage: 18%\nWarn",
      ),
    ).toStrictEqual({ level: "warn", freePct: 18 });
    expect(
      parseMacosMemoryPressure("System-wide memory free percentage: 4%\nCritical"),
    ).toStrictEqual({ level: "critical", freePct: 4 });

    expect(parseProcMeminfo("MemTotal: 16384 kB\nMemAvailable: 8192 kB\n")).toStrictEqual([
      16384 * 1024,
      8192 * 1024,
    ]);
    expect(
      parseProcMeminfo("MemTotal: 16384 kB\nMemFree: 1000 kB\nBuffers: 500 kB\nCached: 1500 kB\n"),
    ).toStrictEqual([16384 * 1024, 3000 * 1024]);

    const dfOut =
      "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk1 1000 200 800 20% /\n";
    expect(parseDfUsageBytes(dfOut)).toStrictEqual([1000 * 1024, 800 * 1024]);
    expect(parseDfAvailableBytes(dfOut)).toBe(800 * 1024);
  });

  it.effect("samples macOS memory with sysctl + memory_pressure -Q and disk with df -kP", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      fake.pushOk("16000000000\n");
      fake.pushOk("System-wide memory free percentage: 40%\nNormal\n");
      fake.pushOk(
        "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk1 1000 100 900 10% /\n",
      );

      const memory = yield* sampleHostMemory().pipe(
        Effect.provideService(CommandRunner.CommandRunner, fake.service),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
      );
      expect(memory).toBeDefined();
      expect(availablePercent(memory!)).toBe(40);
      expect(memory?.level).toBe("normal");

      const usage = yield* diskUsageBytes("/").pipe(
        Effect.provideService(CommandRunner.CommandRunner, fake.service),
      );
      expect(usage).toStrictEqual([1000 * 1024, 900 * 1024]);

      const dfCmd = fake.recorded().find((cmd) => cmd.program === "df");
      expect(dfCmd?.args).toStrictEqual(["-kP", "/"]);
    }),
  );

  it.effect("samples Linux memory from /proc/meminfo", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      const fakeFs = FileSystem.makeNoop({
        readFileString: () => Effect.succeed("MemTotal: 32768 kB\nMemAvailable: 16384 kB\n"),
      });
      const memory = yield* sampleHostMemory().pipe(
        Effect.provide(fake.layer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(FileSystem.FileSystem, fakeFs),
      );
      expect(memory).toStrictEqual({
        totalBytes: 32768 * 1024,
        availableBytes: 16384 * 1024,
        level: undefined,
      });
      expect(fake.recorded()).toStrictEqual([]);
    }),
  );
});

describe("LeaseHealthTracker", () => {
  it("reboots on Stopped x2 up to 3 times then reports DeviceLost, and resets on Ready", () => {
    const tracker = new LeaseHealthTracker();

    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "None" });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "Reboot", attempt: 1 });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "None" });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "Reboot", attempt: 2 });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "None" });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "Reboot", attempt: 3 });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "None" });
    expect(tracker.observe("l-1", "stopped")).toStrictEqual({ _tag: "DeviceLost" });
    expect(tracker.attempts("l-1")).toBe(3);

    expect(tracker.observe("l-1", "ready")).toStrictEqual({ _tag: "None" });
    expect(tracker.attempts("l-1")).toBe(0);
  });

  it("escalates Unavailable x2 directly to DeviceLost and clears state on remove", () => {
    const tracker = new LeaseHealthTracker();
    expect(tracker.observe("l-2", "unavailable")).toStrictEqual({ _tag: "None" });
    expect(tracker.observe("l-2", "unavailable")).toStrictEqual({ _tag: "DeviceLost" });

    tracker.remove("l-2");
    expect(tracker.observe("l-2", "unavailable")).toStrictEqual({ _tag: "None" });
  });
});
