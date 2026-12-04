// Behavioral oracle for `makePreviewFrameWindow` (src/preview/PreviewFrameWindow.ts).
// Models probe latency, 2-frame hysteresis, 6-frame pipelining cap, and 2s staleness reset.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import { makePreviewFrameWindow } from "./PreviewFrameWindow.ts";

type Step =
  | { readonly op: "send"; readonly dt: number; readonly probe: boolean }
  | { readonly op: "ack"; readonly dt: number }
  | { readonly op: "canSend"; readonly dt: number };

interface WindowHistory {
  readonly startAt: number;
  readonly steps: ReadonlyArray<Step>;
}

interface StepSnapshot {
  readonly op: Step["op"];
  readonly now: number;
  readonly canSend: boolean | null;
  readonly acked: "probe" | "frame" | "none" | null;
  readonly idle: boolean;
  readonly fast: boolean;
}

const MAX_IN_FLIGHT = 6;
const STALE_MS = 2_000;
const FRAME_INTERVAL_MS = 33;
const SWITCH_STREAK = 2;

function runReferenceModel(history: WindowHistory): {
  readonly snapshots: ReadonlyArray<StepSnapshot>;
  readonly reached: ReadonlySet<string>;
} {
  let now = history.startAt;
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let latency: number | null = null;
  let fast = false;
  let contrary = 0;
  const queue: Array<{ readonly sentAt: number; readonly probe: boolean }> = [];
  const snapshots: Array<StepSnapshot> = [];
  const reached = new Set<string>();

  const checkStale = (via: "canSend" | "ack") => {
    if (lastAckAt === Number.NEGATIVE_INFINITY) return;
    if (now - lastAckAt === STALE_MS && (fast || latency !== null)) {
      reached.add("stale-boundary-kept");
      return;
    }
    if (now - lastAckAt > STALE_MS) {
      if (fast || latency !== null) {
        reached.add(via === "ack" ? "stale-reset-on-ack" : "stale-reset");
      }
      latency = null;
      fast = false;
      contrary = 0;
    }
  };

  for (const step of history.steps) {
    now += step.dt;
    let canSend: boolean | null = null;
    let acked: "probe" | "frame" | "none" | null = null;

    if (step.op === "canSend") {
      checkStale("canSend");
      const unackedFrames = queue.filter((entry) => !entry.probe).length;
      canSend = queue.length === 0 ? true : fast && unackedFrames < MAX_IN_FLIGHT;
      if (fast && unackedFrames >= MAX_IN_FLIGHT && !canSend) {
        reached.add("inflight-cap-reached");
      }
    } else if (step.op === "send") {
      queue.push({ sentAt: now, probe: step.probe });
    } else {
      const head = queue.shift();
      if (head === undefined) {
        acked = "none";
        reached.add("empty-ack");
      } else {
        checkStale("ack");
        lastAckAt = now;
        const rtt = now - head.sentAt;
        if (head.probe) {
          latency = rtt;
          acked = "probe";
          reached.add("probe-latency-measured");
        } else {
          acked = "frame";
          if (latency === null) {
            reached.add("frame-before-probe");
          } else {
            const matchesCurrent = rtt - latency <= FRAME_INTERVAL_MS === fast;
            if (matchesCurrent) {
              if (contrary > 0) reached.add("contrary-streak-reset");
              contrary = 0;
            } else {
              contrary += 1;
              if (contrary >= SWITCH_STREAK) {
                fast = !fast;
                contrary = 0;
                reached.add(fast ? "switched-fast" : "switched-slow");
              }
            }
          }
        }
      }
    }

    snapshots.push({
      op: step.op,
      now,
      canSend,
      acked,
      idle: queue.length === 0,
      fast,
    });
  }

  return { snapshots, reached };
}

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    op: fc.constant("send" as const),
    dt: fc.integer({ min: 0, max: 2_500 }),
    probe: fc.boolean(),
  }),
  fc.record({
    op: fc.constant("ack" as const),
    dt: fc.integer({ min: 0, max: 2_500 }),
  }),
  fc.record({
    op: fc.constant("canSend" as const),
    dt: fc.integer({ min: 0, max: 2_500 }),
  }),
);

const historyArb: fc.Arbitrary<WindowHistory> = fc.record({
  startAt: fc.integer({ min: 0, max: 10_000 }),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 32 }),
});

oracleProperty({
  id: "preview-frame-window.state-machine",
  owns: ["src/preview/PreviewFrameWindow.ts#makePreviewFrameWindow"],
  law: {
    statement:
      "For every monotonic send/ack/canSend timeline, makePreviewFrameWindow never throws and matches the independent reference window: idle reflects empty in-flight queue, probes measure round-trip latency, non-finite latency never flips fast, two consecutive fast/slow frames flip pipelining while an intervening matching frame resets the contrary streak, stale gaps > 2000ms (strictly above 2000ms) reset fast and latency on both canSend and acked, and fast pipelining caps unacked frames at 6.",
    authority:
      "apps/server/src/preview/PreviewFrameWindow.ts and PreviewFrameWindow.test.ts behavioral contract",
    limits: "Timestamps are non-negative integers advancing monotonically via dt >= 0.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "probe-latency-measured",
      "switched-fast",
      "switched-slow",
      "contrary-streak-reset",
      "inflight-cap-reached",
      "stale-boundary-kept",
      "stale-reset",
      "stale-reset-on-ack",
      "empty-ack",
      "frame-before-probe",
    ],
    constructed: [
      {
        name: "probe-jitter-and-switch-fast-then-slow",
        enters: [
          "probe-latency-measured",
          "switched-fast",
          "contrary-streak-reset",
          "switched-slow",
        ],
        build: (base): WindowHistory => ({
          startAt: base.startAt,
          steps: [
            { op: "send", dt: 0, probe: true },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 100 },
            { op: "ack", dt: 10 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 133 },
            { op: "canSend", dt: 0 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 200 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 120 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 200 },
            { op: "canSend", dt: 0 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 200 },
            { op: "canSend", dt: 0 },
          ],
        }),
      },
      {
        name: "fast-inflight-cap-and-stale-boundaries",
        enters: [
          "probe-latency-measured",
          "switched-fast",
          "inflight-cap-reached",
          "stale-boundary-kept",
          "stale-reset",
        ],
        build: (base): WindowHistory => ({
          startAt: base.startAt,
          steps: [
            { op: "send", dt: 0, probe: true },
            { op: "ack", dt: 50 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 60 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 60 },
            { op: "send", dt: 0, probe: true },
            { op: "send", dt: 0, probe: false },
            { op: "send", dt: 0, probe: false },
            { op: "send", dt: 0, probe: false },
            { op: "send", dt: 0, probe: false },
            { op: "send", dt: 0, probe: false },
            { op: "canSend", dt: 0 },
            { op: "send", dt: 0, probe: false },
            { op: "canSend", dt: 0 },
            { op: "canSend", dt: 2_000 },
            { op: "canSend", dt: 1 },
          ],
        }),
      },
      {
        name: "stale-reset-during-ack",
        enters: ["probe-latency-measured", "switched-fast", "stale-reset-on-ack"],
        build: (base): WindowHistory => ({
          startAt: base.startAt,
          steps: [
            { op: "send", dt: 0, probe: true },
            { op: "ack", dt: 50 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 60 },
            { op: "send", dt: 0, probe: false },
            { op: "ack", dt: 60 },
            { op: "send", dt: 1_990, probe: false },
            { op: "ack", dt: 20 },
            { op: "canSend", dt: 0 },
          ],
        }),
      },
      {
        name: "empty-ack-and-frame-before-probe",
        enters: ["empty-ack", "frame-before-probe"],
        build: (base): WindowHistory => ({
          startAt: base.startAt,
          steps: [
            { op: "ack", dt: 0 },
            { op: "send", dt: 10, probe: false },
            { op: "ack", dt: 5 },
            { op: "send", dt: 10, probe: false },
            { op: "ack", dt: 5 },
            { op: "canSend", dt: 0 },
          ],
        }),
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const window = makePreviewFrameWindow();
      let now = history.startAt;
      const snapshots: Array<StepSnapshot> = [];
      for (const step of history.steps) {
        now += step.dt;
        let canSend: boolean | null = null;
        let acked: "probe" | "frame" | "none" | null = null;
        if (step.op === "canSend") {
          canSend = window.canSend(now);
        } else if (step.op === "send") {
          window.sent(now, step.probe);
        } else {
          acked = window.acked(now) ?? "none";
        }
        snapshots.push({
          op: step.op,
          now,
          canSend,
          acked,
          idle: window.idle(),
          fast: window.fast(),
        });
      }
      observe("snapshots", snapshots);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `window operation threw: ${String(errorObs.value)}`, "no-throw", {
        actual: errorObs.value,
        expected: null,
      });
    }
    const actual = observations.find((obs) => obs.checkpoint === "snapshots")?.value;
    return (
      differs(
        "snapshots",
        "window-state",
        actual,
        expected.snapshots,
        "observed preview frame window timeline differs from reference model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-over-cap-canSend",
      law: "window-state",
      history: { constructed: "fast-inflight-cap-and-stale-boundaries" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<StepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) => (idx === 14 ? { ...entry, canSend: true } : entry)),
          };
        }),
    },
    {
      name: "rejects-missed-fast-switch",
      law: "window-state",
      history: { constructed: "probe-jitter-and-switch-fast-then-slow" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "snapshots") return obs;
          const list = obs.value as ReadonlyArray<StepSnapshot>;
          return {
            ...obs,
            value: list.map((entry, idx) => (idx === 5 ? { ...entry, fast: false } : entry)),
          };
        }),
    },
  ],
});
