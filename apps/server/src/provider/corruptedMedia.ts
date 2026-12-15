import type { OrchestrationV2ProviderFailure } from "@onicode/contracts";

import { classifyCodexManagedError, isCodexRejectedAudioInput } from "./CodexManagedErrors.ts";

export const ANTIGRAVITY_CORRUPTED_MEDIA_CODE = "CORRUPTED_MEDIA";
export const CLAUDE_CORRUPTED_MEDIA_CODE = "image_error";

const CORRUPTED_MEDIA_CODES = new Set<string>([
  ANTIGRAVITY_CORRUPTED_MEDIA_CODE,
  CLAUDE_CORRUPTED_MEDIA_CODE,
]);

export function canonicalCorruptedMediaCode(code: string | null): string {
  return code !== null && CORRUPTED_MEDIA_CODES.has(code) ? code : ANTIGRAVITY_CORRUPTED_MEDIA_CODE;
}

const CORRUPTED_MEDIA_PATTERN =
  /\b(?:the file or media data is empty, corrupted, or malformed|unable to process input image|provided image is not valid|could not process image|an image in the conversation could not be processed|image cannot be empty|does not represent a valid image|invalid image data|image does not match the provided media type)\b/i;

export function isCorruptedMediaErrorText(text: string): boolean {
  return CORRUPTED_MEDIA_PATTERN.test(text);
}

export function isCorruptedMediaFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "code" | "message">,
): boolean {
  return (
    (failure.code !== null && CORRUPTED_MEDIA_CODES.has(failure.code)) ||
    isCorruptedMediaErrorText(failure.message)
  );
}

/**
 * Failures whose bad item remains in the provider's durable native transcript so every later
 * turn on the same native session would fail the same way.
 */
export function isPoisonedHistoryFailure(
  driver: string,
  failure: Pick<OrchestrationV2ProviderFailure, "code" | "message">,
): boolean {
  if (isCorruptedMediaFailure(failure)) return true;
  if (driver === "codex") {
    return (
      failure.code === "invalid_encrypted_content" ||
      classifyCodexManagedError(failure.message)?.code === "invalid_encrypted_content" ||
      isCodexRejectedAudioInput(failure)
    );
  }
  if (driver === "antigravity") {
    return failure.code === "INVALID_THINKING_SIGNATURE";
  }
  return false;
}
