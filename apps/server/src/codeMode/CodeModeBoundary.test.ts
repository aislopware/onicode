import { assert, describe, it } from "@effect/vitest";

import { BACKGROUND_CARD_LINE, isReadOnlySandbox, scriptCard } from "./CodeModeBoundary.ts";

const SCRIPT = `const issues = await oni.issues.list({});\nreturn issues.length;`;

describe("CodeModeBoundary", () => {
  it("a card shows the whole script, with the empty manifest released clients decode", () => {
    const card = scriptCard({ script: SCRIPT });
    assert.strictEqual(card.prompt, `Run this script?\n\n${SCRIPT}`);
    assert.deepEqual(card.codeMode, { script: SCRIPT, manifest: [] });
    assert.isUndefined(card.extraOptions);
  });

  it("a background script's card says it runs after the turn", () => {
    const card = scriptCard({ script: SCRIPT, background: true });
    assert.strictEqual(card.prompt, `Run this script?\n${BACKGROUND_CARD_LINE}\n\n${SCRIPT}`);
    assert.deepEqual(card.codeMode, { script: SCRIPT, manifest: [], background: true });
    // An explicit foreground run reads as a plain one.
    assert.deepEqual(
      scriptCard({ script: SCRIPT, background: false }),
      scriptCard({ script: SCRIPT }),
    );
  });

  it("only a read-only sandbox policy reads as read-only", () => {
    assert.isTrue(isReadOnlySandbox({ type: "readOnly" }));
    for (const policy of [undefined, null, "readOnly", { type: "workspaceWrite" }, {}]) {
      assert.isFalse(isReadOnlySandbox(policy), JSON.stringify(policy));
    }
  });
});
