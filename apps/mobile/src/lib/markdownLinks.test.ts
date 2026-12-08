import { describe, expect, it } from "vite-plus/test";

import { markdownFileLinkParentSuffixes, resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {

  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
    ["file://server/share/src/main.ts#L42C7", "\\\\server\\share\\src\\main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });

  // regression: #8098 open agent file links in the file viewer

  it("names the folder when two file links share a filename", () => {
    const hrefs = [
      "apps/web/src/index.ts:10",
      "apps/mobile/src/index.ts",
      "README.md",
      "https://example.com/index.ts",
    ];
    const suffixes = markdownFileLinkParentSuffixes(hrefs);
    expect(hrefs.map((href) => resolveMarkdownLinkPresentation(href, suffixes))).toMatchObject([
      { label: "index.ts · web/src · L10" },
      { label: "index.ts · mobile/src" },
      { label: "README.md" },
      { kind: "external" },
    ]);
  });

});
