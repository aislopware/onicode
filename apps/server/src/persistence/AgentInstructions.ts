import { type ProjectId, ProviderThreadId, RunId, ThreadId } from "@onicode/contracts";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "./Errors.ts";

/** `environment`, `project:<id>`, `shared`, or `repo:<repoScopeKey>`. */
export type AgentInstructionsScopeKey =
  | "environment"
  | `project:${string}`
  | "shared"
  | `repo:${string}`;

export const projectScopeKey = (projectId: ProjectId): AgentInstructionsScopeKey =>
  `project:${projectId}`;

export const repoInstructionsScopeKey = (repoScopeKey: string): AgentInstructionsScopeKey =>
  `repo:${repoScopeKey}`;

export interface StoredInstructions {
  readonly text: string;
  readonly updatedAt: string;
}

export interface InstructionsDeliveryRecord {
  readonly providerThreadId: ProviderThreadId;
  readonly threadId: ThreadId;
  readonly nativeThreadId: string | null;
  readonly runId: RunId;
  readonly hash: string;
  readonly deliveredAt: string;
}

/** A delivery row with what the projection says happened to its conversation since. */
export interface InstructionsDeliveryFacts extends InstructionsDeliveryRecord {
  /** False when the delivering run is gone, was rolled back, or never reached its provider. */
  readonly runStands: boolean;
  /** A compaction that did not restate the block ran in the delivering run or a later one. */
  readonly compacted: boolean;
  /** A later fresh-context run (`/clear`) started. */
  readonly cleared: boolean;
}

export class AgentInstructionsRepository extends Context.Service<
  AgentInstructionsRepository,
  {
    readonly get: (
      key: AgentInstructionsScopeKey,
    ) => Effect.Effect<Option.Option<StoredInstructions>, PersistenceSqlError>;
    /**
     * Writes `text`, or removes the scope when it is empty. With `expected`, writes only when the
     * stored `updatedAt` still equals it (null: none stored) and returns false otherwise.
     */
    readonly set: (input: {
      readonly key: AgentInstructionsScopeKey;
      readonly text: string;
      readonly updatedAt: string;
      readonly expected?: string | null;
    }) => Effect.Effect<boolean, PersistenceSqlError>;
    readonly deleteScope: (
      key: AgentInstructionsScopeKey,
    ) => Effect.Effect<void, PersistenceSqlError>;
    readonly getDelivery: (
      providerThreadId: ProviderThreadId,
    ) => Effect.Effect<Option.Option<InstructionsDeliveryFacts>, PersistenceSqlError>;
    readonly putDelivery: (
      record: InstructionsDeliveryRecord,
    ) => Effect.Effect<void, PersistenceSqlError>;
    readonly hasDeliveries: (threadId: ThreadId) => Effect.Effect<boolean, PersistenceSqlError>;
  }
>()("onicode/persistence/AgentInstructions/AgentInstructionsRepository") {}

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readRow = (key: AgentInstructionsScopeKey) =>
    sql<{ readonly text: string; readonly updated_at: string }>`
      SELECT text, updated_at FROM agent_instructions WHERE scope_key = ${key}
    `.pipe(
      Effect.map((rows) =>
        rows[0] === undefined
          ? Option.none<StoredInstructions>()
          : Option.some({ text: rows[0].text, updatedAt: rows[0].updated_at }),
      ),
    );

  return AgentInstructionsRepository.of({
    get: Effect.fn("AgentInstructionsRepository.get")(function* (key) {
      return yield* readRow(key).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(sqlError("getAgentInstructions")),
      );
    }),
    set: Effect.fn("AgentInstructionsRepository.set")(function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (input.expected !== undefined) {
              const current = yield* readRow(input.key);
              const currentAt = Option.isSome(current) ? current.value.updatedAt : null;
              if (currentAt !== input.expected) return false;
            }
            if (input.text === "") {
              yield* sql`DELETE FROM agent_instructions WHERE scope_key = ${input.key}`;
            } else {
              yield* sql`
                INSERT INTO agent_instructions (scope_key, text, updated_at)
                VALUES (${input.key}, ${input.text}, ${input.updatedAt})
                ON CONFLICT (scope_key) DO UPDATE SET
                  text = excluded.text,
                  updated_at = excluded.updated_at
              `;
            }
            return true;
          }),
        )
        .pipe(Effect.mapError(sqlError("setAgentInstructions")));
    }),
    deleteScope: Effect.fn("AgentInstructionsRepository.deleteScope")(function* (key) {
      yield* sql`DELETE FROM agent_instructions WHERE scope_key = ${key}`.pipe(
        Effect.mapError(sqlError("deleteAgentInstructions")),
      );
    }),
    getDelivery: Effect.fn("AgentInstructionsRepository.getDelivery")(function* (providerThreadId) {
      // Later runs come from the thread's (thread_id, ordinal) index, and their compaction items
      // from the (run_id, ordinal) index, so the read stays small on long threads.
      const rows = yield* sql<{
        readonly provider_thread_id: string;
        readonly thread_id: string;
        readonly native_thread_id: string | null;
        readonly run_id: string;
        readonly hash: string;
        readonly delivered_at: string;
        readonly run_stands: number;
        readonly compacted: number;
        readonly cleared: number;
      }>`
        SELECT
          d.provider_thread_id,
          d.thread_id,
          d.native_thread_id,
          d.run_id,
          d.hash,
          d.delivered_at,
          (
            r.run_id IS NOT NULL
            AND r.status <> 'rolled_back'
            AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
            -- The run's last turn in this conversation dropped its prompt: the block never landed.
            AND COALESCE((
              SELECT json_extract(pt.payload_json, '$.promptDropped')
              FROM orchestration_v2_projection_run_attempts AS a
              JOIN orchestration_v2_projection_provider_turns AS pt
                ON pt.run_attempt_id = a.attempt_id
              WHERE a.run_id = d.run_id AND pt.provider_thread_id = d.provider_thread_id
              ORDER BY pt.ordinal DESC
              LIMIT 1
            ), 0) <> 1
          ) AS run_stands,
          (
            EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS later
              JOIN orchestration_v2_projection_turn_items AS item
                ON item.run_id = later.run_id AND item.type = 'compaction'
              WHERE later.thread_id = d.thread_id
                AND later.ordinal >= r.ordinal
                AND (item.provider_thread_id IS NULL OR item.provider_thread_id = d.provider_thread_id)
                -- A compaction that failed or was cancelled left the history as it was.
                AND item.status NOT IN ('failed', 'cancelled')
                -- The provider put the block back into the compacted conversation itself.
                AND COALESCE(json_extract(item.payload_json, '$.instructionsRestated'), 0) <> 1
            )
            OR COALESCE((
              SELECT json_extract(pt.payload_json, '$.nativeMetadata.compactedAt')
              FROM orchestration_v2_projection_provider_threads AS pt
              WHERE pt.provider_thread_id = d.provider_thread_id
            ), '') >= d.delivered_at
          ) AS compacted,
          EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_runs AS later
            WHERE later.thread_id = d.thread_id
              AND later.ordinal > r.ordinal
              AND later.scheduled_session = 0
              AND later.status <> 'rolled_back'
              AND json_extract(later.payload_json, '$.freshContext') = 1
              AND json_extract(later.payload_json, '$.startedAt') IS NOT NULL
          ) AS cleared
        FROM agent_instruction_deliveries AS d
        LEFT JOIN orchestration_v2_projection_runs AS r ON r.run_id = d.run_id
        WHERE d.provider_thread_id = ${providerThreadId}
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("getInstructionsDelivery")));
      const row = rows[0];
      if (row === undefined) return Option.none();
      return Option.some({
        providerThreadId: ProviderThreadId.make(row.provider_thread_id),
        threadId: ThreadId.make(row.thread_id),
        nativeThreadId: row.native_thread_id,
        runId: RunId.make(row.run_id),
        hash: row.hash,
        deliveredAt: row.delivered_at,
        runStands: row.run_stands === 1,
        compacted: row.compacted === 1,
        cleared: row.cleared === 1,
      });
    }),
    putDelivery: Effect.fn("AgentInstructionsRepository.putDelivery")(function* (record) {
      yield* sql`
        INSERT INTO agent_instruction_deliveries (
          provider_thread_id, thread_id, native_thread_id, run_id, hash, delivered_at
        )
        VALUES (
          ${record.providerThreadId}, ${record.threadId}, ${record.nativeThreadId},
          ${record.runId}, ${record.hash}, ${record.deliveredAt}
        )
        ON CONFLICT (provider_thread_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          native_thread_id = excluded.native_thread_id,
          run_id = excluded.run_id,
          hash = excluded.hash,
          delivered_at = excluded.delivered_at
      `.pipe(Effect.mapError(sqlError("putInstructionsDelivery")));
    }),
    hasDeliveries: Effect.fn("AgentInstructionsRepository.hasDeliveries")(function* (threadId) {
      const rows = yield* sql<{ readonly found: number }>`
        SELECT 1 AS found FROM agent_instruction_deliveries WHERE thread_id = ${threadId} LIMIT 1
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("hasInstructionsDeliveries")));
      return rows.length > 0;
    }),
  });
});

export const layer = Layer.effect(AgentInstructionsRepository, make);
