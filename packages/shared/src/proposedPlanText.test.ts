import { expect, it } from "vite-plus/test";
import { displayedPlanMarkdown } from "./proposedPlanText.ts";

const proposedPlanTitle = (markdown: string) => displayedPlanMarkdown(markdown).title;
const stripDisplayedPlanMarkdown = (markdown: string) => displayedPlanMarkdown(markdown).markdown;

it("takes the plan title from headings outside code", () => {
  for (const [open, inner, close] of [
    ["```bash", "~~~", "```"],
    ["~~~bash", "```", "~~~"],
    ["````bash", "```", "````"],
    ["```html", "<!--", "```"],
    ["```md", "```\u00a0", "``` \t"],
    ["```md\u2028", "example", "```"],
  ]) {
    const code = `${open}\n# Back up database\n${inner}\n# Still code\n${close}\n`;
    expect(proposedPlanTitle(`${code}\n## Real Plan Title\n`)).toBe("Real Plan Title");
  }
  expect(proposedPlanTitle("```bash\n# Back up database\n")).toBeNull();
  expect(proposedPlanTitle("\t# Back up database\n\n## Real Plan Title")).toBe("Real Plan Title");
});

it("strips the displayed plan title and summary after leading blank lines", () => {
  const markdown = "\r\n# My Plan\r\n\r\n## Summary\r\n\r\nBody text";
  expect(proposedPlanTitle(markdown)).toBe("My Plan");
  expect(stripDisplayedPlanMarkdown(markdown)).toBe("Body text");
});

it("decodes Markdown escapes and character references in the title", () => {
  expect(proposedPlanTitle("# Fix \\*.ts &amp; `a\\*b` in **R&amp;D**")).toBe(
    "Fix *.ts & `a\\*b` in **R&D**",
  );
  expect(proposedPlanTitle("# &#32;")).toBeNull();
  expect(displayedPlanMarkdown("# &#32;\n")).toEqual({
    title: null,
    titleMarkdown: null,
    markdown: "",
  });
  expect(displayedPlanMarkdown("# &nbsp;\n")).toEqual({
    title: null,
    titleMarkdown: null,
    markdown: "",
  });
  expect(displayedPlanMarkdown("&#32;\n===\n")).toEqual({
    title: null,
    titleMarkdown: null,
    markdown: "",
  });
  expect(displayedPlanMarkdown("# &#32;\n\n## Real Title\n\nBody text")).toEqual({
    title: "Real Title",
    titleMarkdown: "Real Title",
    markdown: "Body text",
  });
  expect(displayedPlanMarkdown("# &nbsp;\n\n## Summary\n\nBody text")).toEqual({
    title: "Summary",
    titleMarkdown: "Summary",
    markdown: "Body text",
  });
  expect(displayedPlanMarkdown("# &#32;\n\nBody text")).toEqual({
    title: null,
    titleMarkdown: null,
    markdown: "Body text",
  });
});

it("decodes backslash hard breaks in Setext plan headings without a stray backslash", () => {
  expect(proposedPlanTitle("Foo\\\nBar\n===\n\nBody")).toBe("Foo Bar");
  expect(proposedPlanTitle("Foo \\\nBar\n===\n\nBody")).toBe("Foo Bar");
  expect(proposedPlanTitle("**Foo\\\nBar**\n===\n\nBody")).toBe("**Foo Bar**");
  expect(proposedPlanTitle("Foo  \nBar\n===\n\nBody")).toBe("Foo Bar");
  expect(displayedPlanMarkdown("Fix \\*.ts\\\n&amp; **R&amp;D**\n===\n")).toEqual({
    title: "Fix *.ts & **R&D**",
    titleMarkdown: "Fix \\*.ts &amp; **R&amp;D**",
    markdown: "",
  });
});
