import { filePreviewKind } from "@onicode/shared/filePreview";
import { audioMimeTypeFromExtension } from "@onicode/shared/mediaPreview";

const UNPLAYABLE_ANDROID_AUDIO_MIME = new Set([
  "audio/aiff",
  "audio/x-aiff",
  "audio/aifc",
  "audio/x-aifc",
]);

function isAiffFileName(name: string): boolean {
  const check = (candidate: string): boolean | null => {
    const dot = candidate.lastIndexOf(".");
    if (dot < 0) return null;
    const extension = candidate.slice(dot).toLowerCase();
    if (!/^\.[a-z0-9-]+$/i.test(extension)) return null;
    return (
      extension === ".aif" ||
      extension === ".aifc" ||
      audioMimeTypeFromExtension(extension) === "audio/aiff"
    );
  };
  // Inspect the literal path first so `#` and `?` inside filenames (e.g. `notes/speech#1.aiff`)
  // are not truncated; fall back to stripping query/fragment suffixes for URLs.
  const literal = check(name);
  if (literal !== null) return literal;
  const stripped = name.split(/[?#]/, 1)[0] ?? "";
  return stripped !== name && check(stripped) === true;
}

/** Android's ExoPlayer (expo-audio) has no AIFF container extractor; iOS AVPlayer plays it natively. */
export function isAudioSupportedOnPlatform(
  file: { readonly name: string; readonly mimeType?: string },
  platform: string,
): boolean {
  if (platform !== "android") return true;
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime !== undefined && UNPLAYABLE_ANDROID_AUDIO_MIME.has(mime)) return false;
  return !isAiffFileName(file.name);
}

export function inlineFilePreviewKind(
  file: { readonly name: string; readonly mimeType?: string },
  platform = "ios",
) {
  return filePreviewKind(file) === "audio" && isAudioSupportedOnPlatform(file, platform)
    ? "audio"
    : null;
}

export function isPdfFile(file: { readonly name: string; readonly mimeType?: string }): boolean {
  const mimeType = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mimeType && mimeType !== "application/octet-stream") return mimeType === "application/pdf";
  return /\.pdf$/i.test(file.name.split(/[?#]/, 1)[0] ?? "");
}
