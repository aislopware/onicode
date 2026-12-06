import {
  CommandId,
  ExecId,
  type NodeId,
  oniError,
  type OniError,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { mcpElicitationConsent } from "../provider/CodexMcpElicitation.ts";
import { HubExecControl } from "./HubExecControl.ts";

export interface HubInputAsk {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly server: string;
  readonly tool: string;
  readonly request: McpSchema.McpInputRequest;
}

/** No "Always allow": the card answers one request of one script. */
const OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

/** Cards show the prompt whole; a longer one is cut. */
const CONSENT_PROMPT_LIMIT = 4_000;

const decodeElicitationOption = Schema.decodeUnknownOption(McpSchema.ElicitRequestParams);

interface PendingCard {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly requestId: RuntimeRequestId;
  readonly nodeId: NodeId;
  readonly turnItemId: TurnItemId;
  readonly appName: string;
  readonly prompt: string;
  readonly answer: Deferred.Deferred<ProviderApprovalDecision>;
  /** Whether the card was recorded; its close waits for this so it never lands first. */
  readonly shown: Deferred.Deferred<boolean>;
}

const unsupported = (input: Pick<HubInputAsk, "server" | "tool">, what: string) =>
  oniError(
    "upstream_error",
    `${input.server}/${input.tool} asked for ${what}, which Onicode does not support.`,
    {
      reason: "unsupported_input_request",
      tool: `mcp.${input.server}.${input.tool}`,
      data: { server: input.server, tool: input.tool },
    },
  );

/** What a card asks for the request, or why no card can answer it. */
const elicitationOf = (
  input: Pick<HubInputAsk, "server" | "tool" | "request">,
): Result.Result<McpSchema.ElicitRequestParams, OniError> => {
  if (input.request.method === "sampling/createMessage") {
    return Result.fail(unsupported(input, "a model completion"));
  }
  if (input.request.method === "roots/list") return Result.fail(unsupported(input, "its roots"));
  const params = decodeElicitationOption(input.request.params);
  return Option.isSome(params)
    ? Result.succeed(params.value)
    : Result.fail(unsupported(input, "input in a form Onicode cannot read"));
};

/** The refusal for a request no card can answer; undefined for one a card can. */
export const unsupportedInputRequest = (
  input: Pick<HubInputAsk, "server" | "tool" | "request">,
): OniError | undefined => {
  const elicitation = elicitationOf(input);
  return Result.isFailure(elicitation) ? elicitation.failure : undefined;
};

const fieldTitles = (schema: Readonly<Record<string, unknown>>) => {
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null) return [];
  return Object.entries(properties as Record<string, unknown>).map(([key, field]) => {
    const title =
      typeof field === "object" && field !== null
        ? (field as { title?: unknown }).title
        : undefined;
    return `- ${typeof title === "string" && title.trim() !== "" ? title : key}`;
  });
};

const promptOf = (input: HubInputAsk, params: McpSchema.ElicitRequestParams) => {
  const head = `${input.server}/${input.tool} asks: ${params.message}`;
  if (params.mode === "url") return `${head}\n\n${params.url}`;
  const fields = fieldTitles(params.requestedSchema as Readonly<Record<string, unknown>>);
  return fields.length === 0 ? head : `${head}\n\nIt asks for:\n${fields.join("\n")}`;
};

/** §3.6 step 7: the card collects consent only; a form it cannot fill is declined. */
const responseOf = (
  decision: ProviderApprovalDecision,
  params: McpSchema.ElicitRequestParams,
): McpSchema.McpInputResponse => {
  if (decision === "cancel") return { action: "cancel" };
  if (decision !== "accept") return { action: "decline" };
  if (params.mode === "url") return { action: "accept" };
  return (
    mcpElicitationConsent({
      mode: params.mode,
      requestedSchema: params.requestedSchema as Record<string, unknown>,
    }) ?? { action: "decline" }
  );
};

/**
 * Onicode's own cards for input requests an upstream MCP server sends a running script (canon 46,
 * 49). They answer through `hub-exec:<execId>`, so a script outliving its turn still gets its answer.
 */
export class HubApprovalRegistry extends Context.Service<
  HubApprovalRegistry,
  {
    /** One card at a time per exec; resolves to what the upstream gets back. */
    readonly ask: (input: HubInputAsk) => Effect.Effect<McpSchema.McpInputResponse, OniError>;
    /** False when no script waits on the request, as after a restart. */
    readonly respond: (input: {
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
    }) => Effect.Effect<boolean>;
    /** Closes the exec's open cards; its script is already ending. */
    readonly cancelExec: (execId: ExecId, status: "cancelled" | "expired") => Effect.Effect<void>;
    /**
     * Asks the person in the caller's thread to approve one change an agent asked for, such as
     * installing a plugin. Waits for the answer; interrupting the wait closes the card.
     */
    readonly askConsent: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      /** Unique per change, so a retried call finds its own card. */
      readonly key: string;
      readonly appName: string;
      readonly prompt: string;
    }) => Effect.Effect<ProviderApprovalDecision, OniError>;
  }
>()("onicode/codeMode/HubApprovalRegistry") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const hub = yield* Effect.serviceOption(HubExecControl);

  const pending = new Map<RuntimeRequestId, PendingCard>();
  const lanes = new Map<ExecId, Semaphore.Semaphore>();
  const asked = new Map<ExecId, number>();

  const laneOf = (execId: ExecId) =>
    Effect.sync(() => {
      let lane = lanes.get(execId);
      if (lane === undefined) {
        lane = Semaphore.makeUnsafe(1);
        lanes.set(execId, lane);
      }
      return lane;
    });

  const record = (card: PendingCard, status: "pending" | "expired" | "cancelled") =>
    threads.dispatch({
      type: "code_exec_request.record",
      commandId: CommandId.make(`hub-exec-request:${card.requestId}:${status}`),
      threadId: card.threadId,
      runId: card.runId,
      nodeId: card.nodeId,
      turnItemId: card.turnItemId,
      execId: card.execId,
      requestId: card.requestId,
      status,
      appName: card.appName,
      prompt: card.prompt,
      options: OPTIONS,
    });

  const close = (card: PendingCard, status: "expired" | "cancelled") =>
    Deferred.await(card.shown).pipe(
      Effect.flatMap((shown) =>
        shown
          ? record(card, status).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not close a code-mode input card", {
                  requestId: card.requestId,
                  cause,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.andThen(Deferred.interrupt(card.answer)),
    );

  const cancelExec = Effect.fn("HubApprovalRegistry.cancelExec")(function* (
    execId: ExecId,
    status: "cancelled" | "expired",
  ) {
    const cards = [...pending.values()].filter((card) => card.execId === execId);
    for (const card of cards) pending.delete(card.requestId);
    lanes.delete(execId);
    asked.delete(execId);
    yield* Effect.forEach(cards, (card) => close(card, status), { discard: true });
  });

  const awaitAnswer = Effect.fnUntraced(function* (
    input: Pick<HubInputAsk, "execId" | "threadId" | "runId" | "server" | "tool">,
    appName: string,
    prompt: string,
    // Without the exec follower nothing else closes the card of an interrupted wait.
    closeOnInterrupt: boolean = Option.isNone(hub),
  ) {
    const seq = (asked.get(input.execId) ?? 0) + 1;
    asked.set(input.execId, seq);
    const requestId = RuntimeRequestId.make(`runtime-request:hub-exec:${input.execId}:${seq}`);
    const card: PendingCard = {
      execId: input.execId,
      threadId: input.threadId,
      runId: input.runId,
      requestId,
      nodeId: ids.derive.approvalNode({ requestId }),
      turnItemId: ids.derive.approvalTurnItem({ requestId }),
      appName,
      prompt,
      answer: yield* Deferred.make<ProviderApprovalDecision>(),
      shown: yield* Deferred.make<boolean>(),
    };
    pending.set(requestId, card);
    yield* record(card, "pending").pipe(
      Effect.onExit((exit) => Deferred.succeed(card.shown, Exit.isSuccess(exit))),
      Effect.tapCause(() => Effect.sync(() => pending.delete(requestId))),
      Effect.mapError(() =>
        oniError("internal", `Onicode could not show ${input.server}'s question.`, {
          tool: `mcp.${input.server}.${input.tool}`,
        }),
      ),
      Effect.uninterruptible,
    );
    return yield* Deferred.await(card.answer).pipe(
      Effect.onInterrupt(() =>
        closeOnInterrupt && pending.delete(requestId) ? close(card, "cancelled") : Effect.void,
      ),
    );
  });

  const ask = Effect.fn("HubApprovalRegistry.ask")(function* (input: HubInputAsk) {
    const elicitation = elicitationOf(input);
    if (Result.isFailure(elicitation)) return yield* elicitation.failure;
    const params = elicitation.success;
    const lane = yield* laneOf(input.execId);
    const decision = yield* lane.withPermits(1)(
      awaitAnswer(input, input.server, promptOf(input, params)),
    );
    return responseOf(decision, params);
  });

  const askConsent = Effect.fn("HubApprovalRegistry.askConsent")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly key: string;
    readonly appName: string;
    readonly prompt: string;
  }) {
    const execId = ExecId.make(`consent:${input.key}`);
    const lane = yield* laneOf(execId);
    return yield* lane
      .withPermits(1)(
        awaitAnswer(
          {
            execId,
            threadId: input.threadId,
            runId: input.runId,
            server: "onicode",
            tool: "consent",
          },
          input.appName,
          input.prompt.length > CONSENT_PROMPT_LIMIT
            ? `${input.prompt.slice(0, CONSENT_PROMPT_LIMIT - 1)}…`
            : input.prompt,
          true,
        ),
      )
      .pipe(
        // Nothing else ends a consent card: its exec is not a script.
        Effect.ensuring(
          Effect.sync(() => {
            lanes.delete(execId);
            asked.delete(execId);
          }),
        ),
      );
  });

  const respond = Effect.fn("HubApprovalRegistry.respond")(function* (input: {
    readonly requestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
  }) {
    const card = pending.get(input.requestId);
    if (card === undefined) return false;
    pending.delete(input.requestId);
    return yield* Deferred.succeed(card.answer, input.decision);
  });

  if (Option.isSome(hub)) {
    // Subscribed before the layer is built, so an exec that ends at once still closes its cards.
    yield* hub.value.events.pipe(
      Stream.runForEach((event) =>
        event._tag === "ExecEnded"
          ? cancelExec(event.execId, event.cause === "deadline" ? "expired" : "cancelled")
          : Effect.void,
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  return HubApprovalRegistry.of({ ask, respond, cancelExec, askConsent });
});

export const layer = Layer.effect(HubApprovalRegistry, make).pipe(Layer.provide(IdAllocator.layer));
