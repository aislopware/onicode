import type { Envelope } from "../rpc/ipcEnvelope.ts";
import type { IpcPort, IpcPortListener } from "../rpc/ipcProtocol.ts";

/** Two connected ports, like the server's `ChildProcess` and the worker's `process`. */
export interface IpcPair {
  readonly server: IpcPort;
  readonly worker: IpcPort;
  /** Ends the channel for both sides, after what is already in flight (a process exit). */
  readonly close: () => void;
  /** Envelopes each side sent, in order. */
  readonly sent: {
    readonly server: ReadonlyArray<Envelope>;
    readonly worker: ReadonlyArray<Envelope>;
  };
}

/**
 * An in-memory IPC channel. Delivery is asynchronous and ordered, and every envelope goes through
 * JSON as Node's `"json"` IPC serialization would.
 */
export const makeIpcPair = (): IpcPair => {
  let closed = false;
  const listeners = { server: new Set<IpcPortListener>(), worker: new Set<IpcPortListener>() };
  const sent = { server: new Array<Envelope>(), worker: new Array<Envelope>() };
  const later = (run: () => void) => {
    void Promise.resolve().then(run);
  };

  const port = (side: "server" | "worker"): IpcPort => {
    const peer = side === "server" ? "worker" : "server";
    return {
      send: (envelope) => {
        if (closed) return false;
        sent[side].push(envelope);
        const wire: unknown = JSON.parse(JSON.stringify(envelope));
        later(() => {
          for (const listener of listeners[peer]) listener.message(wire);
        });
        return true;
      },
      listen: (listener) => {
        if (closed) {
          later(listener.close);
          return () => {};
        }
        listeners[side].add(listener);
        return () => {
          listeners[side].delete(listener);
        };
      },
    };
  };

  return {
    server: port("server"),
    worker: port("worker"),
    close: () => {
      if (closed) return;
      closed = true;
      later(() => {
        for (const side of ["server", "worker"] as const) {
          const ended = [...listeners[side]];
          listeners[side].clear();
          for (const listener of ended) listener.close();
        }
      });
    },
    sent,
  };
};
