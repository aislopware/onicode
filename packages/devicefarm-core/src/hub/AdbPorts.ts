// @effect-diagnostics nodeBuiltinImport:off -- One raw node:net TCP listener per Android device relays adb connect traffic.
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import { AgentRegistry } from "./AgentRegistry.ts";
import { Audit } from "./Audit.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HubConfig } from "./HubConfig.ts";
import { FarmAuth } from "./Identity.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { adbPrincipal, mayUse } from "./Limits.ts";
import { parseListen } from "./ProxyV2Listener.ts";
import { formatPeerAddr, peerOfSocket } from "./RequestPeer.ts";
import { StreamBroker } from "./StreamBroker.ts";
import { reachable } from "./TailnetGate.ts";
import type { WsConn } from "./WsConn.ts";

/** Extracts the bind host from `config.listen`, stripping IPv6 brackets (fixing F13). */
export const adbBindHost = (listen: string): string => parseListen(listen)?.[0] ?? "0.0.0.0";

const pumpAdb = Effect.fn("AdbPorts.pumpAdb")(function* (ws: WsConn, socket: NodeNet.Socket) {
  const wsToTcp = Effect.gen(function* () {
    while (true) {
      const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
      if (Option.isNone(msg)) break;
      if (msg.value._tag !== "Binary") continue;
      const payload = msg.value.data;
      const wrote = yield* Effect.callback<boolean>((resume) => {
        if (socket.destroyed) {
          resume(Effect.succeed(false));
          return;
        }
        const ok = socket.write(payload, (err) => {
          if (err) resume(Effect.succeed(false));
        });
        if (ok) {
          resume(Effect.succeed(true));
        } else {
          const onDrain = () => {
            cleanup();
            resume(Effect.succeed(true));
          };
          const onClose = () => {
            cleanup();
            resume(Effect.succeed(false));
          };
          const cleanup = () => {
            socket.removeListener("drain", onDrain);
            socket.removeListener("close", onClose);
            socket.removeListener("error", onClose);
          };
          socket.once("drain", onDrain);
          socket.once("close", onClose);
          socket.once("error", onClose);
        }
      });
      if (!wrote) break;
    }
  });

  const tcpToWs = Effect.callback<void>((resume) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      socket.removeListener("data", onData);
      socket.removeListener("end", done);
      socket.removeListener("close", done);
      socket.removeListener("error", done);
      resume(Effect.void);
    };
    const onData = (chunk: Buffer) => {
      if (ws.socket.readyState !== 1) {
        done();
        return;
      }
      socket.pause();
      ws.socket.send(chunk, { binary: true }, (err) => {
        if (err) {
          done();
          return;
        }
        if (!finished && !socket.destroyed) socket.resume();
      });
    };
    if (socket.destroyed) {
      done();
      return;
    }
    socket.on("data", onData);
    socket.once("end", done);
    socket.once("close", done);
    socket.once("error", done);
    return Effect.sync(() => {
      finished = true;
      socket.removeListener("data", onData);
      socket.removeListener("end", done);
      socket.removeListener("close", done);
      socket.removeListener("error", done);
    });
  });

  yield* Effect.raceFirst(wsToTcp, tcpToWs).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* ws.close(1000, "");
        if (!socket.destroyed) socket.destroy();
      }),
    ),
  );
});

/**
 * Manages one raw TCP listener per Android device's assigned `adb_port`, authorizing every
 * connection against the device's active lease and tearing down tunnels on lease end.
 */
export class AdbPorts extends Context.Service<
  AdbPorts,
  {
    readonly ensureListener: (deviceId: string, port: number) => Effect.Effect<void>;
    readonly listeningPorts: Effect.Effect<ReadonlyArray<number>>;
  }
>()("@onicode/devicefarm-core/hub/AdbPorts") {
  static readonly layer = Layer.effect(
    AdbPorts,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const leases = yield* LeaseStore;
      const signals = yield* LeaseSignals;
      const auth = yield* FarmAuth;
      const audit = yield* Audit;
      const metrics = yield* FarmMetrics;
      const broker = yield* StreamBroker;
      const registry = yield* AgentRegistry;

      const host = adbBindHost(config.listen);
      const listeners = new Map<number, NodeNet.Server>();
      const scope = yield* Effect.scope;

      const handleConnection = Effect.fn("AdbPorts.handleConnection")(function* (
        deviceId: string,
        socket: NodeNet.Socket,
      ) {
        const peer = peerOfSocket(socket);
        if (!reachable(config.tailnetOnly, peer.ip)) {
          socket.destroy();
          return;
        }
        socket.setNoDelay(true);

        const lease = yield* leases.activeForDevice(deviceId);
        const whoResult = yield* Effect.result(auth.principal(peer.ip, undefined));
        const resolved = adbPrincipal(
          whoResult._tag === "Success"
            ? { ok: true, principal: whoResult.success }
            : { ok: false, error: whoResult.failure },
          lease,
          peer.ip,
        );
        if (!resolved.ok) {
          yield* metrics.authDenied("adb");
          if (yield* auth.firstDenial(peer.ip, deviceId)) {
            yield* audit.system(
              "adb.denied",
              deviceId,
              null,
              `${formatPeerAddr(peer)}: ${resolved.error.error}`,
            );
          }
          socket.destroy();
          return;
        }
        const caller = resolved.principal;
        if (lease === undefined) {
          yield* metrics.authDenied("adb");
          if (yield* auth.firstDenial(caller.name, deviceId)) {
            yield* audit.record(caller, "adb.denied", deviceId, null, "no active lease");
          }
          socket.destroy();
          return;
        }
        if (!mayUse(lease, caller)) {
          yield* metrics.authDenied("adb");
          if (yield* auth.firstDenial(caller.name, deviceId)) {
            yield* audit.record(
              caller,
              "adb.denied",
              deviceId,
              lease.id,
              `leased by ${lease.principal}`,
            );
          }
          socket.destroy();
          return;
        }

        const opened = yield* Effect.result(broker.openStream(deviceId, { kind: "adb" }));
        if (opened._tag === "Failure") {
          yield* Effect.logWarning(`adb ${deviceId}: ${opened.failure.message}`);
          socket.destroy();
          return;
        }
        const ws = opened.success;

        const fiber = yield* signals.forkAdb(lease.id, pumpAdb(ws, socket));
        if (fiber === undefined) {
          yield* ws.close(1000, "lease ended");
          socket.destroy();
          return;
        }
        yield* audit.record(caller, "adb.connect", deviceId, lease.id, null);
        yield* Fiber.await(fiber);
      });

      const ensureListener = Effect.fn("AdbPorts.ensureListener")(function* (
        deviceId: string,
        port: number,
      ) {
        if (listeners.has(port)) return;
        const runtimeContext = yield* Effect.context<never>();
        const server = NodeNet.createServer({ allowHalfOpen: false }, (socket) => {
          const eff = handleConnection(deviceId, socket).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                if (!socket.destroyed) socket.destroy();
              }).pipe(Effect.andThen(Effect.logWarning(`adb ${deviceId} conn error`, cause))),
            ),
          );
          Fiber.runIn(Effect.runForkWith(runtimeContext)(eff), scope);
        });

        const bound = yield* Effect.callback<boolean>((resume) => {
          const onError = (err: Error) => {
            server.close();
            resume(Effect.succeed(false));
            void err;
          };
          server.once("error", onError);
          server.listen(port, host, () => {
            server.removeListener("error", onError);
            resume(Effect.succeed(true));
          });
        });

        if (!bound) {
          yield* Effect.logError(`adb port ${host}:${port} for ${deviceId}: bind failed`);
          return;
        }
        listeners.set(port, server);
        yield* Effect.logInfo(`adb port ${host}:${port} -> ${deviceId}`);
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const server of listeners.values()) {
            server.close();
          }
          listeners.clear();
        }),
      );

      for (const { deviceId, port } of yield* registry.initialAdbPorts) {
        yield* ensureListener(deviceId, port);
      }

      yield* Effect.gen(function* () {
        while (true) {
          const next = yield* registry.takeAdbPort.pipe(Effect.option);
          if (Option.isNone(next)) break;
          yield* ensureListener(next.value.deviceId, next.value.port);
        }
      }).pipe(Effect.forkScoped);

      return AdbPorts.of({
        ensureListener,
        listeningPorts: Effect.sync(() => [...listeners.keys()]),
      });
    }),
  );
}
