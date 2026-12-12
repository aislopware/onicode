import { assert, describe, it } from "@effect/vitest";
import { OniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isWithheld } from "../../mcp/McpToolExposure.ts";
import * as ClaudeCodeMode from "./ClaudeCodeMode.ts";

const READ = "return await oni.threads.read({ threadId: 't' });";
const decodeError = Schema.decodeUnknownSync(Schema.fromJsonString(OniError));

describe("claudeRunCodeVerdict", () => {
  it.effect("asks on one card that shows the whole script and lists no calls", () =>
    Effect.gen(function* () {
      const verdict = yield* ClaudeCodeMode.claudeRunCodeVerdict({
        toolInput: { code: READ },
        readOnlySandbox: false,
      });
      assert.strictEqual(verdict._tag, "Ask");
      if (verdict._tag !== "Ask") return;
      assert.isTrue(verdict.card.prompt.startsWith("Run this script?"));
      assert.include(verdict.card.prompt, READ);
      assert.deepEqual(verdict.card.codeMode, { script: READ, manifest: [] });
      assert.isUndefined(verdict.card.extraOptions);
      assert.isUndefined(verdict.card.pushHooksByCwd);

      const background = yield* ClaudeCodeMode.claudeRunCodeVerdict({
        toolInput: { code: READ, background: true },
        readOnlySandbox: false,
      });
      assert.deepEqual(background._tag === "Ask" ? background.card.codeMode : undefined, {
        script: READ,
        manifest: [],
        background: true,
      });
    }),
  );

  it.effect("denies in a read-only sandbox, and an undecodable input with its error", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* ClaudeCodeMode.claudeRunCodeVerdict({
          toolInput: { code: READ },
          readOnlySandbox: true,
        }),
        { _tag: "Deny", reason: ClaudeCodeMode.CLAUDE_RUN_CODE_READ_ONLY_REASON },
      );
      const undecodable = yield* ClaudeCodeMode.claudeRunCodeVerdict({
        toolInput: { script: READ },
        readOnlySandbox: false,
      });
      assert.strictEqual(
        undecodable._tag === "Deny" ? decodeError(undecodable.reason).reason : undefined,
        "decode_failed",
      );
    }),
  );
});

describe("Claude code-mode launch options", () => {
  it("allow-lists only the 7 direct tools and 2 read-only tools, never run_code, wildcards, or covered tools", () => {
    assert.sameMembers(
      [...ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS],
      [
        "mcp__onicode__oni_background_wait",
        "mcp__onicode__request_secret",
        "mcp__onicode__oni_thread_handoff",
        "mcp__onicode__oni_environment_link",
        "mcp__onicode__oni_worktree_handoff",
        "mcp__onicode__send_to_user",
        "mcp__onicode__oni_thread_group",
      ],
    );
    assert.sameMembers(
      [...ClaudeCodeMode.CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS],
      ["mcp__onicode__oni_background_wait", "mcp__onicode__send_to_user"],
    );
    assert.notInclude(
      ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
    );
    assert.notInclude(ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS, "mcp__onicode__*");
    assert.notInclude(
      ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      "mcp__onicode__oni_thread_read",
    );
    assert.notInclude(
      ClaudeCodeMode.CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS,
      ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
    );
    assert.notInclude(ClaudeCodeMode.CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS, "mcp__onicode__*");
    // Every allow-listed direct tool stays exposed under code-mode, while covered tools are withheld.
    const codeMode = new Set(["code-mode"]);
    for (const rule of ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS) {
      assert.isFalse(isWithheld(codeMode, rule.replace(/^mcp__onicode__/, "")), rule);
    }
    assert.isTrue(isWithheld(codeMode, "oni_thread_read"));
  });

  it.each([
    ["2.1.97", true],
    ["2.1.98", false],
    ["2.1.400 (Claude Code)", false],
    ["2.2.0", false],
    ["1.9.999", true],
    ["next", false],
    [null, false],
  ] as const)("a %s CLI is too old for run_code: %s", (version, tooOld) => {
    assert.strictEqual(ClaudeCodeMode.claudeCliTooOld(version), tooOld);
  });

  it("denies Claude's writes on the logical and the real path, Windows paths in POSIX form", () => {
    const dirs = {
      docs: "C:\\state\\code-mode-docs\\b1",
      spills: "/state/spills/t",
      media: "/state/media/t",
      mcpDocs: "/state/code-mode-mcp-docs/t",
    };
    const { directories, deny } = ClaudeCodeMode.claudeCodeModeDirectoryRules(dirs, [
      "/private/state/spills/t",
    ]);
    assert.deepEqual(directories, [dirs.docs, dirs.spills, dirs.media, dirs.mcpDocs]);
    assert.deepEqual(deny, [
      "Edit(//c/state/code-mode-docs/b1/**)",
      "Edit(//state/spills/t/**)",
      "Edit(//state/media/t/**)",
      "Edit(//state/code-mode-mcp-docs/t/**)",
      "Edit(//private/state/spills/t/**)",
    ]);
  });
});
