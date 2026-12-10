import type { StreamKind } from "@onicode/devicefarm-contracts/agentProtocol";
import { FarmForbidden, FarmNotFound } from "@onicode/devicefarm-contracts/errors";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { AgentRegistry } from "./AgentRegistry.ts";
import { shortId } from "./util.ts";
import type { WsConn } from "./WsConn.ts";

export const STREAM_OPEN_TIMEOUT = Duration.seconds(20);

export class StreamOpenError extends Schema.TaggedError<StreamOpenError>()("StreamOpenError", {
  reason: Schema.Literals(["agent-offline", "timeout", "closed"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

interface PendingStream {
  readonly expectedAgentId: string;
  readonly deferred: Deferred.Deferred<WsConn, StreamOpenError>;
}

/**
 * Matches hub-initiated `open_stream` requests to agent-dialed `/agent/stream/:id` WebSockets.
 * Each stream id is bound to the agent that owns the target device so no other agent can hijack it.
 */
export class StreamBroker extends Context.Service<
  StreamBroker,
  {
    readonly openStream: (
      deviceId: string,
      kind: StreamKind,
    ) => Effect.Effect<WsConn, StreamOpenError>;
    readonly verifyStreamOwner: (
      streamId: string,
      agentId: string,
    ) => Effect.Effect<void, FarmNotFound | FarmForbidden>;
    readonly deliverStream: (
      streamId: string,
      agentId: string,
      conn: WsConn,
    ) => Effect.Effect<boolean>;
    readonly pendingCount: Effect.Effect<number>;
  }
>()("@onicode/devicefarm-core/hub/StreamBroker") {
  static readonly layer = Layer.effect(
    StreamBroker,
    Effect.gen(function* () {
      const registry = yield* AgentRegistry;
      const pending = new Map<string, PendingStream>();

      yield* registry.onDisconnect((agentId) =>
        Effect.sync(() => {
          for (const [streamId, entry] of pending) {
            if (entry.expectedAgentId === agentId) {
              pending.delete(streamId);
              Deferred.doneUnsafe(
                entry.deferred,
                Effect.fail(
                  new StreamOpenError({
                    reason: "agent-offline",
                    detail: `agent ${agentId} disconnected`,
                  }),
                ),
              );
            }
          }
        }),
      );

      const closeIfDelivered = (deferred: Deferred.Deferred<WsConn, StreamOpenError>) =>
        Effect.flatMap(Deferred.poll(deferred), (maybe) => {
          if (Option.isNone(maybe)) return Effect.void;
          return maybe.value.pipe(
            Effect.flatMap((conn) => conn.close(1001, "stream cancelled")),
            Effect.ignore,
          );
        });

      const openStream = Effect.fn("StreamBroker.openStream")(function* (
        deviceId: string,
        kind: StreamKind,
      ): Effect.fn.Return<WsConn, StreamOpenError> {
        const agentId = yield* registry.agentForDevice(deviceId);
        if (agentId === undefined) {
          return yield* new StreamOpenError({
            reason: "agent-offline",
            detail: `agent for ${deviceId} is offline`,
          });
        }
        const streamId = shortId();
        const deferred = Deferred.makeUnsafe<WsConn, StreamOpenError>();

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            pending.set(streamId, { expectedAgentId: agentId, deferred });
            const sent = yield* registry.sendToAgent(agentId, {
              type: "open_stream",
              stream_id: streamId,
              device_id: deviceId,
              kind,
            });
            if (!sent) {
              pending.delete(streamId);
              return yield* new StreamOpenError({
                reason: "agent-offline",
                detail: `agent for ${deviceId} is offline`,
              });
            }

            const result = yield* restore(
              Deferred.await(deferred).pipe(Effect.timeoutOption(STREAM_OPEN_TIMEOUT)),
            ).pipe(
              Effect.onError(() =>
                Effect.gen(function* () {
                  pending.delete(streamId);
                  yield* closeIfDelivered(deferred);
                }),
              ),
            );

            pending.delete(streamId);
            if (Option.isNone(result)) {
              yield* closeIfDelivered(deferred);
              return yield* new StreamOpenError({
                reason: "timeout",
                detail: "agent did not open stream in time",
              });
            }
            return result.value;
          }),
        );
      });

      const verifyStreamOwner = Effect.fn("StreamBroker.verifyStreamOwner")(function* (
        streamId: string,
        agentId: string,
      ): Effect.fn.Return<void, FarmNotFound | FarmForbidden> {
        const entry = pending.get(streamId);
        if (entry === undefined) {
          return yield* new FarmNotFound({
            error: "no pending stream for id",
            code: "NOT_FOUND",
          });
        }
        if (entry.expectedAgentId !== agentId) {
          return yield* new FarmForbidden({
            error: "stream belongs to another agent",
            code: "FORBIDDEN",
          });
        }
      });

      const deliverStream = Effect.fn("StreamBroker.deliverStream")(function* (
        streamId: string,
        agentId: string,
        conn: WsConn,
      ) {
        const entry = pending.get(streamId);
        if (entry === undefined || entry.expectedAgentId !== agentId) {
          yield* conn.close(1008, "stream unavailable");
          return false;
        }
        pending.delete(streamId);
        const delivered = Deferred.doneUnsafe(entry.deferred, Effect.succeed(conn));
        if (!delivered) {
          yield* conn.close(1001, "stream cancelled");
        }
        return delivered;
      });

      return StreamBroker.of({
        openStream,
        verifyStreamOwner,
        deliverStream,
        pendingCount: Effect.sync(() => pending.size),
      });
    }),
  );
}
