// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures seed real SQLite DBs, mtimes, symlinks, and crash journals on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import { USAGE_CACHE_DB_FILE_NAME, UsageCacheDb } from "../../usage/usageCacheDb.ts";
import {
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "../Drivers/antigravityUsageReader.ts";
import {
  ANTIGRAVITY_GC_JOURNAL_FILE_NAME,
  ANTIGRAVITY_GC_TRASH_DIR_NAME,
  AntigravitySessionGcCallbackError,
  computeAntigravityDbFingerprint,
  runAntigravitySessionGc,
  type AntigravityKnownThreadInfo,
} from "./AntigravitySessionGc.ts";

const NOW_MS = Date.parse("2026-10-20T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const IDLE_KNOWN_THREAD: AntigravityKnownThreadInfo = {
  idle: true,
  pinned: false,
  hasActiveRun: false,
  hasPendingRequest: false,
  hasPendingBackgroundWork: false,
};

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  let current = value;
  while (current >= 0x80) {
    bytes.push((current & 0x7f) | 0x80);
    current = Math.floor(current / 0x80);
  }
  return [...bytes, current];
};
const protoNumber = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const protoBytes = (field: number, value: ReadonlyArray<number>) => [
  ...varint(field * 8 + 2),
  ...varint(value.length),
  ...value,
];
const protoText = (field: number, value: string) =>
  protoBytes(field, [...new TextEncoder().encode(value)]);

async function setFileMtimeMs(filePath: string, mtimeMs: number): Promise<void> {
  const sec = mtimeMs / 1000;
  await NodeFSP.utimes(filePath, sec, sec);
}

async function writeConversationDb(input: {
  readonly dbPath: string;
  readonly outputTokens?: number;
  readonly dedupeId?: string;
  readonly mtimeMs: number;
  readonly withSidecars?: boolean;
  readonly walMtimeMs?: number;
}): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(input.dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(input.dbPath);
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    const usage = [
      ...protoNumber(1, 1026),
      ...protoNumber(2, 100),
      ...protoNumber(3, input.outputTokens ?? 25),
      ...protoText(11, input.dedupeId ?? NodePath.basename(input.dbPath, ".db")),
    ];
    const stamp = [...protoNumber(1, 1790000000), ...protoNumber(2, 0)];
    db.prepare("INSERT INTO steps VALUES (?, ?)").run(
      0,
      new Uint8Array([...protoBytes(9, usage), ...protoBytes(8, stamp)]),
    );
  } finally {
    db.close();
  }
  await setFileMtimeMs(input.dbPath, input.mtimeMs);
  if (input.withSidecars) {
    // 0-byte SQLite sidecars remain valid for read-only DatabaseSync opens while exercising
    // mtime tracking and cleanup across .db-wal, .db-shm, and .db-journal.
    const walPath = `${input.dbPath}-wal`;
    const shmPath = `${input.dbPath}-shm`;
    const journalPath = `${input.dbPath}-journal`;
    await NodeFSP.writeFile(walPath, "");
    await NodeFSP.writeFile(shmPath, "");
    await NodeFSP.writeFile(journalPath, "");
    await setFileMtimeMs(walPath, input.walMtimeMs ?? input.mtimeMs);
    await setFileMtimeMs(shmPath, input.mtimeMs);
    await setFileMtimeMs(journalPath, input.mtimeMs);
  }
}

async function writeSummaryDb(
  summaryDbPath: string,
  rows: ReadonlyArray<{
    readonly conversationId: string;
    readonly parentConversationId: string | null;
    readonly title?: string;
  }>,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(summaryDbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(summaryDbPath);
  try {
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(row.conversationId, row.parentConversationId, row.title ?? row.conversationId);
    }
  } finally {
    db.close();
  }
}

interface SeedMemberFilesOptions {
  readonly acpDir: string;
  readonly id: string;
  readonly mtimeMs: number;
  readonly walMtimeMs?: number;
  readonly logMtimeMs?: number;
  readonly outputTokens?: number;
  readonly withScratch?: boolean;
  readonly withCapturesAndRoot?: boolean;
  readonly withMetaAndAnnotation?: boolean;
}

async function seedMemberFiles(options: SeedMemberFilesOptions): Promise<{
  readonly dbPath: string;
  readonly keptUserBytes: number;
}> {
  const conversations = NodePath.join(options.acpDir, "conversations");
  const annotations = NodePath.join(options.acpDir, "annotations");
  const brain = NodePath.join(options.acpDir, "brain", options.id);
  const dbPath = NodePath.join(conversations, `${options.id}.db`);

  await writeConversationDb({
    dbPath,
    mtimeMs: options.mtimeMs,
    withSidecars: true,
    ...(options.walMtimeMs === undefined ? {} : { walMtimeMs: options.walMtimeMs }),
    ...(options.outputTokens === undefined ? {} : { outputTokens: options.outputTokens }),
  });

  if (options.withMetaAndAnnotation !== false) {
    const metaPath = NodePath.join(conversations, `${options.id}.meta`);
    await NodeFSP.writeFile(metaPath, JSON.stringify({ cwd: "/tmp/work" }));
    await setFileMtimeMs(metaPath, options.mtimeMs);

    await NodeFSP.mkdir(annotations, { recursive: true });
    const annotationPath = NodePath.join(annotations, `${options.id}.pbtxt`);
    await NodeFSP.writeFile(annotationPath, `conversation_id: "${options.id}"\n`);
    await setFileMtimeMs(annotationPath, options.mtimeMs);
  }

  for (const subdir of ["logs", "steps", "tasks", "messages"] as const) {
    const dir = NodePath.join(brain, ".system_generated", subdir);
    await NodeFSP.mkdir(dir, { recursive: true });
    const filePath = NodePath.join(dir, `${subdir}.jsonl`);
    await NodeFSP.writeFile(filePath, `${subdir}-payload-${options.id}\n`);
    await setFileMtimeMs(
      filePath,
      subdir === "logs" ? (options.logMtimeMs ?? options.mtimeMs) : options.mtimeMs,
    );
  }

  let keptUserBytes = 0;
  if (options.withScratch) {
    const scratchFile = NodePath.join(brain, "scratch", "notes.md");
    await NodeFSP.mkdir(NodePath.dirname(scratchFile), { recursive: true });
    const content = `important user work for ${options.id}\n`;
    await NodeFSP.writeFile(scratchFile, content);
    keptUserBytes += Buffer.byteLength(content, "utf8");
  }
  if (options.withCapturesAndRoot) {
    const captureFile = NodePath.join(brain, "captures", "shot.png");
    const uploadFile = NodePath.join(brain, "uploads", "spec.txt");
    const rootFile = NodePath.join(brain, "implementation_plan.md");
    await NodeFSP.mkdir(NodePath.dirname(captureFile), { recursive: true });
    await NodeFSP.mkdir(NodePath.dirname(uploadFile), { recursive: true });
    const capContent = "PNG-DATA-BYTES";
    const upContent = "UPLOADED-SPEC";
    const rootContent = "# Implementation Plan\n";
    await NodeFSP.writeFile(captureFile, capContent);
    await NodeFSP.writeFile(uploadFile, upContent);
    await NodeFSP.writeFile(rootFile, rootContent);
    keptUserBytes +=
      Buffer.byteLength(capContent, "utf8") +
      Buffer.byteLength(upContent, "utf8") +
      Buffer.byteLength(rootContent, "utf8");
  }

  return { dbPath, keptUserBytes };
}

it.layer(NodeServices.layer)("AntigravitySessionGc", (it) => {
  it.effect(
    "release gate: evicts family A (root + descendants), keeps family B resumable, leaves conversation_summaries.db untouched, preserves scratch/ + usage history, and fires markProviderThreadError",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-release-gate-" });
        const stateDir = path.join(root, "state");
        const managedProfilesRoot = path.join(stateDir, "providers", "antigravity");
        const profileDir = path.join(managedProfilesRoot, "profile-throwaway");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const summaryDbPath = path.join(conversationsDir, "conversation_summaries.db");
        const jetboxPath = path.join(conversationsDir, "jetbox_summaries_proto.pb");

        const oldMs = NOW_MS - 20 * DAY_MS;
        const recentMs = NOW_MS - 5 * DAY_MS;

        // Family A: rootA -> childA -> grandchildA (all 20 days old, eligible).
        const familyARoot = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "family-a-root",
            mtimeMs: oldMs,
            outputTokens: 40,
            withScratch: true,
            withCapturesAndRoot: true,
          }),
        );
        const familyAChild = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "family-a-child",
            mtimeMs: oldMs,
            outputTokens: 30,
            withScratch: true,
          }),
        );
        yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "family-a-grandchild",
            mtimeMs: oldMs,
            outputTokens: 10,
          }),
        );

        // Family B: rootB -> childB (5 days old, must stay completely intact and resumable).
        const familyBRoot = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "family-b-root",
            mtimeMs: recentMs,
            outputTokens: 55,
            withScratch: true,
          }),
        );
        const familyBChild = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "family-b-child",
            mtimeMs: recentMs,
            outputTokens: 15,
          }),
        );

        yield* Effect.promise(async () => {
          await writeSummaryDb(summaryDbPath, [
            { conversationId: "family-a-root", parentConversationId: null, title: "Family A" },
            { conversationId: "family-a-child", parentConversationId: "family-a-root" },
            { conversationId: "family-a-grandchild", parentConversationId: "family-a-child" },
            { conversationId: "family-b-root", parentConversationId: null, title: "Family B" },
            { conversationId: "family-b-child", parentConversationId: "family-b-root" },
          ]);
          await NodeFSP.writeFile(jetboxPath, "jetbox-index-proto-bytes");
        });

        const summaryBytesBefore = yield* Effect.promise(() => NodeFSP.readFile(summaryDbPath));
        const jetboxBytesBefore = yield* Effect.promise(() => NodeFSP.readFile(jetboxPath));

        // Scan and commit all 5 DBs into real usage-cache.sqlite with import_state = 'complete'.
        const usageCache = makeAntigravityUsageCache();
        const canonicalConversations = yield* fs.realPath(conversationsDir);
        const usageBefore = yield* readAntigravityUsage(canonicalConversations, 0, usageCache);
        const totalTokensBefore = usageBefore.files.reduce(
          (sum, file) => sum + file.records.reduce((s, r) => s + r.totals.outputTokens, 0),
          0,
        );
        expect(totalTokensBefore).toBe(40 + 30 + 10 + 55 + 15);

        yield* Effect.promise(async () => {
          const db = UsageCacheDb.open(NodePath.join(stateDir, USAGE_CACHE_DB_FILE_NAME));
          try {
            db.upsertAntigravityDatabases(usageCache.databases);
            db.setMeta("import_state", "complete");
          } finally {
            db.close();
          }
        });

        const markedErrorIds: string[] = [];
        const sentMetrics: Array<{
          readonly name: string;
          readonly value: number;
          readonly attributes: Record<string, string>;
        }> = [];
        const metricSink: FeatureMetrics.SentryMetricsApi = {
          count: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
          distribution: () => {},
        };

        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          managedProfilesRoot,
          stateDir,
          nowMs: NOW_MS,
          knownThreads: new Map([
            ["family-a-root", { ...IDLE_KNOWN_THREAD, threadId: "thread:a" }],
            ["family-b-root", { ...IDLE_KNOWN_THREAD, threadId: "thread:b" }],
          ]),
          isSessionLive: () => Effect.succeed(false),
          markProviderThreadError: (conversationId) =>
            Effect.sync(() => {
              markedErrorIds.push(conversationId);
            }),
        }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink));

        expect(result.summaryDbAvailable).toBe(true);
        expect(result.evictedFamilyCount).toBe(1);
        expect(result.skippedFamilyCount).toBe(1);
        expect(result.errorFamilyCount).toBe(0);
        expect(markedErrorIds).toEqual(["family-a-root"]);

        const familyAResult = result.families.find((f) => f.rootId === "family-a-root");
        const familyBResult = result.families.find((f) => f.rootId === "family-b-root");
        expect(familyAResult?.outcome).toBe("evicted");
        expect(familyAResult?.reason).toBe("eligible");
        expect(familyAResult?.memberIds).toEqual([
          "family-a-root",
          "family-a-child",
          "family-a-grandchild",
        ]);
        expect(familyAResult?.keptUserBytes).toBe(
          familyARoot.keptUserBytes + familyAChild.keptUserBytes,
        );
        expect(result.keptUserBytes).toBe(familyARoot.keptUserBytes + familyAChild.keptUserBytes);
        expect(familyBResult?.outcome).toBe("skipped");
        expect(familyBResult?.reason).toBe("recent");

        // Family A's DBs, sidecars, .meta, annotations, and .system_generated/{logs,steps,tasks,messages} are removed.
        for (const id of ["family-a-root", "family-a-child", "family-a-grandchild"]) {
          for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
            expect(NodeFS.existsSync(path.join(conversationsDir, `${id}${suffix}`))).toBe(false);
          }
          expect(NodeFS.existsSync(path.join(acpDir, "annotations", `${id}.pbtxt`))).toBe(false);
          for (const subdir of ["logs", "steps", "tasks", "messages"]) {
            expect(
              NodeFS.existsSync(path.join(acpDir, "brain", id, ".system_generated", subdir)),
            ).toBe(false);
          }
        }

        // Family A's scratch/, captures/, uploads/, and root files survive intact.
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "family-a-root", "scratch", "notes.md"),
          ),
        ).toBe("important user work for family-a-root\n");
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "family-a-child", "scratch", "notes.md"),
          ),
        ).toBe("important user work for family-a-child\n");
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "family-a-root", "captures", "shot.png"),
          ),
        ).toBe("PNG-DATA-BYTES");
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "family-a-root", "uploads", "spec.txt"),
          ),
        ).toBe("UPLOADED-SPEC");
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "family-a-root", "implementation_plan.md"),
          ),
        ).toBe("# Implementation Plan\n");

        // Family B remains 100% intact and its SQLite DBs open cleanly (resumable).
        for (const dbPath of [familyBRoot.dbPath, familyBChild.dbPath]) {
          expect(NodeFS.existsSync(dbPath)).toBe(true);
          expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(true);
          const opened = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          try {
            const count = (
              opened.prepare("SELECT COUNT(*) AS count FROM steps").get() as {
                readonly count: number;
              }
            ).count;
            expect(count).toBe(1);
          } finally {
            opened.close();
          }
        }
        expect(
          NodeFS.existsSync(
            path.join(acpDir, "brain", "family-b-root", ".system_generated", "logs", "logs.jsonl"),
          ),
        ).toBe(true);

        // conversation_summaries.db and jetbox_summaries_proto.pb are byte-for-byte untouched.
        expect(yield* Effect.promise(() => NodeFSP.readFile(summaryDbPath))).toEqual(
          summaryBytesBefore,
        );
        expect(yield* Effect.promise(() => NodeFSP.readFile(jetboxPath))).toEqual(
          jetboxBytesBefore,
        );
        // Trash folder cleaned up cleanly.
        expect(NodeFS.existsSync(path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME))).toBe(false);

        // Usage totals remain 100% unchanged via gone_at after Family A's DBs are gone.
        const usageAfter = yield* readAntigravityUsage(canonicalConversations, 0, usageCache);
        const totalTokensAfter = usageAfter.files.reduce(
          (sum, file) => sum + file.records.reduce((s, r) => s + r.totals.outputTokens, 0),
          0,
        );
        expect(totalTokensAfter).toBe(totalTokensBefore);

        // Verify Sentry metrics emitted.
        expect(
          sentMetrics.some(
            (m) =>
              m.name === FeatureMetrics.storageAgyGcFamilies.name &&
              m.attributes.outcome === "evicted" &&
              m.attributes.reason === "eligible",
          ),
        ).toBe(true);
        expect(
          sentMetrics.some(
            (m) =>
              m.name === FeatureMetrics.storageAgyGcFamilies.name &&
              m.attributes.outcome === "skipped" &&
              m.attributes.reason === "recent",
          ),
        ).toBe(true);
        expect(
          sentMetrics.some(
            (m) =>
              m.name === FeatureMetrics.storageAgyGcBytes.name &&
              m.attributes.kind === "kept_user" &&
              m.value === result.keptUserBytes,
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "enforces exact skip reasons for live, indeterminable liveness, pinned, pending, recent child/WAL, unknown recent, usage_unsaved, dry_run, and markProviderThreadError failure",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-skip-reasons-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 35 * DAY_MS;
        const unknownMidMs = NOW_MS - 20 * DAY_MS;
        const recentMs = NOW_MS - 2 * DAY_MS;

        const savedFingerprints = new Map<string, string>();
        const recordSaved = async (dbPath: string) => {
          const fp = await computeAntigravityDbFingerprint(dbPath);
          if (fp !== undefined) savedFingerprints.set(dbPath, fp);
        };

        // 1. Live via child member (root not live, child IS live -> whole family skipped with "live").
        const liveRoot = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-live-root", mtimeMs: oldMs }),
        );
        const liveChild = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-live-child", mtimeMs: oldMs }),
        );
        // 2. Indeterminable liveness (`undefined`) -> skipped with "live".
        const unknownLive = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-live-indet", mtimeMs: oldMs }),
        );
        // 3. Pinned known thread -> skipped with "pinned".
        const pinned = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-pinned", mtimeMs: oldMs }),
        );
        // 4. Pending background work -> skipped with "pending".
        const pending = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-pending", mtimeMs: oldMs }),
        );
        // 5. Recent WAL sidecar on an otherwise old DB -> skipped with "recent".
        const recentWal = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-recent-wal", mtimeMs: oldMs, walMtimeMs: recentMs }),
        );
        // 6. Recent child brain log protects old root -> skipped with "recent".
        const recentLogRoot = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-recent-log-root", mtimeMs: oldMs }),
        );
        const recentLogChild = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "fam-recent-log-child",
            mtimeMs: oldMs,
            logMtimeMs: recentMs,
          }),
        );
        // 7. Unknown session at 20 days (< 30 day unknownAfterDays) -> skipped with "recent".
        const unknownRecent = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-unknown-20d", mtimeMs: unknownMidMs }),
        );
        // 8. Unknown session at 35 days (> 30 day unknownAfterDays) -> ELIGIBLE!
        const unknownOld = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-unknown-35d", mtimeMs: oldMs }),
        );
        // 9. Usage unsaved (not in savedFingerprints) -> skipped with "usage_unsaved".
        yield* Effect.promise(() => seedMemberFiles({ acpDir, id: "fam-unsaved", mtimeMs: oldMs }));
        // 10. Known eligible whose markProviderThreadError fails -> outcome "error", files kept!
        const markErrorFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-mark-error", mtimeMs: oldMs }),
        );

        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-live-root", parentConversationId: null },
            { conversationId: "fam-live-child", parentConversationId: "fam-live-root" },
            { conversationId: "fam-recent-log-root", parentConversationId: null },
            { conversationId: "fam-recent-log-child", parentConversationId: "fam-recent-log-root" },
          ]);
          for (const seeded of [
            liveRoot,
            liveChild,
            unknownLive,
            pinned,
            pending,
            recentWal,
            recentLogRoot,
            recentLogChild,
            unknownRecent,
            unknownOld,
            markErrorFam,
          ]) {
            await recordSaved(seeded.dbPath);
          }
        });

        const knownThreads = new Map<string, AntigravityKnownThreadInfo>([
          ["fam-live-root", IDLE_KNOWN_THREAD],
          ["fam-live-indet", IDLE_KNOWN_THREAD],
          ["fam-pinned", { ...IDLE_KNOWN_THREAD, pinned: true }],
          ["fam-pending", { ...IDLE_KNOWN_THREAD, hasPendingBackgroundWork: true }],
          ["fam-recent-wal", IDLE_KNOWN_THREAD],
          ["fam-recent-log-root", IDLE_KNOWN_THREAD],
          ["fam-unsaved", IDLE_KNOWN_THREAD],
          ["fam-mark-error", IDLE_KNOWN_THREAD],
        ]);
        const liveState = new Map<string, boolean | undefined>([
          ["fam-live-child", true],
          ["fam-live-indet", undefined],
        ]);
        const isSessionLive = (id: string) =>
          Effect.succeed(liveState.has(id) ? liveState.get(id) : false);

        // First run dryRun: reports dry_run for eligible families and deletes NOTHING.
        const dryMarked: string[] = [];
        const dryResult = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          dryRun: true,
          knownThreads,
          isSessionLive,
          savedFingerprints,
          markProviderThreadError: (id) =>
            Effect.sync(() => {
              dryMarked.push(id);
            }),
        });
        expect(dryMarked).toEqual([]);
        expect(dryResult.evictedFamilyCount).toBe(0);
        expect(dryResult.families.find((f) => f.rootId === "fam-unknown-35d")?.outcome).toBe(
          "dry_run",
        );
        expect(NodeFS.existsSync(unknownOld.dbPath)).toBe(true);

        // Real sweep.
        const sentMetrics: Array<{
          readonly name: string;
          readonly value: number;
          readonly attributes: Record<string, string>;
        }> = [];
        const metricSink: FeatureMetrics.SentryMetricsApi = {
          count: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
          distribution: () => {},
        };
        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          knownThreads,
          isSessionLive,
          savedFingerprints,
          markProviderThreadError: (id) =>
            id === "fam-mark-error"
              ? Effect.fail(
                  new AntigravitySessionGcCallbackError({ message: "simulated DB error" }),
                )
              : Effect.void,
        }).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink));

        const byRoot = new Map(result.families.map((f) => [f.rootId, f]));
        expect(byRoot.get("fam-live-root")?.reason).toBe("live");
        expect(byRoot.get("fam-live-indet")?.reason).toBe("live");
        expect(byRoot.get("fam-pinned")?.reason).toBe("pinned");
        expect(byRoot.get("fam-pending")?.reason).toBe("pending");
        expect(byRoot.get("fam-recent-wal")?.reason).toBe("recent");
        expect(byRoot.get("fam-recent-log-root")?.reason).toBe("recent");
        expect(byRoot.get("fam-unknown-20d")?.reason).toBe("recent");
        expect(byRoot.get("fam-unsaved")?.reason).toBe("usage_unsaved");
        expect(byRoot.get("fam-mark-error")?.outcome).toBe("error");
        expect(byRoot.get("fam-unknown-35d")?.outcome).toBe("evicted");

        // Aggregated Sentry family metrics: emitted ONCE per distinct (outcome, reason) pair.
        const familyMetrics = sentMetrics.filter(
          (m) => m.name === FeatureMetrics.storageAgyGcFamilies.name,
        );
        const recentMetrics = familyMetrics.filter(
          (m) => m.attributes.outcome === "skipped" && m.attributes.reason === "recent",
        );
        const liveMetrics = familyMetrics.filter(
          (m) => m.attributes.outcome === "skipped" && m.attributes.reason === "live",
        );
        expect(recentMetrics).toHaveLength(1);
        expect(recentMetrics[0]?.value).toBe(3);
        expect(liveMetrics).toHaveLength(1);
        expect(liveMetrics[0]?.value).toBe(2);

        // Only fam-unknown-35d was evicted; every skipped and errored family stayed on disk.
        expect(NodeFS.existsSync(unknownOld.dbPath)).toBe(false);
        expect(NodeFS.existsSync(liveRoot.dbPath)).toBe(true);
        expect(NodeFS.existsSync(liveChild.dbPath)).toBe(true);
        expect(NodeFS.existsSync(unknownRecent.dbPath)).toBe(true);
        expect(NodeFS.existsSync(markErrorFam.dbPath)).toBe(true);
      }),
  );

  it.effect(
    "completes leftover crash-recovery trash journal entries safely and cleans stale jetbox tmp files (>1h only)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-crash-and-tmp-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const outsideFile = path.join(root, "outside-must-survive.txt");
        yield* fs.writeFileString(outsideFile, "untouched-outside");

        // Simulate a crash mid-eviction of "crashed-fam": .db already moved into trash stage,
        // while sidecars, annotation, and .system_generated/logs remain alongside user scratch/.
        const oldMs = NOW_MS - 20 * DAY_MS;
        const seeded = yield* Effect.promise(() =>
          seedMemberFiles({
            acpDir,
            id: "crashed-fam",
            mtimeMs: oldMs,
            withScratch: true,
          }),
        );
        const trashDir = path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME);
        const entryDir = path.join(trashDir, "entry-1");
        const orphanStageDir = path.join(trashDir, "orphan-stage");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(entryDir, { recursive: true });
          await NodeFSP.mkdir(orphanStageDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(orphanStageDir, "leftover.bin"), "orphan");
          await NodeFSP.rename(seeded.dbPath, NodePath.join(entryDir, "0-crashed-fam.db"));
          await NodeFSP.writeFile(
            NodePath.join(trashDir, ANTIGRAVITY_GC_JOURNAL_FILE_NAME),
            JSON.stringify({
              version: 1,
              entries: [
                {
                  entryId: "entry-1",
                  rootId: "crashed-fam",
                  memberIds: ["crashed-fam"],
                  createdAtMs: NOW_MS - 10_000,
                  fileTargets: [
                    ["antigravity-acp", "conversations", "crashed-fam.db"],
                    ["antigravity-acp", "conversations", "crashed-fam.db-wal"],
                    ["antigravity-acp", "conversations", "crashed-fam.db-shm"],
                    ["antigravity-acp", "conversations", "crashed-fam.db-journal"],
                    ["antigravity-acp", "conversations", "crashed-fam.meta"],
                    ["antigravity-acp", "annotations", "crashed-fam.pbtxt"],
                    // Tampered escape target MUST be ignored by path guards.
                    ["..", "outside-must-survive.txt"],
                  ],
                  brainSystemTargets: [
                    ["antigravity-acp", "brain", "crashed-fam", ".system_generated", "logs"],
                    ["antigravity-acp", "brain", "crashed-fam", ".system_generated", "steps"],
                    ["antigravity-acp", "brain", "crashed-fam", ".system_generated", "tasks"],
                    ["antigravity-acp", "brain", "crashed-fam", ".system_generated", "messages"],
                    // Tampered scratch target MUST be ignored by path guards.
                    ["antigravity-acp", "brain", "crashed-fam", "scratch"],
                  ],
                },
              ],
            }),
          );

          // Stale (>1h) vs fresh (<1h) vs symlinked jetbox temp files + permanent index file.
          const permanentIndex = NodePath.join(conversationsDir, "jetbox_summaries_proto.pb");
          const staleTmp = NodePath.join(conversationsDir, "jetbox_summaries_proto.pb.old.tmp");
          const freshTmp = NodePath.join(conversationsDir, "jetbox_summaries_proto.pb.fresh.tmp");
          const symlinkTmp = NodePath.join(conversationsDir, "jetbox_summaries_proto.pb.link.tmp");
          await NodeFSP.writeFile(permanentIndex, "permanent");
          await NodeFSP.writeFile(staleTmp, "stale-tmp-payload");
          await NodeFSP.writeFile(freshTmp, "fresh-tmp-payload");
          await NodeFSP.symlink(outsideFile, symlinkTmp);
          await setFileMtimeMs(staleTmp, NOW_MS - 2 * HOUR_MS);
          await setFileMtimeMs(freshTmp, NOW_MS - 30 * 60 * 1000);
        });

        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
        });

        expect(result.recoveredJournalEntries).toBe(1);
        expect(result.removedTmpFiles).toBe(1);
        expect(result.removedTmpBytes).toBe(Buffer.byteLength("stale-tmp-payload", "utf8"));

        // Crash recovery finished removing crashed-fam's sidecars & system logs, and cleared trash.
        expect(NodeFS.existsSync(`${seeded.dbPath}-wal`)).toBe(false);
        expect(NodeFS.existsSync(path.join(conversationsDir, "crashed-fam.meta"))).toBe(false);
        expect(NodeFS.existsSync(path.join(acpDir, "annotations", "crashed-fam.pbtxt"))).toBe(
          false,
        );
        expect(
          NodeFS.existsSync(path.join(acpDir, "brain", "crashed-fam", ".system_generated", "logs")),
        ).toBe(false);
        expect(NodeFS.existsSync(trashDir)).toBe(false);

        // User scratch/, outside file, permanent jetbox index, fresh tmp, and symlink target survive!
        expect(
          yield* fs.readFileString(
            path.join(acpDir, "brain", "crashed-fam", "scratch", "notes.md"),
          ),
        ).toBe("important user work for crashed-fam\n");
        expect(yield* fs.readFileString(outsideFile)).toBe("untouched-outside");
        expect(NodeFS.existsSync(path.join(conversationsDir, "jetbox_summaries_proto.pb"))).toBe(
          true,
        );
        expect(
          NodeFS.existsSync(path.join(conversationsDir, "jetbox_summaries_proto.pb.old.tmp")),
        ).toBe(false);
        expect(
          NodeFS.existsSync(path.join(conversationsDir, "jetbox_summaries_proto.pb.fresh.tmp")),
        ).toBe(true);
      }),
  );

  it.effect(
    "enforces sizeBudgetBytes oldest-eligible-first without ever overriding the safety window",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-budget-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");

        const oldest = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-oldest", mtimeMs: NOW_MS - 30 * DAY_MS }),
        );
        const older = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-older", mtimeMs: NOW_MS - 20 * DAY_MS }),
        );
        const recent = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-recent", mtimeMs: NOW_MS - 3 * DAY_MS }),
        );

        const savedFingerprints = new Map<string, string>();
        yield* Effect.promise(async () => {
          await writeSummaryDb(
            NodePath.join(acpDir, "conversations", "conversation_summaries.db"),
            [
              { conversationId: "fam-oldest", parentConversationId: null },
              { conversationId: "fam-older", parentConversationId: null },
              { conversationId: "fam-recent", parentConversationId: null },
            ],
          );
          for (const dbPath of [oldest.dbPath, older.dbPath, recent.dbPath]) {
            const fp = await computeAntigravityDbFingerprint(dbPath);
            if (fp !== undefined) savedFingerprints.set(dbPath, fp);
          }
        });

        const knownThreads = new Map<string, AntigravityKnownThreadInfo>([
          ["fam-oldest", IDLE_KNOWN_THREAD],
          ["fam-older", IDLE_KNOWN_THREAD],
          ["fam-recent", IDLE_KNOWN_THREAD],
        ]);

        // Measure one family's exact footprint via dryRun first.
        const measured = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          dryRun: true,
          knownThreads,
          savedFingerprints,
          isSessionLive: () => Effect.succeed(false),
        });
        const totalFootprint = measured.families.reduce(
          (sum, fam) => sum + fam.dbBytes + fam.brainSystemBytes,
          0,
        );
        const oldestFootprint =
          (measured.families.find((f) => f.rootId === "fam-oldest")?.dbBytes ?? 0) +
          (measured.families.find((f) => f.rootId === "fam-oldest")?.brainSystemBytes ?? 0);

        // Budget leaves room for 2 families -> ONLY fam-oldest is evicted, fam-older hits size_budget.
        const pass1 = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          sizeBudgetBytes: totalFootprint - oldestFootprint,
          knownThreads,
          savedFingerprints,
          isSessionLive: () => Effect.succeed(false),
          markProviderThreadError: () => Effect.void,
        });
        const pass1ByRoot = new Map(pass1.families.map((f) => [f.rootId, f]));
        expect(pass1ByRoot.get("fam-oldest")?.outcome).toBe("evicted");
        expect(pass1ByRoot.get("fam-older")?.outcome).toBe("skipped");
        expect(pass1ByRoot.get("fam-older")?.reason).toBe("size_budget");
        expect(pass1ByRoot.get("fam-recent")?.outcome).toBe("skipped");
        expect(pass1ByRoot.get("fam-recent")?.reason).toBe("recent");
        expect(NodeFS.existsSync(oldest.dbPath)).toBe(false);
        expect(NodeFS.existsSync(older.dbPath)).toBe(true);
        expect(NodeFS.existsSync(recent.dbPath)).toBe(true);

        // Even with sizeBudgetBytes = 0, fam-older is evicted while fam-recent is NEVER overridden!
        const pass2 = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          sizeBudgetBytes: 0,
          knownThreads,
          savedFingerprints,
          isSessionLive: () => Effect.succeed(false),
          markProviderThreadError: () => Effect.void,
        });
        const pass2ByRoot = new Map(pass2.families.map((f) => [f.rootId, f]));
        expect(pass2ByRoot.get("fam-older")?.outcome).toBe("evicted");
        expect(pass2ByRoot.get("fam-recent")?.outcome).toBe("skipped");
        expect(pass2ByRoot.get("fam-recent")?.reason).toBe("recent");
        expect(NodeFS.existsSync(older.dbPath)).toBe(false);
        expect(NodeFS.existsSync(recent.dbPath)).toBe(true);
      }),
  );

  it.effect(
    "rejects ~/.gemini, symlink escapes, and unreadable conversation_summaries.db without deleting files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-guards-" });
        const fakeHome = path.join(root, "home");
        const geminiProfile = path.join(fakeHome, ".gemini", "antigravity");
        const geminiConversations = path.join(geminiProfile, "conversations");
        const oldMs = NOW_MS - 60 * DAY_MS;

        yield* Effect.promise(() =>
          writeConversationDb({
            dbPath: NodePath.join(geminiConversations, "personal.db"),
            mtimeMs: oldMs,
          }),
        );

        // 1. ~/.gemini is ALWAYS refused.
        const geminiResult = yield* runAntigravitySessionGc({
          profileDirectory: geminiProfile,
          homeDirectory: fakeHome,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(geminiResult.profileRoot).toBeNull();
        expect(geminiResult.evictedFamilyCount).toBe(0);
        expect(NodeFS.existsSync(path.join(geminiConversations, "personal.db"))).toBe(true);

        // 2. Corrupt/unreadable conversation_summaries.db skips family eviction safely.
        const managedRoot = path.join(root, "state", "providers", "antigravity");
        const profileDir = path.join(managedRoot, "profile-corrupt-summary");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const seeded = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-protected", mtimeMs: oldMs }),
        );
        const outsideTarget = path.join(root, "outside-symlink-target.db");
        yield* fs.writeFileString(outsideTarget, "outside-db");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(acpDir, "conversations", "conversation_summaries.db"),
            "not-a-sqlite-db",
          );
          await NodeFSP.symlink(
            outsideTarget,
            NodePath.join(acpDir, "conversations", "symlink-escape.db"),
          );
        });

        const unreadableResult = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          managedProfilesRoot: managedRoot,
          homeDirectory: fakeHome,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(unreadableResult.summaryDbAvailable).toBe(false);
        expect(unreadableResult.evictedFamilyCount).toBe(0);
        expect(unreadableResult.families.find((f) => f.rootId === "fam-protected")?.reason).toBe(
          "unknown",
        );
        expect(NodeFS.existsSync(seeded.dbPath)).toBe(true);
        expect(yield* fs.readFileString(outsideTarget)).toBe("outside-db");
      }),
  );

  it.effect(
    "fails closed when recheckThread errors and re-checks liveness immediately after markProviderThreadError",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-recheck-postmark-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 20 * DAY_MS;

        const recheckErrFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-recheck-err", mtimeMs: oldMs }),
        );
        const postMarkLiveFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-postmark-live", mtimeMs: oldMs }),
        );
        const savedFingerprints = new Map<string, string>();
        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-recheck-err", parentConversationId: null },
            { conversationId: "fam-postmark-live", parentConversationId: null },
          ]);
          for (const seeded of [recheckErrFam, postMarkLiveFam]) {
            const fp = await computeAntigravityDbFingerprint(seeded.dbPath);
            if (fp !== undefined) savedFingerprints.set(seeded.dbPath, fp);
          }
        });

        let postMarkLive = false;
        const markedIds: string[] = [];
        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          knownThreads: new Map([
            ["fam-recheck-err", IDLE_KNOWN_THREAD],
            ["fam-postmark-live", IDLE_KNOWN_THREAD],
          ]),
          recheckThread: (id) =>
            id === "fam-recheck-err"
              ? Effect.fail(new AntigravitySessionGcCallbackError({ message: "recheck failed" }))
              : Effect.succeed(IDLE_KNOWN_THREAD),
          isSessionLive: (id) =>
            Effect.sync(() => (id === "fam-postmark-live" ? postMarkLive : false)),
          savedFingerprints,
          markProviderThreadError: (id) =>
            Effect.sync(() => {
              markedIds.push(id);
              if (id === "fam-postmark-live") {
                postMarkLive = true;
              }
            }),
        });

        const byRoot = new Map(result.families.map((f) => [f.rootId, f]));
        expect(byRoot.get("fam-recheck-err")?.outcome).toBe("skipped");
        expect(byRoot.get("fam-recheck-err")?.reason).toBe("pending");
        expect(byRoot.get("fam-postmark-live")?.outcome).toBe("skipped");
        expect(byRoot.get("fam-postmark-live")?.reason).toBe("live");
        expect(markedIds).toEqual(["fam-postmark-live"]);
        expect(result.evictedFamilyCount).toBe(0);
        expect(NodeFS.existsSync(recheckErrFam.dbPath)).toBe(true);
        expect(NodeFS.existsSync(postMarkLiveFam.dbPath)).toBe(true);
        expect(NodeFS.existsSync(path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME))).toBe(false);
      }),
  );

  it.effect(
    "fails closed on missing summary DB, lstat EACCES, missing parent_conversation_id column, and self-loop cycles",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-summary-guards-" });
        const oldMs = NOW_MS - 35 * DAY_MS;

        // 1. Missing conversation_summaries.db -> skips all families with "unknown".
        const missingProfile = path.join(root, "profile-missing");
        const missingAcp = path.join(missingProfile, "antigravity-acp");
        const missingFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir: missingAcp, id: "fam-missing-summary", mtimeMs: oldMs }),
        );
        const missingResult = yield* runAntigravitySessionGc({
          profileDirectory: missingProfile,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(missingResult.summaryDbAvailable).toBe(false);
        expect(missingResult.evictedFamilyCount).toBe(0);
        expect(missingResult.families.find((f) => f.rootId === "fam-missing-summary")?.reason).toBe(
          "unknown",
        );
        expect(NodeFS.existsSync(missingFam.dbPath)).toBe(true);

        // 2. Non-ENOENT lstat error (EACCES) on summary DB -> unreadable -> skips with "unknown".
        const realMissingProfile = yield* fs.realPath(missingProfile);
        const targetSummaryPath = path.join(
          realMissingProfile,
          "antigravity-acp",
          "conversations",
          "conversation_summaries.db",
        );
        const originalLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
        const lstatSpy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(((
          target: Parameters<typeof NodeFSP.lstat>[0],
          options?: Parameters<typeof NodeFSP.lstat>[1],
        ) => {
          if (String(target) === targetSummaryPath) {
            return Promise.reject(
              Object.assign(new Error("permission denied"), { code: "EACCES" }),
            );
          }
          return originalLstat(target, options);
        }) as typeof NodeFSP.lstat);
        const eaccesResult = yield* runAntigravitySessionGc({
          profileDirectory: missingProfile,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        }).pipe(Effect.ensuring(Effect.sync(() => lstatSpy.mockRestore())));
        expect(eaccesResult.summaryDbAvailable).toBe(false);
        expect(eaccesResult.evictedFamilyCount).toBe(0);
        expect(eaccesResult.families.find((f) => f.rootId === "fam-missing-summary")?.reason).toBe(
          "unknown",
        );

        // 3. Summary DB table missing parent_conversation_id column -> unreadable -> "unknown".
        const noParentColProfile = path.join(root, "profile-no-parent-col");
        const noParentColAcp = path.join(noParentColProfile, "antigravity-acp");
        const noParentColFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir: noParentColAcp, id: "fam-no-parent-col", mtimeMs: oldMs }),
        );
        yield* Effect.promise(async () => {
          const summaryPath = NodePath.join(
            noParentColAcp,
            "conversations",
            "conversation_summaries.db",
          );
          const db = new NodeSqlite.DatabaseSync(summaryPath);
          try {
            db.exec(
              "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)",
            );
            db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(
              "fam-no-parent-col",
              "No Parent Col",
            );
          } finally {
            db.close();
          }
        });
        const noParentColResult = yield* runAntigravitySessionGc({
          profileDirectory: noParentColProfile,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(noParentColResult.summaryDbAvailable).toBe(false);
        expect(noParentColResult.evictedFamilyCount).toBe(0);
        expect(
          noParentColResult.families.find((f) => f.rootId === "fam-no-parent-col")?.reason,
        ).toBe("unknown");
        expect(NodeFS.existsSync(noParentColFam.dbPath)).toBe(true);

        // 4. Self-loop cycle (parent_conversation_id === conversation_id) -> skipped with "unknown"
        // while a healthy sibling family in the same summary DB still evicts cleanly.
        const cycleProfile = path.join(root, "profile-self-loop");
        const cycleAcp = path.join(cycleProfile, "antigravity-acp");
        const selfLoopFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir: cycleAcp, id: "fam-self-loop", mtimeMs: oldMs }),
        );
        const healthyFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir: cycleAcp, id: "fam-healthy", mtimeMs: oldMs }),
        );
        yield* Effect.promise(() =>
          writeSummaryDb(NodePath.join(cycleAcp, "conversations", "conversation_summaries.db"), [
            { conversationId: "fam-self-loop", parentConversationId: "fam-self-loop" },
            { conversationId: "fam-healthy", parentConversationId: null },
          ]),
        );
        const cycleResult = yield* runAntigravitySessionGc({
          profileDirectory: cycleProfile,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(cycleResult.summaryDbAvailable).toBe(true);
        const cycleByRoot = new Map(cycleResult.families.map((f) => [f.rootId, f]));
        expect(cycleByRoot.get("fam-self-loop")?.outcome).toBe("skipped");
        expect(cycleByRoot.get("fam-self-loop")?.reason).toBe("unknown");
        expect(cycleByRoot.get("fam-healthy")?.outcome).toBe("evicted");
        expect(NodeFS.existsSync(selfLoopFam.dbPath)).toBe(true);
        expect(NodeFS.existsSync(healthyFam.dbPath)).toBe(false);
      }),
  );

  it.effect(
    "preserves trash journal entry, reports error without inflating removed bytes when deletion fails, and recovers on next sweep",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-delete-failure-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 35 * DAY_MS;

        const failedFam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-delete-fail", mtimeMs: oldMs }),
        );
        const staleTmpPath = path.join(conversationsDir, "jetbox_summaries_proto.pb.locked.tmp");
        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-delete-fail", parentConversationId: null },
          ]);
          await NodeFSP.writeFile(staleTmpPath, "locked-tmp-bytes");
          await setFileMtimeMs(staleTmpPath, NOW_MS - 2 * HOUR_MS);
        });

        const realDbPath = yield* fs.realPath(failedFam.dbPath);
        const realTmpPath = yield* fs.realPath(staleTmpPath);
        const originalRename = NodeFS.promises.rename.bind(NodeFS.promises);
        const originalRm = NodeFS.promises.rm.bind(NodeFS.promises);
        const originalUnlink = NodeFS.promises.unlink.bind(NodeFS.promises);

        const renameSpy = vi.spyOn(NodeFS.promises, "rename").mockImplementation(((
          oldPath: Parameters<typeof NodeFSP.rename>[0],
          newPath: Parameters<typeof NodeFSP.rename>[1],
        ) => {
          if (String(oldPath) === realDbPath) {
            return Promise.reject(Object.assign(new Error("EACCES rename"), { code: "EACCES" }));
          }
          return originalRename(oldPath, newPath);
        }) as typeof NodeFSP.rename);
        const rmSpy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(((
          target: Parameters<typeof NodeFSP.rm>[0],
          options?: Parameters<typeof NodeFSP.rm>[1],
        ) => {
          if (String(target) === realDbPath) {
            return Promise.reject(Object.assign(new Error("EACCES rm"), { code: "EACCES" }));
          }
          return originalRm(target, options);
        }) as typeof NodeFSP.rm);
        const unlinkSpy = vi.spyOn(NodeFS.promises, "unlink").mockImplementation(((
          target: Parameters<typeof NodeFSP.unlink>[0],
        ) => {
          if (String(target) === realTmpPath) {
            return Promise.reject(Object.assign(new Error("EACCES unlink"), { code: "EACCES" }));
          }
          return originalUnlink(target);
        }) as typeof NodeFSP.unlink);

        const firstResult = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              renameSpy.mockRestore();
              rmSpy.mockRestore();
              unlinkSpy.mockRestore();
            }),
          ),
        );

        expect(firstResult.evictedFamilyCount).toBe(0);
        expect(firstResult.errorFamilyCount).toBe(1);
        expect(firstResult.removedDbBytes).toBe(0);
        expect(firstResult.removedBrainSystemBytes).toBe(0);
        expect(firstResult.removedTmpFiles).toBe(0);
        expect(firstResult.removedTmpBytes).toBe(0);
        expect(firstResult.families.find((f) => f.rootId === "fam-delete-fail")?.outcome).toBe(
          "error",
        );
        expect(NodeFS.existsSync(failedFam.dbPath)).toBe(true);
        expect(NodeFS.existsSync(staleTmpPath)).toBe(true);

        // Recovery journal entry MUST still be preserved on disk for next-sweep recovery.
        const journalPath = path.join(
          profileDir,
          ANTIGRAVITY_GC_TRASH_DIR_NAME,
          ANTIGRAVITY_GC_JOURNAL_FILE_NAME,
        );
        expect(NodeFS.existsSync(journalPath)).toBe(true);
        const journal = JSON.parse(yield* fs.readFileString(journalPath)) as {
          readonly entries: ReadonlyArray<{ readonly rootId: string }>;
        };
        expect(journal.entries.map((entry) => entry.rootId)).toEqual(["fam-delete-fail"]);

        // Next sweep recovers the pending journal entry and removes the stale tmp file cleanly.
        const recoveredResult = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(recoveredResult.recoveredJournalEntries).toBe(1);
        expect(recoveredResult.removedTmpFiles).toBe(1);
        expect(recoveredResult.removedTmpBytes).toBe(Buffer.byteLength("locked-tmp-bytes", "utf8"));
        expect(NodeFS.existsSync(failedFam.dbPath)).toBe(false);
        expect(NodeFS.existsSync(staleTmpPath)).toBe(false);
        expect(NodeFS.existsSync(path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME))).toBe(false);
      }),
  );

  it.effect(
    "CR M7DViRY + M7DViSG: unreadable journal preserves stage dirs and blocks evictions, and isStillEnabled=false halts evictions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-journal-guard-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 35 * DAY_MS;

        const fam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-guard-1", mtimeMs: oldMs }),
        );
        const trashDir = path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME);
        const stageDir = path.join(trashDir, "stage-preserved");
        const journalPath = path.join(trashDir, ANTIGRAVITY_GC_JOURNAL_FILE_NAME);
        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-guard-1", parentConversationId: null },
          ]);
          await NodeFSP.mkdir(stageDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(stageDir, "staged.pb"), "keep-me");
          await NodeFSP.writeFile(journalPath, "{corrupt-json");
        });

        // Corrupt journal must NOT delete stage dirs as orphans and must NOT evict new families.
        const blocked = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
        });
        expect(blocked.evictedFamilyCount).toBe(0);
        expect(NodeFS.existsSync(stageDir)).toBe(true);
        expect(NodeFS.existsSync(journalPath)).toBe(true);
        expect(NodeFS.existsSync(fam.dbPath)).toBe(true);

        // Once journal is repaired/removed, isStillEnabled() === false still halts eviction.
        yield* fs.remove(trashDir, { recursive: true, force: true });
        const halted = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
          isStillEnabled: () => Effect.succeed(false),
        });
        expect(halted.evictedFamilyCount).toBe(0);
        expect(NodeFS.existsSync(fam.dbPath)).toBe(true);
      }),
  );

  it.effect(
    "computeAntigravityDbFingerprint treats empty -wal as absent and includes non-empty -wal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-fp-wal-" });
        const dbPath = path.join(root, "session.db");
        const walPath = `${dbPath}-wal`;
        yield* Effect.promise(() =>
          writeConversationDb({ dbPath, mtimeMs: NOW_MS - 20 * DAY_MS, withSidecars: false }),
        );

        const withoutWal = yield* Effect.promise(() => computeAntigravityDbFingerprint(dbPath));
        expect(withoutWal).toMatch(/\/-$/);

        yield* Effect.promise(() => NodeFSP.writeFile(walPath, ""));
        const withEmptyWal = yield* Effect.promise(() => computeAntigravityDbFingerprint(dbPath));
        expect(withEmptyWal).toBe(withoutWal);

        yield* Effect.promise(() => NodeFSP.writeFile(walPath, "wal-commit-bytes"));
        const withNonEmptyWal = yield* Effect.promise(() =>
          computeAntigravityDbFingerprint(dbPath),
        );
        expect(withNonEmptyWal).not.toBe(withoutWal);
        expect(withNonEmptyWal).toMatch(/\/16:/);
      }),
  );

  it.effect(
    "reverts marked provider thread errors when a family becomes live right before file eviction",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-revert-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 35 * DAY_MS;

        const fam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-live-race", mtimeMs: oldMs }),
        );
        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-live-race", parentConversationId: null },
          ]);
        });

        let becameLive = false;
        const marked: Array<string> = [];
        const reverted: Array<string> = [];
        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          knownThreads: new Map([
            [
              "fam-live-race",
              {
                threadId: "thread-live-race",
                providerThreadId: "pt-live-race",
                idle: true,
                pinned: false,
                hasActiveRun: false,
                hasPendingRequest: false,
                hasPendingBackgroundWork: false,
              },
            ],
          ]),
          isSessionLive: () => Effect.sync(() => becameLive),
          isUsageSaved: () => Effect.succeed(true),
          markProviderThreadError: (conversationId) =>
            Effect.sync(() => {
              marked.push(conversationId);
              // Session becomes live right after marking error, triggering Step 4.2b abort & revert.
              becameLive = true;
            }),
          revertProviderThreadError: (conversationId) =>
            Effect.sync(() => {
              reverted.push(conversationId);
            }),
        });

        expect(result.evictedFamilyCount).toBe(0);
        expect(marked).toEqual(["fam-live-race"]);
        expect(reverted).toEqual(["fam-live-race"]);
        expect(NodeFS.existsSync(fam.dbPath)).toBe(true);
      }),
  );

  it.effect(
    "removes its trash journal entry before reverting error status when eviction fails without mutating files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-gc-journal-rollback-" });
        const profileDir = path.join(root, "profile");
        const acpDir = path.join(profileDir, "antigravity-acp");
        const conversationsDir = path.join(acpDir, "conversations");
        const oldMs = NOW_MS - 35 * DAY_MS;

        const fam = yield* Effect.promise(() =>
          seedMemberFiles({ acpDir, id: "fam-journal-rollback", mtimeMs: oldMs }),
        );
        yield* Effect.promise(async () => {
          await writeSummaryDb(NodePath.join(conversationsDir, "conversation_summaries.db"), [
            { conversationId: "fam-journal-rollback", parentConversationId: null },
          ]);
        });
        // Make stagePath mkdir fail deterministically before any conversation files are moved.
        const trashDir = path.join(profileDir, ANTIGRAVITY_GC_TRASH_DIR_NAME);
        const rootHash = NodeCrypto.createHash("sha256")
          .update("fam-journal-rollback")
          .digest("hex")
          .slice(0, 12);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(trashDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(trashDir, `${NOW_MS}-1-${rootHash}`),
            "blocking-file",
          );
        });

        const reverted: Array<string> = [];
        const result = yield* runAntigravitySessionGc({
          profileDirectory: profileDir,
          nowMs: NOW_MS,
          knownThreads: new Map([
            [
              "fam-journal-rollback",
              {
                threadId: "thread-journal-rollback",
                providerThreadId: "pt-journal-rollback",
                idle: true,
                pinned: false,
                hasActiveRun: false,
                hasPendingRequest: false,
                hasPendingBackgroundWork: false,
              },
            ],
          ]),
          isSessionLive: () => Effect.succeed(false),
          isUsageSaved: () => Effect.succeed(true),
          markProviderThreadError: () => Effect.void,
          revertProviderThreadError: (conversationId) =>
            Effect.sync(() => {
              reverted.push(conversationId);
            }),
        });

        expect(result.evictedFamilyCount).toBe(0);
        expect(reverted).toEqual(["fam-journal-rollback"]);
        expect(NodeFS.existsSync(fam.dbPath)).toBe(true);
        const journalPath = NodePath.join(trashDir, ANTIGRAVITY_GC_JOURNAL_FILE_NAME);
        // writeTrashJournal removes journal.json once its last entry is rolled back.
        expect(NodeFS.existsSync(journalPath)).toBe(false);
      }),
  );
});
