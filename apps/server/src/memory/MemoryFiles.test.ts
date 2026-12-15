import { describe, expect, it } from "@effect/vitest";
import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  type MemoryNoteType,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";

import {
  buildTurnMemoryIndex,
  fitIndex,
  memoryIndexBody,
  memoryIndexStats,
  parseNote,
  parseRevisionMeta,
  priorDayUsageCounts,
  recordDailyUsage,
  serializeNote,
  serializeRevision,
  TURN_INDEX_FACT_MAX_BYTES,
  TURN_INDEX_FACT_MAX_LINES,
  TURN_INDEX_PREF_MAX_BYTES,
  TURN_INDEX_PREF_MAX_LINES,
  utcDayKey,
} from "./MemoryFiles.ts";

const makeNote = (
  name: string,
  type: MemoryNoteType,
  minute: number,
  description = "d".repeat(80),
) => ({
  name,
  type,
  title: name,
  description,
  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 11, 1) + minute * 60_000)),
});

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

  it("cuts MEMORY.md via fitIndex to whole lines within both hard limits", () => {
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
  });

  it("fills turn index in strict priority order with a 16-line / 4 KB fact budget and name-only tail", () => {
    const repoFacts = Array.from({ length: 24 }, (_, index) =>
      makeNote(`repo-fact-${index}`, "project", index + 1),
    );
    const globalFacts = Array.from({ length: 4 }, (_, index) =>
      makeNote(`global-fact-${index}`, "reference", index + 1),
    );
    const built = buildTurnMemoryIndex(
      "This repository (acme/app)",
      [makeNote("old-correction", "feedback", 0), ...repoFacts],
      [makeNote("terse-replies", "user", 0), ...globalFacts],
    );

    // Preferences keep full lines in both sections.
    expect(built.body).toContain(
      "## This repository (acme/app)\n- [old-correction](old-correction.md) (feedback)",
    );
    expect(built.body).toContain("## Every repository\n- [terse-replies](terse-replies.md) (user)");

    // Top 16 newest repo facts keep full lines; remaining 8 move to the compact name-only tail.
    expect(built.body).toContain("(repo-fact-23.md)");
    expect(built.body).toContain("(repo-fact-8.md)");
    expect(built.body).not.toContain("(repo-fact-7.md)");
    expect(built.body).toContain("- Other notes (read with `oni.memory.read`): repo-fact-7");
    expect(built.body).toContain("repo-fact-0");

    // Global facts spilled because repo facts used all 16 full-line slots, so global gets a tail.
    expect(built.body).not.toContain("(global-fact-3.md)");
    expect(built.body).toContain("global-fact-3");

    // Tail notes are discoverable, not wholly absent: omitted stays 0 while compacted is true.
    expect(built.omitted).toBe(0);
    expect(built.repoOmitted).toBe(0);
    expect(built.globalOmitted).toBe(0);
    expect(built.compacted).toBe(true);
    expect(built.repoCompacted).toBe(true);
    expect(built.globalCompacted).toBe(true);
    expect(built.partBytes.preferences).toBeGreaterThan(0);
    expect(built.partBytes.facts).toBeGreaterThan(0);
    expect(built.partBytes.tail).toBeGreaterThan(0);
    expect(built.bytes).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(built.body.split("\n").length).toBeLessThanOrEqual(MEMORY_INDEX_MAX_LINES);
  });

  it("shares remaining fact budget with global facts and enforces the ~4 KB fact byte cap", () => {
    // 10 short repo facts leave 6 full-line slots for global facts.
    const repoFacts = Array.from({ length: 10 }, (_, i) =>
      makeNote(`rf-${i}`, "project", i, "short"),
    );
    const globalFacts = Array.from({ length: 8 }, (_, i) =>
      makeNote(`gf-${i}`, "reference", i, "short"),
    );
    const shared = buildTurnMemoryIndex("This repository (acme/app)", repoFacts, globalFacts);
    expect(shared.body).toContain("(rf-9.md)");
    expect(shared.body).toContain("(rf-0.md)");
    expect(shared.body).toContain("(gf-7.md)");
    expect(shared.body).toContain("(gf-2.md)");
    expect(shared.body).not.toContain("(gf-1.md)");
    expect(shared.body).toContain("gf-1");
    expect(shared.repoCompacted).toBe(false);
    expect(shared.globalCompacted).toBe(true);
    expect(shared.omitted).toBe(0);

    // Long descriptions hit the 4 KB fact byte cap before reaching 16 full lines.
    const longDesc = "x".repeat(280);
    const heavyFacts = Array.from({ length: TURN_INDEX_FACT_MAX_LINES }, (_, i) =>
      makeNote(`heavy-fact-${i}`, "project", i, longDesc),
    );
    const byFactBytes = buildTurnMemoryIndex("This repository (acme/app)", heavyFacts, []);
    const fullFactLines = byFactBytes.body
      .split("\n")
      .filter((line) => line.startsWith("- [heavy-fact-"));
    expect(fullFactLines.length).toBeLessThan(TURN_INDEX_FACT_MAX_LINES);
    expect(byFactBytes.partBytes.facts).toBeLessThanOrEqual(TURN_INDEX_FACT_MAX_BYTES);
    expect(byFactBytes.repoCompacted).toBe(true);
    expect(byFactBytes.omitted).toBe(0);
  });

  it("reserves a floor for global preferences and counts only wholly absent notes in indexOmitted", () => {
    // 250 repo preferences overflow the 200-line hard cap, but global preferences keep their floor.
    const manyRepoPrefs = Array.from({ length: 250 }, (_, i) =>
      makeNote(`repo-pref-${i}`, "feedback", i, "Rule for this repo"),
    );
    const globalPrefs = Array.from({ length: 10 }, (_, i) =>
      makeNote(`global-pref-${i}`, "user", i, "Global user preference"),
    );
    const prefOverflow = buildTurnMemoryIndex(
      "This repository (acme/app)",
      manyRepoPrefs,
      globalPrefs,
    );
    expect(prefOverflow.body).toContain("## Every repository\n- [global-pref-9](global-pref-9.md)");
    expect(prefOverflow.body).toContain("(global-pref-0.md)");
    expect(prefOverflow.globalOmitted).toBe(0);
    expect(prefOverflow.repoOmitted).toBeGreaterThan(0);
    expect(prefOverflow.body).toMatch(/not listed here: \d+ in this repository\. Find them with/);
    expect(prefOverflow.bytes).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(prefOverflow.body.split("\n").length).toBeLessThanOrEqual(MEMORY_INDEX_MAX_LINES);

    // Compact tail notes do not trigger indexOmitted; only notes that overflow the hard cap do.
    const moderate = Array.from({ length: 40 }, (_, i) =>
      makeNote(`fact-${i}`, "project", i, "Brief fact"),
    );
    const moderateStats = memoryIndexStats("This repository (acme/app)", moderate, []);
    expect(moderateStats.omitted).toBe(0);
    expect(moderateStats.compacted).toBe(true);

    const huge = Array.from({ length: 2000 }, (_, i) =>
      makeNote(`very-long-repository-fact-identifier-${String(i).padStart(4, "0")}`, "project", i),
    );
    const hugeStats = memoryIndexStats("This repository (acme/app)", huge, []);
    expect(hugeStats.omitted).toBeGreaterThan(0);
    expect(hugeStats.compacted).toBe(true);
    expect(hugeStats.bytes).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
  });

  it("buckets note usage by UTC day so same-day reads never reorder the turn index", () => {
    const day1 = utcDayKey(Date.UTC(2026, 11, 1, 12, 0, 0));
    const day2 = utcDayKey(Date.UTC(2026, 11, 2, 12, 0, 0));
    const oldDay = utcDayKey(Date.UTC(2026, 9, 1, 12, 0, 0));
    expect(day1).toBe("2026-12-01");

    let usage = recordDailyUsage({}, ["old-fact"], oldDay);
    usage = recordDailyUsage(usage, ["hot-fact", "hot-fact"], day1);

    // Reading on day1 does NOT change day1's prior-day counts (prompt cache stays stable).
    expect(priorDayUsageCounts(usage, day1).get("hot-fact")).toBeUndefined();
    // Stale buckets older than 30 days are excluded and pruned on write.
    expect(priorDayUsageCounts(usage, day1).get("old-fact")).toBeUndefined();
    expect(usage["old-fact"]).toBeUndefined();

    // On day2, day1's reads take effect and lift hot-fact above newer unread facts.
    const day2Counts = priorDayUsageCounts(usage, day2);
    expect(day2Counts.get("hot-fact")).toBe(2);

    const facts = [
      makeNote("hot-fact", "project", 0, "Frequently read older fact"),
      ...Array.from({ length: 20 }, (_, i) => makeNote(`newer-fact-${i}`, "project", i + 1)),
    ];
    const onDay1 = memoryIndexBody("This repository (acme/app)", facts, [], undefined, undefined, {
      repo: priorDayUsageCounts(usage, day1),
    });
    expect(onDay1).not.toContain("(hot-fact.md)");
    expect(onDay1).toContain("hot-fact");

    const onDay2 = memoryIndexBody("This repository (acme/app)", facts, [], undefined, undefined, {
      repo: day2Counts,
    });
    expect(onDay2).toContain("## This repository (acme/app)\n- [hot-fact](hot-fact.md)");
  });

  it("preserves the global-preferences floor when repoHeading is null (P1-8)", () => {
    const globalPrefs = Array.from({ length: 12 }, (_, i) =>
      makeNote(`global-pref-${i}`, "user", i, "Global preference rule"),
    );
    const globalFacts = Array.from({ length: 10 }, (_, i) =>
      makeNote(`global-fact-${i}`, "reference", i, "Global fact"),
    );
    const built = buildTurnMemoryIndex(null, [], [...globalPrefs, ...globalFacts], {
      limits: { maxBytes: 1200, maxLines: 10 },
    });

    expect(built.body).toContain("## Every repository");
    expect(built.body).toContain("(global-pref-11.md)");
    expect(built.body).toContain("(global-pref-10.md)");
    expect(built.repoOmitted).toBe(0);
    expect(built.bytes).toBeLessThanOrEqual(1200);
    expect(built.body.split("\n").length).toBeLessThanOrEqual(10);
  });

  it("does not starve global facts or compact tails when a large fact exceeds the hard cap (P1-9)", () => {
    const hugeFact = makeNote("huge-fact", "project", 3, "x".repeat(260));
    const smallRepoTailA = makeNote("small-a", "project", 2, "short");
    const smallRepoTailB = makeNote("small-b", "project", 1, "short");
    const tinyGlobal = makeNote("tiny-global", "reference", 1, "ok");

    const built = buildTurnMemoryIndex(
      "Repo",
      [hugeFact, smallRepoTailA, smallRepoTailB],
      [tinyGlobal],
      {
        limits: { maxBytes: 420, maxLines: 200, maxFactBytes: 400, maxFactLines: 16 },
      },
    );

    // The oversized first repo fact fits maxFactBytes (400) but exceeds the hard cap; it must NOT
    // consume the fact sub-budget or starve smaller global facts and compact repo tail lines.
    expect(built.body).toContain("(tiny-global.md)");
    expect(built.body).not.toContain("(huge-fact.md)");
    expect(built.body).toContain("huge-fact");
    expect(built.body).toContain("small-a");
    expect(built.body).toContain("small-b");
    expect(built.omitted).toBe(0);
    expect(built.repoCompacted).toBe(true);
    expect(built.globalCompacted).toBe(false);
    expect(built.bytes).toBeLessThanOrEqual(420);
  });

  it("surfaces combined repo+global compaction from memoryIndexStats (P1-10)", () => {
    const repoFacts = Array.from({ length: 10 }, (_, i) =>
      makeNote(`rf-${i}`, "project", i, "short"),
    );
    const globalFacts = Array.from({ length: 8 }, (_, i) =>
      makeNote(`gf-${i}`, "reference", i, "short"),
    );

    const built = buildTurnMemoryIndex("This repository (acme/app)", repoFacts, globalFacts);
    expect(built.repoCompacted).toBe(false);
    expect(built.globalCompacted).toBe(true);
    expect(built.compacted).toBe(true);

    const stats = memoryIndexStats("This repository (acme/app)", repoFacts, globalFacts);
    expect(stats.omitted).toBe(0);
    expect(stats.compacted).toBe(true);
  });

  it("caps preference lines/bytes so abundant preferences never starve project facts", () => {
    const manyRepoPrefs = Array.from({ length: 140 }, (_, i) =>
      makeNote(`repo-pref-${i}`, "feedback", i, "Standing preference rule for this repository"),
    );
    const repoFacts = Array.from({ length: 4 }, (_, i) =>
      makeNote(`important-fact-${i}`, "project", i, "Critical architecture fact"),
    );
    const built = buildTurnMemoryIndex(
      "This repository (acme/app)",
      [...manyRepoPrefs, ...repoFacts],
      [],
    );
    expect(built.repoOmitted).toBeGreaterThan(0);
    expect(built.body).toContain("(important-fact-3.md)");
    expect(built.body).toContain("(important-fact-0.md)");
    expect(built.partBytes.preferences).toBeLessThanOrEqual(TURN_INDEX_PREF_MAX_BYTES);
    expect(
      built.body.split("\n").filter((line) => line.includes("(feedback)")).length,
    ).toBeLessThanOrEqual(TURN_INDEX_PREF_MAX_LINES);
    expect(built.partBytes.facts).toBeGreaterThan(0);
    expect(built.bytes).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(built.body.split("\n").length).toBeLessThanOrEqual(MEMORY_INDEX_MAX_LINES);
  });
});
