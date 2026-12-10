import { displayedPlanMarkdown } from "@onicode/shared/proposedPlanText";
import { describe, expect, it } from "vite-plus/test";

import { buildCollapsedProposedPlanPreviewMarkdown } from "./proposedPlan";

const preview = (plan: string, maxLines: number) =>
  buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown(plan), { maxLines });

describe("buildCollapsedProposedPlanPreviewMarkdown", () => {
  it.each(["node smoke-check.mjs", "[0]: <>"])(
    "keeps an exact-fit preview with %s in the code example",
    (example) => {
      const body = Array.from({ length: 7 }, (_, index) => `Step ${index + 1}`).join("\n");
      const plan = ["```sh", example, "```", "", "# Release plan", "", body].join("\n");
      const displayed = displayedPlanMarkdown(plan).markdown;
      expect(preview(plan, 10)).toBe(displayed);
      expect(preview(`${plan}\nAnother step`, 10)).toBe(`${displayed}\n\n...`);
    },
  );

  it("closes a code block the preview cuts through, so the ellipsis stays outside it", () => {
    const plan = [
      "- Step",
      "  ```ts",
      "  const a = 1;",
      "  const b = 2;",
      "  ```",
      "",
      "Done.",
    ].join("\n");
    expect(preview(plan, 3)).toBe(
      ["- Step", "  ```ts", "  const a = 1;", "  ```", "", "..."].join("\n"),
    );
  });

  it("falls back to the title as authored, since the preview renders Markdown", () => {
    expect(buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown("# Fix \\*.ts\n"))).toBe(
      "Fix \\*.ts",
    );
    expect(
      buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown("Foo\\\nBar\n===\n")),
    ).toBe("Foo Bar");
  });

  it("shows the unavailable placeholder when the only heading decodes to whitespace", () => {
    expect(buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown("# &#32;\n"))).toBe(
      "Plan preview unavailable.",
    );
    expect(buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown("# &nbsp;\n"))).toBe(
      "Plan preview unavailable.",
    );
    expect(buildCollapsedProposedPlanPreviewMarkdown(displayedPlanMarkdown("&#32;\n===\n"))).toBe(
      "Plan preview unavailable.",
    );
  });
});
