import { assert, describe, it } from "@effect/vitest";

import {
  hasDeviceAccess,
  oniAcpPromptWithInstructions,
  onicodeOrchestrationInstructions,
  onicodeOrchestrationSections,
  oniOrchestrationPrompt,
  oniOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

const DEVICE_LINE = "- Simulators and emulators: `device.*`";

describe("Onicode harness instructions", () => {
  it("open with the precedence clause and fit Codex's per-entry cap", () => {
    const text = onicodeOrchestrationInstructions(true).trim();
    assert.match(
      text,
      /^## Onicode\n\nThe user's current message and project instruction files override/,
    );
    for (const section of onicodeOrchestrationSections(true, true)) {
      assert.isBelow(new TextEncoder().encode(section).length, 4_000);
    }
  });

  it("let children delegate and the agent check its own visual edit", () => {
    const text = onicodeOrchestrationInstructions(true);
    assert.notInclude(text, "do the work yourself");
    assert.notInclude(text, "background `Agent`");
    assert.notInclude(text, "Never use your browser unasked");
    assert.include(text, "a cheap look at your own visual change");
  });

  it("reach OpenCode and Cursor with the device line only when the session holds device access", () => {
    assert.include(oniOrchestrationSystemPrompt(true, true), DEVICE_LINE);
    assert.notInclude(oniOrchestrationSystemPrompt(true, false), DEVICE_LINE);
    assert.isUndefined(oniOrchestrationSystemPrompt(false, true));

    const run = (input: {
      readonly hasDeviceTools: boolean;
      readonly orchestrationDelivered: boolean;
      readonly deviceInstructionsDelivered: boolean;
      readonly providerInstructionsDelivered?: boolean;
    }) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered: true,
        ...input,
      });
    const first = run({
      hasDeviceTools: true,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
    });
    assert.include(first, "## Onicode");
    assert.include(first, DEVICE_LINE);
    // Device access granted after the rest was delivered sends only its line.
    const later = run({
      hasDeviceTools: true,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
    });
    assert.include(later, DEVICE_LINE);
    assert.notInclude(later, "## Onicode");
    assert.equal(
      run({
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: true,
      }),
      "Check the login screen.",
    );
    // A provider's own guidance reaches a conversation that already had the rest.
    const provider = run({
      hasDeviceTools: false,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      providerInstructionsDelivered: false,
    });
    assert.include(provider, "Mark awaited shells.");
    assert.notInclude(provider, "## Onicode");
  });

  it("reach ACP agents again when device access or the mode changes mid-thread", () => {
    const state = { interactionMode: "default", hasOniMcp: true, hasDeviceTools: false } as const;
    const withDevices = oniAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, DEVICE_LINE);
    assert.match(
      withDevices,
      /^<oni_code_instructions>\n## Onicode interaction mode: Default\n[\s\S]*\n## Onicode\n/,
    );
    assert.equal(
      oniAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.include(
      oniAcpPromptWithInstructions({
        prompt: "Plan it.",
        state: { ...state, interactionMode: "plan" },
        previousState: state,
      }),
      "## Onicode interaction mode: Plan",
    );
    const withoutMcp = oniAcpPromptWithInstructions({
      prompt: "Hi.",
      state: { ...state, hasOniMcp: false },
    });
    assert.notInclude(withoutMcp, "## Onicode\n");
    assert.include(withoutMcp, "## Onicode interaction mode: Default");
  });

  it("read device access from the session's capabilities", () => {
    assert.isTrue(hasDeviceAccess(new Set(["device", "code-mode"])));
    assert.isFalse(hasDeviceAccess(new Set(["code-mode"])));
    assert.isFalse(hasDeviceAccess(undefined));
  });

  it("send ACP commands verbatim but instruct a prompt that opens with a path", () => {
    const state = { interactionMode: "default", hasOniMcp: true, hasDeviceTools: false } as const;
    assert.equal(oniAcpPromptWithInstructions({ prompt: " /review", state }), " /review");
    const pathPrompt = "/Users/me/file.ts is broken";
    assert.notEqual(oniAcpPromptWithInstructions({ prompt: pathPrompt, state }), pathPrompt);
  });
});
