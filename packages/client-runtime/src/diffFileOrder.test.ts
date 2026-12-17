import { describe, expect, it } from "vite-plus/test";

import { orderDiffFilesForReview } from "./diffFileOrder.ts";

interface TestFile {
  readonly name: string;
  readonly additionLines: ReadonlyArray<string>;
  readonly deletionLines: ReadonlyArray<string>;
}

function file(name: string, additionLines: ReadonlyArray<string> = []): TestFile {
  return { name, additionLines, deletionLines: [] };
}

function order(files: ReadonlyArray<TestFile>): Array<string> {
  return orderDiffFilesForReview(files, (entry) => entry.name).map((entry) => entry.name);
}

describe("orderDiffFilesForReview", () => {
  it("places source before tests and generated files across path conventions", () => {
    const source = ["src/app.ts", "src/dist.ts", "src/testing.ts"];
    const tests = [
      "src/__tests__/app.ts",
      "src/app_test.go",
      "src/app.spec.tsx",
      "src/app.test.ts",
      "src/test_app.py",
      "test/app.ts",
      "tests/helpers/app.ts",
    ];
    const generated = [
      "apps/web/package-lock.json",
      "dist/app.js",
      "packages/core/vendor/lib.js",
      "pnpm-lock.yaml",
      "public/app.min.js",
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
    ];
    expect(
      order([...generated, ...tests, ...source].toReversed().map((path) => file(path))),
    ).toEqual([
      ...source,
      ...tests.slice(0, 5),
      // Generated files under src/ stay in src/ so the list matches the tree.
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
      ...tests.slice(5),
      ...generated.slice(0, 5),
    ]);
  });

  it("keeps both entries of a path that changed type, such as a file replaced by a symlink", () => {
    const deleted = { ...file("AGENTS.md"), additionLines: [], deletionLines: ["# Agents"] };
    const added = file("AGENTS.md", ["CLAUDE.md"]);
    expect(
      orderDiffFilesForReview([file("CLAUDE.md"), deleted, added], (entry) => entry.name),
    ).toEqual([deleted, added, file("CLAUDE.md")]);
  });

  it("pulls a test listed last into its directory, keeping the first-seen order", () => {
    expect(
      order([
        file("server/device/Host.ts"),
        file("web/settings.ts"),
        file("server/ws.ts"),
        file("server/device/Host.test.ts"),
        file("web/settings.test.ts"),
      ]),
    ).toEqual([
      "server/device/Host.ts",
      "server/device/Host.test.ts",
      "server/ws.ts",
      "web/settings.ts",
      "web/settings.test.ts",
    ]);
  });

  it("matches the first-ready-in-path-order rule on generated import graphs", () => {
    function firstReadyOrder(graph: ReadonlyMap<string, ReadonlyArray<string>>): Array<string> {
      const remaining = new Set(graph.keys());
      const sorted = [...graph.keys()].sort((left, right) => left.localeCompare(right));
      const ordered: Array<string> = [];
      while (remaining.size > 0) {
        const candidates = sorted.filter((path) => remaining.has(path));
        const next =
          candidates.find((path) =>
            graph.get(path)!.every((dependency) => !remaining.has(dependency)),
          ) ?? candidates[0]!;
        remaining.delete(next);
        ordered.push(next);
      }
      return ordered;
    }
    let seed = 7;
    const random = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    for (let round = 0; round < 40; round++) {
      // Mixed case makes localeCompare differ from code-point order.
      const names = Array.from({ length: 3 + Math.floor(random() * 10) }, (_, index) =>
        index % 2 === 0 ? `m${index}` : `M${index}`,
      );
      const graph = new Map(
        names.map((name) => [name, names.filter((other) => other !== name && random() < 0.25)]),
      );
      const files = [...graph].map(([name, dependencies]) =>
        file(
          `${name}.ts`,
          dependencies.map((dependency) => `import "./${dependency}";`),
        ),
      );
      expect(order(files.toReversed())).toEqual(firstReadyOrder(graph).map((name) => `${name}.ts`));
    }
  });

  it("keeps the tiers apart and orders tests by the source they cover", () => {
    expect(
      order([
        file("pnpm-lock.yaml"),
        file("src/a.test.ts"),
        file("src/__tests__/b.ts"),
        file("src/a.ts", ['import { b } from "./b";']),
        file("src/b.ts"),
        file("dist/a.js"),
      ]),
    ).toEqual([
      "src/b.ts",
      "src/a.ts",
      "src/__tests__/b.ts",
      "src/a.test.ts",
      "dist/a.js",
      "pnpm-lock.yaml",
    ]);
    // A test follows the first source with its stem, not a later stylesheet beside it.
    expect(
      order([
        file("src/theme.test.ts"),
        file("src/Button.test.tsx"),
        file("src/Button.css", ['@import "./theme.css";']),
        file("src/theme.css"),
        file("src/Button.tsx"),
      ]),
    ).toEqual([
      "src/Button.tsx",
      "src/theme.css",
      "src/Button.css",
      "src/Button.test.tsx",
      "src/theme.test.ts",
    ]);
  });

  it("orders an imported declaration file first unless its real module also changed", () => {
    const importer = file("src/a.ts", ['import type { Z } from "./z";']);
    for (const declaration of ["src/z.d.ts", "src/z.d.mts", "src/z.d.cts"]) {
      expect(order([importer, file(declaration)])).toEqual([declaration, "src/a.ts"]);
    }
    expect(order([file("src/z.ts"), file("src/z.d.ts"), importer])).toEqual([
      "src/z.d.ts",
      "src/z.ts",
      "src/a.ts",
    ]);
  });
});
