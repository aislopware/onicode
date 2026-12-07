import * as NodeAssert from "node:assert/strict";

import { describe, it, vi } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  codexContextParts,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{}, { nativeSubagents: false }, { device: true }])(
      "keeps every entry within Codex's per-entry cap with %j",
      (options) => {
        const context = buildCodexAdditionalContext(runtime, options);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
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
  it("routes subagents native first, oni.tasks.delegate for the rest, all through run_code", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("oni_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("your native subagent tool for a child"));
    NodeAssert.ok(orchestration.includes("otherwise `oni.tasks.delegate`"));
    NodeAssert.ok(orchestration.includes("run_code"));
    NodeAssert.ok(!orchestration.includes("`delegate_task`"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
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

  it("encodes a long line once, not once per character", () => {
    using encode = vi.spyOn(TextEncoder.prototype, "encode");
    const parts = codexContextParts("memo", "&lt;".repeat(4_000));
    NodeAssert.deepEqual(
      parts.map(([, value]) => value.length),
      [4_000, 4_000, 4_000, 4_000],
    );
    NodeAssert.ok(encode.mock.calls.length <= 2);
  });
});
