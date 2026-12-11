import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@onicode/shared/HostProcess";

import {
  environmentView,
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

// Effect's spawner extends the real process.env, so these cases set it and return what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([
    { value: "~/.account", tail: ".account" },
    { value: "~\\.account\\work", tail: ".account\\work" },
  ])("expands configured provider homes set to $value", ({ value, tail }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "GROK_HOME", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        GROK_HOME: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("keeps reading host variables it does not set", () =>
    Effect.gen(function* () {
      const host: NodeJS.ProcessEnv = { PATH: "/bin" };
      const environment = yield* mergeProviderInstanceEnvironment(
        [{ name: "CUSTOM_VALUE", value: "1", sensitive: false }],
        host,
      );
      // The desktop's shell snapshot reaches the host after drivers are built.
      host.PATH = "/opt/bin:/bin";
      host.NODE_EXTRA_CA_CERTS = "/etc/ca.pem";
      expect({ ...environment }).toEqual({
        PATH: "/opt/bin:/bin",
        NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
        CUSTOM_VALUE: "1",
      });
      expect(host).toEqual({ PATH: "/opt/bin:/bin", NODE_EXTRA_CA_CERTS: "/etc/ca.pem" });
    }),
  );

  it.effect("keeps reading an AppImage host's variables, without the mount's paths", () =>
    Effect.gen(function* () {
      const host: NodeJS.ProcessEnv = { APPDIR: "/tmp/.mount_Onicod", PATH: "/bin" };
      const environment = yield* mergeProviderInstanceEnvironment(undefined, host);
      host.PATH = "/tmp/.mount_Onicod/usr/bin:/opt/bin:/bin";
      expect({ ...environment }).toEqual({ PATH: "/opt/bin:/bin" });
    }),
  );

  it.effect(
    "overrides inherited environment values, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  const appDir = "/tmp/.mount_Onicod-XXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "keeping a lone current-directory entry",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib:`,
      keptLibraryPath: ":",
    },
    {
      label: "when mount entries contain redundant separators or dot segments",
      environment: undefined,
      libraryPath: `/tmp/./.mount_Onicod-XXXX//usr/./lib;/tmp/link/../.mount_Onicod-XXXX/lib;${appDir}/../../opt/lib`,
      keptLibraryPath: `/tmp/link/../.mount_Onicod-XXXX/lib:${appDir}/../../opt/lib`,
    },
  ])(
    "drops the AppImage runtime from the inherited environment $label",
    ({ environment, libraryPath, keptLibraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/Onicode.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/Onicode.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect("APPIMAGE" in merged).toBe(true);
        expect(Object.hasOwn(merged, "APPIMAGE")).toBe(true);
        expect(merged.APPIMAGE).toBeUndefined();
        expect({ ...merged }).toEqual({
          PATH: ":/usr/bin",
          LD_LIBRARY_PATH: keptLibraryPath,
          XDG_DATA_DIRS: "/usr/share",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.live("keeps the AppImage runtime out of a spawn that extends the server's environment", () =>
    Effect.gen(function* () {
      const runtime = {
        APPIMAGE: "/home/ada/Onicode.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/Onicode.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)))`,
          ],
          { env: yield* mergeProviderInstanceEnvironment(undefined), extendEnv: true },
        ),
      );

      expect(JSON.parse(seen)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps unresolved secrets out of a spawn that extends the server's environment", () =>
    Effect.gen(function* () {
      const secretKey = "ONICODE_TEST_UNRESOLVED_SECRET_KEY";
      const lateSecretKey = "ONICODE_TEST_LATE_UNRESOLVED_SECRET_KEY";
      const keys = [secretKey, lateSecretKey];
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          replaceServerEnv({
            [secretKey]: "inherited-secret",
            [lateSecretKey]: undefined,
          }),
        ),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const env = yield* mergeProviderInstanceEnvironment([
        {
          name: secretKey,
          value: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/Test/credential",
          },
          sensitive: true,
        },
        {
          name: lateSecretKey,
          value: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/Test/late",
          },
          sensitive: true,
        },
      ]);
      // A desktop shell snapshot arriving later still must not leak back through extendEnv.
      replaceServerEnv({ [lateSecretKey]: "late-inherited-secret" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)))`,
          ],
          { env, extendEnv: true },
        ),
      );

      expect(JSON.parse(seen)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "emits explicit undefined for mixed-case base spellings of an unresolved secret on Windows",
    () =>
      Effect.gen(function* () {
        const host: NodeJS.ProcessEnv = { OpenAI_Api_Key: "inherited", PATH: "C:\\bin" };
        const merged = yield* mergeProviderInstanceEnvironment(
          [
            {
              name: "openai_api_key",
              value: {
                provider: SecretProviderId.make("personal"),
                reference: "op://Private/OpenAI/credential",
              },
              sensitive: true,
            },
          ],
          host,
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

        expect(merged.OpenAI_Api_Key).toBeUndefined();
        expect(merged.OPENAI_API_KEY).toBeUndefined();
        expect(Object.entries(merged)).toEqual([
          ["OpenAI_Api_Key", undefined],
          ["PATH", "C:\\bin"],
          ["OPENAI_API_KEY", undefined],
        ]);
        expect({ ...merged }).toEqual({ PATH: "C:\\bin" });
      }),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Https_Proxy", value: "http://gateway", sensitive: false }],
          { HTTPS_PROXY: "http://mine", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ CODEX_HOME: "/home/ada/corp" });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({ HTTPS_PROXY: "http://gateway", PATH: "/bin" });
      expect(yield* merge("linux")).toEqual({
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        PATH: "/bin",
      });
    }),
  );

  it("replaces every host spelling of a name a view writes or deletes on Windows", () => {
    const host: NodeJS.ProcessEnv = { Path: "C:\\bin", Temp: "C:\\tmp" };
    const view = environmentView(host, "win32");
    view.PATH = "C:\\tools";
    delete view.TEMP;
    Object.defineProperty(view, "Extra", {
      value: "1",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect({ ...view }).toEqual({ PATH: "C:\\tools", Extra: "1" });
    expect([view.Path, view.extra, "temp" in view]).toEqual(["C:\\tools", "1", false]);
    expect([view.toString, "toString" in view, Object.hasOwn(view, "constructor")]).toEqual([
      undefined,
      false,
      false,
    ]);
    expect(host).toEqual({ Path: "C:\\bin", Temp: "C:\\tmp" });
  });
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "appends them after the user's entries",
      path: "/usr/bin",
      expected: "/usr/bin:/home/ada/.local/bin",
    },
    {
      label: "keeps an entry the user already has",
      path: "/home/ada/.local/bin/:/usr/bin",
      expected: "/home/ada/.local/bin/:/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: ":/home/ada/.local/bin" },
    {
      label: "follows the instance's HOME, where its installer writes",
      path: "/usr/bin",
      home: "/srv/work",
      expected: "/usr/bin:/srv/work/.local/bin",
    },
  ])("puts vendor CLI install folders on PATH: $label", ({ path, home, expected }) =>
    Effect.gen(function* () {
      const env = home === undefined ? { PATH: path } : { PATH: path, HOME: home };
      expect((yield* withVendorCliInstallPath(env)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("puts each Windows vendor CLI install folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          Path: "C:\\Windows;c:\\users\\ada\\.local\\bin",
          USERPROFILE: "C:\\Users\\ada",
          LOCALAPPDATA: "D:\\Local",
        }),
      ).toEqual({
        Path: "C:\\Windows;c:\\users\\ada\\.local\\bin;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin",
        USERPROFILE: "C:\\Users\\ada",
        LOCALAPPDATA: "D:\\Local",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});
