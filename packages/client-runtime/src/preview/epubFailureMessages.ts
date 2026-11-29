import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { ZIP_ERROR_MESSAGES } from "../zip/zipErrorMessages.ts";

/**
 * Text for each failure code the EPUB reader reports. Each comes from the book itself, so
 * opening it again fails the same way.
 */
export const EPUB_FAILURE_MESSAGES = {
  ...ZIP_ERROR_MESSAGES,
  "parse-failed": msg("Could not parse this file."),
  "xml-invalid": msg("This document contains invalid or unsupported XML."),
  "xml-too-deep": msg("This document is nested too deeply to preview."),
  "xml-too-much-content": msg("This document has too much content to preview."),
  "rendered-too-large": msg("The rendered document is too large to preview."),
  "epub-no-package": msg("This EPUB has no readable package."),
  "epub-chapter-count": msg("This EPUB has no chapters or too many chapters to preview."),
  "epub-no-chapters": msg("This EPUB has no readable chapters or image pages."),
  "office-too-large-expanded": msg("The expanded document is too large to preview safely."),
  "office-invalid": msg("This file is damaged or is not a valid Office document."),
  "epub-drm": msg("This ebook requires a reader that supports its DRM."),
};

/** The reader's failure in the user's language, or null for one without a known code. */
export function epubFailureText(
  code: string | null,
  resolve: MFunctionType = mFallback,
): string | null {
  if (code === null || !Object.hasOwn(EPUB_FAILURE_MESSAGES, code)) return null;
  return resolve(EPUB_FAILURE_MESSAGES[code as keyof typeof EPUB_FAILURE_MESSAGES]);
}
