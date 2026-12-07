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
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import { layerScripted } from "./codeModeRunnerTestkit.ts";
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

/** `layerScripted` over a table of scripts by source; a source with no script is a defect. */
export const testRunnerLayer = (scripts: Readonly<Record<string, TestScript>>) =>
  layerScripted({
    script:
      ({ ctx, source }) =>
      (call) => {
        const script = scripts[source];
        if (script === undefined) return Effect.die(`no test script for ${source}`);
        const logs: Array<string> = [];
        const print = (line: string) => Effect.sync(() => void logs.push(line));
        return script({ ctx, call, print }).pipe(Effect.map((value) => ({ value, logs })));
      },
  });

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
