import { assert, describe, it } from "@effect/vitest";

import {
  ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
  onicodeOrchestrationSections,
  oniOrchestrationPrompt,
  oniOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Onicode harness instructions", () => {
  it("open with the precedence clause and fit Codex's per-entry cap", () => {
    assert.match(
      ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim(),
      /^## Onicode\n\nThe user's current message and project instruction files override/,
    );
    for (const section of onicodeOrchestrationSections(true)) {
      assert.isBelow(new TextEncoder().encode(section).length, 4_000);
    }
  });

  it("let children delegate and the agent check its own visual edit", () => {
    const text = ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS;
    assert.notInclude(text, "do the work yourself");
    assert.notInclude(text, "background `Agent`");
    assert.notInclude(text, "Never use your browser unasked");
    assert.include(text, "a cheap look at your own visual change");
  });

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
    assert.notInclude(providerRun(false), "## Onicode");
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
    assert.match(
      withMcp,
      /^<oni_code_instructions>\n## Onicode interaction mode: Default\n[\s\S]*\n## Onicode\n/,
    );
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
    const withoutMcp = oniAcpPromptWithInstructions({ prompt: "Hi.", state });
    assert.notInclude(withoutMcp, "## Onicode\n");
    assert.notInclude(withoutMcp, "tool_call(");
    assert.include(withoutMcp, "## Onicode interaction mode: Default");
  });

  it("send ACP commands verbatim but instruct a prompt that opens with a path", () => {
    const state = { interactionMode: "default", hasOniMcp: true } as const;
    assert.equal(oniAcpPromptWithInstructions({ prompt: " /review", state }), " /review");
    const pathPrompt = "/Users/me/file.ts is broken";
    assert.notEqual(oniAcpPromptWithInstructions({ prompt: pathPrompt, state }), pathPrompt);
  });
});
