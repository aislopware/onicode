import {
  ExecId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
} from "@onicode/contracts";
import { codeExecIdOfTurnItem } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as HubExecControl from "./HubExecControl.ts";
import * as UpstreamMcpPool from "./upstream/UpstreamMcpPool.ts";

/**
 * What one domain event stops. Archive and delete end every exec of the thread, close its
 * connections to the user's MCP servers and drop its Claude rules, which the next turn reads again;
 * a run interrupt ends only the foreground one (thread Stop reaches background execs through their
 * items); an `exec:` item that turns terminal is the one path from the item's Stop to its exec.
 */
const reactTo = (
  hub: HubExecControl.HubExecControl["Service"],
  pool: Option.Option<UpstreamMcpPool.UpstreamMcpPool["Service"]>,
  rules: Option.Option<ClaudeRuleCache.ClaudeRuleCache["Service"]>,
  event: OrchestrationV2DomainEvent,
): Effect.Effect<void> => {
  const forget = Effect.andThen(
    Option.isNone(pool) ? Effect.void : pool.value.forgetThread(event.threadId),
    Option.isNone(rules) ? Effect.void : rules.value.clear(event.threadId),
  );
  switch (event.type) {
    case "thread.archived":
      return hub.stopThread(event.threadId, "archive").pipe(Effect.andThen(forget));
    case "thread.deleted":
      return hub.stopThread(event.threadId, "delete").pipe(Effect.andThen(forget));
    case "run.updated":
      return event.payload.status === "interrupted"
        ? hub.stopForeground(event.threadId, "stop")
        : Effect.void;
    case "turn-item.updated": {
      const execId = codeExecIdOfTurnItem(event.payload);
      // An exec that already ended (its own end record) makes this a no-op.
      return execId === undefined || isOrchestrationV2WorkActive(event.payload.status)
        ? Effect.void
        : hub.stop(ExecId.make(execId), "stop");
    }
    default:
      return Effect.void;
  }
};

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hub = yield* HubExecControl.HubExecControl;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const pool = yield* Effect.serviceOption(UpstreamMcpPool.UpstreamMcpPool);
  const rules = yield* Effect.serviceOption(ClaudeRuleCache.ClaudeRuleCache);

  const start = Effect.fn("CodeModeThreadReactor.start")(function* () {
    // A stop waits for the exec to end; it must not hold back the event stream.
    const stopping = yield* FiberSet.make<void>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        reactTo(hub, pool, rules, event).pipe(FiberSet.run(stopping), Effect.asVoid),
      ),
    );
    yield* forkParked(
      Stream.runForEach(registry.issued, ({ threadId, capabilities }) =>
        hub.narrow(threadId, capabilities).pipe(FiberSet.run(stopping), Effect.asVoid),
      ),
    );
    // A thread whose session ended keeps its MCP connections only while its execs run.
    if (Option.isSome(pool)) {
      const upstream = pool.value;
      yield* forkParked(
        Stream.runForEach(hub.events, (event) =>
          event._tag === "ExecEnded" ? upstream.execEnded(event.threadId) : Effect.void,
        ),
      );
    }
  });
  return { start };
});
