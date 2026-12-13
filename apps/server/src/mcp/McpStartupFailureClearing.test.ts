import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpStartupFailureClearing from "./McpStartupFailureClearing.ts";

const makeTestLayer = () => {
  const settings = ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provide(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "onicode-mcp-startup-failure-clearing-",
        }),
      ),
    ),
  );
  const base = Layer.mergeAll(settings, McpProviderSessions.layer);
  return McpStartupFailureClearing.layer.pipe(
    Layer.provideMerge(base),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

it.effect("clears agent-configured MCP startup failures when the server is added to Onicode", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("claudeAgent");
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");
    const threadA = ThreadId.make("thread-a");
    const threadB = ThreadId.make("thread-b");
    const envServer = McpServerName.make("linear");
    const projectServer = McpServerName.make("figma");
    const unrelatedServer = McpServerName.make("jira");
    const existingSettingsServer = McpServerName.make("docs");

    const expectFailuresAfter = <A, E, R>(
      mutate: Effect.Effect<A, E, R>,
      expected: ReadonlyArray<readonly [string, ProjectId | null]>,
    ) =>
      Effect.gen(function* () {
        const beforeJson = JSON.stringify(
          (yield* sessions.startupFailures).map((entry) => [entry.name, entry.projectId] as const),
        );
        const waiter = yield* sessions.startupFailureChanges.pipe(
          Stream.map((entries) => entries.map((entry) => [entry.name, entry.projectId] as const)),
          Stream.filter((rows) => JSON.stringify(rows) !== beforeJson),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* mutate;
        const observed = yield* Fiber.join(waiter);
        assert.deepEqual(Option.getOrUndefined(observed), expected);
      });

    yield* settings.updateSettings({
      mcpServers: {
        [existingSettingsServer]: {
          enabled: true,
          transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
        },
      },
    });

    yield* sessions.set({
      environmentId: EnvironmentId.make("env"),
      threadId: threadA,
      providerSessionId: "session-a",
      providerInstanceId: instance,
      endpoint: "http://127.0.0.1/mcp",
      authorizationHeader: "Bearer token",
      browserToolsAvailable: false,
      mcpProject: { id: projectA, servers: new Set() },
      tools: {
        servers: [
          {
            name: existingSettingsServer,
            transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
          },
        ],
        disabledSkills: [],
        fingerprint: "fp-a",
      },
    });

    yield* sessions.set({
      environmentId: EnvironmentId.make("env"),
      threadId: threadB,
      providerSessionId: "session-b",
      providerInstanceId: instance,
      endpoint: "http://127.0.0.1/mcp",
      authorizationHeader: "Bearer token",
      browserToolsAvailable: false,
      mcpProject: { id: projectB, servers: new Set() },
      tools: {
        servers: [],
        disabledSkills: [],
        fingerprint: "fp-b",
      },
    });

    for (const name of [envServer, projectServer, unrelatedServer, existingSettingsServer]) {
      yield* sessions.reportStartup(threadA, instance, name, { canDisable: true });
    }
    yield* sessions.reportStartup(threadB, instance, envServer, { canDisable: true });
    yield* sessions.reportStartup(threadB, instance, projectServer, { canDisable: true });
    assert.deepEqual(
      (yield* sessions.startupFailures).map((entry) => [
        entry.name,
        entry.definedBy,
        entry.projectId,
      ]),
      [
        [envServer, "agent", projectA],
        [projectServer, "agent", projectA],
        [unrelatedServer, "agent", projectA],
        [existingSettingsServer, "settings", null],
        [envServer, "agent", projectB],
        [projectServer, "agent", projectB],
      ],
    );

    // Adding `linear` to environment-level Onicode MCP servers clears its agent-defined failures
    // across all projects, without disturbing unrelated failures.
    yield* expectFailuresAfter(
      settings.updateSettings({
        mcpServers: {
          [envServer]: {
            enabled: true,
            transport: { type: "http", url: "https://linear.example/mcp", headers: [] },
          },
        },
      }),
      [
        [projectServer, projectA],
        [unrelatedServer, projectA],
        [existingSettingsServer, null],
        [projectServer, projectB],
      ],
    );

    // Adding `figma` to projectA's Onicode MCP servers clears projectA's agent-defined failure
    // while keeping projectB's agent-defined failure intact.
    yield* expectFailuresAfter(
      settings.updateProjectMcpServer(projectA, projectServer, {
        enabled: true,
        transport: { type: "http", url: "https://figma.example/mcp", headers: [] },
      }),
      [
        [unrelatedServer, projectA],
        [existingSettingsServer, null],
        [projectServer, projectB],
      ],
    );

    // Disabling `jira` as an agent server still clears it.
    yield* expectFailuresAfter(
      settings.updateSettings({ disabledAgentMcpServers: [unrelatedServer] }),
      [
        [existingSettingsServer, null],
        [projectServer, projectB],
      ],
    );

    // Updating the settings-defined server's config still clears its settings failure.
    yield* expectFailuresAfter(
      settings.updateSettings({
        mcpServers: {
          [existingSettingsServer]: {
            enabled: false,
            transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
          },
        },
      }),
      [[projectServer, projectB]],
    );
  }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
);
