import { describe, expect, it } from "vite-plus/test";

import { epubFailureText } from "./epubFailureMessages.ts";

describe("epubFailureText", () => {
  it("words each code the EPUB reader reports, ZIP codes included", () => {
    expect(epubFailureText("epub-no-package")).toBe("This EPUB has no readable package.");
    expect(epubFailureText("epub-chapter-count")).toBe(
      "This EPUB has no chapters or too many chapters to preview.",
    );
    expect(epubFailureText("epub-no-chapters")).toBe(
      "This EPUB has no readable chapters or image pages.",
    );
    expect(epubFailureText("office-invalid")).toBe(
      "This file is damaged or is not a valid Office document.",
    );
    expect(epubFailureText("office-too-large-expanded")).toBe(
      "The expanded document is too large to preview safely.",
    );
    expect(epubFailureText("epub-drm")).toBe("This ebook requires a reader that supports its DRM.");
    expect(epubFailureText("zip-unreadable")).toBe("This is not a readable ZIP archive.");
  });

  it("leaves a failure without a known code to the caller", () => {
    expect(epubFailureText(null)).toBeNull();
    expect(epubFailureText("HTTP 502")).toBeNull();
    expect(epubFailureText("toString")).toBeNull();
  });
});
