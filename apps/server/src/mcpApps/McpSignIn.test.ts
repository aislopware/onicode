import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type McpServerConfig,
  type ResolvedMcpServer,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as UpstreamMcpPool from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const unusedEffect = Effect.die("unused in McpSignIn.test");
const unusedMethod = () => unusedEffect;
const unusedStream = Stream.die("unused in McpSignIn.test");
const unusedStreamMethod = () => unusedStream;

const makeThreadManagementService = (
  overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
): ThreadManagementService.ThreadManagementService["Service"] =>
  ThreadManagementService.ThreadManagementService.of({
    searchThreadStream: unusedStreamMethod,
    searchThread: unusedMethod,
    ensureLegacyTranscript: unusedMethod,
    dispatch: unusedMethod,
    getThreadHistoryPage: unusedMethod,
    getTimelinePage: unusedMethod,
    getMessageCount: unusedMethod,
    getRunCount: unusedMethod,
    getMessagesById: unusedMethod,
    getTurnItem: unusedMethod,
    getThreadRecords: unusedMethod,
    getLiveThreadRecords: unusedMethod,
    getLatestEventSequence: unusedEffect,
    getWorkspaceMoveBlocker: unusedMethod,
    hasUnsettledCheckpointCapture: unusedMethod,
    hasUnreadSteer: unusedMethod,
    awaitActiveSteerDelivery: unusedMethod,
    getThreadProjection: unusedMethod,
    getCheckpointContext: unusedMethod,
    delegatedTaskAwaitsCapture: unusedMethod,
    getThreadSnapshot: unusedMethod,
    getThreadTranscript: unusedMethod,
    getThreadSnapshotWindow: unusedMethod,
    getProjectThreadRecords: unusedMethod,
    getAgentAwarenessSnapshot: unusedMethod,
    getShellSnapshot: unusedMethod,
    listActiveSubagentThreadIds: unusedMethod,
    countThreads: unusedMethod,
    listActiveShellIndex: unusedMethod,
    listOlderSettledThreads: unusedMethod,
    readShellSnapshot: unusedMethod,
    getThreadShell: unusedMethod,
    listAppOwnedChildThreadIds: unusedMethod,
    findAppOwnedTaskThreadId: unusedMethod,
    getThreadLinkMetadata: unusedMethod,
    getThreadTitles: unusedMethod,
    listProjectThreads: unusedMethod,
    sendToThread: unusedMethod,
    steerQueuedRun: unusedMethod,
    submitRunOutput: unusedMethod,
    assertProviderInstanceEnabled: unusedMethod,
    isProviderInstanceEnabledForProject: unusedMethod,
    hasReceipt: unusedMethod,
    waitForThread: unusedMethod,
    settleAfterRun: unusedMethod,
    settleThread: unusedMethod,
    interruptThread: unusedMethod,
    stopWorkflow: unusedMethod,
    forceStopThread: unusedMethod,
    awaitBackgroundTasks: unusedMethod,
    stopDelegatedTasks: unusedMethod,
    getThreadEventSequence: unusedMethod,
    recoverDelegatedTask: unusedMethod,
    cancelDelegatedTask: unusedMethod,
    delegatedTaskResultPending: unusedMethod,
    streamStoredEvents: unusedStream,
    streamStoredEventsFrom: unusedStreamMethod,
    streamDomainEvents: unusedStream,
    streamDomainEventsFrom: unusedStreamMethod,
    ...overrides,
  });

const makeUpstreamMcpPoolLayer = (
  overrides: Partial<UpstreamMcpPool.UpstreamMcpPool["Service"]> = {},
) =>
  Layer.succeed(
    UpstreamMcpPool.UpstreamMcpPool,
    UpstreamMcpPool.UpstreamMcpPool.of({
      prime: unusedMethod,
      tools: unusedMethod,
      serversForThread: unusedMethod,
      fingerprint: unusedMethod,
      listed: () => new Map(),
      call: unusedMethod,
      listResources: unusedMethod,
      readResource: unusedMethod,
      forgetThread: unusedMethod,
      sessionEnded: unusedMethod,
      execEnded: unusedMethod,
      serverChanged: unusedMethod,
      policyChanged: Effect.void,
      threadChanged: unusedMethod,
      signInTarget: () => Effect.undefined,
      statusForThread: unusedMethod,
      ...overrides,
    }),
  );

const makeMcpClientOAuthLayer = (
  overrides: Partial<McpClientOAuth.McpClientOAuth["Service"]> = {},
) =>
  Layer.succeed(
    McpClientOAuth.McpClientOAuth,
    McpClientOAuth.McpClientOAuth.of({
      start: unusedMethod,
      complete: unusedMethod,
      status: () => Effect.undefined,
      accessToken: () => Effect.undefined,
      holdsToken: () => Effect.succeed(false),
      signOut: unusedMethod,
      ...overrides,
    }),
  );

const makeProviderSessionManagerLayer = (
  overrides: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]> = {},
) =>
  Layer.succeed(
    ProviderSessionManager.ProviderSessionManagerV2,
    ProviderSessionManager.ProviderSessionManagerV2.of({
      shutdown: Effect.void,
      open: unusedMethod,
      checkCompatible: unusedMethod,
      get: unusedMethod,
      isLive: unusedMethod,
      close: unusedMethod,
      closeInstance: unusedMethod,
      release: unusedMethod,
      detach: unusedMethod,
      acquireTurnStartHold: unusedMethod,
      holdForTurnStart: unusedMethod,
      retireThread: unusedMethod,
      otherWorkingThreads: unusedMethod,
      forgetLoadedProviderThread: unusedMethod,
      refreshThreadMcpServers: unusedMethod,
      subscribePromptSuggestion: unusedStreamMethod,
      ...overrides,
    }),
  );

const makeProjectionStoreLayer = (
  overrides: Partial<ProjectionStore.ProjectionStoreV2["Service"]>,
) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
      ProjectionStore.ProjectionStoreV2.of({
        ...real,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
    ),
  );

const threadId = ThreadId.make("thread-a");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };

const harness = (options: {
  /** Onicode's discovery finds no OAuth sign-in for the server. */
  readonly oniCantSignIn?: boolean;
  /** Onicode refused where the server sends its sign-in. */
  readonly untrusted?: boolean;
  /** The thread's scripts reach the server through code mode, so the agent never has it. */
  readonly codeMode?: boolean;
}) => {
  const calls = {
    oniCompleted: [] as Array<string>,
    native: [] as Array<string>,
    codeModeChanged: [] as Array<string>,
  };
  const layer = McpSignIn.layer.pipe(
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(
      Layer.succeed(
        McpSignInNotices.McpSignInNotices,
        McpSignInNotices.McpSignInNotices.of({ announce: () => Effect.void }),
      ),
    ),
    Layer.provide(
      makeUpstreamMcpPoolLayer({
        signInTarget: (_thread, name) =>
          Effect.succeed(
            options.codeMode === true && name === "logs"
              ? {
                  name: McpServerName.make("logs"),
                  transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                }
              : undefined,
          ),
        serverChanged: (name) => Effect.sync(() => void calls.codeModeChanged.push(name)),
      }),
    ),
    Layer.provide(
      makeMcpClientOAuthLayer({
        start: (server) =>
          options.oniCantSignIn || options.untrusted
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: options.untrusted
                    ? "logs sends its sign-in to a server it doesn't trust."
                    : "logs doesn't offer an OAuth sign-in.",
                  ...(options.untrusted ? { untrusted: true } : {}),
                }),
              )
            : Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (_server, callbackUrl) =>
          Effect.sync(() => void calls.oniCompleted.push(callbackUrl)),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpServers: {
          logs: {
            enabled: true,
            transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
          },
        },
      }),
    ),
    Layer.provide(
      makeProjectionStoreLayer({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        ThreadManagementService.ThreadManagementService,
        makeThreadManagementService({
          getLiveThreadRecords: () =>
            Effect.succeed({
              providerThreads: [
                { id: providerThreadId, providerSessionId, providerInstanceId: claude },
              ],
            } as never),
        }),
      ),
    ),
    Layer.provide(
      makeProviderSessionManagerLayer({
        get: () =>
          Effect.succeedSome({
            mcpSignIn: {
              start: () =>
                Effect.sync(() => {
                  calls.native.push("start");
                  return { authorizationUrl: "https://agent.example/authorize" };
                }),
              complete: () => Effect.sync(() => void calls.native.push("complete")),
            },
          } as never),
      }),
    ),
  );
  return { calls, layer, signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)) };
};

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

it.effect("leaves a server code mode doesn't reach to the agent's own sign-in", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({});
    const service = yield* signIn;
    const started = yield* service.start(input);
    assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(calls.native, ["start", "complete"]);
    assert.deepStrictEqual(calls.oniCompleted, []);
    assert.deepStrictEqual(calls.codeModeChanged, []);
  }),
);

it.effect("finishes a sign-in only with the owner that started it", () =>
  Effect.gen(function* () {
    // Without a Onicode start, a pasted address goes to the agent, never to Onicode's OAuth.
    const unstarted = harness({});
    yield* (yield* unstarted.signIn).complete({ ...input, callbackUrl });
    assert.deepStrictEqual(unstarted.calls.oniCompleted, []);
    assert.deepStrictEqual(unstarted.calls.native, ["complete"]);
  }),
);

it.effect("never falls back to the agent for a server code mode reaches", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ codeMode: true, untrusted: true });
    const error = yield* Effect.flip((yield* signIn).start(input));
    assert.include(error.detail, "doesn't trust");
    assert.deepStrictEqual(calls.native, []);

    // The agent doesn't have a server code mode reaches, so it can't sign that one in either.
    const codeMode = harness({ codeMode: true, oniCantSignIn: true });
    const refused = yield* Effect.flip((yield* codeMode.signIn).start(input));
    assert.include(refused.detail, "doesn't offer");
    assert.deepStrictEqual(codeMode.calls.native, []);
  }),
);

it.effect("signs a server code mode reaches in through Onicode, leaving the agent's session", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ codeMode: true });
    const service = yield* signIn;
    const started = yield* service.start(input);
    assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(calls.oniCompleted, [callbackUrl]);
    // Its connections pick the token up on their next request; the agent is never reopened.
    assert.deepStrictEqual(calls.codeModeChanged, ["logs"]);
    assert.deepStrictEqual(calls.native, []);
  }),
);

/** Settings → Tools: the environment's servers, with an OAuth double that remembers sign-ins. */
const toolsHarness = (
  options: {
    readonly signOutFails?: boolean;
    readonly extraServers?: Readonly<Record<string, McpServerConfig>>;
    readonly projectSettingsOverrides?: NonNullable<
      Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0]
    >["projectSettingsOverrides"];
    /** Grants held besides `old`'s, as `grantOf` keys them. */
    readonly grants?: ReadonlyArray<string>;
    /** The project the agent's thread belongs to. */
    readonly threadProjectId?: ProjectId;
    readonly dismissedMcpSignIns?: ReadonlyArray<string>;
  } = {},
) => {
  // `old` is switched off in settings but still holds Onicode's sign-in.
  // Grants by server name and configured client, as the real store matches them.
  const grantOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : ""}`;
  const signedIn = new Set<string>(["old\n", ...(options.grants ?? [])]);
  const calls = {
    codeModeChanged: [] as Array<string>,
    notices: [] as Array<string>,
    signedOut: [] as Array<string>,
    signedOutServers: [] as Array<ResolvedMcpServer>,
  };
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    ...(options.projectSettingsOverrides === undefined
      ? {}
      : { projectSettingsOverrides: options.projectSettingsOverrides }),
    ...(options.dismissedMcpSignIns === undefined
      ? {}
      : { dismissedMcpSignIns: options.dismissedMcpSignIns }),
    mcpServers: {
      logs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://logs.example/mcp",
          headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
          oauth: {
            clientId: "client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
      docs: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
      old: {
        enabled: false,
        transport: { type: "http", url: "https://old.example/mcp", headers: [] },
      },
      plain: {
        enabled: true,
        transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
      },
      ...options.extraServers,
      files: {
        enabled: true,
        transport: {
          type: "stdio",
          command: "files-mcp",
          args: [],
          env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
        },
      },
    },
  });
  const layer = McpSignIn.layer.pipe(
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(
      makeUpstreamMcpPoolLayer({
        serverChanged: (name) => Effect.sync(() => void calls.codeModeChanged.push(name)),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        McpSignInNotices.McpSignInNotices,
        McpSignInNotices.McpSignInNotices.of({
          announce: (_thread, server, requested) =>
            Effect.sync(
              () => void calls.notices.push(`${server}${requested ? " (requested)" : ""}`),
            ),
        }),
      ),
    ),
    Layer.provide(
      makeMcpClientOAuthLayer({
        // `old`'s token endpoint is down: its status can't be read, but the grant is kept.
        status: (server) =>
          Effect.succeed(
            server.name === "docs" || server.name === "old"
              ? undefined
              : signedIn.has(grantOf(server))
                ? ("signedIn" as const)
                : ("signedOut" as const),
          ),
        holdsToken: (server) => Effect.succeed(signedIn.has(grantOf(server))),
        start: () => Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (server) => Effect.sync(() => void signedIn.add(grantOf(server))),
        signOut: (server) =>
          options.signOutFails
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: `Couldn't sign out of ${server.name}.`,
                }),
              )
            : Effect.sync(() => {
                signedIn.delete(grantOf(server));
                calls.signedOut.push(server.name);
                calls.signedOutServers.push(server);
              }),
      }),
    ),
    Layer.provideMerge(settingsLayer),
    Layer.provide(
      makeProjectionStoreLayer({
        getThreadShell: () =>
          Effect.succeed({
            projectId: options.threadProjectId ?? null,
            toolOverrides: undefined,
          } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              {
                id: "run-a",
                status: "running",
                providerThreadId,
                rootNodeId: null,
                providerInstanceId: claude,
              },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(ThreadManagementService.ThreadManagementService, makeThreadManagementService()),
    ),
    Layer.provide(makeProviderSessionManagerLayer()),
  );
  return {
    calls,
    layer,
    signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)),
  };
};

it.effect("lists the environment's servers without a secret", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness().signIn;
    const listed = yield* service.gatewayServers({});
    assert.deepStrictEqual(listed, {
      enabled: true,
      servers: [
        {
          name: "docs",
          summary: "https://docs.example/mcp",
          signIn: "no-sign-in",
          usedThroughCodeMode: true,
        },
        {
          name: "files",
          summary: "files-mcp",
          unavailable: "runs-locally",
          signIn: "no-sign-in",
          usedThroughCodeMode: true,
        },
        {
          name: "logs",
          summary: "https://logs.example/mcp",
          signIn: "signed-out",
          usedThroughCodeMode: true,
        },
        {
          name: "old",
          summary: "https://old.example/mcp",
          unavailable: "turned-off",
          signIn: "signed-in",
        },
        {
          name: "plain",
          summary: "http://plain.example/mcp",
          unavailable: "insecure-address",
          signIn: "no-sign-in",
          usedThroughCodeMode: true,
        },
      ],
    });
    for (const secret of ["header-secret", "client-secret", "env-secret", "X-Api-Key"]) {
      assert.notInclude(JSON.stringify(listed), secret);
    }

    // Code mode reaches every switched-on server its sessions keep, a command one included, but
    // not one whose variable isn't set.
    const codeMode = yield* toolsHarness({
      extraServers: {
        unset: {
          enabled: true,
          transport: { type: "http", url: "https://${ONICODE_TEST_UNSET_HOST}/mcp", headers: [] },
        },
      },
    }).signIn;
    const viaCodeMode = yield* codeMode
      .gatewayServers({})
      .pipe(Effect.provideService(HostProcess.Environment, {}));
    assert.isTrue(viaCodeMode.enabled);
    assert.deepStrictEqual(
      viaCodeMode.servers.map((server) => [
        server.name,
        server.unavailable ?? null,
        server.usedThroughCodeMode ?? null,
      ]),
      [
        ["docs", null, true],
        ["files", "runs-locally", true],
        ["logs", null, true],
        ["old", "turned-off", null],
        ["plain", "insecure-address", true],
        ["unset", null, null],
      ],
    );
  }),
);

it.effect("signs a server in and out from Settings, and only while Onicode can serve it", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness();
    const service = yield* signIn;
    const logs = { server: McpServerName.make("logs") };
    yield* service.gatewaySignInStart(logs);
    yield* service.gatewaySignInComplete({ ...logs, callbackUrl });
    const signedIn = (yield* service.gatewayServers({})).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedIn?.signIn, "signed-in");

    yield* service.gatewaySignOut(logs);
    const signedOut = (yield* service.gatewayServers({})).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedOut?.signIn, "signed-out");
    // Code mode reconnects that server after the sign-in and the sign-out.
    assert.deepStrictEqual(calls.codeModeChanged, ["logs", "logs"]);

    // Nothing to sign in for a command server or plain HTTP off this machine.
    for (const name of ["files", "plain"]) {
      const error = yield* Effect.flip(
        service.gatewaySignInStart({ server: McpServerName.make(name) }),
      );
      assert.include(error.detail, "can't sign");
    }
  }),
);

it.effect("signs a switched-off server out, and says when signing out fails", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness().signIn;
    const old = { server: McpServerName.make("old") };
    assert.include((yield* Effect.flip(service.gatewaySignInStart(old))).detail, "can't sign");
    yield* service.gatewaySignOut(old);
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "old");
    assert.notStrictEqual(listed?.signIn, "signed-in");

    const failing = yield* toolsHarness({ signOutFails: true }).signIn;
    const error = yield* Effect.flip(failing.gatewaySignOut(old));
    assert.include(error.detail, "Couldn't sign out");
  }),
);

it.effect("asks an agent's thread to sign in to a server it adds, and forgets one it removes", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness();
    const service = yield* signIn;
    const name = McpServerName.make("added");
    const added = {
      enabled: true,
      transport: { type: "http" as const, url: "https://added.example/mcp", headers: [] },
    };
    yield* service.saveServer({ threadId, name, config: added });
    // `docs` takes no sign-in, so saving it again asks its thread nothing.
    yield* service.saveServer({
      threadId,
      name: McpServerName.make("docs"),
      config: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
    });
    assert.deepStrictEqual(calls.notices, ["added (requested)"]);

    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId, name, config: null });
    // After the sign-in, then the removal.
    assert.deepStrictEqual(calls.codeModeChanged, ["added", "added"]);
    // Added back, it starts signed out: no grant outlives its server.
    yield* service.saveServer({ threadId: undefined, name, config: added });
    const readded = (yield* service.gatewayServers({})).servers.find((s) => s.name === "added");
    assert.strictEqual(readded?.signIn, "signed-out");
  }),
);

it.effect("lists a server's saved address, never one its variables expanded", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness({
      extraServers: {
        keyed: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://keyed.example/mcp?key=${ONICODE_TEST_MCP_KEY}",
            headers: [],
          },
        },
      },
    }).signIn;
    const listed = yield* service
      .gatewayServers({})
      .pipe(Effect.provideService(HostProcess.Environment, { ONICODE_TEST_MCP_KEY: "key-secret" }));
    const keyed = listed.servers.find((server) => server.name === "keyed");
    assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${ONICODE_TEST_MCP_KEY}");
    assert.notInclude(JSON.stringify(listed), "key-secret");
  }),
);

it.effect("lists a project's own servers and signs one in and out from Settings", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-a");
    const { signIn: serviceEffect } = toolsHarness({
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            // Its own server under a name the environment also uses, and a switch on another.
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://project.example/mcp", headers: [] },
            },
            docs: { enabled: false },
          },
        },
      },
    });
    const service = yield* serviceEffect;
    assert.deepStrictEqual(yield* service.gatewayServers({ projectId }), {
      enabled: true,
      servers: [
        {
          name: "logs",
          summary: "https://project.example/mcp",
          signIn: "signed-out",
          usedThroughCodeMode: true,
        },
      ],
      projectId,
    });

    const own = { server: McpServerName.make("logs"), projectId };
    const signIn = (scope: { readonly projectId?: ProjectId }) =>
      service
        .gatewayServers(scope)
        .pipe(Effect.map(({ servers }) => servers.find((s) => s.name === "logs")?.signIn));
    yield* service.gatewaySignInStart(own);
    yield* service.gatewaySignInComplete({ ...own, callbackUrl });
    assert.strictEqual(yield* signIn({ projectId }), "signed-in");
    // The environment's server of that name is another server, with its own sign-in.
    assert.strictEqual(yield* signIn({}), "signed-out");
    yield* service.gatewaySignOut(own);
    assert.strictEqual(yield* signIn({ projectId }), "signed-out");

    // A switch on the environment's server is not a server of the project's to sign in.
    const inherited = { server: McpServerName.make("docs"), projectId };
    assert.include(
      (yield* Effect.flip(service.gatewaySignInStart(inherited))).detail,
      "this project's servers",
    );
  }),
);

it.effect("removing a project server signs out only its unshared address", () =>
  Effect.gen(function* () {
    const project = ProjectId.make("project-a");
    const shared = {
      enabled: true,
      transport: { type: "http" as const, url: "https://old.example/mcp", headers: [] },
    };
    const { calls, signIn } = toolsHarness({
      projectSettingsOverrides: {
        [project]: { mcpServers: { old: shared, private: shared } },
      },
    });
    const service = yield* signIn;
    yield* service.gatewaySignOut({ server: McpServerName.make("old"), removingFrom: project });
    yield* service.gatewaySignOut({ server: McpServerName.make("old"), removingFrom: null });
    assert.strictEqual(
      (yield* service.gatewayServers({})).servers.find((s) => s.name === "old")?.signIn,
      "signed-in",
    );
    yield* service.gatewaySignOut({ server: McpServerName.make("private"), removingFrom: project });
    assert.deepStrictEqual(calls.signedOutServers, [
      { name: McpServerName.make("private"), transport: shared.transport },
    ]);
  }),
);

it.effect("keeps a sign-in a project's own server at the same address still uses", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness({
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: { mcpServers: { shared } },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    // Added back, the environment's server finds the project's grant still there.
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-in");
  }),
);

it.effect(
  "keeps a sign-in a project's server shares through a variable naming the same address",
  () =>
    Effect.gen(function* () {
      const url = "https://shared.example/mcp";
      const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
      const service = yield* toolsHarness({
        extraServers: { shared },
        projectSettingsOverrides: {
          [ProjectId.make("project-a")]: {
            mcpServers: {
              shared: {
                enabled: true,
                transport: { type: "http", url: "${ONICODE_TEST_SHARED_URL}", headers: [] },
              },
            },
          },
        },
      }).signIn;
      const name = McpServerName.make("shared");
      yield* Effect.gen(function* () {
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-in");
      }).pipe(Effect.provideService(HostProcess.Environment, { ONICODE_TEST_SHARED_URL: url }));
    }),
);

it.effect("keeps the sign-in when a server's address is saved as the variable naming it", () =>
  Effect.gen(function* () {
    const url = "https://named.example/mcp";
    const literal = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness({ extraServers: { named: literal } }).signIn;
    const name = McpServerName.make("named");
    yield* Effect.gen(function* () {
      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({
        threadId: undefined,
        name,
        config: {
          enabled: true,
          transport: { type: "http", url: "${ONICODE_TEST_NAMED_URL}", headers: [] },
        },
      });
      const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "named");
      assert.strictEqual(listed?.signIn, "signed-in");
    }).pipe(Effect.provideService(HostProcess.Environment, { ONICODE_TEST_NAMED_URL: url }));
  }),
);

it.effect("signs out a grant a project's server at the same address can't use", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness({
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          mcpServers: {
            // Its own registered client: the environment's automatic grant isn't its to use.
            shared: {
              enabled: true,
              transport: { ...shared.transport, oauth: { clientId: "project-client" } },
            },
          },
        },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-out");
  }),
);

it.effect("saves a project's own server, keeping a grant another scope's server still uses", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-a");
    const http = (url: string) => ({
      enabled: true,
      transport: { type: "http" as const, url, headers: [] },
    });
    const shared = http("https://shared.example/mcp");
    const { calls, signIn } = toolsHarness({
      extraServers: { shared },
      grants: ["shared\n", "own\n"],
      threadProjectId: projectId,
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { shared, own: http("https://own.example/mcp") } },
      },
    });
    const service = yield* signIn;
    // The environment's `shared` at the same address still uses that grant.
    yield* service.saveServer({
      threadId,
      projectId,
      name: McpServerName.make("shared"),
      config: null,
    });
    yield* service.saveServer({
      threadId,
      projectId,
      name: McpServerName.make("own"),
      config: null,
    });
    assert.deepStrictEqual(calls.signedOut, ["own"]);
    const environment = (yield* service.gatewayServers({})).servers.find(
      (s) => s.name === "shared",
    );
    assert.strictEqual(environment?.signIn, "signed-in");

    // A server the project adds asks its thread for a sign-in.
    yield* service.saveServer({
      threadId,
      projectId,
      name: McpServerName.make("fresh"),
      config: http("https://fresh.example/mcp"),
    });
    assert.deepStrictEqual(calls.notices, ["fresh (requested)"]);
  }),
);

it.effect("signs out the previous grant when a server's OAuth client changes at the same URL", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness({ grants: ["logs\nclient"] });
    const service = yield* signIn;
    yield* service.saveServer({
      threadId: undefined,
      name: McpServerName.make("logs"),
      config: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://logs.example/mcp",
          headers: [],
          oauth: { clientId: "other-client", callbackPort: 3118 },
        },
      },
    });
    assert.deepStrictEqual(calls.signedOut, ["logs"]);
    assert.deepStrictEqual(calls.codeModeChanged, ["logs"]);
  }),
);

it.effect(
  "restores only the signed-in server's dismissed prompt on gateway sign-in completion",
  () =>
    Effect.gen(function* () {
      const service = yield* McpSignIn.McpSignIn;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* service.gatewaySignInStart({ server: McpServerName.make("logs") });
      yield* service.gatewaySignInComplete({ server: McpServerName.make("logs"), callbackUrl });
      const after = yield* settings.getSettings;
      assert.deepStrictEqual(after.dismissedMcpSignIns, ["other"]);
    }).pipe(Effect.provide(toolsHarness({ dismissedMcpSignIns: ["logs", "other"] }).layer)),
);

it.effect(
  "clears a coalesced MCP auth failure when another thread overwrote signIn before completion",
  () =>
    Effect.gen(function* () {
      const signIn = yield* McpSignIn.McpSignIn;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const server = McpServerName.make("logs");
      const projectA = ProjectId.make("project-a");
      const projectB = ProjectId.make("project-b");
      const otherInstance = ProviderInstanceId.make("claudeTeam");
      const threadB = ThreadId.make("thread-b");
      const providerThreadB = ProviderThreadId.make("provider-thread-b");
      const threadOtherProject = ThreadId.make("thread-other-project");
      const providerThreadOtherProject = ProviderThreadId.make("provider-thread-other-project");
      const threadOtherInstance = ThreadId.make("thread-other-instance");
      const providerThreadOtherInstance = ProviderThreadId.make("provider-thread-other-instance");
      const serverConfig = {
        name: server,
        transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
      };

      const registerSession = (
        targetThreadId: ThreadId,
        instanceId: ProviderInstanceId,
        projectId: ProjectId,
      ) =>
        sessions.set({
          environmentId: EnvironmentId.make("env"),
          threadId: targetThreadId,
          providerSessionId: `session-${targetThreadId}`,
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer token",
          browserToolsAvailable: false,
          mcpProject: { id: projectId, servers: new Set([server]) },
          tools: { servers: [serverConfig], disabledSkills: [], fingerprint: targetThreadId },
        });

      yield* registerSession(threadId, claude, projectA);
      yield* registerSession(threadB, claude, projectA);
      yield* registerSession(threadOtherProject, claude, projectB);
      yield* registerSession(threadOtherInstance, otherInstance, projectA);

      // Thread A fails auth and the user opens its OAuth dialog.
      yield* sessions.reportStartup(threadId, claude, server, {
        canDisable: false,
        signIn: { threadId, providerThreadId },
      });
      // Different project and different provider instance also fail auth on the same server name.
      yield* sessions.reportStartup(threadOtherProject, claude, server, {
        canDisable: false,
        signIn: { threadId: threadOtherProject, providerThreadId: providerThreadOtherProject },
      });
      yield* sessions.reportStartup(threadOtherInstance, otherInstance, server, {
        canDisable: false,
        signIn: { threadId: threadOtherInstance, providerThreadId: providerThreadOtherInstance },
      });

      yield* signIn.start(input);

      // While Thread A's OAuth dialog is open, Thread B on the same bucket reports the same auth failure.
      yield* sessions.reportStartup(threadB, claude, server, {
        canDisable: false,
        signIn: { threadId: threadB, providerThreadId: providerThreadB },
      });

      // Completing Thread A's sign-in clears the coalesced (claude, logs, project, project-a) bucket,
      // while preserving other projects and other provider instances.
      yield* signIn.complete({ ...input, callbackUrl });
      const remaining = (yield* sessions.startupFailures).map((entry) => [
        entry.instanceId,
        entry.definedBy,
        entry.projectId,
      ]);
      assert.deepStrictEqual(remaining, [
        [claude, "project", projectB],
        [otherInstance, "project", projectA],
      ]);
    }).pipe(Effect.provide(harness({}).layer)),
);

it.effect(
  "clears coalesced settings auth failures on code-mode sign-in even if another thread overwrote signIn after session teardown",
  () =>
    Effect.gen(function* () {
      const signIn = yield* McpSignIn.McpSignIn;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const server = McpServerName.make("logs");
      const otherInstance = ProviderInstanceId.make("claudeTeam");
      const threadB = ThreadId.make("thread-b");
      const providerThreadB = ProviderThreadId.make("provider-thread-b");
      const threadCrash = ThreadId.make("thread-crash");
      const serverConfig = {
        name: server,
        transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
      };

      const registerSettingsSession = (targetThreadId: ThreadId, instanceId: ProviderInstanceId) =>
        sessions.set({
          environmentId: EnvironmentId.make("env"),
          threadId: targetThreadId,
          providerSessionId: `session-${targetThreadId}`,
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer token",
          browserToolsAvailable: false,
          tools: { servers: [serverConfig], disabledSkills: [], fingerprint: targetThreadId },
        });

      yield* registerSettingsSession(threadId, claude);
      yield* registerSettingsSession(threadB, claude);
      yield* registerSettingsSession(threadCrash, otherInstance);

      yield* sessions.reportStartup(threadId, claude, server, {
        canDisable: false,
        signIn: { threadId, providerThreadId },
      });
      // Non-auth failure (no signIn target) on another instance must not be cleared by OAuth sign-in.
      yield* sessions.reportStartup(threadCrash, otherInstance, server, {
        canDisable: false,
      });

      yield* signIn.start(input);
      // Thread A's session idles out while the user is in the browser, and Thread B overwrites signIn.
      yield* sessions.clear(threadId);
      yield* sessions.reportStartup(threadB, claude, server, {
        canDisable: false,
        signIn: { threadId: threadB, providerThreadId: providerThreadB },
      });

      yield* signIn.complete({ ...input, callbackUrl });
      const remaining = (yield* sessions.startupFailures).map((entry) => [
        entry.instanceId,
        entry.definedBy,
        entry.signIn !== undefined,
      ]);
      assert.deepStrictEqual(remaining, [[otherInstance, "settings", false]]);
    }).pipe(Effect.provide(harness({ codeMode: true }).layer)),
);

it.effect(
  "clears only the matching project's startup failures when signing in to a project MCP server from Settings",
  () =>
    Effect.gen(function* () {
      const signIn = yield* McpSignIn.McpSignIn;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const server = McpServerName.make("logs");
      const projectA = ProjectId.make("project-a");
      const projectB = ProjectId.make("project-b");
      const threadProjectB = ThreadId.make("thread-project-b");
      const threadEnv = ThreadId.make("thread-env");
      const serverConfig = {
        name: server,
        transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
      };

      const registerSession = (targetThreadId: ThreadId, projectId?: ProjectId) =>
        sessions.set({
          environmentId: EnvironmentId.make("env"),
          threadId: targetThreadId,
          providerSessionId: `session-${targetThreadId}`,
          providerInstanceId: claude,
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer token",
          browserToolsAvailable: false,
          ...(projectId === undefined
            ? {}
            : { mcpProject: { id: projectId, servers: new Set([server]) } }),
          tools: { servers: [serverConfig], disabledSkills: [], fingerprint: targetThreadId },
        });

      yield* registerSession(threadId, projectA);
      yield* registerSession(threadProjectB, projectB);
      yield* registerSession(threadEnv);

      yield* sessions.reportStartup(threadId, claude, server, {
        canDisable: false,
        signIn: { threadId, providerThreadId },
      });
      yield* sessions.reportStartup(threadProjectB, claude, server, {
        canDisable: false,
        signIn: { threadId: threadProjectB, providerThreadId: ProviderThreadId.make("pt-b") },
      });
      yield* sessions.reportStartup(threadEnv, claude, server, {
        canDisable: false,
        signIn: { threadId: threadEnv, providerThreadId: ProviderThreadId.make("pt-env") },
      });

      yield* signIn.gatewaySignInStart({ server, projectId: projectA });
      yield* signIn.gatewaySignInComplete({ server, projectId: projectA, callbackUrl });

      const remaining = (yield* sessions.startupFailures).map((entry) => [
        entry.definedBy,
        entry.projectId,
      ]);
      assert.deepStrictEqual(remaining, [
        ["project", projectB],
        ["settings", null],
      ]);
    }).pipe(
      Effect.provide(
        toolsHarness({
          projectSettingsOverrides: {
            [ProjectId.make("project-a")]: {
              mcpServers: {
                logs: {
                  enabled: true,
                  transport: { type: "http", url: "https://project-a.example/mcp", headers: [] },
                },
              },
            },
          },
        }).layer,
      ),
    ),
);
