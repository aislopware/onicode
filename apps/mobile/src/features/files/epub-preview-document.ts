import { parseUrl } from "@onicode/shared/url";

// Defined by apps/web/src/epubWebView.ts, which scripts/generate-device-stream.mts bundles.
export const EPUB_PREVIEW_GLOBAL = "OniEpubPreview";

/** The desktop's preview limit, OFFICE_PREVIEW_MAX_BYTES. */
export const EPUB_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

/** Desktop's reading sizes. */
export const EPUB_ZOOM = { min: 0.5, max: 2, step: 0.25 } as const;

// Each chunk decodes on its own, so its length stays a multiple of 4.
const EPUB_PREVIEW_CHUNK_CHARS = 1024 * 1024;

export interface EpubLocation {
  readonly index: number;
  readonly anchor?: string;
}

export interface EpubBook {
  readonly first: number;
  readonly rtl: boolean;
  readonly chapters: ReadonlyArray<{ readonly title?: string; readonly linear: boolean }>;
  readonly contents: ReadonlyArray<EpubLocation & { readonly title: string }>;
}

export type EpubPreviewMessage =
  | ({ readonly type: "book" } & EpubBook)
  | {
      readonly type: "page";
      readonly index: number;
      readonly title: string | null;
      readonly anchor?: string | null;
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
  | { readonly type: "error"; readonly code: string | null };

export const isLocalEpubUri = (uri: string) => /^(file|content):/i.test(uri);

// Never loaded: a local book's page needs an origin of its own, and the app sends it the bytes.
const LOCAL_EPUB_BASE_URL = "https://epub-preview.invalid/";

/**
 * The page takes the asset's origin, so its fetch of the book is same-origin: no CORS, and no
 * mixed content against a plain-HTTP server. The server still serves no page.
 */
export function epubPreviewBaseUrl(uri: string): string | null {
  if (isLocalEpubUri(uri)) return LOCAL_EPUB_BASE_URL;
  const url = parseUrl(uri);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? `${url.origin}/` : null;
}

const safeBackground = (background: string) => background.replace(/[^#\w(),.% -]/g, "");

/** `src` null starts a page that asks the app for the book's bytes. */
export function epubPreviewDocument(
  script: string,
  config: { readonly src: string | null; readonly dark: boolean },
  background: string,
) {
  const safeConfig = JSON.stringify(config).replace(/</g, "\\u003c");
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;background:${safeBackground(background)}}</style></head><body><script>${safeScript}\n${EPUB_PREVIEW_GLOBAL}.start(${safeConfig});</script></body></html>`;
}

export function epubPreviewTheme(theme: { readonly dark: boolean; readonly background: string }) {
  return epubPreviewCall("theme", { ...theme, background: safeBackground(theme.background) });
}

/** A script that calls the page's reader with JSON arguments. */
export function epubPreviewCall(
  method: "show" | "theme" | "unlock" | "zoom" | "narrate",
  ...args: ReadonlyArray<unknown>
) {
  const json = args.map((arg) => JSON.stringify(arg ?? null)).join(",");
  return `window.${EPUB_PREVIEW_GLOBAL}?.${method}(${json});true;`;
}

/** Scripts that hand a local book's base64 bytes to the page, ending with the call that opens it. */
export function epubPreviewBytes(base64: string): ReadonlyArray<string> {
  const scripts: string[] = [];
  for (let start = 0; start < base64.length; start += EPUB_PREVIEW_CHUNK_CHARS) {
    const chunk = base64.slice(start, start + EPUB_PREVIEW_CHUNK_CHARS);
    scripts.push(`window.${EPUB_PREVIEW_GLOBAL}?.receive(${JSON.stringify(chunk)});true;`);
  }
  scripts.push(`window.${EPUB_PREVIEW_GLOBAL}?.receive(null);true;`);
  return scripts;
}

export function epubPreviewMessage(data: string): EpubPreviewMessage | null {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null || !("type" in message)) return null;
    switch (message.type) {
      case "book":
      case "page":
      case "bytes":
      case "password":
      case "narration":
      case "link":
      case "error":
        return message as EpubPreviewMessage;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** The table of contents, plus each chapter it leaves out, in reading order. */
export function epubChapterOptions(
  book: EpubBook,
  label: (index: number) => string,
): ReadonlyArray<EpubLocation & { readonly title: string }> {
  const named = new Set(book.contents.map((item) => item.index));
  return [
    ...book.contents,
    ...book.chapters.flatMap((_chapter, index) =>
      named.has(index) ? [] : [{ index, title: label(index) }],
    ),
  ].sort((a, b) => a.index - b.index);
}

/** The entry for the exact chapter and anchor shown, as desktop selects it; -1 when none is. */
export function epubSelectedOption(
  options: ReadonlyArray<EpubLocation>,
  location: { readonly index: number; readonly anchor: string | null },
) {
  return options.findIndex(
    (option) => option.index === location.index && (option.anchor ?? null) === location.anchor,
  );
}
