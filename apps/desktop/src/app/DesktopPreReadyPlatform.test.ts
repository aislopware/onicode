import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  getUserDefaultMock,
  removeUserDefaultMock,
  setUserDefaultMock,
  mkdirSyncMock,
  writeFileSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  linkSyncMock,
  unlinkSyncMock,
  symlinkSyncMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  getUserDefaultMock: vi.fn(),
  removeUserDefaultMock: vi.fn(),
  setUserDefaultMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  linkSyncMock: vi.fn(),
  unlinkSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_Oni/resources/app.asar",
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
    removeUserDefault: removeUserDefaultMock,
    setUserDefault: setUserDefaultMock,
  },
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  existsSync: () => false,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  copyFileSync: copyFileSyncMock,
  linkSync: linkSyncMock,
  unlinkSync: unlinkSyncMock,
  symlinkSync: symlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    getUserDefaultMock.mockReset();
    removeUserDefaultMock.mockReset();
    setUserDefaultMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    linkSyncMock.mockReset();
    unlinkSyncMock.mockReset();
    symlinkSyncMock.mockReset();
  });

  it.effect("persists Linux scaling synchronously across relaunches and settings rewrites", () => {
    vi.stubEnv("ONICODE_HOME", "/isolated");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    const settingsPath = "/isolated/userdata/desktop-settings.json";
    const files = new Map([[settingsPath, "{}"]]);
    const commandLine = new Map<string, string>();
    readFileSyncMock.mockImplementation((path: string) => {
      const contents = files.get(path);
      if (contents === undefined) throw new Error("ENOENT");
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string) => {
      files.set(path, contents);
    });
    hasSwitchMock.mockImplementation((name: string) => commandLine.has(name));
    getSwitchValueMock.mockImplementation((name: string) => commandLine.get(name) ?? "");
    appendSwitchMock.mockImplementation((name: string, value: string) => {
      commandLine.set(name, value);
    });
    const launch = Effect.gen(function* () {
      const startup = Promise.resolve().then(() => commandLine.get("force-device-scale-factor"));
      yield* DesktopPreReadyPlatform.make;
      return yield* Effect.promise(() => startup);
    });

    return Effect.gen(function* () {
      for (const explicitScale of ["1.75", "1"]) {
        commandLine.clear();
        commandLine.set("force-device-scale-factor", explicitScale);
        appendSwitchMock.mockClear();
        assert.equal(yield* launch, explicitScale);
        assert.isFalse(
          appendSwitchMock.mock.calls.some(([name]) => name === "force-device-scale-factor"),
        );

        // The settings service discards fields it does not own when rewriting its document.
        files.set(settingsPath, JSON.stringify({ linuxPasswordStore: "basic" }));
        commandLine.clear();
        assert.equal(yield* launch, explicitScale);
      }
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  });

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "onicode.desktop";
    let desktopEntry = previousEntry;
    let iconInstalled = false;
    let handler: string | undefined;
    const iconSource = "/tmp/.mount_Oni/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/dev.onicode.Onicode.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path === "/xdg/applications/dev.onicode.Onicode.desktop") desktopEntry = String(contents);
      if (path === "/xdg/dev.onicode.Onicode/open-url") handler = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
          handler,
        }));
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
              }),
            ),
          ),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "dev.onicode.Onicode.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/xdg/dev.onicode.Onicode/open-url %U");
        assert.include(identity.handler ?? "", "app='/Applications/current.AppImage'");
        assert.include(identity.desktopEntry ?? "", "Name=Onicode");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/onicode;");
        assert.include(
          identity.desktopEntry ?? "",
          "Icon=/xdg/icons/dev.onicode.Onicode.desktop.png",
        );
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([
    { relaunchedByUpdater: "true", migrated: true },
    { relaunchedByUpdater: "", migrated: false },
  ])(
    "moves an updated AppImage to its version-free name (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, migrated }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      vi.stubEnv("APPIMAGE", "/Apps/Onicode-0.16.0.AppImage");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/dev.onicode.Onicode.desktop";
      const files = new Map([[entryPath, "Exec=/Apps/Onicode-0.15.0-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Apps/Onicode-0.16.0.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
          );
          const appImage = migrated ? "/Apps/Onicode.AppImage" : "/Apps/Onicode-0.16.0.AppImage";
          assert.deepEqual(
            linkSyncMock.mock.calls,
            migrated ? [["/Apps/Onicode-0.16.0.AppImage", "/Apps/Onicode.AppImage"]] : [],
          );
          assert.deepEqual(
            unlinkSyncMock.mock.calls,
            migrated ? [["/Apps/Onicode-0.16.0.AppImage"]] : [],
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            migrated ? [["Onicode.AppImage", "/Apps/Onicode-0.15.0-x86_64.AppImage"]] : [],
          );
          // @effect-diagnostics-next-line processEnvInEffect:off
          assert.equal(process.env.APPIMAGE, appImage);
          assert.include(files.get(entryPath), "Exec=/xdg/dev.onicode.Onicode/open-url %U");
          assert.include(files.get("/xdg/dev.onicode.Onicode/open-url"), `app='${appImage}'`);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("points the early portal entry at a configured distribution launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                ONICODE_DESKTOP_LAUNCHER_PATH: " /opt/Oni Code/onicode ",
              }),
            ),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(
          ([path]) => path === "/xdg/applications/dev.onicode.Onicode.desktop",
        )?.[1];
        assert.include(entry, 'Exec="/opt/Oni Code/onicode" %U');
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect("acquires a synchronous pre-ready layer before a later asynchronous layer", () =>
    Effect.gen(function* () {
      class LaterLayer extends Context.Service<LaterLayer, { readonly ready: true }>()(
        "@onicode/desktop/app/DesktopPreReadyPlatform.test/LaterLayer",
      ) {}

      const events: Array<string> = [];
      registerSchemesMock.mockImplementation(() => {
        events.push("pre-ready");
      });

      const layerPreReady = DesktopPreReadyPlatform.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      );

      const layerLaterLayer = Layer.effect(
        LaterLayer,
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.map(() => {
            events.push("later");
            return { ready: true as const };
          }),
        ),
      );

      const layerRuntime = layerLaterLayer.pipe(
        Layer.flatMap((laterContext) => Layer.succeedContext(laterContext)),
        Layer.provideMerge(layerPreReady),
      );

      const result = yield* Effect.all({
        later: LaterLayer,
        preReady: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions,
      }).pipe(Effect.provide(layerRuntime));

      assert.deepEqual(result, {
        later: { ready: true },
        preReady: {
          linux: null,
          linuxPasswordStoreCommandLine: null,
        },
      });
      assert.deepEqual(events, ["pre-ready", "later"]);
      assert.equal(registerSchemesMock.mock.calls.length, 1);
      assert.deepEqual(appendSwitchMock.mock.calls, [
        ["disable-features", "VSyncAlignedPresentationForScrolling"],
        ["force-fieldtrials", "WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/"],
      ]);
      assert.equal(setDesktopNameMock.mock.calls.length, 0);
    }),
  );

  it.effect.each([
    { system: "", overlay: true },
    { system: "Automatic", overlay: true },
    { system: "WhenScrolling", overlay: true },
    { system: "Always", overlay: false },
  ])("overlays macOS scrollbars unless the system setting is Always: $system", (row) =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      removeUserDefaultMock.mockImplementation(() => {
        events.push("remove");
      });
      getUserDefaultMock.mockImplementation(() => {
        events.push("read");
        return row.system;
      });

      yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions.pipe(
        Effect.provide(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
          ),
        ),
      );

      assert.deepEqual(events, ["remove", "read"]);
      assert.deepEqual(
        setUserDefaultMock.mock.calls,
        row.overlay ? [["AppleShowScrollBars", "string", "WhenScrolling"]] : [],
      );
    }),
  );
});
