import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ManagedPolicySummary,
  ProviderInstanceId,
  ThreadId,
  type WorkflowHook,
  type WorkflowRun,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerSettings from "../../../serverSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "onicode CLI", access: "full-access" } as const;
const supervised = {
  sessionId: "session-2",
  label: "onicode CLI",
  access: "approval-required",
} as const;

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  options: Partial<McpInvocationContext.McpInvocationScope> & {
    readonly managedPolicy?: ManagedPolicySummary;
  } = {},
) => {
  const { managedPolicy, ...scope } = options;
  return McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        ServerSettings.layerTest({}, managedPolicy),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
      ),
    ),
  );
};

type WorkflowCallInput = { readonly [key: string]: Schema.Json };

const makeRun = (runId: string): WorkflowRun => ({
  runId,
  workflow: "review",
  version: 1,
  title: runId,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:00.000Z",
});

const emptyRun = { run: makeRun("run-1"), steps: [], references: [], questions: [] };
const call = (input: WorkflowCallInput) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("oni_workflow", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });
const lastResult = call;

// Agent steps launch at modes the workflow picks, so a narrower client must not drive them.
it.effect.each([
  { name: "a Supervised client", client: { access: "approval-required" as const } },
  {
    name: "a client narrowed to Auto",
    client: {
      access: "full-access" as const,
      narrowedTo: { runtimeMode: "auto" as const, interactionMode: "default" as const },
    },
  },
  {
    name: "a client narrowed to plan",
    client: {
      access: "full-access" as const,
      narrowedTo: { runtimeMode: "full-access" as const, interactionMode: "plan" as const },
    },
  },
])(
  "refuses $name the actions that drive runs, change their store or hand out hook URLs",
  ({ client }) =>
    Effect.gen(function* () {
      const called: Array<string> = [];
      const record = (name: string) => () =>
        Effect.sync(() => {
          called.push(name);
          return name as never;
        });
      const results = yield* Effect.forEach(
        [
          { action: "start", workflow: "echo", idempotencyKey: "trial" },
          { action: "signal", runId: "run-1", wait: "review", value: true },
          { action: "resume", runId: "run-1" },
          { action: "cancel", runId: "run-1" },
          { action: "withdraw", runId: "run-1", wait: "review" },
          { action: "store_set", key: "seen", value: 1 },
          { action: "store_delete", key: "seen" },
          { action: "hooks" },
        ],
        lastResult,
      ).pipe(
        Effect.provide(
          handlersWith(
            {
              start: record("start"),
              signal: record("signal"),
              resume: record("resume"),
              cancel: record("cancel"),
              withdraw: record("withdraw"),
              storeSet: record("storeSet"),
              storeDelete: record("storeDelete"),
              hooks: Effect.sync(() => {
                called.push("hooks");
                return [];
              }),
            },
            { client: { ...fullAccess, ...client } },
          ),
        ),
      );
      for (const result of results) expect(result).toMatchObject({ code: "capability_denied" });
      expect(called).toEqual([]);
    }),
);

it.effect("withholds hook URLs when the policy turns webhook tasks off", () =>
  Effect.gen(function* () {
    const result = yield* lastResult({ action: "hooks" }).pipe(
      Effect.provide(
        handlersWith(
          { hooks: Effect.die("hooks must not be read") },
          {
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { webhookTasks: false },
            },
          },
        ),
      ),
    );
    expect(result).toMatchObject({
      code: "capability_denied",
      message: "Example Corp's policy does not allow webhook tasks.",
    });
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks: ReadonlyArray<WorkflowHook> = [
      { workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token", url: null },
    ];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start: WorkflowCallInput = {
      action: "start",
      workflow: "release",
      idempotencyKey: "trial",
    };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) => Effect.sync(() => (started.push(name), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual(emptyRun);
    expect(started).toEqual(["release"]);
    expect(
      yield* lastResult(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const thread = {
        threadId: ThreadId.make("thread:triage"),
        providerSessionId: "provider:triage",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "oni_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(
                McpSchema.McpServerClient,
                McpSchema.McpServerClient.of({
                  clientId: 1,
                  protocolVersion: "2025-06-18",
                  clientCapabilities: {},
                  clientInfo: { name: "workflow-test", version: "1" },
                  initializePayload: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "workflow-test", version: "1" },
                  },
                  getClient: Effect.die("unused"),
                }),
              ),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread },
            { ...scope, thread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(ServerSettings.layerTest({})),
            Layer.provide(
              Layer.succeed(
                Workflows.Workflows,
                Workflows.Workflows.of({
                  ...Workflows.disabled,
                  signal: (_address, _value, options) =>
                    Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
                }),
              ),
            ),
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 'oni_workflow' not found",
        "Tool 'oni_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["onicode CLI"]);
    }),
);

it.effect("a paged list asks for one run more than its limit to say whether more follow", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const runs = ["r1", "r2", "r3"].map(makeRun);
    const workflows = {
      list: (filter?: { readonly limit?: number }) =>
        Effect.sync(() => (asked.push(filter), runs.slice(0, filter?.limit))),
    };
    const listed = (input: WorkflowCallInput) =>
      call({ action: "list", ...input }).pipe(Effect.provide(handlersWith(workflows)));
    expect(yield* listed({ limit: 2 })).toEqual({ runs: runs.slice(0, 2), more: true });
    expect(yield* listed({ limit: 3, before: "r0" })).toEqual({ runs, more: false });
    expect(yield* listed({})).toEqual({ runs });
    expect(asked).toEqual([{ limit: 3 }, { limit: 4, before: "r0" }, {}]);
  }),
);
