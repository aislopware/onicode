import type { OniError, OpAccess, ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { ExecContext } from "./CodeModeContext.ts";

/** Step 4 adds "upstream". */
export type OpServer = "onicode" | "browser" | "computer";

export interface OpSpec {
  /** Code path, e.g. "oni.threads.read". */
  readonly op: string;
  /** The MCP tool it runs; the op name for an op with no MCP tool. */
  readonly tool: string;
  readonly server: OpServer;
  readonly access: OpAccess;
  readonly directOnly: boolean;
  /** The direct tool a user rule names; default `mcp__<server>__<tool>`. Bare for a provider tool. */
  readonly directEquivalent?: string | undefined;
  /** What the script passes, JSON-native; the interpreter decodes it before `run`. */
  readonly inputSchema: Schema.Top;
  /** Call-cap charge for the decoded arguments; default 1. */
  readonly callCost?: ((args: unknown) => number) | undefined;
  readonly run: (ctx: ExecContext, args: unknown) => Effect.Effect<unknown, OniError>;
}

export type OpMeta = Omit<OpSpec, "run">;

export type OpRuns = Readonly<Record<string, OpSpec["run"]>>;

/**
 * Joins the static catalogue to the runs every source built. A duplicate run, a catalogued op
 * with no run, or a run with no op is a programming error and dies at layer build.
 */
export const joinOpRuns = (
  catalogue: ReadonlyArray<OpMeta>,
  sources: ReadonlyArray<OpRuns>,
): ReadonlyArray<OpSpec> => {
  const runs = new Map<string, OpSpec["run"]>();
  for (const source of sources) {
    for (const [name, run] of Object.entries(source)) {
      if (runs.has(name)) throw new Error(`Code mode op ${name} has two runs.`);
      runs.set(name, run);
    }
  }
  const ops = catalogue.map((meta) => {
    const run = runs.get(meta.op);
    if (run === undefined) throw new Error(`Code mode op ${meta.op} has no run.`);
    runs.delete(meta.op);
    return { ...meta, run };
  });
  const extra = [...runs.keys()];
  if (extra.length > 0) throw new Error(`Code mode runs with no op: ${extra.join(", ")}.`);
  return ops;
};

export class CodeModeRegistry extends Context.Service<
  CodeModeRegistry,
  {
    /** `threadId` is unused until step 4 resolves `mcp.` names per thread. */
    readonly op: (name: string, threadId: ThreadId) => OpSpec | undefined;
    readonly ops: () => ReadonlyArray<OpSpec>;
  }
>()("onicode/codeMode/CodeModeRegistry") {}

export const make = Effect.fn("CodeModeRegistry.make")(function* <R>(
  sources: ReadonlyArray<Effect.Effect<OpRuns, never, R>>,
  catalogue: ReadonlyArray<OpMeta> = CODE_MODE_OP_CATALOGUE,
) {
  const built = yield* Effect.all(sources);
  // A mismatch is a programming error: it dies at layer build, so a test that builds the layer fails.
  const ops = yield* Effect.sync(() => joinOpRuns(catalogue, built));
  const byName = new Map(ops.map((op) => [op.op, op]));
  return CodeModeRegistry.of({
    op: (name) => byName.get(name),
    ops: () => ops,
  });
});
