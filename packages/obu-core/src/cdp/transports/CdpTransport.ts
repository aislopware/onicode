import type * as Effect from "effect/Effect";

import type { CdpFrame } from "../../rpc/ipcEnvelope.ts";
import type { CdpClosed } from "../errors.ts";

export interface CdpTransportSink {
  /** One decoded message; `text` is its raw JSON when the transport had it, for size checks. */
  readonly frame: (message: unknown, text?: string) => void;
  /** The connection ended; called once, after the last `frame`. */
  readonly close: () => void;
}

/** One CDP connection. Frames that arrive before `start` are held and delivered to the sink in order. */
export interface CdpTransport {
  readonly send: (frame: CdpFrame) => Effect.Effect<void, CdpClosed>;
  readonly start: (sink: CdpTransportSink) => void;
}

/** Holds frames and the close until a sink starts, then forwards in order. */
export const makeSinkBuffer = () => {
  let sink: CdpTransportSink | undefined;
  let early: Array<readonly [unknown, string | undefined]> = [];
  let ended = false;
  return {
    frame: (message: unknown, text?: string) => {
      if (ended) return;
      if (sink === undefined) early.push([message, text]);
      else sink.frame(message, text);
    },
    close: () => {
      if (ended) return;
      ended = true;
      sink?.close();
    },
    isEnded: () => ended,
    start: (next: CdpTransportSink) => {
      if (sink !== undefined) return;
      sink = next;
      const held = early;
      early = [];
      for (const [message, text] of held) next.frame(message, text);
      if (ended) next.close();
    },
  };
};
