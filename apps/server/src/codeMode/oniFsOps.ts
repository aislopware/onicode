import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { OpMeta, OpRuns } from "./CodeModeRegistry.ts";
import * as OniFs from "./OniFs.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const OniFsReadInput = Schema.Struct({
  path: Schema.String,
  offset: Schema.optional(NonNegativeInt),
  length: Schema.optional(PositiveInt),
});
export type OniFsReadInput = typeof OniFsReadInput.Type;

export const OniFsLinesInput = Schema.Struct({
  path: Schema.String,
  startLine: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt),
});
export type OniFsLinesInput = typeof OniFsLinesInput.Type;

/** Both stand in for the provider's own `Read`, so only rules on `Read` reach them. */
export const ONI_FS_OPS: ReadonlyArray<OpMeta> = [
  {
    op: "oni.fs.read",
    tool: "oni.fs.read",
    server: "onicode",
    access: "read",
    directOnly: false,
    directEquivalent: "Read",
    inputSchema: OniFsReadInput,
  },
  {
    op: "oni.fs.lines",
    tool: "oni.fs.lines",
    server: "onicode",
    access: "read",
    directOnly: false,
    directEquivalent: "Read",
    inputSchema: OniFsLinesInput,
  },
];

export const makeRuns = Effect.gen(function* () {
  const fs = yield* OniFs.OniFs;
  return {
    "oni.fs.read": (ctx, args) => fs.read(ctx, args as OniFsReadInput),
    "oni.fs.lines": (ctx, args) => fs.lines(ctx, args as OniFsLinesInput),
  } satisfies OpRuns;
});
