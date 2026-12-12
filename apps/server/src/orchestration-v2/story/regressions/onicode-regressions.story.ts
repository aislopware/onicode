import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

const antigravity = ProviderInstanceId.make("antigravity");

describe("Regressions: Onicode orchestration", () => {
  it.effect(
    "[PR #1103] steer.updated sets steerRead on completed and clears it on pending rollback",
    () => {
      const story = Story.make({ name: "onicode-steer-read" });
      const thread = Thread.ref("steer-read");
      return story(
        Story.runningTurn(thread, "Initial prompt"),
        Story.when(Thread.steer(thread, "Check the test file too")),
        Story.call(Provider.steerTurn, { threadId: thread }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "pending");
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, undefined);
        }),
        Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "completed");
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, true);
        }),
        // Adapter prompt rollback can transition a completed steer back to pending so it requeues.
        Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "pending");
          assert.equal(steer?.completedAt, null);
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, undefined);
        }),
      );
    },
  );

  it.effect(
    "[#1018] Antigravity CORRUPTED_MEDIA turn failure triggers fresh-session recovery on the next turn",
    () => {
      const story = Story.make({
        name: "onicode-antigravity-corrupted-media",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: { driver: "antigravity" },
        },
      });
      const thread = Thread.ref("corrupted-media");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Turn one before bad image")),
        Story.turnStarts(thread, "Turn one before bad image", {
          provider: story.providers.antigravity,
        }),
        Story.emit(Provider.assistantMessage(thread, "TURN_ONE_ANSWER")),
        Story.emit(Provider.turnCompleted(thread)),

        Story.when(Thread.send(thread, "Turn two with bad image")),
        Story.turnStarts(thread, "Turn two with bad image", {
          provider: story.providers.antigravity,
        }),
        Story.emit(
          Provider.turnFailed(thread, {
            message: "Unable to process input image",
            code: "CORRUPTED_MEDIA",
          }),
        ),
        Story.runs(thread, ["completed", "failed"]),
        Story.projection(thread, ({ turnItems }) => {
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.failure?.code, "CORRUPTED_MEDIA");
        }),

        Story.when(Thread.send(thread, "Turn three after bad image")),
        Story.turnStarts(thread, /TURN_ONE_ANSWER[\s\S]*Turn three after bad image/, {
          provider: story.providers.antigravity,
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ providerThreads, runs }) => {
          assert.equal(runs[2]?.status, "completed");
          assert.include(providerThreads[0]?.nativeThreadRef?.nativeId ?? "", ":fresh:");
        }),
      );
    },
  );

  it.effect.each([true, false])(
    "[#968] Antigravity respects negotiated native fork capability (canForkThread = %s)",
    (canForkThread) => {
      const story = Story.make({
        name: `onicode-antigravity-fork-${String(canForkThread)}`,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: { threads: { canForkThread } },
          },
        },
      });
      const parent = Thread.ref("agy-fork-parent");
      const child = Thread.ref("agy-fork-child");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Parent request")),
        Story.turnStarts(parent, "Parent request", { provider: story.providers.antigravity }),
        Story.emit(Provider.assistantMessage(parent, "PARENT_CONTEXT_REPLY")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child)),
        Story.when(Thread.send(child, "Child follow-up")),
        canForkThread
          ? [
              Story.call(story.providers.antigravity.forkThread, { threadId: child }),
              Story.succeed(story.providers.antigravity.forkThread),
              ...Story.turnStarts(child, "Child follow-up", {
                provider: story.providers.antigravity,
              }),
            ]
          : Story.turnStarts(child, /PARENT_CONTEXT_REPLY[\s\S]*Child follow-up/, {
              provider: story.providers.antigravity,
            }),
        Story.projection(child, ({ contextTransfers }) => {
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkThread ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect("[PR #1095] refuses checkpoint rollback while a run is starting", () =>
    Effect.gen(function* () {
      const story = Story.make({
        name: "onicode-rollback-while-starting",
        providers: { codex: { scriptResumeThread: true } },
      });
      const thread = Thread.ref("rollback-starting");
      // CheckpointRollbackService refuses the queued rollback effect while run 2 is still starting.
      const failure = yield* Effect.flip(
        story(
          Story.runningTurn(thread, "Turn one"),
          Story.emit(Provider.assistantMessage(thread, "Done")),
          Story.emit(Provider.turnCompleted(thread)),
          Story.emit(Provider.streamEnded(thread)),

          Story.when(Thread.send(thread, "Turn two")),
          Story.call(Provider.resumeThread, { threadId: thread }),
          Story.runs(thread, ["completed", "starting"]),
          Story.projection(thread, (p) => {
            // Confirm rollback target 1 is valid and ready so only the active starting run rejects it.
            assert.equal(p.checkpoints.find((c) => c.ordinalWithinScope === 1)?.status, "ready");
            assert.lengthOf(p.providerTurns, 1);
          }),

          Story.when(Thread.rollback(thread, 1, { restoreFiles: false })),
          Story.runs(thread, ["completed", "starting"]),

          Story.succeed(Provider.resumeThread),
          Story.turnStarts(thread, "Turn two"),
          Story.emit(Provider.turnCompleted(thread)),
          Story.runs(thread, ["completed", "completed"]),
        ),
      );
      assert.include(failure.reason, "provider-thread.rollback");
      assert.include(failure.reason, "CheckpointRollbackExecutionError");
      assert.include(failure.reason, "is incomplete or invalid.");
    }),
  );
});
