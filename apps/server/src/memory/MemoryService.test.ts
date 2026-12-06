import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ExecId,
  type MemoryError,
  MemoryScopeId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type MemoryNoteType,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";
import { InstructionsWriter, type InstructionsScope } from "./InstructionsWriter.ts";
import { MemoryProjects } from "./MemoryProjects.ts";
import {
  type MemoryAgent,
  MemoryService,
  memoryWriteRefusal,
  make as makeMemoryService,
  scoreNote,
  screenNoteText,
  WRITES_PER_TURN,
} from "./MemoryService.ts";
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
  readonly promoted: Array<{ readonly scope: InstructionsScope; readonly text: string }>;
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
  options: { readonly enabled?: boolean; readonly promote?: boolean } = {},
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
      promoted: [],
    };
    const store = yield* makeStore(path.join(root, "memory"));
    const projects = MemoryProjects.of({
      scopeOf: (id) =>
        Effect.succeed(
          id === projectId
            ? {
                projectId,
                scope: fixture.scope,
                label: "acme/app",
                workspaceRoot: "/work/app",
                localScope: localRepo,
              }
            : undefined,
        ),
      all: Effect.sync(() => [
        {
          projectId,
          scope: fixture.scope,
          label: "acme/app",
          workspaceRoot: "/work/app",
          localScope: localRepo,
        },
      ]),
      claudeMemoryDirectory: () => Effect.succeed(fixture.claudeDir),
      codexMemoryDirectory: Effect.succeed(fixture.codexDir),
    });
    const instructions = InstructionsWriter.of({
      append: (scope, text) => Effect.sync(() => void fixture.promoted.push({ scope, text })),
    });
    const services = Layer.mergeAll(
      Layer.succeed(MemoryStore, store),
      Layer.succeed(MemoryProjects, projects),
      ServerSettings.layerTest({ memoryEnabled: options.enabled ?? true }),
    );
    const service = yield* makeMemoryService.pipe(Effect.provide(services));
    const run = body(fixture).pipe(
      Effect.provideService(MemoryService, service),
      Effect.provideService(MemoryStore, store),
    );
    return yield* options.promote === true
      ? run.pipe(Effect.provideService(InstructionsWriter, instructions))
      : run;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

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
  it("ranks title over body and needs half the words", () => {
    const base = { name: "n", title: "Release cadence", description: "", body: "" };
    assert.isAbove(
      scoreNote(base, ["release"]),
      scoreNote({ ...base, title: "x", body: "release" }, ["release"]),
    );
    assert.strictEqual(scoreNote(base, ["deploy", "canary", "release"]), 0);
  });
});

describe("MemoryService", () => {
  it.effect("saves in Claude's format, indexes it, and undoes the save", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* memory.agentSave(agent({ execId: ExecId.make("exec-1") }), note());
        assert.deepStrictEqual(saved, { scope: repo, name: "run-focused-checks", created: true });
        const files = yield* fs.readDirectory(`${fixture.root}/memory/repos`);
        const file = yield* fs.readFileString(
          `${fixture.root}/memory/repos/${files[0]}/run-focused-checks.md`,
        );
        assert.match(file, /^---\nname: run-focused-checks\ndescription: Run vp run/);
        assert.match(
          file,
          /metadata:\n {2}type: feedback\n {2}title: Run focused checks\n {2}writer: agent/,
        );
        assert.match(file, /origin_thread: thread-1/);
        assert.deepStrictEqual(yield* memory.takeExecWrites(ExecId.make("exec-1")), [saved]);
        assert.deepStrictEqual(yield* memory.takeExecWrites(ExecId.make("exec-1")), []);

        const index = yield* memory.indexFor({ projectId, omitClaudeNative: true });
        assert.include(index, "[Run focused checks](run-focused-checks.md) (feedback)");
        assert.match(index ?? "", /<onicode_memory_[0-9a-f]{12}>/);
        assert.include(index, "`user` and `feedback` notes record the user's preferences");

        yield* memory.undo({ scope: repo, name: "run-focused-checks" });
        const list = yield* memory.list;
        const scope = list.scopes.find((entry) => entry.scope === repo);
        assert.deepStrictEqual(scope?.notes, []);
        assert.deepStrictEqual(
          scope?.deleted.map((entry) => entry.name),
          ["run-focused-checks"],
        );
      }),
    ),
  );

  it.effect("keeps revisions, restores one, and purges every trace", () =>
    withMemory(() =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* memory.agentSave(agent(), note({ name: "checks" }));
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

  it.effect("refuses gated writers, secrets, duplicates and the per-turn excess", () =>
    withMemory(() =>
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
        // The next turn starts with a fresh count.
        yield* memory.agentSave(agent({ turnKey: "thread-1:run-2" }), note({ name: "one-more" }));
      }),
    ),
  );

  it.effect("refuses everything while memory is off and delivers no index", () =>
    withMemory(
      () =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          const error = yield* Effect.flip(memory.agentSave(agent(), note()));
          assert.strictEqual(error.code, "disabled");
          assert.isUndefined(yield* memory.indexFor({ projectId, omitClaudeNative: false }));
        }),
      { enabled: false },
    ),
  );

  it.effect(
    "offers Claude's native index to other providers, never to Claude, and imports it",
    () =>
      withMemory((fixture) =>
        Effect.gen(function* () {
          const memory = yield* MemoryService;
          yield* writeFile(
            `${fixture.claudeDir}/MEMORY.md`,
            "# Memory\n- [Review model](review-model.md) — one Opus reviewer\n",
          );
          yield* writeFile(
            `${fixture.claudeDir}/review-model.md`,
            "---\nname: review-model\ndescription: One Opus reviewer\nmetadata:\n  type: feedback\n---\n\nUse one Opus reviewer.\n",
          );
          const codex = yield* memory.indexFor({ projectId, omitClaudeNative: false });
          assert.include(codex, "Claude Code's own memory for this repository (read-only)");
          assert.include(codex, "[Review model](review-model.md) — one Opus reviewer");
          const claude = yield* memory.indexFor({ projectId, omitClaudeNative: true });
          assert.notInclude(claude, "Review model");

          const read = yield* memory.agentRead(agent(), {
            names: ["review-model"],
            source: "claude",
          });
          assert.strictEqual(read.notes[0]?.body, "Use one Opus reviewer.");
          const found = yield* memory.agentSearch(agent(), { query: "opus reviewer" });
          assert.deepStrictEqual(
            found.notes.map((hit) => [hit.source, hit.name]),
            [["claude", "review-model"]],
          );

          const imported = yield* memory.importNotes({ source: "claude", projectId });
          assert.deepStrictEqual(imported, {
            scope: repo,
            imported: ["review-model"],
            skipped: [],
          });
          const again = yield* memory.importNotes({ source: "claude", projectId });
          assert.deepStrictEqual(again.skipped, ["review-model"]);
          const copy = yield* memory.read({ scope: repo, name: "review-model" });
          assert.strictEqual(copy.note.writer, "import:claude");
          // The source stays as it was.
          const fs = yield* FileSystem.FileSystem;
          assert.include(
            yield* fs.readFileString(`${fixture.claudeDir}/review-model.md`),
            "Use one Opus reviewer.",
          );
        }),
      ),
  );

  it.effect("imports Codex memories into the global scope", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* writeFile(
          `${fixture.codexDir}/memory_summary.md`,
          "# Summary\nPrefers small diffs.\n",
        );
        yield* writeFile(`${fixture.codexDir}/raw_memories.md`, "raw\n");
        const imported = yield* memory.importNotes({ source: "codex" });
        assert.deepStrictEqual(imported, {
          scope: GLOBAL_SCOPE,
          imported: ["codex-memory-summary"],
          skipped: [],
        });
        const read = yield* memory.read({ scope: GLOBAL_SCOPE, name: "codex-memory-summary" });
        assert.strictEqual(read.note.description, "Prefers small diffs.");
      }),
    ),
  );

  it.effect("moves a repository's notes when it gains a remote", () =>
    withMemory((fixture) =>
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        fixture.scope = localRepo;
        yield* memory.agentSave(agent(), note({ name: "local-note" }));
        fixture.scope = repo;
        const read = yield* memory.agentRead(agent(), { names: ["local-note"] });
        assert.deepStrictEqual(
          read.notes.map((entry) => [entry.scope, entry.name]),
          [[repo, "local-note"]],
        );
      }),
    ),
  );

  it.effect("promotes a confirmed note into instructions and removes the note", () =>
    withMemory(
      (fixture) =>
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
              scope: "env",
              text: "- Run vp run check:changed, never repo-wide checks\n\nThe maintainers asked for focused checks only.",
            },
          ]);
          const after = yield* memory.read({ scope: GLOBAL_SCOPE, name: "terse-replies" });
          assert.isFalse(after.live);
        }),
      { promote: true },
    ),
  );
});
