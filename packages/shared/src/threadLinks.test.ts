import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@onicode/contracts";
import { mSource } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { M } from "gt-i18n";

import {
  formatThreadLink,
  guessThreadLinkRef,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  threadLinkRefs,
} from "./threadLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mSource(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
    // A v3 link's ids are exact, so a thread whose id decodes once more never stands in.
    const exact = parseThreadLinkHref("oni-thread://v3/there/work%2520item")!;
    expect(threadLinkCandidates(exact, local)).toEqual([ref("there", "work%20item")]);
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("oni-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("oni-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("oni-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://github.com/aislopware/onicode")).toBeNull();
    expect(parseThreadLinkHref("oni-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("oni-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("oni-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("oni-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("oni-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<oni-thread://v2/there/t1> and [old](oni-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](oni-thread://v2/there/t1) and [Here](oni-thread://v2/local/t1)");
  });

  it.each([
    ["(", ")"],
    ['"', '"'],
    ["'", "'"],
  ])("replaces thread autolinks after a blank line in a %s...%s title", (open, close) => {
    for (const blankLine of ["\r\r", "\n\n", "\n \t\n", "\r\n\r\n"]) {
      const markdown = `[x](https://example.com ${open}a${blankLine}<oni-thread://v2/there/t1>${close})`;
      expect(replaceThreadLinks(markdown, () => "[There](oni-thread://v2/there/t1)")).toBe(
        `[x](https://example.com ${open}a${blankLine}[There](oni-thread://v2/there/t1)${close})`,
      );
    }
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<oni-thread://v2/there/t1>, <oni-thread://v2/local/t1>, [Old title](oni-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](oni-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](oni-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <oni-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });

  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <oni-thread://v2/local/t1>",
      local,
      () => "[Project] Set up API key",
    );
    const text = (node: Nodes): string =>
      "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
    const links: string[] = [];
    const visit = (node: Nodes) => {
      if (node.type === "link") links.push(text(node));
      else if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).parse(relabeled));
    expect(links).toEqual(["[Project] Set up API key"]);
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](oni-thread://v1/t1), literal `[old](oni-thread://v1/t1)`.",
      "```md",
      "<oni-thread://v2/local/t1>",
      "```",
      "After <oni-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](oni-thread://v1/t1), literal `[old](oni-thread://v1/t1)`.",
        "```md",
        "<oni-thread://v2/local/t1>",
        "```",
        "After [New](oni-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <oni-thread://v2/local/t1>",
      ">>```",
      "> > <oni-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](oni-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <oni-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](oni-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of [
      "\\``<oni-thread://v2/env-1/t1>`",
      "\\```<oni-thread://v2/env-1/t1>``",
    ]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <oni-thread://v2/local/demo>\n\nSee <oni-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <oni-thread://v2/local/demo>\n\nSee [New](oni-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<oni-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<oni-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <oni-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <oni-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <oni-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](oni-thread://v2/local/prose)",
    );
    for (const eol of ["\n", "\r\n", "\r"]) {
      const unclosed = `Open \`tick${eol}${eol}See <oni-thread://v2/local/t1> \``;
      expect(threadLinkRefs(unclosed, local)).toEqual([ref("local", "t1")]);
      const closed = `Open \`tick${eol}See <oni-thread://v2/local/t1> \``;
      expect(threadLinkRefs(closed, local)).toEqual([]);
    }
    // Code spans and autolinks bind tighter than link brackets.
    for (const literal of [
      "See [label `](oni-thread://v2/local/t1)`",
      "[see <https://example.com/a](oni-thread://v2/local/t1)>",
    ]) {
      expect(relabelThreadLinks(literal, local, () => "New")).toBe(literal);
    }
    expect(
      relabelThreadLinks(
        "Note [x `a](b)` see <oni-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](oni-thread://v2/local/t1) in `src/app.ts`");
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<oni-thread://v2/there/t1> [a](oni-thread://v1/t%3A2) `<oni-thread://v2/code/onicode>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
    expect(
      threadLinkRefs("<oni-thread://v3/team%2Fa/b> <oni-thread://v3/team/a%2Fb>", local),
    ).toEqual([ref("team/a", "b"), ref("team", "a/b")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(
      threadLinkRefs("<oni-thread://v2/local/t1> [a](oni-thread://v2/there/t2)", local),
    ).toEqual([ref("local", "t1"), ref("there", "t2")]);
  });

  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](oni-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<oni-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });

  it("keeps a title's pipes and dollar signs literal in a table cell with math on", () => {
    const title = "Audit | Fix $x + 1$ bug";
    const link = formatThreadLink(ref("there", "t1"), title);
    const table = parseMarkdownWithMath(`| Thread | Status |\n| --- | --- |\n| ${link} | done |`);
    expect(table.children[0]).toMatchObject({
      type: "table",
      children: [
        {},
        {
          children: [
            { children: [{ type: "link", children: [{ type: "text", value: title }] }] },
            { children: [{ type: "text", value: "done" }] },
          ],
        },
      ],
    });
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
  });

  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<oni-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });

  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](oni-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });

  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](oni-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](oni-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](oni-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](oni-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](oni-thread://v2/there/t1)", local, title)).toBe(
      "[first second](oni-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](oni-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](oni-thread://v2/there/t1)",
    );
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<oni-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
    // Older clients read no v3, so only an environment a v2 link cannot name is written in it.
    expect(formatThreadLink(ref("env-1", "work item"))).toBe("<oni-thread://v2/env-1/work%20item>");
    const slashed = ref("team/a b", "t:1");
    expect(formatThreadLink(slashed)).toBe("<oni-thread://v3/team%2Fa%20b/t%3A1>");
    expect(parseThreadLinkHref("oni-thread://v3/team%2Fa%20b/t%3A1")).toEqual({
      ...slashed,
      exact: true,
    });
  });

  it("reads either thread route on an app origin, and nothing else there", () => {
    const origins = ["https://onicode.example.com:8443"];
    const thread = { environmentId: "env-1", threadId: "thread-1", exact: true };
    for (const path of ["/threads/env-1/thread-1", "/env-1/thread-1"]) {
      expect(parseThreadLinkHref(`https://onicode.example.com:8443${path}`, origins)).toEqual(
        thread,
      );
      expect(parseThreadLinkHref(`https://onicode.example.com:8443${path}`)).toBeNull();
      expect(parseThreadLinkHref(`https://onicode.example.com:9443${path}`, origins)).toBeNull();
      expect(
        parseThreadLinkHref(`https://onicode.example.com:8443${path}?x=1`, origins),
      ).toBeNull();
    }
    for (const path of [
      "/api/environment",
      "/settings/about",
      "/draft/draft-1",
      "/remote-desktop/env-1",
      "/a/b/c",
    ]) {
      expect(parseThreadLinkHref(`https://onicode.example.com:8443${path}`, origins)).toBeNull();
    }
  });

  it("leaves a thread link that is escaped or inside another link as written", () => {
    const autolink = "<oni-thread://v2/there/t1>";
    const relabeled = "[There](oni-thread://v2/there/t1)";
    const title = titlesIn({ there: { t1: "There" } });
    for (const [markdown, expected] of [
      [`[ ${autolink} ](https://example.com)`],
      [`[${autolink}](<https://example.com/a b> "Title")`],
      [`[${autolink}]( https://example.com "Example")`],
      [`[${autolink}](\n<https://example.com>)`],
      [`[${autolink}](<> "two words")`],
      [`[${autolink}]( "two words")`, `[${relabeled}]( "two words")`],
      [`[${autolink}](<https://example.com/a\\>b>)`],
      [
        `[${autolink}]( https://example.com/a(b(c))) ${autolink}`,
        `[${autolink}]( https://example.com/a(b(c))) ${relabeled}`,
      ],
      [
        `[${autolink}](https://example.com/a\\(b) ${autolink}`,
        `[${autolink}](https://example.com/a\\(b) ${relabeled}`,
      ],
      [
        `[${autolink}](https://example.com/a(b ${autolink})`,
        `[${relabeled}](https://example.com/a(b ${relabeled})`,
      ],
      [
        `[${autolink}]( https://example.com) ${autolink}`,
        `[${autolink}]( https://example.com) ${relabeled}`,
      ],
      [`[${autolink}](oni-thread://v2/local/id "Title")`],
      [`[a](https://example.com/x_(y)) ${autolink}`, `[a](https://example.com/x_(y)) ${relabeled}`],
      [`(${autolink}) **${autolink}**`, `(${relabeled}) **${relabeled}**`],
      [`[[[ [old](oni-thread://v2/there/t1)`, `[[[ ${relabeled}`],
      [`\\\\[old](oni-thread://v2/there/t1)`, `\\\\${relabeled}`],
      [`\\\\\\\\[old](oni-thread://v2/there/t1)`, `\\\\\\\\${relabeled}`],
      [`\\[old](oni-thread://v2/there/t1) \\${autolink}`],
      [`\\[ ${autolink} ](https://example.com)`, `\\[ ${relabeled} ](https://example.com)`],
    ] as const) {
      expect(relabelThreadLinks(markdown, local, title)).toBe(expected ?? markdown);
      expect(threadLinkRefs(markdown, local)).toEqual(
        expected === undefined ? [] : [ref("there", "t1")],
      );
    }
  });

  it("rewrites a thread link after many unclosed website links", () => {
    const openers = "[x](".repeat(50_000);
    expect(replaceThreadLinks(`${openers} <oni-thread://v2/local/prose>`, () => "linked")).toBe(
      `${openers} linked`,
    );
  });
});
