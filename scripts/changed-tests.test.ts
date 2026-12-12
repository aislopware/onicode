import { assert, describe, it } from "@effect/vitest";

import {
  READS_OUTSIDE_IMPORTS,
  select,
  TEST_FILE_PATTERN,
} from "../.github/scripts/changed-tests.cjs";

describe("changed-tests", () => {
  const all = ["a.test.ts", "b.test.ts", "c.test.ts"];

  it("runs the reached tests and every test that reads files, in suite order", () => {
    assert.deepStrictEqual(
      select({ all, reached: ["c.test.ts"], readsOutsideImports: (file) => file === "a.test.ts" }),
      ["a.test.ts", "c.test.ts"],
    );
  });

  it("runs the whole suite when everything is selected, and nothing when nothing is", () => {
    assert.isNull(
      select({
        all,
        reached: ["a.test.ts", "b.test.ts", "c.test.ts"],
        readsOutsideImports: () => false,
      }),
    );
    assert.deepStrictEqual(select({ all, reached: [], readsOutsideImports: () => false }), []);
  });

  it.each([
    'import * as NodeFS from "node:fs";',
    'import { readFile } from "fs/promises";',
    'const files = import.meta.glob("./*.json");',
    'import source from "./fixture.txt?raw";',
    'const pdf = new URL("./fixture.pdf", import.meta.url);',
    'import { spawn } from "node:child_process";',
  ])("treats %s as reading outside its imports", (source) => {
    assert.isTrue(READS_OUTSIDE_IMPORTS.test(source));
  });

  it("does not treat plain imports as reading files", () => {
    assert.isFalse(READS_OUTSIDE_IMPORTS.test('import { render } from "./render";'));
  });

  it("matches test, spec, and story files", () => {
    assert.isTrue(TEST_FILE_PATTERN.test("apps/server/src/foo.test.ts"));
    assert.isTrue(TEST_FILE_PATTERN.test("apps/server/src/foo.spec.tsx"));
    assert.isTrue(
      TEST_FILE_PATTERN.test(
        "apps/server/src/orchestration-v2/story/regressions/onicode-regressions.story.ts",
      ),
    );
    assert.isFalse(TEST_FILE_PATTERN.test("apps/server/src/foo.ts"));
  });
});
