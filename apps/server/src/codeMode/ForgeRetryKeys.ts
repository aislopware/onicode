import type { ThreadId } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

/** Retries come from the same exec or the next turn; a restart ends every exec. */
export const FORGE_RETRY_KEY_TTL_MS = 2 * 60 * 60 * 1000;

/** The first call with this `clientRequestId` still runs: retrying now could create twice. */
export class ForgeRetryInFlightError extends Schema.TaggedError<ForgeRetryInFlightError>()(
  "ForgeRetryInFlightError",
  { op: Schema.String },
) {
  override get message(): string {
    return `A ${this.op} call with this clientRequestId is still running. Read its result before you retry.`;
  }
}

type Entry =
  | { readonly state: "running" }
  | { readonly state: "done"; readonly value: unknown; readonly expiresAt: number };

/** `run`: this call runs, and must `complete` with its success or `release` the key. */
export type ForgeRetryClaim =
  | { readonly _tag: "cached"; readonly value: unknown }
  | {
      readonly _tag: "run";
      readonly complete: (value: unknown) => Effect.Effect<void>;
      readonly release: Effect.Effect<void>;
    };

/**
 * Dedup for the forge creates (`pull_request_create`, `pull_request_respond`,
 * `pull_request_review`, `create_issue`, `comment_on_issue`): a retry with the same
 * `clientRequestId` gets the first call's result instead of a second PR, review or comment.
 */
export class ForgeRetryKeys extends Context.Service<
  ForgeRetryKeys,
  {
    readonly claim: (
      threadId: ThreadId,
      op: string,
      clientRequestId: string,
    ) => Effect.Effect<ForgeRetryClaim, ForgeRetryInFlightError>;
  }
>()("onicode/codeMode/ForgeRetryKeys") {}

const make = Effect.sync(() => {
  const entries = new Map<string, Entry>();
  const prune = (now: number) => {
    for (const [key, entry] of entries) {
      if (entry.state === "done" && entry.expiresAt <= now) entries.delete(key);
    }
  };
  return ForgeRetryKeys.of({
    claim: Effect.fn("ForgeRetryKeys.claim")(function* (
      threadId: ThreadId,
      op: string,
      clientRequestId: string,
    ) {
      prune(yield* Clock.currentTimeMillis);
      const key = `${threadId}\u0000${op}\u0000${clientRequestId}`;
      const entry = entries.get(key);
      if (entry?.state === "running") return yield* new ForgeRetryInFlightError({ op });
      if (entry?.state === "done") return { _tag: "cached", value: entry.value } as const;
      entries.set(key, { state: "running" });
      return {
        _tag: "run",
        complete: Effect.fn("ForgeRetryKeys.complete")(function* (value: unknown) {
          const expiresAt = (yield* Clock.currentTimeMillis) + FORGE_RETRY_KEY_TTL_MS;
          entries.set(key, { state: "done", value, expiresAt });
        }),
        release: Effect.sync(() => {
          if (entries.get(key)?.state === "running") entries.delete(key);
        }),
      } as const;
    }),
  });
});

export const layer = Layer.effect(ForgeRetryKeys, make);

/**
 * Runs `effect` once per `clientRequestId` of the calling thread: a retry replays its success,
 * and a failed or interrupted call lets the next try run. Without a key, or a calling thread to
 * key it by, every call runs.
 */
export const withCallerForgeRetryKey = <A, E, R>(
  keys: ForgeRetryKeys["Service"],
  op: string,
  clientRequestId: string | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ForgeRetryInFlightError, R | McpInvocationContext.McpInvocationContext> =>
  McpInvocationContext.McpInvocationContext.use(({ thread }) => {
    if (clientRequestId === undefined || thread === undefined) return effect;
    // The claim is acquired uninterruptibly, so an interrupt after it still releases the key.
    return Effect.acquireUseRelease(
      keys.claim(thread.threadId, op, clientRequestId),
      (claim) =>
        claim._tag === "cached"
          ? // Only `complete` below writes it, with this same op's success.
            Effect.succeed(claim.value as A)
          : effect,
      (claim, exit) =>
        claim._tag === "cached"
          ? Effect.void
          : Exit.isSuccess(exit)
            ? claim.complete(exit.value)
            : claim.release,
    );
  });
