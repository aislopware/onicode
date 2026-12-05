import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

it.layer(NodeServices.layer)("readAntigravityClientTextFile", (it) => {
  it.effect("refuses reads when the session cwd is empty, not the server's own cwd", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Every package has one, so the server's process.cwd() holds a readable file.
      const serverFile = path.join(process.cwd(), "package.json");
      assert.isTrue(yield* fileSystem.exists(serverFile));
      for (const requestPath of ["package.json", serverFile]) {
        const read = yield* readAntigravityClientTextFile({
          fileSystem,
          path,
          cwd: "",
          allowedRoots: [""],
          request: { sessionId: "session-1", path: requestPath },
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(read), `${requestPath} is refused`);
      }
    }),
  );

  it.effect("reads a line slice of a spill too large to read whole, only under a slice root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      const spills = path.join(root, "code-mode-spills", "thread-1");
      yield* fileSystem.makeDirectory(spills, { recursive: true });
      const spill = path.join(spills, "result.jsonl");
      // 9 MiB of JSONL rows, over the 8 MiB whole-file limit.
      const row = (index: number) => JSON.stringify({ index, pad: "x".repeat(1000) });
      yield* fileSystem.writeFileString(
        spill,
        `${Array.from({ length: 9 * 1024 }, (_, index) => row(index)).join("\n")}\n`,
      );
      const read = (request: { readonly line?: number; readonly limit?: number }) =>
        readAntigravityClientTextFile({
          fileSystem,
          path,
          cwd: root,
          allowedRoots: [root],
          lineSliceRoots: [spills],
          request: { sessionId: "session-1", path: spill, ...request },
        });

      assert.deepEqual(yield* read({ line: 5000, limit: 2 }), {
        content: `${row(4999)}\n${row(5000)}`,
      });
      // A whole-file read stays refused, as does a slice outside the slice roots.
      assert.isTrue(Exit.isFailure(yield* read({}).pipe(Effect.exit)));
      const outside = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: root,
        allowedRoots: [root],
        request: { sessionId: "session-1", path: spill, line: 1, limit: 1 },
      }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outside));
    }).pipe(Effect.scoped),
  );
});
