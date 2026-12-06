import {
  type AgentBrowserUseTarget,
  oniError,
  type OniError,
  type ThreadId,
} from "@onicode/contracts";
import { locatorBundle } from "@onicode/locator-engine/bundle";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** `obu data`'s error `data` (spec: protocol 1), or a client-side failure with the same shape. */
export class ObuDataError extends Schema.TaggedError<ObuDataError>()("ObuDataError", {
  /** `data.code`: a refusal (`COVERED`, …), `TAB_NOT_FOUND`, `BROWSER_CLOSED`, …; `RPC` without one. */
  code: Schema.String,
  message: Schema.String,
  dispatched: Schema.Literals(["no", "unknown"]),
  detail: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  retryAfterMs: Schema.optionalKey(Schema.Number),
  controlReason: Schema.optionalKey(Schema.String),
  /** The JSON-RPC error code, when obu answered with one. */
  rpcCode: Schema.optionalKey(Schema.Number),
}) {}

export interface ObuDataClient {
  /** One request; interrupting it sends `$/cancelRequest`. */
  readonly call: (method: string, params: unknown) => Effect.Effect<unknown, ObuDataError>;
}

/** A thread's data session: a new key (target, port, or panel credential) replaces the old child. */
export interface ObuDataKey {
  readonly threadId: ThreadId;
  readonly target: AgentBrowserUseTarget;
  readonly port: number | null;
  /** The provider session on the panel target, whose bridge endpoint it holds; "" otherwise. */
  readonly panelSession: string;
}

export interface ObuLaunchSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

export class ObuDataSessions extends Context.Service<
  ObuDataSessions,
  {
    /** The key's live client, spawned (`hello`, `matcher.load`) on first use or after its child exited. */
    readonly acquire: (
      key: ObuDataKey,
      spec: ObuLaunchSpec,
    ) => Effect.Effect<ObuDataClient, OniError, Scope.Scope>;
    /** Ends the thread's child. */
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/browserUse/ObuDataSessions") {}

const IDLE_TTL = "10 minutes";
const PROTOCOL = 1;
const METHOD_NOT_FOUND = -32601;

const browserClosed = (message: string) =>
  new ObuDataError({ code: "BROWSER_CLOSED", message, dispatched: "unknown" });

const tooOld = (detail: string) =>
  oniError("unavailable", "This obu has no data mode; Onicode updates it with the next release.", {
    reason: "obu_too_old",
    data: { detail },
  });

const RpcFrame = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String, Schema.Null])),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(RpcFrame));

const ErrorData = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  dispatched: Schema.optionalKey(Schema.Literals(["no", "unknown"])),
  detail: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  retryAfterMs: Schema.optionalKey(Schema.Number),
  controlReason: Schema.optionalKey(Schema.String),
});
const decodeErrorData = Schema.decodeUnknownOption(ErrorData);

const rpcError = (error: {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}): ObuDataError => {
  const data = decodeErrorData(error.data);
  const fields = data._tag === "Some" ? data.value : {};
  return new ObuDataError({
    code: fields.code ?? "RPC",
    message: error.message,
    dispatched: fields.dispatched ?? "unknown",
    rpcCode: error.code,
    ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    ...(fields.by === undefined ? {} : { by: fields.by }),
    ...(fields.status === undefined ? {} : { status: fields.status }),
    ...(fields.retryAfterMs === undefined ? {} : { retryAfterMs: fields.retryAfterMs }),
    ...(fields.controlReason === undefined ? {} : { controlReason: fields.controlReason }),
  });
};

/** The RcMap key: one child per `id`, and the spec it starts with travels along. */
class ClientKey implements Equal.Equal {
  readonly id: string;
  readonly key: ObuDataKey;
  readonly spec: ObuLaunchSpec;
  constructor(key: ObuDataKey, spec: ObuLaunchSpec) {
    this.key = key;
    this.spec = spec;
    this.id = JSON.stringify([key.threadId, key.target, key.port, key.panelSession]);
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof ClientKey && that.id === this.id;
  }
  [Hash.symbol](): number {
    return Hash.string(this.id);
  }
}

interface LiveClient extends ObuDataClient {
  readonly closed: () => boolean;
}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The thread's live child; each spawn sets its own entry and its finalizer drops only that one.
  const heldByThread = new Map<ThreadId, { readonly key: ClientKey; readonly owner: object }>();
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const encoder = new TextEncoder();

  const spawnClient = Effect.fn("ObuDataSessions.spawn")(function* (clientKey: ClientKey) {
    const { key, spec } = clientKey;
    const owner = {};
    heldByThread.set(key.threadId, { key: clientKey, owner });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (heldByThread.get(key.threadId)?.owner === owner) heldByThread.delete(key.threadId);
      }),
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spec.command, [...spec.args], {
          shell: false,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...spec.env },
          extendEnv: true,
          forceKillAfter: "3 seconds",
        }),
      )
      .pipe(
        Effect.mapError(() =>
          oniError("unavailable", "obu could not start.", { reason: "browser_closed" }),
        ),
      );
    const outbox = yield* Queue.unbounded<string>();
    const pending = new Map<number, Deferred.Deferred<unknown, ObuDataError>>();
    let nextId = 0;
    let closedWith: ObuDataError | undefined;

    const send = (frame: unknown) => Queue.offer(outbox, `${JSON.stringify(frame)}\n`);
    const close = Effect.fn("ObuDataSessions.close")(function* (error: ObuDataError) {
      if (closedWith !== undefined) return;
      closedWith = error;
      const waiting = [...pending.values()];
      pending.clear();
      yield* Effect.forEach(waiting, (deferred) => Deferred.fail(deferred, error), {
        discard: true,
      });
    });
    // Untraced: one per reply line.
    const onLine = Effect.fnUntraced(function* (line: string) {
      if (line.trim() === "") return;
      const frame = decodeFrame(line);
      if (frame._tag === "None" || typeof frame.value.id !== "number") return;
      const deferred = pending.get(frame.value.id);
      if (deferred === undefined) return;
      pending.delete(frame.value.id);
      if (frame.value.error === undefined)
        return yield* Deferred.succeed(deferred, frame.value.result ?? null);
      const error = rpcError(frame.value.error);
      // obu cancels a request only when asked to: the call ends as an interrupt, not an error.
      if (error.code === "CANCELLED") yield* Deferred.interrupt(deferred);
      else yield* Deferred.fail(deferred, error);
    });

    yield* Stream.fromQueue(outbox).pipe(
      Stream.map((line) => encoder.encode(line)),
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(onLine),
      Effect.ignore,
      Effect.andThen(close(browserClosed("obu exited."))),
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() => close(browserClosed("The browser session ended.")));

    const call: ObuDataClient["call"] = (method, params) =>
      Effect.suspend(() => {
        if (closedWith !== undefined) return Effect.fail(closedWith);
        const id = ++nextId;
        const deferred = Deferred.makeUnsafe<unknown, ObuDataError>();
        pending.set(id, deferred);
        return send({ jsonrpc: "2.0", id, method, params }).pipe(
          Effect.andThen(Deferred.await(deferred)),
          Effect.onInterrupt(() =>
            Effect.suspend(() =>
              pending.delete(id)
                ? send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } })
                : Effect.void,
            ),
          ),
        );
      });

    const hello = yield* call("hello", { protocol: PROTOCOL }).pipe(
      Effect.mapError((error) =>
        error.code === "BROWSER_CLOSED" || error.rpcCode === METHOD_NOT_FOUND
          ? tooOld(error.message)
          : oniError("upstream_error", error.message, { data: { driverCode: error.code } }),
      ),
    );
    const protocol =
      hello !== null && typeof hello === "object" && "protocol" in hello
        ? (hello as { readonly protocol: unknown }).protocol
        : undefined;
    if (protocol !== PROTOCOL) return yield* tooOld(`protocol ${String(protocol)}`);
    yield* call("matcher.load", {
      source: locatorBundle.source,
      sha256: locatorBundle.sha256,
    }).pipe(
      Effect.mapError((error) =>
        oniError("upstream_error", error.message, { data: { driverCode: error.code } }),
      ),
    );
    return { call, closed: () => closedWith !== undefined } satisfies LiveClient;
  });

  const clients = yield* RcMap.make({ lookup: spawnClient, idleTimeToLive: IDLE_TTL });

  // One thread's acquires and releases run one at a time, each until its child has started.
  const acquire: ObuDataSessions["Service"]["acquire"] = Effect.fn("ObuDataSessions.acquire")(
    function* (key, spec) {
      const wanted = new ClientKey(key, spec);
      return yield* threadLocks.withLock(
        key.threadId,
        Effect.gen(function* () {
          const held = heldByThread.get(key.threadId);
          if (held !== undefined && held.key.id !== wanted.id)
            yield* RcMap.invalidate(clients, held.key);
          const client = yield* RcMap.get(clients, wanted);
          if (!client.closed()) return client;
          // The child exited since it was cached: start a new one.
          yield* RcMap.invalidate(clients, wanted);
          return yield* RcMap.get(clients, wanted);
        }),
      );
    },
  );

  const release: ObuDataSessions["Service"]["release"] = Effect.fn("ObuDataSessions.release")(
    function* (threadId) {
      yield* threadLocks.withLock(
        threadId,
        Effect.suspend(() => {
          const held = heldByThread.get(threadId);
          if (held === undefined) return Effect.void;
          heldByThread.delete(threadId);
          return RcMap.invalidate(clients, held.key);
        }),
      );
    },
  );

  return ObuDataSessions.of({ acquire, release });
});

export const layer = Layer.effect(ObuDataSessions, make);
