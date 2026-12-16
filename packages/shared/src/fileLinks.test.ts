import { describe, expect, it } from "vite-plus/test";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  fileLinkLabelParts,
  formatWorkspaceRelativePath,
  parseFileUrlHref,
  splitFilePathPosition,
  resolveMarkdownLinkPath,
  resolvePathLinkTarget,
} from "./fileLinks.ts";

describe("buildFileLinkParentSuffixByPath", () => {
  it.each([
    {
      paths: ["", "/", "index.ts", "/repo/src/index.ts"],
      suffixes: [["/repo/src/index.ts", "repo/src"]],
    },
    { paths: ["/repo/a.ts", "/repo/b.ts", "/repo/a.ts"], suffixes: [] },
    {
      paths: ["/repo/src/index.ts", "/repo/test/index.ts"],
      suffixes: [
        ["/repo/src/index.ts", "repo/src"],
        ["/repo/test/index.ts", "repo/test"],
      ],
    },
    {
      paths: ["/repo/a/src/index.ts", "/repo/b/src/index.ts"],
      suffixes: [
        ["/repo/a/src/index.ts", "a/src"],
        ["/repo/b/src/index.ts", "b/src"],
      ],
    },
    {
      paths: ["/a/pkg/src/index.ts", "/b/pkg/src/index.ts"],
      suffixes: [
        ["/a/pkg/src/index.ts", "a/pkg/src"],
        ["/b/pkg/src/index.ts", "b/pkg/src"],
      ],
    },
    {
      paths: ["src/index.ts", "/repo/src/index.ts"],
      suffixes: [
        ["src/index.ts", "src"],
        ["/repo/src/index.ts", "repo/src"],
      ],
    },
    {
      paths: ["/repo//src/index.ts", "/repo/src/index.ts"],
      suffixes: [
        ["/repo//src/index.ts", "repo/src"],
        ["/repo/src/index.ts", "repo/src"],
      ],
    },
    { paths: [String.raw`C:\repo\src\index.ts`, "C:/repo/src/index.ts"], suffixes: [] },
    {
      paths: [String.raw`C:\repo\src\index.ts`, String.raw`D:\repo\src\index.ts`],
      suffixes: [
        ["C:/repo/src/index.ts", "C:/repo/src"],
        ["D:/repo/src/index.ts", "D:/repo/src"],
      ],
    },
    {
      paths: [String.raw`\\one\share\src\index.ts`, String.raw`\\two\share\src\index.ts`],
      suffixes: [
        ["//one/share/src/index.ts", "one/share/src"],
        ["//two/share/src/index.ts", "two/share/src"],
      ],
    },
    { paths: [String.raw`/C:/repo/src\index.ts`, "/C:/repo/src/index.ts"], suffixes: [] },
    {
      paths: [String.raw`//one/share/src\index.ts`, String.raw`\\one\share\src\index.ts`],
      suffixes: [],
    },
    {
      paths: [String.raw`/repo/D:\notes/report.md`, "/repo/D:/notes/report.md"],
      suffixes: [
        [String.raw`/repo/D:\notes/report.md`, String.raw`repo/D:\notes`],
        ["/repo/D:/notes/report.md", "D:/notes"],
      ],
    },
    { paths: [String.raw`/repo/a/build\log.txt`, "/repo/b/log.txt"], suffixes: [] },
    {
      paths: ["/repo/draft/Café.md", "/repo/published/Cafe\u0301.md"],
      suffixes: [
        ["/repo/draft/Café.md", "repo/draft"],
        ["/repo/published/Cafe\u0301.md", "repo/published"],
      ],
    },
    {
      paths: ["/repo/one/Caf\u00e9/notes/Caf\u00e9.md", "/repo/two/Cafe\u0301/notes/Cafe\u0301.md"],
      suffixes: [
        ["/repo/one/Caf\u00e9/notes/Caf\u00e9.md", "one/Caf\u00e9/notes"],
        ["/repo/two/Cafe\u0301/notes/Cafe\u0301.md", "two/Caf\u00e9/notes"],
      ],
    },
  ])("preserves suffixes for $paths", ({ paths, suffixes }) => {
    expect([...buildFileLinkParentSuffixByPath(paths)]).toEqual(suffixes);
  });
});

describe("fileLinkLabelParts", () => {
  it.each([
    { file: { path: "/repo/src/app.ts" }, folder: undefined, parts: ["app.ts"] },
    { file: { path: "/repo/src/app.ts", line: 12 }, folder: "repo/src", parts: ["app.ts", "12"] },
    {
      file: { path: "/repo/L1.ts", line: 3, endLine: 40 },
      folder: undefined,
      parts: ["L1.ts", "3", "40"],
    },
    {
      file: { path: "/repo/a b.ts", line: 7, column: 9 },
      folder: undefined,
      parts: ["a b.ts", "7"],
    },
  ])("finds the name and lines in the label of $file", ({ file, folder, parts }) => {
    const label = fileLinkLabel(file, new Map(folder ? [[file.path, folder]] : []));
    expect(fileLinkLabelParts(label).map((part) => label.slice(part.start, part.end))).toEqual(
      parts,
    );
  });
});

describe("parseFileUrlHref", () => {
  it.each([
    [
      "file:///D:/Programme/onicode/OpenInPicker.tsx#L69",
      "D:/Programme/onicode/OpenInPicker.tsx",
      "#L69",
    ],
    [
      "file://server/share/workspace-image.svg",
      "\\\\server\\share\\workspace-image.svg",
      "",
      "box-node",
    ],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md", ""],
    // GNU `ls --hyperlink` names the machine's own hostname.
    ["file://box-node/var/tmp/report.txt", "/var/tmp/report.txt", "", "Box-Node"],
    ["file://1234/var/tmp/report.txt", "/var/tmp/report.txt", "", "1234"],
    ["file://böx/var/tmp/report.txt", "/var/tmp/report.txt", "", "böx"],
    ["file://server/share/report.txt", "\\\\server\\share\\report.txt", "", "09"],
    ["file://a/share/report.txt", "\\\\a\\share\\report.txt", "", "a#b"],
  ])("parses %s", (href, path, hash, localHostname?: string) => {
    expect(parseFileUrlHref(href, localHostname)).toEqual({ path, hash });
  });
});

describe("splitFilePathPosition", () => {
  it.each([
    ["src/main.ts:12:5", "", { path: "src/main.ts", line: 12, column: 5 }],
    ["src/main.ts", "#L18C2", { path: "src/main.ts", line: 18, column: 2 }],
    ["src/main.ts:3", "#L18C2", { path: "src/main.ts", line: 3 }],
    ["src/main.ts:0", "", { path: "src/main.ts" }],
    ["src/main.ts:42-64", "", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts", "#L42-L64", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts:42-42", "", { path: "src/main.ts", line: 42 }],
    ["src/main.ts", "#L12C5-L14C2", { path: "src/main.ts", line: 12, column: 5, endLine: 14 }],
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
  });
});

describe("resolveMarkdownLinkPath", () => {
  it.each([
    ["../operations/a.md", "/repo/docs/internals", "/repo/docs/operations/a.md"],
    ["./a/./b/../c/", "/repo/docs/", "/repo/docs/a/c/"],
    [String.raw`..\..\b.ts`, String.raw`C:\repo\a`, String.raw`C:\b.ts`],
    ["../x.ts", String.raw`\\server\share\a`, String.raw`\\server\share\x.ts`],
  ])("collapses %s against %s", (path, baseDir, expected) => {
    expect(resolveMarkdownLinkPath(path, baseDir)).toBe(expected);
  });

  it.each([
    // Above the root there is no folder to name, and a share's host must not change.
    ["../../../b.ts", "/repo/a", "/repo/a/../../../b.ts"],
    ["../../x.ts", String.raw`\\server\share\a`, String.raw`\\server\share\a\..\..\x.ts`],
    // Collapsed, this would read as a network path, which Windows signs in to.
    [String.raw`../\evil\share\x.txt`, "/repo", String.raw`/repo/../\evil\share\x.txt`],
  ])("leaves %s against %s uncollapsed", (path, baseDir, expected) => {
    expect(resolveMarkdownLinkPath(path, baseDir)).toBe(expected);
  });

  // An absolute or home target is not joined to anything, so a symlinked `link/..` in it
  // still reaches the filesystem.
  it.each([
    "/tmp/artifacts/link/../only.txt",
    String.raw`C:\artifacts\link\..\only.txt`,
    "~/link/../only.txt",
  ])("returns %s as written", (path) => {
    expect(resolveMarkdownLinkPath(path, "/repo/docs")).toBe(path);
  });
});

describe("resolvePathLinkTarget", () => {
  // regression: #21199 Windows terminal file links resolve against a Windows cwd
  it.each([
    [
      String.raw`src\index.ts:12:7`,
      String.raw`C:\Users\Jane Doe\project`,
      String.raw`C:\Users\Jane Doe\project\src\index.ts:12:7`,
    ],
    [
      String.raw`.\src\index.ts:12`,
      String.raw`\\server\share\project`,
      String.raw`\\server\share\project\.\src\index.ts:12`,
    ],
    ["src/index.ts:12", "/home/jane/project", "/home/jane/project/src/index.ts:12"],
    ["./reports/draft.md:2", "/home/jane/project", "/home/jane/project/reports/draft.md:2"],
    ["./note.txt", "/tmp/photos\\", "/tmp/photos\\/note.txt"],
    ["./note.txt", "/tmp/C:\\files", "/tmp/C:\\files/note.txt"],
    ["~\\note.txt", "/tmp/C:\\files", "/tmp/C:\\files/~\\note.txt"],
    ["~/notes.md:3", "/root/project", "/root/notes.md:3"],
    ["~/notes.md:3", "/rootfs/project", "~/notes.md:3"],
    // A terminal path keeps `..`: through a symlinked `link` it names a file the text does not.
    ["link/../only.txt", "/workspace", "/workspace/link/../only.txt"],
  ])("resolves %s using the connected environment cwd %s", (path, cwd, expected) => {
    expect(resolvePathLinkTarget(path, cwd)).toBe(expected);
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget("C:/Users/julius/project/src/main.ts:12", "C:\\Users\\julius\\project"),
    ).toBe("C:/Users/julius/project/src/main.ts:12");
  });

  // regression: #19627 Windows home paths match case-insensitively
  it.each([
    ["C:\\users\\alice\\project", "C:\\users\\alice\\notes.md:3"],
    ["C:/uSeRs/alice/project", "C:/uSeRs/alice\\notes.md:3"],
  ])("resolves home paths against the Windows cwd %s", (cwd, expected) => {
    expect(resolvePathLinkTarget("~/notes.md:3", cwd)).toBe(expected);
  });

  // regression: #56152 a home two levels under /home is not the folder below /home
  it("expands home paths against the host's home folder when it is known", () => {
    expect(
      resolvePathLinkTarget(
        "~/.claude/CLAUDE.md:4",
        "/home/acme/alice/code/agent",
        "/home/acme/alice",
      ),
    ).toBe("/home/acme/alice/.claude/CLAUDE.md:4");
  });
});

describe("formatWorkspaceRelativePath", () => {
  it("labels only relative paths, not Windows paths outside the workspace", () => {
    const workspaceRoot = "C:\\Users\\mike\\dev-stuff\\onicode";
    expect(
      formatWorkspaceRelativePath("C:\\Users\\mike\\.claude\\settings.json:3", workspaceRoot),
    ).toBe("C:/Users/mike/.claude/settings.json:3");
    expect(formatWorkspaceRelativePath("D:/data/report.csv", workspaceRoot)).toBe(
      "D:/data/report.csv",
    );
    expect(formatWorkspaceRelativePath("src/app.ts", workspaceRoot)).toBe("onicode/src/app.ts");
  });

  it("keeps home paths as written instead of labelling them as workspace paths", () => {
    expect(formatWorkspaceRelativePath("~/.claude/CLAUDE.md", "/workspace/onicode")).toBe(
      "~/.claude/CLAUDE.md",
    );
    expect(formatWorkspaceRelativePath("~\\.claude\\CLAUDE.md:3", "C:\\dev\\onicode")).toBe(
      "~/.claude/CLAUDE.md:3",
    );
  });

  it("keeps backslashes in POSIX file names literal", () => {
    expect(formatWorkspaceRelativePath(String.raw`/repo/back\slash.txt:4`, "/repo")).toBe(
      String.raw`repo/back\slash.txt:4`,
    );
    expect(formatWorkspaceRelativePath(String.raw`/C:/repo/src\a.ts:2`, String.raw`C:\repo`)).toBe(
      "repo/src/a.ts:2",
    );
    expect(
      formatWorkspaceRelativePath(String.raw`//server/share/repo/src\a.ts`, "//server/share/repo"),
    ).toBe("repo/src/a.ts");
  });
});
