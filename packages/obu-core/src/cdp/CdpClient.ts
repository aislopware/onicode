import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { CdpFrame } from "../rpc/ipcEnvelope.ts";
import { CdpClosed, CdpError, type CdpFailure, CdpTimeout } from "./errors.ts";
import { type EventBus, Lagged, type Subscription, makeEventBus } from "./EventBus.ts";
import { type JsonObject, isJsonObject, numberAt, stringAt } from "./json.ts";
import { MAX_EVENT_BYTES, encodesWithin, shrinkEvent } from "./shrinkEvent.ts";
import type { CdpTransport } from "./transports/CdpTransport.ts";
import { utf8ByteLength } from "./utf8.ts";

/** A safety bound, not a latency target: CDP commands usually answer in under a millisecond. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Recently detached child sessions, so a child that lagged past its detach still sees it. */
const MAX_DETACHED_TRACKED = 512;

export interface CdpEvent {
  readonly method: string;
  readonly params: JsonObject;
  readonly sessionId?: string;
}

export interface SendOptions {
  readonly sessionId?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface CdpClientStats {
  readonly pending: number;
  readonly shrunk: number;
  readonly lagged: number;
}

export interface CdpClient {
  readonly send: (
    method: string,
    params?: JsonObject,
    options?: SendOptions,
  ) => Effect.Effect<JsonObject, CdpFailure>;
  /** Every event of the connection, from now on. Subscribe before sending what triggers one. */
  readonly subscribe: Effect.Effect<Subscription<CdpEvent>, never, Scope.Scope>;
  /** Runs `use` with a subscription made before it starts, so no event `use` triggers is missed. */
  readonly withSubscription: <A, E, R>(
    use: (subscription: Subscription<CdpEvent>) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, Exclude<R, Scope.Scope>>;
  /**
   * Subscribes now and returns the wait for the next `method` event, for the caller to run after
   * it sends the triggering command.
   */
  readonly waitFor: (
    method: string,
    timeoutMs: number,
  ) => Effect.Effect<Effect.Effect<CdpEvent, CdpClosed | CdpTimeout>, never, Scope.Scope>;
  readonly isClosed: () => boolean;
  readonly isSessionDetached: (sessionId: string) => boolean;
  /** Completes when the connection ends. */
  readonly closed: Effect.Effect<void>;
  readonly stats: () => CdpClientStats;
}

// Untraced: runs per event while a waiter is pending.
const nextAccepted = Effect.fnUntraced(function* <A>(
  subscription: { readonly recv: Effect.Effect<A | Lagged, CdpClosed> },
  accept: (event: A) => boolean,
) {
  while (true) {
    const item = yield* subscription.recv;
    if (item !== Lagged && accept(item)) return item;
  }
});

/** The next event matching `accept`, skipping gaps; ends with `CdpClosed` or after `timeoutMs`. */
export const nextEvent = <A>(
  subscription: { readonly recv: Effect.Effect<A | Lagged, CdpClosed> },
  accept: (event: A) => boolean,
  timeoutMs: number,
): Effect.Effect<A, CdpClosed | CdpTimeout> =>
  nextAccepted(subscription, accept).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.fail(new CdpTimeout({ timeoutMs })),
    }),
  );

const exceedsEventBytes = (params: JsonObject, text: string | undefined): boolean => {
  if (text === undefined) return !encodesWithin(params, MAX_EVENT_BYTES);
  if (text.length > MAX_EVENT_BYTES) return true;
  return text.length * 3 > MAX_EVENT_BYTES && utf8ByteLength(text) > MAX_EVENT_BYTES;
};

/**
 * A request/response multiplexer over one transport. Replies resolve their caller and events reach
 * the bus synchronously as frames arrive, so ordering is the transport's. When the transport ends,
 * every pending call fails with `CdpClosed` and the bus closes; later sends fail at once.
 */
export const make = Effect.fn("CdpClient.make")(function* (transport: CdpTransport) {
  const pending = new Map<number, Deferred.Deferred<JsonObject, CdpError | CdpClosed>>();
  const detached: Array<string> = [];
  const bus: EventBus<CdpEvent> = makeEventBus<CdpEvent>();
  const closedSignal = Deferred.makeUnsafe<void>();
  let closed = false;
  let nextId = 0;
  let shrunk = 0;

  const shutdown = () => {
    if (closed) return;
    closed = true;
    const callers = [...pending.values()];
    pending.clear();
    for (const caller of callers) Deferred.doneUnsafe(caller, Effect.fail(new CdpClosed()));
    bus.close();
    Deferred.doneUnsafe(closedSignal, Effect.void);
  };

  const route = (message: unknown, text: string | undefined) => {
    if (!isJsonObject(message)) return;
    const id = message.id;
    if (typeof id === "number") {
      const caller = pending.get(id);
      if (caller === undefined) return;
      pending.delete(id);
      const error = message.error;
      if (isJsonObject(error)) {
        const data = error.data;
        Deferred.doneUnsafe(
          caller,
          Effect.fail(
            new CdpError({
              code: numberAt(error, "code") ?? 0,
              cdpMessage: stringAt(error, "message") ?? "",
              ...(data === undefined ? {} : { data }),
            }),
          ),
        );
      } else {
        const result = message.result;
        Deferred.doneUnsafe(caller, Effect.succeed(isJsonObject(result) ? result : {}));
      }
      return;
    }
    const method = message.method;
    if (typeof method !== "string") return;
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
    let params: JsonObject = isJsonObject(message.params) ? message.params : {};
    if (method === "Target.detachedFromTarget" && sessionId === undefined) {
      const gone = stringAt(params, "sessionId");
      if (gone !== undefined) {
        if (detached.length >= MAX_DETACHED_TRACKED) detached.shift();
        detached.push(gone);
      }
    }
    if (bus.subscriberCount() === 0) return;
    if (exceedsEventBytes(params, text)) {
      const small = shrinkEvent(params);
      params = isJsonObject(small) ? small : {};
      shrunk += 1;
    }
    bus.publish(sessionId === undefined ? { method, params } : { method, params, sessionId });
  };

  transport.start({ frame: route, close: shutdown });
  yield* Effect.addFinalizer(() => Effect.sync(shutdown));

  // Untraced: one span per CDP command would dwarf the commands themselves (a mouse path is dozens).
  const send = Effect.fnUntraced(function* (
    method: string,
    params?: JsonObject,
    options?: SendOptions,
  ) {
    if (closed) return yield* new CdpClosed();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sessionId = options?.sessionId;
    nextId += 1;
    const id = nextId;
    const caller = Deferred.makeUnsafe<JsonObject, CdpError | CdpClosed>();
    pending.set(id, caller);
    const frame: CdpFrame = {
      id,
      method,
      ...(params === undefined ? {} : { params }),
      ...(sessionId === undefined ? {} : { sessionId }),
    };
    return yield* transport.send(frame).pipe(
      Effect.andThen(Deferred.await(caller)),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new CdpTimeout({ timeoutMs })),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });

  const client: CdpClient = {
    send,
    subscribe: bus.subscribe,
    withSubscription: (use) => Effect.scoped(Effect.flatMap(bus.subscribe, use)),
    waitFor: (method, timeoutMs) =>
      Effect.map(bus.subscribe, (subscription) =>
        nextEvent(subscription, (event) => event.method === method, timeoutMs),
      ),
    isClosed: () => closed,
    isSessionDetached: (sessionId) => detached.includes(sessionId),
    closed: Deferred.await(closedSignal),
    stats: () => ({ pending: pending.size, shrunk, lagged: bus.lagCount() }),
  };
  return client;
});
