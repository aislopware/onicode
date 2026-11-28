import { describe, expect, it } from "vite-plus/test";
import { buildNativeReviewDiffData } from "../review/nativeReviewDiffAdapter";
import { buildReviewParsedDiff } from "../review/reviewModel";
import {
  fileJumpHoldsThroughFilters,
  fileKeptThroughFilter,
  filterPullRequestTestFiles,
  filterPullRequestViewedFiles,
  shownPatchIndices,
  viewedFilePaths,
} from "./pullRequestFileFilters";

function patch(path: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
}

describe("mobile PR test file filter", () => {
  it("removes whole files from the native diff while retaining source order and line anchors", () => {
    const parsed = buildReviewParsedDiff(
      ["src/first.test.ts", "src/first.ts", "src/__tests__/second.ts", "src/second.ts"]
        .map(patch)
        .join("\n"),
      "pr",
    );
    const visible = filterPullRequestTestFiles(parsed, true);
    if (parsed.kind !== "files" || visible.kind !== "files") throw new Error("Expected files");
    expect(visible.files.map((file) => file.path)).toEqual(["src/first.ts", "src/second.ts"]);
    expect(visible.fileCount).toBe(2);
    expect(visible.additions).toBe(2);
    expect(visible.deletions).toBe(2);
    expect(visible.files[0]).toBe(parsed.files[1]);
    expect(visible.files[1]).toBe(parsed.files[3]);
    const allRows = buildNativeReviewDiffData(parsed).rows;
    const visibleData = buildNativeReviewDiffData(visible);
    const visibleIds = new Set(visible.files.map((file) => file.id));
    expect(visibleData.rows).toEqual(allRows.filter((row) => visibleIds.has(row.fileId ?? "")));
    expect(filterPullRequestTestFiles(parsed, false)).toBe(parsed);
    expect(parsed.files).toHaveLength(4);
  });

  it("keeps a guide's target test file visible without exposing other hidden tests", () => {
    const parsed = buildReviewParsedDiff(
      ["src/first.test.ts", "src/app.ts", "src/second.test.ts"].map(patch).join("\n"),
      "pr",
    );
    const visible = filterPullRequestTestFiles(parsed, true, "src/second.test.ts");
    if (parsed.kind !== "files" || visible.kind !== "files") throw new Error("Expected files");
    expect(visible.files.map((file) => file.path)).toEqual(["src/app.ts", "src/second.test.ts"]);
    expect(visible.files[1]).toBe(parsed.files[2]);
  });

  it("hides viewed files except those kept on screen", () => {
    const parsed = buildReviewParsedDiff(
      ["src/read.ts", "src/opened.ts", "src/drafted.ts", "src/unread.ts"].map(patch).join("\n"),
      "pr",
    );
    const paths = viewedFilePaths(
      parsed,
      (path) => path !== "src/unread.ts",
      (path) => path === "src/drafted.ts",
      "src/opened.ts",
    );
    // The file held on screen stays, but turning the filter on hides it like any other.
    expect(paths).toEqual({
      viewed: ["src/read.ts", "src/opened.ts", "src/drafted.ts"],
      hidable: ["src/read.ts", "src/opened.ts"],
      hidden: ["src/read.ts"],
    });
    const visible = filterPullRequestViewedFiles(parsed, new Set(paths.hidden));
    if (parsed.kind !== "files" || visible.kind !== "files") throw new Error("Expected files");
    expect(visible.files.map((file) => file.path)).toEqual([
      "src/opened.ts",
      "src/drafted.ts",
      "src/unread.ts",
    ]);
    expect(visible.fileCount).toBe(3);
    expect(filterPullRequestViewedFiles(parsed, new Set())).toBe(parsed);
  });

  it("holds the view on the nearest file a filter keeps, never on one it hides", () => {
    const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const viewed = new Set(["b.ts", "c.ts"]);
    const hidesViewed = (path: string) => viewed.has(path);
    expect(fileKeptThroughFilter(paths, "a.ts", hidesViewed)).toBe("a.ts");
    expect(fileKeptThroughFilter(paths, "b.ts", hidesViewed)).toBe("d.ts");
    expect(fileKeptThroughFilter(["a.ts", "b.ts", "c.ts"], "c.ts", hidesViewed)).toBe("a.ts");
    // A pull request whose only file is viewed: hiding viewed files keeps nothing on screen.
    expect(fileKeptThroughFilter(["b.ts"], "b.ts", hidesViewed)).toBeNull();
    expect(fileKeptThroughFilter(paths, "b.ts", () => false)).toBe("b.ts");
  });

  it("re-runs a file jump only when a switched filter changes the files shown", () => {
    const off = { hideTestFiles: false, hideViewedFiles: false };
    const files = {
      loaded: [{ path: "src/app.ts" }, { path: "src/app.test.ts" }],
      includePath: undefined,
      hiddenViewedPaths: [],
    };
    expect(fileJumpHoldsThroughFilters(off, off, files)).toBe(true);
    // Every viewed file stays on screen (marked here, drafted on, or the link's target).
    expect(fileJumpHoldsThroughFilters(off, { ...off, hideViewedFiles: true }, files)).toBe(true);
    expect(
      fileJumpHoldsThroughFilters(
        off,
        { ...off, hideViewedFiles: true },
        { ...files, hiddenViewedPaths: ["src/app.ts"] },
      ),
    ).toBe(false);
    expect(fileJumpHoldsThroughFilters(off, { ...off, hideTestFiles: true }, files)).toBe(false);
    // The only test file is the guide's target, which the test filter keeps.
    expect(
      fileJumpHoldsThroughFilters(
        off,
        { ...off, hideTestFiles: true },
        { ...files, includePath: "src/app.test.ts" },
      ),
    ).toBe(true);
  });

  it("uses the current path when a file is renamed out of a test directory", () => {
    const parsed = buildReviewParsedDiff(
      "diff --git a/tests/helper.ts b/src/helper.ts\nsimilarity index 100%\nrename from tests/helper.ts\nrename to src/helper.ts\n",
      "pr",
    );
    expect(filterPullRequestTestFiles(parsed, true)).toBe(parsed);
  });

  it("keeps an all-test result distinct from a missing diff and preserves truncation notices", () => {
    const parsed = buildReviewParsedDiff(patch("src/app.test.ts"), "pr");
    if (parsed.kind !== "files") throw new Error("Expected files");
    const visible = filterPullRequestTestFiles(
      { ...parsed, notice: "More files unavailable" },
      true,
    );
    expect(visible).toMatchObject({
      kind: "files",
      files: [],
      fileCount: 0,
      additions: 0,
      deletions: 0,
      notice: "More files unavailable",
    });
    const raw = { kind: "raw" as const, text: "unparsed", reason: "Unsupported", notice: null };
    expect(filterPullRequestTestFiles(raw, true)).toBe(raw);
    const empty = { kind: "empty" as const };
    expect(filterPullRequestTestFiles(empty, true)).toBe(empty);
  });

  it("loads patches for the files the review will show, skipping hidden tests", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.ts", "e.test.ts", "f.ts", "g.ts"].map(
      (path) => ({ path }),
    );
    expect(shownPatchIndices(files, true, null)).toEqual([3, 5, 6]);
    expect(shownPatchIndices(files, true, 5)).toEqual([5, 6]);
    expect(shownPatchIndices(files, true, 1)).toEqual([1]);
    expect(shownPatchIndices(files, false, null)).toEqual([0, 1, 2]);
  });
});
