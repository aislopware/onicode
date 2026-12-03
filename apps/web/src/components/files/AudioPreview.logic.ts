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

const EXPLICITLY_UNPLAYABLE_FALLBACK_MIME = new Set([
  "audio/aiff",
  "audio/x-aiff",
  "audio/aifc",
  "audio/x-aifc",
]);

function audioExtensionMimeType(name: string): string | null {
  // Check the literal filename first so `#` and `?` in real paths (e.g. `notes/speech#1.aiff`)
  // are not truncated; only strip query/fragment suffixes when the literal suffix is not an audio extension.
  const lookup = (candidate: string): string | null => {
    const dot = candidate.lastIndexOf(".");
    if (dot < 0) return null;
    const ext = candidate.slice(dot).toLowerCase();
    if (ext === ".aif" || ext === ".aifc") return "audio/aiff";
    return audioMimeTypeFromExtension(ext);
  };
  const literal = lookup(name);
  if (literal !== null) return literal;
  const stripped = name.split(/[?#]/, 1)[0] ?? "";
  return stripped === name ? null : lookup(stripped);
}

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
  const extensionType = audioExtensionMimeType(file.name);
  if (mime?.startsWith("audio/")) {
    if (canPlayType(mime) !== "") return true;
    const canonical = CANONICAL_AUDIO_MIME[mime];
    if (canonical !== undefined && canPlayType(canonical) !== "") return true;
    if (EXPLICITLY_UNPLAYABLE_FALLBACK_MIME.has(mime)) return false;
    return extensionType !== null && canPlayType(extensionType) !== "";
  }
  return extensionType == null || canPlayType(extensionType) !== "";
}
