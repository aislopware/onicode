import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RepositoryMcpServerError,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  PluginId,
  type PluginInspection,
  PluginStagingId,
  type PluginSummary,
  RunId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as HubApprovalRegistry from "../../../codeMode/HubApprovalRegistry.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as InstructionsProposals from "../../../instructions/InstructionsProposals.ts";
import * as InstructionsService from "../../../instructions/InstructionsService.ts";
import * as PluginService from "../../../plugins/PluginService.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as RepositoryMcpServers from "../../RepositoryMcpServers.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
  readonly repository?: Partial<RepositoryMcpServers.RepositoryMcpServers["Service"]>;
  readonly getLiveThreadRecords?: ThreadManagement.ThreadManagementService["Service"]["getLiveThreadRecords"];
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(McpSignIn.McpSignIn)({
      // Saves as settings would; sign-in cleanup is McpSignIn's own concern, tested there.
      saveServer: (input) =>
        input.projectId !== undefined
          ? overrides.updateProjectMcpServer === undefined
            ? Effect.die("updateProjectMcpServer not mocked")
            : overrides.updateProjectMcpServer(input.projectId, input.name, input.config)
          : overrides.updateSettings === undefined
            ? Effect.die("updateSettings not mocked")
            : overrides.updateSettings({ mcpServers: { [input.name]: input.config } }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
      ...(overrides.getLiveThreadRecords === undefined
        ? {}
        : { getLiveThreadRecords: overrides.getLiveThreadRecords }),
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId, workspaceRoot: "/repo" } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(RepositoryMcpServers.RepositoryMcpServers)(overrides.repository ?? {}),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = layerEnvironment({
      getThreadShell: () =>
        Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("oni_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("oni_environment_read tells agents how loaded the machine is", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      machine: {
        pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
        cpuCount: 16,
        cpuUsedPercent: 93,
        memoryAvailableGb: 3.3,
        memoryTotalGb: 64,
        diskFreeGb: 812,
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it.effect("oni_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          // Sessions leave it out until the variable is set.
          missingVariables: ["LINEAR_TEAM"],
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("oni_mcp_server_update refuses to keep a secret it would drop", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const elsewhere = "https://elsewhere.example/mcp";
    for (const [server, code, message] of [
      [
        { command: "linear-mcp", env: { Authorization: { stored: true } } },
        "not_found",
        "No secret is stored",
      ],
      // Saved keys go only to the address they were saved for, and a client secret to its client.
      [
        { url: elsewhere, headers: { Authorization: { stored: true } } },
        "invalid_request",
        "stays with the old `url`",
      ],
      [
        { url: elsewhere, oauth: { clientId: "lin", clientSecret: { stored: true } } },
        "invalid_request",
        "stays with the old `url`",
      ],
      [
        {
          url: "https://mcp.linear.app/mcp",
          oauth: { clientId: "other", clientSecret: { stored: true } },
        },
        "invalid_request",
        "belongs to the old `clientId`",
      ],
    ] as const) {
      const result = yield* toolkit
        .handle("oni_mcp_server_update", { name: "linear", server })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({
        code,
        message: expect.stringContaining(message),
      });
    }
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                    oauth: { clientId: "lin", clientSecret: { value: "s", sensitive: true } },
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect(
  "oni_mcp_server_update keeps the issuer and token endpoint pinned for that client",
  () => {
    const saved: Array<ServerSettingsPatch> = [];
    const url = "https://gmailmcp.googleapis.com/mcp/v1";
    const pins = {
      issuer: "https://accounts.google.com",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
    };
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const save = (server: { readonly url: string; readonly clientId: string }, keep = false) =>
        toolkit
          .handle("oni_mcp_server_update", {
            name: "gmail",
            server: {
              url: server.url,
              headers: keep ? { Authorization: { stored: true } } : { "X-Team": "a" },
              oauth: {
                clientId: server.clientId,
                ...(keep ? { clientSecret: { stored: true } } : {}),
              },
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      const oauthOf = (patch: ServerSettingsPatch | undefined) => {
        const transport = patch?.mcpServers?.gmail?.transport;
        return transport?.type === "http" ? transport.oauth : undefined;
      };
      // Another spelling of the same address keeps the saved keys and the pins.
      yield* save({ url: "https://GMAILMCP.googleapis.com/mcp/v1/", clientId: "cid" }, true);
      expect(oauthOf(saved.at(-1))).toMatchObject(pins);
      // They belong to that client at that server: a new client or address starts without them.
      for (const moved of [
        { url: "https://elsewhere.example/mcp", clientId: "cid" },
        { url, clientId: "other" },
      ]) {
        yield* save(moved);
        expect(oauthOf(saved.at(-1))).not.toHaveProperty("issuer");
        expect(oauthOf(saved.at(-1))).not.toHaveProperty("tokenEndpoint");
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                mcpServers: {
                  gmail: {
                    enabled: true,
                    transport: {
                      type: "http",
                      url,
                      headers: [{ name: "Authorization", value: "Bearer g", sensitive: true }],
                      oauth: {
                        clientId: "cid",
                        ...pins,
                        clientSecret: { value: "s", sensitive: true },
                      },
                    },
                  },
                },
              },
              updateSettings: (patch) =>
                Effect.sync(() => {
                  saved.push(patch);
                  return DEFAULT_SERVER_SETTINGS;
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "oni_mcp_server_update with only `enabled` switches the project's own server, else the environment's",
  () => {
    const linear = {
      enabled: true,
      transport: {
        type: "http" as const,
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
      },
      repository: { name: "linear", sha256: "abc" },
    };
    const docs = {
      enabled: false,
      transport: { type: "stdio" as const, command: "docs-mcp", args: [], env: [] },
    };
    const saved: unknown[] = [];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "linear", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "search", server: {} })
        .pipe(Stream.unwrap, Stream.runCollect);
      yield* toolkit
        .handle("oni_mcp_server_update", { name: "docs", server: { enabled: true } })
        .pipe(Stream.unwrap, Stream.runCollect);
      yield* toolkit
        .handle("oni_mcp_server_update", { name: "docs", server: { command: "docs-mcp-2" } })
        .pipe(Stream.unwrap, Stream.runCollect);
      const missing = yield* toolkit
        .handle("oni_mcp_server_update", { name: "missing", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      // A name `Object.prototype` holds is no server either.
      const inherited = yield* toolkit
        .handle("oni_mcp_server_update", {
          projectId,
          name: "constructor",
          server: { enabled: false },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const oauthOnly = yield* toolkit
        .handle("oni_mcp_server_update", {
          name: "linear",
          server: { oauth: { clientId: "c" } },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const projectOauthOnly = yield* toolkit
        .handle("oni_mcp_server_update", {
          projectId,
          name: "docs",
          server: { oauth: { clientId: "c" } },
        })
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(saved).toEqual([
        [projectId, "docs", { enabled: false }],
        [projectId, "linear", { ...linear, enabled: false }],
        [projectId, "search", { enabled: false }],
        { mcpServers: { docs: { ...docs, enabled: true } } },
        {
          mcpServers: {
            docs: { ...docs, transport: { ...docs.transport, command: "docs-mcp-2" } },
          },
        },
      ]);
      expect(missing.at(-1)?.result).toMatchObject({
        code: "not_found",
        message: "No server by that name; give `command` or `url` to add one.",
      });
      expect(inherited.at(-1)?.result).toMatchObject({ code: "not_found" });
      expect(oauthOnly.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(projectOauthOnly.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(result.at(-1)?.result).toEqual({
        servers: {
          linear: {
            enabled: true,
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: { stored: true } },
            repository: "linear",
          },
          docs: { enabled: false },
        },
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                mcpServers: {
                  docs,
                  search: { ...docs, enabled: true },
                  linear: {
                    enabled: true,
                    transport: { type: "http", url: "https://linear.example/mcp", headers: [] },
                  },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    defaultAutoPull: false,
                    mcpServers: { linear, search: { enabled: false } },
                  },
                },
              },
              updateProjectMcpServer: (id, name, server) =>
                Effect.sync(() => {
                  saved.push([id, name, server]);
                  return {
                    ...DEFAULT_SERVER_SETTINGS,
                    projectSettingsOverrides: {
                      [id]: { mcpServers: { linear, [name]: server! } },
                    },
                  };
                }),
              updateSettings: (patch) =>
                Effect.sync(() => {
                  saved.push(patch);
                  return DEFAULT_SERVER_SETTINGS;
                }),
            }),
          ),
        ),
      ),
    );
  },
);

const layerInstructions = (
  propose: InstructionsProposals.InstructionsProposals["Service"]["propose"],
  read: InstructionsService.InstructionsService["Service"]["read"] = () =>
    Effect.die("read not mocked"),
) =>
  McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        Layer.mock(InstructionsService.InstructionsService)({ read }),
        Layer.mock(InstructionsProposals.InstructionsProposals)({ propose }),
      ),
    ),
  );

it.effect("oni_instructions_read defaults to the calling thread's project", () => {
  const reads: Array<unknown> = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_instructions_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(reads).toEqual([{ projectId: "project:mcp-test" }]);
    expect(result.at(-1)?.result).toEqual({
      environment: { text: "Use pnpm.", updatedAt: "2026-12-01", bytes: 9 },
      project: { projectId: "project:mcp-test", text: "", updatedAt: null, bytes: 0 },
      warnBytes: 32_768,
    });
  }).pipe(
    Effect.provide(
      layerInstructions(
        () => Effect.die("propose not expected"),
        (input) =>
          Effect.sync(() => {
            reads.push(input);
            return {
              environment: {
                scope: { type: "environment" as const },
                text: "Use pnpm.",
                updatedAt: "2026-12-01",
                bytes: 9,
              },
              project: {
                scope: { type: "project" as const, projectId: ProjectId.make("project:mcp-test") },
                text: "",
                updatedAt: null,
                bytes: 0,
              },
              warnBytes: 32_768,
            };
          }),
      ),
    ),
  );
});

it.effect("oni_instructions_propose asks on the calling thread's live run", () => {
  const proposals: Array<unknown> = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_instructions_propose", { scope: "project", text: "Use pnpm." })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(proposals).toEqual([
      {
        threadId,
        runId: "run:mcp-test",
        scope: { type: "project", projectId: "project:mcp-test" },
        text: "Use pnpm.",
        reason: undefined,
      },
    ]);
    expect(result.at(-1)?.result).toEqual({ status: "declined", bytes: 0, oversized: false });
  }).pipe(
    Effect.provide(
      layerInstructions((input) =>
        Effect.sync(() => {
          proposals.push(input);
          return { status: "declined" as const, bytes: 0, oversized: false };
        }),
      ),
    ),
  );
});
it.effect("oni_instructions_propose refuses a thread a link started below full access", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_instructions_propose", { scope: "environment", text: "Use pnpm." })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerEnvironment({
              getThreadShell: () =>
                Effect.succeed({
                  ...liveThreadShell(threadId),
                  linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "auto" },
                }),
            }),
            Layer.mock(InstructionsService.InstructionsService)({}),
            Layer.mock(InstructionsProposals.InstructionsProposals)({
              propose: () => Effect.die("a linked thread must not raise a card"),
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "oni_mcp_servers_read lists a project's repository suggestions, which oni_mcp_repository_server_trust trusts",
  () => {
    const trusted: unknown[] = [];
    const suggestion = {
      name: "db",
      savedAs: "db",
      summary: "node ./scripts/db.js",
      variables: [],
      sha256: "f00",
      state: "suggested" as const,
      runsWorkspaceFile: true,
    };
    const docs = {
      enabled: true,
      transport: { type: "stdio" as const, command: "node", args: ["./scripts/db.js"], env: [] },
      repository: { name: "db", sha256: "f00" },
    };
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const read = yield* toolkit
        .handle("oni_mcp_servers_read", { projectId })
        .pipe(Stream.unwrap, Stream.runCollect);
      const trust = yield* toolkit
        .handle("oni_mcp_repository_server_trust", { projectId, name: "db", sha256: "f00" })
        .pipe(Stream.unwrap, Stream.runCollect);
      const stale = yield* toolkit
        .handle("oni_mcp_repository_server_trust", { projectId, name: "db", sha256: "old" })
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(read.at(-1)?.result).toEqual({ servers: {}, suggested: [suggestion] });
      expect(trust.at(-1)?.result).toEqual({
        servers: {
          db: {
            enabled: true,
            command: "node",
            args: ["./scripts/db.js"],
            env: {},
            repository: "db",
          },
        },
      });
      expect(stale.at(-1)?.result).toMatchObject({ code: "conflict" });
      expect(trusted).toEqual([
        [{ projectId, name: "db", sha256: "f00" }, "/repo"],
        [{ projectId, name: "db", sha256: "old" }, "/repo"],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              repository: {
                list: () => Effect.succeed({ found: true, servers: [suggestion] }),
                trust: (input, root) =>
                  Effect.suspend(() => {
                    trusted.push([input, root]);
                    return input.sha256 === "f00"
                      ? Effect.succeed({
                          ...DEFAULT_SERVER_SETTINGS,
                          projectSettingsOverrides: { [projectId]: { mcpServers: { db: docs } } },
                        })
                      : Effect.fail(
                          new RepositoryMcpServerError({ message: "db changed.", changed: true }),
                        );
                  }),
              },
            }),
          ),
        ),
      ),
    );
  },
);

const surfaces = {
  skills: [],
  commands: [],
  agents: [],
  hooks: { format: "claude" as const, events: ["Stop"] },
  mcpServers: [],
  rules: [],
  lspServers: [],
  outputStyles: [],
  monitors: [],
  bin: [],
};
const kitInspection: PluginInspection = {
  stagingId: PluginStagingId.make("staging:kit"),
  id: PluginId.make("kit"),
  name: "kit",
  format: "claude",
  source: { type: "local", path: "/plugins/kit" },
  surfaces,
  executables: ["hook Stop: notify.sh"],
  files: [{ path: "hooks/hooks.json", size: 10, executable: false }],
  fileCount: 1,
  totalBytes: 10,
  warnings: [],
  userConfigFields: [],
};
const kitSummary: PluginSummary = {
  id: PluginId.make("kit"),
  name: "kit",
  format: "claude",
  source: kitInspection.source,
  enabled: true,
  surfaces,
  mcpServerNames: [],
  executables: kitInspection.executables,
  userConfigFields: [],
  userConfig: {},
  missingConfig: [],
  warnings: [],
  installedAt: "2026-12-06T00:00:00.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
};

it.effect(
  "oni_plugin_install shows what the plugin runs on a card, installs only on approval, and looks again for a provider install it has not seen",
  () =>
    Effect.gen(function* () {
      const answers = yield* Ref.make<ReadonlyArray<"decline" | "accept">>([
        "decline",
        "accept",
        "accept",
      ]);
      const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const log = (entry: string) => Ref.update(calls, (all) => [...all, entry]);
      const run = {
        id: RunId.make("run:plugins"),
        ordinal: 1,
        status: "running",
        rootNodeId: "node:1",
      };
      const runs = yield* Ref.make([run as unknown as OrchestrationV2Run]);
      const layer = McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              getLiveThreadRecords: () =>
                Ref.get(runs).pipe(
                  Effect.map(
                    (live) => ({ runs: live }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
            }),
            Layer.mock(PluginService.PluginService)({
              list: Effect.succeed({ plugins: [], native: [] }),
              get: () => Effect.succeed(kitSummary),
              rescanNative: log("rescan").pipe(
                Effect.as({
                  plugins: [],
                  native: [
                    {
                      provider: "claude" as const,
                      nativeId: "kit@market",
                      name: "kit",
                      path: "/native/kit",
                      state: "duplicate" as const,
                    },
                    // Found by this look, which imported it.
                    {
                      provider: "codex" as const,
                      nativeId: "fresh@market",
                      name: "fresh",
                      path: "/native/fresh",
                      state: "imported" as const,
                      pluginId: PluginId.make("kit"),
                    },
                  ],
                }),
              ),
              inspect: (source) =>
                (source.type === "native" ? log(`inspect ${source.nativeId}`) : Effect.void).pipe(
                  Effect.as(kitInspection),
                ),
              install: ({ stagingId }) => log(`install ${stagingId}`).pipe(Effect.as(kitSummary)),
              discardStaging: (stagingId) => log(`discard ${stagingId}`),
            }),
            Layer.mock(HubApprovalRegistry.HubApprovalRegistry)({
              confirm: ({ prompt, runId }) =>
                Effect.gen(function* () {
                  expect(runId).toBe(run.id);
                  yield* Ref.update(prompts, (all) => [...all, prompt]);
                  const [answer, ...rest] = yield* Ref.get(answers);
                  yield* Ref.set(answers, rest);
                  return answer!;
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        const install = toolkit
          .handle("oni_plugin_install", { source: { path: "/plugins/kit" } })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect((yield* install).at(-1)?.result).toEqual({ status: "declined" });
        expect((yield* install).at(-1)?.result).toEqual({
          status: "installed",
          plugin: kitSummary,
        });
        const native = yield* toolkit
          .handle("oni_plugin_install", { source: { nativeId: "kit@market" } })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(native.at(-1)?.result).toEqual({ status: "installed", plugin: kitSummary });
        const fresh = yield* toolkit
          .handle("oni_plugin_install", { source: { nativeId: "fresh@market" } })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(fresh.at(-1)?.result).toEqual({ status: "installed", plugin: kitSummary });
        // A setting the plugin lacks fails before the card, and the review is dropped.
        const unknownSetting = yield* toolkit
          .handle("oni_plugin_install", {
            source: { path: "/plugins/kit" },
            userConfig: { region: "eu" },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(unknownSetting.at(-1)?.result).toMatchObject({ code: "invalid_request" });
        // Without a live run no card can show, so nothing is fetched.
        yield* Ref.set(runs, []);
        const outsideTurn = yield* toolkit
          .handle("oni_plugin_install", { source: { nativeId: "kit@market" } })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(outsideTurn.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      }).pipe(Effect.provide(layer));
      expect(yield* Ref.get(calls)).toEqual([
        "discard staging:kit",
        "install staging:kit",
        "rescan",
        "inspect kit@market",
        "install staging:kit",
        "rescan",
        "discard staging:kit",
      ]);
      expect(yield* Ref.get(prompts)).toHaveLength(3);
      expect((yield* Ref.get(prompts))[0]).toContain("- hook Stop: notify.sh");
    }),
);
