// oxlint-disable effecttsgo/global-json-in-effect -- parses opaque MCP response payloads that each caller decodes with its own schema
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { readText, sseDataLines } from "./mcpSse.ts";

// Interrupting a read cannot settle the promise parked on read(), so the reader is cancelled
// from a finalizer instead; that settles the read and closes the body.
const scopedReader = (body: ReadableStream<Uint8Array>) =>
  Effect.acquireRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.promise(() =>
        reader
          .cancel()
          .catch(() => undefined)
          .then(() => reader.releaseLock()),
      ),
  );

export const discardResponseBody = (response: Response): Effect.Effect<void> =>
  Effect.promise(() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve());

export function responsePayloads<E>(
  response: Response,
  onError: (cause: unknown) => E,
): Stream.Stream<unknown, E> {
  if (response.status === 202 || response.status === 204) {
    return Stream.unwrap(discardResponseBody(response).pipe(Effect.as(Stream.empty)));
  }
  const body = response.body;
  if (body === null) return Stream.empty;
  const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
  if (mediaType.toLowerCase() === "text/event-stream") {
    return Stream.unwrap(
      scopedReader(body).pipe(
        Effect.map((reader) => Stream.fromAsyncIterable(sseDataLines(reader), onError)),
      ),
    ).pipe(Stream.mapEffect((data) => Effect.try({ try: () => JSON.parse(data), catch: onError })));
  }
  return Stream.unwrap(
    scopedReader(body).pipe(
      Effect.flatMap((reader) =>
        Effect.tryPromise({ try: () => readText(reader), catch: onError }),
      ),
      Effect.flatMap((text) =>
        text.trim().length === 0
          ? Effect.succeed(Stream.empty)
          : Effect.try({ try: () => JSON.parse(text) as unknown, catch: onError }).pipe(
              Effect.map((payload) => Stream.fromIterable([payload])),
            ),
      ),
    ),
  );
}
