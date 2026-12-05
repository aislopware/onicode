import { EnvironmentId, ExecId, ProviderInstanceId, RunId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as CodeModeBoundary from "./CodeModeBoundary.ts";
import * as CodeModePushHooks from "./CodeModePushHooks.ts";
import * as CodeModeDirs from "./CodeModeDirs.ts";
import * as CodeModeWithdrawals from "./CodeModeWithdrawals.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { analyseScript } from "./CodeModeManifestAnalyser.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import * as HubExecControl from "./HubExecControl.ts";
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
    scope: testScope,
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
  }),
);

/** The code-mode services a provider driver's env carries, for tests that never run a script. */
export const driverServicesLayer = Layer.mergeAll(
  CodeModeBoundary.layer.pipe(Layer.provide(noPushHooksLayer)),
  CodeModeGrants.layer,
  HubExecControl.layer,
  ClaudeRuleCache.layer,
  Layer.mock(CodeModeDirs.CodeModeDirs)({}),
  Layer.mock(CodeModeWithdrawals.CodeModeWithdrawals)({ isWithdrawn: () => Effect.succeed(false) }),
);
