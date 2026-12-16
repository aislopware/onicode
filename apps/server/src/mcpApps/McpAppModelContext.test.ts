import {
  type AgentBrowserUseTarget,
  ExecId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import { assert, it } from "@effect/vitest";
import type { McpProviderSessionConfig } from "@onicode/provider-core/server/mcpSession";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { ISOLATED_NOTE, PANEL_NOTE } from "../browserUse/BrowserUseService.ts";
import { makeCells } from "../codeMode/CodeModeContext.ts";
import * as HubExecControl from "../codeMode/HubExecControl.ts";
import * as UpstreamMcpTypings from "../codeMode/upstream/UpstreamMcpTypings.ts";
import * as MemoryService from "../memory/MemoryService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.merge(database, McpAppModelContext.layer.pipe(Layer.provide(database))),
);

const threadId = ThreadId.make("thread-context");
const forkId = ThreadId.make("thread-context-fork");

const insertAppItem = (itemId: string, runId: string, runStatus: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, ${runId.length}, 'codex', ${runStatus}, '2026-01-01', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${itemId}, ${threadId}, ${runId}, 0, 'dynamic_tool', 'completed', '2026-01-01', '{}')
    `;
  });

layer("McpAppModelContext", (it) => {
  it.effect("sends only apps still in the thread's history, including a fork's", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* McpAppModelContext.McpAppModelContext;
      yield* insertAppItem("item-kept", "run-a", "completed");
      yield* insertAppItem("item-rolled-back", "run-bb", "rolled_back");
      const set = (thread: ThreadId, itemId: string, text: string) =>
        store.set({
          threadId: thread,
          itemId: TurnItemId.make(itemId),
          server: "todos",
          tool: "list_todos",
          text,
        });
      yield* set(threadId, "item-kept", "kept");
      yield* set(threadId, "item-rolled-back", "from a rolled-back run");
      yield* set(threadId, "item-deleted", "from an item that is gone");

      yield* set(forkId, "item-kept", "from the fork");
      yield* set(forkId, "item-rolled-back", "inherited before the rollback");

      const texts = (thread: ThreadId, runId: string) =>
        store
          .forThread(thread, RunId.make(runId))
          .pipe(Effect.map((entries) => entries.map((entry) => entry.text)));
      assert.deepEqual(yield* texts(threadId, "run-a"), ["kept"]);
      assert.deepEqual(yield* texts(forkId, "run-fork"), [
        "from the fork",
        "inherited before the rollback",
      ]);

      yield* set(threadId, "item-kept", "");
      assert.deepEqual(yield* texts(threadId, "run-a"), []);
    }),
  );

  it.effect("drops pre-/clear MCP app notes, but not for a restarted scheduled fresh run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* McpAppModelContext.McpAppModelContext;
      const clearedThread = ThreadId.make("thread-cleared-context");

      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json, scheduled_session)
        VALUES
          ('run-before-clear', ${clearedThread}, 1, 'codex', 'completed', '2026-01-01', '{"startedAt":"2026-01-01"}', 0),
          ('run-clear', ${clearedThread}, 2, 'codex', 'completed', '2026-01-02', '{"freshContext":true,"startedAt":"2026-01-02","userMessageId":"msg-clear"}', 0),
          ('run-after-clear', ${clearedThread}, 3, 'codex', 'completed', '2026-01-03', '{"startedAt":"2026-01-03"}', 0),
          ('run-scheduled-fresh', ${clearedThread}, 4, 'codex', 'completed', '2026-01-04', '{"freshContext":true,"startedAt":"2026-01-04","userMessageId":"msg-restart"}', 1)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('item-before-clear', ${clearedThread}, 'run-before-clear', 1, 'dynamic_tool', 'completed', '2026-01-01', '{}'),
          ('item-after-clear', ${clearedThread}, 'run-after-clear', 2, 'dynamic_tool', 'completed', '2026-01-03', '{}'),
          ('item-scheduled-prompt', ${clearedThread}, 'run-scheduled-fresh', 3, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-scheduled","scheduledTaskId":"sched-1"}'),
          ('item-restart-prompt', ${clearedThread}, 'run-scheduled-fresh', 4, 'user_message', 'completed', '2026-01-04', '{"messageId":"msg-restart"}')
      `;

      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-before-clear"),
        server: "todos",
        tool: "list_todos",
        text: "stale pre-clear note",
      });
      yield* TestClock.adjust("1 millis");
      yield* store.set({
        threadId: clearedThread,
        itemId: TurnItemId.make("item-after-clear"),
        server: "todos",
        tool: "list_todos",
        text: "fresh post-clear note",
      });

      const entries = yield* store.forThread(clearedThread, RunId.make("run-after-clear"));
      assert.deepEqual(
        entries.map((entry) => entry.text),
        ["fresh post-clear note"],
      );

      yield* sql`
        UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run-clear'
      `;
      const afterRollback = yield* store.forThread(clearedThread, RunId.make("run-after-clear"));
      assert.deepEqual(
        afterRollback.map((entry) => entry.text),
        ["stale pre-clear note", "fresh post-clear note"],
      );
    }),
  );

  it.effect("keeps a scheduled fresh session's notes apart from the main conversation", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* McpAppModelContext.McpAppModelContext;
      const scheduledThread = ThreadId.make("thread-scheduled-context");

      // The event sink's mark decides, so the session's first prompt is not read again.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json, scheduled_session)
        VALUES
          ('run-main', ${scheduledThread}, 1, 'codex', 'pt-main', 'completed', '2026-01-01', '{"startedAt":"2026-01-01"}', 0),
          ('run-scheduled', ${scheduledThread}, 2, 'codex', 'pt-scheduled', 'completed', '2026-01-02', '{"freshContext":true,"startedAt":"2026-01-02"}', 1),
          ('run-main-later', ${scheduledThread}, 3, 'codex', 'pt-main', 'running', '2026-01-03', '{"startedAt":"2026-01-03"}', 0)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, first_run_ordinal, updated_at, payload_json)
        VALUES
          ('pt-main', ${scheduledThread}, 'codex', 'active', 1, '2026-01-03', '{}'),
          ('pt-scheduled', ${scheduledThread}, 'codex', 'active', 2, '2026-01-02', '{"scheduledSession":true}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('item-main-app', ${scheduledThread}, 'run-main', 1, 'dynamic_tool', 'completed', '2026-01-01', '{}'),
          ('item-scheduled-app', ${scheduledThread}, 'run-scheduled', 3, 'dynamic_tool', 'completed', '2026-01-02', '{}')
      `;
      for (const [itemId, text] of [
        ["item-main-app", "main note"],
        ["item-scheduled-app", "scheduled note"],
      ] as const) {
        yield* store.set({
          threadId: scheduledThread,
          itemId: TurnItemId.make(itemId),
          server: "todos",
          tool: "list_todos",
          text,
        });
      }

      const texts = (runId: string) =>
        store
          .forThread(scheduledThread, RunId.make(runId))
          .pipe(Effect.map((entries) => entries.map((entry) => entry.text)));
      assert.deepEqual(yield* texts("run-main-later"), ["main note"]);
      assert.deepEqual(yield* texts("run-scheduled"), ["scheduled note"]);

      // Another thread's run with a matching first_run_ordinal must not select this thread's scheduled session.
      const otherThread = ThreadId.make("thread-scheduled-other");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
        VALUES
          ('run-other-thread', ${otherThread}, 2, 'codex', 'pt-other', 'running', '2026-01-03', '{"startedAt":"2026-01-03"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, first_run_ordinal, updated_at, payload_json)
        VALUES
          ('pt-other', ${otherThread}, 'codex', 'active', 2, '2026-01-03', '{}')
      `;
      assert.deepEqual(yield* texts("run-other-thread"), ["main note"]);
    }),
  );

  it.effect(
    "adds an interrupted script's journal and changed typings until delivered, and names a thread's MCP typings folder while it has servers",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* McpAppModelContext.McpAppModelContext;
        const execs = yield* HubExecControl.HubExecControl;
        const runId = RunId.make("run-journal");
        const execId = ExecId.make("exec-journal");
        const changes: Array<string> = [];
        let served = false;
        const typings = Layer.mock(UpstreamMcpTypings.UpstreamMcpTypings)({
          dir: () => "/state/code-mode-mcp-docs/thread-context",
          hasServers: () => Effect.sync(() => served),
          note: () =>
            Effect.succeed("mcp.* typings are in /state/code-mode-mcp-docs/thread-context."),
          pendingChanges: () => Effect.sync(() => [...changes]),
          changesDelivered: () =>
            Effect.sync(() => {
              changes.length = 0;
            }),
        });
        const forProvider = McpAppModelContext.forProvider(store, threadId, runId, undefined).pipe(
          Effect.provide(typings),
        );
        const delivered = McpAppModelContext.contextDelivered(threadId).pipe(
          Effect.provide(typings),
        );
        const keys = forProvider.pipe(Effect.map((entries) => entries.map((entry) => entry.key)));
        const join = yield* execs.launch(
          {
            execId,
            threadId,
            runId,
            cells: makeCells({ background: false, capabilities: new Set() }),
            journal: () => ({ execId, rows: [], text: "1 oni.threads.read ok 3ms" }),
            threadClosed: Effect.undefined,
          },
          Effect.never,
        );
        assert.deepEqual(yield* keys, []);

        yield* execs.stop(execId, "interrupted");
        assert.equal((yield* Effect.flip(join)).reason, "stopped");
        changes.push("linear", "sentry");
        const [journal, changed] = yield* forProvider;
        assert.equal(journal?.key, "code_mode_journal");
        assert.include(journal?.text, "1 oni.threads.read ok 3ms");
        assert.equal(changed?.key, "code_mode_mcp_typings");
        assert.include(changed?.text, "linear, sentry");
        assert.include(changed?.text, "/state/code-mode-mcp-docs/thread-context");
        // A turn that never started delivered nothing: both go with the next one.
        assert.deepEqual(yield* keys, ["code_mode_journal", "code_mode_mcp_typings"]);
        yield* delivered;
        assert.deepEqual(yield* keys, []);

        changes.push("linear");
        assert.deepEqual(yield* keys, ["code_mode_mcp_typings"]);
        yield* delivered;
        assert.deepEqual(yield* keys, []);

        served = true;
        const [docs] = yield* forProvider;
        assert.equal(docs?.key, "code_mode_mcp_docs");
        assert.include(docs?.text, "/state/code-mode-mcp-docs/thread-context");
        assert.deepEqual(yield* keys, ["code_mode_mcp_docs"]);
      }).pipe(Effect.provide(HubExecControl.layer)),
  );

  it.effect("sends a provider each note under a key free of the server's free-text name", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* McpAppModelContext.McpAppModelContext;
      const itemId = "turn-item:provider:codex:native-item:call-1";
      yield* insertAppItem(itemId, "run-key", "completed");
      yield* store.set({
        threadId,
        itemId: TurnItemId.make(itemId),
        server: "my tools>",
        tool: "list",
        text: "2 overdue",
      });

      const sent = yield* McpAppModelContext.forProvider(
        store,
        threadId,
        RunId.make("run-key"),
        undefined,
      );
      assert.deepEqual(
        sent.map(({ key, text }) => ({ key, text })),
        [{ key: "mcp_app_turn-item_provider_codex_native-item_call-1", text: "2 overdue" }],
      );
    }),
  );
});

it.effect(
  "tells a code-mode thread which browser browser.* drives and which globals it lacks",
  () =>
    Effect.gen(function* () {
      const store = McpAppModelContext.McpAppModelContext.of({
        set: () => Effect.void,
        forThread: () => Effect.succeed([]),
      });
      const entriesFor = (session: Partial<McpProviderSessionConfig> | undefined) =>
        McpAppModelContext.forProvider(store, threadId, RunId.make("run-a"), undefined).pipe(
          Effect.provide(
            Layer.mock(McpProviderSessions.McpProviderSessions)({
              read: () => Effect.succeed(session as McpProviderSessionConfig | undefined),
            }),
          ),
        );
      const codeMode = new Set(["code-mode", "browser-use", "device", "computer"]);
      const cases: ReadonlyArray<readonly [AgentBrowserUseTarget, string | undefined]> = [
        ["panel", PANEL_NOTE],
        ["isolated", ISOLATED_NOTE],
        ["personal", undefined],
      ];
      for (const [target, note] of cases) {
        assert.deepStrictEqual(
          yield* entriesFor({ capabilities: codeMode, browserUse: { target, port: null } }),
          [
            {
              key: "code_mode_browser",
              text: `browser.* drives the ${target} browser.${note === undefined ? "" : ` ${note}`}`,
            },
          ],
        );
      }
      const browserUse = { target: "panel", port: null } as const;
      for (const session of [
        undefined,
        { capabilities: new Set(["browser-use"]), browserUse },
        { capabilities: codeMode },
      ]) {
        assert.deepStrictEqual(yield* entriesFor(session), []);
      }
      assert.deepStrictEqual(
        yield* entriesFor({ capabilities: new Set(["code-mode", "device"]), browserUse }),
        [
          {
            key: "code_mode_off",
            text: "Not in this thread: browser.*, computer.*. Each needs a setting; a call names it.",
          },
        ],
      );
      // Without its own browser, a thread with the Browser panel's tools still has that route.
      assert.deepStrictEqual(
        yield* entriesFor({ capabilities: new Set(["code-mode", "device", "preview"]) }),
        [
          {
            key: "code_mode_off",
            text: "Not in this thread: browser.*, computer.*. Each needs a setting; a call names it. `oni.preview.*` works the Browser panel.",
          },
        ],
      );
      // Where `computer.*` isn't offered, the direct computer server drives the desktop instead.
      assert.deepStrictEqual(
        yield* entriesFor({
          capabilities: new Set(["code-mode", "device", "browser-use"]),
          computerMcpServer: { command: "cua-driver", args: [], env: {} },
        }),
        [],
      );
    }),
);

it.effect("sends the project's memory index under one key before the other notes", () =>
  Effect.gen(function* () {
    const store = McpAppModelContext.McpAppModelContext.of({
      set: () => Effect.void,
      forThread: () => Effect.succeed([]),
    });
    const indexed: Array<readonly [ProjectId, string | undefined]> = [];
    const entries = yield* McpAppModelContext.forProvider(
      store,
      threadId,
      RunId.make("run-a"),
      ProjectId.make("project-a"),
      "codex",
    ).pipe(
      Effect.provide(
        Layer.mock(MemoryService.MemoryService)({
          indexFor: (projectId, driver) =>
            Effect.sync(() => {
              indexed.push([projectId, driver]);
              return "the index";
            }),
        }),
      ),
    );
    assert.deepStrictEqual(entries, [
      { key: "onicode_memory", text: "the index", lineDelta: true },
    ]);
    // The turn's provider goes along, so the index's size metric names it.
    assert.deepStrictEqual(indexed, [[ProjectId.make("project-a"), "codex"]]);
  }),
);
