import { describe, expect, it } from "vite-plus/test";

import { parseInstructionSections, splitInstructionsBySelection } from "./shareSections.ts";

describe("shareSections", () => {
  it("parses preamble + headings and auto-unticks machine-specific sections", () => {
    const markdown = [
      "Always write crisp Vietnamese summaries.",
      "",
      "## Style",
      "Prefer Effect services.",
      "",
      "## Local Mac setup",
      "Use /opt/homebrew/bin/rg and ssh mac-mini.ts.net (100.64.0.1).",
      "",
      "## ",
      "Untitled body.",
    ].join("\r\n");

    const sections = parseInstructionSections(markdown);
    expect(sections).toHaveLength(4);
    expect(sections[0]).toMatchObject({
      heading: "Introduction",
      isPreamble: true,
      defaultSelected: true,
      machineSpecificReasons: [],
    });
    expect(sections[1]).toMatchObject({
      heading: "Style",
      isPreamble: false,
      defaultSelected: true,
      machineSpecificReasons: [],
    });
    expect(sections[2]).toMatchObject({
      heading: "Local Mac setup",
      defaultSelected: false,
      machineSpecificReasons: ["hostname", "IP address", "ssh", "local path"],
    });
    expect(sections[3]).toMatchObject({
      heading: "Untitled section",
      defaultSelected: true,
    });
  });

  it("moves selected sections into shared text and trims local text without duplication", () => {
    const sections = parseInstructionSections(
      "Shared intro.\n\n## Coding\nUse strict types.\n\n## Host\nConnect via ssh host-a.",
    );
    const selectedIds = new Set(
      sections.filter((section) => section.defaultSelected).map((section) => section.id),
    );
    const result = splitInstructionsBySelection({
      sections,
      selectedIds,
      existingSharedText: "Existing shared guidance.",
    });

    expect(result.movedCount).toBe(2);
    expect(result.nextSharedText).toBe(
      "Existing shared guidance.\n\nShared intro.\n\n## Coding\nUse strict types.",
    );
    expect(result.nextLocalText).toBe("## Host\nConnect via ssh host-a.");
  });
});
