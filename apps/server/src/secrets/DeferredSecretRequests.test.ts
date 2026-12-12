import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId, TurnItemId } from "@onicode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DeferredSecretRequests from "./DeferredSecretRequests.ts";

describe("DeferredSecretRequests", () => {
  it.effect(
    "persists deferred requests, wakes thread on approval without leaking secrets, and sweeps expired items",
    () =>
      Effect.gen(function* () {
        const sentWakeMessages: Array<ThreadManagementService.ThreadManagementSendInput> = [];
        const mockThreadManagement = Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          {
            sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) => {
              sentWakeMessages.push(input);
              return Effect.succeed({} as never);
            },
          } as unknown as ThreadManagementService.ThreadManagementService["Service"],
        );

        const layer = DeferredSecretRequests.layer.pipe(
          Layer.provide(mockThreadManagement),
          Layer.provide(SqlitePersistence.layerMemory),
        );

        yield* Effect.gen(function* () {
          const svc = yield* DeferredSecretRequests.DeferredSecretRequests;
          const threadId = ThreadId.make("thread-overnight-1");
          const runId = RunId.make("run-overnight-1");
          const turnItemId = TurnItemId.make("turn-item:secret-request:overnight-1");
          const projectId = ProjectId.make("project-1");

          const deferred = yield* svc.defer({
            requestId: "req-overnight-1",
            threadId,
            runId,
            turnItemId,
            projectId,
            label: "env: Cloudflare",
            tier: "tier_b",
            targetHosts: ["api.cloudflare.com"],
            brokerRequestId: "broker-req-1",
            signedDescriptorB64: "c2lnbmVk",
            ttlMs: 60_000,
          });
          assert.strictEqual(deferred.status, "pending");

          const listed = yield* svc.listPending;
          assert.strictEqual(listed.items.length, 1);
          assert.strictEqual(listed.items[0]?.label, "env: Cloudflare");

          const found = yield* svc.findPendingByCard({ threadId, turnItemId });
          assert.isTrue(Option.isSome(found));

          const woken = yield* svc.resolveAndWake({
            threadId,
            turnItemId,
            outcome: "approved",
            grantId: "g_overnight_99",
            hosts: ["api.cloudflare.com"],
            envKeys: ["CF_USER_API_KEY"],
          });
          assert.isTrue(woken);
          assert.strictEqual(sentWakeMessages.length, 1);
          assert.strictEqual(sentWakeMessages[0]?.commandId, `secret-approval-wake:${turnItemId}`);
          assert.include(
            sentWakeMessages[0]?.text ?? "",
            "oni-secret run g_overnight_99 -- <command>",
          );
          assert.include(sentWakeMessages[0]?.text ?? "", "api.cloudflare.com");

          // Second item expires via TestClock sweep.
          yield* svc.defer({
            requestId: "req-overnight-2",
            threadId,
            runId,
            turnItemId: TurnItemId.make("turn-item:secret-request:overnight-2"),
            projectId,
            label: "env: New Relic (prod)",
            tier: "tier_a",
            targetHosts: ["api.newrelic.com"],
            ttlMs: 10_000,
          });
          yield* TestClock.adjust(Duration.millis(15_000));
          const swept = yield* svc.sweepExpired;
          assert.strictEqual(swept, 1);
          const afterSweep = yield* svc.listPending;
          assert.strictEqual(afterSweep.items.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );
});
