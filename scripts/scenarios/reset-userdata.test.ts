import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DEFAULT_DESKTOP_CONTENT_SIZE, RESET_WINDOW } from "./desktop-main.ts";
import { createUserdataResetter } from "./reset-userdata.ts";

describe("createUserdataResetter", () => {
  it.effect(
    "removes client settings, connection catalog files, and legacy saved environments while restoring drifted server settings",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-reset-userdata-" });
        const userdata = path.join(home, "userdata");
        yield* fs.makeDirectory(userdata, { recursive: true });

        const baseline = JSON.stringify({ defaultRuntimeMode: "full-access" });
        const settingsPath = path.join(userdata, "settings.json");
        yield* fs.writeFileString(settingsPath, baseline);
        yield* fs.writeFileString(path.join(userdata, "client-settings.json"), '{"language":"de"}');
        yield* fs.writeFileString(path.join(userdata, "connection-catalog.json"), '{"version":1}');
        yield* fs.writeFileString(
          path.join(userdata, "connection-catalog.json.abc.undecryptable"),
          "corrupt",
        );
        yield* fs.writeFileString(path.join(userdata, "saved-environments.json"), '{"records":[]}');
        yield* fs.writeFileString(path.join(userdata, "statev2.sqlite"), "keep");

        const reset = createUserdataResetter(home);
        yield* reset();

        expect(yield* fs.exists(path.join(userdata, "client-settings.json"))).toBe(false);
        expect(yield* fs.exists(path.join(userdata, "connection-catalog.json"))).toBe(false);
        expect(
          yield* fs.exists(path.join(userdata, "connection-catalog.json.abc.undecryptable")),
        ).toBe(false);
        expect(yield* fs.exists(path.join(userdata, "saved-environments.json"))).toBe(false);
        expect(yield* fs.exists(path.join(userdata, "statev2.sqlite"))).toBe(true);
        expect(yield* fs.readFileString(settingsPath)).toBe(baseline);

        // Simulate a crashed scenario mutating server settings and pairing a remote environment.
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({ defaultRuntimeMode: "approval-required" }),
        );
        yield* fs.writeFileString(path.join(userdata, "connection-catalog.json"), '{"version":1}');

        yield* reset();

        expect(yield* fs.exists(path.join(userdata, "connection-catalog.json"))).toBe(false);
        expect(yield* fs.readFileString(settingsPath)).toBe(baseline);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not rewrite server settings when unchanged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-reset-userdata-noop-" });
      const userdata = path.join(home, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });

      const settingsPath = path.join(userdata, "settings.json");
      yield* fs.writeFileString(settingsPath, '{"defaultRuntimeMode":"full-access"}');

      const reset = createUserdataResetter(home);
      yield* reset();
      const before = yield* fs.stat(settingsPath);
      yield* reset();
      const after = yield* fs.stat(settingsPath);

      expect(after.mtime).toEqual(before.mtime);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("removes fake CLI shims added under bin while preserving pre-installed shims", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "oni-reset-bin-" });
      const binDir = path.join(home, "bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.writeFileString(path.join(binDir, "cursor"), "#!/bin/sh\n");
      yield* fs.writeFileString(path.join(binDir, "no-model"), "#!/bin/sh\n");

      const reset = createUserdataResetter(home);
      yield* reset();

      // Simulate a scenario that crashed before cleaning up its fake CLI shims.
      yield* fs.writeFileString(path.join(binDir, "gt"), "#!/bin/sh\n");
      yield* fs.writeFileString(path.join(binDir, "gt-stub.mjs"), "export {};\n");
      yield* fs.writeFileString(path.join(binDir, "gt-env.json"), "{}");

      yield* reset();

      expect(yield* fs.exists(path.join(binDir, "cursor"))).toBe(true);
      expect(yield* fs.exists(path.join(binDir, "no-model"))).toBe(true);
      expect(yield* fs.exists(path.join(binDir, "gt"))).toBe(false);
      expect(yield* fs.exists(path.join(binDir, "gt-stub.mjs"))).toBe(false);
      expect(yield* fs.exists(path.join(binDir, "gt-env.json"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("RESET_WINDOW", () => {
  it("clears native UI queues, resets theme/zoom/fullscreen/size, unloads, and clears storage", async () => {
    const calls: Array<string> = [];
    const fakeTheme = { themeSource: "dark" as string };
    let fullScreen = true;
    let size: [number, number] = [900, 600];
    const fakeWindow = {
      isDestroyed: () => false,
      isFullScreen: () => fullScreen,
      setFullScreen: (value: boolean) => {
        fullScreen = value;
        calls.push(`setFullScreen:${value}`);
      },
      getContentSize: () => size,
      setContentSize: (width: number, height: number) => {
        size = [width, height];
        calls.push(`setContentSize:${width}x${height}`);
      },
      loadURL: async (url: string) => {
        calls.push(`loadURL:${url}`);
      },
      webContents: {
        executeJavaScript: async (script: string) => {
          calls.push(`exec:${script}`);
        },
        setZoomFactor: (factor: number) => {
          calls.push(`setZoomFactor:${factor}`);
        },
        session: {
          clearStorageData: async (options: { storages: ReadonlyArray<string> }) => {
            calls.push(`clearStorageData:${options.storages.join(",")}`);
          },
        },
      },
    };
    const fakeProcess = {
      mainModule: {
        require: (id: string) => {
          expect(id).toBe("electron");
          return {
            BrowserWindow: { getAllWindows: () => [fakeWindow] },
            nativeTheme: fakeTheme,
          };
        },
      },
    };
    const fakeGlobal: Record<string, unknown> = {
      __e2eMenus: [{ menu: {} }],
      __e2eMessageBoxes: [{ message: "leftover" }],
      __e2eFolders: ["/tmp/leftover"],
    };

    // Execute RESET_WINDOW against fake Electron handles to verify every isolation step runs in order.
    const run = new Function("process", "globalThis", `return ${RESET_WINDOW};`) as (
      proc: typeof fakeProcess,
      globalObj: typeof fakeGlobal,
    ) => Promise<boolean>;

    expect(await run(fakeProcess, fakeGlobal)).toBe(true);
    expect(fakeGlobal.__e2eMenus).toEqual([]);
    expect(fakeGlobal.__e2eMessageBoxes).toEqual([]);
    expect(fakeGlobal.__e2eFolders).toEqual([]);
    expect(fakeTheme.themeSource).toBe("system");
    expect(fullScreen).toBe(false);
    expect(size).toEqual([DEFAULT_DESKTOP_CONTENT_SIZE.width, DEFAULT_DESKTOP_CONTENT_SIZE.height]);
    expect(calls[0]).toContain("setClientSettings({})");
    expect(calls[0]).toContain("setTheme?.('system')");
    expect(calls.slice(1)).toEqual([
      "setZoomFactor:1",
      "setFullScreen:false",
      `setContentSize:${DEFAULT_DESKTOP_CONTENT_SIZE.width}x${DEFAULT_DESKTOP_CONTENT_SIZE.height}`,
      "loadURL:about:blank",
      "clearStorageData:localstorage,indexdb",
    ]);
  });
});
