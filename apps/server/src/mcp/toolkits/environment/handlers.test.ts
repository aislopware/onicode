import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RepositoryMcpServerError,
  SecretRef,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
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
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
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
      const save = (
        server: {
          readonly url: string;
          readonly clientId: string;
          readonly callbackPort?: number;
        },
        keep = false,
      ) =>
        toolkit
          .handle("oni_mcp_server_update", {
            name: "gmail",
            server: {
              url: server.url,
              headers: keep ? { Authorization: { stored: true } } : { "X-Team": "a" },
              oauth: {
                clientId: server.clientId,
                ...(server.callbackPort === undefined ? {} : { callbackPort: server.callbackPort }),
                ...(keep ? { clientSecret: { stored: true } } : {}),
              },
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      const oauthOf = (patch: ServerSettingsPatch | undefined) => {
        const transport = patch?.mcpServers?.gmail?.transport;
        return transport?.type === "http" ? transport.oauth : undefined;
      };
      // Another spelling of the same address keeps the saved keys and pins, while updating callbackPort.
      const withPort = yield* save(
        { url: "https://GMAILMCP.googleapis.com/mcp/v1/", clientId: "cid", callbackPort: 3118 },
        true,
      );
      expect(oauthOf(saved.at(-1))).toMatchObject({ ...pins, callbackPort: 3118 });
      expect(withPort.at(-1)?.result).toEqual({
        servers: {
          gmail: {
            enabled: true,
            url: "https://GMAILMCP.googleapis.com/mcp/v1/",
            headers: { Authorization: { stored: true } },
            oauth: { clientId: "cid", callbackPort: 3118, clientSecret: { stored: true } },
          },
        },
      });
      // Omitting callbackPort clears it while keeping non-writable issuer/tokenEndpoint pins.
      yield* save({ url, clientId: "cid" }, true);
      expect(oauthOf(saved.at(-1))).toMatchObject(pins);
      expect(oauthOf(saved.at(-1))).not.toHaveProperty("callbackPort");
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
                        callbackPort: 4000,
                        clientSecret: { value: "s", sensitive: true },
                      },
                    },
                  },
                },
              },
              updateSettings: (patch) =>
                Effect.sync(() => {
                  saved.push(patch);
                  const next = patch.mcpServers?.gmail;
                  return {
                    ...DEFAULT_SERVER_SETTINGS,
                    mcpServers:
                      next === undefined || next === null
                        ? {}
                        : {
                            gmail: {
                              ...next,
                              transport:
                                next.transport.type === "http"
                                  ? {
                                      ...next.transport,
                                      headers: next.transport.headers.map((header) =>
                                        header.valueRedacted === true
                                          ? { ...header, value: "Bearer g" }
                                          : header,
                                      ),
                                      ...(next.transport.oauth?.clientSecret?.valueRedacted === true
                                        ? {
                                            oauth: {
                                              ...next.transport.oauth,
                                              clientSecret: {
                                                ...next.transport.oauth.clientSecret,
                                                value: "s",
                                              },
                                            },
                                          }
                                        : {}),
                                    }
                                  : next.transport,
                            },
                          },
                  };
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

it.effect("oni_instructions_propose allows a thread a full-access link started", () => {
  const proposals: Array<unknown> = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_instructions_propose", { scope: "environment", text: "Use pnpm." })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toEqual({ status: "approved", bytes: 9, oversized: false });
    expect(proposals).toHaveLength(1);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerEnvironment({
              getThreadShell: () =>
                Effect.succeed({
                  ...liveThreadShell(threadId),
                  linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "full-access" },
                }),
            }),
            Layer.mock(InstructionsService.InstructionsService)({}),
            Layer.mock(InstructionsProposals.InstructionsProposals)({
              propose: (input) =>
                Effect.sync(() => {
                  proposals.push(input);
                  return { status: "approved" as const, bytes: 9, oversized: false };
                }),
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect(
  "oni_instructions_peer and oni_plugin_peer refuse local threads, non-linked outside clients, and policy-capped linked callers",
  () =>
    Effect.gen(function* () {
      const baseLayer = McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            }),
            Layer.mock(InstructionsService.InstructionsService)({}),
            Layer.mock(InstructionsProposals.InstructionsProposals)({}),
            Layer.mock(PluginService.PluginService)({}),
            Layer.mock(HubApprovalRegistry.HubApprovalRegistry)({}),
          ),
        ),
      );
      const runPair = (scope?: McpInvocationContext.McpInvocationScope) =>
        Effect.gen(function* () {
          const toolkit = yield* EnvironmentToolkit;
          const instr = yield* toolkit
            .handle("oni_instructions_peer", { action: "prepare", scope: "environment" })
            .pipe(Stream.unwrap, Stream.runCollect);
          const plugin = yield* toolkit
            .handle("oni_plugin_peer", { action: "prepare_uninstall", id: PluginId.make("kit") })
            .pipe(Stream.unwrap, Stream.runCollect);
          return [instr.at(-1)?.result, plugin.at(-1)?.result] as const;
        }).pipe(
          scope === undefined
            ? (e) => e
            : Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provide(baseLayer),
        );

      // 1. Local full-access thread.
      const [localInstr, localPlugin] = yield* runPair();
      expect(localInstr).toMatchObject({ code: "capability_denied" });
      expect(localPlugin).toMatchObject({ code: "capability_denied" });

      // 2. Non-linked full-access outside OAuth client (behind discovery).
      const outsideClient: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:outside",
        thread: undefined,
        client: { sessionId: "session:outside", label: "Claude Code", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const [outsideInstr, outsidePlugin] = yield* runPair(outsideClient);
      expect(outsideInstr).toMatchObject({ code: "capability_denied" });
      expect(outsidePlugin).toMatchObject({ code: "capability_denied" });

      // 3. Full-access linked caller narrowed by managed policy ceiling below full-access.
      const policyCappedLink: McpInvocationContext.McpInvocationScope = {
        ...outsideClient,
        client: {
          sessionId: "session:link",
          label: "Onicode · Laptop",
          access: "full-access",
          linked: true,
          narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
        },
        runtimeModeCeiling: "auto",
      };
      const [cappedInstr, cappedPlugin] = yield* runPair(policyCappedLink);
      expect(cappedInstr).toMatchObject({ code: "capability_denied" });
      expect(cappedPlugin).toMatchObject({ code: "capability_denied" });
    }),
);

it.effect(
  "remote oni_instructions_propose and oni_plugin_* reject missing projectId and secretRef before calling peer",
  () => {
    const forwarded: Array<string> = [];
    const peerEnv = EnvironmentId.make("environment:remote-peer");
    const run = {
      id: RunId.make("run:remote"),
      ordinal: 1,
      status: "running",
      rootNodeId: "node:1",
    };
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const missingProject = yield* toolkit
        .handle("oni_instructions_propose", {
          environmentId: peerEnv,
          scope: "project",
          text: "Use pnpm.",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const installSecret = yield* toolkit
        .handle("oni_plugin_install", {
          environmentId: peerEnv,
          source: { path: "/plugins/kit" },
          userConfig: {
            token: { secretRef: SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef") },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const updateSecret = yield* toolkit
        .handle("oni_plugin_update", {
          environmentId: peerEnv,
          id: PluginId.make("kit"),
          userConfig: {
            token: { secretRef: SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef") },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(missingProject.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(installSecret.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(updateSecret.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(forwarded).toEqual([]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provide(
            Layer.mock(PeerForwarding.PeerForwarding)({
              call: (_scope, tool) => {
                forwarded.push(tool.name);
                return Effect.die("must not reach peer");
              },
              linkLabel: () => Effect.succeed("MacBook Pro"),
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              layerEnvironment({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
                getLiveThreadRecords: () =>
                  Effect.succeed({ runs: [run] } as unknown as OrchestrationV2ThreadProjection),
              }),
              Layer.mock(InstructionsService.InstructionsService)({}),
              Layer.mock(InstructionsProposals.InstructionsProposals)({}),
              Layer.mock(PluginService.PluginService)({}),
              Layer.mock(HubApprovalRegistry.HubApprovalRegistry)({}),
            ),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "remote plugin consent handles replyLost, partial apply_update, interruption, and whitespace number config",
  () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("environment:macbook");
      const run: OrchestrationV2Run = {
        id: RunId.make("run:remote-consent"),
        ordinal: 1,
        status: "running",
        rootNodeId: "node:1",
      } as unknown as OrchestrationV2Run;
      const surfaces = {
        commands: [],
        skills: [],
        agents: [],
        hooks: { format: "claude" as const, events: ["Stop"] },
        mcpServers: [],
        rules: [],
        lspServers: [],
        outputStyles: [],
        monitors: [],
        bin: [],
      };
      const baseSummary: PluginSummary = {
        id: PluginId.make("kit"),
        name: "kit",
        version: "1.0.0",
        format: "claude",
        source: { type: "git", url: "https://example.com/kit.git" },
        enabled: true,
        surfaces,
        mcpServerNames: [],
        executables: [],
        userConfigFields: [
          { key: "port", title: "Port", type: "number", sensitive: false, required: false },
        ],
        userConfig: {},
        missingConfig: [],
        warnings: [],
        installedAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      };
      const stagingId = PluginStagingId.make("staging:peer:1");
      const freshInspection: PluginInspection = {
        stagingId,
        id: PluginId.make("kit"),
        name: "kit",
        version: "2.0.0",
        format: "claude",
        source: baseSummary.source,
        surfaces,
        executables: ["hook Stop: audit.sh"],
        files: [{ path: "hooks/hooks.json", size: 10, executable: false }],
        fileCount: 1,
        totalBytes: 10,
        warnings: [],
        userConfigFields: baseSummary.userConfigFields,
      };
      const inspection: PluginInspection = {
        ...freshInspection,
        update: {
          fromVersion: "1.0.0",
          added: [],
          removed: [],
          modified: ["hooks/hooks.json"],
          executablesAdded: ["hook Stop: audit.sh"],
          surfacesChanged: [],
          changed: true,
        },
      };

      const cards = yield* Ref.make<ReadonlyArray<HubApprovalRegistry.HubConfirmation>>([]);
      const withdrawn = yield* Ref.make<ReadonlyArray<string>>([]);
      const discarded = yield* Ref.make<ReadonlyArray<string>>([]);
      const mode = yield* Ref.make<"reply_lost" | "settings_fail" | "block_commit">("reply_lost");
      const commitStarted = yield* Deferred.make<void>();

      const layer = McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provide(
          Layer.mock(PeerForwarding.PeerForwarding)({
            linkLabel: () => Effect.succeed("MacBook Pro"),
            call: (_scope, tool, _env, raw) =>
              Effect.gen(function* () {
                const params = raw as Record<string, unknown>;
                if (tool.name === "oni_plugin_update") {
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "settings save failed",
                  });
                }
                if (params.action === "inspect") {
                  return { kind: "staged", inspection } as never;
                }
                if (params.action === "check_update") {
                  return { kind: "staged", plugin: baseSummary, inspection } as never;
                }
                if (params.action === "discard_staging") {
                  yield* Ref.update(discarded, (all) => [
                    ...all,
                    `${String(params.stagingId)}:${String(params.outcome)}`,
                  ]);
                  return { kind: "discarded" } as never;
                }
                const current = yield* Ref.get(mode);
                if (params.action === "install") {
                  if (current === "reply_lost") {
                    return yield* PeerMcpClient.transportFailure.replyLost;
                  }
                  yield* Deferred.succeed(commitStarted, undefined);
                  return yield* Effect.never;
                }
                if (params.action === "apply_update") {
                  return { kind: "updated", plugin: { ...baseSummary, version: "2.0.0" } } as never;
                }
                return yield* Effect.die(`unexpected peer action ${String(params.action)}`);
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              getLiveThreadRecords: () =>
                Effect.succeed({ runs: [run] } as unknown as OrchestrationV2ThreadProjection),
            }),
            Layer.mock(InstructionsService.InstructionsService)({}),
            Layer.mock(InstructionsProposals.InstructionsProposals)({}),
            Layer.mock(PluginService.PluginService)({
              inspect: () => Effect.succeed(freshInspection),
              discardStaging: () => Effect.void,
            }),
            Layer.mock(HubApprovalRegistry.HubApprovalRegistry)({
              confirm: (card) =>
                Ref.update(cards, (all) => [...all, card]).pipe(Effect.as("accept" as const)),
              withdrawApproval: (card) => Ref.update(withdrawn, (all) => [...all, card.key]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        // 1. Whitespace-only number setting is rejected before any card opens.
        const badNumber = yield* toolkit
          .handle("oni_plugin_install", {
            source: { path: "/plugins/kit" },
            userConfig: { port: "   " },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(badNumber.at(-1)?.result).toMatchObject({ code: "invalid_request" });
        expect(yield* Ref.get(cards)).toHaveLength(0);

        // 2. replyLost after install leaves card intact and does not race-discard staging.
        const lost = yield* toolkit
          .handle("oni_plugin_install", {
            environmentId: peerEnv,
            source: { url: "https://example.com/kit.git" },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(lost.at(-1)?.result).toMatchObject({ code: "orchestration_error" });
        const [firstCard] = yield* Ref.get(cards);
        expect(firstCard?.key).toBe(`plugin:${peerEnv}:${stagingId}`);
        expect(firstCard?.prompt).toContain("on MacBook Pro");
        expect(yield* Ref.get(withdrawn)).toEqual([]);
        expect(yield* Ref.get(discarded)).toEqual([]);

        // 3. Partial apply_update (upgrade succeeded, settings failed) keeps approval card intact.
        yield* Ref.set(mode, "settings_fail");
        const partial = yield* toolkit
          .handle("oni_plugin_update", {
            environmentId: peerEnv,
            id: PluginId.make("kit"),
            update: true,
            enabled: false,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(partial.at(-1)?.result).toMatchObject({ code: "invalid_request" });
        expect(yield* Ref.get(withdrawn)).toEqual([]);

        // 4. Post-approval fiber interruption withdraws the card and discards remote staging.
        yield* Ref.set(mode, "block_commit");
        const fiber = yield* toolkit
          .handle("oni_plugin_install", {
            environmentId: peerEnv,
            source: { url: "https://example.com/kit.git" },
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(commitStarted);
        yield* Fiber.interrupt(fiber);
        expect(yield* Ref.get(withdrawn)).toEqual([`plugin:${peerEnv}:${stagingId}`]);
        expect(yield* Ref.get(discarded)).toEqual([`${stagingId}:abandoned`]);
      }).pipe(Effect.provide(layer));
    }),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3998)}🇺🇸`)).toMatchObject({
    customInstructions: `${"a".repeat(3998)}🇺🇸`,
    truncated: false,
  });
  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect(
  "oni_instructions_propose rejects linked repo prepare responses that omit repoScopeKey",
  () => {
    const peerEnv = EnvironmentId.make("env-peer-instructions");
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("oni_instructions_propose", {
          environmentId: peerEnv,
          scope: "project",
          syncedScope: "repo",
          projectId: ProjectId.make("project:peer-1"),
          text: "Always lint.",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("repository identity"),
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provide(
            Layer.mock(PeerForwarding.PeerForwarding)({
              linkLabel: () => Effect.succeed("MacBook Pro"),
              call: () =>
                Effect.succeed({
                  text: "",
                  updatedAt: null,
                  bytes: 0,
                  warnBytes: 32_768,
                  syncedScopeApplied: "repo",
                } as never),
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              layerEnvironment({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              }),
              Layer.mock(InstructionsService.InstructionsService)({}),
              Layer.mock(InstructionsProposals.InstructionsProposals)({
                proposeWith: (input) =>
                  input.target.read.pipe(
                    Effect.as({ status: "declined" as const, bytes: 0, oversized: false }),
                  ),
              }),
            ),
          ),
        ),
      ),
    );
  },
);
