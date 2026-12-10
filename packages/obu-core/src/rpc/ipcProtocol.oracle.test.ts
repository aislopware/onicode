// Stateful bidirectional IPC mux oracle for makeLink + makeClientProtocol + makeServerProtocol:
// proves exact requestId -> clientId routing across multiple forward RpcClients, reverse RPCs on
// "r", FIFO panel CDP frames on "p" (early/live/ended), hard FRAME_CAP enforcement, and zero
// reconnect spin or pings on abrupt port close.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import { FRAME_CAP } from "./ipcEnvelope.ts";
import {
  type ClientIndex,
  FORWARD_SLOTS,
  type ForwardOutcome,
  type ForwardSlot,
  type History,
  type IpcProtocolOracleObservation,
  PANEL_KEYS,
  type PanelAttachId,
  type PanelChannelOutcome,
  type PanelDirection,
  type PanelKey,
  REVERSE_SLOTS,
  type ReverseOutcome,
  type ReverseSlot,
  type Step,
  runIpcProtocolHistory,
} from "./ipcProtocolOracleDriver.ts";

interface ModelForward {
  launched: boolean;
  client: ClientIndex;
  seq: number;
  refuse: boolean;
  settled: ForwardOutcome | undefined;
}

interface ModelReverse {
  launched: boolean;
  seq: number;
  fail: boolean;
  settled: ReverseOutcome | undefined;
}

interface ModelPanel {
  state: "never" | "listening" | "ended";
  early: Array<number>;
  received: Array<number>;
  closedCount: number;
}

interface Expected {
  readonly observation: Omit<IpcProtocolOracleObservation, "maxWireFrameBytes">;
  readonly reached: ReadonlySet<string>;
}

const panelKey = (direction: PanelDirection, attachId: PanelAttachId): PanelKey =>
  `${direction}:${attachId}`;

const referenceModel = (history: History): Expected => {
  const reached = new Set<string>();
  const forward: { [slot in ForwardSlot]: ModelForward } = {
    0: { launched: false, client: 0, seq: 0, refuse: false, settled: undefined },
    1: { launched: false, client: 0, seq: 0, refuse: false, settled: undefined },
    2: { launched: false, client: 0, seq: 0, refuse: false, settled: undefined },
  };
  const reverse: { [slot in ReverseSlot]: ModelReverse } = {
    0: { launched: false, seq: 0, fail: false, settled: undefined },
    1: { launched: false, seq: 0, fail: false, settled: undefined },
  };
  const panels: { [key in PanelKey]: ModelPanel } = {
    "s2w:1": { state: "never", early: [], received: [], closedCount: 0 },
    "s2w:2": { state: "never", early: [], received: [], closedCount: 0 },
    "w2s:1": { state: "never", early: [], received: [], closedCount: 0 },
    "w2s:2": { state: "never", early: [], received: [], closedCount: 0 },
  };

  let portClosed = false;
  let seqCounter = 0;
  let panelSendClosedCount = 0;

  const finishForward = (slot: ForwardSlot) => {
    const entry = forward[slot];
    if (!entry.launched || entry.settled !== undefined) return;
    if (entry.refuse) {
      entry.settled = { status: "worker-error", client: entry.client, code: "COVERED" };
      reached.add("forward-refuse-error");
    } else {
      entry.settled = { status: "ok", client: entry.client, slot, seq: entry.seq };
      reached.add(entry.client === 0 ? "forward-client0-ok" : "forward-client1-ok");
    }
  };

  const finishReverse = (slot: ReverseSlot) => {
    const entry = reverse[slot];
    if (!entry.launched || entry.settled !== undefined) return;
    if (entry.fail) {
      entry.settled = { status: "worker-error", code: "PANEL_DENIED" };
      reached.add("reverse-error");
    } else {
      entry.settled = { status: "ok", slot, seq: entry.seq };
      reached.add("reverse-ok");
    }
  };

  for (const step of history.steps) {
    switch (step.op) {
      case "forwardStart": {
        const entry = forward[step.slot];
        if (entry.launched) break;
        seqCounter += 1;
        entry.launched = true;
        entry.client = step.client;
        entry.seq = seqCounter;
        entry.refuse = step.refuse;
        if (portClosed) {
          entry.settled = { status: "client-error", client: step.client };
          reached.add("close-rejects-late-calls-and-panel");
        }
        break;
      }
      case "forwardRelease": {
        const entry = forward[step.slot];
        if (!entry.launched || entry.settled !== undefined || portClosed) break;
        const otherClientStillPending = FORWARD_SLOTS.some(
          (other) =>
            other !== step.slot &&
            forward[other].launched &&
            forward[other].settled === undefined &&
            forward[other].client !== entry.client &&
            forward[other].seq < entry.seq,
        );
        if (otherClientStillPending) reached.add("forward-interleaved-out-of-order");
        finishForward(step.slot);
        break;
      }
      case "forwardInterrupt": {
        const entry = forward[step.slot];
        if (!entry.launched || entry.settled !== undefined || portClosed) break;
        entry.settled = { status: "interrupted", client: entry.client, handlerNotified: true };
        reached.add("forward-interrupted");
        break;
      }
      case "forwardBig": {
        const entry = forward[step.slot];
        if (entry.launched) break;
        entry.launched = true;
        entry.client = step.client;
        if (portClosed) {
          entry.settled = { status: "client-error", client: step.client };
          reached.add("close-rejects-late-calls-and-panel");
        } else if (step.oversize) {
          entry.settled = {
            status: "worker-error",
            client: step.client,
            code: "RESULT_TOO_LARGE",
          };
          reached.add("forward-oversize-capped");
        } else {
          entry.settled = { status: "big-ok", client: step.client, value: `ok-${step.slot}` };
          reached.add("forward-small-capped-ok");
        }
        break;
      }
      case "reverseStart": {
        const entry = reverse[step.slot];
        if (entry.launched) break;
        seqCounter += 1;
        entry.launched = true;
        entry.seq = seqCounter;
        entry.fail = step.fail;
        if (portClosed) {
          entry.settled = { status: "client-error" };
          reached.add("close-rejects-late-calls-and-panel");
        }
        break;
      }
      case "reverseRelease": {
        const entry = reverse[step.slot];
        if (!entry.launched || entry.settled !== undefined || portClosed) break;
        finishReverse(step.slot);
        break;
      }
      case "panelListen": {
        const panel = panels[panelKey(step.direction, step.attachId)];
        if (panel.state !== "never") break;
        panel.state = "listening";
        if (panel.early.length > 0) {
          for (const id of panel.early) panel.received.push(id);
          panel.early = [];
          reached.add("panel-early-buffer-fifo");
        }
        if (portClosed) panel.closedCount += 1;
        break;
      }
      case "panelUnlisten": {
        const panel = panels[panelKey(step.direction, step.attachId)];
        if (panel.state !== "listening") break;
        panel.state = "ended";
        break;
      }
      case "panelSend": {
        if (portClosed) {
          panelSendClosedCount += 1;
          reached.add("close-rejects-late-calls-and-panel");
          break;
        }
        const panel = panels[panelKey(step.direction, step.attachId)];
        if (panel.state === "listening") {
          panel.received.push(step.seq);
          reached.add("panel-live-fifo");
        } else if (panel.state === "never") {
          panel.early.push(step.seq);
        } else {
          reached.add("panel-ended-drops-late");
        }
        break;
      }
      case "closePort": {
        if (portClosed) break;
        portClosed = true;
        let failedPendingForward = false;
        let failedPendingReverse = false;
        for (const slot of FORWARD_SLOTS) {
          const entry = forward[slot];
          if (entry.launched && entry.settled === undefined) {
            entry.settled = { status: "client-error", client: entry.client };
            failedPendingForward = true;
          }
        }
        for (const slot of REVERSE_SLOTS) {
          const entry = reverse[slot];
          if (entry.launched && entry.settled === undefined) {
            entry.settled = { status: "client-error" };
            failedPendingReverse = true;
          }
        }
        if (failedPendingForward && failedPendingReverse) {
          reached.add("close-fails-pending-forward-and-reverse");
        }
        for (const key of PANEL_KEYS) {
          const panel = panels[key];
          if (panel.state === "listening") panel.closedCount += 1;
          panel.early = [];
        }
        break;
      }
    }
  }

  if (!portClosed) {
    for (const slot of FORWARD_SLOTS) finishForward(slot);
    for (const slot of REVERSE_SLOTS) finishReverse(slot);
  }

  const forwardOutcome = (slot: ForwardSlot): ForwardOutcome =>
    forward[slot].launched ? forward[slot].settled! : { status: "unused" };
  const reverseOutcome = (slot: ReverseSlot): ReverseOutcome =>
    reverse[slot].launched ? reverse[slot].settled! : { status: "unused" };
  const panelOutcome = (key: PanelKey): PanelChannelOutcome => ({
    received: panels[key].received,
    closedCount: panels[key].closedCount,
  });

  return {
    observation: {
      forward: { 0: forwardOutcome(0), 1: forwardOutcome(1), 2: forwardOutcome(2) },
      reverse: { 0: reverseOutcome(0), 1: reverseOutcome(1) },
      panel: {
        "s2w:1": panelOutcome("s2w:1"),
        "s2w:2": panelOutcome("s2w:2"),
        "w2s:1": panelOutcome("w2s:1"),
        "w2s:2": panelOutcome("w2s:2"),
      },
      panelSendClosedCount,
      pingOrPongCount: 0,
      sendAttemptsDuringCloseWait: 0,
    },
    reached,
  };
};

const forwardSlotArb = fc.constantFrom<ForwardSlot>(...FORWARD_SLOTS);
const reverseSlotArb = fc.constantFrom<ReverseSlot>(...REVERSE_SLOTS);
const clientArb = fc.constantFrom<ClientIndex>(0, 1);
const directionArb = fc.constantFrom<PanelDirection>("s2w", "w2s");
const attachIdArb = fc.constantFrom<PanelAttachId>(1, 2);

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("forwardStart" as const),
      slot: forwardSlotArb,
      client: clientArb,
      refuse: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("forwardRelease" as const),
      slot: forwardSlotArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("forwardInterrupt" as const),
      slot: forwardSlotArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("forwardBig" as const),
      slot: forwardSlotArb,
      client: clientArb,
      oversize: fc.constant(false),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("forwardBig" as const),
      slot: forwardSlotArb,
      client: clientArb,
      oversize: fc.constant(true),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("reverseStart" as const),
      slot: reverseSlotArb,
      fail: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("reverseRelease" as const),
      slot: reverseSlotArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("panelListen" as const),
      direction: directionArb,
      attachId: attachIdArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("panelUnlisten" as const),
      direction: directionArb,
      attachId: attachIdArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("panelSend" as const),
      direction: directionArb,
      attachId: attachIdArb,
      seq: fc.integer({ min: 1, max: 999 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("closePort" as const) }) },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 12 }),
});

oracleProperty({
  id: "obu-core.ipc-protocol.bidirectional-mux",
  owns: [
    "src/rpc/ipcProtocol.ts#makeLink",
    "src/rpc/ipcProtocol.ts#makeClientProtocol",
    "src/rpc/ipcProtocol.ts#makeServerProtocol",
    "src/rpc/ipcEnvelope.ts#decodeEnvelope",
  ],
  law: {
    statement:
      "For every interleaving of multi-client forward RPCs on channel 'f', reverse RPCs on channel 'r', bidirectional raw CDP panel frames on channel 'p', oversize capped replies, interruptions, and abrupt port close: every forward reply routes strictly back to its originating clientId, reverse RPCs stay isolated from forward traffic, panel frames preserve exact FIFO order across early buffering and live delivery while dropping frames after unlisten, every wire frame obeys FRAME_CAP (8 MiB), no Ping/Pong is ever sent, and abrupt port close fails all pending calls with zero reconnect spin.",
    authority: "packages/obu-core/src/rpc/ipcProtocol.ts, ipcEnvelope.ts, and ipcProtocol.test.ts",
    limits:
      "Two forward RpcClients sharing one client protocol, one reverse RpcClient, and two panel attachIds per direction over an in-memory JSON IPC pair.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 35,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      "forward-client0-ok",
      "forward-client1-ok",
      "forward-interleaved-out-of-order",
      "forward-refuse-error",
      "forward-interrupted",
      "forward-oversize-capped",
      "forward-small-capped-ok",
      "reverse-ok",
      "reverse-error",
      "panel-early-buffer-fifo",
      "panel-live-fifo",
      "panel-ended-drops-late",
      "close-fails-pending-forward-and-reverse",
      "close-rejects-late-calls-and-panel",
    ],
    constructed: [
      {
        name: "interleaved-multiclient-forward-and-reverse",
        enters: [
          "forward-client0-ok",
          "forward-client1-ok",
          "forward-interleaved-out-of-order",
          "forward-refuse-error",
          "reverse-ok",
          "reverse-error",
        ],
        build: (): History => ({
          steps: [
            { op: "forwardStart", slot: 0, client: 0, refuse: false },
            { op: "forwardStart", slot: 1, client: 1, refuse: false },
            { op: "reverseStart", slot: 0, fail: false },
            { op: "reverseStart", slot: 1, fail: true },
            { op: "forwardRelease", slot: 1 },
            { op: "forwardRelease", slot: 0 },
            { op: "reverseRelease", slot: 0 },
            { op: "reverseRelease", slot: 1 },
            { op: "forwardStart", slot: 2, client: 0, refuse: true },
            { op: "forwardRelease", slot: 2 },
          ],
        }),
      },
      {
        name: "oversize-cap-and-interrupt",
        enters: ["forward-interrupted", "forward-oversize-capped", "forward-small-capped-ok"],
        build: (): History => ({
          steps: [
            { op: "forwardStart", slot: 0, client: 1, refuse: false },
            { op: "forwardInterrupt", slot: 0 },
            { op: "forwardBig", slot: 1, client: 0, oversize: true },
            { op: "forwardBig", slot: 2, client: 1, oversize: false },
          ],
        }),
      },
      {
        name: "panel-pipelining-early-live-and-ended",
        enters: ["panel-early-buffer-fifo", "panel-live-fifo", "panel-ended-drops-late"],
        build: (): History => ({
          steps: [
            { op: "panelSend", direction: "s2w", attachId: 1, seq: 1 },
            { op: "panelSend", direction: "s2w", attachId: 1, seq: 2 },
            { op: "panelSend", direction: "s2w", attachId: 2, seq: 10 },
            { op: "panelListen", direction: "s2w", attachId: 1 },
            { op: "panelSend", direction: "s2w", attachId: 1, seq: 3 },
            { op: "panelListen", direction: "w2s", attachId: 2 },
            { op: "panelSend", direction: "w2s", attachId: 2, seq: 20 },
            { op: "panelSend", direction: "w2s", attachId: 2, seq: 21 },
            { op: "panelUnlisten", direction: "s2w", attachId: 1 },
            { op: "panelSend", direction: "s2w", attachId: 1, seq: 4 },
            { op: "panelListen", direction: "s2w", attachId: 2 },
          ],
        }),
      },
      {
        name: "abrupt-port-close-no-spin",
        enters: ["close-fails-pending-forward-and-reverse", "close-rejects-late-calls-and-panel"],
        build: (): History => ({
          steps: [
            { op: "panelListen", direction: "s2w", attachId: 1 },
            { op: "forwardStart", slot: 0, client: 0, refuse: false },
            { op: "forwardStart", slot: 1, client: 1, refuse: false },
            { op: "reverseStart", slot: 0, fail: false },
            { op: "closePort" },
            { op: "forwardStart", slot: 2, client: 0, refuse: false },
            { op: "reverseStart", slot: 1, fail: false },
            { op: "panelSend", direction: "s2w", attachId: 1, seq: 99 },
          ],
        }),
      },
    ],
  },
  model: (history) => referenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      observe("ipc", await runIpcProtocolHistory(history));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation(
        "error",
        `ipc protocol history threw: ${String(errorObs.value)}`,
        "no-throw",
      );
    }
    const actual = observations.find((obs) => obs.checkpoint === "ipc")?.value as
      | IpcProtocolOracleObservation
      | undefined;
    if (actual === undefined) {
      return violation("ipc", "missing ipc observation", "observation-present");
    }
    const exp = expected.observation;
    return (
      differs(
        "ipc",
        "hard-frame-cap",
        actual.maxWireFrameBytes <= FRAME_CAP,
        true,
        `wire frame exceeded FRAME_CAP: ${actual.maxWireFrameBytes} > ${FRAME_CAP}`,
      ) ??
      differs(
        "ipc",
        "zero-reconnect-spin",
        {
          pingOrPongCount: actual.pingOrPongCount,
          sendAttemptsDuringCloseWait: actual.sendAttemptsDuringCloseWait,
        },
        {
          pingOrPongCount: exp.pingOrPongCount,
          sendAttemptsDuringCloseWait: exp.sendAttemptsDuringCloseWait,
        },
        "protocol emitted pings or spun reconnect attempts after close",
      ) ??
      differs(
        "ipc",
        "forward-client-routing",
        actual.forward,
        exp.forward,
        "forward RPC requestId -> clientId routing or outcomes diverged",
      ) ??
      differs(
        "ipc",
        "reverse-rpc-channel",
        actual.reverse,
        exp.reverse,
        "reverse RPC channel outcomes diverged",
      ) ??
      differs(
        "ipc",
        "panel-fifo-order",
        {
          panel: actual.panel,
          panelSendClosedCount: actual.panelSendClosedCount,
        },
        {
          panel: exp.panel,
          panelSendClosedCount: exp.panelSendClosedCount,
        },
        "panel CDP frame FIFO order, buffering, or close delivery diverged",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-cross-client-routing-corruption",
      law: "forward-client-routing",
      history: { constructed: "interleaved-multiclient-forward-and-reverse" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "ipc") return obs;
          const value = obs.value as IpcProtocolOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              forward: {
                ...value.forward,
                0: value.forward[1],
              },
            },
          };
        }),
    },
    {
      name: "rejects-out-of-order-panel-frames",
      law: "panel-fifo-order",
      history: { constructed: "panel-pipelining-early-live-and-ended" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "ipc") return obs;
          const value = obs.value as IpcProtocolOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              panel: {
                ...value.panel,
                "s2w:1": {
                  ...value.panel["s2w:1"],
                  received: [...value.panel["s2w:1"].received].reverse(),
                },
              },
            },
          };
        }),
    },
    {
      name: "rejects-oversize-wire-frame",
      law: "hard-frame-cap",
      history: { constructed: "oversize-cap-and-interrupt" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "ipc") return obs;
          const value = obs.value as IpcProtocolOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              maxWireFrameBytes: FRAME_CAP + 1,
            },
          };
        }),
    },
    {
      name: "rejects-reconnect-spin-after-close",
      law: "zero-reconnect-spin",
      history: { constructed: "abrupt-port-close-no-spin" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "ipc") return obs;
          const value = obs.value as IpcProtocolOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              sendAttemptsDuringCloseWait: 1,
            },
          };
        }),
    },
  ],
});
