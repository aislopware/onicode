import { ExecId, ThreadId, type OrchestrationV2DomainEvent } from "@onicode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpSessionRegistryTest from "../mcp/McpSessionRegistry.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as CodeModeThreadReactor from "./CodeModeThreadReactor.ts";
import * as HubExecControl from "./HubExecControl.ts";
import * as UpstreamMcpPool from "./upstream/UpstreamMcpPool.ts";

const event = (fields: object) => fields as unknown as OrchestrationV2DomainEvent;

it.effect(
  "archive and delete stop the thread's execs; an interrupted run stops its foreground one; an ended exec reaches the pool",
  () =>
    Effect.gen(function* () {
      const stops = yield* Queue.unbounded<readonly [ThreadId, HubExecControl.ExecStopCause]>();
      const forgotten = yield* Queue.unbounded<ThreadId>();
      const execsEnded = yield* Queue.unbounded<ThreadId>();
      const thread = (name: string) => ThreadId.make(`thread:reactor-${name}`);
      // The events it ignores come first, so a wrong stop would be among the first taken.
      const events = [
        event({ type: "run.updated", threadId: thread("done"), payload: { status: "completed" } }),
        event({ type: "thread.created", threadId: thread("new") }),
        event({
          type: "run.updated",
          threadId: thread("stop"),
          payload: { id: "run:reactor-stopped", status: "interrupted" },
        }),
        event({ type: "thread.archived", threadId: thread("archive") }),
        event({ type: "thread.deleted", threadId: thread("delete") }),
      ];
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable(events),
        }),
        Layer.mock(HubExecControl.HubExecControl)({
          events: Stream.fromIterable<HubExecControl.HubExecEvent>([
            { _tag: "ThreadEnded", threadId: thread("archive"), cause: "archive" },
            {
              _tag: "ExecEnded",
              threadId: thread("background"),
              execId: ExecId.make("exec:reactor-background"),
              cause: "completed",
            },
          ]),
          stopThread: (threadId, cause) =>
            Queue.offer(stops, [threadId, cause]).pipe(Effect.asVoid),
          stopForeground: (threadId, cause, runId) =>
            Queue.offer(stops, [
              threadId,
              `foreground:${cause}:${runId}` as HubExecControl.ExecStopCause,
            ]).pipe(Effect.asVoid),
        }),
        Layer.mock(UpstreamMcpPool.UpstreamMcpPool)({
          forgetThread: (threadId) => Queue.offer(forgotten, threadId).pipe(Effect.asVoid),
          execEnded: (threadId) => Queue.offer(execsEnded, threadId).pipe(Effect.asVoid),
          listed: () => new Map(),
        }),
        McpSessionRegistryTest.layer,
      );

      yield* Effect.gen(function* () {
        const reactor = yield* CodeModeThreadReactor.make;
        yield* reactor.start();
        const taken = yield* Effect.forEach([1, 2, 3], () => Queue.take(stops));
        assert.sameDeepMembers(
          taken.map(([threadId, cause]) => [threadId, cause]),
          [
            // Only the interrupted run's own: a later snapshot of an old run spares the current one.
            [thread("stop"), "foreground:stop:run:reactor-stopped"],
            [thread("archive"), "archive"],
            [thread("delete"), "delete"],
          ],
        );
        // A stopped run keeps the thread's MCP connections; archive and delete let them go.
        const forgot = yield* Effect.forEach([1, 2], () => Queue.take(forgotten));
        assert.sameMembers(forgot, [thread("archive"), thread("delete")]);
        assert.strictEqual(yield* Queue.size(forgotten), 0);
        // The pool decides whether the thread still has a session to keep its connections for.
        assert.strictEqual(yield* Queue.take(execsEnded), thread("background"));
        assert.strictEqual(yield* Queue.size(execsEnded), 0);
      }).pipe(Effect.scoped, Effect.provide(dependencies));
    }),
);
