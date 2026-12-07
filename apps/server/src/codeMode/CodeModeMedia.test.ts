import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { CodeModeMedia, layer as mediaLayer } from "./CodeModeMedia.ts";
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
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
