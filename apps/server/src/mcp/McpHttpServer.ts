import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import {
  HttpBody,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import {
  AuthSessionId,
  DeviceToolError,
  managedCapabilityDenial,
  OrchestratorMcpFailure,
  PreviewAutomationError,
  ProviderInteractionMode,
  RuntimeMode,
  OrchestrationV2LinkedSender,
  RUN_CODE_TOOL_NAME,
  decodeRunCodeInput,
  RunCodeInput,
  type ThreadId,
} from "@onicode/contracts";

import packageJson from "../../package.json" with { type: "json" };
import { validateImageBytes } from "@onicode/shared/imageValidation";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import * as ForgeRetryKeys from "../codeMode/ForgeRetryKeys.ts";
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as CodeModeDocs from "../codeMode/CodeModeDocs.ts";
import * as CodeModeService from "../codeMode/CodeModeService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerVersionPolicy from "../versionPolicy.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as MilestoneEvents from "../milestones/MilestoneEvents.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { HTML_RENDER_TOOL_NAME } from "@onicode/shared/htmlRender";
import { resolveOniMcpToolId, type OniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import {
  compactOniMcpToolOutput,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@onicode/shared/toolOutput";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as McpWebhookTransport from "./McpWebhookTransport.ts";
import {
  AGY_PLUGIN_BRIDGE,
  MCP_BRIDGE_GENERATION_HEADER,
  MCP_BRIDGE_HEADER,
} from "@onicode/provider-core/server/mcpSession";
import { cutText, decodeAsAdvertised } from "./builtInToolkits.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { PreviewScreenshotSaveError, saveScreenshot } from "./screenshotResults.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { SkillsToolkit } from "./toolkits/skills/tools.ts";
import * as SkillsHandlers from "./toolkits/skills/handlers.ts";
import { SyncToolkit } from "./toolkits/sync/tools.ts";
import * as SyncHandlers from "./toolkits/sync/handlers.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import * as ThemeHandlers from "./toolkits/theme/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflow/handlers.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as McpBridgeReadiness from "./McpBridgeReadiness.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./toolkits/device/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MemoryHandlers from "./toolkits/memory/handlers.ts";
import { MemoryToolkit } from "./toolkits/memory/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { IsPublicRequest } from "../publicAccess/publicRequest.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { routineSpan } from "@onicode/shared/observability";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";

/**
 * Points an outside agent at the OAuth sign-in (RFC 9728), on whichever host it called. Launched
 * agents cannot open a browser, and OAuth would mint them credentials outliving their session.
 */
const unauthorized = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly presentedToken: boolean;
  readonly offerOAuth: boolean;
}) => {
  const metadataUrl = input.offerOAuth
    ? Option.getOrUndefined(
        Option.map(
          requestUrl(input.request),
          (url) => `${url.origin}/.well-known/oauth-protected-resource/mcp`,
        ),
      )
    : undefined;
  const challenge = [
    "Bearer",
    [
      ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
      ...(input.presentedToken ? ['error="invalid_token"'] : []),
    ].join(", "),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid Onicode MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()("onicode/mcp/McpHttpServer/McpClientAuthenticator") {}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

/**
 * Whether a streaming response may outlive its session's revocation. Only the stateless protocol
 * checks `Mcp-Method` against the body; on 2025-06-18 any call could claim `events/stream`.
 */
export const streamsPastRevocation = (headers: Readonly<Record<string, string | undefined>>) =>
  headers["mcp-protocol-version"] === McpProtocol.v2026_07_28.protocolVersion &&
  headers["mcp-method"] === "events/stream";

/**
 * Effect answers 400 to a notification a sessionless protocol does not define, because it requires
 * `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed`
 * there and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

const isInputRequired = Schema.is(McpSchema.InputRequired);

const isSuccessStatus = (status: number) => status >= 200 && status < 300;

/** A `tools/list` request from agy's plugin bridge, whose answer means that process has the tools. */
const bridgeListing = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  scope: McpInvocationContext.McpInvocationScope,
) {
  const generation = request.headers[MCP_BRIDGE_GENERATION_HEADER];
  if (scope.toolList !== "stable" || scope.thread === undefined || !generation) return undefined;
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return Predicate.isReadonlyObject(message) &&
    message.method === "tools/list" &&
    Predicate.hasProperty(message, "id")
    ? { threadId: scope.thread.threadId, generation }
    : undefined;
});

/** A thread's `tools/list` request, whose answer is the tool list its agent carries every turn. */
const isThreadToolListing = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  scope: McpInvocationContext.McpInvocationScope,
) {
  if (scope.thread === undefined || request.method !== "POST") return false;
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return Predicate.isReadonlyObject(message) && message.method === "tools/list";
});

/** Counts the bytes of a tool list as the client receives them, JSON or SSE. */
const measureToolList = (
  response: HttpServerResponse.HttpServerResponse,
  record: (bytes: number) => Effect.Effect<void>,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  const body = response.body;
  if (body._tag === "Uint8Array") return record(body.body.byteLength).pipe(Effect.as(response));
  if (body._tag !== "Stream") return Effect.succeed(response);
  let bytes = 0;
  return Effect.succeed(
    HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        body.stream.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              bytes += chunk.byteLength;
            }),
          ),
          Stream.onEnd(Effect.suspend(() => record(bytes))),
        ),
        body.contentType,
        body.contentLength,
      ),
    ),
  );
};

const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);
const parseModeLimit = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const invalidModeLimit = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mode_limit",
    message: "Onicode-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default.",
  },
  { status: 400, headers: { "cache-control": "no-store" } },
);

/** Applies a client's requested mode limit; undefined when the header is malformed. */
const withModeLimit = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope | undefined => {
  const header = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  if (header === undefined || invocation.client === undefined) return invocation;
  const limit = parseModeLimit(header);
  return Option.isNone(limit)
    ? undefined
    : { ...invocation, client: { ...invocation.client, narrowedTo: limit.value } };
};

const decodeSenderThread = Schema.decodeUnknownOption(OrchestrationV2LinkedSender);

/** Records the thread a linked environment calls for; a malformed header only loses the name. */
const withSenderThread = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.SENDER_THREAD_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  const [environmentId, threadId, title, ...rest] = header.trim().split("/");
  if (environmentId === undefined || threadId === undefined || title === undefined)
    return invocation;
  if (rest.length > 0) return invocation;
  let decoded: Option.Option<OrchestrationV2LinkedSender>;
  try {
    decoded = decodeSenderThread({
      environmentId: decodeURIComponent(environmentId),
      threadId: decodeURIComponent(threadId),
      title: decodeURIComponent(title),
    });
  } catch {
    return invocation;
  }
  return Option.isNone(decoded)
    ? invocation
    : { ...invocation, client: { ...invocation.client, senderThread: decoded.value } };
};

/** Same bound as a client name at registration (`McpOAuth`). */
const LINK_LABEL_MAX_LENGTH = 100;

/** Names a linked environment as it is called now; a malformed header keeps the paired name. */
const withLinkLabel = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.LINK_LABEL_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  let label: string;
  try {
    label = Array.from(decodeURIComponent(header).trim()).slice(0, LINK_LABEL_MAX_LENGTH).join("");
  } catch {
    return invocation;
  }
  return label.length === 0
    ? invocation
    : { ...invocation, client: { ...invocation.client, label } };
};

// Session tokens are `<payload>.<signature>`; registry tokens are a bare base64url secret.
const looksLikeProviderToken = (token: string) => token.length > 0 && !token.includes(".");

// Unanswered by then, the request goes on with forge tools listed, as when the lookup fails.
const FORGE_LOOKUP_WAIT = Duration.seconds(1);

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const clients = yield* Effect.serviceOption(McpClientAuthenticator);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimeModeCeiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const linksDisabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  // A managed policy turns links off here: they wait until it no longer does.
  const linkedEnvironmentsOff = HttpServerResponse.jsonUnsafe(
    { error: "linked_environments_off", message: linksDisabled },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
  const settingsFlags = serverSettings.getSettings.pipe(
    Effect.map((settings) => ({
      workflows: settings.workflowsEnabled,
      threadGroups: settings.threadGroupsEnabled,
    })),
    Effect.orElseSucceed(() => ({
      workflows: false,
      threadGroups: false,
    })),
  );
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const profileSync = yield* Effect.serviceOption(ProfileSyncService.ProfileSyncService);
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const readiness = yield* Effect.serviceOption(McpBridgeReadiness.McpBridgeReadiness);
  // Auth runs once per request, so a response that streams on ends when the outside client's
  // session is revoked or expires. `events/stream` ends itself first with
  // `notifications/events/terminated`, which cutting the body here would lose.
  const endWithSession = (
    response: HttpServerResponse.HttpServerResponse,
    request: HttpServerRequest.HttpServerRequest,
    client: McpInvocationContext.McpClientCaller | undefined,
  ) => {
    const body = response.body;
    if (client === undefined || Option.isNone(sessions) || body._tag !== "Stream") return response;
    if (streamsPastRevocation(request.headers)) return response;
    const invalidated = sessions.value
      .awaitInvalidation(AuthSessionId.make(client.sessionId))
      .pipe(Effect.ignore);
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        Stream.interruptWhen(body.stream, invalidated),
        body.contentType,
        body.contentLength,
      ),
    );
  };
  const lookupScope = yield* Effect.scope;
  // Every request reads it, and a remote added mid-thread shows the tools within a minute.
  const forgeOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: (threadId: ThreadId): Effect.Effect<boolean | undefined> =>
      Option.isNone(pullRequests) || Option.isNone(projections)
        ? Effect.undefined
        : projections.value.getThreadShell(threadId).pipe(
            Effect.flatMap((thread) =>
              thread === null
                ? Effect.undefined
                : pullRequests.value.servesProject(thread.projectId),
            ),
            Effect.orElseSucceed(() => undefined),
          ),
  });
  // One waiter per thread keeps a lookup alive past the requests that stop waiting for it, and
  // once a lookup outlives a request's wait, the thread's requests stop waiting until it answers.
  const forgeLookups = new Map<
    ThreadId,
    { readonly fiber: Fiber.Fiber<boolean | undefined>; stalled: boolean }
  >();
  const forgeOf = Effect.fn("McpHttpServer.forgeOf")(function* (threadId: ThreadId) {
    const cached = yield* Cache.getSuccess(forgeOfThread, threadId);
    if (Option.isSome(cached)) return cached.value;
    let lookup = forgeLookups.get(threadId);
    if (lookup === undefined) {
      const entry = {
        fiber: yield* Cache.get(forgeOfThread, threadId).pipe(Effect.forkIn(lookupScope)),
        stalled: false,
      };
      forgeLookups.set(threadId, entry);
      entry.fiber.addObserver(() => {
        if (forgeLookups.get(threadId) === entry) forgeLookups.delete(threadId);
      });
      lookup = entry;
    }
    if (lookup.stalled) return undefined;
    const forge = yield* Fiber.join(lookup.fiber).pipe(Effect.timeoutOption(FORGE_LOOKUP_WAIT));
    if (Option.isNone(forge)) lookup.stalled = true;
    return Option.getOrUndefined(forge);
  });
  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    // Internal agent tokens never work through Funnel, only signed-in agents' do.
    const publicRequest = yield* IsPublicRequest;
    const invocation =
      (publicRequest ? undefined : yield* registry.resolve(token)) ??
      (Option.isSome(clients) && token.length > 0
        ? yield* clients.value.authenticate(request)
        : undefined);
    if (!invocation) {
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason:
          authorization === undefined
            ? "missing_authorization_header"
            : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
              ? "unsupported_scheme"
              : token.length === 0
                ? "missing_bearer_token"
                : "unknown_or_expired_token",
      });
      return unauthorized({
        request,
        presentedToken: token.length > 0,
        offerOAuth: Option.isSome(clients) && !looksLikeProviderToken(token),
      });
    }
    // Capture the authenticated paired session label BEFORE untrusted request headers
    // (`Onicode-Sender-Thread`, `Onicode-Link-Label`) decorate the invocation, so a linked peer
    // cannot spoof another member's identity to bypass directional `member_exec_trust` clamping.
    const authenticatedPeerLabel =
      invocation.client?.linked === true ? invocation.client.label : undefined;
    const asked = withModeLimit(
      withLinkLabel(withSenderThread(invocation, request), request),
      request,
    );
    if (asked === undefined) return invalidModeLimit;
    const limitedBase = McpInvocationContext.withRuntimeModeCeiling(asked, runtimeModeCeiling);
    const peerTrustCeiling =
      Option.isSome(profileSync) &&
      limitedBase.client?.linked === true &&
      limitedBase.client.access === "full-access"
        ? yield* profileSync.value.resolvePeerLinkRuntimeModeCeiling({
            label: authenticatedPeerLabel,
          })
        : undefined;
    const limited = McpInvocationContext.withClientRuntimeModeCeiling(
      limitedBase,
      peerTrustCeiling,
    );
    const { workflows, threadGroups } = yield* settingsFlags;
    if (limited.client?.linked === true && linksDisabled !== undefined) {
      return linkedEnvironmentsOff;
    }
    if (limited.client?.linked === true) {
      const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
      const versionChecked = yield* versionPolicy
        .checkClientRequest({ request, surface: "peer_in", mode: "normal" })
        .pipe(
          Effect.as<HttpServerResponse.HttpServerResponse | undefined>(undefined),
          Effect.catchTags({
            EnvironmentVersionIncompatibleError: (error) => HttpServerRespondable.toResponse(error),
          }),
        );
      if (versionChecked !== undefined) {
        return versionChecked;
      }
    }
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    // A hung forge CLI must not hold the request past the client's connect timeout, and an
    // abandoned wait must not interrupt the lookup, or every retry starts it over.
    const forge =
      limited.thread === undefined ? undefined : yield* forgeOf(limited.thread.threadId);
    const stableList =
      limited.thread !== undefined && request.headers[MCP_BRIDGE_HEADER] === AGY_PLUGIN_BRIDGE;
    return {
      ...limited,
      questionCursor:
        limited.client?.linked === true
          ? request.headers[McpInvocationContext.QUESTION_CURSOR_HEADER]
          : undefined,
      linkedEnvironments: linksDisabled === undefined,
      workflows,
      threadGroups,
      origin,
      ...(publicRequest ? { publicRequest } : {}),
      ...(forge === undefined ? {} : { forge }),
      ...(stableList ? { toolList: "stable" as const } : {}),
    };
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    const linkExpiresAt = admitted.client?.linkExpiresAt;
    const listing = yield* bridgeListing(request, admitted);
    const toolListing = yield* isThreadToolListing(request, admitted);
    const response = yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
      Effect.map(normalizeMcpHttpResponse),
      Effect.map((response) => endWithSession(response, request, admitted.client)),
      Effect.map((response) =>
        linkExpiresAt === undefined
          ? response
          : HttpServerResponse.setHeader(
              response,
              McpInvocationContext.LINK_EXPIRES_AT_HEADER,
              DateTime.formatIso(linkExpiresAt),
            ),
      ),
    );
    // Here, not in McpServer middleware, which runs once per tool on a list request.
    if (listing !== undefined && Option.isSome(readiness) && isSuccessStatus(response.status)) {
      yield* readiness.value.markListed(listing.threadId, listing.generation);
    }
    if (!toolListing || admitted.thread === undefined || !isSuccessStatus(response.status)) {
      return response;
    }
    const instance = Option.isSome(providers)
      ? yield* providers.value.getInstance(admitted.thread.providerInstanceId)
      : undefined;
    const provider = FeatureMetrics.providerKind(instance?.driverKind);
    return yield* measureToolList(response, (bytes) =>
      FeatureMetrics.sample(FeatureMetrics.contextBytes, bytes, { provider, part: "tool_list" }),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const kept = entries.slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    // Logs shed first, oldest first. Below the floors, the locator-bearing tree goes last.
    const key =
      shedOrder.find((candidate) => lists[candidate].length > 0) ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : ariaTreeChars > 0
              ? "accessibilityTree"
              : undefined);
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const keep = Math.floor(lists[key].length / 2);
      dropped[key] += lists[key].length - keep;
      lists[key] = keep === 0 ? [] : lists[key].slice(-keep);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const savedBytes =
                payload?.save === true
                  ? fullScreenshot
                    ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                    : png
                  : undefined;
              // Untraced: inside the MCP preview_snapshot tool request span.
              const validatePreviewPng = Effect.fnUntraced(function* (imageBytes: Uint8Array) {
                const validated = validateImageBytes(imageBytes, {
                  declaredMimeType: "image/png",
                });
                if (!validated.ok || validated.mimeType !== "image/png") {
                  const detail = validated.ok
                    ? `expected image/png, got ${validated.mimeType}`
                    : validated.detail;
                  yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
                    stage: "code_mode",
                    format: FeatureMetrics.imageFormatLabel(validated.mimeType ?? "image/png"),
                  });
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: `Preview snapshot produced an invalid image (${imageBytes.byteLength} bytes: ${detail}).`,
                  });
                }
              });
              const validatedInline = includeImage && png !== undefined;
              if (validatedInline) {
                yield* validatePreviewPng(png);
              }
              if (savedBytes !== undefined && (!validatedInline || savedBytes !== png)) {
                yield* validatePreviewPng(savedBytes);
              }
              const screenshotPath =
                savedBytes !== undefined
                  ? yield* saveScreenshot(snapshot.url, savedBytes)
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              if (screenshotPath !== undefined && !includeImage) {
                const saved = {
                  url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                  screenshotPath,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: saved,
                  content: [{ type: "text", text: encodeJsonText(saved) }],
                });
              }
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * A screenshot result is image content plus its metadata. `McpServer.toolkit`'s `content` mapper
 * can return the image, but drops `structuredContent` and sends failures past the text below.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
            // Untraced: inside the MCP image tool request span.
            onSuccess: Effect.fnUntraced(function* ({ encodedResult }) {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const imageBytes = new Uint8Array(Buffer.from(screenshot.data, "base64"));
              const validated = validateImageBytes(imageBytes, {
                declaredMimeType: screenshot.mimeType,
              });
              if (!validated.ok) {
                yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
                  stage: "code_mode",
                  format: FeatureMetrics.imageFormatLabel(
                    validated.mimeType ?? screenshot.mimeType,
                  ),
                });
                return new McpSchema.CallToolResult({
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `${tool.name} produced an invalid image (${imageBytes.byteLength} bytes: ${validated.detail}).`,
                    },
                  ],
                });
              }
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: validated.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent: metadata,
                content: [
                  { type: "text", text: encodeJsonText(metadata) },
                  {
                    type: "image" as const,
                    data: imageBytes,
                    mimeType: validated.mimeType,
                  },
                ],
              });
            }),
          }),
        );
      }),
  });
});

const registerDeviceScreenshot = Effect.fn("McpHttpServer.registerDeviceScreenshot")(function* () {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(DeviceScreenshotToolkit);
  yield* registerImageTool(
    DeviceScreenshotTool,
    (payload) =>
      built
        .handle("device_screenshot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "screenshot",
    (error) => {
      if (!isDeviceToolError(error)) {
        return isOrchestratorMcpFailure(error)
          ? error.message
          : (parameterValidationMessage(error) ?? "Device screenshot failed.");
      }
      return error._tag === "DeviceOperationError" && error.reason === "hub_rejected"
        ? `${error.message} Call device_list to check the device state, and device_open if it needs to be reopened.`
        : error.message;
    },
  );
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDeviceToolError = Schema.is(DeviceToolError);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

const SCREENSHOT_TOOLS: ReadonlySet<string> = new Set([
  "preview_snapshot",
  "device_screenshot",
  "html_preview",
]);

/** A screenshot tool's images and details, in the shape an MCP result takes on a tool item. */
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

function screenshotToolOutput(result: unknown): Record<string, unknown> | undefined {
  if (!isCallToolResult(result) || result.isError === true) return undefined;
  const images = result.content.flatMap((block) => {
    if (block.type !== "image") return [];
    const data = Buffer.from(block.data).toString("base64");
    return data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? [{ type: "image", mimeType: block.mimeType, data }]
      : [];
  });
  const details = Predicate.isObject(result.structuredContent)
    ? (result.structuredContent as Record<string, unknown>)
    : undefined;
  if (images.length === 0) return details;
  return {
    content: images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    ...(details === undefined ? {} : { structuredContent: details }),
  };
}

/**
 * ACP runtimes and Code Mode wrappers can drop or replace structured MCP tool results on
 * completion. Recording each thread-scoped call's compact result before returning lets adapters
 * recover sent messages, IDs, counts, and error flags without depending on output passthrough.
 */
const withToolResultCapture = Effect.fn("McpHttpServer.withToolResultCapture")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(mcpSessions)) {
    return yield* registration;
  }
  const capturingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const toolName = options.tool.name;
      // html_render and run_code keep their own results (HtmlRender, recordRunCodeResult), and
      // adapters only take back the tools this resolves.
      const resolved = resolveOniMcpToolId(toolName);
      if (
        resolved === null ||
        resolved === HTML_RENDER_TOOL_NAME ||
        resolved === RUN_CODE_TOOL_NAME
      ) {
        return server.addTool(options);
      }
      return server.addTool({
        ...options,
        // Untraced: withToolSpans already opens a span per tool call.
        handle: Effect.fnUntraced(function* (payload) {
          const scopeOption = yield* Effect.serviceOption(
            McpInvocationContext.McpInvocationContext,
          );
          const thread = Option.getOrUndefined(scopeOption)?.thread;
          const epoch =
            thread === undefined
              ? undefined
              : yield* mcpSessions.value.toolResultEpoch(thread.threadId);
          if (thread === undefined || epoch === undefined) {
            return yield* options.handle(payload);
          }
          return yield* options.handle(payload).pipe(
            Effect.onExit(
              Effect.fnUntraced(function* (exit) {
                if (thread === undefined) return;
                if (exit._tag === "Success" && isInputRequired(exit.value)) {
                  return;
                }
                if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
                  return;
                }
                const screenshot =
                  exit._tag === "Success" &&
                  SCREENSHOT_TOOLS.has(resolved) &&
                  (yield* mcpSessions.value.areToolResultImagesRecovered(thread.providerInstanceId))
                    ? screenshotToolOutput(exit.value)
                    : undefined;
                const output =
                  exit._tag === "Success"
                    ? (screenshot ?? compactOniMcpToolOutput(toolName, exit.value))
                    : { isError: true };
                if (output === undefined) return;
                yield* mcpSessions.value.recordToolResult(
                  thread.threadId,
                  toolName,
                  payload,
                  output,
                  { providerSessionId: thread.providerSessionId, epoch },
                );
              }),
            ),
          );
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, capturingServer));
});

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const name = options.tool.name;
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            () => options.handle(payload),
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/**
 * A toolkit handler returns its tool's result type, so it cannot answer with a request for the
 * client's input. It leaves one in `McpClientInput` and ends, and that request is the answer.
 */
const withClientInput = Effect.fn("McpHttpServer.withClientInput")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const sessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const askingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      return server.addTool({
        ...options,
        handle: Effect.fnUntraced(function* (payload) {
          const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
          const exit = yield* options
            .handle(payload)
            .pipe(
              Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
              Effect.exit,
            );
          return (yield* Ref.get(request)) ?? (yield* exit);
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, askingServer));
});

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const tool = tools[options.tool.name];
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolResultCapture(
      withToolSpans(
        withClientInput(
          withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

/** A served tool without work-log copy in `ONICODE_MCP_TOOLS` fails to compile here. */
type RequirePresentation<Tools> = [Exclude<keyof Tools & string, OniMcpToolId>] extends [never]
  ? unknown
  : { readonly missingOniMcpToolPresentation: Exclude<keyof Tools & string, OniMcpToolId> };

/** Registers one of Onicode's own toolkits. */
const servedToolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) => toolkitRegistration(toolkit, handlers);

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) =>
  Layer.effectDiscard(withToolResultCapture(withToolSpans(register))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

export const layerHtmlToolkit = Layer.mergeAll(
  servedToolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = servedToolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

export const layerOrchestratorToolkit = servedToolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(ThreadMetadataMcpService.layer));

export const layerThreadToolkit = servedToolkitRegistration(ThreadToolkit, ThreadHandlers.layer);
const layerWorkflowToolkit = servedToolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer);

export const layerMessageToolkit = servedToolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerMemoryToolkit = servedToolkitRegistration(MemoryToolkit, MemoryHandlers.layer);

const layerWorktreeToolkitRegistration = servedToolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = servedToolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

export const layerEnvironmentToolkit = servedToolkitRegistration(
  EnvironmentToolkit,
  EnvironmentHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

const layerSkillsToolkit = servedToolkitRegistration(SkillsToolkit, SkillsHandlers.layer);

const layerSyncToolkit = servedToolkitRegistration(SyncToolkit, SyncHandlers.layer);

const layerThemeToolkit = servedToolkitRegistration(ThemeToolkit, ThemeHandlers.layer).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerProjectRegistration = servedToolkitRegistration(
  ProjectToolkit,
  ProjectHandlers.layer,
);

export const layerAttachmentToolkit = servedToolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
).pipe(Layer.provide(PendingUploadOwners.layer));

export const layerPullRequestsToolkit = servedToolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestWatchService.layer), Layer.provide(ForgeRetryKeys.layer));

const layerIssuesToolkit = servedToolkitRegistration(IssuesToolkit, IssuesHandlers.layer).pipe(
  Layer.provide(ForgeRetryKeys.layer),
);

const layerDeviceStandardToolkitRegistration = servedToolkitRegistration(
  DeviceStandardToolkit,
  DeviceHandlers.layerStandard,
);

const layerDeviceScreenshotRegistration = imageToolRegistration(
  registerDeviceScreenshot(),
  DeviceHandlers.layerScreenshot,
);

export const layerDeviceToolkit = Layer.mergeAll(
  layerDeviceStandardToolkitRegistration,
  layerDeviceScreenshotRegistration,
);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layerMcpTransport = <RA, RE, RR>(registrations: Layer.Layer<RA, RE, RR>) =>
  McpServer.layerHttp({
    name: "Onicode",
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations,
  }).pipe(Layer.provide(layerMcpAuthMiddleware));

/** Every tool the Onicode MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerWorkflowToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerEnvironmentToolkit,
  layerSkillsToolkit,
  layerSyncToolkit,
  layerThemeToolkit,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerDeviceToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
  layerMemoryToolkit,
);

const enabledWhenFallbackClient = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "onicode", version: packageJson.version },
} as const;

const isToolRegistrationEnabled = (
  annotations: Context.Context<never>,
  initializePayload?: (typeof McpSchema.Initialize.payloadSchema)["Type"],
): boolean => {
  const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  if (enabledWhen === undefined) return true;
  if (initializePayload !== undefined) return enabledWhen(initializePayload);
  const fiber = Fiber.getCurrent();
  const client = fiber
    ? Context.getOrUndefined(fiber.context, McpSchema.McpServerClient)
    : undefined;
  return enabledWhen(client?.initializePayload ?? enabledWhenFallbackClient);
};

/**
 * Registered with `addTool`, not as a toolkit: `registerToolkit` sets `structuredContent` on every
 * success and cannot mix text and image blocks, and code mode needs neither to change.
 */
const registerRunCode = Effect.fn("McpHttpServer.registerRunCode")(function* () {
  const server = yield* McpServer.McpServer;
  const codeMode = yield* CodeModeService.CodeModeService;
  const { index } = yield* CodeModeDocs.CodeModeDocs.use((docs) => docs.ensure());
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: RUN_CODE_TOOL_NAME,
      description: index,
      inputSchema: Tool.getJsonSchemaFromSchema(RunCodeInput),
      annotations: { readOnlyHint: false, openWorldHint: false },
      _meta: {
        "anthropic/alwaysLoad": true,
        "antigravity/alwaysLoad": true,
        "anthropic/maxResultSizeChars": 65_536,
      },
    }),
    annotations: Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutCodeMode),
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const scope = Context.getOrUndefined(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        if (scope?.thread === undefined) {
          return Effect.fail(
            new McpSchema.InvalidParams({ message: "run_code needs an Onicode thread session." }),
          );
        }
        const threadScope: McpInvocationContext.McpThreadInvocationScope = {
          ...scope,
          thread: scope.thread,
        };
        // A stateful session's request context holds the `initialize` _meta; the call's own is
        // on McpServerClient. A stateless request has no client, and its context holds the call's.
        const client = Context.getOrUndefined(fiber.context, McpSchema.McpServerClient);
        const metadata =
          client !== undefined
            ? client.requestMetadata
            : Context.getOrUndefined(fiber.context, McpSchema.McpRequestContext)?.requestMetadata;
        const toolUseId = (metadata as Readonly<Record<string, unknown>> | undefined)?.[
          "claudecode/toolUseId"
        ];
        return decodeRunCodeInput(payload).pipe(
          Effect.mapError(
            (error) => new McpSchema.InvalidParams({ message: `run_code: ${error.message}` }),
          ),
          Effect.flatMap((input) =>
            codeMode.run(input, threadScope, {
              toolUseId: typeof toolUseId === "string" ? toolUseId : undefined,
            }),
          ),
        );
      }),
  });
});

/** Beside `layerTools`: the code-mode services it needs are built only for the server. */
export const layerRunCode = Layer.effectDiscard(
  withToolResultCapture(withToolSpans(withClientInput(registerRunCode()))),
);

/**
 * A tool `isWithheld` from a session is not listed, except on a stable list, where `layerScopeGate`
 * refuses it at call.
 */
const layerWithheldListing = McpServer.visibility(
  Effect.succeed(
    // Untraced: it runs once per tool on every list request.
    Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (Option.isNone(scope)) return true;
      const withheld =
        scope.value.toolList === "stable"
          ? McpToolExposure.isWithheldForCodeMode
          : McpToolExposure.isWithheld;
      return !withheld(scope.value.capabilities, target);
    }),
  ),
  { global: true },
);

const notAvailableHere = (tool: string) =>
  new McpSchema.InvalidParams({ message: `${tool} is not available in this thread.` });

/**
 * Refuses a call the thread may not make, whatever it listed: a withheld tool can still be named,
 * and a stable list shows every thread the tools only some threads may call.
 */
const layerScopeGate = McpServer.middleware(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // Toolkits register after this layer is built, so the index follows the registered count.
    let annotationsByTool = new Map<string, Context.Context<never>>();
    let indexed = 0;
    const annotationsOf = (tool: string) => {
      if (indexed !== server.tools.length) {
        annotationsByTool = new Map(
          server.tools.map(({ tool: registered, annotations }) => [registered.name, annotations]),
        );
        indexed = server.tools.length;
      }
      return annotationsByTool.get(tool);
    };
    // Untraced: the tool call's own span covers it.
    return Effect.fnUntraced(function* (
      effect: Effect.Effect<McpServer.MiddlewareSuccess, McpSchema.McpErrorBase>,
      { method, target }: McpServer.MiddlewareOptions,
    ) {
      if (method !== "tools/call") return yield* effect;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      if (scope === undefined) return yield* effect;
      if (McpToolExposure.isWithheld(scope.capabilities, target)) {
        return yield* notAvailableHere(target);
      }
      const annotations = scope.toolList === "stable" ? annotationsOf(target) : undefined;
      if (annotations !== undefined) {
        const enabled = yield* Effect.sync(() => isToolRegistrationEnabled(annotations)).pipe(
          Effect.provideService(McpInvocationContext.ScopeGateStrict, true),
        );
        if (!enabled) return yield* notAvailableHere(target);
      }
      return yield* effect;
    });
  }),
  { global: true },
);

export const layerToolVisibility = Layer.mergeAll(layerWithheldListing, layerScopeGate);

/**
 * A webhook subscription belongs to the outside client's session. Its id is the same for the
 * session's whole life, and a client signs in again rather than refreshing a token, so a new
 * sign-in is a new principal whose subscriptions the old session's end does not touch.
 */
const webhookPrincipal = Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
  Effect.flatMap((scope) => {
    const client = Option.getOrUndefined(scope)?.client;
    return client === undefined
      ? Effect.fail(
          new McpSchema.Forbidden({
            message: "Webhook delivery needs an outside client's sign-in",
          }),
        )
      : Effect.succeed(client.sessionId);
  }),
);

/** Webhooks reach public https, private/LAN and Tailscale addresses through a DNS-checked client. */
const layerWebhookTransport = Layer.unwrap(
  Effect.gen(function* () {
    const transport = McpWebhookTransport.make(yield* McpWebhookTransport.allowedHosts);
    return Layer.merge(
      Layer.succeed(McpServer.CallbackGuard, {
        allowsPlaintext: transport.allowsPlaintext,
        check: Effect.fn("McpHttpServer.webhookCallbackCheck")(function* (url: URL) {
          return yield* transport
            .check(url)
            .pipe(Effect.mapError((error) => new McpServer.CallbackRejected(error)));
        }),
      }),
      transport.layerClient,
    );
  }).pipe(Effect.orDie),
);

/**
 * Milestones as MCP events (SEP-3415) for outside clients to poll, stream or receive by webhook.
 * Protocol-level, so no thread lists them.
 */
export const layerMilestoneEvents = Layer.effectDiscard(
  Effect.gen(function* () {
    const annotations = Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
    const events = yield* MilestoneEvents.make;
    for (const options of events.threads) {
      yield* McpServer.registerEvent({ ...options, annotations });
    }
    // Listed only while Labs → Workflows is on, since no run can reach them otherwise.
    const workflowAnnotations = Context.make(
      McpSchema.EnabledWhen,
      McpInvocationContext.hiddenUnlessWorkflowEvents,
    );
    for (const options of events.workflows) {
      yield* McpServer.registerEvent({ ...options, annotations: workflowAnnotations });
    }
  }),
).pipe(
  Layer.provide(McpServer.layerEventWebhooks({ principal: webhookPrincipal })),
  Layer.provide(layerWebhookTransport),
);

export const layer = layerMcpTransport(
  Layer.mergeAll(layerTools, layerToolVisibility, layerMilestoneEvents, layerRunCode),
);
