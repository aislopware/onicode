import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type ServerSettings,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Sqlite from "../../persistence/Sqlite.ts";
import type { BackgroundCompactionSource } from "../BackgroundCompaction.ts";
import * as BackgroundCompactionService from "../BackgroundCompactionService.ts";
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

  it.effect("never follows symlinked files, project dirs, or sibling dirs", () =>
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

  it.effect(
    "caches unchanged normal transcripts across sweeps and aborts delete on mid-sweep modification or prepare start",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
        const homeDir = yield* realFs.realPath(
          yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-toctou-" }),
        );
        const projectDir = path.join(homeDir, ".claude", "projects", "-workspace");
        yield* realFs.makeDirectory(projectDir, { recursive: true });

        const normalPath = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1.jsonl");
        const racedModifyPath = path.join(projectDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2.jsonl");
        const racedPreparePath = path.join(
          projectDir,
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3.jsonl",
        );

        yield* realFs.writeFileString(normalPath, normalSessionTranscript("normal-1", 80_000));
        yield* realFs.writeFileString(
          racedModifyPath,
          forkedCompactionTranscript("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"),
        );
        yield* realFs.writeFileString(
          racedPreparePath,
          forkedCompactionTranscript("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3"),
        );
        for (const target of [normalPath, racedModifyPath, racedPreparePath]) {
          yield* setMtime(target, OLD_MS);
        }

        let normalOpenCount = 0;
        const openStarted = yield* Deferred.make<void>();
        const allowContinue = yield* Deferred.make<void>();
        let interceptRacedPrepare = false;

        const spyFs: FileSystem.FileSystem = {
          ...realFs,
          open: (filePath, options) =>
            Effect.gen(function* () {
              if (filePath === normalPath) normalOpenCount += 1;
              if (filePath === racedModifyPath) {
                // Simulate Claude CLI appending a real user turn while sweep is inspecting the file.
                const handle = yield* realFs.open(filePath, options);
                yield* realFs.writeFileString(
                  racedModifyPath,
                  `${JSON.stringify({
                    type: "user",
                    uuid: "late-u",
                    parentUuid: "sum-1",
                    sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
                    message: { role: "user", content: "User resumed in CLI!" },
                  })}\n`,
                  { flag: "a" },
                );
                return handle;
              }
              if (interceptRacedPrepare && filePath === racedPreparePath) {
                const handle = yield* realFs.open(filePath, options);
                yield* Deferred.succeed(openStarted, undefined);
                yield* Deferred.await(allowContinue);
                return handle;
              }
              return yield* realFs.open(filePath, options);
            }),
        };

        const sweep = yield* makeClaudeCompactionCleanup({
          isDevHome: Effect.succeed(false),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, spyFs),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Environment, {}),
        );

        // First sweep: normalPath opened once and cached; racedModifyPath aborted due to mid-scan write;
        // racedPreparePath deleted cleanly here — wait, keep racedPreparePath intercepted on first sweep!
        interceptRacedPrepare = true;
        const runFiber = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS).pipe(Effect.forkChild);
        yield* Deferred.await(openStarted);
        // While sweep is inspecting racedPreparePath, a new background compaction reserves!
        const start = {
          appThreadId: ThreadId.make("thread-race"),
          providerThreadId: ProviderThreadId.make("pt-race"),
        };
        expect(yield* compactions.reserve(start)).toBe(true);
        yield* Deferred.succeed(allowContinue, undefined);
        const firstResult = yield* Fiber.join(runFiber);

        expect(firstResult.sessions).toBe(0);
        expect(normalOpenCount).toBe(1);
        expect(yield* realFs.exists(normalPath)).toBe(true);
        expect(yield* realFs.exists(racedModifyPath)).toBe(true);
        expect(yield* realFs.exists(racedPreparePath)).toBe(true);

        // Drop the reservation and sweep again: normalPath MUST NOT be opened again (cache hit),
        // while racedPreparePath IS now removed!
        interceptRacedPrepare = false;
        yield* compactions.dropWhere(() => true);
        const secondResult = yield* sweep(DEFAULT_SERVER_SETTINGS, NOW_MS);
        expect(normalOpenCount).toBe(1);
        expect(secondResult.sessions).toBe(1);
        expect(yield* realFs.exists(racedPreparePath)).toBe(false);
        expect(yield* realFs.exists(racedModifyPath)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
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
