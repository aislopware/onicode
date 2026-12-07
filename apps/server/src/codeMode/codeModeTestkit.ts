import {
  EnvironmentId,
  ExecId,
  oniError,
  type OniError,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { ClaudeCodeMode } from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { cellReaders, type ExecContext, makeCells } from "./CodeModeContext.ts";
import * as CodeModeDirs from "./CodeModeDirs.ts";
import { CodeModeInterpreter } from "./CodeModeInterpreter.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import { CodeModeRunner, type ExecInput, type RunOutcome } from "./CodeModeRunner.ts";
import * as HubExecControl from "./HubExecControl.ts";

export const testThreadId = ThreadId.make("code-mode-thread");

export const testScope: McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("code-mode-environment"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "code-mode-session",
  thread: {
    threadId: testThreadId,
    providerSessionId: "code-mode-session",
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
  client: undefined,
};

let execCounter = 0;

/** The context an exec runs under, each call a new exec. */
export const testExecContext = (
  overrides: Partial<ExecContext> & { readonly cwd?: string } = {},
): ExecContext => {
  execCounter += 1;
  return {
    execId: ExecId.make(`exec-test-${execCounter}`),
    threadId: testThreadId,
    runId: RunId.make("run-test"),
    provider: "claude",
    cwd: "/workspace",
    extraRoots: [],
    policy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/workspace" },
    env: {},
    scope: testScope,
    // A scope override is the exec's entry credential, so the live capabilities start from it.
    ...cellReaders(
      makeCells({
        background: false,
        capabilities: (overrides.scope ?? testScope).capabilities,
      }),
    ),
    ...overrides,
  };
};

/** An op with a JSON-native schema, outside the catalogue. */
export const testOp = (
  op: string,
  run: CodeModeRegistry.OpSpec["run"],
  extra: Partial<Omit<CodeModeRegistry.OpSpec, "op" | "run">> = {},
): CodeModeRegistry.OpSpec => ({
  op,
  tool: op,
  server: "onicode",
  access: "read",
  directOnly: false,
  inputSchema: Schema.Struct({}),
  run,
  ...extra,
});

export const testRegistryLayer = (ops: ReadonlyArray<CodeModeRegistry.OpSpec>) =>
  Layer.succeed(
    CodeModeRegistry.CodeModeRegistry,
    CodeModeRegistry.CodeModeRegistry.of({
      op: (name) => ops.find((op) => op.op === name),
      ops: () => ops,
    }),
  );

/** What a test script reaches: Onicode's ops through the interpreter's gate, and its own log. */
export interface TestGate {
  readonly ctx: ExecContext;
  readonly call: (op: string, args?: unknown) => Effect.Effect<unknown, OniError>;
  readonly print: (line: string) => Effect.Effect<void>;
}

export type TestScript = (gate: TestGate) => Effect.Effect<unknown, OniError>;

/**
 * A runner that runs each source's `TestScript` on the calling fiber, under the test clock, with
 * its calls through the real interpreter. A source with no script is a defect.
 */
export const testRunnerLayer = (scripts: Readonly<Record<string, TestScript>>) =>
  Layer.effect(
    CodeModeRunner,
    Effect.gen(function* () {
      const interpreter = yield* CodeModeInterpreter;
      return CodeModeRunner.of({
        exec: Effect.fn("testRunner.exec")(function* ({ ctx, source }: ExecInput) {
          const script = scripts[source];
          if (script === undefined) return yield* Effect.die(`no test script for ${source}`);
          const started = yield* Clock.currentTimeMillis;
          let seq = 0;
          let log = "";
          const value = yield* script({
            ctx,
            call: (op, args) =>
              Effect.suspend(() => {
                seq += 1;
                return interpreter.gate(ctx, { execId: ctx.execId, seq, op, args: args ?? {} });
              }).pipe(Effect.map((reply) => reply.value)),
            print: (line) =>
              Effect.sync(() => {
                log += `${line}\n`;
              }),
          });
          return {
            _tag: "Returned",
            value,
            log: { text: log, path: `/spills/${ctx.execId}.log`, cut: false },
            exit: { code: 0, signal: null },
            durationMs: (yield* Clock.currentTimeMillis) - started,
          } satisfies RunOutcome;
        }),
        extendDeadline: () => Effect.void,
        warm: Effect.void,
      });
    }),
  );

/** The code-mode services a provider driver's env carries, for tests that never run a script. */
export const driverServicesLayer = Layer.mergeAll(
  CodeModeGrants.layer,
  HubExecControl.layer,
  Layer.mock(CodeModeDirs.CodeModeDirs)({}),
);

/** Claude's code-mode seam for adapter tests that run no script: only turn ends and steers reach it. */
export const inertClaudeCodeMode: Effect.Effect<ClaudeCodeMode> = Effect.gen(function* () {
  return {
    cliVersion: Effect.undefined,
    hub: yield* HubExecControl.HubExecControl,
    dirs: yield* CodeModeDirs.CodeModeDirs,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      Layer.mock(HubExecControl.HubExecControl)({ stopForeground: () => Effect.void }),
      // A launch without its directories still gets the guard.
      Layer.mock(CodeModeDirs.CodeModeDirs)({
        forThread: () => Effect.fail(oniError("unavailable", "No code-mode directories here.")),
      }),
    ),
  ),
);

/** The thread's mode as a background exec's live re-check reads it; tests flip it mid-exec. */
export interface TestLiveThread {
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  /** A managed ceiling tightened below the thread's mode. */
  aboveCeiling: boolean;
  /** agy's live session mode, when it differs from what the runtime mode asks for. */
  sessionMode?: string;
}

export const testLiveThread = (overrides: Partial<TestLiveThread> = {}): TestLiveThread => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  aboveCeiling: false,
  ...overrides,
});

const liveThreadOf = (live: TestLiveThread): OrchestrationV2AppThread => {
  const at = DateTime.makeUnsafe(0);
  const instanceId = ProviderInstanceId.make("claude");
  return {
    id: testThreadId,
    projectId: ProjectId.make("code-mode-project"),
    title: "Code mode",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-haiku-5-5" },
    runtimeMode: live.runtimeMode,
    interactionMode: live.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: testThreadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: at,
    deletedAt: null,
    generatedTitle: null,
  };
};

/** `ProjectionStoreV2.getThread` and `RuntimePolicyV2.resolve` over a mutable thread mode. */
export const testLiveThreadLayer = (live: TestLiveThread = testLiveThread()) =>
  Layer.mergeAll(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: () => Effect.sync(() => liveThreadOf(live)),
    }),
    Layer.succeed(
      RuntimePolicy.RuntimePolicyV2,
      RuntimePolicy.RuntimePolicyV2.of({
        resolve: Effect.fn("testLiveThread.resolve")(function* ({ thread }) {
          if (live.aboveCeiling) {
            return yield* new RuntimePolicy.RuntimePolicyAboveCeilingError({
              threadId: thread.id,
              runtimeMode: thread.runtimeMode,
              maxRuntimeMode: "approval-required",
              organization: "Test",
            });
          }
          return {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            cwd: "/workspace",
          };
        }),
      }),
    ),
  );
