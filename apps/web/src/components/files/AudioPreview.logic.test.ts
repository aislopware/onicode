import { describe, expect, it } from "vite-plus/test";

import { canPlayAudioWith } from "./AudioPreview.logic";

const CHROMIUM_PLAYABLE = new Set([
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/mp4",
  "audio/webm",
]);

const chromiumCanPlayType = (type: string) => (CHROMIUM_PLAYABLE.has(type) ? "maybe" : "");

describe("canPlayAudioWith", () => {
  it.each([
    [{ name: "clip.mp3", mimeType: "audio/mpeg" }, true],
    [{ name: "voice.m4a", mimeType: "audio/mp4a-latm" }, true],
    [{ name: "voice.m4a", mimeType: "audio/x-m4a" }, true],
    [{ name: "track.flac", mimeType: "audio/x-flac" }, true],
    [{ name: "recording", mimeType: "audio/x-flac" }, true],
    [{ name: "voice.m4a", mimeType: "audio/x-apple-m4a" }, true],
    [{ name: "take#1.m4a", mimeType: "audio/x-apple-m4a" }, true],
    [{ name: "speech.aiff", mimeType: "audio/aiff" }, false],
    [{ name: "speech.aiff", mimeType: "audio/x-aiff" }, false],
    [{ name: "speech.aifc", mimeType: "audio/x-aifc" }, false],
    [{ name: "speech.aiff" }, false],
    [{ name: "speech.aiff?sig=1" }, false],
    [{ name: "notes/speech#1.aiff" }, false],
    [{ name: "notes#old/speech.aiff" }, false],
    [{ name: "notes/speech?1.aiff" }, false],
    [{ name: "misnamed.mp3", mimeType: "audio/aiff" }, false],
    [{ name: "misnamed.mp3", mimeType: "audio/x-aifc" }, false],
    [{ name: "track.wma", mimeType: "audio/x-ms-wma" }, false],
    [{ name: "clip.mp3", mimeType: "application/octet-stream" }, true],
  ])("classifies %j as playable=%s under Chromium codecs", (file, expected) => {
    expect(canPlayAudioWith(file, chromiumCanPlayType)).toBe(expected);
  });

  it("allows AIFF when the host browser natively reports support", () => {
    const webkitCanPlayType = (type: string) => (type === "audio/aiff" ? "maybe" : "");
    expect(
      canPlayAudioWith({ name: "speech.aiff", mimeType: "audio/aiff" }, webkitCanPlayType),
    ).toBe(true);
  });
});
