// @effect-diagnostics nodeBuiltinImport:off - The port wraps the Node/Bun IPC channel (an EventEmitter).
import type * as NodeEvents from "node:events";

import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import type {
  FromClientEncoded,
  FromServerEncoded,
  ResponseChunkEncoded,
  ResponseDefectEncoded,
  ResponseExitEncoded,
} from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { IpcClosed, ObuWorkerError } from "./errors.ts";
import {
  type CdpFrame,
  type Envelope,
  FRAME_CAP,
  type RpcChannel,
  type RpcMessage,
  decodeEnvelope,
  encodedSize,
} from "./ipcEnvelope.ts";

export interface IpcPortListener {
  readonly message: (value: unknown) => void;
  readonly close: () => void;
}

/** One ordered, message-framed channel to the peer process (Node/Bun IPC, or an in-memory pair). */
export interface IpcPort {
  /** False when the channel is closed and the envelope was not sent. */
  readonly send: (envelope: Envelope) => boolean;
  /** Delivers every later message in order, then `close` once. Returns the unsubscribe. */
  readonly listen: (listener: IpcPortListener) => () => void;
}

/** `process` in the worker, the `ChildProcess` on the server: both carry the IPC channel. */
export type NodeIpcChannel = NodeEvents.EventEmitter & {
  readonly connected: boolean;
  send?(message: object, callback: (error: Error | null) => void): boolean;
};

export const fromNodeChannel = (channel: NodeIpcChannel): IpcPort => {
  let closed = !channel.connected;
  const listeners = new Set<IpcPortListener>();
  const close = () => {
    if (closed) return;
    closed = true;
    for (const listener of listeners) listener.close();
  };
  const onMessage = (value: unknown) => {
    for (const listener of listeners) listener.message(value);
  };
  return {
    send: (envelope) => {
      if (closed || !channel.connected || channel.send === undefined) return false;
      channel.send(envelope, (error) => {
        if (error !== null) close();
      });
      return true;
    },
    listen: (listener) => {
      if (closed) {
        listener.close();
        return () => {};
      }
      if (listeners.size === 0) {
        channel.on("message", onMessage);
        channel.on("disconnect", close);
        channel.on("exit", close);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          channel.off("message", onMessage);
          channel.off("disconnect", close);
          channel.off("exit", close);
        }
      };
    },
  };
};

export interface ChannelListener<A> {
  readonly message: (value: A) => void;
  readonly close: () => void;
}

/**
 * The incarnation's view of its port: one listener per RPC channel and per panel attach, each fed
 * in arrival order. Messages that arrive before their listener registers wait for it.
 */
export interface IpcLink {
  readonly send: (envelope: Envelope) => Effect.Effect<void, IpcClosed>;
  readonly isClosed: () => boolean;
  readonly listen: (
    channel: RpcChannel,
    listener: ChannelListener<RpcMessage>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly listenPanel: (
    attachId: number,
    listener: ChannelListener<CdpFrame>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

/** Frames held for attaches whose listener has not registered yet, across all of them. */
const MAX_EARLY_PANEL_FRAMES = 4096;
/** Bounded history of detached panel attach IDs so long sessions never grow unbounded. */
const MAX_PANEL_ENDED = 4096;

export const makeLink = Effect.fn("IpcLink.make")(function* (port: IpcPort) {
  let closed = false;
  const rpcListeners = new Map<RpcChannel, ChannelListener<RpcMessage>>();
  const rpcEarly = new Map<RpcChannel, Array<RpcMessage>>();
  const panelListeners = new Map<number, ChannelListener<CdpFrame>>();
  const panelEarly = new Map<number, Array<CdpFrame>>();
  const panelEnded = new Set<number>();
  let earlyPanelFrames = 0;

  const route = (value: unknown) => {
    const envelope = decodeEnvelope(value);
    if (envelope === undefined) return;
    if (envelope.c === "p") {
      const listener = panelListeners.get(envelope.a);
      if (listener !== undefined) return listener.message(envelope.f);
      if (panelEnded.has(envelope.a) || earlyPanelFrames >= MAX_EARLY_PANEL_FRAMES) return;
      const early = panelEarly.get(envelope.a) ?? [];
      early.push(envelope.f);
      panelEarly.set(envelope.a, early);
      earlyPanelFrames += 1;
      return;
    }
    const listener = rpcListeners.get(envelope.c);
    if (listener !== undefined) return listener.message(envelope.m);
    const early = rpcEarly.get(envelope.c) ?? [];
    early.push(envelope.m);
    rpcEarly.set(envelope.c, early);
  };

  const shutdown = () => {
    if (closed) return;
    closed = true;
    for (const listener of rpcListeners.values()) listener.close();
    for (const listener of panelListeners.values()) listener.close();
    rpcEarly.clear();
    panelEarly.clear();
  };

  const unlisten = port.listen({ message: route, close: shutdown });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unlisten();
      shutdown();
    }),
  );

  const link: IpcLink = {
    send: (envelope) =>
      Effect.suspend(() =>
        !closed && port.send(envelope)
          ? Effect.void
          : Effect.fail(new IpcClosed({ channel: envelope.c })),
      ),
    isClosed: () => closed,
    listen: (channel, listener) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          if (rpcListeners.has(channel))
            return Effect.die(`IPC channel ${channel} already has a listener`);
          rpcListeners.set(channel, listener);
          const early = rpcEarly.get(channel);
          rpcEarly.delete(channel);
          if (early !== undefined) for (const message of early) listener.message(message);
          if (closed) listener.close();
          return Effect.void;
        }),
        () => Effect.sync(() => rpcListeners.delete(channel)),
      ),
    listenPanel: (attachId, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          panelEnded.delete(attachId);
          panelListeners.set(attachId, listener);
          const early = panelEarly.get(attachId);
          panelEarly.delete(attachId);
          if (early !== undefined) {
            earlyPanelFrames -= early.length;
            for (const frame of early) listener.message(frame);
          }
          if (closed) listener.close();
        }),
        () =>
          Effect.sync(() => {
            panelListeners.delete(attachId);
            panelEnded.delete(attachId);
            panelEnded.add(attachId);
            if (panelEnded.size > MAX_PANEL_ENDED) {
              const oldest = panelEnded.values().next().value;
              if (oldest !== undefined) panelEnded.delete(oldest);
            }
          }),
      ),
  };
  return link;
});

export interface InProcessLinkPair {
  readonly serverLink: IpcLink;
  readonly workerLink: IpcLink;
  readonly close: () => void;
}

/**
 * Two connected in-process `IpcLink` endpoints with direct microtask dispatch and zero JSON
 * serialization, letting the host server run a panel worker in-process.
 */
export const makeInProcessLinkPair = Effect.fn("IpcLink.makeInProcessLinkPair")(
  function* (): Effect.fn.Return<InProcessLinkPair, never, Scope.Scope> {
    let closed = false;
    const listeners = {
      server: new Set<IpcPortListener>(),
      worker: new Set<IpcPortListener>(),
    };

    const makePort = (side: "server" | "worker"): IpcPort => {
      const peer = side === "server" ? "worker" : "server";
      return {
        send: (envelope) => {
          if (closed) return false;
          queueMicrotask(() => {
            for (const listener of listeners[peer]) listener.message(envelope);
          });
          return true;
        },
        listen: (listener) => {
          if (closed) {
            queueMicrotask(listener.close);
            return () => {};
          }
          listeners[side].add(listener);
          return () => {
            listeners[side].delete(listener);
          };
        },
      };
    };

    const close = () => {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        for (const side of ["server", "worker"] as const) {
          const active = [...listeners[side]];
          listeners[side].clear();
          for (const listener of active) listener.close();
        }
      });
    };

    const serverLink = yield* makeLink(makePort("server"));
    const workerLink = yield* makeLink(makePort("worker"));
    yield* Effect.addFinalizer(() => Effect.sync(close));
    return { serverLink, workerLink, close };
  },
);

const CLOSED = Symbol.for("onicode/obu/ipc/closed");
type Closed = typeof CLOSED;

const closedClientError = (channel: RpcChannel) =>
  new RpcClientError({
    reason: new RpcClientDefect({
      message: "the worker IPC channel closed",
      cause: new IpcClosed({ channel }),
    }),
  });

type ServerReply = ResponseExitEncoded | ResponseChunkEncoded | ResponseDefectEncoded;

const isServerReply = (message: RpcMessage): message is ServerReply =>
  message._tag === "Exit" || message._tag === "Chunk" || message._tag === "Defect";

const isClientMessage = (message: RpcMessage): message is FromClientEncoded =>
  message._tag === "Request" ||
  message._tag === "Ack" ||
  message._tag === "Interrupt" ||
  message._tag === "Eof" ||
  message._tag === "Ping";

/**
 * The client end of one RPC channel. It never pings and never reconnects: when the link closes,
 * every pending call fails with a `ClientProtocolError`, and the incarnation is over.
 */
export const makeClientProtocol = (link: IpcLink, channel: RpcChannel) =>
  RpcClient.Protocol.make(
    // Untraced: built once per incarnation, inside the caller's span.
    Effect.fnUntraced(function* (
      writeResponse: (clientId: number, response: FromServerEncoded) => Effect.Effect<void>,
      clientIds: ReadonlySet<number>,
    ) {
      let failure: RpcClientError | undefined;
      const requestClientMap = new Map<string, number>();
      const inbox = yield* Queue.unbounded<ServerReply | Closed>();
      const broadcast = (response: FromServerEncoded) =>
        Effect.forEach(Array.from(clientIds), (clientId) => writeResponse(clientId, response), {
          discard: true,
        });
      yield* link.listen(channel, {
        message: (message) => {
          if (isServerReply(message)) Queue.offerUnsafe(inbox, message);
        },
        close: () => {
          Queue.offerUnsafe(inbox, CLOSED);
        },
      });
      yield* Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(inbox);
          if (item === CLOSED) {
            failure = closedClientError(channel);
            requestClientMap.clear();
            yield* broadcast({ _tag: "ClientProtocolError", error: failure }).pipe(
              Effect.uninterruptible,
            );
            return;
          }
          if (item._tag === "Exit" || item._tag === "Chunk") {
            const key = String(item.requestId);
            const clientId = requestClientMap.get(key);
            if (clientId !== undefined) {
              if (item._tag === "Exit") requestClientMap.delete(key);
              yield* writeResponse(clientId, item);
              continue;
            }
          } else {
            requestClientMap.clear();
          }
          yield* broadcast(item);
        }
      }).pipe(Effect.forkScoped);
      return {
        send: (clientId: number, request: FromClientEncoded) => {
          if (failure !== undefined) return Effect.fail(failure);
          if (request._tag === "Request") requestClientMap.set(String(request.id), clientId);
          else if (request._tag === "Interrupt") requestClientMap.delete(String(request.requestId));
          return link.send({ c: channel, m: request }).pipe(
            Effect.mapError(() => {
              if (request._tag === "Request") requestClientMap.delete(String(request.id));
              return closedClientError(channel);
            }),
          );
        },
        supportsAck: false,
        supportsTransferables: false,
        codecFor: RpcSerialization.json.codecFor,
      };
    }),
  );

const MiB = 1024 * 1024;

const TOO_LARGE_ERROR = Schema.encodeSync(Schema.toCodecJson(ObuWorkerError))(
  new ObuWorkerError({
    code: "RESULT_TOO_LARGE",
    message: `the result exceeds the ${FRAME_CAP / MiB} MiB IPC frame cap; read less at once`,
    dispatched: "unknown",
  }),
);

const tooLarge = (requestId: string | number): ResponseExitEncoded => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: TOO_LARGE_ERROR }] },
});

/**
 * The server end of one RPC channel, with one client (id 0) per incarnation. Exits of the
 * `capped` RPCs are measured and replaced by `RESULT_TOO_LARGE` above `FRAME_CAP`.
 */
export const makeServerProtocol = (
  link: IpcLink,
  channel: RpcChannel,
  options?: { readonly capped?: ReadonlySet<string> },
) =>
  RpcServer.Protocol.make(
    // Untraced: built once per incarnation, inside the caller's span.
    Effect.fnUntraced(function* (
      writeRequest: (clientId: number, data: FromClientEncoded) => Effect.Effect<void>,
    ) {
      const capped = options?.capped;
      const cappedRequests = new Set<string | number>();
      const disconnects = yield* Queue.unbounded<number>();
      const inbox = yield* Queue.unbounded<FromClientEncoded | Closed>();
      yield* link.listen(channel, {
        message: (message) => {
          if (isClientMessage(message)) Queue.offerUnsafe(inbox, message);
        },
        close: () => {
          Queue.offerUnsafe(inbox, CLOSED);
        },
      });
      yield* Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(inbox);
          if (item === CLOSED) {
            cappedRequests.clear();
            yield* Queue.offer(disconnects, 0);
            return;
          }
          if (item._tag === "Request" && capped?.has(item.tag) === true) {
            cappedRequests.add(item.id);
          } else if (item._tag === "Interrupt") {
            cappedRequests.delete(item.requestId);
          }
          yield* writeRequest(0, item);
        }
      }).pipe(Effect.forkScoped);
      const send = (_clientId: number, response: FromServerEncoded) =>
        Effect.suspend(() => {
          let envelope: Envelope = { c: channel, m: response };
          if (
            response._tag === "Exit" &&
            cappedRequests.delete(response.requestId) &&
            encodedSize(envelope) > FRAME_CAP
          ) {
            envelope = { c: channel, m: tooLarge(response.requestId) };
          }
          return link.send(envelope).pipe(Effect.ignore);
        });
      return {
        disconnects,
        send,
        end: () => Effect.void,
        clientIds: Effect.succeed<ReadonlySet<number>>(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: false,
        supportsTransferables: false,
        supportsSpanPropagation: true,
        supportsNotifications: false,
        codecFor: RpcSerialization.json.codecFor,
      };
    }),
  );
