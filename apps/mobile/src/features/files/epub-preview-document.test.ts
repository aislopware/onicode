import { describe, expect, it } from "vite-plus/test";

import {
  EPUB_PREVIEW_GLOBAL,
  epubChapterOptions,
  epubPreviewBaseUrl,
  epubPreviewBytes,
  epubPreviewCall,
  epubPreviewMessage,
  epubSelectedOption,
} from "./epub-preview-document";

describe("EPUB preview", () => {
  it("takes the asset's origin, so the book loads same-origin, or a fixed one for a local book", () => {
    expect(epubPreviewBaseUrl("http://10.0.0.2:3773/api/assets/t.sig/book.epub?v=1")).toBe(
      "http://10.0.0.2:3773/",
    );
    expect(epubPreviewBaseUrl("file:///var/mobile/book.epub")).toBe(
      "https://epub-preview.invalid/",
    );
    expect(epubPreviewBaseUrl("blob:book")).toBeNull();
  });

  it("hands a local book over in chunks that each decode on their own", () => {
    const bytes = Uint8Array.from({ length: 800_000 }, (_, index) => index % 251);
    const scripts = epubPreviewBytes(
      btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
    );
    const calls = scripts.map(
      (script) => JSON.parse(/receive\((.*)\);true;$/.exec(script)![1]!) as string | null,
    );
    expect(calls.length).toBeGreaterThan(2);
    expect(calls.at(-1)).toBeNull();
    const decoded = calls
      .slice(0, -1)
      .flatMap((chunk) => Array.from(atob(chunk!), (character) => character.charCodeAt(0)));
    expect(Uint8Array.from(decoded)).toEqual(bytes);
  });

  it("selects the table of contents entry for the anchor shown, not the chapter's last", () => {
    const options = [
      { index: 0, title: "Cover" },
      { index: 1, anchor: "one", title: "One" },
      { index: 1, anchor: "two", title: "Two" },
    ];
    expect(epubSelectedOption(options, { index: 1, anchor: "one" })).toBe(1);
    expect(epubSelectedOption(options, { index: 0, anchor: null })).toBe(0);
    expect(epubSelectedOption(options, { index: 1, anchor: null })).toBe(-1);
  });

  it("lists the table of contents and the chapters it leaves out, in reading order", () => {
    const book = {
      first: 0,
      rtl: false,
      chapters: [{ linear: true }, { linear: true }, { linear: true }],
      contents: [
        { index: 2, anchor: "part", title: "Part" },
        { index: 0, title: "Cover" },
      ],
    };
    expect(epubChapterOptions(book, (index) => `Chapter ${index + 1}`)).toEqual([
      { index: 0, title: "Cover" },
      { index: 1, title: "Chapter 2" },
      { index: 2, anchor: "part", title: "Part" },
    ]);
  });

  it("hands the page a typed password exactly, whatever it contains", () => {
    const password = `a"b\\c\n</script>\u2028'); alert(1); ('`;
    const calls: unknown[][] = [];
    const reader = { unlock: (...args: unknown[]) => calls.push(args) };
    new Function("window", epubPreviewCall("unlock", password))({ [EPUB_PREVIEW_GLOBAL]: reader });
    expect(calls).toEqual([[password]]);
  });

  it("reads the page's password and narration messages", () => {
    expect(epubPreviewMessage('{"type":"password","incorrect":true}')).toEqual({
      type: "password",
      incorrect: true,
    });
    expect(
      epubPreviewMessage('{"type":"narration","available":true,"playing":false,"failed":true}'),
    ).toEqual({ type: "narration", available: true, playing: false, failed: true });
  });
});
