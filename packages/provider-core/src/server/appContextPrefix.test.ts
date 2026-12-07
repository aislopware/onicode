import { describe, expect, it } from "vite-plus/test";

import { APP_CONTEXT_DELTA_HEADER, makeAppContextPrefix } from "./appContextPrefix.ts";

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

    // An opted-in note goes whole once, then as the lines that changed since the accepted copy.
    const index = (revised = false) => [
      {
        key: "onicode_memory",
        lineDelta: true as const,
        text: [
          "Onicode's memory.",
          "## This repository",
          ...Array.from({ length: 30 }, (_, n) =>
            n === 3 && revised
              ? "- [Note 3](note-3.md) (project): fact 3, revised"
              : `- [Note ${n}](note-${n}.md) (project): fact ${n}`,
          ),
        ].join("\n"),
      },
    ];
    const full = ledger.take("thread-c", index());
    expect(full.prefix).toContain("fact 29");
    full.commit();
    const delta = ledger.take("thread-c", index(true));
    expect(delta.prefix).toContain(
      `${APP_CONTEXT_DELTA_HEADER}\n## This repository\n+- [Note 3](note-3.md) (project): fact 3, revised<`,
    );
    expect(delta.prefix).not.toContain("fact 29");
    // Not accepted: the next prompt diffs against the accepted copy again.
    const withoutNonce = (prefix: string) => prefix.replaceAll(/nonce="[\w-]+"/g, "");
    const again = ledger.take("thread-c", index(true));
    expect(withoutNonce(again.prefix)).toBe(withoutNonce(delta.prefix));
    again.commit();
    expect(ledger.take("thread-c", index(true)).prefix).toBe("");
    // Lost history (a compaction, a new session) gets the whole text again.
    ledger.forget("thread-c");
    expect(ledger.take("thread-c", index(true)).prefix).toContain("fact 29");
  });
});
