import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkDocs } from "./docs-check.ts";

describe("scripts/docs-check", () => {
  it.layer(NodeServices.layer)("reports broken links and unindexed internal docs", (it) => {
    it.effect("catches broken links and missing docs/README.md entries", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-docs-check-" });

        yield* fs.makeDirectory(path.join(root, "docs/operations"), { recursive: true });
        yield* fs.writeFileString(path.join(root, "docs/operations/a.md"), "# A\n");
        yield* fs.writeFileString(path.join(root, "docs/operations/b.md"), "# B\n");
        yield* fs.writeFileString(
          path.join(root, "docs/README.md"),
          "- [A](operations/a.md)\n- [Dead](operations/missing.md)\n",
        );

        const errors = yield* checkDocs(root);
        expect(errors).toEqual([
          "docs/README.md: broken link -> operations/missing.md",
          "docs/README.md: missing index entry for docs/operations/b.md",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("passes when all links resolve and all docs are indexed", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-docs-check-" });

        yield* fs.makeDirectory(path.join(root, "docs/operations"), { recursive: true });
        yield* fs.writeFileString(path.join(root, "docs/operations/a.md"), "# A\n");
        yield* fs.writeFileString(path.join(root, "AGENTS.md"), "See [A](docs/operations/a.md).\n");
        yield* fs.writeFileString(path.join(root, "docs/README.md"), "- [A](operations/a.md)\n");

        const errors = yield* checkDocs(root);
        expect(errors).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });
});
