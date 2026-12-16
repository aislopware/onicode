import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { assistantMarkdownBlocks } from "./assistantMarkdownBlocks";

it("numbers a reply's footnotes across its folds and lists them once after its end", () => {
  const reply = [
    "Intro[^a].",
    "",
    "<details>",
    "<summary>More</summary>",
    "",
    "Inside[^b] and[^a].",
    "",
    "</details>",
    "",
    "[^a]: Ay.",
    "",
    "[^b]: Bee.",
    "",
  ].join("\n");
  expect(assistantMarkdownBlocks(reply, mSource).blocks).toMatchObject([
    { kind: "markdown", segments: [{ markdown: "Intro¹.\n\n" }] },
    { kind: "details", summary: "More", body: "\n\nInside² and¹.\n\n" },
    { kind: "markdown", segments: [{ markdown: "\n\n---\n\n1. Ay.\n2. Bee." }] },
  ]);
});
