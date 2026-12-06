import { assert, describe, it } from "@effect/vitest";
import { oniError, OniError } from "@onicode/contracts";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CodeModeBoundary from "../../codeMode/CodeModeBoundary.ts";
import * as CodeModeDirs from "../../codeMode/CodeModeDirs.ts";
import { runCodeInputDigest, runCodeSha256 } from "../../codeMode/codeModeHash.ts";
import { driverServicesLayer, testThreadId } from "../../codeMode/codeModeTestkit.ts";
import type { ClaudeRules } from "../../codeMode/directCallDisposition.ts";
import * as HubExecControl from "../../codeMode/HubExecControl.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import * as ClaudeCodeMode from "./ClaudeCodeMode.ts";
import * as ClaudeRuleCache from "./ClaudeRuleCache.ts";

const READ = "return await oni.threads.read({ threadId: 't' });";
const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "auto",
  interactionMode: "default",
  cwd: "/workspace",
});
const decodeError = Schema.decodeUnknownSync(Schema.fromJsonString(OniError));

type Forced = "Ask" | "Deny" | "Reject" | undefined;

/** The real boundary's decision, its verdict forced where a row needs one the policy cannot give. */
const makeCodeMode = (forced: { current: Forced }) =>
  Effect.gen(function* () {
    const boundary = yield* CodeModeBoundary.CodeModeBoundary;
    return {
      cliVersion: Effect.undefined,
      boundary: {
        card: boundary.card,
        allowServers: boundary.allowServers,
        decide: (input) =>
          boundary.decide(input).pipe(
            Effect.map((decision): CodeModeBoundary.BoundaryDecision => {
              switch (forced.current) {
                case undefined:
                  return decision;
                case "Reject":
                  return {
                    ...decision,
                    _tag: "Reject",
                    error: oniError("invalid_arguments", "Unsupported syntax.", {
                      reason: "analysis_failed",
                    }),
                  };
                default: {
                  const disposition = forced.current === "Ask" ? "ask" : "deny";
                  return {
                    ...decision,
                    _tag: forced.current,
                    entries: decision.entries.map((entry) => ({ ...entry, disposition })),
                  };
                }
              }
            }),
          ),
      },
      grants: yield* CodeModeGrants.CodeModeGrants,
      hub: yield* HubExecControl.HubExecControl,
      rules: yield* ClaudeRuleCache.ClaudeRuleCache,
      dirs: yield* CodeModeDirs.CodeModeDirs,
    } satisfies ClaudeCodeMode.ClaudeCodeMode;
  });

const call = (
  overrides: Partial<ClaudeCodeMode.ClaudeRunCodeCall> = {},
): ClaudeCodeMode.ClaudeRunCodeCall => ({
  threadId: testThreadId,
  policy,
  liveMode: "auto",
  toolInput: { code: READ },
  toolUseId: "toolu_1",
  ...overrides,
});

const grantFor = (codeMode: ClaudeCodeMode.ClaudeCodeMode, toolUseId = "toolu_1") =>
  codeMode.grants.peek({
    threadId: testThreadId,
    toolUseId,
    codeSha256: runCodeSha256({ code: READ }),
    inputDigest: runCodeInputDigest({ code: READ }),
  });

const withRules = (codeMode: ClaudeCodeMode.ClaudeCodeMode, rules: ClaudeRules | "unreadable") =>
  codeMode.rules.refresh(
    testThreadId,
    rules === "unreadable" ? Effect.fail("unreadable" as const) : Effect.succeed({ rules }),
  );

describe("claudeRunCodePreToolUse", () => {
  it.effect("all allow writes an approved parity grant and allows", () =>
    Effect.gen(function* () {
      const codeMode = yield* makeCodeMode({ current: undefined });
      yield* withRules(codeMode, []);
      const verdict = yield* ClaudeCodeMode.claudeRunCodePreToolUse(codeMode, call());
      assert.deepEqual(verdict, { _tag: "Allow" });
      assert.deepEqual(ClaudeCodeMode.claudeRunCodeHookOutput(verdict), {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      });
      const grant = yield* grantFor(codeMode);
      assert.strictEqual(grant?.stage, "approved");
      assert.strictEqual(grant?.source, "parity");
      // A background fetch re-checks against its own origin's launch row.
      const fetches =
        "await oni.fetch('http://localhost:5173/'); return await oni.fetch('https://api.example.com/x');";
      yield* ClaudeCodeMode.claudeRunCodePreToolUse(
        codeMode,
        call({ toolInput: { code: fetches }, toolUseId: "toolu_fetch" }),
      );
      const fetchGrant = yield* codeMode.grants.peek({
        threadId: testThreadId,
        toolUseId: "toolu_fetch",
        codeSha256: runCodeSha256({ code: fetches }),
        inputDigest: runCodeInputDigest({ code: fetches }),
      });
      assert.deepEqual(
        fetchGrant?.dispositions.map(({ op, origin }) => `${op} ${origin}`).toSorted(),
        ["oni.fetch.read http://localhost:5173", "oni.fetch.read https://api.example.com"],
      );
    }).pipe(Effect.provide(driverServicesLayer)),
  );

  it.effect("a Reject denies with its error and a deny entry denies, neither writing a grant", () =>
    Effect.gen(function* () {
      const forced: { current: Forced } = { current: "Reject" };
      const codeMode = yield* makeCodeMode(forced);
      yield* withRules(codeMode, []);
      const rejected = yield* ClaudeCodeMode.claudeRunCodePreToolUse(codeMode, call());
      assert.strictEqual(rejected._tag, "Deny");
      assert.deepInclude(ClaudeCodeMode.claudeRunCodeHookOutput(rejected), {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: rejected._tag === "Deny" ? rejected.reason : "",
        },
      });
      assert.strictEqual(
        rejected._tag === "Deny" ? decodeError(rejected.reason).reason : undefined,
        "analysis_failed",
      );
      forced.current = "Deny";
      const denied = yield* ClaudeCodeMode.claudeRunCodePreToolUse(codeMode, call());
      assert.strictEqual(denied._tag, "Deny");
      assert.isUndefined(yield* grantFor(codeMode));
      const undecodable = yield* ClaudeCodeMode.claudeRunCodePreToolUse(
        codeMode,
        call({ toolInput: { script: READ } }),
      );
      assert.strictEqual(
        undecodable._tag === "Deny" ? decodeError(undecodable.reason).reason : undefined,
        "decode_failed",
      );
    }).pipe(Effect.provide(driverServicesLayer)),
  );

  it.effect.each([
    { rules: [] as ClaudeRules, liveMode: "auto", defers: true },
    {
      rules: [{ behavior: "allow", rule: "mcp__onicode__run_code" }],
      liveMode: "auto",
      defers: false,
    },
    { rules: [{ behavior: "allow", rule: "mcp__onicode__*" }], liveMode: "auto", defers: false },
    { rules: [{ behavior: "allow", rule: "mcp__onicode" }], liveMode: "auto", defers: false },
    {
      rules: [{ behavior: "allow", rule: "mcp__onicode__run_code", notInEffect: true }],
      liveMode: "auto",
      defers: true,
    },
    {
      rules: [{ behavior: "ask", rule: "mcp__onicode__oni_thread_read" }],
      liveMode: "auto",
      defers: false,
    },
    { rules: "unreadable", liveMode: "auto", defers: false },
    { rules: [] as ClaudeRules, liveMode: "default", defers: false },
    // A native subagent may run under a mode of its own, where the CLI need not ask the classifier.
    { rules: [] as ClaudeRules, liveMode: "auto", agentId: "agent-1", defers: false },
  ] as const)(
    "an ask in $liveMode with rules $rules from agent $agentId defers to the classifier: $defers",
    ({ rules, liveMode, defers, ...rest }) =>
      Effect.gen(function* () {
        const codeMode = yield* makeCodeMode({ current: "Ask" });
        yield* withRules(codeMode, rules);
        const agentId = "agentId" in rest ? rest.agentId : undefined;
        const verdict = yield* ClaudeCodeMode.claudeRunCodePreToolUse(
          codeMode,
          call(agentId === undefined ? { liveMode } : { liveMode, agentId }),
        );
        const grant = yield* grantFor(codeMode);
        if (defers) {
          assert.deepEqual(ClaudeCodeMode.claudeRunCodeHookOutput(verdict), {});
          assert.strictEqual(grant?.stage, "provisional");
          assert.strictEqual(grant?.source, "auto");
        } else {
          assert.deepEqual(ClaudeCodeMode.claudeRunCodeHookOutput(verdict), {
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" },
          });
          assert.isUndefined(grant);
        }
      }).pipe(Effect.provide(driverServicesLayer)),
  );
});

describe("claudeRunCodeCanUseTool", () => {
  it.effect(
    "recomputes: allow upserts, deny removes, an answer replaces the provisional grant",
    () =>
      Effect.gen(function* () {
        const dispositions: Array<object> = [];
        const sink: FeatureMetrics.SentryMetricsApi = {
          count: (name, _value, { attributes }) => {
            if (name === "code_mode.disposition") dispositions.push(attributes);
          },
          distribution: () => undefined,
        };
        const forced: { current: Forced } = { current: "Ask" };
        const codeMode = yield* makeCodeMode(forced);
        yield* withRules(codeMode, []);
        yield* ClaudeCodeMode.claudeRunCodePreToolUse(codeMode, call()).pipe(
          Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
        );
        assert.strictEqual((yield* grantFor(codeMode))?.stage, "provisional");

        const asked = yield* ClaudeCodeMode.claudeRunCodeCanUseTool(codeMode, call()).pipe(
          Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
        );
        assert.strictEqual(asked._tag, "Ask");
        // One call, one disposition: canUseTool's second decision is not counted again.
        assert.strictEqual(dispositions.length, 1);
        if (asked._tag !== "Ask") return;
        yield* ClaudeCodeMode.claudeRunCodeAnswer(codeMode, call(), asked.decision, true);
        const approved = yield* grantFor(codeMode);
        assert.strictEqual(approved?.stage, "approved");
        assert.strictEqual(approved?.source, "user_card");
        yield* ClaudeCodeMode.claudeRunCodeAnswer(codeMode, call(), asked.decision, false);
        assert.isUndefined(yield* grantFor(codeMode));

        forced.current = undefined;
        assert.deepEqual(yield* ClaudeCodeMode.claudeRunCodeCanUseTool(codeMode, call()), {
          _tag: "Allow",
        });
        assert.strictEqual((yield* grantFor(codeMode))?.source, "parity");
        forced.current = "Deny";
        assert.strictEqual(
          (yield* ClaudeCodeMode.claudeRunCodeCanUseTool(codeMode, call()))._tag,
          "Deny",
        );
        assert.isUndefined(yield* grantFor(codeMode));
      }).pipe(Effect.provide(driverServicesLayer)),
  );
});

describe("Claude code-mode launch options", () => {
  it("never allow-lists run_code, so the hook and canUseTool always see it", () => {
    assert.notInclude(
      ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
    );
    assert.include(ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS, "mcp__onicode__oni_thread_read");
  });

  it.each([
    ["2.1.316", true],
    ["2.1.317", false],
    ["2.1.400 (Claude Code)", false],
    ["2.2.0", false],
    ["1.9.999", true],
    ["next", false],
    [null, false],
  ] as const)("a %s CLI is too old for run_code's guard: %s", (version, tooOld) => {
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
    assert.includeMembers(deny, [
      "Write(//c/state/code-mode-docs/b1/**)",
      "Edit(//state/spills/t/**)",
      "NotebookEdit(//private/state/spills/t/**)",
      "Write(//state/code-mode-mcp-docs/t/**)",
    ]);
    assert.strictEqual(deny.length, 15);
  });
});
