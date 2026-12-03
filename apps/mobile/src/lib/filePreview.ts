import { filePreviewKind } from "@onicode/shared/filePreview";
import { audioMimeTypeFromExtension } from "@onicode/shared/mediaPreview";

/** Android's ExoPlayer (expo-audio) has no AIFF container extractor; iOS AVPlayer plays it natively. */
export function isAudioSupportedOnPlatform(
  file: { readonly name: string; readonly mimeType?: string },
  platform: string,
): boolean {
  if (platform !== "android") return true;
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "audio/aiff" || mime === "audio/x-aiff") return false;
  const basename = file.name.split(/[?#]/, 1)[0] ?? "";
  const dot = basename.lastIndexOf(".");
  const extension = dot >= 0 ? basename.slice(dot).toLowerCase() : "";
  return extension !== ".aif" && audioMimeTypeFromExtension(extension) !== "audio/aiff";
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
