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

export const OniFsWriteInput = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  createDirs: Schema.optional(Schema.Boolean),
});
export type OniFsWriteInput = typeof OniFsWriteInput.Type;

export const OniFsEditInput = Schema.Struct({
  path: Schema.String,
  oldString: Schema.String.check(Schema.isMinLength(1)),
  newString: Schema.String,
  replaceAll: Schema.optional(Schema.Boolean),
});
export type OniFsEditInput = typeof OniFsEditInput.Type;

export const OniFsRemoveInput = Schema.Struct({
  path: Schema.String,
  recursive: Schema.optional(Schema.Boolean),
});
export type OniFsRemoveInput = typeof OniFsRemoveInput.Type;

const writeOp = (op: string, inputSchema: OpMeta["inputSchema"]): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access: "write",
  taint: "none",
  directOnly: false,
  directEquivalent: "Edit",
  inputSchema,
});

/** Reads stand in for the provider's own `Read` and writes for its `Edit`, so only rules on those reach them. */
export const ONI_FS_OPS: ReadonlyArray<OpMeta> = [
  {
    op: "oni.fs.read",
    tool: "oni.fs.read",
    server: "onicode",
    access: "read",
    taint: "none",
    directOnly: false,
    directEquivalent: "Read",
    inputSchema: OniFsReadInput,
  },
  {
    op: "oni.fs.lines",
    tool: "oni.fs.lines",
    server: "onicode",
    access: "read",
    taint: "none",
    directOnly: false,
    directEquivalent: "Read",
    inputSchema: OniFsLinesInput,
  },
  writeOp("oni.fs.write", OniFsWriteInput),
  writeOp("oni.fs.edit", OniFsEditInput),
  writeOp("oni.fs.remove", OniFsRemoveInput),
];

export const makeRuns = Effect.gen(function* () {
  const fs = yield* OniFs.OniFs;
  return {
    "oni.fs.read": (ctx, args) => fs.read(ctx, args as OniFsReadInput),
    "oni.fs.lines": (ctx, args) => fs.lines(ctx, args as OniFsLinesInput),
    "oni.fs.write": (ctx, args) => fs.write(ctx, args as OniFsWriteInput),
    "oni.fs.edit": (ctx, args) => fs.edit(ctx, args as OniFsEditInput),
    "oni.fs.remove": (ctx, args) => fs.remove(ctx, args as OniFsRemoveInput),
  } satisfies OpRuns;
});
