import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { assert, it } from "vite-plus/test";


// Supply inert imports so the real startup runs without launching Electron or signalling processes.
async function runDevElectronStartup({
  desktopDir = "/repo/apps/desktop",
  spawnSync,
  spawn,
  build = makeBuild(),
  ...context
}) {
  const source = NodeFS.readFileSync(new URL("./dev-electron.mjs", import.meta.url), "utf8");
  await NodeVM.runInNewContext(
    `(async () => { ${source.replace(/^import\s[\s\S]*?;\n/gm, "")} })()`,
    {
      NodeChildProcess: {
        execFileSync: () => undefined,
        spawnSync: spawnSync ?? (() => undefined),
        spawn: spawn ?? (() => new NodeEvents.EventEmitter()),
      },
      NodeCrypto: { hash: (_algorithm, data) => String(data) },
      NodeFS: {
        readFileSync: (file) => build.read(NodePath.relative(desktopDir, file)),
        watch: (directory, _options, listener) => {
          build.listeners.set(NodePath.relative(desktopDir, directory), listener);
          return { close: () => undefined };
        },
      },
      NodeOS: { platform: () => "linux" },
      NodePath,
      desktopDir,
      resolveDevProtocolClient: () => null,
      resolveElectronLaunchCommand: (args) => ({ electronPath: "electron", args }),
      waitForResources: async () => undefined,
      URL,
      ...makeFakeClock(),
      process: {
        env: { VITE_DEV_SERVER_URL: "http://localhost:1234" },
        execPath: "node",
        ppid: 1,
        once: () => undefined,
      },
      ...context,
    },
  );
}

async function startupCleanupPattern(desktopDir) {
  let pattern;
  await runDevElectronStartup({
    desktopDir,
    spawnSync: (command, args) => {
      if (command === "pkill" && args.includes("-f")) pattern = args.at(-1);
    },
  });
  assert.isString(pattern);
  return pattern;
}

// The watched build in memory: every file reads as "v1" until written or removed.
function makeBuild() {
  const files = new Map();
  const listeners = new Map();
  return {
    listeners,
    read(file) {
      const content = files.has(file) ? files.get(file) : "v1";
      if (content === null) throw new Error(`ENOENT: ${file}`);
      return content;
    },
    write(file, content) {
      files.set(file, content);
      listeners.get(NodePath.dirname(file))?.("change", NodePath.basename(file));
    },
  };
}

function makeFakeClock() {
  let now = 0;
  let timers = [];
  const schedule = (callback, delay, repeat) => {
    const timer = { callback, due: now + (delay ?? 0), repeat: repeat ? (delay ?? 0) : null };
    timer.handle = { unref: () => timer.handle, ref: () => timer.handle };
    timers.push(timer);
    return timer.handle;
  };
  const clear = (handle) => {
    timers = timers.filter((timer) => timer.handle !== handle);
  };
  const flushMicrotasks = async () => {
    for (let index = 0; index < 50; index += 1) await Promise.resolve();
  };
  return {
    setTimeout: (callback, delay) => schedule(callback, delay, false),
    setInterval: (callback, delay) => schedule(callback, delay, true),
    clearTimeout: clear,
    clearInterval: clear,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flushMicrotasks();
        const next = timers
          .filter((timer) => timer.due <= end)
          .toSorted((a, b) => a.due - b.due)[0];
        if (!next) break;
        now = next.due;
        if (next.repeat === null) clear(next.handle);
        else next.due = now + Math.max(next.repeat, 1);
        next.callback();
      }
      now = end;
      await flushMicrotasks();
    },
  };
}

it("dev supervisor restarts Electron only for a complete build that differs from the one it loaded", async () => {
  const clock = makeFakeClock();
  const build = makeBuild();
  const apps = [];
  await runDevElectronStartup({
    ...clock,
    build,
    spawn: () => {
      const app = new NodeEvents.EventEmitter();
      app.pid = 6000 + apps.length;
      app.kill = (signal) => app.emit("exit", null, signal);
      apps.push(app);
      return app;
    },
  });
  const settle = () => clock.advance(1_000);
  assert.lengthOf(apps, 1);

  // A late or no-op event for what the app already loaded.
  build.write("dist-electron/main.cjs", "v1");
  await settle();
  assert.lengthOf(apps, 1, "restarted for a build it already loaded");

  build.write("dist-electron/main.cjs", "v2");
  await settle();
  assert.lengthOf(apps, 2, "did not restart for a changed build");

  build.write("dist-electron/preload.cjs", null);
  build.write("dist-electron/main.cjs", "v3");
  await settle();
  assert.lengthOf(apps, 2, "restarted while a build file was missing");
  build.write("dist-electron/preload.cjs", "v3");
  await settle();
  assert.lengthOf(apps, 3, "did not restart once the build was complete");

  // A crash while the build is incomplete waits for the write that completes it.
  build.write("../server/dist/bin.mjs", null);
  apps.at(-1).emit("exit", 1, null);
  await settle();
  assert.lengthOf(apps, 3, "relaunched a crashed app with a build file missing");
  build.write("../server/dist/bin.mjs", "v3");
  await settle();
  assert.lengthOf(apps, 4, "did not relaunch once the build was complete");
});

it
  // oxlint-disable-next-line onicode/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/oni-feature.one/apps/desktop",
    "/tmp/oni-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", async (desktopDir) => {
  const pattern = await startupCleanupPattern(desktopDir);
  const flag = `--onicode-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--onicode-dev-root=/other${desktopDir}`],
  ];
  const children = [];
  try {
    for (const args of argvCases) {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", ...args],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      await Promise.race([
        NodeEvents.once(child, "message"),
        NodeEvents.once(child, "exit").then(() => {
          throw new Error("Fixture exited before readiness");
        }),
      ]);
    }
    // Use the native ERE engine, but never execute the launcher's signal-producing command.
    const result = NodeChildProcess.spawnSync(
      "pgrep",
      ["-P", String(process.pid), "-f", "--", pattern],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const matches = result.stdout.trim().split(/\s+/).map(Number);
    assert.sameMembers(
      matches,
      children.slice(0, 2).map((child) => child.pid),
    );
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = NodeEvents.once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }),
    );
  }
});
