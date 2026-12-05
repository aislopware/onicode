import type { OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ExecContext } from "./CodeModeContext.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import type { FsLinesResult, FsReadResult } from "./fileReads.ts";
import * as HubPolicy from "./HubPolicy.ts";
import type { OniFsLinesInput, OniFsReadInput } from "./oniFsOps.ts";

/** `oni.fs` reads, confined like the provider's own `Read`; 3.1 adds writes. */
export class OniFs extends Context.Service<
  OniFs,
  {
    readonly read: (
      ctx: ExecContext,
      input: OniFsReadInput,
    ) => Effect.Effect<FsReadResult, OniError>;
    readonly lines: (
      ctx: ExecContext,
      input: OniFsLinesInput,
    ) => Effect.Effect<FsLinesResult, OniError>;
  }
>()("onicode/codeMode/OniFs") {}

const make = Effect.gen(function* () {
  const policy = yield* HubPolicy.HubPolicy;
  const spills = yield* CodeModeSpills.CodeModeSpills;
  return OniFs.of({
    read: Effect.fn("OniFs.read")(function* (ctx, input) {
      const target = yield* policy.confineRead(ctx, input.path);
      return yield* spills.read(ctx.threadId, target, input);
    }),
    lines: Effect.fn("OniFs.lines")(function* (ctx, input) {
      const target = yield* policy.confineRead(ctx, input.path);
      return yield* spills.lines(ctx.threadId, target, input);
    }),
  });
});

export const layer = Layer.effect(OniFs, make);
