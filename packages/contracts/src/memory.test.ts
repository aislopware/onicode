import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MemoryScopeSummary,
  MemorySetConsolidationResult,
  MemoryTidyInput,
} from "./memory.ts";

describe("memory contracts", () => {
  it("preserves the 25 KB / 200 line hard cap constants", () => {
    expect(MEMORY_INDEX_MAX_BYTES).toBe(25 * 1024);
    expect(MEMORY_INDEX_MAX_LINES).toBe(200);
  });

  it("decodes MemoryScopeSummary with and without optional tidySuggestion", () => {
    const decode = Schema.decodeUnknownSync(MemoryScopeSummary);
    const base = {
      scope: "repo:github.com/acme/app",
      label: "acme/app",
      notes: [],
      deleted: [],
    };
    const withoutSuggestion = decode(base);
    expect(withoutSuggestion.tidySuggestion).toBeUndefined();

    const withSuggestion = decode({
      ...base,
      tidySuggestion: { reason: "index_compacted", noteCount: 18 },
    });
    expect(withSuggestion.tidySuggestion).toEqual({
      reason: "index_compacted",
      noteCount: 18,
    });
  });

  it("decodes MemorySetConsolidationResult duplicate warnings and MemoryTidyInput dismiss", () => {
    const decodeResult = Schema.decodeUnknownSync(MemorySetConsolidationResult);
    expect(
      decodeResult({ scope: "repo:github.com/acme/app", scheduledTaskId: "task-1" })
        .duplicateWarnings,
    ).toBeUndefined();
    const withWarnings = decodeResult({
      scope: "repo:github.com/acme/app",
      scheduledTaskId: "task-1",
      duplicateWarnings: [
        {
          ownerMemberId: "member-2",
          ownerLabel: "Mac Studio",
          taskId: "remote-task-1",
          title: "Consolidate memory",
          repoScopeKey: "github.com/acme/app",
          warning:
            'Memory consolidation for github.com/acme/app is already enabled on Mac Studio ("Consolidate memory").',
        },
      ],
    });
    expect(withWarnings.duplicateWarnings).toHaveLength(1);

    const decodeTidy = Schema.decodeUnknownSync(MemoryTidyInput);
    expect(decodeTidy({ projectId: "project-1" }).dismiss).toBeUndefined();
    expect(decodeTidy({ projectId: "project-1", dismiss: true }).dismiss).toBe(true);
  });
});
