import { assert, describe, it } from "@effect/vitest";

import {
  ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS,
  hasDirectDeviceTools,
  ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
  ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
  ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
  oniOrchestrationPrompt,
  oniOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Onicode device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of [
      "`device_list`",
      "`device_open`",
      "`agent-device`",
      "ssh",
      "`hostId`",
      "`deviceId`",
    ]) {
      assert.include(ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    // device_open rejects `id`, which is only device_list's field for the device.
    assert.notInclude(ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS, "`id`");
    assert.notInclude(ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__onicode__device_list,mcp__onicode__device_open,mcp__onicode__device_screenshot,mcp__onicode__device_close`.";
    assert.include(ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(oniOrchestrationSystemPrompt(true, true), ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(oniOrchestrationSystemPrompt(true, false), "## Onicode devices");
    assert.isUndefined(oniOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Onicode devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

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
    assert.notInclude(providerRun(false), ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access or code mode changes mid-thread", () => {
    const state = { interactionMode: "default", hasOniMcp: true, hasDeviceTools: false } as const;
    const withDevices = oniAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      oniAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(oniAcpPromptWithInstructions({ prompt: "Hi.", state }), "## Onicode devices");
    const withProxy = oniAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(oniAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
    // The terminal fallback reaches only direct tools, which code mode withholds.
    const inCodeMode = oniAcpPromptWithInstructions({
      prompt: "Delegate a review.",
      state: { ...state, codeMode: true },
      previousState: state,
    });
    assert.include(inCodeMode, ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(inCodeMode, ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(inCodeMode, "acp-mcp-call");
    // Code mode drives the browser through run_code: the direct browser tool text is left out.
    const browserText = ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
    assert.include(oniAcpPromptWithInstructions({ prompt: "Hi.", state }), browserText);
    assert.notInclude(inCodeMode, browserText);
  });

  it("leave the direct-tool guidance out of code-mode sessions, which withhold device_*", () => {
    assert.isTrue(hasDirectDeviceTools(new Set(["device"])));
    assert.isFalse(hasDirectDeviceTools(new Set(["device", "code-mode"])));
    assert.isFalse(hasDirectDeviceTools(new Set(["code-mode"])));
    assert.isFalse(hasDirectDeviceTools(undefined));
  });

  it("send ACP commands verbatim but instruct a prompt that opens with a path", () => {
    const state = { interactionMode: "default", hasOniMcp: true, hasDeviceTools: false } as const;
    assert.equal(oniAcpPromptWithInstructions({ prompt: " /review", state }), " /review");
    const pathPrompt = "/Users/me/file.ts is broken";
    assert.notEqual(oniAcpPromptWithInstructions({ prompt: pathPrompt, state }), pathPrompt);
  });
});
