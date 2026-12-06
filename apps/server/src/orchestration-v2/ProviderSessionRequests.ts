import {
  ProviderSessionRequestError,
  type ProviderContextUsage,
  type ProviderMcpOAuthCallbackInput,
  type ProviderMcpServerActionInput,
  type ProviderMcpServerActionResult,
  type ProviderMcpServer,
  type ProviderMcpServerList,
  type ProviderMemoryFile,
  type ProviderMemoryFileInput,
  type ProviderSessionInfo,
  type ProviderSessionInfoInput,
  type ProviderSessionThreadInput,
  type ThreadId,
} from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CodeModeServerAllows from "../codeMode/upstream/CodeModeServerAllows.ts";
import * as UpstreamMcpPool from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** Native views over a thread's live provider process. Never starts one: views must not spend turns. */
export class ProviderSessionRequests extends Context.Service<
  ProviderSessionRequests,
  {
    readonly contextUsage: (
      input: ProviderSessionThreadInput,
    ) => Effect.Effect<ProviderContextUsage, ProviderSessionRequestError>;
    readonly mcpServers: (
      input: ProviderSessionThreadInput,
    ) => Effect.Effect<ProviderMcpServerList, ProviderSessionRequestError>;
    readonly mcpServerAction: (
      input: ProviderMcpServerActionInput,
    ) => Effect.Effect<ProviderMcpServerActionResult, ProviderSessionRequestError>;
    readonly mcpOAuthCallback: (
      input: ProviderMcpOAuthCallbackInput,
    ) => Effect.Effect<void, ProviderSessionRequestError>;
    readonly info: (
      input: ProviderSessionInfoInput,
    ) => Effect.Effect<ProviderSessionInfo, ProviderSessionRequestError>;
    readonly memoryFile: (
      input: ProviderMemoryFileInput,
    ) => Effect.Effect<ProviderMemoryFile, ProviderSessionRequestError>;
    /** A hint, so it never fails: no live session, another provider, or a refusal all end in nothing. */
    readonly draftActivity: (input: ProviderSessionThreadInput) => Effect.Effect<void>;
  }
>()("onicode/orchestration-v2/ProviderSessionRequests") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  // Code mode's pieces live outside the runtime; without them no server runs through code mode.
  const upstream = Option.getOrUndefined(
    yield* Effect.serviceOption(UpstreamMcpPool.UpstreamMcpPool),
  );
  const serverAllows = Option.getOrUndefined(
    yield* Effect.serviceOption(CodeModeServerAllows.CodeModeServerAllows),
  );

  const fail = (
    threadId: ThreadId,
    reason: ProviderSessionRequestError["reason"],
    cause?: unknown,
  ) =>
    new ProviderSessionRequestError({
      threadId,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  const adapterFailure = (threadId: ThreadId) => (cause: ProviderAdapter.ProviderAdapterV2Error) =>
    cause._tag === "ProviderAdapterSessionStoppedError"
      ? fail(threadId, "no-session", cause)
      : new ProviderSessionRequestError({
          threadId,
          reason: "request-failed",
          ...("detail" in cause && typeof cause.detail === "string"
            ? { detail: cause.detail }
            : {}),
          cause,
        });

  const resolve = Effect.fn("ProviderSessionRequests.resolve")(function* (threadId: ThreadId) {
    const projection = yield* threadManagement
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.mapError((cause) => fail(threadId, "request-failed", cause)));
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* fail(threadId, "no-session");
    const runtime = Option.getOrUndefined(
      yield* providerSessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.mapError((cause) => fail(threadId, "request-failed", cause))),
    );
    if (runtime === undefined) return yield* fail(threadId, "no-session");
    return { providerThread, runtime };
  });

  const resolveMcp = Effect.fn("ProviderSessionRequests.resolveMcp")(function* (
    threadId: ThreadId,
  ) {
    const { providerThread, runtime } = yield* resolve(threadId);
    if (runtime.mcpServers === undefined) return yield* fail(threadId, "provider-unsupported");
    return { providerThread, mcpServers: runtime.mcpServers };
  });

  const resolveSettings = Effect.fn("ProviderSessionRequests.resolveSettings")(function* (
    threadId: ThreadId,
  ) {
    const { providerThread, runtime } = yield* resolve(threadId);
    if (runtime.sessionSettings === undefined) {
      return yield* fail(threadId, "provider-unsupported");
    }
    return { providerThread, settings: runtime.sessionSettings };
  });

  const contextUsage = Effect.fn("ProviderSessionRequests.contextUsage")(function* (
    input: ProviderSessionThreadInput,
  ) {
    const { providerThread, runtime } = yield* resolve(input.threadId);
    if (runtime.contextUsage === undefined) {
      return yield* fail(input.threadId, "provider-unsupported");
    }
    return yield* runtime
      .contextUsage({ providerThread })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const mcpServers = Effect.fn("ProviderSessionRequests.mcpServers")(function* (
    input: ProviderSessionThreadInput,
  ) {
    const { providerThread, mcpServers } = yield* resolveMcp(input.threadId);
    const servers = yield* mcpServers
      .list({ providerThread })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
    const tools = (yield* mcpSessions.read(input.threadId))?.tools;
    // The provider never heard of a server Onicode left out, so it is listed here.
    const leftOut = (tools?.leftOut ?? []).filter(
      (left) => !servers.some((server) => server.name === left.name),
    );
    const fullAccessOnly = (tools?.fullAccessOnly ?? []).filter(
      (name) =>
        !servers.some((server) => server.name === name) &&
        !leftOut.some((left) => left.name === name),
    );
    // Servers code mode routes left the provider's config, so the pool reports them instead.
    const hub = (
      upstream === undefined ? [] : yield* upstream.statusForThread(input.threadId)
    ).filter(
      (routed) =>
        !servers.some((server) => server.name === routed.name) &&
        !leftOut.some((left) => left.name === routed.name) &&
        !fullAccessOnly.includes(routed.name),
    );
    const allowed = new Set(
      serverAllows === undefined ? [] : yield* serverAllows.list(input.threadId),
    );
    return {
      servers: [
        ...servers,
        ...leftOut.map((left): ProviderMcpServer => ({
          name: left.name,
          status: "failed",
          error: `Not started: set ${left.missingVariables.join(", ")} where Onicode runs.`,
          tools: [],
          missingVariables: left.missingVariables,
        })),
        ...fullAccessOnly.map(
          (name): ProviderMcpServer => ({
            name,
            status: "disabled",
            error:
              "It runs a file in this project, which can change without the entry changing, so only Full access threads start it.",
            tools: [],
            fullAccessOnly: true,
          }),
        ),
        ...hub,
      ].map((server): ProviderMcpServer =>
        allowed.has(server.name) ? { ...server, allowedInThread: true as const } : server,
      ),
    };
  });

  const mcpServerAction = Effect.fn("ProviderSessionRequests.mcpServerAction")(function* (
    input: ProviderMcpServerActionInput,
  ) {
    const action = input.action;
    // Onicode's own consent, so it needs no live provider session.
    if (action === "revoke-thread-allow") {
      if (serverAllows === undefined) return yield* fail(input.threadId, "provider-unsupported");
      yield* serverAllows
        .revoke(input.threadId, input.server)
        .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
      return {};
    }
    if (
      upstream !== undefined &&
      (yield* upstream.serversForThread(input.threadId)).includes(input.server)
    ) {
      return yield* new ProviderSessionRequestError({
        threadId: input.threadId,
        reason: "provider-unsupported",
        detail: `${input.server} runs through code mode; manage it in Settings → Tools.`,
      });
    }
    const { providerThread, mcpServers } = yield* resolveMcp(input.threadId);
    return yield* mcpServers
      .act({ providerThread, server: input.server, action })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const mcpOAuthCallback = Effect.fn("ProviderSessionRequests.mcpOAuthCallback")(function* (
    input: ProviderMcpOAuthCallbackInput,
  ) {
    const { providerThread, mcpServers } = yield* resolveMcp(input.threadId);
    yield* mcpServers
      .submitOAuthCallback({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const info = Effect.fn("ProviderSessionRequests.info")(function* (
    input: ProviderSessionInfoInput,
  ) {
    const { providerThread, settings } = yield* resolveSettings(input.threadId);
    return yield* settings
      .info({ providerThread, view: input.view })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const memoryFile = Effect.fn("ProviderSessionRequests.memoryFile")(function* (
    input: ProviderMemoryFileInput,
  ) {
    const { providerThread, settings } = yield* resolveSettings(input.threadId);
    return yield* settings
      .memoryFile({ providerThread, path: input.path })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const draftActivity = Effect.fn("ProviderSessionRequests.draftActivity")(function* (
    input: ProviderSessionThreadInput,
  ) {
    yield* resolve(input.threadId).pipe(
      Effect.flatMap(
        ({ providerThread, runtime }) => runtime.draftActivity?.({ providerThread }) ?? Effect.void,
      ),
      Effect.ignore,
    );
  });

  return ProviderSessionRequests.of({
    contextUsage,
    mcpServers,
    mcpServerAction,
    mcpOAuthCallback,
    info,
    memoryFile,
    draftActivity,
  });
});

export const layer = Layer.effect(ProviderSessionRequests, make);
