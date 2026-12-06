import { describe, expect, it } from "@effect/vitest";

import {
  fitIndex,
  parseNote,
  parseRevisionMeta,
  serializeNote,
  serializeRevision,
} from "./MemoryFiles.ts";

describe("MemoryFiles", () => {
  it("reads Claude Code's own note files, old and new", () => {
    const current = parseNote(
      "---\nname: review-model\ndescription: One Opus reviewer\nmetadata:\n  type: feedback\n---\n\nUse one reviewer.\n",
      "file-name",
      { writer: "import:claude" },
    );
    expect(current).toEqual({
      name: "review-model",
      type: "feedback",
      title: "review-model",
      description: "One Opus reviewer",
      writer: "import:claude",
      body: "Use one reviewer.",
    });
    const legacy = parseNote("---\nname: Not A Slug\ntype: user\n---\nBody", "fallback", {
      writer: "agent",
    });
    expect([legacy.name, legacy.type, legacy.body]).toEqual(["fallback", "user", "Body"]);
    expect(parseNote("no frontmatter", "plain", { writer: "agent" }).type).toBe("project");
  });

  it("round-trips Onicode's provenance and revision headers", () => {
    const note = {
      name: "checks",
      type: "project" as const,
      title: "Checks: run focused",
      description: "Line with: a colon",
      writer: "agent" as const,
      provider: "codex",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z",
      confirmed: true,
      body: "---\nnot frontmatter",
    };
    expect(parseNote(serializeNote(note), "x", { writer: "user" })).toEqual(note);
    const revision = serializeRevision(note, "update", "2026-12-03T00:00:00.000Z");
    expect(parseRevisionMeta(revision)).toEqual({ op: "update", at: "2026-12-03T00:00:00.000Z" });
    expect(parseNote(revision, "x", { writer: "user" })).toEqual(note);
  });

  it("cuts the index to whole lines within both limits and says how many it left out", () => {
    const lines = Array.from({ length: 10 }, (_, index) => `- [Note ${index}](n${index}.md): d`);
    const byLines = fitIndex([{ heading: "Repo", lines }], { maxBytes: 10_000, maxLines: 6 });
    expect(byLines.split("\n").length).toBeLessThanOrEqual(6);
    expect(byLines.split("\n").filter((line) => line.startsWith("- ["))).toHaveLength(3);
    expect(byLines).toContain("(7 more notes are not listed here");
    const byBytes = fitIndex(
      [
        { heading: "Repo", lines },
        { heading: "Global", lines: ["- [G](g.md): d"] },
      ],
      { maxBytes: 200, maxLines: 200 },
    );
    expect(new TextEncoder().encode(byBytes).byteLength).toBeLessThanOrEqual(200);
    expect(byBytes).toMatch(/\((\d+) more notes are not listed here/);
  });
});
