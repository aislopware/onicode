import { InstructionsError } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  diffNewInstructionLines,
  initialInstructionsEditorState,
  instructionsDraftStatus,
  instructionsSaveFailure,
  observeInstructionsEntry,
  savedInstructionsEditorState,
} from "./InstructionsEditor.logic.ts";

describe("instructionsDraftStatus", () => {
  it.each([
    [
      "unchanged",
      "Be brief.",
      "Be brief.",
      100,
      { dirty: false, oversized: false, removes: false },
    ],
    ["edited", "Be brief!", "Be brief.", 100, { dirty: true, oversized: false, removes: false }],
    ["at the limit", "abcd", "", 4, { dirty: true, oversized: false, removes: false }],
    ["over the limit", "abcde", "", 4, { dirty: true, oversized: true, removes: false }],
    ["cleared", "", "Be brief.", 100, { dirty: true, oversized: false, removes: true }],
    ["whitespace only", " \n ", "Be brief.", 100, { dirty: true, oversized: false, removes: true }],
    ["empty with nothing saved", "", "", 100, { dirty: false, oversized: false, removes: false }],
  ] as const)("%s", (_name, draft, saved, warnBytes, expected) => {
    expect(instructionsDraftStatus(draft, saved, warnBytes)).toMatchObject(expected);
  });

  it("counts UTF-8 bytes, not characters", () => {
    const status = instructionsDraftStatus("日本", "", 5);
    expect(status.bytes).toBe(6);
    expect(status.oversized).toBe(true);
  });
});

describe("instructionsSaveFailure", () => {
  it("reads the server's reasons", () => {
    expect(
      instructionsSaveFailure(new InstructionsError({ reason: "conflict", message: "stale" })),
    ).toEqual({ kind: "conflict" });
    expect(
      instructionsSaveFailure(new InstructionsError({ reason: "project_not_found", message: "x" })),
    ).toEqual({ kind: "project-missing" });
    expect(
      instructionsSaveFailure(new InstructionsError({ reason: "store_failed", message: "disk" })),
    ).toEqual({ kind: "failed", message: "disk" });
  });

  it("keeps other failures' messages", () => {
    expect(instructionsSaveFailure(new Error("offline"))).toEqual({
      kind: "failed",
      message: "offline",
    });
    expect(instructionsSaveFailure("nope")).toEqual({ kind: "failed", message: null });
  });
});

describe("instructions editor state", () => {
  const first = { text: "Be brief.", updatedAt: "2026-12-01T00:00:00.000Z" };
  const second = { text: "Be terse.", updatedAt: "2026-12-02T00:00:00.000Z" };

  it("adopts a newer save while the draft is untouched", () => {
    const state = initialInstructionsEditorState(first);
    expect(observeInstructionsEntry(state, first)).toBe(state);
    expect(observeInstructionsEntry(state, second)).toEqual(initialInstructionsEditorState(second));
  });

  it("keeps an edited draft and its base, flagged as changed elsewhere until it is reverted", () => {
    const edited = { ...initialInstructionsEditorState(first), draft: "Mine." };
    const next = observeInstructionsEntry(edited, second);
    expect(next.draft).toBe("Mine.");
    expect(next.base).toEqual(first);
    expect(next.changedElsewhere).toBe(true);
    expect(observeInstructionsEntry(next, second)).toBe(next);
    expect(observeInstructionsEntry({ ...next, draft: first.text }, second)).toEqual(
      initialInstructionsEditorState(second),
    );
  });

  it("does not fall back to the read it saved over while that read refreshes", () => {
    const sent = "  Be terse.  ";
    const saving = { ...initialInstructionsEditorState(first), draft: sent };
    const saved = savedInstructionsEditorState(saving, sent, second);
    expect(saved.draft).toBe(second.text);
    expect(observeInstructionsEntry(saved, first)).toBe(saved);
    expect(observeInstructionsEntry(saved, second)).toEqual({
      ...saved,
      observedUpdatedAt: second.updatedAt,
    });
  });

  it("keeps text typed while a save was in flight", () => {
    const saving = { ...initialInstructionsEditorState(first), draft: "Typed more." };
    const saved = savedInstructionsEditorState(saving, "Typed", second);
    expect(saved.draft).toBe("Typed more.");
    expect(saved.base).toEqual(second);
  });
});

describe("diffNewInstructionLines", () => {
  it("deduplicates existing blocks while keeping fenced code blocks balanced", () => {
    const peer = [
      "Use strict TypeScript",
      "",
      "```ts\nconst x = 1;\n```",
      "",
      "```ts\nconst y = 2;\n```",
    ].join("\n");
    const shared = "Use strict TypeScript\n\n```ts\nconst x = 1;\n```\n";
    const result = diffNewInstructionLines(peer, shared);
    expect(result.newLines).toEqual(["```ts\nconst y = 2;\n```"]);
    expect(result.mergedSharedText).toBe(
      "Use strict TypeScript\n\n```ts\nconst x = 1;\n```\n\n```ts\nconst y = 2;\n```\n",
    );
  });

  it("returns unchanged shared text when peer has no new blocks", () => {
    const result = diffNewInstructionLines("Line A\n", "Line A\n");
    expect(result.newLines).toEqual([]);
    expect(result.mergedSharedText).toBe("Line A\n");
  });
});
