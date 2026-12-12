import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";

const threadId = ThreadId.make("thread-1");
const run = {
  id: "run-1",
  status: "running",
  providerThreadId: "provider-thread-1",
  rootNodeId: null,
  providerInstanceId: "claude",
};

it.effect(
  "shows a server's sign-in notice and counts it once per run, calls in parallel too",
  () => {
    const turnItems: Array<{ readonly id: string }> = [];
    const counted: Array<string> = [];
    const sink: FeatureMetrics.SentryMetricsApi = {
      count: (name, _value, { attributes }) => void counted.push(`${name} ${attributes.stage}`),
      distribution: () => undefined,
    };
    const layer = McpSignInNotices.layer.pipe(
      Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Effect.succeed({ runs: [run], turnItems } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(EventSink.EventSinkV2)({
          // Committed after a real async boundary, where a parallel call can run.
          write: ({ events }) =>
            Effect.promise(() => Promise.resolve()).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  for (const event of events) {
                    turnItems.push(event.payload as { readonly id: string });
                  }
                }),
              ),
            ) as never,
        }),
      ),
    );
    return Effect.gen(function* () {
      const notices = yield* McpSignInNotices.McpSignInNotices;
      yield* notices.announce(threadId, "linear");
      yield* notices.announce(threadId, "linear");
      yield* notices.announce(threadId, "sentry");
      yield* notices.announce(threadId, "linear", true);
      // A script's parallel calls to one signed-out server show one notice.
      yield* Effect.all(
        [notices.announce(threadId, "github"), notices.announce(threadId, "github")],
        {
          concurrency: "unbounded",
        },
      );
      assert.strictEqual(turnItems.length, 4);
      assert.deepEqual(counted, [
        "mcp_upstream.sign_in required",
        "mcp_upstream.sign_in required",
        "mcp_upstream.sign_in required",
        "mcp_upstream.sign_in required",
      ]);
    }).pipe(Effect.provide(layer), Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
  },
);
