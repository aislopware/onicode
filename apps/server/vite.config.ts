import "vite-plus/test/config";
import * as NodeModule from "node:module";
import { defineConfig, mergeConfig, type UserConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import rootPackageJson from "../../package.json" with { type: "json" };
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// NSIS install time tracks file count, not bytes.
import { cliAssets } from "../../scripts/lib/cli-assets.ts";
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

// Release builds set the release channel; local builds and forks use "dev".
const RELEASE_CHANNELS = ["stable", "dev"];
const releaseChannel = process.env.ONICODE_RELEASE_CHANNEL?.trim() || "dev";
if (!RELEASE_CHANNELS.includes(releaseChannel)) {
  throw new Error(
    `ONICODE_RELEASE_CHANNEL must be one of ${RELEASE_CHANNELS.join(", ")}, got "${releaseChannel}".`,
  );
}

// tsdown SEA needs one chunk (sourcemaps count) and Node >=25.7, so package separately.
// "bundle" emits the embedded CLI. "1" builds dist-exe/onicode from the bootstrap.
const packMode = process.env.ONICODE_PACK_EXE;
const packBootstrap = packMode === "1";
const packExecutable = packBootstrap || packMode === "bundle";
const cliAssetDir = process.env.ONICODE_CLI_ASSET_DIR ?? "";
if (packExecutable && !cliAssetDir) throw new Error("Build the executable with build:exe.");
const SEA_TARGETS = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-arm64": { platform: "win", arch: "arm64" },
  "win-x64": { platform: "win", arch: "x64" },
} as const;
const packExecutableTarget = process.env.ONICODE_PACK_EXE_TARGET?.trim();
const cliNodeVersion = rootPackageJson.engines.node;
if (packExecutable && !packExecutableTarget && process.versions.node !== cliNodeVersion) {
  throw new Error(
    `Native CLI executables must be built with Node ${cliNodeVersion}; running ${process.versions.node}.`,
  );
}
if (packExecutableTarget && !Object.hasOwn(SEA_TARGETS, packExecutableTarget)) {
  throw new Error(
    `ONICODE_PACK_EXE_TARGET must be one of ${Object.keys(SEA_TARGETS).join(", ")}, got "${packExecutableTarget}".`,
  );
}
const packExecutableTargets = packExecutableTarget
  ? [
      {
        ...SEA_TARGETS[packExecutableTarget as keyof typeof SEA_TARGETS],
        nodeVersion: cliNodeVersion,
      },
    ]
  : undefined;

const BUILTIN_MODULES = new Set<string>(NodeModule.builtinModules);
const isNodeBuiltin = (id: string) => id.startsWith("node:") || BUILTIN_MODULES.has(id);

type PackConfig = Extract<NonNullable<UserConfig["pack"]>, readonly unknown[]>[number];

const serverPackConfig: PackConfig = {
  // SEA embeds one entry; expose the workers as hidden subcommands.
  entry: packBootstrap
    ? ["src/bin.ts"]
    : packExecutable
      ? ["src/binMain.ts"]
      : ["src/bin.ts", "src/claude-history-worker.ts", "src/process-launcher.ts"],
  outDir: packBootstrap ? "dist-exe" : packExecutable ? cliAssetDir : "dist",
  sourcemap: !packExecutable,
  // V8 keeps every loaded module's source resident.
  minify: true,
  clean: true,
  outputOptions: {
    // One non-ASCII character makes V8 store a chunk's whole source as UTF-16.
    charset: "ascii" as const,
    keepNames: true,
    // The SEA main can only resolve built-ins; bin.ts serves the CLI's chunks from SEA assets.
    ...(packBootstrap ? { codeSplitting: false } : {}),
  },
  ...(packBootstrap
    ? {
        exe: {
          fileName: "onicode",
          outDir: "dist-exe",
          ...(packExecutableTargets ? { targets: packExecutableTargets } : {}),
          // Node SEA useCodeCache breaks import(), which the server needs.
          seaConfig: {
            useCodeCache: false,
            // The bootstrap loads the embedded CLI with require(esm).
            execArgv: ["--require-module"],
            assets: cliAssets(cliAssetDir),
          },
        },
      }
    : {}),
  // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  deps: {
    // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
    alwaysBundle: shouldBundleCliDependency,
    neverBundle: (id: string) =>
      (packBootstrap && id === "./binMain.ts") || isExternalCliDependency(id),
    onlyBundle: false,
  },
  banner: {
    js: "#!/usr/bin/env node\n",
  },
  define: {
    __ONICODE_RELEASE_CHANNEL__: JSON.stringify(releaseChannel),
    // A build of the app with its own push gateway names it here, so its installs need no setup.
    __ONICODE_PUSH_GATEWAY_URLS__: JSON.stringify(
      loadRepoEnv().ONICODE_PUSH_GATEWAY_URLS?.trim() ?? "",
    ),
    // A build with a Sentry project names it here; without one the server never starts Sentry.
    __ONICODE_SENTRY_SERVER_DSN__: JSON.stringify(
      loadRepoEnv().ONICODE_SENTRY_SERVER_DSN?.trim() ?? "",
    ),
  },
};

const bunBridgePackConfig: PackConfig = {
  entry: ["src/acp-mcp-bridge-bun.ts"],
  outDir: packExecutable ? cliAssetDir : "dist",
  format: "esm" as const,
  sourcemap: false,
  minify: true,
  clean: false,
  fixedExtension: true,
  outputOptions: {
    charset: "ascii" as const,
    keepNames: true,
    codeSplitting: false,
  },
  deps: {
    // Self-contained single file materialized outside app.asar for Bun; only node:* builtins stay external.
    alwaysBundle: (id: string) => !isNodeBuiltin(id),
    neverBundle: (id: string) => isNodeBuiltin(id),
    onlyBundle: false,
  },
};

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@onicode/web#build"],
          cache: false,
        },
      },
    },
    pack: packBootstrap ? serverPackConfig : [serverPackConfig, bunBridgePackConfig],
    test: {
      // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
      fileParallelism: false,
      sequence: { sequencer: WeightedShardSequencer },
      setupFiles: [
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
