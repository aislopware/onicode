import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as BunChild from "./BunChild.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

it.layer(NodeServices.layer, { excludeTestServices: true })("BunChild.materializeRuntime", (it) => {
  it.effect("publishes the build once, through a staging dir it leaves no trace of", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-child-" }), "rt");
      const staging = path.join(root, `build-a.staging-${process.pid}`);
      yield* fs.makeDirectory(staging, { recursive: true });
      yield* fs.writeFileString(path.join(staging, "half-written.js"), "x");

      const dir = yield* BunChild.materializeRuntime({
        root,
        buildHash: "build-a",
        files: { "preload.js": "preload", "bunfig.toml": "# config\n" },
      });

      assert.strictEqual(dir, path.join(root, "build-a"));
      assert.deepStrictEqual((yield* fs.readDirectory(root)).sort(), ["build-a"]);
      assert.deepStrictEqual((yield* fs.readDirectory(dir)).sort(), ["bunfig.toml", "preload.js"]);
      assert.strictEqual(yield* fs.readFileString(path.join(dir, "preload.js")), "preload");

      // A published build is never rewritten, even with other content.
      yield* BunChild.materializeRuntime({
        root,
        buildHash: "build-a",
        files: { "preload.js": "other" },
      });
      assert.strictEqual(yield* fs.readFileString(path.join(dir, "preload.js")), "preload");
    }),
  );

  it.effect("drops other builds once idle past idleMs and keeps its own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-child-" });
      const now = yield* Clock.currentTimeMillis;
      const setAge = (name: string, ageMs: number) =>
        fs.utimes(path.join(root, name), (now - ageMs) / 1000, (now - ageMs) / 1000);
      for (const name of ["own", "other-idle", "other-in-use"]) {
        yield* fs.makeDirectory(path.join(root, name));
      }
      yield* setAge("own", DAY_MS + HOUR_MS);
      yield* setAge("other-idle", DAY_MS + HOUR_MS);
      yield* setAge("other-in-use", 2 * HOUR_MS);

      yield* BunChild.materializeRuntime({ root, buildHash: "own", files: { "a.js": "a" } });
      assert.deepStrictEqual((yield* fs.readDirectory(root)).sort(), ["other-in-use", "own"]);

      yield* BunChild.materializeRuntime({ root, buildHash: "own", files: {}, idleMs: HOUR_MS });
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["own"]);
    }),
  );

  it.effect("touchRuntime marks a build and its files in use and returns false when missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-child-" });
      const dir = yield* BunChild.materializeRuntime({
        root,
        buildHash: "b",
        files: { "bridge.mjs": "bridge", "bunfig.toml": "# config\n" },
      });
      const bridgePath = path.join(dir, "bridge.mjs");
      const now = yield* Clock.currentTimeMillis;
      const staleSeconds = (now - 2 * DAY_MS) / 1000;
      yield* fs.utimes(bridgePath, staleSeconds, staleSeconds);
      yield* fs.utimes(dir, staleSeconds, staleSeconds);

      assert.isTrue(yield* BunChild.touchRuntime(dir, ["bridge.mjs", "bunfig.toml"]));

      const dirMtime = Option.getOrThrow((yield* fs.stat(dir)).mtime).getTime();
      const fileMtime = Option.getOrThrow((yield* fs.stat(bridgePath)).mtime).getTime();
      assert.isAbove(dirMtime, now - HOUR_MS);
      assert.isAbove(fileMtime, now - HOUR_MS);

      yield* fs.remove(bridgePath);
      assert.isFalse(yield* BunChild.touchRuntime(dir, ["bridge.mjs", "bunfig.toml"]));

      yield* fs.remove(dir, { recursive: true });
      assert.isFalse(yield* BunChild.touchRuntime(dir));
    }),
  );

  it.effect("recreates the runtime directory cleanly when an expected file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bun-child-" });
      const files = { "bridge.mjs": "bridge-body", "bunfig.toml": "preload = []\n" };

      const dir = yield* BunChild.materializeRuntime({ root, buildHash: "build-recover", files });
      const bridgePath = path.join(dir, "bridge.mjs");
      const configPath = path.join(dir, "bunfig.toml");

      // Simulate OS temp pruning removing one file while leaving the directory and sibling intact.
      yield* fs.remove(bridgePath);
      assert.isFalse(yield* BunChild.touchRuntime(dir, Object.keys(files)));

      const recovered = yield* BunChild.materializeRuntime({
        root,
        buildHash: "build-recover",
        files,
      });

      assert.strictEqual(recovered, dir);
      assert.deepStrictEqual((yield* fs.readDirectory(root)).sort(), ["build-recover"]);
      assert.strictEqual(yield* fs.readFileString(bridgePath), "bridge-body");
      assert.strictEqual(yield* fs.readFileString(configPath), "preload = []\n");
      assert.isTrue(yield* BunChild.touchRuntime(dir, Object.keys(files)));
    }),
  );
});

/**
 * Node stands in for Bun. The child reports a grandchild it started in a group of its own that
 * holds its stdout, so `closed` completes only once that grandchild is gone.
 */
const CHILD_SCRIPT = `
const { spawn } = require("node:child_process");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: ["ignore", "inherit", "ignore"],
});
process.send({ grandchild: grandchild.pid });
process.on("message", (message) => {
  if (message.t === "stop" && process.argv.includes("--obey")) process.exit(0);
});
`;

const spawnNode = Effect.fn("test.spawnNode")(function* (
  args: ReadonlyArray<string>,
  stop?: BunChild.StopBunChildOptions,
) {
  const grandchild = yield* Deferred.make<number>();
  const child = yield* BunChild.spawnBunChild({
    bun: process.execPath,
    args: ["-e", CHILD_SCRIPT, "--", ...args],
    env: process.env,
    onStdout: () => undefined,
    onMessage: (message) => {
      if (typeof message === "object" && message !== null && "grandchild" in message) {
        const pid = message.grandchild;
        if (typeof pid === "number") Deferred.doneUnsafe(grandchild, Effect.succeed(pid));
      }
    },
    onError: () => undefined,
    ...(stop === undefined ? {} : { stop }),
  });
  const grandchildPid = yield* Deferred.await(grandchild);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }),
  );
  return child;
});

it.layer(NodeServices.layer, { excludeTestServices: true })("BunChild.stopBunChild", (it) => {
  it.effect("a child that obeys the stop message exits on its own", () =>
    Effect.gen(function* () {
      const child = yield* spawnNode(["--obey"]);
      yield* BunChild.stopBunChild(child, { message: { t: "stop" } });
      assert.deepStrictEqual(yield* Deferred.await(child.exited), { code: 0, signal: null });
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(isWindows)(
    "a child that ignores it is killed with what it started, after the grace",
    () =>
      Effect.gen(function* () {
        const child = yield* spawnNode([]);
        yield* BunChild.stopBunChild(child, { message: { t: "stop" } });
        assert.strictEqual((yield* Deferred.await(child.exited)).signal, "SIGKILL");
        assert.isTrue(yield* Deferred.isDone(child.closed));
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(isWindows)("skipKillTreeOnStop kills the child alone", () =>
    Effect.gen(function* () {
      const child = yield* spawnNode([], { skipKillTreeOnStop: true });
      yield* BunChild.stopBunChild(child, { skipKillTreeOnStop: true });
      assert.strictEqual((yield* Deferred.await(child.exited)).signal, "SIGKILL");
      assert.isFalse(yield* Deferred.isDone(child.closed));
    }).pipe(Effect.scoped),
  );

  it.effect("a child that never started has nothing to stop", () =>
    Effect.gen(function* () {
      const error = yield* Deferred.make<Error>();
      const child = yield* BunChild.spawnBunChild({
        bun: "/nonexistent/oni-bun-child-test",
        args: [],
        env: {},
        onMessage: () => undefined,
        onError: (cause) => Deferred.doneUnsafe(error, Effect.succeed(cause)),
      });
      assert.isUndefined(child.pid);
      assert.include((yield* Deferred.await(error)).message, "ENOENT");
      yield* BunChild.stopBunChild(child);
    }).pipe(Effect.scoped),
  );
});
