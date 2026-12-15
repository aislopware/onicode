import {
  AuthEnvironmentMaintainScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  IssueTrackerKind,
  ThreadId,
  TurnItemId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  CommandId,
  mcpClientScopes,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  WS_METHODS,
  WsRpcGroup,
  CLIENT_GUARDED_RPC_SCOPES,
  clientRpcRequiredScopes,
  hubCardRequestId,
  RuntimeRequestId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { projectCommandsForScopes } from "../ws.ts";
import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("keeps user instructions, which every agent follows, behind providers:manage", () => {
    for (const method of [
      WS_METHODS.instructionsRead,
      WS_METHODS.instructionsWrite,
      WS_METHODS.instructionsSubscribe,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthProvidersManageScope);
    }
  });

  it("lets thread readers see plugins and takes provider management to change them", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.pluginsSubscribe)).toBe(AuthOrchestrationReadScope);
    for (const method of [
      WS_METHODS.pluginsInspect,
      WS_METHODS.pluginsInstall,
      WS_METHODS.pluginsCheckUpdate,
      WS_METHODS.pluginsApplyUpdate,
      WS_METHODS.pluginsSetEnabled,
      WS_METHODS.pluginsSetConfig,
      WS_METHODS.pluginsUninstall,
      WS_METHODS.pluginsDiscardStaging,
      WS_METHODS.pluginsImportNative,
      WS_METHODS.pluginsRescanNative,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthProvidersManageScope);
    }
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("lets file readers see layout commands and takes terminal operate to approve them", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceLayoutCommands)).toBe(
      AuthFilesystemReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceApproveLayoutCommands)).toBe(
      AuthTerminalOperateScope,
    );
  });

  it("lets thread readers list and read skills and takes provider management to fetch or change them", () => {
    for (const method of [
      WS_METHODS.skillsList,
      WS_METHODS.skillsSubscribe,
      WS_METHODS.skillsRead,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
    // Skills steer and execute tools in every agent session, as plugins and instructions do.
    for (const method of [
      WS_METHODS.skillsSearch,
      WS_METHODS.skillsPreview,
      WS_METHODS.skillsInstall,
      WS_METHODS.skillsCheckUpdate,
      WS_METHODS.skillsApplyUpdate,
      WS_METHODS.skillsRemove,
      WS_METHODS.skillsImport,
      WS_METHODS.skillsSetEnabled,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthProvidersManageScope);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthProvidersManageScope);
    }
  });

  it("permits project layout commands only for sessions that may operate threads or terminals", () => {
    expect(projectCommandsForScopes([AuthSourceControlWriteScope])).toBe("request-not-permitted");
    expect(
      projectCommandsForScopes([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
    ).toBe("permitted");
    expect(projectCommandsForScopes([AuthSourceControlWriteScope, AuthTerminalOperateScope])).toBe(
      "permitted",
    );
  });

  it("requires terminal operate scope to approve layout commands, excluding broad agent sessions", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceApproveLayoutCommands)).toBe(
      AuthTerminalOperateScope,
    );
    expect(mcpClientScopes("full-access")).not.toContain(AuthTerminalOperateScope);
  });

  it("lets readers inspect workflow runs while keeping steering behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workflowsGet)).toBe(AuthOrchestrationReadScope);
    for (const method of [
      WS_METHODS.workflowsAnswer,
      WS_METHODS.workflowsResume,
      WS_METHODS.workflowsCancel,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredScope: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect("reads a linked environment's thread only for a client that may read threads here", () =>
  Effect.gen(function* () {
    const linkedThreadTags = [
      WS_METHODS.peerLinksSubscribeThread,
      WS_METHODS.peerLinksThreadHistoryPage,
      WS_METHODS.peerLinksThreadItem,
      WS_METHODS.peerLinksNames,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof linkedThreadTags)[number]> =>
          !(linkedThreadTags as ReadonlyArray<string>).includes(tag),
      ),
    );
    const read: string[] = [];
    const input = {
      environmentId: EnvironmentId.make("environment-box"),
      threadId: ThreadId.make("thread:box"),
    };
    const handlers = group.toLayer({
      [WS_METHODS.peerLinksSubscribeThread]: ({ threadId }) =>
        Stream.sync(() => {
          read.push(threadId);
          return { kind: "synchronized" as const };
        }),
      [WS_METHODS.peerLinksThreadHistoryPage]: () => Effect.die("unused"),
      [WS_METHODS.peerLinksThreadItem]: ({ threadId }) =>
        Effect.sync(() => {
          read.push(threadId);
          return { item: null };
        }),
      // A thread link resolves to the linked environment by its name.
      [WS_METHODS.peerLinksNames]: () =>
        Effect.succeed({ links: [{ environmentId: input.environmentId, label: "Box" }] }),
    });
    // Managing links and writing settings here say nothing about reading threads.
    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const refused = {
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    };
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeThread](input).pipe(
        Stream.runCollect,
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadItem]({
        ...input,
        itemId: TurnItemId.make("item:1"),
      }).pipe(Effect.flip),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor: "c" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(read).toEqual([]);
    expect(yield* outsider[WS_METHODS.peerLinksNames]({}).pipe(Effect.flip)).toMatchObject({
      requiredScope: AuthOrchestrationReadScope,
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(
      Array.from(yield* reader[WS_METHODS.peerLinksSubscribeThread](input).pipe(Stream.runCollect)),
    ).toEqual([{ kind: "synchronized" }]);
    expect(read).toEqual([input.threadId]);
    expect((yield* reader[WS_METHODS.peerLinksNames]({})).links).toEqual([
      { environmentId: input.environmentId, label: "Box" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pairs a client with a linked environment only for one that may hand out access", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairClient
        > => tag !== WS_METHODS.peerLinksPairClient,
      ),
    );
    let asked = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairClient, () =>
      Effect.sync(() => {
        asked++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    // Running agents and reading the access list do not include handing access out.
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* operator[WS_METHODS.peerLinksPairClient]({ environmentId }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthAccessWriteScope,
    });
    expect(asked).toBe(0);

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
    );
    expect((yield* manager[WS_METHODS.peerLinksPairClient]({ environmentId })).type).toBe(
      "unsupported",
    );
    expect(asked).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("hands out a link code only within what the session itself holds", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.peerLinksPairLink> =>
          tag !== WS_METHODS.peerLinksPairLink,
      ),
    );
    let handled = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairLink, () =>
      Effect.sync(() => {
        handled++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );

    // Managing access alone is not running agents.
    const manager = yield* clientWith([AuthAccessWriteScope]);
    expect(
      yield* manager[WS_METHODS.peerLinksPairLink]({ environmentId, access: "read-only" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredScope: AuthOrchestrationReadScope });

    const supervisor = yield* clientWith([
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* supervisor[WS_METHODS.peerLinksPairLink]({
        environmentId,
        access: "full-access",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredScope: AuthSettingsWriteScope });
    expect(handled).toBe(0);

    expect(
      (yield* supervisor[WS_METHODS.peerLinksPairLink]({ environmentId, access: "auto" })).type,
    ).toBe("unsupported");
    expect(handled).toBe(1);
  }).pipe(Effect.scoped),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: "sk-live",
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredScope: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredScope: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect("does not let a settings grant create or remove providers", () =>
    Effect.gen(function* () {
      let handled = false;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled = true;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { autoUpdateProviders: true },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredScope: AuthProvidersManageScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {
            removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" },
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredScope: AuthProvidersManageScope });
      expect(handled).toBe(false);
    }),
  );

  it.effect("saving project scripts needs task operation as well as the settings grant", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-1");
      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "play" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const update = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) => {
        let handled = 0;
        return RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled++;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
          Effect.map((client) => ({ client, handled: () => handled })),
        );
      };
      const patches = [
        { defaultProjectScripts: scripts },
        { projectSettingsOverrides: { [projectId]: { defaultProjectScripts: scripts } } },
        {
          projectSettingsOverrideKeys: { [projectId]: { set: { defaultProjectScripts: scripts } } },
        },
      ];

      const settingsOnly = yield* update([AuthSettingsWriteScope]);
      for (const patch of patches) {
        expect(
          yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
      }
      expect(settingsOnly.handled()).toBe(0);
      // Settings that carry no script stay with the settings grant alone.
      yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({
        patch: {
          defaultAutoPull: true,
          projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
          projectSettingsOverrideKeys: {
            [projectId]: { set: { defaultAutoPull: true }, unset: ["defaultProjectScripts"] },
          },
        },
      });
      expect(settingsOnly.handled()).toBe(1);

      const operator = yield* update([AuthSettingsWriteScope, AuthOrchestrationOperateScope]);
      for (const patch of patches) {
        yield* operator.client[WS_METHODS.serverUpdateSettings]({ patch });
      }
      expect(operator.handled()).toBe(patches.length);
    }),
  );
});

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredScope: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);
  }),
);

it.effect(
  "requires provider management to send /logout or approve an instructions or plugin card",
  () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
          > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        ),
      );
      const handled: string[] = [];
      const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
        Effect.sync(() => {
          handled.push(command.commandId);
          return { sequence: 1 };
        }),
      );
      const message = (commandId: string, text: string) => ({
        type: "message.dispatch" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        commandId: CommandId.make(commandId),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make(commandId),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
      });
      const edit = (commandId: string) => ({
        type: "queued-run.edit" as const,
        commandId: CommandId.make(commandId),
        threadId: ThreadId.make("thread"),
        runId: RunId.make("run"),
        text: "/logout",
      });
      // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
      const attachments = [
        {
          type: "image" as const,
          id: "shot",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 1,
        },
      ];
      const operator = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      );
      const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
      yield* dispatch(message("hello", "hello"));
      yield* dispatch({ ...message("attached", "/logout"), attachments });
      yield* dispatch({ ...edit("attached-edit"), attachments });
      // This edit keeps the queued attachments; message intake decides it.
      yield* dispatch(edit("kept-attachments-edit"));
      // Approving a card writes instructions or installs a plugin; declining one changes nothing.
      const respond = (commandId: string, key: string, decision: "accept" | "decline") => ({
        type: "runtime-request.respond" as const,
        commandId: CommandId.make(commandId),
        threadId: ThreadId.make("thread"),
        requestId: RuntimeRequestId.make(hubCardRequestId(key)),
        decision,
      });
      yield* dispatch(respond("decline-plugin", "plugin:staging-1", "decline"));
      yield* dispatch(respond("accept-other", "other:card", "accept"));
      for (const command of [
        message("logout", " /LOGOUT "),
        { ...edit("edit"), attachments: [] },
        respond("accept-plugin", "plugin:staging-1", "accept"),
        respond("accept-instructions", "instructions:proposal-1", "accept"),
      ]) {
        expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
          requiredScope: AuthProvidersManageScope,
        });
      }
      const manager = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handler,
            RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
          ),
        ),
      );
      yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
      yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
        respond("manager-plugin", "plugin:staging-1", "accept"),
      );
      expect(handled).toEqual([
        "hello",
        "attached",
        "attached-edit",
        "kept-attachments-edit",
        "decline-plugin",
        "accept-other",
        "manager",
        "manager-plugin",
      ]);
    }).pipe(Effect.scoped),
);

it.effect("requires provider management to sign an MCP server in or out through /mcp", () =>
  Effect.gen(function* () {
    const tested = [
      WS_METHODS.providerSessionMcpServerAction,
      WS_METHODS.providerSessionMcpOAuthCallback,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const handled: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.providerSessionMcpServerAction, ({ action }) =>
        Effect.sync(() => {
          handled.push(action);
          return {};
        }),
      ),
      group.toLayerHandler(WS_METHODS.providerSessionMcpOAuthCallback, () =>
        Effect.sync(() => {
          handled.push("callback");
        }),
      ),
    );
    const threadId = ThreadId.make("thread");
    const callback = { threadId, server: "linear", callbackUrl: "http://localhost/cb?code=1" };
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    for (const action of ["reconnect", "revoke-thread-allow"] as const) {
      yield* operator[WS_METHODS.providerSessionMcpServerAction]({
        threadId,
        server: "linear",
        action,
      });
    }
    for (const action of ["authenticate", "clear-auth"] as const) {
      expect(
        yield* operator[WS_METHODS.providerSessionMcpServerAction]({
          threadId,
          server: "linear",
          action,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredScope: AuthProvidersManageScope });
    }
    expect(
      yield* operator[WS_METHODS.providerSessionMcpOAuthCallback](callback).pipe(Effect.flip),
    ).toMatchObject({ requiredScope: AuthProvidersManageScope });

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[WS_METHODS.providerSessionMcpServerAction]({
      threadId,
      server: "linear",
      action: "authenticate",
    });
    yield* manager[WS_METHODS.providerSessionMcpOAuthCallback](callback);
    expect(handled).toEqual(["reconnect", "revoke-thread-allow", "authenticate", "callback"]);
  }).pipe(Effect.scoped),
);

describe("profile sync, repo bindings, secret providers, and workflow control authorization", () => {
  it("declares exact scopes for all new profile sync, shared instruction, repo binding, secret provider, and workflow RPCs", () => {
    for (const method of [
      WS_METHODS.profileSyncStatus,
      WS_METHODS.profileSyncMembers,
      WS_METHODS.profileSyncListMemberDigests,
      WS_METHODS.profileSyncListMemberExecTrust,
      WS_METHODS.profileSyncPendingApprovals,
      WS_METHODS.profileSyncAttention,
      WS_METHODS.profileSyncListMachineOverrides,
      WS_METHODS.repoBindingsList,
      WS_METHODS.workflowsGetControlState,
      WS_METHODS.scheduledTasksListRemote,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }

    for (const method of [
      WS_METHODS.profileSyncReconcile,
      WS_METHODS.profileSyncOfferRoute,
      WS_METHODS.profileSyncReadClientPrefs,
      WS_METHODS.profileSyncWriteClientPrefs,
      WS_METHODS.profileSyncReadClientPrefsV2,
      WS_METHODS.profileSyncWriteClientPrefsV2,
      WS_METHODS.profileSyncSubscribeClientPrefs,
      WS_METHODS.profileSyncSetMachineOverride,
      WS_METHODS.profileSyncResetToShared,
      WS_METHODS.profileSyncResetAllToShared,
      WS_METHODS.repoBindingsBind,
      WS_METHODS.repoBindingsUnlink,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthSettingsWriteScope);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthSettingsWriteScope);
    }

    for (const method of [
      WS_METHODS.profileSyncCreate,
      WS_METHODS.profileSyncPrepareJoin,
      WS_METHODS.profileSyncAdmit,
      WS_METHODS.profileSyncRemoveMember,
      WS_METHODS.profileSyncLeave,
      WS_METHODS.profileSyncResolveDispute,
      WS_METHODS.profileSyncStartCleanEpoch,
      WS_METHODS.profileSyncConfigureRelay,
      WS_METHODS.profileSyncSetCredentialSync,
      WS_METHODS.profileSyncExportBackup,
      WS_METHODS.profileSyncImportBackup,
    ]) {
      expect(clientRpcRequiredScopes(method, {})).toEqual([
        AuthAccessWriteScope,
        AuthSettingsWriteScope,
        AuthProvidersManageScope,
      ]);
    }
    expect(
      clientRpcRequiredScopes(WS_METHODS.profileSyncCompleteJoin, { trustAdmitter: false }),
    ).toEqual([AuthAccessWriteScope, AuthSettingsWriteScope, AuthProvidersManageScope]);
    expect(clientRpcRequiredScopes(WS_METHODS.profileSyncCompleteJoin, {})).toEqual([
      AuthAccessWriteScope,
      AuthSettingsWriteScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(requiredScopeForRpcMethod(WS_METHODS.profileSyncVouchClientSession)).toBe(
      AuthAccessWriteScope,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.profileSyncVouchClientSession, {})).toEqual([
      AuthAccessWriteScope,
    ]);
    expect(requiredScopeForRpcMethod(WS_METHODS.profileSyncListMachineInstructions)).toBe(
      AuthProvidersManageScope,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.profileSyncListMachineInstructions, {})).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopeForRpcMethod(WS_METHODS.profileSyncSetMemberExecTrust)).toBe(
      AuthAccessWriteScope,
    );
    expect(
      clientRpcRequiredScopes(WS_METHODS.profileSyncSetMemberExecTrust, { enabled: true }),
    ).toEqual([
      AuthAccessWriteScope,
      AuthSettingsWriteScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.profileSyncSetMemberExecTrust, { enabled: false }),
    ).toEqual([AuthAccessWriteScope, AuthSettingsWriteScope, AuthProvidersManageScope]);

    for (const method of [
      WS_METHODS.profileSyncRejectApproval,
      WS_METHODS.profileSyncTrustSkillOrigin,
      WS_METHODS.profileSyncRollbackSkill,
      WS_METHODS.profileSyncDiscardFutureEntry,
      WS_METHODS.instructionsReadShared,
      WS_METHODS.instructionsWriteShared,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthProvidersManageScope);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthProvidersManageScope);
    }

    expect(requiredScopeForRpcMethod(WS_METHODS.workflowsSetTriggersEnabled)).toBe(
      AuthTerminalOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowsSetTriggersEnabled]).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.workflowsClearTriggerQuarantine)).toBe(
      AuthTerminalOperateScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.workflowsClearTriggerQuarantine]).toBe(
      AuthTerminalOperateScope,
    );
  });

  it.effect(
    "enforces dynamic per-namespace scopes on profileSync.approve (workflow, defaultProjectScripts, repo-exec scripts, mcp)",
    () =>
      Effect.gen(function* () {
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.profileSyncApprove
            > => tag !== WS_METHODS.profileSyncApprove,
          ),
        );
        const approved: Array<string> = [];
        const handler = group.toLayerHandler(
          WS_METHODS.profileSyncApprove,
          ({ ns, key, execHash }) =>
            Effect.sync(() => {
              approved.push(`${ns}/${key}`);
              return { approved: true as const, ns, key, execHash };
            }),
        );
        const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
          );

        const workflowReq = { ns: "workflow", key: "triage", execHash: "hash-wf" };
        const settingsScriptsReq = {
          ns: "settings-exec",
          key: "defaultProjectScripts",
          execHash: "hash-scripts",
        };
        const repoScriptsReq = {
          ns: "repo-exec",
          key: "org/repo/defaultProjectScripts",
          execHash: "hash-repo-scripts",
        };
        const mcpReq = { ns: "mcp", key: "linear", execHash: "hash-mcp" };

        // workflow requires BOTH terminal:operate and providers:manage.
        const providersAndSettings = yield* clientWith(
          AuthProvidersManageScope,
          AuthSettingsWriteScope,
        );
        expect(
          yield* providersAndSettings[WS_METHODS.profileSyncApprove](workflowReq).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });
        const terminalOnly = yield* clientWith(AuthTerminalOperateScope);
        expect(
          yield* terminalOnly[WS_METHODS.profileSyncApprove](workflowReq).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthProvidersManageScope });
        const workflowApprover = yield* clientWith(
          AuthTerminalOperateScope,
          AuthProvidersManageScope,
        );
        yield* workflowApprover[WS_METHODS.profileSyncApprove](workflowReq);

        // defaultProjectScripts (settings-exec and repo-exec) require orchestration:operate + settings:write.
        expect(
          yield* providersAndSettings[WS_METHODS.profileSyncApprove](settingsScriptsReq).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
        expect(
          yield* providersAndSettings[WS_METHODS.profileSyncApprove](repoScriptsReq).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
        const scriptsApprover = yield* clientWith(
          AuthOrchestrationOperateScope,
          AuthSettingsWriteScope,
        );
        yield* scriptsApprover[WS_METHODS.profileSyncApprove](settingsScriptsReq);
        yield* scriptsApprover[WS_METHODS.profileSyncApprove](repoScriptsReq);

        // Other Class B resources (e.g. mcp/linear) require providers:manage + settings:write.
        expect(
          yield* scriptsApprover[WS_METHODS.profileSyncApprove](mcpReq).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthProvidersManageScope });
        yield* providersAndSettings[WS_METHODS.profileSyncApprove](mcpReq);

        expect(approved).toEqual([
          "workflow/triage",
          "settings-exec/defaultProjectScripts",
          "repo-exec/org/repo/defaultProjectScripts",
          "mcp/linear",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "requires access:write + settings:write + providers:manage for profile admin mutations",
    () =>
      Effect.gen(function* () {
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.profileSyncCreate
            > => tag !== WS_METHODS.profileSyncCreate,
          ),
        );
        let created = 0;
        const handler = group.toLayerHandler(WS_METHODS.profileSyncCreate, () =>
          Effect.sync(() => {
            created++;
            return {
              enabled: true,
              profileId: null,
              profileName: null,
              memberId: null,
              replicaId: null,
              clockState: "ok" as const,
              memberCount: 0,
              connectedPeerCount: 0,
              pendingApprovalCount: 0,
              attentionCount: 0,
              tombstoneCount: 0,
              blobBytes: 0,
              relay: null,
              lastReconciledAt: null,
            };
          }),
        );
        const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
          );

        const missingProviders = yield* clientWith(AuthAccessWriteScope, AuthSettingsWriteScope);
        expect(
          yield* missingProviders[WS_METHODS.profileSyncCreate]({ profileName: "Personal" }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthProvidersManageScope });

        const missingSettings = yield* clientWith(AuthAccessWriteScope, AuthProvidersManageScope);
        expect(
          yield* missingSettings[WS_METHODS.profileSyncCreate]({ profileName: "Personal" }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });

        const missingAccess = yield* clientWith(AuthSettingsWriteScope, AuthProvidersManageScope);
        expect(
          yield* missingAccess[WS_METHODS.profileSyncCreate]({ profileName: "Personal" }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthAccessWriteScope });

        expect(created).toBe(0);

        const fullAdmin = yield* clientWith(
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
        );
        yield* fullAdmin[WS_METHODS.profileSyncCreate]({ profileName: "Personal" });
        expect(created).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces dynamic scopes on profileSync.history, profileSync.rejectApproval, and profileSync.trustSkillOrigin",
    () =>
      Effect.gen(function* () {
        const kept = new Set<string>([
          WS_METHODS.profileSyncHistory,
          WS_METHODS.profileSyncRejectApproval,
          WS_METHODS.profileSyncTrustSkillOrigin,
        ]);
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              | typeof WS_METHODS.profileSyncHistory
              | typeof WS_METHODS.profileSyncRejectApproval
              | typeof WS_METHODS.profileSyncTrustSkillOrigin
            > => !kept.has(tag),
          ),
        );
        const handlers = Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.profileSyncHistory, (input) =>
            Effect.succeed({ kind: input.kind, instructions: [], settings: [] }),
          ),
          group.toLayerHandler(WS_METHODS.profileSyncRejectApproval, (input) =>
            Effect.succeed({ rejected: true as const, ns: input.ns, key: input.key }),
          ),
          group.toLayerHandler(WS_METHODS.profileSyncTrustSkillOrigin, (input) =>
            Effect.succeed({
              skillSlug: input.skillSlug,
              originSignPubHex: "00".repeat(32),
              enabled: input.enabled,
            }),
          ),
        );
        const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
          );

        const readerOnly = yield* clientWith(AuthOrchestrationReadScope);
        expect(
          yield* readerOnly[WS_METHODS.profileSyncHistory]({ kind: "instructions" }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthProvidersManageScope });
        expect(
          yield* readerOnly[WS_METHODS.profileSyncHistory]({ kind: "settings" }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });

        const providersOnly = yield* clientWith(AuthProvidersManageScope);
        yield* providersOnly[WS_METHODS.profileSyncHistory]({ kind: "instructions" });
        expect(
          yield* providersOnly[WS_METHODS.profileSyncHistory]({ kind: "settings" }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });

        // Rejecting a workflow requires terminal:operate + providers:manage (matching approve).
        expect(
          yield* providersOnly[WS_METHODS.profileSyncRejectApproval]({
            ns: "workflow",
            key: "deploy",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });
        const workflowApprover = yield* clientWith(
          AuthTerminalOperateScope,
          AuthProvidersManageScope,
        );
        yield* workflowApprover[WS_METHODS.profileSyncRejectApproval]({
          ns: "workflow",
          key: "deploy",
        });

        // trustSkillOrigin requires both providers:manage and settings:write (same as skill approval).
        expect(
          yield* providersOnly[WS_METHODS.profileSyncTrustSkillOrigin]({
            skillSlug: "unslop",
            originMemberId: "member-1" as never,
            enabled: true,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });
        const skillApprover = yield* clientWith(AuthProvidersManageScope, AuthSettingsWriteScope);
        yield* skillApprover[WS_METHODS.profileSyncTrustSkillOrigin]({
          skillSlug: "unslop",
          originMemberId: "member-1" as never,
          enabled: true,
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces dynamic union of per-item scopes on profileSync.approveBatch, rejectBatch, and revertEntry",
    () =>
      Effect.gen(function* () {
        const kept = new Set<string>([
          WS_METHODS.profileSyncApproveBatch,
          WS_METHODS.profileSyncRejectBatch,
          WS_METHODS.profileSyncRevertEntry,
        ]);
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              | typeof WS_METHODS.profileSyncApproveBatch
              | typeof WS_METHODS.profileSyncRejectBatch
              | typeof WS_METHODS.profileSyncRevertEntry
            > => !kept.has(tag),
          ),
        );
        const handlers = Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.profileSyncApproveBatch, ({ items }) =>
            Effect.succeed({
              results: items.map((item) => ({
                ns: item.ns,
                key: item.key,
                execHash: item.execHash,
                ok: true,
              })),
              approvedCount: items.length,
              failedCount: 0,
            }),
          ),
          group.toLayerHandler(WS_METHODS.profileSyncRejectBatch, ({ items }) =>
            Effect.succeed({
              results: items.map((item) => ({
                ns: item.ns,
                key: item.key,
                ok: true,
              })),
              rejectedCount: items.length,
              failedCount: 0,
            }),
          ),
          group.toLayerHandler(WS_METHODS.profileSyncRevertEntry, ({ ns, key }) =>
            Effect.succeed({
              reverted: true as const,
              ns,
              key,
              execHash: "c".repeat(64),
            }),
          ),
        );
        const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
          );

        // Mixed batch (workflow + mcp) requires terminal:operate + providers:manage + settings:write.
        const mixedBatch = {
          items: [
            { ns: "workflow" as const, key: "deploy", execHash: "a".repeat(64) },
            { ns: "mcp" as const, key: "linear", execHash: "b".repeat(64) },
          ],
        };
        const missingSettings = yield* clientWith(
          AuthTerminalOperateScope,
          AuthProvidersManageScope,
        );
        expect(
          yield* missingSettings[WS_METHODS.profileSyncApproveBatch](mixedBatch).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });
        expect(
          yield* missingSettings[WS_METHODS.profileSyncRejectBatch](mixedBatch).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthSettingsWriteScope });

        const missingTerminal = yield* clientWith(AuthProvidersManageScope, AuthSettingsWriteScope);
        expect(
          yield* missingTerminal[WS_METHODS.profileSyncApproveBatch](mixedBatch).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });
        expect(
          yield* missingTerminal[WS_METHODS.profileSyncRevertEntry]({
            ns: "workflow",
            key: "deploy",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });

        const fullClient = yield* clientWith(
          AuthTerminalOperateScope,
          AuthProvidersManageScope,
          AuthSettingsWriteScope,
        );
        expect(yield* fullClient[WS_METHODS.profileSyncApproveBatch](mixedBatch)).toMatchObject({
          approvedCount: 2,
          failedCount: 0,
        });
        expect(yield* fullClient[WS_METHODS.profileSyncRejectBatch](mixedBatch)).toMatchObject({
          rejectedCount: 2,
          failedCount: 0,
        });
        expect(
          yield* fullClient[WS_METHODS.profileSyncRevertEntry]({
            ns: "workflow",
            key: "deploy",
          }),
        ).toMatchObject({ reverted: true });

        // Relay approval/revert requires access:write so non-admins cannot redirect fleet relay.
        expect(
          yield* fullClient[WS_METHODS.profileSyncRevertEntry]({
            ns: "relay",
            key: "s3",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthAccessWriteScope });
        const adminClient = yield* clientWith(
          AuthAccessWriteScope,
          AuthProvidersManageScope,
          AuthSettingsWriteScope,
        );
        expect(
          yield* adminClient[WS_METHODS.profileSyncRevertEntry]({
            ns: "relay",
            key: "s3",
          }),
        ).toMatchObject({ reverted: true });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "requires all five execution scopes for profileSync.completeJoin unless trustAdmitter is false",
    () =>
      Effect.gen(function* () {
        const tested = [WS_METHODS.profileSyncCompleteJoin] as const;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
              !(tested as ReadonlyArray<string>).includes(tag),
          ),
        );
        const handlers = group.toLayerHandler(WS_METHODS.profileSyncCompleteJoin, () =>
          Effect.succeed({
            active: true,
            status: {
              active: true,
              profileId: "prof-1" as never,
              profileName: "Fleet",
              memberId: "mem-1" as never,
              replicaId: "rep-1" as never,
              protocolVersion: 1,
              minProtocolVersion: 1,
              belowMinProtocol: false,
              clockState: "ok" as const,
              clockSkewMs: 0,
              membersCount: 2,
              activeMembersCount: 2,
              pendingApprovalsCount: 0,
              attentionCount: 0,
              credentialSyncEnabled: true,
              alwaysOn: false,
              relay: { kind: "none" as const },
              connectedPeerCount: 0,
              knownPeerCount: 1,
            },
          } as never),
        );
        const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
          );

        const minimalBundle = {
          profileId: "prof-1" as never,
          profileName: "Fleet",
          founderMemberId: "mem-founder" as never,
          admitEntriesJson: "[]",
          peerOrigins: [],
        };

        const adminOnly = yield* clientWith(
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
        );
        const missingOrchestration = yield* clientWith(
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthTerminalOperateScope,
        );
        const missingTerminal = yield* clientWith(
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthOrchestrationOperateScope,
        );
        const allFive = yield* clientWith(
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthTerminalOperateScope,
          AuthOrchestrationOperateScope,
        );

        // Omitted or true trustAdmitter requires all 5 execution scopes.
        expect(
          yield* adminOnly[WS_METHODS.profileSyncCompleteJoin]({ bundle: minimalBundle }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });
        expect(
          yield* adminOnly[WS_METHODS.profileSyncCompleteJoin]({
            bundle: minimalBundle,
            trustAdmitter: true,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });
        expect(
          yield* missingOrchestration[WS_METHODS.profileSyncCompleteJoin]({
            bundle: minimalBundle,
            trustAdmitter: true,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
        expect(
          yield* missingTerminal[WS_METHODS.profileSyncCompleteJoin]({
            bundle: minimalBundle,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredScope: AuthTerminalOperateScope });

        // Explicit trustAdmitter: false succeeds with only the 3 admin scopes.
        expect(
          yield* adminOnly[WS_METHODS.profileSyncCompleteJoin]({
            bundle: minimalBundle,
            trustAdmitter: false,
          }),
        ).toMatchObject({ active: true });

        // All 5 scopes allow omitted and true trustAdmitter.
        expect(
          yield* allFive[WS_METHODS.profileSyncCompleteJoin]({ bundle: minimalBundle }),
        ).toMatchObject({ active: true });
        expect(
          yield* allFive[WS_METHODS.profileSyncCompleteJoin]({
            bundle: minimalBundle,
            trustAdmitter: true,
          }),
        ).toMatchObject({ active: true });
      }).pipe(Effect.scoped),
  );
});

it.effect("requires provider management to run memory.tidy", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.memoryTidy] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const handled: ProjectId[] = [];
    const handlers = group.toLayerHandler(WS_METHODS.memoryTidy, ({ projectId }) =>
      Effect.sync(() => {
        handled.push(projectId);
        return {
          scope: "repo:github.com/acme/app" as never,
          threadId: ThreadId.make("tidy-thread"),
        };
      }),
    );
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    expect(
      yield* operator[WS_METHODS.memoryTidy]({ projectId: ProjectId.make("p-1") }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredScope: AuthProvidersManageScope });

    const managerOnly = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthProvidersManageScope]))),
    );
    expect(
      yield* managerOnly[WS_METHODS.memoryTidy]({ projectId: ProjectId.make("p-1") }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });

    const allowed = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthProvidersManageScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    yield* allowed[WS_METHODS.memoryTidy]({ projectId: ProjectId.make("p-1") });
    expect(handled).toEqual([ProjectId.make("p-1")]);
  }).pipe(Effect.scoped),
);
