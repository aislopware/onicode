import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { randomUuidV4 } from "./randomUuid.ts";

/**
 * A person approved a push that runs these hooks, on Onicode's own card for a direct
 * `pull_request_create` (agy cancels every MCP elicitation). Keyed by the cwd that pushes.
 */
export interface PushHooksGrant {
  readonly kind: "push_hooks";
  readonly grantId: string;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly digest: string;
}

export type CodeModeGrant = PushHooksGrant;

/**
 * One-shot approvals a provider's own approval card gave, waiting for the call it approved. The
 * store is a multiset: two approved calls of the same push each take one grant.
 */
export class CodeModeGrants extends Context.Service<
  CodeModeGrants,
  {
    readonly putPushHooks: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly digest: string;
    }) => Effect.Effect<void>;
    /** True, and the grant is gone, when a person approved exactly these hooks for this cwd. */
    readonly consumePushHooks: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly digest: string;
    }) => Effect.Effect<boolean>;
    /** A grant the turn did not use is not carried into the next one. */
    readonly endTurn: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("@onicode/provider-core/server/CodeModeGrants") {}

const make = Effect.gen(function* () {
  const grants = yield* Ref.make<ReadonlyMap<ThreadId, ReadonlyArray<CodeModeGrant>>>(new Map());
  return CodeModeGrants.of({
    putPushHooks: Effect.fn("CodeModeGrants.putPushHooks")(function* (input) {
      const grantId = yield* randomUuidV4;
      const grant: PushHooksGrant = { kind: "push_hooks", grantId, ...input };
      yield* Ref.update(grants, (current) =>
        new Map(current).set(input.threadId, [...(current.get(input.threadId) ?? []), grant]),
      );
    }),
    consumePushHooks: Effect.fn("CodeModeGrants.consumePushHooks")(function (input) {
      return Ref.modify(grants, (current) => {
        const kept = current.get(input.threadId) ?? [];
        const index = kept.findIndex(
          (grant) =>
            grant.kind === "push_hooks" && grant.cwd === input.cwd && grant.digest === input.digest,
        );
        if (index === -1) return [false, current];
        const rest = kept.filter((_, at) => at !== index);
        const next = new Map(current);
        if (rest.length === 0) next.delete(input.threadId);
        else next.set(input.threadId, rest);
        return [true, next];
      });
    }),
    endTurn: Effect.fn("CodeModeGrants.endTurn")(function (threadId) {
      return Ref.update(grants, (current) => {
        if (!current.has(threadId)) return current;
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
    }),
  });
});

export const layer = Layer.effect(CodeModeGrants, make);
