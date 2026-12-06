import { oniError, type OniError, type ThreadId } from "@onicode/contracts";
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

/**
 * The provider's approval of one `run_code` call, written where the provider decided it (Claude's
 * `PreToolUse` hook or `canUseTool`, agy's `request_permission`) and consumed right before the VM
 * starts.
 */
export interface RunCodeGrant {
  readonly kind: "run_code";
  readonly grantId: string;
  readonly threadId: ThreadId;
  /** sha256 over the canonical JSON of the whole decoded input, absent fields omitted. */
  readonly inputDigest: string;
  /** sha256 of `code` alone: agy's lookup key, since its MCP call carries no call id. */
  readonly codeSha256: string;
  readonly toolUseId?: string | undefined;
  readonly agentId?: string | undefined;
  /** `provisional` is Claude `auto`'s, which the CLI's classifier lets through or not. */
  readonly stage: "provisional" | "approved";
  readonly source: "parity" | "auto" | "user_card";
  /** cwd → digest of the push hooks a person approved for this script. */
  readonly approvedPushDigests: Readonly<Record<string, string>>;
  /** The expansion digest of the decision that wrote the grant. */
  readonly manifestDigest: string;
  /** The launch disposition per entry of that decision; a deny never reaches a grant. */
  readonly dispositions: ReadonlyArray<{
    readonly op: string;
    readonly origin?: string | undefined;
    readonly disposition: "allow" | "ask";
  }>;
}

export type CodeModeGrant = PushHooksGrant | RunCodeGrant;

export type RunCodeGrantInput = Omit<RunCodeGrant, "grantId" | "kind">;

export interface GrantKey {
  readonly threadId: ThreadId;
  readonly toolUseId?: string | undefined;
  readonly codeSha256: string;
  readonly inputDigest: string;
}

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
    /** A grant or claim the turn did not use is not carried into the next one. */
    readonly endTurn: (threadId: ThreadId) => Effect.Effect<void>;
    /** Returns the grant id. */
    readonly put: (grant: RunCodeGrantInput) => Effect.Effect<string>;
    /** Replaces the grant with the same `toolUseId` (Claude's provisional one), else adds. */
    readonly upsert: (grant: RunCodeGrantInput) => Effect.Effect<string>;
    /** Fails `conflict { reason: "state_changed" }` when the found grant hashed other input. */
    readonly peek: (key: GrantKey) => Effect.Effect<RunCodeGrant | undefined, OniError>;
    /**
     * With `grantId`, takes only that grant: undefined once another call spent it or the turn
     * withdrew it.
     */
    readonly consume: (
      key: GrantKey & { readonly grantId?: string | undefined },
    ) => Effect.Effect<RunCodeGrant | undefined, OniError>;
    readonly remove: (input: {
      readonly threadId: ThreadId;
      readonly toolUseId?: string | undefined;
      readonly grantId?: string | undefined;
    }) => Effect.Effect<void>;
    readonly setPushDigests: (
      grantId: string,
      digests: Readonly<Record<string, string>>,
    ) => Effect.Effect<void>;
    /** agy only: every `run_code` request Onicode claimed, whatever it answered. */
    readonly noteClaim: (input: {
      readonly threadId: ThreadId;
      readonly codeSha256: string;
    }) => Effect.Effect<void>;
    readonly takeClaim: (input: {
      readonly threadId: ThreadId;
      readonly codeSha256: string;
    }) => Effect.Effect<boolean>;
  }
>()("@onicode/provider-core/server/CodeModeGrants") {}

interface State {
  readonly grants: ReadonlyMap<ThreadId, ReadonlyArray<CodeModeGrant>>;
  readonly claims: ReadonlyMap<ThreadId, ReadonlyArray<string>>;
}

const withThread = <A>(
  map: ReadonlyMap<ThreadId, ReadonlyArray<A>>,
  threadId: ThreadId,
  list: ReadonlyArray<A>,
): ReadonlyMap<ThreadId, ReadonlyArray<A>> => {
  const next = new Map(map);
  if (list.length === 0) next.delete(threadId);
  else next.set(threadId, list);
  return next;
};

const isRunCode = (grant: CodeModeGrant): grant is RunCodeGrant => grant.kind === "run_code";

/** Claude binds by call id; agy takes the oldest with the same code, preferring an exact input. */
const findRunCode = (grants: ReadonlyArray<CodeModeGrant>, key: GrantKey) => {
  if (key.toolUseId !== undefined) {
    return grants.find(
      (grant): grant is RunCodeGrant => isRunCode(grant) && grant.toolUseId === key.toolUseId,
    );
  }
  const sameCode = grants.filter(
    (grant): grant is RunCodeGrant => isRunCode(grant) && grant.codeSha256 === key.codeSha256,
  );
  return sameCode.find((grant) => grant.inputDigest === key.inputDigest) ?? sameCode[0];
};

const checkDigest = (grant: RunCodeGrant | undefined, key: GrantKey) =>
  grant !== undefined && grant.inputDigest !== key.inputDigest
    ? Effect.fail(
        oniError("conflict", "The script's input changed after it was approved.", {
          reason: "state_changed",
          tool: "run_code",
        }),
      )
    : Effect.succeed(grant);

const make = Effect.gen(function* () {
  const state = yield* Ref.make<State>({ grants: new Map(), claims: new Map() });

  const addRunCode = Effect.fnUntraced(function* (grant: RunCodeGrantInput, replace: boolean) {
    const grantId = yield* randomUuidV4;
    const next: RunCodeGrant = { ...grant, kind: "run_code", grantId };
    yield* Ref.update(state, (current) => {
      const kept = current.grants.get(grant.threadId) ?? [];
      const rest =
        replace && grant.toolUseId !== undefined
          ? kept.filter((entry) => !(isRunCode(entry) && entry.toolUseId === grant.toolUseId))
          : kept;
      return { ...current, grants: withThread(current.grants, grant.threadId, [...rest, next]) };
    });
    return grantId;
  });

  return CodeModeGrants.of({
    putPushHooks: Effect.fn("CodeModeGrants.putPushHooks")(function* (input) {
      const grantId = yield* randomUuidV4;
      const grant: PushHooksGrant = { kind: "push_hooks", grantId, ...input };
      yield* Ref.update(state, (current) => ({
        ...current,
        grants: withThread(current.grants, input.threadId, [
          ...(current.grants.get(input.threadId) ?? []),
          grant,
        ]),
      }));
    }),
    consumePushHooks: Effect.fn("CodeModeGrants.consumePushHooks")(function (input) {
      return Ref.modify(state, (current) => {
        const kept = current.grants.get(input.threadId) ?? [];
        const index = kept.findIndex(
          (grant) =>
            grant.kind === "push_hooks" && grant.cwd === input.cwd && grant.digest === input.digest,
        );
        if (index === -1) return [false, current];
        const rest = kept.filter((_, at) => at !== index);
        return [true, { ...current, grants: withThread(current.grants, input.threadId, rest) }];
      });
    }),
    endTurn: Effect.fn("CodeModeGrants.endTurn")(function (threadId) {
      return Ref.update(state, (current) =>
        current.grants.has(threadId) || current.claims.has(threadId)
          ? {
              grants: withThread(current.grants, threadId, []),
              claims: withThread(current.claims, threadId, []),
            }
          : current,
      );
    }),
    put: Effect.fn("CodeModeGrants.put")(function (grant) {
      return addRunCode(grant, false);
    }),
    upsert: Effect.fn("CodeModeGrants.upsert")(function (grant) {
      return addRunCode(grant, true);
    }),
    peek: Effect.fn("CodeModeGrants.peek")(function* (key) {
      const current = yield* Ref.get(state);
      return yield* checkDigest(findRunCode(current.grants.get(key.threadId) ?? [], key), key);
    }),
    consume: Effect.fn("CodeModeGrants.consume")(function* (key) {
      const found = yield* Ref.modify(state, (current) => {
        const kept = current.grants.get(key.threadId) ?? [];
        const grant =
          key.grantId === undefined
            ? findRunCode(kept, key)
            : kept.find((entry): entry is RunCodeGrant => entry.grantId === key.grantId);
        if (grant === undefined || grant.inputDigest !== key.inputDigest) return [grant, current];
        const rest = kept.filter((entry) => entry !== grant);
        return [grant, { ...current, grants: withThread(current.grants, key.threadId, rest) }];
      });
      return yield* checkDigest(found, key);
    }),
    remove: Effect.fn("CodeModeGrants.remove")(function (input) {
      return Ref.update(state, (current) => {
        const kept = current.grants.get(input.threadId) ?? [];
        const rest = kept.filter(
          (grant) =>
            !(
              isRunCode(grant) &&
              ((input.toolUseId !== undefined && grant.toolUseId === input.toolUseId) ||
                (input.grantId !== undefined && grant.grantId === input.grantId))
            ),
        );
        return rest.length === kept.length
          ? current
          : { ...current, grants: withThread(current.grants, input.threadId, rest) };
      });
    }),
    setPushDigests: Effect.fn("CodeModeGrants.setPushDigests")(function (grantId, digests) {
      return Ref.update(state, (current) => {
        const grants = new Map(current.grants);
        for (const [threadId, list] of current.grants) {
          if (!list.some((grant) => grant.grantId === grantId)) continue;
          grants.set(
            threadId,
            list.map((grant) =>
              isRunCode(grant) && grant.grantId === grantId
                ? { ...grant, approvedPushDigests: digests }
                : grant,
            ),
          );
        }
        return { ...current, grants };
      });
    }),
    noteClaim: Effect.fn("CodeModeGrants.noteClaim")(function (input) {
      return Ref.update(state, (current) => ({
        ...current,
        claims: withThread(current.claims, input.threadId, [
          ...(current.claims.get(input.threadId) ?? []),
          input.codeSha256,
        ]),
      }));
    }),
    takeClaim: Effect.fn("CodeModeGrants.takeClaim")(function (input) {
      return Ref.modify(state, (current) => {
        const kept = current.claims.get(input.threadId) ?? [];
        const index = kept.indexOf(input.codeSha256);
        if (index === -1) return [false, current];
        const rest = kept.filter((_, at) => at !== index);
        return [true, { ...current, claims: withThread(current.claims, input.threadId, rest) }];
      });
    }),
  });
});

export const layer = Layer.effect(CodeModeGrants, make);
