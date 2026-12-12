import { decodeRunCodeInput, RUN_CODE_TOOL_NAME } from "@onicode/contracts";
import {
  isAcceptedDecision,
  type OnicodePermissionDecision,
} from "@onicode/provider-acp/server/adapter";
import {
  acpClientExecuteDisposition,
  unknownRecord,
} from "@onicode/provider-acp/server/clientPolicy";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as EffectAcpSchema from "effect-acp/compat";

import { scriptCard } from "../../codeMode/CodeModeBoundary.ts";
import { scriptCardAnswered, scriptCardAsked } from "../../codeMode/scriptCardMetrics.ts";
import { antigravityOniMcpCall } from "../../provider/acp/AntigravityAcpSupport.ts";

/** A permission request for `run_code` in any of agy's four shapes, plugin or session route. */
export const claimsRunCode = (request: EffectAcpSchema.RequestPermissionRequest) =>
  antigravityOniMcpCall(request)?.tool === RUN_CODE_TOOL_NAME;

/**
 * §3.2: a script is answered as agy's own shell command is, `kind: "execute"`, except that Auto
 * asks (agy's Auto escalated it), Plan and a read-only sandbox ask since agy does not enforce
 * them, and an ask with approvals off denies.
 */
const antigravityRunCodeDisposition = (
  policy: ProviderAdapterV2RuntimePolicy,
): "allow" | "ask" | "deny" => {
  const readOnly =
    policy.interactionMode === "plan" || unknownRecord(policy.sandboxPolicy)?.type === "readOnly";
  const execute = readOnly ? "ask" : acpClientExecuteDisposition(policy);
  const disposition = execute === "allow" && policy.runtimeMode === "auto" ? "ask" : execute;
  return disposition === "ask" && policy.approvalPolicy === "never" ? "deny" : disposition;
};

/** Asks about a script Onicode can't read with what agy sent, since agy may still run it. */
const unreadScriptCard = (rawInput: unknown) => ({
  prompt:
    rawInput === undefined
      ? "Run this script? Antigravity sent it without its input, so Onicode can't show it."
      : "Run this script? Onicode couldn't read it, so this is the call as Antigravity sent it:" +
        `\n\n${JSON.stringify(rawInput, null, 2)}`,
});

/**
 * A claimed `run_code` request, decided once from the policy. The card shows the whole script
 * and offers no thread-wide allow; agy's `allow_always` is filtered out by the adapter.
 */
export const antigravityRunCodePermission = Effect.fn("AntigravityCodeMode.permission")(
  function* (input: {
    readonly policy: ProviderAdapterV2RuntimePolicy;
    readonly request: EffectAcpSchema.RequestPermissionRequest;
  }) {
    const decoded = yield* decodeRunCodeInput(antigravityOniMcpCall(input.request)?.args).pipe(
      Effect.option,
    );
    switch (antigravityRunCodeDisposition(input.policy)) {
      case "allow":
        return { _tag: "Allow" } satisfies OnicodePermissionDecision;
      case "deny":
        return { _tag: "Deny" } satisfies OnicodePermissionDecision;
      case "ask": {
        const askedAt = yield* scriptCardAsked("antigravity");
        return {
          _tag: "Ask",
          card: Option.isNone(decoded)
            ? unreadScriptCard(input.request.toolCall.rawInput)
            : scriptCard({
                script: decoded.value.code,
                background: decoded.value.background === true,
              }),
          onDecision: (answer) =>
            scriptCardAnswered(
              "antigravity",
              askedAt,
              answer === "cancel"
                ? "cancelled"
                : isAcceptedDecision(answer)
                  ? "approved"
                  : "declined",
            ),
        } satisfies OnicodePermissionDecision;
      }
    }
  },
);

/**
 * The session's appended instructions with code mode's signatures; byte-stable per build.
 * The `run_code` tool declaration carries `index` via `antigravity/alwaysLoad`, so repeating it
 * here would duplicate ~3 KB on every session.
 */
export const antigravityCodeModeSystemPrompt = (signatures: string) =>
  `${CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${signatures}`;
