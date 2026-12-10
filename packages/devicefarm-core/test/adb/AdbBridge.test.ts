import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";

import * as AdbBridge from "../../src/adb/AdbBridge.ts";
import * as AdbHostClient from "../../src/adb/AdbHostClient.ts";
import {
  ADB_HEADER_BYTES,
  ADB_VERSION,
  AdbCommand,
  encodePacket,
  encodeService,
  MAX_PAYLOAD,
  parseHeader,
} from "../../src/adb/AdbPacket.ts";
import * as ByteChannel from "../../src/adb/ByteChannel.ts";

const utf8 = new TextEncoder();
const text = new TextDecoder();

const readHexReq = (channel: ByteChannel.ByteChannel) =>
  Effect.gen(function* () {
    const rawLen = yield* channel.readExact(4).pipe(Effect.option);
    if (rawLen._tag === "None") return undefined;
    const len = Number.parseInt(text.decode(rawLen.value), 16);
    if (!Number.isFinite(len) || len < 0) return undefined;
    const body = yield* channel.readExact(len).pipe(Effect.option);
    if (body._tag === "None") return undefined;
    return text.decode(body.value);
  });

const writeHexReply = (channel: ByteChannel.ByteChannel, body: string) =>
  channel.write(utf8.encode(`OKAY${body.length.toString(16).padStart(4, "0")}${body}`));

const readAdbPacket = (channel: ByteChannel.ByteChannel) =>
  Effect.gen(function* () {
    const headerBytes = yield* channel.readExact(ADB_HEADER_BYTES);
    const parsed = parseHeader(headerBytes, MAX_PAYLOAD);
    if (Result.isFailure(parsed)) return yield* parsed.failure;
    const { command, arg0, arg1, length } = parsed.success;
    const data = length === 0 ? new Uint8Array(0) : yield* channel.readExact(length);
    return { command, arg0, arg1, data };
  });

const makeMemoryChannelPair = () =>
  Effect.gen(function* () {
    const aToB = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const bToA = yield* Queue.unbounded<Uint8Array, Cause.Done>();

    const makeChannel = (
      inbound: Queue.Queue<Uint8Array, Cause.Done>,
      outbound: Queue.Queue<Uint8Array, Cause.Done>,
    ) =>
      ByteChannel.make({
        pull: Queue.take(inbound).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
        ),
        write: (bytes) =>
          Effect.gen(function* () {
            const accepted = yield* Queue.offer(outbound, bytes.slice());
            if (!accepted) {
              return yield* new ByteChannel.ByteChannelError({
                operation: "write",
                cause: "channel closed",
              });
            }
          }),
        end: Effect.asVoid(Queue.end(outbound)),
      });

    return [makeChannel(bToA, aToB), makeChannel(aToB, bToA)] as const;
  });

describe("AdbBridge", () => {
  it.live("handles CNXN handshake, shell stream, adb reverse, and killforward cleanup", () =>
    Effect.gen(function* () {
      const reversePort = yield* Deferred.make<number>();
      const killedRule = yield* Deferred.make<string>();
      const connections = yield* Queue.unbounded<NodeNet.Socket>();

      const tcpServer = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const candidate = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
            Queue.offerUnsafe(connections, socket);
          });
          candidate.listen(0, "127.0.0.1", () => resume(Effect.succeed(candidate)));
        }),
        (server) =>
          Effect.sync(() => {
            server.close();
            Queue.shutdownUnsafe(connections);
          }),
      );
      const bound = tcpServer.address();
      const adbPort = typeof bound === "object" && bound !== null ? bound.port : 0;
      const serverAddr: AdbHostClient.AdbServerAddress = { host: "127.0.0.1", port: adbPort };

      const handleConn = (socket: NodeNet.Socket) =>
        Effect.gen(function* () {
          const ch = yield* ByteChannel.fromDuplex(socket);
          const req = yield* readHexReq(ch);
          if (req === undefined) return;
          if (req === "host-serial:TESTANDROID01:features") {
            yield* writeHexReply(ch, "shell_v2,cmd,delayed_ack,stat_v2");
            return;
          }
          if (req === "host:transport:TESTANDROID01") {
            yield* ch.write(utf8.encode("OKAY"));
            const svc = yield* readHexReq(ch);
            if (svc === undefined) return;
            if (svc.startsWith("exec:getprop")) {
              yield* ch.write(utf8.encode("OKAYpixel9\nPixel 9\npanther\n"));
              yield* ch.end;
            } else if (svc === "shell:echo hello-farm") {
              yield* ch.write(utf8.encode("OKAYhello-farm\n"));
              yield* ch.end;
            } else if (svc.startsWith("reverse:forward:")) {
              const rest = svc.slice("reverse:forward:".length);
              const tcpAt = rest.indexOf(";tcp:");
              if (tcpAt >= 0) {
                const port = Number.parseInt(rest.slice(tcpAt + ";tcp:".length), 10);
                if (Number.isInteger(port)) yield* Deferred.succeed(reversePort, port);
              }
              yield* ch.write(utf8.encode("OKAYOKAY"));
              yield* ch.end;
            } else if (svc.startsWith("reverse:killforward:")) {
              yield* ch.write(utf8.encode("OKAY"));
              yield* Deferred.succeed(killedRule, svc.slice("reverse:killforward:".length));
              yield* ch.end;
            } else {
              yield* ch.write(utf8.encode("FAIL0007unknown"));
              yield* ch.end;
            }
          }
        }).pipe(Effect.scoped, Effect.ignore);

      yield* Effect.forever(
        Effect.flatMap(Queue.take(connections), (sock) => Effect.forkScoped(handleConn(sock))),
      ).pipe(Effect.ignore, Effect.forkScoped);

      const [bridgeSide, client] = yield* makeMemoryChannelPair();
      const bridgeFiber = yield* AdbBridge.serve({
        client: bridgeSide,
        server: serverAddr,
        serial: "TESTANDROID01",
      }).pipe(Effect.forkScoped);

      // 1. CNXN handshake strips delayed_ack.
      yield* client.write(
        encodePacket(
          AdbCommand.cnxn,
          ADB_VERSION,
          MAX_PAYLOAD,
          utf8.encode("host::features=shell_v2"),
        ),
      );
      const cnxn = yield* readAdbPacket(client);
      expect(cnxn.command).toBe(AdbCommand.cnxn);
      const banner = text.decode(cnxn.data);
      expect(banner).toContain("ro.product.model=Pixel 9");
      expect(banner).not.toContain("delayed_ack");

      // 2. Shell OPEN -> OKAY -> WRTE -> OKAY -> CLSE.
      yield* client.write(
        encodePacket(AdbCommand.open, 7, 0, encodeService("shell:echo hello-farm")),
      );
      const shellOkay = yield* readAdbPacket(client);
      expect(shellOkay.command).toBe(AdbCommand.okay);
      expect(shellOkay.arg1).toBe(7);
      const shellWrte = yield* readAdbPacket(client);
      expect(shellWrte.command).toBe(AdbCommand.wrte);
      expect(text.decode(shellWrte.data)).toBe("hello-farm\n");
      yield* client.write(encodePacket(AdbCommand.okay, 7, shellOkay.arg0));
      const shellClse = yield* readAdbPacket(client);
      expect(shellClse.command).toBe(AdbCommand.clse);

      // 3. adb reverse registers loopback forwarder and opens reverse stream on client.
      yield* client.write(
        encodePacket(AdbCommand.open, 8, 0, encodeService("reverse:forward:tcp:8081;tcp:9091")),
      );
      const revRuleOkay = yield* readAdbPacket(client);
      expect(revRuleOkay.command).toBe(AdbCommand.okay);
      expect(revRuleOkay.arg1).toBe(8);
      const revRuleWrte = yield* readAdbPacket(client);
      expect(revRuleWrte.command).toBe(AdbCommand.wrte);
      yield* client.write(encodePacket(AdbCommand.okay, 8, revRuleOkay.arg0));
      const revRuleClse = yield* readAdbPacket(client);
      expect(revRuleClse.command).toBe(AdbCommand.clse);

      const boundReversePort = yield* Deferred.await(reversePort);
      const devConn = yield* AdbHostClient.connect({ host: "127.0.0.1", port: boundReversePort });
      yield* devConn.write(utf8.encode("ping"));

      const revOpen = yield* readAdbPacket(client);
      expect(revOpen.command).toBe(AdbCommand.open);
      expect(text.decode(revOpen.data)).toBe("tcp:9091\0");
      yield* client.write(encodePacket(AdbCommand.okay, 99, revOpen.arg0));

      const revWrte = yield* readAdbPacket(client);
      expect(revWrte.command).toBe(AdbCommand.wrte);
      expect(text.decode(revWrte.data)).toBe("ping");

      // 4. Closing client disconnects bridge and triggers reverse:killforward:tcp:8081.
      yield* devConn.end;
      yield* client.end;
      const bridgeExit = yield* Fiber.await(bridgeFiber).pipe(Effect.timeout(Duration.seconds(5)));
      expect(Exit.isSuccess(bridgeExit)).toBe(true);
      expect(yield* Deferred.await(killedRule)).toBe("tcp:8081");
    }),
  );

  it.effect("rejects a client whose first packet is not CNXN", () =>
    Effect.gen(function* () {
      const [bridgeSide, client] = yield* makeMemoryChannelPair();
      yield* client.write(encodePacket(AdbCommand.open, 1, 0, encodeService("shell:id")));
      const result = yield* Effect.result(
        AdbBridge.serve({
          client: bridgeSide,
          server: AdbHostClient.DEFAULT_ADB_SERVER,
          serial: "SER1",
        }),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("AdbBridgeHandshakeError");
      }
    }),
  );
});
