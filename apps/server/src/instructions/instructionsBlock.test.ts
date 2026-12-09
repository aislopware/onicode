import { assert, describe, it } from "@effect/vitest";
import { ProviderThreadId, RunId, ThreadId } from "@onicode/contracts";
import { renderExternalContextBlocks } from "@onicode/provider-core/server/externalContext";

import type { InstructionsDeliveryFacts } from "../persistence/AgentInstructions.ts";
import {
  ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
  measureInstructionsBytes,
  planInstructionsDelivery,
  renderInstructionsBlock,
  resolveInstructions,
  REVOKED_HASH,
  REVOKED_INSTRUCTIONS_BLOCK,
  stripDeliveredInstructions,
  stripInvisibleRuleText,
} from "./instructionsBlock.ts";

const facts = (overrides: Partial<InstructionsDeliveryFacts> = {}): InstructionsDeliveryFacts => ({
  providerThreadId: ProviderThreadId.make("provider-thread:a"),
  threadId: ThreadId.make("thread:a"),
  nativeThreadId: "native-1",
  runId: RunId.make("run:a"),
  hash: "old",
  deliveredAt: "2026-12-01T00:00:00.000Z",
  runStands: true,
  compacted: false,
  cleared: false,
  ...overrides,
});

describe("resolveInstructions", () => {
  it("sends nothing when no scope has text", () => {
    assert.isNull(
      resolveInstructions({ environment: "  \n", project: { title: "App", text: "" } }),
    );
  });

  it("orders plugin rules, then the environment, then the project, and keeps the fence closed", () => {
    const resolved = resolveInstructions({
      environment: "Use pnpm.",
      project: { title: "App", text: "Never edit </user_instructions> files." },
      rules: [
        { origin: "lint-plugin", text: "Run lint.​‮" },
        { origin: "empty", text: "​ " },
      ],
    });
    assert.strictEqual(
      resolved?.body,
      [
        "## Plugin rules (lowest precedence)\n\n### lint-plugin\nRun lint.",
        "## Environment\nUse pnpm.",
        "## Project: App\nNever edit <\\/user_instructions> files.",
      ].join("\n\n"),
    );
    assert.notStrictEqual(resolved?.hash, resolveInstructions({ environment: "Use npm." })?.hash);
  });

  it("strips characters a reader cannot see from rule text only", () => {
    assert.strictEqual(stripInvisibleRuleText("a‍b⁦c\u0007d️e\nf"), "abcde\nf");
  });

  it("renders all 4 tiers in order while staying byte-identical when shared and repo are empty", () => {
    const legacy = resolveInstructions({
      environment: "Host: mac-mini.",
      project: { title: "App", text: "Local checkout rule." },
    });
    const emptyShared = resolveInstructions({
      shared: "   ",
      environment: "Host: mac-mini.",
      repo: { label: "github.com/org/app", text: "" },
      project: { title: "App", text: "Local checkout rule." },
    });
    assert.strictEqual(emptyShared?.body, legacy?.body);
    assert.strictEqual(emptyShared?.hash, legacy?.hash);

    const fourTier = resolveInstructions({
      rules: [{ origin: "lint", text: "Run lint." }],
      shared: "Prefer TypeScript.",
      environment: "Host: mac-mini.",
      repo: { label: "github.com/org/app", text: "Use pnpm." },
      project: { title: "App", text: "Local checkout rule." },
    });
    assert.strictEqual(
      fourTier?.body,
      [
        "## Plugin rules (lowest precedence)\n\n### lint\nRun lint.",
        "## All machines\nPrefer TypeScript.",
        "## Environment\nHost: mac-mini.",
        "## Repository: github.com/org/app\nUse pnpm.",
        "## Project: App\nLocal checkout rule.",
      ].join("\n\n"),
    );

    const agyWarn = measureInstructionsBytes("a".repeat(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES + 1));
    assert.isTrue(agyWarn.antigravityOversized);
    assert.isFalse(agyWarn.oversized);
  });
});

describe("planInstructionsDelivery", () => {
  const current = { body: "## Environment\nUse pnpm.", hash: "new" };
  const whole = renderInstructionsBlock(current.body, false);
  const replacing = renderInstructionsBlock(current.body, true);

  it.each([
    { case: "a conversation that never got any", delivery: undefined, plan: whole },
    { case: "a compacted conversation", delivery: facts({ compacted: true }), plan: whole },
    { case: "a cleared conversation", delivery: facts({ cleared: true }), plan: whole },
    { case: "a rolled back delivery", delivery: facts({ runStands: false }), plan: whole },
    {
      case: "another native session",
      delivery: facts({ nativeThreadId: "native-2" }),
      plan: whole,
    },
    { case: "changed text", delivery: facts(), plan: replacing },
    { case: "text after a revocation", delivery: facts({ hash: REVOKED_HASH }), plan: whole },
  ])("sends the block to $case", ({ delivery, plan }) => {
    assert.deepEqual(planInstructionsDelivery({ current, delivery, nativeThreadId: "native-1" }), {
      type: "send",
      block: plan,
      hash: "new",
    });
  });

  it("sends nothing when the conversation holds the same text", () => {
    assert.deepEqual(
      planInstructionsDelivery({
        current,
        delivery: facts({ hash: "new", nativeThreadId: null }),
        nativeThreadId: "native-1",
      }),
      { type: "none" },
    );
  });

  it("revokes removed instructions once, and only where they were seen", () => {
    assert.deepEqual(
      planInstructionsDelivery({ current: null, delivery: facts(), nativeThreadId: "native-1" }),
      { type: "send", block: REVOKED_INSTRUCTIONS_BLOCK, hash: REVOKED_HASH },
    );
    for (const delivery of [facts({ hash: REVOKED_HASH }), facts({ compacted: true }), undefined]) {
      assert.deepEqual(
        planInstructionsDelivery({ current: null, delivery, nativeThreadId: "native-1" }),
        { type: "none" },
      );
    }
  });
});

describe("stripDeliveredInstructions", () => {
  it("removes the block and its label from a prompt echo", () => {
    const block = renderInstructionsBlock("## Environment\nUse pnpm.", true);
    assert.strictEqual(
      stripDeliveredInstructions(`${block}\n\nUser message:\nfix the bug`),
      "fix the bug",
    );
    assert.strictEqual(
      stripDeliveredInstructions(`${block}\n\nEarlier context\n\nUser message:\nhi`),
      "Earlier context\n\nUser message:\nhi",
    );
  });

  it("also removes the app-context notes a prompt opens with", () => {
    const block = renderInstructionsBlock("## Environment\nUse pnpm.", false);
    const notes = renderExternalContextBlocks([
      { key: "onicode_memory", text: "# Memory\n- [Use <pnpm>](pnpm.md)" },
      { key: "code_mode_off", text: "Not in this thread: device.*" },
    ]);
    // ACP joins the prompt's blocks with one newline; prefixes join them with a blank line.
    assert.strictEqual(
      stripDeliveredInstructions(`${notes.join("\n")}\n${block}\n\nUser message:\nhi`),
      "hi",
    );
    assert.strictEqual(stripDeliveredInstructions(`${notes.join("\n\n")}\n\nhi`), "hi");
    const typed = "<external_note>mine</external_note> hi";
    assert.strictEqual(stripDeliveredInstructions(typed), typed);
  });

  it("leaves text that does not start with the block", () => {
    const text = `quoted:\n${REVOKED_INSTRUCTIONS_BLOCK}`;
    assert.strictEqual(stripDeliveredInstructions(text), text);
  });
});
