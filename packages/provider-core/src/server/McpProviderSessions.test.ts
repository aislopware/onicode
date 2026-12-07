import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ExecId, ProviderInstanceId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as McpProviderSessions from "./McpProviderSessions.ts";

describe("McpProviderSessions tool results", () => {
  const threadId = ThreadId.make("thread-tool-results");
  const session = {
    environmentId: EnvironmentId.make("env-tool-results"),
    threadId,
    providerSessionId: "session-2",
    providerInstanceId: ProviderInstanceId.make("codex"),
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
  };

  it.effect(
    "requires exact (tool, input, output) match when reported and refuses ambiguous differing outputs",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set(session);
        yield* sessions.captureToolResults(threadId);
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "A" },
          { isError: true },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "B" },
          { sentMessage: "B" },
        );

        // A reported error for input B must not drain A's error or B's success.
        assert.strictEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "B" },
            { isError: true },
          ),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "A" },
            { isError: true },
          ),
          { isError: true },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "B" }),
          { sentMessage: "B" },
        );

        // Identical inputs with identical outputs are interchangeable.
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );

        // Identical inputs with differing outputs stay unclaimed on input-only lookup.
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-1" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-2" },
        );
        assert.strictEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "delegate_task",
            { task: "Audit" },
            { taskId: "task-2" },
          ),
          { taskId: "task-2" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          { taskId: "task-1" },
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops the oldest screenshot and its same-input siblings once a thread is full", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(session);
      yield* sessions.captureToolResults(threadId);
      const shot = (fill: string) => ({
        content: [{ type: "image", mimeType: "image/png", data: fill.repeat(12 * 1024 * 1024) }],
      });
      const phone = { deviceId: "phone" };
      const tablet = { deviceId: "tablet" };
      const watch = { deviceId: "watch" };
      const take = (thread: ThreadId, input: unknown) =>
        sessions.takeToolResult(thread, "device_screenshot", input);

      yield* sessions.recordToolResult(threadId, "device_screenshot", phone, shot("A"));
      yield* sessions.recordToolResult(threadId, "device_screenshot", tablet, shot("B"));
      yield* sessions.recordToolResult(threadId, "device_screenshot", watch, shot("C"));
      assert.isUndefined(yield* take(threadId, phone));
      assert.deepEqual(yield* take(threadId, tablet), shot("B"));
      assert.deepEqual(yield* take(threadId, watch), shot("C"));

      // Keeping the second phone shot alone would hand it to the first phone call.
      const siblings = ThreadId.make("thread-tool-results-siblings");
      yield* sessions.set({ ...session, threadId: siblings });
      yield* sessions.captureToolResults(siblings);
      yield* sessions.recordToolResult(siblings, "device_screenshot", phone, shot("A"));
      yield* sessions.recordToolResult(siblings, "device_screenshot", tablet, shot("B"));
      yield* sessions.recordToolResult(siblings, "device_screenshot", phone, shot("C"));
      assert.isUndefined(yield* take(siblings, phone));
      assert.deepEqual(yield* take(siblings, tablet), shot("B"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keeps no result for a session that does not capture, or once it is cleared", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const recordAndTake = Effect.gen(function* () {
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Kept?" },
          { sentMessage: "Kept?" },
          {
            providerSessionId: session.providerSessionId,
            epoch: yield* sessions.toolResultEpoch(threadId),
          },
        );
        return yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Kept?" });
      });
      yield* sessions.set(session);
      assert.strictEqual(yield* recordAndTake, undefined);

      yield* sessions.captureToolResults(threadId);
      assert.deepEqual(yield* recordAndTake, { sentMessage: "Kept?" });

      // A request already past auth when its session is cleared reads the epoch afterwards.
      yield* sessions.clear(threadId);
      assert.strictEqual(yield* recordAndTake, undefined);

      // Another provider's session on the thread does not inherit capture.
      yield* sessions.set(session);
      yield* sessions.captureToolResults(threadId);
      yield* sessions.set({ ...session, providerSessionId: "session-3" });
      assert.strictEqual(yield* sessions.toolResultEpoch(threadId), undefined);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops stale-session writes and clears unconsumed results on clearToolResults", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(session);
      yield* sessions.captureToolResults(threadId);
      // A handler finishing for replaced session-1 must not populate session-2.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Old" },
        { sentMessage: "Old" },
        { providerSessionId: "session-1" },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Old" }),
        undefined,
      );

      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Current" },
        { sentMessage: "Current" },
        { providerSessionId: "session-2" },
      );
      // Drivers are swapped into a live session in place.
      yield* sessions.set({ ...session, browserToolsAvailable: true });
      const turn1Epoch = yield* sessions.toolResultEpoch(threadId);
      assert.isDefined(turn1Epoch);
      yield* sessions.clearToolResults(threadId);
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Current" }),
        undefined,
      );

      // A handler started in turn 1 that finishes after turn cleanup must not populate turn 2,
      // even when the same provider session is reused.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Late from turn 1" },
        { sentMessage: "Late from turn 1" },
        { providerSessionId: "session-2", epoch: turn1Epoch },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Late from turn 1" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions approval requests", () => {
  const threadId = ThreadId.make("thread-approval-requests");
  const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
  const makeSession = (providerSessionId: string) => ({
    environmentId: EnvironmentId.make("env-approval-requests"),
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
  });

  it.effect("keeps what a thread was asked until it is answered, per thread and message", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const asked = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });

      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
      // Showing the request does not end it.
      assert.isDefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools!"));
      assert.isUndefined(
        yield* sessions.findApprovalRequest(ThreadId.make("another-thread"), "Push tools?"),
      );

      yield* sessions.forgetApprovalRequest(threadId, asked);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("an answer forgets only the request it answers", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      // Two calls asking the same thing are answered one at a time, each once.
      const first = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      const second = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.forgetApprovalRequest(threadId, first);
      yield* sessions.forgetApprovalRequest(threadId, first);
      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.forgetApprovalRequest(threadId, second);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("a request that ends after its session was replaced leaves the new session's", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      const earlier = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });
      yield* sessions.set(makeSession("provider-session-2"));
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?", pushHooks });

      yield* sessions.forgetApprovalRequest(threadId, earlier);
      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keeps the person's answer with the requests that ask that message, once", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const tools = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
        state: "digest-1 1",
      });
      const docs = yield* sessions.recordApprovalRequest(threadId, { message: "Push docs?" });
      const elsewhere = yield* sessions.recordApprovalRequest(ThreadId.make("another-thread"), {
        message: "Push tools?",
      });

      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      // The first answer stands.
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", false);
      // Asked after the answer: not answered by it.
      const later = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });

      assert.deepInclude(yield* sessions.takeApprovalRequest(threadId, tools), {
        approved: true,
        state: "digest-1 1",
      });
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, tools));
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, docs), "approved");
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, later), "approved");
      assert.notProperty(
        yield* sessions.takeApprovalRequest(ThreadId.make("another-thread"), elsewhere),
        "approved",
      );
      // A request is taken from its own thread only.
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, elsewhere));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("an answer does not outlive the thread's session", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      const asked = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      yield* sessions.set(makeSession("provider-session-2"));
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, asked));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("knows which provider instances show Onicode's own requests", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const codex = ProviderInstanceId.make("codex");
      assert.isFalse(yield* sessions.areApprovalRequestsShown(codex));
      yield* sessions.showsApprovalRequests(codex);
      assert.isTrue(yield* sessions.areApprovalRequestsShown(codex));
      assert.isFalse(yield* sessions.areApprovalRequestsShown(ProviderInstanceId.make("other")));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops what was asked when the thread's session ends", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?", pushHooks });
      yield* sessions.clear(threadId);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions run_code results and live mode", () => {
  const threadId = ThreadId.make("thread-run-code");
  const envelope = {
    ok: true,
    execId: "exec-1",
    images: [
      {
        type: "image" as const,
        mimeType: "image/png",
        attachmentId: "thread-run-code-a",
        name: "a.png",
        sizeBytes: 10,
      },
    ],
  };

  it.effect("takes a recorded result once per key, and clearToolResults drops it", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.recordRunCodeResult(threadId, { toolUseId: "tool-1" }, envelope);
      yield* sessions.recordRunCodeResult(threadId, { execId: ExecId.make("exec-1") }, envelope);
      assert.deepStrictEqual(
        yield* sessions.takeRunCodeResult(threadId, { toolUseId: "tool-1" }),
        envelope,
      );
      assert.isUndefined(yield* sessions.takeRunCodeResult(threadId, { toolUseId: "tool-1" }));
      yield* sessions.clearToolResults(threadId);
      assert.isUndefined(
        yield* sessions.takeRunCodeResult(threadId, { execId: ExecId.make("exec-1") }),
      );
      // A new provider session on the thread does not inherit the last one's results.
      const session = {
        environmentId: EnvironmentId.make("env-run-code"),
        threadId,
        providerSessionId: "session-1",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      };
      yield* sessions.set(session);
      yield* sessions.recordRunCodeResult(threadId, { toolUseId: "tool-2" }, envelope);
      yield* sessions.set({ ...session, providerSessionId: "session-2" });
      assert.isUndefined(yield* sessions.takeRunCodeResult(threadId, { toolUseId: "tool-2" }));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keeps the live session mode until cleared", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.setLiveSessionMode(threadId, "auto");
      assert.strictEqual(yield* sessions.liveSessionMode(threadId), "auto");
      yield* sessions.clear(threadId);
      assert.isUndefined(yield* sessions.liveSessionMode(threadId));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions credential rotation", () => {
  const threadId = ThreadId.make("thread-credential-rotation");

  it.effect("ends a rotation only once the pinned process no longer holds the old id", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.pinCredentialToProcess(threadId, "credential-a");
      assert.isTrue(yield* sessions.deferRevocation(threadId, "credential-a", 60_000));
      // A second re-issue before a restart keeps the record and its deadline.
      assert.isFalse(yield* sessions.deferRevocation(threadId, "credential-a", 120_000));
      assert.equal(yield* sessions.rotationState(threadId), "rotate");
      // A process spawned before the re-issue still holds the old credential.
      assert.isUndefined(yield* sessions.rotationListed(threadId));
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* sessions.rotationState(threadId), "expired");

      // A re-issue before the restarted process lists makes that process's credential the old id.
      yield* sessions.pinCredentialToProcess(threadId, "credential-b");
      assert.isTrue(yield* sessions.deferRevocation(threadId, "credential-b", 180_000));
      assert.equal(yield* sessions.pendingRevocation(threadId), "credential-b");
      assert.equal(yield* sessions.rotationState(threadId), "rotate");
      assert.isUndefined(yield* sessions.rotationListed(threadId));
      yield* sessions.pinCredentialToProcess(threadId, "credential-c");
      assert.equal(yield* sessions.rotationListed(threadId), "credential-b");
      assert.equal(yield* sessions.rotationState(threadId), "none");
      assert.isUndefined(yield* sessions.pendingRevocation(threadId));

      yield* sessions.deferRevocation(threadId, "credential-c", 240_000);
      yield* TestClock.adjust("3 minutes");
      assert.equal(yield* sessions.rotationState(threadId), "expired");
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
