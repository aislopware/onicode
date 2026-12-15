import { mFallback, msg, type M } from "gt-i18n";
import type { ChatAttachment } from "@onicode/contracts";
import { assistantCitationsToPlainText } from "@onicode/shared/assistantCitations";
import { replaceComposerContextReferences } from "@onicode/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@onicode/shared/composerInlineTokens";
import { markdownMathRanges } from "@onicode/shared/markdownMath";
import { voiceMessageDuration } from "@onicode/shared/speech";
import { truncate } from "@onicode/shared/String";
import { NEW_THREAD_TITLE, UNTITLED_THREAD_TITLE } from "@onicode/shared/threadTitles";

import { collectComposerModelMentions } from "../composerModelMentions.ts";

export interface ThreadTitleSeedInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<
    Pick<ChatAttachment, "type" | "name" | "sizeBytes" | "mimeType">
  >;
  readonly fallbackLabels?: ReadonlyArray<string | null | undefined>;
}

function normalizeTitleSeed(value: string): string {
  // Mentioned macOS paths can be NFD; titles show them composed.
  return assistantCitationsToPlainText(value).trim().replace(/\s+/gu, " ").normalize("NFC");
}

function modelMentionsAsSlugs(value: string): string {
  let result = "";
  let cursor = 0;
  for (const mention of collectComposerModelMentions(value)) {
    result += value.slice(cursor, mention.start) + mention.model;
    cursor = mention.end;
  }
  return result + value.slice(cursor);
}

/** A thread's title as shown. The server's own placeholders arrive in English. */
export function threadTitleText(title: string, resolve: M = mFallback): string {
  const trimmed = title.trim();
  if (trimmed === NEW_THREAD_TITLE) return resolve(msg("New thread"));
  if (trimmed === "" || trimmed === UNTITLED_THREAD_TITLE) return resolve(msg("Untitled thread"));
  return title;
}

function attachedImagesTitle(count: number, resolve: M): string {
  return count === 1 ? resolve(msg("Attached image")) : resolve(msg("Attached images"));
}

export function threadTitleTextFromPrompt(value: string, resolve: M = mFallback): string {
  const imageIds = new Set<string>();
  const prose = replaceComposerContextReferences(value, (reference) => {
    if (reference.kind === "image") {
      imageIds.add(reference.contextId);
      return "";
    }
    return reference.label;
  });
  return (
    normalizeTitleSeed(
      modelMentionsAsSlugs(composerFileLinksToPlainText(prose, markdownMathRanges)),
    ) || (imageIds.size > 0 ? attachedImagesTitle(imageIds.size, resolve) : "")
  );
}

export function deriveThreadTitleSeed(input: ThreadTitleSeedInput, resolve: M = mFallback): string {
  const text = threadTitleTextFromPrompt(input.text, resolve);
  if (text.length > 0) {
    return truncate(text);
  }

  const images = input.attachments.filter((attachment) => attachment.type === "image");
  if (images.length > 0) {
    return attachedImagesTitle(images.length, resolve);
  }

  const first = input.attachments[0];
  if (first && voiceMessageDuration(first) !== null) return resolve(msg("Voice"));
  const attachmentName = normalizeTitleSeed(first?.name ?? "");
  if (attachmentName.length > 0) {
    return truncate(resolve(msg`File: ${{ name: attachmentName }}`));
  }

  for (const label of input.fallbackLabels ?? []) {
    const normalized = normalizeTitleSeed(label ?? "");
    if (normalized.length > 0) {
      return truncate(normalized);
    }
  }

  return resolve(msg("New thread"));
}
