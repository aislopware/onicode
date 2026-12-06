// Code mode's connections to the user's MCP servers follow the settings and plugin changes that
// touch them, reading the login shell once for all threads.
import type { ServerSettings as Settings } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { withLoginShellMemo } from "../../mcp/mcpEnvironmentReferences.ts";
import * as PluginService from "../../plugins/PluginService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { canonicalJson, sha256Hex } from "../codeModeHash.ts";
import * as UpstreamMcpPool from "./UpstreamMcpPool.ts";

/** What code mode's pool reads from settings; a change elsewhere leaves its servers as they are. */
const codeModeServersDigest = (settings: Settings) =>
  sha256Hex(
    canonicalJson([
      settings.mcpServers,
      Object.entries(settings.projectSettingsOverrides).map(([id, entry]) => [
        id,
        entry.mcpServers,
      ]),
    ]),
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const pool = yield* UpstreamMcpPool.UpstreamMcpPool;
    const changes = yield* settings.subscribeChanges;
    let digest = yield* settings.getSettings.pipe(
      Effect.map(codeModeServersDigest),
      Effect.orElseSucceed(() => undefined),
    );
    yield* changes.pipe(
      Stream.runForEach((next) =>
        Effect.gen(function* () {
          const changed = codeModeServersDigest(next);
          if (changed === digest) return;
          digest = changed;
          yield* withLoginShellMemo(pool.policyChanged);
        }),
      ),
      Effect.forkScoped,
    );
    // An installed, updated, switched or removed plugin changes the servers code mode reaches.
    const plugins = yield* Effect.serviceOption(PluginService.PluginService);
    if (Option.isSome(plugins)) {
      yield* plugins.value.changes.pipe(
        Stream.drop(1),
        Stream.runForEach(() => withLoginShellMemo(pool.policyChanged)),
        Effect.forkScoped,
      );
    }
  }),
);
