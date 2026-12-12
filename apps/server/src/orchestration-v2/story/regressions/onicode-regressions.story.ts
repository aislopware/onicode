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

  it.effect(
    "[PR #1113] accepts read delegated steer from negotiated session capabilities and wakes sibling",
    () => {
      const story = Story.make({
        name: "onicode-delegated-negotiated-read",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: { turns: { supportsActiveSteering: true } },
            sessionCapabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("agy-read-parent");
      const first = Thread.ref("agy-read-first");
      const second = Thread.ref("agy-read-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Spawn two delegated reviews")),
        Story.turnStarts(parent, "Spawn two delegated reviews", {
          provider: story.providers.antigravity,
        }),
        Story.when(Thread.delegate(parent, "review one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /review one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "review two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /review two/, { provider: story.providers.antigravity }),

        // First child finishes while parent is running -> steered with awaitsRead: true.
        // Negotiated activeSteeringConfirmsRead creates the notification item in "pending".
        Story.emit(Provider.assistantMessage(first, "FIRST_REVIEW_OK")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
          assert.isNotNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.equal(
            p.turnItems.findLast((item) => item.type === "notification")?.status,
            "pending",
          );
        }),

        // Provider confirms the steer was read -> acceptReadResults uses negotiated session
        // capabilities even when static adapter capabilities omit activeSteeringConfirmsRead.
        Story.emit(Provider.steerUpdated(parent, { status: "completed", notification: true })),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        // Parent ends turn 1, then second child finishes -> wakes parent cleanly.
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(second, "SECOND_REVIEW_OK")),
        Story.emit(Provider.turnCompleted(second)),
        Story.turnStarts(parent, /SECOND_REVIEW_OK/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[PR #1113] reconciles an emptied steered delivery after its in-flight steer settles past turn end",
    () => {
      const story = Story.make({
        name: "onicode-delegated-emptied-late-steer",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("late-steer-parent");
      const first = Thread.ref("late-steer-first");
      const second = Thread.ref("late-steer-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        // First child finishes -> steerTurn starts and stays in flight at the provider boundary.
        Story.emit(Provider.assistantMessage(first, "TASK_ONE_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),

        // Parent acknowledges first child while steerTurn is in flight, emptying delivery.taskIds.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "TASK_TWO_DONE")),
        Story.emit(Provider.turnCompleted(second)),
        Story.projection(parent, (p) => {
          assert.deepEqual(p.runs[0]?.delegatedCompletion?.delivery?.taskIds, []);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "pending");
        }),

        // Host turn ends while the steer effect is still in flight, then the steer finishes.
        Story.emit(Provider.turnCompleted(parent)),
        Story.succeed(story.providers.antigravity.steerTurn),

        // Settling the steer reconciles the emptied delivery and wakes parent with task two.
        Story.turnStarts(parent, /TASK_TWO_DONE/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[PR #1113] holds sibling wake behind provider-failure hold when emptied steered delivery settles on a failed host",
    () => {
      const story = Story.make({
        name: "onicode-delegated-failed-host-hold",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("failed-host-parent");
      const first = Thread.ref("failed-host-first");
      const second = Thread.ref("failed-host-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // Host fails -> emptied delivery releases and queues sibling wake held behind the failure.
        Story.emit(Provider.turnFailed(parent, { message: "provider error" })),
        Story.runs(parent, ["failed", "queued:held"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.delivery?.reopenedFromRunId, p.runs[0]?.id);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "claimed");
        }),
      );
    },
  );

  it.effect(
    "[PR #1113] Stop suppresses sibling wake for an emptied steered delivery and stays silent across restart",
    () => {
      const story = Story.make({
        name: "onicode-delegated-stop-stays-silent",
        continueThreadsAfterServerUpdate: false,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("stop-silent-parent");
      const first = Thread.ref("stop-silent-first");
      const second = Thread.ref("stop-silent-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),

        // User starts run 2 while both delegated children are still running.
        Story.when(Thread.send(parent, "Work on something else")),
        Story.turnStarts(parent, "Work on something else", {
          provider: story.providers.antigravity,
        }),
        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // User interrupts host run 2 -> cohort stays open with child 2 pending, delivery clears without waking.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent, { provider: story.providers.antigravity }),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "open");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "pending");
        }),

        // Restart recovery also respects the Stop on run 2 and starts no wake.
        Story.reconcile("startup"),
        Story.runs(parent, ["completed", "interrupted"]),
      );
    },
  );

  it.effect(
    "[PR #1113] startup recovery wakes parent for a pending sibling after an emptied steered host restarts",
    () => {
      const story = Story.make({
        name: "onicode-delegated-restart-recovers-sibling",
        continueThreadsAfterServerUpdate: false,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("restart-sibling-parent");
      const first = Thread.ref("restart-sibling-first");
      const second = Thread.ref("restart-sibling-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // Server restarts while parent is mid-turn -> startup cancels turn 1 and wakes parent with task two.
        Story.reconcile("startup"),
        Story.turnStarts(parent, /SECOND_DONE/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["cancelled", "completed"]),
      );
    },
  );
});
