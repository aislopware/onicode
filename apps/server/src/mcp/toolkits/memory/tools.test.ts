import {
  EnvironmentId,
  MemoryError,
  MessageId,
  type OrchestrationV2ConversationMessage,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool } from "effect/ai";

import * as MemoryService from "../../../memory/MemoryService.ts";
import { memoryWriteRefusal } from "../../../memory/MemoryServiceLive.ts";
import { GLOBAL_SCOPE } from "../../../memory/MemoryStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer as MemoryHandlersLayer } from "./handlers.ts";
import { MemoryToolkit } from "./tools.ts";

const {
  oni_memory_read: read,
  oni_memory_save: save,
  oni_memory_update: update,
  oni_memory_delete: remove,
} = MemoryToolkit.tools;
const decodeReadResult = Schema.decodeUnknownExit(read.successSchema);
const decodeReadInput = Schema.decodeUnknownExit(read.parametersSchema);
const decodeSaveResult = Schema.decodeUnknownExit(save.successSchema);
const decodeUpdateInput = Schema.decodeUnknownExit(update.parametersSchema);
const decodeDeleteInput = Schema.decodeUnknownExit(remove.parametersSchema);

it("a note's scope in a memory result is one the memory inputs take back", () => {
  const note = {
    name: "db-tests",
    type: "feedback",
    title: "Real database in tests",
    description: "Tests run against the test database, not mocks",
    writer: "claude",
    body: "",
  };
  const readResult = (scope: string) =>
    decodeReadResult({ notes: [{ ...note, scope }], missing: [] });
  assert.isTrue(Exit.isFailure(readResult("repo:github.com/acme/app")));
  for (const scope of ["project", "global"]) {
    assert.isTrue(Exit.isSuccess(readResult(scope)));
    assert.isTrue(Exit.isSuccess(decodeReadInput({ names: ["db-tests"], scope })));
  }
  const saved = { scope: "repo:github.com/acme/app", name: "db-tests", created: true };
  assert.isTrue(Exit.isFailure(decodeSaveResult(saved)));
});

it("a name copied from the index link (`name.md`) reaches the note as its bare name", () => {
  const names = decodeReadInput({ names: ["checks.md", "ci"] });
  assert.deepStrictEqual(Exit.isSuccess(names) ? names.value.names : undefined, ["checks", "ci"]);
  const updated = decodeUpdateInput({ name: "checks.md" });
  assert.strictEqual(Exit.isSuccess(updated) ? updated.value.name : undefined, "checks");
  const deleted = decodeDeleteInput({ name: "checks.md" });
  assert.strictEqual(Exit.isSuccess(deleted) ? deleted.value.name : undefined, "checks");
  assert.isTrue(Exit.isFailure(decodeReadInput({ names: ["Not A Name.md"] })));
  assert.isTrue(Exit.isFailure(decodeDeleteInput({ name: "a".repeat(65) })));
  // The schema agents read carries the name's shape, not only the decoder.
  const schema = Tool.getJsonSchema(update) as {
    readonly properties: Readonly<Record<string, { readonly pattern?: string }>>;
  };
  assert.isTrue(new RegExp(schema.properties.name?.pattern ?? "").test("checks.md"));
  assert.isFalse(new RegExp(schema.properties.name?.pattern ?? "^$").test("Not A Name"));
});

describe("MemoryToolkit handlers", () => {
  const threadId = ThreadId.make("thread:memory-scheduled");
  const runId = RunId.make("run:memory-scheduled");
  const taskId = ScheduledTaskId.make("task:hourly-sync");
  const now = DateTime.makeUnsafe("2026-12-10T10:00:00.000Z");

  const makeMessage = (
    overrides: Partial<OrchestrationV2ConversationMessage> = {},
  ): OrchestrationV2ConversationMessage => ({
    id: MessageId.make("msg:1"),
    threadId,
    runId,
    nodeId: null,
    role: "user",
    text: "run task",
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
    createdBy: "agent",
    creationSource: "mcp",
    ...overrides,
  });

  const runUpdate = (
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    options: { readonly expectRecordsQuery?: boolean } = {},
  ) => {
    const seen: Array<MemoryService.MemoryAgent> = [];
    let recordsQueries = 0;
    const layer = McpToolAccess.HandlersLayer.layer(MemoryHandlersLayer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:memory-scheduled"),
            requestNamespace: "provider:memory-scheduled",
            thread: {
              threadId,
              providerSessionId: "provider:memory-scheduled",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRunMessage: () => Effect.succeed(messages[0]),
            getThreadRecords: ((id, fields, filter) => {
              recordsQueries += 1;
              assert.strictEqual(id, threadId);
              assert.deepStrictEqual(fields as ReadonlyArray<string>, ["messages"]);
              assert.deepStrictEqual(filter?.messageRunIds, [runId]);
              assert.deepStrictEqual(filter?.messageRoles, ["user"]);
              const records: ProjectionStore.ProjectionRecords<"messages"> = {
                thread: idleThreadProjection(liveThreadShell(threadId, { activeRunId: runId }))
                  .thread,
                messages,
              };
              return Effect.succeed(records);
            }) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
          }),
          Layer.mock(MemoryService.MemoryService)({
            agentUpdate: (agent) => {
              seen.push(agent);
              const refusal = memoryWriteRefusal(agent, undefined);
              if (refusal !== undefined) {
                return Effect.fail(new MemoryError({ code: "refused", message: refusal }));
              }
              return Effect.succeed({ scope: GLOBAL_SCOPE, name: "model-routing", created: false });
            },
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const toolkit = yield* MemoryToolkit;
      const chunks = yield* toolkit
        .handle("oni_memory_update", {
          name: "model-routing",
          body: "Use Neon High.",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      if (options.expectRecordsQuery !== undefined) {
        assert.strictEqual(recordsQueries > 0, options.expectRecordsQuery);
      }
      return { agent: seen[0], outcome: chunks.at(-1) };
    }).pipe(Effect.provide(layer));
  };

  it.effect(
    "marks a scheduled or server-started run humanSteered only for a direct local client message",
    () =>
      Effect.gen(function* () {
        const scheduledPrompt = makeMessage({
          id: MessageId.make("msg:scheduled"),
          scheduledTaskId: taskId,
          createdBy: "user",
          creationSource: "web",
        });
        const serverAsyncAnswer = makeMessage({
          id: MessageId.make("msg:async-answer"),
          createdBy: "user",
          creationSource: "server",
          text: "Answer from oni.pendingRequests.respond",
        });
        const syntheticNotification = makeMessage({
          id: MessageId.make("msg:pr-watch"),
          createdBy: "user",
          creationSource: "web",
          notification: {
            source: { kind: "monitor" },
            outcome: "completed",
            summary: "PR checks updated",
          },
        });
        const linkedPeerMessage = makeMessage({
          id: MessageId.make("msg:linked-peer"),
          createdBy: "user",
          creationSource: "web",
          linkedSender: {
            environmentId: EnvironmentId.make("env:remote"),
            threadId: ThreadId.make("thread:remote"),
            title: "Remote peer",
          },
        });
        const crossThreadMessage = makeMessage({
          id: MessageId.make("msg:cross-thread"),
          createdBy: "user",
          creationSource: "web",
          senderThreadId: ThreadId.make("thread:other"),
        });
        const workflowScriptMessage = makeMessage({
          id: MessageId.make("msg:workflow-script"),
          createdBy: "user",
          creationSource: "web",
          workflowScript: true,
        });
        const agentMessage = makeMessage({
          id: MessageId.make("msg:agent"),
          createdBy: "agent",
          creationSource: "mcp",
        });
        const humanSteer = makeMessage({
          id: MessageId.make("msg:human-steer"),
          createdBy: "user",
          creationSource: "mobile",
          text: "Remember this preference",
        });

        const spoofedMessages = [
          scheduledPrompt,
          serverAsyncAnswer,
          syntheticNotification,
          linkedPeerMessage,
          crossThreadMessage,
          workflowScriptMessage,
          agentMessage,
        ];
        const unattended = yield* runUpdate(spoofedMessages, { expectRecordsQuery: true });
        assert.isTrue(unattended.outcome?.isFailure, JSON.stringify(unattended.outcome));
        assert.strictEqual(unattended.agent?.scheduledTaskId, taskId);
        assert.isUndefined(unattended.agent?.humanSteered);

        const steered = yield* runUpdate([...spoofedMessages, humanSteer], {
          expectRecordsQuery: true,
        });
        assert.isFalse(steered.outcome?.isFailure, JSON.stringify(steered.outcome));
        assert.strictEqual(steered.agent?.scheduledTaskId, taskId);
        assert.strictEqual(steered.agent?.humanSteered, true);

        const tidySteered = yield* runUpdate([serverAsyncAnswer, humanSteer], {
          expectRecordsQuery: true,
        });
        assert.isFalse(tidySteered.outcome?.isFailure, JSON.stringify(tidySteered.outcome));
        assert.isUndefined(tidySteered.agent?.scheduledTaskId);
        assert.strictEqual(tidySteered.agent?.humanSteered, true);

        const normalTurn = yield* runUpdate([humanSteer], { expectRecordsQuery: false });
        assert.isFalse(normalTurn.outcome?.isFailure, JSON.stringify(normalTurn.outcome));
        assert.isUndefined(normalTurn.agent?.humanSteered);
      }),
  );

  it.effect("memory read skips projection run-message lookups on scheduled runs", () => {
    const layer = McpToolAccess.HandlersLayer.layer(MemoryHandlersLayer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:memory-scheduled"),
            requestNamespace: "provider:memory-scheduled",
            thread: {
              threadId,
              providerSessionId: "provider:memory-scheduled",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: runId })),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRunMessage: () => Effect.die("read must not query getRunMessage"),
            getThreadRecords: () => Effect.die("read must not query getThreadRecords"),
          }),
          Layer.mock(MemoryService.MemoryService)({
            agentRead: () => Effect.succeed({ notes: [], missing: ["checks"] }),
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const toolkit = yield* MemoryToolkit;
      const chunks = yield* toolkit
        .handle("oni_memory_read", { names: ["checks"] })
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.isFalse(chunks.at(-1)?.isFailure, JSON.stringify(chunks.at(-1)));
    }).pipe(Effect.provide(layer));
  });
});
