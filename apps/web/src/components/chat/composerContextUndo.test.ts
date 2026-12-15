import { type PreviewAnnotationPayload } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { buildMessageContext, previewAnnotationContextId } from "../../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  type RetainedAttachmentContextPayloads,
} from "./composerContextUndo";
import {
  clearAllComposerDraftHistory,
  getOrCreateComposerDraftPayloads,
  markComposerDraftMounted,
} from "./composerDraftHistoryCache";

const binary = new File(["binary"], "context.png", { type: "image/png" });
const image = {
  type: "image",
  id: "annotation-1",
  name: "annotation.png",
  mimeType: "image/png",
  sizeBytes: binary.size,
  previewUrl: "blob:annotation",
  file: binary,
} satisfies ComposerImageAttachment;
const annotation = {
  id: "annotation-1",
  pageUrl: "https://example.com",
  pageTitle: "Example",
  comment: "Fix this",
  elements: [],
  regions: [],
  strokes: [],
  styleChanges: [],
  screenshot: {
    dataUrl: "data:image/png;base64,YmluYXJ5",
    width: 1,
    height: 1,
    cropRect: { x: 0, y: 0, width: 1, height: 1 },
  },
  createdAt: "2026-01-01T00:00:00.000Z",
} satisfies PreviewAnnotationPayload;

function retention(): RetainedAttachmentContextPayloads {
  return { files: new Map(), previewAnnotations: new Map(), restoredQueuedImageIds: new Set() };
}

describe("reconcileAttachmentContextReferences", () => {
  it("restores an annotation and its screenshot attachment after undo", () => {
    const retained = retention();
    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [image],
      previewAnnotations: [annotation],
      retained,
    });
    expect(removed.annotationIdsToRemove).toEqual(["annotation-1"]);

    const restored = reconcileAttachmentContextReferences({
      referencedContextIds: new Set([previewAnnotationContextId(annotation.id)]),
      files: [],
      images: [],
      previewAnnotations: [],
      retained,
    });
    expect(restored.annotationsToRestore).toEqual([{ annotation, image }]);
    expect(restored.annotationsToRestore[0]?.annotation.screenshot?.dataUrl).toBe(
      "data:image/png;base64,YmluYXJ5",
    );
    expect(restored.annotationsToRestore[0]?.image?.file).toBe(binary);
    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: restored.annotationsToRestore.map((entry) => entry.annotation),
        attachments: [
          {
            attachment: restored.annotationsToRestore[0]!.image!,
            attachmentId: "uploaded-screenshot",
          },
        ],
      })?.records,
    ).toEqual([
      expect.objectContaining({
        kind: "preview-annotation",
        screenshotContextId: "image_annotation-1",
      }),
      expect.objectContaining({
        kind: "image",
        contextId: "image_annotation-1",
        attachmentId: "uploaded-screenshot",
      }),
    ]);
  });
});

describe("composerDraftHistory payload retention", () => {
  it("preserves payloads when two composers render before their mount effects with 20 drafts already pinned", () => {
    const unmounts: Array<() => void> = [];
    const pinnedSets: Array<Set<string>> = [];
    try {
      for (let index = 0; index < 20; index += 1) {
        const key = `pinned-${index}`;
        pinnedSets.push(
          getOrCreateComposerDraftPayloads(
            key,
            () => new Set([key]),
            (set) => set.clear(),
          ),
        );
        unmounts.push(markComposerDraftMounted(key));
      }

      // Two composers render in the same commit before either mount effect runs.
      const first = getOrCreateComposerDraftPayloads(
        "new-a",
        () => new Set(["file-a"]),
        (set) => set.clear(),
      );
      const second = getOrCreateComposerDraftPayloads(
        "new-b",
        () => new Set(["file-b"]),
        (set) => set.clear(),
      );

      expect(first.has("file-a")).toBe(true);
      expect(second.has("file-b")).toBe(true);
      expect(
        getOrCreateComposerDraftPayloads(
          "new-a",
          () => new Set<string>(),
          (set) => set.clear(),
        ),
      ).toBe(first);

      // Once mount effects run, both stay pinned even when 21 unmounted drafts churn through.
      unmounts.push(markComposerDraftMounted("new-a"));
      unmounts.push(markComposerDraftMounted("new-b"));

      const oldestUnmounted = getOrCreateComposerDraftPayloads(
        "unmounted-0",
        () => new Set(["u-0"]),
        (set) => set.clear(),
      );
      for (let index = 1; index <= 20; index += 1) {
        getOrCreateComposerDraftPayloads(
          `unmounted-${index}`,
          () => new Set([`u-${index}`]),
          (set) => set.clear(),
        );
      }

      expect(oldestUnmounted.size).toBe(0);
      expect(first.has("file-a")).toBe(true);
      expect(second.has("file-b")).toBe(true);

      // Unmounting previously pinned drafts still enforces the 20-entry unmounted cap while keeping the most recently unmounted ones.
      while (unmounts.length > 0) {
        unmounts.shift()?.();
      }
      expect(pinnedSets[0]?.size).toBe(0);
      expect(pinnedSets[1]?.size).toBe(0);
      expect(first.has("file-a")).toBe(true);
      expect(second.has("file-b")).toBe(true);
    } finally {
      while (unmounts.length > 0) {
        unmounts.pop()?.();
      }
      clearAllComposerDraftHistory();
    }
  });
});
