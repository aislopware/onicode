import * as NodeNet from "node:net";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as AdbHostClient from "./AdbHostClient.ts";
import {
  ADB_VERSION,
  AdbCommand,
  AdbPacketDecoder,
  clampMaxPayload,
  decodeService,
  encodePacket,
  encodeService,
  MAX_PAYLOAD,
  type AdbPacket,
} from "./AdbPacket.ts";
import * as ByteChannel from "./ByteChannel.ts";

export class AdbBridgeHandshakeError extends Schema.TaggedError<AdbBridgeHandshakeError>()(
  "AdbBridgeHandshakeError",
  { command: Schema.optional(Schema.Number) },
) {
  override get message(): string {
    return this.command === undefined
      ? "adb client disconnected before CNXN."
      : `Expected CNXN, got 0x${this.command.toString(16)}.`;
  }
}

export interface AdbBridgeOptions {
  /** The remote `adb connect` client, usually a hub stream tunnel. */
  readonly client: ByteChannel.ByteChannel;
  /** The adb server that owns the device: the shared one, or an emulator driver's private one. */
  readonly server: AdbHostClient.AdbServerAddress;
  readonly serial: string;
}

const REVERSE_ACCEPT_TIMEOUT = "15 seconds";
const TEARDOWN_TIMEOUT = "2 seconds";
const READ_CHUNK = 64 * 1024;
const STREAM_QUEUE = 16;
const OUT_QUEUE = 64;
const MAX_STREAMS = 256;
const MAX_REVERSES = 64;

const utf8 = new TextEncoder();

/** `delayed_ack` changes OPEN/OKAY semantics; the bridge keeps one WRTE per OKAY. */
export const bridgeFeatures = (raw: string): string =>
  raw
    .split(",")
    .map((feature) => feature.trim())
    .filter((feature) => feature !== "" && feature !== "delayed_ack")
    .join(",");

const deviceBanner = Effect.fn("AdbBridge.deviceBanner")(function* (
  server: AdbHostClient.AdbServerAddress,
  serial: string,
) {
  const props = yield* AdbHostClient.shell(
    server,
    serial,
    "getprop ro.product.name; getprop ro.product.model; getprop ro.product.device",
  ).pipe(Effect.orElseSucceed(() => ""));
  const [name = "", model = "", device = ""] = props.split("\n").map((line) => line.trim());
  const features = bridgeFeatures(yield* AdbHostClient.features(server, serial));
  return `device::ro.product.name=${name};ro.product.model=${model};ro.product.device=${device};features=${features}`;
});

interface BridgeStream {
  remoteId: number;
  readonly toDevice: Queue.Queue<Uint8Array>;
  readonly window: Semaphore.Semaphore;
  inFlight: boolean;
  /** Set for streams the bridge opened towards the client (adb reverse) until the client's OKAY. */
  accepted: Deferred.Deferred<number> | undefined;
}

const listenLoopback = Effect.fn("AdbBridge.listenLoopback")(function* () {
  const connections = yield* Queue.unbounded<NodeNet.Socket>();
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, ByteChannel.ByteChannelError>((resume) => {
      const candidate = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
        socket.setNoDelay(true);
        if (!Queue.offerUnsafe(connections, socket)) socket.destroy();
      });
      candidate.once("error", (cause) =>
        resume(Effect.fail(new ByteChannel.ByteChannelError({ operation: "read", cause }))),
      );
      candidate.listen(0, "127.0.0.1", () => resume(Effect.succeed(candidate)));
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        for (;;) {
          const queued = Queue.takeUnsafe(connections);
          if (queued === undefined || !Exit.isSuccess(queued)) break;
          queued.value.destroy();
        }
        Queue.shutdownUnsafe(connections);
      }),
  );
  const address = server.address();
  return { connections, port: typeof address === "object" && address !== null ? address.port : 0 };
});

/**
 * Serves the adbd protocol to `client` for `serial`, answering CNXN without AUTH (the hub already
 * checked the caller) and turning each OPEN into its own connection through the adb server.
 * Returns when the client disconnects; streams and `adb reverse` rules die with it.
 */
export const serve = Effect.fn("AdbBridge.serve")(function* (options: AdbBridgeOptions) {
  const { client, server, serial } = options;
  const bridgeScope = yield* Effect.scope;
  const decoder = new AdbPacketDecoder(MAX_PAYLOAD);
  const inbox: Array<AdbPacket> = [];

  const nextPacket: Effect.Effect<AdbPacket | undefined> = Effect.gen(function* () {
    for (;;) {
      const packet = inbox.shift();
      if (packet !== undefined) return packet;
      if (decoder.error !== undefined) return undefined;
      const chunk = yield* client.readSome(READ_CHUNK).pipe(Effect.orElseSucceed(() => undefined));
      if (chunk === undefined) return undefined;
      inbox.push(...decoder.push(chunk));
    }
  });

  const first = yield* nextPacket;
  if (first === undefined || first.command !== AdbCommand.cnxn) {
    return yield* new AdbBridgeHandshakeError({ command: first?.command });
  }
  const maxPayload = clampMaxPayload(first.arg1);
  decoder.maxPayload = maxPayload;
  const banner = yield* deviceBanner(server, serial);

  const out = yield* Queue.bounded<Uint8Array, Cause.Done>(OUT_QUEUE);
  const writer = yield* Effect.forever(Effect.flatMap(Queue.take(out), client.write)).pipe(
    Effect.catchIf(Cause.isDone, () => Effect.void),
    Effect.catch(() => Queue.end(out)),
    Effect.forkScoped,
  );
  const send = (command: number, arg0: number, arg1: number, data?: Uint8Array) =>
    Effect.asVoid(Queue.offer(out, encodePacket(command, arg0, arg1, data)));

  yield* send(AdbCommand.cnxn, ADB_VERSION, maxPayload, utf8.encode(banner));

  const streams = new Map<number, BridgeStream>();
  const streamFibers = yield* FiberMap.make<number>();
  const reverses = new Map<string, Scope.Closeable>();
  let counter = 1;

  const newId = (): number => {
    for (;;) {
      const id = counter;
      counter = (counter + 1) >>> 0;
      if (id !== 0 && !streams.has(id)) return id;
    }
  };

  const addStream = Effect.fnUntraced(function* (
    remoteId: number,
    accepted: Deferred.Deferred<number> | undefined,
  ) {
    const localId = newId();
    const stream: BridgeStream = {
      remoteId,
      toDevice: yield* Queue.bounded<Uint8Array>(STREAM_QUEUE),
      window: yield* Semaphore.make(1),
      inFlight: false,
      accepted,
    };
    streams.set(localId, stream);
    return [localId, stream] as const;
  });

  const dropStream = (localId: number) =>
    Effect.sync(() => {
      const stream = streams.get(localId);
      streams.delete(localId);
      if (stream !== undefined) Queue.shutdownUnsafe(stream.toDevice);
      return stream !== undefined;
    });

  const pump = Effect.fn("AdbBridge.pump")(
    function* (device: ByteChannel.ByteChannel, localId: number, stream: BridgeStream) {
      const writeToDevice = Effect.forever(
        Effect.flatMap(Queue.take(stream.toDevice), device.write),
      ).pipe(Effect.ignore);
      const readFromDevice = Effect.gen(function* () {
        for (;;) {
          const chunk = yield* device
            .readSome(maxPayload)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (chunk === undefined) return;
          yield* Semaphore.take(stream.window, 1);
          stream.inFlight = true;
          yield* send(AdbCommand.wrte, localId, stream.remoteId, chunk);
        }
      });
      yield* Effect.raceFirst(writeToDevice, readFromDevice);
    },
    (effect, _device, localId, stream) =>
      effect.pipe(
        Effect.ensuring(
          Effect.flatMap(dropStream(localId), (wasOpen) =>
            wasOpen ? send(AdbCommand.clse, localId, stream.remoteId) : Effect.void,
          ),
        ),
      ),
  );

  const openFromClient = Effect.fnUntraced(function* (service: string, remoteId: number) {
    if (streams.size >= MAX_STREAMS) {
      return yield* send(AdbCommand.clse, 0, remoteId);
    }
    const [localId, stream] = yield* addStream(remoteId, undefined);
    yield* FiberMap.run(
      streamFibers,
      localId,
      Effect.gen(function* () {
        const device = yield* AdbHostClient.openService(server, serial, service).pipe(
          Effect.option,
        );
        if (device._tag === "None") {
          yield* dropStream(localId);
          return yield* send(AdbCommand.clse, 0, remoteId);
        }
        yield* send(AdbCommand.okay, localId, remoteId);
        yield* pump(device.value, localId, stream);
      }).pipe(Effect.scoped),
      { startImmediately: true },
    );
  });

  const reverseConnection = Effect.fnUntraced(function* (
    socket: NodeNet.Socket,
    specClient: string,
  ) {
    if (streams.size >= MAX_STREAMS) {
      socket.destroy();
      return;
    }
    const accepted = yield* Deferred.make<number>();
    const [localId, stream] = yield* addStream(0, accepted);
    yield* FiberMap.run(
      streamFibers,
      localId,
      Effect.gen(function* () {
        const device = yield* ByteChannel.fromDuplex(socket);
        yield* send(AdbCommand.open, localId, 0, encodeService(specClient));
        const remote = yield* Deferred.await(accepted).pipe(
          Effect.timeoutOption(REVERSE_ACCEPT_TIMEOUT),
        );
        if (remote._tag === "None") return yield* dropStream(localId);
        yield* pump(device, localId, stream);
      }).pipe(Effect.scoped),
      { startImmediately: true },
    );
  });

  /** The device connects to `specDev`; point the rule at a listener here and OPEN each connection on the client, as adbd does. */
  const reverseForward = Effect.fnUntraced(function* (rest: string, remoteId: number) {
    const norebind = rest.startsWith("norebind:");
    const rule = norebind ? rest.slice("norebind:".length) : rest;
    const separator = rule.indexOf(";");
    if (separator < 0) return yield* send(AdbCommand.clse, 0, remoteId);
    const specDev = rule.slice(0, separator);
    const specClient = rule.slice(separator + 1);
    if (streams.size >= MAX_STREAMS || (!reverses.has(specDev) && reverses.size >= MAX_REVERSES)) {
      return yield* send(AdbCommand.clse, 0, remoteId);
    }
    const ruleScope = yield* Scope.fork(bridgeScope, "sequential");
    const listener = yield* listenLoopback().pipe(Scope.provide(ruleScope), Effect.option);
    if (listener._tag === "None") {
      yield* Scope.close(ruleScope, Exit.void);
      return yield* send(AdbCommand.clse, 0, remoteId);
    }
    yield* Effect.forever(
      Effect.flatMap(Queue.take(listener.value.connections), (socket) =>
        reverseConnection(socket, specClient),
      ),
    ).pipe(Effect.forkIn(ruleScope));
    const previous = reverses.get(specDev);
    reverses.set(specDev, ruleScope);
    if (previous !== undefined) yield* Scope.close(previous, Exit.void);
    yield* openFromClient(
      `reverse:forward:${norebind ? "norebind:" : ""}${specDev};tcp:${listener.value.port}`,
      remoteId,
    );
  });

  const teardown = Effect.gen(function* () {
    yield* FiberMap.clear(streamFibers);
    const rules = [...reverses.entries()];
    reverses.clear();
    for (const [specDev, ruleScope] of rules) {
      yield* Scope.close(ruleScope, Exit.void);
      yield* AdbHostClient.runToEnd(
        server,
        serial,
        `reverse:killforward:${specDev}`,
        TEARDOWN_TIMEOUT,
      ).pipe(Effect.ignore);
    }
    yield* Queue.end(out);
    yield* Fiber.join(writer).pipe(Effect.timeoutOption(TEARDOWN_TIMEOUT), Effect.ignore);
    yield* client.end;
  });

  yield* Effect.gen(function* () {
    for (;;) {
      const packet = yield* nextPacket;
      if (packet === undefined) break;
      switch (packet.command) {
        case AdbCommand.open: {
          const service = decodeService(packet.data);
          if (service.startsWith("reverse:forward:")) {
            yield* reverseForward(service.slice("reverse:forward:".length), packet.arg0);
          } else {
            yield* openFromClient(service, packet.arg0);
          }
          break;
        }
        case AdbCommand.wrte: {
          const stream = streams.get(packet.arg1);
          if (stream === undefined) break;
          if (Queue.offerUnsafe(stream.toDevice, packet.data)) {
            yield* send(AdbCommand.okay, packet.arg1, stream.remoteId);
          } else {
            const wasOpen = yield* dropStream(packet.arg1);
            yield* FiberMap.remove(streamFibers, packet.arg1);
            if (wasOpen) yield* send(AdbCommand.clse, packet.arg1, stream.remoteId);
          }
          break;
        }
        case AdbCommand.okay: {
          const stream = streams.get(packet.arg1);
          if (stream === undefined) break;
          if (stream.accepted !== undefined) {
            stream.remoteId = packet.arg0;
            yield* Deferred.succeed(stream.accepted, packet.arg0);
            stream.accepted = undefined;
          } else if (stream.inFlight) {
            stream.inFlight = false;
            yield* Semaphore.release(stream.window, 1);
          }
          break;
        }
        case AdbCommand.clse: {
          if (yield* dropStream(packet.arg1)) yield* FiberMap.remove(streamFibers, packet.arg1);
          break;
        }
        default:
          break;
      }
    }
  }).pipe(Effect.ensuring(teardown));
}, Effect.scoped);
