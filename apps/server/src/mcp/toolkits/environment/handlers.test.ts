import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestratorMcpFailure,
  PluginId,
  PluginStagingId,
  ProjectId,
  ProviderInstanceId,
  RepositoryMcpServerError,
  RunId,
  SecretRef,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type PluginInspection,
  type PluginSummary,
  type ServerSettings,
} from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as HubApprovalRegistry from "../../../codeMode/HubApprovalRegistry.ts";
import * as InstructionsProposals from "../../../instructions/InstructionsProposals.ts";
import * as InstructionsService from "../../../instructions/InstructionsService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as AgentInstructions from "../../../persistence/AgentInstructions.ts";
import * as Plugins from "../../../persistence/Plugins.ts";
import * as PluginService from "../../../plugins/PluginService.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as RepositoryMcpServers from "../../RepositoryMcpServers.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly realSettings?: boolean;
    readonly getThreadShell?: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
    readonly getLiveThreadRecords?: ThreadManagement.ThreadManagementService["Service"]["getLiveThreadRecords"];
    readonly repository?: Partial<RepositoryMcpServers.RepositoryMcpServers["Service"]>;
    readonly instructions?: Partial<InstructionsService.InstructionsService["Service"]>;
    readonly instructionsProposals?: Partial<
      InstructionsProposals.InstructionsProposals["Service"]
    >;
    readonly plugins?: Partial<PluginService.PluginService["Service"]>;
    readonly hubApproval?: Partial<HubApprovalRegistry.HubApprovalRegistry["Service"]>;
    readonly peerForwarding?: Partial<PeerForwarding.PeerForwarding["Service"]>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "oni-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
    ...(overrides.realSettings === undefined ? {} : { realSettings: overrides.realSettings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerThreads =
    overrides.getThreadShell === undefined && overrides.getLiveThreadRecords === undefined
      ? layerSupport
      : Layer.merge(
          layerSupport,
          Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.map(ThreadManagement.ThreadManagementService, (real) =>
              ThreadManagement.ThreadManagementService.of({
                ...real,
                ...(overrides.getThreadShell === undefined
                  ? {}
                  : { getThreadShell: overrides.getThreadShell }),
                ...(overrides.getLiveThreadRecords === undefined
                  ? {}
                  : { getLiveThreadRecords: overrides.getLiveThreadRecords }),
              }),
            ),
          ).pipe(Layer.provide(layerSupport)),
        );
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerThreads
      : Layer.merge(
          layerThreads,
          Layer.effect(
            SecretRequests.SecretRequests,
            Effect.map(SecretRequests.SecretRequests, (real) =>
              SecretRequests.SecretRequests.of({
                ...real,
                consume: overrides.consumeSecret!,
              }),
            ),
          ).pipe(Layer.provide(layerThreads)),
        );
  const layerPeer =
    overrides.peerForwarding === undefined
      ? layerSecrets
      : Layer.merge(
          layerSecrets,
          Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.map(PeerForwarding.PeerForwarding, (real) =>
              PeerForwarding.PeerForwarding.of({
                ...real,
                ...overrides.peerForwarding,
              }),
            ),
          ).pipe(Layer.provide(layerSecrets)),
        );
  const layerSignIn = Layer.merge(
    layerPeer,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerPeer),
    ),
  );
  const layerRepoMcp =
    overrides.repository === undefined
      ? RepositoryMcpServers.layer.pipe(Layer.provide(layerSignIn))
      : Layer.effect(
          RepositoryMcpServers.RepositoryMcpServers,
          Effect.map(RepositoryMcpServers.RepositoryMcpServers, (real) =>
            RepositoryMcpServers.RepositoryMcpServers.of({
              ...real,
              ...overrides.repository,
            }),
          ),
        ).pipe(Layer.provide(RepositoryMcpServers.layer), Layer.provide(layerSignIn));
  const layerHubApproval =
    overrides.hubApproval === undefined
      ? HubApprovalRegistry.layer.pipe(Layer.provide(layerSignIn))
      : Layer.effect(
          HubApprovalRegistry.HubApprovalRegistry,
          Effect.map(HubApprovalRegistry.HubApprovalRegistry, (real) =>
            HubApprovalRegistry.HubApprovalRegistry.of({
              ...real,
              ...overrides.hubApproval,
            }),
          ),
        ).pipe(Layer.provide(HubApprovalRegistry.layer), Layer.provide(layerSignIn));
  const layerInstructionsBase = InstructionsService.layer.pipe(
    Layer.provide(AgentInstructions.layer),
    Layer.provide(layerSignIn),
  );
  const layerInstructions =
    overrides.instructions === undefined
      ? layerInstructionsBase
      : Layer.effect(
          InstructionsService.InstructionsService,
          Effect.map(InstructionsService.InstructionsService, (real) =>
            InstructionsService.InstructionsService.of({
              ...real,
              ...overrides.instructions,
            }),
          ),
        ).pipe(Layer.provide(layerInstructionsBase));
  const layerProposalsBase = InstructionsProposals.layer.pipe(
    Layer.provide(layerInstructions),
    Layer.provide(layerHubApproval),
    Layer.provide(layerSignIn),
  );
  const layerProposals =
    overrides.instructionsProposals === undefined
      ? layerProposalsBase
      : Layer.effect(
          InstructionsProposals.InstructionsProposals,
          Effect.map(InstructionsProposals.InstructionsProposals, (real) =>
            InstructionsProposals.InstructionsProposals.of({
              ...real,
              ...overrides.instructionsProposals,
            }),
          ),
        ).pipe(Layer.provide(layerProposalsBase));
  const layerPluginsBase = PluginService.layer.pipe(
    Layer.provide(Plugins.layer),
    Layer.provide(layerSignIn),
  );
  const layerPlugins =
    overrides.plugins === undefined
      ? layerPluginsBase
      : Layer.effect(
          PluginService.PluginService,
          Effect.map(PluginService.PluginService, (real) =>
            PluginService.PluginService.of({
              ...real,
              ...overrides.plugins,
            }),
          ),
        ).pipe(Layer.provide(layerPluginsBase));

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        layerRepoMcp,
        layerHubApproval,
        layerInstructions,
        layerProposals,
        layerPlugins,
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
        Layer.succeed(
          HostResources.HostResources,
          HostResources.HostResources.of({
            read: Effect.die("unused"),
            pressure: Stream.empty,
            readPressure: Effect.die("unused"),
          }),
        ),
      ),
    ),
  );
};

it.effect("oni_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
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
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("oni_mcp_server_update refuses to keep a secret it would drop", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
      oauth: { clientId: "lin", clientSecret: { value: "s", sensitive: true } },
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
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
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: { mcpServers: { linear: existing } },
      }),
    ),
  );
});

it.effect(
  "oni_mcp_server_update keeps the issuer and token endpoint pinned for that client",
  () => {
    const url = "https://gmailmcp.googleapis.com/mcp/v1";
    const pins = {
      issuer: "https://accounts.google.com",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
    };
    const initialGmail = {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: "Bearer g", sensitive: true }],
        oauth: {
          clientId: "cid",
          ...pins,
          callbackPort: 4000,
          clientSecret: { value: "s", sensitive: true },
        },
      },
    };
    const oauthOf = (current: ServerSettings) => {
      const transport = current.mcpServers.gmail?.transport;
      return transport?.type === "http" ? transport.oauth : undefined;
    };
    const runWithGmail = <A, E>(
      program: Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerEnvironment>>>,
    ) =>
      program.pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          layerEnvironment({
            realSettings: true,
            settings: { mcpServers: { gmail: initialGmail } },
          }),
        ),
      );
    const save = (
      toolkit: Effect.Success<typeof EnvironmentToolkit>,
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

    return Effect.gen(function* () {
      yield* runWithGmail(
        Effect.gen(function* () {
          const toolkit = yield* EnvironmentToolkit;
          const settings = yield* Settings.ServerSettingsService;
          // Another spelling of the same address keeps the saved keys and pins, while updating callbackPort.
          const withPort = yield* save(
            toolkit,
            { url: "https://GMAILMCP.googleapis.com/mcp/v1/", clientId: "cid", callbackPort: 3118 },
            true,
          );
          expect(oauthOf(yield* settings.getSettings)).toMatchObject({
            ...pins,
            callbackPort: 3118,
          });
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
          yield* save(toolkit, { url, clientId: "cid" }, true);
          const afterClear = oauthOf(yield* settings.getSettings);
          expect(afterClear).toMatchObject(pins);
          expect(afterClear).not.toHaveProperty("callbackPort");
        }),
      );
      // They belong to that client at that server: a new client or address starts without them.
      for (const moved of [
        { url: "https://elsewhere.example/mcp", clientId: "cid" },
        { url, clientId: "other" },
      ]) {
        yield* runWithGmail(
          Effect.gen(function* () {
            const toolkit = yield* EnvironmentToolkit;
            const settings = yield* Settings.ServerSettingsService;
            yield* save(toolkit, moved);
            const updated = oauthOf(yield* settings.getSettings);
            expect(updated).not.toHaveProperty("issuer");
            expect(updated).not.toHaveProperty("tokenEndpoint");
          }),
        );
      }
    });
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
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const settings = yield* Settings.ServerSettingsService;
      const result = yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect((yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers).toEqual(
        { linear, search: { enabled: false }, docs: { enabled: false } },
      );
      yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "linear", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers?.linear,
      ).toEqual({ ...linear, enabled: false });
      yield* toolkit
        .handle("oni_mcp_server_update", { projectId, name: "search", server: {} })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.mcpServers?.search,
      ).toEqual({ enabled: false });
      yield* toolkit
        .handle("oni_mcp_server_update", { name: "docs", server: { enabled: true } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect((yield* settings.getSettings).mcpServers.docs).toEqual({ ...docs, enabled: true });
      yield* toolkit
        .handle("oni_mcp_server_update", { name: "docs", server: { command: "docs-mcp-2" } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect((yield* settings.getSettings).mcpServers.docs).toEqual({
        ...docs,
        enabled: true,
        transport: { ...docs.transport, command: "docs-mcp-2" },
      });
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
          search: { enabled: false },
          docs: { enabled: false },
        },
      });
    }).pipe(
      Effect.provide(
        layerEnvironment({
          settings: {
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
        }),
      ),
    );
  },
);

const layerInstructions = (
  propose: InstructionsProposals.InstructionsProposals["Service"]["propose"],
  read: InstructionsService.InstructionsService["Service"]["read"] = () =>
    Effect.die("read not mocked"),
) =>
  layerEnvironment({
    instructions: { read },
    instructionsProposals: { propose },
  });

it.effect("oni_instructions_read defaults to the calling thread's project", () => {
  const reads: Array<unknown> = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("oni_instructions_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(reads).toEqual([{ projectId }]);
    expect(result.at(-1)?.result).toEqual({
      environment: { text: "Use pnpm.", updatedAt: "2026-12-01", bytes: 9 },
      project: { projectId, text: "", updatedAt: null, bytes: 0 },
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
                scope: { type: "project" as const, projectId },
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
        runId,
        scope: { type: "project", projectId },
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
      layerEnvironment({
        getThreadShell: () =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "auto" },
          }),
        instructionsProposals: {
          propose: () => Effect.die("a linked thread must not raise a card"),
        },
      }),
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
        [{ projectId, name: "db", sha256: "f00" }, "/workspace/preferences"],
        [{ projectId, name: "db", sha256: "old" }, "/workspace/preferences"],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        layerEnvironment({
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
      const layer = layerEnvironment({
        getLiveThreadRecords: () =>
          Ref.get(runs).pipe(
            Effect.map((live) => ({ runs: live }) as unknown as OrchestrationV2ThreadProjection),
          ),
        plugins: {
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
        },
        hubApproval: {
          confirm: ({ prompt, runId: confirmRunId }) =>
            Effect.gen(function* () {
              expect(confirmRunId).toBe(run.id);
              yield* Ref.update(prompts, (all) => [...all, prompt]);
              const [answer, ...rest] = yield* Ref.get(answers);
              yield* Ref.set(answers, rest);
              return answer!;
            }),
        },
      });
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
      layerEnvironment({
        getThreadShell: () =>
          Effect.succeed({
            ...liveThreadShell(threadId),
            linkOrigin: { sessionId: "peer-session", label: "Laptop", access: "full-access" },
          }),
        instructionsProposals: {
          propose: (input) =>
            Effect.sync(() => {
              proposals.push(input);
              return { status: "approved" as const, bytes: 9, oversized: false };
            }),
        },
      }),
    ),
  );
});

it.effect(
  "oni_instructions_peer and oni_plugin_peer refuse local threads, non-linked outside clients, and policy-capped linked callers",
  () =>
    Effect.gen(function* () {
      const baseLayer = layerEnvironment();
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
        layerEnvironment({
          getLiveThreadRecords: () =>
            Effect.succeed({ runs: [run] } as unknown as OrchestrationV2ThreadProjection),
          peerForwarding: {
            call: (_scope, tool) => {
              forwarded.push(tool.name);
              return Effect.die("must not reach peer");
            },
            linkLabel: () => Effect.succeed("MacBook Pro"),
          },
        }),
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

      const layer = layerEnvironment({
        getLiveThreadRecords: () =>
          Effect.succeed({ runs: [run] } as unknown as OrchestrationV2ThreadProjection),
        peerForwarding: {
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
        },
        plugins: {
          inspect: () => Effect.succeed(freshInspection),
          discardStaging: () => Effect.void,
        },
        hubApproval: {
          confirm: (card) =>
            Ref.update(cards, (all) => [...all, card]).pipe(Effect.as("accept" as const)),
          withdrawApproval: (card) => Ref.update(withdrawn, (all) => [...all, card.key]),
        },
      });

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
        layerEnvironment({
          peerForwarding: {
            linkLabel: () => Effect.succeed("MacBook Pro"),
            call: () =>
              Effect.succeed({
                text: "",
                updatedAt: null,
                bytes: 0,
                warnBytes: 32_768,
                syncedScopeApplied: "repo",
              } as never),
          },
          instructionsProposals: {
            proposeWith: (input) =>
              input.target.read.pipe(
                Effect.as({ status: "declined" as const, bytes: 0, oversized: false }),
              ),
          },
        }),
      ),
    );
  },
);
