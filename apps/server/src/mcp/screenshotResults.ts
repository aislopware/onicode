import { OrchestratorMcpFailure } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

export const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

interface EncodedScreenshot {
  readonly screenshot?: {
    readonly mimeType?: string;
    readonly data?: string;
    readonly width?: number;
    readonly height?: number;
  };
  readonly fullScreenshot?: { readonly data?: string };
  readonly [key: string]: unknown;
}

const decodeBase64 = (data: string) => new Uint8Array(Buffer.from(data, "base64"));

/**
 * A screenshot tool's encoded result split into metadata (no `data` field anywhere) and decoded
 * pixels: `png` from `screenshot.data`, `savePng` from `fullScreenshot.data` when present.
 */
export const screenshotPixels = Effect.fnUntraced(function* (
  encodedResult: unknown,
  options: { readonly needsPixels: boolean },
) {
  const { screenshot, fullScreenshot, ...rest } = encodedResult as EncodedScreenshot;
  if (options.needsPixels && (screenshot?.mimeType !== "image/png" || !screenshot.data)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Preview snapshot did not contain requested PNG pixels.",
    });
  }
  const png = screenshot?.data ? decodeBase64(screenshot.data) : undefined;
  const savePng = fullScreenshot?.data ? decodeBase64(fullScreenshot.data) : undefined;
  const metadata = {
    ...rest,
    ...(screenshot === undefined
      ? {}
      : {
          screenshot: {
            ...(screenshot.mimeType === undefined ? {} : { mimeType: screenshot.mimeType }),
            ...(screenshot.width === undefined ? {} : { width: screenshot.width }),
            ...(screenshot.height === undefined ? {} : { height: screenshot.height }),
          },
        }),
  };
  return { metadata, png, savePng, mimeType: screenshot?.mimeType };
});
