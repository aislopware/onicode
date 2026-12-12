// oxlint-disable-next-line effecttsgo/node-builtin-import -- checks hardlink inodes and simulates EXDEV/EEXIST fallbacks.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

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

  it.effect(
    "attach hardlinks validated refs without copying, falls back on EXDEV/EEXIST, and re-validates size mismatches",
    () =>
      Effect.gen(function* () {
        const media = yield* CodeModeMedia;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const ctx = testExecContext();
        const ref = yield* media.ingestBytes(ctx, PNG, "image/png");
        const srcPath = path.join(
          codeModeThreadDirs(config.stateDir, ctx.threadId).media,
          `${ref.id}.png`,
        );

        const linked = yield* media.attach(ctx, ref);
        const destPath = media.attachedPath(linked);
        assert.strictEqual(NodeFS.statSync(srcPath).ino, NodeFS.statSync(destPath).ino);
        assert.deepEqual(Buffer.from(yield* media.attachedBytes(linked)), PNG);

        // Cross-device link falls back to copying the bytes cleanly.
        const exdevSpy = vi
          .spyOn(NodeFS.promises, "link")
          .mockRejectedValueOnce(Object.assign(new Error("cross-device"), { code: "EXDEV" }));
        const copied = yield* media
          .attach(ctx, ref)
          .pipe(Effect.ensuring(Effect.sync(() => exdevSpy.mockRestore())));
        assert.notStrictEqual(
          NodeFS.statSync(srcPath).ino,
          NodeFS.statSync(media.attachedPath(copied)).ino,
        );
        assert.deepEqual(Buffer.from(yield* media.attachedBytes(copied)), PNG);

        // Existing destination falls back cleanly without failing the attach.
        const eexistSpy = vi
          .spyOn(NodeFS.promises, "link")
          .mockRejectedValueOnce(Object.assign(new Error("already exists"), { code: "EEXIST" }));
        const replaced = yield* media
          .attach(ctx, ref)
          .pipe(Effect.ensuring(Effect.sync(() => eexistSpy.mockRestore())));
        assert.deepEqual(Buffer.from(yield* media.attachedBytes(replaced)), PNG);

        // A ref from another exec (not cached in this exec) still reads and validates from disk.
        const otherExec = { ...ctx, execId: testExecContext().execId };
        const fromOtherExec = yield* media.attach(otherExec, ref);
        assert.deepEqual(Buffer.from(yield* media.attachedBytes(fromOtherExec)), PNG);

        // If the cached file size changes on disk, attach falls back to re-validating bytes.
        const badRef = yield* media.ingestBytes(ctx, PNG, "image/png");
        const badSrc = path.join(
          codeModeThreadDirs(config.stateDir, ctx.threadId).media,
          `${badRef.id}.png`,
        );
        yield* fs.writeFile(badSrc, PNG.subarray(0, PNG.byteLength - 12));
        const err = yield* media.attach(ctx, badRef).pipe(Effect.flip);
        assert.strictEqual(err.code, "invalid_arguments");
        assert.strictEqual(err.reason, "decode_failed");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "attach rejects symlink swaps and same-size in-place mutations instead of trusting the hardlink cache",
    () =>
      Effect.gen(function* () {
        const media = yield* CodeModeMedia;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const ctx = testExecContext();
        const dir = yield* fs.makeTempDirectoryScoped();
        const mediaDir = codeModeThreadDirs(config.stateDir, ctx.threadId).media;

        // 1. Replacing a cached file with a symlink to a same-size non-image file forces re-validation.
        const nonImageTarget = path.join(dir, "not-an-image.txt");
        yield* fs.writeFile(nonImageTarget, Buffer.alloc(PNG.byteLength, 0x41));
        const symlinkBadRef = yield* media.ingestBytes(ctx, PNG, "image/png");
        const symlinkBadSrc = path.join(mediaDir, `${symlinkBadRef.id}.png`);
        yield* fs.remove(symlinkBadSrc);
        NodeFS.symlinkSync(nonImageTarget, symlinkBadSrc);
        const symlinkErr = yield* media.attach(ctx, symlinkBadRef).pipe(Effect.flip);
        assert.strictEqual(symlinkErr.code, "invalid_arguments");
        assert.strictEqual(symlinkErr.reason, "decode_failed");

        // 2. Replacing a cached file with a symlink to a valid PNG writes validated bytes and never hardlinks the symlink.
        const validTarget = path.join(dir, "valid-target.png");
        yield* fs.writeFile(validTarget, PNG);
        const symlinkOkRef = yield* media.ingestBytes(ctx, PNG, "image/png");
        const symlinkOkSrc = path.join(mediaDir, `${symlinkOkRef.id}.png`);
        yield* fs.remove(symlinkOkSrc);
        NodeFS.symlinkSync(validTarget, symlinkOkSrc);
        const attachedFromSymlink = yield* media.attach(ctx, symlinkOkRef);
        const attachedSymlinkPath = media.attachedPath(attachedFromSymlink);
        assert.isFalse(NodeFS.lstatSync(attachedSymlinkPath).isSymbolicLink());
        assert.notStrictEqual(
          NodeFS.statSync(validTarget).ino,
          NodeFS.statSync(attachedSymlinkPath).ino,
        );
        assert.deepEqual(Buffer.from(yield* media.attachedBytes(attachedFromSymlink)), PNG);

        // 3. Modifying a cached file in-place with the exact same byte length forces re-validation.
        const mutatedRef = yield* media.ingestBytes(ctx, PNG, "image/png");
        const mutatedSrc = path.join(mediaDir, `${mutatedRef.id}.png`);
        const beforeMtimeSec = NodeFS.lstatSync(mutatedSrc).mtimeMs / 1000;
        yield* fs.writeFile(mutatedSrc, Buffer.alloc(PNG.byteLength, 0x42));
        // Advance mtime explicitly so coarse-granularity filesystems also observe the rewrite.
        yield* fs.utimes(mutatedSrc, beforeMtimeSec + 2, beforeMtimeSec + 2);
        const mutatedErr = yield* media.attach(ctx, mutatedRef).pipe(Effect.flip);
        assert.strictEqual(mutatedErr.code, "invalid_arguments");
        assert.strictEqual(mutatedErr.reason, "decode_failed");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
