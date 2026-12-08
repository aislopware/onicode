import { describe, expect, it, vi } from "vite-plus/test";

import { editedExpandedImageItem } from "./ExpandedImagePreview";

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
