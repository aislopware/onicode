import type { ProjectId, RunId, ThreadId, TurnItemId } from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ISOLATED_NOTE, PANEL_NOTE } from "../browserUse/BrowserUseService.ts";
import * as HubExecControl from "../codeMode/HubExecControl.ts";
import * as UpstreamMcpTypings from "../codeMode/upstream/UpstreamMcpTypings.ts";
import * as MemoryService from "../memory/MemoryService.ts";

export const MCP_APP_MODEL_CONTEXT_MAX_BYTES = 16 * 1024;

export class McpAppModelContextError extends Schema.TaggedError<McpAppModelContextError>()(
  "McpAppModelContextError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

export interface McpAppModelContextEntry {
  readonly itemId: string;
  readonly server: string;
  readonly tool: string;
  readonly text: string;
  /** ISO time the app last set the note. */
  readonly updatedAt: string;
}

export class McpAppModelContext extends Context.Service<
  McpAppModelContext,
  {
    /** Empty text removes the app's context. */
    readonly set: (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly server: string;
      readonly tool: string;
      readonly text: string;
    }) => Effect.Effect<void, McpAppModelContextError>;
    /** The notes of the conversation `runId` continues. */
    readonly forThread: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<ReadonlyArray<McpAppModelContextEntry>, McpAppModelContextError>;
  }
>()("onicode/mcpApps/McpAppModelContext") {}

/**
 * The script globals a code-mode thread can't call, for its turn context, so a script never tries
 * one; undefined when it has them all.
 */
export const codeModeOffNote = (
  capabilities: ReadonlySet<string>,
  /** The session drives the desktop through the direct computer server, where `computer.*` isn't offered. */
  directComputer = false,
) => {
  const off = [
    ...(capabilities.has("browser-use") ? [] : ["browser.*"]),
    ...(capabilities.has("device") ? [] : ["device.*"]),
    ...(capabilities.has("computer") || directComputer ? [] : ["computer.*"]),
  ];
  if (off.length === 0) return undefined;
  const panel =
    !capabilities.has("browser-use") && capabilities.has("preview")
      ? " `oni.preview.*` works the Browser panel."
      : "";
  return `Not in this thread: ${off.join(", ")}. Each needs a setting; a call names it.${panel}`;
};

/**
 * Which browser a code-mode thread's `browser.*` drives, and the globals it can't call. They go per
 * turn, so the static code-mode index stays byte-stable; no update time, since only a setting
 * change changes them.
 */
const codeModeSurfaceEntries = Effect.fn("McpAppModelContext.codeModeSurfaces")(function* (
  threadId: ThreadId,
) {
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(sessions)) return [];
  const session = yield* sessions.value.read(threadId);
  const capabilities = session?.capabilities;
  if (capabilities?.has("code-mode") !== true) return [];
  const offNote = codeModeOffNote(capabilities, session?.computerMcpServer !== undefined);
  const off = offNote === undefined ? [] : [{ key: "code_mode_off", text: offNote }];
  const browserUse = session?.browserUse;
  if (browserUse === undefined || !capabilities.has("browser-use")) return off;
  const note =
    browserUse.target === "panel"
      ? PANEL_NOTE
      : browserUse.target === "isolated"
        ? ISOLATED_NOTE
        : undefined;
  return [
    ...off,
    {
      key: "code_mode_browser",
      text: `browser.* drives the ${browserUse.target} browser.${note === undefined ? "" : ` ${note}`}`,
    },
  ];
});

/**
 * The project's memory index under one fixed key. Adapters send it whole once, then on a change
 * only the lines that changed while they still hold the copy they sent, else whole again.
 */
const memoryEntry = Effect.fn("McpAppModelContext.memory")(function* (
  projectId: ProjectId,
  driver: string | undefined,
  conversation: MemoryService.MemoryConversation | undefined,
) {
  const memory = yield* Effect.serviceOption(MemoryService.MemoryService);
  if (Option.isNone(memory)) return [];
  return [
    {
      key: MEMORY_APP_CONTEXT_KEY,
      text: yield* memory.value.indexFor(projectId, driver, conversation),
      lineDelta: true as const,
    },
  ];
});

const MEMORY_APP_CONTEXT_KEY = "onicode_memory";

/** The run's notes as a provider turn or steer sends them; a failed read sends none. */
export const forProvider = Effect.fn("McpAppModelContext.forProvider")(function* (
  modelContext: McpAppModelContext["Service"],
  threadId: ThreadId,
  runId: RunId,
  projectId: ProjectId | undefined,
  /** The turn's provider driver, for the memory index's size metric. */
  driver?: string,
  /** When the turn's provider thread began, so the index marks notes changed since. */
  conversationStartedAt?: DateTime.Utc,
) {
  const entries = yield* modelContext
    .forThread(threadId, runId)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read MCP app model context.", { cause }).pipe(
          Effect.as([] as ReadonlyArray<McpAppModelContextEntry>),
        ),
      ),
    );
  const notes: ReadonlyArray<{ key: string; text: string; updatedAt?: string }> = entries.map(
    (entry) => ({
      // The item id alone is unique and needs no escaping; server and
      // tool names are free text that would break the tag Codex wraps
      // the context in.
      key: `mcp_app_${entry.itemId.replace(/[^\w.-]/g, "_")}`,
      text: entry.text,
      updatedAt: entry.updatedAt,
    }),
  );
  const typings = yield* Effect.serviceOption(UpstreamMcpTypings.UpstreamMcpTypings);
  const browser: ReadonlyArray<{ key: string; text: string; lineDelta?: true }> = [
    ...(projectId === undefined
      ? []
      : yield* memoryEntry(
          projectId,
          driver,
          conversationStartedAt === undefined
            ? undefined
            : { threadId, startedAt: conversationStartedAt },
        )),
    ...(yield* codeModeSurfaceEntries(threadId)),
    // One key whose text changes only with the servers' tools, so adapters resend it only then.
    ...(Option.isSome(typings) && (yield* typings.value.hasServers(threadId))
      ? [{ key: "code_mode_mcp_docs", text: yield* typings.value.note(threadId) }]
      : []),
  ];
  const execs = yield* Effect.serviceOption(HubExecControl.HubExecControl);
  // Both pending until `contextDelivered`: a turn that never starts must not lose them.
  const journal = Option.isSome(execs) ? yield* execs.value.pendingJournal(threadId) : undefined;
  const changed = Option.isSome(typings) ? yield* typings.value.pendingChanges(threadId) : [];
  if (journal === undefined && changed.length === 0) return [...notes, ...browser];
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  return [
    ...notes,
    ...browser,
    ...(journal === undefined
      ? []
      : [
          {
            key: "code_mode_journal",
            text: `Your last run_code script was stopped before its result reached you. Its calls, as "seq op outcome time":\n${journal.text}`,
            updatedAt,
          },
        ]),
    ...(changed.length === 0 || Option.isNone(typings)
      ? []
      : [
          {
            key: "code_mode_mcp_typings",
            text: `The typings of these MCP servers changed since your last turn: ${changed.join(", ")}. Read their files in ${typings.value.dir(threadId)} before calling them.`,
            updatedAt,
          },
        ]),
  ];
});

/** The provider took the turn or steer `forProvider` built its notes for. */
export const contextDelivered = Effect.fn("McpAppModelContext.contextDelivered")(function* (
  threadId: ThreadId,
) {
  const typings = yield* Effect.serviceOption(UpstreamMcpTypings.UpstreamMcpTypings);
  if (Option.isSome(typings)) yield* typings.value.changesDelivered(threadId);
  const execs = yield* Effect.serviceOption(HubExecControl.HubExecControl);
  if (Option.isSome(execs)) yield* execs.value.journalDelivered(threadId);
});

export const layer = Layer.effect(
  McpAppModelContext,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fail = (cause: unknown) => new McpAppModelContextError({ cause });

    const set = Effect.fn("McpAppModelContext.set")(function* (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly server: string;
      readonly tool: string;
      readonly text: string;
    }) {
      if (input.text.trim() === "") {
        yield* sql`
          DELETE FROM mcp_app_model_context
          WHERE thread_id = ${input.threadId} AND item_id = ${input.itemId}
        `.pipe(Effect.mapError(fail));
        return;
      }
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, updated_at)
        VALUES (${input.threadId}, ${input.itemId}, ${input.server}, ${input.tool}, ${input.text}, ${updatedAt})
        ON CONFLICT(thread_id, item_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
      `.pipe(Effect.mapError(fail));
    });

    const forThread = Effect.fn("McpAppModelContext.forThread")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      // Match by id across fork lineage; later source rollbacks leave the fork's copy intact,
      // while a started, not rolled back, /clear (fresh, not scheduled) run on this thread drops older notes. A
      // scheduled fresh session sees only its own notes, and the main conversation none of them.
      // Runs carry the event sink's `scheduled_session` mark (see migration 131).
      return yield* sql<McpAppModelContextEntry>`
        WITH target AS (
          -- Mirrors scheduledConversationStart: a session's provider threads name its first run.
          SELECT (
            SELECT pt.first_run_ordinal
            FROM orchestration_v2_projection_runs AS r
            JOIN orchestration_v2_projection_provider_threads AS pt
              ON pt.provider_thread_id = r.provider_thread_id
            WHERE r.run_id = ${runId}
              AND r.thread_id = ${threadId}
              AND r.scheduled_session = 1
          ) AS session
        ),
        boundary AS (
          SELECT COALESCE(MAX(b.ordinal), 0) AS min_ordinal
          FROM orchestration_v2_projection_runs AS b
          WHERE b.thread_id = ${threadId}
            AND json_extract(b.payload_json, '$.freshContext') = 1
            AND b.status NOT IN ('queued', 'rolled_back')
            -- Mirrors startedFreshRun: a run that never started or was rolled back cleared nothing.
            AND NOT (
              b.status IN ('cancelled', 'rolled_back')
              AND json_extract(b.payload_json, '$.startedAt') IS NULL
              AND json_extract(b.payload_json, '$.restartContinuationOfRunId') IS NULL
            )
            -- Mirrors conversationRuns: the run starts afresh even before its session is known.
            AND (b.scheduled_session = 0 OR b.run_id = ${runId})
        )
        SELECT context.item_id AS "itemId", context.server, context.tool, context.text,
          context.updated_at AS "updatedAt"
        FROM mcp_app_model_context AS context
        CROSS JOIN target
        CROSS JOIN boundary
        JOIN orchestration_v2_projection_turn_items AS item
          ON item.turn_item_id = context.item_id
        LEFT JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = item.run_id
        LEFT JOIN orchestration_v2_projection_provider_threads AS session_thread
          ON run.thread_id = context.thread_id
          AND run.scheduled_session = 1
          AND session_thread.provider_thread_id = run.provider_thread_id
        WHERE context.thread_id = ${threadId}
          AND (
            run.status IS NULL
            OR run.status <> 'rolled_back'
            OR run.thread_id <> context.thread_id
          )
          AND CASE
            WHEN target.session IS NOT NULL THEN session_thread.first_run_ordinal = target.session
            ELSE session_thread.first_run_ordinal IS NULL
              AND (
                boundary.min_ordinal = 0
                OR (run.thread_id = context.thread_id AND run.ordinal >= boundary.min_ordinal)
              )
          END
        ORDER BY context.updated_at, context.item_id
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(fail));
    });

    return McpAppModelContext.of({ set, forThread });
  }),
);

export const layerEmpty = Layer.succeed(
  McpAppModelContext,
  McpAppModelContext.of({
    set: Effect.fn("McpAppModelContext.set")(function () {
      return Effect.void;
    }),
    forThread: Effect.fn("McpAppModelContext.forThread")(function () {
      return Effect.succeed([]);
    }),
  }),
);
