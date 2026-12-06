import {
  EnvironmentId,
  ExecId,
  oniError,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import type { ClaudeCodeMode } from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as CodeModeBoundary from "./CodeModeBoundary.ts";
import * as CodeModePushHooks from "./CodeModePushHooks.ts";
import { cellReaders, type ExecContext, makeCells } from "./CodeModeContext.ts";
import * as CodeModeDirs from "./CodeModeDirs.ts";
import { analyseScript } from "./CodeModeManifestAnalyser.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import { CodeModeStateStore, type Hydration } from "./CodeModeStateStore.ts";
import * as HubExecControl from "./HubExecControl.ts";
import { NpmModuleResolver } from "./npm/NpmModuleResolver.ts";
import * as HubPolicy from "./HubPolicy.ts";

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

/** Analyses `code` and builds the context its exec runs under; `admitted` defaults to its calls. */
export const testExecContext = (
  code: string,
  overrides: Partial<ExecContext> & { readonly cwd?: string } = {},
): ExecContext => {
  const manifest = analyseScript(code);
  if (!("calls" in manifest)) throw new Error(`test script rejected: ${manifest.message}`);
  execCounter += 1;
  return {
    execId: ExecId.make(`exec-test-${execCounter}`),
    threadId: testThreadId,
    runId: RunId.make("run-test"),
    provider: "claude",
    cwd: "/workspace",
    extraRoots: [],
    policy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/workspace" },
    manifest,
    admitted: new Set(manifest.calls),
    readsUntrusted: false,
    sinks: new Set(),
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
  taint: "none",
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

/** Admits every call and every path as given: policy has its own tests. */
export const permissiveHubPolicyLayer = Layer.succeed(
  HubPolicy.HubPolicy,
  HubPolicy.HubPolicy.of({
    check: Effect.fn("HubPolicy.check")(function* () {}),
    confineRead: Effect.fn("HubPolicy.confineRead")((_ctx: ExecContext, path: string) =>
      Effect.succeed(path),
    ),
    confineWrite: Effect.fn("HubPolicy.confineWrite")((_ctx: ExecContext, path: string) =>
      Effect.succeed(path),
    ),
  }),
);

/** Push hooks for scripts that open no pull request, or push from checkouts with none. */
export const noPushHooksLayer = Layer.succeed(
  CodeModePushHooks.CodeModePushHooks,
  CodeModePushHooks.CodeModePushHooks.of({
    resolveTargets: Effect.fn("CodeModePushHooks.resolveTargets")(() => Effect.succeed([])),
    read: Effect.fn("CodeModePushHooks.read")(() => Effect.succeed({})),
    runUnasked: Effect.fn("CodeModePushHooks.runUnasked")(() => Effect.succeed(false)),
  }),
);

export const emptyHydration: Hydration = {
  base: { commitSeq: 0, hydrated: {} },
  values: [],
  declarations: [],
  lock: [],
};

/** A thread with no saved state and no registry; a commit saves every final it is handed. */
export const testStateLayer = Layer.mergeAll(
  Layer.mock(CodeModeStateStore)({
    hydrate: () => Effect.succeed(emptyHydration),
    commit: (input) =>
      Effect.succeed({
        saved: input.values.filter((value) => value.kind === "final").map((value) => value.name),
        notPersisted: input.notPersisted,
        conflicts: [],
      }),
  }),
  Layer.mock(NpmModuleResolver)({
    resolve: () =>
      Effect.fail(
        oniError("unavailable", "Tests reach no registry.", { reason: "package_unavailable" }),
      ),
  }),
);

/** The boundary over `testStateLayer`, which it also exposes. */
export const testBoundaryLayer = CodeModeBoundary.layer.pipe(
  Layer.provideMerge(testStateLayer),
  Layer.provide(noPushHooksLayer),
  Layer.provide(HubExecControl.layer),
);

/** The code-mode services a provider driver's env carries, for tests that never run a script. */
export const driverServicesLayer = Layer.mergeAll(
  testBoundaryLayer,
  CodeModeGrants.layer,
  HubExecControl.layer,
  ClaudeRuleCache.layer,
  Layer.mock(CodeModeDirs.CodeModeDirs)({}),
);

/** Claude's code-mode seam for adapter tests that run no script: only turn ends and steers reach it. */
export const inertClaudeCodeMode: Effect.Effect<ClaudeCodeMode> = Effect.gen(function* () {
  return {
    cliVersion: Effect.undefined,
    boundary: {
      decide: () => Effect.die("no script runs in this test"),
      card: () => {
        throw new Error("no script runs in this test");
      },
      allowServers: () => Effect.die("no script runs in this test"),
    },
    grants: yield* CodeModeGrants.CodeModeGrants,
    hub: yield* HubExecControl.HubExecControl,
    rules: yield* ClaudeRuleCache.ClaudeRuleCache,
    dirs: yield* CodeModeDirs.CodeModeDirs,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      Layer.mock(CodeModeGrants.CodeModeGrants)({ endTurn: () => Effect.void }),
      Layer.mock(HubExecControl.HubExecControl)({ stopForeground: () => Effect.void }),
      ClaudeRuleCache.layer,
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
