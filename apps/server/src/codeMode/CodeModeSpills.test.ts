import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ExecId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { testThreadId } from "./codeModeTestkit.ts";
import {
  CodeModeSpills,
  layer as spillsLayer,
  spillQuota,
  spillTombstone,
} from "./CodeModeSpills.ts";

const layer = spillsLayer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-spills" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("CodeModeSpills", () => {
  it.effect("a split spill names its sidecar by the path the script reads it from", () =>
    Effect.gen(function* () {
      const spills = yield* CodeModeSpills;
      const fs = yield* FileSystem.FileSystem;
      const rows = Array.from({ length: 50 }, (_, id) => ({ id, text: "x".repeat(40) }));
      const spilled = yield* spills.spill(
        { threadId: testThreadId, execId: ExecId.make("exec-spill") },
        { ok: true, rows },
      );
      const envelope = JSON.parse(yield* fs.readFileString(spilled.path)) as {
        readonly rows: { readonly spilledTo: string; readonly items: number };
      };
      assert.strictEqual(envelope.rows.items, rows.length);
      const lines = (yield* fs.readFileString(envelope.rows.spilledTo)).trim().split("\n");
      assert.deepEqual(JSON.parse(lines[0]!), rows[0]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the quota never purges the files just written, however large", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      // Sparse: past the 64 MiB quota on its own without writing it.
      yield* fs.writeFileString(path.join(dir, "older.json"), "x".repeat(1_024));
      yield* fs.writeFileString(path.join(dir, "new.json"), "");
      yield* fs.truncate(path.join(dir, "new.json"), 65 * 1024 * 1024);
      yield* spillQuota(fs, path)(dir, new Set(["new.json"]));
      assert.strictEqual(
        Number((yield* fs.stat(path.join(dir, "new.json"))).size),
        65 * 1024 * 1024,
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(dir, "older.json")),
        spillTombstone(1_024),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
