import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ConfigStore from "../../src/client/ConfigStore.ts";

const makeTokenCommandSpawner = (stdout: string, exitCode = 0) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args =
        command._tag === "StandardCommand"
          ? command.args.map((a) => (typeof a === "string" ? a : Redacted.value(a)))
          : [];
      const text = args.length > 0 ? stdout : "";
      const bytes = new TextEncoder().encode(text);
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(777),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: bytes.length > 0 ? Stream.make(bytes) : Stream.empty,
          stderr: Stream.empty,
          all: bytes.length > 0 ? Stream.make(bytes) : Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    }),
  );

describe("ConfigStore pure parsing, masking, and CRUD", () => {
  it("roundtrips multi-hub and legacy config through TOML and masks plaintext tokens", () => {
    const model: ConfigStore.FarmConfigModel = {
      current: "office",
      hub: "https://legacy.ts.net",
      token: "legacy-secret",
      theme: "dark",
      refresh_secs: 5,
      default_minutes: 45,
      hubs: {
        office: {
          url: "https://office.ts.net",
          token: "office-secret",
          label: "HQ Lab",
        },
        ci: {
          url: "https://ci.ts.net",
          token_file: "~/.config/farm/ci.token",
          token_command: ["op", "read", "op://farm/ci/token"],
        },
      },
    };

    const rendered = ConfigStore.stringifyFarmConfig(model);
    expect(Result.isSuccess(rendered)).toBe(true);
    if (Result.isSuccess(rendered)) {
      const parsed = ConfigStore.parseFarmConfig(rendered.success);
      expect(Result.isSuccess(parsed)).toBe(true);
      if (Result.isSuccess(parsed)) {
        expect(parsed.success).toStrictEqual(model);
      }
    }

    const masked = ConfigStore.maskedConfigJson(model);
    expect(masked.token).toBe("***");
    const maskedHubs = masked.hubs as Record<string, Record<string, unknown>>;
    expect(maskedHubs.office?.token).toBe("***");
    expect(maskedHubs.ci?.token).toBeUndefined();
    expect(maskedHubs.ci?.token_file).toBe("~/.config/farm/ci.token");
    expect(ConfigStore.activeProfileName(model)).toBe("office");
  });

  it("validates profile names and config keys cleanly", () => {
    const badName = ConfigStore.applyJoinHub(ConfigStore.EMPTY_FARM_CONFIG, {
      url: "https://office.ts.net",
      name: "local",
    });
    expect(Result.isFailure(badName)).toBe(true);

    const badKey = ConfigStore.applySetConfig(ConfigStore.EMPTY_FARM_CONFIG, "bogus", "1");
    expect(Result.isFailure(badKey)).toBe(true);

    const badInt = ConfigStore.applySetConfig(ConfigStore.EMPTY_FARM_CONFIG, "refresh_secs", "0");
    expect(Result.isFailure(badInt)).toBe(true);
  });
});

describe("ConfigStore service persistence and token resolution", () => {
  it.effect(
    "persists config atomically with mode 0600 and performs join/use/set/unset/leave CRUD",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "farm-cfg-" });
        const xdg = path.join(dir, "xdg");

        const baseEnv = { XDG_CONFIG_HOME: xdg, HOME: dir };
        const storeLayer = ConfigStore.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              Path.layer,
              makeTokenCommandSpawner("cmd-secret-99\n"),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const store = yield* ConfigStore.ConfigStore;
          const empty = yield* store.load;
          expect(empty).toStrictEqual(ConfigStore.EMPTY_FARM_CONFIG);

          const joined = yield* store.joinHub({
            url: "https://lab.example.ts.net/",
            token: "secret-1",
            label: "Lab",
          });
          expect(joined.name).toBe("lab");
          expect(joined.config.current).toBe("lab");
          expect(joined.config.hubs.lab?.url).toBe("https://lab.example.ts.net");

          const stat = yield* fs.stat(joined.path);
          const platform = yield* HostProcess.Platform;
          if (platform !== "win32") {
            expect(stat.mode & 0o777).toBe(0o600);
          }

          const added = yield* store.addHub({
            url: "https://staging.example.ts.net",
            name: "staging",
            noUse: true,
          });
          expect(added.config.current).toBe("lab");

          const switched = yield* store.useHub("staging");
          expect(switched.config.current).toBe("staging");

          const setRes = yield* store.set("theme", "nord");
          expect(setRes.config.theme).toBe("nord");

          const unsetRes = yield* store.unset("theme");
          expect(unsetRes.config.theme).toBeUndefined();

          const left = yield* store.leaveHub({ name: "staging", remove: true });
          expect(left.removed).toBe("staging");
          expect(left.config.current).toBe("local");
          expect(left.config.hubs.staging).toBeUndefined();
        }).pipe(
          Effect.provide(storeLayer),
          Effect.provideService(HostProcess.Environment, baseEnv),
          Effect.provideService(HostProcess.HomeDirectory, dir),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer))),
  );

  it.effect(
    "resolves profile tokens in order: token > token_file (with expansion) > token_command",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "farm-tok-" });
        const credDir = path.join(dir, "creds");
        yield* fs.makeDirectory(credDir, { recursive: true });
        yield* fs.writeFileString(path.join(credDir, "hub.tok"), "  file-secret-42 \n");

        const storeLayer = ConfigStore.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              Path.layer,
              makeTokenCommandSpawner("cmd-secret-77\n"),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const store = yield* ConfigStore.ConfigStore;

          const direct = yield* store.resolveProfileToken({
            url: "https://a.ts.net",
            token: "inline-tok",
            token_file: "${CREDENTIALS_DIRECTORY}/hub.tok",
          });
          expect(direct).toBe("inline-tok");

          const fromFile = yield* store.resolveProfileToken({
            url: "https://a.ts.net",
            token_file: "${CREDENTIALS_DIRECTORY}/hub.tok",
            token_command: ["print-tok", "arg"],
          });
          expect(fromFile).toBe("file-secret-42");

          const fromCmd = yield* store.resolveProfileToken({
            url: "https://a.ts.net",
            token_file: "~/does-not-exist.tok",
            token_command: ["print-tok", "arg"],
          });
          expect(fromCmd).toBe("cmd-secret-77");
        }).pipe(
          Effect.provide(storeLayer),
          Effect.provideService(HostProcess.Environment, {
            HOME: dir,
            CREDENTIALS_DIRECTORY: credDir,
          }),
          Effect.provideService(HostProcess.HomeDirectory, dir),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer))),
  );
});
