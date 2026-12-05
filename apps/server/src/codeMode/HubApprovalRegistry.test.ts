import { assert, describe, it } from "@effect/vitest";
import {
  ExecId,
  type OrchestrationV2ServerCommand,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { McpSchema } from "effect/ai";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HubApprovalRegistry from "./HubApprovalRegistry.ts";
import { HubExecControl, type HubExecEvent } from "./HubExecControl.ts";

type CardCommand = Extract<OrchestrationV2ServerCommand, { type: "code_exec_request.record" }>;

const threadId = ThreadId.make("thread:hub-cards");
const runId = RunId.make("run:hub-cards");

const urlRequest: McpSchema.McpInputRequest = {
  method: "elicitation/create",
  params: { mode: "url", message: "Open the link", elicitationId: "e-1", url: "https://x.test" },
};

const formRequest: McpSchema.McpInputRequest = {
  method: "elicitation/create",
  params: {
    message: "Confirm the issue",
    requestedSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", title: "Create it" }, note: { type: "boolean" } },
    },
  },
};

const ask = (execId: ExecId, request: McpSchema.McpInputRequest = urlRequest) =>
  HubApprovalRegistry.HubApprovalRegistry.use((registry) =>
    registry.ask({ execId, threadId, runId, server: "linear", tool: "create_issue", request }),
  );

const respond = (requestId: RuntimeRequestId, decision: "accept" | "decline" | "cancel") =>
  HubApprovalRegistry.HubApprovalRegistry.use((registry) =>
    registry.respond({ requestId, decision }),
  );

const withRegistry = <A, E>(
  body: (
    cards: Queue.Queue<CardCommand>,
    events: PubSub.PubSub<HubExecEvent>,
  ) => Effect.Effect<A, E, HubApprovalRegistry.HubApprovalRegistry>,
  options: { readonly hub?: boolean } = {},
) =>
  Effect.gen(function* () {
    const cards = yield* Queue.unbounded<CardCommand>();
    const events = yield* PubSub.unbounded<HubExecEvent>();
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        (command.type === "code_exec_request.record"
          ? Queue.offer(cards, command)
          : Effect.void
        ).pipe(Effect.as({} as Orchestrator.OrchestratorV2DispatchResult)),
    });
    const hub = Layer.mock(HubExecControl)({ events: Stream.fromPubSub(events) });
    const layer = HubApprovalRegistry.layer.pipe(
      Layer.provide(options.hub === false ? threads : Layer.merge(threads, hub)),
    );
    return yield* body(cards, events).pipe(Effect.provide(layer));
  });

describe("HubApprovalRegistry", () => {
  it.effect("one card at a time per exec; each answers its own request", () =>
    withRegistry((cards) =>
      Effect.gen(function* () {
        const execId = ExecId.make("exec:serial");
        const first = yield* ask(execId).pipe(Effect.forkChild);
        const second = yield* ask(execId, formRequest).pipe(Effect.forkChild);
        const firstCard = yield* Queue.take(cards);
        assert.strictEqual(firstCard.status, "pending");
        assert.strictEqual(firstCard.requestId, `runtime-request:hub-exec:${execId}:1`);
        assert.strictEqual(
          firstCard.prompt,
          "linear/create_issue asks: Open the link\n\nhttps://x.test",
        );
        assert.deepEqual(
          firstCard.options.map((option) => option.decision),
          ["cancel", "decline", "accept"],
        );
        // The second waits behind the first.
        assert.strictEqual(yield* Queue.size(cards), 0);
        assert.isTrue(yield* respond(firstCard.requestId, "accept"));
        assert.deepEqual(yield* Fiber.join(first), { action: "accept" });

        const secondCard = yield* Queue.take(cards);
        assert.strictEqual(secondCard.requestId, `runtime-request:hub-exec:${execId}:2`);
        assert.strictEqual(
          secondCard.prompt,
          "linear/create_issue asks: Confirm the issue\n\nIt asks for:\n- Create it\n- note",
        );
        assert.isTrue(yield* respond(secondCard.requestId, "decline"));
        assert.deepEqual(yield* Fiber.join(second), { action: "decline" });
        // Answered once: a stale or repeated answer reaches no one.
        assert.isFalse(yield* respond(secondCard.requestId, "accept"));
        assert.isFalse(
          yield* respond(RuntimeRequestId.make("runtime-request:hub-exec:exec:gone:1"), "accept"),
        );
      }),
    ),
  );

  it.effect("approving a form answers the consent it can fill; cancel cancels", () =>
    withRegistry((cards) =>
      Effect.gen(function* () {
        const execId = ExecId.make("exec:form");
        const approved = yield* ask(execId, formRequest).pipe(Effect.forkChild);
        yield* respond((yield* Queue.take(cards)).requestId, "accept");
        assert.strictEqual((yield* Fiber.join(approved)).action, "accept");
        const cancelled = yield* ask(execId).pipe(Effect.forkChild);
        yield* respond((yield* Queue.take(cards)).requestId, "cancel");
        assert.deepEqual(yield* Fiber.join(cancelled), { action: "cancel" });
      }),
    ),
  );

  it.effect.each([
    { case: "a deadline", cause: "deadline", status: "expired" },
    { case: "a stop", cause: "exec_stop", status: "cancelled" },
  ] as const)("an exec that ends by $case closes its open card", (testCase) =>
    withRegistry((cards, events) =>
      Effect.gen(function* () {
        const execId = ExecId.make(`exec:ended-${testCase.cause}`);
        const asking = yield* ask(execId).pipe(Effect.forkChild);
        const card = yield* Queue.take(cards);
        yield* PubSub.publish(events, {
          _tag: "ExecEnded",
          threadId,
          execId,
          cause: testCase.cause,
        });
        const closed = yield* Queue.take(cards);
        assert.deepEqual([closed.requestId, closed.status], [card.requestId, testCase.status]);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(asking)));
        assert.isFalse(yield* respond(card.requestId, "accept"));
      }),
    ),
  );

  it.effect("without the exec follower, an interrupted ask closes its own card", () =>
    withRegistry(
      (cards) =>
        Effect.gen(function* () {
          const asking = yield* ask(ExecId.make("exec:interrupted")).pipe(Effect.forkChild);
          const card = yield* Queue.take(cards);
          yield* Fiber.interrupt(asking);
          const closed = yield* Queue.take(cards);
          assert.deepEqual([closed.requestId, closed.status], [card.requestId, "cancelled"]);
        }),
      { hub: false },
    ),
  );

  it.effect.each([
    { case: "a model completion", request: { method: "sampling/createMessage", params: {} } },
    { case: "the client's roots", request: { method: "roots/list" } },
    {
      case: "an unreadable elicitation",
      request: { method: "elicitation/create", params: { mode: "telepathy" } },
    },
  ] as const)("refuses $case without showing a card", (testCase) =>
    withRegistry((cards) =>
      Effect.gen(function* () {
        const exit = yield* ask(ExecId.make("exec:unsupported"), testCase.request).pipe(
          Effect.exit,
        );
        const error = Exit.isFailure(exit)
          ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
          : undefined;
        assert.strictEqual(
          error?._tag === "Fail" ? error.error.reason : undefined,
          "unsupported_input_request",
        );
        assert.strictEqual(yield* Queue.size(cards), 0);
      }),
    ),
  );
});
