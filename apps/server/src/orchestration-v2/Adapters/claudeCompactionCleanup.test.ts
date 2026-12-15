import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type ServerSettings,
} from "@onicode/contracts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as HostProcess from "@onicode/shared/HostProcess";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as Sqlite from "../../persistence/Sqlite.ts";
import type { BackgroundCompactionSource } from "../BackgroundCompaction.ts";
import * as BackgroundCompactionService from "../BackgroundCompactionService.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CLAUDE_PROVIDER, ClaudeProviderCapabilitiesV2 } from "./ClaudeAdapterV2.ts";
import {
  collectClaudeCompactionProjectDirs,
  makeClaudeCompactionCleanup,
  STALE_CLAUDE_COMPACTION_GRACE_MS,
} from "./claudeCompactionCleanup.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  createUnusedClaudeCompactionScanner,
  isUnusedClaudeCompaction,
} from "./claudePreparedCompaction.ts";

const NOW_MS = Date.parse("2026-12-13T12:00:00.000Z");
const OLD_MS = NOW_MS - STALE_CLAUDE_COMPACTION_GRACE_MS - 60_000;
const FRESH_MS = NOW_MS - STALE_CLAUDE_COMPACTION_GRACE_MS + 60_000;
const FUTURE_MS = NOW_MS + 60_000;

const SOURCE_SESSION_ID = "11111111-1111-4111-8111-111111111111";

const forkedCompactionTranscript = (
  sessionId: string,
  options?: {
    readonly title?: string;
    readonly compacted?: boolean;
    readonly appendedTail?: boolean;
    readonly continuedByUser?: boolean;
    readonly continuedByAssistant?: boolean;
    readonly renamedTo?: string;
    readonly paddingBytes?: number;
    readonly trailingCorruptLine?: boolean;
  },
) => {
  const title = options?.title ?? CLAUDE_COMPACTION_TITLE;
  const lines: Array<string> = [
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      parentUuid: null,
      sessionId,
      cwd: "/workspace",
      isSidechain: false,
      forkedFrom: { sessionId: SOURCE_SESSION_ID, messageUuid: "src-1" },
      message: {
        role: "user",
        content:
          options?.paddingBytes !== undefined && options.paddingBytes > 0
            ? `Original prompt ${"x".repeat(options.paddingBytes)}`
            : "Original prompt",
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      parentUuid: "u-1",
      sessionId,
      cwd: "/workspace",
      isSidechain: false,
      forkedFrom: { sessionId: SOURCE_SESSION_ID, messageUuid: "src-2" },
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
      },
    }),
    JSON.stringify({
      type: "custom-title",
      sessionId,
      customTitle: title,
      uuid: "t-1",
    }),
  ];
  if (options?.compacted !== false) {
    lines.push(
      JSON.stringify({
        type: "queue-operation",
        operation: "enqueue",
        content: "/compact",
        sessionId,
      }),
      JSON.stringify({
        type: "user",
        uuid: "cmd-1",
        parentUuid: "a-1",
        sessionId,
        message: { role: "user", content: "<command-name>/compact</command-name>" },
      }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb-1",
        parentUuid: null,
        logicalParentUuid: "a-1",
        sessionId,
      }),
      JSON.stringify({
        type: "user",
        uuid: "sum-1",
        parentUuid: "cb-1",
        isCompactSummary: true,
        sessionId,
        message: { role: "user", content: "Compacted summary" },
      }),
      JSON.stringify({
        type: "last-prompt",
        leafUuid: "sum-1",
        sessionId,
      }),
    );
  }
  if (options?.appendedTail) {
    lines.push(
      JSON.stringify({
        type: "assistant",
        uuid: "tail-1",
        parentUuid: "sum-1",
        sessionId,
        forkedFrom: { sessionId: SOURCE_SESSION_ID, messageUuid: "src-3" },
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "tail" }],
        },
      }),
      JSON.stringify({
        type: "last-prompt",
        leafUuid: "tail-1",
        sessionId,
      }),
    );
  }
  if (options?.continuedByUser) {
    lines.push(
      JSON.stringify({
        type: "user",
        uuid: "u-live",
        parentUuid: "sum-1",
        sessionId,
        message: { role: "user", content: "Continue working on this in CLI" },
      }),
    );
  }
  if (options?.continuedByAssistant) {
    lines.push(
      JSON.stringify({
        type: "assistant",
        uuid: "a-live",
        parentUuid: "sum-1",
        sessionId,
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Sure" }],
        },
      }),
    );
  }
  if (options?.renamedTo !== undefined) {
    lines.push(
      JSON.stringify({
        type: "custom-title",
        sessionId,
        customTitle: options.renamedTo,
        uuid: "t-2",
      }),
    );
  }
  if (options?.trailingCorruptLine) {
    lines.push('{"type":"user","truncated":');
  }
  return `${lines.join("\n")}\n`;
};

const normalSessionTranscript = (sessionId: string, paddingBytes = 0) =>
  `${[
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      parentUuid: null,
      sessionId,
      message: {
        role: "user",
        content: paddingBytes > 0 ? `Hello ${"a".repeat(paddingBytes)}` : "Hello",
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      parentUuid: "u-1",
      sessionId,
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hi" }],
      },
    }),
  ].join("\n")}\n`;

const setMtime = Effect.fnUntraced(function* (target: string, mtimeMs: number) {
  const fs = yield* FileSystem.FileSystem;
  const stamp = DateTime.toDateUtc(DateTime.makeUnsafe(mtimeMs));
  yield* fs.utimes(target, stamp, stamp);
});

const insertProviderThread = Effect.fnUntraced(function* (input: {
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly nativeId: string;
  readonly deletedAt?: string | null;
  readonly archivedAt?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = "2026-12-13T10:00:00.000Z";
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${input.threadId}, 'project-1', 'Test thread', 'claudeAgent',
      'full-access', 'default', ${input.providerThreadId}, ${nowIso}, ${nowIso},
      ${input.archivedAt ?? null}, ${input.deletedAt ?? null}, ${JSON.stringify({ id: input.threadId })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
      provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
    ) VALUES (
      ${input.providerThreadId}, ${input.threadId}, NULL, 'claudeAgent', 'claudeAgent',
      'claudeAgent', NULL, 'idle', 1, 1, ${nowIso},
      ${JSON.stringify({
        id: input.providerThreadId,
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        nativeThreadRef: {
          driver: "claudeAgent",
          nativeId: input.nativeId,
          strength: "strong",
        },
      })}
    )
  `;
});

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  Sqlite.layerMemory,
  BackgroundCompactionService.layer,
);

const runCleanupFixture = <A, E, R>(
  body: (ctx: {
    readonly homeDir: string;
    readonly claudeProjectsDir: string;
    readonly sweep: (
      serverSettings?: Pick<ServerSettings, "providerInstances">,
      now?: number,
    ) => Effect.Effect<
      { readonly sessions: number; readonly files: number; readonly bytes: number },
      SqlError.SqlError
    >;
    readonly compactions: BackgroundCompactionService.BackgroundCompactions["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<A, E, R>,
  options?: {
    readonly isDevHome?: boolean;
    readonly hostEnvironment?: NodeJS.ProcessEnv;
    readonly graceMs?: number;
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const homeDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-compaction-cleanup-" }),
    );
    const claudeProjectsDir = path.join(homeDir, ".claude", "projects", "-workspace");
    yield* fs.makeDirectory(claudeProjectsDir, { recursive: true });
    const hostEnv: NodeJS.ProcessEnv = options?.hostEnvironment ?? {};
    const sweepFn = yield* makeClaudeCompactionCleanup({
      isDevHome: Effect.succeed(options?.isDevHome ?? false),
      ...(options?.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
      Effect.provideService(HostProcess.Environment, hostEnv),
    );
    return yield* body({
      homeDir,
      claudeProjectsDir,
      sweep: (serverSettings = DEFAULT_SERVER_SETTINGS, now = NOW_MS) =>
        sweepFn(serverSettings, now),
      compactions,
      fs,
      path,
      sql,
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
      Effect.provideService(HostProcess.Environment, hostEnv),
    );
  }).pipe(Effect.provide(testLayer));

describe("createUnusedClaudeCompactionScanner", () => {
  it("matches isUnusedClaudeCompaction across all transcript shapes", () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      ["compacted unused fork", forkedCompactionTranscript("s-1", { compacted: true }), true],
      ["uncompacted crash fork", forkedCompactionTranscript("s-2", { compacted: false }), true],
      [
        "crashed mid-apply with forkedFrom tail",
        forkedCompactionTranscript("s-3", { compacted: true, appendedTail: true }),
        true,
      ],
      [
        "continued by user in CLI",
        forkedCompactionTranscript("s-4", { compacted: true, continuedByUser: true }),
        false,
      ],
      [
        "continued by assistant",
        forkedCompactionTranscript("s-5", { compacted: true, continuedByAssistant: true }),
        false,
      ],
      [
        "renamed away from compaction title",
        forkedCompactionTranscript("s-6", { compacted: true, renamedTo: "Real Thread" }),
        false,
      ],
      [
        "different title from start",
        forkedCompactionTranscript("s-7", { title: "User Fork", compacted: false }),
        false,
      ],
      [
        "truncated/corrupt trailing JSON",
        forkedCompactionTranscript("s-8", { compacted: true, trailingCorruptLine: true }),
        false,
      ],
      ["normal session", normalSessionTranscript("s-9"), false],
      ["empty file", "", false],
      [
        "queued_command attachment",
        `${forkedCompactionTranscript("s-10", { compacted: true })}${JSON.stringify({
          type: "attachment",
          sessionId: "s-10",
          attachment: { type: "queued_command", commandMode: "prompt", prompt: "next" },
        })}\n`,
        false,
      ],
      [
        "non-/compact queue-operation enqueue",
        `${forkedCompactionTranscript("s-11", { compacted: true })}${JSON.stringify({
          type: "queue-operation",
          operation: "enqueue",
          content: "hello",
          sessionId: "s-11",
        })}\n`,
        false,
      ],
    ];
    for (const [label, text, expected] of cases) {
      expect(isUnusedClaudeCompaction(text), label).toBe(expected);
      const scanner = createUnusedClaudeCompactionScanner();
      let ok = true;
      for (const line of text.split("\n")) {
        ok = scanner.push(line);
        if (!ok) break;
      }
      expect(ok && scanner.isUnused(), `scanner: ${label}`).toBe(expected);
    }
  });
});

describe("claudeCompactionCleanup", () => {
  it.effect(
    "removes stale orphaned compaction transcripts and sibling dirs across uncompacted, compacted, and large >64KiB files",
    () =>
      runCleanupFixture(({ claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          const compactedId = "22222222-2222-4222-8222-222222222221";
          const uncompactedId = "22222222-2222-4222-8222-222222222222";
          const largeId = "22222222-2222-4222-8222-222222222223";
          const normalId = "22222222-2222-4222-8222-222222222224";
          const largeNormalId = "22222222-2222-4222-8222-222222222225";
          const continuedId = "22222222-2222-4222-8222-222222222226";

          const compactedPath = path.join(claudeProjectsDir, `${compactedId}.jsonl`);
          const compactedSiblingDir = path.join(claudeProjectsDir, compactedId);
          const compactedSiblingFile = path.join(compactedSiblingDir, "subagents", "agent-1.jsonl");
          const uncompactedPath = path.join(claudeProjectsDir, `${uncompactedId}.jsonl`);
          const largePath = path.join(claudeProjectsDir, `${largeId}.jsonl`);
          const normalPath = path.join(claudeProjectsDir, `${normalId}.jsonl`);
          const largeNormalPath = path.join(claudeProjectsDir, `${largeNormalId}.jsonl`);
          const continuedPath = path.join(claudeProjectsDir, `${continuedId}.jsonl`);

          const compactedText = forkedCompactionTranscript(compactedId, { compacted: true });
          const uncompactedText = forkedCompactionTranscript(uncompactedId, { compacted: false });
          const largeText = forkedCompactionTranscript(largeId, {
            compacted: true,
            appendedTail: true,
            paddingBytes: 90_000,
          });

          yield* fs.writeFileString(compactedPath, compactedText);
          yield* fs.makeDirectory(path.dirname(compactedSiblingFile), { recursive: true });
          yield* fs.writeFileString(compactedSiblingFile, '{"note":"orphan"}\n');
          yield* fs.writeFileString(uncompactedPath, uncompactedText);
          yield* fs.writeFileString(largePath, largeText);
          yield* fs.writeFileString(normalPath, normalSessionTranscript(normalId));
          yield* fs.writeFileString(
            largeNormalPath,
            normalSessionTranscript(largeNormalId, 90_000),
          );
          yield* fs.writeFileString(
            continuedPath,
            forkedCompactionTranscript(continuedId, { compacted: true, continuedByUser: true }),
          );

          for (const target of [
            compactedPath,
            compactedSiblingFile,
            path.dirname(compactedSiblingFile),
            compactedSiblingDir,
            uncompactedPath,
            largePath,
            normalPath,
            largeNormalPath,
            continuedPath,
          ]) {
            yield* setMtime(target, OLD_MS);
          }

          const result = yield* sweep();
          expect(result.sessions).toBe(3);
          expect(result.files).toBe(4);
          expect(result.bytes).toBe(
            Buffer.byteLength(compactedText) +
              Buffer.byteLength('{"note":"orphan"}\n') +
              Buffer.byteLength(uncompactedText) +
              Buffer.byteLength(largeText),
          );
          expect(yield* fs.exists(compactedPath)).toBe(false);
          expect(yield* fs.exists(compactedSiblingDir)).toBe(false);
          expect(yield* fs.exists(uncompactedPath)).toBe(false);
          expect(yield* fs.exists(largePath)).toBe(false);
          expect(yield* fs.exists(normalPath)).toBe(true);
          expect(yield* fs.exists(largeNormalPath)).toBe(true);
          expect(yield* fs.exists(continuedPath)).toBe(true);
        }),
      ),
  );

  it.effect(
    "enforces the grace window on transcript mtime, future mtime, and sibling directory files",
    () =>
      runCleanupFixture(({ claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          const freshId = "33333333-3333-4333-8333-333333333331";
          const futureId = "33333333-3333-4333-8333-333333333332";
          const freshSiblingId = "33333333-3333-4333-8333-333333333333";

          const freshPath = path.join(claudeProjectsDir, `${freshId}.jsonl`);
          const futurePath = path.join(claudeProjectsDir, `${futureId}.jsonl`);
          const freshSiblingPath = path.join(claudeProjectsDir, `${freshSiblingId}.jsonl`);
          const freshSiblingDir = path.join(claudeProjectsDir, freshSiblingId);
          const freshSiblingFile = path.join(freshSiblingDir, "tool-results", "out.txt");

          yield* fs.writeFileString(freshPath, forkedCompactionTranscript(freshId));
          yield* fs.writeFileString(futurePath, forkedCompactionTranscript(futureId));
          yield* fs.writeFileString(freshSiblingPath, forkedCompactionTranscript(freshSiblingId));
          yield* fs.makeDirectory(path.dirname(freshSiblingFile), { recursive: true });
          yield* fs.writeFileString(freshSiblingFile, "recent");

          yield* setMtime(freshPath, FRESH_MS);
          yield* setMtime(futurePath, FUTURE_MS);
          yield* setMtime(freshSiblingPath, OLD_MS);
          yield* setMtime(freshSiblingFile, FRESH_MS);
          yield* setMtime(path.dirname(freshSiblingFile), OLD_MS);
          yield* setMtime(freshSiblingDir, OLD_MS);

          const first = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
          expect(first).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* fs.exists(freshPath)).toBe(true);
          expect(yield* fs.exists(futurePath)).toBe(true);
          expect(yield* fs.exists(freshSiblingPath)).toBe(true);

          // Once time advances past the grace window for freshId and freshSiblingId (still before futureId+grace),
          // both become eligible (proving young files were not cached as non-compactions).
          const laterNow = FRESH_MS + STALE_CLAUDE_COMPACTION_GRACE_MS + 1_000;
          const second = yield* sweep(DEFAULT_SERVER_SETTINGS, laterNow);
          expect(second.sessions).toBe(2);
          expect(yield* fs.exists(freshPath)).toBe(false);
          expect(yield* fs.exists(freshSiblingPath)).toBe(false);
          expect(yield* fs.exists(freshSiblingDir)).toBe(false);
          expect(yield* fs.exists(futurePath)).toBe(true);
        }),
      ),
  );

  it.effect(
    "protects starting, preparing, ready, applying, and held BackgroundCompactions entries",
    () =>
      runCleanupFixture(({ claudeProjectsDir, sweep, compactions, fs, path }) =>
        Effect.gen(function* () {
          const readyId = "44444444-4444-4444-8444-444444444441";
          const orphanId = "44444444-4444-4444-8444-444444444442";
          const readyPath = path.join(claudeProjectsDir, `${readyId}.jsonl`);
          const orphanPath = path.join(claudeProjectsDir, `${orphanId}.jsonl`);
          yield* fs.writeFileString(readyPath, forkedCompactionTranscript(readyId));
          yield* fs.writeFileString(orphanPath, forkedCompactionTranscript(orphanId));
          yield* setMtime(readyPath, OLD_MS);
          yield* setMtime(orphanPath, OLD_MS);

          const appThreadId = ThreadId.make("thread-bg");
          const providerThreadId = ProviderThreadId.make("pt-bg");
          const start = { appThreadId, providerThreadId };
          const source: BackgroundCompactionSource = {
            appThreadId,
            providerThreadId,
            providerSessionId: ProviderSessionId.make("ps-bg"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            sourceNativeThreadId: SOURCE_SESSION_ID,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-4-6",
            },
            requiresUnpinnedHead: true,
            usedTokensAtCut: 100_000,
          };
          const prepared = {
            nativeThreadId: readyId,
            sourceNativeThreadId: SOURCE_SESSION_ID,
            cutPoint: "src-2",
            afterTokenCount: 8_000,
          };

          // 1. While `starting` (reserved), sweep skips everything.
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* sweep()).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* fs.exists(readyPath)).toBe(true);
          expect(yield* fs.exists(orphanPath)).toBe(true);

          // 2. While `preparing`, sweep still skips everything.
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(yield* sweep()).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* fs.exists(readyPath)).toBe(true);
          expect(yield* fs.exists(orphanPath)).toBe(true);

          // 3. Once `ready`, readyId stays protected even when stale, while unrelated orphanId IS cleaned!
          expect(yield* compactions.finish(source, prepared, {})).toBe(true);
          const afterReady = yield* sweep();
          expect(afterReady.sessions).toBe(1);
          expect(yield* fs.exists(readyPath)).toBe(true);
          expect(yield* fs.exists(orphanPath)).toBe(false);

          // 4. While `applying` AND across the `release -> SQLite commit` window via `hold(readyId)`,
          // readyId remains protected.
          const readyCopy = (yield* compactions.ready(providerThreadId))!;
          const holdScope = yield* Scope.make();
          yield* compactions.hold(readyId).pipe(Scope.provide(holdScope));
          expect(yield* compactions.take(readyCopy)).toBe(true);
          expect(yield* sweep()).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* compactions.release(readyCopy)).toBe(true);
          expect(yield* sweep()).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* fs.exists(readyPath)).toBe(true);

          // Once hold closes without committing to SQLite, it becomes eligible on the next sweep.
          yield* Scope.close(holdScope, Exit.void);
          const afterHold = yield* sweep();
          expect(afterHold.sessions).toBe(1);
          expect(yield* fs.exists(readyPath)).toBe(false);
        }),
      ),
  );

  it.effect(
    "protects live and archived SQLite-referenced Claude transcripts and sweeps deleted ones",
    () =>
      runCleanupFixture(({ claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          const liveId = "55555555-5555-4555-8555-555555555551";
          const archivedId = "55555555-5555-4555-8555-555555555552";
          const deletedId = "55555555-5555-4555-8555-555555555553";
          const aliasedFileId = "55555555-5555-4555-8555-555555555554";
          const liveInternalId = "55555555-5555-4555-8555-555555555555";

          yield* insertProviderThread({
            threadId: "thread-live",
            providerThreadId: "pt-live",
            nativeId: liveId,
          });
          yield* insertProviderThread({
            threadId: "thread-archived",
            providerThreadId: "pt-archived",
            nativeId: archivedId,
            archivedAt: "2026-12-13T10:30:00.000Z",
          });
          yield* insertProviderThread({
            threadId: "thread-deleted",
            providerThreadId: "pt-deleted",
            nativeId: deletedId,
            deletedAt: "2026-12-13T10:30:00.000Z",
          });
          yield* insertProviderThread({
            threadId: "thread-internal",
            providerThreadId: "pt-internal",
            nativeId: liveInternalId,
          });

          const livePath = path.join(claudeProjectsDir, `${liveId}.jsonl`);
          const archivedPath = path.join(claudeProjectsDir, `${archivedId}.jsonl`);
          const deletedPath = path.join(claudeProjectsDir, `${deletedId}.jsonl`);
          const aliasedPath = path.join(claudeProjectsDir, `${aliasedFileId}.jsonl`);

          yield* fs.writeFileString(livePath, forkedCompactionTranscript(liveId));
          yield* fs.writeFileString(archivedPath, forkedCompactionTranscript(archivedId));
          yield* fs.writeFileString(deletedPath, forkedCompactionTranscript(deletedId));
          yield* fs.writeFileString(aliasedPath, forkedCompactionTranscript(liveInternalId));

          for (const target of [livePath, archivedPath, deletedPath, aliasedPath]) {
            yield* setMtime(target, OLD_MS);
          }

          const result = yield* sweep();
          expect(result.sessions).toBe(1);
          expect(yield* fs.exists(livePath)).toBe(true);
          expect(yield* fs.exists(archivedPath)).toBe(true);
          expect(yield* fs.exists(aliasedPath)).toBe(true);
          expect(yield* fs.exists(deletedPath)).toBe(false);
        }),
      ),
  );

  it.effect(
    "sweeps across host CLAUDE_CONFIG_DIR, configured Claude instances, and managed zones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-multi-home-" }),
        );
        const hostConfigDir = path.join(homeDir, "host-claude");
        const instanceHomeDir = path.join(homeDir, "instance-home");
        const instanceEnvDir = path.join(homeDir, "instance-env");
        const managedZoneDir = path.join(homeDir, ".config", "claude-managed", "zones", "au");
        const defaultDir = path.join(homeDir, ".claude", "projects", "-p0");

        const dirs = [
          defaultDir,
          path.join(hostConfigDir, "projects", "-p1"),
          path.join(instanceHomeDir, "projects", "-p2"),
          path.join(instanceEnvDir, "projects", "-p3"),
          path.join(managedZoneDir, "projects", "-p4"),
        ];
        const files: Array<string> = [];
        for (const [index, dir] of dirs.entries()) {
          yield* fs.makeDirectory(dir, { recursive: true });
          const id = `77777777-7777-4777-8777-77777777777${index}`;
          const filePath = path.join(dir, `${id}.jsonl`);
          yield* fs.writeFileString(filePath, forkedCompactionTranscript(id));
          yield* setMtime(filePath, OLD_MS);
          files.push(filePath);
        }

        const settings: Pick<ServerSettings, "providerInstances"> = {
          providerInstances: {
            [ProviderInstanceId.make("claudeCustomHome")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
              config: { homePath: "~/instance-home" },
            },
            [ProviderInstanceId.make("claudeCustomEnv")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [{ name: "CLAUDE_CONFIG_DIR", value: instanceEnvDir, sensitive: false }],
            },
          },
        };

        const discovered = yield* collectClaudeCompactionProjectDirs(settings).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: hostConfigDir }),
        );
        expect(discovered.length).toBe(5);

        const sweep = yield* makeClaudeCompactionCleanup({
          isDevHome: Effect.succeed(false),
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, { CLAUDE_CONFIG_DIR: hostConfigDir }),
        );

        const result = yield* sweep(settings, NOW_MS);
        expect(result.sessions).toBe(5);
        for (const filePath of files) {
          expect(yield* fs.exists(filePath)).toBe(false);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("skips sweeping when running on a dev home", () =>
    runCleanupFixture(
      ({ claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          const id = "88888888-8888-4888-8888-888888888881";
          const filePath = path.join(claudeProjectsDir, `${id}.jsonl`);
          yield* fs.writeFileString(filePath, forkedCompactionTranscript(id));
          yield* setMtime(filePath, OLD_MS);

          const result = yield* sweep();
          expect(result).toEqual({ sessions: 0, files: 0, bytes: 0 });
          expect(yield* fs.exists(filePath)).toBe(true);
        }),
      { isDevHome: true },
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "never follows symlinked files, project dirs, or sibling dirs",
    () =>
      runCleanupFixture(({ homeDir, claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          const outsideDir = path.join(homeDir, "outside");
          yield* fs.makeDirectory(outsideDir, { recursive: true });

          const targetFile = path.join(outsideDir, "real-target.jsonl");
          const targetSiblingDir = path.join(outsideDir, "real-sibling-dir");
          const targetSiblingMarker = path.join(targetSiblingDir, "keep.txt");
          const linkedProjectTarget = path.join(outsideDir, "linked-project");
          const linkedProjectTranscript = path.join(
            linkedProjectTarget,
            "99999999-9999-4999-8999-999999999991.jsonl",
          );

          yield* fs.writeFileString(targetFile, forkedCompactionTranscript("target-file"));
          yield* fs.makeDirectory(targetSiblingDir, { recursive: true });
          yield* fs.writeFileString(targetSiblingMarker, "keep");
          yield* fs.makeDirectory(linkedProjectTarget, { recursive: true });
          yield* fs.writeFileString(
            linkedProjectTranscript,
            forkedCompactionTranscript("99999999-9999-4999-8999-999999999991"),
          );

          // 1. Symlinked .jsonl file inside project dir
          const symlinkFile = path.join(
            claudeProjectsDir,
            "99999999-9999-4999-8999-999999999992.jsonl",
          );
          yield* fs.symlink(targetFile, symlinkFile);

          // 2. Symlinked project directory inside projects/
          const symlinkProject = path.join(path.dirname(claudeProjectsDir), "-symlink-project");
          yield* fs.symlink(linkedProjectTarget, symlinkProject);

          // 3. Real orphan .jsonl whose sibling dir is a symlink to outsideDir/real-sibling-dir
          const realOrphanId = "99999999-9999-4999-8999-999999999993";
          const realOrphanPath = path.join(claudeProjectsDir, `${realOrphanId}.jsonl`);
          const symlinkSiblingDir = path.join(claudeProjectsDir, realOrphanId);
          yield* fs.writeFileString(realOrphanPath, forkedCompactionTranscript(realOrphanId));
          yield* fs.symlink(targetSiblingDir, symlinkSiblingDir);

          for (const target of [targetFile, linkedProjectTranscript, realOrphanPath]) {
            yield* setMtime(target, OLD_MS);
          }

          const result = yield* sweep();
          expect(result.sessions).toBe(1);
          expect(yield* fs.exists(realOrphanPath)).toBe(false);
          // Outside targets and symlinks are untouched!
          expect(yield* fs.exists(targetFile)).toBe(true);
          expect(yield* fs.exists(symlinkFile)).toBe(true);
          expect(yield* fs.exists(linkedProjectTranscript)).toBe(true);
          expect(yield* fs.exists(targetSiblingMarker)).toBe(true);
          expect(yield* fs.exists(symlinkSiblingDir)).toBe(true);
        }),
      ),
  );

  it.effect("caches unchanged normal transcripts across sweeps and re-inspects when modified", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* realFs.realPath(
        yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-cache-" }),
      );
      const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
      yield* realFs.makeDirectory(projectDir, { recursive: true });

      const normalPath = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1.jsonl");
      yield* realFs.writeFileString(normalPath, normalSessionTranscript("normal-1", 80_000));
      yield* setMtime(normalPath, OLD_MS);

      let normalOpenCount = 0;
      const spyFs: FileSystem.FileSystem = {
        ...realFs,
        open: (filePath, options) => {
          if (filePath === normalPath) normalOpenCount += 1;
          return realFs.open(filePath, options);
        },
      };

      const sweep = yield* makeClaudeCompactionCleanup({
        isDevHome: Effect.succeed(false),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, spyFs),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Environment, {}),
      );

      expect(yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
        sessions: 0,
        files: 0,
        bytes: 0,
      });
      expect(normalOpenCount).toBe(1);

      // Unchanged file hits negative cache with 0 opens.
      expect(yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
        sessions: 0,
        files: 0,
        bytes: 0,
      });
      expect(normalOpenCount).toBe(1);

      // Modifying the file invalidates the fingerprint and triggers re-inspection.
      yield* realFs.writeFileString(normalPath, normalSessionTranscript("normal-1", 80_100));
      yield* setMtime(normalPath, OLD_MS - 1_000);
      expect(yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
        sessions: 0,
        files: 0,
        bytes: 0,
      });
      expect(normalOpenCount).toBe(2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("aborts deletion when a transcript is modified mid-scan", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* realFs.realPath(
        yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-modify-toctou-" }),
      );
      const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
      yield* realFs.makeDirectory(projectDir, { recursive: true });

      const racedModifyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
      const racedModifyPath = path.join(projectDir, `${racedModifyId}.jsonl`);
      yield* realFs.writeFileString(racedModifyPath, forkedCompactionTranscript(racedModifyId));
      yield* setMtime(racedModifyPath, OLD_MS);

      const spyFs: FileSystem.FileSystem = {
        ...realFs,
        open: (filePath, options) =>
          Effect.gen(function* () {
            const handle = yield* realFs.open(filePath, options);
            if (filePath === racedModifyPath) {
              yield* realFs.writeFileString(
                racedModifyPath,
                `${JSON.stringify({
                  type: "user",
                  uuid: "late-u",
                  parentUuid: "sum-1",
                  sessionId: racedModifyId,
                  message: { role: "user", content: "User resumed in CLI!" },
                })}\n`,
                { flag: "a" },
              );
            }
            return handle;
          }),
      };

      const sweep = yield* makeClaudeCompactionCleanup({
        isDevHome: Effect.succeed(false),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, spyFs),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Environment, {}),
      );

      expect(yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
        sessions: 0,
        files: 0,
        bytes: 0,
      });
      expect(yield* realFs.exists(racedModifyPath)).toBe(true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("aborts deletion when a background compaction reserves mid-sweep", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
      const homeDir = yield* realFs.realPath(
        yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-prepare-toctou-" }),
      );
      const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
      yield* realFs.makeDirectory(projectDir, { recursive: true });

      const racedPrepareId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
      const racedPreparePath = path.join(projectDir, `${racedPrepareId}.jsonl`);
      yield* realFs.writeFileString(racedPreparePath, forkedCompactionTranscript(racedPrepareId));
      yield* setMtime(racedPreparePath, OLD_MS);

      const openStarted = yield* Deferred.make<void>();
      const allowContinue = yield* Deferred.make<void>();
      let intercept = true;

      const spyFs: FileSystem.FileSystem = {
        ...realFs,
        open: (filePath, options) =>
          Effect.gen(function* () {
            const handle = yield* realFs.open(filePath, options);
            if (intercept && filePath === racedPreparePath) {
              yield* Deferred.succeed(openStarted, undefined);
              yield* Deferred.await(allowContinue);
            }
            return handle;
          }),
      };

      const sweep = yield* makeClaudeCompactionCleanup({
        isDevHome: Effect.succeed(false),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, spyFs),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Environment, {}),
      );

      const runFiber = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS).pipe(Effect.forkChild);
      yield* Deferred.await(openStarted);
      expect(
        yield* compactions.reserve({
          appThreadId: ThreadId.make("thread-race"),
          providerThreadId: ProviderThreadId.make("pt-race"),
        }),
      ).toBe(true);
      yield* Deferred.succeed(allowContinue, undefined);
      expect(yield* Fiber.join(runFiber)).toEqual({ sessions: 0, files: 0, bytes: 0 });
      expect(yield* realFs.exists(racedPreparePath)).toBe(true);

      intercept = false;
      yield* compactions.dropWhere(() => true);
      const second = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
      expect(second.sessions).toBe(1);
      expect(yield* realFs.exists(racedPreparePath)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "retains deleted fork ancestors, pending merge-back sources, live-parent subagents, outbox threads, legacy/unbound rows, and tolerates malformed JSON",
    () =>
      runCleanupFixture(({ claudeProjectsDir, sweep, fs, path, sql }) =>
        Effect.gen(function* () {
          const nowIso = "2026-12-13T10:00:00.000Z";
          const deletedAncestorId = "d1111111-1111-4111-8111-111111111111";
          const mergeBackSourceId = "d2222222-2222-4222-8222-222222222222";
          const deletedSubagentId = "d3333333-3333-4333-8333-333333333333";
          const outboxDeletedId = "d4444444-4444-4444-8444-444444444444";
          const legacyNullDriverId = "d5555555-5555-4555-8555-555555555555";
          const unboundProviderId = "d6666666-6666-4666-8666-666666666666";
          const trulyDeletedId = "d7777777-7777-4777-8777-777777777777";

          // 1. Deleted thread A that live thread B forked from (`forkedFrom.type = 'run'`).
          yield* insertProviderThread({
            threadId: "thread-ancestor-deleted",
            providerThreadId: "pt-ancestor-deleted",
            nativeId: deletedAncestorId,
            deletedAt: nowIso,
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              'thread-live-fork', 'project-1', 'Live fork', 'claudeAgent',
              'full-access', 'default', NULL, ${nowIso}, ${nowIso}, NULL, NULL,
              ${JSON.stringify({
                id: "thread-live-fork",
                forkedFrom: { type: "run", threadId: "thread-ancestor-deleted", runId: "run-1" },
              })}
            )
          `;

          // 2. Deleted thread referenced by a pending merge_back transfer to a live target.
          yield* insertProviderThread({
            threadId: "thread-merge-src",
            providerThreadId: "pt-merge-src",
            nativeId: mergeBackSourceId,
            deletedAt: nowIso,
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              'thread-merge-target', 'project-1', 'Live target', 'claudeAgent',
              'full-access', 'default', NULL, ${nowIso}, ${nowIso}, NULL, NULL,
              ${JSON.stringify({ id: "thread-merge-target" })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_context_transfers (
              context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status,
              source_provider, target_provider, updated_at, payload_json
            ) VALUES (
              'transfer-1', 'thread-merge-src', 'thread-merge-target', NULL, 'merge_back', 'pending',
              'claudeAgent', 'claudeAgent', ${nowIso}, '{}'
            )
          `;

          // 3. Deleted child thread referenced by a live parent's subagent row.
          yield* insertProviderThread({
            threadId: "thread-sub-child",
            providerThreadId: "pt-sub-child",
            nativeId: deletedSubagentId,
            deletedAt: nowIso,
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              'thread-sub-parent', 'project-1', 'Parent', 'claudeAgent',
              'full-access', 'default', NULL, ${nowIso}, ${nowIso}, NULL, NULL,
              ${JSON.stringify({ id: "thread-sub-parent" })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
              child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json
            ) VALUES (
              'sub-1', 'thread-sub-parent', NULL, 'node-1', 'claudeAgent', 'pt-sub-child',
              'thread-sub-child', 'delegated', 'completed', ${nowIso}, ${nowIso}, ${nowIso}, '{}'
            )
          `;

          // 4. Deleted thread with a pending outbox effect.
          yield* insertProviderThread({
            threadId: "thread-outbox-deleted",
            providerThreadId: "pt-outbox-deleted",
            nativeId: outboxDeletedId,
            deletedAt: nowIso,
          });
          yield* sql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id, command_id, thread_id, effect_type, payload_json, status,
              attempt_count, available_at, created_at, updated_at
            ) VALUES (
              'effect-1', 'cmd-outbox-1', 'thread-outbox-deleted', 'thread.delete.cleanup', '{}',
              'pending', 0, ${nowIso}, ${nowIso}, ${nowIso}
            )
          `;

          // 5. Legacy row with `driver IS NULL` and an unbound row with `thread_id IS NULL`.
          yield* sql`
            INSERT INTO orchestration_v2_projection_provider_threads (
              provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
              provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
            ) VALUES (
              'pt-legacy-null-driver', 'thread-live-fork', NULL, 'claudeAgent', NULL,
              'claudeAgent', NULL, 'idle', 1, 1, ${nowIso},
              ${JSON.stringify({
                id: "pt-legacy-null-driver",
                nativeThreadRef: {
                  driver: "claudeAgent",
                  nativeId: legacyNullDriverId,
                  strength: "strong",
                },
              })}
            ), (
              'pt-unbound', NULL, NULL, 'claudeAgent', 'claudeAgent',
              'claudeAgent', NULL, 'idle', 1, 1, ${nowIso},
              ${JSON.stringify({
                id: "pt-unbound",
                nativeThreadRef: {
                  driver: "claudeAgent",
                  nativeId: unboundProviderId,
                  strength: "strong",
                },
              })}
            ), (
              'pt-malformed-json', 'thread-live-fork', NULL, 'claudeAgent', 'claudeAgent',
              'claudeAgent', NULL, 'idle', 1, 1, ${nowIso},
              '{not valid json'
            )
          `;
          // Malformed JSON in projection_threads too.
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              'thread-malformed', 'project-1', 'Bad JSON', 'claudeAgent',
              'full-access', 'default', NULL, ${nowIso}, ${nowIso}, NULL, NULL,
              '{broken json'
            )
          `;

          // 6. Truly deleted unreferenced thread: MUST still be swept!
          yield* insertProviderThread({
            threadId: "thread-truly-deleted",
            providerThreadId: "pt-truly-deleted",
            nativeId: trulyDeletedId,
            deletedAt: nowIso,
          });

          const protectedIds = [
            deletedAncestorId,
            mergeBackSourceId,
            deletedSubagentId,
            outboxDeletedId,
            legacyNullDriverId,
            unboundProviderId,
          ];
          for (const id of [...protectedIds, trulyDeletedId]) {
            const p = path.join(claudeProjectsDir, `${id}.jsonl`);
            yield* fs.writeFileString(p, forkedCompactionTranscript(id));
            yield* setMtime(p, OLD_MS);
          }

          const result = yield* sweep();
          expect(result.sessions).toBe(1);
          for (const id of protectedIds) {
            expect(yield* fs.exists(path.join(claudeProjectsDir, `${id}.jsonl`)), id).toBe(true);
          }
          expect(yield* fs.exists(path.join(claudeProjectsDir, `${trulyDeletedId}.jsonl`))).toBe(
            false,
          );
        }),
      ),
  );

  it.effect(
    "handles multi-byte UTF-8 across 64 KiB chunk boundaries, >64 KiB single lines, leading BOM parity, tail-renamed >64 KiB files, and legacy Claude homePath configs",
    () =>
      runCleanupFixture(({ homeDir, claudeProjectsDir, sweep, fs, path }) =>
        Effect.gen(function* () {
          // 1. Multi-byte UTF-8 ("🚀") inside a protected internal `sessionId` split EXACTLY across
          // byte offset 65,536 (bytes 0..1 in chunk 0, bytes 2..3 in chunk 1), with an unprotected
          // filename UUID so retention depends on streaming UTF-8 decoding across chunks.
          const utf8FilenameId = "e1111111-1111-4111-8111-111111111111";
          const utf8ProtectedId = "protected-🚀-session";
          yield* insertProviderThread({
            threadId: "thread-utf8-protected",
            providerThreadId: "pt-utf8-protected",
            nativeId: utf8ProtectedId,
          });
          const utf8Path = path.join(claudeProjectsDir, `${utf8FilenameId}.jsonl`);
          const utf8Line2Prefix = `{"type":"custom-title","sessionId":"protected-`;
          const utf8Line1Base = JSON.stringify({
            type: "user",
            uuid: "u-1",
            parentUuid: null,
            sessionId: utf8FilenameId,
            forkedFrom: { sessionId: SOURCE_SESSION_ID, messageUuid: "src-1" },
            message: { role: "user", content: "" },
          });
          const utf8PadLen =
            65_536 -
            2 -
            Buffer.byteLength(utf8Line1Base, "utf8") -
            1 -
            Buffer.byteLength(utf8Line2Prefix, "utf8");
          const utf8Text = `${[
            JSON.stringify({
              type: "user",
              uuid: "u-1",
              parentUuid: null,
              sessionId: utf8FilenameId,
              forkedFrom: { sessionId: SOURCE_SESSION_ID, messageUuid: "src-1" },
              message: { role: "user", content: "a".repeat(utf8PadLen) },
            }),
            JSON.stringify({
              type: "custom-title",
              sessionId: utf8ProtectedId,
              customTitle: CLAUDE_COMPACTION_TITLE,
            }),
          ].join("\n")}\n`;
          expect(Buffer.from(utf8Text, "utf8").indexOf(Buffer.from("🚀", "utf8"))).toBe(65_534);
          yield* fs.writeFileString(utf8Path, utf8Text);

          // 2. >64 KiB trailing single line (tail precheck finds no newline -> falls through to full scan).
          const hugeTailId = "e2222222-2222-4222-8222-222222222222";
          const hugeTailPath = path.join(claudeProjectsDir, `${hugeTailId}.jsonl`);
          const hugeTailText = `${[
            JSON.stringify({
              type: "custom-title",
              sessionId: hugeTailId,
              customTitle: CLAUDE_COMPACTION_TITLE,
            }),
            JSON.stringify({
              type: "user",
              uuid: "sum-huge",
              parentUuid: null,
              isCompactSummary: true,
              sessionId: hugeTailId,
              message: { role: "user", content: "S".repeat(80_000) },
            }),
          ].join("\n")}\n`;
          yield* fs.writeFileString(hugeTailPath, hugeTailText);

          // 3. Leading UTF-8 BOM: matches isUnusedClaudeCompaction (false) and must NOT be deleted.
          const bomId = "e3333333-3333-4333-8333-333333333333";
          const bomPath = path.join(claudeProjectsDir, `${bomId}.jsonl`);
          const bomText = `\uFEFF${forkedCompactionTranscript(bomId)}`;
          expect(isUnusedClaudeCompaction(bomText)).toBe(false);
          yield* fs.writeFileString(bomPath, bomText);

          // 4. >64 KiB compaction fork whose trailing custom-title was renamed away (rejected by tail precheck).
          const tailRenamedId = "e4444444-4444-4444-8444-444444444444";
          const tailRenamedPath = path.join(claudeProjectsDir, `${tailRenamedId}.jsonl`);
          yield* fs.writeFileString(
            tailRenamedPath,
            forkedCompactionTranscript(tailRenamedId, {
              paddingBytes: 80_000,
              renamedTo: "User Renamed Session",
            }),
          );

          // 5. Legacy claudeAgent config with an invalid sibling field still discovers `homePath`.
          const legacyHome = path.join(homeDir, "legacy-claude-home");
          const legacyProjectDir = path.join(legacyHome, "projects", "-legacy");
          yield* fs.makeDirectory(legacyProjectDir, { recursive: true });
          const legacyId = "e5555555-5555-4555-8555-555555555555";
          const legacyPath = path.join(legacyProjectDir, `${legacyId}.jsonl`);
          yield* fs.writeFileString(legacyPath, forkedCompactionTranscript(legacyId));

          for (const target of [utf8Path, hugeTailPath, bomPath, tailRenamedPath, legacyPath]) {
            yield* setMtime(target, OLD_MS);
          }

          const settings: Pick<ServerSettings, "providerInstances"> = {
            providerInstances: {
              [ProviderInstanceId.make("claudeLegacy")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
                config: { homePath: "~/legacy-claude-home", binaryPath: 12345 },
              },
            },
          };

          const result = yield* sweep(settings);
          expect(result.sessions).toBe(2);
          expect(yield* fs.exists(utf8Path)).toBe(true);
          expect(yield* fs.exists(hugeTailPath)).toBe(false);
          expect(yield* fs.exists(legacyPath)).toBe(false);
          expect(yield* fs.exists(bomPath)).toBe(true);
          expect(yield* fs.exists(tailRenamedPath)).toBe(true);
        }),
      ),
  );

  it.effect(
    "protects an in-flight ProviderTurnStartService compaction apply across release -> writeIfRunCurrent and marks committed /compact transcripts non-orphan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-turnstart-commit-" }),
        );
        const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
        yield* fs.makeDirectory(projectDir, { recursive: true });

        const sourceSessionId = "f1111111-1111-4111-8111-111111111111";
        const copySessionId = "f2222222-2222-4222-8222-222222222222";
        const copyPath = path.join(projectDir, `${copySessionId}.jsonl`);
        yield* fs.writeFileString(copyPath, forkedCompactionTranscript(copySessionId));
        yield* setMtime(copyPath, OLD_MS);

        const writePaused = yield* Deferred.make<void>();
        const allowWrite = yield* Deferred.make<void>();
        const committedDone = yield* Deferred.make<void>();
        let armTransactionGate = false;
        let intercepted = false;
        let committedTitle: string | undefined;

        const baseSqlite = Sqlite.layerMemory;
        const gatedSqlite = Layer.effect(
          SqlClient.SqlClient,
          Effect.gen(function* () {
            const realSql = yield* SqlClient.SqlClient;
            return new Proxy(realSql, {
              get(target, prop, receiver) {
                if (prop === "withTransaction") {
                  return <R, E, A>(effect: Effect.Effect<A, E, R>) =>
                    Effect.suspend(() => {
                      if (armTransactionGate && !intercepted) {
                        intercepted = true;
                        return Deferred.succeed(writePaused, undefined).pipe(
                          Effect.andThen(Deferred.await(allowWrite)),
                          Effect.andThen(target.withTransaction(effect)),
                        );
                      }
                      return target.withTransaction(effect);
                    });
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          }),
        ).pipe(Layer.provide(baseSqlite));

        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-opus-4-6" };
        const adapterRegistryLayer = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([instanceId]),
            get: () =>
              Effect.succeed({
                instanceId,
                driver: CLAUDE_PROVIDER,
                getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: (openInput) =>
                  Effect.gen(function* () {
                    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                    let latestThread: OrchestrationV2ProviderThread | undefined;
                    return {
                      instanceId,
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: openInput.providerSessionId,
                      providerSession: {
                        id: openInput.providerSessionId,
                        driver: CLAUDE_PROVIDER,
                        providerInstanceId: instanceId,
                        status: "ready",
                        cwd: openInput.runtimePolicy.cwd ?? homeDir,
                        model: modelSelection.model,
                        capabilities: ClaudeProviderCapabilitiesV2,
                        createdAt: DateTime.makeUnsafe(NOW_MS),
                        updatedAt: DateTime.makeUnsafe(NOW_MS),
                        lastError: null,
                      },
                      events: Stream.fromQueue(events),
                      ensureThread: (input) =>
                        Effect.gen(function* () {
                          const now = yield* DateTime.now;
                          latestThread = {
                            id: ProviderThreadId.make("pt-turnstart-commit"),
                            driver: CLAUDE_PROVIDER,
                            providerInstanceId: instanceId,
                            providerSessionId: openInput.providerSessionId,
                            appThreadId: input.threadId,
                            ownerNodeId: null,
                            nativeThreadRef: {
                              driver: CLAUDE_PROVIDER,
                              nativeId: sourceSessionId,
                              strength: "strong",
                            },
                            nativeConversationHeadRef: null,
                            status: "idle",
                            firstRunOrdinal: null,
                            lastRunOrdinal: null,
                            handoffIds: [],
                            forkedFrom: null,
                            pendingBackgroundTasks: [],
                            createdAt: now,
                            updatedAt: now,
                          };
                          return latestThread;
                        }),
                      resumeThread: (input) => Effect.succeed(input.providerThread),
                      startTurn: (turnInput) =>
                        Effect.gen(function* () {
                          const now = yield* DateTime.now;
                          const turnId = ProviderTurnId.make(`${turnInput.attemptId}:turn`);
                          yield* Queue.offerAll(events, [
                            {
                              type: "provider_turn.updated",
                              driver: CLAUDE_PROVIDER,
                              providerTurn: {
                                id: turnId,
                                providerThreadId: turnInput.providerThread.id,
                                nodeId: turnInput.rootNodeId,
                                runAttemptId: turnInput.attemptId,
                                nativeTurnRef: {
                                  driver: CLAUDE_PROVIDER,
                                  nativeId: `native-turn:${turnInput.attemptId}`,
                                  strength: "strong",
                                },
                                ordinal: turnInput.providerTurnOrdinal,
                                status: "completed",
                                startedAt: now,
                                completedAt: now,
                                tokenUsage: {
                                  usedTokens: 50_000,
                                  maxTokens: 200_000,
                                  autoCompactThreshold: 67_000,
                                  updatedAt: DateTime.formatIso(now),
                                },
                              },
                            },
                            {
                              type: "turn.terminal",
                              driver: CLAUDE_PROVIDER,
                              providerThreadId: turnInput.providerThread.id,
                              providerTurnId: turnId,
                              runOrdinal: turnInput.runOrdinal,
                              status: "completed",
                              failure: null,
                              threadDisposition: "reusable",
                            },
                          ]);
                        }),
                      resumeTurn: () => Effect.void,
                      steerTurn: () => Effect.void,
                      interruptTurn: () => Effect.void,
                      respondToRuntimeRequest: () => Effect.void,
                      unloadThread: () => Effect.void,
                      readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
                      rollbackThread: () => Effect.die("unused rollbackThread"),
                      forkThread: () => Effect.die("unused forkThread"),
                      applyPreparedCompaction: ({ providerThread, prepared }) =>
                        Effect.sync(() => {
                          // Arm right before returning from `applyPreparedCompaction` so the very
                          // next SQLite transaction is `EventSink.writeIfRunCurrent` (after
                          // `beforeWrite` has already called `backgroundCompactions.release`).
                          armTransactionGate = true;
                          return {
                            ...providerThread,
                            nativeThreadRef: {
                              driver: CLAUDE_PROVIDER,
                              nativeId: prepared.nativeThreadId,
                              strength: "strong",
                            },
                            updatedAt: DateTime.makeUnsafe(NOW_MS),
                          };
                        }),
                      onPreparedCompactionCommitted: ({ prepared, title }) =>
                        Effect.gen(function* () {
                          committedTitle = title;
                          const text = yield* fs.readFileString(copyPath);
                          yield* fs.writeFileString(
                            copyPath,
                            `${text}${JSON.stringify({
                              type: "custom-title",
                              customTitle: title ?? "Onicode",
                              sessionId: prepared.nativeThreadId,
                            })}\n`,
                          );
                          yield* Deferred.succeed(committedDone, undefined);
                        }).pipe(Effect.orDie),
                      discardPreparedCompaction: () => fs.remove(copyPath).pipe(Effect.ignore),
                    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
                  }),
              }),
          }),
        );

        const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "claude-compaction-commit-window" },
          adapterRegistryLayer,
          {
            databaseLayer: gatedSqlite,
            settings: { backgroundCompactionEnabled: true },
          },
        ).pipe(Layer.provideMerge(gatedSqlite));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
          const sweepSameServer = yield* makeClaudeCompactionCleanup({
            isDevHome: Effect.succeed(false),
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, {}),
          );

          const threadId = ThreadId.make("thread-turnstart-commit");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create"),
            threadId,
            projectId: ProjectId.make("project-turnstart"),
            title: "Keep me committed",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          // Run 1 establishes the Claude provider thread and token usage.
          const run1Completed = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 1 &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-run-1"),
            threadId,
            messageId: MessageId.make("msg-1"),
            text: "First turn",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* Fiber.join(run1Completed);

          const snapshot = yield* orchestrator.getThreadProjection(threadId);
          const providerThread = snapshot.providerThreads[0]!;
          const start = { appThreadId: threadId, providerThreadId: providerThread.id };
          const source: BackgroundCompactionSource = {
            appThreadId: threadId,
            providerThreadId: providerThread.id,
            providerSessionId: providerThread.providerSessionId!,
            providerInstanceId: instanceId,
            sourceNativeThreadId: sourceSessionId,
            modelSelection,
            requiresUnpinnedHead: true,
            usedTokensAtCut: 45_000,
          };
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(
            yield* compactions.finish(
              source,
              {
                nativeThreadId: copySessionId,
                sourceNativeThreadId: sourceSessionId,
                cutPoint: "src-2",
                afterTokenCount: 8_000,
              },
              {},
            ),
          ).toBe(true);

          // Run 2 (`/compact`) takes the prepared compaction, releases it in `beforeWrite`, and
          // pauses inside `writeIfRunCurrent` BEFORE SQLite commits `copySessionId`.
          const settledFiber = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 2 &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-run-2-compact"),
            threadId,
            messageId: MessageId.make("msg-2"),
            text: "/compact",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          yield* Deferred.await(writePaused);
          // `beforeWrite` has ALREADY released the entry from `entries`, and SQLite does NOT yet
          // have `copySessionId`, yet `hold` keeps `copySessionId` protected from concurrent sweep!
          expect(yield* compactions.has(providerThread.id)).toBe(false);
          expect(yield* compactions.ready(providerThread.id)).toBeUndefined();
          expect((yield* compactions.activeState).nativeThreadIds.has(copySessionId)).toBe(true);
          expect(yield* sweepSameServer(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
            sessions: 0,
            files: 0,
            bytes: 0,
          });
          expect(yield* fs.exists(copyPath)).toBe(true);

          // Unblock SQLite commit -> `onPreparedCompactionCommitted` renames copyPath -> hold closes.
          yield* Deferred.succeed(allowWrite, undefined);
          yield* Fiber.join(settledFiber);
          yield* Deferred.await(committedDone);
          yield* Effect.yieldNow;
          expect(committedTitle).toBe("Keep me committed");
          expect(isUnusedClaudeCompaction(yield* fs.readFileString(copyPath))).toBe(false);
          expect((yield* compactions.activeState).nativeThreadIds.size).toBe(0);

          // Even a co-located second server with a completely empty SQLite DB and fresh
          // BackgroundCompactions will NOT delete the committed `/compact` session after >1 hour!
          yield* setMtime(copyPath, OLD_MS);
          const sweepOtherServer = yield* makeClaudeCompactionCleanup({
            isDevHome: Effect.succeed(false),
          }).pipe(
            Effect.provide(Layer.merge(Sqlite.layerMemory, BackgroundCompactionService.layer)),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.Environment, {}),
          );
          expect(yield* sweepOtherServer(DEFAULT_SERVER_SETTINGS, NOW_MS)).toEqual({
            sessions: 0,
            files: 0,
            bytes: 0,
          });
          expect(yield* fs.exists(copyPath)).toBe(true);
        }).pipe(Effect.provide(runtimeLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discards an uncommitted compaction copy under the hold without calling onCommitted when writeIfRunCurrent reports stopped",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-turnstart-stopped-" }),
        );
        const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
        yield* fs.makeDirectory(projectDir, { recursive: true });

        const sourceSessionId = "f3333333-3333-4333-8333-333333333333";
        const copySessionId = "f4444444-4444-4444-8444-444444444444";
        const copyPath = path.join(projectDir, `${copySessionId}.jsonl`);
        yield* fs.writeFileString(copyPath, forkedCompactionTranscript(copySessionId));
        yield* setMtime(copyPath, OLD_MS);

        const applyEntered = yield* Deferred.make<void>();
        const allowApplyReturn = yield* Deferred.make<void>();
        const discardedDone = yield* Deferred.make<boolean>();
        let onCommittedCalls = 0;

        let sharedCompactions:
          | BackgroundCompactionService.BackgroundCompactions["Service"]
          | undefined;
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-opus-4-6" };
        const adapterRegistryLayer = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([instanceId]),
            get: () =>
              Effect.succeed({
                instanceId,
                driver: CLAUDE_PROVIDER,
                getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
                planSelectionTransition: () =>
                  Effect.succeed({ type: "apply_on_next_turn" as const }),
                openSession: (openInput) =>
                  Effect.gen(function* () {
                    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                    return {
                      instanceId,
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: openInput.providerSessionId,
                      providerSession: {
                        id: openInput.providerSessionId,
                        driver: CLAUDE_PROVIDER,
                        providerInstanceId: instanceId,
                        status: "ready",
                        cwd: openInput.runtimePolicy.cwd ?? homeDir,
                        model: modelSelection.model,
                        capabilities: ClaudeProviderCapabilitiesV2,
                        createdAt: DateTime.makeUnsafe(NOW_MS),
                        updatedAt: DateTime.makeUnsafe(NOW_MS),
                        lastError: null,
                      },
                      events: Stream.fromQueue(events),
                      ensureThread: (input) =>
                        Effect.gen(function* () {
                          const now = yield* DateTime.now;
                          return {
                            id: ProviderThreadId.make("pt-turnstart-stopped"),
                            driver: CLAUDE_PROVIDER,
                            providerInstanceId: instanceId,
                            providerSessionId: openInput.providerSessionId,
                            appThreadId: input.threadId,
                            ownerNodeId: null,
                            nativeThreadRef: {
                              driver: CLAUDE_PROVIDER,
                              nativeId: sourceSessionId,
                              strength: "strong",
                            },
                            nativeConversationHeadRef: null,
                            status: "idle",
                            firstRunOrdinal: null,
                            lastRunOrdinal: null,
                            handoffIds: [],
                            forkedFrom: null,
                            pendingBackgroundTasks: [],
                            createdAt: now,
                            updatedAt: now,
                          } satisfies OrchestrationV2ProviderThread;
                        }),
                      resumeThread: (input) => Effect.succeed(input.providerThread),
                      startTurn: (turnInput) =>
                        Effect.gen(function* () {
                          const now = yield* DateTime.now;
                          const turnId = ProviderTurnId.make(`${turnInput.attemptId}:turn`);
                          yield* Queue.offerAll(events, [
                            {
                              type: "provider_turn.updated",
                              driver: CLAUDE_PROVIDER,
                              providerTurn: {
                                id: turnId,
                                providerThreadId: turnInput.providerThread.id,
                                nodeId: turnInput.rootNodeId,
                                runAttemptId: turnInput.attemptId,
                                nativeTurnRef: {
                                  driver: CLAUDE_PROVIDER,
                                  nativeId: `native-turn:${turnInput.attemptId}`,
                                  strength: "strong",
                                },
                                ordinal: turnInput.providerTurnOrdinal,
                                status: "completed",
                                startedAt: now,
                                completedAt: now,
                                tokenUsage: {
                                  usedTokens: 50_000,
                                  maxTokens: 200_000,
                                  autoCompactThreshold: 67_000,
                                  updatedAt: DateTime.formatIso(now),
                                },
                              },
                            },
                            {
                              type: "turn.terminal",
                              driver: CLAUDE_PROVIDER,
                              providerThreadId: turnInput.providerThread.id,
                              providerTurnId: turnId,
                              runOrdinal: turnInput.runOrdinal,
                              status: "completed",
                              failure: null,
                              threadDisposition: "reusable",
                            },
                          ]);
                        }),
                      resumeTurn: () => Effect.void,
                      steerTurn: () => Effect.void,
                      interruptTurn: () => Effect.void,
                      respondToRuntimeRequest: () => Effect.void,
                      unloadThread: () => Effect.void,
                      readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
                      rollbackThread: () => Effect.die("unused rollbackThread"),
                      forkThread: () => Effect.die("unused forkThread"),
                      applyPreparedCompaction: ({ providerThread, prepared }) =>
                        Deferred.succeed(applyEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(allowApplyReturn)),
                          Effect.as({
                            ...providerThread,
                            nativeThreadRef: {
                              driver: CLAUDE_PROVIDER,
                              nativeId: prepared.nativeThreadId,
                              strength: "strong",
                            },
                            updatedAt: DateTime.makeUnsafe(NOW_MS),
                          }),
                        ),
                      onPreparedCompactionCommitted: () =>
                        Effect.sync(() => {
                          onCommittedCalls += 1;
                        }),
                      discardPreparedCompaction: () =>
                        Effect.gen(function* () {
                          const heldDuringDiscard = (yield* sharedCompactions!
                            .activeState).nativeThreadIds.has(copySessionId);
                          yield* fs.remove(copyPath).pipe(Effect.ignore);
                          yield* Deferred.succeed(discardedDone, heldDuringDiscard);
                        }),
                    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
                  }),
              }),
          }),
        );

        const sharedDb = Sqlite.layerMemory;
        const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "claude-compaction-stopped-window" },
          adapterRegistryLayer,
          {
            databaseLayer: sharedDb,
            settings: { backgroundCompactionEnabled: true },
          },
        ).pipe(Layer.provideMerge(sharedDb));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
          const sql = yield* SqlClient.SqlClient;
          sharedCompactions = compactions;

          const threadId = ThreadId.make("thread-turnstart-stopped");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-stop-create"),
            threadId,
            projectId: ProjectId.make("project-turnstart-stop"),
            title: "Stopped compaction",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const run1Done = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 1 &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-stop-run-1"),
            threadId,
            messageId: MessageId.make("msg-stop-1"),
            text: "First turn",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* Fiber.join(run1Done);

          const snapshot = yield* orchestrator.getThreadProjection(threadId);
          const providerThread = snapshot.providerThreads[0]!;
          const start = { appThreadId: threadId, providerThreadId: providerThread.id };
          const source: BackgroundCompactionSource = {
            appThreadId: threadId,
            providerThreadId: providerThread.id,
            providerSessionId: providerThread.providerSessionId!,
            providerInstanceId: instanceId,
            sourceNativeThreadId: sourceSessionId,
            modelSelection,
            requiresUnpinnedHead: true,
            usedTokensAtCut: 45_000,
          };
          expect(yield* compactions.reserve(start)).toBe(true);
          expect(yield* compactions.begin(start, source)).toBe(true);
          expect(
            yield* compactions.finish(
              source,
              {
                nativeThreadId: copySessionId,
                sourceNativeThreadId: sourceSessionId,
                cutPoint: "src-2",
                afterTokenCount: 8_000,
              },
              {},
            ),
          ).toBe(true);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-stop-run-2"),
            threadId,
            messageId: MessageId.make("msg-stop-2"),
            text: "/compact",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          yield* Deferred.await(applyEntered);
          // Mark run 2 interrupted in SQLite before `writeIfRunCurrent` runs so `beforeWrite`
          // releases the compaction and `writeIfRunCurrent` returns `{ committed: false }` ("stopped").
          yield* sql`
            UPDATE orchestration_v2_projection_runs
            SET status = 'interrupted'
            WHERE thread_id = ${threadId} AND ordinal = 2
          `;
          yield* Deferred.succeed(allowApplyReturn, undefined);

          const heldDuringDiscard = yield* Deferred.await(discardedDone);
          expect(heldDuringDiscard).toBe(true);
          expect(onCommittedCalls).toBe(0);
          expect(yield* fs.exists(copyPath)).toBe(false);
          // Wait a tick for the scoped hold finalizer to unwind after discard.
          yield* Effect.yieldNow;
          expect((yield* compactions.activeState).nativeThreadIds.size).toBe(0);
        }).pipe(Effect.provide(runtimeLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the transcript when sibling directory removal fails so a later sweep retries both",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-sibling-retry-" }),
        );
        const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
        yield* realFs.makeDirectory(projectDir, { recursive: true });

        const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
        const filePath = path.join(projectDir, `${sessionId}.jsonl`);
        const siblingDir = path.join(projectDir, sessionId);
        const siblingSubdir = path.join(siblingDir, "subagents");
        const siblingFile = path.join(siblingSubdir, "agent-1.jsonl");

        yield* realFs.writeFileString(filePath, forkedCompactionTranscript(sessionId));
        yield* realFs.makeDirectory(siblingSubdir, { recursive: true });
        yield* realFs.writeFileString(siblingFile, "subagent-payload\n");
        yield* setMtime(filePath, OLD_MS);
        yield* setMtime(siblingFile, OLD_MS);
        yield* setMtime(siblingSubdir, OLD_MS);
        yield* setMtime(siblingDir, OLD_MS);

        let failNextSiblingRemove = true;
        const flakyFs: FileSystem.FileSystem = {
          ...realFs,
          remove: (target, options) => {
            if (target === siblingDir && failNextSiblingRemove) {
              failNextSiblingRemove = false;
              return Effect.fail(new Error("EBUSY: directory busy") as never);
            }
            return realFs.remove(target, options);
          },
        };

        const sweep = yield* makeClaudeCompactionCleanup({
          isDevHome: Effect.succeed(false),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, flakyFs),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, {}),
        );

        // First sweep hits transient sibling failure -> leaves `.jsonl` on disk so it stays discoverable.
        const first = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
        expect(first).toEqual({ sessions: 0, files: 0, bytes: 0 });
        expect(yield* realFs.exists(filePath)).toBe(true);
        expect(yield* realFs.exists(siblingDir)).toBe(true);

        // Second sweep retries and removes both the sibling directory and transcript cleanly.
        const second = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
        expect(second.sessions).toBe(1);
        expect(second.files).toBe(2);
        expect(second.bytes).toBeGreaterThan(0);
        expect(yield* realFs.exists(filePath)).toBe(false);
        expect(yield* realFs.exists(siblingDir)).toBe(false);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "preserves the transcript when sibling lstat revalidation fails transiently so a later sweep retries both",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-sibling-lstat-retry-" }),
        );
        const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
        yield* realFs.makeDirectory(projectDir, { recursive: true });

        const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
        const filePath = path.join(projectDir, `${sessionId}.jsonl`);
        const siblingDir = path.join(projectDir, sessionId);
        const siblingFile = path.join(siblingDir, "agent-1.jsonl");

        yield* realFs.writeFileString(filePath, forkedCompactionTranscript(sessionId));
        yield* realFs.makeDirectory(siblingDir, { recursive: true });
        yield* realFs.writeFileString(siblingFile, "subagent-payload\n");
        yield* setMtime(filePath, OLD_MS);
        yield* setMtime(siblingFile, OLD_MS);
        yield* setMtime(siblingDir, OLD_MS);

        let siblingLstatCalls = 0;
        const flakyFs: FileSystem.FileSystem = {
          ...realFs,
          lstat: (target) => {
            if (target === siblingDir) {
              siblingLstatCalls += 1;
              // 1st call is inside inspectSiblingDirectory; 2nd call is pre-delete revalidation.
              if (siblingLstatCalls === 2) {
                return Effect.fail(new Error("EIO: transient I/O error") as never);
              }
            }
            return realFs.lstat(target);
          },
        };

        const sweep = yield* makeClaudeCompactionCleanup({
          isDevHome: Effect.succeed(false),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, flakyFs),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, {}),
        );

        const first = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
        expect(first).toEqual({ sessions: 0, files: 0, bytes: 0 });
        expect(yield* realFs.exists(filePath)).toBe(true);
        expect(yield* realFs.exists(siblingDir)).toBe(true);

        const second = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
        expect(second.sessions).toBe(1);
        expect(second.files).toBe(2);
        expect(yield* realFs.exists(filePath)).toBe(false);
        expect(yield* realFs.exists(siblingDir)).toBe(false);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "resolves relative CLAUDE_CONFIG_DIR against project workspace roots stored in SQLite",
    () =>
      runCleanupFixture(
        ({ homeDir, sweep, sql, fs, path }) =>
          Effect.gen(function* () {
            const workspaceRoot = path.join(homeDir, "workspace-rel");
            const relProjectsDir = path.join(workspaceRoot, ".claude-local", "projects", "-repo");
            yield* fs.makeDirectory(relProjectsDir, { recursive: true });
            yield* sql`
              INSERT INTO projection_projects (
                project_id,
                title,
                workspace_root,
                scripts_json,
                created_at,
                updated_at,
                deleted_at
              ) VALUES (
                'proj-rel',
                'Relative Claude Config',
                ${workspaceRoot},
                '[]',
                '2026-12-13T00:00:00.000Z',
                '2026-12-13T00:00:00.000Z',
                NULL
              )
            `;

            const orphanId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
            const orphanPath = path.join(relProjectsDir, `${orphanId}.jsonl`);
            yield* fs.writeFileString(orphanPath, forkedCompactionTranscript(orphanId));
            yield* setMtime(orphanPath, OLD_MS);

            const result = yield* sweep();
            expect(result.sessions).toBe(1);
            expect(yield* fs.exists(orphanPath)).toBe(false);
          }),
        { hostEnvironment: { CLAUDE_CONFIG_DIR: ".claude-local" } },
      ),
  );

  it.effect("fails closed without deleting files when SQLite lookup fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "oni-claude-sql-fail-" }),
      );
      const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
      yield* fs.makeDirectory(projectDir, { recursive: true });
      const filePath = path.join(projectDir, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1.jsonl");
      yield* fs.writeFileString(
        filePath,
        forkedCompactionTranscript("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1"),
      );
      yield* setMtime(filePath, OLD_MS);

      const failingSql = (() =>
        Effect.fail(new Error("database is locked") as never)) as unknown as SqlClient.SqlClient;

      const sweep = yield* makeClaudeCompactionCleanup({
        isDevHome: Effect.succeed(false),
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, failingSql),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.Environment, {}),
      );

      const exit = yield* Effect.exit(sweep(DEFAULT_SERVER_SETTINGS, NOW_MS));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* fs.exists(filePath)).toBe(true);
    }).pipe(Effect.provide(testLayer)),
  );
});
