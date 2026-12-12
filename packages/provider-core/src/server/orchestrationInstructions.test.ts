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
const TEXT = onicodeOrchestrationInstructions(false);

describe("Onicode harness instructions", () => {
  it("open with the precedence clause and fit Codex's per-entry cap", () => {
    for (const device of [false, true]) {
      assert.match(
        onicodeOrchestrationInstructions(device).trim(),
        /^## Onicode\n\nThe user's current message and project instruction files override[\s\S]*\nOrdinary coding needs no Onicode tools\./,
      );
      for (const themeRouting of [false, true]) {
        for (const section of onicodeOrchestrationSections(true, device, { themeRouting })) {
          assert.isBelow(new TextEncoder().encode(section).length, 4_000);
        }
      }
    }
  });

  it("let children delegate and the agent check its own visual edit", () => {
    assert.notInclude(TEXT, "do the work yourself");
    // Restored after evals: agents backgrounded `Agent`, interrupted children and offered secrets in chat.
    assert.include(TEXT, "never a background `Agent`");
    assert.include(TEXT, "never `oni.threads.interrupt` a `childThreadId`");
    assert.include(TEXT, "open `request_secret`'s private card at once");
    assert.notInclude(TEXT, "Never use your browser unasked");
    assert.include(TEXT, "a cheap look at your own visual change");
  });

  it("read device access from the session's capabilities", () => {
    assert.isTrue(hasDeviceAccess(new Set(["device", "code-mode"])));
    assert.isFalse(hasDeviceAccess(new Set(["code-mode"])));
    assert.isFalse(hasDeviceAccess(undefined));
    assert.include(onicodeOrchestrationInstructions(true), DEVICE_LINE);
    assert.notInclude(TEXT, DEVICE_LINE);
    assert.include(onicodeOrchestrationSections(false, true)[0], DEVICE_LINE);
  });

  it("reach OpenCode and Cursor only with Onicode's MCP, once per conversation", () => {
    assert.equal(oniOrchestrationSystemPrompt(true, false), TEXT);
    assert.include(oniOrchestrationSystemPrompt(true, true), DEVICE_LINE);
    assert.isUndefined(oniOrchestrationSystemPrompt(false, true));

    const run = (input: {
      readonly orchestrationDelivered: boolean;
      readonly hasDeviceTools?: boolean;
      readonly deviceInstructionsDelivered?: boolean;
    }) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        hasDeviceTools: input.hasDeviceTools ?? false,
        orchestrationDelivered: input.orchestrationDelivered,
        deviceInstructionsDelivered: input.deviceInstructionsDelivered ?? false,
      });
    assert.include(run({ orchestrationDelivered: false }), TEXT.trim());
    assert.notInclude(run({ orchestrationDelivered: false }), DEVICE_LINE);
    assert.include(run({ orchestrationDelivered: false, hasDeviceTools: true }), DEVICE_LINE);
    assert.equal(run({ orchestrationDelivered: true }), "Check the login screen.");
    // Device access granted after the rest was delivered sends only its line, once.
    const later = run({ orchestrationDelivered: true, hasDeviceTools: true });
    assert.include(later, DEVICE_LINE);
    assert.notInclude(later, "## Onicode");
    assert.equal(
      run({
        orchestrationDelivered: true,
        hasDeviceTools: true,
        deviceInstructionsDelivered: true,
      }),
      "Check the login screen.",
    );

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), "## Onicode");
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when the interaction mode, Onicode's MCP or device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasOniMcp: false, hasDeviceTools: false } as const;
    const withMcp = oniAcpPromptWithInstructions({
      prompt: "Delegate a review.",
      state: { ...state, hasOniMcp: true },
      previousState: state,
    });
    assert.include(withMcp, TEXT.trim());
    assert.notInclude(withMcp, DEVICE_LINE);
    assert.notInclude(withMcp, "acp-mcp-call");
    assert.match(
      withMcp,
      /^<oni_code_instructions>\n## Onicode interaction mode: Default\n[\s\S]*\n## Onicode\n/,
    );
    const withDevices = oniAcpPromptWithInstructions({
      prompt: "Open the app on the simulator.",
      state: { ...state, hasOniMcp: true, hasDeviceTools: true },
      previousState: { ...state, hasOniMcp: true },
    });
    assert.include(withDevices, DEVICE_LINE);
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
    const state = { interactionMode: "default", hasOniMcp: true, hasDeviceTools: false } as const;
    assert.equal(oniAcpPromptWithInstructions({ prompt: " /review", state }), " /review");
    const pathPrompt = "/Users/me/file.ts is broken";
    assert.notEqual(oniAcpPromptWithInstructions({ prompt: pathPrompt, state }), pathPrompt);
  });
});
