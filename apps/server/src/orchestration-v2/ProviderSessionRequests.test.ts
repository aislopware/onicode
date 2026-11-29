import {
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type ProviderSessionRequestError,
} from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import type * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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
}) {
  return ProviderSessionRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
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

  it.effect("lists a server Onicode left out of the session, with the variables it needs", () =>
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
      ]);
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
