import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { CdpFrame } from "../../rpc/ipcEnvelope.ts";
import { CdpClosed, CdpTimeout, CdpTransportError } from "../errors.ts";
import { type CdpTransport, makeSinkBuffer } from "./CdpTransport.ts";

/**
 * The base64 size every capture must fit in. Bun's WebSocket caps a message near 128 MiB, so a
 * bigger reply would close the connection; capture paths scale their clip to stay below this.
 */
export const MAX_CAPTURE_BYTES_B64 = 120 * 1024 * 1024;

export const WS_CONNECT_TIMEOUT_MS = 5_000;

const lossyUtf8 = new TextDecoder("utf-8", { fatal: false });

const textOf = (data: unknown): string | undefined => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return lossyUtf8.decode(data);
  if (ArrayBuffer.isView(data)) {
    return lossyUtf8.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return undefined;
};

/** A frame's text and its parsed JSON; `undefined` for a frame that is not JSON. */
const decodeFrame = (data: unknown): readonly [message: unknown, text: string] | undefined => {
  const text = textOf(data);
  if (text === undefined) return undefined;
  try {
    return [JSON.parse(text), text];
  } catch {
    return undefined;
  }
};

const encodeFrame = (frame: CdpFrame): string => JSON.stringify(frame);

const URL_PATTERN = /\b(?:wss?|https?):\/\/[^\s'"<>]+/gi;
const SECRET_PATH_PATTERN = /(?:\/k\/|\/devtools\/)[^\s'"<>]+/gi;
const TOKEN_PATTERN = /(?:bearer\s+\S+|token=[^\s&'"<>]+)/gi;

const readErrorDetail = (value: unknown, depth = 0): string | undefined => {
  if (depth > 3) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const parts: Array<string> = [];
  const push = (text: unknown) => {
    if (typeof text === "string") {
      const trimmed = text.trim();
      if (trimmed.length > 0 && !parts.includes(trimmed)) parts.push(trimmed);
    }
  };
  if ("message" in value) push(value.message);
  if ("error" in value && typeof value.error === "object" && value.error !== null) {
    const nested = readErrorDetail(value.error, depth + 1);
    if (nested !== undefined) push(nested);
  }
  if ("cause" in value) {
    const nested = readErrorDetail(value.cause, depth + 1);
    if (nested !== undefined) push(nested);
  }
  if ("reason" in value) push(value.reason);
  if ("status" in value && typeof value.status === "number") push(`HTTP ${value.status}`);
  if ("statusCode" in value && typeof value.statusCode === "number") {
    push(`HTTP ${value.statusCode}`);
  }
  return parts.length > 0 ? parts.join(": ") : undefined;
};

const failureReasonFromEvent = (event: unknown): string => {
  const raw = readErrorDetail(event);
  if (raw === undefined) return "WebSocket handshake failed";
  const sanitized = raw
    .replace(URL_PATTERN, "<redacted-url>")
    .replace(SECRET_PATH_PATTERN, "<redacted-path>")
    .replace(TOKEN_PATTERN, "<redacted>");
  return sanitized.length > 0
    ? `WebSocket handshake failed: ${sanitized}`
    : "WebSocket handshake failed";
};

/**
 * A CDP connection over a WebSocket (`webSocketDebuggerUrl`), closed with its scope. The URL is
 * never put in an error: a host endpoint may carry a token in its path.
 */
export const connect = Effect.fn("WsTransport.connect")(function* (
  url: string,
  options?: { readonly connectTimeoutMs?: number },
) {
  const connectTimeoutMs = options?.connectTimeoutMs ?? WS_CONNECT_TIMEOUT_MS;
  const buffer = makeSinkBuffer();

  const socket = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        return ws;
      },
      catch: (cause) =>
        new CdpTransportError({
          reason: cause instanceof Error ? cause.name : "the WebSocket could not be created",
        }),
    }),
    (ws) =>
      Effect.sync(() => {
        buffer.close();
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
      }),
  );

  socket.addEventListener("message", (event) => {
    const decoded = decodeFrame(event.data);
    if (decoded !== undefined) buffer.frame(decoded[0], decoded[1]);
  });
  socket.addEventListener("close", () => buffer.close());

  yield* Effect.callback<void, CdpTransportError>((resume) => {
    if (socket.readyState === WebSocket.OPEN) return resume(Effect.void);
    const opened = () => {
      cleanup();
      resume(Effect.void);
    };
    const failed = (event: Event) => {
      cleanup();
      resume(Effect.fail(new CdpTransportError({ reason: failureReasonFromEvent(event) })));
    };
    const cleanup = () => {
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", failed);
    };
    socket.addEventListener("open", opened);
    socket.addEventListener("error", failed);
    socket.addEventListener("close", failed);
    return Effect.sync(cleanup);
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(connectTimeoutMs),
      orElse: () => Effect.fail(new CdpTimeout({ timeoutMs: connectTimeoutMs })),
    }),
  );

  const transport: CdpTransport = {
    send: (frame) =>
      Effect.suspend(() => {
        if (buffer.isEnded() || socket.readyState !== WebSocket.OPEN)
          return Effect.fail(new CdpClosed());
        return Effect.try({
          try: () => socket.send(encodeFrame(frame)),
          catch: () => {
            buffer.close();
            return new CdpClosed();
          },
        });
      }),
    start: buffer.start,
  };
  return transport;
});
