import { describe, expect, it } from "@effect/vitest";
import type { MemoryNoteType } from "@onicode/contracts";

import {
  fitIndex,
  memoryIndexBody,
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
    // A line that does not fit ends the cut; a shorter one below it is lower priority.
    const ordered = fitIndex([{ heading: "Repo", lines: ["- a", `- ${"b".repeat(50)}`, "- c"] }], {
      maxBytes: 182,
      maxLines: 200,
    });
    expect(ordered).toContain("- a");
    expect(ordered).not.toContain("- c");
    // A busy repository leaves global notes their share, and its old correction outranks new facts.
    const note = (name: string, type: MemoryNoteType, minute: number) => ({
      name,
      type,
      title: name,
      description: "d".repeat(80),
      updatedAt: `2026-12-01T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`,
    });
    const busy = memoryIndexBody(
      "This repository (acme/app)",
      [
        note("old-correction", "feedback", 0),
        ...Array.from({ length: 300 }, (_, index) => note(`fact-${index}`, "project", index + 1)),
      ],
      [note("terse-replies", "user", 0)],
    );
    expect(busy).toContain("## Every repository\n- [terse-replies](terse-replies.md) (user)");
    expect(busy).toContain("## This repository (acme/app)\n- [old-correction](old-correction.md)");
    expect(busy).toContain("(fact-299.md)");
    expect(busy).not.toContain("(fact-0.md)");
    expect(busy).toMatch(/not listed here: \d+ in this repository\. Find them with/);
  });
});
