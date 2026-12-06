import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
      const ctx = testExecContext("return 1;");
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
});
