import { audioMimeTypeFromExtension } from "@onicode/shared/mediaPreview";

const CANONICAL_AUDIO_MIME: Readonly<Record<string, string>> = {
  "audio/mp3": "audio/mpeg",
  "audio/x-mp3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-mpeg3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-flac": "audio/flac",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/mp4a-latm": "audio/mp4",
  "audio/x-aac": "audio/aac",
  "audio/x-ogg": "audio/ogg",
  "audio/x-opus": "audio/ogg",
};

const EXPLICITLY_UNPLAYABLE_FALLBACK_MIME = new Set(["audio/aiff", "audio/x-aiff"]);

/**
 * Checks whether the browser audio element can decode `file`.
 * Accepts non-canonical MIME aliases (such as `audio/mp4a-latm` or `audio/x-flac`) and
 * playable extensions, while never letting an extension override an explicitly declared AIFF type.
 */
export function canPlayAudioWith(
  file: { readonly name: string; readonly mimeType?: string },
  canPlayType: (type: string) => string,
): boolean {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  const basename = file.name.split(/[?#]/, 1)[0] ?? "";
  const dot = basename.lastIndexOf(".");
  const extensionType = dot >= 0 ? audioMimeTypeFromExtension(basename.slice(dot)) : null;
  if (mime?.startsWith("audio/")) {
    if (canPlayType(mime) !== "") return true;
    const canonical = CANONICAL_AUDIO_MIME[mime];
    if (canonical !== undefined && canPlayType(canonical) !== "") return true;
    if (EXPLICITLY_UNPLAYABLE_FALLBACK_MIME.has(mime)) return false;
    return extensionType !== null && canPlayType(extensionType) !== "";
  }
  return extensionType == null || canPlayType(extensionType) !== "";
}
