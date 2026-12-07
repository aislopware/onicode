import {
  type CodeModeCard,
  hubCardRequestId,
  CommandId,
  ExecId,
  type InstructionsProposalCard,
  type NodeId,
  oniError,
  type OniError,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderApprovalPushHooks,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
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
import { ScriptCallAbort } from "./CodeModeContext.ts";
import { HubExecControl } from "./HubExecControl.ts";

export interface HubInputAsk {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly server: string;
  readonly tool: string;
  readonly request: McpSchema.McpInputRequest;
}

/** A tier-2 script's card before it runs (`CodeModeBoundary.card`): Onicode decides, not the provider. */
export interface HubScriptAsk {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly card: {
    readonly prompt: string;
    readonly codeMode?: CodeModeCard | undefined;
    readonly pushHooksByCwd?: Readonly<Record<string, ProviderApprovalPushHooks>> | undefined;
    readonly extraOptions?: ReadonlyArray<ProviderApprovalOption> | undefined;
  };
  /** Unanswered by then, the card expires and the answer is `expired`. */
  readonly timeout: Duration.Input;
}

/** A script card's answer, or `expired` when nobody answered in time. */
export type ScriptCardAnswer = ProviderApprovalDecision | "expired";

/** No "Always allow": the card answers one request of one script. */
const OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

const decodeElicitationOption = Schema.decodeUnknownOption(McpSchema.ElicitRequestParams);

/** Onicode's own yes/no question to the user, answered on a card in the asking thread. */
export interface HubConfirmation {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /**
   * Unique per question; a retry with the same key while the card is open waits on that card. A
   * key never comes back once its card closed: the card would not show again.
   */
  readonly key: string;
  readonly appName: string;
  /** What old clients show: the question and its subject as plain text. */
  readonly prompt: string;
  readonly instructionsProposal?: InstructionsProposalCard;
  /** Unanswered by then, the card expires and the answer is `cancel`. */
  readonly timeout: Duration.Input;
}

const CONFIRM_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

// Not a script: the card borrows the exec route only for its `hub-exec:` answer path.
const CONFIRMATION_EXEC_PREFIX = "onicode-card:";

interface PendingCard {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly requestId: RuntimeRequestId;
  readonly nodeId: NodeId;
  readonly turnItemId: TurnItemId;
  readonly appName: string;
  readonly prompt: string;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
  readonly instructionsProposal?: InstructionsProposalCard;
  readonly script?: Pick<HubScriptAsk["card"], "codeMode" | "pushHooksByCwd"> | undefined;
  readonly answer: Deferred.Deferred<ProviderApprovalDecision>;
  /** Whether the card was recorded; its close waits for this so it never lands first. */
  readonly shown: Deferred.Deferred<boolean>;
}

type CardRecord = Omit<PendingCard, "answer" | "shown">;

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
    /** Shows a tier-2 script's card before it runs and waits for the person's decision. */
    readonly askScript: (input: HubScriptAsk) => Effect.Effect<ScriptCardAnswer, OniError>;
    /** False when no script waits on the request, as after a restart. */
    readonly respond: (input: {
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
    }) => Effect.Effect<boolean>;
    /** Closes the exec's open cards; its script is already ending. */
    readonly cancelExec: (execId: ExecId, status: "cancelled" | "expired") => Effect.Effect<void>;
    /**
     * Shows a Decline/Approve card and waits for it. Interrupting the wait closes the card as
     * cancelled; running out of `timeout` closes it as expired and answers `cancel`.
     */
    readonly confirm: (input: HubConfirmation) => Effect.Effect<ProviderApprovalDecision, OniError>;
    /** Closes an approved `confirm` card as expired: what it approved could not be applied. */
    readonly withdrawApproval: (input: Omit<HubConfirmation, "timeout">) => Effect.Effect<void>;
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

  const record = (
    card: CardRecord,
    status: "pending" | "expired" | "cancelled",
    withdrawsApproval?: true,
  ) =>
    threads.dispatch({
      type: "code_exec_request.record",
      commandId: CommandId.make(
        `hub-exec-request:${card.requestId}:${withdrawsApproval ? "withdrawn" : status}`,
      ),
      threadId: card.threadId,
      runId: card.runId,
      nodeId: card.nodeId,
      turnItemId: card.turnItemId,
      execId: card.execId,
      requestId: card.requestId,
      status,
      ...(withdrawsApproval ? { withdrawsApproval } : {}),
      appName: card.appName,
      prompt: card.prompt,
      options: card.options ?? OPTIONS,
      ...(card.instructionsProposal === undefined
        ? {}
        : { instructionsProposal: card.instructionsProposal }),
      ...(card.script?.codeMode === undefined ? {} : { codeMode: card.script.codeMode }),
      ...(card.script?.pushHooksByCwd === undefined
        ? {}
        : { pushHooksByCwd: card.script.pushHooksByCwd }),
    });

  const close = (card: PendingCard, status: "expired" | "cancelled") =>
    Deferred.await(card.shown).pipe(
      Effect.flatMap((shown) =>
        shown
          ? record(card, status).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Could not close a code-mode input card", {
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
    input: HubInputAsk,
    params: McpSchema.ElicitRequestParams,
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
      appName: input.server,
      prompt: promptOf(input, params),
      options: OPTIONS,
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
    const abort = yield* ScriptCallAbort;
    return yield* Deferred.await(card.answer).pipe(
      // The exec's end closes the card, as expired past its deadline; an abort of only this call
      // and a registry without the exec follower leave that to the card itself.
      Effect.onInterrupt(() =>
        (Option.isNone(hub) || abort?.aborted === true) && pending.delete(requestId)
          ? close(card, "cancelled")
          : Effect.void,
      ),
    );
  });

  const ask = Effect.fn("HubApprovalRegistry.ask")(function* (input: HubInputAsk) {
    const elicitation = elicitationOf(input);
    if (Result.isFailure(elicitation)) return yield* elicitation.failure;
    const params = elicitation.success;
    const lane = yield* laneOf(input.execId);
    const decision = yield* lane.withPermits(1)(awaitAnswer(input, params));
    return responseOf(decision, params);
  });

  const askScript = Effect.fn("HubApprovalRegistry.askScript")(function* (input: HubScriptAsk) {
    const requestId = RuntimeRequestId.make(`runtime-request:hub-exec:${input.execId}:script`);
    const card: PendingCard = {
      execId: input.execId,
      threadId: input.threadId,
      runId: input.runId,
      requestId,
      nodeId: ids.derive.approvalNode({ requestId }),
      turnItemId: ids.derive.approvalTurnItem({ requestId }),
      appName: "onicode",
      prompt: input.card.prompt,
      options: [...OPTIONS, ...(input.card.extraOptions ?? [])],
      script: { codeMode: input.card.codeMode, pushHooksByCwd: input.card.pushHooksByCwd },
      answer: yield* Deferred.make<ProviderApprovalDecision>(),
      shown: yield* Deferred.make<boolean>(),
    };
    pending.set(requestId, card);
    yield* record(card, "pending").pipe(
      Effect.onExit((exit) => Deferred.succeed(card.shown, Exit.isSuccess(exit))),
      Effect.tapCause(() => Effect.sync(() => pending.delete(requestId))),
      Effect.mapError(() =>
        oniError("internal", "Onicode could not ask for approval of the script.", {
          tool: "run_code",
        }),
      ),
      Effect.uninterruptible,
    );
    // The exec waiting on it closes it when interrupted, whether or not its end does too.
    const answer = yield* Deferred.await(card.answer).pipe(
      Effect.timeoutOption(input.timeout),
      Effect.onInterrupt(() =>
        pending.delete(requestId) ? close(card, "cancelled") : Effect.void,
      ),
    );
    if (Option.isSome(answer)) return answer.value;
    if (pending.delete(requestId)) {
      yield* close(card, "expired");
      return "expired" as const;
    }
    // Answered as the time ran out: the answer stands.
    return yield* Deferred.await(card.answer);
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

  const confirmationCard = (input: Omit<HubConfirmation, "timeout">): CardRecord => {
    const execId = ExecId.make(`${CONFIRMATION_EXEC_PREFIX}${input.key}`);
    const requestId = RuntimeRequestId.make(hubCardRequestId(input.key));
    return {
      execId,
      threadId: input.threadId,
      runId: input.runId,
      requestId,
      nodeId: ids.derive.approvalNode({ requestId }),
      turnItemId: ids.derive.approvalTurnItem({ requestId }),
      appName: input.appName,
      prompt: input.prompt,
      options: CONFIRM_OPTIONS,
      ...(input.instructionsProposal === undefined
        ? {}
        : { instructionsProposal: input.instructionsProposal }),
    };
  };

  const confirm = Effect.fn("HubApprovalRegistry.confirm")(function* (input: HubConfirmation) {
    const shape = confirmationCard(input);
    const { requestId } = shape;
    const open = pending.get(requestId);
    if (open !== undefined) {
      // A retry waits on the card already shown; its asker owns closing it.
      const exit = yield* Effect.exit(
        Deferred.await(open.answer).pipe(Effect.timeoutOption(input.timeout)),
      );
      return Exit.isSuccess(exit) && Option.isSome(exit.value) ? exit.value.value : "cancel";
    }
    const card: PendingCard = {
      ...shape,
      answer: yield* Deferred.make<ProviderApprovalDecision>(),
      shown: yield* Deferred.make<boolean>(),
    };
    pending.set(requestId, card);
    yield* record(card, "pending").pipe(
      Effect.onExit((exit) => Deferred.succeed(card.shown, Exit.isSuccess(exit))),
      Effect.tapCause(() => Effect.sync(() => pending.delete(requestId))),
      Effect.mapError(() => oniError("internal", "Onicode could not show the question.")),
      Effect.uninterruptible,
    );
    const answer = yield* Deferred.await(card.answer).pipe(
      Effect.timeoutOption(input.timeout),
      Effect.onInterrupt(() =>
        pending.delete(requestId) ? close(card, "cancelled") : Effect.void,
      ),
    );
    if (Option.isSome(answer)) return answer.value;
    if (pending.delete(requestId)) {
      yield* close(card, "expired");
      return "cancel" as const;
    }
    // Answered as the time ran out: the answer stands.
    return yield* Deferred.await(card.answer);
  });

  const withdrawApproval = Effect.fn("HubApprovalRegistry.withdrawApproval")(function* (
    input: Omit<HubConfirmation, "timeout">,
  ) {
    yield* record(confirmationCard(input), "expired", true).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not close an approved card as expired", { key: input.key, cause }),
      ),
    );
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

  return HubApprovalRegistry.of({
    ask,
    askScript,
    respond,
    cancelExec,
    confirm,
    withdrawApproval,
  });
});

export const layer = Layer.effect(HubApprovalRegistry, make).pipe(Layer.provide(IdAllocator.layer));
