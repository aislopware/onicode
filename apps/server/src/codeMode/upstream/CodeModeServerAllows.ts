// "Allow <server> in this thread": the upstream MCP servers whose tools code-mode scripts in one
// thread may call without a card. Onicode's own list, the only truth on both providers: agy's
// decision gets it as its rules, Claude's upstream row reads it, and no provider stores a copy.
import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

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
    /** Sorted names. A failed read is an empty list, so scripts ask rather than run unasked. */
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

  const list = Effect.fn("CodeModeServerAllows.list")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly server: string }>`
        SELECT server FROM code_mode_server_allows
        WHERE thread_id = ${threadId}
        ORDER BY server ASC
      `;
      return rows.map((row) => row.server);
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
      yield* sql.withTransaction(
        Effect.forEach(
          [...new Set(servers)],
          (server) => sql`
            INSERT INTO code_mode_server_allows (thread_id, server, created_at)
            VALUES (${threadId}, ${server}, ${createdAt})
            ON CONFLICT (thread_id, server) DO NOTHING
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
