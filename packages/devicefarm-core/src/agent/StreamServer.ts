import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { RawData, WebSocket } from "ws";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import {
  CLOSE_STREAM_OPEN_FAILED,
  encodeLenPrefixed,
  encodeTaggedJson,
  encodeVideoFrame,
  InputTag,
  LenPrefixDecoder,
  MAX_FRAME_BYTES,
  type Orientation,
  parseInputFrame,
  ServerTag,
  VideoTag,
} from "@onicode/devicefarm-contracts/serveSim";

import * as ByteChannel from "../adb/ByteChannel.ts";
import * as CommandRunner from "./CommandRunner.ts";
import { FrameDeduper, STREAM_KEEPALIVE_INTERVAL_MS } from "./FrameSource.ts";
import {
  dimensionsForOrientation,
  initialOrientationFor,
  isInputUnavailable,
  makeAndroidInputState,
  parseScreenDimensions,
  translateAndroidInput,
} from "./InputTranslate.ts";
import type { DriverError, InputTarget } from "./drivers/Driver.ts";

export const SCREENSHOT_CHUNK_BYTES = 1 << 20;
export const LOGS_CHUNK_BYTES = 64 * 1024;
export const PUMP_CHUNK_BYTES = 64 * 1024;
export const MAX_CLOSE_REASON_BYTES = 120;
const INPUT_QUEUE_CAPACITY = 64;
const WS_INCOMING_CAPACITY = 64;
const WS_OPEN = 1;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export class StreamSendError extends Schema.TaggedError<StreamSendError>()("StreamSendError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to send WebSocket stream frame.";
  }
}

export type StreamMessage =
  | { readonly _tag: "Binary"; readonly data: Uint8Array }
  | { readonly _tag: "Text"; readonly text: string };

export interface StreamSocket {
  readonly incoming: Queue.Dequeue<StreamMessage, Cause.Done>;
  readonly sendBinary: (data: Uint8Array) => Effect.Effect<void, StreamSendError>;
  readonly sendText: (text: string) => Effect.Effect<void, StreamSendError>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
}

/** Truncates `text` to at most `maxBytes` of valid UTF-8 without splitting a code point. */
export const truncateUtf8Bytes = (
  text: string,
  maxBytes: number = MAX_CLOSE_REASON_BYTES,
): string => {
  const bytes = utf8Encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let cut = Math.max(0, maxBytes);
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return utf8Decoder.decode(bytes.subarray(0, cut));
};

const rawDataToBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return ByteChannel.concatBytes(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

/** Wraps an open `ws` WebSocket in `StreamSocket`; tears down the socket when the scope closes. */
export const fromWebSocket = Effect.fn("StreamServer.fromWebSocket")(function* (
  socket: WebSocket,
  options?: { readonly onActivity?: () => void },
) {
  const incoming = yield* Queue.bounded<StreamMessage, Cause.Done>(WS_INCOMING_CAPACITY);
  const wake = yield* Queue.sliding<void, Cause.Done>(1);
  const overflow: Array<StreamMessage> = [];
  let paused = false;
  let closed = false;

  const pauseSocket = () => {
    if (!paused && socket.readyState === WS_OPEN) {
      paused = true;
      socket.pause();
    }
  };
  const resumeSocket = () => {
    if (paused) {
      paused = false;
      if (socket.readyState === WS_OPEN) {
        socket.resume();
      }
    }
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    if (overflow.length === 0) {
      Queue.endUnsafe(incoming);
      Queue.endUnsafe(wake);
    } else {
      Queue.offerUnsafe(wake, undefined);
    }
  };

  const onMessage = (data: RawData, isBinary: boolean) => {
    options?.onActivity?.();
    if (closed) return;
    const bytes = rawDataToBytes(data);
    const msg: StreamMessage = isBinary
      ? { _tag: "Binary", data: bytes }
      : { _tag: "Text", text: utf8Decoder.decode(bytes) };
    if (overflow.length === 0 && Queue.offerUnsafe(incoming, msg)) {
      return;
    }
    overflow.push(msg);
    pauseSocket();
    Queue.offerUnsafe(wake, undefined);
  };
  const onPingPong = () => options?.onActivity?.();
  const onClose = () => finish();
  const onError = () => {
    if (socket.readyState !== WS_OPEN) finish();
  };

  socket.on("message", onMessage);
  socket.on("ping", onPingPong);
  socket.on("pong", onPingPong);
  socket.on("close", onClose);
  socket.on("error", onError);
  if (socket.readyState > WS_OPEN) finish();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      socket.off("message", onMessage);
      socket.off("ping", onPingPong);
      socket.off("pong", onPingPong);
      socket.off("close", onClose);
      socket.off("error", onError);
      closed = true;
      overflow.length = 0;
      Queue.endUnsafe(incoming);
      Queue.endUnsafe(wake);
      if (socket.readyState === 0 || socket.readyState === WS_OPEN) {
        socket.terminate();
      }
    }),
  );

  // Drain staged frames into the bounded queue and resume the socket once backpressure clears.
  yield* Effect.gen(function* () {
    for (;;) {
      const signaled = yield* Queue.take(wake).pipe(
        Effect.as(true),
        Effect.catchIf(Cause.isDone, () => Effect.succeed(false)),
      );
      if (!signaled) return;
      while (overflow.length > 0) {
        const next = overflow[0]!;
        const accepted = yield* Queue.offer(incoming, next);
        overflow.shift();
        if (!accepted) return;
      }
      if (closed) {
        Queue.endUnsafe(incoming);
        Queue.endUnsafe(wake);
        return;
      }
      resumeSocket();
    }
  }).pipe(Effect.forkScoped);

  const send = (data: Uint8Array | string, binary: boolean) =>
    Effect.callback<void, StreamSendError>((resume) => {
      if (socket.readyState !== WS_OPEN) {
        resume(Effect.fail(new StreamSendError({ cause: "socket closed" })));
        return;
      }
      socket.send(data, { binary }, (error) =>
        resume(error ? Effect.fail(new StreamSendError({ cause: error })) : Effect.void),
      );
    });

  const close = (code?: number, reason?: string) =>
    Effect.sync(() => {
      if (socket.readyState === 0 || socket.readyState === WS_OPEN) {
        if (code === undefined) {
          socket.close();
        } else {
          socket.close(code, reason === undefined ? "" : truncateUtf8Bytes(reason));
        }
      }
    });

  return {
    incoming,
    sendBinary: (data: Uint8Array) => send(data, true),
    sendText: (text: string) => send(text, false),
    close,
  } satisfies StreamSocket;
});

export interface MemorySocketClose {
  readonly code: number | undefined;
  readonly reason: string | undefined;
}

export interface MemorySocketEndpoint extends StreamSocket {
  readonly closeInfo: () => MemorySocketClose | undefined;
}

/** Connected in-memory pair of `StreamSocket`s for deterministic stream tests. */
export const makeMemorySocketPair = Effect.fn("StreamServer.makeMemorySocketPair")(function* () {
  const aToB = yield* Queue.unbounded<StreamMessage, Cause.Done>();
  const bToA = yield* Queue.unbounded<StreamMessage, Cause.Done>();
  let closedFromA: MemorySocketClose | undefined;
  let closedFromB: MemorySocketClose | undefined;

  const makeEnd = (
    inbound: Queue.Queue<StreamMessage, Cause.Done>,
    outbound: Queue.Queue<StreamMessage, Cause.Done>,
    getPeerClose: () => MemorySocketClose | undefined,
    setSelfClose: (info: MemorySocketClose) => void,
    isSelfClosed: () => boolean,
  ): MemorySocketEndpoint => ({
    incoming: inbound,
    sendBinary: Effect.fn("StreamServer.sendBinary")(function* (data: Uint8Array) {
      if (isSelfClosed() || getPeerClose() !== undefined) {
        return yield* new StreamSendError({ cause: "socket closed" });
      }
      const accepted = yield* Queue.offer(outbound, { _tag: "Binary", data: data.slice() });
      if (!accepted) return yield* new StreamSendError({ cause: "socket closed" });
    }),
    sendText: Effect.fn("StreamServer.sendText")(function* (text: string) {
      if (isSelfClosed() || getPeerClose() !== undefined) {
        return yield* new StreamSendError({ cause: "socket closed" });
      }
      const accepted = yield* Queue.offer(outbound, { _tag: "Text", text });
      if (!accepted) return yield* new StreamSendError({ cause: "socket closed" });
    }),
    close: (code, reason) =>
      Effect.sync(() => {
        if (!isSelfClosed()) {
          setSelfClose({ code, reason });
          Queue.endUnsafe(outbound);
        }
      }),
    closeInfo: getPeerClose,
  });

  const server = makeEnd(
    bToA,
    aToB,
    () => closedFromB,
    (info) => {
      closedFromA = info;
    },
    () => closedFromA !== undefined,
  );
  const client = makeEnd(
    aToB,
    bToA,
    () => closedFromA,
    (info) => {
      closedFromB = info;
    },
    () => closedFromB !== undefined,
  );
  return [server, client] as const;
});

/** Adapts a binary WebSocket stream directly into a `ByteChannel` (e.g. for `AdbBridge.serve`). */
export const socketToByteChannel = (socket: StreamSocket): ByteChannel.ByteChannel => {
  const pull: Effect.Effect<Uint8Array | undefined, ByteChannel.ByteChannelError> = Effect.gen(
    function* () {
      for (;;) {
        const msg = yield* Queue.take(socket.incoming).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
        );
        if (msg === undefined) return undefined;
        if (msg._tag === "Binary") return msg.data;
      }
    },
  );
  const write = (bytes: Uint8Array) =>
    socket
      .sendBinary(bytes)
      .pipe(
        Effect.mapError((cause) => new ByteChannel.ByteChannelError({ operation: "write", cause })),
      );
  return ByteChannel.make({ pull, write, end: socket.close() });
};

/** Pumps binary WebSocket frames bidirectionally with a `ByteChannel` (e.g. `agent-device` proxy TCP). */
export const pumpSocketAndChannel = Effect.fn("StreamServer.pumpSocketAndChannel")(function* (
  socket: StreamSocket,
  channel: ByteChannel.ByteChannel,
  options?: { readonly idleTimeout?: Duration.Input | undefined },
) {
  let lastActivityMs = yield* Clock.currentTimeMillis;

  const up = Effect.gen(function* () {
    for (;;) {
      const chunk = yield* channel
        .readSome(PUMP_CHUNK_BYTES)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (chunk === undefined) return;
      lastActivityMs = yield* Clock.currentTimeMillis;
      const sent = yield* Effect.option(socket.sendBinary(chunk));
      if (sent._tag === "None") return;
    }
  }).pipe(Effect.ensuring(socket.close()));

  const down = Effect.gen(function* () {
    for (;;) {
      const msg = yield* Queue.take(socket.incoming).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
      );
      if (msg === undefined) return;
      lastActivityMs = yield* Clock.currentTimeMillis;
      if (msg._tag === "Binary") {
        const wrote = yield* Effect.option(channel.write(msg.data));
        if (wrote._tag === "None") return;
      }
    }
  }).pipe(Effect.ensuring(channel.end));

  const pump = Effect.raceFirst(up, down);
  if (options?.idleTimeout === undefined) {
    yield* pump;
    return;
  }

  const idleTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout));
  const idleWatch = Effect.gen(function* () {
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      const remaining = lastActivityMs + idleTimeoutMs - now;
      if (remaining <= 0) {
        yield* socket.close(1000, "idle timeout");
        yield* channel.end;
        return;
      }
      yield* Effect.sleep(Duration.millis(remaining));
    }
  });

  yield* Effect.raceFirst(pump, idleWatch);
});

const waitForSocketClose = Effect.fn("StreamServer.waitForSocketClose")(function* (
  socket: StreamSocket,
) {
  for (;;) {
    const msg = yield* Queue.take(socket.incoming).pipe(
      Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
    );
    if (msg === undefined) return;
  }
});

const serveFrameStream = Effect.fn("StreamServer.serveFrameStream")(function* (
  socket: StreamSocket,
  subscription: PubSub.Subscription<Uint8Array>,
  encode: (frame: Uint8Array) => Uint8Array,
  keepaliveMs: number = STREAM_KEEPALIVE_INTERVAL_MS,
) {
  const deduper = new FrameDeduper(keepaliveMs);
  const pump = Effect.gen(function* () {
    for (;;) {
      const frame = yield* PubSub.take(subscription);
      if (frame.length === 0) continue;
      const now = yield* Clock.currentTimeMillis;
      if (!deduper.shouldSend(frame, now)) continue;
      const sent = yield* Effect.option(socket.sendBinary(encode(frame)));
      if (sent._tag === "None") return;
    }
  });
  yield* Effect.raceFirst(pump, waitForSocketClose(socket)).pipe(Effect.ensuring(socket.close()));
});

/** Streams `serve-sim` AVCC tag-4 seed frames (`[u32 BE (1 + len)][4][img]`) with 5s keepalive dedup. */
export const serveVideo = (
  socket: StreamSocket,
  subscription: PubSub.Subscription<Uint8Array>,
  keepaliveMs: number = STREAM_KEEPALIVE_INTERVAL_MS,
): Effect.Effect<void> =>
  serveFrameStream(
    socket,
    subscription,
    (frame) => encodeVideoFrame(VideoTag.seedImage, frame),
    keepaliveMs,
  );

/** Streams length-prefixed MJPEG image frames (`[u32 BE len][img]`) with 5s keepalive dedup. */
export const serveMjpeg = (
  socket: StreamSocket,
  subscription: PubSub.Subscription<Uint8Array>,
  keepaliveMs: number = STREAM_KEEPALIVE_INTERVAL_MS,
): Effect.Effect<void> => serveFrameStream(socket, subscription, encodeLenPrefixed, keepaliveMs);

/** Sends a PNG screenshot in 1 MiB binary chunks and closes the stream. */
export const serveScreenshot = Effect.fn("StreamServer.serveScreenshot")(function* (
  socket: StreamSocket,
  bytes: Uint8Array,
) {
  for (let offset = 0; offset < bytes.length; offset += SCREENSHOT_CHUNK_BYTES) {
    yield* socket.sendBinary(bytes.subarray(offset, offset + SCREENSHOT_CHUNK_BYTES));
  }
  yield* socket.close();
});

/** Sends filtered logs in 64 KiB binary chunks; on error closes with 1011 and <=120 UTF-8 byte reason. */
export const serveLogs = Effect.fn("StreamServer.serveLogs")(function* (
  socket: StreamSocket,
  captureLogs: Effect.Effect<string, DriverError>,
) {
  const outcome = yield* Effect.result(captureLogs);
  if (outcome._tag === "Failure") {
    yield* socket.close(CLOSE_STREAM_OPEN_FAILED, truncateUtf8Bytes(outcome.failure.message));
    return yield* outcome.failure;
  }
  const bytes = utf8Encoder.encode(outcome.success);
  for (let offset = 0; offset < bytes.length; offset += LOGS_CHUNK_BYTES) {
    yield* socket.sendBinary(bytes.subarray(offset, offset + LOGS_CHUNK_BYTES));
  }
  yield* socket.close();
});

/**
 * Sends iOS diagnostic output in 64 KiB binary chunks followed by an EOF JSON trailer and clean
 * 1000 close; races against peer close so client/hub aborts cancel in-flight diagnostics.
 */
export const serveIosDiag = Effect.fn("StreamServer.serveIosDiag")(function* (
  socket: StreamSocket,
  runDiag: Effect.Effect<Uint8Array, DriverError>,
) {
  const outcome = yield* Effect.raceFirst(
    Effect.result(runDiag).pipe(Effect.map((result) => ({ _tag: "Result" as const, result }))),
    waitForSocketClose(socket).pipe(Effect.as({ _tag: "PeerClosed" as const })),
  );
  if (outcome._tag === "PeerClosed") {
    yield* socket.close(1000, "");
    return;
  }
  if (outcome.result._tag === "Failure") {
    yield* socket.close(
      CLOSE_STREAM_OPEN_FAILED,
      truncateUtf8Bytes(outcome.result.failure.message),
    );
    return yield* outcome.result.failure;
  }
  const bytes = outcome.result.success;
  for (let offset = 0; offset < bytes.length; offset += LOGS_CHUNK_BYTES) {
    yield* socket.sendBinary(bytes.subarray(offset, offset + LOGS_CHUNK_BYTES));
  }
  yield* socket.sendText(`{"eof":true,"bytes":${bytes.byteLength}}`);
  yield* socket.close(1000, "");
});

const encodeScreenConfig = (config: {
  readonly width: number;
  readonly height: number;
  readonly orientation: Orientation;
  readonly inputUnavailable?: true;
}): Uint8Array =>
  encodeLenPrefixed(
    encodeTaggedJson(ServerTag.screenConfig, {
      height: config.height,
      ...(config.inputUnavailable === true ? { inputUnavailable: true } : {}),
      orientation: config.orientation,
      width: config.width,
    }),
  );

interface QueuedInputOp {
  readonly shellCmd: string | undefined;
  readonly updatedScreenConfig: Uint8Array | undefined;
}

/**
 * Serves interactive `serve-sim` input frames (`0x83` admitted + `0x82` screen config).
 * iOS advertises `inputUnavailable: true` and drops all incoming frames; Android translates
 * input into a bounded sequential queue of 5s `adb [-P port] -s serial shell` commands.
 */
export const serveInput = Effect.fn("StreamServer.serveInput")(function* (
  socket: StreamSocket,
  device: DeviceInfo,
  target: InputTarget | undefined,
  runner: CommandRunner.CommandRunner["Service"],
) {
  const [baseWidth, baseHeight] = parseScreenDimensions(device);
  const unavailable = isInputUnavailable(device);
  const initialOrientation = initialOrientationFor(baseWidth, baseHeight);

  yield* socket.sendBinary(encodeLenPrefixed(encodeTaggedJson(ServerTag.admitted, {})));
  yield* socket.sendBinary(
    encodeScreenConfig({
      width: baseWidth,
      height: baseHeight,
      orientation: initialOrientation,
      ...(unavailable ? { inputUnavailable: true } : {}),
    }),
  );

  const ops = yield* Queue.bounded<QueuedInputOp, Cause.Done>(INPUT_QUEUE_CAPACITY);
  const worker = yield* Effect.gen(function* () {
    for (;;) {
      const op = yield* Queue.take(ops).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
      );
      if (op === undefined) return;
      if (op.shellCmd !== undefined && target !== undefined) {
        const args =
          target.adbServerPort !== undefined
            ? ["-P", String(target.adbServerPort), "-s", target.serial, "shell", op.shellCmd]
            : ["-s", target.serial, "shell", op.shellCmd];
        yield* Effect.ignore(
          runner.run({
            program: target.adbBin,
            args,
            ...(target.adbServerPort !== undefined
              ? { env: { ANDROID_ADB_SERVER_PORT: String(target.adbServerPort) } }
              : {}),
            timeout: Duration.seconds(5),
          }),
        );
      }
      if (op.updatedScreenConfig !== undefined) {
        const sent = yield* Effect.option(socket.sendBinary(op.updatedScreenConfig));
        if (sent._tag === "None") return;
      }
    }
  }).pipe(Effect.forkChild);

  const decoder = new LenPrefixDecoder(MAX_FRAME_BYTES);
  const state = makeAndroidInputState();
  let width = baseWidth;
  let height = baseHeight;

  yield* Effect.gen(function* () {
    for (;;) {
      const msg = yield* Queue.take(socket.incoming).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
      );
      if (msg === undefined) break;
      if (msg._tag !== "Binary") continue;
      for (const rawFrame of decoder.push(msg.data)) {
        if (unavailable) continue;
        const event = parseInputFrame(rawFrame);
        if (event === undefined || device.platform !== "android") continue;
        const shellCmd = translateAndroidInput(event, width, height, state);
        if (event.tag === InputTag.orientation) {
          [width, height] = dimensionsForOrientation(baseWidth, baseHeight, event.body.orientation);
          const updatedScreenConfig = encodeScreenConfig({
            width,
            height,
            orientation: event.body.orientation,
          });
          yield* Queue.offer(ops, { shellCmd, updatedScreenConfig });
        } else if (shellCmd !== undefined) {
          yield* Queue.offer(ops, { shellCmd, updatedScreenConfig: undefined });
        }
      }
      if (decoder.overflowed) break;
    }
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* Queue.end(ops);
        yield* Fiber.join(worker).pipe(Effect.ignore);
        yield* socket.close();
      }),
    ),
  );
});
