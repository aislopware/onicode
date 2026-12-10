// Effect driver for StreamRelays.oracle.test.ts: executes TagAwareVideoQueue step schedules.
import { encodeVideoFrame, VideoTag } from "@onicode/devicefarm-contracts/serveSim";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { TagAwareVideoQueue } from "../StreamRelays.ts";

export type FrameKind = "sps" | "pps" | "idr" | "seed" | "pframe" | "end" | "unknown";

export type QueueStep =
  | { readonly op: "push"; readonly kind: FrameKind; readonly payload: ReadonlyArray<number> }
  | { readonly op: "pop" }
  | { readonly op: "drain" }
  | { readonly op: "end" };

export interface QueueHistory {
  readonly capacity: number;
  readonly steps: ReadonlyArray<QueueStep>;
}

export interface PushStepRecord {
  readonly op: "push";
  readonly seq: number;
  readonly kind: FrameKind;
  readonly tag: number;
  readonly payloadHex: string;
  readonly accepted: boolean;
  readonly wasEnded: boolean;
  readonly sizeAfter: number;
  readonly awaitingSyncAfter: boolean;
}

export interface PopStepRecord {
  readonly op: "pop";
  readonly gotSeq: number | null;
  readonly sizeAfter: number;
}

export interface DrainStepRecord {
  readonly op: "drain";
  readonly poppedSeqs: ReadonlyArray<number>;
  readonly sizeAfter: number;
}

export interface EndStepRecord {
  readonly op: "end";
  readonly sizeAfter: number;
}

export type QueueStepRecord = PushStepRecord | PopStepRecord | DrainStepRecord | EndStepRecord;

export interface DeliveredFrame {
  readonly seq: number;
  readonly tag: number;
  readonly payloadHex: string;
}

export interface StreamRelaysReport {
  readonly effectiveCapacity: number;
  readonly stepRecords: ReadonlyArray<QueueStepRecord>;
  readonly delivered: ReadonlyArray<DeliveredFrame>;
  readonly finalSize: number;
  readonly eofReached: boolean;
}

const UNKNOWN_TAG = 99;

export const tagForKind = (kind: FrameKind): number => {
  switch (kind) {
    case "sps":
    case "pps":
      return VideoTag.avcc;
    case "idr":
      return VideoTag.keyframe;
    case "seed":
      return VideoTag.seedImage;
    case "pframe":
      return VideoTag.delta;
    case "end":
      return VideoTag.end;
    case "unknown":
      return UNKNOWN_TAG;
  }
};

export const bytesToHex = (bytes: ReadonlyArray<number> | Uint8Array): string =>
  Array.from(bytes, (byte) => (byte & 0xff).toString(16).padStart(2, "0")).join("");

const encodeTestWire = (seq: number, tag: number, payload: ReadonlyArray<number>): Uint8Array => {
  const body = Uint8Array.from([(seq >> 8) & 0xff, seq & 0xff, ...payload]);
  return encodeVideoFrame(tag as VideoTag, body);
};

const decodeTestWire = (wire: Uint8Array): DeliveredFrame => {
  const tag = wire[4] ?? 0;
  const seq = ((wire[5] ?? 0) << 8) | (wire[6] ?? 0);
  const payloadHex = bytesToHex(wire.subarray(7));
  return { seq, tag, payloadHex };
};

const executeHistory = Effect.fn("streamRelaysOracleDriver.executeHistory")(function* (
  history: QueueHistory,
): Effect.fn.Return<StreamRelaysReport> {
  const effectiveCapacity = Math.max(history.capacity, 2);
  const queue = new TagAwareVideoQueue(history.capacity);
  const stepRecords: Array<QueueStepRecord> = [];
  const delivered: Array<DeliveredFrame> = [];
  let seq = 0;
  let ended = false;

  for (const step of history.steps) {
    if (step.op === "push") {
      const tag = tagForKind(step.kind);
      const wire = encodeTestWire(seq, tag, step.payload);
      const accepted = queue.push({ tag, wire });
      stepRecords.push({
        op: "push",
        seq,
        kind: step.kind,
        tag,
        payloadHex: bytesToHex(step.payload),
        accepted,
        wasEnded: ended,
        sizeAfter: queue.size,
        awaitingSyncAfter: queue.awaitingSync,
      });
      seq += 1;
    } else if (step.op === "pop") {
      let gotSeq: number | null = null;
      if (queue.size > 0 || ended) {
        const next = yield* queue.take();
        if (Option.isSome(next)) {
          const decoded = decodeTestWire(next.value);
          delivered.push(decoded);
          gotSeq = decoded.seq;
        }
      }
      stepRecords.push({ op: "pop", gotSeq, sizeAfter: queue.size });
    } else if (step.op === "drain") {
      const poppedSeqs: Array<number> = [];
      while (queue.size > 0) {
        const next = yield* queue.take();
        if (Option.isNone(next)) break;
        const decoded = decodeTestWire(next.value);
        delivered.push(decoded);
        poppedSeqs.push(decoded.seq);
      }
      stepRecords.push({ op: "drain", poppedSeqs, sizeAfter: queue.size });
    } else {
      queue.end();
      ended = true;
      stepRecords.push({ op: "end", sizeAfter: queue.size });
    }
  }

  queue.end();
  let eofReached = false;
  while (true) {
    const next = yield* queue.take();
    if (Option.isNone(next)) {
      eofReached = true;
      break;
    }
    delivered.push(decodeTestWire(next.value));
  }

  return {
    effectiveCapacity,
    stepRecords,
    delivered,
    finalSize: queue.size,
    eofReached,
  };
});

export const runStreamRelaysHistory = (history: QueueHistory): Promise<StreamRelaysReport> =>
  Effect.runPromise(executeHistory(history));
