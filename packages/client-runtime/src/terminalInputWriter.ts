import {
  chunkTerminalWrite,
  terminalWritePhase,
  type EnvironmentId,
  type TerminalWriteInput,
  type ThreadId,
} from "@onicode/contracts";

export type TerminalWriteFraming = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;

export interface TerminalInputTarget {
  readonly environmentId: EnvironmentId | string;
  readonly threadId: ThreadId | string;
  readonly terminalId: string;
}

export function terminalInputWriterKey(target: TerminalInputTarget): string {
  return JSON.stringify([target.environmentId, target.threadId, target.terminalId]);
}

/**
 * Sends one chunk of terminal input; resolves false when it failed and the rest should drop.
 * `cancelled` turns true once a later Ctrl+C or Ctrl+D supersedes this write, so its failure is expected.
 */
export type SendTerminalChunk = (
  chunk: string,
  framing?: TerminalWriteFraming,
  cancelled?: () => boolean,
) => Promise<boolean | "not-dispatched">;

export interface TerminalInputWriteOptions {
  readonly recover?: (bracketed: boolean) => Promise<boolean>;
  readonly interrupted?: () => void;
  /** Queue even a single-chunk write behind pending or in-flight writes. */
  readonly queueSingle?: boolean;
  /** Frame multi-chunk writes with `plainWrite` without inspecting for bracketed paste escapes. */
  readonly plainOnly?: boolean;
  /**
   * Allow Ctrl+C or Ctrl+D in this write to skip the queue and cancel prior queued or streaming writes.
   * Defaults to `!queueSingle`.
   */
  readonly allowInterrupt?: boolean;
}

export type TerminalInputWriter = (
  data: string,
  send: SendTerminalChunk,
  options?: TerminalInputWriteOptions,
) => Promise<void>;

/**
 * Orders one terminal's input into writes that fit `terminal.write`. A split write goes one chunk
 * per round trip and later input waits behind it; other writes go out immediately, like keystrokes.
 * Ctrl+C or Ctrl+D skips the queue and cancels the input still queued or sending before it.
 */
export function createTerminalInputWriter(onIdle = () => {}): TerminalInputWriter {
  let pending: Promise<void> | null = null;
  const immediate = new Set<Promise<void>>();
  let interrupts = 0;

  let closeInterruptedPaste: (() => Promise<boolean>) | null = null;
  const closePaste = async () => {
    if (closeInterruptedPaste === null) return true;
    if (!(await closeInterruptedPaste())) return false;
    closeInterruptedPaste = null;
    return true;
  };

  const sendChunks = async (
    data: string,
    chunks: ReadonlyArray<string>,
    send: SendTerminalChunk,
    recover: (bracketed: boolean) => Promise<boolean>,
    interrupted: () => void,
    plainOnly: boolean,
    generation: number,
  ) => {
    if (closeInterruptedPaste !== null && !(await closePaste())) {
      interrupted();
      return;
    }
    const split = chunks.length > 1;
    const bracketed =
      !plainOnly && split && data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~");
    let opened = false;
    const cancelled = () => generation !== interrupts;
    try {
      for (const [index, chunk] of chunks.entries()) {
        if (cancelled()) return;
        const phase = terminalWritePhase(index, chunks.length);
        const result = await send(
          chunk,
          phase ? (bracketed ? { bracketedPaste: phase } : { plainWrite: phase }) : undefined,
          cancelled,
        );
        if (result !== true) {
          if (result !== "not-dispatched") opened = split;
          if (opened && !cancelled()) interrupted();
          return;
        }
        opened = split;
      }
      opened = false;
    } finally {
      if (opened) {
        if (bracketed) {
          closeInterruptedPaste = () => recover(true);
          await closePaste();
        } else {
          await recover(false);
        }
      }
    }
  };

  return (data, send, options) => {
    const idle = () => {
      if (pending === null && immediate.size === 0 && closeInterruptedPaste === null) onIdle();
    };
    const chunks = chunkTerminalWrite(data);
    if (chunks.length === 0) {
      idle();
      return Promise.resolve();
    }
    const queueSingle = options?.queueSingle ?? false;
    const plainOnly = options?.plainOnly ?? false;
    const allowInterrupt = options?.allowInterrupt ?? !queueSingle;
    const recover =
      options?.recover ??
      (async (bracketed) =>
        (await (bracketed
          ? send("\x1b[201~", { bracketedPaste: "abort" })
          : send("", { plainWrite: "abort" }))) === true);
    const interrupted = options?.interrupted ?? (() => {});
    const interrupt = allowInterrupt && chunks.length === 1 && isInterrupt(data);
    if (interrupt) interrupts += 1;
    const generation = interrupts;
    const run = () => sendChunks(data, chunks, send, recover, interrupted, plainOnly, generation);
    if (
      !queueSingle &&
      (pending === null || interrupt) &&
      closeInterruptedPaste === null &&
      chunks.length === 1
    ) {
      const current = run();
      immediate.add(current);
      void current.then(
        () => {
          immediate.delete(current);
          idle();
        },
        () => {
          immediate.delete(current);
          idle();
        },
      );
      return current;
    }
    const previous = pending ?? (immediate.size > 0 ? Promise.allSettled(immediate) : null);
    const current = previous === null ? run() : previous.then(run, run);
    pending = current;
    const reset = () => {
      if (pending === current) pending = null;
      idle();
    };
    void current.then(reset, reset);
    return current;
  };
}

const KITTY_INTERRUPT = /\x1b\[(?:99|100)(?::[\d:]*)?;(\d+)(?::1)?(?:;[\d:]*)?u/g;
/** Ctrl+C or Ctrl+D, as raw control bytes or as Kitty keyboard protocol presses (lock keys ignored). */
function isInterrupt(data: string) {
  if (/[\x03\x04]/.test(data)) return true;
  for (const [, modifiers] of data.matchAll(KITTY_INTERRUPT)) {
    if (((Number(modifiers) - 1) & ~(64 | 128)) === 4) return true;
  }
  return false;
}

const writers = new Map<string, TerminalInputWriter>();

/** Retain ordering and framing obligations until acknowledged, across terminal view remounts. */
export function terminalInputWriter(key: string): TerminalInputWriter {
  const existing = writers.get(key);
  if (existing) return existing;
  const writer = createTerminalInputWriter(() => {
    if (writers.get(key) === writer) writers.delete(key);
  });
  writers.set(key, writer);
  return writer;
}
