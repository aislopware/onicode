import {
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type ProviderMcpServer,
  type ProviderSessionRequestError,
} from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import type * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CodeModeServerAllows from "../codeMode/upstream/CodeModeServerAllows.ts";
import * as UpstreamMcpPool from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderSessionRequests from "./ProviderSessionRequests.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-session-views");
const providerThreadId = ProviderThreadId.make("provider-thread-session-views");
const providerSessionId = ProviderSessionId.make("provider-session-views");
const driver = ProviderDriverKind.make("claudeAgent");

function makeLayer(input: {
  readonly session: Partial<ProviderAdapter.ProviderAdapterV2SessionRuntime> | null;
  readonly activeProviderThreadId?: ProviderThreadId | null;
  readonly mcpSession?: Partial<McpProviderSession.McpProviderSessionConfig>;
  readonly codeMode?: {
    readonly hub: ReadonlyArray<ProviderMcpServer>;
    readonly allowed: Array<string>;
  };
}) {
  const codeMode = input.codeMode;
  return ProviderSessionRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        codeMode === undefined
          ? Layer.empty
          : Layer.mergeAll(
              Layer.mock(UpstreamMcpPool.UpstreamMcpPool)({
                statusForThread: () => Effect.succeed(codeMode.hub),
                serversForThread: () => Effect.succeed(codeMode.hub.map((server) => server.name)),
                listed: () => new Map(),
              }),
              Layer.mock(CodeModeServerAllows.CodeModeServerAllows)({
                list: () => Effect.succeed([...codeMode.allowed]),
                revoke: (_threadId, server) =>
                  Effect.sync(() => {
                    codeMode.allowed.splice(codeMode.allowed.indexOf(server), 1);
                  }),
              }),
            ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                activeProviderThreadId:
                  input.activeProviderThreadId === undefined
                    ? providerThreadId
                    : input.activeProviderThreadId,
              },
              providerThreads: [
                { id: providerThreadId, providerSessionId } as OrchestrationV2ProviderThread,
              ],
            } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () =>
            Effect.succeed(
              input.session === null
                ? Option.none()
                : Option.some(input.session as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
        }),
        Layer.mock(McpProviderSessions.McpProviderSessions)({
          read: () =>
            Effect.succeed(input.mcpSession as McpProviderSession.McpProviderSessionConfig),
        }),
      ),
    ),
  );
}

const reason = <A, R>(effect: Effect.Effect<A, ProviderSessionRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

const contextUsage = Effect.flatMap(ProviderSessionRequests.ProviderSessionRequests, (requests) =>
  requests.contextUsage({ threadId }),
);

describe("ProviderSessionRequests", () => {
  it.effect("never answers without the thread's live provider session", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* reason(contextUsage).pipe(Effect.provide(makeLayer({ session: null }))),
        "no-session",
      );
      assert.strictEqual(
        yield* reason(contextUsage).pipe(
          Effect.provide(makeLayer({ session: {}, activeProviderThreadId: null })),
        ),
        "no-session",
      );
    }),
  );

  it.effect("names providers that cannot answer, and a session that stopped mid-request", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* reason(contextUsage).pipe(Effect.provide(makeLayer({ session: {} }))),
        "provider-unsupported",
      );
      assert.strictEqual(
        yield* reason(
          Effect.flatMap(ProviderSessionRequests.ProviderSessionRequests, (requests) =>
            requests.info({ threadId, view: "status" }),
          ),
        ).pipe(
          Effect.provide(makeLayer({ session: { contextUsage: () => Effect.die("unused") } })),
        ),
        "provider-unsupported",
      );
      assert.strictEqual(
        yield* reason(contextUsage).pipe(
          Effect.provide(
            makeLayer({
              session: {
                contextUsage: () =>
                  Effect.fail(new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver })),
              },
            }),
          ),
        ),
        "no-session",
      );
      const failure = yield* Effect.flatMap(
        ProviderSessionRequests.ProviderSessionRequests,
        (requests) => requests.mcpServerAction({ threadId, server: "linear", action: "reconnect" }),
      ).pipe(
        Effect.flip,
        Effect.provide(
          makeLayer({
            session: {
              mcpServers: {
                list: () => Effect.succeed([]),
                act: () =>
                  Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "Server not found: linear",
                    }),
                  ),
                submitOAuthCallback: () => Effect.void,
              },
            },
          }),
        ),
      );
      assert.strictEqual(failure.reason, "request-failed");
      assert.strictEqual(failure.message, "Server not found: linear");
    }),
  );

  it.effect("lists servers Onicode left out of the session, and why", () =>
    Effect.gen(function* () {
      const connected = { name: "docs", status: "connected" as const, tools: [] };
      const { servers } = yield* Effect.flatMap(
        ProviderSessionRequests.ProviderSessionRequests,
        (requests) => requests.mcpServers({ threadId }),
      ).pipe(
        Effect.provide(
          makeLayer({
            session: {
              mcpServers: {
                list: () => Effect.succeed([connected]),
                act: () => Effect.die("unused"),
                submitOAuthCallback: () => Effect.die("unused"),
              },
            },
            mcpSession: {
              tools: {
                servers: [],
                disabledSkills: [],
                fingerprint: "",
                leftOut: [{ name: "linear", missingVariables: ["LINEAR_TOKEN"] }],
                fullAccessOnly: ["repo-tools"],
              },
            },
          }),
        ),
      );
      assert.deepStrictEqual(servers, [
        connected,
        {
          name: "linear",
          status: "failed",
          error: "Not started: set LINEAR_TOKEN where Onicode runs.",
          tools: [],
          missingVariables: ["LINEAR_TOKEN"],
        },
        {
          name: "repo-tools",
          status: "disabled",
          error:
            "It runs a file in this project, which can change without the entry changing, so only Full access threads start it.",
          tools: [],
          fullAccessOnly: true,
        },
      ]);
    }),
  );

  it.effect("lists servers that run through code mode and keeps their actions in Onicode", () =>
    Effect.gen(function* () {
      const direct = { name: "docs", status: "connected" as const, tools: [] };
      const hubServer: ProviderMcpServer = {
        name: "linear",
        status: "connected",
        transport: "http",
        tools: [{ name: "list_issues", description: "Lists issues." }],
        usedThroughCodeMode: true,
      };
      const codeMode = { hub: [hubServer], allowed: ["linear"] };
      let providerActs = 0;
      const layer = makeLayer({
        session: {
          mcpServers: {
            list: () => Effect.succeed([direct]),
            act: () =>
              Effect.sync(() => {
                providerActs += 1;
                return {};
              }),
            submitOAuthCallback: () => Effect.die("unused"),
          },
        },
        codeMode,
      });
      const requests = ProviderSessionRequests.ProviderSessionRequests;

      const { servers } = yield* Effect.flatMap(requests, (r) => r.mcpServers({ threadId })).pipe(
        Effect.provide(layer),
      );
      assert.deepStrictEqual(servers, [direct, { ...hubServer, allowedInThread: true }]);

      const refused = yield* Effect.flatMap(requests, (r) =>
        r.mcpServerAction({ threadId, server: "linear", action: "reconnect" }),
      ).pipe(Effect.flip, Effect.provide(layer));
      assert.strictEqual(
        refused.message,
        "linear runs through code mode; manage it in Settings → Tools.",
      );
      assert.strictEqual(providerActs, 0);
      yield* Effect.flatMap(requests, (r) =>
        r.mcpServerAction({ threadId, server: "docs", action: "reconnect" }),
      ).pipe(Effect.provide(layer));
      assert.strictEqual(providerActs, 1);

      // Revoking is Onicode's own consent: it works with no provider session at all.
      yield* Effect.flatMap(requests, (r) =>
        r.mcpServerAction({ threadId, server: "linear", action: "revoke-thread-allow" }),
      ).pipe(Effect.provide(makeLayer({ session: null, codeMode })));
      assert.deepStrictEqual(codeMode.allowed, []);
      const after = yield* Effect.flatMap(requests, (r) => r.mcpServers({ threadId })).pipe(
        Effect.provide(layer),
      );
      assert.deepStrictEqual(after.servers, [direct, hubServer]);
    }),
  );

  it.effect("passes typing to a session that takes it and is silent everywhere else", () =>
    Effect.gen(function* () {
      const typing = Effect.flatMap(ProviderSessionRequests.ProviderSessionRequests, (requests) =>
        requests.draftActivity({ threadId }),
      );
      let reports = 0;
      yield* typing.pipe(Effect.provide(makeLayer({ session: null })));
      yield* typing.pipe(Effect.provide(makeLayer({ session: {} })));
      yield* typing.pipe(
        Effect.provide(
          makeLayer({
            session: {
              draftActivity: () =>
                Effect.fail(new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver })),
            },
          }),
        ),
      );
      assert.strictEqual(reports, 0);
      yield* typing.pipe(
        Effect.provide(
          makeLayer({
            session: {
              draftActivity: () =>
                Effect.sync(() => {
                  reports += 1;
                }),
            },
          }),
        ),
      );
      assert.strictEqual(reports, 1);
    }),
  );
});
