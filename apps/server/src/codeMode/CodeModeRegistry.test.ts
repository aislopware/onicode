import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { BUILT_IN_TOOLKITS } from "../mcp/builtInToolkits.ts";
import {
  CODE_MODE_COVERED_TOOLS,
  CODE_MODE_OP_CATALOGUE,
  coveredTools,
} from "./codeModeCatalogue.ts";
import { CODE_MODE_OP_ROWS } from "./codeModeOps.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import { testExecContext, testThreadId } from "./codeModeTestkit.ts";

const stubRuns = (names: ReadonlyArray<string>): CodeModeRegistry.OpRuns =>
  Object.fromEntries(names.map((name) => [name, () => Effect.succeed(name)]));

const catalogueNames = CODE_MODE_OP_CATALOGUE.map((op) => op.op);

describe("CodeModeRegistry", () => {
  it.effect("joins one run per catalogued op, split across sources", () =>
    Effect.gen(function* () {
      const half = Math.floor(catalogueNames.length / 2);
      const registry = yield* CodeModeRegistry.make(
        Effect.succeed([
          stubRuns(catalogueNames.slice(0, half)),
          stubRuns(catalogueNames.slice(half)),
        ]),
      );
      assert.deepEqual(
        registry.ops().map((op) => op.op),
        catalogueNames,
      );
      const read = registry.op("oni.threads.read", testThreadId);
      assert.strictEqual(read?.access, "read");
      assert.strictEqual(yield* read!.run(testExecContext("return 1;"), {}), "oni.threads.read");
    }),
  );

  it.effect(
    "dies when a catalogued op has no run, a run has no op, or two sources run one op",
    () =>
      Effect.gen(function* () {
        const missing = yield* CodeModeRegistry.make(
          Effect.succeed([stubRuns(catalogueNames.slice(1))]),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(missing));
        const extra = yield* CodeModeRegistry.make(
          Effect.succeed([stubRuns([...catalogueNames, "oni.nowhere"])]),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(extra));
        const twice = yield* CodeModeRegistry.make(
          Effect.succeed([stubRuns(catalogueNames), stubRuns(catalogueNames.slice(0, 1))]),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(twice));
      }),
  );

  it("the layer runs every row's tool through exactly one of its toolkits", () => {
    const homes = (tool: string) =>
      CodeModeRegistry.RUN_TOOLKITS.filter((key) => tool in BUILT_IN_TOOLKITS[key].toolkit.tools);
    const unrun = CODE_MODE_OP_ROWS.filter((row) => homes(row.tool).length !== 1).map(
      (row) => `${row.op} (${row.tool}): ${homes(row.tool).join(", ") || "none"}`,
    );
    assert.deepEqual(unrun, []);
  });

  it("CODE_MODE_COVERED_TOOLS is what the catalogue's ops cover", () => {
    assert.deepEqual(
      [...CODE_MODE_COVERED_TOOLS].toSorted(),
      [...coveredTools(CODE_MODE_OP_CATALOGUE)].toSorted(),
    );
    assert.isTrue(CODE_MODE_COVERED_TOOLS.has("preview_snapshot"));
    assert.isTrue(CODE_MODE_COVERED_TOOLS.has("oni.exec.calls"));
    assert.isFalse(CODE_MODE_COVERED_TOOLS.has("run_code"));
    // Bun's own fs and fetch, and fresh processes, replaced these families.
    assert.deepEqual(
      CODE_MODE_OP_CATALOGUE.filter((op) => /^oni\.(fs|fetch|vars)\./.test(op.op)).map(
        (op) => op.op,
      ),
      [],
    );
  });
});
