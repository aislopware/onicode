import { ProjectId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { memoryConsolidationProjectId, memoryUndoInputs } from "./memory.ts";

describe("memoryUndoInputs", () => {
  it("undoes a row's saves newest first and skips refs the server would reject", () => {
    expect(
      memoryUndoInputs([
        { scope: "global", name: "first" },
        { scope: "elsewhere", name: "bad-scope" },
        { scope: "repo:github.com/acme/app", name: "second", revisionId: "r-1" },
      ]),
    ).toEqual([
      { scope: "repo:github.com/acme/app", name: "second", revisionId: "r-1" },
      { scope: "global", name: "first" },
    ]);
  });
});

describe("memoryConsolidationProjectId", () => {
  it("tidies in the checkout Settings has selected, else the repository's first", () => {
    const [a, b] = [ProjectId.make("a"), ProjectId.make("b")];
    const scope = { projectIds: [a, b] };
    expect(memoryConsolidationProjectId(scope, [b])).toBe(b);
    expect(memoryConsolidationProjectId(scope, new Set([b]))).toBe(b);
    expect(memoryConsolidationProjectId(scope, null)).toBe(a);
    expect(memoryConsolidationProjectId({}, [b])).toBeUndefined();
  });
});
