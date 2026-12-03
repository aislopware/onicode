import { describe, expect, it } from "vite-plus/test";

import {
  fileRoutePathSegments,
  isAudioPreviewFile,
  isMarkdownPreviewFile,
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

  it("does not turn an unresolved home into a workspace path", () => {
    expect(resolveFileLinkPath("/repo", "~/notes.md")).toBeNull();
    expect(resolveFileLinkPath(null, "~/notes.md")).toBeNull();
    expect(resolveFileLinkPath("/repo", "../notes.md")).toBeNull();
  });
});

describe("resolveMarkdownFileLinkPath", () => {
  it("resolves home links from home and other links from the Markdown folder", () => {
    const resolve = (path: string) =>
      resolveMarkdownFileLinkPath("/home/u/repo", "/home/u/repo/docs", path);
    expect(resolve("~/notes.md")).toBe("/home/u/notes.md");
    expect(resolve("other.md")).toBe("/home/u/repo/docs/other.md");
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

  it("recognizes home links inside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/home/maria/project", "~/project/src/main.ts")).toBe(
      "src/main.ts",
    );
    expect(
      resolveWorkspaceRelativeFilePath("/home/maria/project", "~/.agents/AGENTS.md"),
    ).toBeNull();
  });

  it("rejects paths outside the workspace", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo", "/other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "../other/main.ts")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/repo", "/repo/../outside.txt")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath(null, "/repo/main.ts")).toBeNull();
  });
});

describe("needsWorkspaceFileContents", () => {
  it("reads a text file while its metadata is still pending, but not a directory", () => {
    const input = { relativePath: "package.json", activeMode: "source" } as const;
    expect(needsWorkspaceFileContents({ ...input, metadataKind: undefined })).toBe(true);
    expect(needsWorkspaceFileContents({ ...input, metadataKind: "directory" })).toBe(false);
  });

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

describe("workspace preview classifiers", () => {
  it("recognize preview extensions and treat # and ? as literal filename characters", () => {
    for (const path of ["notes/clip#1.wav", "notes/clip?1.wav", "notes#old/clip.wav"]) {
      expect(isAudioPreviewFile(path)).toBe(true);
    }
    expect(isAudioPreviewFile("notes/speech.aiff", "ios")).toBe(true);
    expect(isAudioPreviewFile("notes/speech.aiff", "android")).toBe(false);
    expect(isAudioPreviewFile("notes/speech#1.aiff", "android")).toBe(false);
    expect(isAudioPreviewFile("notes#old/speech.aiff", "android")).toBe(false);
    expect(isAudioPreviewFile("notes/speech?1.aiff", "android")).toBe(false);
    expect(isAudioPreviewFile("notes/clip.mp3", "android")).toBe(true);
    for (const path of [
      "docs/draft#1.md",
      "docs/draft?1.md",
      "docs#old/draft.md",
      "CHANGELOG.markdown",
      "notes.MDOWN",
      "todo.mkd",
    ]) {
      expect(isMarkdownPreviewFile(path)).toBe(true);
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
