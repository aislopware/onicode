// oxlint-disable effecttsgo/node-builtin-import -- Raw WebSocket upgrades need node:http/node:stream sockets directly so ws Ping/Pong frames stay accessible.
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import { FarmBadRequest } from "@onicode/devicefarm-contracts/errors";
import { CLOSE_MESSAGE_TOO_BIG } from "@onicode/devicefarm-contracts/serveSim";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { RawData, WebSocket, WebSocketServer } from "ws";

export class WsClosed extends Schema.TaggedError<WsClosed>()("WsClosed", {
  code: Schema.Number,
  reason: Schema.String,
}) {}

export type WsMessage =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Binary"; readonly data: Uint8Array };

export interface WsCloseInfo {
  readonly code: number;
  readonly reason: string;
}

/** An Effect view of a raw `ws` socket: inbound messages, heartbeat ticks, sends, and close. */
export interface WsConn {
  readonly socket: WebSocket;
  readonly messages: Queue.Dequeue<WsMessage, Cause.Done>;
  readonly heartbeats: Queue.Dequeue<void, Cause.Done>;
  readonly closed: Deferred.Deferred<WsCloseInfo>;
  /** Milliseconds since the epoch of the last frame (data, ping or pong) from the peer. */
  readonly lastActivity: () => number;
  readonly send: (data: string | Uint8Array) => Effect.Effect<void, WsClosed>;
  readonly ping: Effect.Effect<void>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
}

const OPEN = 1;
const WS_RECV_QUEUE_CAPACITY = 64;
const WS_RECV_HIGH_WATER = 32;
const WS_RECV_LOW_WATER = 8;

const toBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
};

/** Caps a close reason at the 123 bytes a close frame can carry. */
export const closeReason = (reason: string): string => {
  const bytes = new TextEncoder().encode(reason);
  if (bytes.length <= 123) return reason;
  let cut = 123;
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return new TextDecoder().decode(bytes.subarray(0, cut));
};

/**
 * Wraps `socket`. A message over `maxMessageBytes` closes it with 1009, which is how per-route
 * limits work under one global `maxPayload`.
 */
export const make = Effect.fn("WsConn.make")(function* (
  socket: WebSocket,
  options: { readonly maxMessageBytes: number },
) {
  const clock = yield* Clock.Clock;
  const messages = yield* Queue.bounded<WsMessage, Cause.Done>(WS_RECV_QUEUE_CAPACITY);
  const heartbeats = yield* Queue.sliding<void, Cause.Done>(1);
  const closed = yield* Deferred.make<WsCloseInfo>();
  const pending: Array<WsMessage> = [];
  let paused = false;
  let closedFlag = false;
  let pendingWaiter: Deferred.Deferred<void> | undefined = undefined;
  let lastActivity = clock.currentTimeMillisUnsafe();

  const wakePump = () => {
    const waiter = pendingWaiter;
    if (waiter !== undefined) {
      pendingWaiter = undefined;
      Deferred.doneUnsafe(waiter, Effect.void);
    }
  };

  yield* Effect.gen(function* () {
    while (true) {
      if (pending.length === 0) {
        if (closedFlag) break;
        if (pendingWaiter === undefined) {
          pendingWaiter = Deferred.makeUnsafe<void>();
        }
        yield* Deferred.await(pendingWaiter);
        continue;
      }
      const next = pending.shift()!;
      const offered = yield* Queue.offer(messages, next);
      if (!offered) break;
      if (
        paused &&
        !closedFlag &&
        pending.length <= WS_RECV_LOW_WATER &&
        socket.readyState === OPEN
      ) {
        paused = false;
        socket.resume();
      }
    }
    pending.length = 0;
    Queue.endUnsafe(messages);
  }).pipe(Effect.forkDetach);

  const finish = (code: number, reason: string) => {
    closedFlag = true;
    Queue.endUnsafe(heartbeats);
    Deferred.doneUnsafe(closed, Effect.succeed({ code, reason }));
    if (pending.length === 0) {
      Queue.endUnsafe(messages);
    }
    wakePump();
  };
  socket.on("message", (data: RawData, isBinary: boolean) => {
    lastActivity = clock.currentTimeMillisUnsafe();
    const bytes = toBytes(data);
    if (bytes.length > options.maxMessageBytes) {
      socket.close(CLOSE_MESSAGE_TOO_BIG, "message too big");
      return;
    }
    const msg: WsMessage = isBinary
      ? { _tag: "Binary", data: bytes }
      : { _tag: "Text", text: Buffer.from(bytes).toString("utf8") };
    if (pending.length === 0 && Queue.offerUnsafe(messages, msg)) {
      return;
    }
    pending.push(msg);
    if (!paused && pending.length >= WS_RECV_HIGH_WATER && socket.readyState === OPEN) {
      paused = true;
      socket.pause();
    }
    wakePump();
  });
  socket.on("ping", () => {
    lastActivity = clock.currentTimeMillisUnsafe();
    Queue.offerUnsafe(heartbeats, undefined);
  });
  socket.on("pong", () => {
    lastActivity = clock.currentTimeMillisUnsafe();
    Queue.offerUnsafe(heartbeats, undefined);
  });
  socket.on("close", (code: number, reason: Buffer) => finish(code, reason.toString("utf8")));
  socket.on("error", () => {
    if (socket.readyState !== OPEN) finish(1006, "");
  });
  if (socket.readyState > OPEN) finish(1006, "");

  const send = (data: string | Uint8Array) =>
    Effect.callback<void, WsClosed>((resume) => {
      if (socket.readyState !== OPEN) {
        resume(Effect.fail(new WsClosed({ code: 1006, reason: "socket closed" })));
        return;
      }
      socket.send(data, { binary: typeof data !== "string" }, (error) =>
        resume(
          error ? Effect.fail(new WsClosed({ code: 1006, reason: error.message })) : Effect.void,
        ),
      );
    });

  const conn: WsConn = {
    socket,
    messages,
    heartbeats,
    closed,
    lastActivity: () => lastActivity,
    send,
    ping: Effect.sync(() => {
      if (socket.readyState === OPEN) socket.ping();
    }),
    close: (code = 1000, reason = "") =>
      Effect.sync(() => {
        closedFlag = true;
        pending.length = 0;
        Queue.endUnsafe(messages);
        wakePump();
        if (socket.readyState === OPEN || socket.readyState === 0) {
          socket.close(code, closeReason(reason));
        }
      }),
  };
  return conn;
});

/** Closes the socket for good once the close handshake had its chance. */
export const terminate = (conn: WsConn): Effect.Effect<void> =>
  Effect.sync(() => conn.socket.terminate());

export interface RawUpgradeContext {
  readonly wss: WebSocketServer;
  readonly request: NodeHttp.IncomingMessage;
  readonly socket: NodeStream.Duplex;
  readonly head: Buffer;
  readonly activeSockets?: Set<WebSocket> | undefined;
}

const pendingUpgrades = new WeakMap<object, RawUpgradeContext>();

/** Registers an HTTP upgrade request so WS route handlers can complete the raw `ws` handshake. */
export const registerUpgrade = (
  incoming: NodeHttp.IncomingMessage,
  ctx: RawUpgradeContext,
): void => {
  pendingUpgrades.set(incoming, ctx);
};

/**
 * Completes the raw `ws` handshake for `request`, runs `use(conn)`, and guarantees the underlying
 * socket is closed and destroyed on exit so `NodeHttpServer.makeUpgradeHandler` writes no response.
 */
export const withRawWs = <A, E, R>(
  request: HttpServerRequest.HttpServerRequest,
  options: { readonly maxMessageBytes: number },
  use: (conn: WsConn) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | FarmBadRequest | WsClosed, R> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const ctx = pendingUpgrades.get(request.source);
      if (ctx === undefined) {
        return yield* new FarmBadRequest({
          error: "expected websocket upgrade",
          code: "INVALID_REQUEST",
        });
      }
      pendingUpgrades.delete(request.source);
      const ws = yield* Effect.callback<WebSocket, WsClosed>((resume) => {
        let settled = false;
        const onClose = () => {
          if (settled) return;
          settled = true;
          resume(Effect.fail(new WsClosed({ code: 1006, reason: "socket closed before upgrade" })));
        };
        if (ctx.socket.destroyed) {
          onClose();
          return;
        }
        ctx.socket.once("close", onClose);
        ctx.wss.handleUpgrade(ctx.request, ctx.socket, ctx.head, (upgraded) => {
          ctx.socket.removeListener("close", onClose);
          if (settled) {
            upgraded.terminate();
            return;
          }
          settled = true;
          ctx.activeSockets?.add(upgraded);
          upgraded.once("close", () => {
            ctx.activeSockets?.delete(upgraded);
          });
          resume(Effect.succeed(upgraded));
        });
      });
      const conn = yield* make(ws, options);
      return { conn, ctx };
    }),
    ({ conn }) => use(conn),
    ({ conn, ctx }) =>
      Effect.callback<void>((resume) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (timer !== undefined) clearTimeout(timer);
          ctx.socket.removeListener("close", finish);
          try {
            conn.socket.terminate();
          } catch {}
          if (!ctx.socket.destroyed) ctx.socket.destroy();
          resume(Effect.void);
        };
        if (ctx.socket.destroyed || conn.socket.readyState === 3) {
          finish();
          return;
        }
        // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- raw ws close handshake grace timer inside Effect.callback
        timer = setTimeout(finish, 250);
        ctx.socket.once("close", finish);
        try {
          if (conn.socket.readyState === OPEN || conn.socket.readyState === 0) {
            conn.socket.close(1000, "");
          }
        } catch {
          finish();
        }
      }),
  );
