import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MemoryScopeId,
  oniError,
  ProviderDriverKind,
  ProviderInstanceId,
  RUN_CODE_META_KEY,
  RunCodeEnvelope,
  RunId,
} from "@onicode/contracts";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import type { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import type { McpCapability, McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { PushHooksPolicy } from "../mcp/PushHooksPolicy.ts";
import { MemoryService, type MemoryWriteRef } from "../memory/MemoryService.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as CodeExecRecorder from "./CodeExecRecorder.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMcpApps from "./CodeModeMcpApps.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import * as CodeModeService from "./CodeModeService.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { CodeModeStateStore, type RecordInput } from "./CodeModeStateStore.ts";
import {
  testOp,
  testRegistryLayer,
  testRunnerLayer,
  testScope,
  testThreadId,
  type TestScript,
} from "./codeModeTestkit.ts";
import { HubApprovalRegistry, type HubScriptAsk } from "./HubApprovalRegistry.ts";
import * as HubExecControl from "./HubExecControl.ts";

const READ = "return await oni.threads.read({});";
const PUSH = `return await oni.pullRequests.create({ title: "t", body: "b" });`;
const ENV = "return process.env;";
const COMPILE_ERROR = "return (;";
const JSON_TRUNCATED = "JSON.parse('{\"a\":')";
const NO_RUNTIME = 'return "no Bun";';
/** Reads once, then waits on the second read until stopped. */
const READ_TWICE = "await oni.threads.read({});\nreturn await oni.threads.read({});";

const SCRIPTS: Readonly<Record<string, TestScript>> = {
  [READ]: ({ call }) => call("oni.threads.read"),
  [PUSH]: ({ call }) => call("oni.pullRequests.create"),
  [ENV]: ({ ctx }) => Effect.succeed(ctx.env),
  [COMPILE_ERROR]: () =>
    Effect.fail(
      oniError("invalid_arguments", "Unexpected token ';'.", {
        reason: "compile_error",
        tool: "run_code",
      }),
    ),
  [JSON_TRUNCATED]: () =>
    Effect.fail(
      oniError("internal", "JSON Parse error: unexpected end of input", {
        reason: "script_threw",
        tool: "run_code",
        data: { name: "SyntaxError", diagnosis: "truncated" },
      }),
    ),
  [NO_RUNTIME]: () =>
    Effect.fail(
      oniError("unavailable", "Code mode's Bun runtime could not start.", {
        reason: "runtime_unavailable",
        tool: "run_code",
      }),
    ),
  [READ_TWICE]: ({ call }) =>
    call("oni.threads.read").pipe(Effect.andThen(call("oni.threads.read"))),
};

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
const decodeEnvelope = Schema.decodeUnknownSync(RunCodeEnvelope);

interface Setup {
  readonly driver?: "claudeAgent" | "antigravity" | "codex";
  readonly runtimeMode?: "full-access" | "approval-required" | "auto" | "auto-accept-edits";
  readonly interactionMode?: "default" | "plan";
  readonly approvalPolicy?: string;
  readonly sandboxPolicy?: unknown;
  /** What the person answers on Onicode's own card for a tier-2 script, or when they do. */
  readonly scriptAnswer?: "accept" | "decline" | Deferred.Deferred<"accept" | "decline">;
  readonly activeRun?: boolean;
  /** The run ends right after the entry read it, before the exec launches. */
  readonly stopAfterEntry?: boolean;
  /** A Stop reached the run, which stays active until the provider confirms. */
  readonly stopRequested?: boolean;
  /** The run settled while a background subagent of the thread's provider works on. */
  readonly backgroundSubagent?: boolean;
  /** The memory notes each exec saved. */
  readonly memoryWrites?: ReadonlyArray<MemoryWriteRef>;
  readonly read?: Effect.Effect<unknown>;
  /** Whether the thread's adapter takes run_code envelopes back out, as ACP's does. */
  readonly recoversResults?: boolean;
}

const setup = (options: Setup = {}) => {
  const recorded: Array<unknown> = [];
  const cards: Array<HubScriptAsk> = [];
  const journal: Array<RecordInput> = [];
  const asked = Deferred.makeUnsafe<void>();
  let pushes = 0;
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
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-service" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(Layer.mergeAll(testRegistryLayer(ops), CodeModeLanes.layer)),
    Layer.provideMerge(
      Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer, CodeModeMcpApps.layer),
    ),
  );
  const runtime = CodeModeExecLauncher.layer.pipe(
    Layer.provideMerge(testRunnerLayer(SCRIPTS)),
    Layer.provideMerge(interpreter),
    Layer.provideMerge(HubExecControl.layer),
    Layer.provide(recorder),
    Layer.provideMerge(base),
  );
  let shellReads = 0;
  const mocks = Layer.mergeAll(
    Layer.mock(ProjectionStoreV2)({
      getThreadShell: () =>
        Effect.sync(() => {
          shellReads += 1;
          const active =
            (options.activeRun ?? true) &&
            options.backgroundSubagent !== true &&
            !(options.stopAfterEntry === true && shellReads > 1);
          return {
            activeRunId: active ? RunId.make("run-1") : null,
            latestRunId: RunId.make("run-1"),
            archivedAt: null,
            deletedAt: null,
            providerInstanceId: ProviderInstanceId.make("claude"),
            pendingBackgroundTasks:
              options.backgroundSubagent === true
                ? [
                    {
                      kind: "subagent",
                      taskId: "task-1",
                      providerInstanceId: ProviderInstanceId.make("claude"),
                    },
                  ]
                : [],
          } as never;
        }),
      hasRunInterruptRequest: () => Effect.succeed(options.stopRequested === true),
      getThread: () => Effect.succeed({ modelSelection: {} } as never),
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
    }),
    Layer.mock(ProviderInstanceRegistry)({
      getInstance: (instanceId) =>
        Effect.succeed({
          instanceId,
          driverKind: ProviderDriverKind.make(options.driver ?? "claudeAgent"),
        } as never),
    }),
    Layer.mock(RuntimePolicyV2)({
      resolve: () =>
        Effect.succeed({
          runtimeMode: options.runtimeMode ?? "full-access",
          interactionMode: options.interactionMode ?? "default",
          cwd: "/workspace",
          ...(options.approvalPolicy === undefined
            ? {}
            : { approvalPolicy: options.approvalPolicy }),
          ...(options.sandboxPolicy === undefined ? {} : { sandboxPolicy: options.sandboxPolicy }),
        }),
    }),
    Layer.mock(MemoryService)({
      takeExecWrites: () => Effect.succeed(options.memoryWrites ?? []),
    }),
    Layer.mock(McpProviderSessions)({
      read: () => Effect.undefined,
      areToolResultImagesRecovered: () => Effect.succeed(options.recoversResults ?? true),
      recordRunCodeResult: (_threadId, key, envelope) =>
        Effect.sync(() => recorded.push({ key, envelope })),
    }),
    Layer.mock(CodeModeStateStore)({
      record: (input) =>
        Effect.sync(() => {
          journal.push(input);
        }),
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
  );
  const layer = CodeModeService.layer.pipe(Layer.provideMerge(runtime), Layer.provideMerge(mocks));
  return { layer, recorded, cards, journal, asked, pushes: () => pushes, execRecords, ended };
};

const scopeWith = (
  capabilities: ReadonlyArray<McpCapability> = ["code-mode"],
  instance = "claude",
): McpThreadInvocationScope => ({
  ...testScope,
  capabilities: new Set(capabilities),
  thread: { ...testScope.thread!, providerInstanceId: ProviderInstanceId.make(instance) },
});

/** The envelope under `_meta`; the model reads only its text, as the first content block. */
const envelopeOf = (result: McpSchema.CallToolResult) => {
  assert.isFalse(result.isError);
  const first = result.content[0];
  assert.strictEqual(first?.type, "text");
  const envelope = decodeEnvelope(result._meta?.[RUN_CODE_META_KEY]);
  assert.strictEqual(first?.type === "text" ? first.text : undefined, envelope.text);
  return envelope;
};

const run = (code: string, scope = scopeWith(), background?: true) =>
  CodeModeService.CodeModeService.use((service) =>
    service.run(background === undefined ? { code } : { code, background }, scope, {}),
  ).pipe(Effect.map(envelopeOf));

const errorOf = (envelope: RunCodeEnvelope) => {
  assert.isFalse(envelope.ok);
  return envelope.ok ? undefined : envelope.error;
};

const titleText = (execId: string) => `[ok · 0.00 s · ${execId}]\n{\n  "title": "T"\n}`;

describe("CodeModeService.run", () => {
  it.effect("a script replies with its value and saved notes, and its calls are journaled", () => {
    const { layer, journal, recorded } = setup({
      memoryWrites: [
        { scope: MemoryScopeId.make("global"), name: "terse", created: true },
        { scope: MemoryScopeId.make("global"), name: "ci", created: false, revisionId: "r-1" },
      ],
    });
    return Effect.gen(function* () {
      const envelope = yield* run(READ);
      assert.isTrue(envelope.ok);
      assert.strictEqual(
        envelope.text,
        `${titleText(envelope.execId)}\nMemory saved: terse (global), ci (global)`,
      );
      const memory = [
        { scope: MemoryScopeId.make("global"), name: "terse" },
        { scope: MemoryScopeId.make("global"), name: "ci", revisionId: "r-1" },
      ];
      assert.deepStrictEqual(envelope.memory, memory);
      // The turn item gets the envelope without the text its content already holds.
      assert.deepEqual(recorded, [
        {
          key: { execId: envelope.execId },
          envelope: { ok: true, execId: envelope.execId, memory, returned: true },
        },
      ]);
      assert.deepEqual(
        journal.map((entry) => [
          entry.execId === envelope.execId,
          entry.runId,
          entry.calls.map((call) => [call.seq, call.op, call.status]),
        ]),
        [[true, RunId.make("run-1"), [[1, "oni.threads.read", "ok"]]]],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("the script sees the provider's environment without Onicode's keys", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const envelope = yield* run(ENV);
      assert.isTrue(envelope.ok);
      const env = JSON.parse((envelope.text ?? "").split("\n").slice(1).join("\n")) as Record<
        string,
        string
      >;
      assert.deepEqual(env, {
        PATH: "/usr/bin",
        [AGENT_THREAD_ENV]: testThreadId,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/usr/bin",
        ONICODE_HOME: "/home/me/.onicode",
        PORT: "3773",
        NO_COLOR: "0",
      }),
    );
  });

  it.effect("a background script answers running at once; its end is recorded, not replied", () => {
    const { layer, execRecords, ended } = setup();
    const metrics = metricSink();
    return Effect.gen(function* () {
      const envelope = yield* run(READ, scopeWith(), true);
      assert.deepEqual(envelope, {
        ok: true,
        execId: envelope.execId,
        status: "running",
        text: `[running · ${envelope.execId} · background]`,
      });
      const end = yield* Deferred.await(ended);
      assert.strictEqual(end.status, "completed");
      assert.strictEqual(end.envelope?.text, titleText(envelope.execId));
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

  it.effect("a script that does not compile fails before it runs, and a retry is counted", () => {
    const { layer, journal } = setup();
    const metrics = metricSink();
    return Effect.gen(function* () {
      const error = errorOf(yield* run(COMPILE_ERROR));
      assert.deepEqual([error?.code, error?.reason], ["invalid_arguments", "compile_error"]);
      yield* run(COMPILE_ERROR);
      const failed = {
        provider: "claudeAgent",
        runtimeMode: "full-access",
        outcome: "compile_error",
        errorCode: "invalid_arguments",
        reason: "compile_error",
      };
      assert.deepStrictEqual(metrics.named("code_mode.run"), [failed, failed]);
      assert.deepStrictEqual(metrics.named("code_mode.retry"), [
        { provider: "claudeAgent", previous: "compile_error" },
      ]);
      assert.deepEqual(journal, []);
    }).pipe(Effect.provide(layer), metrics.provide);
  });

  it.effect("off and a thread with no run never reach the runner", () =>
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

  it.effect("Claude and Antigravity judged the script themselves: Onicode never asks", () =>
    Effect.gen(function* () {
      for (const [driver, instance] of [
        ["claudeAgent", "claude"],
        ["antigravity", "antigravity"],
      ] as const) {
        const asked = setup({ driver, runtimeMode: "approval-required", approvalPolicy: "never" });
        const envelope = yield* run(PUSH, scopeWith(["code-mode"], instance)).pipe(
          Effect.provide(asked.layer),
        );
        assert.isTrue(envelope.ok, driver);
        assert.deepEqual([asked.cards.length, asked.pushes()], [0, 1]);
        // A push from an approved script runs its hooks as `git push` from a shell would.
        assert.include(envelope.text ?? "", '"_tag": "run"');
      }
    }),
  );

  it.effect("tier 2 runs at once in Full access and Auto", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      for (const runtimeMode of ["full-access", "auto"] as const) {
        const runs = setup({ driver: "codex", runtimeMode });
        const envelope = yield* run(PUSH, scope).pipe(Effect.provide(runs.layer));
        assert.isTrue(envelope.ok, runtimeMode);
        assert.deepEqual([runs.cards.length, runs.pushes()], [0, 1]);
      }
    }),
  );

  it.effect("tier 2 asks on Onicode's own card in the other modes and in plan", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      const rows = [
        { runtimeMode: "approval-required" },
        { runtimeMode: "auto-accept-edits" },
        { runtimeMode: "full-access", interactionMode: "plan" },
      ] as const;
      for (const row of rows) {
        const approved = setup({ driver: "codex", ...row, scriptAnswer: "accept" });
        const envelope = yield* run(PUSH, scope).pipe(Effect.provide(approved.layer));
        assert.isTrue(envelope.ok, JSON.stringify(row));
        assert.deepEqual([approved.cards.length, approved.pushes()], [1, 1]);
        const card = approved.cards[0]?.card;
        assert.deepEqual(card?.codeMode, { script: PUSH, manifest: [] });
        assert.strictEqual(card?.prompt, `Run this script?\n\n${PUSH}`);
      }
    }),
  );

  it.effect("a tier-2 card's answers and their metrics; a decline runs nothing", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      const approved = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: "accept",
        recoversResults: false,
      });
      const approvedMetrics = metricSink();
      assert.isTrue(
        (yield* run(PUSH, scope).pipe(Effect.provide(approved.layer), approvedMetrics.provide)).ok,
      );
      assert.deepStrictEqual(approvedMetrics.named("code_mode.approval"), [
        { provider: "codex", kind: "script", outcome: "asked" },
        { provider: "codex", kind: "script", outcome: "approved" },
      ]);
      assert.deepStrictEqual(approvedMetrics.named("code_mode.run"), [
        { provider: "codex", runtimeMode: "approval-required", outcome: "ok" },
      ]);
      assert.deepStrictEqual(approvedMetrics.named("code_mode.run.result_bytes"), [
        { provider: "codex", spilled: "false" },
      ]);
      // Codex's adapter never takes the envelope back, so none is kept.
      assert.deepEqual(approved.recorded, []);

      const declined = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: "decline",
      });
      const declinedMetrics = metricSink();
      const refused = errorOf(
        yield* run(PUSH, scope).pipe(Effect.provide(declined.layer), declinedMetrics.provide),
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
      assert.strictEqual(declined.pushes(), 0);
    }),
  );

  it.effect("tier 2 refuses with no card: read-only sandbox, never-ask where it would ask", () =>
    Effect.gen(function* () {
      const scope = scopeWith(["code-mode"], "codex");
      const readOnly = setup({
        driver: "codex",
        runtimeMode: "full-access",
        sandboxPolicy: { type: "readOnly" },
      });
      const denied = errorOf(yield* run(PUSH, scope).pipe(Effect.provide(readOnly.layer)));
      assert.deepEqual([denied?.code, denied?.reason], ["permission_denied", undefined]);
      assert.deepEqual([readOnly.cards.length, readOnly.pushes()], [0, 0]);

      const never = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        approvalPolicy: "never",
      });
      const required = errorOf(yield* run(PUSH, scope).pipe(Effect.provide(never.layer)));
      assert.deepEqual(
        [required?.code, required?.reason],
        ["permission_denied", "approval_required"],
      );
      assert.deepEqual([never.cards.length, never.pushes()], [0, 0]);

      // Never-ask only refuses what would ask: Full access still runs.
      const neverFull = setup({ driver: "codex", approvalPolicy: "never" });
      assert.isTrue((yield* run(PUSH, scope).pipe(Effect.provide(neverFull.layer))).ok);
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
      assert.deepEqual(
        [envelope.detached, envelope.text],
        [undefined, `[ok · 20.00 s · ${envelope.execId}]\n{\n  "title": "T"\n}`],
      );

      const answer = yield* Deferred.make<"accept" | "decline">();
      const late = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: answer,
      });
      yield* Effect.gen(function* () {
        const detached = yield* run(PUSH, scope).pipe(Effect.forkChild);
        yield* Deferred.await(late.asked);
        yield* TestClock.adjust("45 seconds");
        const reply = yield* Fiber.join(detached);
        assert.deepEqual(
          [reply.ok, reply.detached, reply.awaitingApproval, late.pushes()],
          [true, true, true, 0],
        );
        assert.strictEqual(
          reply.text,
          [
            `[running · ${reply.execId} · detached · waiting on approval]`,
            "The script has not started: it is waiting for the user to approve it. Its result, or the decline, arrives as a new message.",
          ].join("\n"),
        );
        yield* Deferred.succeed(answer, "accept");
        const end = yield* Deferred.await(late.ended);
        assert.deepEqual([end.status, late.pushes()], ["completed", 1]);
      }).pipe(Effect.provide(late.layer));

      // Approved, then still running at 45 s: an ordinary detach.
      const ran = yield* Deferred.make<void>();
      const approved = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: "accept",
        read: Deferred.succeed(ran, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const detached = yield* run(READ, scope).pipe(Effect.forkChild);
        yield* Deferred.await(ran);
        yield* TestClock.adjust("45 seconds");
        const reply = yield* Fiber.join(detached);
        assert.deepEqual([reply.detached, reply.awaitingApproval], [true, undefined]);
        assert.strictEqual(reply.text?.split("\n")[0], `[running · ${reply.execId} · detached]`);
      }).pipe(Effect.provide(approved.layer));

      // Launched in the background, it answers at once, its card still open.
      const pending = yield* Deferred.make<"accept" | "decline">();
      const background = setup({
        driver: "codex",
        runtimeMode: "approval-required",
        scriptAnswer: pending,
      });
      yield* Effect.gen(function* () {
        const reply = yield* run(PUSH, scope, true);
        assert.deepEqual([reply.status, reply.awaitingApproval], ["running", true]);
        assert.strictEqual(
          reply.text?.split("\n")[0],
          `[running · ${reply.execId} · background · waiting on approval]`,
        );
        yield* Deferred.succeed(pending, "accept");
        assert.strictEqual((yield* Deferred.await(background.ended)).status, "completed");
      }).pipe(Effect.provide(background.layer));
    }),
  );

  it.effect("a Stop while the script is prepared launches nothing", () =>
    Effect.gen(function* () {
      // The run ended, or a Stop reached it and the provider has yet to confirm.
      for (const background of [true, false]) {
        for (const options of [{ stopAfterEntry: true }, { stopRequested: true }]) {
          const { layer, execRecords } = setup(options);
          yield* Effect.gen(function* () {
            const envelope = yield* run(READ, scopeWith(), background || undefined);
            assert.strictEqual(errorOf(envelope)?.reason, "stopped", JSON.stringify(options));
            assert.isFalse(
              yield* HubExecControl.HubExecControl.use((hub) => hub.hasActiveExec(testThreadId)),
            );
            assert.deepEqual(execRecords, []);
          }).pipe(Effect.provide(layer));
        }
      }
    }),
  );

  it.effect("a background subagent past its turn runs scripts in the foreground only", () => {
    const { layer } = setup({ backgroundSubagent: true });
    return Effect.gen(function* () {
      const envelope = yield* run(READ);
      assert.isTrue(envelope.ok, envelope.text);
      const refused = errorOf(yield* run(READ, scopeWith(), true));
      assert.deepEqual([refused?.code, refused?.reason], ["unavailable", undefined]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "counts code_mode.json_parse_error from raw script_threw diagnosis while keeping it out of envelope data",
    () => {
      const { layer } = setup({ driver: "antigravity" });
      const metrics = metricSink();
      return Effect.gen(function* () {
        const envelope = yield* run(JSON_TRUNCATED, scopeWith(["code-mode"], "antigravity"));
        const error = errorOf(envelope);
        assert.strictEqual(error?.reason, "script_threw");
        assert.isUndefined((error?.data as { diagnosis?: string } | undefined)?.diagnosis);
        assert.deepStrictEqual(metrics.named("code_mode.json_parse_error"), [
          { provider: "antigravity", diagnosis: "truncated" },
        ]);
      }).pipe(Effect.provide(layer), metrics.provide);
    },
  );

  it.effect("no Bun to run the script is Onicode's failure, not the script's", () => {
    const { layer } = setup();
    const metrics = metricSink();
    return Effect.gen(function* () {
      const error = errorOf(yield* run(NO_RUNTIME));
      assert.strictEqual(error?.reason, "runtime_unavailable");
      assert.deepStrictEqual(
        metrics.named("code_mode.run").map((metric) => (metric as { outcome: string }).outcome),
        ["failed"],
      );
    }).pipe(Effect.provide(layer), metrics.provide);
  });

  it.effect("Stop ends the exec with stopped and the calls it made in the journal", () => {
    const entered = Deferred.makeUnsafe<void>();
    let calls = 0;
    const { layer, journal } = setup({
      read: Effect.suspend(() => {
        calls += 1;
        return calls === 1
          ? Effect.succeed({ title: "T" })
          : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
      }),
    });
    return Effect.gen(function* () {
      const hub = yield* HubExecControl.HubExecControl;
      const ended = yield* hub.events.pipe(
        Stream.filter((event) => event._tag === "ExecEnded"),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      );
      const fiber = yield* run(READ_TWICE).pipe(Effect.forkChild({ startImmediately: true }));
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
      // The model reads those calls as plain lines after the error.
      assert.isTrue(
        envelope.text?.endsWith(
          "\nLast Onicode calls (seq op outcome time):\n1 oni.threads.read ok 0ms",
        ),
        envelope.text,
      );
      // What finished before the stop stays readable through `oni.exec.calls`.
      assert.deepEqual(
        journal.flatMap((entry) => entry.calls.map((call) => [call.seq, call.op, call.status])),
        [[1, "oni.threads.read", "ok"]],
      );
    }).pipe(Effect.provide(layer));
  });
});
