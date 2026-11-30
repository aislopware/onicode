import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as AgentScope from "@onicode/shared/AgentScope";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Config from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

type Disk = { bavail: number; blocks: number; bsize: number };
// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({
  busy: 0,
  cpuTime: { user: 0, idle: 0 },
  load: 0,
  parallelism: 8,
  freeMemory: 2 * 1024 ** 3,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 },
  /** Volumes other than the default one (device 1), by the directory suffix that lives on them. */
  volumes: {} as Record<string, { dev: number; disk: Disk }>,
  hangStatfs: false,
  failStat: false,
  statfsCalls: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const volumeOf = (path: string) =>
    Object.entries(host.volumes).find(([suffix]) => path.endsWith(suffix))?.[1];
  return {
    ...(await importOriginal<object>()),
    stat: (path: string) =>
      host.failStat
        ? Promise.reject(new Error("EIO"))
        : Promise.resolve({ dev: volumeOf(path)?.dev ?? 1 }),
    statfs: (path: string) => {
      host.statfsCalls++;
      if (host.hangStatfs) return new Promise(() => {});
      return Promise.resolve({ ...(volumeOf(path)?.disk ?? host.disk) });
    },
  };
});
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    freemem: () => host.freeMemory,
    // Falling, so a test can tell the 1- and 5-minute averages apart.
    loadavg: () => [host.load, host.load * 0.75, host.load * 0.5],
    // A container's CPU quota; the load average still counts the whole host.
    availableParallelism: () => host.parallelism,
    cpus: () => {
      host.cpuTime.user += 100 * host.busy;
      host.cpuTime.idle += 100 * (1 - host.busy);
      const times = { ...host.cpuTime, nice: 0, sys: 0, irq: 0 };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.cpuTime = { user: 0, idle: 0 };
  host.load = 0;
  host.parallelism = 8;
  host.freeMemory = 2 * 1024 ** 3;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.volumes = {};
  host.hangStatfs = false;
  host.failStat = false;
  host.statfsCalls = 0;
};

afterEach(() => {
  host.hangStatfs = false;
});

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/onicode.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/onicode.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

interface Workspace {
  readonly worktreesDirectory?: string;
  readonly projectRoots?: ReadonlyArray<string>;
  readonly archivedRoots?: ReadonlyArray<string>;
}

const layerWorkspace = (workspace: Workspace = {}) =>
  Layer.mergeAll(
    Path.layer,
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        worktreesDirectory: workspace.worktreesDirectory ?? "",
      } as never),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () =>
        Effect.succeed([
          ...(workspace.projectRoots ?? []).map((workspaceRoot) => ({
            workspaceRoot,
            archivedAt: null,
          })),
          ...(workspace.archivedRoots ?? []).map((workspaceRoot) => ({
            workspaceRoot,
            archivedAt: "2026-11-01T00:00:00.000Z",
          })),
        ] as never),
    }),
  );

// Each path serves its values in order and repeats the last one.
const linuxHost = (
  files: Record<string, ReadonlyArray<string>>,
  workspace: Workspace = {},
  platform: NodeJS.Platform = "linux",
) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWorkspace(workspace),
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, platform),
        NativeTelemetryClient.layerTest(),
        layerConfig,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die(`HostResources spawned on ${platform}`)),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

// Without a recent CPU reading, a load-graded sample pairs one over 200 ms.
const readPressure = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.readPressure);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("counts a busy host against an idle, quota-limited server cgroup", () =>
    Effect.gen(function* () {
      // Agents in sibling cgroups keep the host 90% busy; the server's own cgroup is idle.
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      // Only 0.8 of 8 host CPUs are free, which is 60% of the 2-CPU quota in use.
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
        }),
      ),
    ),
  );

  it.effect("samples the CPUs the server is pinned to by id, not by os.cpus() index", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 1);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/status": ["Name:\tnode\nCpus_allowed_list:\t4\n"],
          // CPU 1 is offline; the server's CPU 4 is saturated, everything else is idle.
          "/proc/stat": [0, 100].map((elapsed) =>
            [0, 2, 3, 4, 5, 6, 7]
              .map((id) =>
                id === 4
                  ? `cpu${id} ${elapsed} 0 0 0 0 0 0 0`
                  : `cpu${id} 0 0 0 ${elapsed} 0 0 0 0`,
              )
              .join("\n"),
          ),
        }),
      ),
    ),
  );

  it.effect("keeps host memory when the cgroup's memory.current is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          [`${cgroup}/memory.current`]: [""],
        }),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      host.load = 12;
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
      assert.deepStrictEqual(snapshot.loadAverage, { oneMinute: 12, fiveMinutes: 9 });
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("leaves out a volume whose size is past what a number holds exactly", () =>
    Effect.gen(function* () {
      setup();
      // A FUSE mount reporting 2^65 bytes would fail the snapshot's integer schema.
      host.disk = { bavail: 2 ** 52, blocks: 2 ** 53, bsize: 4096 };
      const snapshot = yield* read;

      assert.strictEqual(snapshot.diskFreeBytes, null);
      assert.strictEqual(snapshot.diskTotalBytes, null);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("falls back to host load when the cgroup's cpu.stat is unreadable", () =>
    Effect.gen(function* () {
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
          [`${cgroup}/cpu.stat`]: [""],
        }),
      ),
    ),
  );
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  availableMemoryBytes: null,
  totalMemoryBytes: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  availableMemoryBytes: null,
  totalMemoryBytes: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it("reads PSI averages", () => {
    const text =
      "some avg10=12.50 avg60=3.10 avg300=0.80 total=1\nfull avg10=4.00 avg60=1.00 avg300=0.10 total=1\n";
    expect(HostResources.psiAverage(text, "some", "avg10")).toBe(12.5);
    expect(HostResources.psiAverage(text, "full", "avg60")).toBe(1);
    expect(HostResources.psiAverage("", "full", "avg10")).toBeNull();
  });

  it("keeps small agents listed while rounding large ones coarsely", () => {
    expect(HostResources.roundCoarsely(27_648_000)).toBe(28 * MiB);
    expect(HostResources.roundCoarsely(3_200 * MiB + 1)).toBe(3_328 * MiB);
    expect(HostResources.roundCoarsely(0)).toBe(0);
  });

  it("keeps a listed agent's small CPU use above zero cores", () => {
    const agents = [
      { threadId: null, agent: "codex", memoryBytes: 900 * MiB, cpuCores: 3.2 },
      { threadId: null, agent: "preview-browser", memoryBytes: 400 * MiB, cpuCores: 0.2 },
    ];
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.cpuCores)).toEqual([
      3, 0.5,
    ]);
  });

  it("ranks agents by exact size, so close ones cannot push out the largest", () => {
    // All four round to 3,328 MiB; the largest comes last.
    const agents = [3_201, 3_202, 3_203, 3_204].map((size) => ({
      threadId: null,
      agent: `agent-${size}`,
      memoryBytes: size * MiB,
      cpuCores: 5_000 - size,
    }));
    expect(HostResources.heaviestAgents(agents, "memory").map((agent) => agent.agent)).toEqual([
      "agent-3204",
      "agent-3203",
      "agent-3202",
    ]);
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.agent)).toEqual([
      "agent-3201",
      "agent-3202",
      "agent-3203",
    ]);
  });

  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "severe memory pressure easing but not gone",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "severe" },
    },
    {
      name: "severe memory pressure easing to stalls",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 1, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure fading below its entry threshold",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure gone",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 1, memoryAvailableShare: 0.05 },
      expected: {},
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "little available memory where neither PSI nor the macOS level is readable",
      previous: {},
      sample: { ...unread, availableMemoryBytes: 1.5 * GiB, totalMemoryBytes: 32 * GiB },
      expected: { memory: "severe" },
    },
    {
      name: "available memory under 4 GiB without PSI",
      previous: {},
      sample: { ...unread, availableMemoryBytes: 3 * GiB, totalMemoryBytes: 32 * GiB },
      expected: { memory: "elevated" },
    },
    {
      name: "calm memory PSI over a small available figure",
      previous: {},
      sample: { ...quiet, availableMemoryBytes: GiB, totalMemoryBytes: 32 * GiB },
      expected: {},
    },
    {
      name: "a busy CPU whose work rarely waits",
      previous: {},
      sample: { ...quiet, cpuSome: 10 },
      expected: {},
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "an overload easing while the CPUs stay busy",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.3, cpuIdle: 0.2 },
      expected: { cpu: "severe" },
    },
    {
      name: "an overload whose CPUs went mostly idle, as on macOS under memory pressure",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 20 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 15 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a nearly full disk just back above its threshold",
      previous: { disk: "severe" },
      sample: { ...quiet, diskFreeBytes: 6 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a small disk judged by its share free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 12 * GiB, diskTotalBytes: 100 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside Onicode stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside Onicode waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });

  it("stops blaming memory once the agents recover while a job outside Onicode keeps stalling", () => {
    const outside = { ...quiet, memorySome: 35, memoryFull: 33, memoryAvailableShare: 0.18 };
    let current = HostResources.nextPressureLevels(levels({}), {
      ...outside,
      agentsMemoryFull: 25,
    });
    expect(current.memory).toBe("severe");
    for (let sample = 0; sample < 3; sample++) {
      current = HostResources.nextPressureLevels(current, outside);
    }
    expect(current.memory).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/onicode-claude-0123abcd.scope";
  const pressured = (overrides: Record<string, ReadonlyArray<string>>) =>
    linuxHost({
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
      [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
      [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
      ...overrides,
    }).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      setup(0.98);
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("6 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({ cpu: "severe", memory: "none", disk: "none" });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 5 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 3 },
      ]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      setup(0.98);
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("5 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([5_000, 5_000, undefined, 20_600]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect("starts a new episode after a gap nobody sampled, without the last watch's level", () =>
    Effect.gen(function* () {
      setup(0.98);
      const episodes: Array<readonly [string, number | undefined]> = [];
      for (let sample = 0; sample < 3; sample++) {
        yield* TestClock.adjust(sample === 0 ? "5 seconds" : "1 minute");
        const pressure = yield* readPressure;
        episodes.push([pressure.cpu, pressure.severeSince?.cpu]);
      }
      // 30% of the last minute waiting is elevated afresh, though it would hold a watched severe.
      expect(episodes).toEqual([
        ["severe", 5_000],
        ["severe", 65_200],
        ["elevated", undefined],
      ]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=30.00 avg60=30.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect(
    "ignores CPU pressure from a cgroup outside Onicode while the CPUs sit mostly idle",
    () =>
      Effect.gen(function* () {
        setup(0.25);
        expect((yield* readPressure).cpu).toBe("none");
        yield* TestClock.adjust("5 seconds");
        expect((yield* readPressure).cpu).toBe("none");
      }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  it.effect("keeps a CPU warning through one idler window after a minute of saturated CPUs", () =>
    Effect.gen(function* () {
      setup(0.98);
      for (let sample = 0; sample < 12; sample++) {
        yield* TestClock.adjust("5 seconds");
        expect((yield* readPressure).cpu).toBe("severe");
      }
      host.busy = 0.6;
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  // A 2-CPU limit on an 8-CPU host: /proc/stat is the host's and stays mostly idle.
  it.effect.each([
    { capped: "the server's own cgroup", at: cgroup },
    { capped: "a cgroup above the server's unlimited one", at: "/sys/fs/cgroup/onicode.slice" },
  ])("keeps the CPU warning while $capped is the one at its cpu.max", ({ at }) =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("severe");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          ...unlimitedCgroup,
          [`${at}/cpu.max`]: ["200000 100000\n"],
          // Both CPUs of quota used: 0.4 s in the first 200 ms, 10 s in the next 5 s.
          [`${at}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 400000\n", "usage_usec 10400000\n"],
        }),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("warns about a small volume that is nearly full beside a large roomy one", () =>
    Effect.gen(function* () {
      setup();
      // 1 GiB of 10 GiB is only elevated; 2 GiB of 1 TiB is severe.
      host.disk = { bavail: 2 * 1024 * 1024, blocks: 20 * 1024 * 1024, bsize: 512 };
      host.volumes = {
        "/worktrees": {
          dev: 2,
          disk: { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 },
        },
      };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect.each([
    { name: "a custom worktrees folder", workspace: { worktreesDirectory: "/mnt/ssd/trees" } },
    { name: "a project folder", workspace: { projectRoots: ["/mnt/ssd/app"] } },
  ])("warns about a nearly full volume that holds $name", ({ workspace }) =>
    Effect.gen(function* () {
      setup();
      // 2 GiB free of 1 TiB.
      const nearlyFull = { dev: 3, disk: { bavail: 4 * 1024 * 1024, blocks: 2 ** 31, bsize: 512 } };
      host.volumes = { "/mnt/ssd/trees": nearlyFull, "/mnt/ssd/app": nearlyFull };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        linuxHost(
          { "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"] },
          workspace,
        ),
      ),
    ),
  );

  it.effect("leaves out a nearly full volume that only an archived project uses", () =>
    Effect.gen(function* () {
      setup();
      const nearlyFull = { dev: 3, disk: { bavail: 4 * 1024 * 1024, blocks: 2 ** 31, bsize: 512 } };
      host.volumes = { "/mnt/ssd/app": nearlyFull };
      expect((yield* (yield* HostResources.HostResources).readPressure).disk).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost(
          { "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"] },
          { archivedRoots: ["/mnt/ssd/app"] },
        ),
      ),
    ),
  );

  it.effect("looks for the volumes again on the next sample after every stat failed", () =>
    Effect.gen(function* () {
      setup();
      host.failStat = true;
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const hostResources = yield* HostResources.HostResources;
      expect((yield* hostResources.readPressure).disk).toBe("none");
      host.failStat = false;
      expect(yield* hostResources.readPressure).toMatchObject({
        disk: "severe",
        diskFreeBytes: 3 * GiB,
      });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("judges load without PSI by its lower average over every host CPU", () =>
    Effect.gen(function* () {
      setup(0.98);
      // 12 runnable is severe for a 1-CPU container quota; the 8-CPU host averaged 9 over 5 min.
      host.parallelism = 1;
      host.load = 12;
      expect((yield* readPressure).cpu).toBe("none");
      host.load = 40;
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("warns on little available memory in the server's cgroup where PSI is missing", () =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          [`${cgroup}/memory.current`]: [`${1000 * MiB}\n`],
          [`${cgroup}/memory.stat`]: [`anon ${1000 * MiB}\ninactive_file 0\n`],
        }),
      ),
    ),
  );

  it.effect("keeps one statfs in flight per directory while a mount hangs", () =>
    Effect.gen(function* () {
      setup();
      host.volumes = { "/worktrees": { dev: 2, disk: host.disk } };
      const hostResources = yield* HostResources.HostResources;
      // Finds the volumes first; that lookup is cached.
      yield* hostResources.readPressure;
      host.statfsCalls = 0;
      host.hangStatfs = true;
      for (let sample = 0; sample < 3; sample++) {
        const fiber = yield* Effect.forkChild(hostResources.readPressure);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
      }
      // The data and worktree directories, once each.
      expect(host.statfsCalls).toBe(2);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps agent-slice memory pressure while host memory PSI is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      let pressure = yield* hostResources.readPressure;
      for (let sample = 0; sample < 7; sample++) pressure = yield* hostResources.readPressure;
      expect(pressure.memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/memory": [""],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=90.00\nfull avg10=85.00\n"],
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = (memoryPressureLevel: Effect.Effect<number | null>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({ memoryPressureLevel }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        layerWorkspace(),
        FileSystem.layerNoop({}),
        layerConfig,
        // Under pressure a new process may never start, so sampling must not spawn one.
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("sampling spawned a process")),
        ),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      expect((yield* readPressure).memory).toBe("severe");
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: the warning must not outlive the pressure.
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin(answersOnce(4)))),
  );

  it.effect("reads a high load average as overload only while the CPUs are busy", () =>
    Effect.gen(function* () {
      setup();
      host.load = 32;
      const cpu: Array<string> = [];
      // Reads a minute apart, as an agent's with no client listening.
      for (const busy of [0.98, 0.15, 0.98]) {
        host.busy = busy;
        cpu.push((yield* readPressure).cpu);
        yield* TestClock.adjust("1 minute");
      }
      expect(cpu).toEqual(["severe", "none", "severe"]);
    }).pipe(Effect.provide(layerDarwin(Effect.succeed(1)))),
  );

  it.effect("does not show again an overload that ended while nobody watched", () =>
    Effect.gen(function* () {
      setup(0.98);
      host.load = 32;
      const hostResources = yield* HostResources.HostResources;
      const watch = yield* Effect.forkChild(Stream.runDrain(hostResources.pressure));
      yield* TestClock.adjust("10 seconds");
      expect((yield* hostResources.readPressure).cpu).toBe("severe");
      yield* Fiber.interrupt(watch);
      host.busy = 0.15;
      yield* TestClock.adjust("1 minute");
      const reconnect = yield* Effect.forkChild(
        Stream.runCollect(Stream.take(hostResources.pressure, 1)),
      );
      yield* TestClock.adjust("200 millis");
      const [first] = yield* Fiber.join(reconnect);
      expect([first?.cpu, first?.severeSince]).toEqual(["none", {}]);
    }).pipe(Effect.provide(layerDarwin(Effect.succeed(1)))),
  );

  it.effect("holds an overload through one idler window of a bursty build", () =>
    Effect.gen(function* () {
      setup();
      host.load = 32;
      const episodes: Array<readonly [string, number | undefined]> = [];
      for (const busy of [0.98, 0.98, 0.98, 0.98, 0.98, 0.98, 0.7, 0.98, 0.98, 0.15, 0.15, 0.15]) {
        host.busy = busy;
        const pressure = yield* readPressure;
        episodes.push([pressure.cpu, pressure.severeSince?.cpu]);
        yield* TestClock.adjust("5 seconds");
      }
      expect(episodes.slice(0, 9)).toEqual(Array.from({ length: 9 }, () => ["severe", 0]));
      // Idle CPUs still end it within a few samples.
      expect(episodes.at(-1)).toEqual(["none", undefined]);
    }).pipe(Effect.provide(layerDarwin(Effect.succeed(1)))),
  );
});

describe("HostResources pressure on Windows", () => {
  it.effect("warns on little available memory, standby pages counted as available", () =>
    Effect.gen(function* () {
      setup();
      host.freeMemory = 150 * MiB;
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure.memory).toBe("severe");
    }).pipe(Effect.provide(linuxHost({}, {}, "win32"))),
  );
});
