import { assert, describe, it } from "@effect/vitest";

import {
  ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
  oniOrchestrationPrompt,
  oniOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Onicode orchestration instructions", () => {
  it("reach OpenCode and Cursor only with Onicode's MCP, once per conversation", () => {
    assert.equal(oniOrchestrationSystemPrompt(true), ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS);
    assert.isUndefined(oniOrchestrationSystemPrompt(false));

    const run = (orchestrationDelivered: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        orchestrationDelivered,
      });
    assert.include(run(false), ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(run(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        orchestrationDelivered: true,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when the interaction mode or Onicode's MCP changes mid-thread", () => {
    const state = { interactionMode: "default", hasOniMcp: false } as const;
    const withMcp = oniAcpPromptWithInstructions({
      prompt: "Delegate a review.",
      state: { ...state, hasOniMcp: true },
      previousState: state,
    });
    assert.include(withMcp, ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withMcp, "acp-mcp-call");
    assert.include(
      oniAcpPromptWithInstructions({
        prompt: "Plan it.",
        state: { ...state, interactionMode: "plan" },
        previousState: state,
      }),
      "## Onicode interaction mode: Plan",
    );
    assert.equal(
      oniAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(oniAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("send ACP commands verbatim but instruct a prompt that opens with a path", () => {
    const state = { interactionMode: "default", hasOniMcp: true } as const;
    assert.equal(oniAcpPromptWithInstructions({ prompt: " /review", state }), " /review");
    const pathPrompt = "/Users/me/file.ts is broken";
    assert.notEqual(oniAcpPromptWithInstructions({ prompt: pathPrompt, state }), pathPrompt);
  });
});
