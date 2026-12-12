import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { cliArchiveTarCommand } from "@onicode/shared/cliRelease";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import serverPackage from "../../package.json" with { type: "json" };
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as BunBinary from "./bunBinary.ts";

const platform = HostProcess.Platform.defaultValue();
const executableName = platform === "win32" ? "bun.exe" : "bun";

/** An npm-shaped tarball (`package/bin/bun`) built with the same tar the install unpacks with. */
const makeHarness = Effect.fn("test.makeBunBinary")(function* (
  options: {
    readonly corrupt?: "first" | "always";
    readonly unsupported?: boolean;
    readonly environment?: Readonly<Record<string, string>>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-binary-test-" });
  const source = path.join(baseDir, "source");
  yield* fs.makeDirectory(path.join(source, "package", "bin"), { recursive: true });
  yield* fs.writeFileString(path.join(source, "package", "bin", executableName), "bun", {
    mode: 0o755,
  });
  yield* fs.writeFileString(path.join(source, "package", "package.json"), "{}");
  const archivePath = path.join(baseDir, "bun.tgz");
  const tar = yield* spawner.spawn(
    ChildProcess.make(
      cliArchiveTarCommand(platform, process.env),
      ["-czf", archivePath, "-C", source, "package"],
      { shell: false },
    ),
  );
  expect(yield* tar.exitCode).toBe(0);
  const archive = yield* fs.readFile(archivePath);
  const digest = yield* Digest.Digest;
  const requests: Array<string> = [];
  const binary = yield* BunBinary.makeBunBinary({
    baseDir,
    devBinary: () => undefined,
    release: options.unsupported
      ? null
      : {
          version: "1.2.3",
          url: "https://registry.npmjs.org/@oven/bun-fixture/-/bun-fixture-1.2.3.tgz",
          bytes: archive.byteLength,
          sha256: Hex.encode(yield* digest.digest(Digest.sha256, archive).pipe(Effect.orDie)),
        },
  }).pipe(
    Effect.provideService(HostProcess.Environment, { ...options.environment }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          const body =
            options.corrupt === "always" || (options.corrupt === "first" && requests.length === 1)
              ? archive.map((byte) => byte ^ 1)
              : archive;
          return Object.defineProperty(
            HttpClientResponse.fromWeb(request, new Response(null)),
            "stream",
            { value: Stream.make(body.subarray(0, 40), body.subarray(40)) },
          );
        }),
      ),
    ),
  );
  return { binary, fs, path, installRoot: path.join(baseDir, "tools", "bun"), requests };
});

/** A directory holding a `bun` that prints `version`. */
const fakeBunDir = Effect.fn("test.fakeBunDir")(function* (version: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-on-path-" });
  yield* fs.writeFileString(path.join(dir, "bun"), `#!/bin/sh\necho ${version}\n`, {
    mode: 0o755,
  });
  return { dir, bun: path.join(dir, "bun") };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("bunBinary", (it) => {
  it.effect("installs the npm tarball's package/bin/bun under Onicode home", () =>
    Effect.gen(function* () {
      const { binary, fs, path, installRoot, requests } = yield* makeHarness();

      expect(yield* binary.state).toEqual({ state: "missing" });
      expect(binary.version).toBe("1.2.3");

      const executable = yield* binary.executable;

      expect(executable).toBe(path.join(installRoot, "1.2.3", "package", "bin", executableName));
      expect(yield* binary.state).toEqual({ state: "installed" });
      expect(yield* fs.readFileString(executable)).toBe("bun");
      if (platform !== "win32") expect((yield* fs.stat(executable)).mode & 0o111).not.toBe(0);
      expect(yield* binary.executable).toBe(executable);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("fails runtime_unavailable on a bad download, and the next call retries", () =>
    Effect.gen(function* () {
      const { binary, requests } = yield* makeHarness({ corrupt: "first" });

      const error = yield* binary.executable.pipe(Effect.flip);

      expect(error).toMatchObject({ code: "unavailable", reason: "runtime_unavailable" });
      expect(error.data).toHaveProperty("detail");
      yield* binary.executable;
      expect(requests).toHaveLength(2);
    }),
  );

  it.effect("names the platform when Bun has no build for it", () =>
    Effect.gen(function* () {
      const { binary, requests } = yield* makeHarness({ unsupported: true });

      const error = yield* binary.executable.pipe(Effect.flip);

      expect(error).toMatchObject({
        reason: "runtime_unavailable",
        data: { platform: expect.any(String) },
      });
      expect(requests).toEqual([]);
    }),
  );

  it.effect("prefers ONICODE_BUN_BINARY, then the dev package, and downloads neither", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-binary-test-" });
      // A bun on PATH is only a fallback for the pinned install.
      const onPath = yield* fakeBunDir(BunBinary.BUN_VERSION);
      const make = (devBinary: string | undefined) =>
        BunBinary.makeBunBinary({ baseDir, devBinary: () => devBinary }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no download expected")),
          ),
        );

      const overridden = yield* make("/dev/bun").pipe(
        Effect.provideService(HostProcess.Environment, {
          ONICODE_BUN_BINARY: " /opt/bun ",
          PATH: onPath.dir,
        }),
      );
      expect(yield* overridden.state).toEqual({ state: "installed" });
      expect(yield* overridden.executable).toBe("/opt/bun");

      const dev = yield* make("/dev/bun").pipe(
        Effect.provideService(HostProcess.Environment, { PATH: onPath.dir }),
      );
      expect(yield* dev.state).toEqual({ state: "installed" });
      expect(yield* dev.executable).toBe("/dev/bun");
    }),
  );

  it.effect(
    "installedExecutable returns undefined without triggering install when absent or removed",
    () =>
      Effect.gen(function* () {
        const { binary, fs, requests } = yield* makeHarness();

        expect(binary.installedExecutable).toBeDefined();
        expect(yield* binary.installedExecutable!).toBeUndefined();
        expect(yield* BunBinary.resolveInstalledBun(binary)).toBeUndefined();
        expect(requests).toEqual([]);
        expect(yield* binary.state).toEqual({ state: "missing" });

        const executable = yield* binary.executable;
        expect(requests).toHaveLength(1);
        expect(yield* binary.installedExecutable!).toBe(executable);

        // Removing the binary on disk must not cause installedExecutable to start a download.
        yield* fs.remove(executable);
        expect(yield* binary.installedExecutable!).toBeUndefined();
        expect(yield* BunBinary.resolveInstalledBun(binary)).toBeUndefined();
        expect(requests).toHaveLength(1);

        const unsupported = yield* makeHarness({ unsupported: true });
        expect(yield* unsupported.binary.installedExecutable!).toBeUndefined();
        expect(unsupported.requests).toEqual([]);
      }),
  );
});

// The fake `bun` on PATH is a shell script.
it.live.skipIf(platform === "win32")(
  "falls back to a new enough bun on PATH when the pinned Bun fails or has no build, and keeps it",
  () =>
    Effect.gen(function* () {
      const older = yield* fakeBunDir("0.1.0");
      const newer = yield* fakeBunDir(BunBinary.BUN_VERSION);
      const sent: Array<object> = [];
      const sink: FeatureMetrics.SentryMetricsApi = {
        count: (name, _value, { attributes }) => {
          if (name === "code_mode.runner.install") sent.push(attributes);
        },
        distribution: () => {},
      };
      const withSink = Effect.provideService(FeatureMetrics.FeatureMetricSink, sink);

      // No build for this platform: the first new enough bun in PATH order, probed once.
      const unsupported = yield* makeHarness({
        unsupported: true,
        environment: { PATH: `${older.dir}:${newer.dir}` },
      });
      expect(yield* unsupported.binary.executable.pipe(withSink)).toBe(newer.bun);
      expect(yield* unsupported.binary.executable.pipe(withSink)).toBe(newer.bun);
      expect(yield* unsupported.binary.state).toEqual({ state: "installed" });
      expect(sent).toEqual([{ outcome: "unsupported" }, { outcome: "path_fallback" }]);

      // A download that never verifies: one attempt, then the bun on PATH stays.
      const blocked = yield* makeHarness({
        corrupt: "always",
        environment: { PATH: newer.dir },
      });
      expect(yield* blocked.binary.executable).toBe(newer.bun);
      expect(yield* blocked.binary.executable).toBe(newer.bun);
      expect(blocked.requests).toHaveLength(1);

      // Only an older bun on PATH: the call fails and the next one retries the install.
      const tooOld = yield* makeHarness({
        corrupt: "first",
        environment: { PATH: older.dir },
      });
      const error = yield* tooOld.binary.executable.pipe(Effect.flip);
      expect(error).toMatchObject({
        reason: "runtime_unavailable",
        data: { detail: expect.any(String) },
      });
      expect(yield* tooOld.binary.executable).toBe(
        tooOld.path.join(tooOld.installRoot, "1.2.3", "package", "bin", executableName),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("a bun on PATH qualifies from the pinned major.minor.patch up", () => {
  expect(
    ["1.4.5", "1.4.6", "1.5.0-canary.1+abc", "2.0.0\n", "v1.10.1"].map((version) =>
      BunBinary.meetsPinnedBun(version, "1.4.5"),
    ),
  ).toEqual([true, true, true, true, true]);
  expect(
    ["1.4.4", "1.4.0", "1.3.9", "0.9.0", "", "bun"].map((version) =>
      BunBinary.meetsPinnedBun(version, "1.4.5"),
    ),
  ).toEqual([false, false, false, false, false, false]);
});

it("pins one Bun for the devDependency and the download, on every CLI archive platform", () => {
  expect(BunBinary.BUN_VERSION).toBe(serverPackage.devDependencies.bun);
  expect(BunBinary.bunRelease("darwin", "arm64")?.url).toBe(
    `https://registry.npmjs.org/@oven/bun-darwin-aarch64/-/bun-darwin-aarch64-${BunBinary.BUN_VERSION}.tgz`,
  );
  expect(BunBinary.bunRelease("linux", "x64")?.url).toMatch(/\/@oven\/bun-linux-x64\/-\//);
  expect(BunBinary.bunRelease("linux", "arm64")?.url).toMatch(/\/bun-linux-aarch64-[\d.]+\.tgz$/);
  expect(BunBinary.bunRelease("win32", "x64")?.url).toMatch(/\/bun-windows-x64-[\d.]+\.tgz$/);
  expect(BunBinary.bunRelease("win32", "arm64")?.url).toMatch(/\/bun-windows-aarch64-[\d.]+\.tgz$/);
  // Node single executables segfault on darwin-x64, so no CLI ships there.
  expect(BunBinary.bunRelease("darwin", "x64")).toBeNull();
});

it("finds the dev package's binary when the bun devDependency is installed", () => {
  const found = BunBinary.devBunBinary(platform, HostProcess.Architecture.defaultValue());
  if (BunBinary.bunPlatform(platform, HostProcess.Architecture.defaultValue()) !== null) {
    expect(found).toMatch(/(@oven[\\/]bun-[a-z0-9-]+|[\\/]bun)[\\/]bin[\\/]bun(\.exe)?$/);
  }
});
