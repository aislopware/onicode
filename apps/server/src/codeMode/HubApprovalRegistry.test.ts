import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ExecId,
  oniError,
  type OrchestrationV2ServerCommand,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { McpSchema } from "effect/ai";
import { TestClock } from "effect/testing";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeCells, ScriptCallAbort } from "./CodeModeContext.ts";
import * as HubApprovalRegistry from "./HubApprovalRegistry.ts";
import {
  HubExecControl,
  type HubExecEvent,
  layer as HubExecControlLayer,
} from "./HubExecControl.ts";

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
    endExec: (execId: ExecId) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, HubApprovalRegistry.HubApprovalRegistry>,
  options: {
    readonly hub?: boolean;
    /** Runs before a card's command reaches the queue. */
    readonly beforeRecord?: (command: CardCommand) => Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const cards = yield* Queue.unbounded<CardCommand>();
    const events = yield* PubSub.unbounded<HubExecEvent>();
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        (command.type === "code_exec_request.record"
          ? (options.beforeRecord?.(command) ?? Effect.void).pipe(
              Effect.andThen(Queue.offer(cards, command)),
            )
          : Effect.void
        ).pipe(Effect.as({} as Orchestrator.OrchestratorV2DispatchResult)),
    });
    const hub = Layer.mock(HubExecControl)({
      events: Stream.fromPubSub(events),
    });
    const endExec = (execId: ExecId) =>
      PubSub.publish(events, { _tag: "ExecEnded", threadId, execId, cause: "exec_stop" }).pipe(
        Effect.asVoid,
      );
    const layer = HubApprovalRegistry.layer.pipe(
      Layer.provide(options.hub === false ? threads : Layer.merge(threads, hub)),
      Layer.provide(NodeCrypto.layer),
    );
    return yield* body(cards, endExec).pipe(Effect.provide(layer));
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

  it.effect(
    "a tier-2 script card carries the script, answers once, closes on interrupt and expires",
    () =>
      withRegistry(
        (cards) =>
          Effect.gen(function* () {
            const execId = ExecId.make("exec:script");
            const card = {
              prompt: "Run a script that may call 1 Onicode tool:\n- oni.threads.send (write, ask)",
              codeMode: { script: "await oni.threads.send({})", manifest: [] },
              pushHooksByCwd: {
                "/repo": { branch: "main", files: [".husky/pre-push"], commands: [] },
              },
              extraOptions: [
                { decision: "acceptForSession" as const, label: "Allow linear in this thread" },
              ],
            };
            const askScript = HubApprovalRegistry.HubApprovalRegistry.use((registry) =>
              registry.askScript({ execId, threadId, runId, card, timeout: "60 minutes" }),
            );
            const answered = yield* askScript.pipe(Effect.forkChild);
            const shown = yield* Queue.take(cards);
            assert.strictEqual(shown.requestId, `runtime-request:hub-exec:${execId}:script`);
            assert.deepEqual(
              [shown.prompt, shown.codeMode, shown.pushHooksByCwd],
              [card.prompt, card.codeMode, card.pushHooksByCwd],
            );
            assert.deepEqual(
              shown.options.map((option) => option.decision),
              ["cancel", "decline", "accept", "acceptForSession"],
            );
            assert.isTrue(yield* respond(shown.requestId, "accept"));
            assert.strictEqual(yield* Fiber.join(answered), "accept");

            // No exec runs yet, so the call's own interruption closes its card.
            const abandoned = yield* askScript.pipe(Effect.forkChild);
            const open = yield* Queue.take(cards);
            yield* Fiber.interrupt(abandoned);
            const closed = yield* Queue.take(cards);
            assert.deepEqual([closed.requestId, closed.status], [open.requestId, "cancelled"]);
            assert.isFalse(yield* respond(open.requestId, "accept"));

            // Nobody answers: the card expires like Onicode's other cards, and nothing runs.
            const unanswered = yield* askScript.pipe(Effect.forkChild);
            const waiting = yield* Queue.take(cards);
            yield* TestClock.adjust("60 minutes");
            assert.strictEqual(yield* Fiber.join(unanswered), "expired");
            const expired = yield* Queue.take(cards);
            assert.deepEqual([expired.requestId, expired.status], [waiting.requestId, "expired"]);
            assert.isFalse(yield* respond(waiting.requestId, "accept"));
          }),
        { hub: true },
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
    { case: "its wall deadline", end: "deadline", status: "expired" },
    { case: "a stop", end: "exec_stop", status: "cancelled" },
  ] as const)("an exec that ends by $case closes its open card", (testCase) =>
    Effect.gen(function* () {
      const cards = yield* Queue.unbounded<CardCommand>();
      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          (command.type === "code_exec_request.record"
            ? Queue.offer(cards, command)
            : Effect.void
          ).pipe(Effect.as({} as Orchestrator.OrchestratorV2DispatchResult)),
      });
      const layer = HubApprovalRegistry.layer.pipe(
        Layer.provideMerge(Layer.merge(threads, HubExecControlLayer)),
        Layer.provide(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const registry = yield* HubApprovalRegistry.HubApprovalRegistry;
        const hub = yield* HubExecControl;
        const execId = ExecId.make(`exec:ended-${testCase.end}`);
        const asking = registry.ask({
          execId,
          threadId,
          runId,
          server: "linear",
          tool: "create_issue",
          request: urlRequest,
        });
        // The VM runner's own deadline: the exec fails, nothing stops it.
        const deadline = Effect.sleep("1 minute").pipe(
          Effect.andThen(
            Effect.fail(
              oniError("unavailable", "The script ran past its deadline.", {
                reason: "exec_deadline",
              }),
            ),
          ),
        );
        const join = yield* hub.launch(
          {
            execId,
            threadId,
            runId,
            cells: makeCells({ background: true, capabilities: new Set(["code-mode"]) }),
            threadClosed: Effect.undefined,
          },
          Effect.raceFirst(asking, deadline),
        );
        const card = yield* Queue.take(cards);
        if (testCase.end === "deadline") yield* TestClock.adjust("1 minute");
        else yield* hub.stop(execId, "exec_stop");
        const closed = yield* Queue.take(cards);
        assert.deepEqual([closed.requestId, closed.status], [card.requestId, testCase.status]);
        assert.isTrue(Exit.isFailure(yield* Effect.exit(join)));
        assert.isFalse(yield* respond(card.requestId, "accept"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a card closed while it is still being shown closes after it shows", () => {
    const showing = Deferred.makeUnsafe<void>();
    const shown = Deferred.makeUnsafe<void>();
    return withRegistry(
      (cards, endExec) =>
        Effect.gen(function* () {
          const execId = ExecId.make("exec:closed-while-shown");
          const asking = yield* ask(execId).pipe(Effect.forkChild);
          yield* Deferred.await(showing);
          yield* endExec(execId);
          yield* Deferred.succeed(shown, undefined);
          const first = yield* Queue.take(cards);
          const second = yield* Queue.take(cards);
          assert.deepEqual([first.status, second.status], ["pending", "cancelled"]);
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(asking)));
        }),
      {
        beforeRecord: (command) =>
          command.status === "pending"
            ? Deferred.succeed(showing, undefined).pipe(Effect.andThen(Deferred.await(shown)))
            : Effect.void,
      },
    );
  });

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

  it.effect("a call the script aborted closes its own card; the script runs on", () =>
    withRegistry((cards) =>
      Effect.gen(function* () {
        const abort = { aborted: false };
        const asking = yield* ask(ExecId.make("exec:aborted")).pipe(
          Effect.provideService(ScriptCallAbort, abort),
          Effect.forkChild,
        );
        const card = yield* Queue.take(cards);
        abort.aborted = true;
        yield* Fiber.interrupt(asking);
        const closed = yield* Queue.take(cards);
        assert.deepEqual([closed.requestId, closed.status], [card.requestId, "cancelled"]);
        assert.isFalse(yield* respond(card.requestId, "accept"));
      }),
    ),
  );

  it.effect.each([
    { case: "an approval", answer: "accept", expected: "accept", status: "pending" },
    { case: "a decline", answer: "decline", expected: "decline", status: "pending" },
    { case: "no answer in time", answer: undefined, expected: "cancel", status: "expired" },
  ] as const)("a confirmation card resolves on $case", (testCase) =>
    withRegistry(
      (cards) =>
        Effect.gen(function* () {
          const registry = yield* HubApprovalRegistry.HubApprovalRegistry;
          const question = {
            threadId,
            runId,
            key: "instructions:one",
            appName: "Onicode",
            prompt: "Change your instructions?",
            instructionsProposal: {
              scope: "environment",
              patch: "@@ -0,0 +1,1 @@\n+Use pnpm.",
              addedLines: 1,
              removedLines: 0,
            },
            timeout: "1 hour",
          } as const;
          const asking = yield* registry.confirm(question).pipe(Effect.forkChild);
          const card = yield* Queue.take(cards);
          // A retry of the same question waits on the open card instead of replacing it.
          const retry = yield* registry
            .confirm(question)
            .pipe(Effect.forkChild({ startImmediately: true }));
          assert.strictEqual(card.execId, "onicode-card:instructions:one");
          assert.strictEqual(card.instructionsProposal?.patch, "@@ -0,0 +1,1 @@\n+Use pnpm.");
          assert.deepEqual(
            card.options.map((option) => option.decision),
            ["decline", "accept"],
          );
          if (testCase.answer === undefined) yield* TestClock.adjust("1 hour");
          else assert.isTrue(yield* respond(card.requestId, testCase.answer));
          assert.strictEqual(yield* Fiber.join(asking), testCase.expected);
          assert.strictEqual(yield* Fiber.join(retry), testCase.expected);
          if (testCase.answer === undefined) {
            const closed = yield* Queue.take(cards);
            assert.deepEqual([closed.requestId, closed.status], [card.requestId, "expired"]);
          }
          assert.isFalse(yield* respond(card.requestId, "accept"));
          if (testCase.answer === "accept") {
            // An approval its asker could not apply closes the same card as expired.
            yield* registry.withdrawApproval(question);
            assert.deepInclude(yield* Queue.take(cards), {
              requestId: card.requestId,
              nodeId: card.nodeId,
              turnItemId: card.turnItemId,
              status: "expired",
              withdrawsApproval: true,
            });
          }
        }),
      { hub: false },
    ),
  );

  it.effect("an interrupted confirmation closes its card", () =>
    withRegistry(
      (cards) =>
        HubApprovalRegistry.HubApprovalRegistry.use((registry) =>
          Effect.gen(function* () {
            const asking = yield* registry
              .confirm({
                threadId,
                runId,
                key: "instructions:gone",
                appName: "Onicode",
                prompt: "Change your instructions?",
                timeout: "1 hour",
              })
              .pipe(Effect.forkChild);
            const card = yield* Queue.take(cards);
            yield* Fiber.interrupt(asking);
            const closed = yield* Queue.take(cards);
            assert.deepEqual([closed.requestId, closed.status], [card.requestId, "cancelled"]);
          }),
        ),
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
