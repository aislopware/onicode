import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ManagedPolicySummary,
  ProviderInstanceId,
  ThreadId,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
        Layer.mock(Workflows.Workflows)(workflows),
      ),
    ),
  );
};

const lastResult = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    const parts = yield* toolkit
      .handle("oni_workflow", input as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result;
  });

it.effect("start passes an explicit null payload through and defaults an omitted one to {}", () =>
  Effect.gen(function* () {
    const payloads: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const toolkit = yield* WorkflowToolkit;
      for (const input of [{ input: null }, {}]) {
        yield* toolkit
          .handle("oni_workflow", {
            action: "start",
            workflow: "echo",
            idempotencyKey: "trial",
            ...input,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      }
    }).pipe(
      Effect.provide(
        handlersWith({
          start: (_workflow, input) =>
            Effect.sync(() => {
              payloads.push(input);
              return { runId: "run-1" };
            }),
          get: () => Effect.succeed({ run: undefined, steps: [], references: [] } as never),
        }),
      ),
    );
    expect(payloads).toEqual([null, {}]);
  }),
);

it.effect("signal refuses a run destination mixed with a channel destination", () =>
  Effect.gen(function* () {
    const delivered: Array<unknown> = [];
    const results = yield* Effect.gen(function* () {
      const toolkit = yield* WorkflowToolkit;
      return yield* Effect.forEach(
        [
          { runId: "run-1", wait: "review", channel: "other" },
          { workflow: "other", channel: "other", runId: "run-1" },
          { runId: "run-1", wait: "review" },
        ],
        (address) =>
          toolkit
            .handle("oni_workflow", { action: "signal", value: { choice: "yes" }, ...address })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((parts) => parts.at(-1)?.result),
            ),
      );
    }).pipe(
      Effect.provide(
        handlersWith({
          signal: (address) =>
            Effect.sync(() => {
              delivered.push(address);
              return "delivered" as const;
            }),
        }),
      ),
    );
    for (const result of results.slice(0, -1)) {
      expect(result).toMatchObject({ code: "invalid_request" });
    }
    expect(results.at(-1)).toEqual({ delivery: "delivered" });
    expect(delivered).toEqual([{ runId: "run-1", wait: "review" }]);
  }),
);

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

const emptyRun = { run: undefined, steps: [], references: [] } as never;

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start = { action: "start", workflow: "release", idempotencyKey: "trial" };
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
      yield* lastResult(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual({ steps: [], references: [] });
    expect(started).toEqual(["release"]);
    expect(
      yield* lastResult(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect("questions are narrowed to a kind, and runs to a tag", () =>
  Effect.gen(function* () {
    const filters: Array<unknown> = [];
    const question = (name: string, kind?: string) => ({
      runId: "run-1",
      name,
      request: { title: name, choices: ["Yes"] },
      ...(kind === undefined ? {} : { kind }),
      askedAt: "2026-11-20T00:00:00.000Z",
      thread: null,
    });
    const results = yield* Effect.gen(function* () {
      const toolkit = yield* WorkflowToolkit;
      return yield* Effect.forEach(
        [
          { action: "questions" as const, kind: "feature" },
          { action: "questions" as const },
          { action: "list" as const, tag: "backlog" },
        ],
        (input) =>
          toolkit.handle("oni_workflow", input).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          ),
      );
    }).pipe(
      Effect.provide(
        handlersWith({
          questions: Effect.succeed([
            question("wanted", "feature"),
            question("meant", "intended"),
            question("plain"),
          ]),
          list: (filter) =>
            Effect.sync(() => {
              filters.push(filter);
              return [];
            }),
        }),
      ),
    );
    expect(results[0]).toMatchObject({ questions: [{ name: "wanted" }] });
    expect(results[1]).toMatchObject({
      questions: [{ name: "wanted" }, { name: "meant" }, { name: "plain" }],
    });
    expect(filters).toEqual([{ tag: "backlog" }]);
  }),
);

it.effect("an answer sent through the tool names the client that sent it", () =>
  Effect.gen(function* () {
    const named: Array<string | undefined> = [];
    yield* lastResult({
      action: "signal",
      runId: "run-1",
      wait: "review",
      value: { choice: "Yes" },
    }).pipe(
      Effect.provide(
        handlersWith({
          signal: (_address, _value, options) =>
            Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
        }),
      ),
    );
    expect(named).toEqual(["onicode CLI"]);
  }),
);

it.effect("a repeated signal stays readable to a CLI that knows only delivered and buffered", () =>
  Effect.gen(function* () {
    const result = yield* lastResult({
      action: "signal",
      runId: "run-1",
      wait: "review",
      value: { choice: "Yes" },
      signalId: "s1",
    }).pipe(
      Effect.provide(handlersWith({ signal: () => Effect.succeed("already_delivered" as const) })),
    );
    expect(result).toEqual({ delivery: "delivered", alreadyDelivered: true });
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
              Layer.mock(Workflows.Workflows)({
                signal: (_address, _value, options) =>
                  Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
              }),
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

it.effect("withdraw names the caller who withdrew the question and says whether it was open", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const result = yield* lastResult({
      action: "withdraw",
      runId: "run-1",
      wait: "wanted",
      reason: "settled elsewhere",
    }).pipe(
      Effect.provide(
        handlersWith({
          withdraw: (runId, name, options) =>
            Effect.sync(() => (calls.push([runId, name, options]), "not_open" as const)),
          get: () => Effect.succeed(emptyRun),
        }),
      ),
    );
    expect(calls).toEqual([
      ["run-1", "wanted", { by: "onicode CLI", reason: "settled elsewhere" }],
    ]);
    expect(result).toEqual({ withdrawal: "not_open", steps: [], references: [] });
  }),
);
