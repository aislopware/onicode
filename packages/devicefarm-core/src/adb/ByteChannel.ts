// oxlint-disable-next-line effecttsgo/node-builtin-import -- wraps Node Duplex sockets and WebSocket streams
import type * as NodeStream from "node:stream";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

export class ByteChannelError extends Schema.TaggedError<ByteChannelError>()("ByteChannelError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Byte channel ${this.operation} failed.`;
  }
}

export class ByteChannelEof extends Schema.TaggedError<ByteChannelEof>()("ByteChannelEof", {
  expected: Schema.Number,
  received: Schema.Number,
}) {
  override get message(): string {
    return `Stream ended after ${this.received} of ${this.expected} bytes.`;
  }
}

/** A byte stream with exact-length reads, used for adb sockets and hub stream tunnels. */
export interface ByteChannel {
  /** Up to `max` buffered bytes, waiting for at least one; `undefined` at end of stream. */
  readonly readSome: (max: number) => Effect.Effect<Uint8Array | undefined, ByteChannelError>;
  readonly readExact: (
    length: number,
  ) => Effect.Effect<Uint8Array, ByteChannelError | ByteChannelEof>;
  readonly readToEnd: Effect.Effect<Uint8Array, ByteChannelError>;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, ByteChannelError>;
  /** Half-closes the write side. */
  readonly end: Effect.Effect<void>;
}

export const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (parts.length === 1 && parts[0] !== undefined) return parts[0];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/** Builds a channel from a chunk source: `pull` yields `undefined` once the source ends. */
export const make = (options: {
  readonly pull: Effect.Effect<Uint8Array | undefined, ByteChannelError>;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, ByteChannelError>;
  readonly end: Effect.Effect<void>;
}): ByteChannel => {
  let pending: Array<Uint8Array> = [];
  let pendingBytes = 0;
  let ended = false;

  const fill: Effect.Effect<boolean, ByteChannelError> = Effect.suspend(() =>
    ended
      ? Effect.succeed(false)
      : Effect.map(options.pull, (chunk) => {
          if (chunk === undefined) {
            ended = true;
            return false;
          }
          if (chunk.length > 0) {
            pending.push(chunk);
            pendingBytes += chunk.length;
          }
          return true;
        }),
  );

  const take = (length: number): Uint8Array => {
    const parts: Array<Uint8Array> = [];
    let remaining = length;
    while (remaining > 0) {
      const head = pending[0];
      if (head === undefined) break;
      if (head.length <= remaining) {
        parts.push(head);
        pending.shift();
        remaining -= head.length;
      } else {
        parts.push(head.subarray(0, remaining));
        pending[0] = head.subarray(remaining);
        remaining = 0;
      }
    }
    pendingBytes -= length - remaining;
    return concatBytes(parts);
  };

  const readSome = Effect.fnUntraced(function* (
    max: number,
  ): Effect.fn.Return<Uint8Array | undefined, ByteChannelError> {
    for (;;) {
      if (pendingBytes > 0) return take(Math.min(max, pendingBytes));
      if (!(yield* fill)) return undefined;
    }
  });

  const readExact = (
    length: number,
  ): Effect.Effect<Uint8Array, ByteChannelError | ByteChannelEof> =>
    Effect.suspend(() => {
      if (pendingBytes >= length) return Effect.succeed(take(length));
      return Effect.flatMap(fill, (more) =>
        more
          ? readExact(length)
          : Effect.fail(new ByteChannelEof({ expected: length, received: pendingBytes })),
      );
    });

  const readToEnd: Effect.Effect<Uint8Array, ByteChannelError> = Effect.suspend(() =>
    Effect.flatMap(fill, (more) => {
      if (more) return readToEnd;
      const all = concatBytes(pending);
      pending = [];
      pendingBytes = 0;
      return Effect.succeed(all);
    }),
  );

  return { readSome, readExact, readToEnd, write: options.write, end: options.end };
};

const HIGH_WATER_CHUNKS = 16;

/** Wraps a Node duplex (socket, WebSocket stream); the duplex is destroyed when the scope closes. */
export const fromDuplex = Effect.fn("ByteChannel.fromDuplex")(function* (
  duplex: NodeStream.Duplex,
) {
  const chunks = yield* Queue.unbounded<Uint8Array, ByteChannelError | Cause.Done>();
  const onData = (chunk: Buffer | string) => {
    Queue.offerUnsafe(chunks, typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    if (Queue.sizeUnsafe(chunks) >= HIGH_WATER_CHUNKS) duplex.pause();
  };
  const onEnd = () => Queue.endUnsafe(chunks);
  const onError = (cause: unknown) =>
    Queue.failCauseUnsafe(chunks, Cause.fail(new ByteChannelError({ operation: "read", cause })));
  duplex.on("data", onData);
  duplex.on("end", onEnd);
  duplex.on("close", onEnd);
  duplex.on("error", onError);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      duplex.off("data", onData);
      duplex.off("end", onEnd);
      duplex.off("close", onEnd);
      duplex.destroy();
    }),
  );

  const pull: Effect.Effect<Uint8Array | undefined, ByteChannelError> = Queue.take(chunks).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        if (duplex.isPaused() && Queue.sizeUnsafe(chunks) < HIGH_WATER_CHUNKS / 2) duplex.resume();
      }),
    ),
    Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
  );

  const write = (bytes: Uint8Array): Effect.Effect<void, ByteChannelError> =>
    Effect.callback<void, ByteChannelError>((resume) => {
      if (duplex.destroyed || duplex.writableEnded) {
        resume(Effect.fail(new ByteChannelError({ operation: "write", cause: "stream closed" })));
        return;
      }
      duplex.write(bytes, (cause) =>
        resume(
          cause === null || cause === undefined
            ? Effect.void
            : Effect.fail(new ByteChannelError({ operation: "write", cause })),
        ),
      );
    });

  const end = Effect.sync(() => {
    if (!duplex.destroyed && !duplex.writableEnded) duplex.end();
  });

  return make({ pull, write, end });
});
