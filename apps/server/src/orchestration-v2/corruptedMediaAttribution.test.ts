import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Sqlite from "../persistence/Sqlite.ts";
import { enrichCorruptedMediaFailure } from "./corruptedMediaAttribution.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const instanceId = ProviderInstanceId.make("antigravity");
const modelSelection = { instanceId, model: "gemini-4-neon" };

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TRUNCATED_PNG = VALID_PNG.subarray(0, 42);

const makeFailure = (
  overrides: Partial<OrchestrationV2ProviderFailure> & {
    readonly class: OrchestrationV2ProviderFailure["class"];
    readonly message: string;
  },
): OrchestrationV2ProviderFailure => ({
  code: null,
  retryable: null,
  ...overrides,
});

const makeThreadEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  worktreePath: string | null = null,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:thread:${threadId}`),
  type: "thread.created",
  threadId,
  occurredAt: now,
  payload: {
    id: threadId,
    projectId: ProjectId.make("project:corrupted-media"),
    title: "Corrupted media attribution",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  } satisfies OrchestrationV2AppThread,
});

const makeRunEvent = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:run:${runId}`),
  type: "run.updated",
  threadId,
  runId,
  providerInstanceId: instanceId,
  occurredAt: now,
  payload: {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`msg:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    activeAttemptId: RunAttemptId.make(`attempt:${runId}`),
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run,
});

describe("corruptedMediaAttribution", () => {
  it.effect(
    "[#1018] attributes corrupted-media failures to truncated attachments, prior viewed images, recent fallback, and canonicalizes raw errors over SVG",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "corrupted-media-attr-" });
        const attachmentsDir = path.join(dir, "attachments");
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });

        const corruptedFailure = makeFailure({
          class: "provider_error",
          code: "CORRUPTED_MEDIA",
          message: "Antigravity rejected corrupted or malformed media in this session.",
          retryable: true,
        });

        // Case 1: dynamic_tool attachment on disk is a truncated PNG.
        const thread1 = ThreadId.make("thread:corrupted-att");
        const providerThread1 = ProviderThreadId.make("pt:corrupted-att");
        const run1 = RunId.make("run:corrupted-att");
        const badAttachmentId = "att-corrupted-png-01";
        yield* fileSystem.writeFile(
          path.join(attachmentsDir, `${badAttachmentId}.png`),
          TRUNCATED_PNG,
        );
        const badToolItemId = TurnItemId.make("item:run-code-bad-png");
        yield* eventSink.write({
          events: [
            makeThreadEvent(thread1, now),
            makeRunEvent(thread1, run1, 1, providerThread1, now),
            {
              id: EventId.make("event:item:corrupted-att"),
              type: "turn-item.updated",
              threadId: thread1,
              runId: run1,
              occurredAt: now,
              payload: {
                id: badToolItemId,
                threadId: thread1,
                runId: run1,
                nodeId: NodeId.make(`node:${run1}`),
                providerThreadId: providerThread1,
                providerTurnId: ProviderTurnId.make("turn:corrupted-att"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "run_code",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "run_code",
                input: null,
                output: {
                  content: [
                    {
                      type: "image",
                      mimeType: "image/png",
                      attachmentId: badAttachmentId,
                      name: "broken-chart.png",
                    },
                  ],
                },
              },
            },
          ],
        });
        const enriched1 = yield* enrichCorruptedMediaFailure({
          driver: ProviderDriverKind.make("antigravity"),
          threadId: thread1,
          runId: run1,
          providerThreadId: providerThread1,
          failure: corruptedFailure,
          projections,
          attachmentsDir,
          fileSystem,
          path,
        });
        assert.equal(enriched1.code, "CORRUPTED_MEDIA");
        assert.equal(enriched1.retryable, true);
        assert.include(enriched1.message, badToolItemId);
        assert.include(enriched1.message, "run_code");
        assert.include(enriched1.message, badAttachmentId);
        assert.include(enriched1.message, `${TRUNCATED_PNG.byteLength} bytes`);

        // Case 2: prior run viewedImagePath on disk is corrupted, current run fails.
        const thread2 = ThreadId.make("thread:corrupted-prior");
        const providerThread2 = ProviderThreadId.make("pt:corrupted-prior");
        const priorRun = RunId.make("run:prior-viewed");
        const failingRun = RunId.make("run:failing-viewed");
        const badFilePath = path.join(dir, "truncated-screen.png");
        yield* fileSystem.writeFile(badFilePath, TRUNCATED_PNG);
        const viewedItemId = TurnItemId.make("item:prior-viewed-png");
        yield* eventSink.write({
          events: [
            makeThreadEvent(thread2, now),
            makeRunEvent(thread2, priorRun, 1, providerThread2, now),
            makeRunEvent(thread2, failingRun, 2, providerThread2, now),
            {
              id: EventId.make("event:item:corrupted-prior"),
              type: "turn-item.updated",
              threadId: thread2,
              runId: priorRun,
              occurredAt: now,
              payload: {
                id: viewedItemId,
                threadId: thread2,
                runId: priorRun,
                nodeId: NodeId.make(`node:${priorRun}`),
                providerThreadId: providerThread2,
                providerTurnId: ProviderTurnId.make("turn:prior-viewed"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "read_file",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "read_file",
                input: null,
                output: null,
                viewedImagePath: badFilePath,
              },
            },
          ],
        });
        const enriched2 = yield* enrichCorruptedMediaFailure({
          driver: ProviderDriverKind.make("antigravity"),
          threadId: thread2,
          runId: failingRun,
          providerThreadId: providerThread2,
          failure: corruptedFailure,
          projections,
          attachmentsDir,
          fileSystem,
          path,
        });
        assert.equal(enriched2.code, "CORRUPTED_MEDIA");
        assert.include(enriched2.message, viewedItemId);
        assert.include(enriched2.message, "truncated-screen.png");
        assert.include(enriched2.message, `${TRUNCATED_PNG.byteLength} bytes`);

        // Case 3: all images on disk are valid PNGs -> falls back to most recent image in failing run.
        const thread3 = ThreadId.make("thread:valid-fallback");
        const providerThread3 = ProviderThreadId.make("pt:valid-fallback");
        const run3 = RunId.make("run:valid-fallback");
        const validFilePath = path.join(dir, "clean-image.png");
        yield* fileSystem.writeFile(validFilePath, VALID_PNG);
        const cleanItemId = TurnItemId.make("item:clean-image");
        yield* eventSink.write({
          events: [
            makeThreadEvent(thread3, now),
            makeRunEvent(thread3, run3, 1, providerThread3, now),
            {
              id: EventId.make("event:item:valid-fallback"),
              type: "turn-item.updated",
              threadId: thread3,
              runId: run3,
              occurredAt: now,
              payload: {
                id: cleanItemId,
                threadId: thread3,
                runId: run3,
                nodeId: NodeId.make(`node:${run3}`),
                providerThreadId: providerThread3,
                providerTurnId: ProviderTurnId.make("turn:valid-fallback"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "read_file",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "read_file",
                input: null,
                output: null,
                viewedImagePath: validFilePath,
              },
            },
          ],
        });
        const enriched3 = yield* enrichCorruptedMediaFailure({
          driver: ProviderDriverKind.make("antigravity"),
          threadId: thread3,
          runId: run3,
          providerThreadId: providerThread3,
          failure: corruptedFailure,
          projections,
          attachmentsDir,
          fileSystem,
          path,
        });
        assert.equal(enriched3.code, "CORRUPTED_MEDIA");
        assert.include(enriched3.message, "most recent image:");
        assert.include(enriched3.message, cleanItemId);
        assert.include(enriched3.message, "clean-image.png");

        // Case 4: non-coded failure + valid SVG in viewedImagePath: SVG is NOT falsely blamed,
        // and enrichment sets canonical CORRUPTED_MEDIA code so next-turn recovery still triggers.
        const thread4 = ThreadId.make("thread:svg-raw-code");
        const providerThread4 = ProviderThreadId.make("pt:svg-and-raw-code");
        const run4 = RunId.make("run:svg-and-raw-code");
        const svgPath = path.join(dir, "diagram.svg");
        yield* fileSystem.writeFileString(
          svgPath,
          '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        );
        const svgItemId = TurnItemId.make("item:viewed-svg");
        yield* eventSink.write({
          events: [
            makeThreadEvent(thread4, now),
            makeRunEvent(thread4, run4, 1, providerThread4, now),
            {
              id: EventId.make("event:item:svg-raw-code"),
              type: "turn-item.updated",
              threadId: thread4,
              runId: run4,
              occurredAt: now,
              payload: {
                id: svgItemId,
                threadId: thread4,
                runId: run4,
                nodeId: NodeId.make(`node:${run4}`),
                providerThreadId: providerThread4,
                providerTurnId: ProviderTurnId.make("turn:svg-and-raw-code"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "read_file",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "read_file",
                input: null,
                output: null,
                viewedImagePath: svgPath,
              },
            },
          ],
        });
        const enriched4 = yield* enrichCorruptedMediaFailure({
          driver: ProviderDriverKind.make("codex"),
          threadId: thread4,
          runId: run4,
          providerThreadId: providerThread4,
          failure: makeFailure({
            class: "provider_error",
            code: "invalid_request_error",
            message: "Invalid image data",
          }),
          projections,
          attachmentsDir,
          fileSystem,
          path,
        });
        assert.equal(enriched4.code, "CORRUPTED_MEDIA");
        assert.notInclude(enriched4.message, "unrecognized image signature");
        assert.include(enriched4.message, "most recent image:");
        assert.include(enriched4.message, svgItemId);

        // Non-corrupted failure passes through unchanged.
        const unrelated = makeFailure({
          class: "provider_error",
          code: "RATE_LIMIT",
          message: "Rate limit exceeded",
        });
        const untouched = yield* enrichCorruptedMediaFailure({
          driver: ProviderDriverKind.make("antigravity"),
          threadId: thread1,
          runId: run1,
          providerThreadId: providerThread1,
          failure: unrelated,
          projections,
          attachmentsDir,
          fileSystem,
          path,
        });
        assert.deepEqual(untouched, unrelated);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
