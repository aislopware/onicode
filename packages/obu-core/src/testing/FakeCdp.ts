import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";

import { CdpClosed } from "../cdp/errors.ts";
import { type Json, type JsonObject, isJsonObject } from "../cdp/json.ts";
import type { CdpTransport, CdpTransportSink } from "../cdp/transports/CdpTransport.ts";

export interface FakeCdpRequest {
  readonly id: number;
  readonly method: string;
  readonly params: JsonObject;
  readonly sessionId?: string;
}

/** A command's answer: a result, a protocol error, or no reply at all (a wedged target). */
export type FakeCdpReply =
  | { readonly result: JsonObject }
  | { readonly error: { readonly code: number; readonly message: string; readonly data?: Json } }
  | { readonly noReply: true };

export type FakeCdpHandler = (request: FakeCdpRequest) => Effect.Effect<FakeCdpReply>;

export interface FakeCdp {
  /** Give it to `CdpClient.make`. */
  readonly transport: CdpTransport;
  /** Every command received, in order. */
  readonly requests: () => ReadonlyArray<FakeCdpRequest>;
  readonly methods: () => ReadonlyArray<string>;
  /** Sends an event, as the browser would. */
  readonly emit: (method: string, params?: JsonObject, sessionId?: string) => void;
  /** Sends any frame; `text` stands for its raw JSON in size checks. */
  readonly emitRaw: (message: unknown, text?: string) => void;
  /** The browser goes away. */
  readonly close: () => void;
  /**
   * Fails when any session saw `Runtime.enable` outside an enable…disable bracket: pages detect a
   * standing `Runtime.enable`, so only the console reader may open one, and must close it.
   */
  readonly assertRuntimeEnableBracketed: () => void;
  /** Fails when any session saw `Runtime.enable` at all. */
  readonly assertNoRuntimeEnable: () => void;
}

export const reply = (result: JsonObject = {}): FakeCdpReply => ({ result });

export const replyError = (code: number, message: string, data?: Json): FakeCdpReply => ({
  error: data === undefined ? { code, message } : { code, message, data },
});

export const noReply: FakeCdpReply = { noReply: true };

const answerEmpty: FakeCdpHandler = () => Effect.succeed(reply());

/**
 * A scriptable browser end of a CDP connection. Each command runs `handler` in its own fiber,
 * so replies can arrive out of order like a real browser's; the fibers end with the scope.
 */
export const make = Effect.fn("FakeCdp.make")(function* (handler: FakeCdpHandler = answerEmpty) {
  const runFork = yield* FiberSet.makeRuntime<never, void, never>();
  const requests: Array<FakeCdpRequest> = [];
  let sink: CdpTransportSink | undefined;
  const early: Array<readonly [unknown, string | undefined]> = [];
  let closed = false;

  const deliver = (message: unknown, text?: string) => {
    if (closed) return;
    if (sink === undefined) early.push([message, text]);
    else sink.frame(message, text);
  };

  const answer = (request: FakeCdpRequest) =>
    Effect.map(handler(request), (outcome) => {
      if ("noReply" in outcome) return;
      deliver(
        "result" in outcome
          ? { id: request.id, result: outcome.result }
          : { id: request.id, error: outcome.error },
      );
    });

  const transport: CdpTransport = {
    send: (frame) =>
      Effect.suspend(() => {
        if (closed) return Effect.fail(new CdpClosed());
        const request: FakeCdpRequest = {
          id: frame.id ?? 0,
          method: frame.method ?? "",
          params: isJsonObject(frame.params) ? frame.params : {},
          ...(frame.sessionId === undefined ? {} : { sessionId: frame.sessionId }),
        };
        requests.push(request);
        runFork(answer(request));
        return Effect.void;
      }),
    start: (next) => {
      if (sink !== undefined) return;
      sink = next;
      for (const [message, text] of early.splice(0)) next.frame(message, text);
      if (closed) next.close();
    },
  };

  const runtimeEnableReport = () => {
    const open = new Map<string, number>();
    const problems: Array<string> = [];
    for (const request of requests) {
      const session = request.sessionId ?? "(root)";
      if (request.method === "Runtime.enable") {
        if (open.has(session))
          problems.push(`Runtime.enable #${request.id} on ${session} while one is open`);
        open.set(session, request.id);
      } else if (request.method === "Runtime.disable") {
        open.delete(session);
      }
    }
    for (const [session, id] of open)
      problems.push(`Runtime.enable #${id} on ${session} was never disabled`);
    return problems;
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }),
  );

  const fake: FakeCdp = {
    transport,
    requests: () => [...requests],
    methods: () => requests.map((request) => request.method),
    emit: (method, params = {}, sessionId) =>
      deliver(sessionId === undefined ? { method, params } : { method, params, sessionId }),
    emitRaw: deliver,
    close: () => {
      if (closed) return;
      closed = true;
      sink?.close();
    },
    assertRuntimeEnableBracketed: () => {
      const problems = runtimeEnableReport();
      if (problems.length > 0) throw new Error(`standing Runtime.enable: ${problems.join("; ")}`);
    },
    assertNoRuntimeEnable: () => {
      const seen = requests.filter((request) => request.method === "Runtime.enable");
      if (seen.length > 0) {
        throw new Error(`Runtime.enable was sent ${seen.length} time(s); pages can detect it`);
      }
    },
  };
  return fake;
});
