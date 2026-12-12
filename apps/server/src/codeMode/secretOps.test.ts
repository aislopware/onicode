import { assert, describe, it } from "@effect/vitest";

import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { SECRET_OPS } from "./secretOps.ts";

describe("CodeMode secretOps", () => {
  it("marks every oni.secrets.* op as sensitive so results never spill to disk or persist to SQLite", () => {
    assert.strictEqual(SECRET_OPS.length, 3);
    for (const op of SECRET_OPS) {
      assert.isTrue(op.sensitive, `${op.op} must have sensitive: true`);
      assert.isDefined(
        CODE_MODE_OP_CATALOGUE.find((entry) => entry.op === op.op && entry.sensitive === true),
      );
    }
  });
});
