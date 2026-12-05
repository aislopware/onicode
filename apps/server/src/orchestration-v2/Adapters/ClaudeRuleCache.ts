import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ClaudeRules } from "../../codeMode/directCallDisposition.ts";

export type ClaudeRuleCacheEntry = ClaudeRules | "unreadable";

/**
 * The permission rules each Claude thread's CLI reported last, written by the adapter at turn start
 * and on `ConfigChange`; read synchronously by the code-mode boundary and path checks.
 */
export class ClaudeRuleCache extends Context.Service<
  ClaudeRuleCache,
  {
    /** "unreadable" until the adapter has read the thread's rules once. */
    readonly get: (threadId: ThreadId) => ClaudeRuleCacheEntry;
    /** A failed read leaves the thread "unreadable". */
    readonly refresh: <E>(
      threadId: ThreadId,
      read: Effect.Effect<ClaudeRules, E>,
    ) => Effect.Effect<ClaudeRuleCacheEntry>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/orchestration-v2/Adapters/ClaudeRuleCache") {}

const make = Effect.sync(() => {
  const entries = new Map<ThreadId, ClaudeRuleCacheEntry>();
  return ClaudeRuleCache.of({
    get: (threadId) => entries.get(threadId) ?? "unreadable",
    refresh: Effect.fn("ClaudeRuleCache.refresh")(function* <E>(
      threadId: ThreadId,
      read: Effect.Effect<ClaudeRules, E>,
    ) {
      const entry: ClaudeRuleCacheEntry = yield* read.pipe(
        Effect.orElseSucceed((): ClaudeRuleCacheEntry => "unreadable"),
      );
      entries.set(threadId, entry);
      return entry;
    }),
    clear: Effect.fn("ClaudeRuleCache.clear")(function (threadId: ThreadId) {
      return Effect.sync(() => void entries.delete(threadId));
    }),
  });
});

export const layer = Layer.effect(ClaudeRuleCache, make);
