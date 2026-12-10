// Driver for ipcProtocol.oracle.test.ts: runs bidirectional mux histories against real makeLink,
// makeClientProtocol, and makeServerProtocol over an instrumented in-memory IpcPort pair.
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeIpcPair } from "../testing/inMemoryIpc.ts";
import { ObuWorkerError } from "./errors.ts";
import { type CdpFrame, type Envelope, FRAME_CAP, encodedSize } from "./ipcEnvelope.ts";
import { type IpcPort, makeClientProtocol, makeLink, makeServerProtocol } from "./ipcProtocol.ts";

export const FORWARD_SLOTS = [0, 1, 2] as const;
export type ForwardSlot = (typeof FORWARD_SLOTS)[number];
export const REVERSE_SLOTS = [0, 1] as const;
export type ReverseSlot = (typeof REVERSE_SLOTS)[number];
export type ClientIndex = 0 | 1;
export type PanelDirection = "s2w" | "w2s";
export type PanelAttachId = 1 | 2;
export type PanelKey = `${PanelDirection}:${PanelAttachId}`;

export const PANEL_KEYS: ReadonlyArray<PanelKey> = ["s2w:1", "s2w:2", "w2s:1", "w2s:2"];

export type Step =
  | {
      readonly op: "forwardStart";
      readonly slot: ForwardSlot;
      readonly client: ClientIndex;
      readonly refuse: boolean;
    }
  | { readonly op: "forwardRelease"; readonly slot: ForwardSlot }
  | { readonly op: "forwardInterrupt"; readonly slot: ForwardSlot }
  | {
      readonly op: "forwardBig";
      readonly slot: ForwardSlot;
      readonly client: ClientIndex;
      readonly oversize: boolean;
    }
  | { readonly op: "reverseStart"; readonly slot: ReverseSlot; readonly fail: boolean }
  | { readonly op: "reverseRelease"; readonly slot: ReverseSlot }
  | {
      readonly op: "panelListen";
      readonly direction: PanelDirection;
      readonly attachId: PanelAttachId;
    }
  | {
      readonly op: "panelUnlisten";
      readonly direction: PanelDirection;
      readonly attachId: PanelAttachId;
    }
  | {
      readonly op: "panelSend";
      readonly direction: PanelDirection;
      readonly attachId: PanelAttachId;
      readonly seq: number;
    }
  | { readonly op: "closePort" };

export interface History {
  readonly steps: ReadonlyArray<Step>;
}

export type ForwardOutcome =
  | { readonly status: "unused" }
  | {
      readonly status: "ok";
      readonly client: ClientIndex;
      readonly slot: ForwardSlot;
      readonly seq: number;
    }
  | { readonly status: "big-ok"; readonly client: ClientIndex; readonly value: string }
  | { readonly status: "worker-error"; readonly client: ClientIndex; readonly code: string }
  | {
      readonly status: "interrupted";
      readonly client: ClientIndex;
      readonly handlerNotified: boolean;
    }
  | { readonly status: "client-error"; readonly client: ClientIndex };

export type ReverseOutcome =
  | { readonly status: "unused" }
  | { readonly status: "ok"; readonly slot: ReverseSlot; readonly seq: number }
  | { readonly status: "worker-error"; readonly code: string }
  | { readonly status: "client-error" };

export interface PanelChannelOutcome {
  readonly received: ReadonlyArray<number>;
  readonly closedCount: number;
}

export interface IpcProtocolOracleObservation {
  readonly forward: Readonly<{ [slot in ForwardSlot]: ForwardOutcome }>;
  readonly reverse: Readonly<{ [slot in ReverseSlot]: ReverseOutcome }>;
  readonly panel: Readonly<{ [key in PanelKey]: PanelChannelOutcome }>;
  readonly panelSendClosedCount: number;
  readonly maxWireFrameBytes: number;
  readonly pingOrPongCount: number;
  readonly sendAttemptsDuringCloseWait: number;
}

const OVERSIZE_BODY = "x".repeat(FRAME_CAP + 64);

const ForwardRpcs = RpcGroup.make(
  Rpc.make("Hold", {
    payload: {
      client: Schema.Number,
      slot: Schema.Number,
      seq: Schema.Number,
      refuse: Schema.Boolean,
    },
    success: Schema.Struct({
      client: Schema.Number,
      slot: Schema.Number,
      seq: Schema.Number,
    }),
    error: ObuWorkerError,
  }),
  Rpc.make("Big", {
    payload: { oversize: Schema.Boolean, tag: Schema.Number },
    success: Schema.String,
    error: ObuWorkerError,
  }),
);

const ReverseRpcs = RpcGroup.make(
  Rpc.make("RevHold", {
    payload: {
      slot: Schema.Number,
      seq: Schema.Number,
      fail: Schema.Boolean,
    },
    success: Schema.Struct({
      slot: Schema.Number,
      seq: Schema.Number,
    }),
    error: ObuWorkerError,
  }),
);

interface LiveForward {
  readonly client: ClientIndex;
  readonly slot: ForwardSlot;
  readonly fiber: Fiber.Fiber<
    { readonly client: number; readonly slot: number; readonly seq: number },
    ObuWorkerError | RpcClientError
  >;
  readonly gate: Deferred.Deferred<void>;
  readonly interrupted: Deferred.Deferred<void>;
  settled: ForwardOutcome | undefined;
}

interface LiveReverse {
  readonly slot: ReverseSlot;
  readonly fiber: Fiber.Fiber<
    { readonly slot: number; readonly seq: number },
    ObuWorkerError | RpcClientError
  >;
  readonly gate: Deferred.Deferred<void>;
  settled: ReverseOutcome | undefined;
}

const panelKey = (direction: PanelDirection, attachId: PanelAttachId): PanelKey =>
  `${direction}:${attachId}`;

// Untraced: flushes the inMemoryIpc Promise microtask queue without wall-clock delays.
const flushMicrotasks = Effect.fnUntraced(function* () {
  yield* Effect.promise(() => Promise.resolve());
  yield* Effect.promise(() => Promise.resolve());
  yield* Effect.yieldNow;
});

const decodeForwardExit = (
  client: ClientIndex,
  exit: Exit.Exit<
    { readonly client: number; readonly slot: number; readonly seq: number },
    ObuWorkerError | RpcClientError
  >,
): ForwardOutcome => {
  if (Exit.isSuccess(exit)) {
    return {
      status: "ok",
      client: exit.value.client as ClientIndex,
      slot: exit.value.slot as ForwardSlot,
      seq: exit.value.seq,
    };
  }
  const fail = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (fail === undefined) {
    return { status: "interrupted", client, handlerNotified: true };
  }
  if (fail.error._tag === "ObuWorkerError") {
    return { status: "worker-error", client, code: fail.error.code };
  }
  return { status: "client-error", client };
};

const decodeReverseExit = (
  exit: Exit.Exit<{ readonly slot: number; readonly seq: number }, ObuWorkerError | RpcClientError>,
): ReverseOutcome => {
  if (Exit.isSuccess(exit)) {
    return { status: "ok", slot: exit.value.slot as ReverseSlot, seq: exit.value.seq };
  }
  const fail = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (fail !== undefined && fail.error._tag === "ObuWorkerError") {
    return { status: "worker-error", code: fail.error.code };
  }
  return { status: "client-error" };
};

const runHistory = Effect.fn("IpcProtocolOracle.runHistory")(function* (history: History) {
  const scope = yield* Scope.make();
  const pair = makeIpcPair();

  let maxWireFrameBytes = 0;
  let pingOrPongCount = 0;
  let measuringCloseWait = false;
  let sendAttemptsDuringCloseWait = 0;

  const instrumentPort = (port: IpcPort): IpcPort => ({
    send: (envelope: Envelope) => {
      if (measuringCloseWait) sendAttemptsDuringCloseWait += 1;
      if (envelope.c !== "p" && (envelope.m._tag === "Ping" || envelope.m._tag === "Pong")) {
        pingOrPongCount += 1;
      }
      const bytes = encodedSize(envelope);
      if (bytes > maxWireFrameBytes) maxWireFrameBytes = bytes;
      return port.send(envelope);
    },
    listen: (listener) => port.listen(listener),
  });

  const serverLink = yield* makeLink(instrumentPort(pair.server)).pipe(Scope.provide(scope));
  const workerLink = yield* makeLink(instrumentPort(pair.worker)).pipe(Scope.provide(scope));

  const forwardStarted = new Map<ForwardSlot, Deferred.Deferred<void>>();
  const forwardGates = new Map<ForwardSlot, Deferred.Deferred<void>>();
  const forwardInterrupts = new Map<ForwardSlot, Deferred.Deferred<void>>();
  const reverseStarted = new Map<ReverseSlot, Deferred.Deferred<void>>();
  const reverseGates = new Map<ReverseSlot, Deferred.Deferred<void>>();

  // Forward RPC server on workerLink ("f") with Big capped at FRAME_CAP.
  const workerForwardServerProtocol = yield* makeServerProtocol(workerLink, "f", {
    capped: new Set(["Big"]),
  }).pipe(Scope.provide(scope));
  yield* RpcServer.make(ForwardRpcs).pipe(
    Effect.provide(
      ForwardRpcs.toLayer({
        // Untraced: oracle RPC handler gated by per-slot Deferreds.
        Hold: Effect.fnUntraced(function* ({
          client,
          slot,
          seq,
          refuse,
        }: {
          readonly client: number;
          readonly slot: number;
          readonly seq: number;
          readonly refuse: boolean;
        }) {
          const typedSlot = slot as ForwardSlot;
          const started = forwardStarted.get(typedSlot);
          const gate = forwardGates.get(typedSlot);
          const interrupted = forwardInterrupts.get(typedSlot);
          if (started !== undefined) yield* Deferred.succeed(started, undefined);
          if (gate !== undefined) {
            yield* Deferred.await(gate).pipe(
              Effect.onInterrupt(() =>
                interrupted === undefined ? Effect.void : Deferred.succeed(interrupted, undefined),
              ),
            );
          }
          if (refuse) {
            return yield* new ObuWorkerError({
              code: "COVERED",
              message: "refused by handler",
              dispatched: "no",
            });
          }
          return { client, slot, seq };
        }),
        Big: ({ oversize, tag }) => Effect.succeed(oversize ? OVERSIZE_BODY : `ok-${tag}`),
      }),
    ),
    Effect.provideService(RpcServer.Protocol, workerForwardServerProtocol),
    Scope.provide(scope),
    Effect.forkIn(scope),
  );

  // Two distinct RpcClients sharing one client protocol on "f" to test requestId -> clientId routing.
  const serverForwardClientProtocol = yield* makeClientProtocol(serverLink, "f").pipe(
    Scope.provide(scope),
  );
  const client0 = yield* RpcClient.make(ForwardRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, serverForwardClientProtocol),
    Scope.provide(scope),
  );
  const client1 = yield* RpcClient.make(ForwardRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, serverForwardClientProtocol),
    Scope.provide(scope),
  );
  const forwardClients = [client0, client1] as const;

  // Reverse RPC server on serverLink ("r") called by workerLink.
  const serverReverseServerProtocol = yield* makeServerProtocol(serverLink, "r").pipe(
    Scope.provide(scope),
  );
  yield* RpcServer.make(ReverseRpcs).pipe(
    Effect.provide(
      ReverseRpcs.toLayer({
        // Untraced: oracle reverse RPC handler gated by per-slot Deferreds.
        RevHold: Effect.fnUntraced(function* ({
          slot,
          seq,
          fail,
        }: {
          readonly slot: number;
          readonly seq: number;
          readonly fail: boolean;
        }) {
          const typedSlot = slot as ReverseSlot;
          const started = reverseStarted.get(typedSlot);
          const gate = reverseGates.get(typedSlot);
          if (started !== undefined) yield* Deferred.succeed(started, undefined);
          if (gate !== undefined) yield* Deferred.await(gate);
          if (fail) {
            return yield* new ObuWorkerError({
              code: "PANEL_DENIED",
              message: "reverse call refused",
              dispatched: "no",
            });
          }
          return { slot, seq };
        }),
      }),
    ),
    Effect.provideService(RpcServer.Protocol, serverReverseServerProtocol),
    Scope.provide(scope),
    Effect.forkIn(scope),
  );
  const workerReverseClientProtocol = yield* makeClientProtocol(workerLink, "r").pipe(
    Scope.provide(scope),
  );
  const reverseClient = yield* RpcClient.make(ReverseRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, workerReverseClientProtocol),
    Scope.provide(scope),
  );

  const forwardLive = new Map<ForwardSlot, LiveForward>();
  const forwardDirect = new Map<ForwardSlot, ForwardOutcome>();
  const reverseLive = new Map<ReverseSlot, LiveReverse>();
  const panelReceived: Record<PanelKey, Array<number>> = {
    "s2w:1": [],
    "s2w:2": [],
    "w2s:1": [],
    "w2s:2": [],
  };
  const panelClosedCount: Record<PanelKey, number> = {
    "s2w:1": 0,
    "s2w:2": 0,
    "w2s:1": 0,
    "w2s:2": 0,
  };
  const panelScopes = new Map<PanelKey, Scope.Closeable>();
  const panelEverListened = new Set<PanelKey>();

  let portClosed = false;
  let seqCounter = 0;
  let panelSendClosedCount = 0;

  // Untraced: awaits and records the outcome of a held forward call.
  const collectForward = Effect.fnUntraced(function* (entry: LiveForward) {
    if (entry.settled !== undefined) return;
    const exit = yield* Fiber.await(entry.fiber);
    entry.settled = decodeForwardExit(entry.client, exit);
  });

  // Untraced: awaits and records the outcome of a held reverse call.
  const collectReverse = Effect.fnUntraced(function* (entry: LiveReverse) {
    if (entry.settled !== undefined) return;
    const exit = yield* Fiber.await(entry.fiber);
    entry.settled = decodeReverseExit(exit);
  });

  // Untraced: runs one step of the bidirectional IPC oracle history.
  const applyStep = Effect.fnUntraced(function* (step: Step) {
    switch (step.op) {
      case "forwardStart": {
        if (forwardLive.has(step.slot) || forwardDirect.has(step.slot)) break;
        seqCounter += 1;
        const seq = seqCounter;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        forwardStarted.set(step.slot, started);
        forwardGates.set(step.slot, gate);
        forwardInterrupts.set(step.slot, interrupted);

        const fiber = yield* forwardClients[step.client]
          .Hold({ client: step.client, slot: step.slot, seq, refuse: step.refuse })
          .pipe(Effect.forkChild);
        const entry: LiveForward = {
          client: step.client,
          slot: step.slot,
          fiber,
          gate,
          interrupted,
          settled: undefined,
        };
        forwardLive.set(step.slot, entry);
        if (portClosed) {
          yield* collectForward(entry);
        } else {
          yield* Deferred.await(started);
        }
        break;
      }
      case "forwardRelease": {
        const entry = forwardLive.get(step.slot);
        if (entry === undefined || entry.settled !== undefined || portClosed) break;
        yield* Deferred.succeed(entry.gate, undefined);
        yield* collectForward(entry);
        break;
      }
      case "forwardInterrupt": {
        const entry = forwardLive.get(step.slot);
        if (entry === undefined || entry.settled !== undefined || portClosed) break;
        yield* Fiber.interrupt(entry.fiber);
        yield* Deferred.await(entry.interrupted);
        entry.settled = { status: "interrupted", client: entry.client, handlerNotified: true };
        break;
      }
      case "forwardBig": {
        if (forwardLive.has(step.slot) || forwardDirect.has(step.slot)) break;
        const res = yield* Effect.result(
          forwardClients[step.client].Big({ oversize: step.oversize, tag: step.slot }),
        );
        if (Result.isSuccess(res)) {
          forwardDirect.set(step.slot, {
            status: "big-ok",
            client: step.client,
            value: res.success,
          });
        } else if (res.failure._tag === "ObuWorkerError") {
          forwardDirect.set(step.slot, {
            status: "worker-error",
            client: step.client,
            code: res.failure.code,
          });
        } else {
          forwardDirect.set(step.slot, { status: "client-error", client: step.client });
        }
        break;
      }
      case "reverseStart": {
        if (reverseLive.has(step.slot)) break;
        seqCounter += 1;
        const seq = seqCounter;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        reverseStarted.set(step.slot, started);
        reverseGates.set(step.slot, gate);

        const fiber = yield* reverseClient
          .RevHold({ slot: step.slot, seq, fail: step.fail })
          .pipe(Effect.forkChild);
        const entry: LiveReverse = {
          slot: step.slot,
          fiber,
          gate,
          settled: undefined,
        };
        reverseLive.set(step.slot, entry);
        if (portClosed) {
          yield* collectReverse(entry);
        } else {
          yield* Deferred.await(started);
        }
        break;
      }
      case "reverseRelease": {
        const entry = reverseLive.get(step.slot);
        if (entry === undefined || entry.settled !== undefined || portClosed) break;
        yield* Deferred.succeed(entry.gate, undefined);
        yield* collectReverse(entry);
        break;
      }
      case "panelListen": {
        const key = panelKey(step.direction, step.attachId);
        if (panelScopes.has(key) || panelEverListened.has(key)) break;
        yield* flushMicrotasks();
        const subScope = yield* Scope.make();
        const receiverLink = step.direction === "s2w" ? workerLink : serverLink;
        panelEverListened.add(key);
        panelScopes.set(key, subScope);
        yield* receiverLink
          .listenPanel(step.attachId, {
            message: (frame: CdpFrame) => {
              if (frame.id !== undefined) panelReceived[key].push(frame.id);
            },
            close: () => {
              panelClosedCount[key] += 1;
            },
          })
          .pipe(Scope.provide(subScope));
        break;
      }
      case "panelUnlisten": {
        const key = panelKey(step.direction, step.attachId);
        const subScope = panelScopes.get(key);
        if (subScope === undefined) break;
        yield* flushMicrotasks();
        panelScopes.delete(key);
        yield* Scope.close(subScope, Exit.void);
        break;
      }
      case "panelSend": {
        const senderLink = step.direction === "s2w" ? serverLink : workerLink;
        const sent = yield* Effect.result(
          senderLink.send({
            c: "p",
            a: step.attachId,
            f: { id: step.seq, method: "Panel.frame", params: { seq: step.seq } },
          }),
        );
        if (Result.isFailure(sent)) {
          panelSendClosedCount += 1;
        } else {
          yield* flushMicrotasks();
        }
        break;
      }
      case "closePort": {
        if (portClosed) break;
        yield* flushMicrotasks();
        portClosed = true;
        pair.close();
        yield* flushMicrotasks();
        for (const entry of forwardLive.values()) {
          if (entry.settled === undefined) yield* collectForward(entry);
        }
        for (const entry of reverseLive.values()) {
          if (entry.settled === undefined) yield* collectReverse(entry);
        }
        yield* flushMicrotasks();
        // Verify zero reconnect spin or keepalive pings after port close as virtual time advances.
        measuringCloseWait = true;
        yield* TestClock.adjust(Duration.seconds(60));
        yield* flushMicrotasks();
        measuringCloseWait = false;
        break;
      }
    }
  });

  for (const step of history.steps) {
    yield* applyStep(step);
  }

  // Release any still-held calls so every fiber settles cleanly before closing scopes.
  if (!portClosed) {
    for (const entry of forwardLive.values()) {
      if (entry.settled === undefined) {
        yield* Deferred.succeed(entry.gate, undefined);
        yield* collectForward(entry);
      }
    }
    for (const entry of reverseLive.values()) {
      if (entry.settled === undefined) {
        yield* Deferred.succeed(entry.gate, undefined);
        yield* collectReverse(entry);
      }
    }
  }
  for (const subScope of panelScopes.values()) {
    yield* Scope.close(subScope, Exit.void);
  }
  panelScopes.clear();
  yield* Scope.close(scope, Exit.void);

  const forwardOutcome = (slot: ForwardSlot): ForwardOutcome =>
    forwardDirect.get(slot) ?? forwardLive.get(slot)?.settled ?? { status: "unused" };
  const reverseOutcome = (slot: ReverseSlot): ReverseOutcome =>
    reverseLive.get(slot)?.settled ?? { status: "unused" };

  return {
    forward: { 0: forwardOutcome(0), 1: forwardOutcome(1), 2: forwardOutcome(2) },
    reverse: { 0: reverseOutcome(0), 1: reverseOutcome(1) },
    panel: {
      "s2w:1": { received: panelReceived["s2w:1"], closedCount: panelClosedCount["s2w:1"] },
      "s2w:2": { received: panelReceived["s2w:2"], closedCount: panelClosedCount["s2w:2"] },
      "w2s:1": { received: panelReceived["w2s:1"], closedCount: panelClosedCount["w2s:1"] },
      "w2s:2": { received: panelReceived["w2s:2"], closedCount: panelClosedCount["w2s:2"] },
    },
    panelSendClosedCount,
    maxWireFrameBytes,
    pingOrPongCount,
    sendAttemptsDuringCloseWait,
  } satisfies IpcProtocolOracleObservation;
}, Effect.provide(TestClock.layer()));

/** Runs one bidirectional IPC mux history over in-memory IpcPorts. */
export const runIpcProtocolHistory = (history: History): Promise<IpcProtocolOracleObservation> =>
  Effect.runPromise(runHistory(history));
