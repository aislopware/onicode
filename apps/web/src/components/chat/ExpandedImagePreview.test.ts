import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildExpandedImagePreview,
  editedExpandedImageItem,
  resolveMarkdownMediaPreview,
} from "./ExpandedImagePreview";

describe("resolveMarkdownMediaPreview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["onicode:", "https:"],
    ["onicode-dev:", "https:"],
    ["http:", "http:"],
    ["https:", "https:"],
  ])(
    "resolves protocol-relative media on %s without changing its source",
    async (pageProtocol, mediaProtocol) => {
      vi.stubGlobal("window", { location: { protocol: pageProtocol } });
      const source = "//cdn.example.com/recording.mp4?token=a%2FB&v=1#t=2";
      const preview = await resolveMarkdownMediaPreview({
        source,
        createAssetUrl: async () => {
          throw new Error("Remote media must not request a local asset URL.");
        },
      });

      expect(preview?.images[0]).toMatchObject({
        src: `${mediaProtocol}${source}`,
        originalUrl: source,
        actionsSource: {
          src: `${mediaProtocol}${source}`,
          reference: { kind: "url", url: source },
        },
      });
    },
  );
});

describe("buildExpandedImagePreview", () => {
  it("keeps MIME type for stored images without a filename extension", () => {
    const preview = buildExpandedImagePreview(
      [
        {
          type: "image",
          id: "heic-1",
          name: "photo",
          mimeType: "image/heic",
          sizeBytes: 3,
          previewUrl: "blob:heic",
        },
      ],
      "heic-1",
    );
    expect(preview?.images[0]).toMatchObject({
      name: "photo",
      mimeType: "image/heic",
      src: "blob:heic",
    });
  });
});

describe("editedExpandedImageItem", () => {
  it("takes the name and type of an annotated image that was re-encoded", () => {
    const original = new File(["<svg/>"], "diagram.svg", { type: "image/svg+xml" });
    const annotated = new File(["png"], "diagram.png", { type: "image/png" });
    const save = vi.fn(async () => null);
    const item = editedExpandedImageItem(
      {
        src: "blob:svg",
        name: "diagram.svg",
        mimeType: "image/svg+xml",
        edit: { file: original, name: "diagram.svg", mimeType: "image/svg+xml", save },
      },
      { src: "blob:png", file: annotated },
    );
    expect(item).toMatchObject({
      src: "blob:png",
      name: "diagram.png",
      mimeType: "image/png",
      edit: { file: annotated, name: "diagram.png", mimeType: "image/png", save },
    });
  });
});
