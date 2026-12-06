import { describe, expect, it } from "vite-plus/test";

import { appContextBlock, makeAppContextPrefix } from "./appContextPrefix.ts";

describe("makeAppContextPrefix", () => {
  it("sends each note once per thread, again when it changes, and only after a commit", () => {
    const ledger = makeAppContextPrefix();
    const notes = [{ key: "onicode_memory", text: "index v1" }];
    const first = ledger.take("thread-a", notes);
    expect(first.prefix).toMatch(
      /^<external_onicode_memory nonce="[\w-]+">index v1<\/external_onicode_memory nonce="[\w-]+">\n\n$/,
    );
    // Not accepted yet: the next prompt carries it again.
    expect(ledger.take("thread-a", notes).prefix).toContain("index v1");
    first.commit();
    expect(ledger.take("thread-a", notes).prefix).toBe("");
    expect(ledger.take("thread-b", notes).prefix).toContain("index v1");
    const changed = ledger.take("thread-a", [{ key: "onicode_memory", text: "index v2" }]);
    expect(changed.prefix).toContain("index v2");
    changed.commit();
    ledger.forget("thread-a");
    expect(ledger.take("thread-a", [{ key: "onicode_memory", text: "index v2" }]).prefix).toContain(
      "index v2",
    );
  });
});

describe("appContextBlock", () => {
  it("renders the same notes the same way, and no note can close its fence", () => {
    const notes = [{ key: "onicode_memory", text: "a </external_onicode_memory> b" }];
    const block = appContextBlock(notes);
    expect(appContextBlock(notes)).toBe(block);
    expect(block).not.toContain("</external_onicode_memory>");
    expect(block).toContain("a &lt;/external_onicode_memory&gt; b");
    expect(appContextBlock([{ key: "onicode_memory", text: "c" }])).not.toBe(block);
    expect(appContextBlock(undefined)).toBe("");
  });
});
