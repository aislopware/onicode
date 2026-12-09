import {
  createTerminalInputWriter,
  terminalInputWriter,
  terminalInputWriterKey,
  type TerminalInputTarget,
} from "@onicode/client-runtime/terminal-input-writer";
import type { TerminalWriteInput } from "@onicode/contracts";

import { encodeTerminalPaste } from "./terminalInput";

type WriteChunk = (
  data: string,
  phase?: TerminalWriteInput["plainWrite"],
) => Promise<boolean | "not-dispatched">;

interface TerminalPasteInput {
  readonly readText: () => Promise<string>;
  readonly write: WriteChunk;
  readonly onReadError: (cause: unknown) => void;
}

export interface TerminalPasteSession {
  readonly reset: (active: boolean) => void;
  /** True until the terminal's liveness changes (stop, start or restart) after this call. */
  readonly liveness: () => () => boolean;
  readonly write: (
    data: string,
    send: WriteChunk,
    options?: { readonly allowInterrupt?: boolean },
  ) => Promise<void>;
  readonly paste: (input: TerminalPasteInput) => Promise<void>;
}

export function createTerminalPasteSession(target?: TerminalInputTarget): TerminalPasteSession {
  let liveTarget: object | null = null;
  let latestRequest = 0;
  const fallbackWriter = target ? null : createTerminalInputWriter();
  // Look up the keyed writer per call because idle writers evict themselves from the shared map.
  const writerFor = () =>
    target ? terminalInputWriter(terminalInputWriterKey(target)) : fallbackWriter!;

  const writeChunks = (
    data: string,
    send: WriteChunk,
    isCurrent: () => boolean,
    queueSingle: boolean,
    allowInterrupt?: boolean,
  ) =>
    writerFor()(
      data,
      async (chunk, framing) => {
        if (!isCurrent()) return "not-dispatched";
        return send(chunk, framing?.plainWrite);
      },
      {
        plainOnly: true,
        queueSingle,
        ...(allowInterrupt === undefined ? {} : { allowInterrupt }),
        recover: async () => (await send("", "abort")) === true,
      },
    );

  return {
    reset(active) {
      liveTarget = active ? {} : null;
    },

    liveness() {
      const currentTarget = liveTarget;
      return () => liveTarget === currentTarget;
    },

    async write(data, send, options) {
      // Input can arrive before the first attach snapshot sets liveness; the caller gates on running.
      const currentTarget = liveTarget;
      await writeChunks(
        data,
        send,
        () => liveTarget === currentTarget,
        false,
        options?.allowInterrupt,
      );
    },

    async paste({ readText, write, onReadError }) {
      const currentTarget = liveTarget;
      if (currentTarget === null) {
        return;
      }
      const request = ++latestRequest;
      const isCurrent = () => liveTarget === currentTarget && latestRequest === request;

      let text: string;
      try {
        text = await readText();
      } catch (cause) {
        onReadError(cause);
        return;
      }

      if (!isCurrent()) {
        return;
      }

      await writeChunks(encodeTerminalPaste(text), write, isCurrent, true, false);
    },
  };
}
