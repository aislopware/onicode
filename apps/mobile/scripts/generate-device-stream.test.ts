import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { PREVIEW_STREAM_GLOBAL } from "../src/features/browser/preview-stream-document";
import { DEVICE_STREAM_GLOBAL } from "../src/features/devices/device-stream-document";
import { EPUB_PREVIEW_GLOBAL } from "../src/features/files/epub-preview-document";
import { REMOTE_DESKTOP_GLOBAL } from "../src/features/remote-desktop/remote-desktop-document";
import { buildWebViewScript } from "./generate-device-stream.mts";

const workspaceRoot = NodePath.resolve(import.meta.dirname, "../../..");

describe("WebView scripts", () => {
  it.each([
    ["device", DEVICE_STREAM_GLOBAL],
    ["preview", PREVIEW_STREAM_GLOBAL],
    ["remote-desktop", REMOTE_DESKTOP_GLOBAL],
    ["epub-preview", EPUB_PREVIEW_GLOBAL],
  ] as const)("%s script defines the global its document starts", async (stream, global) => {
    const context: Record<string, unknown> = { TextEncoder, TextDecoder, URL };
    NodeVM.runInNewContext((await buildWebViewScript(stream)).code, context);
    expect(context[global]).toMatchObject({
      start: expect.any(Function),
      stop: expect.any(Function),
    });
  });

  it("lists every workspace source the EPUB reader bundles, so dev builds rebuild on its edits", async () => {
    const { sources } = await buildWebViewScript("epub-preview");
    const files = sources.map((source) => NodePath.relative(workspaceRoot, source));
    expect(files).toEqual(
      expect.arrayContaining([
        "apps/web/src/epubWebView.ts",
        "apps/web/src/components/files/previewUnlock.ts",
        "apps/web/src/components/files/officeArchive.ts",
        "apps/web/src/components/files/previewFailure.ts",
        "packages/client-runtime/src/zip/boundedZip.ts",
      ]),
    );
  });
});
