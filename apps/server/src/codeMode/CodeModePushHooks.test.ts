import { assert, describe, it } from "@effect/vitest";
import type { RuntimeMode } from "@onicode/contracts";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PullRequestPushTarget } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import { PullRequestForgeError } from "../mcp/toolkits/pullRequests/tools.ts";
import { antigravityRunCodePermission } from "../orchestration-v2/Adapters/AntigravityCodeMode.ts";
import {
  claudeRunCodeAnswer,
  claudeRunCodeCanUseTool,
  claudeRunCodePreToolUse,
  type ClaudeCodeMode,
} from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import type { ClaudeRuleCache } from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CodeModeBoundary from "./CodeModeBoundary.ts";
import { runCodeInputDigest, runCodeSha256 } from "./codeModeHash.ts";
import * as CodeModePushHooks from "./CodeModePushHooks.ts";
import { testStateLayer, testThreadId } from "./codeModeTestkit.ts";
import type { CodeModeDirs } from "./CodeModeDirs.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as HubExecControl from "./HubExecControl.ts";

const OWN = "/workspace/repo";
const SIBLING = "/workspace/sibling";

/** Heads by worktree ("" is the thread's own branch), and the hooks each cwd's push would run. */
const layerFor = (options: {
  readonly worktrees?: Readonly<Record<string, string>>;
  readonly hooks?: Readonly<Record<string, GitVcsDriver.PushHooks>>;
  /** `pull_request_create`'s rule for the thread: Full access, default mode, a permitted link. */
  readonly runsHooksUnasked?: boolean;
}) => {
  const worktrees = options.worktrees ?? { "": OWN };
  const resolved: Array<string | undefined> = [];
  const hooks = CodeModePushHooks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PullRequestPushTarget)({
          resolve: ({ head }) =>
            Effect.suspend(() => {
              resolved.push(head);
              const cwd = worktrees[head ?? ""];
              return cwd === undefined
                ? Effect.fail(new PullRequestForgeError({ detail: `No checkout has ${head}.` }))
                : Effect.succeed({
                    cwd,
                    branch: head ?? "main",
                    fullAccess: options.runsHooksUnasked ?? false,
                  });
            }),
          runsHooksUnasked: () => Effect.succeed(options.runsHooksUnasked ?? false),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          pushHooks: (cwd) => Effect.succeed(options.hooks?.[cwd] ?? null),
        }),
      ),
    ),
  );
  return {
    resolved,
    layer: Layer.mergeAll(
      CodeModeBoundary.layer.pipe(
        Layer.provideMerge(hooks),
        Layer.provide(testStateLayer),
        Layer.provide(HubExecControl.layer),
      ),
      CodeModeGrants.layer,
    ),
  };
};

const huskyAt = (cwd: string, digest: string): GitVcsDriver.PushHooks => ({
  files: [`${cwd}/.husky/pre-push`],
  commands: [],
  digest,
});

const input = (
  code: string,
  options: {
    readonly provider?: "claude" | "antigravity";
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: "default" | "plan";
  } = {},
): CodeModeBoundary.BoundaryInput => ({
  threadId: testThreadId,
  provider: options.provider ?? "claude",
  input: { code },
  policy: {
    runtimeMode: options.runtimeMode ?? "approval-required",
    interactionMode: options.interactionMode ?? "default",
    cwd: OWN,
  },
  liveMode: options.interactionMode === "plan" ? "plan" : "default",
  rules: [],
  writesEnabled: true,
});

const decide = (boundaryInput: CodeModeBoundary.BoundaryInput) =>
  CodeModeBoundary.CodeModeBoundary.use((boundary) => boundary.decide(boundaryInput));

const OWN_AND_SIBLING = [
  `await oni.pullRequests.create({ title: "a", body: "a" });`,
  `await oni.pullRequests.create({ head: "feature/sibling", title: "b", body: "b" });`,
].join("\n");
const DYNAMIC_HEAD = `let head = "x";\nawait oni.pullRequests.create({ head, title: "t", body: "b" });`;

const claudeCodeMode = Effect.gen(function* () {
  const boundary = yield* CodeModeBoundary.CodeModeBoundary;
  const grants = yield* CodeModeGrants.CodeModeGrants;
  return {
    cliVersion: Effect.undefined,
    boundary,
    grants,
    hub: {} as HubExecControl.HubExecControl["Service"],
    rules: { get: () => [], managedOnly: () => false } as unknown as ClaudeRuleCache["Service"],
    dirs: {} as CodeModeDirs["Service"],
  } satisfies ClaudeCodeMode;
});

const claudeCall = (code: string, interactionMode: "default" | "plan" = "default") => {
  const boundaryInput = input(code, { interactionMode });
  return {
    threadId: testThreadId,
    policy: boundaryInput.policy as never,
    liveMode: boundaryInput.liveMode,
    toolInput: { code },
    toolUseId: "toolu_push",
  };
};

describe("CodeModePushHooks", () => {
  it.effect(
    "a sibling worktree's head pushes from its own cwd, and both cwds share one card",
    () => {
      const { layer, resolved } = layerFor({
        worktrees: { "": OWN, "feature/sibling": SIBLING },
        hooks: { [OWN]: huskyAt(OWN, "own-digest"), [SIBLING]: huskyAt(SIBLING, "sib-digest") },
      });
      return Effect.gen(function* () {
        // Plan asks about every write, so Claude shows its card.
        const decision = yield* decide(input(OWN_AND_SIBLING, { interactionMode: "plan" }));
        assert.strictEqual(decision._tag, "Ask");
        assert.deepStrictEqual(resolved.toSorted(), ["feature/sibling", undefined].toSorted());
        assert.deepStrictEqual(decision.pushHooksByCwd, {
          [OWN]: { branch: "main", files: [".husky/pre-push"], commands: [] },
          [SIBLING]: { branch: "feature/sibling", files: [".husky/pre-push"], commands: [] },
        });
        assert.deepStrictEqual(decision.pushDigests, {
          [OWN]: "own-digest",
          [SIBLING]: "sib-digest",
        });
        const card = (yield* CodeModeBoundary.CodeModeBoundary).card(decision);
        assert.deepStrictEqual(card.pushHooksByCwd, decision.pushHooksByCwd);
        assert.include(
          card.prompt,
          `- ${OWN}: Push main and run this repository's hook file .husky/pre-push (contents own-dige)?`,
        );
        assert.include(card.prompt, `- ${SIBLING}: Push feature/sibling`);

        // Approving the card writes both digests into the grant the entry reads.
        const codeMode = yield* claudeCodeMode;
        const call = claudeCall(OWN_AND_SIBLING, "plan");
        const verdict = yield* claudeRunCodeCanUseTool(codeMode, call);
        assert.strictEqual(verdict._tag, "Ask");
        if (verdict._tag !== "Ask") return;
        yield* claudeRunCodeAnswer(codeMode, call, verdict.decision, true);
        const grant = yield* codeMode.grants.peek({
          threadId: testThreadId,
          toolUseId: call.toolUseId,
          codeSha256: runCodeSha256({ code: OWN_AND_SIBLING }),
          inputDigest: runCodeInputDigest({ code: OWN_AND_SIBLING }),
        });
        assert.deepStrictEqual(grant?.approvedPushDigests, decision.pushDigests);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a head that is not a constant, or that no checkout has, rejects before any card",
    () => {
      const { layer, resolved } = layerFor({ hooks: { [OWN]: huskyAt(OWN, "d") } });
      return Effect.gen(function* () {
        const dynamic = yield* decide(input(DYNAMIC_HEAD));
        assert.strictEqual(dynamic._tag, "Reject");
        assert.deepInclude(dynamic.error, {
          code: "permission_denied",
          reason: "push_target_unresolved",
          hint: "Pass a literal head branch name.",
        });
        assert.deepStrictEqual(resolved, []);

        const unknown = yield* decide(
          input(`await oni.pullRequests.create({ head: "gone", title: "t", body: "b" });`),
        );
        assert.strictEqual(unknown.error?.reason, "push_target_unresolved");
        assert.deepStrictEqual(unknown.error?.data, { head: "gone" });

        // Claude's hook denies it with that error and writes no grant.
        const codeMode = yield* claudeCodeMode;
        const verdict = yield* claudeRunCodePreToolUse(codeMode, claudeCall(DYNAMIC_HEAD));
        assert.strictEqual(verdict._tag, "Deny");
        assert.include(verdict._tag === "Deny" ? verdict.reason : "", "push_target_unresolved");
        const grant = yield* codeMode.grants.peek({
          threadId: testThreadId,
          toolUseId: "toolu_push",
          codeSha256: runCodeSha256({ code: DYNAMIC_HEAD }),
          inputDigest: runCodeInputDigest({ code: DYNAMIC_HEAD }),
        });
        assert.isUndefined(grant);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "agy in auto-accept-edits: hooks turn an allowed script into a card that shows them",
    () => {
      const code = `await oni.pullRequests.create({ title: "t", body: "b" });`;
      const agy = input(code, { provider: "antigravity", runtimeMode: "auto-accept-edits" });
      return Effect.gen(function* () {
        const without = yield* decide(agy).pipe(Effect.provide(layerFor({}).layer));
        assert.strictEqual(without._tag, "Allow");
        assert.isUndefined(without.pushHooksByCwd);

        const { layer } = layerFor({ hooks: { [OWN]: huskyAt(OWN, "agy-digest") } });
        yield* Effect.gen(function* () {
          const decision = yield* decide(agy);
          assert.strictEqual(decision._tag, "Ask");
          assert.deepStrictEqual(Object.keys(decision.pushHooksByCwd ?? {}), [OWN]);

          // Accepting agy's card writes the digest; the request never elicits.
          const boundary = yield* CodeModeBoundary.CodeModeBoundary;
          const grants = yield* CodeModeGrants.CodeModeGrants;
          const cards: Array<{ readonly name: string; readonly outcome: unknown }> = [];
          const sink: FeatureMetrics.SentryMetricsApi = {
            count: (name, _value, { attributes }) =>
              name === "code_mode.approval" && cards.push({ name, outcome: attributes.outcome }),
            distribution: (name, _value, { attributes }) =>
              cards.push({ name, outcome: attributes.outcome }),
          };
          const permission = yield* antigravityRunCodePermission(
            { boundary, grants, liveSessionMode: () => Effect.succeed("auto-accept-edits") },
            {
              threadId: testThreadId,
              policy: agy.policy as never,
              request: {
                sessionId: "session-1",
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                toolCall: {
                  toolCallId: "call-run-code",
                  kind: "other",
                  title: "Run mcp_onicode_onicode_run_code?",
                  rawInput: { code },
                },
              },
            },
          ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
          assert.strictEqual(permission._tag, "Ask");
          if (permission._tag !== "Ask") return;
          assert.deepStrictEqual(permission.card.pushHooksByCwd, decision.pushHooksByCwd);
          yield* permission
            .onDecision("accept")
            .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
          assert.deepStrictEqual(cards, [
            { name: "code_mode.approval", outcome: "asked" },
            { name: "code_mode.approval", outcome: "approved" },
            { name: "code_mode.approval.wait", outcome: "approved" },
          ]);
          const grant = yield* grants.peek({
            threadId: testThreadId,
            codeSha256: runCodeSha256({ code }),
            inputDigest: runCodeInputDigest({ code }),
          });
          assert.deepStrictEqual(grant?.approvedPushDigests, { [OWN]: "agy-digest" });
          // Cancel, or a wait that ended unanswered, is not a decline.
          yield* permission
            .onDecision("cancel")
            .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
          assert.deepStrictEqual(cards.slice(3), [
            { name: "code_mode.approval", outcome: "cancelled" },
            { name: "code_mode.approval.wait", outcome: "cancelled" },
          ]);
        }).pipe(Effect.provide(layer));
      });
    },
  );

  it.effect(
    "a Full access thread whose own commands still ask, as a linked agent's, shows the hooks",
    () => {
      const code = `await oni.pullRequests.create({ title: "t", body: "b" });`;
      const { layer } = layerFor({ hooks: { [OWN]: huskyAt(OWN, "d") }, runsHooksUnasked: false });
      return Effect.gen(function* () {
        // Claude allows the script and its entry asks about the hooks; agy shows them on its card.
        const claude = yield* decide(input(code, { runtimeMode: "full-access" }));
        assert.deepStrictEqual(Object.keys(claude.pushHooksByCwd ?? {}), [OWN]);
        const codeMode = yield* claudeCodeMode;
        const agy = yield* antigravityRunCodePermission(
          {
            boundary: codeMode.boundary,
            grants: codeMode.grants,
            liveSessionMode: () => Effect.succeed("default"),
          },
          {
            threadId: testThreadId,
            policy: input(code, { provider: "antigravity", runtimeMode: "full-access" })
              .policy as never,
            request: {
              sessionId: "session-1",
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
              toolCall: {
                toolCallId: "call-run-code",
                kind: "other",
                title: "Run mcp_onicode_onicode_run_code?",
                rawInput: { code },
              },
            },
          },
        );
        assert.strictEqual(agy._tag, "Ask");
        if (agy._tag === "Ask") {
          assert.deepStrictEqual(Object.keys(agy.card.pushHooksByCwd ?? {}), [OWN]);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("where the direct call runs the hooks unasked, a script resolves nothing", () => {
    const { layer, resolved } = layerFor({
      hooks: { [OWN]: huskyAt(OWN, "d") },
      runsHooksUnasked: true,
    });
    return Effect.gen(function* () {
      const full = yield* decide(input(DYNAMIC_HEAD, { runtimeMode: "full-access" }));
      assert.notStrictEqual(full._tag, "Reject");
      assert.isUndefined(full.pushHooksByCwd);
      assert.deepStrictEqual(resolved, []);
    }).pipe(Effect.provide(layer));
  });
});
