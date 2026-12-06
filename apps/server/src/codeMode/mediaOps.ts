import { ImageRef } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { OpMeta, OpRuns } from "./CodeModeRegistry.ts";

export const MEDIA_OPS: ReadonlyArray<OpMeta> = [
  {
    op: "oni.images.bytes",
    tool: "oni.images.bytes",
    server: "onicode",
    access: "read",
    taint: "none",
    directOnly: false,
    inputSchema: ImageRef,
  },
];

export const makeRuns = Effect.gen(function* () {
  const media = yield* CodeModeMedia.CodeModeMedia;
  return {
    "oni.images.bytes": (ctx, args) => media.bytes(ctx, args as ImageRef),
  } satisfies OpRuns;
});
