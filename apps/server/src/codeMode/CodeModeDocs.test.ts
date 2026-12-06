import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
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
    const pin = /function pin\(args\??: (\w+)/.exec(threads)?.[1];
    assert.isDefined(pin);
    const pinInput = new RegExp(`interface ${pin} \\{([^}]*)\\}`).exec(threads)?.[1] ?? "";
    assert.notInclude(pinInput, "action");
    const preview = files["oni.preview.d.ts"]!;
    const snapshot = /function snapshot\(args\??: (\w+)/.exec(preview)?.[1];
    const snapshotInput =
      new RegExp(`interface ${snapshot} \\{([^}]*)\\}`).exec(preview)?.[1] ?? "";
    assert.notInclude(snapshotInput, "save");
    assert.match(preview, /image\?: ImageRef/);
    assert.notMatch(preview, /\bdata\??: string/);
    // MCP names in docs are rewritten to code paths, except direct tools, which have no op.
    assert.notInclude(threads, "oni_thread_wait");
    const directOnly = CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly);
    assert.isNotEmpty(directOnly);
    for (const [file, text] of Object.entries(files)) {
      for (const op of directOnly) {
        // `oni.environment.link` is a prefix of the real `oni.environment.links`.
        const named = new RegExp(`${op.op.replaceAll(".", "\\.")}(?![\\w])`);
        assert.notMatch(text, named, `${file} names ${op.op}`);
      }
    }
    assert.include(files["oni.mcpServers.d.ts"]!, "request_secret");
    // A split says what it does, and a split tool in prose names the op that prose means.
    const tasks = files["oni.tasks.d.ts"]!;
    assert.notInclude(tasks, "Reading it marks it delivered");
    assert.include(tasks, "`oni.tasks.acknowledge` marks it delivered");
    assert.notInclude(threads, "`action:'rename'`");
    assert.notInclude(preview, "`save=true`");
    const schedules = files["oni.schedules.d.ts"]!;
    assert.notInclude(schedules, "With `scheduledTaskId`, update that task");
    assert.include(schedules, "Pass a `scheduledTaskId` to `oni.schedules.update`");
    assert.include(files["oni.skills.d.ts"]!, "A thread: `oni.threads.configure`.");
  });

  it("keeps the index within 4,000 characters, with one line per namespace, for a long state path", () => {
    const { files } = CodeModeDocs.buildDocFiles();
    const stateDir = `/${"long-home/".repeat(15)}`.slice(0, 150);
    const index = CodeModeDocs.buildIndex(`${stateDir}/code-mode-docs/0123456789abcdef`, files);
    // A cut index ends in "…" and loses its last lines.
    assert.isBelow(index.length, CodeModeDocs.CODE_MODE_INDEX_MAX_CHARS);
    assert.notStrictEqual(index.at(-1), "…");
    assert.include(index, "`oni.threads`:");
    assert.include(index, "organize.*");
    assert.include(index, "- `browser`: page, newPage, tabs, info, obu\n");
    assert.include(index, "- `device`:");
    assert.include(index, "- `computer`:");
    assert.include(index, `${stateDir}/code-mode-docs/0123456789abcdef`);
    assert.include(index, "one parallel batch");
    assert.include(index, "`task_status`, means its op (`oni.tasks.status`)");
    assert.include(index, "a direct tool such as `request_secret` has no op");
    assert.notInclude(index, "code-mode-mcp-docs");
  });

  it.effect(
    "writes the files read-only once per build, removes older builds, and keeps the type-check copy apart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const docs = yield* CodeModeDocs.CodeModeDocs;
        // An older build's tree, as earlier releases left it, and a crashed write's staging.
        const oldBuild = `${config.stateDir}/code-mode-docs/0000000000000000`;
        const oldStaging = `${config.stateDir}/code-mode-docs/1111111111111111.staging-1`;
        for (const dir of [oldBuild, oldStaging]) {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(`${dir}/core.d.ts`, "");
          yield* fs.chmod(`${dir}/core.d.ts`, 0o444);
        }
        yield* fs.chmod(oldBuild, 0o555);
        const first = yield* docs.ensure();
        assert.isFalse(yield* fs.exists(oldBuild));
        assert.isFalse(yield* fs.exists(oldStaging));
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
