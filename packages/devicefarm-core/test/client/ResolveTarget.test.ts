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
import * as ResolveTarget from "../../src/client/ResolveTarget.ts";

const makeSpawnerLayer = (tokenStdout: string) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args =
        command._tag === "StandardCommand"
          ? command.args.map((a) => (typeof a === "string" ? a : Redacted.value(a)))
          : [];
      const text = args.includes("secret-cmd") ? tokenStdout : "";
      const bytes = new TextEncoder().encode(text);
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4242),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(bytes),
          stderr: Stream.empty,
          all: Stream.make(bytes),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    }),
  );

describe("ResolveTarget.resolveTargetPure", () => {
  const multiConfig: ConfigStore.FarmConfigModel = {
    current: "office",
    hubs: {
      office: { url: "https://office.ts.net/", token: "tok-office" },
      staging: { url: "https://staging.ts.net", token: "tok-staging" },
      loopback: { url: "http://127.0.0.1:9999" },
    },
    hub: "https://legacy.ts.net",
    token: "tok-legacy",
  };

  it("prioritizes --local over every other flag, env, and config source", () => {
    const res = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      localFlag: true,
      hubFlag: "https://flag.ts.net",
      profileFlag: "staging",
      envHub: "https://env.ts.net",
      localUrl: "http://127.0.0.1:57380/",
      localToken: "tok-local",
    });
    expect(Result.isSuccess(res)).toBe(true);
    if (Result.isSuccess(res)) {
      expect(res.success).toStrictEqual({
        name: "local",
        url: "http://127.0.0.1:57380",
        token: "tok-local",
        source: "local",
        useLocal: true,
      });
    }
  });

  it("distinguishes --hub ('flag') from FARM_HUB ('env') and matches profile tokens", () => {
    const fromFlag = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      hubFlag: "https://office.ts.net",
      envHub: "https://env.ts.net",
    });
    expect(Result.isSuccess(fromFlag)).toBe(true);
    if (Result.isSuccess(fromFlag)) {
      expect(fromFlag.success).toStrictEqual({
        name: "office",
        url: "https://office.ts.net",
        token: "tok-office",
        source: "flag",
        useLocal: false,
      });
    }

    const fromEnv = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      envHub: "https://custom.example.com:8443/",
      envToken: "tok-env",
    });
    expect(Result.isSuccess(fromEnv)).toBe(true);
    if (Result.isSuccess(fromEnv)) {
      expect(fromEnv.success).toStrictEqual({
        name: "custom",
        url: "https://custom.example.com:8443",
        token: "tok-env",
        source: "env",
        useLocal: false,
      });
    }
  });

  it("falls back to local.token only for loopback URLs when no profile token exists", () => {
    const loopback = ResolveTarget.resolveTargetPure({
      config: ConfigStore.EMPTY_FARM_CONFIG,
      hubFlag: "http://127.0.0.1:8780",
      localToken: "tok-local",
    });
    expect(Result.isSuccess(loopback)).toBe(true);
    if (Result.isSuccess(loopback)) {
      expect(loopback.success.token).toBe("tok-local");
    }

    const remote = ResolveTarget.resolveTargetPure({
      config: ConfigStore.EMPTY_FARM_CONFIG,
      hubFlag: "https://remote.example.com",
      localToken: "tok-local",
    });
    expect(Result.isSuccess(remote)).toBe(true);
    if (Result.isSuccess(remote)) {
      expect(remote.success.token).toBeUndefined();
    }
  });

  it("resolves --profile / FARM_PROFILE, including reserved 'local' and unknown errors", () => {
    const fromProfile = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      profileFlag: "staging",
    });
    expect(Result.isSuccess(fromProfile)).toBe(true);
    if (Result.isSuccess(fromProfile)) {
      expect(fromProfile.success).toStrictEqual({
        name: "staging",
        url: "https://staging.ts.net",
        token: "tok-staging",
        source: "profile",
        useLocal: false,
      });
    }

    const localProfile = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      envProfile: "LOCAL",
      localUrl: "http://127.0.0.1:57380",
      localToken: "tok-local",
    });
    expect(Result.isSuccess(localProfile)).toBe(true);
    if (Result.isSuccess(localProfile)) {
      expect(localProfile.success.source).toBe("local");
      expect(localProfile.success.useLocal).toBe(true);
    }

    const unknown = ResolveTarget.resolveTargetPure({
      config: multiConfig,
      profileFlag: "missing",
    });
    expect(Result.isFailure(unknown)).toBe(true);
    if (Result.isFailure(unknown)) {
      expect(unknown.failure.message).toContain("unknown hub profile `missing`");
    }
  });

  it("falls through config.current -> legacy config.hub -> local daemon", () => {
    const fromCurrent = ResolveTarget.resolveTargetPure({ config: multiConfig });
    expect(Result.isSuccess(fromCurrent)).toBe(true);
    if (Result.isSuccess(fromCurrent)) {
      expect(fromCurrent.success.source).toBe("profile");
      expect(fromCurrent.success.name).toBe("office");
    }

    const legacyCfg: ConfigStore.FarmConfigModel = {
      hubs: {},
      hub: "https://legacy.example.com/",
      token: "tok-legacy",
    };
    const fromLegacy = ResolveTarget.resolveTargetPure({ config: legacyCfg });
    expect(Result.isSuccess(fromLegacy)).toBe(true);
    if (Result.isSuccess(fromLegacy)) {
      expect(fromLegacy.success).toStrictEqual({
        name: "legacy",
        url: "https://legacy.example.com",
        token: "tok-legacy",
        source: "legacy",
        useLocal: false,
      });
    }

    const fromLocal = ResolveTarget.resolveTargetPure({
      config: ConfigStore.EMPTY_FARM_CONFIG,
      localUrl: "http://127.0.0.1:5000",
      localToken: "tok-local",
    });
    expect(Result.isSuccess(fromLocal)).toBe(true);
    if (Result.isSuccess(fromLocal)) {
      expect(fromLocal.success.source).toBe("local");
      expect(fromLocal.success.useLocal).toBe(true);
      expect(fromLocal.success.url).toBe("http://127.0.0.1:5000");
    }
  });

  it("rejects invalid hub URLs cleanly", () => {
    const res = ResolveTarget.resolveTargetPure({
      config: ConfigStore.EMPTY_FARM_CONFIG,
      hubFlag: "ftp://bad.example.com",
    });
    expect(Result.isFailure(res)).toBe(true);
  });
});

describe("ResolveTarget.resolveTarget (effectful)", () => {
  it.effect("reads config.toml, token_command, and local state from isolated paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "farm-resolve-" });
      const cfgPath = path.join(dir, "config.toml");
      const localDir = path.join(dir, "local");
      yield* fs.makeDirectory(localDir, { recursive: true });
      yield* fs.writeFileString(path.join(localDir, "local.url"), "http://127.0.0.1:55111\n");
      yield* fs.writeFileString(path.join(localDir, "local.token"), "local-secret\n");
      yield* fs.writeFileString(
        cfgPath,
        [
          'current = "corp"',
          "[hubs.corp]",
          'url = "https://corp.ts.net"',
          'token_command = ["echo", "secret-cmd"]',
          "",
        ].join("\n"),
      );

      const resolved = yield* ResolveTarget.resolveTarget({
        configPath: cfgPath,
        localDir,
      });
      expect(resolved).toStrictEqual({
        name: "corp",
        url: "https://corp.ts.net",
        token: "cmd-token-123",
        source: "profile",
        useLocal: false,
      });
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        Layer.mergeAll(NodeFileSystem.layer, Path.layer, makeSpawnerLayer("cmd-token-123\n")),
      ),
    ),
  );
});
