import type { ThreadId } from "@onicode/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

/** Onicode pushes through its own gateway (`push/PushNotifications.ts`), so nothing publishes here. */
export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    /** Call once the link's credential is gone, before another link is stored. */
    readonly forgetLink: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("onicode/relay/AgentAwarenessRelay") {}

const constVoidEffect = Function.constant(Effect.void);

export const layer = Layer.succeed(
  AgentAwarenessRelay,
  AgentAwarenessRelay.of({
    publishThread: constVoidEffect,
    drain: Effect.void,
    requestCatchUp: constVoidEffect,
    forgetLink: Effect.void,
    start: constVoidEffect,
  }),
);
