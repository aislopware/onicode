import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";

const layer = CodeModeDocs.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-docs" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("CodeModeDocs", () => {
  it("emits one file per oni namespace; splits show neither their fixed keys nor the other split", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    assert.includeMembers(Object.keys(files), [
      "core.d.ts",
      "oni.threads.d.ts",
      "oni.fs.d.ts",
      "browser.d.ts",
      "ui.d.ts",
    ]);
    const threads = files["oni.threads.d.ts"]!;
    assert.include(threads, "declare namespace oni.threads.organize {");
    const pin = /function pin\(args: (\w+)/.exec(threads)?.[1];
    assert.isDefined(pin);
    const pinInput = new RegExp(`interface ${pin} \\{([^}]*)\\}`).exec(threads)?.[1] ?? "";
    assert.notInclude(pinInput, "action");
    const preview = files["oni.preview.d.ts"]!;
    const snapshot = /function snapshot\(args: (\w+)/.exec(preview)?.[1];
    const snapshotInput =
      new RegExp(`interface ${snapshot} \\{([^}]*)\\}`).exec(preview)?.[1] ?? "";
    assert.notInclude(snapshotInput, "save");
    assert.match(preview, /image\?: ImageRef/);
    assert.notMatch(preview, /\bdata\??: string/);
    // MCP names in docs are rewritten to code paths.
    assert.notInclude(threads, "oni_thread_wait");
  });

  it("keeps the index within 4,000 characters, with one line per namespace", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    const index = CodeModeDocs.buildIndex(
      "/state/code-mode-docs/hash",
      files,
      "/state/code-mode-mcp-docs",
    );
    // A cut index ends in "…" and loses its last namespaces.
    assert.isBelow(index.length, CodeModeDocs.CODE_MODE_INDEX_MAX_CHARS);
    assert.notStrictEqual(index.at(-1), "…");
    assert.include(index, "`oni.threads`:");
    assert.include(index, "- `browser`: page, newPage, tabs, info, obu;");
    assert.include(index, "/state/code-mode-docs/hash");
    assert.include(index, "one parallel batch");
    assert.include(index, "under `/state/code-mode-mcp-docs`");
  });

  it.effect("writes the files read-only once per build, and the type-check copy apart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const docs = yield* CodeModeDocs.CodeModeDocs;
      const first = yield* docs.ensure();
      // The test's state dir is removed after the test; the docs dir is 0555 by design.
      yield* Effect.addFinalizer(() => fs.chmod(first.dir, 0o755).pipe(Effect.ignore));
      const again = yield* docs.ensure();
      assert.strictEqual(first.dir, again.dir);
      const stat = yield* fs.stat(`${first.dir}/core.d.ts`);
      assert.strictEqual(stat.mode & 0o777, 0o444);
      const copy = yield* docs.ensureTypeCheckCopy();
      assert.notStrictEqual(copy.dir, first.dir);
      assert.isTrue(yield* fs.exists(`${copy.dir}/oni.threads.d.ts`));
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
