import { CommandId, type ThreadId } from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export class McpSignInNotices extends Context.Service<
  McpSignInNotices,
  {
    /**
     * Shows the thread a Sign in notice for a server Onicode holds no usable grant for. The agent's
     * own client never sees the upstream, so only Onicode can ask; once per run, and never for a
     * server whose notice the user turned off. `requested` marks the sign-in that finishes a
     * server an agent just added for the user, which always shows.
     */
    readonly announce: (
      threadId: ThreadId,
      server: string,
      requested?: boolean,
    ) => Effect.Effect<void>;
  }
>()("onicode/mcp/McpSignInNotices") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const noticeLocks = yield* KeyedLock.make<string>();
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const announce = Effect.fn("McpSignInNotices.announce")(
    function* (threadId: ThreadId, server: string, requested?: boolean) {
      const dismissed = Option.isNone(settings)
        ? false
        : yield* settings.value.getSettings.pipe(
            Effect.map((current) => current.dismissedMcpSignIns.includes(server)),
            Effect.orElseSucceed(() => false),
          );
      if (!requested && dismissed) return;
      const records = yield* projections.getThreadRecords(threadId, ["runs"]);
      const run = records.runs.findLast(
        (candidate) =>
          (candidate.status === "running" || candidate.status === "waiting") &&
          candidate.providerThreadId !== null,
      );
      if (run === undefined) return;
      const kind = requested ? "requested-sign-in" : "sign-in";
      const itemId = ids.derive.runSignalTurnItem({
        runId: run.id,
        signal: `mcp-gateway-${kind}:${server}`,
      });
      // Held from the check to the write: a script's parallel calls each get the same 401.
      yield* noticeLocks.withLock(
        itemId,
        Effect.gen(function* () {
          const shown = yield* projections.getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [run.id],
            turnItemTypes: ["system_notice"],
            messageRoles: [],
          });
          if (shown.turnItems.some((item) => item.id === itemId)) return;
          const now = yield* DateTime.now;
          const commandId = CommandId.make(`command:mcp-gateway:${kind}:${run.id}:${server}`);
          yield* eventSink.write({
            events: [
              {
                id: yield* ids.allocate.event({ threadId, commandId }),
                type: "turn-item.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: itemId,
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  // EventSink allocates the real position.
                  ordinal: 0,
                  status: "completed",
                  title: requested
                    ? `Sign in to ${server}`
                    : `MCP server ${server} needs a sign-in`,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "system_notice",
                  message: requested
                    ? `Sign in to ${server} to finish setting it up.`
                    : `Sign in to ${server} in Onicode for the agent to use it.`,
                  mcpSignIn: requested
                    ? { server, requested: true, onicode: true }
                    : { server, onicode: true },
                },
              },
            ],
          });
          yield* FeatureMetrics.count(FeatureMetrics.mcpSignIns, { stage: "required" });
        }),
      );
    },
    (effect, threadId: ThreadId, server: string, _requested?: boolean) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logError(
            `An MCP sign-in notice could not be shown: ${FeatureMetrics.errorTagOf(cause)}`,
            { threadId, server, cause },
          ),
        ),
      ),
  );
  return McpSignInNotices.of({ announce });
});

export const layer = Layer.effect(McpSignInNotices, make);
