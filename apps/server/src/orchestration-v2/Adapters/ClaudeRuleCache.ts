import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ClaudeRules } from "../../codeMode/directCallDisposition.ts";

export type ClaudeRuleCacheEntry = ClaudeRules | "unreadable";

/** What `list_permission_rules` reports: the rules, and whether only managed settings apply. */
export interface ClaudeRulesState {
  readonly rules: ClaudeRules;
  readonly managedOnly?: boolean | undefined;
}

/**
 * The permission rules each Claude thread's CLI reported last, written by the adapter at turn start
 * and on `ConfigChange`; read synchronously by the code-mode boundary and path checks.
 */
export class ClaudeRuleCache extends Context.Service<
  ClaudeRuleCache,
  {
    /** "unreadable" until the adapter has read the thread's rules once. */
    readonly get: (threadId: ThreadId) => ClaudeRuleCacheEntry;
    /** Code mode adds no allow of its own to such a thread (canon 45). */
    readonly managedOnly: (threadId: ThreadId) => boolean;
    /** A failed read leaves the thread "unreadable". */
    readonly refresh: <E>(
      threadId: ThreadId,
      read: Effect.Effect<ClaudeRulesState, E>,
    ) => Effect.Effect<ClaudeRuleCacheEntry>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/orchestration-v2/Adapters/ClaudeRuleCache") {}

const make = Effect.sync(() => {
  const entries = new Map<ThreadId, ClaudeRuleCacheEntry>();
  const managed = new Set<ThreadId>();
  return ClaudeRuleCache.of({
    get: (threadId) => entries.get(threadId) ?? "unreadable",
    managedOnly: (threadId) => managed.has(threadId),
    refresh: Effect.fn("ClaudeRuleCache.refresh")(function* <E>(
      threadId: ThreadId,
      read: Effect.Effect<ClaudeRulesState, E>,
    ) {
      const state = yield* read.pipe(Effect.option);
      const entry: ClaudeRuleCacheEntry = state._tag === "Some" ? state.value.rules : "unreadable";
      entries.set(threadId, entry);
      if (state._tag === "Some" && state.value.managedOnly === true) managed.add(threadId);
      else managed.delete(threadId);
      return entry;
    }),
    clear: Effect.fn("ClaudeRuleCache.clear")(function (threadId: ThreadId) {
      return Effect.sync(() => {
        entries.delete(threadId);
        managed.delete(threadId);
      });
    }),
  });
});

export const layer = Layer.effect(ClaudeRuleCache, make);
