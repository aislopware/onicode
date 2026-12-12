// oxlint-disable effecttsgo/node-builtin-import -- hashes and loads the standalone Bun bridge bundle outside app.asar.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@onicode/shared/HostProcess";
import { type SelfInvocation, selfInvocationArgs } from "@onicode/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { ONICODE_PLUGIN_SERVER_NAME } from "@onicode/provider-core/server/mcpSession";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";
import * as BunChild from "../../bun/BunChild.ts";
import * as BunBinary from "../../codeMode/bunBinary.ts";

/**
 * `agy acp` 1.5.25 serves profile plugins' MCP servers with the plugin's own `timeoutSeconds`, so
 * a long Onicode tool call is not cut at the 180 s session-server limit.
 */
export const PLUGIN_MCP_RELEASE = [1, 5, 25] as const;

const PLUGIN_NAME = "onicode";
/** The longest Onicode tool call, so agy never cuts one short. */
const PLUGIN_MCP_TIMEOUT_SECONDS = 3900;

export const ACP_MCP_BRIDGE_RUNTIME_DIR_NAME = "acp-mcp-bridge-runtime";
export const ACP_MCP_BRIDGE_BUNFIG = [
  "# Onicode acp-mcp-bridge's own Bun config: workspace and home bunfig.toml stay out.",
  "preload = []",
  "[install]",
  'auto = "disable"',
  "",
].join("\n");
const BRIDGE_RUNTIME_TOUCH_INTERVAL = "1 hour";

/**
 * Platforms where agy's plugin bridge runs under Bun instead of Electron-as-Node.
 * darwin-x64 has no pinned Bun build, and Windows stays on Electron until `bun.exe` spawned by agy
 * is verified not to flash a console window.
 */
export const supportsBunAcpMcpBridge = (
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): boolean => platform !== "win32" && BunBinary.bunPlatform(platform, arch) !== null;

export interface BunAcpMcpBridgeRuntime {
  readonly dir: string;
  readonly configPath: string;
  readonly entryPath: string;
  readonly expectedFiles: ReadonlyArray<string>;
}

export interface BunAcpMcpBridgeConfig {
  readonly executable: string;
  readonly configPath: string;
  readonly entryPath: string;
}

class AcpMcpBridgeBundleError extends Schema.TaggedError<AcpMcpBridgeBundleError>()(
  "AcpMcpBridgeBundleError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not load the standalone Bun acp-mcp-bridge bundle: ${this.detail}`;
  }
}

interface NodeSeaModule {
  readonly getRawAsset: (key: string) => ArrayBuffer;
}

const shortHash = (...parts: ReadonlyArray<string | Uint8Array>) => {
  const hash = NodeCrypto.createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
};

let cachedBundledBridge: { readonly bytes: Uint8Array; readonly buildHash: string } | undefined;

const loadBundledBridge = Effect.fn("AntigravityPluginMcp.loadBundledBridge")(function* () {
  if (cachedBundledBridge !== undefined) return cachedBundledBridge;
  const isExecutable = yield* HostProcess.IsExecutable;
  const bytes = yield* Effect.try({
    try: () => {
      if (isExecutable) {
        const sea = NodeModule.createRequire(import.meta.url)("node:sea") as NodeSeaModule;
        return new Uint8Array(sea.getRawAsset("acp-mcp-bridge-bun.mjs"));
      }
      return new Uint8Array(
        NodeFS.readFileSync(new URL("./acp-mcp-bridge-bun.mjs", import.meta.url)),
      );
    },
    catch: (cause) =>
      new AcpMcpBridgeBundleError({
        detail: isExecutable
          ? "SEA asset acp-mcp-bridge-bun.mjs is missing."
          : "dist/acp-mcp-bridge-bun.mjs could not be read.",
        cause,
      }),
  });
  const loaded = { bytes, buildHash: shortHash(bytes, ACP_MCP_BRIDGE_BUNFIG) };
  cachedBundledBridge = loaded;
  return loaded;
});

const resolveSourceBridgeEntry = (): string | undefined => {
  const candidate = NodeURL.fileURLToPath(new URL("../../acp-mcp-bridge-bun.ts", import.meta.url));
  return NodeFS.existsSync(candidate) ? candidate : undefined;
};

/**
 * Materializes the standalone Bun bridge and isolated `bunfig.toml` under its own root outside
 * `app.asar`, then moves its mtime forward so concurrent builds do not prune an active bridge.
 */
export const materializeAcpMcpBridgeRuntime = Effect.fn(
  "AntigravityPluginMcp.materializeBridgeRuntime",
)(function* (input: {
  readonly stateDir: string;
  readonly bundleBytes?: Uint8Array;
  readonly sourceEntryPath?: string;
  readonly idleMs?: number;
}) {
  const root = NodePath.join(input.stateDir, ACP_MCP_BRIDGE_RUNTIME_DIR_NAME);
  const idleOpt = input.idleMs === undefined ? {} : { idleMs: input.idleMs };

  if (input.bundleBytes !== undefined) {
    const buildHash = shortHash(input.bundleBytes, ACP_MCP_BRIDGE_BUNFIG);
    const expectedFiles = ["bridge.mjs", "bunfig.toml"] as const;
    const dir = yield* BunChild.materializeRuntime({
      root,
      buildHash,
      files: { "bridge.mjs": input.bundleBytes, "bunfig.toml": ACP_MCP_BRIDGE_BUNFIG },
      ...idleOpt,
    });
    yield* BunChild.touchRuntime(dir, expectedFiles);
    return {
      dir,
      configPath: NodePath.join(dir, "bunfig.toml"),
      entryPath: NodePath.join(dir, "bridge.mjs"),
      expectedFiles,
    } satisfies BunAcpMcpBridgeRuntime;
  }

  if (input.sourceEntryPath !== undefined || import.meta.url.endsWith(".ts")) {
    const sourcePath = input.sourceEntryPath ?? resolveSourceBridgeEntry();
    if (sourcePath !== undefined) {
      const buildHash = shortHash(`source:${sourcePath}`, ACP_MCP_BRIDGE_BUNFIG);
      const expectedFiles = ["bunfig.toml"] as const;
      const dir = yield* BunChild.materializeRuntime({
        root,
        buildHash,
        files: { "bunfig.toml": ACP_MCP_BRIDGE_BUNFIG },
        ...idleOpt,
      });
      yield* BunChild.touchRuntime(dir, expectedFiles);
      return {
        dir,
        configPath: NodePath.join(dir, "bunfig.toml"),
        entryPath: sourcePath,
        expectedFiles,
      } satisfies BunAcpMcpBridgeRuntime;
    }
  }

  const bundle = yield* loadBundledBridge();
  const expectedFiles = ["bridge.mjs", "bunfig.toml"] as const;
  const dir = yield* BunChild.materializeRuntime({
    root,
    buildHash: bundle.buildHash,
    files: { "bridge.mjs": bundle.bytes, "bunfig.toml": ACP_MCP_BRIDGE_BUNFIG },
    ...idleOpt,
  });
  yield* BunChild.touchRuntime(dir, expectedFiles);
  return {
    dir,
    configPath: NodePath.join(dir, "bunfig.toml"),
    entryPath: NodePath.join(dir, "bridge.mjs"),
    expectedFiles,
  } satisfies BunAcpMcpBridgeRuntime;
});

const pluginDirectory = (path: Path.Path, profileDirectory: string) =>
  path.join(profileDirectory, "config", "plugins", PLUGIN_NAME);

/** Where agy keeps the tool list it read from the plugin server, which reads must reach. */
export const lazySchemasDir = (path: Path.Path, profileDirectory: string) =>
  path.join(profileDirectory, "antigravity-acp", "mcp", ONICODE_PLUGIN_SERVER_NAME);

const pluginFiles = (self: SelfInvocation, bunBridge?: BunAcpMcpBridgeConfig) => ({
  "plugin.json": `${JSON.stringify({ name: PLUGIN_NAME }, null, 2)}\n`,
  "mcp_config.json": `${JSON.stringify(
    {
      mcpServers: {
        [PLUGIN_NAME]:
          bunBridge !== undefined
            ? {
                command: bunBridge.executable,
                // agy spawns the bridge in the user's workspace: pin our own bunfig and ignore .env
                // so a repository's bunfig.toml `preload` or .env cannot hijack the bridge process.
                args: ["--no-env-file", `--config=${bunBridge.configPath}`, bunBridge.entryPath],
                // Bun's fetch honors ambient HTTP_PROXY/ALL_PROXY; the bridge talks only to
                // Onicode's MCP endpoint (which may bind to a non-loopback host).
                env: {
                  ONICODE_ACP_MCP_ROUTE: "plugin",
                  NO_PROXY: "*",
                  no_proxy: "*",
                },
                timeoutSeconds: PLUGIN_MCP_TIMEOUT_SECONDS,
              }
            : {
                command: self.command,
                args: selfInvocationArgs(self, ["acp-mcp-bridge"]),
                env: { ELECTRON_RUN_AS_NODE: "1", ONICODE_ACP_MCP_ROUTE: "plugin" },
                timeoutSeconds: PLUGIN_MCP_TIMEOUT_SECONDS,
              },
      },
    },
    null,
    2,
  )}\n`,
});

const resolvePluginBunBridge = Effect.fn("AntigravityPluginMcp.resolveBunBridge")(
  function* (input: {
    readonly bun?: Pick<
      BunBinary.BunRuntime["Service"],
      "state" | "executable" | "installedExecutable"
    >;
    readonly stateDir?: string;
    readonly sessionScope?: Scope.Scope;
    readonly warmupScope?: Scope.Scope;
    readonly bundleBytes?: Uint8Array;
    readonly sourceEntryPath?: string;
    readonly bunBridge?: BunAcpMcpBridgeConfig;
  }) {
    if (input.bunBridge !== undefined) {
      return { bridge: input.bunBridge, runtimeDir: undefined };
    }
    if (input.bun === undefined || input.stateDir === undefined) {
      return undefined;
    }
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    if (!supportsBunAcpMcpBridge(platform, arch)) {
      return undefined;
    }
    const executable = yield* BunBinary.resolveInstalledBun(input.bun);
    if (executable === undefined) {
      const installState = yield* input.bun.state;
      if (installState.state === "missing" || installState.state === "failed") {
        // Never block agy spawn on a download, and never tie warmup to sessionScope so short
        // sessions do not cancel Bun's background install before it finishes.
        const warmup = input.bun.executable.pipe(Effect.ignore);
        yield* input.warmupScope !== undefined
          ? warmup.pipe(Effect.forkIn(input.warmupScope))
          : warmup.pipe(Effect.forkDetach);
      }
      return undefined;
    }
    const materializeInput = {
      stateDir: input.stateDir,
      ...(input.bundleBytes === undefined ? {} : { bundleBytes: input.bundleBytes }),
      ...(input.sourceEntryPath === undefined ? {} : { sourceEntryPath: input.sourceEntryPath }),
    };
    const materialized = yield* materializeAcpMcpBridgeRuntime(materializeInput).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Could not materialize Bun acp-mcp-bridge runtime; falling back to self invocation.",
          { cause },
        ).pipe(Effect.as(undefined)),
      ),
    );
    if (materialized === undefined) return undefined;
    if (input.sessionScope !== undefined) {
      const maintainRuntime = BunChild.touchRuntime(
        materialized.dir,
        materialized.expectedFiles,
      ).pipe(
        Effect.flatMap((intact) =>
          intact
            ? Effect.void
            : materializeAcpMcpBridgeRuntime(materializeInput).pipe(
                Effect.asVoid,
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "Could not re-materialize pruned Bun acp-mcp-bridge runtime files.",
                    { cause, dir: materialized.dir },
                  ),
                ),
              ),
        ),
      );
      // Keep the runtime dir and files touched while the agy session lives so other builds and
      // OS temp cleaners never prune them; if anything was pruned anyway, re-materialize it.
      yield* Effect.sleep(BRIDGE_RUNTIME_TOUCH_INTERVAL).pipe(
        Effect.andThen(maintainRuntime),
        Effect.forever,
        Effect.forkIn(input.sessionScope),
      );
    }
    return {
      bridge: {
        executable,
        configPath: materialized.configPath,
        entryPath: materialized.entryPath,
      } satisfies BunAcpMcpBridgeConfig,
      runtimeDir: materialized.dir,
    };
  },
);

/**
 * Writes Onicode's plugin into the agy profile, each file only when its bytes differ. Paths are
 * absolute because agy expands no variables in a plugin's `mcp_config.json`, and an app update that
 * moves the executable rewrites them on the next spawn.
 */
export const ensureOnicodePlugin = Effect.fn("AntigravityPluginMcp.ensure")(function* (input: {
  readonly profileDirectory: string;
  readonly self: SelfInvocation;
  readonly bun?: Pick<
    BunBinary.BunRuntime["Service"],
    "state" | "executable" | "installedExecutable"
  >;
  readonly stateDir?: string;
  readonly sessionScope?: Scope.Scope;
  readonly warmupScope?: Scope.Scope;
  readonly bundleBytes?: Uint8Array;
  readonly sourceEntryPath?: string;
  readonly bunBridge?: BunAcpMcpBridgeConfig;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedBun = yield* resolvePluginBunBridge(input);
  const dir = pluginDirectory(path, input.profileDirectory);
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  for (const [name, contents] of Object.entries(pluginFiles(input.self, resolvedBun?.bridge))) {
    const target = path.join(dir, name);
    const current = yield* fileSystem
      .readFileString(target)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (current === contents) continue;
    // A rename replaces the file whole, so agy never reads half of it.
    const temp = `${target}.${yield* randomUuidV4}.tmp`;
    yield* fileSystem.writeFileString(temp, contents);
    yield* fileSystem
      .rename(temp, target)
      .pipe(Effect.onError(() => fileSystem.remove(temp).pipe(Effect.ignore)));
  }
  return {
    mode: resolvedBun === undefined ? ("self" as const) : ("bun" as const),
    ...(resolvedBun?.runtimeDir === undefined ? {} : { runtimeDir: resolvedBun.runtimeDir }),
  };
});
