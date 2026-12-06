import * as NodeAssert from "node:assert/strict";

import { ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS } from "@onicode/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  codexContextParts,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([
      undefined,
      { browser: true, device: true },
      { browser: true, device: true, codeMode: true },
    ])("keeps every entry within Codex's per-entry cap with tools %j", (availability) => {
      const context = buildCodexAdditionalContext(runtime, availability);

      for (const [key, entry] of Object.entries(context)) {
        // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
        const bytes = Buffer.byteLength(entry.value, "utf8");
        const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
        NodeAssert.ok(
          bytes <= limit,
          `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
        );
      }
    });
  });
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("oni_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("use your native tool when the child uses your provider"));
    NodeAssert.ok(orchestration.includes("`run_in_background:false`"));
    NodeAssert.ok(orchestration.includes("A native type on another provider's model"));
    NodeAssert.ok(
      orchestration.includes("Background agent: `delegate_task`, never a background `Agent`."),
    );
    NodeAssert.ok(
      orchestration.includes("Every new delegate review or re-check is a new `delegate_task`"),
    );
    NodeAssert.ok(orchestration.includes("never a `oni_thread_send`"));
    NodeAssert.ok(!orchestration.includes("inheritedOptions"));
    NodeAssert.ok(!orchestration.includes("Prefer native"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
  });
});

describe("Codex device context", () => {
  it("adds the shared device block only when the session holds device access", () => {
    const tools = (device: boolean) =>
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser: true, device })
        .oni_code_tools?.value ?? "";

    NodeAssert.ok(tools(true).includes(ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!tools(true).includes("ToolSearch"));
    NodeAssert.ok(!tools(false).includes("## Onicode devices"));
  });

  it("drops the direct tool texts in code mode, where run_code reaches browsers and devices", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true, codeMode: true },
    );
    const orchestration = Object.entries(context)
      .filter(([key]) => key.startsWith("oni_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.equal(context.oni_code_tools, undefined);
    NodeAssert.ok(orchestration.includes("run_code"));
    NodeAssert.ok(!orchestration.includes("`delegate_task`"));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).oni_code_runtime!.value;
}

describe("codexContextParts", () => {
  it("keeps a note that fits whole and cuts a long one into ordered parts under the cap", () => {
    NodeAssert.deepEqual(codexContextParts("memo", "short"), [["memo", "short"]]);
    const text = ["line one\n", "🦊".repeat(5), "\n", "x".repeat(12), "\nend"].join("");
    const parts = codexContextParts("memo", text, 10);
    NodeAssert.deepEqual(
      parts.map(([key]) => key),
      parts.map((_, index) => `memo_${String(index + 1).padStart(2, "0")}`),
    );
    NodeAssert.equal(parts.map(([, value]) => value).join(""), text);
    for (const [, value] of parts) {
      NodeAssert.ok(new TextEncoder().encode(value).byteLength <= 10);
      NodeAssert.ok(!value.includes("\uFFFD"));
    }
    NodeAssert.equal(parts[0]?.[1], "line one\n");
  });
});
