import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import { type CdpClient, type CdpEvent, DEFAULT_TIMEOUT_MS, nextEvent } from "./CdpClient.ts";
import { CdpClosed, type CdpFailure, type CdpTimeout, isStaleContext } from "./errors.ts";
import { Lagged, type Subscription } from "./EventBus.ts";
import type { JsonObject } from "./json.ts";
import { stringAt } from "./json.ts";
import * as Reader from "./Reader.ts";

/** One session's view of the connection's events. */
export interface SessionSubscription {
  /** The next event of this session, or `Lagged` after a gap; a child ends with `CdpClosed` on its detach. */
  readonly recv: Effect.Effect<CdpEvent | Lagged, CdpClosed>;
  /** The next event of this session already queued, without waiting. */
  readonly poll: () => CdpEvent | Lagged | undefined;
}

const NETWORK_ZERO_BUFFERS: JsonObject = {
  maxTotalBufferSize: 0,
  maxResourceBufferSize: 0,
  maxPostDataSize: 0,
};

interface SessionState {
  readonly client: CdpClient;
  readonly sessionId: string | undefined;
  readonly cookieContext: { readonly browser: CdpClient; readonly contextId: string } | undefined;
  readonly reader: Reader.Reader | undefined;
}

/**
 * One CDP session on a shared connection: the root (no id) or a flat-mode child. A root accepts
 * only events without a session id, so child OOPIF and worker events never leak into the page.
 */
export class CdpSession {
  readonly #state: SessionState;

  private constructor(state: SessionState) {
    this.#state = state;
  }

  static root(client: CdpClient): CdpSession {
    return new CdpSession({
      client,
      sessionId: undefined,
      cookieContext: undefined,
      reader: undefined,
    });
  }

  static child(client: CdpClient, sessionId: string): CdpSession {
    return new CdpSession({ client, sessionId, cookieContext: undefined, reader: undefined });
  }

  get client(): CdpClient {
    return this.#state.client;
  }

  get sessionId(): string | undefined {
    return this.#state.sessionId;
  }

  get browserContextId(): string | undefined {
    return this.#state.cookieContext?.contextId;
  }

  isClosed(): boolean {
    const { client, sessionId } = this.#state;
    return client.isClosed() || (sessionId !== undefined && client.isSessionDetached(sessionId));
  }

  /** Cookie reads go to `browser` for this incognito context: Storage defaults to the regular profile. */
  withCookieContext(browser: CdpClient, contextId: string): CdpSession {
    return new CdpSession({ ...this.#state, cookieContext: { browser, contextId } });
  }

  /**
   * This session with its plain `Runtime.evaluate` calls moved to the reader world. `mainWorld`
   * (`OBU_MAIN_WORLD=1`) keeps every read in the page's world.
   */
  readingApart(options?: {
    readonly mainWorld?: boolean;
    readonly initialFrame?: Reader.InitialFrame;
  }): CdpSession {
    if (options?.mainWorld === true) return this;
    return new CdpSession({ ...this.#state, reader: Reader.makeReader(options?.initialFrame) });
  }

  /** The same session with `Runtime.evaluate` in the page's own world. */
  mainWorld(): CdpSession {
    return new CdpSession({ ...this.#state, reader: undefined });
  }

  readsApart(): boolean {
    const reader = this.#state.reader;
    return reader !== undefined && Reader.isApart(reader);
  }

  get reader(): Reader.Reader | undefined {
    return this.#state.reader;
  }

  /** The command as written, on this session. */
  readonly raw: Reader.RawSend = (method, params, timeoutMs) =>
    this.#state.client.send(method, params, { sessionId: this.#state.sessionId, timeoutMs });

  send(
    method: string,
    params?: JsonObject,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Effect.Effect<JsonObject, CdpFailure> {
    const reader = this.#state.reader;
    if (method === "Runtime.evaluate" && reader !== undefined) {
      return Reader.evaluate(this.raw, reader, params, timeoutMs);
    }
    return this.raw(method, params, timeoutMs);
  }

  enable(domain: string) {
    return this.send(`${domain}.enable`);
  }

  /** `Network` with zero body buffers: nothing reads bodies, and Blink keeps 50–150 MiB a tab otherwise. */
  enableNetwork() {
    return this.send("Network.enable", NETWORK_ZERO_BUFFERS);
  }

  disable(domain: string) {
    return this.send(`${domain}.disable`);
  }

  /**
   * A driver read. A redirect landing mid-read destroys its context and the new document answers
   * a moment later; reads only, so running one again is harmless.
   */
  evalIsolated(
    expression: string,
    options: {
      readonly returnByValue: boolean;
      readonly awaitPromise: boolean;
      readonly timeoutMs?: number;
    },
  ): Effect.Effect<JsonObject, CdpFailure> {
    const params: JsonObject = {
      expression,
      returnByValue: options.returnByValue,
      awaitPromise: options.awaitPromise,
    };
    return retryStale(
      this.send("Runtime.evaluate", params, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
  }

  /** A watcher whose result does not matter: only a closed connection is an error. */
  evalIsolatedStrict(expression: string, timeoutMs: number): Effect.Effect<void, CdpClosed> {
    return this.send("Runtime.evaluate", { expression }, timeoutMs).pipe(
      Effect.catchTags({ CdpError: () => Effect.void, CdpTimeout: () => Effect.void }),
      Effect.asVoid,
    );
  }

  /** `obu data`'s page matcher evaluation: reader world only, never re-run. */
  evaluateStrict(
    expression: string,
    options: {
      readonly awaitPromise: boolean;
      readonly returnByValue: boolean;
      readonly timeoutMs: number;
    },
  ) {
    return Reader.evaluateStrict(this.raw, this.#state.reader, expression, options);
  }

  /** Every cookie of this session's profile; an incognito context asks the browser for its own. */
  cookieStore(): Effect.Effect<JsonObject, CdpFailure> {
    const context = this.#state.cookieContext;
    if (context !== undefined) {
      return context.browser.send("Storage.getCookies", { browserContextId: context.contextId });
    }
    return this.send("Storage.getCookies");
  }

  /** This session's events from now on. */
  get subscribe(): Effect.Effect<SessionSubscription, never, Scope.Scope> {
    const { client, sessionId } = this.#state;
    return Effect.map(client.subscribe, (subscription) =>
      filtered(subscription, client, sessionId),
    );
  }

  /** Every session's events, unfiltered: for the console reader, which drains its own bracket. */
  get subscribeAll(): Effect.Effect<Subscription<CdpEvent>, never, Scope.Scope> {
    return this.#state.client.subscribe;
  }

  /** Subscribes now; the returned effect waits for the next `method` event of this session. */
  waitFor(
    method: string,
    timeoutMs: number,
  ): Effect.Effect<Effect.Effect<CdpEvent, CdpClosed | CdpTimeout>, never, Scope.Scope> {
    return Effect.map(this.subscribe, (subscription) =>
      nextEvent(subscription, (event) => event.method === method, timeoutMs),
    );
  }
}

/** Runs `read` again, twice at most, while its document is replaced under it. */
// Untraced: a driver read, under its caller's span.
const retryStale = Effect.fnUntraced(function* (read: Effect.Effect<JsonObject, CdpFailure>) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = yield* Effect.result(read);
    if (Result.isSuccess(outcome)) return outcome.success;
    if (!isStaleContext(outcome.failure)) return yield* outcome.failure;
    yield* Effect.sleep(Duration.millis(150 + attempt * 200));
  }
  return yield* read;
});

const filtered = (
  subscription: Subscription<CdpEvent>,
  client: CdpClient,
  mine: string | undefined,
): SessionSubscription => {
  const detachedNow = () => mine !== undefined && client.isSessionDetached(mine);
  let ended = detachedNow();
  const end = () => {
    ended = true;
    return new CdpClosed();
  };
  const isDetachOfMine = (event: CdpEvent) =>
    mine !== undefined &&
    event.sessionId === undefined &&
    event.method === "Target.detachedFromTarget" &&
    stringAt(event.params, "sessionId") === mine;
  const accepts = (event: CdpEvent) => event.sessionId === mine;

  return {
    recv: Effect.gen(function* () {
      if (ended) return yield* end();
      while (true) {
        const item = yield* subscription.recv;
        if (item === Lagged) {
          if (detachedNow()) return yield* end();
          return item;
        }
        if (accepts(item)) return item;
        if (isDetachOfMine(item)) return yield* end();
      }
    }),
    poll: () => {
      if (ended) return undefined;
      while (true) {
        const item = subscription.poll();
        if (item === undefined) return undefined;
        if (item === Lagged) {
          if (detachedNow()) {
            ended = true;
            return undefined;
          }
          return item;
        }
        if (accepts(item)) return item;
        if (isDetachOfMine(item)) {
          ended = true;
          return undefined;
        }
      }
    },
  };
};
