import { describe, expect, it } from "@effect/vitest";
import { splitMarkdown } from "@onicode/shared/markdownChunks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import { downloadText, nextMarkdownSplit, nextShownFileText } from "./fullFileText";
import { countLineBreaks } from "./largeFilePreviewRoute";
import { RENDERED_MAX_LINES } from "./largeTextProtocol";
import { MAX_SHOWN_LINE_CHARS } from "./shownText";

const encoder = new TextEncoder();

const download = (...chunks: Uint8Array[]) =>
  downloadText("http://localhost/assets/file.ts").pipe(
    Stream.runLast,
    Effect.map(Option.getOrThrow),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk.slice());
              }
              controller.close();
            },
          }),
        ),
      ),
    ),
  );

describe("downloadText", () => {
  it.effect("decodes a character split across two chunks", () =>
    Effect.gen(function* () {
      const bytes = encoder.encode("naïve €\n");
      const cut = bytes.indexOf(0xe2) + 1;
      expect((yield* download(bytes.subarray(0, cut), bytes.subarray(cut))).text).toBe("naïve €\n");
    }),
  );

  // Each would be copied as U+FFFD or shown as text, where the preview read calls it binary.
  it.effect.each([
    { name: "an invalid byte", chunks: [encoder.encode("one\n"), new Uint8Array([0xff])] },
    { name: "a cut-off last character", chunks: [encoder.encode("one\n€").subarray(0, 5)] },
    { name: "a NUL byte", chunks: [encoder.encode("one\n"), encoder.encode("t\0wo\n")] },
  ])("fails on $name", ({ chunks }) =>
    Effect.gen(function* () {
      expect((yield* Effect.exit(download(...chunks)))._tag).toBe("Failure");
    }),
  );

  // regression: it stopped there, and the plain viewer downloaded the whole file again
  it.effect("downloads the whole of a text past the lines the main thread can lay out", () =>
    Effect.gen(function* () {
      const file = yield* download(
        encoder.encode("\n".repeat(RENDERED_MAX_LINES + 5)),
        encoder.encode("\n".repeat(5)),
      );
      expect(file.text).toBe("\n".repeat(RENDERED_MAX_LINES + 10));
      expect(file.lines).toBe(RENDERED_MAX_LINES + 11);
    }),
  );

  it.effect("reads GBK split across chunks whole, and fails on other non-UTF-8 bytes", () =>
    Effect.gen(function* () {
      const read = (...chunks: Array<ArrayLike<number>>) =>
        download(...chunks.map((chunk) => Uint8Array.from(chunk)));
      expect((yield* read([0x41, 0xd6], [0xd0, 0xce, 0xc4, 0x0a])).text).toBe("A中文\n");
      expect((yield* Effect.exit(read([0x63, 0x61, 0x66, 0xe9, 0x20, 0x78])))._tag).toBe("Failure");
    }),
  );

  it.effect("keeps the signed asset URL out of spans", () =>
    Effect.gen(function* () {
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      yield* download(encoder.encode("text\n")).pipe(Effect.withTracer(tracer));
      expect(spans).toEqual([]);
    }),
  );
});

describe("nextShownFileText", () => {
  const streamed = nextShownFileText(null, { text: "a\nb\npart", lines: 3 }, false);
  const longLine = `a\n${"b".repeat(MAX_SHOWN_LINE_CHARS + 1)}\n`;
  it.each([
    {
      name: "a first swap ends at its last newline",
      previous: null,
      file: { text: "a\nb\npart", lines: 3 },
      done: false,
      expected: { text: "a\nb\n", done: false, lines: 3, longLine: false },
    },
    {
      name: "a swap that doubles the text is shown",
      previous: streamed,
      file: { text: "a\nb\nc\nd\n", lines: 5 },
      done: false,
      expected: { text: "a\nb\nc\nd\n", done: false, lines: 5, longLine: false },
    },
    {
      name: "a finished text with a long line",
      previous: streamed,
      file: { text: longLine, lines: 3 },
      done: true,
      expected: { text: longLine, done: true, lines: 3, longLine: true },
    },
    {
      name: "a finished text",
      previous: streamed,
      file: { text: "a\nb", lines: 2 },
      done: true,
      expected: { text: "a\nb", done: true, lines: 2, longLine: false },
    },
  ])("$name", ({ previous, file, done, expected }) => {
    expect(nextShownFileText(previous, file, done)).toEqual(expected);
  });

  it("keeps the shown text until a swap doubles it, or has a whole line", () => {
    expect(nextShownFileText(streamed, { text: "a\nb\nc\n", lines: 4 }, false)).toBe(streamed);
    const empty = nextShownFileText(null, { text: "no line yet", lines: 1 }, false);
    expect(nextShownFileText(empty, { text: "no line yet, still", lines: 1 }, false)).toBe(empty);
  });

  // regression: a held line reveal waited for the next doubling
  it("shows a swap that brings the line a reveal waits for before it doubles", () => {
    const swap = { text: "a\nb\nc\n", lines: 4 };
    expect(nextShownFileText(streamed, swap, false, 4)).toBe(streamed);
    expect(nextShownFileText(streamed, swap, false, 3)).toEqual({
      text: "a\nb\nc\n",
      done: false,
      lines: 4,
      longLine: false,
    });
  });

  // regression: the text went on laying out until the download stopped and started over plain
  it("keeps the shown text once a streaming swap passes the lines it can lay out", () => {
    const past = { text: "\n".repeat(RENDERED_MAX_LINES + 1), lines: RENDERED_MAX_LINES + 2 };
    expect(nextShownFileText(streamed, past, false)).toBe(streamed);
    expect(nextShownFileText(null, past, false)).toBeNull();
  });
});

describe("nextMarkdownSplit", () => {
  const sections = (from: number, to: number) =>
    Array.from(
      { length: to - from },
      (_, index) => `# Section ${from + index}\n\n${"Some words. ".repeat(500)}\n\n`,
    ).join("");
  const swap = (text: string, lines: number | null = null, done = false) => ({
    text,
    done,
    lines,
    longLine: false,
  });

  it("cuts only the tail a swap adds, keeping the earlier pieces", () => {
    const first = nextMarkdownSplit(null, swap(sections(0, 4)))!;
    const text = sections(0, 4) + sections(4, 8);
    const second = nextMarkdownSplit(first, swap(text))!;
    expect(second.split).toEqual(splitMarkdown(text, undefined, { mathHtmlBlocks: true }));
    const kept = first.split.chunks.length - 1;
    expect(kept).toBeGreaterThan(1);
    for (let index = 0; index < kept; index += 1) {
      expect(second.split.chunks[index]).toBe(first.split.chunks[index]);
    }
    expect(nextMarkdownSplit(second, swap(text))).toBe(second);
    // A finished text's last line is whole, so it can start a piece.
    const done = nextMarkdownSplit(second, swap(`${text}# Last`, null, true))!;
    expect(done.split.chunks.at(-1)?.text).toBe("# Last");
    // The download can finish without new text after the swap that carried its last line.
    const streamed = nextMarkdownSplit(second, swap(`${text}# Last`))!;
    expect(streamed.split.chunks.at(-1)?.text).not.toBe("# Last");
    const finished = nextMarkdownSplit(streamed, swap(`${text}# Last`, null, true))!;
    expect(finished.split).toEqual(done.split);
  });

  // regression: a finished file past the line cap was split on the main thread for the plain viewer
  it("does not split a finished text past the lines the main thread can lay out", () => {
    const first = nextMarkdownSplit(null, swap(sections(0, 4)));
    const past = swap("\n".repeat(RENDERED_MAX_LINES), RENDERED_MAX_LINES + 1, true);
    expect(nextMarkdownSplit(first, past)).toBeNull();
  });
});

describe("countLineBreaks", () => {
  it("counts a CRLF split across chunks once", () => {
    expect(countLineBreaks("a\r") + countLineBreaks("\nb\nc", true)).toBe(2);
    expect(countLineBreaks("a\r\nb\rc\n")).toBe(3);
  });
});
