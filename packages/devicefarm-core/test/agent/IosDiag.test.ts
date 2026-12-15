import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@onicode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { type DeviceInfo, NO_CAPABILITIES } from "@onicode/devicefarm-contracts/domain";

import * as CommandRunner from "../../src/agent/CommandRunner.ts";
import * as IosDiag from "../../src/agent/drivers/IosDiag.ts";
import type { CoreDeviceSource } from "../../src/agent/drivers/IosPhysical.ts";

const PlatformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const utf8 = new TextDecoder();

const physicalIos: DeviceInfo = {
  id: "ios-00008101-401E",
  platform: "ios",
  kind: "real",
  driver: "ios-physical",
  serial: "00008101-401E",
  model: "iPhone 12",
  name: "iPhone-Lab",
  os_version: "27.2.1",
  class: "phone",
  state: "ready",
  tags: [],
  capabilities: NO_CAPABILITIES,
  props: {},
};

const vphoneDevice = (udid?: string): DeviceInfo => ({
  id: "ios-vphone-ip16",
  platform: "ios",
  kind: "virtual",
  driver: "vphone",
  serial: "ip16",
  model: "iPhone17,1",
  name: "ip16",
  os_version: "27.2.1",
  class: "phone",
  state: "ready",
  tags: ["vphone"],
  capabilities: NO_CAPABILITIES,
  props: udid === undefined ? {} : { udid },
});

const simDevice: DeviceInfo = {
  id: "ios-sim-1",
  platform: "ios",
  kind: "virtual",
  driver: "ios-simulator",
  serial: "SIM-UDID-1",
  model: "iPhone 16",
  name: "iPhone 16",
  os_version: "18.2",
  class: "phone",
  state: "ready",
  tags: [],
  capabilities: NO_CAPABILITIES,
  props: {},
};

describe("IosDiag", () => {
  it.effect("runs devicectl JSON, pull, and DVT profiling ops for physical iOS and vphone", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      const fs = yield* FileSystem.FileSystem;
      const envLayer = Layer.succeed(HostProcess.Environment, {
        HOME: "/nonexistent-home",
        TMPDIR: "/tmp",
      });

      // devicectl info files / processes -> return stdout JSON directly when temp file stays empty
      fake.onPrefix(
        "/usr/bin/xcrun",
        ["devicectl", "device", "info", "files"],
        CommandRunner.ok('{"result":{"files":[{"name":"App.ips"}]}}'),
      );
      fake.onPrefix(
        "/usr/bin/xcrun",
        ["devicectl", "device", "info", "processes"],
        CommandRunner.ok('{"result":{"runningProcesses":[{"processIdentifier":42}]}}'),
      );
      fake.onPrefix(
        "/usr/bin/xcrun",
        ["devicectl", "device", "process", "sendMemoryWarning"],
        CommandRunner.ok('{"result":{"ok":true}}'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "process-id-for-bundle-id", "com.onicode.dev"],
        CommandRunner.ok("4264\n"),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "sysmon", "process", "single"],
        CommandRunner.ok('[{"pid":4264,"memAnon":75000000}]'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "fps"],
        CommandRunner.ok('{"fps":60,"timestamp":"2026-12-15T00:00:00Z"}\n'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "graphics"],
        CommandRunner.ok('{"Device Utilization %":12}\n'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "dyld-metrics", "4264"],
        CommandRunner.ok('{"total_ms":120}'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "vm-regions", "4264"],
        CommandRunner.ok('[{"type":"MALLOC_TINY","dirty":4096}]'),
      );
      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "condition", "list"],
        CommandRunner.ok('[{"identifier":"SlowNetworkCondition"}]'),
      );

      // Pull & memgraph write to the destination path passed in args inside an Effect runner wrapper.
      const baseService = fake.service;
      const runnerWithWrites = CommandRunner.CommandRunner.of({
        ...baseService,
        run: (spec) =>
          Effect.gen(function* () {
            if (
              spec.program === "/usr/bin/xcrun" &&
              spec.args[0] === "devicectl" &&
              spec.args[2] === "copy"
            ) {
              const destIdx = spec.args.indexOf("--destination");
              const dest = spec.args[destIdx + 1]!;
              yield* fs.writeFileString(dest, '{"bug_type":"309"}').pipe(Effect.orDie);
              return CommandRunner.ok();
            }
            if (spec.program === "pymobiledevice3" && spec.args[2] === "memgraph") {
              const outPath = spec.args[4]!;
              yield* fs
                .writeFile(outPath, new Uint8Array([0x4d, 0x47, 0x01, 0x02]))
                .pipe(Effect.orDie);
              return CommandRunner.ok('{"leaks":0}');
            }
            return yield* baseService.run(spec);
          }),
      });

      const coreSource: CoreDeviceSource = {
        list: Effect.succeed([
          {
            udid: "VP-UDID-999",
            name: "ip16",
            reality: "virtual",
            product: "iPhone17,1",
            marketing: "iPhone 16",
            os: "27.2.1",
            paired: true,
            transport: "localNetwork",
            boot: "booted",
            developerMode: "enabled",
          },
        ]),
      };

      const diag = yield* IosDiag.make(coreSource, { pymobiledevice3Bin: "pymobiledevice3" }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(CommandRunner.CommandRunner, runnerWithWrites), envLayer),
        ),
      );

      const crashes = utf8.decode(yield* diag.run(physicalIos, { op: "crash_list" }));
      expect(crashes).toContain("App.ips");

      const pulled = utf8.decode(
        yield* diag.run(physicalIos, { op: "crash_pull", path: "App.ips" }),
      );
      expect(pulled).toBe('{"bug_type":"309"}');

      const containerList = utf8.decode(
        yield* diag.run(physicalIos, {
          op: "container_list",
          bundle_id: "com.onicode.dev",
          subdirectory: "Library/Preferences",
        }),
      );
      expect(containerList).toContain("App.ips");

      const containerPull = utf8.decode(
        yield* diag.run(physicalIos, {
          op: "container_pull",
          bundle_id: "com.onicode.dev",
          path: "Library/Preferences/com.onicode.dev.plist",
        }),
      );
      expect(containerPull).toBe('{"bug_type":"309"}');

      const procs = utf8.decode(yield* diag.run(physicalIos, { op: "processes" }));
      expect(procs).toContain("42");

      const sysmon = utf8.decode(yield* diag.run(physicalIos, { op: "sysmon" }));
      expect(sysmon).toContain("75000000");

      // vphone resolves CoreDevice UDID dynamically when device.props.udid is absent.
      const fps = utf8.decode(yield* diag.run(vphoneDevice(), { op: "fps", duration_secs: 7 }));
      expect(fps).toContain('"fps":60');
      const fpsSpec = fake.recorded().find((s) => s.args[2] === "fps");
      expect(fpsSpec?.captureOnTimeout).toBe(true);
      expect(fpsSpec?.args).toContain("VP-UDID-999");

      const gpu = utf8.decode(yield* diag.run(vphoneDevice("VP-PROP-1"), { op: "graphics" }));
      expect(gpu).toContain("Device Utilization %");
      const gpuSpec = fake.recorded().find((s) => s.args[2] === "graphics");
      expect(gpuSpec?.args).toContain("VP-PROP-1");

      // memgraph, dyld_metrics, vm_regions, memory_warning auto-resolve bundle_id -> pid 4264
      const mg = yield* diag.run(physicalIos, { op: "memgraph", bundle_id: "com.onicode.dev" });
      expect(Array.from(mg)).toEqual([0x4d, 0x47, 0x01, 0x02]);

      const dyld = utf8.decode(
        yield* diag.run(physicalIos, { op: "dyld_metrics", bundle_id: "com.onicode.dev" }),
      );
      expect(dyld).toContain("120");

      const vm = utf8.decode(
        yield* diag.run(physicalIos, { op: "vm_regions", bundle_id: "com.onicode.dev" }),
      );
      expect(vm).toContain("MALLOC_TINY");

      const warn = utf8.decode(
        yield* diag.run(physicalIos, { op: "memory_warning", bundle_id: "com.onicode.dev" }),
      );
      expect(warn).toContain("true");

      const conds = utf8.decode(yield* diag.run(physicalIos, { op: "condition_list" }));
      expect(conds).toContain("SlowNetworkCondition");
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect("manages condition_set lifecycle and cleans up on clearConditionForDevice", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "iosdiag-test-" });
      const envLayer = Layer.succeed(HostProcess.Environment, { HOME: tmpDir, TMPDIR: tmpDir });

      fake.onPrefix(
        "pymobiledevice3",
        ["developer", "dvt", "condition", "clear"],
        CommandRunner.ok(),
      );

      // Wrap spawnDetached so the fake immediately writes the readiness marker to logFile.
      const baseService = fake.service;
      const customRunner = CommandRunner.CommandRunner.of({
        ...baseService,
        spawnDetached: (spec) =>
          Effect.gen(function* () {
            const pid = yield* baseService.spawnDetached(spec);
            yield* fs
              .writeFileString(
                spec.logFile,
                "Press Ctrl+C to send a SIGINT or use 'kill' command to send a SIGTERM\n",
              )
              .pipe(Effect.orDie);
            return pid;
          }),
      });

      const diag = yield* IosDiag.make(undefined, {
        pymobiledevice3Bin: "pymobiledevice3",
        isPidAlive: () => true,
        conditionReadyTimeoutMs: 2_000,
        conditionKillGraceMs: 0,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(CommandRunner.CommandRunner, customRunner), envLayer),
        ),
      );

      const res = JSON.parse(
        utf8.decode(
          yield* diag.run(physicalIos, {
            op: "condition_set",
            profile_id: "SlowNetworkVeryBadNetwork",
          }),
        ),
      ) as { ok: boolean; profile_id: string; udid: string };
      expect(res).toEqual({
        ok: true,
        profile_id: "SlowNetworkVeryBadNetwork",
        udid: "00008101-401E",
      });
      expect(fake.detached()).toHaveLength(1);
      expect(fake.detached()[0]?.args).toEqual([
        "developer",
        "dvt",
        "condition",
        "set",
        "SlowNetworkVeryBadNetwork",
        "--udid",
        "00008101-401E",
      ]);

      // Lease release clears by deviceId even when the device vanished from inventory.
      yield* diag.clearConditionForDeviceId(physicalIos.id, undefined);
      expect(fake.signals()).toEqual([[40_001, "SIGTERM"]]);
      expect(fake.recorded().some((s) => s.args[2] === "condition" && s.args[3] === "clear")).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(PlatformLayer)),
  );

  it.effect("rejects symlinks in pulled files and preserves final Python exception line", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      const fs = yield* FileSystem.FileSystem;
      const envLayer = Layer.succeed(HostProcess.Environment, {
        HOME: "/nonexistent-home",
        TMPDIR: "/tmp",
      });

      const baseService = fake.service;
      const symlinkRunner = CommandRunner.CommandRunner.of({
        ...baseService,
        run: (spec) =>
          Effect.gen(function* () {
            if (
              spec.program === "/usr/bin/xcrun" &&
              spec.args[0] === "devicectl" &&
              spec.args[2] === "copy"
            ) {
              const destIdx = spec.args.indexOf("--destination");
              const dest = spec.args[destIdx + 1]!;
              yield* fs.symlink("/etc/hosts", dest).pipe(Effect.orDie);
              return CommandRunner.ok();
            }
            return CommandRunner.fail(
              1,
              'Traceback (most recent call last):\n  File "cli.py", line 1\nInvalidServiceError: DeveloperModeDisabled\n',
            );
          }),
      });

      const diag = yield* IosDiag.make(undefined, { pymobiledevice3Bin: "pymobiledevice3" }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(CommandRunner.CommandRunner, symlinkRunner), envLayer),
        ),
      );

      const symErr = yield* Effect.flip(
        diag.run(physicalIos, {
          op: "container_pull",
          bundle_id: "com.onicode.dev",
          path: "Documents/evil",
        }),
      );
      expect(symErr.message).toContain("symbolic link");

      const pyErr = yield* Effect.flip(diag.run(physicalIos, { op: "sysmon" }));
      expect(pyErr.message).toContain("InvalidServiceError: DeveloperModeDisabled");
      expect(pyErr.message).not.toContain("Traceback");
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect("rejects unsupported drivers and unsafe paths", () =>
    Effect.gen(function* () {
      const fake = CommandRunner.makeFake();
      const envLayer = Layer.succeed(HostProcess.Environment, {
        HOME: "/nonexistent-home",
        TMPDIR: "/tmp",
      });
      const diag = yield* IosDiag.make(undefined, { pymobiledevice3Bin: "pymobiledevice3" }).pipe(
        Effect.provide(Layer.mergeAll(fake.layer, envLayer)),
      );

      const simErr = yield* Effect.flip(diag.run(simDevice, { op: "fps" }));
      expect(simErr.message).toContain("unsupported");

      const traversalErr = yield* Effect.flip(
        diag.run(physicalIos, { op: "crash_pull", path: "../etc/passwd" }),
      );
      expect(traversalErr.message).toContain("..");

      const badBundleErr = yield* Effect.flip(
        diag.run(physicalIos, { op: "container_list", bundle_id: "-bad" }),
      );
      expect(badBundleErr.message).toContain("bundle");
    }).pipe(Effect.provide(PlatformLayer)),
  );
});
