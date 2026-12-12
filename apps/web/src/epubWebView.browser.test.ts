import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../test/render";
import { zipFixture } from "../test/zip";
import * as reader from "./epubWebView";

type Posted = { readonly type: string } & Record<string, unknown>;

function openReader() {
  const posted: Posted[] = [];
  const webView = stubGlobal("ReactNativeWebView", {
    postMessage: (message: string) => posted.push(JSON.parse(message) as Posted),
  });
  return {
    posted,
    [Symbol.dispose]() {
      reader.stop();
      webView[Symbol.dispose]();
    },
  };
}

const chapter = () => document.querySelector("iframe");

function narratedBook() {
  const sampleRate = 8_000;
  const wav = new Uint8Array(44 + sampleRate * 2 * 8);
  const header = new DataView(wav.buffer);
  const encoder = new TextEncoder();
  wav.set(encoder.encode("RIFF"), 0);
  wav.set(encoder.encode("WAVEfmt "), 8);
  wav.set(encoder.encode("data"), 36);
  header.setUint32(4, wav.length - 8, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, wav.length - 44, true);
  return zipFixture({
    "META-INF/container.xml":
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    "book.opf": `<package><manifest>
      <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml" media-overlay="read"/>
      <item id="end" href="end.xhtml" media-type="application/xhtml+xml"/>
      <item id="read" href="read.smil" media-type="application/smil+xml"/>
    </manifest><spine><itemref idref="chapter"/><itemref idref="end"/></spine></package>`,
    "chapter.xhtml": `<html><body><p id="first">First phrase</p>${"<p>Between</p>".repeat(200)}<p id="second">Second phrase</p></body></html>`,
    "end.xhtml": "<html><body><p>End</p></body></html>",
    "read.smil": `<smil xmlns="http://www.w3.org/ns/SMIL"><body>
      <par><text src="chapter.xhtml#first"/><audio src="audio.wav" clipEnd="4s"/></par>
      <par><text src="chapter.xhtml#second"/><audio src="audio.wav" clipBegin="4s" clipEnd="8s"/></par>
    </body></smil>`,
    "audio.wav": wav,
  });
}

it("asks for a password-protected book's password until the right one opens it", async () => {
  using webView = openReader();
  const book = new URL("../test/fixtures/file-passwords/locked.epub", import.meta.url);
  void reader.start({ src: book.href, dark: false });
  await vi.waitFor(() =>
    expect(webView.posted).toContainEqual({ type: "password", incorrect: false }),
  );
  reader.unlock("wrong");
  await vi.waitFor(() =>
    expect(webView.posted).toContainEqual({ type: "password", incorrect: true }),
  );
  reader.unlock("open me");
  await vi.waitFor(() => expect(chapter()?.srcdoc).toContain("Unlocked EPUB"));
  expect(webView.posted.filter((message) => message.type === "error")).toEqual([]);
});

it("sizes the text and narrates from the app's controls, through a dark switch", async () => {
  using webView = openReader();
  const book = URL.createObjectURL(new Blob([narratedBook()]));
  void reader.start({ src: book, dark: false });
  await vi.waitFor(() => expect(chapter()?.contentDocument?.getElementById("first")).toBeTruthy());
  expect(webView.posted).toContainEqual({
    type: "narration",
    available: true,
    playing: false,
    failed: false,
  });

  reader.zoom(1.5);
  expect(chapter()?.contentDocument?.documentElement.style.zoom).toBe("1.5");

  // Playback itself is desktop's narration test; here the clock is driven, since a script call
  // carries no user activation for Chromium's autoplay policy.
  const audio = document.querySelector("audio")!;
  let position = 0;
  Object.defineProperty(audio, "currentTime", {
    configurable: true,
    get: () => position,
    set: (value: number) => {
      position = value;
    },
  });
  using play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
  using pause = vi.spyOn(audio, "pause");
  const highlighted = () =>
    chapter()?.contentDocument?.querySelector(".oni-epub-narration-active")?.id;
  reader.narrate();
  expect(play).toHaveBeenCalledOnce();
  expect(webView.posted).toContainEqual({
    type: "narration",
    available: true,
    playing: true,
    failed: false,
  });
  audio.dispatchEvent(new Event("timeupdate"));
  expect(highlighted()).toBe("first");
  position = 4.1;
  audio.dispatchEvent(new Event("timeupdate"));
  expect(highlighted()).toBe("second");
  expect(play).toHaveBeenCalledOnce();

  // A dark switch reloads the chapter in its frame where the reader is, and the narration plays
  // on as on desktop.
  void reader.show(0, "second");
  const top = chapter()?.contentWindow?.scrollY ?? 0;
  expect(top).toBeGreaterThan(0);
  const frame = chapter();
  const light = frame?.contentDocument;
  reader.theme({ dark: true, background: "#000" });
  expect(chapter()?.srcdoc).toContain("color-scheme:dark");
  await vi.waitFor(() => {
    expect(chapter()?.contentDocument).not.toBe(light);
    expect(chapter()?.contentDocument?.getElementById("second")).toBeTruthy();
    expect(chapter()?.contentWindow?.scrollY).toBeCloseTo(top, 0);
  });
  expect(chapter()).toBe(frame);
  expect(pause).not.toHaveBeenCalled();
  audio.dispatchEvent(new Event("timeupdate"));
  expect(highlighted()).toBe("second");
  expect(webView.posted.filter((message) => message.type === "narration").at(-1)).toEqual({
    type: "narration",
    available: true,
    playing: true,
    failed: false,
  });

  void reader.show(1);
  await vi.waitFor(() => expect(chapter()?.contentDocument?.body?.textContent?.trim()).toBe("End"));
  expect(pause).toHaveBeenCalled();
  expect(webView.posted.at(-1)).toEqual({
    type: "narration",
    available: false,
    playing: false,
    failed: false,
  });
  await vi.waitFor(() =>
    expect(chapter()?.contentDocument?.documentElement.style.zoom).toBe("1.5"),
  );

  // A switch while a chapter is still loading keeps the anchor it was opened at.
  await reader.show(0, "second");
  reader.theme({ dark: false, background: "#fff" });
  await vi.waitFor(() => {
    expect(chapter()?.srcdoc).not.toContain("color-scheme:dark");
    expect(chapter()?.contentDocument?.getElementById("second")).toBeTruthy();
    expect(chapter()?.contentWindow?.scrollY).toBeGreaterThan(0);
  });
  URL.revokeObjectURL(book);
});
