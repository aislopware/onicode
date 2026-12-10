// Driver for CdpClient.oracle.test.ts: drives the real CdpClient, EventBus and root/child
// CdpSessions over a controllable fake CdpTransport under TestClock.
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import type { CdpFrame } from "../rpc/ipcEnvelope.ts";
import * as CdpClient from "./CdpClient.ts";
import { CdpSession } from "./CdpSession.ts";
import { CdpClosed, type CdpFailure, toObuWorkerError } from "./errors.ts";
import { Lagged } from "./EventBus.ts";
import { type JsonObject, numberAt, stringAt } from "./json.ts";
import { MAX_EVENT_BYTES } from "./shrinkEvent.ts";
import type { CdpTransport, CdpTransportSink } from "./transports/CdpTransport.ts";

export const SLOTS = [0, 1, 2] as const;
export type Slot = (typeof SLOTS)[number];
export const CHILD_SESSION_ID = "child-1";
const OTHER_SESSION_ID = "other-99";
const OVERSIZED_BLOB = "A".repeat(MAX_EVENT_BYTES + 2048);

export type Step =
  | {
      readonly op: "sendCommand";
      readonly slot: Slot;
      readonly target: "root" | "child";
      readonly timeoutMs: number;
    }
  | { readonly op: "deliverReply"; readonly slot: Slot; readonly outcome: "ok" | "error" }
  | {
      readonly op: "deliverEvent";
      readonly target: "root" | "child" | "other";
      readonly seq: number;
      readonly oversized: boolean;
    }
  | { readonly op: "burstEvents"; readonly count: number }
  | { readonly op: "drainEvents" }
  | { readonly op: "detachChildTarget" }
  | { readonly op: "cancelPendingCommand"; readonly slot: Slot }
  | { readonly op: "advanceClock"; readonly ms: number }
  | { readonly op: "dropTransport" };

export interface History {
  readonly steps: ReadonlyArray<Step>;
}

export type CommandOutcome =
  | { readonly status: "unused" }
  | { readonly status: "ok"; readonly slot: Slot; readonly sessionId: string | null }
  | {
      readonly status: "error";
      readonly code: number;
      readonly workerCode: string;
      readonly dispatched: "unknown";
    }
  | { readonly status: "timeout"; readonly dispatched: "unknown" }
  | { readonly status: "cancelled"; readonly dispatched: "unknown" }
  | {
      readonly status: "closed";
      readonly workerCode: string;
      readonly dispatched: "no" | "unknown";
    };

export interface CdpOracleObservation {
  readonly commands: Readonly<{ [slot in Slot]: CommandOutcome }>;
  readonly rootEvents: ReadonlyArray<string>;
  readonly childEvents: ReadonlyArray<string>;
  readonly rootEndedWithClosed: boolean;
  readonly childEndedWithClosed: boolean;
  readonly lateChildSubClosedImmediately: boolean | null;
  readonly pendingSnapshots: ReadonlyArray<number>;
  readonly stats: {
    readonly pendingAtEnd: number;
    readonly lagged: number;
    readonly shrunk: number;
  };
  readonly sentCount: number;
}

interface LiveCommand {
  readonly slot: Slot;
  readonly sessionId: string | undefined;
  readonly deadline: number;
  readonly fiber: Fiber.Fiber<JsonObject, CdpFailure>;
  frameId: number | undefined;
  settled: CommandOutcome | undefined;
}

const formatEvent = (event: CdpClient.CdpEvent | Lagged): string => {
  if (event === Lagged) return "Lagged";
  if (event.method === "Target.detachedFromTarget") {
    return `Target.detachedFromTarget:${stringAt(event.params, "sessionId") ?? ""}`;
  }
  const seq = numberAt(event.params, "seq");
  return `${event.method}:${seq === undefined ? "" : String(seq)}`;
};

const settleOutcome = (
  slot: Slot,
  sessionId: string | undefined,
  exit: Exit.Exit<JsonObject, CdpFailure>,
  crossedTransport: boolean,
): CommandOutcome => {
  if (Exit.isSuccess(exit)) {
    return {
      status: "ok",
      slot,
      sessionId: sessionId ?? null,
    };
  }
  const err = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (err === undefined) {
    return { status: "cancelled", dispatched: "unknown" };
  }
  const failure = err.error;
  if (failure._tag === "CdpError") {
    const mapped = toObuWorkerError(failure, "unknown");
    return {
      status: "error",
      code: failure.code,
      workerCode: mapped.code,
      dispatched: "unknown",
    };
  }
  if (failure._tag === "CdpTimeout") {
    return { status: "timeout", dispatched: "unknown" };
  }
  const dispatched = crossedTransport ? "unknown" : "no";
  const mapped = toObuWorkerError(failure, dispatched);
  return {
    status: "closed",
    workerCode: mapped.code,
    dispatched: mapped.dispatched,
  };
};

// Untraced: helper loop draining one session subscription to CdpClosed at teardown.
const drainToClosed = Effect.fnUntraced(function* (
  sub: { readonly recv: Effect.Effect<CdpClient.CdpEvent | Lagged, CdpClosed> },
  out: Array<string>,
) {
  while (true) {
    const res = yield* Effect.result(sub.recv);
    if (Result.isFailure(res)) return res.failure._tag === "CdpClosed";
    out.push(formatEvent(res.success));
  }
});

const runHistory = Effect.fn("CdpClientOracle.runHistory")(function* (history: History) {
  const scope = yield* Scope.make();
  let sink: CdpTransportSink | undefined;
  let transportClosed = false;
  let sentCount = 0;
  let pendingSendWaiter:
    | {
        readonly capture: (id: number) => void;
        readonly done: Deferred.Deferred<void>;
      }
    | undefined;

  const transport: CdpTransport = {
    send: (frame: CdpFrame) =>
      Effect.suspend(() => {
        if (transportClosed) return Effect.fail(new CdpClosed());
        sentCount += 1;
        const waiter = pendingSendWaiter;
        pendingSendWaiter = undefined;
        if (waiter !== undefined && frame.id !== undefined) {
          waiter.capture(frame.id);
          Deferred.doneUnsafe(waiter.done, Effect.void);
        }
        return Effect.void;
      }),
    start: (next) => {
      sink = next;
    },
  };

  const client = yield* CdpClient.make(transport).pipe(Scope.provide(scope));
  const rootSession = CdpSession.root(client);
  const childSession = CdpSession.child(client, CHILD_SESSION_ID);
  const rootSub = yield* rootSession.subscribe.pipe(Scope.provide(scope));
  const childSub = yield* childSession.subscribe.pipe(Scope.provide(scope));

  const commands = new Map<Slot, LiveCommand>();
  const rootEvents: Array<string> = [];
  const childEvents: Array<string> = [];
  const pendingSnapshots: Array<number> = [];
  let lateChildSubClosedImmediately: boolean | null = null;
  let now = 0;

  const drainPoll = () => {
    while (true) {
      const next = rootSub.poll();
      if (next === undefined) break;
      rootEvents.push(formatEvent(next));
    }
    while (true) {
      const next = childSub.poll();
      if (next === undefined) break;
      childEvents.push(formatEvent(next));
    }
  };

  // Untraced: collects a settled command fiber's outcome into its slot record.
  const collectCommand = Effect.fnUntraced(function* (cmd: LiveCommand) {
    if (cmd.settled !== undefined) return;
    const exit = yield* Fiber.await(cmd.fiber);
    cmd.settled = settleOutcome(cmd.slot, cmd.sessionId, exit, cmd.frameId !== undefined);
  });

  // Untraced: executes a single oracle history step against the live client and transport.
  const applyStep = Effect.fnUntraced(function* (step: Step) {
    switch (step.op) {
      case "sendCommand": {
        if (commands.has(step.slot)) break;
        const session = step.target === "root" ? rootSession : childSession;
        const sessionId = step.target === "root" ? undefined : CHILD_SESSION_ID;
        if (client.isClosed()) {
          const fiber = yield* session
            .send("Test.op", { slot: step.slot }, step.timeoutMs)
            .pipe(Effect.forkChild);
          const cmd: LiveCommand = {
            slot: step.slot,
            sessionId,
            deadline: now + step.timeoutMs,
            fiber,
            frameId: undefined,
            settled: undefined,
          };
          commands.set(step.slot, cmd);
          yield* collectCommand(cmd);
          break;
        }
        const sent = yield* Deferred.make<void>();
        let capturedId: number | undefined;
        pendingSendWaiter = {
          capture: (id) => {
            capturedId = id;
          },
          done: sent,
        };
        const fiber = yield* session
          .send("Test.op", { slot: step.slot }, step.timeoutMs)
          .pipe(Effect.forkChild);
        yield* Deferred.await(sent);
        // Let the timeoutOrElse sleep fiber register on TestClock before any TestClock.adjust.
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 8 }));
        commands.set(step.slot, {
          slot: step.slot,
          sessionId,
          deadline: now + step.timeoutMs,
          fiber,
          frameId: capturedId,
          settled: undefined,
        });
        break;
      }
      case "deliverReply": {
        const cmd = commands.get(step.slot);
        if (cmd === undefined || cmd.frameId === undefined || transportClosed) break;
        const wasPending = cmd.settled === undefined;
        if (step.outcome === "ok") {
          sink?.frame({
            id: cmd.frameId,
            result: { slot: step.slot, sessionId: cmd.sessionId ?? null },
          });
        } else {
          sink?.frame({
            id: cmd.frameId,
            error: {
              code: -32000,
              message: "command failed",
              data: { code: "PANEL_CONTROL" },
            },
          });
        }
        if (wasPending) yield* collectCommand(cmd);
        break;
      }
      case "deliverEvent": {
        if (transportClosed) break;
        const sessionId =
          step.target === "root"
            ? undefined
            : step.target === "child"
              ? CHILD_SESSION_ID
              : OTHER_SESSION_ID;
        const params: JsonObject = step.oversized
          ? { seq: step.seq, blob: OVERSIZED_BLOB }
          : { seq: step.seq };
        const frame =
          sessionId === undefined
            ? { method: "Evt.msg", params }
            : { method: "Evt.msg", params, sessionId };
        sink?.frame(frame, step.oversized ? undefined : "{}");
        break;
      }
      case "burstEvents": {
        if (transportClosed) break;
        for (let i = 0; i < step.count; i += 1) {
          sink?.frame({ method: "Burst.tick", params: { i }, sessionId: OTHER_SESSION_ID }, "{}");
        }
        break;
      }
      case "drainEvents": {
        drainPoll();
        break;
      }
      case "detachChildTarget": {
        if (transportClosed) break;
        sink?.frame(
          {
            method: "Target.detachedFromTarget",
            params: { sessionId: CHILD_SESSION_ID, targetId: "t-child" },
          },
          "{}",
        );
        if (lateChildSubClosedImmediately === null) {
          const lateResult = yield* Effect.scoped(
            Effect.flatMap(childSession.subscribe, (lateSub) => Effect.result(lateSub.recv)),
          );
          lateChildSubClosedImmediately =
            Result.isFailure(lateResult) && lateResult.failure._tag === "CdpClosed";
        }
        break;
      }
      case "cancelPendingCommand": {
        const cmd = commands.get(step.slot);
        if (cmd === undefined || cmd.settled !== undefined) break;
        yield* Fiber.interrupt(cmd.fiber);
        cmd.settled = { status: "cancelled", dispatched: "unknown" };
        break;
      }
      case "advanceClock": {
        now += step.ms;
        yield* TestClock.adjust(Duration.millis(step.ms));
        for (const cmd of commands.values()) {
          if (cmd.settled === undefined && cmd.deadline <= now) {
            yield* collectCommand(cmd);
          }
        }
        break;
      }
      case "dropTransport": {
        if (!transportClosed) {
          transportClosed = true;
          sink?.close();
        }
        for (const cmd of commands.values()) {
          if (cmd.settled === undefined) yield* collectCommand(cmd);
        }
        break;
      }
    }
  });

  for (const step of history.steps) {
    yield* applyStep(step);
    pendingSnapshots.push(client.stats().pending);
  }

  // Close the transport at teardown so any remaining in-flight commands and subscriptions settle cleanly.
  if (!transportClosed) {
    transportClosed = true;
    sink?.close();
  }
  for (const cmd of commands.values()) {
    if (cmd.settled === undefined) yield* collectCommand(cmd);
  }
  yield* client.closed;

  const rootEndedWithClosed = yield* drainToClosed(rootSub, rootEvents);
  const childEndedWithClosed = yield* drainToClosed(childSub, childEvents);
  const stats = client.stats();

  yield* Scope.close(scope, Exit.void);

  const outcomeOf = (slot: Slot): CommandOutcome =>
    commands.get(slot)?.settled ?? { status: "unused" };

  return {
    commands: { 0: outcomeOf(0), 1: outcomeOf(1), 2: outcomeOf(2) },
    rootEvents,
    childEvents,
    rootEndedWithClosed,
    childEndedWithClosed,
    lateChildSubClosedImmediately,
    pendingSnapshots,
    stats: {
      pendingAtEnd: stats.pending,
      lagged: stats.lagged,
      shrunk: stats.shrunk,
    },
    sentCount,
  } satisfies CdpOracleObservation;
}, Effect.provide(TestClock.layer()));

/** Runs one CDP client/session history against the real CdpClient + CdpSession + EventBus. */
export const runCdpClientHistory = (history: History): Promise<CdpOracleObservation> =>
  Effect.runPromise(runHistory(history));
