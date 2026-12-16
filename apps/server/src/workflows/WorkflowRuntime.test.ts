import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import WorkflowsMigration from "../persistence/Migrations/114_Workflows.ts";
import { workflowHooks as WorkflowHooksMigration } from "../persistence/Migrations/119_RestoreWebhooks.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/122_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/124_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/126_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/127_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/128_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/134_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/135_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/149_WorkflowRunResultPreviews.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import { makeFileWorkflowTriggerControl } from "./workflowTriggerControl.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

/** Waits to be let go. */
const hold = `Onicode.workflow("hold", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(Onicode.wait("go", { returns: Schema.String }), (said) => Option.getOrElse(said, () => "nobody")),
);
`;
const greet = (says: string) => `const { workflow } = Onicode;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(${JSON.stringify(says)}),
);
`;

const makeInMemoryAgents = () => {
  const turns = new Map<string, Deferred.Deferred<AgentResult>>();
  const turn = (key: string) => {
    const existing = turns.get(key);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<AgentResult>();
    turns.set(key, created);
    return created;
  };
  return WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turn(input.key);
        return {
          threadId: input.thread ?? `thread-${input.key}`,
          turnId: input.key,
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        };
      }),
    result: (started) => Deferred.await(turn(started.turnId)),
    interrupt: (thread) =>
      Effect.suspend(() => {
        const key = thread.turnId;
        const pending = key === undefined ? undefined : turns.get(key);
        if (pending === undefined) return Effect.succeed("ended" as const);
        return Deferred.succeed(pending, {
          ending: "stopped",
          detail: "interrupted",
          reply: "",
        }).pipe(Effect.map((stopped) => (stopped ? ("stopped" as const) : ("ended" as const))));
      }),
    model: () => Effect.undefined,
  });
};

const waitForProblem = (
  workflows: Workflows.Workflows["Service"],
  matches: boolean | ((problem: string | null | undefined) => boolean),
) =>
  Workflows.wholeLists(workflows.watch).pipe(
    Stream.filter((snapshot) =>
      typeof matches === "boolean"
        ? (snapshot.definition?.problem != null) === matches
        : matches(snapshot.definition?.problem),
    ),
    Stream.runHead,
  );

const makeFolder = Effect.fn("makeFolder")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-workflow-defs-" });
  const directory = path.join(home, "workflows");
  const at = (name: string) => path.join(directory, name);
  yield* fileSystem.makeDirectory(directory);
  return { fileSystem, path, home, directory, at };
});

/** A folder holding `hold.ts`, and the workflow runtime over it on a fresh database. */
const setup = Effect.fn("setup")(function* (
  options: {
    readonly wrap?: (fileSystem: FileSystem.FileSystem) => FileSystem.FileSystem;
    readonly agents?: WorkflowAgents["Service"];
    readonly store?: typeof WorkflowStore.layer;
  } = {},
) {
  const { fileSystem, path, home, directory, at } = yield* makeFolder();
  yield* fileSystem.writeFileString(at("hold.ts"), hold);
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowHooksMigration).pipe(
      Effect.andThen(WorkflowSkippedRunsMigration),
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );
  // Tests drive folder reloads explicitly; real recursive watchers block shutdown on macOS/CI load.
  const quietFileSystem: FileSystem.FileSystem = {
    ...fileSystem,
    watch: () => Stream.never,
  };
  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions, options.store).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, options.agents ?? makeInMemoryAgents())),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    directory,
    Effect.succeed(true),
  ).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      options.wrap ? options.wrap(quietFileSystem) : quietFileSystem,
    ),
  );
  return { fileSystem, at, directory, made, runtime: Layer.effectContext(made) };
});

it.effect(
  "every file in the folder defines workflows, and a saved file is verified before it runs",
  () =>
    Effect.gen(function* () {
      const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const { fileSystem, at, runtime } = yield* setup({
        wrap: (fileSystem) => ({
          ...fileSystem,
          watch: () => Stream.fromQueue(changed),
        }),
      });
      let writeCount = 0;
      const writeOutside = (name: string, contents: string) =>
        Effect.gen(function* () {
          // Rename from a dotfile so pollUnreportedChanges never observes a 0-byte O_TRUNC window.
          const tmp = at(`.${name}.tmp-${++writeCount}`);
          yield* fileSystem.writeFileString(tmp, contents);
          yield* fileSystem.rename(tmp, at(name));
          yield* Queue.offer(changed, { _tag: "Update", path: at(name) });
        });

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        // A file that does not parse is not written, and says where it breaks.
        const broken = yield* definitions.save("greet.ts", "Onicode.workflow(\n  'x',\n];\n");
        assert.isFalse(broken.changed);
        assert.deepStrictEqual(
          broken.problems.map((problem) => [problem.file, problem.line]),
          [["greet.ts", 3]],
        );
        // Nor is one that defines what another file already does, or drops what a run needs.
        const twice = yield* definitions.save("again.ts", hold);
        assert.include(
          twice.problems[0]?.message ?? "",
          "hold@1 is defined twice, in again.ts and hold.ts",
        );
        const dropped = yield* definitions.save("hold.ts", greet("hello"));
        assert.include(
          dropped.problems[0]?.message ?? "",
          "hold@1 is no longer defined, and 1 of its runs",
        );
        // Nor one that exports something shaped like a workflow without what the engine walks.
        const shaped = yield* definitions.save(
          "shaped.ts",
          'export default [{ name: "shaped", version: 1, body: () => Effect.void }];\n',
        );
        assert.include(shaped.problems[0]?.message ?? "", "is not a workflow");
        // Nor one with an option nothing reads, or a time a schedule cannot fire at.
        const misspelt = yield* definitions.save(
          "misspelt.ts",
          'Onicode.workflow("misspelt", { version: 1, payload: Schema.Struct({}), retries: 2 }, () => Effect.void);\n',
        );
        assert.include(misspelt.problems[0]?.message ?? "", "does not take `retries`");
        const late = yield* definitions.save(
          "late.ts",
          'Onicode.workflow("late", { version: 1, payload: Onicode.Tick, triggers: [Onicode.daily("9am")] }, () => Effect.void);\n',
        );
        assert.include(late.problems[0]?.message ?? "", "24-hour time");
        const banana = yield* definitions.save(
          "banana.ts",
          'Onicode.workflow("banana", { version: 1, payload: Onicode.Tick, triggers: [Onicode.every("banana")] }, () => Effect.void);\n',
        );
        assert.include(banana.problems[0]?.message ?? "", 'Write one such as "5 minutes"');
        const doubled = yield* definitions.save(
          "twice.ts",
          'Onicode.workflow("twice", { version: 1, payload: Onicode.Tick, triggers: [Onicode.every("5 minutes"), Onicode.every("5 minutes")] }, () => Effect.void);\n',
        );
        assert.include(doubled.problems[0]?.message ?? "", "lists the same schedule twice");
        const twoHooks = yield* definitions.save(
          "hooks.ts",
          'Onicode.workflow("hooks", { version: 1, payload: Onicode.WebhookRequest, triggers: [Onicode.webhook("in"), Onicode.webhook("in")] }, () => Effect.void);\n',
        );
        assert.include(twoHooks.problems[0]?.message ?? "", 'two hooks named "in"');
        assert.include((yield* definitions.remove("hold.ts")).problems[0]?.message ?? "", "hold@1");
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.name),
          ["hold.ts"],
        );
        // The same change made outside the app is refused as a whole: the file still reads as the
        // version that runs, until it is put back.
        yield* writeOutside("hold.ts", greet("hello"));
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        // Only that file is held back: another file's change still runs, and the held one says why.
        const other =
          'Onicode.workflow("other", { version: 1, payload: Schema.Struct({}) }, () => Effect.void);\n';
        // A file the folder's naming leaves out says so, instead of never running without a word.
        yield* fileSystem.writeFileString(at("my flow.ts"), other);
        assert.deepStrictEqual(yield* definitions.save("other.ts", other), {
          changed: true,
          problems: [],
        });
        yield* workflows.start("other", {}, { idempotencyKey: "o" });
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => [file.name, file.problems.length]),
          [
            ["hold.ts", 1],
            ["other.ts", 0],
          ],
        );
        assert.deepStrictEqual(
          (yield* definitions.read).problems.map((problem) => problem.file),
          ["my flow.ts"],
        );
        yield* fileSystem.remove(at("my flow.ts"));
        assert.deepStrictEqual(yield* definitions.remove("other.ts"), {
          changed: true,
          problems: [],
        });
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);
        // A change outside the app that defines a version twice in one file is held back too.
        yield* writeOutside("hold.ts", hold + hold);
        yield* waitForProblem(workflows, true);
        assert.deepStrictEqual(
          (yield* definitions.read).files.map((file) => file.workflows),
          [["hold@1"]],
        );
        yield* writeOutside("hold.ts", hold);
        yield* waitForProblem(workflows, false);

        // A new file that passes is there from now on, and what it defines can be started.
        const saved = { changed: true, problems: [] };
        assert.deepStrictEqual(yield* definitions.save("greet.ts", greet("hello")), saved);
        assert.equal(yield* fileSystem.readFileString(at("greet.ts")), greet("hello"));
        const greeted = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
        const done = yield* workflows.waitFor(greeted.runId, (run) => run.status === "completed");
        assert.equal(done.result, "hello");
        // The run that was waiting came through the reload and can still be let go.
        yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");

        // Someone breaks a file outside the app: its last good version keeps running, and the
        // other files go on changing.
        yield* writeOutside("greet.ts", "Onicode.workflow(");
        yield* waitForProblem(workflows, true);
        const read = yield* definitions.read;
        assert.deepStrictEqual(
          read.files.map((file) => [file.name, file.problems.length]),
          [
            ["greet.ts", 1],
            ["hold.ts", 0],
          ],
        );
        const still = yield* workflows.start("greet", {}, { idempotencyKey: "g2" });
        assert.equal(
          (yield* workflows.waitFor(still.runId, (run) => run.status === "completed")).result,
          "hello",
        );
        // And fixes it, saying something else, this time as the file's one default export.
        yield* writeOutside(
          "greet.ts",
          greet("hi").replace("\nworkflow(", "\nexport default workflow("),
        );
        yield* waitForProblem(workflows, false);
        const fixed = yield* workflows.start("greet", {}, { idempotencyKey: "g3" });
        assert.equal(
          (yield* workflows.waitFor(fixed.runId, (run) => run.status === "completed")).result,
          "hi",
        );
        // A file taken away takes its workflows with it.
        assert.deepStrictEqual(yield* definitions.remove("greet.ts"), saved);
        const gone = yield* workflows
          .start("greet", {}, { idempotencyKey: "g4" })
          .pipe(Effect.flip);
        assert.equal(gone._tag, "WorkflowNotRegisteredError");
        // With no file left, nothing runs, and the runs that ended can still be read.
        assert.deepStrictEqual(yield* definitions.remove("hold.ts"), saved);
        assert.equal((yield* workflows.get(held.runId)).run.status, "completed");
        assert.includeMembers(
          (yield* workflows.list()).map((run) => run.runId),
          [held.runId, greeted.runId],
        );
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Vitest's module runner loads a file its own way; only Node keeps a CommonJS file by its path.
it.live("a file without imports or exports loads again after it changes", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("greet.ts"), greet("hi"));
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace('"hi"', '"hello"'));
        const second = yield* loadDefinitions(file, 2);
        return [first.length, second.length];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["--input-type=module", "--eval", twice, at("greet.ts")],
        { cwd: import.meta.dirname },
      ),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[1,1]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A helper whose name ends in the file's name is named first in the stack, but is not the file.
it.effect("a load error points at the file's line, not a helper whose name ends the same", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("_greet.ts"),
      'export const fail = () => {\n  throw new Error("no");\n};\n',
    );
    yield* fileSystem.writeFileString(
      at("greet.ts"),
      'import { fail } from "./_greet.ts";\n\nfail();\n',
    );
    const { files } = yield* Effect.flatMap(
      WorkflowRuntime.WorkflowDefinitions,
      (definitions) => definitions.read,
    ).pipe(Effect.provide(runtime), Effect.scoped);
    assert.deepStrictEqual(
      files
        .find((file) => file.name === "greet.ts")
        ?.problems.map((problem) => [problem.file, problem.line]),
      [["greet.ts", 3]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a definition without a payload is reported and keeps the other files' workflows", () =>
  Effect.gen(function* () {
    const { fileSystem, at, runtime } = yield* setup();
    yield* fileSystem.writeFileString(
      at("nopayload.ts"),
      'Onicode.workflow("nopayload", { version: 1 }, () => Effect.succeed("hi"));\n',
    );
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const started = yield* workflows
        .start("hold", {}, { idempotencyKey: "h" })
        .pipe(Effect.mapError(String), Effect.exit);
      assert.isTrue(Exit.isSuccess(started), String(started));
      const { files } = yield* Effect.flatMap(
        WorkflowRuntime.WorkflowDefinitions,
        (definitions) => definitions.read,
      );
      assert.include(
        files
          .find((file) => file.name === "nopayload.ts")
          ?.problems.map((problem) => problem.message)
          .join("\n") ?? "",
        "payload",
      );
    }).pipe(Effect.provide(runtime), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Node keeps an imported module by its address, so a helper the file imports must load again too.
it.live("a file loads again with the current version of the helpers it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(at("_helpers.ts"), 'export const x = "old";\n');
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { x } from "./_helpers.ts";\nOnicode.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(x));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helpers = NodePath.join(NodePath.dirname(file), "_helpers.ts");
      const program = Effect.gen(function* () {
        const first = yield* loadDefinitions(file, 1);
        NodeFS.writeFileSync(helpers, 'export const x = "new";\\nexport const y = "added";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("{ x }", "{ x, y }").replace("version: 1", "version: 2"));
        const second = yield* loadDefinitions(file, 2).pipe(
          Effect.map((loaded) => loaded.map((definition) => definition.version)),
          Effect.catchCause((cause) => Effect.succeed(String(cause))),
        );
        return [first.map((definition) => definition.version), second];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(stdout.trim(), "[[1],[2]]", stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a change held back by a run goes in once that run ends, with no further edit", () =>
  Effect.gen(function* () {
    // The folder's changes are told by hand, so the test does not hang on a watcher starting.
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({
        ...fileSystem,
        watch: () => Stream.fromQueue(changed),
      }),
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      yield* fileSystem.writeFileString(at("hold.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      yield* waitForProblem(workflows, true);
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
      // Nothing is told of the folder now: the held change goes in on its own.
      yield* waitForProblem(workflows, false);
      assert.deepStrictEqual(
        (yield* definitions.read).files.map((file) => file.workflows),
        [["greet@1"]],
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A rescan loads a file again only when it or a helper it imports changed, so a load that fails
// on a missing helper must count that helper as imported for its creation to be seen.
it.live("a load that cannot find a helper counts it among the files it imports", () =>
  Effect.gen(function* () {
    const { at, fileSystem } = yield* makeFolder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fileSystem.writeFileString(
      at("demo.ts"),
      'import { value } from "./helpers/value.ts";\nOnicode.workflow("demo", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(value));\n',
    );
    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { loadDefinitions } from ${JSON.stringify(new URL("./WorkflowRuntime.ts", import.meta.url).href)};
      const file = NodeFS.realpathSync(process.argv.at(-1));
      const helpers = NodePath.join(NodePath.dirname(file), "helpers");
      const program = Effect.gen(function* () {
        const missing = new Set();
        const failed = yield* loadDefinitions(file, 1, missing).pipe(Effect.flip);
        NodeFS.mkdirSync(helpers);
        NodeFS.writeFileSync(NodePath.join(helpers, "value.ts"), 'export const value = "ready";\\n');
        const found = new Set();
        const loaded = yield* loadDefinitions(file, 2, found);
        return [
          failed._tag,
          [...missing].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          [...found].map((path) => NodePath.relative(NodePath.dirname(file), path)),
          loaded.length,
        ];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, at("demo.ts")], {
        cwd: import.meta.dirname,
      }),
    );
    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(
      stdout.trim(),
      JSON.stringify([
        "WorkflowDefinitionsLoadError",
        ["helpers/value.ts"],
        ["helpers/value.ts"],
        1,
      ]),
      stderr,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("with no engine up, a change still keeps a version a waiting run needs", () =>
  Effect.gen(function* () {
    const changed = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let failing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.suspend(() =>
        failing ? Effect.die(new Error("database temporarily unavailable")) : WorkflowStore.make,
      ),
    );
    const { fileSystem, at, runtime } = yield* setup({
      wrap: (fileSystem) => ({ ...fileSystem, watch: () => Stream.fromQueue(changed) }),
      store,
    });
    yield* Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const held = yield* workflows.start("hold", {}, { idempotencyKey: "h" });
      yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");
      // The replacement and the restore both fail, so no engine is left to ask about runs.
      failing = true;
      yield* fileSystem.writeFileString(at("greet.ts"), greet("hello"));
      yield* Queue.offer(changed, { _tag: "Create", path: at("greet.ts") });
      yield* waitForProblem(workflows, (text) => text?.includes("engine did not start") === true);
      yield* fileSystem.writeFileString(at("hold.ts"), greet("bye").replace('"greet"', '"bye"'));
      yield* Queue.offer(changed, { _tag: "Update", path: at("hold.ts") });
      failing = false;
      yield* waitForProblem(
        workflows,
        (text) => text?.includes("hold@1 is no longer defined") === true,
      );
      yield* workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
      assert.equal(
        (yield* workflows.waitFor(held.runId, (run) => run.status === "completed")).result,
        "go on",
      );
    }).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a reload does not wait for an agent that is still at work, and its step ends with the turn",
  () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<AgentResult>();
      const started = yield* Deferred.make<void>();
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            Effect.as(Deferred.succeed(started, undefined), {
              threadId: "thread",
              turnId: input.key,
            }),
          result: () => Deferred.await(ended),
          interrupt: () => Effect.succeed("stopped" as const),
          model: () => Effect.undefined,
        },
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `Onicode.workflow("helper", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.map(Onicode.agent("work", { brief: "Do it.", project: "p" }), (done) => done.value),
);
`,
      );
      const ticking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const helped = yield* ticking(
          Effect.gen(function* () {
            const run = yield* workflows.start("helper", {}, { idempotencyKey: "a" });
            yield* Deferred.await(started);
            yield* workflows.waitFor(run.runId, (row) => row.status === "waiting");
            return run;
          }),
        );

        // The test clock stands still during the save, so an engine that waited for the agent's
        // step to finish would never stop: the step is not given up on, and the turn does not end.
        // The swap cannot be interrupted, so a stuck save is unblocked by ending the turn.
        const saving = yield* Effect.forkChild(definitions.save("greet.ts", greet("hello")));
        const saved = yield* Fiber.await(saving).pipe(
          Effect.timeoutOption("10 seconds"),
          TestClock.withLive,
        );
        if (Option.isNone(saved)) {
          yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "late" });
          yield* ticking(Fiber.await(saving));
          assert.fail("The reload waited for the agent's turn to end.");
        }
        assert.isTrue(Exit.isSuccess(saved.value) && saved.value.value.changed);
        assert.equal((yield* workflows.get(helped.runId)).run.status, "waiting");

        // The turn ends after the reload, and the new engine carries its result into the run.
        yield* Deferred.succeed(ended, { ending: "completed", detail: "", reply: "all done" });
        const done = yield* ticking(
          workflows.waitFor(helped.runId, (run) => run.status === "completed"),
        );
        assert.equal(done.result, "all done");
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancellation stops linked launches and corrections acknowledged late", () =>
  Effect.gen(function* () {
    for (const late of ["work/0", "work/0/correct/0"]) {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const stops: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepThread: (...args) =>
              real
                .stepThread(...args)
                .pipe(
                  Effect.tap(() =>
                    args[4].endsWith(`/${late}`)
                      ? Deferred.succeed(recorded, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
      const { fileSystem, at, runtime } = yield* setup({
        agents: {
          start: (input) =>
            (input.key.endsWith(`/${late}`)
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.void
            ).pipe(Effect.as({ threadId: "thread", environment: "env-b", turnId: input.key })),
          result: () => Effect.succeed({ ending: "completed", detail: "", reply: "" }),
          interrupt: (turn) =>
            Effect.sync(() => {
              if (!turn.turnId?.endsWith(`/${late}`)) return "ended" as const;
              stops.push(turn);
              return "stopped" as const;
            }),
          model: () => Effect.undefined,
        },
        store,
      });
      yield* fileSystem.writeFileString(
        at("helper.ts"),
        `Onicode.workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
  Effect.asVoid(Onicode.agent("work", { brief: "Do it.", project: "p", environment: "env-b", returns: Schema.Struct({ head: Schema.String }) })),
);
`,
      );
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("helper", {}, { idempotencyKey: late });
        yield* Deferred.await(started);
        yield* workflows.cancel(runId);
        yield* Deferred.succeed(reply, undefined);
        yield* Deferred.await(recorded);
        yield* workflows.sweep;
        assert.deepStrictEqual(stops, [
          { threadId: "thread", environment: "env-b", turnId: `${runId}/${late}` },
        ]);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "workflows are off until turned on, and a run left waiting when they are turned off goes on once they are on again",
  () =>
    Effect.gen(function* () {
      const { fileSystem, at, directory, made } = yield* setup();
      // Its top level counts the times it was loaded.
      yield* fileSystem.writeFileString(
        at("counted.ts"),
        "globalThis.oniGatedLoads = (globalThis.oniGatedLoads ?? 0) + 1;\nexport default [];\n",
      );
      const loads = () => (globalThis as { oniGatedLoads?: number }).oniGatedLoads ?? 0;
      yield* Effect.gen(function* () {
        const { turn, context } = yield* WorkflowRuntime.gate(made, directory);
        const workflows = Context.get(context, Workflows.Workflows);
        const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
        const start = workflows.start("hold", {}, { idempotencyKey: "h" });

        assert.equal((yield* Effect.flip(start)).message, Workflows.OFF);
        assert.equal((yield* Effect.flip(workflows.list())).message, Workflows.OFF);
        assert.deepStrictEqual((yield* definitions.read).files, []);
        assert.equal(loads(), 0);

        yield* turn(true);
        assert.equal(loads(), 1);
        const held = yield* start;
        yield* workflows.waitFor(held.runId, (run) => run.status === "waiting");

        yield* turn(false);
        const signal = workflows.signal({ runId: held.runId, wait: "go" }, "go on", { id: "s1" });
        assert.equal((yield* Effect.flip(signal)).message, Workflows.OFF);

        yield* turn(true);
        yield* signal;
        const freed = yield* workflows.waitFor(held.runId, (run) => run.status === "completed");
        assert.equal(freed.result, "go on");
      }).pipe(Effect.scoped, Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a start that failed is tried again only once workflows are turned off and on", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const broken: Effect.Effect<
      Context.Context<Workflows.Workflows | WorkflowRuntime.WorkflowDefinitions>,
      string
    > = Effect.suspend(() => {
      attempts += 1;
      return Effect.fail("broken");
    });
    const { turn } = yield* WorkflowRuntime.gate(broken, "workflows");

    yield* turn(true);
    // Each settings write turns it to the current value again.
    yield* turn(true);
    assert.equal(attempts, 1);

    yield* turn(false);
    yield* turn(true);
    assert.equal(attempts, 2);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "collects isolated import closures, rejects bare/escaping imports, stages outside workflows/, gates triggers, and drains on delete",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-workflow-sync-" });
      const srcDir = path.join(root, "src-workflows");
      const stagingRoot = path.join(root, "profile-staging", "workflows");
      yield* fs.makeDirectory(path.join(srcDir, "lib"), { recursive: true });
      yield* fs.writeFileString(
        path.join(srcDir, "lib", "helper.ts"),
        'export const tag = "v1";\n',
      );
      yield* fs.writeFileString(
        path.join(srcDir, "w1.ts"),
        [
          'import { tag } from "./lib/helper.ts";',
          'Onicode.workflow("w1", { version: 1, payload: Onicode.WebhookRequest, returns: Schema.String, triggers: [Onicode.webhook("in")] }, () =>',
          '  Effect.map(Onicode.wait("go", { returns: Schema.String }), (v) => `${tag}:${Option.getOrElse(v, () => "none")}`),',
          ");",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(srcDir, "bare.ts"),
        'import _ from "lodash";\nexport default [];\n',
      );
      yield* fs.writeFileString(
        path.join(srcDir, "escape.ts"),
        'import { x } from "../outside.ts";\nexport default [];\n',
      );

      // Bare npm specifier and escaping import are strictly rejected.
      const bareErr = yield* Effect.flip(
        WorkflowRuntime.collectWorkflowImportClosure(srcDir, "bare.ts"),
      );
      assert.strictEqual(bareErr.reason, "bare_specifier");
      const escErr = yield* Effect.flip(
        WorkflowRuntime.collectWorkflowImportClosure(srcDir, "escape.ts"),
      );
      assert.strictEqual(escErr.reason, "outside_root");

      // Valid closure bundles entry + helper.
      const closure = yield* WorkflowRuntime.collectWorkflowImportClosure(srcDir, "w1.ts");
      assert.deepStrictEqual(
        closure.files.map((f) => f.relativePath),
        ["lib/helper.ts", "w1.ts"],
      );

      const { fileSystem, at, directory, runtime } = yield* setup();
      // Refuses staging inside `<home>/workflows`.
      const badStage = yield* Effect.flip(
        WorkflowRuntime.stageSyncedWorkflowPackage({
          workflowsDir: directory,
          stagingRoot: path.join(directory, ".staging"),
          workflowKey: "w1",
          closure,
        }),
      );
      assert.strictEqual(badStage.reason, "unsafe_path");

      // Staging outside `<home>/workflows` never touches `<home>/workflows`.
      const staged = yield* WorkflowRuntime.stageSyncedWorkflowPackage({
        workflowsDir: directory,
        stagingRoot,
        workflowKey: "w1",
        closure,
      });
      assert.isTrue(yield* fileSystem.exists(path.join(staged.stagedDir, "w1.ts")));
      assert.isFalse(yield* fileSystem.exists(at("w1.ts")));

      yield* Effect.gen(function* () {
        const defs = yield* WorkflowRuntime.WorkflowDefinitions;
        const workflows = yield* Workflows.Workflows;

        // Applying approved synced workflow writes isolated helper under `_synced/<hash>/` and defaults triggersEnabled=false.
        const applied = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "w1",
          stagingRoot,
          closure,
        });
        assert.isTrue(applied.changed);
        assert.deepStrictEqual(applied.problems, []);
        const state = yield* defs.getWorkflowControlState("w1");
        assert.isFalse(state.triggersEnabled);
        assert.isFalse(state.draining);
        assert.isTrue(state.syncOwned);
        assert.isDefined(state.closureDir);
        assert.isTrue(yield* fileSystem.exists(at(`${state.closureDir!}/lib/helper.ts`)));

        // Webhook trigger is blocked while triggersEnabled === false.
        const [hook] = yield* workflows.hooks;
        assert.isDefined(hook);
        const parts = hook!.path.split("/");
        const hookId = decodeURIComponent(parts.at(-2)!);
        const token = parts.at(-1)!;
        const blocked = yield* workflows.deliver({
          hookId,
          token,
          request: { method: "POST", headers: {}, query: "", body: "{}" },
        });
        assert.isTrue(Option.isNone(blocked));

        // Enabling triggers locally lets the webhook fire, and a subsequent approved update preserves triggersEnabled=true.
        yield* defs.setWorkflowTriggersEnabled("w1", true);
        const reapplied = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "w1",
          stagingRoot,
          closure,
        });
        assert.deepStrictEqual(reapplied.problems, []);
        assert.isTrue((yield* defs.getWorkflowControlState("w1")).triggersEnabled);

        const fired = yield* workflows.deliver({
          hookId,
          token,
          request: { method: "POST", headers: {}, query: "", body: "{}" },
        });
        assert.isTrue(Option.isSome(fired));
        const runId = Option.getOrThrow(fired).runId;
        yield* workflows.waitFor(runId, (run) => run.status === "waiting");

        // Deleting while unfinished marks `draining: true` (blocking new webhooks & starts) and keeps the file until done.
        const draining = yield* defs.drainAndDeleteSyncedWorkflow({ name: "w1.ts" });
        assert.strictEqual(draining.status, "draining");
        assert.strictEqual(draining.unfinishedRuns, 1);
        assert.isTrue((yield* defs.getWorkflowControlState("w1")).draining);
        const blockedStart = yield* workflows
          .start("w1", {}, { idempotencyKey: "start-while-draining", version: 1 })
          .pipe(Effect.flip);
        assert.strictEqual(blockedStart._tag, "WorkflowInputError");
        const blockedWhileDraining = yield* workflows.deliver({
          hookId,
          token,
          request: { method: "POST", headers: {}, query: "", body: "{}" },
        });
        assert.isTrue(Option.isNone(blockedWhileDraining));
        assert.isTrue(yield* fileSystem.exists(at("w1.ts")));

        // Finishing the in-flight run lets either the background sweep or reconcile delete the file and closure.
        yield* workflows.signal({ runId, wait: "go" }, "done", { id: "sig-drain" });
        yield* workflows.waitFor(runId, (run) => run.status === "completed");
        yield* defs.reconcileDrainingWorkflows();
        assert.isFalse(yield* fileSystem.exists(at("w1.ts")));
        assert.isFalse(yield* fileSystem.exists(at(state.closureDir!)));
        assert.isFalse((yield* defs.getWorkflowControlState("w1")).draining);
      }).pipe(
        Effect.provide(runtime),
        Effect.scoped,
        Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "synced workflow apply and tombstone reject path traversal and protect non-sync-owned local workflows",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const srcDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-wf-guard-src-" });
      const stagingRoot = yield* fs.makeTempDirectoryScoped({ prefix: "oni-wf-guard-stage-" });
      const { fileSystem, at, runtime } = yield* setup();

      yield* fileSystem.writeFileString(at("local-owned.ts"), greet("local"));

      yield* fs.writeFileString(path.join(srcDir, "local-owned.ts"), greet("remote"));
      const localOwnedClosure = yield* WorkflowRuntime.collectWorkflowImportClosure(
        srcDir,
        "local-owned.ts",
      );

      yield* fs.makeDirectory(path.join(srcDir, "lib"), { recursive: true });
      yield* fs.writeFileString(path.join(srcDir, "lib", "v.ts"), "export const V = 'v';\n");
      yield* fs.writeFileString(
        path.join(srcDir, "ab-dot.ts"),
        `import { V } from "./lib/v.ts";
Onicode.workflow("ab-dot", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(V));
`,
      );
      yield* fs.writeFileString(
        path.join(srcDir, "ab-under.ts"),
        `import { V } from "./lib/v.ts";
Onicode.workflow("ab-under", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed(V));
`,
      );
      const dotClosure = yield* WorkflowRuntime.collectWorkflowImportClosure(srcDir, "ab-dot.ts");
      const underClosure = yield* WorkflowRuntime.collectWorkflowImportClosure(
        srcDir,
        "ab-under.ts",
      );

      yield* Effect.gen(function* () {
        const defs = yield* WorkflowRuntime.WorkflowDefinitions;

        // Path traversal filenames are rejected for both apply and tombstone delete.
        const badDelete = yield* defs.drainAndDeleteSyncedWorkflow({ name: "../outside.ts" });
        assert.strictEqual(badDelete.status, "skipped");
        assert.strictEqual(badDelete.unfinishedRuns, 0);

        const badApply = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "evil",
          stagingRoot,
          closure: {
            entryFile: "../evil.ts",
            files: [{ relativePath: "../evil.ts", content: greet("evil"), sha256: "00" }],
            closureHash: "00",
          },
        });
        assert.isFalse(badApply.changed);
        assert.isAtLeast(badApply.problems.length, 1);

        // Pre-existing non-sync-owned local workflow is never deleted or overwritten by sync.
        const skippedDelete = yield* defs.drainAndDeleteSyncedWorkflow({ name: "local-owned.ts" });
        assert.strictEqual(skippedDelete.status, "skipped");
        assert.isTrue(yield* fileSystem.exists(at("local-owned.ts")));

        const blockedOverwrite = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "local-owned",
          stagingRoot,
          closure: localOwnedClosure,
        });
        assert.isFalse(blockedOverwrite.changed);
        assert.isTrue(blockedOverwrite.problems.length > 0);
        assert.strictEqual(yield* fileSystem.readFileString(at("local-owned.ts")), greet("local"));

        // Distinct workflowKeys that normalize to the same slug (`a.b` vs `a_b`) get distinct closure dirs.
        const appliedDot = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "a.b.ts",
          stagingRoot,
          closure: dotClosure,
        });
        const appliedUnder = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "a_b.ts",
          stagingRoot,
          closure: underClosure,
        });
        assert.deepStrictEqual(appliedDot.problems, []);
        assert.deepStrictEqual(appliedUnder.problems, []);
        const dotState = yield* defs.getWorkflowControlState("ab-dot");
        const underState = yield* defs.getWorkflowControlState("ab-under");
        assert.isDefined(dotState.closureDir);
        assert.isDefined(underState.closureDir);
        assert.notStrictEqual(dotState.closureDir, underState.closureDir);
        assert.isTrue(yield* fileSystem.exists(path.join(at(dotState.closureDir!), "lib", "v.ts")));
        assert.isTrue(
          yield* fileSystem.exists(path.join(at(underState.closureDir!), "lib", "v.ts")),
        );
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "quarantines corrupt workflow-triggers.json, persists quarantine across restarts, and fails closed until cleared",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-wf-corrupt-ctrl-" });
      const controlPath = path.join(dir, "workflow-triggers.json");
      yield* fs.writeFileString(controlPath, "{ corrupt json !!!");

      const control = yield* makeFileWorkflowTriggerControl(controlPath);

      // Original corrupt file quarantined to `<filePath>.corrupt.<nowMs>`, and sentinel persisted.
      const entries = yield* fs.readDirectory(dir);
      assert.isTrue(entries.some((name) => name.startsWith("workflow-triggers.json.corrupt.")));
      assert.isTrue(yield* fs.exists(controlPath));

      // Fail-closed: any unrecognized workflow defaults to triggersEnabled=false.
      assert.isTrue(yield* control.isQuarantined!());
      const state = yield* control.getState("synced-wf");
      assert.isFalse(state.triggersEnabled);
      assert.isFalse(yield* control.isTriggersAllowed("synced-wf"));

      // Restart immediately without any writes: quarantine sentinel must remain active.
      const restartedBeforeWrite = yield* makeFileWorkflowTriggerControl(controlPath);
      assert.isTrue(yield* restartedBeforeWrite.isQuarantined!());
      assert.isFalse(yield* restartedBeforeWrite.isTriggersAllowed("synced-wf"));

      // Explicitly enabling one workflow persists it while keeping quarantine active across restart.
      yield* restartedBeforeWrite.setState("allowed-wf", {
        triggersEnabled: true,
        draining: false,
      });
      assert.isTrue(yield* restartedBeforeWrite.isTriggersAllowed("allowed-wf"));
      assert.isFalse(yield* restartedBeforeWrite.isTriggersAllowed("still-unrecognized-wf"));

      const restartedAfterWrite = yield* makeFileWorkflowTriggerControl(controlPath);
      assert.isTrue(yield* restartedAfterWrite.isQuarantined!());
      assert.isTrue(yield* restartedAfterWrite.isTriggersAllowed("allowed-wf"));
      assert.isFalse(yield* restartedAfterWrite.isTriggersAllowed("still-unrecognized-wf"));

      // Clearing quarantine lifts fail-closed defaults across restarts while preserving explicit states.
      yield* restartedAfterWrite.setState("disabled-wf", {
        triggersEnabled: false,
        draining: false,
      });
      yield* restartedAfterWrite.clearQuarantine!();
      assert.isFalse(yield* restartedAfterWrite.isQuarantined!());
      assert.isTrue(yield* restartedAfterWrite.isTriggersAllowed("still-unrecognized-wf"));
      assert.isFalse(yield* restartedAfterWrite.isTriggersAllowed("disabled-wf"));

      const restartedAfterClear = yield* makeFileWorkflowTriggerControl(controlPath);
      assert.isFalse(yield* restartedAfterClear.isQuarantined!());
      assert.isTrue(yield* restartedAfterClear.isTriggersAllowed("still-unrecognized-wf"));
      assert.isFalse(yield* restartedAfterClear.isTriggersAllowed("disabled-wf"));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "aborts synced workflow install atomically without leaving partial files when a helper write fails",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const srcDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-wf-atomic-src-" });
      const stagingRoot = yield* fs.makeTempDirectoryScoped({ prefix: "oni-wf-atomic-stage-" });

      yield* fs.makeDirectory(path.join(srcDir, "lib"), { recursive: true });
      yield* fs.writeFileString(path.join(srcDir, "lib", "a.ts"), "export const A = 'a';\n");
      yield* fs.writeFileString(path.join(srcDir, "lib", "b.ts"), "export const B = 'b';\n");
      yield* fs.writeFileString(
        path.join(srcDir, "atomic.ts"),
        `import { A } from "./lib/a.ts";
import { B } from "./lib/b.ts";
Onicode.workflow("atomic", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed(A + B),
);
`,
      );
      const closure = yield* WorkflowRuntime.collectWorkflowImportClosure(srcDir, "atomic.ts");

      let failHelperB = true;
      const { fileSystem, at, runtime } = yield* setup({
        wrap: (inner) => ({
          ...inner,
          writeFileString: (target, data, opts) => {
            if (failHelperB && target.includes("_synced") && target.endsWith("b.ts")) {
              return Effect.fail(new Error("simulated helper write EIO") as never);
            }
            return inner.writeFileString(target, data, opts);
          },
        }),
      });

      yield* Effect.gen(function* () {
        const defs = yield* WorkflowRuntime.WorkflowDefinitions;

        // Helper write failure returns refusal, leaves no entry file, no helper dir, and no temp dir.
        const failed = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "atomic.ts",
          stagingRoot,
          closure,
        });
        assert.isFalse(failed.changed);
        assert.isAtLeast(failed.problems.length, 1);
        assert.isFalse(yield* fileSystem.exists(at("atomic.ts")));
        const syncedDirExists = yield* fileSystem.exists(at("_synced"));
        if (syncedDirExists) {
          const children = yield* fileSystem.readDirectory(at("_synced"));
          assert.deepStrictEqual(children, []);
        }

        // Clearing the transient fault allows a subsequent install to succeed cleanly.
        failHelperB = false;
        const ok = yield* defs.applyApprovedSyncedWorkflow({
          workflowKey: "atomic.ts",
          stagingRoot,
          closure,
        });
        assert.isTrue(ok.changed);
        assert.deepStrictEqual(ok.problems, []);
        assert.isTrue(yield* fileSystem.exists(at("atomic.ts")));
      }).pipe(Effect.provide(runtime), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
