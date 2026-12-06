import type { OniError, OpAccess, ThreadId } from "@onicode/contracts";
import * as LocatorEngine from "@onicode/locator-engine/engine";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import { BUILT_IN_DEPS, BUILT_IN_HANDLERS, BUILT_IN_TOOLKITS } from "../mcp/builtInToolkits.ts";
import * as BuiltInOpRun from "./builtInOpRun.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { CODE_MODE_OP_ROWS } from "./codeModeOps.ts";
import * as MediaOps from "./mediaOps.ts";
import * as OniAttachmentOps from "./oniAttachmentOps.ts";
import * as OniFsOps from "./oniFsOps.ts";
import * as ExecOpRuns from "./ops/execOpRuns.ts";
import * as FetchOpRuns from "./ops/fetchOpRuns.ts";
import * as StateOpRuns from "./ops/stateOpRuns.ts";
import type { TaintClass } from "./taint.ts";
import * as BrowserRuns from "./ui/browserRuns.ts";
import * as DesktopDriver from "./ui/DesktopDriver.ts";
import * as DesktopRuns from "./ui/desktopRuns.ts";
import * as DeviceDriver from "./ui/DeviceDriver.ts";
import * as DeviceRuns from "./ui/deviceRuns.ts";
import * as UiRootPins from "./ui/UiRootPins.ts";
import { UpstreamMcpAdapter } from "./upstream/UpstreamMcpAdapter.ts";

/** `upstream`: a tool of the user's own MCP server, resolved per thread from the pool's list. */
export type OpServer = "onicode" | "browser" | "computer" | "upstream";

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
  /** Its part in the taint rule (§2.5); a source's success also sets the exec's taint latch. */
  readonly taint: TaintClass;
  /**
   * UI writes only: the arguments that carry the script's data to the page, app or device, by
   * position, or by key of an object first argument. A call whose every such argument is a
   * constant publishes nothing the script read, so it is no sink (`Manifest.dataSinks`).
   */
  readonly sinkArgs?: ReadonlyArray<number | string> | undefined;
  readonly run: (ctx: ExecContext, args: unknown) => Effect.Effect<unknown, OniError>;
}

export type OpMeta = Omit<OpSpec, "run">;

export type OpRuns = Readonly<Record<string, OpSpec["run"]>>;

/**
 * Joins the static catalogue to the runs every source built. A duplicate run, a catalogued op
 * with no run, or a run with no op is a programming error and dies at layer build.
 */
const joinOpRuns = (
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
    /** `mcp.` names resolve per thread, from the thread's last upstream tool lists. */
    readonly op: (name: string, threadId: ThreadId) => OpSpec | undefined;
    readonly ops: () => ReadonlyArray<OpSpec>;
  }
>()("onicode/codeMode/CodeModeRegistry") {}

export const make = Effect.fn("CodeModeRegistry.make")(function* <R>(
  sources: Effect.Effect<ReadonlyArray<OpRuns>, never, R>,
  catalogue: ReadonlyArray<OpMeta> = CODE_MODE_OP_CATALOGUE,
) {
  const built = yield* sources;
  // A mismatch is a programming error: it dies at layer build, so a test that builds the layer fails.
  const ops = yield* Effect.sync(() => joinOpRuns(catalogue, built));
  const byName = new Map(ops.map((op) => [op.op, op]));
  const upstream = yield* Effect.serviceOption(UpstreamMcpAdapter);
  return CodeModeRegistry.of({
    op: (name, threadId) =>
      name.startsWith("mcp.")
        ? upstream._tag === "Some"
          ? upstream.value.op(threadId, name)
          : undefined
        : byName.get(name),
    ops: () => ops,
  });
});

const T = BUILT_IN_TOOLKITS;
const rows = CODE_MODE_OP_ROWS;

/** One handler adapter per built-in toolkit that has ops; device tools run through `device.*`. */
const builtInRuns = {
  attachment: BuiltInOpRun.makeRuns(T.attachment, rows),
  environment: BuiltInOpRun.makeRuns(T.environment, rows),
  htmlRender: BuiltInOpRun.makeRuns(T.htmlRender, rows),
  htmlPreview: BuiltInOpRun.makeRuns(T.htmlPreview, rows),
  issues: BuiltInOpRun.makeRuns(T.issues, rows),
  memory: BuiltInOpRun.makeRuns(T.memory, rows),
  message: BuiltInOpRun.makeRuns(T.message, rows),
  orchestrator: BuiltInOpRun.makeRuns(T.orchestrator, rows),
  previewStandard: BuiltInOpRun.makeRuns(T.previewStandard, rows),
  previewSnapshot: BuiltInOpRun.makeRuns(T.previewSnapshot, rows),
  previewControls: BuiltInOpRun.makeRuns(T.previewControls, rows),
  project: BuiltInOpRun.makeRuns(T.project, rows),
  pullRequests: BuiltInOpRun.makeRuns(T.pullRequests, rows),
  skills: BuiltInOpRun.makeRuns(T.skills, rows),
  theme: BuiltInOpRun.makeRuns(T.theme, rows),
  thread: BuiltInOpRun.makeRuns(T.thread, rows),
  worktree: BuiltInOpRun.makeRuns(T.worktree, rows),
} satisfies Partial<Record<keyof typeof BUILT_IN_TOOLKITS, unknown>>;

/** The built-in toolkits whose tools `layer` turns into op runs. */
export const RUN_TOOLKITS = Object.keys(builtInRuns) as ReadonlyArray<
  keyof typeof BUILT_IN_TOOLKITS
>;

/**
 * Sources: one handler adapter per built-in toolkit, then the non-MCP op modules. Handlers and
 * deps are the constants `McpHttpServer` provides, so one layer graph builds each once.
 */
export const layer = Layer.effect(
  CodeModeRegistry,
  make(
    Effect.all([
      ...Object.values(builtInRuns),
      OniFsOps.makeRuns,
      OniAttachmentOps.makeRuns,
      MediaOps.makeRuns,
      BrowserRuns.makeRuns,
      DeviceRuns.makeRuns,
      DesktopRuns.makeRuns,
      ExecOpRuns.makeRuns,
      FetchOpRuns.makeRuns,
      StateOpRuns.makeRuns,
    ]),
  ),
).pipe(
  Layer.provide(BUILT_IN_HANDLERS),
  Layer.provide(BUILT_IN_DEPS),
  // The drivers take the registry's own lanes and media, so a surface lane is one permit.
  Layer.provide(Layer.mergeAll(DeviceDriver.layer, DesktopDriver.layer)),
  // Every UI surface's runs share one engine and one set of root pins.
  Layer.provide(Layer.mergeAll(LocatorEngine.layer, UiRootPins.layer)),
);
