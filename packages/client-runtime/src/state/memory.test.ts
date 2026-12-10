import {
  MemoryScopeId,
  ProjectId,
  ScheduledTaskId,
  type MemoryScopeSummary,
} from "@onicode/contracts";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAskOnicodeMemoryPrompt,
  memoryConsolidationProjectId,
  memorySavedLabel,
  memoryUndoInputs,
  partitionMemoryScopes,
  searchMemoryScopes,
  splitScopeNotes,
} from "./memory.ts";

describe("memoryUndoInputs", () => {
  it("undoes a row's saves newest first and skips refs the server would reject", () => {
    expect(
      memoryUndoInputs([
        { scope: "global", name: "first" },
        { scope: "elsewhere", name: "bad-scope" },
        { scope: "repo:github.com/acme/app", name: "second", revisionId: "r-1" },
      ]),
    ).toEqual([
      { scope: "repo:github.com/acme/app", name: "second", revisionId: "r-1" },
      { scope: "global", name: "first" },
    ]);
  });
});

describe("memoryConsolidationProjectId", () => {
  it("tidies in the checkout Settings has selected, else the repository's first", () => {
    const [a, b] = [ProjectId.make("a"), ProjectId.make("b")];
    const scope = { projectIds: [a, b] };
    expect(memoryConsolidationProjectId(scope, [b])).toBe(b);
    expect(memoryConsolidationProjectId(scope, new Set([b]))).toBe(b);
    expect(memoryConsolidationProjectId(scope, null)).toBe(a);
    expect(memoryConsolidationProjectId({}, [b])).toBeUndefined();
  });
});

describe("partitionMemoryScopes and searchMemoryScopes", () => {
  const scopes: ReadonlyArray<MemoryScopeSummary> = [
    {
      scope: MemoryScopeId.make("global"),
      label: "",
      notes: [
        {
          name: "prefs",
          type: "user",
          title: "Vietnamese replies",
          description: "Respond in Vietnamese when addressed in Vietnamese",
          writer: "agent",
          updatedAt: "2026-12-09T02:00:00.000Z",
          sizeBytes: 320,
        },
      ],
      deleted: [],
    },
    {
      scope: MemoryScopeId.make("repo:github.com/acme/app"),
      label: "acme/app",
      projectIds: [ProjectId.make("p-1")],
      notes: [
        {
          name: "bunx",
          type: "feedback",
          title: "Prefer bunx",
          description: "Use bunx over npx",
          writer: "user",
          updatedAt: "2026-12-09T03:00:00.000Z",
          sizeBytes: 512,
        },
        {
          name: "db",
          type: "project",
          title: "Staging DB",
          description: "Lives in eu-west-1",
          writer: "agent",
          updatedAt: "2026-12-09T01:00:00.000Z",
          sizeBytes: 1024,
        },
      ],
      deleted: [],
    },
    {
      scope: MemoryScopeId.make("repo:local:/old/folder"),
      label: "old-folder",
      projectIds: [],
      notes: [
        {
          name: "legacy",
          type: "reference",
          title: "Old note",
          description: "Archived service note",
          writer: "import:claude",
          updatedAt: "2026-11-01T00:00:00.000Z",
          sizeBytes: 256,
        },
      ],
      deleted: [],
    },
    {
      scope: MemoryScopeId.make("repo:local:/empty/folder"),
      label: "empty-folder",
      projectIds: [],
      notes: [],
      deleted: [],
    },
    {
      scope: MemoryScopeId.make("repo:github.com/acme/empty-active"),
      label: "acme/empty-active",
      projectIds: [ProjectId.make("p-empty")],
      notes: [],
      deleted: [],
    },
  ];

  it("partitions global, active, and non-empty unattached scopes with accurate byte totals", () => {
    const part = partitionMemoryScopes(scopes);
    expect(part.global?.totalNotes).toBe(1);
    expect(part.active.map((s) => s.scope.label)).toEqual(["acme/app"]);
    expect(part.other.map((s) => s.scope.label)).toEqual(["old-folder"]);
    expect(part.totalNotes).toBe(4);
    expect(part.totalPreferences).toBe(2);
    expect(part.totalFacts).toBe(2);
    expect(part.totalBytes).toBe(320 + 512 + 1024 + 256);
    expect(part.activeBytes).toBe(512 + 1024);
    expect(part.otherBytes).toBe(256);

    // Older servers omit sizeBytes: an empty global scope must not produce a fake "0 B" total.
    const legacy = partitionMemoryScopes([
      { scope: MemoryScopeId.make("global"), label: "", notes: [], deleted: [] },
      {
        scope: MemoryScopeId.make("repo:github.com/acme/legacy"),
        label: "acme/legacy",
        projectIds: [ProjectId.make("p-2")],
        notes: [
          {
            name: "old",
            type: "project",
            title: "Legacy note",
            description: "No byte count",
            writer: "agent",
          },
        ],
        deleted: [],
      },
    ]);
    expect(legacy.totalNotes).toBe(1);
    expect(legacy.totalBytes).toBeNull();
    expect(legacy.activeBytes).toBeNull();

    const deletedOnlyScope: MemoryScopeSummary = {
      scope: MemoryScopeId.make("repo:local:/deleted-only"),
      label: "deleted-only",
      projectIds: [],
      notes: [],
      deleted: [
        {
          name: "gone",
          type: "project",
          title: "Gone note",
          description: "Previously deleted",
          writer: "agent",
          sizeBytes: 120,
        },
      ],
    };
    expect(partitionMemoryScopes([deletedOnlyScope]).other).toEqual([]);
    expect(searchMemoryScopes([deletedOnlyScope], "deleted-only").scopes).toEqual([]);
    expect(
      searchMemoryScopes([deletedOnlyScope], "deleted-only", undefined, {
        includeEmptyActive: true,
      }).scopes,
    ).toEqual([]);
    const activeEmptyScope: MemoryScopeSummary = {
      ...deletedOnlyScope,
      projectIds: [ProjectId.make("p-1")],
    };
    expect(searchMemoryScopes([activeEmptyScope], "deleted-only").scopes).toEqual([]);
    expect(
      searchMemoryScopes([activeEmptyScope], "deleted-only", undefined, {
        includeEmptyActive: true,
      }).scopes.map((s) => s.scope.label),
    ).toEqual(["deleted-only"]);

    const scheduledUnattached = partitionMemoryScopes([
      {
        scope: MemoryScopeId.make("repo:local:/scheduled/empty"),
        label: "scheduled-empty",
        projectIds: [],
        consolidationTaskId: ScheduledTaskId.make("task-nightly"),
        notes: [],
        deleted: [],
      },
    ]);
    expect(scheduledUnattached.other.map((s) => s.scope.label)).toEqual(["scheduled-empty"]);
    expect(scheduledUnattached.nightlyTidyCount).toBe(1);
  });

  it("splits preferences and facts newest first and filters across scopes and notes", () => {
    const split = splitScopeNotes(scopes[1]!.notes);
    expect(split.preferences.map((n) => n.name)).toEqual(["bunx"]);
    expect(split.facts.map((n) => n.name)).toEqual(["db"]);

    const hits = searchMemoryScopes(scopes, "bunx");
    expect(hits.notes.map((hit) => hit.note.name)).toEqual(["bunx"]);
    expect(searchMemoryScopes(scopes, "everywhere").scopes.map((s) => s.scope.scope)).toEqual([
      "global",
    ]);
    expect(
      searchMemoryScopes(scopes, "everywhere vietnamese").notes.map((hit) => hit.note.name),
    ).toEqual(["prefs"]);
    const resolveGerman = ((entry: Parameters<M>[0]) => {
      const text = mFallback(entry);
      if (text === "Everywhere") return "Überall";
      if (text === "All projects") return "Alle Projekte";
      return text;
    }) as M;
    expect(
      searchMemoryScopes(scopes, "überall", resolveGerman).scopes.map((s) => s.scope.scope),
    ).toEqual(["global"]);
    expect(
      searchMemoryScopes(scopes, "überall vietnamese", resolveGerman).notes.map(
        (hit) => hit.note.name,
      ),
    ).toEqual(["prefs"]);
    expect(
      searchMemoryScopes(scopes, "alle projekte", resolveGerman).scopes.map((s) => s.scope.scope),
    ).toEqual(["global"]);
    expect(
      searchMemoryScopes(scopes, "everywhere", resolveGerman).scopes.map((s) => s.scope.scope),
    ).toEqual(["global"]);
    const prompt = buildAskOnicodeMemoryPrompt({
      scope: scopes[1]!,
      note: scopes[1]!.notes[0]!,
    });
    expect(prompt).toContain("`bunx`");
    expect(prompt).toContain("acme/app");
    expect(prompt).toContain('`scope: "project"`');
  });

  it("distinguishes global memory saves in the transcript chip label", () => {
    expect(memorySavedLabel(1)).toBe("Memory saved");
    expect(memorySavedLabel(2)).toBe("2 memory notes saved");
    expect(memorySavedLabel(1, undefined, 1)).toBe("Global memory saved");
    expect(memorySavedLabel(2, undefined, 2)).toBe("2 global memory notes saved");
    expect(memorySavedLabel(3, undefined, 1)).toBe("3 memory notes saved (1 global)");
  });
});
