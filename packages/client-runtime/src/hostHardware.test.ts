import {
  CALM_HOST_PRESSURE,
  type HostHardwareSnapshot,
  type HostPressure,
  type ServerConfig,
} from "@onicode/contracts";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  describeHostHardware,
  hostPressureFromHardware,
  reportedHostPressure,
} from "./hostHardware.ts";

const GiB = 1024 ** 3;

const mac: HostHardwareSnapshot = {
  hostname: "studio.local",
  model: "Mac mini (2024)",
  os: "macOS 15.2",
  cpu: {
    model: "Apple M4 Pro",
    logicalCores: 14,
    physicalCores: 14,
    coreGroups: [
      { name: "Performance", cores: 10 },
      { name: "Efficiency", cores: 4 },
    ],
  },
  memoryBytes: 48 * GiB,
  uptimeSeconds: 4 * 86_400 + 120,
  volumes: [
    { mountPoint: "/", totalBytes: 926 * GiB, availableBytes: 175 * GiB, uses: ["home", "data"] },
  ],
  usage: {
    sampledAt: 0,
    cpuUtilization: 0.234,
    cpuCount: 14,
    availableMemoryBytes: 16.8 * GiB,
    totalMemoryBytes: 48 * GiB,
    loadAverage: { oneMinute: 4.24, fiveMinutes: 6.3 },
  },
};

describe("describeHostHardware", () => {
  it("names the machine and gauges its processor, memory, and storage", () => {
    expect(describeHostHardware(mac, mFallback, "en", null)).toEqual({
      name: "Mac mini (2024)",
      facts: ["macOS 15.2", "studio.local", "Up 4 days"],
      gauges: [
        {
          kind: "cpu",
          key: "cpu",
          title: "Apple M4 Pro",
          detail: "14 cores (10 performance and 4 efficiency) · Load 4.2",
          value: "23% in use",
          fraction: 0.234,
          level: "none",
        },
        {
          kind: "memory",
          key: "memory",
          title: "48 GB memory",
          detail: "31.2 GB used",
          value: "16.8 GB available",
          fraction: expect.closeTo(0.65, 9),
          level: "none",
        },
        {
          kind: "storage",
          key: "storage:/",
          title: "926 GB storage",
          detail: "751 GB used",
          value: "175 GB available",
          fraction: expect.closeTo(1 - 175 / 926, 9),
          level: "none",
        },
      ],
    });
  });

  it("describes a capped container on an unnamed machine with several volumes", () => {
    const view = describeHostHardware(
      {
        ...mac,
        hostname: "ci-runner",
        model: null,
        os: "Ubuntu 24.04.1 LTS",
        cpu: { model: null, logicalCores: 16, physicalCores: 8, coreGroups: [] },
        memoryBytes: 64 * GiB,
        uptimeSeconds: 2 * 3_600,
        volumes: [
          { mountPoint: "/", totalBytes: 100 * GiB, availableBytes: 8 * GiB, uses: ["home"] },
          {
            mountPoint: "/work",
            totalBytes: 500 * GiB,
            availableBytes: 4 * GiB,
            uses: ["data", "worktrees", "projects"],
          },
        ],
        usage: {
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 4,
          availableMemoryBytes: 0.5 * GiB,
          totalMemoryBytes: 8 * GiB,
        },
      },
      mFallback,
      "en",
      null,
    );

    // The hostname stands in for the missing model, so it is not repeated as a fact.
    expect(view.name).toBe("ci-runner");
    expect(view.facts).toEqual(["Ubuntu 24.04.1 LTS", "Up 2 hours"]);
    expect(
      view.gauges.map(({ title, detail, value, level }) => ({ title, detail, value, level })),
    ).toEqual([
      {
        title: "Processor",
        detail: "8 cores, 16 threads, 4 usable",
        value: null,
        level: "none",
      },
      {
        title: "64 GB memory",
        detail: "7.5 GB used of 8 GB usable",
        value: "512 MB available",
        level: "elevated",
      },
      {
        title: "100 GB storage",
        detail: "92 GB used · / · Home",
        value: "8 GB available",
        level: "elevated",
      },
      {
        title: "500 GB storage",
        detail: "496 GB used · /work · Onicode data, worktrees, and projects",
        value: "4 GB available",
        level: "severe",
      },
    ]);
  });

  const withFree = (memoryGiB: number, storageGiB: number): HostHardwareSnapshot => ({
    ...mac,
    volumes: [{ ...mac.volumes[0]!, availableBytes: storageGiB * GiB }],
    usage: { ...mac.usage, availableMemoryBytes: memoryGiB * GiB },
  });
  const withLoad = (
    hardware: HostHardwareSnapshot,
    oneMinute: number,
    fiveMinutes: number,
  ): HostHardwareSnapshot => ({
    ...hardware,
    usage: { ...hardware.usage, loadAverage: { oneMinute, fiveMinutes } },
  });

  // Levels of the processor, memory, and storage gauges, in that order.
  it.each([
    // 94% of a 926 GB disk is used, yet 60 GB is plenty; a saturated processor is not strained.
    [{ ...withFree(16, 60), usage: { ...mac.usage, cpuUtilization: 1 } }, ["none", "none", "none"]],
    // The server's limits: under 20 GB free is low on a large disk, under 5 GB is nearly full.
    [withFree(16, 24), ["none", "none", "none"]],
    [withFree(16, 18), ["none", "none", "elevated"]],
    [withFree(3.5, 60), ["none", "elevated", "none"]],
    [withFree(1.5, 4), ["none", "severe", "severe"]],
    // A minute-long burst over 14 CPUs is not strained; the 5-minute average has to agree.
    [withLoad(withFree(16, 60), 60, 18), ["none", "none", "none"]],
    [withLoad(withFree(16, 60), 46.28, 37.06), ["elevated", "none", "none"]],
    [withLoad(withFree(16, 60), 45, 50), ["severe", "none", "none"]],
  ])("levels each gauge by how close it is to running out (%#)", (hardware, levels) => {
    expect(
      describeHostHardware(hardware, mFallback, "en", null).gauges.map((gauge) => gauge.level),
    ).toEqual(levels);
  });

  it("levels gauges by the server's pressure report where it sends one", () => {
    const levels = (hardware: HostHardwareSnapshot, pressure: HostPressure) =>
      describeHostHardware(hardware, mFallback, "en", pressure).gauges.map((gauge) => gauge.level);
    // Memory pressure is measured as stalls, not free bytes; storage stalls count as overload.
    expect(
      levels(withFree(16, 60), {
        ...CALM_HOST_PRESSURE,
        memory: "severe",
        io: "elevated",
        disk: "elevated",
      }),
    ).toEqual(["elevated", "severe", "elevated"]);
    expect(levels(withLoad(withFree(1.5, 4), 45, 50), CALM_HOST_PRESSURE)).toEqual([
      "none",
      "none",
      "none",
    ]);

    // The server grades the fullest volume; another is never shown worse than the report.
    const volumes = (homeGiB: number, workGiB: number): HostHardwareSnapshot => ({
      ...mac,
      volumes: [
        { mountPoint: "/", totalBytes: 100 * GiB, availableBytes: homeGiB * GiB, uses: ["home"] },
        {
          mountPoint: "/work",
          totalBytes: 500 * GiB,
          availableBytes: workGiB * GiB,
          uses: ["data"],
        },
      ],
    });
    expect(levels(volumes(8, 4), CALM_HOST_PRESSURE).slice(2)).toEqual(["none", "none"]);
    expect(levels(volumes(8, 30), { ...CALM_HOST_PRESSURE, disk: "severe" }).slice(2)).toEqual([
      "severe",
      "none",
    ]);
  });
});

describe("hostPressureFromHardware", () => {
  it("grades a reading from a server that reports no pressure", () => {
    expect(hostPressureFromHardware(mac)).toEqual(CALM_HOST_PRESSURE);
    expect(
      hostPressureFromHardware({
        ...mac,
        volumes: [
          { mountPoint: "/", totalBytes: 100 * GiB, availableBytes: 8 * GiB, uses: ["home"] },
          { mountPoint: "/work", totalBytes: 500 * GiB, availableBytes: 4 * GiB, uses: ["data"] },
        ],
        usage: {
          ...mac.usage,
          availableMemoryBytes: 3.5 * GiB,
          loadAverage: { oneMinute: 45, fiveMinutes: 50 },
        },
      }),
    ).toEqual({
      memory: "elevated",
      cpu: "severe",
      io: "none",
      disk: "severe",
      diskFreeBytes: 4 * GiB,
      heaviestAgents: [],
    });
  });
});

describe("reportedHostPressure", () => {
  it("reads a report as calm until one arrives, and as absent from older servers", () => {
    const config = (hostPressure: boolean) =>
      ({ environment: { capabilities: { hostPressure } } }) as ServerConfig;
    expect(reportedHostPressure(config(true))).toBe(CALM_HOST_PRESSURE);
    expect(reportedHostPressure(config(false))).toBeNull();
    expect(reportedHostPressure(null)).toBeNull();
  });
});
