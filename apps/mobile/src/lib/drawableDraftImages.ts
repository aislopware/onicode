import type { FilePreviewItem, FilePreviewSource } from "../components/ui/FilePreviewModal.types";
import {
  type DraftComposerAttachment,
  type FileBackedComposerAttachment,
  isComposerImageAttachment,
  isFileBackedComposerAttachment,
} from "./composerImages";

/** A draft's own stored image, which Draw can replace; inline ones from older drafts cannot be. */
export function drawableDraftImage(
  attachments: ReadonlyArray<DraftComposerAttachment>,
  item: FilePreviewItem,
): FileBackedComposerAttachment | undefined {
  if (item.kind !== "image" || !("attachment" in item)) return undefined;
  const attachment = attachments.find((candidate) => candidate.id === item.attachment.id);
  return attachment &&
    isFileBackedComposerAttachment(attachment) &&
    isComposerImageAttachment(attachment)
    ? attachment
    : undefined;
}

/** Marks the draft's drawable images in a preview and its gallery. */
export function withDrawableDraftImages(
  source: FilePreviewSource,
  attachments: ReadonlyArray<DraftComposerAttachment>,
): FilePreviewSource {
  const mark = <Item extends FilePreviewItem>(item: Item): Item =>
    drawableDraftImage(attachments, item) ? { ...item, drawable: true } : item;
  return {
    ...mark(source),
    ...(source.gallery ? { gallery: source.gallery.map(mark) } : {}),
  };
}
