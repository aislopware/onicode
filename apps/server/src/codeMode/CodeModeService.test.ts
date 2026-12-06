import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ExecId,
  MemoryScopeId,
  oniError,
  type OniError,
  ProviderDriverKind,
  ProviderInstanceId,
  RunCodeEnvelope,
  RunId,
} from "@onicode/contracts";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpClientInput from "../mcp/McpClientInput.ts";
import type { McpCapability, McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { PushHooksPolicy } from "../mcp/PushHooksPolicy.ts";
import { PullRequestPushTarget } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ClaudeRuleCache } from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { MemoryService, type MemoryWriteRef } from "../memory/MemoryService.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CodeModeBoundary from "./CodeModeBoundary.ts";
import * as CodeExecRecorder from "./CodeExecRecorder.ts";
import * as CodeModeBreakers from "./CodeModeBreakers.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import { type RunCodeResolved, runCodeInputDigest, runCodeSha256 } from "./codeModeHash.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import * as CodeModePushHooks from "./CodeModePushHooks.ts";
import * as CodeModeService from "./CodeModeService.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import {
  noPushHooksLayer,
  emptyHydration,
  permissiveHubPolicyLayer,
  testOp,
  testRegistryLayer,
  testScope,
  testStateLayer,
  testThreadId,
} from "./codeModeTestkit.ts";
import { CodeModeStateStore, type CommitInput, type Hydration } from "./CodeModeStateStore.ts";
import * as CodeModeTypeCheck from "./CodeModeTypeCheck.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";
import * as CodeModeWorkers from "./CodeModeWorkers.ts";
import { HubApprovalRegistry, type HubScriptAsk } from "./HubApprovalRegistry.ts";
import * as HubExecControl from "./HubExecControl.ts";

const READ = "return await oni.threads.read({ threadId: 't' });";

/** Collects what code mode sends to Sentry's metrics. */
const metricSink = () => {
  const sent: Array<{ readonly name: string; readonly attributes: object }> = [];
  const api: FeatureMetrics.SentryMetricsApi = {
    count: (name, _value, { attributes }) => sent.push({ name, attributes }),
    distribution: (name, _value, { attributes }) => sent.push({ name, attributes }),
  };
  return {
    provide: Effect.provideService(FeatureMetrics.FeatureMetricSink, api),
    named: (name: string) =>
      sent.filter((metric) => metric.name === name).map((metric) => metric.attributes),
  };
};
const decodeEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(RunCodeEnvelope));

interface Setup {
  readonly driver?: "claudeAgent" | "antigravity" | "codex";
  readonly runtimeMode?: "full-access" | "approval-required" | "auto" | "auto-accept-edits";
  readonly interactionMode?: "default" | "plan";
  /** What the person answers on Onicode's own card for a tier-2 script, or when they do. */
  readonly scriptAnswer?: "accept" | "decline" | Deferred.Deferred<"accept" | "decline">;
  readonly liveMode?: string;
  readonly activeRun?: boolean;
  /** The memory notes each exec saved. */
  readonly memoryWrites?: ReadonlyArray<MemoryWriteRef>;
  /** A Stop ends the run while the script is type-checked. */
  readonly stopDuringCheck?: boolean;
  readonly typeError?: OniError;
  readonly read?: Effect.Effect<unknown>;
  /** The hooks a push from each cwd would run; the thread pushes from `/workspace`. */
  readonly pushHooks?: Readonly<Record<string, GitVcsDriver.PushHooks>>;
  /** `pull_request_create`'s rule; a linked agent's thread in Full access still asks. */
  readonly runsHooksUnasked?: boolean;
  /** Runs while the script type-checks: what happens between the grant's peek and its use. */
  readonly duringCheck?: { current: Effect.Effect<void> };
  /** The thread's saved state as `hydrate` returns it; tests move it between card and entry. */
  readonly hydration?: { current: Hydration };
}

const setup = (options: Setup = {}) => {
  const recorded: Array<unknown> = [];
  const cards: Array<HubScriptAsk> = [];
  const asked = Deferred.makeUnsafe<void>();
  let pushes = 0;
  let checks = 0;
  const execRecords: Array<string> = [];
  const ended = Deferred.makeUnsafe<CodeExecRecorder.CodeExecEnd>();
  const recorder = Layer.succeed(
    CodeExecRecorder.CodeExecRecorder,
    CodeExecRecorder.CodeExecRecorder.of({
      started: (input) =>
        Effect.sync(() => {
          execRecords.push(input.queued ? "queued" : "started");
        }),
      progress: Effect.fn("test.progress")(function* () {}),
      ended: Effect.fn("test.ended")(function* (_execId, end) {
        execRecords.push(end.status);
        yield* Deferred.succeed(ended, end);
      }),
      forget: Effect.fn("test.forget")(function* () {}),
    }),
  );
  const ops = [
    testOp("oni.threads.read", () => options.read ?? Effect.succeed({ title: "T" })),
    // Reports the push-hook policy it ran under.
    testOp("oni.pullRequests.create", () =>
      Effect.gen(function* () {
        pushes += 1;
        return yield* PushHooksPolicy;
      }),
    ),
  ];
  const commits: Array<CommitInput> = [];
  const hydrated =
    options.hydration === undefined
      ? testStateLayer
      : Layer.mergeAll(
          testStateLayer,
          Layer.mock(CodeModeStateStore)({
            hydrate: () => Effect.sync(() => options.hydration!.current),
            commit: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return {
                  saved: input.values.flatMap((value) =>
                    value.kind === "final" ? [value.name] : [],
                  ),
                  notPersisted: input.notPersisted,
                  conflicts: [],
                };
              }),
          }),
        );
  const state = CodeModeBoundary.layer.pipe(
    Layer.provide(HubExecControl.layer),
    Layer.provideMerge(hydrated),
    Layer.provideMerge(
      options.pushHooks === undefined
        ? noPushHooksLayer
        : CodeModePushHooks.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(PullRequestPushTarget)({
                  resolve: ({ head }) =>
                    Effect.succeed({
                      cwd: "/workspace",
                      branch: head ?? "main",
                      fullAccess: options.runsHooksUnasked ?? false,
                    }),
                  runsHooksUnasked: () => Effect.succeed(options.runsHooksUnasked ?? false),
                }),
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  pushHooks: (cwd) => Effect.succeed(options.pushHooks?.[cwd] ?? null),
                }),
              ),
            ),
          ),
    ),
  );
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-service" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        testRegistryLayer(ops),
        permissiveHubPolicyLayer,
        CodeModeLanes.layer,
        CodeModeBreakers.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer)),
  );
  const runtime = Layer.mergeAll(
    Layer.mergeAll(CodeModeWorkers.layer, CodeModeExecLauncher.layer).pipe(
      Layer.provideMerge(interpreter),
      Layer.provideMerge(CodeModeVmRunner.layerInProcessWith(ops.map((op) => op.op))),
      Layer.provideMerge(HubExecControl.layer),
      Layer.provide(recorder),
    ),
    state,
    CodeModeManifestAnalyser.layer,
    CodeModeGrants.layer,
  ).pipe(Layer.provideMerge(base));
  const runtimeMode = options.runtimeMode ?? "full-access";
  let active = options.activeRun ?? true;
  const mocks = Layer.mergeAll(
    Layer.mock(ProjectionStoreV2)({
      getThreadShell: () =>
        Effect.sync(
          () =>
            ({
              activeRunId: active ? RunId.make("run-1") : null,
              archivedAt: null,
              deletedAt: null,
            }) as never,
        ),
      getThread: () => Effect.succeed({ modelSelection: {} } as never),
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
    }),
    Layer.mock(ProviderInstanceRegistry)({
      getInstance: (instanceId) =>
        Effect.succeed({
          instanceId,
          driverKind: ProviderDriverKind.make(options.driver ?? "claudeAgent"),
          snapshot: { getSnapshot: Effect.succeed({ version: "1.2.3" }) },
        } as never),
    }),
    Layer.mock(RuntimePolicyV2)({
      resolve: () =>
        Effect.succeed({
          runtimeMode,
          interactionMode: options.interactionMode ?? "default",
          cwd: "/workspace",
        } as const),
    }),
    Layer.mock(ClaudeRuleCache)({ get: () => [], managedOnly: () => false }),
    Layer.mock(MemoryService)({
      takeExecWrites: () => Effect.succeed(options.memoryWrites ?? []),
    }),
    Layer.mock(McpProviderSessions)({
      read: () => Effect.undefined,
      liveSessionMode: () => Effect.succeed(options.liveMode),
      recordRunCodeImages: (_threadId, key, images) =>
        Effect.sync(() => recorded.push({ key, images })),
    }),
    Layer.mock(HubApprovalRegistry)({
      askScript: (input) =>
        Effect.gen(function* () {
          cards.push(input);
          yield* Deferred.succeed(asked, undefined);
          const answer = options.scriptAnswer ?? "cancel";
          return typeof answer === "string" ? answer : yield* Deferred.await(answer);
        }),
    }),
    Layer.mock(CodeModeTypeCheck.CodeModeTypeCheck)({
      check: () =>
        Effect.suspend(() => {
          checks += 1;
          if (options.stopDuringCheck === true) active = false;
          return Effect.andThen(
            options.duringCheck?.current ?? Effect.void,
            options.typeError === undefined ? Effect.void : Effect.fail(options.typeError),
          );
        }),
    }),
  );
  const layer = CodeModeService.layer.pipe(Layer.provideMerge(runtime), Layer.provideMerge(mocks));
  return {
    layer,
    recorded,
    cards,
    asked,
    pushes: () => pushes,
    checks: () => checks,
    execRecords,
    ended,
    commits,
  };
};

const scopeWith = (
  capabilities: ReadonlyArray<McpCapability> = ["code-mode"],
  instance = "claude",
): McpThreadInvocationScope => ({
  ...testScope,
  capabilities: new Set(capabilities),
  thread: { ...testScope.thread!, providerInstanceId: ProviderInstanceId.make(instance) },
});

const run = (code: string, scope = scopeWith(), toolUseId?: string) =>
  CodeModeService.CodeModeService.use((service) =>
    service.run({ code }, scope, toolUseId === undefined ? {} : { toolUseId }),
  ).pipe(Effect.map(envelopeOf));

const envelopeOf = (result: McpSchema.CallToolResult) => {
  assert.isFalse(result.isError);
  const first = result.content[0];
  assert.strictEqual(first?.type, "text");
  return decodeEnvelope(first?.type === "text" ? first.text : "");
};

const errorOf = (envelope: RunCodeEnvelope) => {
  assert.isFalse(envelope.ok);
  return envelope.ok ? undefined : envelope.error;
};

const putGrant = (
  code: string,
  toolUseId: string,
  manifestDigest?: string,
  background?: true,
  resolved?: RunCodeResolved,
) =>
  Effect.gen(function* () {
    const grants = yield* CodeModeGrants.CodeModeGrants;
    const input = background === undefined ? { code } : { code, background };
    yield* grants.put({
      threadId: testThreadId,
      toolUseId,
      inputDigest: runCodeInputDigest(input, resolved),
      codeSha256: runCodeSha256(input),
      stage: "approved",
      source: "user_card",
      approvedPushDigests: {},
      manifestDigest:
        manifestDigest ?? CodeModeBoundary.expansionDigest([{ op: "oni.threads.read" }]),
      dispositions: [{ op: "oni.threads.read", disposition: "allow" }],
    });
    return { grants, input };
  });

const savedRows = (sha: string): Hydration => ({
  ...emptyHydration,
  base: { commitSeq: 1, hydrated: { rows: sha } },
  values: [
    {
      name: "rows",
      execId: ExecId.make("exec-0"),
      blobSha256: sha,
      type: "Array",
      bytes: new TextEncoder().encode("[1,2]"),
    },
  ],
});
const rowsDigest = (sha: string): RunCodeResolved => ({
  hydrated: [{ name: "rows", kind: "value", sha }],
});

it.each([
  ["oni.threads.read", "threads"],
  ["browser.page.click", "browser"],
  ["device.command.home", "device"],
  ["computer.tools.screenshot", "computer"],
  ["mcp.linear.list_issues", "mcp"],
  ["oni", undefined],
])("op %s counts under namespace %s", (op, namespace) => {
  assert.strictEqual(CodeModeService.opNamespace(op), namespace);
});

describe("CodeModeService.run", () => {
  it.effect(
    "saved values hydrate, the run commits its finals and the envelope reports both",
    () => {
      const hydration = { current: savedRows("sha-a") };
      const { layer, commits } = setup({ hydration });
      const code = "const doubled = rows.map((x) => x * 2);\nreturn doubled.length;";
      return Effect.gen(function* () {
        yield* putGrant(
          code,
          "toolu_s",
          CodeModeBoundary.expansionDigest([]),
          undefined,
          rowsDigest("sha-a"),
        );
        const envelope = yield* run(code, scopeWith(), "toolu_s");
        assert.isTrue(envelope.ok, JSON.stringify(envelope.error));
        assert.strictEqual(envelope.text, "2");
        assert.deepEqual(envelope.state, {
          hydrated: { rows: ExecId.make("exec-0") },
          saved: ["doubled", "rows"],
          notPersisted: {},
        });
        assert.lengthOf(commits, 1);
        assert.deepEqual(commits[0]!.base, { commitSeq: 1, hydrated: { rows: "sha-a" } });
        assert.deepEqual(
          commits[0]!.values.map((value) => [
            value.name,
            value.kind,
            new TextDecoder().decode(value.bytes),
          ]),
          [
            ["doubled", "final", "[2,4]"],
            ["rows", "final", "[1,2]"],
          ],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("state that moved after the card is state_changed, and nothing runs", () => {
    const hydration = { current: savedRows("sha-a") };
    const { layer, commits } = setup({ hydration });
    const code = "return rows.length;";
    return Effect.gen(function* () {
      yield* putGrant(
        code,
        "toolu_m",
        CodeModeBoundary.expansionDigest([]),
        undefined,
        rowsDigest("sha-a"),
      );
      hydration.current = savedRows("sha-b");
      const error = errorOf(yield* run(code, scopeWith(), "toolu_m"));
      assert.strictEqual(error?.code, "conflict");
      assert.strictEqual(error?.reason, "state_changed");
      assert.lengthOf(commits, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a Claude grant runs once, only for its call id: the value and saved notes come back and the grant is consumed",
    () => {
      const { layer } = setup({
        memoryWrites: [
          { scope: MemoryScopeId.make("global"), name: "terse", created: true },
          { scope: MemoryScopeId.make("global"), name: "ci", created: false, revisionId: "r-1" },
        ],
      });
      return Effect.gen(function* () {
        const { grants, input } = yield* putGrant(READ, "toolu_1");
        const unbound = errorOf(yield* run(READ, scopeWith()));
        assert.strictEqual(unbound?.reason, "approval_required");
        const envelope = yield* run(READ, scopeWith(), "toolu_1");
        assert.isTrue(envelope.ok);
        assert.strictEqual(envelope.ok ? envelope.text : undefined, '{\n  "title": "T"\n}');
        assert.deepStrictEqual(envelope.memory, [
          { scope: MemoryScopeId.make("global"), name: "terse" },
          { scope: MemoryScopeId.make("global"), name: "ci", revisionId: "r-1" },
        ]);
        const left = yield* grants.peek({
          threadId: testThreadId,
          toolUseId: "toolu_1",
          codeSha256: runCodeSha256(input),
          inputDigest: runCodeInputDigest(input),
        });
        assert.isUndefined(left);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a grant spent or withdrawn while the script was prepared runs nothing", () => {
    let reads = 0;
    const duringCheck = { current: Effect.void };
    const { layer } = setup({
      duringCheck,
      read: Effect.sync(() => {
        reads += 1;
        return { title: "T" };
      }),
    });
    return Effect.gen(function* () {
      const { grants, input } = yield* putGrant(READ, "toolu_spent");
      const key = {
        threadId: testThreadId,
        toolUseId: "toolu_spent",
        codeSha256: runCodeSha256(input),
        inputDigest: runCodeInputDigest(input),
      };
      const meanwhile: ReadonlyArray<Effect.Effect<void>> = [
        grants.consume(key).pipe(Effect.orDie, Effect.asVoid),
        grants.endTurn(testThreadId),
      ];
      for (const effect of meanwhile) {
        yield* putGrant(READ, "toolu_spent");
        duringCheck.current = effect;
        const error = errorOf(yield* run(READ, scopeWith(), "toolu_spent"));
        assert.strictEqual(error?.reason, "approval_required");
      }
      assert.strictEqual(reads, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a background script answers running at once; its end is recorded, not replied", () => {
    const { layer, execRecords, ended } = setup();
    const metrics = metricSink();
    return Effect.gen(function* () {
      yield* putGrant(READ, "toolu_bg", undefined, true);
      const envelope = yield* CodeModeService.CodeModeService.use((service) =>
        service.run({ code: READ, background: true }, scopeWith(), { toolUseId: "toolu_bg" }),
      ).pipe(Effect.map(envelopeOf));
      assert.deepEqual(envelope, { ok: true, execId: envelope.execId, status: "running" });
      const end = yield* Deferred.await(ended);
      assert.strictEqual(end.status, "completed");
      assert.strictEqual(end.envelope?.text, '{\n  "title": "T"\n}');
      assert.deepEqual(execRecords, ["started", "completed"]);
      assert.deepStrictEqual(metrics.named("code_mode.run"), [
        { provider: "claudeAgent", runtimeMode: "full-access", outcome: "background" },
      ]);
      // The call answered at once; the script's own duration is sampled when it ends.
      assert.deepStrictEqual(metrics.named("code_mode.run.duration"), [
        { provider: "claudeAgent", outcome: "ok" },
      ]);
      assert.deepStrictEqual(metrics.named("code_mode.op"), [
        { namespace: "threads", outcome: "ok" },
      ]);
    }).pipe(Effect.provide(layer), metrics.provide);
  });

  it.effect("a grant whose expansion changed is a manifest_mismatch and nothing runs", () => {
    let reads = 0;
    const { layer } = setup({ read: Effect.sync(() => (reads += 1)) });
    return Effect.gen(function* () {
      yield* putGrant(READ, "toolu_2", "other-digest");
      const error = errorOf(yield* run(READ, scopeWith(), "toolu_2"));
      assert.strictEqual(error?.code, "internal");
      assert.strictEqual(error?.reason, "manifest_mismatch");
      assert.strictEqual(reads, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a type error fails before the VM and leaves the grant for a retry", () => {
    const typeError = oniError("invalid_arguments", "bad", {
      reason: "type_error",
      tool: "run_code",
    });
    const { layer } = setup({ typeError });
    const metrics = metricSink();
    return Effect.gen(function* () {
      const { grants, input } = yield* putGrant(READ, "toolu_3");
      const error = errorOf(yield* run(READ, scopeWith(), "toolu_3"));
      assert.strictEqual(error?.reason, "type_error");
      yield* run(READ, scopeWith(), "toolu_3");
      const failed = {
        provider: "claudeAgent",
        runtimeMode: "full-access",
        outcome: "typecheck_error",
        errorCode: "invalid_arguments",
        reason: "type_error",
      };
      assert.deepStrictEqual(metrics.named("code_mode.run"), [failed, failed]);
      assert.deepStrictEqual(metrics.named("code_mode.retry"), [
        { provider: "claudeAgent", previous: "typecheck_error" },
      ]);
      const left = yield* grants.peek({
        threadId: testThreadId,
        toolUseId: "toolu_3",
        codeSha256: runCodeSha256(input),
        inputDigest: runCodeInputDigest(input),
      });
      assert.isDefined(left);
    }).pipe(Effect.provide(layer), metrics.provide);
  });

  it.effect("grant-less Claude needs approval, even for a script the boundary allows", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const error = errorOf(yield* run(READ));
      assert.strictEqual(error?.code, "permission_denied");
      assert.strictEqual(error?.reason, "approval_required");
    }).pipe(Effect.provide(layer));
  });

  it.effect("off and a thread with no run never reach the boundary", () =>
    Effect.gen(function* () {
      const off = setup();
      const noCapability = errorOf(yield* run(READ, scopeWith([])).pipe(Effect.provide(off.layer)));
      assert.strictEqual(noCapability?.reason, "code_mode_off");

      const idle = setup({ activeRun: false });
      const stopped = errorOf(yield* run(READ).pipe(Effect.provide(idle.layer)));
      assert.strictEqual(stopped?.code, "unavailable");
      assert.strictEqual(stopped?.reason, "stopped");
    }),
  );

  it.effect("tier 2 decides at entry from the runtime mode and asks on Onicode's own card", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      const WRITE = `return await oni.pullRequests.create({ title: "t", body: "b" });`;

      const read = setup({ driver: "codex", runtimeMode: "approval-required" });
      assert.isTrue((yield* run(READ, scope).pipe(Effect.provide(read.layer))).ok);
      assert.deepEqual(read.cards, []);

      const auto = setup({ driver: "codex", runtimeMode: "auto" });
      assert.isTrue((yield* run(WRITE, scope).pipe(Effect.provide(auto.layer))).ok);
      assert.deepEqual([auto.cards.length, auto.pushes()], [0, 1]);

      const approved = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: "accept",
      });
      const approvedMetrics = metricSink();
      assert.isTrue(
        (yield* run(WRITE, scope).pipe(Effect.provide(approved.layer), approvedMetrics.provide)).ok,
      );
      assert.deepStrictEqual(approvedMetrics.named("code_mode.disposition"), [
        { provider: "codex", runtimeMode: "approval-required", disposition: "ask" },
      ]);
      assert.deepStrictEqual(approvedMetrics.named("code_mode.approval"), [
        { provider: "codex", kind: "script", outcome: "asked" },
        { provider: "codex", kind: "script", outcome: "approved" },
      ]);
      assert.deepStrictEqual(approvedMetrics.named("code_mode.run"), [
        { provider: "codex", runtimeMode: "approval-required", outcome: "ok" },
      ]);
      assert.deepStrictEqual(approvedMetrics.named("code_mode.run.result_bytes"), [
        { provider: "codex", spilled: false },
      ]);
      assert.deepEqual([approved.pushes(), approved.checks()], [1, 1]);
      assert.strictEqual(approved.cards[0]?.card.codeMode?.script, WRITE);
      assert.deepEqual(
        approved.cards[0]?.card.codeMode?.manifest.map((entry) => entry.disposition),
        ["ask"],
      );

      const declined = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: "decline",
      });
      const declinedMetrics = metricSink();
      const refused = errorOf(
        yield* run(WRITE, scope).pipe(Effect.provide(declined.layer), declinedMetrics.provide),
      );
      assert.deepEqual([refused?.code, refused?.reason], ["permission_denied", "declined"]);
      assert.deepStrictEqual(declinedMetrics.named("code_mode.approval.wait"), [
        { provider: "codex", kind: "script", outcome: "declined" },
      ]);
      assert.deepStrictEqual(declinedMetrics.named("code_mode.run"), [
        {
          provider: "codex",
          runtimeMode: "approval-required",
          outcome: "declined",
          errorCode: "permission_denied",
          reason: "declined",
        },
      ]);
      // Nothing is fetched or checked for a script the person turned down.
      assert.deepEqual([declined.pushes(), declined.checks()], [0, 0]);

      const plan = setup({
        driver: "codex",
        runtimeMode: "full-access",
        interactionMode: "plan",
      });
      const denied = errorOf(yield* run(WRITE, scope).pipe(Effect.provide(plan.layer)));
      assert.strictEqual(denied?.code, "permission_denied");
      assert.deepEqual([plan.cards.length, plan.pushes()], [0, 0]);
    }),
  );

  it.effect("tier 2 detaches at 45 s, card wait included, and runs a script approved after", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      const started = yield* Deferred.make<void>();
      const slow = setup({
        driver: "codex",
        read: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.sleep("20 seconds")),
          Effect.as({ title: "T" }),
        ),
      });
      const replied = yield* run(READ, scope).pipe(Effect.provide(slow.layer), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("20 seconds");
      const envelope = yield* Fiber.join(replied);
      assert.deepEqual([envelope.detached, envelope.text], [undefined, '{\n  "title": "T"\n}']);

      const answer = yield* Deferred.make<"accept" | "decline">();
      const late = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: answer,
      });
      yield* Effect.gen(function* () {
        const WRITE = `return await oni.pullRequests.create({ title: "t", body: "b" });`;
        const detached = yield* run(WRITE, scope).pipe(Effect.forkChild);
        yield* Deferred.await(late.asked);
        yield* TestClock.adjust("45 seconds");
        const reply = yield* Fiber.join(detached);
        assert.deepEqual([reply.ok, reply.detached, late.pushes()], [true, true, 0]);
        yield* Deferred.succeed(answer, "accept");
        const end = yield* Deferred.await(late.ended);
        assert.deepEqual([end.status, late.pushes()], ["completed", 1]);
      }).pipe(Effect.provide(late.layer));
    }),
  );

  it.effect("a Stop while the script is prepared launches nothing", () => {
    const { layer, execRecords } = setup({ stopDuringCheck: true });
    return Effect.gen(function* () {
      yield* putGrant(READ, "toolu_stopped", undefined, true);
      const envelope = yield* CodeModeService.CodeModeService.use((service) =>
        service.run({ code: READ, background: true }, scopeWith(), { toolUseId: "toolu_stopped" }),
      ).pipe(Effect.map(envelopeOf));
      assert.strictEqual(errorOf(envelope)?.reason, "stopped");
      assert.isFalse(
        yield* HubExecControl.HubExecControl.use((hub) => hub.hasActiveExec(testThreadId)),
      );
      assert.deepEqual(execRecords, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a script the boundary rejects returns its error", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const error = errorOf(yield* run("eval('x');"));
      assert.strictEqual(error?.reason, "manifest_rejected");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "agy runs a grant-less Allow only in live auto, not in the default auto degraded to",
    () =>
      Effect.gen(function* () {
        const scope = scopeWith(["code-mode"], "antigravity");
        const live = setup({ driver: "antigravity", runtimeMode: "auto", liveMode: "auto" });
        assert.isTrue((yield* run(READ, scope).pipe(Effect.provide(live.layer))).ok);

        const degraded = setup({ driver: "antigravity", runtimeMode: "auto", liveMode: "default" });
        const error = errorOf(
          yield* Effect.gen(function* () {
            const grants = yield* CodeModeGrants.CodeModeGrants;
            yield* grants.noteClaim({
              threadId: testThreadId,
              codeSha256: runCodeSha256({ code: READ }),
            });
            return yield* run(READ, scope);
          }).pipe(Effect.provide(degraded.layer)),
        );
        assert.strictEqual(error?.reason, "approval_required");
      }),
  );

  it.effect("agy Ask: a claim needs approval, live auto is unclaimed, otherwise refused", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "antigravity");
      const claimed = setup({ driver: "antigravity", runtimeMode: "approval-required" });
      const claimedMetrics = metricSink();
      const withClaim = yield* Effect.gen(function* () {
        const grants = yield* CodeModeGrants.CodeModeGrants;
        yield* grants.noteClaim({
          threadId: testThreadId,
          codeSha256: runCodeSha256({ code: READ }),
        });
        return errorOf(yield* run(READ, scope));
      }).pipe(Effect.provide(claimed.layer), claimedMetrics.provide);
      assert.strictEqual(withClaim?.reason, "approval_required");
      assert.isUndefined(withClaim?.data);
      // agy's permission hook counted the claimed call's disposition already.
      assert.deepEqual(claimedMetrics.named("code_mode.disposition"), []);

      // agy's guardian let it through without asking.
      const auto = setup({
        driver: "antigravity",
        runtimeMode: "approval-required",
        liveMode: "auto",
      });
      const autoMetrics = metricSink();
      const unclaimed = errorOf(
        yield* run(READ, scope).pipe(Effect.provide(auto.layer), autoMetrics.provide),
      );
      assert.strictEqual(unclaimed?.reason, "approval_required");
      assert.deepEqual(unclaimed?.data, { unclaimed: true });
      assert.lengthOf(autoMetrics.named("code_mode.disposition"), 1);

      const drift = setup({ driver: "antigravity", runtimeMode: "approval-required" });
      const withdrawnError = errorOf(yield* run(READ, scope).pipe(Effect.provide(drift.layer)));
      assert.strictEqual(withdrawnError?.code, "unavailable");
      assert.strictEqual(withdrawnError?.reason, "code_mode_withdrawn");
      assert.include(withdrawnError?.message ?? "", "Antigravity 1.2.3");
      assert.include(withdrawnError?.message ?? "", "Update Antigravity");
    }),
  );

  it.effect("Stop ends the exec with stopped and the calls it made in the journal", () => {
    const entered = Deferred.makeUnsafe<void>();
    let calls = 0;
    const { layer } = setup({
      read: Effect.suspend(() => {
        calls += 1;
        return calls === 1
          ? Effect.succeed({ title: "T" })
          : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
      }),
    });
    const code = `await oni.threads.read({ threadId: 'a' });\n${READ}`;
    return Effect.gen(function* () {
      yield* putGrant(code, "toolu_4");
      const hub = yield* HubExecControl.HubExecControl;
      const ended = yield* hub.events.pipe(
        Stream.filter((event) => event._tag === "ExecEnded"),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      );
      const fiber = yield* run(code, scopeWith(), "toolu_4").pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(entered);
      yield* hub.stopThread(testThreadId, "stop");
      const envelope = yield* Fiber.join(fiber);
      yield* Fiber.join(ended);
      const error = errorOf(envelope);
      assert.strictEqual(error?.reason, "stopped");
      assert.deepEqual(
        envelope.journal?.rows.map((row) => [row.op, row.outcome]),
        [["oni.threads.read", "ok"]],
      );
    }).pipe(Effect.provide(layer));
  });
});

describe("CodeModeService.run push hooks", () => {
  const PUSH = `return await oni.pullRequests.create({ title: "t", body: "b" });`;
  const hooks = {
    "/workspace": { files: ["/workspace/.husky/pre-push"], commands: [], digest: "d1" },
  };
  const pushGrant = (toolUseId: string) =>
    Effect.gen(function* () {
      const grants = yield* CodeModeGrants.CodeModeGrants;
      const input = { code: PUSH };
      // The hook allowed the script by parity, so no card showed its hooks.
      yield* grants.put({
        threadId: testThreadId,
        toolUseId,
        inputDigest: runCodeInputDigest(input),
        codeSha256: runCodeSha256(input),
        stage: "approved",
        source: "parity",
        approvedPushDigests: {},
        manifestDigest: CodeModeBoundary.expansionDigest([{ op: "oni.pullRequests.create" }]),
        dispositions: [{ op: "oni.pullRequests.create", disposition: "allow" }],
      });
      const key = {
        threadId: testThreadId,
        toolUseId,
        codeSha256: runCodeSha256(input),
        inputDigest: runCodeInputDigest(input),
      };
      return { peek: grants.peek(key) };
    });
  /** A sessionless client that takes forms: asked by the call's answer, it calls again. */
  const asClient = (reply?: { readonly action: "accept" | "decline"; readonly state: string }) => {
    const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(McpClientInput.McpClientInput, { request }),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2026-07-28",
            clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
            ...(reply === undefined
              ? {}
              : {
                  inputResponses: { "code-mode-push-hooks": { action: reply.action } },
                  requestState: reply.state,
                }),
          }),
        ),
      );
    return { request, provide };
  };

  it.effect.each(["auto", "full-access"] as const)(
    "a reply call finds the peeked grant and runs under the hooks it approved (%s)",
    (runtimeMode) => {
      // In Full access the thread is a linked agent's, whose own commands still ask.
      const harness = setup({ runtimeMode, pushHooks: hooks, runsHooksUnasked: false });
      return Effect.gen(function* () {
        const { peek } = yield* pushGrant("toolu_push");
        const first = asClient();
        const asked = errorOf(yield* run(PUSH, scopeWith(), "toolu_push").pipe(first.provide));
        assert.strictEqual(asked?.reason, "approval_required");
        const sent = Ref.getUnsafe(first.request);
        assert.deepStrictEqual(Object.keys(sent?.inputRequests ?? {}), ["code-mode-push-hooks"]);
        assert.isDefined(yield* peek);
        assert.strictEqual(harness.pushes(), 0);

        const second = asClient({ action: "accept", state: sent?.requestState ?? "" });
        const envelope = yield* run(PUSH, scopeWith(), "toolu_push").pipe(second.provide);
        assert.isTrue(envelope.ok);
        assert.deepStrictEqual(JSON.parse(envelope.ok ? (envelope.text ?? "null") : "null"), {
          _tag: "refuse",
          approvedDigests: { "/workspace": "d1" },
        });
        assert.isUndefined(yield* peek);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("a declined question removes the grant and runs nothing", () => {
    const harness = setup({ runtimeMode: "auto", pushHooks: hooks });
    const metrics = metricSink();
    return Effect.gen(function* () {
      const { peek } = yield* pushGrant("toolu_decline");
      const first = asClient();
      yield* run(PUSH, scopeWith(), "toolu_decline").pipe(first.provide);
      const state = Ref.getUnsafe(first.request)?.requestState ?? "";
      const declined = asClient({ action: "decline", state });
      const error = errorOf(yield* run(PUSH, scopeWith(), "toolu_decline").pipe(declined.provide));
      assert.strictEqual(error?.reason, "push_hooks_unapproved");
      assert.isUndefined(yield* peek);
      assert.strictEqual(harness.pushes(), 0);
      assert.deepStrictEqual(metrics.named("code_mode.approval"), [
        { provider: "claudeAgent", kind: "push_hooks", outcome: "asked" },
        { provider: "claudeAgent", kind: "push_hooks", outcome: "declined" },
      ]);
      assert.deepStrictEqual(
        metrics.named("code_mode.run").map((attributes) => Reflect.get(attributes, "outcome")),
        ["approval_required", "denied"],
      );
    }).pipe(Effect.provide(harness.layer), metrics.provide);
  });

  it.effect("agy without a grant fails push_hooks_unapproved and never elicits", () => {
    const harness = setup({
      driver: "antigravity",
      runtimeMode: "auto",
      liveMode: "auto",
      pushHooks: hooks,
    });
    return Effect.gen(function* () {
      const client = asClient();
      const error = errorOf(yield* run(PUSH, scopeWith()).pipe(client.provide));
      assert.strictEqual(error?.reason, "push_hooks_unapproved");
      assert.isUndefined(Ref.getUnsafe(client.request));
      assert.strictEqual(harness.pushes(), 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("the grant-less entry rejects a head that is not a constant", () => {
    const harness = setup({ driver: "antigravity", runtimeMode: "auto", pushHooks: hooks });
    return Effect.gen(function* () {
      const error = errorOf(
        yield* run(
          `let head = "x";\nreturn await oni.pullRequests.create({ head, title: "t", body: "b" });`,
        ),
      );
      assert.strictEqual(error?.reason, "push_target_unresolved");
      assert.strictEqual(error?.hint, "Pass a literal head branch name.");
      assert.strictEqual(harness.pushes(), 0);
    }).pipe(Effect.provide(harness.layer));
  });
});
