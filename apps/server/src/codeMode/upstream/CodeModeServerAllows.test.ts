import { assert, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CodeModeServerAllows from "./CodeModeServerAllows.ts";
import { UpstreamMcpPool } from "./UpstreamMcpPool.ts";

const layerTest = CodeModeServerAllows.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const thread = ThreadId.make("thread:allows");
const other = ThreadId.make("thread:allows-other");

it.effect("allows are per thread, deduplicated, sorted, and revoked one server at a time", () =>
  Effect.gen(function* () {
    const allows = yield* CodeModeServerAllows.CodeModeServerAllows;
    yield* allows.add(thread, ["linear", "github", "linear"]);
    yield* allows.add(thread, ["github"]);
    yield* allows.add(other, ["sentry"]);
    yield* allows.add(other, []);

    assert.deepEqual(yield* allows.list(thread), ["github", "linear"]);
    assert.deepEqual(yield* allows.list(other), ["sentry"]);
    // A fork is a new thread id, so it starts with no allows of its own.
    assert.deepEqual(yield* allows.list(ThreadId.make("thread:allows-fork")), []);

    yield* allows.revoke(thread, "linear");
    yield* allows.revoke(thread, "never-allowed");
    assert.deepEqual(yield* allows.list(thread), ["github"]);
    assert.deepEqual(yield* allows.list(other), ["sentry"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a failed read is an empty list and a failed write is a tagged error", () =>
  Effect.gen(function* () {
    const allows = yield* CodeModeServerAllows.CodeModeServerAllows;
    yield* allows.add(thread, ["linear"]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE code_mode_server_allows`;

    assert.deepEqual(yield* allows.list(thread), []);
    const added = yield* Effect.flip(allows.add(thread, ["github"]));
    assert.equal(added._tag, "CodeModeServerAllowsError");
    assert.equal(added.operation, "add");
    const revoked = yield* Effect.flip(allows.revoke(thread, "linear"));
    assert.equal(revoked.operation, "revoke");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an allow holds for the config it was given under, and a moved config drops it", () => {
  const running = new Map([["linear", "config-1"]]);
  return Effect.gen(function* () {
    const allows = yield* CodeModeServerAllows.CodeModeServerAllows;
    yield* allows.add(thread, ["linear"]);
    assert.deepEqual(yield* allows.list(thread), ["linear"]);

    // Repointed under the same name: the allow goes, and stays gone if the config moves back.
    running.set("linear", "config-2");
    assert.deepEqual(yield* allows.list(thread), []);
    running.set("linear", "config-1");
    assert.deepEqual(yield* allows.list(thread), []);

    yield* allows.add(thread, ["linear"]);
    running.set("linear", "config-3");
    yield* allows.add(thread, ["linear"]);
    assert.deepEqual(yield* allows.list(thread), ["linear"]);
    // A thread not primed since a restart keeps its allows until it runs the server again.
    running.clear();
    assert.deepEqual(yield* allows.list(thread), ["linear"]);
  }).pipe(
    Effect.provide(
      CodeModeServerAllows.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(
          Layer.mock(UpstreamMcpPool)({
            listed: () => new Map(),
            fingerprint: (threadId, server) =>
              Effect.sync(() => (threadId === thread ? running.get(server) : undefined)),
          }),
        ),
      ),
    ),
  );
});
