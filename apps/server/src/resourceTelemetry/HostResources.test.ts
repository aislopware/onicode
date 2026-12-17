import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { hostPressureWarningKinds } from "@onicode/contracts";
import * as AgentScope from "@onicode/shared/AgentScope";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Config from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as WindowsFixedDrives from "./windowsFixedDrives.ts";

type Disk = { bavail: number; blocks: number; bsize: number };
// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = {
  busy: 0,
  cpuTime: { user: 0, idle: 0 },
  load: 0,
  parallelism: 8,
  freeMemory: 2 * 1024 ** 3,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 },
  /** Volumes other than the default one (device 1), by the directory suffix that lives on them. */
  volumes: {} as Record<string, { dev: number; disk: Disk }>,
  worktreesDisk: null as { bavail: number; blocks: number; bsize: number } | null,
  disksByPath: {} as Record<string, { bavail: number; blocks: number; bsize: number }>,
  hungStatfsPaths: new Set<string>(),
  deferredStatfs: new Map<string, () => void>(),
  onStatfsStart: null as ((path: string) => void) | null,
  realPaths: {} as Record<string, string | null>,
  hangRealPath: false,
  realpathCalls: 0,
  hangStatfs: false,
  failStat: false,
  statfsCalls: 0,
};

const volumeOf = (path: string) =>
  Object.entries(host.volumes).find(([suffix]) => path.endsWith(suffix))?.[1];

const layerHostProbes = Layer.succeed(HostResources.HostSystemProbes, {
  stat: (path: string) =>
    host.failStat
      ? Promise.reject(new Error("EIO"))
      : Promise.resolve({
          dev: volumeOf(path)?.dev ?? (path.endsWith("/worktrees") && host.worktreesDisk ? 2 : 1),
        }),
  realpath: (path: string) => {
    host.realpathCalls++;
    if (host.hangRealPath) return new Promise(() => {});
    if (Object.hasOwn(host.realPaths, path)) {
      const resolved = host.realPaths[path];
      return resolved === null
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : Promise.resolve(resolved!);
    }
    return Promise.resolve(path);
  },
  statfs: (path: string) => {
    host.statfsCalls++;
    host.onStatfsStart?.(path);
    if (host.hangStatfs || host.hungStatfsPaths.has(path)) return new Promise(() => {});
    const volume = volumeOf(path);
    const exact = host.disksByPath[path];
    const resolved = volume
      ? { ...volume.disk }
      : exact
        ? { ...exact }
        : {
            ...(path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk),
          };
    if (host.deferredStatfs.has(path)) {
      return new Promise<typeof resolved>((resolve) => {
        host.deferredStatfs.set(path, () => resolve(resolved));
      });
    }
    return Promise.resolve(resolved);
  },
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
    return Array.from({ length: 8 }, () => ({ times }));
  },
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.cpuTime = { user: 0, idle: 0 };
  host.load = 0;
  host.parallelism = 8;
  host.freeMemory = 2 * 1024 ** 3;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.volumes = {};
  host.worktreesDisk = null;
  host.disksByPath = {};
  host.hungStatfsPaths = new Set();
  host.deferredStatfs = new Map();
  host.onStatfsStart = null;
  host.realPaths = {};
  host.hangRealPath = false;
  host.realpathCalls = 0;
  host.hangStatfs = false;
  host.failStat = false;
  host.statfsCalls = 0;
};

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
    layerHostProbes,
    ServerSettings.ServerSettingsService.layerTest({
      worktreesDirectory: workspace.worktreesDirectory ?? "",
    }),
    Layer.succeed(
      ProjectStore.ProjectStoreV2,
      ProjectStore.ProjectStoreV2.of({
        apply: () => Effect.die("unused in HostResources.test"),
        get: () => Effect.die("unused in HostResources.test"),
        list: () => Effect.die("unused in HostResources.test"),
        findActiveByWorkspaceRoot: () => Effect.die("unused in HostResources.test"),
        getShell: () => Effect.die("unused in HostResources.test"),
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
    ),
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

  it.effect("keeps host memory when agents run in a slice outside the server's capped cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // memory.max caps only the server; agents use the host's memory beside it.
      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentScope.AgentScope, {
              ...AgentScope.AgentScope.defaultValue(),
              controlGroups: Effect.succeed({ slice: "/oni-agents.slice", scopes: [] }),
            }),
          ),
        ),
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

  it.effect(
    "reports deduplicated local storage disks sorted with symlinked Onicode storage first",
    () =>
      Effect.gen(function* () {
        setup();
        const config = yield* Config.ServerConfig;
        const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
        host.disksByPath = {
          "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
          "/work": workDisk,
          [config.baseDir]: workDisk,
          "/run/media/theo/Backup": {
            bavail: 1000 * 1024 * 1024,
            blocks: 2000 * 1024 * 1024,
            bsize: 1024,
          },
        };
        host.realPaths = {
          [config.baseDir]: "/work/.onicode",
          [config.worktreesDir]: "/work/.onicode/worktrees",
        };
        const mountInfo = [
          "34 48 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
          "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
          "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
          "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
          "410 48 259:3 / /run/media/theo/Backup rw,noatime - exfat /dev/nvme1n1p1 rw",
        ].join("\n");

        const snapshot = yield* read.pipe(
          Effect.provide(linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] })),
        );

        expect(snapshot.disks).toEqual([
          { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB, isOnicodeStorage: true },
          { mount: "/run/media/theo/Backup", freeBytes: 1000 * GiB, totalBytes: 2000 * GiB },
          { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
        ]);
      }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("bounds total in-flight native FS probes when realpath and statfs stall", () =>
    Effect.gen(function* () {
      setup();
      host.hangRealPath = true;
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      const first = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("3 seconds");
      const snapshot = yield* Fiber.join(first);
      expect(snapshot.cpuCount).toBe(8);
      // Primary Onicode paths (2) + optional discovery (1) stay strictly below libuv's 4-worker default.
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
      yield* TestClock.adjust("6 seconds");
      const second = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
    }).pipe(
      Effect.ensuring(Effect.sync(setup)),
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": ["48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw"],
        }),
      ),
    ),
  );

  it.effect("keeps Onicode pressure readable while discovery mounts are pending or stalled", () =>
    Effect.gen(function* () {
      setup();
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      host.deferredStatfs.set("/", () => {});
      host.hungStatfsPaths = new Set(["/mnt/stalled-1", "/mnt/stalled-2"]);
      const rootStarted = yield* Deferred.make<void>();
      const stalledStarted = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/") Deferred.doneUnsafe(rootStarted, Exit.void);
        if (path === "/mnt/stalled-1") Deferred.doneUnsafe(stalledStarted, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const sampleFiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(rootStarted);
      // Even while discovery is actively probing `/`, primary slots stay reserved for `readPressure`.
      const overlappingPressure = yield* readPressure;
      expect(overlappingPressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
      host.deferredStatfs.get("/")?.();
      yield* Deferred.await(stalledStarted);
      yield* TestClock.adjust("2 seconds");
      const snapshot = yield* Fiber.join(sampleFiber);
      expect(snapshot.diskFreeBytes).toBe(2 * GiB);
      expect(snapshot.disks).toEqual([
        { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isOnicodeStorage: true },
      ]);
      const pressure = yield* hostResources.readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              "50 48 259:1 / /mnt/stalled-1 rw,relatime - ext4 /dev/nvme1n1p1 rw",
              "51 48 259:2 / /mnt/stalled-2 rw,relatime - ext4 /dev/nvme2n1p1 rw",
            ].join("\n"),
          ],
        }),
      ),
    ),
  );

  it.effect("bounds total optional disk probing to one shared deadline across slow mounts", () =>
    Effect.gen(function* () {
      setup();
      const slowMounts = Array.from({ length: 8 }, (_, index) => `/mnt/slow-${index + 1}`);
      for (const mount of slowMounts) host.deferredStatfs.set(mount, () => {});
      const started1 = yield* Deferred.make<void>();
      const started2 = yield* Deferred.make<void>();
      const started3 = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/mnt/slow-1") Deferred.doneUnsafe(started1, Exit.void);
        if (path === "/mnt/slow-2") Deferred.doneUnsafe(started2, Exit.void);
        if (path === "/mnt/slow-3") Deferred.doneUnsafe(started3, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const fiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(started1);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-1")?.();
      yield* Deferred.await(started2);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-2")?.();
      yield* Deferred.await(started3);
      yield* TestClock.adjust("100 millis");
      const snapshot = yield* Fiber.join(fiber);
      host.deferredStatfs.get("/mnt/slow-3")?.();
      expect(snapshot.cpuCount).toBe(8);
      expect(snapshot.disks?.map((disk) => disk.mount)).toEqual([
        "/",
        "/mnt/slow-1",
        "/mnt/slow-2",
      ]);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              ...Array.from(
                { length: 8 },
                (_, index) =>
                  `${50 + index} 48 259:${index + 1} / /mnt/slow-${index + 1} rw,relatime - ext4 /dev/nvme${index + 1}n1p1 rw`,
              ),
            ].join("\n"),
          ],
        }),
      ),
    ),
  );

  it.effect(
    "runs Windows PowerShell by absolute system path when native drive discovery is unavailable",
    () =>
      Effect.gen(function* () {
        setup();
        const commands: Array<string> = [];
        const winLayer = HostResources.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerWorkspace(),
              FileSystem.layerNoop({}),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, { SystemRoot: "D:\\WinSys" }),
              Layer.succeed(WindowsFixedDrives.NativeModulePath, null),
              NativeTelemetryClient.layerTest(),
              layerConfig,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  if (command._tag === "StandardCommand") commands.push(command.command);
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                    }),
                  );
                }),
              ),
            ),
          ),
        );
        yield* read.pipe(Effect.provide(winLayer));
        expect(commands).toEqual([
          String.raw`D:\WinSys\System32\WindowsPowerShell\v1.0\powershell.exe`,
        ]);
      }),
  );

  it.effect("discovers Windows fixed drives via native worker without spawning PowerShell", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "win-fixed-drives-" });
      const fakeKoffiPath = `${dir}/fake-koffi.cjs`;
      yield* fs.writeFileString(
        fakeKoffiPath,
        `
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
        if (name === "GetDriveTypeW") return (root) => (root === "E:\\\\" ? 2 : 3);
        if (name === "GetVolumeInformationW") {
          return (root, buf) => {
            if (root === "F:\\\\") return 0;
            const label = root === "C:\\\\" ? "System" : "";
            buf.write(label + "\\0", 0, "utf16le");
            return 1;
          };
        }
        throw new Error("Unexpected Win32 call: " + name);
      },
    };
  },
};
`,
      );
      host.realPaths = {
        [config.baseDir]: "C:\\oni-state",
        [config.worktreesDir]: "C:\\oni-state\\worktrees",
      };
      host.disksByPath["C:\\"] = { bavail: 100, blocks: 500, bsize: 1024 };
      host.disksByPath["D:\\"] = { bavail: 200, blocks: 1000, bsize: 1024 };
      const commands: Array<string> = [];
      const winLayer = HostResources.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerWorkspace(),
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
            Layer.succeed(WindowsFixedDrives.NativeModulePath, fakeKoffiPath),
            Layer.succeed(WindowsFixedDrives.NativeWorkerGate, { inFlight: false }),
            NativeTelemetryClient.layerTest(),
            Layer.succeed(Config.ServerConfig, config),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                if (command._tag === "StandardCommand") commands.push(command.command);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                );
              }),
            ),
          ),
        ),
      );
      const snapshot = yield* read.pipe(Effect.provide(winLayer));
      expect(commands).toEqual([]);
      expect(snapshot.disks).toEqual([
        {
          mount: "C:\\",
          label: "System",
          freeBytes: 100 * 1024,
          totalBytes: 500 * 1024,
          isOnicodeStorage: true,
        },
        { mount: "D:\\", freeBytes: 200 * 1024, totalBytes: 1000 * 1024 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerConfig, NodeServices.layer))),
  );
});

describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and WSL mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.onicode /home/theo/.onicode rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /run/media/theo/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, [
        "/home/theo/.onicode",
        "/home/theo/.onicode/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isOnicodeStorage: false },
      { mount: "/work", isOnicodeStorage: true },
      { mount: "/run/media/theo/My Drive", isOnicodeStorage: false },
      { mount: "/mnt/btrfs", isOnicodeStorage: false },
      { mount: "/mnt/c", isOnicodeStorage: false },
    ]);
  });

  it("parses macOS mount output, collapsing APFS containers and ignoring nobrowse/network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
      "//user@nas/share on /Volumes/NAS (smbfs, nodev, nosuid, mounted by user)",
    ].join("\n");

    expect(
      HostResources.parseDarwinMounts(mountOutput, [
        "/System/Volumes/Data/Users/theo/.onicode",
        "/Volumes/Samsung T7/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isOnicodeStorage: true },
      { mount: "/Volumes/Samsung T7", label: "Samsung T7", isOnicodeStorage: true },
    ]);
  });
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

  // Host I/O PSI counts threads parked on io_uring as stalled while the disk is idle.
  it.effect("grades the agents' I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  // Docker without systemd: no agents slice, and /proc/pressure is the whole host's.
  it.effect("grades a container's own memory and I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      setup();
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ memory: "none", io: "none" });
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/memory": ["some avg10=4.70 avg60=4.00\nfull avg10=2.80 avg60=2.40\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${192 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${18 * GiB}\n`],
        }),
      ),
    ),
  );
  // systemd's hybrid layout mounts cgroup v2, and so the slice's PSI, beside the v1 controllers.
  it.effect("grades the agents' memory pressure, not the host's, on a hybrid cgroup host", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/mountinfo": [
            [
              "30 29 0:26 / /sys/fs/cgroup/memory rw,relatime - cgroup cgroup rw,memory",
              "31 29 0:27 / /sys/fs/cgroup/unified rw,relatime - cgroup2 cgroup2 rw,nsdelegate",
            ].join("\n"),
          ],
          "/proc/meminfo": ["MemTotal: 130000000 kB\nMemAvailable: 88000000 kB\n"],
          "/proc/pressure/memory": ["some avg10=42.13 avg60=30.03\nfull avg10=5.69 avg60=5.97\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/unified/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentScope.AgentScope, {
              ...AgentScope.AgentScope.defaultValue(),
              controlGroups: Effect.succeed({ slice: "/agents", scopes: [] }),
            }),
          ),
        ),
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

  it.effect("reads I/O pressure from the container's own cgroup, not the host's", () =>
    Effect.gen(function* () {
      setup();
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure.io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=60.00 avg60=55.00\nfull avg10=60.00 avg60=55.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=5.00 avg60=4.50\nfull avg10=4.00 avg60=4.50\n",
          ],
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

const layerDarwin = (monitor: Partial<NativeTelemetryClient.NativeTelemetryClient["Service"]>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest(monitor),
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
  it.effect("keeps critical pressure visible but only warns above 8 GiB across the app", () => {
    let bytes = 2 * GiB;
    return Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // First darwin pressure sample pairs a 200ms host CPU reading before sleeping 5s.
      yield* TestClock.adjust("5200 millis");
      const pressures = yield* Fiber.join(samples);
      expect(pressures.map((p) => p.memory)).toEqual(["severe", "severe"]);
      expect(pressures.map(hostPressureWarningKinds)).toEqual([[], ["memory"]]);
    }).pipe(
      Effect.provide(
        layerDarwin({
          memoryPressureLevel: Effect.succeed(4),
          processFootprints: Effect.sync(() => [
            { pid: 1, ppid: 0, name: "desktop", footprintBytes: bytes++ },
            { pid: 2, ppid: 1, name: "agent", footprintBytes: 6 * GiB },
          ]),
        }),
      ),
    );
  });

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
    }).pipe(Effect.provide(layerDarwin({ memoryPressureLevel: answersOnce(4) }))),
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
    }).pipe(Effect.provide(layerDarwin({ memoryPressureLevel: Effect.succeed(1) }))),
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
    }).pipe(Effect.provide(layerDarwin({ memoryPressureLevel: Effect.succeed(1) }))),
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

const layerBackgroundForeground = (readForeground: () => boolean) =>
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: () => Effect.void,
      removeRpcClient: () => Effect.void,
      snapshot: Effect.die("unused in HostResources.test"),
      shouldRunScopeWork: () => Effect.sync(readForeground),
      shouldRunOpportunisticWork: Effect.sync(readForeground),
      shouldRunHostWork: Effect.sync(readForeground),
    }),
  );

describe("HostResources adaptive pressure interval", () => {
  it.effect("slows pressure sampling from 5s to 30s while backgrounded", () => {
    let foreground = false;
    const layer = layerDarwin({ memoryPressureLevel: Effect.succeed(1) }).pipe(
      Layer.provide(layerBackgroundForeground(() => foreground)),
    );
    return Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const startCalls = host.statfsCalls;
      const watch = yield* Effect.forkScoped(Stream.runDrain(hostResources.pressure), {
        startImmediately: true,
      });
      yield* TestClock.adjust("200 millis");
      const afterFirst = host.statfsCalls;
      expect(afterFirst).toBeGreaterThan(startCalls);

      // While backgrounded, 10s is not enough for a second sample (30s interval).
      yield* TestClock.adjust("10 seconds");
      expect(host.statfsCalls).toBe(afterFirst);

      // Crossing 30s triggers the idle sample.
      yield* TestClock.adjust("21 seconds");
      const afterIdleSample = host.statfsCalls;
      expect(afterIdleSample).toBeGreaterThan(afterFirst);

      // Switching back to foreground resumes 5s polling after the in-flight sleep finishes.
      foreground = true;
      yield* TestClock.adjust("31 seconds");
      const afterReturn = host.statfsCalls;
      yield* TestClock.adjust("6 seconds");
      expect(host.statfsCalls).toBeGreaterThan(afterReturn);
      yield* Fiber.interrupt(watch);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("keeps CPU pressure deltas valid across 30s backgrounded intervals", () => {
    const layer = layerDarwin({ memoryPressureLevel: Effect.succeed(1) }).pipe(
      Layer.provide(layerBackgroundForeground(() => false)),
    );
    return Effect.gen(function* () {
      setup(0.98);
      host.load = 32;
      const hostResources = yield* HostResources.HostResources;
      // First reading establishes CPU baseline via the initial 200ms pair; second reading 35s
      // later exceeds the old 30s stale cutoff (matching a 30s idle sleep plus sample work) and
      // must reuse the prior baseline directly (no 200ms fallback sleep) while still grading CPU.
      const first = yield* readPressure;
      expect(first.cpu).toBe("severe");
      yield* TestClock.adjust("35 seconds");
      const second = yield* hostResources.readPressure;
      expect(second.cpu).toBe("severe");
    }).pipe(Effect.provide(layer));
  });
});
