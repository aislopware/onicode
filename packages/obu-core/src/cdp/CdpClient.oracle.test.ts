// Stateful DST oracle for CdpClient + CdpSession + EventBus: proves out-of-order reply matching,
// pending slot cleanup on cancel/timeout/drop, dispatched preservation, ring-buffer lag reporting,
// and buffered child event delivery before Target.detachedFromTarget stream end.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  CHILD_SESSION_ID,
  type CdpOracleObservation,
  type CommandOutcome,
  type History,
  SLOTS,
  type Slot,
  type Step,
  runCdpClientHistory,
} from "./cdpClientOracleDriver.ts";
import { EVENT_BUS_CAPACITY } from "./EventBus.ts";

interface ModelCommand {
  launched: boolean;
  crossedTransport: boolean;
  sessionId: string | undefined;
  deadline: number;
  settled: CommandOutcome | undefined;
}

interface ModelEvent {
  readonly sessionId: string | undefined;
  readonly label: string;
  readonly isChildDetach: boolean;
}

interface ModelSub {
  queue: Array<ModelEvent>;
  lagged: boolean;
  ended: boolean;
}

interface Expected {
  readonly observation: CdpOracleObservation;
  readonly reached: ReadonlySet<string>;
}

const BURST_EVENT: ModelEvent = {
  sessionId: "other-99",
  label: "Burst.tick",
  isChildDetach: false,
};

const referenceModel = (history: History): Expected => {
  const cmds: { [slot in Slot]: ModelCommand } = {
    0: {
      launched: false,
      crossedTransport: false,
      sessionId: undefined,
      deadline: 0,
      settled: undefined,
    },
    1: {
      launched: false,
      crossedTransport: false,
      sessionId: undefined,
      deadline: 0,
      settled: undefined,
    },
    2: {
      launched: false,
      crossedTransport: false,
      sessionId: undefined,
      deadline: 0,
      settled: undefined,
    },
  };
  const rootSub: ModelSub = { queue: [], lagged: false, ended: false };
  const childSub: ModelSub = { queue: [], lagged: false, ended: false };
  const rootEvents: Array<string> = [];
  const childEvents: Array<string> = [];
  const pendingSnapshots: Array<number> = [];
  const reached = new Set<string>();

  let transportClosed = false;
  let childDetached = false;
  let lateChildSubClosedImmediately: boolean | null = null;
  let now = 0;
  let lagCount = 0;
  let shrunkCount = 0;
  let sentCount = 0;

  const pendingCount = () =>
    SLOTS.filter((slot) => cmds[slot].launched && cmds[slot].settled === undefined).length;

  const publishOne = (sub: ModelSub, event: ModelEvent) => {
    if (!sub.lagged && sub.queue.length >= EVENT_BUS_CAPACITY) {
      sub.lagged = true;
      lagCount += 1;
      reached.add("burst-ring-overflow");
    }
    if (sub.queue.length >= EVENT_BUS_CAPACITY) sub.queue.shift();
    sub.queue.push(event);
  };

  const publishBurst = (sub: ModelSub, count: number) => {
    if (count <= 0) return;
    if (!sub.lagged && sub.queue.length + count > EVENT_BUS_CAPACITY) {
      sub.lagged = true;
      lagCount += 1;
      reached.add("burst-ring-overflow");
    }
    if (count >= EVENT_BUS_CAPACITY) {
      sub.queue = Array.from({ length: EVENT_BUS_CAPACITY }, () => BURST_EVENT);
      return;
    }
    for (let i = 0; i < count; i += 1) sub.queue.push(BURST_EVENT);
    if (sub.queue.length > EVENT_BUS_CAPACITY) {
      sub.queue = sub.queue.slice(sub.queue.length - EVENT_BUS_CAPACITY);
    }
  };

  const drainRoot = () => {
    if (rootSub.lagged) {
      rootSub.lagged = false;
      rootEvents.push("Lagged");
    }
    for (const ev of rootSub.queue) {
      if (ev.sessionId === undefined) rootEvents.push(ev.label);
    }
    rootSub.queue = [];
  };

  const drainChild = () => {
    if (childSub.ended) return;
    let deliveredBeforeDetach = 0;
    if (childSub.lagged) {
      childSub.lagged = false;
      if (childDetached) {
        childSub.ended = true;
        reached.add("detach-after-lag");
        return;
      }
      childEvents.push("Lagged");
    }
    for (let idx = 0; idx < childSub.queue.length; idx += 1) {
      const ev = childSub.queue[idx]!;
      if (ev.sessionId === CHILD_SESSION_ID) {
        childEvents.push(ev.label);
        deliveredBeforeDetach += 1;
        reached.add("event-filtered-child");
      } else if (ev.isChildDetach) {
        childSub.ended = true;
        childSub.queue = childSub.queue.slice(idx + 1);
        if (deliveredBeforeDetach > 0) reached.add("detach-drains-buffered-before-close");
        return;
      }
    }
    childSub.queue = [];
  };

  for (const step of history.steps) {
    switch (step.op) {
      case "sendCommand": {
        const cmd = cmds[step.slot];
        if (cmd.launched) break;
        cmd.launched = true;
        cmd.sessionId = step.target === "root" ? undefined : CHILD_SESSION_ID;
        cmd.deadline = now + step.timeoutMs;
        if (transportClosed) {
          cmd.crossedTransport = false;
          cmd.settled = { status: "closed", workerCode: "BROWSER_CLOSED", dispatched: "no" };
          reached.add("send-after-drop-not-dispatched");
        } else {
          cmd.crossedTransport = true;
          sentCount += 1;
        }
        break;
      }
      case "deliverReply": {
        const cmd = cmds[step.slot];
        if (!cmd.launched || !cmd.crossedTransport || transportClosed) break;
        if (cmd.settled !== undefined) {
          reached.add("late-reply-ignored");
          break;
        }
        const earlierPending = SLOTS.some(
          (other) => other < step.slot && cmds[other].launched && cmds[other].settled === undefined,
        );
        if (earlierPending) reached.add("reply-out-of-order");
        if (step.outcome === "ok") {
          cmd.settled = {
            status: "ok",
            slot: step.slot,
            sessionId: cmd.sessionId ?? null,
          };
          reached.add("reply-ok");
        } else {
          cmd.settled = {
            status: "error",
            code: -32000,
            workerCode: "PANEL_CONTROL",
            dispatched: "unknown",
          };
          reached.add("reply-error");
        }
        break;
      }
      case "deliverEvent": {
        if (transportClosed) break;
        if (step.oversized) {
          shrunkCount += 1;
          reached.add("event-oversized-shrunk");
        }
        const sessionId =
          step.target === "root"
            ? undefined
            : step.target === "child"
              ? CHILD_SESSION_ID
              : "other-99";
        const event: ModelEvent = {
          sessionId,
          label: `Evt.msg:${step.seq}`,
          isChildDetach: false,
        };
        publishOne(rootSub, event);
        publishOne(childSub, event);
        break;
      }
      case "burstEvents": {
        if (transportClosed) break;
        publishBurst(rootSub, step.count);
        publishBurst(childSub, step.count);
        break;
      }
      case "drainEvents": {
        drainRoot();
        drainChild();
        break;
      }
      case "detachChildTarget": {
        if (transportClosed) break;
        childDetached = true;
        if (lateChildSubClosedImmediately === null) lateChildSubClosedImmediately = true;
        const detachEvent: ModelEvent = {
          sessionId: undefined,
          label: `Target.detachedFromTarget:${CHILD_SESSION_ID}`,
          isChildDetach: true,
        };
        publishOne(rootSub, detachEvent);
        publishOne(childSub, detachEvent);
        break;
      }
      case "cancelPendingCommand": {
        const cmd = cmds[step.slot];
        if (cmd.launched && cmd.settled === undefined) {
          cmd.settled = { status: "cancelled", dispatched: "unknown" };
          reached.add("command-cancelled");
        }
        break;
      }
      case "advanceClock": {
        now += step.ms;
        for (const slot of SLOTS) {
          const cmd = cmds[slot];
          if (cmd.launched && cmd.settled === undefined && cmd.deadline <= now) {
            cmd.settled = { status: "timeout", dispatched: "unknown" };
            reached.add("command-timeout");
          }
        }
        break;
      }
      case "dropTransport": {
        if (!transportClosed) {
          transportClosed = true;
          for (const slot of SLOTS) {
            const cmd = cmds[slot];
            if (cmd.launched && cmd.settled === undefined) {
              cmd.settled = {
                status: "closed",
                workerCode: "BROWSER_CLOSED",
                dispatched: "unknown",
              };
              reached.add("drop-transport-fails-pending");
            }
          }
        }
        break;
      }
    }
    pendingSnapshots.push(pendingCount());
  }

  // Teardown drops the transport if still open and drains buffered events to CdpClosed.
  if (!transportClosed) {
    transportClosed = true;
    for (const slot of SLOTS) {
      const cmd = cmds[slot];
      if (cmd.launched && cmd.settled === undefined) {
        cmd.settled = { status: "closed", workerCode: "BROWSER_CLOSED", dispatched: "unknown" };
      }
    }
  }
  drainRoot();
  drainChild();

  const outcomeOf = (slot: Slot): CommandOutcome =>
    cmds[slot].launched ? cmds[slot].settled! : { status: "unused" };

  return {
    observation: {
      commands: { 0: outcomeOf(0), 1: outcomeOf(1), 2: outcomeOf(2) },
      rootEvents,
      childEvents,
      rootEndedWithClosed: true,
      childEndedWithClosed: true,
      lateChildSubClosedImmediately,
      pendingSnapshots,
      stats: {
        pendingAtEnd: 0,
        lagged: lagCount,
        shrunk: shrunkCount,
      },
      sentCount,
    },
    reached,
  };
};

const slotArb = fc.constantFrom<Slot>(...SLOTS);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("sendCommand" as const),
      slot: slotArb,
      target: fc.constantFrom("root" as const, "child" as const),
      timeoutMs: fc.constantFrom(100, 200, 300, 500, 600),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("deliverReply" as const),
      slot: slotArb,
      outcome: fc.constantFrom("ok" as const, "error" as const),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("deliverEvent" as const),
      target: fc.constantFrom("root" as const, "child" as const, "other" as const),
      seq: fc.integer({ min: 1, max: 999 }),
      oversized: fc.constant(false),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("deliverEvent" as const),
      target: fc.constantFrom("root" as const, "child" as const),
      seq: fc.integer({ min: 1, max: 999 }),
      oversized: fc.constant(true),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("burstEvents" as const),
      count: fc.constantFrom(4, EVENT_BUS_CAPACITY + 1),
    }),
  },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("drainEvents" as const) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("detachChildTarget" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({ op: fc.constant("cancelPendingCommand" as const), slot: slotArb }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("advanceClock" as const),
      ms: fc.constantFrom(100, 200, 300, 500, 600),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("dropTransport" as const) }) },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 14 }),
});

oracleProperty({
  id: "obu-core.cdp-client.multiplexer",
  owns: [
    "src/cdp/CdpClient.ts#make",
    "src/cdp/CdpSession.ts#CdpSession",
    "src/cdp/EventBus.ts#makeEventBus",
  ],
  law: {
    statement:
      "For every interleaving of root/child commands, out-of-order replies, cancellations, timeouts, filtered/oversized events, ring-buffer overflow bursts, child target detaches, and transport drops: replies correlate strictly to their pending command, cancelled/timed-out/dropped commands release their pending slots with zero hung calls, dispatched state is preserved across pre-drop vs post-drop failures, ring overflow increments cdpLagged and surfaces Lagged, and child sessions deliver buffered events prior to Target.detachedFromTarget before ending with CdpClosed.",
    authority: "packages/obu-core/src/cdp/CdpClient.ts, CdpSession.ts, and EventBus.ts",
    limits: "Three command slots over one root session and one child session with TestClock.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 45,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      "reply-ok",
      "reply-error",
      "reply-out-of-order",
      "command-timeout",
      "command-cancelled",
      "late-reply-ignored",
      "event-filtered-child",
      "event-oversized-shrunk",
      "burst-ring-overflow",
      "detach-drains-buffered-before-close",
      "detach-after-lag",
      "drop-transport-fails-pending",
      "send-after-drop-not-dispatched",
    ],
    constructed: [
      {
        name: "out-of-order-replies-cancel-and-timeout",
        enters: [
          "reply-ok",
          "reply-out-of-order",
          "command-cancelled",
          "late-reply-ignored",
          "command-timeout",
        ],
        build: (): History => ({
          steps: [
            { op: "sendCommand", slot: 0, target: "root", timeoutMs: 500 },
            { op: "sendCommand", slot: 1, target: "child", timeoutMs: 500 },
            { op: "sendCommand", slot: 2, target: "root", timeoutMs: 200 },
            { op: "deliverReply", slot: 1, outcome: "ok" },
            { op: "cancelPendingCommand", slot: 0 },
            { op: "deliverReply", slot: 0, outcome: "error" },
            { op: "advanceClock", ms: 200 },
            { op: "deliverReply", slot: 2, outcome: "ok" },
          ],
        }),
      },
      {
        name: "error-reply-and-drop-transport-dispatched",
        enters: ["reply-error", "drop-transport-fails-pending", "send-after-drop-not-dispatched"],
        build: (): History => ({
          steps: [
            { op: "sendCommand", slot: 0, target: "root", timeoutMs: 500 },
            { op: "sendCommand", slot: 1, target: "child", timeoutMs: 500 },
            { op: "deliverReply", slot: 0, outcome: "error" },
            { op: "dropTransport" },
            { op: "sendCommand", slot: 2, target: "root", timeoutMs: 500 },
          ],
        }),
      },
      {
        name: "buffered-child-events-before-detach-and-shrink",
        enters: [
          "event-filtered-child",
          "event-oversized-shrunk",
          "detach-drains-buffered-before-close",
        ],
        build: (): History => ({
          steps: [
            { op: "deliverEvent", target: "other", seq: 1, oversized: false },
            { op: "deliverEvent", target: "child", seq: 2, oversized: true },
            { op: "deliverEvent", target: "root", seq: 3, oversized: false },
            { op: "detachChildTarget" },
            { op: "deliverEvent", target: "child", seq: 4, oversized: false },
            { op: "drainEvents" },
          ],
        }),
      },
      {
        name: "ring-overflow-lag-and-detach-after-lag",
        enters: ["burst-ring-overflow", "detach-after-lag"],
        build: (): History => ({
          steps: [
            { op: "deliverEvent", target: "child", seq: 10, oversized: false },
            { op: "burstEvents", count: EVENT_BUS_CAPACITY + 1 },
            { op: "detachChildTarget" },
            { op: "drainEvents" },
          ],
        }),
      },
    ],
  },
  model: (history) => referenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      observe("cdp", await runCdpClientHistory(history));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `cdp client history threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "cdp")?.value as
      | CdpOracleObservation
      | undefined;
    if (actual === undefined) {
      return violation("cdp", "missing cdp observation", "observation-present");
    }
    const exp = expected.observation;
    return (
      differs(
        "cdp",
        "zero-hung-pending",
        actual.stats.pendingAtEnd,
        0,
        "pending commands remained after transport drop",
      ) ??
      differs(
        "cdp",
        "pending-accounting",
        actual.pendingSnapshots,
        exp.pendingSnapshots,
        "pending slot accounting diverged across steps",
      ) ??
      differs(
        "cdp",
        "command-outcomes-and-dispatched",
        actual.commands,
        exp.commands,
        "command outcomes or dispatched state diverged from reference model",
      ) ??
      differs(
        "cdp",
        "child-detach-stream-order",
        actual.childEvents,
        exp.childEvents,
        "child session event delivery or detach boundary diverged",
      ) ??
      differs(
        "cdp",
        "root-events",
        actual.rootEvents,
        exp.rootEvents,
        "root session event filtering diverged",
      ) ??
      differs(
        "cdp",
        "lag-and-shrink-stats",
        {
          stats: actual.stats,
          sentCount: actual.sentCount,
          rootEndedWithClosed: actual.rootEndedWithClosed,
          childEndedWithClosed: actual.childEndedWithClosed,
          lateChildSubClosedImmediately: actual.lateChildSubClosedImmediately,
        },
        {
          stats: exp.stats,
          sentCount: exp.sentCount,
          rootEndedWithClosed: exp.rootEndedWithClosed,
          childEndedWithClosed: exp.childEndedWithClosed,
          lateChildSubClosedImmediately: exp.lateChildSubClosedImmediately,
        },
        "cdpLagged, shrunk, sentCount, or close semantics diverged",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-wrong-dispatched-after-drop",
      law: "command-outcomes-and-dispatched",
      history: { constructed: "error-reply-and-drop-transport-dispatched" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "cdp") return obs;
          const value = obs.value as CdpOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              commands: {
                ...value.commands,
                2: { status: "closed", workerCode: "BROWSER_CLOSED", dispatched: "unknown" },
              },
            },
          };
        }),
    },
    {
      name: "rejects-dropped-buffered-child-event-before-detach",
      law: "child-detach-stream-order",
      history: { constructed: "buffered-child-events-before-detach-and-shrink" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "cdp") return obs;
          const value = obs.value as CdpOracleObservation;
          return { ...obs, value: { ...value, childEvents: [] } };
        }),
    },
    {
      name: "rejects-missed-ring-overflow-lag-count",
      law: "lag-and-shrink-stats",
      history: { constructed: "ring-overflow-lag-and-detach-after-lag" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "cdp") return obs;
          const value = obs.value as CdpOracleObservation;
          return { ...obs, value: { ...value, stats: { ...value.stats, lagged: 0 } } };
        }),
    },
    {
      name: "rejects-leaked-pending-slot-on-cancel",
      law: "pending-accounting",
      history: { constructed: "out-of-order-replies-cancel-and-timeout" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "cdp") return obs;
          const value = obs.value as CdpOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              pendingSnapshots: value.pendingSnapshots.map((count, idx) =>
                idx === 4 ? count + 1 : count,
              ),
            },
          };
        }),
    },
  ],
});
