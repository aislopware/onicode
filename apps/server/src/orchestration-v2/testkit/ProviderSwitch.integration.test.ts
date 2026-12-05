import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import { derivePendingBackgroundWork } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CommandPolicyCapabilityUnsupportedError } from "../CommandPolicy.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAppendSystemPromptFileError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeProviderCapabilitiesV2,
} from "../Adapters/ClaudeAdapterV2.ts";
import {
  CodexProviderCapabilitiesV2,
  canReuseCodexContextUsage,
} from "../Adapters/CodexAdapterV2.ts";
import { AcpProviderCapabilitiesV2 } from "@onicode/provider-acp/server/adapter";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as EffectWorker from "../EffectWorker.ts";
import { isTerminalRunStatus } from "../ThreadManagementService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  type CapturedTurn,
  CLAUDE_DRIVER,
  CODEX_DRIVER,
  GROK_DRIVER,
  makeTestAdapter,
  projectId,
  threadId,
} from "./providerSwitchTestHelpers.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Same tag as the adapter's unexported error raised when Claude never answers setMcpServers.
class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  {},
) {}

// Same tags as the Codex adapter's unexported errors.
class CodexAppServerRetiredError extends Schema.TaggedError<CodexAppServerRetiredError>()(
  "CodexAppServerRetiredError",
  {},
) {}
class CodexAppServerUnresponsiveError extends Schema.TaggedError<CodexAppServerUnresponsiveError>()(
  "CodexAppServerUnresponsiveError",
  { method: Schema.String },
) {}

describe("orchestration v2 provider switching", () => {
  it.live.each([
    "compact-native",
    "compact-legacy",
    "large-current-input",
    "screenshot-fallback",
    "screenshot-reported-capacity-native",
    "screenshot-option-change-retry-native",
    "screenshot-exhausted-target-native",
    "screenshot-exhausted-target-fallback",
    "screenshot-exhausted-target-estimate-native",
    "screenshot-exhausted-target-oversized-native",
    "screenshot-exhausted-target-tight-native",
    "screenshot-exhausted-target-background-native",
    "screenshot-exhausted-target-subagent-native",
    "prior-images-reasoning-change-replacement-small-native",
    "imported-prior-images-fallback",
    "prior-images-telemetry-native",
    "prior-images-unsent-native",
    "prior-images-legacy-replacement-native",
    "delivery-write-failure",
  ] as const)("preserves handoffs through %s", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`handoff-${scenario}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reasoningScenario = scenario.includes("reasoning-change");
      const turnUsageScenario = reasoningScenario || scenario.includes("turn-usage");
      const modelScenario =
        scenario.includes("model") || scenario.includes("option-change") || reasoningScenario;
      const failStartOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const generation = yield* Ref.make(0);
      const pendingBackgroundWork = yield* Ref.make(false);
      const priorImages = scenario.includes("prior-images");
      const exhaustedTarget = scenario.includes("exhausted-target");
      const replaceNative = scenario.includes("replacement");
      const capacityScenario = modelScenario || scenario.includes("reported-capacity");
      const returning =
        scenario === "large-current-input" ||
        scenario.includes("-change-") ||
        priorImages ||
        exhaustedTarget;
      const targetSelection: ModelSelection = !modelScenario
        ? CLAUDE_MODEL_SELECTION
        : {
            ...CLAUDE_MODEL_SELECTION,
            ...(reasoningScenario
              ? { options: [{ id: "reasoningEffort", value: "low" }] }
              : scenario.includes("option-change")
                ? { options: [{ id: "contextWindow", value: "1m" }] }
                : { model: `${CLAUDE_MODEL_SELECTION.model}-large` }),
          };
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Original partial work" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: scenario.includes("target-estimate")
            ? { 2: "x".repeat(64_000) }
            : {},
          capturedTurns,
          ...(scenario.includes("retry") || scenario.includes("unsent") ? { failStartOnce } : {}),
          ...(replaceNative ? { failResumeOnce, nativeThreadGeneration: generation } : {}),
          ...(exhaustedTarget ? { nativeThreadGeneration: generation } : {}),
          ...(scenario.includes("target-background") || scenario.includes("target-subagent")
            ? {
                pendingBackgroundWork,
                subagentOnlyBackgroundWork: scenario.includes("target-subagent"),
              }
            : {}),
          ...(scenario.includes("reported-capacity")
            ? { initialContextUsage: { usedTokens: 999_999, maxTokens: 1_000_000 } }
            : {}),
          ...(turnUsageScenario
            ? {
                canReuseContextUsage: canReuseCodexContextUsage,
                tokenUsageByRunOrdinal: {
                  2: {
                    usedTokens: replaceNative ? 30_000 : 37_321,
                    maxTokens: replaceNative
                      ? scenario.includes("small")
                        ? 32_000
                        : 64_000
                      : 258_400,
                  },
                },
              }
            : modelScenario
              ? {
                  getModelContextWindow: (selection: ModelSelection) =>
                    selection.model.endsWith("-large") ||
                    selection.options?.some(
                      (option) => option.id === "contextWindow" && option.value === "1m",
                    )
                      ? 1_000_000
                      : 32_000,
                }
              : scenario === "large-current-input" || priorImages || exhaustedTarget
                ? {
                    getModelContextWindow: () =>
                      scenario.includes("target-tight") ? 18_241 : 32_000,
                  }
                : {}),
          ...(scenario.endsWith("-native") || scenario === "large-current-input"
            ? { injectedHistory }
            : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const screenshot: ChatAttachment = {
          type: "image",
          id: "screenshot",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const screenshots = Array.from(
          {
            length:
              scenario.includes("eight") || capacityScenario
                ? 8
                : scenario.includes("pair")
                  ? 2
                  : 1,
          },
          (_, index) => ({ ...screenshot, id: `screenshot-${index}` }),
        );
        const targetOrdinal = returning ? 4 : 2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`regression:${ordinal}`),
            threadId,
            messageId: MessageId.make(`regression:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments:
              turnUsageScenario && ordinal === 2
                ? Array.from({ length: 8 }, (_, index) => ({
                    ...screenshot,
                    id: `prior-${index}`,
                  }))
                : turnUsageScenario && ordinal >= targetOrdinal
                  ? [screenshot, { ...screenshot, id: "current-2" }]
                  : scenario.startsWith("screenshot") &&
                      ordinal >= targetOrdinal &&
                      (!exhaustedTarget || ordinal === targetOrdinal)
                    ? screenshots
                    : priorImages && ordinal === (scenario.startsWith("imported") ? 1 : 2)
                      ? [screenshot]
                      : [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        const wait = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("regression:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Handoff regression",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
        yield* wait(1);
        const write = eventSink.write;
        const spy =
          scenario === "delivery-write-failure"
            ? vi.spyOn(eventSink, "write").mockImplementation((input) =>
                input.events.some(
                  (event) =>
                    event.type === "context-handoff.updated" &&
                    event.payload.delivery?.status === "inline",
                )
                  ? Effect.fail(
                      new EventSink.EventSinkWriteError({
                        eventCount: input.events.length,
                        cause: "bookkeeping unavailable",
                      }),
                    )
                  : write(input),
              )
            : undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
        const current = scenario.startsWith("compact")
          ? "/compact"
          : scenario.includes("target-oversized")
            ? "x".repeat(40_000)
            : capacityScenario && !turnUsageScenario
              ? "x".repeat(70_000)
              : scenario === "large-current-input"
                ? "x".repeat(9_000)
                : "Continue work";
        if (returning) {
          if (scenario.includes("unsent")) yield* Ref.set(failStartOnce, true);
          yield* dispatch(
            2,
            turnUsageScenario
              ? "x".repeat(27_460)
              : scenario.includes("target-estimate")
                ? "x".repeat(12_000)
                : "Establish target",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2);
          if (exhaustedTarget) {
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          }
          if (exhaustedTarget && !scenario.includes("target-estimate")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("exhausted-target-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          if (modelScenario && !turnUsageScenario) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("old-model-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...target,
                    contextUsage: {
                      usedTokens: 30_000,
                      maxTokens: 32_000,
                      autoCompactThreshold: 31_000,
                    },
                  },
                },
              ],
            });
          }
          if (scenario.includes("legacy-replacement")) {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* eventSink.write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          if (scenario.includes("telemetry")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("compacted-context-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 100, maxTokens: 32_000 } },
                },
              ],
            });
          }
          yield* dispatch(
            3,
            priorImages && !replaceNative
              ? "New source constraint " + "q".repeat(9_000)
              : "New source constraint",
            CODEX_MODEL_SELECTION,
          );
          yield* wait(3);
        }
        if (replaceNative) {
          // Switching back to Codex already released Claude's session.
          yield* Ref.set(failResumeOnce, true);
        }
        if (scenario.includes("retry")) yield* Ref.set(failStartOnce, true);
        if (scenario.includes("target-background") || scenario.includes("target-subagent"))
          yield* Ref.set(pendingBackgroundWork, true);
        yield* dispatch(targetOrdinal, current, targetSelection);
        yield* wait(targetOrdinal);
        if (scenario.includes("retry")) {
          const failed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(failed.runs.at(-1)?.status, "failed");
          const failedUsage = failed.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!.contextUsage;
          if (reasoningScenario || scenario.includes("turn-usage")) {
            assert.deepEqual(failedUsage, { usedTokens: 37_321, maxTokens: 258_400 });
          } else {
            assert.deepEqual(failedUsage, { usedTokens: 30_000, maxTokens: 1_000_000 });
          }
          if (reasoningScenario) {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach-before-reasoning-retry"),
              threadId,
              providerSessionId: target.providerSessionId!,
            });
            yield* worker.drain();
          }
          yield* dispatch(targetOrdinal + 1, current, targetSelection);
          yield* wait(targetOrdinal + 1);
        }
        if (reasoningScenario && replaceNative) {
          const replaced = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            replaced.runs.at(-1)?.status,
            scenario.includes("small") ? "failed" : "completed",
          );
          const target = replaced.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          assert.isNull(target.contextUsage);
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.driver,
            scenario.includes("small") ? CODEX_DRIVER : CLAUDE_DRIVER,
          );
          return;
        }
        if (replaceNative) {
          if (scenario.includes("legacy-replacement")) {
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            const handoff = recovered.contextHandoffs.at(-1)!;
            const { history: _history, ...legacyHandoff } = handoff;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("legacy-replacement-handoff"),
                  type: "context-handoff.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...legacyHandoff,
                    delivery: {
                      nativeThreadId: handoff.delivery!.nativeThreadId,
                      status: handoff.delivery!.status,
                      itemIds: [],
                    },
                  },
                },
              ],
            });
          }
          yield* dispatch(
            targetOrdinal + 1,
            "Continue after native replacement",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 1);
          yield* dispatch(
            targetOrdinal + 2,
            "Another source constraint " + "q".repeat(9_000),
            CODEX_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 2);
          yield* dispatch(targetOrdinal + 3, current, CLAUDE_MODEL_SELECTION);
          yield* wait(targetOrdinal + 3);
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        if (
          scenario.includes("target-oversized") ||
          scenario.includes("target-tight") ||
          scenario.includes("target-background") ||
          scenario.includes("target-subagent")
        ) {
          assert.equal(projection.runs.at(-1)?.status, "failed");
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(projection.messages.at(-1)!.text, current);
          assert.deepEqual(projection.messages.at(-1)!.attachments, screenshots);
          if (scenario.includes("target-background") || scenario.includes("target-subagent")) {
            assert.isTrue(yield* Ref.get(pendingBackgroundWork));
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.",
            );
          }
          return;
        }
        // A session that cannot take injected history has nothing native to compact yet.
        assert.equal(
          projection.runs.at(-1)?.status,
          scenario === "compact-legacy" ? "failed" : "completed",
        );
        if (exhaustedTarget) {
          assert.equal(yield* Ref.get(generation), 2);
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.driver === CLAUDE_DRIVER,
          );
          assert.notEqual(turns[0]!.nativeThreadId, turns[1]!.nativeThreadId);
          const latestRun = projection.runs.at(-1)!;
          assert.equal(
            projection.attempts.find((attempt) => attempt.id === latestRun.activeAttemptId)!
              .nativeThreadId,
            turns[1]!.nativeThreadId,
          );
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : turns[1]!.text;
          assert.include(context, "Original request with constraints");
          assert.include(context, "Original partial work");
          assert.include(context, "New source constraint");
          assert.include(turns[1]!.text, current);
          assert.deepEqual(turns[1]!.attachments, screenshots);
          const historyBeforeFollowup = yield* Ref.get(injectedHistory);
          yield* dispatch(5, "Continue after automatic recovery", CLAUDE_MODEL_SELECTION);
          yield* wait(5);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Continue after automatic recovery",
          );
          assert.deepEqual(yield* Ref.get(injectedHistory), historyBeforeFollowup);
          if (scenario.includes("target-estimate")) {
            yield* dispatch(6, "Another source turn", CODEX_MODEL_SELECTION);
            yield* wait(6);
            yield* dispatch(7, "Return after recovery", CLAUDE_MODEL_SELECTION);
            yield* wait(7);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
            assert.equal(yield* Ref.get(generation), 2);
          }
          return;
        }
        if (priorImages) {
          const handoff = projection.contextHandoffs.at(-1)!;
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : (yield* Ref.get(capturedTurns)).at(-1)!.text;
          const shouldFit =
            turnUsageScenario ||
            scenario.startsWith("imported") ||
            scenario.includes("telemetry") ||
            scenario.includes("unsent") ||
            replaceNative;
          const sourceText =
            `${replaceNative ? "Another" : "New"} source constraint ` + "q".repeat(9_000);
          const sourceItem = projection.turnItems.find(
            (item) => item.type === "user_message" && item.text === sourceText,
          )!;
          assert.isDefined(sourceItem);
          if (shouldFit) {
            assert.include(context, sourceText);
            assert.include(
              projection.contextHandoffs
                .filter(
                  (record) =>
                    record.targetRunId ===
                    (scenario.includes("retry")
                      ? projection.runs.find((run) => run.ordinal === targetOrdinal)!.id
                      : projection.runs.at(-1)!.id),
                )
                .flatMap((record) => record.delivery?.itemIds ?? []),
              sourceItem.id,
            );
          } else {
            assert.notInclude(context, "q".repeat(9_000));
            assert.isAbove(handoff.delivery!.omittedItemIds!.length, 0);
          }
          const latestRun = projection.runs.at(-1)!;
          const latestAttempt = projection.attempts.find(
            (attempt) => attempt.id === latestRun.activeAttemptId,
          )!;
          const target = projection.providerThreads.find(
            (thread) => thread.id === latestAttempt.providerThreadId,
          )!;
          assert.equal(latestAttempt.nativeThreadId, target.nativeThreadRef!.nativeId);
          if (turnUsageScenario) {
            if (replaceNative) assert.isNull(target.contextUsage);
            else assert.deepEqual(target.contextUsage, { usedTokens: 37_321, maxTokens: 258_400 });
            assert.lengthOf((yield* Ref.get(capturedTurns)).at(-1)!.attachments, 2);
          }
          if (replaceNative) assert.equal(yield* Ref.get(generation), 2);
          return;
        }
        const handoff = projection.contextHandoffs.at(-1)!;
        if (scenario.startsWith("screenshot")) {
          assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, screenshots);
        }
        if (scenario === "compact-legacy") {
          const { history: _history, ...legacyHandoff } = handoff;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("legacy-handoff-shape"),
                type: "context-handoff.updated",
                threadId,
                runId: handoff.targetRunId,
                occurredAt: yield* DateTime.now,
                payload: legacyHandoff,
              },
            ],
          });
          assert.isUndefined(handoff.delivery);
          yield* dispatch(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
          yield* wait(3);
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(-1)?.delivery
              ?.status,
            "inline",
          );
        } else if (
          scenario === "delivery-write-failure" ||
          (scenario.startsWith("screenshot") && scenario.endsWith("fallback"))
        ) {
          assert.equal(
            handoff.delivery?.status,
            scenario.startsWith("screenshot") ? "inline" : "pending",
          );
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
        } else {
          assert.equal(handoff.delivery?.status, "injected");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
          assert.include(
            yield* encodeJson(yield* Ref.get(injectedHistory)),
            "Original request with constraints",
          );
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${scenario}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );
  it.live.each([
    "turn-start",
    "injection",
    "large-missed-request",
    "exhausted-target-retry",
  ] as const)(
    "recovers %s failure without duplicating history in the same native thread",
    (failure) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`handoff-retry-${failure}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failOnce = yield* Ref.make(true);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Original partial work" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            getModelContextWindow: () => 32_000,
            ...(failure !== "injection"
              ? { failStartOnce: failOnce }
              : { failInjectionOnce: failOnce }),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`retry:${ordinal}`),
              threadId,
              messageId: MessageId.make(`retry:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const wait = (ordinal: number, status: "failed" | "completed") =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
              Effect.andThen(
                Effect.gen(function* () {
                  assert.equal(
                    (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                    status,
                  );
                }),
              ),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("retry:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Handoff retry",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
          yield* wait(1, "completed");
          yield* dispatch(
            2,
            failure === "large-missed-request" ? "x".repeat(7_000) : "First target request",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2, "failed");
          const failed = yield* orchestrator.getThreadProjection(threadId);
          const failedHandoff = failed.contextHandoffs.at(-1)!;
          assert.equal(
            failedHandoff.delivery?.status,
            failure !== "injection" ? "injected" : "pending",
          );
          const historyBeforeRetry = (yield* Ref.get(injectedHistory)).length;
          if (failure === "exhausted-target-retry") {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("exhausted-retry-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          const retryText =
            failure === "large-missed-request" ? "y".repeat(10_000) : "Retry target request";
          yield* dispatch(3, retryText, CLAUDE_MODEL_SELECTION);
          yield* wait(3, "completed");
          const retried = yield* orchestrator.getThreadProjection(threadId);
          const lastTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.equal(lastTurn.text, retryText);
          if (failure !== "injection" && failure !== "exhausted-target-retry") {
            const delta = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            if (failure === "large-missed-request") {
              assert.include(delta, "omitted 1 item.");
              const missedRequest = retried.turnItems.find(
                (item) => item.type === "user_message" && item.text === "x".repeat(7_000),
              )!;
              const delivery = retried.contextHandoffs.at(-1)!.delivery!;
              assert.include(delivery.omittedItemIds ?? [], missedRequest.id);
              assert.notInclude(delivery.itemIds, missedRequest.id);
            } else assert.include(delta, "First target request");
            assert.notInclude(delta, "Original request with constraints");
            assert.notInclude(delta, "Original partial work");
            assert.equal(yield* Ref.get(generation), 1);
          } else {
            assert.equal(yield* Ref.get(generation), 2);
            assert.notEqual(
              retried.contextHandoffs.at(-1)?.delivery?.nativeThreadId,
              failedHandoff.delivery?.nativeThreadId,
            );
            const newHistory = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            assert.include(newHistory, "Original request with constraints");
            assert.include(newHistory, "Original partial work");
            assert.notInclude(newHistory, "Retry target request");
          }
          const beforeFollowup = yield* Ref.get(injectedHistory);
          const followup = "z".repeat(6_000);
          yield* dispatch(4, followup, CLAUDE_MODEL_SELECTION);
          yield* wait(4, "completed");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, followup);
          assert.deepEqual(yield* Ref.get(injectedHistory), beforeFollowup);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.length,
            retried.contextHandoffs.length,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `handoff-retry-${failure}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live("keeps a native session whose stored prose is far below an unreported window", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("handoff-estimate-headroom");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const generation = yield* Ref.make(0);
      // About 112 KB of ordinary English is about 25k tokens: a quarter of a 128k window.
      const prose = "The quick brown fox jumps over the lazy dog. ".repeat(2_500);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Source work" },
          capturedTurns,
        }),
        // No window and no usage, like an ACP registry agent that sends no usage_update.
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: prose },
          capturedTurns,
          nativeThreadGeneration: generation,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`headroom:${ordinal}`),
            threadId,
            messageId: MessageId.make(`headroom:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        const wait = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("headroom:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Handoff estimate headroom",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* dispatch(1, "Write the long report", CLAUDE_MODEL_SELECTION);
        yield* wait(1);
        yield* dispatch(2, "Continue elsewhere", CODEX_MODEL_SELECTION);
        yield* wait(2);
        yield* dispatch(3, "Back to the first provider", CLAUDE_MODEL_SELECTION);
        yield* wait(3);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "completed",
        );
        // A second generation means Onicode discarded the native session as full.
        assert.equal(yield* Ref.get(generation), 1);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "handoff-estimate-headroom",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  const importedNativeSessionScenario = (
    scenario:
      | "first-send"
      | "after-failed-switch"
      | "compact-after-switch"
      | "other-after-failed-switch"
      | "resume-fails"
      | "edit-first-turn"
      | "edit-first-turn-then-switch"
      | "edit-first-turn-during-rollback"
      | "edit-first-turn-truncating"
      | "edit-imported-first-turn",
  ) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`imported-native-session-${scenario}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // A V1 migration has no native session: its first turn gets the history in a handoff.
      const migratedFromV1 =
        scenario === "edit-first-turn" ||
        scenario === "edit-first-turn-then-switch" ||
        scenario === "edit-first-turn-during-rollback" ||
        scenario === "edit-first-turn-truncating";
      const editsFirstTurn = migratedFromV1 || scenario === "edit-imported-first-turn";
      const claudeOrdinal =
        scenario === "after-failed-switch" ||
        scenario === "edit-first-turn" ||
        scenario === "edit-first-turn-during-rollback" ||
        scenario === "edit-first-turn-truncating" ||
        scenario === "edit-imported-first-turn"
          ? 2
          : scenario === "edit-first-turn-then-switch"
            ? 3
            : 1;
      const racesRollback = scenario === "edit-first-turn-during-rollback";
      const holdRollback = {
        held: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          // ACP cannot truncate, so its rollback swaps in an empty session.
          capabilities:
            scenario === "edit-imported-first-turn"
              ? AcpProviderCapabilitiesV2
              : ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "OK", [claudeOrdinal]: "PELICAN" },
          capturedTurns,
          failImportedResume: scenario === "resume-fails",
          // Like Cursor, rolling back to the start opens an empty agent on the same row.
          ...(editsFirstTurn
            ? {
                nativeThreadGeneration: yield* Ref.make(0),
                ...(racesRollback ? { holdRollback } : {}),
                // Like Codex, truncating keeps the native id but drops the turn's inline handoff.
                rollback:
                  scenario === "edit-first-turn-truncating"
                    ? ("truncates" as const)
                    : ("replaces_native_thread" as const),
              }
            : {}),
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          // A switch away after Edit from here completes, so no run is left without history.
          ...(scenario === "edit-first-turn-then-switch"
            ? {}
            : { failedRunOrdinals: new Set([1]) }),
        }),
        makeTestAdapter({
          instanceId: GROK_MODEL_SELECTION.instanceId,
          driver: GROK_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          modelSelection: GROK_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("imported-native:create"),
          threadId,
          projectId,
          createdBy: "system",
          creationSource: "server",
          title: "Imported Claude Code session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        // The rows AgentSessionImporter writes: imported messages without a run,
        // bound to the strong native session they came from.
        const created = yield* orchestrator.getThreadProjection(threadId);
        const at = created.thread.createdAt;
        const providerThread: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("provider-thread:imported-native"),
          driver: CLAUDE_DRIVER,
          providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: CLAUDE_DRIVER,
            nativeId: "native-session",
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
        };
        const common = {
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("imported-native:thread"),
              type: "thread.metadata-updated",
              threadId,
              providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
              occurredAt: at,
              payload: {
                ...created.thread,
                historyOrigin: "v1_import",
                activeProviderThreadId: migratedFromV1 ? null : providerThread.id,
              },
            },
            // AgentSessionImporter writes each message's row alongside its turn item.
            {
              id: EventId.make("imported-native:user-message"),
              type: "message.updated",
              threadId,
              occurredAt: at,
              payload: {
                createdBy: "user",
                creationSource: "server",
                id: MessageId.make("imported-native:user"),
                threadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "Remember the code word PELICAN.",
                attachments: [],
                streaming: false,
                createdAt: at,
                updatedAt: at,
              },
            },
            {
              id: EventId.make("imported-native:user"),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...common,
                id: TurnItemId.make("imported-native:user"),
                ordinal: 1,
                createdBy: "user",
                creationSource: "server",
                type: "user_message",
                messageId: MessageId.make("imported-native:user"),
                inputIntent: "turn_start",
                text: "Remember the code word PELICAN.",
                attachments: [],
              },
            },
            {
              id: EventId.make("imported-native:assistant"),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...common,
                id: TurnItemId.make("imported-native:assistant"),
                ordinal: 2,
                type: "assistant_message",
                messageId: MessageId.make("imported-native:assistant"),
                text: "OK",
                streaming: false,
              },
            },
            ...(migratedFromV1
              ? []
              : [
                  {
                    id: EventId.make("imported-native:provider-thread"),
                    type: "provider-thread.updated" as const,
                    threadId,
                    driver: CLAUDE_DRIVER,
                    providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                    occurredAt: at,
                    payload: providerThread,
                  },
                ]),
          ],
        });
        const send = (
          ordinal: number,
          modelSelection: ModelSelection,
          text = "What was the code word?",
        ) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`imported-native:${ordinal}`),
              threadId,
              messageId: MessageId.make(`imported-native:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
        if (scenario === "after-failed-switch") yield* send(1, CODEX_MODEL_SELECTION);
        if (scenario === "other-after-failed-switch") {
          yield* send(1, CODEX_MODEL_SELECTION);
          yield* send(2, GROK_MODEL_SELECTION);
          const switched = yield* orchestrator.getThreadProjection(threadId);
          const grokRun = switched.runs[1];
          assert.equal(grokRun?.status, "completed");
          const grokTurn = (yield* Ref.get(capturedTurns)).findLast(
            (turn) => turn.driver === GROK_DRIVER,
          );
          assert.include(grokTurn?.text ?? "", "Remember the code word PELICAN.");
          // The import came from the imported session, not the switch that failed in between.
          assert.deepEqual(
            switched.contextHandoffs
              .filter(
                (handoff) =>
                  handoff.strategy === "manual_context" && handoff.targetRunId === grokRun?.id,
              )
              .map((handoff) => handoff.fromProviderThreadIds),
            [[providerThread.id]],
          );
          return;
        }
        if (scenario === "compact-after-switch") {
          yield* send(1, CODEX_MODEL_SELECTION, "/compact");
          const compacted = yield* orchestrator.getThreadProjection(threadId);
          // The import reaches Codex only with a prompt, so there is nothing to compact yet.
          assert.isEmpty(yield* Ref.get(capturedTurns));
          assert.equal(compacted.runs[0]?.status, "failed");
          assert.deepEqual(
            compacted.turnItems
              .filter((item) => item.runId === compacted.runs[0]?.id)
              .map((item) => [item.type, item.status]),
            [
              ["handoff", "completed"],
              ["user_message", "completed"],
              ["compaction", "failed"],
            ],
          );
          return;
        }
        if (editsFirstTurn) {
          yield* send(1, CLAUDE_MODEL_SELECTION);
          const baseline = (yield* orchestrator.getThreadProjection(threadId)).checkpoints.find(
            (checkpoint) => (checkpoint.appRunOrdinal ?? 0) === 0 && checkpoint.status === "ready",
          );
          if (baseline === undefined) {
            return yield* Effect.die("Expected a checkpoint before the first turn.");
          }
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make("imported-native:rollback"),
            threadId,
            scopeId: baseline.scopeId,
            checkpointId: baseline.id,
            restoreFiles: false,
          });
          if (racesRollback) {
            // Another client sends while the rollback is still emptying the session.
            yield* Deferred.await(holdRollback.held);
            const sending = yield* send(claudeOrdinal, CLAUDE_MODEL_SELECTION).pipe(
              Effect.forkChild,
            );
            yield* Deferred.succeed(holdRollback.release, undefined);
            yield* Fiber.join(sending);
          } else {
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === 1 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          }
          if (scenario === "edit-first-turn-then-switch") yield* send(2, CODEX_MODEL_SELECTION);
        }
        if (!racesRollback) yield* send(claudeOrdinal, CLAUDE_MODEL_SELECTION);

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const claudeTurn = (yield* Ref.get(capturedTurns)).findLast(
          (turn) => turn.driver === CLAUDE_DRIVER,
        );
        if (editsFirstTurn) {
          // The rollback emptied the session that held the import, so the next turn carries it again.
          assert.equal(projection.runs[0]?.status, "rolled_back");
          assert.equal(
            (claudeTurn?.text ?? "").split("Remember the code word PELICAN.").length - 1,
            1,
          );
          return;
        }
        const importHandoffTargets = projection.contextHandoffs
          .filter((handoff) => handoff.strategy === "manual_context")
          .map((handoff) => handoff.toProviderThreadId);
        if (scenario === "resume-fails") {
          // The replacement session is empty, so the recovery summary carries the import.
          assert.notEqual(claudeTurn?.nativeThreadId, "native-session");
          assert.deepEqual(
            projection.contextHandoffs.map((handoff) => handoff.strategy),
            ["full_thread_summary"],
          );
          assert.include(claudeTurn?.text ?? "", "Remember the code word PELICAN.");
          return;
        }
        assert.equal(claudeTurn?.nativeThreadId, "native-session");
        assert.notInclude(importHandoffTargets, providerThread.id);
        assert.lengthOf(importHandoffTargets, scenario === "after-failed-switch" ? 1 : 0);
        if (scenario === "first-send") assert.deepEqual(projection.contextHandoffs, []);
        if (scenario === "after-failed-switch") {
          const codexRun = projection.runs[0];
          const handoffItem = projection.turnItems.find(
            (item) => item.type === "handoff" && item.runId === codexRun?.id,
          );
          assert.equal(
            handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
            codexRun?.contextHandoffId,
          );
          assert.equal(handoffItem?.title, "Imported context");
          // The imported session is the source, so the divider names where the context came from.
          assert.deepInclude(handoffItem, {
            fromProviderThreadIds: [providerThread.id],
            fromProviderInstanceIds: [CLAUDE_MODEL_SELECTION.instanceId],
            fromModelSelections: [CLAUDE_MODEL_SELECTION],
          });
          assert.deepEqual(
            projection.contextHandoffs.find((handoff) => handoff.id === codexRun?.contextHandoffId)
              ?.fromProviderThreadIds,
            [providerThread.id],
          );
        }
        assert.notInclude(claudeTurn?.text ?? "", "Remember the code word PELICAN.");
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `imported-native-session-${scenario}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    });
  it.live("resumes an imported native session without resending its history", () =>
    importedNativeSessionScenario("first-send"),
  );
  it.live("returns to an imported native session without resending its history", () =>
    importedNativeSessionScenario("after-failed-switch"),
  );
  it.live("names an imported session as the source after a failed switch in between", () =>
    importedNativeSessionScenario("other-after-failed-switch"),
  );
  it.live("compacts nothing on switching away from an imported native session", () =>
    importedNativeSessionScenario("compact-after-switch"),
  );
  it.live("recovers an imported native session's history when its resume fails", () =>
    importedNativeSessionScenario("resume-fails"),
  );
  it.live("resends a V1 import's history after Edit from here empties its session", () =>
    importedNativeSessionScenario("edit-first-turn"),
  );
  it.live("resends a V1 import's history on returning after a switch Edit from here preceded", () =>
    importedNativeSessionScenario("edit-first-turn-then-switch"),
  );
  it.live("resends a V1 import's history to a message sent during Edit from here", () =>
    importedNativeSessionScenario("edit-first-turn-during-rollback"),
  );
  it.live("resends a V1 import's history after Edit from here truncates its session", () =>
    importedNativeSessionScenario("edit-first-turn-truncating"),
  );
  it.live("recovers an imported session's history after Edit from here replaces it", () =>
    importedNativeSessionScenario("edit-imported-first-turn"),
  );

  it.live.each([
    "live",
    "legacy",
    "raw-error",
    "other-error",
    "repaired-native",
    "background",
  ] as const)("recovers invalid encrypted Codex history on the next prompt: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("codex-rejected-history");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const rejectedNativeThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
        const pendingBackgroundWork = yield* Ref.make(false);
        const code =
          scenario === "raw-error"
            ? "other"
            : scenario === "other-error"
              ? "serverOverloaded"
              : "invalid_encrypted_content";
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            rejectedNativeThreads,
            pendingBackgroundWork,
            subagentOnlyBackgroundWork: true,
            failedRunOrdinals: new Set([2]),
            failure: makeProviderFailure({
              code,
              message:
                scenario === "raw-error"
                  ? JSON.stringify({
                      error: {
                        code: "invalid_encrypted_content",
                        message: "Encrypted content could not be verified",
                      },
                    })
                  : "Encrypted content could not be verified",
              class: "provider_error",
            }),
            responseByRunOrdinal: { 1: "BASELINE_OK", 3: "RECOVERY_OK", 4: "FOLLOWUP_OK" },
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = Effect.fn("rejectedHistory.dispatch")(function* (
            ordinal: number,
            text: string,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rejected:${ordinal}`),
              threadId,
              messageId: MessageId.make(`rejected:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("rejected:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Rejected Codex history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal(
            (yield* dispatch(1, "Reply BASELINE_OK; remember the constraint")).runs.at(-1)?.status,
            "completed",
          );
          const failed = yield* dispatch(2, "Continue using encrypted history");
          assert.equal(failed.runs.at(-1)?.status, "failed");
          assert.isTrue(
            failed.turnItems.some((item) => item.type === "error" && item.failure.code === code),
          );
          if (scenario === "legacy") {
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("rejected:detach"),
              threadId,
              providerSessionId: failed.providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
          }
          if (scenario === "legacy") {
            yield* (yield* EventSink.EventSinkV2).write({
              events: failed.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...attempt }, index) => ({
                  id: EventId.make(`rejected:legacy:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: attempt,
                }),
              ),
            });
          }
          if (scenario === "repaired-native") {
            const providerThread = failed.providerThreads[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("rejected:repaired-native"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: {
                    ...providerThread,
                    nativeThreadRef: {
                      ...providerThread.nativeThreadRef!,
                      nativeId: "already-repaired",
                    },
                  },
                },
              ],
            });
          }
          if (scenario === "background") yield* Ref.set(pendingBackgroundWork, true);
          const recovered = yield* dispatch(3, "huh");
          if (scenario === "repaired-native") {
            assert.equal(recovered.runs.at(-1)?.status, "completed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(recovered.contextHandoffs, 0);
            return;
          }
          if (scenario === "other-error" || scenario === "background") {
            assert.equal(recovered.runs.at(-1)?.status, "failed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(yield* Ref.get(capturedTurns), scenario === "background" ? 2 : 3);
            if (scenario === "background") {
              yield* Ref.set(pendingBackgroundWork, false);
              assert.equal(
                (yield* dispatch(4, "Continue after the worker finished")).runs.at(-1)?.status,
                "completed",
              );
              assert.equal(yield* Ref.get(generation), 2);
            }
            return;
          }
          assert.equal(recovered.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, 3);
          assert.equal(turns[2]!.text, "huh");
          assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
          assert.equal(turns[2]!.providerThreadId, turns[1]!.providerThreadId);
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          assert.include(history, "remember the constraint");
          assert.include(history, "BASELINE_OK");
          assert.notInclude(history, '"encrypted_content"');
          assert.notInclude(history, "huh");
          assert.isTrue(
            recovered.turnItems.some(
              (item) => item.type === "assistant_message" && item.text === "RECOVERY_OK",
            ),
          );
          const next = yield* dispatch(4, "ok");
          assert.equal(next.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns))[3]!.nativeThreadId,
            turns[2]!.nativeThreadId,
          );
          assert.equal(yield* encodeJson(yield* Ref.get(injectedHistory)), history);
          assert.equal(next.contextHandoffs.length, recovered.contextHandoffs.length);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "codex-rejected-history",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each(["native", "legacy", "buffered wake"] as const)(
    "starts a replacement native thread as new after the resume fallback with %s attempts",
    (attempts) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("resume-fallback-native-turns");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runToCompletion = Effect.fn("runToCompletion")(function* (
            ordinal: number,
            wake = false,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`resume-fallback:${ordinal}`),
              threadId,
              messageId: MessageId.make(`resume-fallback:${ordinal}`),
              ...(wake
                ? {
                    createdBy: "agent" as const,
                    creationSource: "provider" as const,
                    notification: {
                      source: { kind: "background_task" as const },
                      outcome: "updated" as const,
                      summary: "Background activity updated",
                    },
                  }
                : { createdBy: "user" as const, creationSource: "web" as const }),
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: wake ? { type: "queue_after_active" } : { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("resume-fallback:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runToCompletion(1);
          const providerThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.at(0);
          if (providerThread === undefined || providerThread.providerSessionId === null) {
            return yield* Effect.die("Expected a provider session after the first turn.");
          }
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("resume-fallback:detach"),
            threadId,
            providerSessionId: providerThread.providerSessionId,
          });
          yield* worker.drain();
          if (attempts === "legacy") {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* (yield* EventSink.EventSinkV2).write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`resume-fallback-legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          yield* Ref.set(failResumeOnce, true);
          yield* runToCompletion(2, attempts === "buffered wake");
          yield* runToCompletion(3);

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 3);
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.isAbove(turns[1]?.providerTurnOrdinal ?? 0, 1);
          assert.isFalse(turns[1]?.nativeThreadHasTurns);
          assert.equal(turns[2]?.nativeThreadId, turns[1]?.nativeThreadId);
          assert.isTrue(turns[2]?.nativeThreadHasTurns);
          // Buffered wake output stays with the lost session, so the fresh one gets a prompt.
          if (attempts === "buffered wake") {
            assert.equal(turns[1]?.creationSource, "server");
            assert.include(turns[1]?.text, "Request 1");
            assert.include(turns[1]?.text, "can no longer be resumed");
          }

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run2 = projection.runs[1]!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.targetRunId === run2.id,
          );
          assert.deepEqual(
            projection.turnItems
              .filter((item) => item.runId === run2.id)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .slice(0, 2)
              .map((item) => (item.type === "handoff" ? item.contextHandoffId : item.type)),
            [handoff?.id, attempts === "buffered wake" ? "notification" : "user_message"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "resume-fallback-native-turns",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  const unverifiedReplacementHarness = <A, E, R>(
    name: string,
    adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
    body: (helpers: {
      readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
      readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
      readonly dispatchRequest: (
        ordinal: number,
        selection: ModelSelection,
        text?: string,
      ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
      readonly awaitSettled: (
        ordinal: number,
      ) => Effect.Effect<
        number,
        Orchestrator.OrchestratorV2Error | EffectWorker.OrchestrationEffectWorkerError
      >;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(name);
        return yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("unverified-replacement:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Unverified replacement",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          return yield* body({
            orchestrator,
            worker,
            dispatchRequest: (ordinal, selection, text = `Request ${ordinal}`) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`unverified-replacement:${ordinal}`),
                threadId,
                messageId: MessageId.make(`unverified-replacement:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              }),
            awaitSettled: (ordinal) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" ||
                      event.payload.status === "failed" ||
                      event.payload.status === "interrupted"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              ),
          });
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              ProviderAdapterRegistry.layerFromAdapters(adapters),
            ),
          ),
        );
      }),
    );
  // Replacement bookkeeping is a full-thread summary handoff plus a resume-fallback transfer.
  const replacementRecordsFor = (projection: OrchestrationV2ThreadProjection, runId: string) => [
    ...projection.contextHandoffs.filter(
      (handoff) => handoff.targetRunId === runId && handoff.strategy === "full_thread_summary",
    ),
    ...projection.contextTransfers.filter(
      (transfer) =>
        transfer.targetRunId === runId && transfer.id.includes("provider_resume_fallback"),
    ),
  ];

  it.live("fails honestly when the provider reuses its session for a context handoff", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused",
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 2: `Source work ${"s".repeat(12_000)}` },
            capturedTurns,
          }),
          // Without a generation every ensureThread returns the same native id, like Muse.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            getModelContextWindow: () => 32_000,
          }),
        ],
        ({ orchestrator, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads[0]!;
            // The native session has no room left for the returning handoff.
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("unverified-replacement-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 31_000, maxTokens: 32_000 } },
                },
              ],
            });
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION);
            yield* awaitSettled(2);
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run3 = projection.runs.at(-1)!;
            assert.equal(run3.status, "failed");
            assert.deepEqual(replacementRecordsFor(projection, run3.id), []);
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "claudeAgent provider protocol error: the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session.",
            );
            assert.deepEqual(
              (yield* Ref.get(capturedTurns)).map((turn) => turn.driver),
              [CLAUDE_DRIVER, CODEX_DRIVER],
            );
          }),
      );
    }),
  );

  it.live("fails without retrying when a failed resume's replacement reuses the session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-resume",
        [
          // Without a generation every ensureThread returns the same native id, like Muse.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            // Only the first attempt fails to resume; a retry would find the session loaded.
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run2 = projection.runs.at(-1)!;
            assert.equal(run2.status, "failed");
            assert.deepEqual(replacementRecordsFor(projection, run2.id), []);
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "claudeAgent provider protocol error: the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session.",
            );
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  // regression: #44152 agy lost the trajectory while Onicode still held the thread as loaded.
  it.live(
    "recovers in a fresh native session when the turn start finds the native session gone",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const loseNativeSessionOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "lost-native-session-on-start",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              loseNativeSessionOnce,
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ],
          ({ orchestrator, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* Ref.set(loseNativeSessionOnce, true);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);

              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run2 = projection.runs.at(-1)!;
              const failure = projection.turnItems.findLast((item) => item.type === "error");
              assert.equal(
                run2.status,
                "completed",
                `turn 2 failed: ${failure?.type === "error" ? failure.failure.message : "no error item"}`,
              );
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(turns.length, 2);
              assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
            }),
        );
      }),
  );

  // regression: #46045 the agent's stdout broke during session/load at turn start.
  it.live(
    "recovers in a fresh native session when session/load at turn start fails in transport",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const loseNativeSessionOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "lost-native-session-transport",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              loseNativeSessionOnce,
              lostNativeSessionCause: new EffectAcpErrors.AcpTransportError({
                detail: "Antigravity sent a protocol line that is too large.",
                cause: new Error("protocol line too large"),
              }),
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ],
          ({ orchestrator, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* Ref.set(loseNativeSessionOnce, true);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);

              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run2 = projection.runs.at(-1)!;
              const failure = projection.turnItems.findLast((item) => item.type === "error");
              assert.equal(
                run2.status,
                "completed",
                `turn 2 failed: ${failure?.type === "error" ? failure.failure.message : "no error item"}`,
              );
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(turns.length, 2);
              assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
            }),
        );
      }),
  );

  // regression: #44152 a retry after the replacement failed to open prompted the lost session.
  it.live("keeps recovering after the replacement session fails to open", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const failForcedNativeThreadOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        "replacement-open-fails",
        [
          makeTestAdapter({
            instanceId: GROK_MODEL_SELECTION.instanceId,
            driver: GROK_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            modelSelection: GROK_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            failForcedNativeThreadOnce,
            // Like ACP: a thread marked broken is never resumed.
            brokenRunOrdinals: new Set(),
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, GROK_MODEL_SELECTION);
            yield* awaitSettled(1);
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("replacement-open-fails:detach"),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* Ref.set(failForcedNativeThreadOnce, true);
            yield* dispatchRequest(2, GROK_MODEL_SELECTION);
            yield* awaitSettled(2);
            const projection = yield* orchestrator.getThreadProjection(threadId);
            if (projection.runs.at(-1)!.status !== "completed") {
              yield* dispatchRequest(3, GROK_MODEL_SELECTION);
              yield* awaitSettled(3);
            }

            const turns = yield* Ref.get(capturedTurns);
            assert.isAbove(turns.length, 1);
            for (const turn of turns.slice(1)) {
              assert.notEqual(turn.nativeThreadId, turns[0]!.nativeThreadId);
            }
          }),
      );
    }),
  );

  it.live.each([
    { name: "rewinding", capabilities: ClaudeProviderCapabilitiesV2 },
    // Without rollback, a session that lacks kept turns is replaced again on the next prompt.
    { name: "non-rewinding", capabilities: AcpProviderCapabilitiesV2 },
  ])("compacts nothing instead of opening an empty $name session", ({ name, capabilities }) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        `replacement-compact-${name}`,
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make(`replacement-compact-${name}:detach`),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION, "/compact");
            yield* awaitSettled(2);
            const compacted = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(compacted.runs.at(-1)?.status, "failed");
            const run2 = compacted.runs.at(-1)!.id;
            assert.deepEqual(
              compacted.turnItems
                .filter((item) => item.runId === run2)
                .map((item) => [item.type, item.status]),
              [
                ["user_message", "completed"],
                ["compaction", "failed"],
              ],
            );
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);

            // The session is still lost, so the next prompt opens the replacement.
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 2);
            assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
            assert.include(turns[1]!.text, "Request 1");
            // One recovery, carried by the prompt that opened the replacement.
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(
              recovered.turnItems.filter((item) => item.type === "handoff"),
              1,
            );
            assert.equal(turns[1]!.text.split("Request 1").length - 1, 1);
          }),
      );
    }),
  );

  it.live("compacts nothing in a session that declined the thread's history", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "declined-injection-compact",
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            injectedHistory: yield* Ref.make<ReadonlyArray<unknown>>([]),
            declineInjection: true,
          }),
        ],
        ({ orchestrator, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION, "/compact");
            yield* awaitSettled(2);
            const compacted = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(compacted.runs.at(-1)?.status, "failed");
            const failure = compacted.turnItems.findLast((item) => item.type === "error");
            assert.include(
              failure?.type === "error" ? failure.failure.message : "",
              "Nothing to compact yet",
            );
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);

            yield* dispatchRequest(3, CODEX_MODEL_SELECTION);
            yield* awaitSettled(3);
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 2);
            assert.include(turns[1]!.text, "Request 1");
          }),
      );
    }),
  );

  it.live("keeps failing honestly on the next turn after rejecting a reused session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-next-turn",
        [
          // Resume always fails and every ensureThread returns the same native id.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResume: true,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);
            // The rejected session must not count as loaded, or this turn would skip resume and
            // run on it without the recovery history.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              ["completed", "failed", "failed"],
            );
            assert.deepEqual(replacementRecordsFor(projection, projection.runs[2]!.id), []);
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  it.live("drops replacement bookkeeping when the run stops during replacement", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const replacementRequested = yield* Deferred.make<void>();
      const releaseReplacement = yield* Deferred.make<void>();
      yield* unverifiedReplacementHarness(
        "unverified-replacement-interrupted",
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            beforeForcedNativeThread: Deferred.succeed(replacementRequested, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReplacement)),
            ),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* Deferred.await(replacementRequested);
            const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            assert.equal(run2.status, "starting");
            // run.interrupt would also cancel the start effect, so move the run on directly to
            // reach the window where the replacement session exists but is not yet recorded.
            const settledAt = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("unverified-replacement-interrupted"),
                  type: "run.updated",
                  threadId,
                  runId: run2.id,
                  occurredAt: settledAt,
                  payload: { ...run2, status: "interrupted", completedAt: settledAt },
                },
              ],
            });
            yield* Deferred.succeed(releaseReplacement, undefined);

            // Effects run one at a time per thread, so run 3 settles after run 2's start finishes.
            // The next turn resumes the original native session with no abandoned replacement.
            yield* dispatchRequest(3, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(3);
            const final = yield* orchestrator.getThreadProjection(threadId);
            const run3 = final.runs.at(-1)!;
            assert.equal(final.runs[1]?.status, "interrupted");
            assert.deepEqual(replacementRecordsFor(final, run2.id), []);
            assert.equal(run3.status, "completed");
            assert.deepEqual(replacementRecordsFor(final, run3.id), []);
            assert.equal(
              final.providerThreads[0]?.nativeThreadRef?.nativeId,
              original.nativeThreadRef?.nativeId,
            );
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(turns.length, 2);
            assert.equal(turns[1]?.nativeThreadId, original.nativeThreadRef?.nativeId);
            assert.include(turns[1]!.text, "Request 3");
          }),
      );
    }),
  );

  it.live.each(["an older handoff", "a missed request"] as const)(
    "keeps the latest turn when a resume fallback also delivers %s",
    (older) =>
      Effect.gen(function* () {
        // A run that fails before its provider turn starts is retried as a missed request.
        const missed = older === "a missed request";
        const name = `resume-fallback-handoff-order${missed ? "-missed" : ""}`;
        const cwd = yield* checkpointWorkspace(name);
        const failStartOnce = yield* Ref.make(false);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const oldResult = `old result ${"o".repeat(2_500)}`;
        const latestResult = `latest result ${"l".repeat(2_500)}`;
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: oldResult, 3: latestResult },
            capturedTurns,
            injectedHistory,
            failResume: true,
            ...(missed ? { failStartOnce } : { failedRunOrdinals: new Set([2]) }),
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runAfterDetach = Effect.fn("runAfterDetach")(function* (
            ordinal: number,
            text: string,
          ) {
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId != null) {
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`handoff-order:detach:${ordinal}`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
            }
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`handoff-order:${ordinal}`),
              threadId,
              messageId: MessageId.make(`handoff-order:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("handoff-order:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback handoff order",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runAfterDetach(1, `Original brief ${"b".repeat(9_000)}`);
          yield* Ref.set(failStartOnce, missed);
          yield* runAfterDetach(2, missed ? `Request 2 ${"r".repeat(6_000)}` : "Request 2");
          yield* runAfterDetach(3, "Request 3");
          const historyBeforeRun4 = (yield* Ref.get(injectedHistory)).length;
          yield* runAfterDetach(4, "Request 4");

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            ["completed", "failed", "completed", "completed"],
          );
          const run4NativeThreadId = (yield* Ref.get(capturedTurns)).at(-1)?.nativeThreadId;
          // Run 3's summary already covers run 2's handoff, so run 4's fresh session must not get it again.
          assert.notEqual(
            projection.contextHandoffs.find(
              (handoff) => handoff.targetRunId === projection.runs[1]?.id,
            )?.delivery?.nativeThreadId,
            run4NativeThreadId,
          );
          const run4History = yield* encodeJson(
            (yield* Ref.get(injectedHistory)).slice(historyBeforeRun4),
          );
          assert.include(run4History, "Original brief");
          assert.include(run4History, latestResult);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live.each([
    {
      name: "an ACP rollback that starts a fresh agent session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "a native rollback whose next resume fails",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "truncates",
      failResumeAfterRollback: true,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      // Pi forks into a new native thread that still holds the kept turns.
      name: "a native rollback that forks a new native thread",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: [],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback where no attempt recorded its native session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "legacy_all_turns",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "an ACP rollback of a forked thread to its baseline",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline, then fresh context",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilitiesV2,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      freshAfterRollback: true,
      delivers: [],
      withholds: ["home town is Oslo", "favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback in a thread restarted with fresh context",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "after_fresh_context",
      delivers: ["favourite colour is teal"],
      withholds: ["home town is Oslo", "favourite animal is an otter"],
    },
  ] as const)(
    "gives the agent the kept conversation and not the rewound turn after $name",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const name = `rollback-kept-context-${scenario.driver}-${scenario.history}`;
          const cwd = yield* checkpointWorkspace(name);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const nativeThreadGeneration = yield* Ref.make(0);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: scenario.instanceId,
              driver: scenario.driver,
              capabilities: scenario.capabilities,
              modelSelection: scenario.modelSelection,
              responseByRunOrdinal: { 1: "noted", 2: "noted", 3: "noted" },
              capturedTurns,
              injectedHistory,
              failResumeOnce,
              nativeThreadGeneration,
              rollback: scenario.rollback,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const runToCompletion = Effect.fn("runToCompletion")(function* (
              ordinal: number,
              text: string,
              thread: ThreadId = threadId,
              freshContext = false,
            ) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`${thread}:${ordinal}`),
                threadId: thread,
                messageId: MessageId.make(`${thread}:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection: scenario.modelSelection,
                ...(freshContext ? { freshContext: true } : {}),
                dispatchMode: { type: "start_immediately" },
              });
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === thread &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              );
              yield* worker.drain();
            });
            const createThread = (thread: ThreadId) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`${thread}:create`),
                threadId: thread,
                projectId,
                createdBy: "user",
                creationSource: "web",
                title: "Edit from here",
                modelSelection: scenario.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              });
            if (scenario.history === "forked_to_baseline") {
              const sourceThreadId = ThreadId.make(`${name}:source`);
              yield* createThread(sourceThreadId);
              yield* runToCompletion(
                1,
                "My home town is Oslo. Reply with only the word: noted",
                sourceThreadId,
              );
              yield* orchestrator.dispatch({
                type: "thread.fork",
                commandId: CommandId.make(`${name}:fork`),
                sourceThreadId,
                targetThreadId: threadId,
                sourcePoint: {
                  type: "run",
                  runId: (yield* orchestrator.getThreadProjection(sourceThreadId)).runs[0]!.id,
                },
                createdBy: "user",
                creationSource: "web",
              });
            } else {
              yield* createThread(threadId);
            }
            // Runs before a fresh-context run never reach a provider again.
            const first = scenario.history === "after_fresh_context" ? 2 : 1;
            if (first === 2) {
              yield* runToCompletion(1, "My home town is Oslo. Reply with only the word: noted");
            }
            yield* runToCompletion(
              first,
              "My favourite colour is teal. Reply with only the word: noted",
              threadId,
              first === 2,
            );
            yield* runToCompletion(
              first + 1,
              "My favourite animal is an otter. Reply with only the word: noted",
            );
            const beforeRollback = yield* orchestrator.getThreadProjection(threadId);
            if (scenario.history === "legacy_all_turns") {
              yield* (yield* EventSink.EventSinkV2).write({
                events: beforeRollback.attempts.map(
                  ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                    id: EventId.make(`${name}:legacy-attempt:${index}`),
                    type: "run-attempt.updated" as const,
                    threadId,
                    occurredAt: beforeRollback.thread.createdAt,
                    payload: legacy,
                  }),
                ),
              });
            }
            const keptOrdinal = scenario.history === "forked_to_baseline" ? 0 : first;
            const keptCheckpoint = beforeRollback.checkpoints.find(
              (checkpoint) =>
                (checkpoint.appRunOrdinal ?? 0) === keptOrdinal && checkpoint.status === "ready",
            );
            if (keptCheckpoint === undefined) {
              return yield* Effect.die("Expected a checkpoint after the first turn.");
            }
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              commandId: CommandId.make(`${name}:rollback`),
              threadId,
              scopeId: keptCheckpoint.scopeId,
              checkpointId: keptCheckpoint.id,
              restoreFiles: false,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === first + 1 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
              scenario.history === "forked_to_baseline"
                ? ["rolled_back", "rolled_back"]
                : [...(first === 2 ? ["completed"] : []), "completed", "rolled_back"],
            );
            if (scenario.failResumeAfterRollback) {
              const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
                .providerThreads[0]?.providerSessionId;
              if (providerSessionId == null) {
                return yield* Effect.die("Expected a provider session after the rollback.");
              }
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`${name}:detach`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
            }
            const historyBeforeRun3 = (yield* Ref.get(injectedHistory)).length;
            yield* runToCompletion(
              first + 2,
              "What did I say first?",
              threadId,
              "freshAfterRollback" in scenario,
            );

            const run3 = (yield* Ref.get(capturedTurns)).at(-1);
            const delivered =
              (run3?.text ?? "") +
              (yield* encodeJson((yield* Ref.get(injectedHistory)).slice(historyBeforeRun3)));
            for (const kept of scenario.delivers) {
              assert.include(delivered, kept, "the agent's session lacks this kept turn");
            }
            for (const withheld of scenario.withholds) {
              assert.notInclude(delivered, withheld, "the session holds it or it was rewound");
            }
            if (scenario.name === "an ACP rollback that starts a fresh agent session") {
              const recoveries = (projection: OrchestrationV2ThreadProjection) =>
                projection.contextHandoffs.filter(
                  (handoff) => handoff.strategy === "full_thread_summary",
                ).length;
              const recoveriesBeforeRun4 = recoveries(
                yield* orchestrator.getThreadProjection(threadId),
              );
              const sessionsBeforeRun4 = yield* Ref.get(nativeThreadGeneration);
              yield* runToCompletion(4, "And what did I say second?");
              assert.strictEqual(
                recoveries(yield* orchestrator.getThreadProjection(threadId)),
                recoveriesBeforeRun4,
                "the recovered session holds the kept turns, so the next turn replays nothing",
              );
              assert.strictEqual(yield* Ref.get(nativeThreadGeneration), sessionsBeforeRun4);
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    ["background work", new ClaudeBackgroundWorkBlocksQueryReplacementError()],
    ["an unreadable append file", new ClaudeAppendSystemPromptFileError({ path: "missing.md" })],
    [
      "an MCP registration timeout",
      new ClaudeAgentSdkQueryRunnerError({
        method: "setMcpServers",
        cause: new ClaudeMcpRegistrationTimeoutError(),
      }),
    ],
    // Claude Code ends the query with "No message found with message.uuid" before the prompt.
    [
      "a resume point Claude rejects",
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_DRIVER,
        detail: "Claude provider query ended before the turn could start.",
      }),
    ],
    ["a retired Codex app-server", new CodexAppServerRetiredError()],
    [
      "a session released as the turn started",
      new ProviderSessionManager.ProviderSessionReleasedBeforeTurnError(),
    ],
    [
      "a Codex config read past its deadline",
      new CodexAppServerUnresponsiveError({ method: "config/read" }),
    ],
    [
      "a turn start the exited Codex app-server never received",
      new CodexErrors.CodexAppServerRequestNotSentError({
        method: "turn/start",
        cause: new CodexErrors.CodexAppServerProcessExitedError({ code: 1 }),
      }),
    ],
    // ACP rejects a model it cannot select before sending the prompt.
    [
      "an ACP start that rejected the model",
      new ProviderAdapter.ProviderAdapterTurnStartError({
        driver: GROK_DRIVER,
        threadId,
        providerThreadId: ProviderThreadId.make("provider-thread:acp-refused-start"),
        runId: RunId.make("run:acp-refused-start"),
        refusedBeforePrompt: true,
      }),
    ],
    // Injected history is text only, so a refusal after injection must not settle the image.
    [
      "background work after native history injection",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      true,
    ],
    [
      "a retired Codex app-server that also refused the injection",
      new CodexAppServerRetiredError(),
      "refused",
    ],
    [
      "background work followed by a lost native session",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      false,
      true,
    ],
  ] as const)("retains missed images after %s", ([, refusalCause, inject, loseSession]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("refused-start-keeps-native");
      const failResumeOnce = yield* Ref.make(false);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const refuseStarts = yield* Ref.make(0);
      const generation = yield* Ref.make(0);
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          refuseStarts,
          refusalCause,
          failResumeOnce,
          nativeThreadGeneration: generation,
          ...(inject === true || inject === "refused" ? { injectedHistory } : {}),
          ...(inject === "refused" ? { injectionRefusalCause: refusalCause } : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const missedImage: ChatAttachment = {
          type: "image",
          id: "refused-start-image",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const run = Effect.fn("run")(function* (ordinal: number) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`refused-start:${ordinal}`),
            threadId,
            messageId: MessageId.make(`refused-start:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: `Request ${ordinal}`,
            attachments: ordinal === 2 ? [missedImage] : [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status;
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("refused-start:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Refused start",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        assert.equal(yield* run(1), "completed");
        yield* Ref.set(refuseStarts, 2);
        assert.equal(yield* run(2), "failed");
        assert.equal(yield* run(3), "failed");
        yield* Ref.set(failResumeOnce, loseSession === true);
        assert.equal(yield* run(4), "completed");

        const turns = yield* Ref.get(capturedTurns);
        assert.equal(turns.length, 2);
        assert.equal(yield* Ref.get(generation), loseSession === true ? 2 : 1);
        if (loseSession !== true) {
          assert.equal(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
        }
        const delivered = `${turns[1]?.text}${JSON.stringify(yield* Ref.get(injectedHistory))}`;
        assert.include(delivered, "Request 2");
        assert.include(delivered, "Request 3");
        assert.deepEqual(turns[1]?.attachments, [missedImage]);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "refused-start-keeps-native",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            registry,
          ),
        ),
      );
    }),
  );

  it.live.each(
    (
      [
        ["failed", false, false, false, false],
        ["failed", false, false, false, true],
        ["failed", true, true, true],
        ["interrupted", false, true, false],
        ["interrupted", true, false, true],
        ["cancelled", false, false, false],
        ["cancelled", true, true, false],
      ] as const
    ).map(
      ([status, queued, returning, native, broken]) =>
        [
          `${status}${broken ? " broken" : ""} context ${queued ? "through the queue" : "immediately"} to ${returning ? "a returning" : "a new"} provider via ${native ? "native history" : "text"}`,
          { status, queued, returning, native, broken },
        ] as const,
    ),
  )("hands off %s", ([, { status, queued, returning, native, broken }]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`handoff-${status}-${queued}-${returning}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sourceOrdinal = returning ? 2 : 1;
      const sourceSelection = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
      const targetSelection = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
      const generation = yield* Ref.make(0);
      const originalPrompt = "Keep the release marker violet and preserve the existing API.";
      const partialResponse = "I checked the API and found the release configuration.";
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
        (
          [
            [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilitiesV2],
            [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilitiesV2],
          ] as const
        ).map(([modelSelection, driver, capabilities]) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver,
            capabilities,
            modelSelection,
            responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
            capturedTurns,
            ...(native && modelSelection.instanceId === targetSelection.instanceId
              ? { injectedHistory }
              : {}),
            ...(modelSelection.instanceId === sourceSelection.instanceId
              ? {
                  failedRunOrdinals: new Set(status === "failed" ? [sourceOrdinal] : []),
                  ...(broken
                    ? {
                        brokenRunOrdinals: new Set([sourceOrdinal]),
                        nativeThreadGeneration: generation,
                      }
                    : {}),
                  interruptedRunOrdinals: new Set(status === "interrupted" ? [sourceOrdinal] : []),
                  cancelledRunOrdinals: new Set(status === "cancelled" ? [sourceOrdinal] : []),
                  holdRunOrdinal: sourceOrdinal,
                  holdFirstTurn: started,
                  releaseFirstTurn: release,
                }
              : {}),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const waitForRun = (
          ordinal: number,
          expectedStatus: "completed" | "failed" | "interrupted" | "cancelled",
        ) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                event.payload.ordinal === ordinal &&
                event.payload.status === expectedStatus,
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        const dispatch = (
          key: string,
          text: string,
          modelSelection: ModelSelection,
          queue = false,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:handoff:${key}`),
            threadId,
            messageId: MessageId.make(`message:handoff:${key}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:handoff:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Interrupted provider handoff",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (returning) {
          yield* dispatch("initial", "Earlier successful request.", CODEX_MODEL_SELECTION);
          yield* waitForRun(1, "completed");
        }
        yield* dispatch("source", originalPrompt, sourceSelection);
        yield* Deferred.await(started);
        if (queued) {
          yield* dispatch("target", "Continue", targetSelection, true);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "queued",
          );
        }
        yield* Deferred.succeed(release, undefined);
        yield* waitForRun(sourceOrdinal, status);
        if (!queued) {
          yield* dispatch("target", "Continue", targetSelection);
        }
        yield* waitForRun(sourceOrdinal + 1, "completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const targetRun = projection.runs.at(-1)!;
        const handoff = projection.contextHandoffs.find(
          (candidate) => candidate.id === targetRun.contextHandoffId,
        );
        assert.isDefined(handoff);
        assert.equal(
          handoff?.strategy,
          returning ? "delta_since_target_last_seen" : "full_thread_summary",
        );
        assert.deepEqual(handoff?.coveredRunOrdinals, {
          from: sourceOrdinal,
          to: sourceOrdinal,
        });
        const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
        const history = yield* Ref.get(injectedHistory);
        const deliveredHistory = native ? yield* encodeJson(history) : delivered.text;
        assert.include(deliveredHistory, originalPrompt);
        assert.include(deliveredHistory, partialResponse);
        assert.include(deliveredHistory, `run-status=${status}`);
        if (native) {
          assert.equal(delivered.text, "Continue");
          assert.notInclude(deliveredHistory, '"text":"Continue"');
          assert.include(deliveredHistory, '"role":"assistant"');
          assert.include(deliveredHistory, '"role":"user"');
          assert.equal(handoff?.delivery?.status, "injected");
        } else {
          assert.include(delivered.text, "User message:\nContinue");
          assert.equal(handoff?.delivery?.status, "inline");
        }
        assert.notInclude(deliveredHistory, "Earlier successful request.");
        yield* dispatch("back", "Finish the remaining work", sourceSelection);
        yield* waitForRun(sourceOrdinal + 2, "completed");
        const back = (yield* Ref.get(capturedTurns)).at(-1)!;
        if (broken) {
          const source = (yield* Ref.get(capturedTurns)).find(
            (turn) => turn.modelSelection.instanceId === sourceSelection.instanceId,
          )!;
          assert.notEqual(back.nativeThreadId, source.nativeThreadId);
          assert.include(back.text, originalPrompt);
          assert.include(back.text, partialResponse);
        } else {
          assert.notInclude(back.text, originalPrompt);
          assert.notInclude(back.text, partialResponse);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${status}-${queued}-${returning}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #15993 oni_worktree_handoff releases the Claude session that runs it. Nothing
  // was left to report how the call ended, so it stayed running and the thread stayed Waiting.
  it.live("interrupts the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const worktreePath = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const scenarioThreadId = ThreadId.make(`thread:${key}`);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: {
            id: toolCallId,
            toolName: "mcp__onicode__oni_worktree_handoff",
          },
          backgroundTasksEndWithProcess: true,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId: scenarioThreadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Tool call releases its session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const toolCallRunning = yield* awaitEvent(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === toolCallId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:message`),
          threadId: scenarioThreadId,
          messageId: MessageId.make(`message:${key}`),
          text: "Release this session",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* Fiber.join(toolCallRunning);

        // The handoff itself is not a failure: the run completes once the session closes. Not
        // `waiting`: the harness's own worker may still be capturing the checkpoint after `drain`.
        const runSettled = yield* awaitEvent(
          (event) => event.type === "run.updated" && isTerminalRunStatus(event.payload.status),
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:${key}:release`),
          threadId: scenarioThreadId,
          branch: `onicode/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        });
        yield* worker.drain();
        yield* Fiber.join(runSettled);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const toolCall = projection.turnItems.find((item) => item.id === toolCallId);
        assert.equal(toolCall?.status, "interrupted");
        assert.isNotNull(toolCall?.completedAt);
        assert.deepEqual(
          derivePendingBackgroundWork({
            latestRun: projection.runs.at(-1),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
          [],
        );
      }).pipe(
        Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: key }, layerRegistry)),
      );
    }),
  );

  it.live.each<{
    readonly name: string;
    readonly text: string;
    readonly verbatim: boolean;
    readonly runsAsNativeCommand?: ProviderAdapter.ProviderAdapterV2SessionRuntime["runsAsNativeCommand"];
  }>([
    { name: "a slash command", text: "/implement do X", verbatim: true },
    { name: "a message opening with a path", text: "/usr/lib/foo is broken", verbatim: false },
    // The target session decides: text it takes as a prompt gets the handoff now.
    {
      name: "a command it takes as a prompt",
      text: "/review the diff",
      verbatim: false,
      runsAsNativeCommand: () => false,
    },
    {
      name: "a namespaced command it runs",
      text: "/team/review now",
      verbatim: true,
      runsAsNativeCommand: (message) => message.text.startsWith("/team/"),
    },
    {
      name: "a skill it runs",
      text: "$deploy ship it",
      verbatim: true,
      runsAsNativeCommand: (message) => message.text.startsWith("$deploy"),
    },
  ])(
    "a switched ACP provider gets $name with the handoff where the command allows it",
    ({ text: firstMessage, verbatim, runsAsNativeCommand }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace(
            `slash-command-handoff-${firstMessage.replace(/\W+/g, "-")}`,
          );
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const originalPrompt = "Keep the release marker violet and preserve the existing API.";
          const codexResponse = "I checked the API and found the release configuration.";
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilitiesV2,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: { 1: codexResponse },
              capturedTurns,
            }),
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: { 2: "Implemented.", 3: "Continued." },
              capturedTurns,
              ...(runsAsNativeCommand === undefined ? {} : { runsAsNativeCommand }),
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const waitForRun = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === threadId &&
                    event.payload.ordinal === ordinal &&
                    event.payload.status === "completed",
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );
            const dispatch = (key: string, text: string, modelSelection: ModelSelection) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`command:slash-handoff:${key}`),
                threadId,
                messageId: MessageId.make(`message:slash-handoff:${key}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("command:slash-handoff:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Slash command provider handoff",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* dispatch("source", originalPrompt, CODEX_MODEL_SELECTION);
            yield* waitForRun(1);
            yield* dispatch("slash", firstMessage, GROK_MODEL_SELECTION);
            yield* waitForRun(2);
            const slashTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(slashTurn.driver, GROK_DRIVER);
            if (verbatim) {
              assert.equal(
                slashTurn.text,
                firstMessage,
                "ACP only expands a native slash command when the prompt starts with it",
              );
            } else {
              assert.include(slashTurn.text, originalPrompt);
              assert.include(slashTurn.text, `User message:\n${firstMessage}`);
            }

            yield* dispatch("next", "Continue", GROK_MODEL_SELECTION);
            yield* waitForRun(3);
            const next = (yield* Ref.get(capturedTurns)).at(-1)!;
            if (verbatim) {
              assert.include(next.text, originalPrompt);
              assert.include(next.text, codexResponse);
              assert.include(next.text, "User message:\nContinue");
            } else {
              // The command turn took the handoff inline, so it is not sent again.
              assert.equal(next.text, "Continue");
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "slash-command-handoff",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live("checks the queued provider's capability while the current provider stays running", () =>
    Effect.gen(function* () {
      for (const scenario of [
        { activeSupportsQueue: false, selectedSupportsQueue: true },
        { activeSupportsQueue: true, selectedSupportsQueue: false },
      ]) {
        const key = `active-${scenario.activeSupportsQueue}-selected-${scenario.selectedSupportsQueue}`;
        const cwd = yield* checkpointWorkspace(`queued-capability-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const scenarioThreadId = ThreadId.make(`thread:queued-capability:${key}`);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: {
              ...CodexProviderCapabilitiesV2,
              turns: {
                ...CodexProviderCapabilitiesV2.turns,
                supportsQueuedMessages: scenario.activeSupportsQueue,
              },
            },
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: {
              ...ClaudeProviderCapabilitiesV2,
              turns: {
                ...ClaudeProviderCapabilitiesV2.turns,
                supportsQueuedMessages: scenario.selectedSupportsQueue,
              },
            },
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-capability:create:${key}`),
            threadId: scenarioThreadId,
            projectId: ProjectId.make(`project:queued-capability:${key}`),
            title: "Queued capability",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-capability:first:${key}`),
            threadId: scenarioThreadId,
            messageId: MessageId.make(`message:queued-capability:first:${key}`),
            text: "Current Codex turn",
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* Deferred.await(started);
          yield* worker.drain();
          const queue = orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-capability:claude:${key}`),
            threadId: scenarioThreadId,
            messageId: MessageId.make(`message:queued-capability:claude:${key}`),
            text: "Queued Claude turn",
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
          });
          if (scenario.selectedSupportsQueue) {
            yield* queue;
          } else {
            const error = yield* queue.pipe(Effect.flip);
            assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
            assert.instanceOf(error.cause, CommandPolicyCapabilityUnsupportedError);
            assert.equal(error.cause.capability, "queued_messages");
          }
          const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
          assert.deepEqual(
            projection.runs.map((run) => run.status),
            scenario.selectedSupportsQueue ? ["running", "queued"] : ["running"],
          );
          assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `queued-capability-${key}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }
    }),
  );

  const steerProviderSwitchHarness = Effect.fn("steerProviderSwitchHarness")(function* (
    key: string,
    holdOpenSession?: Deferred.Deferred<void>,
  ) {
    const cwd = yield* checkpointWorkspace(`steer-provider-switch-${key}`);
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const threadId = ThreadId.make(`thread:steer-provider-switch:${key}`);
    const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
      makeTestAdapter({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        driver: CLAUDE_DRIVER,
        capabilities: ClaudeProviderCapabilitiesV2,
        modelSelection: CLAUDE_MODEL_SELECTION,
        responseByRunOrdinal: { 1: "Claude finished the current turn" },
        capturedTurns,
        holdFirstTurn: started,
        releaseFirstTurn: release,
        ...(holdOpenSession === undefined ? {} : { holdOpenSession }),
      }),
      makeTestAdapter({
        instanceId: CODEX_MODEL_SELECTION.instanceId,
        driver: CODEX_DRIVER,
        capabilities: CodexProviderCapabilitiesV2,
        modelSelection: CODEX_MODEL_SELECTION,
        responseByRunOrdinal: { 2: "Codex continued" },
        capturedTurns,
      }),
    ]);
    const layer = ProviderReplayHarness.layerWithRegistry(
      {
        name: `steer-provider-switch-${key}`,
        runtimePolicyOverride: {
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      },
      layerRegistry,
    );
    const startClaudeTurn = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:create`),
        threadId,
        projectId: ProjectId.make(`project:steer-provider-switch:${key}`),
        title: "Steer provider switch",
        modelSelection: CLAUDE_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:first`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:first`),
        text: "Current Claude turn",
        attachments: [],
        modelSelection: CLAUDE_MODEL_SELECTION,
        dispatchMode: { type: "start_immediately" },
      });
    });
    const markClaudeTurnRunning = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const [claudeRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:steer-provider-switch:${key}:first-turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: claudeRun!.id,
            nodeId: claudeRun!.rootNodeId!,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              // The adapter's own turn id, so its completion ends this turn.
              id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${threadId}:1`),
              providerThreadId: claudeRun!.providerThreadId!,
              nodeId: claudeRun!.rootNodeId!,
              runAttemptId: claudeRun!.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    });
    const steerToCodex = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:codex`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:codex`),
        text: "Continue with Codex",
        attachments: [],
        modelSelection: CODEX_MODEL_SELECTION,
        deliveryIntent: "steer",
        dispatchMode: { type: "start_immediately" },
      });
    });
    return {
      threadId,
      started,
      release,
      capturedTurns,
      layer,
      startClaudeTurn,
      markClaudeTurnRunning,
      steerToCodex,
    };
  });

  it.live.each(["is running", "has no provider session yet"] as const)(
    "runs a provider switch steered into a Claude turn that %s after that turn",
    (phase) =>
      Effect.gen(function* () {
        const sessionGate = yield* Deferred.make<void>();
        if (phase === "is running") yield* Deferred.succeed(sessionGate, undefined);
        const harness = yield* steerProviderSwitchHarness(
          phase === "is running" ? "running" : "before-session",
          sessionGate,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const waitForRun = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.threadId === harness.threadId &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* harness.startClaudeTurn;
          if (phase === "is running") {
            yield* Deferred.await(harness.started);
            yield* worker.drain();
            yield* harness.markClaudeTurnRunning;
          } else {
            const beforeSession = yield* orchestrator.getThreadProjection(harness.threadId);
            assert.include(["preparing", "starting"], beforeSession.runs[0]?.status);
            assert.lengthOf(beforeSession.providerSessions, 0);
          }
          // Claude cannot restart its turn for new input, so the switch waits for the turn.
          yield* harness.steerToCodex;
          const queued = (yield* orchestrator.getThreadProjection(harness.threadId)).runs.at(-1);
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          assert.isUndefined(queued?.steerWhenReadyRunId);

          yield* Deferred.succeed(sessionGate, undefined);
          yield* Deferred.await(harness.started);
          yield* Deferred.succeed(harness.release, undefined);
          yield* waitForRun(1);
          yield* waitForRun(2);
          const projection = yield* orchestrator.getThreadProjection(harness.threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.status, run.providerInstanceId]),
            [
              ["completed", CLAUDE_MODEL_SELECTION.instanceId],
              ["completed", CODEX_MODEL_SELECTION.instanceId],
            ],
          );
          assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.id === projection.runs[1]?.contextHandoffId,
          );
          assert.isDefined(handoff);
          const codexTurn = (yield* Ref.get(harness.capturedTurns)).at(-1)!;
          assert.include(codexTurn.text, "Continue with Codex");
          assert.include(codexTurn.text, "Current Claude turn");
          assert.include(codexTurn.text, "Claude finished the current turn");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live("stops a Claude turn for a /goal steered into it with another provider", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("goal");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // An explicit steer without a delivery intent, as thread tools send it.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:steer-provider-switch:goal:codex"),
          threadId: harness.threadId,
          messageId: MessageId.make("message:steer-provider-switch:goal:codex"),
          text: "/goal all tests pass",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "steer_active", targetRunId: claudeRun!.id },
        });
        const projection = yield* orchestrator.getThreadProjection(harness.threadId);
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === claudeRun!.id,
          ),
        );
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.providerInstanceId]),
          [
            ["running", CLAUDE_MODEL_SELECTION.instanceId],
            ["queued", CODEX_MODEL_SELECTION.instanceId],
          ],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  // regression: #32891 a steer that Stop already reached is refused, not queued
  it.live("refuses a provider switch steered into a Claude turn that Stop reached", () =>
    Effect.gen(function* () {
      const harness = yield* steerProviderSwitchHarness("after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* harness.startClaudeTurn;
        yield* Deferred.await(harness.started);
        yield* worker.drain();
        yield* harness.markClaudeTurnRunning;
        const [claudeRun] = (yield* orchestrator.getThreadProjection(harness.threadId)).runs;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:steer-provider-switch:after-stop:stop"),
          threadId: harness.threadId,
          runId: claudeRun!.id,
        });
        const error = yield* harness.steerToCodex.pipe(Effect.flip);
        assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(harness.threadId)).runs.map(
            (run) => run.providerInstanceId,
          ),
          [CLAUDE_MODEL_SELECTION.instanceId],
        );
        yield* Deferred.succeed(harness.release, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("hands completed Grok steering context to earlier queued Codex and later Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-steer-provider-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Codex queued response" },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 3: "Claude queued response" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: GROK_MODEL_SELECTION.instanceId,
          driver: GROK_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          modelSelection: GROK_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Grok steered response" },
          capturedTurns,
        }),
      ]);
      const queuedThreadId = ThreadId.make("thread:queued-steer-provider-switch");
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (
          key: string,
          modelSelection: ModelSelection,
          dispatchMode: Extract<
            OrchestrationV2Command,
            { readonly type: "message.dispatch" }
          >["dispatchMode"],
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-steer-provider-switch:${key}`),
            threadId: queuedThreadId,
            messageId: MessageId.make(`message:queued-steer-provider-switch:${key}`),
            text: `Prompt ${key}`,
            attachments: [],
            modelSelection,
            dispatchMode,
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-steer-provider-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-steer-provider-switch"),
          title: "Queued steer provider switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* dispatch("first", CODEX_MODEL_SELECTION, { type: "start_immediately" });
        yield* Deferred.await(started);
        yield* worker.drain();
        yield* dispatch("codex-queued", CODEX_MODEL_SELECTION, { type: "queue_after_active" });
        yield* dispatch("claude-queued", CLAUDE_MODEL_SELECTION, { type: "queue_after_active" });
        const beforeSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          beforeSteer.runs.map((run) => run.status),
          ["running", "queued", "queued"],
        );
        assert.equal(beforeSteer.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(beforeSteer.contextHandoffs, 0);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-steer-provider-switch:first-turn-running"),
              type: "provider-turn.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("provider-turn:queued-steer-provider-switch:first"),
                providerThreadId: beforeSteer.runs[0]!.providerThreadId!,
                nodeId: beforeSteer.runs[0]!.rootNodeId!,
                runAttemptId: beforeSteer.runs[0]!.activeAttemptId!,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const queuedClaudeCompleted = yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === beforeSteer.runs[2]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* dispatch("grok-steer", GROK_MODEL_SELECTION, {
          type: "steer_active",
          targetRunId: beforeSteer.runs[0]!.id,
        });
        const afterSteer = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(afterSteer.thread.modelSelection, GROK_MODEL_SELECTION);
        const interruptedTurn = afterSteer.providerTurns.find(
          (turn) => turn.runAttemptId === beforeSteer.runs[0]?.activeAttemptId,
        )!;
        const interruptedAttempt = afterSteer.attempts.find(
          (attempt) => attempt.id === beforeSteer.runs[0]?.activeAttemptId,
        )!;
        const interruptedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-steer-provider-switch:first-turn-interrupted"),
              type: "provider-turn.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: interruptedAt,
              payload: {
                ...interruptedTurn,
                status: "interrupted",
                completedAt: interruptedAt,
              },
            },
            {
              id: EventId.make("event:queued-steer-provider-switch:first-attempt-interrupted"),
              type: "run-attempt.updated",
              threadId: queuedThreadId,
              runId: beforeSteer.runs[0]!.id,
              nodeId: beforeSteer.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: interruptedAt,
              payload: {
                ...interruptedAttempt,
                status: "interrupted",
                completedAt: interruptedAt,
              },
            },
          ],
        });
        yield* worker.drain();
        yield* Fiber.join(queuedClaudeCompleted);
        return yield* orchestrator.getThreadProjection(queuedThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-steer-provider-switch",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [GROK_MODEL_SELECTION.instanceId, "completed"],
          [CODEX_MODEL_SELECTION.instanceId, "completed"],
          [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
        ],
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        turns.map((turn) => turn.driver),
        [CODEX_DRIVER, GROK_DRIVER, CODEX_DRIVER, CLAUDE_DRIVER],
      );
      assert.include(turns[2]?.text ?? "", "Grok steered response");
      assert.include(turns[3]?.text ?? "", "Grok steered response");
      assert.include(turns[3]?.text ?? "", "Codex queued response");
      assert.deepEqual(
        projection.contextHandoffs.map((handoff) => handoff.targetRunId),
        [projection.runs[0]?.id, projection.runs[1]?.id, projection.runs[2]?.id],
      );
    }),
  );

  it.live.each([
    {
      name: "resumes a queued account switch without requiring a portable handoff",
      released: true,
    },
    { name: "rejects a queued account switch when the old writer does not close", released: false },
  ])("$name", ({ released }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-account-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destinationSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const started = yield* Deferred.make<void>();
      const alternateSelection: ModelSelection = {
        ...CODEX_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("codex-alternate"),
      };
      const alternateCapabilities = {
        ...CodexProviderCapabilitiesV2,
        canConsumeHandoffSummaries: false,
      };
      const adapters = [
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          unloadThread: ({ awaitClosed }) =>
            !released && awaitClosed
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CODEX_DRIVER,
                    detail: "The source thread never closed.",
                  }),
                )
              : Effect.void,
        }),
        makeTestAdapter({
          instanceId: alternateSelection.instanceId,
          driver: CODEX_DRIVER,
          capabilities: alternateCapabilities,
          modelSelection: alternateSelection,
          responseByRunOrdinal: { 2: "Alternate account complete" },
          capturedTurns,
          runtimeStarts: destinationSessions,
        }),
      ];
      const layerRegistry = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed(adapter);
          },
          list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
          getMetadata: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed({
                  driver: CODEX_DRIVER,
                  continuationKey: "codex:shared-native-account-history",
                  enabled: true,
                  capabilities:
                    instanceId === alternateSelection.instanceId
                      ? alternateCapabilities
                      : CodexProviderCapabilitiesV2,
                });
          },
        }),
      );
      const queuedThreadId = ThreadId.make("thread:queued-account-switch");
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-account-switch"),
          title: "Queued account switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:first"),
          threadId: queuedThreadId,
          messageId: MessageId.make("message:queued-account-switch:first"),
          text: "First account turn",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:second"),
          threadId: queuedThreadId,
          messageId: MessageId.make("message:queued-account-switch:second"),
          text: "Alternate account turn",
          attachments: [],
          modelSelection: alternateSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        const sourceNativeRef = queued.providerThreads.find(
          (providerThread) => providerThread.id === queued.runs[0]?.providerThreadId,
        )?.nativeThreadRef;
        assert.isNotNull(sourceNativeRef);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-account-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[1]?.id &&
              event.event.payload.status === (released ? "completed" : "failed"),
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:system:start-queued:${queued.runs[1]!.id}`),
        );
        const detach = effects.find((effect) => effect.request.type === "provider-session.detach");
        assert.deepEqual(
          detach?.request.type === "provider-session.detach"
            ? detach.request.handoffProviderThread?.nativeThreadRef
            : undefined,
          sourceNativeRef,
        );
        const delivered = yield* orchestrator.getThreadProjection(queuedThreadId);
        const targetNativeRef = delivered.providerThreads.find(
          (providerThread) => providerThread.id === delivered.runs[1]?.providerThreadId,
        )?.nativeThreadRef;
        assert.deepEqual(targetNativeRef, sourceNativeRef);
        return delivered;
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-account-switch",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [CODEX_MODEL_SELECTION.instanceId, "completed"],
          [alternateSelection.instanceId, released ? "completed" : "failed"],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 0);
      assert.deepEqual(
        (yield* Ref.get(capturedTurns)).map((turn) => turn.text),
        released ? ["First account turn", "Alternate account turn"] : ["First account turn"],
      );
      assert.lengthOf(yield* Ref.get(destinationSessions), released ? 1 : 0);
    }),
  );

  it.live("finishes earlier queued Codex turns before handing context to queued Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-provider-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {
            1: "Codex current turn complete",
            2: "Codex first queued turn complete",
            3: "Codex second queued turn complete",
          },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 4: "Claude turn complete" },
          capturedTurns,
        }),
      ]);
      const queuedThreadId = ThreadId.make("thread:queued-provider-switch");
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const dispatch = (ordinal: number, modelSelection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-provider-switch:${ordinal}`),
            threadId: queuedThreadId,
            messageId: MessageId.make(`message:queued-provider-switch:${ordinal}`),
            text: `Prompt ${ordinal}`,
            attachments: [],
            modelSelection,
            dispatchMode: {
              type: ordinal === 1 ? "start_immediately" : "queue_after_active",
            },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-provider-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-provider-switch"),
          title: "Queued provider switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* dispatch(1, CODEX_MODEL_SELECTION);
        yield* Deferred.await(started);
        yield* dispatch(2, CODEX_MODEL_SELECTION);
        yield* dispatch(3, CODEX_MODEL_SELECTION);
        yield* dispatch(4, CLAUDE_MODEL_SELECTION);
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued", "queued", "queued"],
        );
        assert.equal(queued.thread.activeProviderThreadId, queued.runs[0]?.providerThreadId);
        assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(queued.contextHandoffs, 0);
        const activeSession = queued.providerSessions.find(
          (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
        );
        assert.isDefined(activeSession);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            ...(["stopped", "error"] as const).map((status) => ({
              id: EventId.make(`event:queued-provider-switch:dead-session:${status}`),
              type: "provider-session.updated" as const,
              threadId: queuedThreadId,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                ...activeSession!,
                id: ProviderSessionId.make(`provider-session:queued-provider-switch:${status}`),
                status,
              },
            })),
            {
              id: EventId.make("event:queued-provider-switch:first-response"),
              type: "turn-item.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              nodeId: queued.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:queued-provider-switch:first-response"),
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                nodeId: queued.runs[0]!.rootNodeId!,
                providerThreadId: queued.runs[0]!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("message:queued-provider-switch:first-response"),
                text: "Codex current turn complete",
                streaming: false,
              },
            },
            {
              id: EventId.make("event:queued-provider-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[3]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const detachEvents = yield* eventSink.stream({ threadId: queuedThreadId }).pipe(
          Stream.filter((stored) => stored.event.type === "provider-session.detached"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(
          detachEvents[0]?.event.type === "provider-session.detached"
            ? detachEvents[0].event.payload.providerSessionId
            : null,
          activeSession?.id,
        );
        const startCommandId = CommandId.make(`command:system:start-queued:${queued.runs[3]!.id}`);
        const detachEffects = (yield* effectOutbox.listByCommandId(startCommandId)).filter(
          (effect) => effect.request.type === "provider-session.detach",
        );
        assert.deepEqual(
          detachEffects.map((effect) =>
            effect.request.type === "provider-session.detach"
              ? effect.request.providerSessionId
              : null,
          ),
          [activeSession?.id],
        );
        return yield* orchestrator.getThreadProjection(queuedThreadId);
      }).pipe(
        Effect.provide(
          Layer.merge(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-provider-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
              { databaseLayer: layerDatabase },
            ),
            layerOutboxProvided,
          ),
        ),
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          ["codex", "completed"],
          ["codex", "completed"],
          ["codex", "completed"],
          ["claudeAgent", "completed"],
        ],
      );
      assert.deepEqual(
        turns.map((turn) => [turn.driver, turn.text.includes("Prompt 4")]),
        [
          ["codex", false],
          ["codex", false],
          ["codex", false],
          ["claudeAgent", true],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 1);
      assert.equal(projection.contextHandoffs[0]?.targetRunId, projection.runs[3]?.id);
      const handoffItem = projection.turnItems.find(
        (item) => item.type === "handoff" && item.runId === projection.runs[3]?.id,
      );
      assert.equal(
        handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
        projection.contextHandoffs[0]?.id,
      );
      const queuedUserItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.runId === projection.runs[3]?.id,
      );
      assert.isBelow(handoffItem?.ordinal ?? Infinity, queuedUserItem?.ordinal ?? -Infinity);
      assert.include(
        handoffItem?.type === "handoff" ? handoffItem.summary : "",
        "Codex second queued turn complete",
      );
      assert.include(turns[3]?.text ?? "", "Codex current turn complete");
      assert.include(turns[3]?.text ?? "", "Codex first queued turn complete");
      assert.include(turns[3]?.text ?? "", "Codex second queued turn complete");
    }),
  );
});
