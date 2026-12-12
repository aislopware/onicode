import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type AgentInstructionsScope,
  DEFAULT_SERVER_SETTINGS,
  ExecId,
  InstructionsError,
  type MemoryError,
  ProviderInstanceId,
  RunId,
  type ScheduledTaskUpsertInput,
  MemoryScopeId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type MemoryNoteType,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as InstructionsService from "../instructions/InstructionsService.ts";
import { MemoryProjects, type ProjectMemoryScopeReason } from "./MemoryProjects.ts";
import { MEMORY_INDEX_HEADER } from "./memoryPrompts.ts";
import { type MemoryAgent, MemoryService } from "./MemoryService.ts";
import {
  evaluateTidySuggestion,
  make as makeMemoryService,
  memoryWriteRefusal,
  noteSearchTokens,
  scoreNote,
  screenNoteText,
  shouldRunNightlyConsolidation,
  WRITES_PER_TURN,
} from "./MemoryServiceLive.ts";
import { GLOBAL_SCOPE, MemoryStore, make as makeStore, repoScope } from "./MemoryStore.ts";

const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const repo = repoScope("github.com/acme/app");
const localRepo = repoScope("local:/work/app");

interface Fixture {
  readonly root: string;
  readonly claudeDir: string;
  readonly codexDir: string;
  /** What the project's repository key is now; a test flips it to simulate a new remote. */
  scope: MemoryScopeId;
  /** The project root's `local:` scope: its real path, or the link itself once that is gone. */
  localScope: MemoryScopeId;
  /** The project's folder is missing. */
  unresolved: boolean;
  /** Optional explicit scope reason; defaults to `"unresolved"` for local or `"standalone"` for repo. */
  reason?: ProjectMemoryScopeReason | undefined;
  readonly promoted: Array<{ readonly scope: AgentInstructionsScope; readonly text: string }>;
  /** The store's next move of a file with this name fails, as an interrupted one would. */
  failMove?: string | undefined;
  /** A new service over the same store, as after a server restart. */
  readonly restart: Effect.Effect<
    Effect.Success<typeof makeMemoryService>,
    never,
    FileSystem.FileSystem | Path.Path
  >;
}

const agent = (overrides: Partial<MemoryAgent> = {}): MemoryAgent => ({
  threadId,
  projectId,
  providerInstanceId: "codex",
  interactionMode: "default",
  linked: false,
  workflowRun: false,
  turnKey: "thread-1:run-1",
  ...overrides,
});

const note = (overrides: { name?: string; type?: MemoryNoteType; body?: string } = {}) => ({
  ...(overrides.name === undefined ? {} : { name: overrides.name }),
  type: overrides.type ?? ("feedback" as const),
  title: "Run focused checks",
  description: "Run vp run check:changed, never repo-wide checks",
  body: overrides.body ?? "The maintainers asked for focused checks only.",
});

const withMemory = <A, E>(
  body: (
    fixture: Fixture,
  ) => Effect.Effect<A, E, MemoryService | MemoryStore | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "memory-test-" });
    const fixture: Fixture = {
      root,
      claudeDir: path.join(root, "claude", "memory"),
      codexDir: path.join(root, "codex", "memories"),
      scope: repo,
      localScope: localRepo,
      unresolved: false,
      promoted: [],
      restart: Effect.suspend(() => makeMemoryService.pipe(Effect.provide(services))),
    };
    const storeFs: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) => {
        if (fixture.failMove === undefined || path.basename(from) !== fixture.failMove) {
          return fs.rename(from, to);
        }
        fixture.failMove = undefined;
        return Effect.fail(
          PlatformError.systemError({
            _tag: "Busy",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: from,
          }),
        );
      },
    };
    const store = yield* makeStore(path.join(root, "memory")).pipe(
      Effect.provideService(FileSystem.FileSystem, storeFs),
    );
    const project = () => ({
      projectId,
      scope: fixture.scope,
      label: "acme/app",
      workspaceRoot: "/work/app",
      localScope: fixture.localScope,
      reason:
        fixture.reason ??
        (fixture.unresolved || fixture.scope === fixture.localScope ? "unresolved" : "standalone"),
      ...(fixture.unresolved ? { unresolved: true } : {}),
    });
    const projects = MemoryProjects.of({
      scopeOf: (id) => Effect.sync(() => (id === projectId ? project() : undefined)),
      all: Effect.sync(() => [project()]),
      claudeMemoryDirectory: () => Effect.succeed(fixture.claudeDir),
      codexMemoryDirectory: Effect.succeed(fixture.codexDir),
    });
    const instructions = Layer.mock(InstructionsService.InstructionsService)({
      append: (input) =>
        input.scope.type === "project" && input.scope.projectId === "gone"
          ? Effect.fail(
              new InstructionsError({ reason: "project_not_found", message: "No such project." }),
            )
          : Effect.sync(() => {
              fixture.promoted.push(input);
              return {
                entry: {
                  scope: input.scope,
                  text: input.text,
                  updatedAt: null,
                  bytes: input.text.length,
                },
                oversized: false,
              };
            }),
    });
    const services = Layer.mergeAll(
      Layer.succeed(MemoryStore, store),
      Layer.succeed(MemoryProjects, projects),
      instructions,
    );
    const service = yield* makeMemoryService.pipe(Effect.provide(services));
    const run = body(fixture).pipe(
      Effect.provideService(MemoryService, service),
      Effect.provideService(MemoryStore, store),
    );
    return yield* run;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const recordingSink = () => {
  const counts: Array<Record<string, string | boolean>> = [];
  const tidySuggestions: Array<Record<string, string | boolean>> = [];
  const samples: Array<readonly [string, number, Record<string, string | boolean>]> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, value, { attributes }) => {
      if (name === "memory.action") counts.push({ ...attributes, value: String(value) });
      if (name === "memory.tidy_suggestion") {
        tidySuggestions.push({ ...attributes, value: String(value) });
      }
    },
    distribution: (name, value, { attributes }) => samples.push([name, value, attributes]),
  };
  return { sink, counts, tidySuggestions, samples };
};

const writeFile = (file: string, contents: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  });

describe("memoryWriteRefusal", () => {
  const consolidation = ScheduledTaskId.make("task-consolidate");
  it.each([
    ["an outside client", { threadId: undefined }, true],
    ["a linked thread", { linked: true }, true],
    ["plan mode", { interactionMode: "plan" as const }, true],
    ["a workflow run", { workflowRun: true }, true],
    ["a scheduled run", { scheduledTaskId: ScheduledTaskId.make("other") }, true],
    [
      "a scheduled run steered by a user",
      { scheduledTaskId: ScheduledTaskId.make("other"), humanSteered: true },
      false,
    ],
    [
      "humanSteered still blocked on linked thread",
      { scheduledTaskId: ScheduledTaskId.make("other"), humanSteered: true, linked: true },
      true,
    ],
    [
      "humanSteered still blocked in plan mode",
      {
        scheduledTaskId: ScheduledTaskId.make("other"),
        humanSteered: true,
        interactionMode: "plan" as const,
      },
      true,
    ],
    [
      "humanSteered still blocked in workflow run",
      { scheduledTaskId: ScheduledTaskId.make("other"), humanSteered: true, workflowRun: true },
      true,
    ],
    [
      "humanSteered still blocked for outside client",
      { threadId: undefined, scheduledTaskId: ScheduledTaskId.make("other"), humanSteered: true },
      true,
    ],
    ["the scope's consolidation run", { scheduledTaskId: consolidation }, false],
    ["a subagent's default thread", {}, false],
  ])("%s", (_name, overrides, refusedExpected) => {
    const refusal = memoryWriteRefusal(agent(overrides), consolidation);
    assert.strictEqual(refusal !== undefined, refusedExpected);
  });
});

describe("screenNoteText", () => {
  it("strips invisible characters and refuses secrets and oversize text", () => {
    const screened = screenNoteText({
      title: "Use​ pnpm‮",
      description: "line one\nline two",
      body: "ok\u{E0041}",
    });
    assert.deepStrictEqual(screened, {
      title: "Use pnpm",
      description: "line one line two",
      body: "ok",
    });
    assert.match(
      String(screenNoteText({ title: "t", description: "d", body: "AKIAIOSFODNN7EXAMPLE" })),
      /AWS access key/,
    );
    assert.match(
      String(screenNoteText({ title: "t", description: "d", body: "x".repeat(17 * 1024) })),
      /larger than 16 KB/,
    );
  });
});

describe("scoreNote", () => {
  it("ranks title over body, matches words by their start, and ignores function words", () => {
    const base = { name: "n", title: "Release cadence", description: "", body: "" };
    assert.isAbove(
      scoreNote(base, ["release"]),
      scoreNote({ ...base, title: "x", body: "release" }, ["release"]),
    );
    assert.isAbove(
      scoreNote(base, ["release", "cadence"]),
      scoreNote(base, ["deploy", "canary", "release"]),
    );
    const replica = {
      name: "prod-read-replica",
      title: "Prod read replica",
      description: "Host and port of the prod read replica",
      body: "pg-replica.prod.internal:5432",
    };
    assert.isAbove(scoreNote(replica, noteSearchTokens("postgres replica hostname")), 0);
    assert.strictEqual(scoreNote({ ...base, title: "Translation" }, ["sla"]), 0);
    assert.deepStrictEqual(
      noteSearchTokens("where is the staging database and what port does it use?"),
      ["staging", "database", "port"],
    );
    // Chinese and Japanese write no spaces and Korean attaches particles.
    const cjk = { ...base, title: "x", body: "生产环境的部署说明。배포 설정을 바꿨다" };
    assert.isAbove(scoreNote(cjk, noteSearchTokens("部署")), 0);
    assert.isAbove(scoreNote(cjk, noteSearchTokens("部署说明")), 0);
    assert.isAbove(scoreNote(cjk, noteSearchTokens("설정")), 0);
    // 2-char technical tokens match exact words (no prefix false-positives) and Vietnamese đ folds to d.
    assert.deepStrictEqual(noteSearchTokens("PR review in CI for db"), [
      "pr",
      "review",
      "ci",
      "db",
    ]);
    assert.isAbove(scoreNote({ ...base, title: "Auto PR workflow" }, noteSearchTokens("PR")), 0);
    assert.strictEqual(scoreNote({ ...base, title: "Preview panel" }, noteSearchTokens("PR")), 0);
    assert.isAbove(
      scoreNote({ ...base, title: "Điều chỉnh quy trình" }, noteSearchTokens("dieu chinh")),
      0,
    );
  });
});

describe("MemoryService", () => {
  it.effect("saves in Claude's format, indexes it, and undoes the save", () => {
    const metrics = recordingSink();
    return withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        const fs = yield* FileSystem.FileSystem;
        const { updatedAt, ...saved } = yield* memory.agentSave(
          agent({ execId: ExecId.make("exec-1") }),
          note(),
        );
        assert.deepStrictEqual(saved, { scope: repo, name: "run-focused-checks", created: true });
        assert.isString(updatedAt);
        const files = yield* fs.readDirectory(`${fixture.root}/memory/repos`);
        // Markdown not named like a note is the user's own file, not a note.
        yield* writeFile(`${fixture.root}/memory/repos/${files[0]}/README.md`, "# For people\n");
        // `memory.md` is the index file on a case-insensitive disk, never a note.
        yield* writeFile(
          `${fixture.root}/memory/repos/${files[0]}/memory.md`,
          "---\nname: memory\ndescription: Not a note\n---\n",
        );
        // Finder's `.DS_Store` beside the scopes or among revisions is no scope and no note.
        yield* writeFile(`${fixture.root}/memory/repos/.DS_Store`, "");
        yield* writeFile(`${fixture.root}/memory/repos/${files[0]}/.history/.DS_Store`, "");
        const file = yield* fs.readFileString(
          `${fixture.root}/memory/repos/${files[0]}/run-focused-checks.md`,
        );
        assert.match(file, /^---\nname: run-focused-checks\ndescription: Run vp run/);
        assert.match(
          file,
          /metadata:\n {2}type: feedback\n {2}title: Run focused checks\n {2}writer: agent/,
        );
        assert.match(file, /origin_thread: thread-1/);
        // A delete is no save: the script's row offers no Undo for it.
        const exec = agent({ execId: ExecId.make("exec-1") });
        yield* TestClock.adjust("1 second");
        // A script that writes one note twice undoes both writes at once.
        yield* memory.agentUpdate(exec, {
          name: "run-focused-checks",
          body: "Edited in the script.",
        });
        yield* memory.agentSave(exec, { ...note({ name: "scratch" }), scope: "global" });
        // Reading still falls back to global, while mutating or deleting global requires explicit scope.
        const readGlobal = yield* memory.agentRead(exec, { names: ["scratch"] });
        assert.strictEqual(readGlobal.notes[0]?.scope, GLOBAL_SCOPE);
        const unscopedUpdate = yield* memory
          .agentUpdate(exec, { name: "scratch", body: "Accidental global edit." })
          .pipe(Effect.flip);
        assert.strictEqual(unscopedUpdate.code, "invalid");
        assert.include(unscopedUpdate.message, 'scope: "global"');
        const unscopedDelete = yield* memory
          .agentDelete(exec, { name: "scratch" })
          .pipe(Effect.flip);
        assert.strictEqual(unscopedDelete.code, "invalid");
        assert.include(unscopedDelete.message, 'scope: "global"');
        // Read-only writers get refused immediately instead of a doomed `scope: "global"` hint.
        const planUnscopedUpdate = yield* memory
          .agentUpdate(agent({ interactionMode: "plan" }), {
            name: "scratch",
            body: "Plan edit.",
          })
          .pipe(Effect.flip);
        assert.strictEqual(planUnscopedUpdate.code, "refused");
        const deleted = yield* memory.agentDelete(exec, { name: "scratch", scope: "global" });
        assert.strictEqual(deleted.scope, GLOBAL_SCOPE);
        const writes = yield* memory.takeExecWrites(ExecId.make("exec-1"));
        assert.deepStrictEqual(
          writes.map((write) => write.name),
          ["run-focused-checks", "scratch"],
        );
        const scripted = writes[0];
        assert.isTrue(scripted?.created);
        assert.isUndefined(scripted?.revisionId);
        assert.notStrictEqual(scripted?.updatedAt, updatedAt);
        assert.deepStrictEqual(yield* memory.takeExecWrites(ExecId.make("exec-1")), []);

        const index = yield* memory.indexFor(projectId);
        assert.include(index, "[Run focused checks](run-focused-checks.md) (feedback)");
        assert.include(
          index,
          "`user` and `feedback` notes record the user's own preferences and workflow rules",
        );
        assert.notInclude(index, "README");
        assert.notInclude(index, "Not a note");
        // A conversation that began before another thread changed a note sees it marked, as its
        // compacted summary may still hold the old body; its own writes and older notes are not.
        const changed = "(feedback): Run vp run check:changed, never repo-wide checks (changed";
        const indexIn = (conversation: { threadId: ThreadId; startedAt: DateTime.Utc }) =>
          memory
            .indexFor(projectId, undefined, conversation)
            .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, recordingSink().sink));
        const began = DateTime.makeUnsafe(0);
        const other = { threadId: ThreadId.make("thread-other"), startedAt: began };
        assert.include(yield* indexIn(other), changed);
        assert.notInclude(yield* indexIn({ threadId, startedAt: began }), changed);
        assert.notInclude(yield* indexIn({ ...other, startedAt: yield* DateTime.now }), changed);

        yield* memory.undo({
          scope: repo,
          name: "run-focused-checks",
          ...(scripted?.updatedAt === undefined ? {} : { updatedAt: scripted.updatedAt }),
        });
        const list = yield* memory.list;
        const scope = list.scopes.find((entry) => entry.scope === repo);
        assert.deepStrictEqual(scope?.notes, []);
        assert.deepStrictEqual(
          scope?.deleted.map((entry) => entry.name),
          ["run-focused-checks"],
        );
        assert.deepStrictEqual(metrics.counts, [
          { action: "save", actor: "agent", outcome: "ok", scope: "project", value: "1" },
          { action: "edit", actor: "agent", outcome: "ok", scope: "project", value: "1" },
          { action: "save", actor: "agent", outcome: "ok", scope: "global", value: "1" },
          { action: "recall", actor: "agent", outcome: "hit", value: "1" },
          {
            action: "edit",
            actor: "agent",
            outcome: "failed",
            errorCode: "invalid",
            scope: "global",
            value: "1",
          },
          {
            action: "delete",
            actor: "agent",
            outcome: "failed",
            errorCode: "invalid",
            scope: "global",
            value: "1",
          },
          {
            action: "edit",
            actor: "agent",
            outcome: "failed",
            errorCode: "refused",
            scope: "global",
            value: "1",
          },
          { action: "delete", actor: "agent", outcome: "ok", scope: "global", value: "1" },
          { action: "undo", actor: "user", outcome: "ok", scope: "project", value: "1" },
        ]);
        const expectedPrefLine =
          "- [Run focused checks](run-focused-checks.md) (feedback): Run vp run check:changed, never repo-wide checks";
        assert.deepStrictEqual(
          metrics.samples.map(([name, bytes, attributes]) => [name, bytes, attributes]),
          [
            ["context.bytes", new TextEncoder().encode(index).byteLength, { part: "memory_index" }],
            [
              "memory.index.bytes",
              new TextEncoder().encode(MEMORY_INDEX_HEADER).byteLength,
              { part: "header" },
            ],
            [
              "memory.index.bytes",
              new TextEncoder().encode(expectedPrefLine).byteLength,
              { part: "preferences" },
            ],
            ["memory.index.bytes", 0, { part: "facts" }],
            ["memory.index.bytes", 0, { part: "tail" }],
          ],
        );
      }),
    ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
  });

  it.effect("keeps revisions, restores one, and purges every trace", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        const store = yield* MemoryStore;
        const fs = yield* FileSystem.FileSystem;
        yield* memory.agentSave(agent(), note({ name: "checks" }));
        // A note edited in place on disk reads fresh, and the next save indexes the new text.
        const [folder] = yield* fs.readDirectory(`${fixture.root}/memory/repos`);
        const file = `${fixture.root}/memory/repos/${folder}/checks.md`;
        yield* fs.writeFileString(
          file,
          (yield* fs.readFileString(file)).replace("description: Run", "description: Edited, run"),
        );
        assert.match((yield* store.notes(repo))[0]?.description ?? "", /^Edited, run/);
        // Two saves of one name at once: one saves, the other finds the name taken.
        const raced = yield* Effect.forEach(
          [0, 1],
          () => Effect.exit(memory.agentSave(agent(), note({ name: "raced" }))),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(
          raced.map((exit) => (Exit.isSuccess(exit) ? "saved" : "failed")).toSorted(),
          ["failed", "saved"],
        );
        assert.include(
          yield* fs.readFileString(`${fixture.root}/memory/repos/${folder}/MEMORY.md`),
          "Edited, run",
        );
        const updated = yield* memory.agentUpdate(agent(), {
          name: "checks",
          body: "Run only the tests beside the change.",
        });
        assert.isString(updated.revisionId);
        const read = yield* memory.read({ scope: repo, name: "checks" });
        assert.strictEqual(read.note.body, "Run only the tests beside the change.");
        assert.deepStrictEqual(
          read.revisions.map((revision) => revision.op),
          ["update"],
        );
        // An Undo that comes after a later edit refuses instead of throwing the edit away.
        yield* TestClock.adjust("1 second");
        yield* memory.write({ scope: repo, name: "checks", ...note(), body: "Edited by hand." });
        const stale = yield* memory
          .undo({
            scope: repo,
            name: "checks",
            revisionId: updated.revisionId,
            ...(updated.updatedAt === undefined ? {} : { updatedAt: updated.updatedAt }),
          })
          .pipe(Effect.flip);
        assert.strictEqual(stale.code, "conflict");
        assert.strictEqual(
          (yield* memory.read({ scope: repo, name: "checks" })).note.body,
          "Edited by hand.",
        );
        // An older client's Undo names no state and still restores the revision.
        yield* memory.undo({ scope: repo, name: "checks", revisionId: updated.revisionId });
        assert.strictEqual(
          (yield* memory.read({ scope: repo, name: "checks" })).note.body,
          "The maintainers asked for focused checks only.",
        );
        yield* memory.purge({ scope: repo, name: "checks" });
        const gone = yield* Effect.exit(memory.read({ scope: repo, name: "checks" }));
        assert.isTrue(Exit.isFailure(gone));
        const list = yield* memory.list;
        assert.deepStrictEqual(list.scopes.find((entry) => entry.scope === repo)?.deleted, []);
      }),
    ),
  );

  it.effect("refuses gated writers, secrets, duplicates and the per-turn excess", () => {
    const metrics = recordingSink();
    return withMemory(() =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        const code = <A>(effect: Effect.Effect<A, MemoryError>) =>
          effect.pipe(
            Effect.flip,
            Effect.map((error) => error.code),
          );
        assert.strictEqual(
          yield* code(memory.agentSave(agent({ interactionMode: "plan" }), note())),
          "refused",
        );
        assert.strictEqual(
          yield* code(memory.agentSave(agent({ threadId: undefined }), note())),
          "refused",
        );
        assert.strictEqual(
          yield* code(memory.agentSave(agent(), note({ body: "token ghp_" + "a".repeat(36) }))),
          "invalid",
        );
        assert.strictEqual(
          yield* code(memory.agentSave(agent(), { ...note(), title: "Memory" })),
          "invalid",
        );
        // Settings asks only for a title, so every title gets a file name.
        const named = (title: string) =>
          memory
            .write({ scope: GLOBAL_SCOPE, ...note(), title })
            .pipe(Effect.map((saved) => saved.name));
        assert.strictEqual(yield* named("Memory"), "memory-note");
        assert.match(yield* named("デプロイ手順"), /^note-[0-9a-f]{8}$/);
        yield* memory.agentSave(agent(), note({ name: "first" }));
        assert.strictEqual(
          yield* code(memory.agentSave(agent(), note({ name: "first" }))),
          "conflict",
        );
        for (let index = 2; index <= WRITES_PER_TURN; index++) {
          yield* memory.agentSave(agent(), note({ name: `note-${index}` }));
        }
        assert.strictEqual(
          yield* code(memory.agentSave(agent(), note({ name: "one-more" }))),
          "limit",
        );
        // Global writes track their own per-scope turn cap so high-volume repo writes do not block them.
        yield* memory.agentSave(agent(), {
          ...note({ name: "global-after-cap" }),
          scope: "global",
        });
        // The next turn starts with a fresh count.
        yield* memory.agentSave(agent({ turnKey: "thread-1:run-2" }), note({ name: "one-more" }));
        yield* memory.agentSearch(agent(), { query: "focused checks" });
        yield* memory.agentSearch(agent(), { query: "kubernetes" });
        assert.deepStrictEqual(
          metrics.counts
            .filter((entry) => entry.outcome !== "ok")
            .map(({ action, outcome, errorCode }) => [action, outcome, errorCode]),
          [
            ["save", "failed", "refused"],
            ["save", "failed", "refused"],
            ["save", "failed", "invalid"],
            ["save", "failed", "invalid"],
            ["save", "failed", "conflict"],
            ["save", "failed", "limit"],
            ["search", "hit", undefined],
            ["search", "empty", undefined],
          ],
        );
      }),
    ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
  });

  it.effect(
    "imports Claude Code's notes once, keeps the source, and never brings a deleted one back",
    () =>
      withMemory((fixture) =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const fs = yield* FileSystem.FileSystem;
          yield* writeFile(
            `${fixture.claudeDir}/MEMORY.md`,
            "# Memory\n- [Review model](review-model.md): one Opus reviewer\n",
          );
          yield* writeFile(
            `${fixture.claudeDir}/review-model.md`,
            "---\nname: review-model\ndescription: One Opus reviewer\nmetadata:\n  type: feedback\n---\n\nUse one Opus reviewer.\n",
          );
          const index = yield* memory.indexFor(projectId);
          assert.include(index, "[review-model](review-model.md) (feedback): One Opus reviewer");
          const copy = yield* memory.read({ scope: repo, name: "review-model" });
          assert.strictEqual(copy.note.writer, "import:claude");
          assert.strictEqual(copy.note.body, "Use one Opus reviewer.");
          assert.deepStrictEqual(
            copy.revisions.map((revision) => revision.op),
            [],
          );
          const found = yield* memory.agentSearch(agent(), { query: "opus reviewer" });
          assert.deepStrictEqual(
            found.notes.map((hit) => [hit.scope, hit.name]),
            [[repo, "review-model"]],
          );

          yield* memory.remove({ scope: repo, name: "review-model" });
          yield* writeFile(
            `${fixture.claudeDir}/release-day.md`,
            "---\nname: release-day\ndescription: Releases ship on Tuesday\nmetadata:\n  type: project\n---\n\nTuesday.\n",
          );
          const after = yield* memory.list;
          assert.deepStrictEqual(
            after.scopes.find((entry) => entry.scope === repo)?.notes.map((note) => note.name),
            ["release-day"],
          );
          assert.include(
            yield* fs.readFileString(`${fixture.claudeDir}/review-model.md`),
            "Use one Opus reviewer.",
          );

          // Deleted forever stays deleted, after a restart too.
          yield* memory.purge({ scope: repo, name: "review-model" });
          const restarted = yield* fixture.restart;
          assert.deepStrictEqual(
            (yield* restarted.list).scopes
              .find((entry) => entry.scope === repo)
              ?.notes.map((note) => note.name),
            ["release-day"],
          );
        }),
      ),
  );

  it.effect("imports Codex memories into the global scope, without its raw extractions", () => {
    const metrics = recordingSink();
    return withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* writeFile(
          `${fixture.codexDir}/memory_summary.md`,
          "# Summary\nPrefers small diffs.\n",
        );
        yield* writeFile(`${fixture.codexDir}/raw_memories.md`, "raw\n");
        // Codex's consolidated memory outgrows a note: it is cut, never dropped.
        yield* writeFile(
          `${fixture.codexDir}/MEMORY.md`,
          `# Memory\n${Array.from({ length: 400 }, (_, index) => `- Fact ${index}: ${"x".repeat(60)}`).join("\n")}\n`,
        );
        yield* memory.indexFor(projectId);
        const global = (yield* memory.list).scopes.find((entry) => entry.scope === GLOBAL_SCOPE);
        assert.deepStrictEqual(
          global?.notes.map((note) => [note.name, note.writer]),
          [
            ["codex-memory", "import:codex"],
            ["codex-memory-summary", "import:codex"],
          ],
        );
        assert.strictEqual(global?.notes[1]?.description, "Prefers small diffs.");
        const cut = yield* memory.read({ scope: GLOBAL_SCOPE, name: "codex-memory" });
        assert.match(cut.note.body, /^# Memory\n- Fact 0: /);
        assert.match(cut.note.body, /\(Cut to fit a note\. The whole file is .*MEMORY\.md\.\)/);
        assert.deepStrictEqual(metrics.counts, [
          { action: "import", outcome: "ok", source: "codex", scope: "global", value: "2" },
        ]);
      }),
    ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
  });

  it.effect("moves a repository's notes and its consolidation task when it gains a remote", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        const store = yield* MemoryStore;
        const task = ScheduledTaskId.make("task-local");
        // Another clone of the repository already keeps notes under its key.
        yield* memory.write({ scope: repo, ...note(), name: "clone-note" });
        yield* memory.write({ scope: repo, ...note(), name: "shared", title: "Clone's version" });
        yield* memory.write({ scope: repo, ...note(), name: "removed" });
        yield* memory.remove({ scope: repo, name: "removed" });
        fixture.scope = localRepo;
        yield* memory.agentSave(agent(), note({ name: "local-note" }));
        yield* memory.agentUpdate(agent(), { name: "local-note", body: "Edited locally." });
        yield* memory.agentSave(agent(), note({ name: "removed" }));
        yield* memory.agentSave(agent(), { ...note({ name: "shared" }), title: "Local version" });
        yield* store.updateConfig(() => ({ consolidation: { "local:/work/app": task } }));
        fixture.scope = repo;
        // A move that fails part way leaves nothing a retry would read as deleted.
        fixture.failMove = "local-note.md";
        yield* memory.list;
        // A turn and Settings prepare the project at once; the notes move once.
        const [read, listed] = yield* Effect.all(
          [
            memory.agentRead(agent(), { names: ["local-note", "clone-note", "shared"] }),
            memory.list,
          ],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(
          read.notes.map((entry) => [entry.scope, entry.name, entry.title]),
          [
            [repo, "local-note", "Run focused checks"],
            [repo, "clone-note", "Run focused checks"],
            [repo, "shared", "Clone's version"],
          ],
        );
        assert.deepStrictEqual(
          (yield* memory.read({ scope: repo, name: "local-note" })).revisions.map(
            (revision) => revision.op,
          ),
          ["update"],
        );
        // A name both held keeps the repository's note, with the local one in its history.
        const shared = yield* memory.read({ scope: repo, name: "shared" });
        assert.deepStrictEqual(
          shared.revisions.map((revision) => [revision.op, revision.title]),
          [["import", "Local version"]],
        );
        // A name the repository deleted stays deleted; the local copy joins its history.
        const removed = yield* memory.read({ scope: repo, name: "removed" });
        assert.isFalse(removed.live);
        assert.deepStrictEqual(
          removed.revisions.map((revision) => revision.op),
          ["import", "delete"],
        );
        assert.deepStrictEqual(
          listed.scopes.map((entry) => entry.scope),
          [GLOBAL_SCOPE, repo],
        );
        assert.deepStrictEqual((yield* store.config).consolidation, {
          "github.com/acme/app": task,
        });
        // Another clone had its own nightly task: the repository keeps its one, the other goes.
        yield* store.updateConfig((config) => ({
          ...config,
          consolidation: {
            ...config.consolidation,
            "local:/work/other": ScheduledTaskId.make("t2"),
          },
        }));
        const displaced = yield* store.rekey(repoScope("local:/work/other"), {
          scope: repo,
          label: "acme/app",
        });
        assert.strictEqual(displaced, "t2");
        assert.deepStrictEqual((yield* store.config).consolidation, {
          "github.com/acme/app": task,
        });
        // The nightly run can still write the moved notes.
        yield* memory.agentSave(agent({ scheduledTaskId: task }), note({ name: "tidied" }));
        // A failed lookup reads as no remote; the root keeps the repository it was last seen with.
        fixture.scope = localRepo;
        const saved = yield* memory.agentSave(agent(), note({ name: "after-failed-lookup" }));
        assert.strictEqual(saved.scope, repo);
        // Behind a symlink the root is the link's target while mounted, and the link once not.
        yield* store.updateConfig((config) => ({ ...config, roots: {} }));
        fixture.scope = repo;
        fixture.localScope = repoScope("local:/Volumes/ssd/app");
        yield* memory.agentSave(agent(), note({ name: "on-the-volume" }));
        fixture.scope = localRepo;
        fixture.localScope = localRepo;
        fixture.unresolved = true;
        const unmounted = yield* memory.agentSave(agent(), note({ name: "volume-unmounted" }));
        assert.strictEqual(unmounted.scope, repo);
        // A missing folder of no known repository: no empty section, and no guessed scope.
        yield* store.updateConfig((config) => ({ ...config, roots: {} }));
        yield* memory.write({ scope: GLOBAL_SCOPE, ...note(), name: "global-only" });
        const guessed = yield* memory
          .agentUpdate(agent(), { name: "global-only", body: "Changed." })
          .pipe(Effect.flip);
        assert.strictEqual(guessed.code, "refused");
        assert.deepStrictEqual(
          (yield* memory.list).scopes.map((entry) => entry.scope),
          [GLOBAL_SCOPE, repo],
        );
      }),
    ),
  );

  it.effect("promotes a confirmed note into instructions and removes the note", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* memory.write({ scope: GLOBAL_SCOPE, ...note(), title: "Terse replies" });
        const listed = yield* memory.list;
        assert.isTrue(listed.promoteAvailable);
        assert.isTrue(
          listed.scopes.find((entry) => entry.scope === GLOBAL_SCOPE)?.notes[0]?.confirmed,
        );
        yield* memory.promote({ scope: GLOBAL_SCOPE, name: "terse-replies" });
        assert.deepStrictEqual(fixture.promoted, [
          {
            scope: { type: "environment" },
            text: "Run vp run check:changed, never repo-wide checks\nThe maintainers asked for focused checks only.",
          },
        ]);
        const after = yield* memory.read({ scope: GLOBAL_SCOPE, name: "terse-replies" });
        assert.isFalse(after.live);
        // A repository's note needs the project whose instructions take it.
        yield* memory.write({ scope: repo, ...note(), title: "Repo rule" });
        const unaimed = yield* memory.promote({ scope: repo, name: "repo-rule" }).pipe(Effect.flip);
        assert.strictEqual(unaimed.code, "invalid");
        const gone = yield* memory
          .promote({ scope: repo, name: "repo-rule", projectId: ProjectId.make("gone") })
          .pipe(Effect.flip);
        assert.strictEqual(gone.code, "not_found");
        assert.isTrue((yield* memory.read({ scope: repo, name: "repo-rule" })).live);
      }),
    ),
  );

  it.effect(
    "schedules one nightly consolidation per repository on the project's default model, and removes it",
    () =>
      withMemory(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const upserts: Array<ScheduledTaskUpsertInput> = [];
          const deleted: Array<string> = [];
          const listedTasks: Array<{ id: ScheduledTaskId; enabled: boolean }> = [];
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
          const tasks = Layer.mock(ScheduledTaskService)({
            upsert: (input) =>
              Effect.sync(() => {
                upserts.push(input);
                return { task: { id: input.id ?? ScheduledTaskId.make("task-1") } } as never;
              }),
            delete: (input) =>
              Effect.sync(() => {
                deleted.push(input.id);
                return {} as never;
              }),
            list: () => Effect.sync(() => ({ tasks: listedTasks }) as never),
            checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
          });
          const settings = (defaultModelSelection: typeof model | null) =>
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, defaultModelSelection }),
            });

          const refused = yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(Layer.merge(tasks, settings(null))), Effect.flip);
          assert.strictEqual(refused.code, "invalid");

          const on = yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(Layer.merge(tasks, settings(model))));
          assert.deepStrictEqual(on, {
            scope: repo,
            scheduledTaskId: ScheduledTaskId.make("task-1"),
          });
          yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(Layer.merge(tasks, settings(model))));
          const nightly = { type: "fixed_time", timeOfDay: "04:00" } as const;
          assert.deepStrictEqual(
            upserts.map(({ id, modelSelection, schedule }) => ({ id, modelSelection, schedule })),
            [
              { id: undefined, modelSelection: model, schedule: nightly },
              { id: ScheduledTaskId.make("task-1"), modelSelection: model, schedule: nightly },
            ],
          );
          const listed = yield* memory.list;
          assert.strictEqual(
            listed.scopes.find((entry) => entry.scope === repo)?.consolidationTaskId,
            "task-1",
          );
          // Turned off or deleted in Scheduled tasks, the switch here reads off too.
          const consolidationShown = memory.list.pipe(
            Effect.provide(tasks),
            Effect.map(
              (result) => result.scopes.find((entry) => entry.scope === repo)?.consolidationTaskId,
            ),
          );
          assert.isUndefined(yield* consolidationShown);
          listedTasks.push({ id: ScheduledTaskId.make("task-1"), enabled: false });
          assert.isUndefined(yield* consolidationShown);
          listedTasks[0] = { id: ScheduledTaskId.make("task-1"), enabled: true };
          assert.strictEqual(yield* consolidationShown, "task-1");

          const off = yield* memory
            .setConsolidation({ projectId, enabled: false })
            .pipe(Effect.provide(Layer.merge(tasks, settings(model))));
          assert.deepStrictEqual(off, { scope: repo, scheduledTaskId: null });
          assert.deepStrictEqual(deleted, ["task-1"]);
          const after = yield* memory.list;
          assert.isUndefined(
            after.scopes.find((entry) => entry.scope === repo)?.consolidationTaskId,
          );
        }),
      ),
  );

  it.effect("reports note byte sizes, index stats, and runs on-demand tidy", () =>
    withMemory(() =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* memory.write({
          scope: repo,
          type: "feedback",
          title: "Prefer bunx",
          description: "Use bunx instead of npx for one-off CLIs",
          body: "Bun is installed globally.",
        });
        const listed = yield* memory.list;
        const entry = listed.scopes.find((candidate) => candidate.scope === repo);
        assert.isDefined(entry);
        assert.isAbove(entry.notes[0]?.sizeBytes ?? 0, 0);
        assert.isAbove(entry.indexBytes ?? 0, 0);
        assert.strictEqual(entry.indexOmitted, 0);

        const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
        const settings = Layer.mock(ServerSettingsService)({
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: model }),
        });
        const launchedPrompts: Array<string> = [];
        const tidyRunId = RunId.make("tidy-run-1");
        let activeRunId: RunId | null = tidyRunId;
        let launchedThreadId: ThreadId | undefined;
        let earlyGlobalError: MemoryError | undefined;
        const launcher = Layer.mock(ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              launchedPrompts.push(input.initialMessage?.text ?? "");
              assert.isDefined(input.threadId);
              launchedThreadId = input.threadId;
              // Scope fence must already be installed before launch returns.
              earlyGlobalError = yield* memory
                .agentSave(
                  agent({ threadId: input.threadId, turnKey: `${input.threadId}:early` }),
                  {
                    ...note({ name: "early-global" }),
                    scope: "global",
                  },
                )
                .pipe(Effect.flip, Effect.orDie);
              return {
                threadId: input.threadId,
                projection: { thread: { latestRunId: tidyRunId }, runs: [{ id: tidyRunId }] },
              } as never;
            }),
        });
        const projections = Layer.mock(ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed({ activeRunId } as never),
        });
        const tidyLayers = Layer.mergeAll(settings, launcher, projections);
        const result = yield* memory.tidy({ projectId }).pipe(Effect.provide(tidyLayers));
        assert.isDefined(launchedThreadId);
        assert.deepStrictEqual(result, { scope: repo, threadId: launchedThreadId });
        assert.strictEqual(earlyGlobalError?.code, "refused");
        assert.strictEqual(launchedPrompts.length, 1);
        assert.include(launchedPrompts[0] ?? "", "Consolidate this repository's Onicode memory.");

        // Concurrent tidy while the launched run is active fails with conflict.
        const conflict = yield* memory
          .tidy({ projectId })
          .pipe(Effect.provide(tidyLayers), Effect.flip);
        assert.strictEqual(conflict.code, "conflict");

        // The tidy turn cannot change global notes, only its own repository's notes.
        const globalRefused = yield* memory
          .agentSave(
            agent({ threadId: launchedThreadId, turnKey: `${launchedThreadId}:${tidyRunId}` }),
            {
              ...note({ name: "global-touch" }),
              scope: "global",
            },
          )
          .pipe(Effect.flip);
        assert.strictEqual(globalRefused.code, "refused");

        // A later turn in the same thread reverts to normal scope rules.
        activeRunId = null;
        const laterTurn = yield* memory.agentSave(
          agent({ threadId: launchedThreadId, turnKey: `${launchedThreadId}:later-run` }),
          { ...note({ name: "global-touch" }), scope: "global" },
        );
        assert.strictEqual(laterTurn.scope, GLOBAL_SCOPE);

        // Scheduled consolidation branch also enforces per-scope concurrency while active.
        const taskId = ScheduledTaskId.make("task-tidy-1");
        const scheduledRunId = RunId.make("sched-run-1");
        let runNowCalls = 0;
        const scheduled = Layer.mock(ScheduledTaskService)({
          upsert: () => Effect.succeed({ task: { id: taskId } } as never),
          list: () =>
            Effect.succeed({
              tasks: [{ id: taskId, enabled: true, projectId }],
            } as never),
          runNow: () =>
            Effect.sync(() => {
              runNowCalls += 1;
              activeRunId = scheduledRunId;
              return { task: { id: taskId }, threadId: ThreadId.make("sched-thread-1") } as never;
            }),
          checkMemoryConsolidationDuplicates: () => Effect.succeed([]),
        });
        const schedLayers = Layer.mergeAll(tidyLayers, scheduled);
        yield* memory
          .setConsolidation({ projectId, enabled: true })
          .pipe(Effect.provide(schedLayers));
        const schedResult = yield* memory.tidy({ projectId }).pipe(Effect.provide(schedLayers));
        assert.deepStrictEqual(schedResult, {
          scope: repo,
          threadId: ThreadId.make("sched-thread-1"),
        });
        assert.strictEqual(runNowCalls, 1);
        const schedConflict = yield* memory
          .tidy({ projectId })
          .pipe(Effect.provide(schedLayers), Effect.flip);
        assert.strictEqual(schedConflict.code, "conflict");
        assert.strictEqual(runNowCalls, 1);

        // Bulk restore precondition (`onlyIfDeleted`) refuses to overwrite a live note.
        const removed = yield* memory.remove({ scope: repo, name: "prefer-bunx" });
        assert.isDefined(removed.revisionId);
        yield* memory.restore({
          scope: repo,
          name: "prefer-bunx",
          revisionId: removed.revisionId,
          onlyIfDeleted: true,
        });
        const liveConflict = yield* memory
          .restore({
            scope: repo,
            name: "prefer-bunx",
            revisionId: removed.revisionId,
            onlyIfDeleted: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(liveConflict.code, "conflict");
      }),
    ),
  );

  it.effect(
    "reports foundInOtherScope when explicit scope misses and does not silently fall back on project scope without a project",
    () =>
      withMemory(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          yield* memory.agentSave(agent(), { ...note({ name: "global-only" }), scope: "global" });
          yield* memory.agentSave(agent(), note({ name: "project-only" }));

          const explicitProjectMiss = yield* memory.agentRead(agent(), {
            names: ["global-only"],
            scope: "project",
          });
          assert.deepStrictEqual(explicitProjectMiss.notes, []);
          assert.deepStrictEqual(explicitProjectMiss.missing, ["global-only"]);
          assert.deepStrictEqual(explicitProjectMiss.foundInOtherScope, [
            { name: "global-only", scope: GLOBAL_SCOPE },
          ]);

          const explicitGlobalMiss = yield* memory.agentRead(agent(), {
            names: ["project-only"],
            scope: "global",
          });
          assert.deepStrictEqual(explicitGlobalMiss.notes, []);
          assert.deepStrictEqual(explicitGlobalMiss.missing, ["project-only"]);
          assert.deepStrictEqual(explicitGlobalMiss.foundInOtherScope, [
            { name: "project-only", scope: repo },
          ]);

          // Explicit scope: "project" in a thread without a project must not silently return global.
          const noProject = yield* memory.agentRead(agent({ projectId: undefined }), {
            names: ["global-only"],
            scope: "project",
          });
          assert.deepStrictEqual(noProject.notes, []);
          assert.deepStrictEqual(noProject.missing, ["global-only"]);
          assert.deepStrictEqual(noProject.foundInOtherScope, [
            { name: "global-only", scope: GLOBAL_SCOPE },
          ]);
        }),
      ),
  );

  it.effect(
    "keeps unlinked and fail-closed unbound projects local even when config.roots remembers a repo scope (B1)",
    () =>
      withMemory((fixture) =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;

          // First bind the project so config.roots remembers `github.com/acme/app`.
          fixture.scope = repo;
          fixture.reason = "bound";
          const boundSave = yield* memory.agentSave(agent(), note({ name: "bound-note" }));
          assert.strictEqual(boundSave.scope, repo);
          const recordedRoot = (yield* store.config).roots?.["local:/work/app"];
          assert.deepStrictEqual(recordedRoot, {
            key: "github.com/acme/app",
            label: "acme/app",
            reason: "bound",
          });

          // Unlink: must stay local and must not rekey into `repo`, despite `config.roots`.
          fixture.scope = localRepo;
          fixture.reason = "unlinked";
          const unlinkedSave = yield* memory.agentSave(agent(), note({ name: "unlinked-note" }));
          assert.strictEqual(unlinkedSave.scope, localRepo);
          const listedAfterUnlink = yield* memory.list;
          assert.deepStrictEqual(
            listedAfterUnlink.scopes
              .find((entry) => entry.scope === localRepo)
              ?.notes.map((entry) => entry.name),
            ["unlinked-note"],
          );
          assert.deepStrictEqual(
            listedAfterUnlink.scopes
              .find((entry) => entry.scope === repo)
              ?.notes.map((entry) => entry.name),
            ["bound-note"],
          );

          // Fail-closed unbound in a Sync Profile: must also stay local despite `config.roots`.
          fixture.scope = localRepo;
          fixture.reason = "unbound";
          const unboundSave = yield* memory.agentSave(agent(), note({ name: "unbound-note" }));
          assert.strictEqual(unboundSave.scope, localRepo);

          // Unresolved lookup (e.g. unmounted volume or transient git failure): falls back to remembered repo.
          fixture.scope = localRepo;
          fixture.reason = "unresolved";
          const unresolvedSave = yield* memory.agentSave(agent(), note({ name: "recovered-note" }));
          assert.strictEqual(unresolvedSave.scope, repo);
        }),
      ),
  );

  it.effect(
    "computes tidySuggestion eligibility, cooldown, dismissal, acceptance, and remote-owner suppression",
    () => {
      const metrics = recordingSink();
      return withMemory(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
          const settings = Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              defaultModelSelection: model,
            }),
          });
          const launcher = Layer.mock(ThreadLaunchService)({
            launch: (input) =>
              Effect.succeed({
                threadId: input.threadId ?? ThreadId.make("tidy-thread-1"),
                projection: { runs: [{ id: RunId.make("tidy-run-1") }] },
              } as never),
          });
          const projections = Layer.mock(ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed({ activeRunId: null } as never),
          });
          const tidyLayers = Layer.mergeAll(settings, launcher, projections);

          // Below threshold (< 25 notes and <= 16 facts): no nudge.
          for (let i = 0; i < 5; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${i}`,
              title: `Fact ${i}`,
              description: `Repo fact number ${i}`,
              body: `Body ${i}`,
            });
          }
          const smallList = yield* memory.list;
          assert.isUndefined(
            smallList.scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );

          // 18 facts (< 25 notes) compacts the turn index (top 16 full + 2 in name-only tail),
          // triggering tidySuggestion with indexOmitted still 0.
          for (let i = 5; i < 18; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `fact-${i}`,
              title: `Fact ${i}`,
              description: `Repo fact number ${i}`,
              body: `Body ${i}`,
            });
          }
          const compactedScope = (yield* memory.list).scopes.find((entry) => entry.scope === repo);
          assert.strictEqual(compactedScope?.indexOmitted, 0);
          assert.deepStrictEqual(compactedScope?.tidySuggestion, {
            reason: "index_compacted",
            noteCount: 18,
          });
          // Repeated list polls in the same window do not double-count `shown`.
          yield* memory.list;
          assert.deepStrictEqual(metrics.tidySuggestions, [{ action: "shown", value: "1" }]);

          // A remote peer owning consolidation suppresses the nudge.
          const remoteOwnedTasks = Layer.mock(ScheduledTaskService)({
            list: () => Effect.succeed({ tasks: [] } as never),
            checkMemoryConsolidationDuplicates: (repoKey) =>
              Effect.succeed([
                {
                  ownerMemberId: "member-remote",
                  ownerLabel: "Mac Studio",
                  taskId: ScheduledTaskId.make("remote-task"),
                  title: "Consolidate memory",
                  repoScopeKey: repoKey,
                  warning: `Memory consolidation for ${repoKey} is already enabled on Mac Studio.`,
                },
              ]),
          });
          const remoteSuppressed = yield* memory.list.pipe(Effect.provide(remoteOwnedTasks));
          assert.isUndefined(
            remoteSuppressed.scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );

          // Dismiss persists dismissedAt in config.json and hides the nudge for 7 days.
          const dismissed = yield* memory.tidy({ projectId, dismiss: true });
          assert.deepStrictEqual(dismissed, { scope: repo, threadId: null });
          assert.isDefined((yield* store.config).tidy?.["github.com/acme/app"]?.dismissedAt);
          assert.isUndefined(
            (yield* memory.list).scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );

          yield* TestClock.adjust("6 days");
          assert.isUndefined(
            (yield* memory.list).scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );

          yield* TestClock.adjust("1 day");
          const afterCooldown = (yield* memory.list).scopes.find((entry) => entry.scope === repo);
          assert.deepStrictEqual(afterCooldown?.tidySuggestion, {
            reason: "index_compacted",
            noteCount: 18,
          });

          // Accepting via tidy records lastRunAt and emits `accepted`.
          yield* memory.tidy({ projectId }).pipe(Effect.provide(tidyLayers));
          assert.isDefined((yield* store.config).tidy?.["github.com/acme/app"]?.lastRunAt);

          // Even 8 days later, unchanged notes do not re-trigger the nudge.
          yield* TestClock.adjust("8 days");
          assert.isUndefined(
            (yield* memory.list).scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
          );

          // Changing a note after the 7-day cooldown re-enables the nudge.
          yield* TestClock.adjust("1 second");
          yield* memory.write({
            scope: repo,
            type: "project",
            name: "fact-18",
            title: "Fact 18",
            description: "Fresh fact after cooldown",
            body: "Updated.",
          });
          assert.deepStrictEqual(
            (yield* memory.list).scopes.find((entry) => entry.scope === repo)?.tidySuggestion,
            { reason: "index_compacted", noteCount: 19 },
          );
          assert.deepStrictEqual(
            metrics.tidySuggestions.map((entry) => entry.action),
            ["shown", "dismissed", "shown", "accepted", "shown"],
          );
        }),
      ).pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.sink));
    },
  );

  it.effect(
    "gates nightly automatic tidying below threshold and checks remote duplicate consolidation owners",
    () =>
      withMemory(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const store = yield* MemoryStore;
          const fs = yield* FileSystem.FileSystem;
          const model = { instanceId: ProviderInstanceId.make("claude"), model: "haiku" };
          const upserts: Array<ScheduledTaskUpsertInput> = [];
          const duplicateChecks: Array<string> = [];
          const taskId = ScheduledTaskId.make("task-nightly-1");

          const tasks = Layer.mock(ScheduledTaskService)({
            upsert: (input) =>
              Effect.sync(() => {
                upserts.push(input);
                return { task: { id: input.id ?? taskId } } as never;
              }),
            delete: () => Effect.succeed({} as never),
            list: () =>
              Effect.succeed({ tasks: [{ id: taskId, enabled: true, projectId }] } as never),
            checkMemoryConsolidationDuplicates: (repoKey) =>
              Effect.sync(() => {
                duplicateChecks.push(repoKey);
                return [
                  {
                    ownerMemberId: "member-studio",
                    ownerLabel: "Mac Studio",
                    taskId: ScheduledTaskId.make("remote-tidy"),
                    title: "Consolidate memory",
                    repoScopeKey: repoKey,
                    warning: `Memory consolidation for ${repoKey} is already enabled on Mac Studio ("Consolidate memory").`,
                  },
                ];
              }),
          });
          const settings = Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              defaultModelSelection: model,
            }),
          });
          const layers = Layer.merge(tasks, settings);

          // Below threshold (3 preference notes): nightly gate file stays absent so 04:00 run skips.
          for (let i = 0; i < 3; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "feedback",
              name: `pref-${i}`,
              title: `Pref ${i}`,
              description: `Rule ${i}`,
              body: `Body ${i}`,
            });
          }

          const enabled = yield* memory
            .setConsolidation({ projectId, enabled: true })
            .pipe(Effect.provide(layers));
          assert.deepStrictEqual(duplicateChecks, ["github.com/acme/app"]);
          assert.strictEqual(enabled.duplicateWarnings?.length, 1);
          assert.include(enabled.duplicateWarnings?.[0]?.warning ?? "", "Mac Studio");
          assert.isString(upserts[0]?.gateScript);
          const gateFile = store.consolidationGateFile(repo);
          assert.isFalse(yield* fs.exists(gateFile));

          // Crossing 25 notes creates the gate marker file so the nightly run executes.
          for (let i = 3; i < 25; i += 1) {
            yield* memory.write({
              scope: repo,
              type: "feedback",
              name: `pref-${i}`,
              title: `Pref ${i}`,
              description: `Rule ${i}`,
              body: `Body ${i}`,
            });
          }
          assert.isTrue(yield* fs.exists(gateFile));

          // A consolidation write records lastRunAt and clears the gate until notes change again.
          yield* TestClock.adjust("1 second");
          yield* memory.agentUpdate(agent({ scheduledTaskId: taskId, turnKey: "nightly:run-1" }), {
            name: "pref-0",
            body: "Consolidated.",
          });
          assert.isFalse(yield* fs.exists(gateFile));

          // A later user/agent edit re-opens the gate.
          yield* TestClock.adjust("1 second");
          yield* memory.write({
            scope: repo,
            type: "feedback",
            name: "pref-25",
            title: "Pref 25",
            description: "New rule",
            body: "Body 25",
          });
          assert.isTrue(yield* fs.exists(gateFile));

          // Disabling automatic tidying cleans up the gate marker.
          yield* memory
            .setConsolidation({ projectId, enabled: false })
            .pipe(Effect.provide(layers));
          assert.isFalse(yield* fs.exists(gateFile));

          // Pure threshold & suggestion helpers agree on boundary conditions.
          assert.isFalse(
            shouldRunNightlyConsolidation({
              noteCount: 24,
              indexCompacted: false,
              latestNoteAt: "2026-12-10T00:00:00.000Z",
              lastConsolidationAt: undefined,
            }),
          );
          assert.deepStrictEqual(
            evaluateTidySuggestion({
              noteCount: 25,
              indexCompacted: false,
              latestNoteAt: "2026-12-10T00:00:00.000Z",
              lastConsolidationAt: undefined,
              dismissedAt: undefined,
              nowMs: Date.UTC(2026, 11, 10),
              hasOwner: false,
              hasActiveProject: true,
            }),
            { reason: "note_count", noteCount: 25 },
          );
        }),
      ),
  );

  it.effect(
    "tracks agentRead usage in a day-bucketed local sidecar without busting same-day prompt cache",
    () =>
      withMemory(() =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          for (let i = 0; i < 18; i += 1) {
            yield* TestClock.adjust("1 minute");
            yield* memory.write({
              scope: repo,
              type: "project",
              name: `repo-fact-${String(i).padStart(2, "0")}`,
              title: `Repo fact ${i}`,
              description: `Description for fact ${i}`,
              body: `Body ${i}`,
            });
          }

          // Before reading, oldest fact (repo-fact-00) sits in the compact name-only tail.
          const beforeRead = yield* memory.indexFor(projectId);
          assert.notInclude(beforeRead, "(repo-fact-00.md)");
          assert.include(beforeRead, "repo-fact-00");

          // Reading repo-fact-00 today records today's bucket but must NOT reorder today's index.
          yield* memory.agentRead(agent(), { names: ["repo-fact-00"] });
          yield* memory.agentRead(agent(), { names: ["repo-fact-00"] });
          const sameDay = yield* memory.indexFor(projectId);
          assert.strictEqual(sameDay, beforeRead);

          // On the next UTC day, prior-day reads promote repo-fact-00 into the full fact lines.
          yield* TestClock.adjust("1 day");
          const nextDay = yield* memory.indexFor(projectId);
          assert.include(nextDay, "(repo-fact-00.md)");
        }),
      ),
  );
});
