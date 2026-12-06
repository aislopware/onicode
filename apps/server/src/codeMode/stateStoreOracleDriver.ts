// Drives the real CodeModeStateStore through a history of the state oracle
// (CodeModeStateStore.oracle.test.ts) on a fresh in-memory database and blob directory.
// @effect-diagnostics nodeBuiltinImport:off -- lists blob files to check the store's disk state.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { type ExecId, RunId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  type CapturedValue,
  type CodeModeStateStore,
  make,
  type StateBase,
} from "./CodeModeStateStore.ts";

export const NAMES = ["a", "b", "err"] as const;
export type Name = (typeof NAMES)[number];
export const RUNS = [0, 1, 2] as const;
export type Run = (typeof RUNS)[number];

export type Step =
  | {
      readonly op: "commit";
      readonly run: Run;
      /** 0: the base is current; n: it was taken n steps ago, so another writer may have moved. */
      readonly staleBy: 0 | 1 | 2;
      /** Deleted by this exec before it ends (`oni.vars.delete`). */
      readonly deletes: ReadonlyArray<Name>;
      readonly overwritten: ReadonlyArray<{ readonly name: Name; readonly v: number }>;
      readonly finals: ReadonlyArray<{ readonly name: Name; readonly v: number }>;
    }
  | { readonly op: "remove"; readonly run: Run; readonly name: Name }
  | { readonly op: "pin"; readonly name: Name }
  | { readonly op: "rollback"; readonly run: Run }
  | { readonly op: "clear" };

export interface History {
  readonly steps: ReadonlyArray<Step>;
}

export interface Observed {
  readonly result:
    | { readonly saved: ReadonlyArray<string>; readonly conflicts: ReadonlyArray<string> }
    | "ok"
    | "not_found";
  /** name → head value text, pinned flag and writer; absent names are not saved. */
  readonly heads: Readonly<Record<string, { value: string; pinned: boolean; exec: string }>>;
  /** name → its versions newest first, as `exec:kind:preview`. */
  readonly history: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface BlobCheck {
  readonly orphans: number;
  readonly missing: number;
}

export const execOf = (index: number) => `exec-${index}` as ExecId;
export const runOf = (run: number) => RunId.make(`run-${run}`);
export const textOf = (v: number) => JSON.stringify(`v${v}`);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const threadId = ThreadId.make("thread-state-oracle");

export const storeLayer = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-state-oracle" }),
).pipe(Layer.provideMerge(NodeServices.layer));

const blobFiles = (root: string): ReadonlySet<string> =>
  NodeFS.existsSync(root)
    ? new Set(
        NodeFS.readdirSync(root).flatMap((prefix) =>
          NodeFS.readdirSync(NodePath.join(root, prefix)).filter((name) => !name.includes(".")),
        ),
      )
    : new Set();

export const blobCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const referenced = new Set(
    (yield* sql<{ readonly sha: string }>`
      SELECT blob_sha256 AS sha FROM code_mode_values WHERE blob_sha256 IS NOT NULL
      UNION SELECT result_blob_sha256 FROM code_mode_calls WHERE result_blob_sha256 IS NOT NULL
    `).map((row) => row.sha),
  );
  const files = blobFiles(NodePath.join(config.stateDir, "code-mode-state", "blobs"));
  return {
    orphans: [...files].filter((sha) => !referenced.has(sha)).length,
    missing: [...referenced].filter((sha) => !files.has(sha)).length,
  } satisfies BlobCheck;
});

const observeStore = Effect.fnUntraced(function* (
  store: CodeModeStateStore["Service"],
  result: Observed["result"],
) {
  const heads: Record<string, { value: string; pinned: boolean; exec: string }> = {};
  for (const saved of yield* store.list(threadId)) {
    const value = yield* store.get(threadId, saved.name);
    heads[saved.name] = {
      value: decoder.decode(value.bytes),
      pinned: saved.pinned,
      exec: saved.exec,
    };
  }
  const history: Record<string, ReadonlyArray<string>> = {};
  for (const name of NAMES) {
    history[name] = (yield* store.history(threadId, name, 100)).map(
      (version) => `${version.exec}:${version.kind}:${version.preview}`,
    );
  }
  return { result, heads, history } satisfies Observed;
});

export const captured = (name: Name, v: number, kind: CapturedValue["kind"]): CapturedValue => ({
  name,
  kind,
  type: "string",
  preview: `v${v}`,
  bytes: encoder.encode(textOf(v)),
});

const runHistory = Effect.fn("stateStoreOracle.runHistory")(
  function* (history: History) {
    const { service: store } = yield* make({ threadBlobBytes: Number.MAX_SAFE_INTEGER });
    const bases: Array<StateBase> = [];
    const steps: Array<Observed> = [];
    const blobs: Array<BlobCheck> = [];
    for (const [index, step] of history.steps.entries()) {
      const hydration = yield* store.hydrate({
        threadId,
        freeNames: [...NAMES],
        threadImports: [],
      });
      bases.push(hydration.base);
      let result: Observed["result"] = "ok";
      switch (step.op) {
        case "commit": {
          const execId = execOf(index);
          for (const name of step.deletes) {
            yield* store.remove({ threadId, execId, runId: runOf(step.run), name });
          }
          const committed = yield* store.commit({
            threadId,
            execId,
            runId: runOf(step.run),
            base: bases[Math.max(0, index - step.staleBy)]!,
            values: [
              ...step.overwritten.map((value) => captured(value.name, value.v, "overwritten")),
              ...step.finals.map((value) => captured(value.name, value.v, "final")),
            ],
            declarations: [],
            calls: [],
            packages: [],
            notPersisted: {},
          });
          result = { saved: committed.saved, conflicts: committed.conflicts };
          break;
        }
        case "remove":
          yield* store.remove({
            threadId,
            execId: execOf(index),
            runId: runOf(step.run),
            name: step.name,
          });
          break;
        case "pin":
          result = yield* store.pin(threadId, step.name).pipe(
            Effect.as("ok" as const),
            Effect.catchIf(
              (error) => error.code === "not_found",
              () => Effect.succeed("not_found" as const),
            ),
          );
          break;
        case "rollback":
          yield* store.rollback(threadId, new Set([runOf(step.run)]));
          break;
        case "clear":
          yield* store.clear(threadId);
          break;
      }
      steps.push(yield* observeStore(store, result));
      blobs.push(yield* blobCheck);
    }
    return { steps, blobs };
  },
  Effect.provide(storeLayer.pipe(Layer.provideMerge(TestClock.layer()))),
  Effect.scoped,
);

export const runStateHistory = (history: History) => Effect.runPromise(runHistory(history));
