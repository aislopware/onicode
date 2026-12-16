import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@onicode/contracts";
import {
  classifyComposerAttachmentFile,
  fileAttachmentCapabilityBlockReason,
  imagesToAttachBesidePastedText,
  normalizeComposerImageFileMimeType,
  shouldHandleComposerAttachmentPaste,
} from "./composerAttachmentFiles";

describe("composer attachment files", () => {
  it("keeps previewable images providers cannot accept on the file path", () => {
    expect(classifyComposerAttachmentFile({ name: "diagram.svg", type: "image/svg+xml" })).toBe(
      "file",
    );
    expect(classifyComposerAttachmentFile({ name: "diagram.SVG", type: "" })).toBe("file");
    expect(
      classifyComposerAttachmentFile({ name: "diagram.svg", type: "application/octet-stream" }),
    ).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "photo.tiff", type: "image/tiff" })).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "report.pdf", type: "application/pdf" })).toBe(
      "file",
    );
    expect(classifyComposerAttachmentFile({ name: "picture.bmp", type: "image/bmp" })).toBe("file");
    expect(
      classifyComposerAttachmentFile({ name: "layers.psd", type: "image/vnd.adobe.photoshop" }),
    ).toBe("unsupported-image");
  });

  it("keeps ordinary images on their existing paths", () => {
    const files = [
      { name: "photo.jpg", type: "image/jpeg" },
      { name: "export.dng.png", type: "image/png" },
      { name: "photo.webp", type: "image/webp" },
      { name: "photo.gif", type: "image/gif" },
      { name: "photo.heic", type: "" },
      { name: "scan.tif", type: "image/tiff" },
      { name: "photo.cr2", type: "image/x-canon-cr2" },
    ];

    expect(files.map(classifyComposerAttachmentFile)).toEqual([
      "image",
      "image",
      "image",
      "image",
      "image",
      "file",
      "unsupported-image",
    ]);
  });

  it("sends JPEG photos with a generic MIME type as images, whatever their extension", () => {
    for (const name of ["Photo.jpg", "Photo.jfif"]) {
      expect(classifyComposerAttachmentFile({ name, type: "application/octet-stream" })).toBe(
        "image",
      );
    }
  });

  it("sends a JPEG labelled image/jpg as image/jpeg", () => {
    const file = new File(["jpeg"], "photo.jpg", { type: "image/jpg" });
    expect(classifyComposerAttachmentFile(file)).toBe("image");
    expect(normalizeComposerImageFileMimeType(file).type).toBe("image/jpeg");
  });

  it("attaches a pasted PDF when its filename is the only text", () => {
    const file = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    const input = { files: [file], plainText: file.name };

    expect(shouldHandleComposerAttachmentPaste(input)).toBe(true);
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: true })).toBe(
      false,
    );
    expect(shouldHandleComposerAttachmentPaste({ ...input, plainText: "\r\n" })).toBe(false);
  });

  it("leaves a Word image-and-text clipboard to the text path, with or without Paste as Text", () => {
    const image = new File(["png"], "image.png", { type: "image/png" });
    const input = { files: [image], plainText: "Hello from Word", bypassAutoAttachment: true };
    expect(shouldHandleComposerAttachmentPaste(input)).toBe(false);
    // A plain paste of the same Word clipboard keeps the text too.
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: false })).toBe(
      false,
    );
    // Firefox's Copy Image adds the image URL as text and only an <img> as HTML; the image attaches.
    expect(
      shouldHandleComposerAttachmentPaste({
        files: [image],
        plainText: "https://example.com/image.png",
        htmlIsOnlyImage: true,
      }),
    ).toBe(true);
    // Finder adds a copied file's name as text.
    expect(shouldHandleComposerAttachmentPaste({ files: [image], plainText: "image.png" })).toBe(
      true,
    );
    // A QQ or WeChat message has its text beside an <img> in the HTML: the image attaches too.
    const message = { files: [image], plainText: "Look at this", htmlHasImageAndText: true };
    expect(shouldHandleComposerAttachmentPaste(message)).toBe(false);
    expect(imagesToAttachBesidePastedText(message)).toEqual([image]);
    expect(imagesToAttachBesidePastedText({ ...message, htmlHasImageAndText: false })).toEqual([]);
    expect(imagesToAttachBesidePastedText({ ...message, bypassAutoAttachment: true })).toEqual([]);
  });

  it("keeps already-uploaded large files sendable after a route drop to 50 MiB", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const largeSize = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 10 * 1024 * 1024;
    const base = {
      attachmentUploadsCapabilityKnown: true,
      supportsAttachmentUploads: true,
      maxFileAttachmentBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      environmentId: envA,
    };

    // Un-uploaded large file is still blocked over a 50 MiB route.
    expect(
      fileAttachmentCapabilityBlockReason({
        ...base,
        files: [{ id: "f1", name: "big.bin", sizeBytes: largeSize }],
      }),
    ).toContain("exceeds");

    // Completed upload on the same environment (via stamped draft field or ready queue entry) passes.
    expect(
      fileAttachmentCapabilityBlockReason({
        ...base,
        files: [
          {
            id: "f2",
            name: "big.bin",
            sizeBytes: largeSize,
            uploadedAttachmentId: "att-1",
            uploadEnvironmentId: envA,
          },
        ],
      }),
    ).toBeNull();
    expect(
      fileAttachmentCapabilityBlockReason({
        ...base,
        files: [{ id: "f3", name: "big.bin", sizeBytes: largeSize }],
        uploadsByImageId: {
          f3: {
            status: "ready",
            environmentId: envA,
            attachmentId: "att-2",
          },
        },
      }),
    ).toBeNull();

    // Uploaded to a different environment still requires upload on envA and stays blocked.
    expect(
      fileAttachmentCapabilityBlockReason({
        ...base,
        files: [
          {
            id: "f4",
            name: "big.bin",
            sizeBytes: largeSize,
            uploadedAttachmentId: "att-3",
            uploadEnvironmentId: envB,
          },
        ],
      }),
    ).toContain("exceeds");
  });
});
