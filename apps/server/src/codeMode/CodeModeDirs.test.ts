import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as CodeModeDirs from "./CodeModeDirs.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";

it.effect("caches per-thread mkdir work across calls and invalidates on cleanupThread", () =>
  Effect.gen(function* () {
    const realFs = yield* FileSystem.FileSystem;
    let mkdirCalls = 0;
    const countingFs = FileSystem.makeNoop({
      ...realFs,
      makeDirectory: (path, options) => {
        mkdirCalls += 1;
        return realFs.makeDirectory(path, options);
      },
      remove: (path, options) => realFs.remove(path, options),
    });
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "code-mode-dirs-test-",
    }).pipe(Layer.provideMerge(NodeServices.layer));
    const docsLayer = Layer.succeed(
      CodeModeDocs.CodeModeDocs,
      CodeModeDocs.CodeModeDocs.of({
        ensure: () =>
          Effect.succeed({
            dir: "/tmp/code-mode-docs-v1",
            index: "/tmp/code-mode-docs-v1/index.d.ts",
            signatures: "# sigs",
            coreSignatures: "# core",
            surfaceSignatures: "",
          }),
      }),
    );
    const layer = CodeModeDirs.layer.pipe(
      Layer.provide(
        Layer.mergeAll(configLayer, docsLayer, Layer.succeed(FileSystem.FileSystem, countingFs)),
      ),
    );

    yield* Effect.gen(function* () {
      const dirs = yield* CodeModeDirs.CodeModeDirs;
      const threadId = ThreadId.make("thread:cached-dirs");

      const first = yield* dirs.forThread(threadId);
      assert.equal(mkdirCalls, 3);

      // Second call for the same (threadId, docsDir) skips redundant mkdir syscalls.
      const second = yield* dirs.forThread(threadId);
      assert.equal(second.spills, first.spills);
      assert.equal(mkdirCalls, 3);

      // cleanupThread invalidates the cache so a later call recreates the directories.
      yield* dirs.cleanupThread(threadId);
      yield* dirs.forThread(threadId);
      assert.equal(mkdirCalls, 6);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
