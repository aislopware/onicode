import { expect, it } from "vite-plus/test";
import { collectMobileAssistantTextSelectors } from "./assistantCitationSelection";
import {
  findAssistantCitationText,
  serializeAssistantCitation,
  expandAssistantCitationsForProvider,
} from "@onicode/shared/assistantCitations";
import { EnvironmentId, ThreadId, MessageId } from "@onicode/contracts";

it("offers distinct source choices within a block and maps recursive folds without merging occurrences", () => {
  const paragraph = `${"x".repeat(40)}**quote**${"x".repeat(40)}`;
  const markdown = `${paragraph}\n\n<details><summary>Outer</summary>\n\n<details><summary>Inner</summary>\n\n${paragraph}\n\n</details>\n\n</details>`;
  const [first] = collectMobileAssistantTextSelectors(markdown, "0:0", "quote", false, "ios");
  const [second] = collectMobileAssistantTextSelectors(markdown, "1/1/0:0", "quote", false, "ios");
  expect([first?.index, first?.count, second?.index, second?.count]).toEqual([0, 2, 1, 2]);
  const rendered = `${"x".repeat(40)}quote${"x".repeat(40)} ${"x".repeat(40)}quote${"x".repeat(40)}`;
  expect(second?.selector.start).toBe(rendered.lastIndexOf("quote"));
  // Identical context on both sides stays ambiguous rather than guessing.
  expect(findAssistantCitationText(rendered, second!.selector)).toBeNull();
  const markers = [first!, second!].map(({ selector }) =>
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("assistant"),
      ...selector,
    }),
  );
  expect(markers[0]).not.toBe(markers[1]);
  expect(expandAssistantCitationsForProvider(markers.join(" "))).toContain(
    '"id": "assistant-quote-2"',
  );
  const [reference] = collectMobileAssistantTextSelectors(
    "before [label][id] after\n\n<details><summary>More</summary>\n\n[id]: https://example.com\n\n</details>",
    "0:0",
    "before label after",
    false,
    "ios",
  );
  expect(reference?.selector.text).toBe("before label after");
  // Footnotes number across the reply and list after its last fold, as they render.
  const footnoted =
    "Intro[^a] text\n\n<details><summary>More</summary>\n\nInside\n\n</details>\n\n[^a]: Ay note.";
  const [marker] = collectMobileAssistantTextSelectors(footnoted, "0:0", "Intro¹", false, "ios");
  const [note] = collectMobileAssistantTextSelectors(footnoted, "2:0", "Ay note", false, "ios");
  expect([marker?.selector.text, note?.selector.text]).toEqual(["Intro¹", "Ay note"]);
  const sameBlock = collectMobileAssistantTextSelectors(
    "first **quote** then **quote** last",
    "0:0",
    "quote",
    false,
    "ios",
  );
  expect(sameBlock[1]?.selector.start).toBe(17);
  expect(sameBlock[1]?.selector.prefix).toBe("first quote then ");
  const [leadingSpace] = collectMobileAssistantTextSelectors(
    "x\n\n<details><summary>More</summary>\n\n` quote`\n\n</details>",
    "1/0:0",
    "quote",
    false,
    "ios",
  );
  expect(leadingSpace?.selector.start).toBe(2);
  expect(leadingSpace?.count).toBe(1);
  // Text before a fold and text inside it never form one selection.
  const [folded] = collectMobileAssistantTextSelectors(
    "Run the\n\n<details><summary>More</summary>\n\ntests now and the tests again\n\n</details>",
    "1/0:0",
    "the tests",
    false,
    "ios",
  );
  expect([folded?.index, folded?.count]).toEqual([0, 1]);
  const codeChoices = collectMobileAssistantTextSelectors(
    "quote\n\n```text\nquote\n```\n\nquote",
    "0:0",
    "quote",
    false,
    "ios",
  );
  expect(codeChoices.map((choice) => [choice.index, choice.count])).toEqual([
    [0, 3],
    [1, 3],
    [2, 3],
  ]);
  for (const { source, path } of [
    { source: "![before](image.png)\n\nquote quote\n\n![after](image.png)", path: "0:0" },
    {
      source: 'quote\n\n```mermaid\nflowchart TD\nA["quote"]\n```\n\nquote',
      path: "0:0",
    },
    {
      source:
        "![before](image.png)\n\n<details><summary>More</summary>\n\nquote quote\n\n</details>\n\n![after](image.png)",
      path: "1/0:0",
    },
  ]) {
    const selectors = collectMobileAssistantTextSelectors(source, path, "quote", false, "ios");
    expect(selectors).toHaveLength(2);
    for (const [index, { selector }] of selectors.entries()) {
      expect(findAssistantCitationText("quote quote", selector)).toEqual({
        start: index * 6,
        end: index * 6 + 5,
      });
    }
  }
});

it("cites formulas as the literal text shown when math rendering is off", () => {
  const [inline] = collectMobileAssistantTextSelectors(
    "Before $x$ after",
    "0:0",
    "Before $x$ after",
    false,
    "ios",
  );
  expect(findAssistantCitationText("Before $x$ after", inline!.selector)).toEqual({
    start: 0,
    end: 16,
  });
  const [escaped] = collectMobileAssistantTextSelectors(
    "Before \\(x\\) after",
    "0:0",
    "after",
    false,
    "ios",
  );
  expect(escaped?.selector.prefix).toBe("Before (x) ");
  const [display] = collectMobileAssistantTextSelectors(
    "Before\n\n$$\nx\n$$\n\nafter",
    "0:0",
    "after",
    false,
    "ios",
  );
  expect(display?.selector.prefix).toBe("Before $$ x $$ ");
  const [authored] = collectMobileAssistantTextSelectors(
    "Use \uFFFC here\n\n---",
    "0:0",
    "Use \uFFFC here",
    false,
    "ios",
  );
  expect(authored?.selector.text).toBe("Use \uFFFC here");
  const [privateUse] = collectMobileAssistantTextSelectors(
    "a \ue002 b \uFFFC c",
    "0:0",
    "\ue002 b \uFFFC",
    false,
    "ios",
  );
  expect(privateUse?.selector.text).toBe("\ue002 b \uFFFC");
  // Inline images are U+FFFC natively; iOS shows a rule as U+FFFC, Android as a space.
  for (const [source, quote, platform, web] of [
    ["- Run ![i](x.png) now", "Run \uFFFC now", "android", "Run  now"],
    ["Intro\n\n---\n\nMore", "Intro\n\uFFFC\nMore", "ios", "Intro\nMore"],
    ["Intro\n\n---\n\nMore", "Intro\n \nMore", "android", "Intro\nMore"],
  ] as const) {
    const [choice] = collectMobileAssistantTextSelectors(source, "0:0", quote, false, platform);
    expect(findAssistantCitationText(web, choice!.selector)).toEqual({
      start: 0,
      end: web.replace(/\s+/g, " ").length,
    });
  }
  // Inside a list, even an image alone in a quote stays in the text.
  expect(
    collectMobileAssistantTextSelectors(
      "- A\n  > ![i](x.png)\n- B",
      "0:0",
      "A\n\uFFFC",
      false,
      "ios",
    ).map((choice) => choice.selector.text),
  ).toEqual(["A\n"]);
});
