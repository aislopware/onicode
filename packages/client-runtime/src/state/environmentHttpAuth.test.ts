import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadTranscript,
  type OrchestrationV2ThreadHistoryPage,
} from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HttpClient } from "effect/http";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { type RemoteEnvironmentRequestError } from "../rpc/http.ts";
import * as RpcHttp from "../rpc/http.ts";
import { resolveDeviceHubAccess } from "./deviceHubAccess.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState } from "./session.ts";
import { fetchEnvironmentShellSnapshot } from "./shellSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./boundedThreadSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const encodeBoundedSnapshot = Schema.encodeSync(OrchestrationV2ThreadBoundedSnapshot);
const encodeThreadTranscript = Schema.encodeSync(OrchestrationV2ThreadTranscript);

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});
const ORIGIN = "https://environment.example.test";
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: ORIGIN,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};
const DIFF = {
  projectId: ProjectId.make("project-1"),
  repository: "owner/repository",
  number: 42,
};
const DIFF_RESULT = { patch: "diff --git a/file.ts b/file.ts", truncated: false, nextCursor: null };
const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
} satisfies AuthSessionState["auth"];
const SESSION = {
  authenticated: true,
  auth: AUTH,
  scopes: ["orchestration:read", "orchestration:operate"],
} satisfies AuthSessionState;
const UNAUTHENTICATED_SESSION = { authenticated: false, auth: AUTH } satisfies AuthSessionState;
const SHELL = {
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads: [],
  archivedThreads: [],
} satisfies OrchestrationV2ShellSnapshot;
const THREAD = {
  snapshotSequence: 2,
  projection: v2Projection,
} satisfies OrchestrationV2ThreadDetailSnapshot;
const TRANSCRIPT = {
  threadId: v2Projection.thread.id,
  title: v2Projection.thread.title,
  updatedAt: v2Projection.updatedAt,
  items: v2Projection.visibleTurnItems,
} satisfies OrchestrationV2ThreadTranscript;
const BOUNDED_THREAD = {
  ...THREAD,
  historyCursor: "older-page",
  hasMoreHistory: true,
  latestLocalTurnOrdinal: 3,
} satisfies OrchestrationV2ThreadBoundedSnapshot;
const THREAD_HISTORY = {
  snapshotSequence: 2,
  items: [],
  nextCursor: null,
  hasMoreHistory: false,
} satisfies OrchestrationV2ThreadHistoryPage;

function credentialRejectedResponse(reason = "invalid_credential") {
  return Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason,
      traceId: "trace-rejected",
    },
    { status: 401 },
  );
}

function makeHarness(reply: (requestNumber: number) => Response | Promise<Response>) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({ url: String(request), init: init ?? {} });
    return reply(calls.length);
  };
  return {
    calls,
    input: { prepared: PREPARED },
    httpLayer: RpcHttp.layerRemoteHttpClient(fetchFn),
  };
}

// Resolves "settled" instead of hanging when the load finishes without sending another request.
function nextRequestOrSettled(requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) {
  return Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );
}

type HttpInput = ReturnType<typeof makeHarness>["input"];
const LOADERS: ReadonlyArray<{
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: HttpInput,
  ) => Effect.Effect<
    unknown,
    RemoteEnvironmentRequestError | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
}> = [
  {
    name: "PR diff",
    method: "POST",
    path: "/api/pull-requests/diff",
    response: DIFF_RESULT,
    expected: DIFF_RESULT,
    load: (input: HttpInput) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff: DIFF }),
  },
  {
    name: "session permissions",
    method: "GET",
    path: "/api/auth/session",
    response: SESSION,
    expected: SESSION,
    load: fetchEnvironmentSessionState,
  },
  {
    name: "shell snapshot",
    method: "GET",
    path: "/api/orchestration/shell",
    response: SHELL,
    expected: SHELL,
    load: fetchEnvironmentShellSnapshot,
  },
  {
    name: "thread transcript",
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    response: encodeThreadTranscript(TRANSCRIPT),
    expected: TRANSCRIPT,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  {
    name: "bounded thread snapshot",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input: HttpInput) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
    response: THREAD_HISTORY,
    expected: THREAD_HISTORY,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadHistoryPage({
        ...input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }),
  },
];

describe("authenticated environment HTTP requests", () => {
  it.effect.each(LOADERS)("rejects an invalid $name response", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({}));
      const result = yield* loader
        .load(harness.input)
        .pipe(Effect.provide(harness.httpLayer), Effect.asVoid, Effect.flip);
      expect(result._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect("keeps the status of a shell snapshot error that is not a declared error", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({ error: "bad_gateway" }, { status: 502 }));
      const error = yield* fetchEnvironmentShellSnapshot(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 502,
      });
    }),
  );

  it.effect.each(LOADERS)(
    "sends the prepared bearer credential to its endpoint for $name",
    (loader) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(loader.response));
        const result = yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

        expect(result).toEqual(loader.expected);
        expect(harness.calls).toHaveLength(1);
        const call = harness.calls[0]!;
        const url = new URL(call.url);
        expect(url.origin).toBe(ORIGIN);
        expect(url.pathname).toBe(loader.path);
        expect(call.init.method).toBe(loader.method);
        expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer bearer-token");
        expect(call.init.credentials).toBeUndefined();
        if (loader.path.startsWith("/api/orchestration/")) {
          expect(new Headers(call.init.headers).get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(
            ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          );
        }
        if (loader.name === "older thread history") {
          expect(url.searchParams.get("cursor")).toBe("older-page");
        }
      }),
  );

  // MCP-created thread ids contain ":", which the request path percent-encodes.
  const MCP_THREAD_ID = ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355");
  const MCP_THREAD_LOADERS: ReadonlyArray<
    Pick<(typeof LOADERS)[number], "name" | "response" | "load">
  > = [
    {
      name: "thread transcript",
      response: encodeThreadTranscript(TRANSCRIPT),
      load: (input: HttpInput) =>
        fetchEnvironmentThreadTranscript({ ...input, threadId: MCP_THREAD_ID }),
    },
    {
      name: "bounded thread snapshot",
      response: encodeBoundedSnapshot(BOUNDED_THREAD),
      load: (input: HttpInput) =>
        fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: MCP_THREAD_ID }),
    },
    {
      name: "older thread history",
      response: THREAD_HISTORY,
      load: (input: HttpInput) =>
        fetchEnvironmentThreadHistoryPage({
          ...input,
          threadId: MCP_THREAD_ID,
          cursor: "older-page",
        }),
    },
  ];
  it.effect.each(MCP_THREAD_LOADERS)(
    "encodes the path for a $name of a thread id that needs encoding",
    (loader) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(loader.response));
        yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

        const sent = harness.calls[0]!.url;
        expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
      }),
  );

  it.effect("reports a rejected diff credential without retrying", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => credentialRejectedResponse());
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "PullRequestDiffCredentialRejectedError",
        traceId: "trace-rejected",
      });
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect.each([
    {
      name: "insufficient scope",
      reply: () =>
        Response.json(
          {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          },
          { status: 403 },
        ),
      errorTag: "EnvironmentScopeRequiredError",
    },
    {
      name: "missing credential",
      reply: () => credentialRejectedResponse("missing_credential"),
      errorTag: "EnvironmentAuthInvalidError",
    },
    {
      name: "Cloudflare 530",
      reply: () => new Response("error code: 1033", { status: 530 }),
      errorTag: "RemoteEnvironmentAuthUndeclaredStatusError",
    },
    {
      name: "network failure",
      reply: () => Promise.reject(new Error("Network unreachable")),
      errorTag: "RemoteEnvironmentAuthFetchError",
    },
  ])("does not retry on $name", ({ reply, errorTag }) =>
    Effect.gen(function* () {
      const harness = makeHarness(reply);
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error._tag).toBe(errorTag);
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect(
    "waits longer for session permissions after the environment is too slow to answer",
    () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<number>();
        let answer: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const harness = makeHarness((requestNumber) => {
          Queue.offerUnsafe(requests, requestNumber);
          return requestNumber === 1
            ? new Promise<Response>(() => {})
            : answered.then(() => Response.json(SESSION));
        });
        const load = yield* fetchEnvironmentSessionState({
          prepared: PREPARED,
          timeoutMs: 1_000,
        }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

        yield* Queue.take(requests);
        yield* TestClock.adjust("1 second");
        expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
        yield* TestClock.adjust("1500 millis");
        answer();

        expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(SESSION));
        expect(harness.calls).toHaveLength(2);
      }),
  );

  it.effect("gives up on session permissions once a 60 second wait also times out", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<number>();
      const harness = makeHarness((requestNumber) => {
        Queue.offerUnsafe(requests, requestNumber);
        return new Promise<Response>(() => {});
      });
      const load = yield* fetchEnvironmentSessionState({
        prepared: PREPARED,
        timeoutMs: 15_000,
      }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

      yield* Queue.take(requests);
      yield* TestClock.adjust("15 seconds");
      expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
      yield* TestClock.adjust("30 seconds");
      expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
      yield* TestClock.adjust("60 seconds");
      const exit = yield* Fiber.await(load);

      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [{ error: { _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 60_000 } }],
        },
      });
      expect(harness.calls).toHaveLength(3);
    }),
  );

  it.effect("sends the bearer token in a header, never as a cookie", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
      const result = yield* fetchEnvironmentSessionState({
        prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
      }).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(UNAUTHENTICATED_SESSION);
      expect(harness.calls).toHaveLength(1);
      expect(new Headers(harness.calls[0]!.init.headers).get("authorization")).toBe(
        "Bearer bearer-token",
      );
      expect(harness.calls[0]!.init.credentials).toBeUndefined();
    }),
  );

  // Hosts from before the `/:use` ticket route answer 404 there but still issue bare tickets.
  it.effect(
    "falls back to the bare ticket path for media streams on a host without the audience route",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness((requestNumber) =>
          requestNumber === 1
            ? Response.json({ message: "Not Found" }, { status: 404 })
            : Response.json({ ticket: "bare-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
        );
        const access = yield* resolveDeviceHubAccess({
          prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
          hubBasePath: "/api/preview-stream",
        }).pipe(Effect.provide(harness.httpLayer));

        expect(access.query).toEqual({ wsTicket: "bare-ticket" });
        expect(harness.calls.map((call) => call.url)).toEqual([
          `${PREPARED.httpBaseUrl}/api/auth/websocket-ticket/media`,
          `${PREPARED.httpBaseUrl}/api/auth/websocket-ticket`,
        ]);
      }),
  );
  it.effect(
    "checks the HTTP origin when a request cannot reach it, not on HTTP status responses or mismatched origins",
    () =>
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const prepared: PreparedConnection = {
          ...PREPARED,
          httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
        };
        const preparedRef = yield* SubscriptionRef.make(Option.some(prepared));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: PREPARED.target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
          closed: Effect.never,
          checkHttpOrigin: Ref.update(checks, (count) => count + 1),
        });
        const runSession = (
          respond: () => Response | Promise<Response>,
          requestPrepared: PreparedConnection = prepared,
        ) =>
          fetchEnvironmentSessionState({
            prepared: requestPrepared,
            timeoutMs: 1_000,
          }).pipe(
            Effect.provide(RpcHttp.layerRemoteHttpClient(async () => respond())),
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
          );

        // An HTTP 500 or 401 proves the origin answered: do not trigger failover.
        yield* runSession(() => Response.json({ message: "boom" }, { status: 500 }));
        expect(yield* Ref.get(checks)).toBe(0);
        yield* runSession(() => credentialRejectedResponse());
        expect(yield* Ref.get(checks)).toBe(0);

        // A network/DNS transport failure on the active origin triggers an HTTP origin check.
        yield* runSession(() => Promise.reject(new TypeError("Failed to fetch")));
        expect(yield* Ref.get(checks)).toBe(1);

        // A failure for a stale origin after the supervisor switched routes does not re-trigger.
        yield* runSession(() => Promise.reject(new TypeError("Failed to fetch")), {
          ...prepared,
          httpBaseUrl: "https://stale-origin.example.test",
        });
        expect(yield* Ref.get(checks)).toBe(1);

        // A request timeout against the active origin also triggers an HTTP origin check.
        const timeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(RpcHttp.layerRemoteHttpClient(() => new Promise<Response>(() => {}))),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const timeoutError = yield* Fiber.join(timeoutFiber);
        expect(timeoutError._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        expect(yield* Ref.get(checks)).toBe(2);

        // A blocked registry lease lock must not delay the caller's timeout, and the detached lookup is bounded.
        const lookupStarted = yield* Deferred.make<void>();
        const lookupInterrupted = yield* Deferred.make<void>();
        const blockedRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run: () =>
            Deferred.succeed(lookupStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(lookupInterrupted, undefined)),
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const blockedTimeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(RpcHttp.layerRemoteHttpClient(() => new Promise<Response>(() => {}))),
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, blockedRegistry),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const blockedTimeout = yield* Fiber.join(blockedTimeoutFiber);
        expect(blockedTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        yield* Deferred.await(lookupStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(lookupInterrupted);
      }),
  );
});
