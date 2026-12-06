import { describe, expect, it } from "vite-plus/test";

import { memoryUndoInputs } from "./memory.ts";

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
