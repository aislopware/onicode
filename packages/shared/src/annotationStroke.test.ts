import { describe, expect, it } from "vite-plus/test";

import { annotatedImageType } from "./annotationStroke.ts";

describe("annotatedImageType", () => {
  it.each([
    ["photo.jpg", "image/jpeg", "photo.jpg", "image/jpeg"],
    ["photo.jpg", "image/jpg", "photo.jpg", "image/jpeg"],
    ["sticker.webp", "image/webp", "sticker.webp", "image/webp"],
    ["shot.png", "image/png", "shot.png", "image/png"],
    ["loop.gif", "image/gif", "loop.png", "image/png"],
    ["IMG_0001.HEIC", "image/heic", "IMG_0001.png", "image/png"],
    ["pasted-image", "image/gif", "pasted-image.png", "image/png"],
    [".hidden", "image/gif", ".hidden.png", "image/png"],
  ])("draws %s (%s) into %s (%s)", (name, mimeType, expectedName, expectedMimeType) => {
    expect(annotatedImageType(name, mimeType)).toEqual({
      name: expectedName,
      mimeType: expectedMimeType,
    });
  });
});
