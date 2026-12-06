// "Allow <server> in this thread": the upstream MCP servers whose tools code-mode scripts in one
// thread may call without a card. Onicode's own list, the only truth on both providers: the
// upstream row reads it, and no provider stores a copy. An allow is for the config it was given
// under: once the thread runs that name with another command, URL or values, the row is dropped.
import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { UpstreamMcpPool } from "./UpstreamMcpPool.ts";

export class CodeModeServerAllowsError extends Schema.TaggedError<CodeModeServerAllowsError>()(
  "CodeModeServerAllowsError",
  {
    threadId: Schema.String,
    operation: Schema.Literals(["add", "revoke"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.operation === "add"
      ? "Couldn't allow the server in this thread."
      : "Couldn't revoke the server's allow in this thread.";
  }
}

export class CodeModeServerAllows extends Context.Service<
  CodeModeServerAllows,
  {
    /**
     * Sorted names. A failed read is an empty list, so scripts ask rather than run unasked. A row
     * whose config the thread no longer runs is deleted and left out.
     */
    readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    readonly add: (
      threadId: ThreadId,
      servers: ReadonlyArray<string>,
    ) => Effect.Effect<void, CodeModeServerAllowsError>;
    readonly revoke: (
      threadId: ThreadId,
      server: string,
    ) => Effect.Effect<void, CodeModeServerAllowsError>;
  }
>()("onicode/codeMode/upstream/CodeModeServerAllows") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pool = Option.getOrUndefined(yield* Effect.serviceOption(UpstreamMcpPool));
  const digestOf = (threadId: ThreadId, server: string) =>
    pool === undefined ? Effect.undefined : pool.fingerprint(threadId, server);

  const list = Effect.fn("CodeModeServerAllows.list")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly server: string; readonly config_digest: string | null }>`
        SELECT server, config_digest FROM code_mode_server_allows
        WHERE thread_id = ${threadId}
        ORDER BY server ASC
      `;
      // Before the thread's first prime its config is unknown, and none of its tools can run yet.
      const moved = yield* Effect.filter(rows, (row) =>
        digestOf(threadId, row.server).pipe(
          Effect.map((current) => current !== undefined && current !== row.config_digest),
        ),
      );
      yield* Effect.forEach(
        moved,
        (row) => sql`
          DELETE FROM code_mode_server_allows
          WHERE thread_id = ${threadId} AND server = ${row.server}
        `,
        { discard: true },
      );
      return rows.filter((row) => !moved.includes(row)).map((row) => row.server);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the thread's code-mode server allows.", {
            threadId,
            cause,
          }).pipe(Effect.as<ReadonlyArray<string>>([])),
        ),
      ),
  );

  const add = Effect.fn("CodeModeServerAllows.add")(
    function* (threadId: ThreadId, servers: ReadonlyArray<string>) {
      if (servers.length === 0) return;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* Effect.forEach([...new Set(servers)], (server) =>
        digestOf(threadId, server).pipe(Effect.map((digest) => ({ server, digest }))),
      );
      yield* sql.withTransaction(
        Effect.forEach(
          rows,
          ({ server, digest }) => sql`
            INSERT INTO code_mode_server_allows (thread_id, server, created_at, config_digest)
            VALUES (${threadId}, ${server}, ${createdAt}, ${digest ?? null})
            ON CONFLICT (thread_id, server) DO UPDATE SET config_digest = excluded.config_digest
          `,
          { discard: true },
        ),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new CodeModeServerAllowsError({ threadId, operation: "add", cause }),
        ),
      ),
  );

  const revoke = Effect.fn("CodeModeServerAllows.revoke")(
    function* (threadId: ThreadId, server: string) {
      yield* sql`
        DELETE FROM code_mode_server_allows
        WHERE thread_id = ${threadId} AND server = ${server}
      `;
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new CodeModeServerAllowsError({ threadId, operation: "revoke", cause }),
        ),
      ),
  );

  return CodeModeServerAllows.of({ list, add, revoke });
});

export const layer = Layer.effect(CodeModeServerAllows, make);
