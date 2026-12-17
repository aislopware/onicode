import { describe, expect, it } from "vite-plus/test";

import {
  defaultWorkspaceFileViewMode,
  fileRoutePathSegments,
  needsWorkspaceFileContents,
  resolveFileLinkPath,
  resolveMarkdownFileLinkPath,
  resolveWorkspaceRelativeFilePath,
  workspacePreviewUri,
} from "./filePath";

describe("resolveFileLinkPath", () => {
  it.each([
    ["/home/maria/project", "~/.agents/AGENTS.md", "/home/maria/.agents/AGENTS.md"],
    ["/Users/maria/project", "~/notes.md", "/Users/maria/notes.md"],
    ["C:\\Users\\maria\\project", "~\\.agents\\AGENTS.md", "C:\\Users\\maria\\.agents\\AGENTS.md"],
  ])("expands a home link from %s", (cwd, path, expected) => {
    expect(resolveFileLinkPath(cwd, path)).toBe(expected);
    expect(fileRoutePathSegments(expected).join("/")).toBe(expected);
  });

  it("resolves a ../ link above the workspace root like web, but not above /", () => {
    expect(resolveFileLinkPath("/repo/apps/web", "../../packages/shared/src/x.ts")).toBe(
      "/repo/packages/shared/src/x.ts",
    );
    expect(resolveFileLinkPath("/repo/apps/web", "../../../../x.ts")).toBeNull();
  });
});

describe("resolveMarkdownFileLinkPath", () => {
  it("collapses ../ in a link relative to the markdown file's folder", () => {
    expect(resolveMarkdownFileLinkPath("/repo", "/repo/docs/internals", "../operations/a.md")).toBe(
      "/repo/docs/operations/a.md",
    );
  });

  it("keeps an absolute link's ../ for the filesystem to resolve", () => {
    expect(
      resolveMarkdownFileLinkPath("/repo", "/repo/docs", "/tmp/artifacts/link/../only.txt"),
    ).toBe("/tmp/artifacts/link/../only.txt");
  });
});

describe("resolveWorkspaceRelativeFilePath", () => {
  it("converts absolute paths inside the workspace", () => {
    expect(
      resolveWorkspaceRelativeFilePath("/Users/julius/repo", "/Users/julius/repo/src/main.ts"),
    ).toBe("src/main.ts");
    expect(resolveWorkspaceRelativeFilePath("C:\\repo", "c:\\repo\\src\\main.ts")).toBe(
      "src/main.ts",
    );
  });

  it("rejects paths outside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "/other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "../other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "/repo/../outside.txt")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath(null, "/repo/main.ts")).toBeNull();
  });
});

describe("defaultWorkspaceFileViewMode", () => {
  it.each(["README.md", "docs/guide.mdx", "NOTES.MARKDOWN", "plan.mdown", "spec.mkd"])(
    "defaults Markdown file %s to preview",
    (relativePath) => {
      expect(defaultWorkspaceFileViewMode({ relativePath })).toBe("preview");
    },
  );

  it.each([
    ["README.md", 42],
    ["data.csv", 10],
    ["page.html", 5],
  ])("defaults %s to source when opening a specific line (%i)", (relativePath, targetLine) => {
    expect(defaultWorkspaceFileViewMode({ relativePath, targetLine })).toBe("source");
  });

  it.each(["index.html", "report.pdf", "photo.png", "clip.mp4", "voice.m4a", "book.epub", "a.csv"])(
    "keeps previewable file %s in preview by default",
    (relativePath) => {
      expect(defaultWorkspaceFileViewMode({ relativePath })).toBe("preview");
    },
  );

  it("keeps PDF files in preview even when a target line is supplied", () => {
    expect(defaultWorkspaceFileViewMode({ relativePath: "report.pdf", targetLine: 3 })).toBe(
      "preview",
    );
  });

  it.each([null, "src/index.ts", "notes.txt"])("defaults %s to source", (relativePath) => {
    expect(defaultWorkspaceFileViewMode({ relativePath })).toBe("source");
  });
});

describe("needsWorkspaceFileContents", () => {
  it("leaves media, ZIPs and EPUBs to their viewers, which download their bytes", () => {
    for (const relativePath of [
      "dist/build.zip",
      "dist/BUILD.ZIP",
      "voice.m4a",
      "clip.mp4",
      "books/guide.epub",
    ]) {
      expect(
        needsWorkspaceFileContents({ relativePath, activeMode: "source", metadataKind: "file" }),
      ).toBe(false);
    }
  });
});

describe("workspace preview revisions", () => {
  it.each([
    ["https://h/a.png?sig=1", 0, null, "https://h/a.png?sig=1"],
    ["https://h/a.png", 0, "m-2", "https://h/a.png?workspace-revision=m-2"],
    [
      "https://h/a.png?sig=1",
      3,
      "m 2",
      "https://h/a.png?sig=1&revision=3&workspace-revision=m%202",
    ],
  ])("reloads %s for retry %i and file version %s", (url, retry, fileVersion, expected) => {
    expect(workspacePreviewUri(url, { retry, fileVersion })).toBe(expected);
  });
});
