import {
  FarmBadGateway,
  FarmGatewayTimeout,
  FarmGone,
  FarmPayloadTooLarge,
} from "@onicode/devicefarm-contracts/errors";
import { IOS_DIAG_MAX_BYTES, type IosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import {
  CLOSE_LEASE_ENDED,
  CLOSE_STREAM_OPEN_FAILED,
  encodeLenPrefixed,
  encodeVideoEndFrame,
  LenPrefixDecoder,
  MAX_FRAME_BYTES,
  MJPEG_CONTENT_TYPE,
  mjpegPart,
  sniffImage,
  splitVideoFrame,
  VideoTag,
} from "@onicode/devicefarm-contracts/serveSim";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { LeaseSignals } from "./LeaseSignals.ts";
import type { LeaseRow } from "./model.ts";
import { StreamBroker } from "./StreamBroker.ts";
import type { WsConn } from "./WsConn.ts";

export const MAX_LOGS_BYTES = 1 << 20;
const SCREENSHOT_TIMEOUT = Duration.seconds(45);
const LOGS_TIMEOUT = Duration.seconds(30);
const IOS_DIAG_TIMEOUT = Duration.seconds(120);
const IOS_DIAG_LARGE_TIMEOUT = Duration.seconds(180);
const IOS_DIAG_CLOSE_WAIT = Duration.millis(500);
const VIDEO_QUEUE_CAPACITY = 8;

const decodeIosDiagEof = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ eof: Schema.Literal(true), bytes: Schema.Int })),
);

const iosDiagTimeout = (op: IosDiagOp): Duration.Duration =>
  op.op === "memgraph" || op.op === "container_pull" ? IOS_DIAG_LARGE_TIMEOUT : IOS_DIAG_TIMEOUT;
const MJPEG_QUEUE_CAPACITY = 8;
const MAX_CONTROL_QUEUE_HARD_CAP = 64;

const isControlTag = (tag: number): boolean => tag === VideoTag.avcc || tag === VideoTag.end;
const isSyncTag = (tag: number): boolean => tag === VideoTag.keyframe || tag === VideoTag.seedImage;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

export interface TaggedVideoChunk {
  readonly tag: number;
  readonly wire: Uint8Array;
}

/**
 * Per-viewer bounded queue (capacity 8) for AVCC video frames:
 * - Tag 1 (`avcc`) and Tag 7 (`end`) are never dropped.
 * - Tag 3 (`delta`) frames are dropped when congested until the next Tag 2 (`keyframe`) or Tag 4
 *   (`seedImage`) arrives, avoiding corrupted P-frame decodes on slow viewers.
 */
export class TagAwareVideoQueue {
  readonly #capacity: number;
  readonly #items: Array<TaggedVideoChunk> = [];
  #awaitingSync = false;
  #ended = false;
  #waiter: Deferred.Deferred<void> | undefined = undefined;

  constructor(capacity = VIDEO_QUEUE_CAPACITY) {
    this.#capacity = Math.max(capacity, 2);
  }

  get size(): number {
    return this.#items.length;
  }

  get awaitingSync(): boolean {
    return this.#awaitingSync;
  }

  #notify(): void {
    const waiter = this.#waiter;
    if (waiter !== undefined) {
      this.#waiter = undefined;
      Deferred.doneUnsafe(waiter, Effect.void);
    }
  }

  #evictCoherent(): boolean {
    const idx = this.#items.findIndex((item) => !isControlTag(item.tag));
    if (idx < 0) return false;
    const evicted = this.#items.splice(idx, 1)[0]!;
    if (evicted.tag === VideoTag.delta || isSyncTag(evicted.tag)) {
      let cursor = idx;
      let hasLaterSync = false;
      while (cursor < this.#items.length) {
        const current = this.#items[cursor]!;
        if (isSyncTag(current.tag)) {
          hasLaterSync = true;
          break;
        }
        if (current.tag === VideoTag.delta) {
          this.#items.splice(cursor, 1);
        } else {
          cursor += 1;
        }
      }
      if (!hasLaterSync) {
        this.#awaitingSync = true;
      }
    }
    return true;
  }

  #evictAllDroppables(): boolean {
    const before = this.#items.length;
    let write = 0;
    for (let read = 0; read < this.#items.length; read++) {
      const item = this.#items[read]!;
      if (isControlTag(item.tag)) {
        this.#items[write++] = item;
      }
    }
    this.#items.length = write;
    return this.#items.length < before;
  }

  push(item: TaggedVideoChunk): boolean {
    if (this.#ended) return false;
    const { tag } = item;

    if (isControlTag(tag)) {
      while (this.#items.length >= this.#capacity && this.#evictCoherent()) {
        /* drop oldest non-control GOP to make room for control frames */
      }
      const hardCap = Math.max(this.#capacity, MAX_CONTROL_QUEUE_HARD_CAP);
      if (this.#items.length >= hardCap) {
        const existingAvcc = this.#items.findIndex((entry) => entry.tag === VideoTag.avcc);
        if (existingAvcc >= 0) this.#items.splice(existingAvcc, 1);
      }
      this.#items.push(item);
      this.#notify();
      return true;
    }

    if (tag === VideoTag.delta) {
      if (this.#awaitingSync) return false;
      if (this.#items.length >= this.#capacity) {
        this.#awaitingSync = true;
        return false;
      }
      this.#items.push(item);
      this.#notify();
      return true;
    }

    if (isSyncTag(tag)) {
      if (this.#items.length >= this.#capacity) {
        this.#evictAllDroppables();
      }
      if (this.#items.length >= this.#capacity) {
        this.#awaitingSync = true;
        return false;
      }
      this.#awaitingSync = false;
      this.#items.push(item);
      this.#notify();
      return true;
    }

    if (this.#items.length >= this.#capacity && !this.#evictCoherent()) {
      return false;
    }
    if (this.#items.length >= this.#capacity) {
      return false;
    }
    this.#items.push(item);
    this.#notify();
    return true;
  }

  end(): void {
    this.#ended = true;
    this.#notify();
  }

  take(): Effect.Effect<Option.Option<Uint8Array>> {
    return Effect.suspend(() => {
      const next = this.#items.shift();
      if (next !== undefined) return Effect.succeedSome(next.wire);
      if (this.#ended) return Effect.succeedNone;
      if (this.#waiter === undefined) {
        this.#waiter = Deferred.makeUnsafe<void>();
      }
      return Effect.flatMap(Deferred.await(this.#waiter), () => this.take());
    });
  }
}

export const imageResponse = (bytes: Uint8Array): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.uint8Array(bytes, {
    contentType: sniffImage(bytes),
    headers: { "cache-control": "no-store" },
  });

const concatBytes = (chunks: ReadonlyArray<Uint8Array>, total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * Media stream relays (AVCC video with tag-aware queue and tag-7 end, MJPEG, WS input bridge)
 * plus screenshot and device log capture.
 */
export class StreamRelays extends Context.Service<
  StreamRelays,
  {
    readonly captureDeviceScreenshot: (
      deviceId: string,
    ) => Effect.Effect<Uint8Array, FarmBadGateway | FarmGatewayTimeout>;
    readonly captureLeaseLogs: (
      lease: LeaseRow,
      lines: number,
      filter: string | undefined,
    ) => Effect.Effect<string, FarmBadGateway | FarmGatewayTimeout>;
    readonly runIosDiag: (
      lease: LeaseRow,
      op: IosDiagOp,
    ) => Effect.Effect<
      Uint8Array,
      FarmBadGateway | FarmGatewayTimeout | FarmPayloadTooLarge | FarmGone
    >;
    readonly serveAvccStream: (
      lease: LeaseRow,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, FarmGone | FarmBadGateway>;
    readonly serveMjpegStream: (
      lease: LeaseRow,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, FarmGone | FarmBadGateway>;
    readonly bridgeInputWs: (lease: LeaseRow, clientConn: WsConn) => Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/StreamRelays") {
  static readonly layer = Layer.effect(
    StreamRelays,
    Effect.gen(function* () {
      const broker = yield* StreamBroker;
      const signals = yield* LeaseSignals;

      const captureDeviceScreenshot = Effect.fn("StreamRelays.captureDeviceScreenshot")(function* (
        deviceId: string,
      ): Effect.fn.Return<Uint8Array, FarmBadGateway | FarmGatewayTimeout> {
        const ws = yield* broker
          .openStream(deviceId, { kind: "screenshot" })
          .pipe(
            Effect.mapError(
              (err) => new FarmBadGateway({ error: err.message, code: "AGENT_OFFLINE" }),
            ),
          );

        const chunks: Array<Uint8Array> = [];
        let total = 0;
        const collected = yield* Effect.gen(function* () {
          while (true) {
            const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            if (msg.value._tag === "Binary") {
              chunks.push(msg.value.data);
              total += msg.value.data.byteLength;
            }
          }
        }).pipe(Effect.timeoutOption(SCREENSHOT_TIMEOUT), Effect.ensuring(ws.close(1000, "")));

        if (Option.isNone(collected)) {
          return yield* new FarmGatewayTimeout({
            error: "screenshot timed out",
            code: "SCREENSHOT_TIMEOUT",
          });
        }
        if (total === 0) {
          return yield* new FarmBadGateway({
            error: "empty screenshot",
            code: "EMPTY_SCREENSHOT",
          });
        }
        return concatBytes(chunks, total);
      });

      const captureLeaseLogs = Effect.fn("StreamRelays.captureLeaseLogs")(function* (
        lease: LeaseRow,
        lines: number,
        filter: string | undefined,
      ): Effect.fn.Return<string, FarmBadGateway | FarmGatewayTimeout> {
        const ws = yield* broker
          .openStream(lease.device_id, {
            kind: "logs",
            lease_id: lease.id,
            lines,
            ...(filter !== undefined ? { filter } : {}),
          })
          .pipe(
            Effect.mapError(
              (err) => new FarmBadGateway({ error: err.message, code: "AGENT_OFFLINE" }),
            ),
          );

        const chunks: Array<Uint8Array> = [];
        let total = 0;
        const collected = yield* Effect.gen(function* () {
          while (total < MAX_LOGS_BYTES) {
            const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            const bytes =
              msg.value._tag === "Binary" ? msg.value.data : utf8Encoder.encode(msg.value.text);
            const remaining = MAX_LOGS_BYTES - total;
            if (remaining <= 0) break;
            const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
            chunks.push(slice);
            total += slice.byteLength;
          }
        }).pipe(Effect.timeoutOption(LOGS_TIMEOUT), Effect.ensuring(ws.close(1000, "")));

        if (Option.isNone(collected)) {
          return yield* new FarmGatewayTimeout({
            error: "device log capture timed out",
            code: "LOGS_TIMEOUT",
          });
        }
        if (total === 0) {
          const closed = yield* Deferred.poll(ws.closed);
          if (Option.isSome(closed)) {
            const info = yield* closed.value;
            if (info.code !== 1000 && info.reason !== "") {
              return yield* new FarmBadGateway({ error: info.reason, code: "LOGS_FAILED" });
            }
          }
        }
        return utf8Decoder.decode(concatBytes(chunks, total));
      });

      const runIosDiag = Effect.fn("StreamRelays.runIosDiag")(function* (
        lease: LeaseRow,
        op: IosDiagOp,
      ): Effect.fn.Return<
        Uint8Array,
        FarmBadGateway | FarmGatewayTimeout | FarmPayloadTooLarge | FarmGone
      > {
        if (!(yield* signals.isActive(lease.id))) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        const ws = yield* broker
          .openStream(lease.device_id, {
            kind: "ios_diag",
            lease_id: lease.id,
            op,
          })
          .pipe(
            Effect.mapError((err) =>
              err.reason === "timeout"
                ? new FarmBadGateway({
                    error:
                      "agent did not open ios_diag stream in time (upgrade the farm agent to support iOS diagnostics)",
                    code: "STREAM_UNAVAILABLE",
                  })
                : new FarmBadGateway({ error: err.message, code: "AGENT_OFFLINE" }),
            ),
          );
        if (!(yield* signals.isActive(lease.id))) {
          yield* ws.close(1000, "lease ended");
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }

        const chunks: Array<Uint8Array> = [];
        let total = 0;
        let overflowed = false;
        let expectedBytes: number | undefined;
        const collect = Effect.gen(function* () {
          while (true) {
            const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            if (msg.value._tag === "Text") {
              const trailer = yield* Effect.option(decodeIosDiagEof(msg.value.text));
              if (Option.isSome(trailer)) {
                expectedBytes = trailer.value.bytes;
                continue;
              }
            }
            const bytes =
              msg.value._tag === "Binary" ? msg.value.data : utf8Encoder.encode(msg.value.text);
            if (total + bytes.byteLength > IOS_DIAG_MAX_BYTES) {
              overflowed = true;
              break;
            }
            chunks.push(bytes);
            total += bytes.byteLength;
          }
        });
        const outcome = yield* signals
          .whileActive(lease.id, collect)
          .pipe(Effect.timeoutOption(iosDiagTimeout(op)), Effect.ensuring(ws.close(1000, "")));

        if (Option.isNone(outcome)) {
          return yield* new FarmGatewayTimeout({
            error: `iOS diagnostic '${op.op}' timed out`,
            code: "IOS_DIAG_TIMEOUT",
          });
        }
        if (outcome.value._tag === "Ended") {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        if (overflowed) {
          return yield* new FarmPayloadTooLarge({
            error: `iOS diagnostic '${op.op}' exceeded ${IOS_DIAG_MAX_BYTES} bytes`,
            code: "IOS_DIAG_TOO_LARGE",
          });
        }
        const closeInfo = yield* Deferred.await(ws.closed).pipe(
          Effect.timeoutOption(IOS_DIAG_CLOSE_WAIT),
        );
        if (Option.isSome(closeInfo) && closeInfo.value.code !== 1000) {
          const info = closeInfo.value;
          return yield* new FarmBadGateway({
            error: info.reason !== "" ? info.reason : `iOS diagnostic stream closed (${info.code})`,
            code: "IOS_DIAG_FAILED",
          });
        }
        if (expectedBytes !== undefined && expectedBytes !== total) {
          return yield* new FarmBadGateway({
            error: `iOS diagnostic '${op.op}' truncated (received ${total} of ${expectedBytes} bytes)`,
            code: "IOS_DIAG_FAILED",
          });
        }
        return concatBytes(chunks, total);
      });

      const openLeaseStream = Effect.fn("StreamRelays.openLeaseStream")(function* (
        lease: LeaseRow,
        kind:
          | { readonly kind: "video"; readonly lease_id: string }
          | { readonly kind: "mjpeg"; readonly lease_id: string }
          | { readonly kind: "input"; readonly lease_id: string },
      ): Effect.fn.Return<WsConn, FarmGone | FarmBadGateway> {
        if (!(yield* signals.isActive(lease.id))) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        const ws = yield* broker
          .openStream(lease.device_id, kind)
          .pipe(
            Effect.mapError(
              (err) => new FarmBadGateway({ error: err.message, code: "STREAM_UNAVAILABLE" }),
            ),
          );
        // Re-check after openStream so a lease that ended during the handshake cannot leak a stream.
        if (!(yield* signals.isActive(lease.id))) {
          yield* ws.close(1000, "lease ended");
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        return ws;
      });

      const serveAvccStream = Effect.fn("StreamRelays.serveAvccStream")(function* (
        lease: LeaseRow,
      ): Effect.fn.Return<HttpServerResponse.HttpServerResponse, FarmGone | FarmBadGateway> {
        if (!(yield* signals.isActive(lease.id))) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        const videoQueue = new TagAwareVideoQueue(VIDEO_QUEUE_CAPACITY);

        const bodyStream = Stream.unwrap(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const opened = yield* restore(
                Effect.result(openLeaseStream(lease, { kind: "video", lease_id: lease.id })),
              );
              if (opened._tag === "Failure") {
                return opened.failure._tag === "FarmGone"
                  ? Stream.make(encodeVideoEndFrame("ended"))
                  : Stream.empty;
              }
              const ws = opened.success;
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  videoQueue.end();
                  yield* ws.close(1000, "");
                }),
              );
              yield* Effect.gen(function* () {
                const decoder = new LenPrefixDecoder(MAX_FRAME_BYTES);
                const pump = Effect.gen(function* () {
                  while (true) {
                    const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
                    if (Option.isNone(msg)) break;
                    if (msg.value._tag !== "Binary") continue;
                    const frames = decoder.push(msg.value.data);
                    for (const frame of frames) {
                      const split = splitVideoFrame(frame);
                      if (split === undefined) continue;
                      videoQueue.push({ tag: split.tag, wire: encodeLenPrefixed(frame) });
                    }
                    if (decoder.overflowed) break;
                  }
                });

                const outcome = yield* signals.whileActive(lease.id, pump);
                if (outcome._tag === "Ended") {
                  videoQueue.push({
                    tag: VideoTag.end,
                    wire: encodeVideoEndFrame(outcome.reason),
                  });
                }
              }).pipe(
                Effect.ensuring(
                  Effect.gen(function* () {
                    videoQueue.end();
                    yield* ws.close(1000, "");
                  }),
                ),
                Effect.forkScoped,
              );

              return Stream.unfold(undefined, () =>
                Effect.map(videoQueue.take(), (next) =>
                  Option.isSome(next) ? ([next.value, undefined] as const) : undefined,
                ),
              );
            }),
          ),
        );

        return HttpServerResponse.stream(bodyStream, {
          contentType: "application/octet-stream",
          headers: {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      });

      const serveMjpegStream = Effect.fn("StreamRelays.serveMjpegStream")(function* (
        lease: LeaseRow,
      ): Effect.fn.Return<HttpServerResponse.HttpServerResponse, FarmGone | FarmBadGateway> {
        if (!(yield* signals.isActive(lease.id))) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }

        const bodyStream = Stream.unwrap(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const opened = yield* restore(
                Effect.result(openLeaseStream(lease, { kind: "mjpeg", lease_id: lease.id })),
              );
              if (opened._tag === "Failure") {
                return Stream.empty;
              }
              const ws = opened.success;
              const outQueue = yield* Queue.sliding<Uint8Array, Cause.Done>(MJPEG_QUEUE_CAPACITY);
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  Queue.endUnsafe(outQueue);
                  yield* ws.close(1000, "");
                }),
              );
              yield* Effect.gen(function* () {
                const decoder = new LenPrefixDecoder(MAX_FRAME_BYTES);
                const pump = Effect.gen(function* () {
                  while (true) {
                    const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
                    if (Option.isNone(msg)) break;
                    if (msg.value._tag !== "Binary") continue;
                    const frames = decoder.push(msg.value.data);
                    for (const frame of frames) {
                      Queue.offerUnsafe(outQueue, mjpegPart(frame));
                    }
                    if (decoder.overflowed) break;
                  }
                });
                yield* signals.whileActive(lease.id, pump);
              }).pipe(
                Effect.ensuring(
                  Effect.gen(function* () {
                    Queue.endUnsafe(outQueue);
                    yield* ws.close(1000, "");
                  }),
                ),
                Effect.forkScoped,
              );

              return Stream.fromQueue(outQueue);
            }),
          ),
        );

        return HttpServerResponse.stream(bodyStream, {
          contentType: MJPEG_CONTENT_TYPE,
          headers: { "cache-control": "no-store" },
        });
      });

      const bridgeInputWs = Effect.fn("StreamRelays.bridgeInputWs")(function* (
        lease: LeaseRow,
        clientConn: WsConn,
      ) {
        const opened = yield* Effect.result(
          openLeaseStream(lease, { kind: "input", lease_id: lease.id }),
        );
        if (opened._tag === "Failure") {
          const code =
            opened.failure._tag === "FarmGone" ? CLOSE_LEASE_ENDED : CLOSE_STREAM_OPEN_FAILED;
          yield* clientConn.close(code, opened.failure.error);
          return;
        }
        const agentConn = opened.success;

        const clientToAgent = Effect.gen(function* () {
          while (true) {
            const msg = yield* Queue.take(clientConn.messages).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            const payload =
              msg.value._tag === "Binary" ? msg.value.data : utf8Encoder.encode(msg.value.text);
            const sent = yield* agentConn.send(encodeLenPrefixed(payload)).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
            if (!sent) break;
          }
        });

        const agentToClient = Effect.gen(function* () {
          const decoder = new LenPrefixDecoder(MAX_FRAME_BYTES);
          while (true) {
            const msg = yield* Queue.take(agentConn.messages).pipe(Effect.option);
            if (Option.isNone(msg)) break;
            if (msg.value._tag !== "Binary") continue;
            const frames = decoder.push(msg.value.data);
            for (const frame of frames) {
              const sent = yield* clientConn.send(frame).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
              if (!sent) return;
            }
            if (decoder.overflowed) break;
          }
        });

        const outcome = yield* signals
          .whileActive(lease.id, Effect.raceFirst(clientToAgent, agentToClient))
          .pipe(Effect.ensuring(agentConn.close(1000, "")));

        if (outcome._tag === "Ended") {
          yield* clientConn.close(CLOSE_LEASE_ENDED, outcome.reason);
        } else {
          yield* clientConn.close(1000, "");
        }
      });

      return StreamRelays.of({
        captureDeviceScreenshot,
        captureLeaseLogs,
        runIosDiag,
        serveAvccStream,
        serveMjpegStream,
        bridgeInputWs,
      });
    }),
  );
}
