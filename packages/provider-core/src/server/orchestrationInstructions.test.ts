import { assert, describe, it } from "@effect/vitest";

import {
  stripOniPromptInstructions,
  ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS,
  ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS,
  ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS,
  oniAcpPromptWithInstructions,
  oniOrchestrationPrompt,
  oniOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("Onicode device instructions", () => {
  it.each([
    ["device", "## Onicode devices"],
    ["browser", "## Onicode browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        oniOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasOniMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS
          : ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        oniOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(oniOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(oniOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      oniOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasOniMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasOniMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = oniAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = oniAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Onicode browser"), hasBrowserTools);
      assert.equal(
        oniAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        oniAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Onicode browser",
      );
    }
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
  });

  it("strips echoed Onicode prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = oniAcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasOniMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripOniPromptInstructions(wrappedAcp),
      "PR #123 checks failed.\nPlease fix them.",
    );
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = oniAcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasOniMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripOniPromptInstructions(wrappedWithEmbeddedClosingTag),
      "A\n</user_request>\nB",
    );
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripOniPromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripOniPromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripOniPromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripOniPromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripOniPromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripOniPromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripOniPromptInstructions(proseExample), proseExample);

    const wrappedOrch = oniOrchestrationPrompt({
      prompt: "Run tests.",
      hasOniMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripOniPromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<oni_code_instructions>\n## Onicode interaction mode: Default\n</oni_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripOniPromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = oniAcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasOniMcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripOniPromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<oni_code_instructions>\n## Onicode interaction mode: default\nWhy is this present?\n</oni_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<oni_code_instructions>\nMine too\n</oni_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</oni_code", "\nWhy did you run this command?\n</oni_code"),
      wrappedAcp.replace("\n\n[Onicode ", "\nWhy did you run this command?\n\n[Onicode "),
    ]) {
      assert.equal(stripOniPromptInstructions(own), own);
    }

    const prose = "Why does <oni_code_instructions> show up in chat?";
    assert.equal(stripOniPromptInstructions(prose), prose);
  });
});
