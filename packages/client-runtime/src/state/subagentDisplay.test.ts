import { describe, expect, it } from "vite-plus/test";

import {
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("cuts long previews without splitting a grapheme", () => {
    const preview = (prefix: string, grapheme: string) =>
      subagentDetailPreview({
        status: "running",
        progress: `${prefix}${grapheme}${"x".repeat(9)}`,
      });
    expect(preview("a".repeat(278), "🇺🇸")).toBe(`${"a".repeat(278)}…`);
    expect(preview("a".repeat(276), "👩‍💻")).toBe(`${"a".repeat(276)}…`);
    expect(preview("a".repeat(279), "e\u0301")).toBe(`${"a".repeat(279)}…`);
  });
});

describe("subagent card text", () => {
  it("drops Markdown syntax and keeps the words", () => {
    const result =
      "Summary.\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`\n- see [docs](https://a.dev)";
    const text = "Summary. Follow-up Result: fixed all of snake_case see docs";
    expect(subagentCardDetail(result)).toBe(text);
    expect(subagentCardPreview({ status: "completed", result })).toBe(text);
    expect(subagentCardPreview({ status: "running", progress: "_Reading_ files" })).toBe(
      "Reading files",
    );
  });

  it("keeps characters that are not Markdown syntax", () => {
    for (const literal of [
      "The parser treats # as a comment marker.",
      "Issue #12: 2 * 3 * 4 = 24 and a*b*c",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Renamed my_var_name in __init__.py and _private_ones",
    ]) {
      expect(subagentCardDetail(literal)).toBe(literal);
      expect(subagentCardPreview({ status: "completed", result: literal })).toBe(literal);
    }
    expect(subagentCardDetail("**Added** `__init__.py` under `src/**/*.ts`")).toBe(
      "Added __init__.py under src/**/*.ts",
    );
  });

  it("hides the placeholder a child task ends with", () => {
    const result = "Child task ended with status completed";
    expect(subagentCardDetail(result)).toBeNull();
    expect(subagentCardDetail(`  ${result}`)).toBeNull();
    expect(subagentCardDetail(`**${result}**`)).toBeNull();
    expect(subagentCardPreview({ status: "completed", result })).toBeNull();
    expect(
      subagentCardPreview({ status: "completed", result: `**${result}**`, progress: "Reading" }),
    ).toBeNull();
  });

  it("reads the fallback field lazily in subagentCardPreview", () => {
    let resultReads = 0;
    expect(
      subagentCardPreview({
        status: "running",
        progress: "**Reading** files",
        get result() {
          resultReads += 1;
          return "Settled result";
        },
      }),
    ).toBe("Reading files");
    expect(resultReads).toBe(0);

    let progressReads = 0;
    expect(
      subagentCardPreview({
        status: "completed",
        result: "## Done\nFixed it",
        get progress() {
          progressReads += 1;
          return "Earlier progress";
        },
      }),
    ).toBe("Done Fixed it");
    expect(progressReads).toBe(0);

    expect(
      subagentCardPreview({
        status: "completed",
        result: "Child task ended with status completed",
        get progress() {
          progressReads += 1;
          return "Earlier progress";
        },
      }),
    ).toBeNull();
    expect(progressReads).toBe(0);

    expect(
      subagentCardPreview({
        status: "completed",
        result: "  \n-   \n",
        get progress() {
          progressReads += 1;
          return "**Last** step";
        },
      }),
    ).toBe("Last step");
    expect(progressReads).toBe(1);
  });

  it("bounds Markdown stripping safely without splitting graphemes or losing prefix formatting", () => {
    const longPrefixLink = `[View report](https://example.com/${"p".repeat(120)}) **Ready** ${"x".repeat(5_000)}`;
    expect(subagentCardPreview({ status: "running", progress: longPrefixLink })).toBe(
      `View report Ready ${"x".repeat(262)}…`,
    );

    const leadingWhitespace = `${"\n  ".repeat(1_500)}**Done**`;
    expect(subagentCardPreview({ status: "completed", result: leadingWhitespace })).toBe("Done");
    expect(subagentCardDetail(leadingWhitespace)).toBe("Done");
    expect(subagentCardPreview({ status: "completed", result: "``   hello" })).toBe("hello");

    const flagAtBound = `${"a".repeat(2_047)}🇺🇸${"z".repeat(100)}`;
    expect(subagentCardDetail(flagAtBound)).toBe("a".repeat(2_047));
    const zwjAtBound = `${"a".repeat(2_045)}👩‍💻${"z".repeat(100)}`;
    expect(subagentCardDetail(zwjAtBound)).toBe("a".repeat(2_045));
    const combiningCluster = `a${"\u0301".repeat(5_000)}`;
    expect(subagentCardDetail(combiningCluster)).toBe(`a${"\u0301".repeat(2_047)}`);
  });

  it("handles bold and italic edge cases linearly including pathological unclosed delimiters", () => {
    expect(subagentCardDetail("***triple*** and **nested *italic* bold**")).toBe(
      "triple and nested italic bold",
    );
    expect(subagentCardDetail("**a**b** and **a ***b***")).toBe("a**b and **a b");
    expect(subagentCardDetail("**a ***b** c***")).toBe("a ***b c***");
    expect(subagentCardDetail("***a**")).toBe("***a**");
    expect(subagentCardDetail("**a***")).toBe("**a***");
    expect(subagentCardDetail("***a** and **a***")).toBe("a** and **a");
    expect(subagentCardDetail("**foo\nbar** and \\**escaped**")).toBe(
      "**foo bar** and \\**escaped**",
    );

    const repeatedUnclosedBold = "**a ".repeat(10_000);
    expect(subagentCardPreview({ status: "running", progress: repeatedUnclosedBold })).toBe(
      `${"**a ".repeat(70).trimEnd()}…`,
    );
    expect(subagentCardDetail(repeatedUnclosedBold)).toBe("**a ".repeat(512).trimEnd());

    const repeatedBlockedBold = "**a**b ".repeat(10_000);
    expect(subagentCardPreview({ status: "failed", result: repeatedBlockedBold })).toBe(
      `${"**a**b ".repeat(40).trimEnd()}…`,
    );
  });

  it("prefers result over progress for Antigravity idle subagents", () => {
    expect(
      subagentCardPreview({
        status: "idle",
        progress: "Still searching...",
        result: "Found the root cause.",
      }),
    ).toBe("Found the root cause.");
  });
});
