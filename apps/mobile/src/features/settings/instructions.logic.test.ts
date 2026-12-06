import { ProjectId, type AgentInstructionsEntry } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  editInstructionsDraft,
  instructionsPatchPreview,
  shownInstructionsEntry,
} from "./instructions.logic";

const entry = (text: string, updatedAt: string | null): AgentInstructionsEntry => ({
  scope: { type: "project", projectId: ProjectId.make("p") },
  text,
  updatedAt,
  bytes: text.length,
});

describe("instructionsPatchPreview", () => {
  const patch = ["@@ -1,2 +1,2 @@", " keep", "-old", "+new", "+-dash"].join("\n");

  it("classifies each line by its marker", () => {
    expect(instructionsPatchPreview(patch, true).lines.map((line) => line.kind)).toEqual([
      "hunk",
      "context",
      "remove",
      "add",
      "add",
    ]);
  });

  it("caps a collapsed patch and counts what it hides", () => {
    expect(instructionsPatchPreview(patch, false, 2)).toMatchObject({
      lines: [{ text: "@@ -1,2 +1,2 @@" }, { text: " keep" }],
      hiddenLines: 3,
    });
    expect(instructionsPatchPreview(patch, true, 2).hiddenLines).toBe(0);
    expect(instructionsPatchPreview("", false)).toEqual({ lines: [], hiddenLines: 0 });
  });
});

describe("shownInstructionsEntry", () => {
  it("shows a save's answer until the read it was made over refreshes", () => {
    const before = entry("old", "2026-12-01T00:00:00.000Z");
    const saved = entry("", null);
    const written = { entry: saved, over: before };
    expect(shownInstructionsEntry(before, written)).toBe(saved);
    const refreshed = entry("", null);
    expect(shownInstructionsEntry(refreshed, written)).toBe(refreshed);
    expect(shownInstructionsEntry(before, null)).toBe(before);
  });
});

describe("editInstructionsDraft", () => {
  it("keeps the first base across edits and drops the draft once it matches again", () => {
    const saved = entry("a", "t1");
    const first = editInstructionsDraft(saved, undefined, "ab");
    expect(first).toEqual({ text: "ab", base: "t1" });
    const newer = entry("a", "t2");
    expect(editInstructionsDraft(newer, first, "abc")).toEqual({ text: "abc", base: "t1" });
    expect(editInstructionsDraft(saved, first, "a")).toBeUndefined();
  });
});
