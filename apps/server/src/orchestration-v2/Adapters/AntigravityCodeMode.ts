import { RUN_CODE_TOOL_NAME, RunCodeInput, type ThreadId } from "@onicode/contracts";
import type {
  AcpOnicodeDelivery,
  OnicodePermissionDecision,
} from "@onicode/provider-acp/server/adapter";
import type * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  CODE_MODE_WRITES_ENABLED,
  type BoundaryDecision,
  type CodeModeBoundary,
} from "../../codeMode/CodeModeBoundary.ts";
import { runCodeSha256 } from "../../codeMode/codeModeHash.ts";
import type { CodeModeWithdrawals } from "../../codeMode/CodeModeWithdrawals.ts";
import { antigravityOniMcpCall } from "../../provider/acp/AntigravityAcpSupport.ts";

export interface AntigravityCodeMode {
  readonly boundary: Pick<CodeModeBoundary["Service"], "decide" | "card" | "allowServers">;
  readonly grants: CodeModeGrants.CodeModeGrants["Service"];
  /** agy's mode as the session last reported it; `runtimeMode` may name one agy does not offer. */
  readonly liveSessionMode: (threadId: ThreadId) => Effect.Effect<string | undefined>;
}

/** A permission request for `run_code` in any of agy's four shapes, plugin or session route. */
export const claimsRunCode = (request: EffectAcpSchema.RequestPermissionRequest) =>
  antigravityOniMcpCall(request)?.tool === RUN_CODE_TOOL_NAME;

const decodeRunCodeInput = Schema.decodeUnknownEffect(RunCodeInput);

/** Only the card shows push hooks, so only its approval carries their digests. */
const approvedGrant = (threadId: ThreadId, decision: BoundaryDecision, onCard = false) => ({
  threadId,
  inputDigest: decision.inputDigest,
  codeSha256: decision.codeSha256,
  approvedPushDigests: onCard ? { ...decision.pushDigests } : {},
  manifestDigest: decision.manifestDigest,
  dispositions: decision.entries.flatMap((entry) =>
    entry.disposition === "deny" ? [] : [{ op: entry.op, disposition: entry.disposition }],
  ),
  stage: "approved" as const,
});

/**
 * §3.5's agy table: a claimed `run_code` request is decided here once. The input is the whole
 * `RunCodeInput` (agy's `toolSummary` is not a key of it), and every decodable request notes its
 * claim first, so the entry can tell a request agy skipped from one it asked.
 */
export const antigravityRunCodePermission = Effect.fn("AntigravityCodeMode.permission")(function* (
  codeMode: AntigravityCodeMode,
  input: {
    readonly threadId: ThreadId;
    readonly policy: ProviderAdapterV2RuntimePolicy;
    readonly request: EffectAcpSchema.RequestPermissionRequest;
  },
) {
  const { threadId, policy } = input;
  const decoded = yield* decodeRunCodeInput(antigravityOniMcpCall(input.request)?.args).pipe(
    Effect.option,
  );
  // Like a Reject: the call goes through with no grant and the entry returns the error.
  if (Option.isNone(decoded)) return { _tag: "Allow" } satisfies OnicodePermissionDecision;
  yield* codeMode.grants.noteClaim({ threadId, codeSha256: runCodeSha256(decoded.value) });
  const decision = yield* codeMode.boundary.decide({
    threadId,
    provider: "antigravity",
    input: decoded.value,
    policy,
    liveMode: (yield* codeMode.liveSessionMode(threadId)) ?? "default",
    rules: "none",
    writesEnabled: CODE_MODE_WRITES_ENABLED,
    fullAccess: policy.runtimeMode === "full-access",
  });
  switch (decision._tag) {
    case "Reject":
      return { _tag: "Allow" } satisfies OnicodePermissionDecision;
    case "Deny":
      return { _tag: "Deny" } satisfies OnicodePermissionDecision;
    case "Allow":
      yield* codeMode.grants.put({ ...approvedGrant(threadId, decision), source: "parity" });
      return { _tag: "Allow" } satisfies OnicodePermissionDecision;
    case "Ask":
      return {
        _tag: "Ask",
        card: codeMode.boundary.card(decision),
        // The thread allow is Onicode's own list; agy is answered `allow_once` either way.
        onDecision: (accepted: boolean, forThread = false) =>
          accepted
            ? codeMode.grants
                .put({ ...approvedGrant(threadId, decision, true), source: "user_card" })
                .pipe(
                  Effect.andThen(
                    forThread ? codeMode.boundary.allowServers(threadId, decision) : Effect.void,
                  ),
                  Effect.asVoid,
                )
            : Effect.void,
      } satisfies OnicodePermissionDecision;
  }
});

/** The session's appended instructions with code mode's docs index; byte-stable per build. */
export const antigravityCodeModeSystemPrompt = (index: string) =>
  `${CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${index}\nRe-read paths from the exec journal after compaction.`;

/**
 * `run_code` needs the plugin route, on a version the entry has not withdrawn code mode from. The
 * version is the snapshot's, the key the entry withdraws under.
 */
export const antigravitySupportsCodeMode = Effect.fn("AntigravityCodeMode.supported")(
  function* (input: {
    readonly delivery: Effect.Effect<AcpOnicodeDelivery>;
    readonly version: Effect.Effect<string | null | undefined>;
    readonly withdrawals: Pick<CodeModeWithdrawals["Service"], "isWithdrawn">;
  }) {
    if ((yield* input.delivery) !== "plugin") return false;
    const version = (yield* input.version) ?? "unknown";
    return !(yield* input.withdrawals.isWithdrawn({ driver: "antigravity", version }));
  },
);
