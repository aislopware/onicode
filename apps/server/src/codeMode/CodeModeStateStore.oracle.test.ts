// Stateful DST oracle for saved script state (spec-later §2.3): interleaved commits (some on a
// stale base), deletes, pins, rollbacks by run and clears keep the heads, history, pins and
// conflict reports of an independent model, and leave no blob file unreferenced or missing.
import { assert, it } from "@effect/vitest";
import { type ExecId, type OniError, ThreadId } from "@onicode/contracts";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import fc from "fast-check";

import {
  archivedThreadsWithState,
  type CapturedDeclaration,
  type CapturedValue,
  cleanupThreadState,
  type CodeModeStateStore,
  make,
  sweepOrphanBlobs,
} from "./CodeModeStateStore.ts";
import {
  type BlobCheck,
  blobCheck,
  captured,
  execOf,
  type History,
  type Name,
  NAMES,
  type Observed,
  type Run,
  RUNS,
  runOf,
  runStateHistory,
  type Step,
  storeLayer,
  textOf,
  threadId,
} from "./stateStoreOracleDriver.ts";
import * as ServerConfig from "../config.ts";
import * as CodeModeServerAllows from "./upstream/CodeModeServerAllows.ts";

const decoder = new TextDecoder();

interface ModelRow {
  readonly exec: string;
  readonly run: Run;
  readonly commit: number;
  readonly seq: number;
  readonly name: Name;
  readonly kind: "final" | "overwritten" | "deleted";
  readonly v: number | null;
  pinned: boolean;
}

interface ModelBase {
  readonly commit: number;
  readonly heads: ReadonlyMap<Name, number>;
}

interface Expected {
  readonly steps: ReadonlyArray<Observed>;
  readonly reached: ReadonlyArray<string>;
}

const referenceModel = (history: History): Expected => {
  let rows: Array<ModelRow> = [];
  let counter = 0;
  const reached = new Set<string>();
  const bases: Array<ModelBase> = [];
  const order = (a: ModelRow, b: ModelRow) => b.commit - a.commit || b.seq - a.seq;
  const headOf = (name: Name) =>
    rows.filter((row) => row.name === name && row.kind !== "overwritten").toSorted(order)[0];
  const finalHeads = () =>
    new Map(
      NAMES.flatMap((name) => {
        const head = headOf(name);
        return head?.kind === "final" ? [[name, head] as const] : [];
      }),
    );
  const observe = (result: Observed["result"]): Observed => ({
    result,
    heads: Object.fromEntries(
      [...finalHeads()].map(([name, row]) => [
        name,
        { value: textOf(row.v!), pinned: row.pinned, exec: row.exec },
      ]),
    ),
    history: Object.fromEntries(
      NAMES.map((name) => [
        name,
        rows
          .filter((row) => row.name === name && row.kind !== "deleted")
          .toSorted(order)
          .map((row) => `${row.exec}:${row.kind}:v${row.v}`),
      ]),
    ),
  });
  const steps = history.steps.map((step, index): Observed => {
    bases.push({
      commit: counter,
      heads: new Map([...finalHeads()].map(([name, row]) => [name, row.v!])),
    });
    switch (step.op) {
      case "commit": {
        const exec = execOf(index);
        const base = bases[Math.max(0, index - step.staleBy)]!;
        for (const name of step.deletes) {
          counter += 1;
          rows.push({
            exec,
            run: step.run,
            commit: counter,
            seq: -1,
            name,
            kind: "deleted",
            v: null,
            pinned: false,
          });
        }
        const lastFinal = new Map(step.finals.map((final) => [final.name, final.v]));
        const finals = [...lastFinal]
          .filter(([name, v]) => base.heads.get(name) !== v)
          .filter(([name]) => !step.deletes.includes(name));
        if (finals.length < lastFinal.size) reached.add("final-skipped");
        counter += 1;
        const commit = counter;
        const conflicts = finals
          .map(([name]) => name)
          .filter((name) =>
            rows.some(
              (row) =>
                row.name === name &&
                row.kind !== "overwritten" &&
                row.commit > base.commit &&
                row.exec !== exec,
            ),
          );
        if (conflicts.length > 0) reached.add("conflict");
        const pinnedNames = finals
          .map(([name]) => name)
          .filter((name) => {
            const head = headOf(name);
            return head?.kind === "final" && head.pinned;
          });
        if (pinnedNames.length > 0) reached.add("pin-carried");
        for (const row of rows) if (pinnedNames.includes(row.name)) row.pinned = false;
        const written = [
          ...step.overwritten.map((value) => ({ ...value, kind: "overwritten" as const })),
          ...finals.map(([name, v]) => ({ name, v, kind: "final" as const })),
        ];
        written.forEach((value, seq) =>
          rows.push({
            exec,
            run: step.run,
            commit,
            seq,
            name: value.name,
            kind: value.kind,
            v: value.v,
            pinned: value.kind === "final" && pinnedNames.includes(value.name),
          }),
        );
        return observe({
          saved: finals.map(([name]) => name).toSorted(),
          conflicts: conflicts.toSorted(),
        });
      }
      case "remove": {
        counter += 1;
        rows.push({
          exec: execOf(index),
          run: step.run,
          commit: counter,
          seq: -1,
          name: step.name,
          kind: "deleted",
          v: null,
          pinned: false,
        });
        return observe("ok");
      }
      case "pin": {
        const head = headOf(step.name);
        if (head?.kind !== "final") return observe("not_found");
        head.pinned = true;
        reached.add("pinned");
        return observe("ok");
      }
      case "rollback": {
        const before = rows.length;
        rows = rows.filter((row) => row.run !== step.run);
        if (rows.length < before) reached.add("rolled-back");
        return observe("ok");
      }
      case "clear":
        if (rows.length > 0) reached.add("cleared");
        rows = [];
        return observe("ok");
    }
  });
  return { steps, reached: [...reached] };
};

const nameArb = fc.constantFrom<Name>(...NAMES);
const runArb = fc.constantFrom<Run>(...RUNS);
const valueArb = fc.record({ name: nameArb, v: fc.integer({ min: 0, max: 2 }) });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      op: fc.constant("commit" as const),
      run: runArb,
      staleBy: fc.constantFrom<0 | 1 | 2>(0, 0, 1, 2),
      deletes: fc.uniqueArray(nameArb, { maxLength: 1 }),
      overwritten: fc.array(valueArb, { maxLength: 2 }),
      finals: fc.array(valueArb, { minLength: 1, maxLength: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ op: fc.constant("remove" as const), run: runArb, name: nameArb }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("pin" as const), name: nameArb }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("rollback" as const), run: runArb }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("clear" as const) }) },
);

const commit = (
  run: Run,
  finals: ReadonlyArray<readonly [Name, number]>,
  options: { staleBy?: 0 | 1 | 2; deletes?: ReadonlyArray<Name> } = {},
): Step => ({
  op: "commit",
  run,
  staleBy: options.staleBy ?? 0,
  deletes: options.deletes ?? [],
  overwritten: [],
  finals: finals.map(([name, v]) => ({ name, v })),
});

oracleProperty({
  id: "code-mode.state-store.heads",
  owns: [
    "src/codeMode/CodeModeStateStore.ts#make",
    "src/codeMode/CodeModeStateStore.ts#planCapture",
    "src/codeMode/CodeModeStateStore.ts#cleanupThreadState",
  ],
  law: {
    statement:
      "For every interleaving of commits (on a current or stale base, with deletes by the same exec), deletes, pins, rollbacks by run and clears in one thread: each name's head is the latest committed final or delete in commit order, pins follow the head across commits, a final equal to what its base hydrated or deleted by its own exec is not saved, a commit lists the names another exec moved since its base, history lists versions newest first, and every blob file is referenced by a row and every referenced blob exists.",
    authority: "spec-later.md §2.3; canon 49",
    limits:
      "One thread, no declarations, calls or packages, no eviction (its order has its own cases); every commit runs under TestClock, so all rows share one timestamp and only commit order separates them.",
  },
  histories: {
    arbitrary: fc.record({ steps: fc.array(stepArb, { minLength: 1, maxLength: 10 }) }),
    runs: 40,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: ["conflict", "final-skipped", "pin-carried", "pinned", "rolled-back", "cleared"],
    constructed: [
      {
        name: "race-pin-delete",
        enters: ["conflict", "pinned", "pin-carried", "final-skipped"],
        build: (): History => ({
          steps: [
            commit(0, [["a", 0]]),
            { op: "pin", name: "a" },
            commit(1, [["a", 1]]),
            commit(
              1,
              [
                ["a", 2],
                ["b", 0],
              ],
              { staleBy: 1, deletes: ["b"] },
            ),
            commit(2, [["a", 2]]),
          ],
        }),
      },
      {
        name: "writer-after-rollback-races-a-stale-base",
        enters: ["rolled-back", "conflict"],
        build: (): History => ({
          steps: [
            commit(0, [["a", 0]]),
            commit(1, [["a", 1]]),
            { op: "rollback", run: 1 },
            commit(2, [["a", 2]]),
            commit(0, [["a", 0]], { staleBy: 2 }),
          ],
        }),
      },
      {
        name: "rollback-then-clear",
        enters: ["rolled-back", "cleared"],
        build: (): History => ({
          steps: [
            commit(0, [["err", 0]]),
            commit(1, [["err", 1]]),
            { op: "rollback", run: 1 },
            { op: "remove", run: 2, name: "err" },
            commit(2, [["a", 1]]),
            { op: "clear" },
            commit(0, [["b", 1]], { staleBy: 2 }),
          ],
        }),
      },
    ],
  },
  model: (history) => referenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      const { steps, blobs } = await runStateHistory(history);
      observe("steps", steps);
      observe("blobs", blobs);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `state history threw: ${String(errorObs.value)}`, "no-throw");
    }
    const steps = observations.find((obs) => obs.checkpoint === "steps")?.value as
      | ReadonlyArray<Observed>
      | undefined;
    const blobs = observations.find((obs) => obs.checkpoint === "blobs")?.value as
      | ReadonlyArray<BlobCheck>
      | undefined;
    if (steps === undefined || blobs === undefined) {
      return violation("steps", "missing observations", "observations-present");
    }
    for (const [index, actual] of steps.entries()) {
      const wanted = expected.steps[index]!;
      const mismatch =
        differs(
          "blobs",
          "blobs-referenced",
          blobs[index],
          { orphans: 0, missing: 0 },
          `step ${index}`,
        ) ??
        differs("steps", "heads", actual.heads, wanted.heads, `step ${index}`) ??
        differs("steps", "commit-report", actual.result, wanted.result, `step ${index}`) ??
        differs("steps", "history", actual.history, wanted.history, `step ${index}`);
      if (mismatch !== undefined) return mismatch;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-a-lost-conflict",
      law: "commit-report",
      history: { constructed: "race-pin-delete" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps") return obs;
          const steps = obs.value as ReadonlyArray<Observed>;
          return {
            ...obs,
            value: steps.map((step, index) =>
              index === 3 ? { ...step, result: { saved: ["a"], conflicts: [] } } : step,
            ),
          };
        }),
    },
    {
      name: "rejects-a-head-that-survives-rollback",
      law: "heads",
      history: { constructed: "rollback-then-clear" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "steps") return obs;
          const steps = obs.value as ReadonlyArray<Observed>;
          return {
            ...obs,
            value: steps.map((step, index) =>
              index === 2
                ? {
                    ...step,
                    heads: { err: { value: textOf(1), pinned: false, exec: execOf(1) } },
                  }
                : step,
            ),
          };
        }),
    },
    {
      name: "rejects-an-orphan-blob",
      law: "blobs-referenced",
      history: { constructed: "rollback-then-clear" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "blobs"
            ? {
                ...obs,
                value: (obs.value as ReadonlyArray<BlobCheck>).map((check, index) =>
                  index === 5 ? { orphans: 1, missing: 0 } : check,
                ),
              }
            : obs,
        ),
    },
  ],
});

const otherThread = ThreadId.make("thread-state-other");
const forkThread = ThreadId.make("thread-state-fork");

const insertThread = (id: ThreadId, payload: object, archivedAt: string | null = null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
        default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at,
        payload_json)
      VALUES (${id}, 'project-state', 'T', 'claudeAgent', 'full-access', 'default',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${archivedAt},
        ${JSON.stringify(payload)})
    `,
  );

const insertRun = (id: ThreadId, run: number, status: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status,
        requested_at, payload_json)
      VALUES (${runOf(run)}, ${id}, ${run}, 'claudeAgent', ${status},
        '2026-12-01T00:00:00.000Z', '{}')
    `,
  );

const save = (
  store: CodeModeStateStore["Service"],
  thread: ThreadId,
  exec: string,
  run: number,
  values: ReadonlyArray<CapturedValue>,
  calls: ReadonlyArray<{ readonly seq: number; readonly bytes: Uint8Array }> = [],
  declarations: ReadonlyArray<CapturedDeclaration> = [],
) =>
  Effect.gen(function* () {
    const { base } = yield* store.hydrate({ threadId: thread, freeNames: [], threadImports: [] });
    return yield* store.commit({
      threadId: thread,
      execId: exec as ExecId,
      runId: runOf(run),
      base,
      values,
      declarations,
      calls: calls.map((call) => ({
        seq: call.seq,
        op: "oni.threads.read",
        status: "ok",
        result: call.bytes,
        startedAt: 0,
        completedAt: 0,
      })),
      packages: [],
      notPersisted: {},
    });
  });

const BLOB_BYTES = 2_000;
/** Bytes zstd cannot shrink, so every blob costs about the same against the thread's cap. */
const incompressible = (seed: number) => {
  const bytes = new Uint8Array(BLOB_BYTES);
  let state = seed * 2_654_435_761 + 1;
  for (let index = 0; index < bytes.length; index += 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    bytes[index] = state >>> 16;
  }
  return bytes;
};
const sized = (name: string, seed: number): CapturedValue => ({
  name,
  kind: "final",
  type: "Uint8Array",
  preview: name,
  bytes: incompressible(seed),
});

it.effect("a run fork copies the source's state up to the fork run, before any reactor runs", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    yield* insertThread(threadId, {});
    yield* insertRun(threadId, 0, "completed");
    yield* insertRun(threadId, 1, "rolled_back");
    yield* insertRun(threadId, 2, "completed");
    yield* save(store, threadId, "exec-0", 0, [captured("a", 0, "final")]);
    yield* save(store, threadId, "exec-1", 1, [captured("b", 1, "final")]);
    yield* save(store, threadId, "exec-2", 2, [captured("err", 2, "final")]);
    yield* insertThread(forkThread, {
      forkedFrom: { type: "run", threadId, runId: runOf(2) },
    });
    // The source moves on after the fork: run 3 is not the fork's.
    yield* insertRun(threadId, 3, "completed");
    yield* save(store, threadId, "exec-3", 3, [captured("b", 2, "final")]);

    const hydration = yield* store.hydrate({
      threadId: forkThread,
      freeNames: [...NAMES],
      threadImports: [],
    });
    assert.deepEqual(
      hydration.values.map((value) => [value.name, decoder.decode(value.bytes)]),
      [
        ["a", textOf(0)],
        ["err", textOf(2)],
      ],
    );
    // A later clear keeps the fork from copying again.
    yield* store.clear(forkThread);
    yield* store.hydrate({ threadId: forkThread, freeNames: [], threadImports: [] });
    assert.deepEqual(yield* store.list(forkThread), []);
    assert.lengthOf(yield* store.list(threadId), 3);
    assert.deepEqual(yield* blobCheck, { orphans: 0, missing: 0 });
  }).pipe(Effect.provide(storeLayer)),
);

const declared = (name: string, uses: ReadonlyArray<string>): CapturedDeclaration => ({
  name,
  declKind: "function",
  source: `function ${name}() { return ${uses.join(" + ") || "0"}; }`,
  uses,
});

it.effect(
  "a saved declaration brings the saved values and declarations it uses, as they stand",
  () =>
    Effect.gen(function* () {
      const { service: store } = yield* make();
      yield* save(
        store,
        threadId,
        "exec-0",
        0,
        [captured("a", 0, "final"), captured("b", 1, "final")],
        [],
        [declared("helper", ["b"]), declared("gone", []), declared("top", ["a", "helper", "gone"])],
      );
      // A later exec deletes a helper the declaration uses.
      yield* store.remove({
        threadId,
        execId: "exec-1" as ExecId,
        runId: runOf(1),
        name: "gone",
      });

      const hydration = yield* store.hydrate({ threadId, freeNames: ["top"], threadImports: [] });
      assert.deepEqual(
        hydration.declarations.map((declaration) => declaration.name),
        ["helper", "top"],
      );
      assert.deepEqual(
        hydration.values.map((value) => [value.name, decoder.decode(value.bytes)]),
        [
          ["a", textOf(0)],
          ["b", textOf(1)],
        ],
      );
      assert.sameMembers(Object.keys(hydration.base.hydrated), ["a", "b"]);
    }).pipe(Effect.provide(storeLayer)),
);

it.effect("a run from an earlier exec names that exec's place among the thread's scripts", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    for (const [index, exec] of ["exec-a", "exec-b", "exec-c"].entries()) {
      yield* save(store, threadId, exec, index, [captured("a", index, "final")]);
    }
    const from = yield* store.hydrate({
      threadId,
      from: "exec-b" as ExecId,
      freeNames: ["a"],
      threadImports: [],
    });
    assert.deepEqual(
      [from.fromOrdinal, from.values.map((value) => decoder.decode(value.bytes))],
      [2, [textOf(1)]],
    );
    const latest = yield* store.hydrate({ threadId, freeNames: ["a"], threadImports: [] });
    assert.isUndefined(latest.fromOrdinal);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("clearing a run fork before its copy keeps the source's state out of it", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    yield* insertThread(threadId, {});
    yield* insertRun(threadId, 0, "completed");
    yield* save(store, threadId, "exec-0", 0, [captured("a", 0, "final")]);
    yield* insertThread(forkThread, { forkedFrom: { type: "run", threadId, runId: runOf(0) } });

    yield* store.clear(forkThread);
    yield* store.hydrate({ threadId: forkThread, freeNames: [...NAMES], threadImports: [] });

    assert.deepEqual(yield* store.list(forkThread), []);
    assert.lengthOf(yield* store.list(threadId), 1);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("a capture that lands after its thread is deleted saves nothing", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    const sql = yield* SqlClient.SqlClient;
    yield* insertThread(threadId, {});
    const { base } = yield* store.hydrate({ threadId, freeNames: [], threadImports: [] });
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-02T00:00:00.000Z'
      WHERE thread_id = ${threadId}`;

    const result = yield* store.commit({
      threadId,
      execId: "exec-0" as ExecId,
      runId: runOf(0),
      base,
      values: [captured("a", 0, "final")],
      declarations: [declared("f", [])],
      calls: [
        {
          seq: 0,
          op: "oni.threads.read",
          status: "ok",
          result: new Uint8Array([1]),
          startedAt: 0,
          completedAt: 0,
        },
      ],
      packages: [],
      notPersisted: {},
    });

    assert.deepEqual(result.saved, []);
    assert.deepEqual(yield* store.list(threadId), []);
    assert.deepEqual((yield* store.summary(threadId)).declarations, []);
    assert.deepEqual(yield* blobCheck, { orphans: 0, missing: 0 });
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("the orphan sweep passes over files and folders it did not write", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* save(store, threadId, "exec-0", 0, [captured("a", 0, "final")]);
    const root = path.join(config.stateDir, "code-mode-state", "blobs");
    yield* fs.writeFileString(path.join(root, ".DS_Store"), "finder");
    yield* fs.makeDirectory(path.join(root, "notes", "nested"), { recursive: true });
    const [prefix] = (yield* fs.readDirectory(root)).filter((name) => /^[0-9a-f]{2}$/.test(name));
    yield* fs.makeDirectory(path.join(root, prefix!, "stray-folder"));

    assert.deepEqual(yield* sweepOrphanBlobs(), { blobs: 0, bytes: 0 });
    assert.isTrue(yield* fs.exists(path.join(root, ".DS_Store")));
    assert.isTrue(yield* fs.exists(path.join(root, prefix!, "stray-folder")));
    assert.strictEqual(decoder.decode((yield* store.get(threadId, "a")).bytes), textOf(0));
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("a storage failure tells the script what failed, not the database's own words", () =>
  Effect.gen(function* () {
    const { service: store } = yield* make();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE code_mode_packages`;

    const error = yield* Effect.flip(store.summary(threadId));

    assert.deepEqual(
      [error.code, error.message, error.data],
      ["internal", "Script state could not be read.", undefined],
    );
  }).pipe(Effect.provide(storeLayer)),
);

it.effect(
  "eviction drops old versions and call results first, then heads least recently used, never a pin",
  () =>
    Effect.gen(function* () {
      // Room for three blobs: each is BLOB_BYTES plus a small zstd frame.
      const { service: store } = yield* make({ threadBlobBytes: 3 * (BLOB_BYTES + 100) });
      yield* save(store, threadId, "exec-0", 0, [sized("old", 1), sized("kept", 2)]);
      yield* store.pin(threadId, "kept");
      yield* TestClock.adjust("1 second");
      yield* save(
        store,
        threadId,
        "exec-1",
        0,
        [sized("old", 3), sized("lru", 4)],
        [{ seq: 0, bytes: incompressible(5) }],
      );
      yield* TestClock.adjust("1 second");
      yield* store.get(threadId, "old");
      yield* TestClock.adjust("1 second");
      yield* save(store, threadId, "exec-2", 0, [sized("fresh", 6)]);

      const reasonOf = (effect: Effect.Effect<unknown, OniError>) =>
        effect.pipe(
          Effect.as("kept"),
          Effect.catch((error) => Effect.succeed(error.reason ?? error.code)),
        );
      assert.deepEqual(
        {
          kept: yield* reasonOf(store.get(threadId, "kept")),
          lru: yield* reasonOf(store.get(threadId, "lru")),
          old: yield* reasonOf(store.get(threadId, "old")),
          oldBefore: yield* reasonOf(store.get(threadId, "old", { execId: "exec-0" as ExecId })),
          fresh: yield* reasonOf(store.get(threadId, "fresh")),
          call: yield* reasonOf(store.callResult(threadId, "exec-1" as ExecId, 0)),
        },
        {
          kept: "kept",
          lru: "state_evicted",
          old: "kept",
          oldBefore: "state_evicted",
          fresh: "kept",
          call: "not_recorded",
        },
      );
      const hydrate = yield* store
        .hydrate({ threadId, freeNames: ["lru"], threadImports: [] })
        .pipe(Effect.flip);
      assert.deepEqual([hydrate.reason, hydrate.data], ["state_evicted", { names: ["lru"] }]);
      assert.deepEqual(yield* blobCheck, { orphans: 0, missing: 0 });
    }).pipe(Effect.provide(storeLayer)),
);

it.effect(
  "a thread archived 7 days ago loses its state; a shared blob stays for the other thread",
  () =>
    Effect.gen(function* () {
      const { service: store } = yield* make();
      const now = Date.parse("2026-12-10T00:00:00.000Z");
      const ago = (days: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));
      yield* insertThread(threadId, {}, ago(8));
      yield* insertThread(otherThread, {}, ago(6));
      yield* save(store, threadId, "exec-0", 0, [
        captured("a", 0, "final"),
        captured("b", 1, "final"),
      ]);
      yield* save(store, otherThread, "exec-1", 0, [captured("a", 0, "final")]);

      const due = yield* archivedThreadsWithState(ago(7));
      assert.deepEqual(due, [threadId]);
      for (const thread of due) yield* cleanupThreadState(thread);
      assert.deepEqual(yield* store.list(threadId), []);
      const kept = yield* store.get(otherThread, "a");
      assert.strictEqual(decoder.decode(kept.bytes), textOf(0));
      assert.deepEqual(yield* blobCheck, { orphans: 0, missing: 0 });
      assert.deepEqual(yield* sweepOrphanBlobs(), { blobs: 0, bytes: 0 });
    }).pipe(Effect.provide(storeLayer)),
);

it.effect("script state lists the servers the thread's scripts may call without asking", () =>
  Effect.gen(function* () {
    const allows = yield* CodeModeServerAllows.CodeModeServerAllows;
    const { service: store } = yield* make();
    yield* allows.add(threadId, ["linear", "github"]);
    yield* allows.add(otherThread, ["sentry"]);
    assert.deepEqual((yield* store.summary(threadId)).allowedServers, ["github", "linear"]);
  }).pipe(Effect.provide(CodeModeServerAllows.layer.pipe(Layer.provideMerge(storeLayer)))),
);
