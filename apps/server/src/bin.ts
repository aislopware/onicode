// oxlint-disable effecttsgo/node-builtin-import -- The service launcher starts before the CLI runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { isEntrypoint } from "./entrypoint.ts";

// Loads the CLI outside the launcher's module graph. Packaged builds embed it as a raw asset.
async function loadCliMain(): Promise<typeof import("./binMain.ts")> {
  if (!NodeSea.isSea()) return import("./binMain.ts");

  // Keep the executable's module URL so the CLI finds the web client and native packages beside it.
  const require = NodeModule.createRequire(import.meta.url);
  // require() resolves links in the executable path, such as a Windows junction.
  const cliUrl = NodeURL.pathToFileURL(require.resolve(process.execPath)).href;
  // The CLI's chunks are assets that appear to sit beside the executable. The hooks stay
  // registered because the CLI imports most of its chunks lazily.
  const assets = new Map([[cliUrl, "binMain.mjs"]]);
  for (const key of NodeSea.getAssetKeys()) {
    if (key !== "binMain.mjs") assets.set(new URL(key, cliUrl).href, key);
  }
  NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const { parentURL } = context;
      const url =
        parentURL !== undefined && assets.has(parentURL) && specifier.startsWith("./")
          ? new URL(specifier, parentURL).href
          : undefined;
      if (url === undefined || !assets.has(url)) return next(specifier, context);
      return { url, format: "module", shortCircuit: true };
    },
    load(url, context, next) {
      const asset = assets.get(url);
      if (asset === undefined) return next(url, context);
      return {
        format: "module",
        source: new Uint8Array(NodeSea.getRawAsset(asset)),
        shortCircuit: true,
      };
    },
  });
  return require(process.execPath) as typeof import("./binMain.ts");
}

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  // oxlint-disable-next-line onicode/no-global-process-runtime -- The bootstrap runs before the CLI runtime.
  if (process.platform === "linux") {
    // Write /proc/self/comm instead of setting process.title so /proc/self/cmdline and
    // `ps -ww -o args=` keep the full command line for SSH tunnel checks and monitors.
    try {
      NodeFS.writeFileSync("/proc/self/comm", "onicode");
    } catch {}
  }

  // Logs go to stdout and stderr, which may be a closed desktop launcher pipe or a log file on
  // a full disk. Node emits a failed write as an unhandled stream error that crashes the process
  // and skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  // The launcher owns shutdown until its child exits, so it bypasses the Effect CLI runtime.
  // A service unit passes nothing, or on Windows the launcher's own flags; help and anything
  // else go through the full CLI.
  const launcher =
    process.argv[2] === "__service-launcher" ? await import("./cli/serviceLauncher.ts") : undefined;
  const launcherOptions = launcher?.parseServiceLauncherArgs(process.argv.slice(3));
  if (launcher !== undefined && launcherOptions !== undefined) {
    await launcher.runServiceLauncherCli(launcherOptions);
  } else if (process.argv[2] === "secret") {
    // Fast-path: forward `onicode secret ...` directly to the Rust `oni-secret` shim without loading the Effect CLI.
    const isExecutableFile = (candidate: string): boolean => {
      try {
        if (!NodeFS.statSync(candidate).isFile()) return false;
        NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    };
    const resolveSecretShim = (): string => {
      const fromEnv = process.env.ONICODE_SECRET_SHIM?.trim();
      if (fromEnv && isExecutableFile(fromEnv)) return fromEnv;
      // oxlint-disable-next-line onicode/no-global-process-runtime -- Fast-path runs before the Effect CLI runtime.
      const platformKey = `${process.platform}-${process.arch}`;
      const execDir = NodePath.dirname(process.execPath);
      const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
      const candidates = [
        NodePath.join(execDir, "secret-broker", platformKey, "oni-secret"),
        NodePath.join(execDir, "secret-broker", "oni-secret"),
        NodePath.resolve(execDir, "../Resources/secret-broker/oni-secret"),
        NodePath.resolve(execDir, "resources/secret-broker/oni-secret"),
        NodePath.resolve(moduleDir, "secret-broker", platformKey, "oni-secret"),
        NodePath.resolve(moduleDir, "secret-broker", "oni-secret"),
        NodePath.resolve(moduleDir, "../secret-broker", "oni-secret"),
        NodePath.resolve(moduleDir, "../../../native/onicode-broker/target/release/oni-secret"),
        NodePath.resolve(moduleDir, "../../../native/onicode-broker/target/debug/oni-secret"),
      ];
      for (const candidate of candidates) {
        if (isExecutableFile(candidate)) return candidate;
      }
      return "oni-secret";
    };
    const shim = resolveSecretShim();
    const result = NodeChildProcess.spawnSync(shim, process.argv.slice(3), {
      stdio: "inherit",
    });
    if (result.error) {
      process.stderr.write(`onicode secret: failed to run ${shim}: ${result.error.message}\n`);
      process.exitCode = 127;
    } else if (result.status !== null) {
      process.exitCode = result.status;
    } else if (result.signal !== null) {
      const sigNum = NodeOS.constants.signals[result.signal];
      process.exitCode = typeof sigNum === "number" ? 128 + sigNum : 1;
    } else {
      process.exitCode = 1;
    }
  } else if (process.argv[2] === "acp-mcp-bridge") {
    // ACP agents keep one per session for hours; the CLI graph would multiply its memory.
    const { enableCliCompileCache } = await import("./cliCompileCache.ts");
    enableCliCompileCache();
    const { runAcpMcpBridgeCli } = await import("./mcp/acpMcpBridgeFast.ts");
    await runAcpMcpBridgeCli();
  } else if (process.argv[2] === "__process-launcher") {
    // Single executables host the launcher here; other builds start process-launcher.mjs directly.
    const { runProcessLauncher } = await import("./process/processLauncherWorker.ts");
    runProcessLauncher();
  } else {
    const { runCliCommand } = await loadCliMain();
    await runCliCommand();
  }
}
