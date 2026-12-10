// Stateful DST oracle for `TagAwareVideoQueue` (`src/hub/StreamRelays.ts`).
// Proves bounded memory, SPS/PPS/end preservation, drop-to-keyframe (zero orphan P-frames), and FIFO order.
import { VideoTag } from "@onicode/devicefarm-contracts/serveSim";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  bytesToHex,
  runStreamRelaysHistory,
  tagForKind,
  type DeliveredFrame,
  type FrameKind,
  type QueueHistory,
  type QueueStep,
  type StreamRelaysReport,
} from "./testkit/streamRelaysOracleDriver.ts";

interface PushedMeta {
  readonly seq: number;
  readonly kind: FrameKind;
  readonly tag: number;
  readonly payloadHex: string;
}

interface StreamModel {
  readonly effectiveCapacity: number;
  readonly pushedBeforeEnd: ReadonlyArray<PushedMeta>;
  readonly pushedAfterEnd: ReadonlySet<number>;
  readonly requiredControl: ReadonlyMap<number, PushedMeta>;
  readonly reached: ReadonlySet<string>;
}

const isControlTag = (tag: number): boolean => tag === VideoTag.avcc || tag === VideoTag.end;
const isSyncTag = (tag: number): boolean => tag === VideoTag.keyframe || tag === VideoTag.seedImage;

function runReferenceModel(history: QueueHistory): StreamModel {
  const effectiveCapacity = Math.max(history.capacity, 2);
  const pushedBeforeEnd: Array<PushedMeta> = [];
  const pushedAfterEnd = new Set<number>();
  const requiredControl = new Map<number, PushedMeta>();
  const reached = new Set<string>();

  // Reference queue used to classify reachable scenarios independently from production.
  const refQueue: Array<{ readonly tag: number }> = [];
  let awaitingSync = false;
  let ended = false;
  let seq = 0;

  const evictCoherent = (): boolean => {
    const droppableIdx = refQueue.findIndex((entry) => !isControlTag(entry.tag));
    if (droppableIdx < 0) return false;
    const evicted = refQueue.splice(droppableIdx, 1)[0]!;
    if (evicted.tag === VideoTag.delta || isSyncTag(evicted.tag)) {
      // Drop any trailing deltas from the broken GOP so the reference queue stays coherent.
      let cursor = droppableIdx;
      while (cursor < refQueue.length && refQueue[cursor]!.tag === VideoTag.delta) {
        refQueue.splice(cursor, 1);
      }
      if (!refQueue.some((entry, idx) => idx >= droppableIdx && isSyncTag(entry.tag))) {
        awaitingSync = true;
      }
    }
    return true;
  };

  for (const step of history.steps) {
    if (step.op === "push") {
      const tag = tagForKind(step.kind);
      const meta: PushedMeta = {
        seq,
        kind: step.kind,
        tag,
        payloadHex: bytesToHex(step.payload),
      };
      seq += 1;
      if (ended) {
        pushedAfterEnd.add(meta.seq);
        reached.add("post-end-rejected");
        continue;
      }
      pushedBeforeEnd.push(meta);
      if (step.kind === "sps" || step.kind === "pps") {
        reached.add("sps-pps-preserved");
      }
      if (step.kind === "unknown") {
        reached.add("unknown-tag-handled");
      }
      if (isControlTag(tag)) {
        requiredControl.set(meta.seq, meta);
        if (refQueue.length >= effectiveCapacity) {
          reached.add("eviction-under-pressure");
          evictCoherent();
        }
        refQueue.push({ tag });
      } else if (tag === VideoTag.delta) {
        if (awaitingSync || refQueue.length >= effectiveCapacity) {
          awaitingSync = true;
          reached.add("congestion-delta-dropped");
        } else {
          refQueue.push({ tag });
        }
      } else if (isSyncTag(tag)) {
        const wasAwaiting = awaitingSync;
        if (refQueue.length >= effectiveCapacity) {
          reached.add("eviction-under-pressure");
          if (!evictCoherent()) continue;
        }
        awaitingSync = false;
        if (wasAwaiting) {
          reached.add(tag === VideoTag.keyframe ? "idr-sync-recovery" : "seed-sync-recovery");
        }
        refQueue.push({ tag });
      } else {
        if (refQueue.length >= effectiveCapacity) {
          reached.add("eviction-under-pressure");
          if (!evictCoherent()) continue;
        }
        refQueue.push({ tag });
      }
    } else if (step.op === "pop") {
      if (refQueue.length > 0) refQueue.shift();
    } else if (step.op === "drain") {
      if (refQueue.length > 0) {
        reached.add("drain-emptied");
        refQueue.length = 0;
      }
    } else {
      ended = true;
    }
  }

  return {
    effectiveCapacity,
    pushedBeforeEnd,
    pushedAfterEnd,
    requiredControl,
    reached,
  };
}

const frameKindArb: fc.Arbitrary<FrameKind> = fc.constantFrom(
  "sps",
  "pps",
  "idr",
  "seed",
  "pframe",
  "pframe",
  "pframe",
  "end",
  "unknown",
);

const stepArb: fc.Arbitrary<QueueStep> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      op: fc.constant("push" as const),
      kind: frameKindArb,
      payload: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 4 }),
    }),
  },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("pop" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("drain" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("end" as const) }) },
);

const historyArb: fc.Arbitrary<QueueHistory> = fc.record({
  capacity: fc.constantFrom(2, 3, 4),
  steps: fc.array(stepArb, { minLength: 2, maxLength: 28 }),
});

oracleProperty({
  id: "devicefarm.stream-relays.tag-aware-video-queue",
  owns: [
    "src/hub/StreamRelays.ts#TagAwareVideoQueue.push",
    "src/hub/StreamRelays.ts#TagAwareVideoQueue.take",
    "src/hub/StreamRelays.ts#TagAwareVideoQueue.end",
  ],
  law: {
    statement:
      "Under tight queue capacities, TagAwareVideoQueue never throws, bounds non-control buffered frames to capacity, never drops avcc (SPS/PPS) or end frames pushed before end(), delivers frames in strictly monotonic FIFO order with intact bytes, rejects pushes after end(), and enforces drop-to-keyframe (zero orphan P-frames delivered after any dropped or evicted video frame until a subsequent keyframe/seedImage is delivered).",
    authority: "packages/devicefarm-core/src/hub/StreamRelays.ts TagAwareVideoQueue contract",
    limits: "Exercises capacities 2..4 over interleaved push/pop/drain/end steps.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "sps-pps-preserved",
      "congestion-delta-dropped",
      "idr-sync-recovery",
      "seed-sync-recovery",
      "eviction-under-pressure",
      "unknown-tag-handled",
      "post-end-rejected",
      "drain-emptied",
    ],
    constructed: [
      {
        name: "congestion-drop-then-idr-recovery",
        enters: [
          "sps-pps-preserved",
          "congestion-delta-dropped",
          "idr-sync-recovery",
          "drain-emptied",
          "post-end-rejected",
        ],
        build: (): QueueHistory => ({
          capacity: 3,
          steps: [
            { op: "push", kind: "sps", payload: [0x67, 0x42] },
            { op: "push", kind: "pps", payload: [0x68, 0xce] },
            { op: "push", kind: "idr", payload: [0x65, 0x01] },
            { op: "push", kind: "pframe", payload: [0x41, 0x02] },
            { op: "pop" },
            { op: "push", kind: "pframe", payload: [0x41, 0x03] },
            { op: "push", kind: "idr", payload: [0x65, 0x04] },
            { op: "drain" },
            { op: "push", kind: "pframe", payload: [0x41, 0x05] },
            { op: "push", kind: "end", payload: [0x07] },
            { op: "end" },
            { op: "push", kind: "idr", payload: [0x65, 0x09] },
          ],
        }),
      },
      {
        name: "seed-recovery-and-unknown-tag",
        enters: [
          "congestion-delta-dropped",
          "seed-sync-recovery",
          "unknown-tag-handled",
          "drain-emptied",
        ],
        build: (): QueueHistory => ({
          capacity: 2,
          steps: [
            { op: "push", kind: "idr", payload: [1] },
            { op: "push", kind: "pframe", payload: [2] },
            { op: "push", kind: "pframe", payload: [3] },
            { op: "drain" },
            { op: "push", kind: "unknown", payload: [9] },
            { op: "push", kind: "seed", payload: [4] },
            { op: "pop" },
            { op: "push", kind: "pframe", payload: [5] },
          ],
        }),
      },
      {
        name: "eviction-under-pressure-preserves-control-frames",
        enters: ["sps-pps-preserved", "eviction-under-pressure"],
        build: (): QueueHistory => ({
          capacity: 2,
          steps: [
            { op: "push", kind: "sps", payload: [1] },
            { op: "push", kind: "idr", payload: [2] },
            { op: "push", kind: "idr", payload: [3] },
            { op: "push", kind: "pps", payload: [4] },
            { op: "push", kind: "end", payload: [5] },
          ],
        }),
      },
      {
        name: "mid-gop-eviction-forbids-orphan-pframe",
        enters: ["eviction-under-pressure"],
        build: (): QueueHistory => ({
          capacity: 3,
          steps: [
            { op: "push", kind: "idr", payload: [1] },
            { op: "push", kind: "pframe", payload: [2] },
            { op: "push", kind: "pframe", payload: [3] },
            { op: "push", kind: "idr", payload: [4] },
          ],
        }),
      },
      {
        name: "rejected-keyframe-preserves-sync-gate",
        enters: ["sps-pps-preserved", "congestion-delta-dropped", "eviction-under-pressure"],
        build: (): QueueHistory => ({
          capacity: 2,
          steps: [
            { op: "push", kind: "sps", payload: [1] },
            { op: "push", kind: "pps", payload: [2] },
            { op: "push", kind: "pframe", payload: [3] },
            { op: "push", kind: "idr", payload: [4] },
            { op: "pop" },
            { op: "push", kind: "pframe", payload: [5] },
          ],
        }),
      },
    ],
  },
  model: (history) => runReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      const report = await runStreamRelaysHistory(history);
      observe("queue", report);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, model) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `TagAwareVideoQueue threw: ${String(errorObs.value)}`, "no-throw");
    }
    const report = observations.find((obs) => obs.checkpoint === "queue")?.value as
      | StreamRelaysReport
      | undefined;
    if (report === undefined) {
      return violation("queue", "missing queue observation", "no-throw");
    }

    const pushedBySeq = new Map(model.pushedBeforeEnd.map((meta) => [meta.seq, meta]));

    // 1. Post-end rejection and EOF drain.
    for (const rec of report.stepRecords) {
      if (rec.op === "push" && rec.wasEnded && rec.accepted) {
        return violation("queue", `push seq=${rec.seq} succeeded after end()`, "post-end-closed", {
          actual: true,
          expected: false,
        });
      }
    }
    if (report.finalSize !== 0 || !report.eofReached) {
      return violation(
        "queue",
        `queue did not drain cleanly to EOF (finalSize=${report.finalSize}, eof=${report.eofReached})`,
        "post-end-closed",
        {
          actual: { finalSize: report.finalSize, eofReached: report.eofReached },
          expected: { finalSize: 0, eofReached: true },
        },
      );
    }

    // 2. Bounded memory: buffered non-control items never exceed capacity.
    let bufferedControls = 0;
    for (const rec of report.stepRecords) {
      if (rec.op === "push") {
        if (!rec.wasEnded && isControlTag(rec.tag)) {
          if (!rec.accepted) {
            return violation(
              "queue",
              `control frame seq=${rec.seq} (tag=${rec.tag}) was rejected by push()`,
              "control-frame-preservation",
              { actual: false, expected: true },
            );
          }
          bufferedControls += 1;
        }
      } else if (rec.op === "pop") {
        if (rec.gotSeq !== null && model.requiredControl.has(rec.gotSeq)) {
          bufferedControls = Math.max(0, bufferedControls - 1);
        }
      } else if (rec.op === "drain") {
        for (const poppedSeq of rec.poppedSeqs) {
          if (model.requiredControl.has(poppedSeq)) {
            bufferedControls = Math.max(0, bufferedControls - 1);
          }
        }
      }
      const allowedMax = Math.max(model.effectiveCapacity, bufferedControls);
      if (rec.sizeAfter > allowedMax) {
        return violation(
          "queue",
          `queue size ${rec.sizeAfter} exceeded bound ${allowedMax} after ${rec.op}`,
          "bounded-memory",
          { actual: rec.sizeAfter, expected: allowedMax },
        );
      }
    }

    // 3. Monotone FIFO delivery order and exact payload fidelity.
    const deliveredSeqs = new Set<number>();
    let prevSeq = -1;
    for (const item of report.delivered) {
      if (model.pushedAfterEnd.has(item.seq)) {
        return violation("queue", `delivered post-end frame seq=${item.seq}`, "post-end-closed", {
          actual: item.seq,
          expected: null,
        });
      }
      const orig = pushedBySeq.get(item.seq);
      if (orig === undefined) {
        return violation(
          "queue",
          `delivered unknown frame seq=${item.seq}`,
          "monotone-delivery-order",
          { actual: item, expected: null },
        );
      }
      if (item.seq <= prevSeq || deliveredSeqs.has(item.seq)) {
        return violation(
          "queue",
          `non-monotonic or duplicate delivery seq=${item.seq} after seq=${prevSeq}`,
          "monotone-delivery-order",
          { actual: report.delivered.map((d) => d.seq), expected: "strictly increasing seqs" },
        );
      }
      const payloadDiff = differs(
        "queue",
        "monotone-delivery-order",
        { tag: item.tag, payloadHex: item.payloadHex },
        { tag: orig.tag, payloadHex: orig.payloadHex },
        `delivered frame seq=${item.seq} bytes corrupted`,
      );
      if (payloadDiff !== undefined) return payloadDiff;
      deliveredSeqs.add(item.seq);
      prevSeq = item.seq;
    }

    // 4. SPS/PPS (avcc) and end preservation.
    for (const [controlSeq, meta] of model.requiredControl) {
      if (!deliveredSeqs.has(controlSeq)) {
        return violation(
          "queue",
          `control frame seq=${controlSeq} (${meta.kind}) was dropped`,
          "control-frame-preservation",
          { actual: [...deliveredSeqs], expected: `contains ${controlSeq}` },
        );
      }
    }

    // 5. Strict drop-to-keyframe invariant: zero orphan P-frames after any dropped/evicted video frame.
    let needsSync = false;
    for (const meta of model.pushedBeforeEnd) {
      const wasDelivered = deliveredSeqs.has(meta.seq);
      if (isSyncTag(meta.tag)) {
        needsSync = !wasDelivered;
      } else if (meta.tag === VideoTag.delta) {
        if (wasDelivered) {
          if (needsSync) {
            return violation(
              "queue",
              `orphan P-frame seq=${meta.seq} delivered after a dropped or evicted video frame without an intervening keyframe/seedImage`,
              "drop-to-keyframe",
              {
                actual: report.delivered.map((d) => ({ seq: d.seq, tag: d.tag })),
                expected: "no delta delivered while needsSync is true",
              },
            );
          }
        } else {
          needsSync = true;
        }
      }
    }

    return pass;
  },
  calibrations: [
    {
      name: "rejects-dropped-sps-pps",
      law: "control-frame-preservation",
      history: { constructed: "congestion-drop-then-idr-recovery" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "queue") return obs;
          const report = obs.value as StreamRelaysReport;
          return {
            ...obs,
            value: { ...report, delivered: report.delivered.filter((d) => d.seq !== 0) },
          };
        }),
    },
    {
      name: "rejects-out-of-order-delivery",
      law: "monotone-delivery-order",
      history: { constructed: "congestion-drop-then-idr-recovery" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "queue") return obs;
          const report = obs.value as StreamRelaysReport;
          const swapped: Array<DeliveredFrame> = [...report.delivered];
          if (swapped.length >= 2) {
            const first = swapped[0]!;
            swapped[0] = swapped[1]!;
            swapped[1] = first;
          }
          return { ...obs, value: { ...report, delivered: swapped } };
        }),
    },
    {
      name: "rejects-orphan-pframe-after-drop",
      law: "drop-to-keyframe",
      history: { constructed: "congestion-drop-then-idr-recovery" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "queue") return obs;
          const report = obs.value as StreamRelaysReport;
          // Re-insert dropped pframe seq=4 right before recovery idr seq=5.
          const corrupted: Array<DeliveredFrame> = [];
          for (const frame of report.delivered) {
            if (frame.seq === 5) {
              corrupted.push({ seq: 4, tag: VideoTag.delta, payloadHex: "4103" });
            }
            corrupted.push(frame);
          }
          return { ...obs, value: { ...report, delivered: corrupted } };
        }),
    },
    {
      name: "rejects-unbounded-queue-growth",
      law: "bounded-memory",
      history: { constructed: "eviction-under-pressure-preserves-control-frames" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "queue") return obs;
          const report = obs.value as StreamRelaysReport;
          return {
            ...obs,
            value: {
              ...report,
              stepRecords: report.stepRecords.map((rec, idx) =>
                idx === 2 ? { ...rec, sizeAfter: 99 } : rec,
              ),
            },
          };
        }),
    },
  ],
});
