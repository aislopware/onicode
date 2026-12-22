import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";

const layerTest = ProviderHostLive.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
      shouldRunScopeWork: () => Effect.succeed(false),
    } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "provider-host-test" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("tells providers whether an agent is working", () =>
  Effect.gen(function* () {
    const host = yield* ProviderHost.ProviderHost;
    const sql = yield* SqlClient.SqlClient;
    expect(yield* host.hasActiveRuns!).toBe(false);
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (
        'busy', 'thread-busy', 'claudeAgent', 'idle', '2026-09-01T00:00:00.000Z',
        ${JSON.stringify({
          status: "idle",
          pendingBackgroundTasks: [{ kind: "subagent", taskId: "task-1", itemId: "item-1" }],
        })}
      )
    `;
    expect(yield* host.hasActiveRuns!).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);
