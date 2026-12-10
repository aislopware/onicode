import { AgentMsgJson, HubMsgJson } from "@onicode/devicefarm-contracts/agentProtocol";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { AgentRegistry } from "./AgentRegistry.ts";
import type { WsConn, WsMessage } from "./WsConn.ts";

export const AGENT_PING_INTERVAL = Duration.seconds(20);
export const AGENT_IDLE_TIMEOUT = Duration.seconds(90);
export const AGENT_SEND_TIMEOUT = Duration.seconds(5);

const decodeAgentMsg = Schema.decodeUnknownOption(AgentMsgJson);
const encodeHubMsg = Schema.encodeSync(HubMsgJson);

type InboundEvent = WsMessage | { readonly _tag: "Heartbeat" };

/** Drives one `/agent/connect` WebSocket with real WS pings, Effect-Clock idle timeout, and outbox draining. */
export class AgentSession extends Context.Service<
  AgentSession,
  {
    readonly run: (agentId: string, conn: WsConn) => Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/AgentSession") {
  static readonly layer = Layer.effect(
    AgentSession,
    Effect.gen(function* () {
      const registry = yield* AgentRegistry;

      const run = Effect.fn("AgentSession.run")(function* (agentId: string, conn: WsConn) {
        const connId = yield* registry.nextConnId;
        const outbox = yield* registry.makeOutbox;
        const kick = Effect.andThen(
          Effect.sync(() => Queue.endUnsafe(outbox)),
          conn.close(1011, "outbox stalled"),
        );

        const pingFiber = yield* Effect.forever(
          Effect.andThen(Effect.sleep(AGENT_PING_INTERVAL), conn.ping),
        ).pipe(Effect.forkChild);

        const writerFiber = yield* Effect.gen(function* () {
          while (true) {
            const msg = yield* Queue.take(outbox).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            const text = encodeHubMsg(msg.value);
            const sent = yield* conn.send(text).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
              Effect.timeoutOption(AGENT_SEND_TIMEOUT),
            );
            if (Option.isNone(sent) || !sent.value) {
              yield* conn.close(1011, "send stalled");
              break;
            }
          }
        }).pipe(Effect.forkChild);

        let registered = false;

        const nextInbound: Effect.Effect<Option.Option<InboundEvent>> = Effect.raceFirst(
          Queue.take(conn.messages),
          Effect.as(Queue.take(conn.heartbeats), { _tag: "Heartbeat" } as const),
        ).pipe(Effect.option);

        yield* Effect.gen(function* () {
          while (true) {
            const frame = yield* nextInbound.pipe(Effect.timeoutOption(AGENT_IDLE_TIMEOUT));
            if (Option.isNone(frame)) {
              yield* Effect.logWarning(`agent ${agentId} idle timeout; disconnecting`);
              yield* conn.close(1001, "idle timeout");
              break;
            }
            if (Option.isNone(frame.value)) break;
            const event = frame.value.value;
            if (event._tag !== "Text") continue;

            const parsed = decodeAgentMsg(event.text);
            if (Option.isNone(parsed)) {
              yield* Effect.logWarning(`agent ${agentId}: bad control message`);
              continue;
            }
            const msg = parsed.value;
            switch (msg.type) {
              case "hello":
                yield* registry.registerHello(agentId, connId, outbox, kick, msg);
                registered = true;
                break;
              case "inventory":
                if (registered) {
                  yield* registry.applyInventory(agentId, msg.devices, msg.catalog);
                }
                break;
              case "lease_ready":
                yield* registry.handleLeaseReady(agentId, msg);
                break;
              case "log":
                yield* Effect.logInfo(
                  `agent ${agentId}${msg.device_id !== null ? ` [${msg.device_id}]` : ""}: ${msg.message}`,
                );
                break;
              case "host_health":
                if (registered) {
                  yield* registry.updateHostHealth(agentId, {
                    ...(msg.memory_total_bytes !== undefined
                      ? { memory_total_bytes: msg.memory_total_bytes }
                      : {}),
                    ...(msg.memory_available_bytes !== undefined
                      ? { memory_available_bytes: msg.memory_available_bytes }
                      : {}),
                    memory_pressure: msg.memory_pressure,
                    disks: msg.disks,
                  });
                }
                break;
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              Queue.endUnsafe(outbox);
              yield* Fiber.interrupt(pingFiber);
              yield* Fiber.interrupt(writerFiber);
              yield* registry.disconnect(agentId, connId);
            }),
          ),
        );
      });

      return AgentSession.of({ run });
    }),
  );
}
