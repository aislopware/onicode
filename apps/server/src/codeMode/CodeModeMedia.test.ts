import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import { CodeModeMedia, imageDimensions, layer as mediaLayer } from "./CodeModeMedia.ts";
import { testExecContext } from "./codeModeTestkit.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const layer = mediaLayer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-media" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("CodeModeMedia", () => {
  it("reads a JPEG's size past fill bytes and standalone markers before its frame", () => {
    // SOI, a fill byte, RST0 (no length), then SOF0 of a 3 x 2 image.
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xff, 0xd0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03,
      0x01, 0x22, 0x00,
    ]);
    assert.deepEqual(imageDimensions(jpeg), { width: 3, height: 2 });
  });

  it.effect("images attached at once still stop at the per-message count", () =>
    Effect.gen(function* () {
      const media = yield* CodeModeMedia;
      const ctx = testExecContext();
      const refs = yield* Effect.forEach(
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 2 }),
        () => media.ingestBytes(ctx, PNG, "image/png"),
      );
      const attached = yield* Effect.forEach(
        refs,
        (ref) => media.attach(ctx, ref).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      // Reads finish in any order, so which attaches win varies; how many may not.
      assert.deepEqual(
        attached
          .map((result) => (result._tag === "Success" ? "attached" : result.failure.code))
          .toSorted(),
        [
          ...Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, () => "attached"),
          "result_too_large",
          "result_too_large",
        ],
      );
      assert.lengthOf(yield* media.finish(ctx.execId), PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("image() takes a path, bytes or a ref, and refuses what is not an image", () =>
    Effect.gen(function* () {
      const media = yield* CodeModeMedia;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ctx = testExecContext();
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "shot.png");
      yield* fs.writeFile(file, PNG);
      const fromPath = yield* media.refOf(ctx, { path: file });
      const fromBytes = yield* media.refOf(ctx, { base64: PNG.toString("base64") });
      assert.deepEqual(
        [fromPath, fromBytes].map((ref) => [ref.mimeType, ref.width, ref.height, ref.bytes]),
        [
          ["image/png", 1, 1, PNG.byteLength],
          ["image/png", 1, 1, PNG.byteLength],
        ],
      );
      assert.strictEqual(yield* media.refOf(ctx, fromPath), fromPath);
      const attached = yield* media.attach(ctx, fromPath);
      assert.strictEqual(attached.mimeType, "image/png");
      const refused = yield* Effect.forEach(
        [
          { path: path.join(dir, "missing.png") },
          { base64: Buffer.from("hello").toString("base64") },
        ],
        (source) => media.refOf(ctx, source).pipe(Effect.flip),
      );
      assert.deepEqual(
        refused.map((error) => error.code),
        ["not_found", "invalid_arguments"],
      );
      // Truncated PNG (valid IHDR, missing IEND) fails decode with byte count and leaves no file.
      const config = yield* ServerConfig.ServerConfig;
      const mediaDir = codeModeThreadDirs(config.stateDir, ctx.threadId).media;
      const filesBeforeReject = (yield* fs.readDirectory(mediaDir)).toSorted();
      const truncatedPng = PNG.subarray(0, PNG.byteLength - 12);
      const truncatedFile = path.join(dir, "truncated.png");
      yield* fs.writeFile(truncatedFile, truncatedPng);
      const truncatedErr = yield* media.refOf(ctx, { path: truncatedFile }).pipe(Effect.flip);
      assert.strictEqual(truncatedErr.code, "invalid_arguments");
      assert.strictEqual(truncatedErr.reason, "decode_failed");
      assert.include(truncatedErr.message, `${truncatedPng.byteLength} bytes`);
      assert.match(truncatedErr.message, /truncated PNG/i);
      const truncatedBytesErr = yield* media
        .refOf(ctx, { base64: truncatedPng.toString("base64") })
        .pipe(Effect.flip);
      assert.strictEqual(truncatedBytesErr.code, "invalid_arguments");
      assert.strictEqual(truncatedBytesErr.reason, "decode_failed");
      assert.include(truncatedBytesErr.message, `${truncatedPng.byteLength} bytes`);
      assert.deepEqual((yield* fs.readDirectory(mediaDir)).toSorted(), filesBeforeReject);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
