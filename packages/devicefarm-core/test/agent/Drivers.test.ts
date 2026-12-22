import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@onicode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import {
  type DeviceInfo,
  type LeaseOptions,
  NO_CAPABILITIES,
} from "@onicode/devicefarm-contracts/domain";

import * as CommandRunner from "../../src/agent/CommandRunner.ts";
import * as AndroidEmu from "../../src/agent/drivers/AndroidEmu.ts";
import * as AndroidUsb from "../../src/agent/drivers/AndroidUsb.ts";
import * as IosPhysical from "../../src/agent/drivers/IosPhysical.ts";
import * as IosSim from "../../src/agent/drivers/IosSim.ts";
import * as Vphone from "../../src/agent/drivers/Vphone.ts";
import {
  classifyIosModel,
  diffAdded,
  isBootReady,
  isOwnAdbServerCmdline,
  parseAdbDevicesOutput,
  parseAvdConfigIni,
  parseAvdList,
  parseDevicectlAppsJson,
  parseDevicectlDevicesJson,
  parseGetprop,
  parseSimctlListJson,
  parseThirdPartyPackages,
} from "../../src/agent/drivers/parsers.ts";
import {
  buildDisabledPlistXml,
  disabledLabelsFor,
  NEVER_DISABLE_LABELS,
  overridesPlistPath,
  parseLaunchctlPrintDisabled,
  SLIM_CATEGORIES,
  slimReadbackMismatches,
  supportsSlim,
} from "../../src/agent/drivers/slim.ts";

const PlatformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const FIXTURES_DIR = `${import.meta.dirname}/fixtures`;

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFileString(path.join(FIXTURES_DIR, name));
  });

const syntheticPng = (): Uint8Array => {
  const ihdr = new TextEncoder().encode("IHDR");
  const out = new Uint8Array(24);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13);
  out.set(ihdr, 12);
  view.setUint32(16, 1179);
  view.setUint32(20, 2556);
  return out;
};

const defaultLeaseOpts = (overrides: Partial<LeaseOptions> = {}): LeaseOptions => ({
  agent_device: false,
  except: [],
  ephemeral: false,
  ...overrides,
});

const defaultIosSimConfig = (
  overrides: Partial<Parameters<typeof IosSim.make>[0]> = {},
): Parameters<typeof IosSim.make>[0] => ({
  enabled: true,
  default_mode: "full",
  slim_categories: [],
  slim_include: [],
  slim_exclude: [],
  mute_audio: true,
  disable_pasteboard_sync: true,
  headless: true,
  ephemeral_default: false,
  exclude: [],
  boot_timeout_secs: 300,
  ...overrides,
});

const defaultAndroidEmuConfig = (
  overrides: Partial<Parameters<typeof AndroidEmu.make>[0]> = {},
): Parameters<typeof AndroidEmu.make>[0] => ({
  enabled: true,
  adb_server_port: 5038,
  headless: true,
  gpu: "auto",
  audio: false,
  boot_animation: false,
  boot_timeout_secs: 300,
  adopt_existing: true,
  exclude: [],
  ...overrides,
});

const defaultIosConfig = (
  overrides: Partial<Parameters<typeof IosPhysical.make>[0]> = {},
): Parameters<typeof IosPhysical.make>[0] => ({
  enabled: true,
  real: true,
  vphone: false,
  exclude: [],
  vphone_wrapper: [],
  clean_apps_on_release: false,
  ...overrides,
});

describe("IosSim driver and F12 regression fixes", () => {
  it.effect("validates slim categories, version gate, plist XML, and launchctl readback", () =>
    Effect.gen(function* () {
      expect(SLIM_CATEGORIES.length).toBe(16);
      expect(supportsSlim("18.5")).toBe(true);
      expect(supportsSlim("19.0")).toBe(true);
      expect(supportsSlim("com.apple.CoreSimulator.SimRuntime.iOS-18-5")).toBe(true);
      expect(supportsSlim("18.4")).toBe(false);
      expect(supportsSlim("17.5")).toBe(false);

      expect(classifyIosModel("iPhone 16 Pro")).toBe("phone");
      expect(classifyIosModel("iPad Air 11-inch")).toBe("tablet");
      expect(classifyIosModel("Apple Watch Series 10")).toBe("watch");
      expect(classifyIosModel("Apple TV 4K")).toBe("tv");
      expect(classifyIosModel("Apple Vision Pro")).toBe("vision");

      const map = disabledLabelsFor([], ["store"], ["com.apple.searchd"], ["com.example.extra"]);
      for (const sacred of NEVER_DISABLE_LABELS) {
        expect(map.get(sacred)).toBe(false);
      }
      expect(map.get("com.apple.PosterBoard")).toBe(true);
      expect(map.get("com.apple.appstored")).toBe(false);
      expect(map.get("com.apple.searchd")).toBe(false);
      expect(map.get("com.example.extra")).toBe(true);

      const xml = buildDisabledPlistXml(map);
      expect(xml).toContain("<!DOCTYPE plist");
      expect(xml).toContain("<key>com.apple.PosterBoard</key>\n\t<true/>");
      expect(xml).toContain("<key>com.apple.assistantd</key>\n\t<false/>");

      const raw = yield* readFixture("launchctl_print_disabled.txt");
      const parsed = parseLaunchctlPrintDisabled(raw);
      expect(parsed.get("com.apple.PosterBoard")).toBe(true);
      expect(parsed.get("com.apple.chronod")).toBe(true);
      expect(parsed.get("com.apple.assistantd")).toBe(false);
      expect(parsed.get("com.apple.appstored")).toBe(false);

      expect(
        slimReadbackMismatches(
          new Map([
            ["com.apple.PosterBoard", true],
            ["com.apple.assistantd", false],
          ]),
          parsed,
        ),
      ).toStrictEqual([]);
      expect(
        slimReadbackMismatches(new Map([["com.apple.appstored", true]]), parsed),
      ).toStrictEqual(["com.apple.appstored"]);
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect(
    "scans fixture, creates simulator, clones APFS with fallback, captures screenshot and logs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-iossim-test-" });
        const setDir = path.join(tmp, "devices");
        const simctlJson = yield* readFixture("simctl_list.json");
        const png = syntheticPng();

        const fake = CommandRunner.makeFake();
        fake.pushOk(simctlJson);
        fake.pushOk("55555555-5555-4555-8555-555555555555\n");
        fake.pushOk(png);
        fake.pushOk(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10));
        fake.pushOk("line 1 ok\nline 2 CRASH A\nline 3 ok\nline 4 crash B\n");
        fake.pushFail(1, "clonefile unsupported");
        fake.pushOk("");

        const driver = yield* IosSim.make(
          defaultIosSimConfig({ device_set: setDir, exclude: ["Excluded*"] }),
          "agent-1",
        ).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

        const { devices, catalog } = yield* driver.scan;
        expect(devices.length).toBe(3);
        expect(devices.every((d) => !d.name.includes("Excluded"))).toBe(true);
        const ip16 = devices.find((d) => d.name === "iPhone 16")!;
        expect(ip16.tags).toContain("slim");
        const ip15 = devices.find((d) => d.name === "iPhone 15 Legacy")!;
        expect(ip15.tags).not.toContain("slim");
        expect(catalog.length).toBe(4);

        const created = yield* driver.createSimulator(
          "Test Sim",
          "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
        );
        expect(created).toBe("55555555-5555-4555-8555-555555555555");

        expect(Array.from(yield* driver.screenshot(ip16))).toStrictEqual(Array.from(png));
        expect((yield* driver.liveFrame(ip16))[0]).toBe(0xff);
        expect(yield* driver.logs(ip16, 1, "crash")).toBe("line 4 crash B\n");

        yield* driver.cloneApfsData(path.join(tmp, "src"), path.join(tmp, "dst"));
        const cpCalls = fake.recorded().filter((c) => c.program === "/bin/cp");
        expect(cpCalls.map((c) => c.args[0])).toStrictEqual(["-cR", "-R"]);

        const allParsed = parseSimctlListJson(simctlJson, {
          agentId: "a1",
          deviceSet: undefined,
          exclude: [],
        });
        expect(allParsed?.devices.length).toBe(4);
      }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect("F12.1: always boots a ready simulator after baseline restore", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-f12-baseline-" });
      const setDir = path.join(tmp, "devices");
      const baselinesDir = path.join(tmp, "baselines");
      yield* fs.makeDirectory(path.join(baselinesDir, "clean", "data"), { recursive: true });

      const fake = CommandRunner.makeFake();
      fake.onPrefix("/usr/bin/xcrun", ["simctl"], CommandRunner.ok(""));
      fake.onPrefix("/bin/cp", ["-cR"], CommandRunner.ok(""));
      fake.onPrefix("/usr/bin/defaults", ["write"], CommandRunner.ok(""));

      const driver = yield* IosSim.make(
        defaultIosSimConfig({
          device_set: setDir,
          baselines_dir: baselinesDir,
          overrides_root: path.join(tmp, "overrides"),
        }),
        "agent-1",
      ).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

      const readySim: DeviceInfo = {
        id: "ios-sim-22222222-2222-4222-8222-222222222222",
        platform: "ios",
        kind: "virtual",
        driver: "ios-simulator",
        serial: "22222222-2222-4222-8222-222222222222",
        model: "iPad Air",
        name: "iPad Air",
        os_version: "18.5",
        class: "tablet",
        state: "ready",
        tags: ["simulator", "slim"],
        capabilities: NO_CAPABILITIES,
        props: { udid: "22222222-2222-4222-8222-222222222222" },
      };

      yield* driver.prepare(readySim, {
        leaseId: "lease-base-1",
        holder: "alice",
        options: defaultLeaseOpts({ baseline: "clean", mode: "full" }),
      });

      const recorded = fake.recorded();
      const shutdownIdx = recorded.findIndex((c) => c.args.includes("shutdown"));
      const cpIdx = recorded.findIndex((c) => c.program === "/bin/cp");
      const bootIdx = recorded.findIndex((c) => c.args.includes("boot"));
      const bootstatusIdx = recorded.findIndex((c) => c.args.includes("bootstatus"));

      expect(shutdownIdx).toBeGreaterThanOrEqual(0);
      expect(cpIdx).toBeGreaterThan(shutdownIdx);
      expect(bootIdx).toBeGreaterThan(cpIdx);
      expect(bootstatusIdx).toBeGreaterThan(bootIdx);
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect("F12.2: removes stale slim disabled.plist when preparing a Full lease", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-f12-slim-" });
      const ovDir = path.join(tmp, "overrides");
      const setDir = path.join(tmp, "devices");
      const launchctlOut = yield* readFixture("launchctl_print_disabled.txt");

      const fake = CommandRunner.makeFake();
      fake.onPrefix("/usr/bin/defaults", ["write"], CommandRunner.ok(""));
      fake.onMatch(
        (spec) => spec.program === "/usr/bin/xcrun" && spec.args.includes("print-disabled"),
        () => CommandRunner.ok(launchctlOut),
      );
      fake.onPrefix("/usr/bin/xcrun", ["simctl"], CommandRunner.ok(""));

      const driver = yield* IosSim.make(
        defaultIosSimConfig({ device_set: setDir, overrides_root: ovDir }),
        "agent-1",
      ).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

      const udid = "11111111-1111-4111-8111-111111111111";
      const sim: DeviceInfo = {
        id: `ios-sim-${udid}`,
        platform: "ios",
        kind: "virtual",
        driver: "ios-simulator",
        serial: udid,
        model: "iPhone 16",
        name: "iPhone 16",
        os_version: "18.5",
        class: "phone",
        state: "stopped",
        tags: ["simulator", "slim"],
        capabilities: NO_CAPABILITIES,
        props: { udid },
      };

      // First lease: Slim writes disabled.plist.
      yield* driver.prepare(sim, {
        leaseId: "lease-slim",
        holder: "alice",
        options: defaultLeaseOpts({ mode: "slim" }),
      });
      const plist = overridesPlistPath(ovDir, udid);
      expect(yield* fs.exists(plist)).toBe(true);

      // Second lease: Full on now-ready sim removes disabled.plist and reboots cleanly.
      fake.clearRecorded();
      yield* driver.prepare(
        { ...sim, state: "ready" },
        { leaseId: "lease-full", holder: "bob", options: defaultLeaseOpts({ mode: "full" }) },
      );
      expect(yield* fs.exists(plist)).toBe(false);
      expect(fake.recorded().some((c) => c.args.includes("shutdown"))).toBe(true);
      expect(fake.recorded().some((c) => c.args.includes("boot"))).toBe(true);
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect(
    "F12.3: ephemeral lease clones into farm clone_set and deletes only the clone on release",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-f12-ephem-" });
        const ovDir = path.join(tmp, "overrides");
        const cloneSet = path.join(tmp, "ephemeral");
        const origUdid = "11111111-1111-4111-8111-111111111111";
        const cloneUdid = "99999999-9999-4999-8999-999999999999";
        const png = syntheticPng();

        const fake = CommandRunner.makeFake();
        fake.onMatch(
          (spec) => spec.program === "/usr/bin/xcrun" && spec.args.includes("clone"),
          () => CommandRunner.ok(`${cloneUdid}\n`),
        );
        fake.onMatch(
          (spec) => spec.program === "/usr/bin/xcrun" && spec.args.includes("screenshot"),
          () => CommandRunner.ok(png),
        );
        fake.onPrefix("/usr/bin/xcrun", ["simctl"], CommandRunner.ok(""));
        fake.onPrefix("/usr/bin/defaults", ["write"], CommandRunner.ok(""));

        // Leaving device_set omitted targets Xcode's default set; the original sim must never be deleted.
        const driver = yield* IosSim.make(
          defaultIosSimConfig({
            clone_set: cloneSet,
            overrides_root: ovDir,
          }),
          "agent-1",
        ).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

        const sim: DeviceInfo = {
          id: `ios-sim-${origUdid}`,
          platform: "ios",
          kind: "virtual",
          driver: "ios-simulator",
          serial: origUdid,
          model: "iPhone 16",
          name: "iPhone 16",
          os_version: "18.5",
          class: "phone",
          state: "stopped",
          tags: ["simulator", "slim"],
          capabilities: NO_CAPABILITIES,
          props: {
            udid: origUdid,
            device_type: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
            runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
          },
        };

        yield* driver.prepare(sim, {
          leaseId: "lease-ephem-1",
          holder: "alice",
          options: defaultLeaseOpts({ mode: "slim", ephemeral: true }),
        });

        // Slim overrides plist is written for the clone UDID, not the original UDID.
        const clonePlist = overridesPlistPath(ovDir, cloneUdid);
        expect(yield* fs.exists(clonePlist)).toBe(true);
        expect(yield* fs.exists(overridesPlistPath(ovDir, origUdid))).toBe(false);

        // Screenshot targets the clone inside cloneSet.
        const shot = yield* driver.screenshot(sim);
        expect(Array.from(shot)).toStrictEqual(Array.from(png));
        const shotCmd = fake.recorded().find((c) => c.args.includes("screenshot"));
        expect(shotCmd?.args).toContain(cloneSet);
        expect(shotCmd?.args).toContain(cloneUdid);

        // Release deletes ONLY the clone in cloneSet and cleans up clone overrides.
        yield* driver.release(sim, { leaseId: "lease-ephem-1", stop: false });
        expect(yield* fs.exists(clonePlist)).toBe(false);

        const deleteCmds = fake.recorded().filter((c) => c.args.includes("delete"));
        expect(deleteCmds.length).toBe(1);
        expect(deleteCmds[0]?.args).toContain(cloneSet);
        expect(deleteCmds[0]?.args).toContain(cloneUdid);
        expect(deleteCmds.some((c) => c.args.includes(origUdid))).toBe(false);
      }).pipe(Effect.provide(PlatformLayer)),
  );
});

describe("AndroidEmu driver and F12 regression fix", () => {
  it.effect("validates port guards, launch args, boot readiness, parsers, and system images", () =>
    Effect.gen(function* () {
      expect(AndroidEmu.adbServerPortProblem(AndroidEmu.SHARED_ADB_PORT)).toBeDefined();
      expect(AndroidEmu.adbServerPortProblem(80)).toBeDefined();
      expect(AndroidEmu.adbServerPortProblem(AndroidEmu.DEFAULT_ISOLATED_ADB_PORT)).toBeUndefined();

      const env = AndroidEmu.isolatedAdbEnv(5038);
      expect(env.ADB_REJECT_KILL_SERVER).toBe("1");
      expect(env.ADB_EMU).toBe("0");
      expect(env.ANDROID_ADB_SERVER_PORT).toBe("5038");

      expect(isOwnAdbServerCmdline("/sdk/platform-tools/adb -P 5038 nodaemon server", 5038)).toBe(
        true,
      );
      expect(isOwnAdbServerCmdline("/sdk/platform-tools/adb -P 5037 nodaemon server", 5038)).toBe(
        false,
      );
      expect(isOwnAdbServerCmdline("/usr/bin/python3 worker.py", 5038)).toBe(false);

      const args = AndroidEmu.emulatorLaunchArgs(
        "Pixel_9_API_35",
        5586,
        defaultAndroidEmuConfig({ gpu: "swiftshader_indirect", cores: 4 }),
        "clean",
      );
      expect(args).toContain("-WiFiPacketStream");
      expect(args).toContain("-no-snapshot-save");
      expect(args).toContain("-no-window");
      expect(args).toContain("clean");
      expect(args).toContain("4");

      expect(isBootReady("1", "stopped", "package:/system/framework/framework-res.apk")).toBe(true);
      expect(isBootReady("1", "", "package:/system/framework/framework-res.apk")).toBe(true);
      expect(isBootReady("0", "stopped", "package:/system/framework/framework-res.apk")).toBe(
        false,
      );
      expect(isBootReady("1", "running", "package:/system/framework/framework-res.apk")).toBe(
        false,
      );
      expect(isBootReady("1", "stopped", "Error: Could not access the Package Manager")).toBe(
        false,
      );

      expect(parseAvdList(yield* readFixture("avd_list.txt"))).toStrictEqual([
        "Pixel_9_API_35",
        "Tablet_API_34",
        "Excluded_AVD",
      ]);
      expect(parseAdbDevicesOutput(yield* readFixture("adb_devices.txt")).length).toBe(4);

      const facts = parseAvdConfigIni(
        "hw.device.name=pixel_9\nhw.lcd.width=1080\nhw.lcd.height=2424\nimage.sysdir.1=system-images/android-35/google_apis_playstore/arm64-v8a/\n",
      );
      expect(facts).toStrictEqual({
        model: "pixel_9",
        api: "35",
        imageTag: "google_apis_playstore",
        screen: "1080x2424",
      });

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sdk = yield* fs.makeTempDirectoryScoped({ prefix: "farm-sdk-" });
      yield* fs.makeDirectory(path.join(sdk, "system-images/android-35/google_apis/arm64-v8a"), {
        recursive: true,
      });
      const templates = yield* AndroidEmu.scanSystemImages(sdk, "agent-1");
      expect(templates.length).toBe(1);
      expect(templates[0]?.id).toBe("android-emu:35:google_apis:arm64-v8a");
    }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect(
    "F12: refuses to boot an Unavailable emulator so the same AVD is never started twice",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-emu-f12-" });
        const fake = CommandRunner.makeFake();

        const driver = yield* AndroidEmu.make(
          defaultAndroidEmuConfig({
            adb_bin: "adb",
            emulator_bin: "emulator",
            avd_home: tmp,
            crash_db_dir: tmp,
          }),
          "agent-1",
        ).pipe(
          Effect.provideService(CommandRunner.CommandRunner, fake.service),
          Effect.provideService(HostProcess.Environment, { HOME: tmp }),
        );

        const unavailableEmu: DeviceInfo = {
          id: "android-emu-Pixel_9_API_35",
          platform: "android",
          kind: "virtual",
          driver: "android-emulator",
          serial: "emulator-5586",
          model: "pixel_9",
          name: "Pixel_9_API_35",
          os_version: "35",
          class: "phone",
          state: "unavailable",
          detail: "offline",
          tags: ["emulator"],
          capabilities: NO_CAPABILITIES,
          props: { avd: "Pixel_9_API_35", adb_server_port: "5038" },
        };

        const res = yield* Effect.result(
          driver.prepare(unavailableEmu, {
            leaseId: "l-emu-1",
            holder: "alice",
            options: defaultLeaseOpts(),
          }),
        );
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure.message).toContain("refusing to boot it again");
        }
        expect(fake.detached()).toStrictEqual([]);
      }).pipe(Effect.provide(PlatformLayer)),
  );
});

describe("AndroidUsb and IosPhysical drivers", () => {
  it.effect(
    "AndroidUsb scans devices, skips emulators/network, and uninstalls lease-added apps",
    () =>
      Effect.gen(function* () {
        const adbDevices = yield* readFixture("adb_devices.txt");
        const getprop = yield* readFixture("getprop.txt");

        expect(parseGetprop(getprop).get("ro.product.model")).toBe("Pixel 9");
        expect(
          parseThirdPartyPackages("package:com.example.b\npackage:com.example.a\n"),
        ).toStrictEqual(["com.example.a", "com.example.b"]);
        expect(diffAdded(["com.example.a"], ["com.example.a", "com.example.new"])).toStrictEqual([
          "com.example.new",
        ]);

        const fake = CommandRunner.makeFake();
        fake.pushOk(adbDevices);
        fake.pushOk(getprop);
        fake.pushOk("Physical size: 1080x2400\n");
        fake.pushOk("  level: 95\n");
        // prepare: stayon, wakeup, dismiss-keyguard, pm list packages -3
        fake.pushOk("");
        fake.pushOk("");
        fake.pushOk("");
        fake.pushOk("package:com.example.existing\n");
        // release: pm list packages -3, pm uninstall, home, forward/reverse remove
        fake.pushOk("package:com.example.existing\npackage:com.example.added\n");
        fake.pushOk("Success\n");
        fake.pushOk("");
        fake.pushOk("");
        fake.pushOk("");

        const driver = yield* AndroidUsb.make({
          enabled: true,
          exclude: [],
          stop_on_release: [],
          clean_apps_on_release: true,
          network_devices: false,
          adb_bin: "adb",
        }).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

        const { devices } = yield* driver.scan;
        expect(devices.length).toBe(2);
        expect(devices[0]?.id).toBe("android-TESTANDROID01");
        expect(devices[0]?.state).toBe("ready");
        expect(devices[1]?.state).toBe("unavailable");

        yield* driver.prepare(devices[0]!, {
          leaseId: "l-usb-1",
          holder: "alice",
          options: defaultLeaseOpts(),
        });
        yield* driver.release(devices[0]!, { leaseId: "l-usb-1", stop: false });

        expect(
          fake
            .recorded()
            .some((c) => c.args.some((a) => a.includes("pm uninstall com.example.added"))),
        ).toBe(true);
      }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect(
    "IosPhysical scans devicectl, cleans apps on release, and falls back to idevicescreenshot",
    () =>
      Effect.gen(function* () {
        const devicectlList = yield* readFixture("devicectl_list.json");
        const devicectlApps = yield* readFixture("devicectl_apps.json");
        const png = syntheticPng();

        expect(parseDevicectlDevicesJson(devicectlList)?.length).toBe(3);
        expect(parseDevicectlAppsJson(devicectlApps)).toStrictEqual([
          "com.example.existing",
          "com.example.testapp",
        ]);

        const fake = CommandRunner.makeFake();
        fake.pushOk(devicectlList);
        fake.pushOk(
          JSON.stringify({
            result: { apps: [{ bundleIdentifier: "com.example.existing", internal: false }] },
          }),
        );
        fake.pushOk(devicectlApps);
        fake.pushOk("");
        // Screenshot: primary devicectl fails -> idevicescreenshot fallback returns PNG.
        fake.pushFail(1, "unknown subcommand 'capture'");
        fake.pushOk(png);
        // Both fail -> surfaces devicectl stderr.
        fake.pushFail(1, "device is locked");
        fake.pushFail(1, "idevicescreenshot not found");

        const source = yield* IosPhysical.makeCoreDeviceSource().pipe(
          Effect.provideService(CommandRunner.CommandRunner, fake.service),
        );
        const driver = yield* IosPhysical.make(
          defaultIosConfig({ clean_apps_on_release: true }),
          source,
        ).pipe(Effect.provideService(CommandRunner.CommandRunner, fake.service));

        const { devices } = yield* driver.scan;
        expect(devices.length).toBe(2);
        expect(devices[0]?.state).toBe("ready");
        expect(devices[1]?.state).toBe("unavailable");

        yield* driver.prepare(devices[0]!, {
          leaseId: "l-ios-1",
          holder: "alice",
          options: defaultLeaseOpts(),
        });
        yield* driver.release(devices[0]!, { leaseId: "l-ios-1", stop: false });
        expect(
          fake
            .recorded()
            .some((c) => c.args.includes("uninstall") && c.args.includes("com.example.testapp")),
        ).toBe(true);

        const shot = yield* driver.screenshot(devices[0]!);
        expect(Array.from(shot)).toStrictEqual(Array.from(png));
        expect(fake.recorded().some((c) => c.program === "idevicescreenshot")).toBe(true);

        const err = yield* Effect.result(driver.screenshot(devices[0]!));
        expect(err._tag).toBe("Failure");
        if (err._tag === "Failure") {
          expect(err.failure.message).toContain("device is locked");
        }
      }).pipe(Effect.provide(PlatformLayer)),
  );
});

describe("Vphone driver", () => {
  it.effect(
    "scans markers, boots via vphone-up, polls device.info RPC, screenshots, and stops",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-vphone-" });
        const vpHome = path.join(tmp, "vphone");
        const machines = path.join(tmp, "machines");
        yield* fs.makeDirectory(path.join(vpHome, "state"), { recursive: true });
        yield* fs.makeDirectory(path.join(machines, "vp-1"), { recursive: true });
        yield* fs.writeFileString(path.join(machines, "vp-1", "config.plist"), "<plist/>");
        yield* fs.writeFileString(path.join(vpHome, "state", "vp-1.port"), "18080\n");
        yield* fs.writeFileString(path.join(vpHome, "state", "vp-1.token"), "secret-tok\n");

        const devicectlList = yield* readFixture("devicectl_list.json");
        const png = syntheticPng();
        const pngBase64 = Buffer.from(png).toString("base64");

        let running = false;
        let infoCalls = 0;
        const firstInfoAttempted = yield* Deferred.make<void>();
        const rpcMethods: Array<string> = [];

        const fakeHttp = HttpClient.make((request) =>
          Effect.gen(function* () {
            const bodyText =
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : "{}";
            const parsed = JSON.parse(bodyText) as { readonly method?: string };
            const method = parsed.method ?? "";
            rpcMethods.push(method);
            if (method === "device.info") {
              infoCalls += 1;
              if (infoCalls === 1) {
                yield* Deferred.succeed(firstInfoAttempted, undefined);
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("booting", { status: 503 }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ result: { screen: "1179x2556" } }), { status: 200 }),
              );
            }
            if (method === "screen.unlock") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ result: { ok: true } }), { status: 200 }),
              );
            }
            if (method === "screen.screenshot") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ result: { data: pngBase64 } }), { status: 200 }),
              );
            }
            if (method === "device.logs") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ result: { logs: "boot ok\napp crash\n" } }), {
                  status: 200,
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
          }),
        );

        const fake = CommandRunner.makeFake();
        fake.onMatch(
          (spec) => spec.program === "/usr/bin/xcrun" && spec.args.includes("devicectl"),
          () => CommandRunner.ok(devicectlList),
        );
        fake.onMatch(
          (spec) => spec.program === "/usr/bin/pgrep",
          () => (running ? CommandRunner.ok("1234\n") : CommandRunner.fail(1)),
        );
        fake.onMatch(
          (spec) => spec.program.endsWith("/bin/vphone-up"),
          () => {
            running = true;
            return CommandRunner.ok("booted\n");
          },
        );
        fake.onMatch(
          (spec) => spec.program.endsWith("/bin/vphone-down"),
          () => {
            running = false;
            return CommandRunner.ok("stopped\n");
          },
        );

        const source = yield* IosPhysical.makeCoreDeviceSource().pipe(
          Effect.provideService(CommandRunner.CommandRunner, fake.service),
        );
        const driver = yield* Vphone.make(
          defaultIosConfig({
            real: false,
            vphone: true,
            vphone_home: vpHome,
            vphone_machines: machines,
          }),
          source,
        ).pipe(
          Effect.provideService(CommandRunner.CommandRunner, fake.service),
          Effect.provideService(HttpClient.HttpClient, fakeHttp),
          Effect.provideService(HostProcess.Environment, { HOME: tmp }),
        );

        // Initially stopped.
        const before = yield* driver.scan;
        expect(before.devices.length).toBe(1);
        expect(before.devices[0]?.state).toBe("stopped");

        // Prepare writes markers, invokes vphone-up, retries device.info after 3s, and unlocks screen.
        const prepFiber = yield* driver
          .prepare(before.devices[0]!, {
            leaseId: "l-vp-1",
            holder: "alice",
            options: defaultLeaseOpts(),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(firstInfoAttempted);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(prepFiber);

        expect(yield* fs.readFileString(path.join(vpHome, "state", "vp-1.holder"))).toBe(
          "farm:alice",
        );
        expect(rpcMethods).toContain("screen.unlock");

        // Subsequent scan refreshes markers and reports ready + screen dimensions.
        const leaseBeforeRefresh = yield* fs.readFileString(
          path.join(vpHome, "state", "vp-1.lease"),
        );
        yield* TestClock.adjust("10 seconds");
        const after = yield* driver.scan;
        expect(after.devices[0]?.state).toBe("ready");
        expect(after.devices[0]?.props.screen).toBe("1179x2556");
        const leaseAfterRefresh = yield* fs.readFileString(
          path.join(vpHome, "state", "vp-1.lease"),
        );
        expect(Number(leaseAfterRefresh)).toBeGreaterThan(Number(leaseBeforeRefresh));

        // Screenshot and logs via RPC.
        expect(Array.from(yield* driver.screenshot(after.devices[0]!))).toStrictEqual(
          Array.from(png),
        );
        expect(yield* driver.logs(after.devices[0]!, 10, "crash")).toBe("app crash\n");

        // Release with stop=true unmarks lease/holder and invokes vphone-down.
        yield* driver.release(after.devices[0]!, { leaseId: "l-vp-1", stop: true });
        expect(yield* fs.exists(path.join(vpHome, "state", "vp-1.lease"))).toBe(false);
        expect(yield* fs.exists(path.join(vpHome, "state", "vp-1.holder"))).toBe(false);
        expect(fake.recorded().some((c) => c.program.endsWith("/bin/vphone-down"))).toBe(true);
      }).pipe(Effect.provide(PlatformLayer)),
  );

  it.effect("identifies a vphone 3.x guest that CoreDevice does not list, even once stopped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "farm-vphone3-" });
      const vpHome = path.join(tmp, "vphone");
      const machines = path.join(tmp, "machines");
      yield* fs.makeDirectory(path.join(vpHome, "state"), { recursive: true });
      yield* fs.makeDirectory(path.join(machines, "ipad"), { recursive: true });
      yield* fs.writeFileString(path.join(machines, "ipad", "config.plist"), "<plist/>");
      yield* fs.writeFileString(path.join(vpHome, "state", "ipad.port"), "18081\n");

      const running = `/Bundles/3.2.0/vphone-hv --config ${machines}/ipad/config.plist`;
      let command = running;
      let model = "iPad17,1";
      let version = "27.3.1";
      const fake = CommandRunner.makeFake();
      fake.onMatch(
        (spec) => spec.program === "/usr/bin/pgrep",
        (spec) =>
          new RegExp(spec.args[1]!).test(command)
            ? CommandRunner.ok("1234\n")
            : CommandRunner.fail(1),
      );
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                result: { udid: "0000FE01-AA", model, ios_version: version },
              }),
              { status: 200 },
            ),
          ),
        ),
      );
      const driver = yield* Vphone.make(
        defaultIosConfig({
          real: false,
          vphone: true,
          vphone_home: vpHome,
          vphone_machines: machines,
        }),
        { list: Effect.succeed([]) },
      ).pipe(
        Effect.provideService(CommandRunner.CommandRunner, fake.service),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(HostProcess.Environment, { HOME: tmp }),
      );

      const identity = {
        model: "iPad17,1",
        os_version: "27.3.1",
        class: "tablet",
        props: { product: "iPad17,1" },
      };
      const ready = (yield* driver.scan).devices[0];
      expect(ready).toMatchObject({ ...identity, state: "ready" });
      // The guest could claim another phone's UDID, which would aim this lease's commands at that phone.
      expect(ready?.props.udid).toBeUndefined();
      command = "";
      expect((yield* driver.scan).devices[0]).toMatchObject({ ...identity, state: "stopped" });

      // An update is still known once the guest stops, even when it could not be saved.
      const infoFile = path.join(vpHome, "state", "ipad.info");
      yield* fs.remove(infoFile);
      yield* fs.makeDirectory(infoFile);
      command = running;
      model = "iPad Pro";
      version = "27.4";
      const updated = { model, os_version: version, class: "tablet" };
      expect((yield* driver.scan).devices[0]).toMatchObject({ ...updated, state: "ready" });
      command = "";
      expect((yield* driver.scan).devices[0]).toMatchObject({ ...updated, state: "stopped" });

      // A new guest under the same name does not inherit the old one's identity.
      yield* fs.rename(path.join(machines, "ipad"), path.join(tmp, "old-ipad"));
      yield* fs.makeDirectory(path.join(machines, "ipad"));
      yield* fs.writeFileString(path.join(machines, "ipad", "config.plist"), "<plist/>");
      expect((yield* driver.scan).devices[0]).toMatchObject({
        model: "vphone",
        os_version: "",
        state: "stopped",
      });
    }).pipe(Effect.provide(PlatformLayer)),
  );
});
