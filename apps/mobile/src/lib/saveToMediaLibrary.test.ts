import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({ saveToMediaLibrary: vi.fn(async () => {}) }));

vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("react-native", () => ({ Platform: { OS: "android", Version: 34 } }));

import { mediaLibraryKind, saveToMediaLibrary } from "./saveToMediaLibrary";

it("hands the native module a lowercase MIME type, which picks the gallery folder", async () => {
  expect(mediaLibraryKind("Video/MP4")).toBe("video");

  await saveToMediaLibrary("file:///cache/clip.mp4", "Video/MP4; codecs=avc1", "clip.mp4");

  expect(native.saveToMediaLibrary).toHaveBeenCalledWith(
    "file:///cache/clip.mp4",
    "video/mp4",
    "clip.mp4",
  );
});

it.each([
  ["ERR_PHOTOS_NOT_ALLOWED", "Allow Onicode to add photos in Settings."],
  ["ERR_PICTURES_SAVE_FAILED", "The image could not be saved to Pictures."],
  ["ERR_MOVIES_SAVE_FAILED", "The video could not be saved to Movies."],
  ["ERR_PHOTOS_VIDEO_SAVE_FAILED", "Photos could not save this video."],
  ["ERR_VIDEO_MISSING", "The video is no longer available."],
  ["ERR_UNEXPECTED", "Native text"],
])("shows %s in the UI language, and system errors as they are", async (code, message) => {
  native.saveToMediaLibrary.mockRejectedValueOnce(
    Object.assign(new Error("Native text"), { code }),
  );
  await expect(saveToMediaLibrary("file:///a.png", "image/png", "a.png")).rejects.toThrow(message);
});
