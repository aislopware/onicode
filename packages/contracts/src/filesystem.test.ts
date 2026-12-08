import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { FilesystemBrowseResult } from "./filesystem.ts";

describe("FilesystemBrowseResult", () => {
  it("keeps a space that ends a listed folder's path", () => {
    const schema = FilesystemBrowseResult;
    const result = Schema.decodeSync(schema)(
      Schema.encodeSync(schema)({
        parentPath: "/workspace/foo ",
        entries: [{ name: "bar ", fullPath: "/workspace/foo /bar " }],
      }),
    );

    expect(result.parentPath).toBe("/workspace/foo ");
    // Clients browse into a row by its name.
    expect(result.entries[0]?.name).toBe("bar ");
    expect(result.entries[0]?.fullPath).toBe("/workspace/foo /bar ");
  });
});
