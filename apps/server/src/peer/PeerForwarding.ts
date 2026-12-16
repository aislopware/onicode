import {
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type PeerLinkError,
  RuntimeMode,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs Onicode MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `oni_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `oni_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `oni_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
    /** Stored label for a linked environment here, so UI cards never trust a peer-reported name. */
    readonly linkLabel: (environmentId: EnvironmentId) => Effect.Effect<string | undefined>;
  }
>()("onicode/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject arguments newer than they are during parameter validation.
const refusesArgument = (toolName: string, argument: string) => {
  const refusal = new RegExp(
    `^Invalid parameters for tool '${toolName}': Unknown arguments? (?:"[^"]+", )*"${argument}"(?:, "[^"]+")*\\. Accepted arguments: `,
  );
  return (failure: { readonly code: string; readonly message: string }) =>
    failure.code === "invalid_request" && refusal.test(failure.message);
};
export const refusesBeforePosition = refusesArgument("oni_thread_read", "beforePosition");
const refusesGenerateTitle = refusesArgument("oni_thread_launch", "generateTitle");
const refusesCancelQueued = refusesArgument("oni_thread_interrupt", "cancelQueued");
const refusesAcknowledge = refusesArgument("oni_thread_read", "acknowledge");
const refusesToolOverrides = refusesArgument("oni_thread_import", "toolOverrides");

const peerTooOld = new OrchestratorMcpFailure({
  code: "peer_too_old",
  message:
    "The linked environment runs an older Onicode that marks a child's result delivered on every read. Update Onicode there to read it without acknowledging.",
});

const toolNotFound =
  (toolName: string) => (failure: { readonly code: string; readonly message: string }) =>
    failure.code === "invalid_request" && failure.message === `Tool '${toolName}' not found`;

const PEER_TOOL_CAPABILITY: Readonly<
  Record<string, { readonly key: keyof ExecutionEnvironmentCapabilities; readonly message: string }>
> = {
  oni_instructions_peer: {
    key: "linkInstructionsWrite",
    message:
      "The linked environment runs an older Onicode that cannot receive instruction proposals from another environment. Update Onicode there and try again.",
  },
  oni_plugin_peer: {
    key: "linkPluginManage",
    message:
      "The linked environment runs an older Onicode that cannot install, update, or uninstall plugins from another environment. Update Onicode there and try again.",
  },
};

const isDiscardStagingCleanup = (toolName: string, params: unknown) =>
  toolName === "oni_plugin_peer" &&
  typeof params === "object" &&
  params !== null &&
  "action" in params &&
  params.action === "discard_staging";

const mapMissingPeerTool = <A>(
  toolName: string,
  effect: Effect.Effect<A, OrchestratorMcpFailure>,
): Effect.Effect<A, OrchestratorMcpFailure> => {
  const required = PEER_TOOL_CAPABILITY[toolName];
  return required === undefined
    ? effect
    : effect.pipe(
        Effect.catchIf(toolNotFound(toolName), () =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "peer_too_old", message: required.message }),
          ),
        ),
      );
};

/**
 * A read's `acknowledge` on a peer without it: `true` is what that peer always does, so the read
 * goes without it; `false` fails, since dropping it would turn the read into an acknowledging write.
 */
export const readOrRetryWithoutAcknowledge = Effect.fn(
  "PeerForwarding.readOrRetryWithoutAcknowledge",
)(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  params: unknown,
) {
  if (typeof params !== "object" || params === null || !("acknowledge" in params)) {
    return yield* read(params);
  }
  const { acknowledge, ...acknowledging } = params;
  return yield* read(params).pipe(
    Effect.catchIf(refusesAcknowledge, () =>
      acknowledge === false ? Effect.fail(peerTooOld) : read(acknowledging),
    ),
  );
});

/**
 * A launch asking for a generated title, retried with its given title on a peer without the option.
 * Caller-local `notifyOnCompletion` is handled here after forwarding, never on the remote peer.
 */
export const launchOrRetryWithoutGeneratedTitle = Effect.fn(
  "PeerForwarding.launchOrRetryWithoutGeneratedTitle",
)(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  params: unknown,
) {
  if (typeof params !== "object" || params === null) {
    return yield* read(params);
  }
  const forwarded =
    "notifyOnCompletion" in params
      ? (({ notifyOnCompletion: _notifyOnCompletion, ...rest }) => rest)(params)
      : params;
  if (!("generateTitle" in forwarded)) {
    return yield* read(forwarded);
  }
  const { generateTitle: _generateTitle, ...withGivenTitle } = forwarded;
  return yield* read(forwarded).pipe(
    Effect.catchIf(refusesGenerateTitle, () => read(withGivenTitle)),
  );
});

/** A Stop that cancels the caller's queued messages, retried as a plain Stop on an older peer. */
export const interruptOrRetryWithoutCancelQueued = Effect.fn(
  "PeerForwarding.interruptOrRetryWithoutCancelQueued",
)(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  params: unknown,
) {
  if (typeof params !== "object" || params === null || !("cancelQueued" in params)) {
    return yield* read(params);
  }
  const { cancelQueued: _cancelQueued, ...holdingQueue } = params;
  return yield* read(params).pipe(Effect.catchIf(refusesCancelQueued, () => read(holdingQueue)));
});

/** A moved thread's tool switches, dropped on a peer that cannot take them, as it always did. */
export const importOrRetryWithoutToolOverrides = Effect.fn(
  "PeerForwarding.importOrRetryWithoutToolOverrides",
)(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  params: unknown,
) {
  if (typeof params !== "object" || params === null || !("toolOverrides" in params)) {
    return yield* read(params);
  }
  const { toolOverrides: _toolOverrides, ...withoutSwitches } = params;
  return yield* read(params).pipe(
    Effect.catchIf(refusesToolOverrides, () => read(withoutSwitches)),
  );
});

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

// Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
// An item's text read has no page, so it goes as it is.
export const newestPage = (toolName: string, params: unknown) => {
  if (toolName !== "oni_thread_read") return undefined;
  const input = params as OrchestratorMcpThreadReadInput;
  return input.afterPosition === undefined &&
    input.beforePosition === undefined &&
    input.itemId === undefined
    ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
    : undefined;
};

// Older peers accept only afterPosition >= 0, and read from the start without one.
const START_POSITION_REFUSAL =
  /^Invalid parameters for tool 'oni_thread_read': [\s\S]*\["afterPosition"\]/;
const refusesStartPosition = (failure: { readonly code: string; readonly message: string }) =>
  failure.code === "invalid_request" && START_POSITION_REFUSAL.test(failure.message);

/** A read from the start, retried as the peer always served it when the peer refuses -1. */
const readFromStartOrRetry = Effect.fn("PeerForwarding.readFromStartOrRetry")(function* <A>(
  read: (args: OrchestratorMcpThreadReadInput) => Effect.Effect<A, OrchestratorMcpFailure>,
  params: OrchestratorMcpThreadReadInput,
) {
  if (params.afterPosition !== -1) return yield* read(params);
  const { afterPosition: _fromStart, ...fromStart } = params;
  return yield* read(params).pipe(Effect.catchIf(refusesStartPosition, () => read(fromStart)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    const requiredCapability = PEER_TOOL_CAPABILITY[toolName];
    return yield* peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      ...(requiredCapability === undefined ? {} : { requiredCapability }),
      success: success as Schema.Decoder<A>,
    });
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    readOrRetryWithoutAcknowledge(
      (args) =>
        forward<OrchestratorMcpThreadReadResult>(
          scope,
          "oni_thread_read",
          OrchestratorMcpThreadReadInput,
          OrchestratorMcpThreadReadResult,
          environmentId,
          args,
        ),
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    interruptOrRetryWithoutCancelQueued(
      (args) =>
        forward<OrchestratorMcpThreadInterruptResult>(
          scope,
          "oni_thread_interrupt",
          OrchestratorMcpThreadInterruptInput,
          OrchestratorMcpThreadInterruptResult,
          environmentId,
          args,
        ),
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "oni_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Staging discard cleans up an in-flight review even if Linked environments was turned off.
  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardOnce = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const forwardTool =
      tool.name === "oni_thread_read"
        ? (args: unknown) => readOrRetryWithoutAcknowledge(forwardOnce, args)
        : forwardOnce;
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "oni_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap(({ timeoutMs, clamped }) =>
            waitForThread(scope, environmentId, {
              ...(params as OrchestratorMcpThreadWaitInput),
              timeoutMs,
            }).pipe(
              Effect.map((result) =>
                clamped && result.clampedTimeoutMs === undefined
                  ? { ...result, clampedTimeoutMs: timeoutMs }
                  : result,
              ),
            ),
          ),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest !== undefined
        ? readNewestOrRetry(forwardTool, newest, params)
        : tool.name === "oni_thread_read"
          ? readFromStartOrRetry(forwardTool, params as OrchestratorMcpThreadReadInput)
          : tool.name === "oni_thread_launch"
            ? launchOrRetryWithoutGeneratedTitle(forwardTool, params)
            : tool.name === "oni_thread_interrupt"
              ? interruptOrRetryWithoutCancelQueued(forwardTool, params)
              : tool.name === "oni_thread_import"
                ? importOrRetryWithoutToolOverrides(forwardTool, params)
                : forwardTool(params);
    return isDiscardStagingCleanup(tool.name, params)
      ? mapMissingPeerTool(tool.name, forwarded)
      : Effect.andThen(requireEnabled, mapMissingPeerTool(tool.name, forwarded));
  };

  /**
   * The next step for an agent whose machine is not linked: without it, an
   * empty list reads as a dead end and agents go looking elsewhere.
   */
  const NOT_LISTED =
    "Not listed: not linked yet. Call oni_environment_link with a hint from the user's words.";

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: NOT_LISTED,
      };
    },
  );

  const linkLabel: PeerForwarding["Service"]["linkLabel"] = (environmentId) =>
    links.get(environmentId).pipe(
      Effect.map(Option.map((link) => link.label)),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
    linkLabel,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
