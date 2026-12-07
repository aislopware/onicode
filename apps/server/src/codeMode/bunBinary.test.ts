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
import * as BunBinary from "./bunBinary.ts";

const platform = HostProcess.Platform.defaultValue();
const executableName = platform === "win32" ? "bun.exe" : "bun";

/** An npm-shaped tarball (`package/bin/bun`) built with the same tar the install unpacks with. */
const makeHarness = Effect.fn("test.makeBunBinary")(function* (
  options: { readonly corruptFirst?: boolean; readonly unsupported?: boolean } = {},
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
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          const body =
            options.corruptFirst === true && requests.length === 1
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("bunBinary", (it) => {
  it.effect("installs the npm tarball's package/bin/bun under Onicode home", () =>
    Effect.gen(function* () {
      const { binary, fs, path, installRoot, requests } = yield* makeHarness();

      const executable = yield* binary.executable;

      expect(executable).toBe(path.join(installRoot, "1.2.3", "package", "bin", executableName));
      expect(yield* fs.readFileString(executable)).toBe("bun");
      if (platform !== "win32") expect((yield* fs.stat(executable)).mode & 0o111).not.toBe(0);
      expect(yield* binary.executable).toBe(executable);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("fails runtime_unavailable on a bad download, and the next call retries", () =>
    Effect.gen(function* () {
      const { binary, requests } = yield* makeHarness({ corruptFirst: true });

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
      const make = (devBinary: string | undefined) =>
        BunBinary.makeBunBinary({ baseDir, devBinary: () => devBinary }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no download expected")),
          ),
        );

      const overridden = yield* make("/dev/bun").pipe(
        Effect.provideService(HostProcess.Environment, { ONICODE_BUN_BINARY: " /opt/bun " }),
      );
      expect(yield* overridden.executable).toBe("/opt/bun");

      const dev = yield* make("/dev/bun").pipe(Effect.provideService(HostProcess.Environment, {}));
      expect(yield* dev.executable).toBe("/dev/bun");
    }),
  );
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
