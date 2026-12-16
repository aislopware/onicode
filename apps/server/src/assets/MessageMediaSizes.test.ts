import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { NetworkPathReachedBy } from "../workspace/networkLinks.ts";
import { readMessageMediaSizes } from "./MessageMediaSizes.ts";

// Minimal 2x3 PNG header (signature + IHDR chunk).
const PNG_2X3 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

it.effect("reads local workspace image dimensions and skips paths reaching a network share", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "oni-media-sizes-" });
    const safeImage = path.join(workspaceRoot, "ok.png");
    const uncLinkedImage = path.join(workspaceRoot, "link", "evil.png");
    yield* fs.writeFile(safeImage, PNG_2X3);

    const realPathCalls: Array<string> = [];
    const result = yield* readMessageMediaSizes(
      "![ok](ok.png) ![evil](link/evil.png)",
      workspaceRoot,
    ).pipe(
      Effect.provideService(NetworkPathReachedBy, async (_p, candidate) =>
        candidate === uncLinkedImage ? "\\\\attacker\\share\\evil.png" : null,
      ),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fs,
          realPath: (target) =>
            Effect.sync(() => {
              realPathCalls.push(target);
            }).pipe(Effect.andThen(fs.realPath(target))),
        }),
      ),
    );

    assert.deepEqual(result, { "ok.png": { width: 2, height: 3 } });
    assert.deepEqual(realPathCalls, [safeImage]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
