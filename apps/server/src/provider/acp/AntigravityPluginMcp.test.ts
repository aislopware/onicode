import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ComputerDriverInstall, OniError } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as BunChild from "../../bun/BunChild.ts";
import {
  ACP_MCP_BRIDGE_BUNFIG,
  ACP_MCP_BRIDGE_RUNTIME_DIR_NAME,
  ensureOnicodePlugin,
  materializeAcpMcpBridgeRuntime,
  supportsBunAcpMcpBridge,
} from "./AntigravityPluginMcp.ts";

const SELF_INVOCATION = {
  command: "/opt/onicode/electron",
  entrypoint: "/opt/onicode/bin.mjs",
} as const;

const SAMPLE_BUNDLE = new TextEncoder().encode("export const acpMcpBridge = true;\n");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TEST_START_MS = 1_767_225_600_000;

const platformLayer = (platform: NodeJS.Platform, arch: NodeJS.Architecture) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, platform),
    Layer.succeed(HostProcess.Architecture, arch),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), {
  excludeTestServices: true,
})("AntigravityPluginMcp", (it) => {
  it("enables Bun bridge on darwin-arm64 and linux, keeping Electron on darwin-x64 and win32", () => {
    assert.isTrue(supportsBunAcpMcpBridge("darwin", "arm64"));
    assert.isTrue(supportsBunAcpMcpBridge("linux", "x64"));
    assert.isTrue(supportsBunAcpMcpBridge("linux", "arm64"));
    assert.isFalse(supportsBunAcpMcpBridge("darwin", "x64"));
    assert.isFalse(supportsBunAcpMcpBridge("win32", "x64"));
    assert.isFalse(supportsBunAcpMcpBridge("win32", "arm64"));
  });

  it.effect(
    "writes Bun invocation with --no-env-file and isolated bunfig.toml when Bun is installed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scope = yield* Effect.scope;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-plugin-bun-" });
        const profileDirectory = path.join(root, "profile");
        const stateDir = path.join(root, "state");
        const configPath = path.join(
          profileDirectory,
          "config",
          "plugins",
          "onicode",
          "mcp_config.json",
        );

        let unexpectedInstallCalls = 0;
        const bun = {
          state: Effect.succeed<ComputerDriverInstall>({ state: "installed" }),
          installedExecutable: Effect.succeed<string | undefined>("/opt/onicode/tools/bun/bin/bun"),
          executable: Effect.sync(() => {
            unexpectedInstallCalls += 1;
            return "/opt/onicode/tools/bun/bin/bun";
          }),
        };

        for (const target of [
          { platform: "darwin" as const, arch: "arm64" as const },
          { platform: "linux" as const, arch: "x64" as const },
        ]) {
          const first = yield* ensureOnicodePlugin({
            profileDirectory,
            self: SELF_INVOCATION,
            bun,
            stateDir,
            sessionScope: scope,
            bundleBytes: SAMPLE_BUNDLE,
          }).pipe(Effect.provide(platformLayer(target.platform, target.arch)));

          assert.strictEqual(first.mode, "bun");
          assert.isDefined(first.runtimeDir);
          assert.strictEqual(
            path.dirname(first.runtimeDir!),
            path.join(stateDir, ACP_MCP_BRIDGE_RUNTIME_DIR_NAME),
          );
          const bunfig = yield* fs.readFileString(path.join(first.runtimeDir!, "bunfig.toml"));
          assert.strictEqual(bunfig, ACP_MCP_BRIDGE_BUNFIG);
          assert.include(bunfig, "preload = []\n");
          assert.include(bunfig, '[install]\nauto = "disable"\n');
          assert.strictEqual(
            yield* fs.readFileString(path.join(first.runtimeDir!, "bridge.mjs")),
            "export const acpMcpBridge = true;\n",
          );

          const parsed = JSON.parse(yield* fs.readFileString(configPath));
          assert.deepStrictEqual(parsed, {
            mcpServers: {
              onicode: {
                command: "/opt/onicode/tools/bun/bin/bun",
                args: [
                  "--no-env-file",
                  `--config=${path.join(first.runtimeDir!, "bunfig.toml")}`,
                  path.join(first.runtimeDir!, "bridge.mjs"),
                ],
                env: {
                  ONICODE_ACP_MCP_ROUTE: "plugin",
                  NO_PROXY: "*",
                  no_proxy: "*",
                },
                timeoutSeconds: 3900,
              },
            },
          });

          const firstInode = Option.getOrThrow((yield* fs.stat(configPath)).ino);
          yield* ensureOnicodePlugin({
            profileDirectory,
            self: SELF_INVOCATION,
            bun,
            stateDir,
            sessionScope: scope,
            bundleBytes: SAMPLE_BUNDLE,
          }).pipe(Effect.provide(platformLayer(target.platform, target.arch)));
          assert.strictEqual(Option.getOrThrow((yield* fs.stat(configPath)).ino), firstInode);
        }
        assert.strictEqual(unexpectedInstallCalls, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "emits Electron fallback immediately when Bun is missing, installs in background, and picks up Bun next spawn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scope = yield* Effect.scope;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-plugin-missing-" });
        const profileDirectory = path.join(root, "profile");
        const stateDir = path.join(root, "state");
        const configPath = path.join(
          profileDirectory,
          "config",
          "plugins",
          "onicode",
          "mcp_config.json",
        );

        const installStarted = yield* Deferred.make<void>();
        const releaseInstall = yield* Deferred.make<string, OniError>();
        const installFinished = yield* Deferred.make<void>();
        const firstSessionScope = yield* Scope.make();
        let interrupted = false;
        let installedPath: string | undefined;
        let currentState: ComputerDriverInstall = { state: "missing" };

        const bun = {
          state: Effect.sync(() => currentState),
          installedExecutable: Effect.sync(() => installedPath),
          executable: Deferred.succeed(installStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInstall)),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
            Effect.tap(() => Deferred.succeed(installFinished, undefined)),
          ),
        };

        // First spawn must not wait for releaseInstall; it writes the Electron command immediately.
        const first = yield* ensureOnicodePlugin({
          profileDirectory,
          self: SELF_INVOCATION,
          bun,
          stateDir,
          sessionScope: firstSessionScope,
          warmupScope: scope,
          bundleBytes: SAMPLE_BUNDLE,
        }).pipe(Effect.provide(platformLayer("darwin", "arm64")));

        assert.strictEqual(first.mode, "self");
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configPath)), {
          mcpServers: {
            onicode: {
              command: SELF_INVOCATION.command,
              args: [SELF_INVOCATION.entrypoint, "acp-mcp-bridge"],
              env: { ELECTRON_RUN_AS_NODE: "1", ONICODE_ACP_MCP_ROUTE: "plugin" },
              timeoutSeconds: 3900,
            },
          },
        });

        // Background install was kicked off without blocking ensureOnicodePlugin, and closing
        // the short-lived session scope must not interrupt warmup.
        yield* Deferred.await(installStarted);
        yield* Scope.close(firstSessionScope, Exit.void);
        yield* Effect.yieldNow;
        assert.isFalse(interrupted);

        installedPath = "/opt/onicode/tools/bun/bin/bun";
        currentState = { state: "installed" };
        yield* Deferred.succeed(releaseInstall, installedPath);
        yield* Deferred.await(installFinished);
        assert.isFalse(interrupted);

        // Next spawn switches mcp_config.json to Bun.
        const second = yield* ensureOnicodePlugin({
          profileDirectory,
          self: SELF_INVOCATION,
          bun,
          stateDir,
          sessionScope: scope,
          warmupScope: scope,
          bundleBytes: SAMPLE_BUNDLE,
        }).pipe(Effect.provide(platformLayer("darwin", "arm64")));

        assert.strictEqual(second.mode, "bun");
        const secondConfig = JSON.parse(yield* fs.readFileString(configPath));
        assert.strictEqual(secondConfig.mcpServers.onicode.command, installedPath);
        assert.strictEqual(secondConfig.mcpServers.onicode.args[0], "--no-env-file");
        assert.include(secondConfig.mcpServers.onicode.args[1], "--config=");
        assert.deepStrictEqual(secondConfig.mcpServers.onicode.env, {
          ONICODE_ACP_MCP_ROUTE: "plugin",
          NO_PROXY: "*",
          no_proxy: "*",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps Electron and never triggers Bun install on unsupported platforms (darwin-x64 and win32)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scope = yield* Effect.scope;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-plugin-unsupported-" });
        const stateDir = path.join(root, "state");

        let installCalls = 0;
        const missingBun = {
          state: Effect.succeed<ComputerDriverInstall>({ state: "missing" }),
          installedExecutable: Effect.undefined,
          executable: Effect.sync(() => {
            installCalls += 1;
            return "/opt/onicode/tools/bun/bin/bun";
          }),
        };
        const installedWinBun = {
          state: Effect.succeed<ComputerDriverInstall>({ state: "installed" }),
          installedExecutable: Effect.succeed<string | undefined>("C:\\onicode\\bun.exe"),
          executable: Effect.sync(() => {
            installCalls += 1;
            return "C:\\onicode\\bun.exe";
          }),
        };

        const cases = [
          {
            name: "darwin-x64",
            platform: "darwin" as const,
            arch: "x64" as const,
            bun: missingBun,
          },
          {
            name: "win32-x64-missing",
            platform: "win32" as const,
            arch: "x64" as const,
            bun: missingBun,
          },
          {
            name: "win32-x64-installed",
            platform: "win32" as const,
            arch: "x64" as const,
            bun: installedWinBun,
          },
        ];

        for (const tc of cases) {
          const profileDirectory = path.join(root, tc.name);
          const result = yield* ensureOnicodePlugin({
            profileDirectory,
            self: SELF_INVOCATION,
            bun: tc.bun,
            stateDir,
            sessionScope: scope,
            bundleBytes: SAMPLE_BUNDLE,
          }).pipe(Effect.provide(platformLayer(tc.platform, tc.arch)));

          assert.strictEqual(result.mode, "self", tc.name);
          const config = JSON.parse(
            yield* fs.readFileString(
              path.join(profileDirectory, "config", "plugins", "onicode", "mcp_config.json"),
            ),
          );
          assert.strictEqual(config.mcpServers.onicode.command, SELF_INVOCATION.command, tc.name);
          assert.strictEqual(config.mcpServers.onicode.env.ELECTRON_RUN_AS_NODE, "1", tc.name);
        }
        assert.strictEqual(installCalls, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "materializes under acp-mcp-bridge-runtime and prunes idle sibling builds while preserving touched ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-bridge-rt-" });
        const runtimeRoot = path.join(stateDir, ACP_MCP_BRIDGE_RUNTIME_DIR_NAME);
        const now = yield* Clock.currentTimeMillis;

        const oldDir = path.join(runtimeRoot, "old-idle-build");
        const activeDir = path.join(runtimeRoot, "other-active-build");
        yield* fs.makeDirectory(oldDir, { recursive: true });
        yield* fs.makeDirectory(activeDir, { recursive: true });
        yield* fs.utimes(oldDir, (now - 2 * DAY_MS) / 1000, (now - 2 * DAY_MS) / 1000);
        yield* fs.utimes(activeDir, (now - 2 * DAY_MS) / 1000, (now - 2 * DAY_MS) / 1000);
        yield* BunChild.touchRuntime(activeDir);

        const materialized = yield* materializeAcpMcpBridgeRuntime({
          stateDir,
          bundleBytes: SAMPLE_BUNDLE,
          idleMs: DAY_MS,
        });

        const remaining = (yield* fs.readDirectory(runtimeRoot)).sort();
        assert.deepStrictEqual(
          remaining,
          [path.basename(materialized.dir), "other-active-build"].sort(),
        );
      }).pipe(Effect.scoped),
  );
});

it.effect("AntigravityPluginMcp re-materializes pruned runtime files during periodic touch", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* Effect.scope;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-plugin-remat-" });
    const profileDirectory = path.join(root, "profile");
    const stateDir = path.join(root, "state");

    yield* TestClock.setTime(TEST_START_MS);

    const bun = {
      state: Effect.succeed<ComputerDriverInstall>({ state: "installed" }),
      installedExecutable: Effect.succeed<string | undefined>("/opt/onicode/tools/bun/bin/bun"),
      executable: Effect.succeed("/opt/onicode/tools/bun/bin/bun"),
    };

    const result = yield* ensureOnicodePlugin({
      profileDirectory,
      self: SELF_INVOCATION,
      bun,
      stateDir,
      sessionScope: scope,
      bundleBytes: SAMPLE_BUNDLE,
    });
    assert.strictEqual(result.mode, "bun");
    assert.isDefined(result.runtimeDir);

    const bridgePath = path.join(result.runtimeDir!, "bridge.mjs");
    const bunfigPath = path.join(result.runtimeDir!, "bunfig.toml");
    yield* Effect.yieldNow;

    // Delete a single file (simulating macOS /tmp pruning); next hourly tick restores it.
    yield* fs.remove(bridgePath);
    assert.isFalse(yield* fs.exists(bridgePath));

    yield* TestClock.adjust("1 hour");
    yield* Effect.yieldNow;

    assert.strictEqual(yield* fs.readFileString(bridgePath), "export const acpMcpBridge = true;\n");
    assert.strictEqual(yield* fs.readFileString(bunfigPath), ACP_MCP_BRIDGE_BUNFIG);

    // Delete the entire runtime dir; next hourly tick restores both files.
    yield* fs.remove(result.runtimeDir!, { recursive: true });
    assert.isFalse(yield* fs.exists(result.runtimeDir!));

    yield* TestClock.adjust("1 hour");
    yield* Effect.yieldNow;

    assert.strictEqual(yield* fs.readFileString(bridgePath), "export const acpMcpBridge = true;\n");
    assert.strictEqual(yield* fs.readFileString(bunfigPath), ACP_MCP_BRIDGE_BUNFIG);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, platformLayer("darwin", "arm64")),
    ),
  ),
);
