import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { highlightCode } from "../../lib/highlights";

import type { NativeReviewDiffRow } from "./nativeReviewDiffSurface";
import type { NativeReviewDiffFile } from "./nativeReviewDiffTypes";
import {
  highlightNativeReviewDiffVisibleRows,
  type NativeReviewDiffHighlightChunk,
} from "./nativeReviewDiffHighlighter";

const tokenization = vi.hoisted(() => ({
  calls: [] as string[],
  afterCall: undefined as (() => void) | undefined,
}));

vi.mock("react-native-nitro-modules", async () => {
  const { createWasmHighlightsModule } = await import("../../lib/highlights.testing");
  const module = createWasmHighlightsModule();
  return {
    NitroModules: {
      hasHybridObject: () => true,
      createHybridObject: () => ({
        tokenize(code: string, language: number) {
          tokenization.calls.push(code);
          const records = module.tokenize(code, language);
          tokenization.afterCall?.();
          return records;
        },
      }),
    },
  };
});

afterEach(() => {
  tokenization.calls = [];
  tokenization.afterCall = undefined;
});

const TYPESCRIPT_FILE: NativeReviewDiffFile = {
  id: "file-1",
  path: "example.ts",
  language: "typescript",
  additions: 0,
  deletions: 0,
};

function makeLine(
  input: Pick<NativeReviewDiffRow, "id" | "content" | "change" | "oldLineNumber" | "newLineNumber">,
): NativeReviewDiffRow {
  return {
    kind: "line",
    fileId: TYPESCRIPT_FILE.id,
    ...input,
  };
}

function makeHunk(id: string): NativeReviewDiffRow {
  return {
    kind: "hunk",
    id,
    fileId: TYPESCRIPT_FILE.id,
    text: "@@",
  };
}

function highlight(
  rows: ReadonlyArray<NativeReviewDiffRow>,
  alreadyHighlightedRowIds?: ReadonlySet<string>,
) {
  return highlightNativeReviewDiffVisibleRows({
    rows,
    files: [TYPESCRIPT_FILE],
    scheme: "dark",
    firstRowIndex: 0,
    lastRowIndex: rows.length - 1,
    overscanRows: 0,
    maxRows: 100,
    alreadyHighlightedRowIds,
  });
}

describe("highlightNativeReviewDiffVisibleRows", () => {
  it("keeps overscan within the visible files, including a file header at the viewport edge", async () => {
    const loadedFiles: string[] = [];
    const files = Array.from({ length: 14 }, (_, index) => {
      const id = `file-${index}`;
      const source = Array.from({ length: 3 }, (_, line) => `const value${line} = ${line};`);
      return {
        ...TYPESCRIPT_FILE,
        id,
        loadContents: async () => {
          loadedFiles.push(id);
          return { oldContents: "", newContents: source.join("\n") };
        },
        rows: [
          { kind: "file", id: `${id}-header`, fileId: id },
          ...source.map((content, line) => ({
            ...makeLine({
              id: `${id}-line-${line + 1}`,
              content,
              change: "add",
              oldLineNumber: null,
              newLineNumber: line + 1,
            }),
            fileId: id,
          })),
        ] satisfies NativeReviewDiffRow[],
      };
    });
    const input = {
      rows: files.flatMap((file) => file.rows),
      files,
      scheme: "dark" as const,
      firstRowIndex: 30,
      lastRowIndex: 32,
    };
    const viewport = await highlightNativeReviewDiffVisibleRows({ ...input, overscanRows: 0 });
    const visibleIds = ["file-7-line-2", "file-7-line-3"];
    expect(Object.keys(viewport.tokensByRowId)).toEqual(visibleIds);
    const overscan = await highlightNativeReviewDiffVisibleRows({
      ...input,
      overscanRows: 160,
      alreadyHighlightedRowIds: new Set(visibleIds),
    });
    expect(Object.keys(overscan.tokensByRowId).sort()).toEqual([
      "file-7-line-1",
      "file-8-line-1",
      "file-8-line-2",
      "file-8-line-3",
    ]);
    for (const tokens of Object.values({ ...viewport.tokensByRowId, ...overscan.tokensByRowId })) {
      expect(tokens.some((token) => token.color !== null)).toBe(true);
    }
    expect([...new Set(loadedFiles)].sort()).toEqual(["file-7", "file-8"]);
  });

  it("colors a file with an unusable source before a blocked neighbor's fetch", async () => {
    const lines = Array.from({ length: 6 }, (_, index) => `const value${index} = true;`);
    const rows = [
      ...lines.map((content, index) =>
        makeLine({
          id: `selected-${index}`,
          content,
          change: "add",
          oldLineNumber: null,
          newLineNumber: index + 1,
        }),
      ),
      ...lines.slice(0, 2).map((content, index) => ({
        ...makeLine({
          id: `neighbor-${index}`,
          content,
          change: "add",
          oldLineNumber: null,
          newLineNumber: index + 1,
        }),
        fileId: "neighbor",
      })),
    ];
    const selectedIds = lines.map((_, index) => `selected-${index}`);
    const patchTokens = (await highlight(rows.slice(0, lines.length))).tokensByRowId;
    for (const [name, loadContents, retryable] of [
      ["missing", async () => null, []],
      ["mismatched", async () => ({ oldContents: "", newContents: "other revision" }), []],
      ["failed", async () => Promise.reject(new Error("offline")), selectedIds],
    ] as const) {
      const neighborStarted = Promise.withResolvers<void>();
      const neighborResponse = Promise.withResolvers<null>();
      const chunks = vi.fn();
      const highlighting = highlightNativeReviewDiffVisibleRows({
        rows,
        files: [
          { ...TYPESCRIPT_FILE, loadContents },
          {
            ...TYPESCRIPT_FILE,
            id: "neighbor",
            loadContents: () => {
              neighborStarted.resolve();
              return neighborResponse.promise;
            },
          },
        ],
        scheme: "dark",
        firstRowIndex: 0,
        lastRowIndex: rows.length - 1,
        overscanRows: 0,
        onChunk: chunks,
      });
      let result: Awaited<typeof highlighting>;
      try {
        await neighborStarted.promise;
        expect(chunks, name).toHaveBeenCalledTimes(1);
        expect(chunks.mock.calls[0]![0].tokensByRowId, name).toEqual(patchTokens);
        expect(chunks.mock.calls[0]![0].retryableRowIds, name).toEqual(retryable);
      } finally {
        neighborResponse.resolve(null);
        result = await highlighting;
      }
      expect(result.retryableRowIds, name).toEqual(retryable);
      // The hook skips final rows whose tokens a chunk already delivered.
      for (const id of selectedIds) {
        expect(result.tokensByRowId[id], name).toBe(chunks.mock.calls[0]![0].tokensByRowId[id]);
      }
    }
  });

  it("tokenizes only the viewport of a large new file for its provisional colors", async () => {
    // CRLF rows, and a doc comment that opens above the viewport.
    const lines = Array.from({ length: 10_000 }, (_, index) => {
      if (index === 4_990) return "/**\r";
      if (index > 4_990 && index < 5_005) return ` * doc line ${index}\r`;
      if (index === 5_005) return " */\r";
      return `const value${index} = ${index};\r`;
    });
    const rows = lines.map((content, index) =>
      makeLine({
        id: `line-${index}`,
        content,
        change: "add",
        oldLineNumber: null,
        newLineNumber: index + 1,
      }),
    );
    const viewport = {
      rows,
      scheme: "dark" as const,
      firstRowIndex: 5_000,
      lastRowIndex: 5_019,
      overscanRows: 0,
    };
    const patchTokens = (
      await highlightNativeReviewDiffVisibleRows({ ...viewport, files: [TYPESCRIPT_FILE] })
    ).tokensByRowId;
    tokenization.calls = [];
    const response = Promise.withResolvers<{ oldContents: string; newContents: string }>();
    const provisional = Promise.withResolvers<NativeReviewDiffHighlightChunk>();
    const highlighting = highlightNativeReviewDiffVisibleRows({
      ...viewport,
      files: [{ ...TYPESCRIPT_FILE, loadContents: () => response.promise }],
      onChunk: provisional.resolve,
    });
    const tokenizedLines = () => tokenization.calls.map((code) => code.split("\n").length);
    let result: Awaited<typeof highlighting>;
    try {
      const chunk = await provisional.promise;
      expect(chunk.tokensByRowId).toEqual(patchTokens);
      expect(chunk.retryableRowIds).toEqual(Object.keys(patchTokens));
      expect(tokenizedLines()).toEqual([181]);
    } finally {
      response.resolve({ oldContents: "", newContents: lines.join("\n") });
      result = await highlighting;
    }
    expect(tokenizedLines()).toEqual([181, 10_000]);
    expect(result.retryableRowIds).toEqual([]);
    expect(Object.keys(result.tokensByRowId)).toHaveLength(20);
  });

});

// These complete sources are independent of the diff row selection below.
const OLD_SOURCE = [
  "export function render(name: string) {",
  "  const heading = `Hello ${name}",
  "Welcome to the archive.",
  "Your saved reports follow.",
  "  `;",
  "  /* Historical formatting rules:",
  "   * Keep the title and summary together.",
  "   * Preserve links in the footer.",
  "   */",
  "  return heading.trim();",
  "}",
];
const NEW_SOURCE = [
  "export function render(name: string) {",
  "  const heading = `Greetings ${name}",
  "Welcome to the workspace.",
  "Your saved reports follow.",
  "  `;",
  "  /* Current formatting rules:",
  "   * Keep the title and summary together.",
  "   * Highlight links in the footer.",
  "   */",
  "  return heading.trim();",
  "}",
];

function authoritativeTokens(source: ReadonlyArray<string>) {
  return highlightCode(source.join("\n"), "typescript", "dark");
}

function sourceRow(change: "context" | "add" | "delete", lineNumber: number) {
  return makeLine({
    id: `${change}-${lineNumber}`,
    content: (change === "delete" ? OLD_SOURCE : NEW_SOURCE)[lineNumber - 1]!,
    change,
    oldLineNumber: change === "add" ? null : lineNumber,
    newLineNumber: change === "delete" ? null : lineNumber,
  });
}

function completeDiffRows() {
  return [
    sourceRow("context", 1),
    sourceRow("delete", 2),
    sourceRow("delete", 3),
    sourceRow("add", 2),
    sourceRow("add", 3),
    sourceRow("context", 4),
    sourceRow("context", 5),
    sourceRow("delete", 6),
    sourceRow("add", 6),
    sourceRow("context", 7),
    sourceRow("delete", 8),
    sourceRow("add", 8),
    sourceRow("context", 9),
    sourceRow("context", 10),
    sourceRow("context", 11),
  ];
}

describe("source context", () => {

  it("matches full OLD/NEW source across replacement runs and shared multiline context", async () => {
    const rows = completeDiffRows();
    const oldTokens = await authoritativeTokens(OLD_SOURCE);
    const newTokens = await authoritativeTokens(NEW_SOURCE);
    const result = await highlightNativeReviewDiffVisibleRows({
      rows,
      files: [TYPESCRIPT_FILE],
      scheme: "dark",
      firstRowIndex: 0,
      lastRowIndex: rows.length - 1,
      overscanRows: 0,
    });
    for (const row of rows) {
      const expected =
        row.change === "delete"
          ? oldTokens[row.oldLineNumber! - 1]
          : newTokens[row.newLineNumber! - 1];
      expect(result.tokensByRowId[row.id], row.id).toEqual(expected);
    }
  });

});

it("reuses full native records across viewport and theme changes and evicts old entries", async () => {
  const sources = Array.from({ length: 9 }, (_, i) => ({
    oldContents: "",
    newContents: `/* ${i}\ninside\n*/\nconst tail = 2;`,
  }));
  const rows = [
    makeLine({
      id: "body",
      content: "inside",
      change: "add",
      oldLineNumber: null,
      newLineNumber: 2,
    }),
    makeLine({
      id: "tail",
      content: "const tail = 2;",
      change: "add",
      oldLineNumber: null,
      newLineNumber: 4,
    }),
  ];
  const input = {
    rows,
    scheme: "dark" as const,
    firstRowIndex: 0,
    lastRowIndex: 0,
    overscanRows: 0,
  };
  const files = [{ ...TYPESCRIPT_FILE, loadContents: async () => sources[0]! }];
  const initial = await highlightNativeReviewDiffVisibleRows({ ...input, files });
  const moved = await highlightNativeReviewDiffVisibleRows({
    ...input,
    files,
    firstRowIndex: 1,
    lastRowIndex: 1,
  });
  await highlightNativeReviewDiffVisibleRows({ ...input, files, scheme: "light" });
  expect(tokenization.calls).toEqual([sources[0]!.newContents]);
  expect(initial.tokensByRowId.body).toEqual(
    highlightCode(sources[0]!.newContents, "typescript", "dark")[1],
  );
  expect(moved.tokensByRowId.tail).toEqual(
    highlightCode(sources[0]!.newContents, "typescript", "dark")[3],
  );
  tokenization.calls = [];
  for (const source of sources.slice(1)) {
    await highlightNativeReviewDiffVisibleRows({
      ...input,
      files: [{ ...TYPESCRIPT_FILE, loadContents: async () => source }],
    });
  }
  await highlightNativeReviewDiffVisibleRows({ ...input, files });
  expect(tokenization.calls).toHaveLength(9);
  expect(tokenization.calls.at(-1)).toBe(sources[0]!.newContents);
});

it("does not tokenize or publish a source that arrives after cancellation", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ oldContents: string; newContents: string }>();
  const chunks = vi.fn();
  const work = highlightNativeReviewDiffVisibleRows({
    rows: [sourceRow("add", 3)],
    files: [
      {
        ...TYPESCRIPT_FILE,
        loadContents: () => {
          started.resolve();
          return response.promise;
        },
      },
    ],
    scheme: "dark",
    firstRowIndex: 0,
    lastRowIndex: 0,
    signal: controller.signal,
    onChunk: chunks,
  });
  await started.promise;
  controller.abort();
  response.resolve({ oldContents: "", newContents: NEW_SOURCE.join("\n") });
  expect((await work).rowCount).toBe(0);
  expect(tokenization.calls).toEqual([]);
  expect(chunks).not.toHaveBeenCalled();
});
