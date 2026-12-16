// oxlint-disable effecttsgo/node-builtin-import -- verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@onicode/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// Installed JDKs at these fixed paths would win over the fixtures, so the Java cases run without them.
const hostFreeEnvironment = remoteDeviceEnvironment
  .replace(":/opt/homebrew/bin:/usr/local/bin", "")
  .replace(" /opt/android-studio/jbr", "")
  .replace(" /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home", "");

const executable = async (file: string, body = "exit 0") => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const completeSdk = async (sdk: string, adb = "echo Android Debug Bridge") => {
  await executable(NodePath.join(sdk, "platform-tools/adb"), adb);
  await executable(NodePath.join(sdk, "emulator/emulator"));
  await executable(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"));
};

/** Runs the probe through the SSH shell setup, then `after` in that same shell. */
const probeAndroid = (setup: (home: string) => Promise<Record<string, string>>, after = "true") =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-sdk-"));
    try {
      const env = await setup(home);
      await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
      const probe = NodePath.join(home, "probe.cjs");
      await NodeFSP.writeFile(probe, remoteDeviceScript("fixture", "probe"));
      const result = await exec(
        "/bin/sh",
        ["-c", `${remoteDeviceEnvironment}\n"$NODE" "$PROBE" && ${after}`],
        {
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            NODE: process.execPath,
            PROBE: probe,
            ...env,
          },
        },
      );
      const [inventory = "", ...rest] = result.stdout.trim().split("\n");
      const android = JSON.parse(inventory).platforms.find(
        (entry: { platform: string }) => entry.platform === "android",
      );
      return { android, after: rest.join("\n") };
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      // Incomplete default locations must not shadow the configured SDK.
      await NodeFSP.mkdir(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, "Android/Sdk"), { recursive: true });
      sdk = NodePath.join(home, "custom-sdk");
      await completeSdk(sdk);
      return { ANDROID_SDK_ROOT: sdk };
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds the SDK that adb on the SSH PATH belongs to", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      await completeSdk(NodePath.join(home, "tool-sdk"));
      sdk = await NodeFSP.realpath(NodePath.join(home, "tool-sdk"));
      await NodeFSP.mkdir(NodePath.join(home, "bin"), { recursive: true });
      await NodeFSP.symlink(
        NodePath.join(sdk, "platform-tools/adb"),
        NodePath.join(home, "bin/adb"),
      );
      return {};
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds Android Studio Java on macOS when the java launcher has no JDK", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-java-"));
      try {
        // The macOS java launcher exits with an error when no JDK is installed.
        await executable(
          NodePath.join(home, "bin/java"),
          "echo 'Unable to locate a Java Runtime.' >&2; exit 1",
        );
        const javaHome = NodePath.join(
          home,
          "Applications/Android Studio.app/Contents/jbr/Contents/Home",
        );
        await executable(NodePath.join(javaHome, "bin/java"));
        const result = await exec("/bin/sh", ["-c", `${hostFreeEnvironment}\necho "$JAVA_HOME"`], {
          env: { HOME: home, PATH: NodePath.join(home, "bin"), JAVA_HOME: "" },
        });
        expect(result.stdout.trim()).toBe(javaHome);
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.effect("starts the hub requiring a session token and reports the one it printed", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-hub-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      try {
        const state = NodePath.join(home, ".onicode/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".onicode/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // Stands in for the hub: it serves /readyz and prints its startup link.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
  console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
        );

        // An older script left the folder open to others, and earlier runs logged multi-byte text.
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.chmod(state, 0o755);
        await NodeFSP.writeFile(NodePath.join(state, "hub.log"), `${"é".repeat(64)}\n`, {
          mode: 0o600,
        });

        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect((await NodeFSP.stat(state)).mode & 0o077).toBe(0);
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8")).toContain(
          `state-dir=${state}\n`,
        );
      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("stop kills a hub that ignores SIGTERM instead of leaving it running", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-hub-stop-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      let pid: number | undefined;
      try {
        const state = NodePath.join(home, ".onicode/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".onicode/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // A hub that keeps running through SIGTERM, as one busy shutting down a device can.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
process.on("SIGTERM", () => {});
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        expect(run("start").stderr).toBe("");
        pid = JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).pid;
        expect(run("stop").status).toBe(0);
        let running = true;
        try {
          process.kill(pid!, 0);
        } catch {
          running = false;
        }
        expect(running).toBe(false);
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect(
  "repairs ancestor permissions under .onicode/device to 0o700 and rejects symlinked device dirs",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-perms-"));
        const run = (mode: "start" | "agent-start" | "stop") =>
          NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", mode),
            env: {
              HOME: home,
              PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
              ANDROID_HOME: NodePath.join(home, "sdk"),
            },
            encoding: "utf8",
          });
        const trackedPids = new Set<number>();
        const recordPid = async (file: string) => {
          try {
            const parsed = JSON.parse(await NodeFSP.readFile(file, "utf8")) as { pid?: number };
            if (typeof parsed.pid === "number") trackedPids.add(parsed.pid);
          } catch {}
        };
        try {
          const base = NodePath.join(home, ".onicode");
          const deviceDir = NodePath.join(base, "device");
          const hostsDir = NodePath.join(deviceDir, "hosts");
          const state = NodePath.join(hostsDir, "owner");
          const toolsDir = NodePath.join(deviceDir, "tools");
          const hubInstall = NodePath.join(toolsDir, `expo-device-hub@${DEVICE_HUB_VERSION}`);
          const hubEntry = NodePath.join(
            hubInstall,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const agentInstall = NodePath.join(toolsDir, `agent-device@${AGENT_DEVICE_VERSION}`);
          const agentEntry = NodePath.join(
            agentInstall,
            "node_modules/agent-device/bin/agent-device.mjs",
          );
          await completeSdk(NodePath.join(home, "sdk"));
          await NodeFSP.mkdir(NodePath.dirname(hubEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(hubInstall, ".install-complete"),
            DEVICE_HUB_VERSION,
          );
          await NodeFSP.writeFile(
            hubEntry,
            `import * as http from "node:http";
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
          );
          await NodeFSP.mkdir(NodePath.dirname(agentEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(agentInstall, ".install-complete"),
            AGENT_DEVICE_VERSION,
          );
          // Stub agent-device that spawns a detached health server and publishes daemon.json atomically.
          await NodeFSP.writeFile(
            agentEntry,
            `import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "daemon" && args[1] === "stop") {
  const dir = args[args.indexOf("--state-dir") + 1];
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, "daemon.json"), "utf8"));
    if (info.pid) process.kill(info.pid, "SIGTERM");
  } catch {}
  process.exit(0);
}
const stateDir = process.env.AGENT_DEVICE_STATE_DIR;
const daemonPath = path.join(stateDir, "daemon.json");
const child = childProcess.spawn(
  process.execPath,
  [
    "-e",
    \`const fs = require("node:fs");
const http = require("node:http");
const daemonPath = \${JSON.stringify(daemonPath)};
const tmpPath = daemonPath + "." + process.pid + ".tmp";
const server = http.createServer((_req, res) => res.end("ok"));
server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(tmpPath, JSON.stringify({ httpPort: server.address().port, token: "agent-token", pid: process.pid }));
  fs.renameSync(tmpPath, daemonPath);
});
setTimeout(() => process.exit(0), 30000).unref();
process.on("SIGTERM", () => process.exit(0));\`,
  ],
  { detached: true, stdio: "ignore" },
);
child.unref();
const deadline = Date.now() + 5000;
while (!fs.existsSync(daemonPath) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
console.log("[]");`,
          );

          // Simulate an older script or umask 0002 leaving every ancestor group-writable/world-readable.
          await NodeFSP.mkdir(state, { recursive: true });
          await NodeFSP.chmod(base, 0o775);
          await NodeFSP.chmod(deviceDir, 0o775);
          await NodeFSP.chmod(hostsDir, 0o775);
          await NodeFSP.chmod(state, 0o755);
          await NodeFSP.chmod(toolsDir, 0o775);
          await NodeFSP.chmod(hubInstall, 0o775);
          await NodeFSP.chmod(agentInstall, 0o775);

          const started = run("agent-start");
          await recordPid(NodePath.join(state, "hub.json"));
          await recordPid(NodePath.join(state, "daemon.json"));
          expect(started.status).toBe(0);
          expect(JSON.parse(started.stdout).token).toBe("agent-token");
          expect((await NodeFSP.stat(base)).mode & 0o022).toBe(0);
          expect((await NodeFSP.stat(deviceDir)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.stat(hostsDir)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.stat(state)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.stat(toolsDir)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.stat(hubInstall)).mode & 0o777).toBe(0o700);
          expect((await NodeFSP.stat(agentInstall)).mode & 0o777).toBe(0o700);

          expect(run("stop").status).toBe(0);

          // A planted symlink inside .onicode/device must be rejected without chmodding its target.
          const outside = NodePath.join(home, "outside-target");
          await NodeFSP.mkdir(outside, { mode: 0o755 });
          await NodeFSP.chmod(outside, 0o755);
          await NodeFSP.rm(hostsDir, { recursive: true, force: true });
          await NodeFSP.symlink(outside, hostsDir);
          const rejected = run("start");
          expect(rejected.status).not.toBe(0);
          expect(rejected.stderr).toContain("Expected a device state directory");
          expect((await NodeFSP.stat(outside)).mode & 0o777).toBe(0o755);

          // A planted symlink at .onicode/device/tools must also be rejected without chmodding its target.
          await NodeFSP.unlink(hostsDir);
          await NodeFSP.rm(toolsDir, { recursive: true, force: true });
          await NodeFSP.symlink(outside, toolsDir);
          const rejectedTools = run("start");
          expect(rejectedTools.status).not.toBe(0);
          expect(rejectedTools.stderr).toContain("Expected a device state directory");
          expect((await NodeFSP.stat(outside)).mode & 0o777).toBe(0o755);

          // Invalid owner values cannot escape hosts/ via path traversal.
          for (const badOwner of ["", ".", "..", "../tools", "a/b"]) {
            const bad = NodeChildProcess.spawnSync(process.execPath, [], {
              input: remoteDeviceScript(badOwner, "start"),
              env: {
                HOME: home,
                PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
                ANDROID_HOME: NodePath.join(home, "sdk"),
              },
              encoding: "utf8",
            });
            expect(bad.status).not.toBe(0);
            expect(bad.stderr).toContain("Invalid device host owner");
          }
        } finally {
          // Best-effort graceful stop (may fail if hostsDir was replaced with a symlink above),
          // followed by deterministic SIGKILL of any recorded helper PIDs.
          run("stop");
          for (const pid of trackedPids) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect("allows a symlinked .onicode home while securing device ancestors to 0o700", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-symlink-home-"));
      const sharedTarget = NodePath.join(home, "nfs-onicode");
      const trackedPids = new Set<number>();
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      try {
        await NodeFSP.mkdir(sharedTarget, { mode: 0o755 });
        await NodeFSP.chmod(sharedTarget, 0o755);
        await NodeFSP.symlink(sharedTarget, NodePath.join(home, ".onicode"));
        const hubInstall = NodePath.join(
          sharedTarget,
          "device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const hubEntry = NodePath.join(
          hubInstall,
          "node_modules/expo-device-hub/dist/server/cli.mjs",
        );
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(hubEntry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(hubInstall, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(
          hubEntry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`,
        );

        const started = run("start");
        try {
          const hub = JSON.parse(
            await NodeFSP.readFile(
              NodePath.join(sharedTarget, "device/hosts/owner/hub.json"),
              "utf8",
            ),
          ) as { pid?: number };
          if (typeof hub.pid === "number") trackedPids.add(hub.pid);
        } catch {}
        expect(started.status).toBe(0);
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        // External symlink target keeps its mode while every directory under device/ is 0o700.
        expect((await NodeFSP.stat(sharedTarget)).mode & 0o777).toBe(0o755);
        expect((await NodeFSP.stat(NodePath.join(sharedTarget, "device"))).mode & 0o777).toBe(
          0o700,
        );
        expect((await NodeFSP.stat(NodePath.join(sharedTarget, "device/hosts"))).mode & 0o777).toBe(
          0o700,
        );
        expect(
          (await NodeFSP.stat(NodePath.join(sharedTarget, "device/hosts/owner"))).mode & 0o777,
        ).toBe(0o700);
        expect((await NodeFSP.stat(NodePath.join(sharedTarget, "device/tools"))).mode & 0o777).toBe(
          0o700,
        );
      } finally {
        run("stop");
        for (const pid of trackedPids) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("install() creates .onicode/device and tools with 0o700 even under umask 0002", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oni-ssh-install-perms-"));
      try {
        const binDir = NodePath.join(home, "bin");
        await completeSdk(NodePath.join(home, "sdk"));
        // Stub npm to fail right after install() creates the tools directory so we verify mode without network access.
        await executable(NodePath.join(binDir, "npm"), "exit 1");
        const result = NodeChildProcess.spawnSync("/bin/sh", ["-c", 'umask 0002 && exec "$NODE"'], {
          input: remoteDeviceScript("owner", "start"),
          env: {
            HOME: home,
            NODE: process.execPath,
            PATH: `${binDir}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        const base = NodePath.join(home, ".onicode");
        const deviceDir = NodePath.join(base, "device");
        const hostsDir = NodePath.join(deviceDir, "hosts");
        const stateDir = NodePath.join(hostsDir, "owner");
        const toolsDir = NodePath.join(deviceDir, "tools");
        expect((await NodeFSP.stat(base)).mode & 0o022).toBe(0);
        expect((await NodeFSP.stat(deviceDir)).mode & 0o777).toBe(0o700);
        expect((await NodeFSP.stat(hostsDir)).mode & 0o777).toBe(0o700);
        expect((await NodeFSP.stat(stateDir)).mode & 0o777).toBe(0o700);
        expect((await NodeFSP.stat(toolsDir)).mode & 0o777).toBe(0o700);

        // A planted versioned tool-dir symlink must not satisfy complete() fast-path.
        const outsideTool = NodePath.join(home, "outside-tool");
        const fakeEntry = NodePath.join(
          outsideTool,
          "node_modules/expo-device-hub/dist/server/cli.mjs",
        );
        await NodeFSP.mkdir(NodePath.dirname(fakeEntry), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(outsideTool, ".install-complete"),
          DEVICE_HUB_VERSION,
        );
        await NodeFSP.writeFile(fakeEntry, "process.exit(0);");
        await NodeFSP.symlink(
          outsideTool,
          NodePath.join(toolsDir, `expo-device-hub@${DEVICE_HUB_VERSION}`),
        );
        const symlinkToolRun = NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", "start"),
          env: {
            HOME: home,
            PATH: `${binDir}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
        // Rejected by complete() and routed through npm install (which our stub fails).
        expect(symlinkToolRun.status).not.toBe(0);
        expect(symlinkToolRun.stderr).toContain("Installing expo-device-hub");
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);
