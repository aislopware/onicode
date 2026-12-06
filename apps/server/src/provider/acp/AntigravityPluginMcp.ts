import { type SelfInvocation, selfInvocationArgs } from "@onicode/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ONICODE_PLUGIN_SERVER_NAME } from "@onicode/provider-core/server/mcpSession";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";

/**
 * `agy acp` 1.5.25 serves profile plugins' MCP servers with the plugin's own `timeoutSeconds`, so
 * a long Onicode tool call is not cut at the 180 s session-server limit.
 */
export const PLUGIN_MCP_RELEASE = [1, 5, 25] as const;

const PLUGIN_NAME = "onicode";
/** The longest Onicode tool call, so agy never cuts one short. */
const PLUGIN_MCP_TIMEOUT_SECONDS = 3900;

const pluginDirectory = (path: Path.Path, profileDirectory: string) =>
  path.join(profileDirectory, "config", "plugins", PLUGIN_NAME);

/** Where agy keeps the tool list it read from the plugin server, which reads must reach. */
export const lazySchemasDir = (path: Path.Path, profileDirectory: string) =>
  path.join(profileDirectory, "antigravity-acp", "mcp", ONICODE_PLUGIN_SERVER_NAME);

const pluginFiles = (self: SelfInvocation) => ({
  "plugin.json": `${JSON.stringify({ name: PLUGIN_NAME }, null, 2)}\n`,
  "mcp_config.json": `${JSON.stringify(
    {
      mcpServers: {
        [PLUGIN_NAME]: {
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

/**
 * Writes Onicode's plugin into the agy profile, each file only when its bytes differ. Paths are
 * absolute because agy expands no variables in a plugin's `mcp_config.json`, and an app update that
 * moves the executable rewrites them on the next spawn.
 */
export const ensureOnicodePlugin = Effect.fn("AntigravityPluginMcp.ensure")(function* (input: {
  readonly profileDirectory: string;
  readonly self: SelfInvocation;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = pluginDirectory(path, input.profileDirectory);
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  for (const [name, contents] of Object.entries(pluginFiles(input.self))) {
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
});

/**
 * Removes Onicode's plugin from a profile an agy before `PLUGIN_MCP_RELEASE` runs, which gets
 * Onicode through the session. The plugin route writes it back on its next spawn.
 */
export const removeOnicodePlugin = Effect.fn("AntigravityPluginMcp.remove")(function* (input: {
  readonly profileDirectory: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.remove(pluginDirectory(path, input.profileDirectory), {
    recursive: true,
    force: true,
  });
});
