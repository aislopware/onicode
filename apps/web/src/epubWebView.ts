// The mobile app's EPUB reader: apps/mobile/scripts/generate-device-stream.mts bundles this into a
// WebView script, so the phone parses and renders books with the desktop's code. The page posts
// JSON to the app and the app calls `show` to turn chapters, `theme` to restyle, `receive` to
// hand over a local book's bytes, `unlock` with a password, `zoom` and `narrate`.
import { epubNarrationPlayer } from "./components/files/epubNarrationPlayer";
import { openEpub } from "./components/files/epubPreview";
import { epubSource, prepareEpubDocument } from "./components/files/epubSource";
import { externalUrl } from "./components/files/office/links";
import { boundedArchive } from "./components/files/officeArchive";
import { OFFICE_PREVIEW_MAX_BYTES } from "./components/files/officePreviewProtocol";
import { PreviewError, previewFailure } from "./components/files/previewFailure";
import { previewUnlock, type PreviewUnlock } from "./components/files/previewUnlock";

type Book = Awaited<ReturnType<typeof openEpub>>;

type EpubWebViewMessage =
  | {
      readonly type: "book";
      readonly first: number;
      readonly rtl: boolean;
      readonly chapters: Book["chapters"];
      readonly contents: Book["contents"];
    }
  | {
      readonly type: "page";
      readonly index: number;
      readonly title: string | null;
      readonly anchor: string | null;
    }
  | { readonly type: "bytes" }
  | { readonly type: "password"; readonly incorrect: boolean }
  | {
      readonly type: "narration";
      readonly available: boolean;
      readonly playing: boolean;
      readonly failed: boolean;
    }
  | { readonly type: "link"; readonly url: string }
  | { readonly type: "error"; readonly code: string | null; readonly message: string };

type OpenRequest = { readonly type: "open"; readonly bytes: ArrayBuffer };

declare global {
  interface Window {
    readonly ReactNativeWebView?: { postMessage: (message: string) => void };
  }
}

const post = (message: EpubWebViewMessage) =>
  window.ReactNativeWebView?.postMessage(JSON.stringify(message));

let book: Book | undefined;
let assets: string[] = [];
let shown: number | undefined;
let shownTitle: string | null = null;
let target: { readonly index: number; readonly anchor: string | null } | undefined;
let requested = 0;
let dark = false;
let readingZoom = 1;
let frame: HTMLIFrameElement | undefined;
let container: HTMLDivElement | undefined;
let fitFixed: (() => void) | undefined;
let audio: HTMLAudioElement | undefined;
let narration: ReturnType<typeof epubNarrationPlayer> | undefined;
let opening: ((request: OpenRequest | PreviewUnlock) => Promise<void>) | undefined;
let received:
  | { readonly chunks: Uint8Array[]; readonly done: (bytes: ArrayBuffer) => void }
  | undefined;

function fail(cause: unknown) {
  const failure = previewFailure(cause, "parse-failed");
  post({ type: "error", code: failure.code ?? null, message: failure.message });
}

function goToAnchor(doc: Document, anchor: string | undefined) {
  if (anchor) (doc.getElementById(anchor) ?? doc.getElementsByName(anchor)[0])?.scrollIntoView();
  else doc.defaultView?.scrollTo(0, 0);
}

async function download(src: string) {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > OFFICE_PREVIEW_MAX_BYTES)
    throw new PreviewError({ code: "file-too-large" });
  return response.arrayBuffer();
}

/** A local file has no URL the page can fetch, so the app sends it in base64 chunks. */
function requestBytes() {
  return new Promise<ArrayBuffer>((done) => {
    received = { chunks: [], done };
    post({ type: "bytes" });
  });
}

/** One base64 chunk of the requested book, then `null` once all of it has been sent. */
export function receive(base64: string | null) {
  if (!received) return;
  if (base64 !== null) {
    const binary = atob(base64);
    const chunk = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) chunk[i] = binary.charCodeAt(i);
    received.chunks.push(chunk);
    return;
  }
  const { chunks, done } = received;
  received = undefined;
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  done(bytes.buffer);
}

async function open(request: OpenRequest, password?: string) {
  const { archive } = await boundedArchive(
    { type: "open", kind: "epub", bytes: request.bytes },
    password,
  );
  const opened = await openEpub(archive);
  book = opened;
  post({
    type: "book",
    first: opened.first,
    rtl: opened.rtl,
    chapters: opened.chapters,
    contents: opened.contents,
  });
  await show(opened.first);
}

/** `src` is the book's URL, or null for a book the app sends through `receive`. */
export async function start(config: { readonly src: string | null; readonly dark: boolean }) {
  dark = config.dark;
  // A password-protected book stays here while the app asks; `unlock` sends only the password.
  const receiveOpen = previewUnlock<OpenRequest>(
    open,
    (result) =>
      post(
        result.type === "password"
          ? result
          : { type: "error", code: result.code ?? null, message: result.message },
      ),
    "parse-failed",
  );
  opening = receiveOpen;
  try {
    const bytes = config.src === null ? await requestBytes() : await download(config.src);
    if (opening === receiveOpen) await receiveOpen({ type: "open", bytes });
  } catch (cause) {
    fail(cause);
  }
}

export function unlock(password: string) {
  void opening?.({ type: "unlock", password });
}

/** The reading size, as desktop's: reflowable text zooms, a fixed-layout page scales. */
export function zoom(value: number) {
  readingZoom = value;
  if (fitFixed) fitFixed();
  else
    frame?.contentDocument?.documentElement?.style.setProperty("zoom", String(value), "important");
}

/** Starts the chapter's read-along narration, or pauses it. */
export function narrate() {
  narration?.toggle();
}

function narrationAudio() {
  if (!audio) {
    audio = document.createElement("audio");
    audio.preload = "none";
    document.body.append(audio);
  }
  return audio;
}

/** Opens a chapter, at `anchor` when given. A later call wins over one still rendering. */
export async function show(index: number, anchor?: string | null) {
  const current = book;
  if (!current) return;
  target = { index, anchor: anchor ?? null };
  const request = ++requested;
  if (index === shown && frame?.contentDocument?.body) {
    goToAnchor(frame.contentDocument, anchor ?? undefined);
    post({ type: "page", index, title: shownTitle, anchor: anchor ?? null });
    return;
  }
  let page: Awaited<ReturnType<Book["page"]>>;
  try {
    page = await current.page(index);
  } catch (cause) {
    if (request === requested) fail(cause);
    return;
  }
  if (request !== requested) {
    for (const url of page.assets) URL.revokeObjectURL(url);
    return;
  }
  narration?.dispose();
  narration = undefined;
  for (const url of assets) URL.revokeObjectURL(url);
  assets = page.assets;
  shown = index;
  shownTitle = page.title ?? null;
  post({ type: "page", index, title: shownTitle, anchor: anchor ?? null });
  const fixed = page.fixed;
  const darkPage = dark && !page.styles?.length && !fixed;
  if (fitFixed) removeEventListener("resize", fitFixed);
  fitFixed = undefined;
  container?.remove();
  container = document.createElement("div");
  container.style.cssText = "position:fixed;inset:0;overflow:auto;-webkit-overflow-scrolling:touch";
  // A fixed-layout page scales its authored viewport; the box clips it to the scaled size, so
  // the unscaled iframe leaves no empty scroll area.
  const box = document.createElement("div");
  box.style.cssText = fixed ? "overflow:hidden;margin:0 auto" : "width:100%;height:100%";
  const next = document.createElement("iframe");
  next.title = page.title ?? "";
  next.setAttribute("sandbox", "allow-same-origin");
  next.style.cssText = `display:block;border:0;background:${darkPage ? "transparent" : "#fff"};${
    fixed
      ? `width:${fixed.width}px;height:${fixed.height}px;transform-origin:0 0`
      : "width:100%;height:100%"
  }`;
  if (fixed) {
    fitFixed = () => {
      const scale = Math.min(innerWidth / fixed.width, innerHeight / fixed.height) * readingZoom;
      box.style.width = `${fixed.width * scale}px`;
      box.style.height = `${fixed.height * scale}px`;
      next.style.transform = `scale(${scale})`;
    };
    fitFixed();
    addEventListener("resize", fitFixed);
  }
  const cues = page.narration ?? [];
  if (cues.length) {
    narration = epubNarrationPlayer({
      audio: narrationAudio(),
      cues,
      document: () => next.contentDocument,
      onChange: (state) => post({ type: "narration", available: true, ...state }),
    });
  }
  post({ type: "narration", available: cues.length > 0, playing: false, failed: false });
  next.addEventListener("load", () => {
    const doc = next.contentDocument;
    if (!doc?.body) return;
    prepareEpubDocument(doc);
    if (!fixed) doc.documentElement.style.setProperty("zoom", String(readingZoom), "important");
    goToAnchor(doc, anchor ?? undefined);
    doc.addEventListener("click", (click) => {
      const target = click.target;
      if (!(target instanceof doc.defaultView!.Element)) return;
      const link = target.closest("a[href]");
      if (!link) return;
      click.preventDefault();
      const href = link.getAttribute("data-epub-external");
      if (href !== null) {
        const url = externalUrl(href);
        if (url && click.isTrusted) post({ type: "link", url });
        return;
      }
      const linkIndex = link.getAttribute("data-epub-index");
      if (linkIndex === null) return;
      void show(Number(linkIndex), link.getAttribute("data-epub-anchor"));
    });
  });
  next.srcdoc = epubSource(page, darkPage);
  box.append(next);
  container.append(box);
  document.body.append(container);
  frame = next;
}

/** Restyles the page in place; a dark switch rerenders the current chapter, as desktop does. */
export function theme(next: { readonly dark: boolean; readonly background: string }) {
  document.documentElement.style.background = next.background;
  document.body.style.background = next.background;
  if (next.dark === dark) return;
  dark = next.dark;
  if (!target) return;
  shown = undefined;
  void show(target.index, target.anchor);
}

export function stop() {
  requested += 1;
  received = undefined;
  opening = undefined;
  narration?.dispose();
  narration = undefined;
  audio?.remove();
  audio = undefined;
  if (fitFixed) removeEventListener("resize", fitFixed);
  fitFixed = undefined;
  container?.remove();
  container = undefined;
  frame = undefined;
  shown = undefined;
  target = undefined;
  for (const url of assets) URL.revokeObjectURL(url);
  assets = [];
  book = undefined;
}
