import { requireNativeModule } from "expo";
import { type M, getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

const LIBRARY_IMAGE_MIME_TYPE = /^image\/(png|jpe?g|gif|webp|heic|heif)$/i;
// Photos only takes the containers AVFoundation reads; Android's MediaStore takes any of these.
const LIBRARY_VIDEO_MIME_TYPE =
  Platform.OS === "ios"
    ? /^video\/(mp4|quicktime|x-m4v)$/i
    : /^video\/(mp4|quicktime|3gpp|webm|x-matroska)$/i;

// MIME types are case-insensitive; the native modules pick video or image by prefix.
function baseMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

// Android 9 and older need a storage permission to add media, so they keep the share sheet.
export function mediaLibraryKind(mimeType: string): "image" | "video" | null {
  if (Platform.OS !== "ios" && !(Platform.OS === "android" && Platform.Version >= 29)) return null;
  const type = baseMimeType(mimeType);
  if (LIBRARY_IMAGE_MIME_TYPE.test(type)) return "image";
  if (LIBRARY_VIDEO_MIME_TYPE.test(type)) return "video";
  return null;
}

/** Adds a local image or video to Photos on iOS, or to Pictures or Movies/Onicode on Android. */
export async function saveToMediaLibrary(
  uri: string,
  mimeType: string,
  name: string,
): Promise<void> {
  try {
    await requireNativeModule<{
      saveToMediaLibrary(uri: string, mimeType: string, name: string): Promise<void>;
    }>("OniNativeControls").saveToMediaLibrary(uri, baseMimeType(mimeType), name);
  } catch (error) {
    const message = saveErrorMessage(error, await getMessages());
    throw message === null ? error : new Error(message, { cause: error });
  }
}

/** The native error's text in the UI language, or null for system errors to show as they are. */
function saveErrorMessage(error: unknown, m: M): string | null {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  switch (code) {
    case "ERR_PHOTOS_NOT_ALLOWED":
      return m(msg`Allow ${{ app: "Onicode" }} to add photos in Settings.`);
    case "ERR_PHOTOS_SAVE_FAILED":
      return m(msg("Photos could not save this image."));
    case "ERR_PHOTOS_VIDEO_SAVE_FAILED":
      return m(msg("Photos could not save this video."));
    case "ERR_IMAGE_MISSING":
      return m(msg("The image is no longer available."));
    case "ERR_VIDEO_MISSING":
      return m(msg("The video is no longer available."));
    case "ERR_PICTURES_SAVE_FAILED":
      return m(msg("The image could not be saved to Pictures."));
    case "ERR_MOVIES_SAVE_FAILED":
      return m(msg("The video could not be saved to Movies."));
    default:
      return null;
  }
}
