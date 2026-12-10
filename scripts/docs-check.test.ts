import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkDocs } from "./docs-check.ts";

describe("scripts/docs-check", () => {
  it.layer(NodeServices.layer)("reports broken links, broken anchors, and unindexed docs", (it) => {
    it.effect("catches broken links, broken anchors, and missing docs/README.md entries", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-docs-check-" });

        yield* fs.makeDirectory(path.join(root, "docs/operations"), { recursive: true });
        yield* fs.writeFileString(path.join(root, "docs/operations/a.md"), "# A Heading\n");
        yield* fs.writeFileString(path.join(root, "docs/operations/b.md"), "# B\n");
        yield* fs.writeFileString(
          path.join(root, "CONTRIBUTING.md"),
          "See [Bad Anchor](docs/operations/a.md#nope) and `[Ignored](missing.md)`.\n",
        );
        yield* fs.writeFileString(
          path.join(root, "docs/README.md"),
          '- [A](./operations/a.md "Title")\n- [Dead](operations/missing.md)\n',
        );

        const errors = yield* checkDocs(root);
        expect(errors).toEqual([
          "CONTRIBUTING.md: broken anchor -> docs/operations/a.md#nope",
          "docs/README.md: broken link -> operations/missing.md",
          "docs/README.md: missing index entry for docs/operations/b.md",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("passes when links and anchors resolve and code blocks are ignored", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-docs-check-" });

        yield* fs.makeDirectory(path.join(root, "docs/operations"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "docs/operations/a.md"),
          "# A Heading\n\n## The `onicode` CLI runners\n\n```md\n[Not a real link](does/not/exist.md)\n```\n",
        );
        yield* fs.writeFileString(
          path.join(root, "AGENTS.md"),
          'See [A](docs/operations/a.md#the-onicode-cli-runners "docs") and [Proto](//example.com/x).\n',
        );
        yield* fs.writeFileString(path.join(root, "docs/README.md"), "- [A](./operations/a.md)\n");

        const errors = yield* checkDocs(root);
        expect(errors).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });
});
