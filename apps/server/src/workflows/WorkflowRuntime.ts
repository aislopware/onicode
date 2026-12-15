// Workflows in the running server: every file in one folder defines some, and the folder can
// change while the server runs. A file that loads replaces what it defined before; one that does
// not keeps its last good version running. With no definitions there is no engine, unless runs
// from before are kept: then one with nothing registered serves their history.
import * as NodeAsyncHooks from "node:async_hooks";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the CommonJS cache is cleared in the same tick as the import.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import type {
  WorkflowDefinitionChangeResult,
  WorkflowDefinitionFiles,
  WorkflowDefinitionProblem,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  canonicalTreeManifestHash,
  sha256HexBytes,
  validatePortableTreePaths,
} from "../skills/skillTree.ts";
import { pollUnreportedChanges, watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { engineTag, text } from "./labels.ts";
import type { WorkflowDefinition } from "./workflow.ts";
import {
  DEFAULT_WORKFLOW_CONTROL_STATE,
  makeInMemoryWorkflowTriggerControl,
  type WorkflowLocalControlState,
  WorkflowTriggerControl,
} from "./workflowTriggerControl.ts";
import type * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import * as Workflows from "./Workflows.ts";

/** A folder of definition files, or one file, in place of the folder in the Onicode home. */
const definitionsOverride = Config.String("ONICODE_WORKFLOWS").pipe(Config.option);

// An editor saves in several writes, and a save from here is followed by its own file event.
const RELOAD_SETTLE = "300 millis";
// How often a change held back by unfinished runs, or an engine that did not start, is tried
// again, so it goes in once the runs end or the failure clears.
const HELD_RETRY = "15 seconds";
// A folder that could not be listed is looked at again, since no file event may follow.
const LIST_RETRY = "30 seconds";
// A leading dot is how a file is kept out: a draft being checked, an editor's swap file.
// One name in the folder, never a path: the name is also the key a save and a removal go by.
const DEFINITION_FILE = /^[A-Za-z0-9_][\w.-]*\.(ts|mts|js|mjs)$/;
const NAMING =
  "Name the file with letters, digits, dashes, underscores and dots, ending in .ts: for example release.ts.";

export class WorkflowDefinitionsLoadError extends Schema.TaggedError<WorkflowDefinitionsLoadError>()(
  "WorkflowDefinitionsLoadError",
  { module: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not load workflow definitions from ${this.module}.`;
  }
}

export class WorkflowImportClosureError extends Schema.TaggedError<WorkflowImportClosureError>()(
  "WorkflowImportClosureError",
  {
    reason: Schema.Literals([
      "invalid_entry",
      "bare_specifier",
      "outside_root",
      "unsafe_path",
      "missing_import",
      "io",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface WorkflowImportClosureFile {
  /** Path relative to `<home>/workflows`, `/`-separated. */
  readonly relativePath: string;
  readonly content: string;
  readonly sha256: string;
}

export interface WorkflowImportClosure {
  /** Top-level entry filename (e.g. `release.ts`). */
  readonly entryFile: string;
  /** Entry file plus every resolved relative helper file inside `<home>/workflows`. */
  readonly files: ReadonlyArray<WorkflowImportClosureFile>;
  readonly closureHash: string;
}

/** Strict staging path outside `<home>/workflows` (never dot-prefixed inside `<home>/workflows`). */
export const workflowProfileStagingDir = (stateDir: string, path: Path.Path): string =>
  path.join(stateDir, "profile-staging", "workflows");

const SYNCED_CLOSURE_ROOT = "_synced";
const SYNCED_WORKFLOW_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ts$/;
const SYNCED_CLOSURE_DIR_PATTERN = /^_synced\/[0-9a-f]{16,64}$/;

export function isValidSyncedWorkflowFilename(name: string): boolean {
  return (
    SYNCED_WORKFLOW_FILENAME_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function syncedWorkflowClosureDirName(workflowKey: string): string {
  return sha256HexBytes(new TextEncoder().encode(workflowKey)).slice(0, 24);
}

function isValidSyncedClosureDir(closureDir: string): boolean {
  return (
    SYNCED_CLOSURE_DIR_PATTERN.test(closureDir) &&
    !closureDir.includes("..") &&
    !closureDir.includes("\\") &&
    !closureDir.includes("\0")
  );
}

const IMPORT_SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"'\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
] as const;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ");
}

/** Extracts static/dynamic import and require string specifiers from a TS/JS file. */
export function extractImportSpecifiers(source: string): ReadonlyArray<string> {
  const cleaned = stripJsComments(source);
  const specifiers: Array<string> = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(cleaned);
    while (match !== null) {
      if (match[1] !== undefined) specifiers.push(match[1]);
      match = pattern.exec(cleaned);
    }
  }
  return specifiers;
}

function hashWorkflowClosure(files: ReadonlyArray<WorkflowImportClosureFile>): string {
  return canonicalTreeManifestHash(
    files.map((file) => ({ path: file.relativePath, exec: false, sha256: file.sha256 })),
  );
}

/**
 * Collects a workflow's complete local import closure inside `workflowsDir`. Rejects bare npm
 * specifiers and any relative/symlinked import escaping `workflowsDir`.
 */
export const collectWorkflowImportClosure = Effect.fn("WorkflowRuntime.collectImportClosure")(
  function* (workflowsDir: string, entryFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!DEFINITION_FILE.test(entryFile)) {
      return yield* new WorkflowImportClosureError({
        reason: "invalid_entry",
        detail: `Invalid workflow entry filename: ${entryFile}`,
      });
    }
    const realRoot = yield* fs.realPath(workflowsDir).pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowImportClosureError({
            reason: "io",
            detail: `Could not resolve workflows directory: ${String(cause)}`,
          }),
      ),
    );
    const isInsideRoot = (candidate: string) => candidate.startsWith(`${realRoot}${path.sep}`);

    const resolveHelperFile = Effect.fnUntraced(function* (
      fromAbsolute: string,
      specifier: string,
    ) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        return yield* new WorkflowImportClosureError({
          reason: "bare_specifier",
          detail: `Synced workflow cannot import non-relative specifier "${specifier}".`,
        });
      }
      const base = path.resolve(path.dirname(fromAbsolute), specifier);
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.mts`,
        `${base}.js`,
        `${base}.mjs`,
        path.join(base, "index.ts"),
        path.join(base, "index.mts"),
        path.join(base, "index.js"),
        path.join(base, "index.mjs"),
      ];
      for (const candidate of candidates) {
        const stat = yield* fs.stat(candidate).pipe(Effect.option);
        if (Option.isNone(stat) || stat.value.type !== "File") continue;
        const resolved = yield* fs.realPath(candidate).pipe(
          Effect.tapError((cause) =>
            Effect.logDebug("workflow.import_closure.realpath_failed", { specifier, cause }),
          ),
          Effect.mapError(
            () =>
              new WorkflowImportClosureError({
                reason: "outside_root",
                detail: `Import "${specifier}" could not be resolved safely.`,
              }),
          ),
        );
        if (!isInsideRoot(resolved)) {
          return yield* new WorkflowImportClosureError({
            reason: "outside_root",
            detail: `Import "${specifier}" escapes ${workflowsDir}.`,
          });
        }
        return resolved;
      }
      // Also check if the raw unresolved target already escapes the root.
      if (!isInsideRoot(base)) {
        return yield* new WorkflowImportClosureError({
          reason: "outside_root",
          detail: `Import "${specifier}" escapes ${workflowsDir}.`,
        });
      }
      return yield* new WorkflowImportClosureError({
        reason: "missing_import",
        detail: `Could not resolve relative import "${specifier}" from ${path.basename(fromAbsolute)}.`,
      });
    });

    const entryPath = path.join(realRoot, entryFile);
    const entryReal = yield* fs.realPath(entryPath).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("workflow.import_closure.entry_realpath_failed", { entryFile, cause }),
      ),
      Effect.mapError(
        () =>
          new WorkflowImportClosureError({
            reason: "invalid_entry",
            detail: `Workflow entry ${entryFile} does not exist in ${workflowsDir}.`,
          }),
      ),
    );
    if (!isInsideRoot(entryReal)) {
      return yield* new WorkflowImportClosureError({
        reason: "outside_root",
        detail: `Workflow entry ${entryFile} resolves outside ${workflowsDir}.`,
      });
    }

    const visited = new Map<string, WorkflowImportClosureFile>();
    const queue: Array<string> = [entryReal];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const relativePath = path.relative(realRoot, current).split(path.sep).join("/");
      if (visited.has(relativePath)) continue;
      const content = yield* fs.readFileString(current).pipe(
        Effect.mapError(
          (cause) =>
            new WorkflowImportClosureError({
              reason: "io",
              detail: `Could not read ${relativePath}: ${String(cause)}`,
            }),
        ),
      );
      const sha256 = sha256HexBytes(new TextEncoder().encode(content));
      visited.set(relativePath, { relativePath, content, sha256 });
      for (const specifier of extractImportSpecifiers(content)) {
        const resolved = yield* resolveHelperFile(current, specifier);
        queue.push(resolved);
      }
    }

    const files = [...visited.values()].toSorted((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
    const pathError = validatePortableTreePaths(files.map((file) => file.relativePath));
    if (pathError !== null) {
      return yield* new WorkflowImportClosureError({ reason: "unsafe_path", detail: pathError });
    }
    return {
      entryFile,
      files,
      closureHash: hashWorkflowClosure(files),
    } satisfies WorkflowImportClosure;
  },
);

function rewriteRelativeImportsForIsolatedClosure(source: string, isolatedSubdir: string): string {
  const prefix = `./${isolatedSubdir}/`;
  const rewrite = (specifier: string) =>
    specifier.startsWith("./") ? `${prefix}${specifier.slice(2)}` : specifier;
  return source
    .replace(
      /(\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])(\.\/[^"'\n]+)\2/g,
      (_match, head: string, quote: string, spec: string) =>
        `${head}${quote}${rewrite(spec)}${quote}`,
    )
    .replace(
      /(\b(?:import|require)\s*\(\s*)(["'])(\.\/[^"'\n]+)\2(\s*\))/g,
      (_match, head: string, quote: string, spec: string, tail: string) =>
        `${head}${quote}${rewrite(spec)}${quote}${tail}`,
    );
}

/**
 * Stages an incoming synced workflow closure strictly inside `stagingRoot` (outside `<home>/workflows`),
 * validating hashes and paths before any user approval occurs.
 */
export const stageSyncedWorkflowPackage = Effect.fn("WorkflowRuntime.stageSyncedPackage")(
  function* (input: {
    readonly workflowsDir: string;
    readonly stagingRoot: string;
    readonly workflowKey: string;
    readonly closure: WorkflowImportClosure;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedWorkflows = path.resolve(input.workflowsDir);
    const resolvedStaging = path.resolve(input.stagingRoot);
    if (
      resolvedStaging === resolvedWorkflows ||
      resolvedStaging.startsWith(`${resolvedWorkflows}${path.sep}`)
    ) {
      return yield* new WorkflowImportClosureError({
        reason: "unsafe_path",
        detail: "Workflow staging directory must be strictly outside <home>/workflows.",
      });
    }
    if (!isValidSyncedWorkflowFilename(input.closure.entryFile)) {
      return yield* new WorkflowImportClosureError({
        reason: "invalid_entry",
        detail: `Invalid synced workflow entry file: ${input.closure.entryFile}`,
      });
    }
    const pathError = validatePortableTreePaths(
      input.closure.files.map((file) => file.relativePath),
    );
    if (pathError !== null) {
      return yield* new WorkflowImportClosureError({ reason: "unsafe_path", detail: pathError });
    }
    for (const file of input.closure.files) {
      const actual = sha256HexBytes(new TextEncoder().encode(file.content));
      if (actual !== file.sha256) {
        return yield* new WorkflowImportClosureError({
          reason: "unsafe_path",
          detail: `Digest mismatch for ${file.relativePath} in workflow closure.`,
        });
      }
      for (const spec of extractImportSpecifiers(file.content)) {
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          return yield* new WorkflowImportClosureError({
            reason: "bare_specifier",
            detail: `Synced workflow cannot import bare specifier "${spec}".`,
          });
        }
      }
    }
    if (hashWorkflowClosure(input.closure.files) !== input.closure.closureHash) {
      return yield* new WorkflowImportClosureError({
        reason: "unsafe_path",
        detail: "Workflow import closure hash mismatch.",
      });
    }
    const keyDigest = syncedWorkflowClosureDirName(input.workflowKey);
    const stagedDir = path.join(
      resolvedStaging,
      `${keyDigest}-${input.closure.closureHash.slice(0, 12)}`,
    );
    yield* fs.remove(stagedDir, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* fs.makeDirectory(stagedDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkflowImportClosureError({
            reason: "io",
            detail: `Could not create workflow staging directory: ${String(cause)}`,
          }),
      ),
    );
    for (const file of input.closure.files) {
      const target = path.join(stagedDir, ...file.relativePath.split("/"));
      yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new WorkflowImportClosureError({
              reason: "io",
              detail: `Could not stage ${file.relativePath}: ${String(cause)}`,
            }),
        ),
      );
      yield* fs.writeFileString(target, file.content).pipe(
        Effect.mapError(
          (cause) =>
            new WorkflowImportClosureError({
              reason: "io",
              detail: `Could not write staged ${file.relativePath}: ${String(cause)}`,
            }),
        ),
      );
    }
    return { stagedDir, closureHash: input.closure.closureHash };
  },
);

export interface DrainSyncedWorkflowResult {
  readonly status: "deleted" | "draining" | "skipped";
  readonly unfinishedRuns: number;
}

/** The definition files of this server, for a person to read and change. */
export class WorkflowDefinitions extends Context.Service<
  WorkflowDefinitions,
  {
    /** The files as they are on disk now, with what is wrong with them. */
    readonly read: Effect.Effect<WorkflowDefinitionFiles>;
    /**
     * Verify `source` as the file `name`, and when nothing is wrong write it and run it from now
     * on. A file that was written can still fail to run, and then says why.
     */
    readonly save: (name: string, source: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
    /** Take a file away, unless runs still need what it defines. */
    readonly remove: (name: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
    /** Local per-workflow trigger gate (default true for local workflows, false for approved synced). */
    readonly setWorkflowTriggersEnabled: (
      workflowName: string,
      enabled: boolean,
    ) => Effect.Effect<void>;
    readonly getWorkflowControlState: (
      workflowName: string,
    ) => Effect.Effect<WorkflowLocalControlState>;
    /** Clears a corrupt-file quarantine sentinel after the user reviews trigger switches. */
    readonly clearTriggerQuarantine: () => Effect.Effect<boolean>;
    /** Stages strictly outside `<home>/workflows` and activates an approved synced import closure. */
    readonly applyApprovedSyncedWorkflow: (input: {
      readonly workflowKey: string;
      readonly stagingRoot: string;
      readonly closure: WorkflowImportClosure;
      readonly triggersEnabled?: boolean;
      readonly runsOnBlocked?: boolean;
    }) => Effect.Effect<WorkflowDefinitionChangeResult>;
    /** Stops all 5 trigger kinds immediately and deletes the synced workflow once `unfinishedRuns === 0`. */
    readonly drainAndDeleteSyncedWorkflow: (input: {
      readonly name: string;
      readonly closureDir?: string;
    }) => Effect.Effect<DrainSyncedWorkflowResult>;
    /** Deletes any draining synced workflow files whose unfinished runs have reached 0. */
    readonly reconcileDrainingWorkflows: () => Effect.Effect<ReadonlyArray<string>>;
  }
>()("onicode/workflows/WorkflowRuntime/WorkflowDefinitions") {}

const isDefinition = (value: unknown): value is WorkflowDefinition =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as WorkflowDefinition).name === "string" &&
  typeof (value as WorkflowDefinition).version === "number" &&
  typeof (value as WorkflowDefinition).body === "function" &&
  // The engine walks these at start, and a file can export an object that only looks like one.
  Array.isArray((value as WorkflowDefinition).triggers) &&
  Array.isArray((value as WorkflowDefinition).resumeAfter) &&
  typeof (value as WorkflowDefinition).asks === "object" &&
  (value as WorkflowDefinition).asks !== null;

// The API is handed to a file as globals, which the whole process shares, so files load one at
// a time. A load that was given up on still runs, so `Onicode.workflow` registers with the load whose
// code calls it, and with none once that load is over.
const loading = Semaphore.makeUnsafe(1);
// A file whose top-level code never settles would otherwise hold every later load. Real time,
// since importing a module is.
const LOAD_DEADLINE_MS = 20_000;

interface Evaluation {
  readonly registered: Array<unknown>;
  open: boolean;
}
const evaluating = new NodeAsyncHooks.AsyncLocalStorage<Evaluation>();
// Counts loads across runtimes: one started again would otherwise get back the modules of the last.
let loads = 0;
const required = NodeModule.createRequire(import.meta.url);

// A load's `?n` reaches only the file itself, so a file it imports would keep its first version.
// Packages keep theirs: they do not change while the server runs.
let reloadingImports: NodeModule.ModuleHooks | undefined;
/** The local files each load imported or failed to find, by its `?n`, so a rescan sees a helper change. */
const importsOf = new Map<string, Set<string>>();
const reloadImports = () => {
  reloadingImports ??= NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const load = context.parentURL?.startsWith("file:")
        ? /\?\d+$/.exec(context.parentURL)?.[0]
        : undefined;
      let resolved: ReturnType<typeof next>;
      try {
        resolved = next(specifier, context);
      } catch (error) {
        // A local file not created yet: kept with the rest, so creating it reaches the rescan.
        if (load !== undefined && /^\.{0,2}\//.test(specifier)) {
          importsOf.get(load)?.add(NodeURL.fileURLToPath(new URL(specifier, context.parentURL)));
        }
        throw error;
      }
      if (
        load === undefined ||
        !resolved.url.startsWith("file:") ||
        resolved.url.includes("?") ||
        resolved.url.includes("/node_modules/")
      ) {
        return resolved;
      }
      importsOf.get(load)?.add(NodeURL.fileURLToPath(resolved.url));
      return { ...resolved, url: resolved.url + load };
    },
  });
};

/** A file with no `import` or `export` loads as CommonJS, which Node keeps by path, not address. */
const forget = (file: string) => {
  delete required.cache[file];
  try {
    delete required.cache[NodeFS.realpathSync(file)];
  } catch {
    // Gone already, so nothing can be kept under its real path either.
  }
};

const within = <A>(work: Promise<A>, ms: number): Promise<A | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- an import runs on real time, not a test clock.
    timer = setTimeout(resolve, ms, undefined);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const evaluate = async (url: string, evaluation: Evaluation): Promise<ReadonlyArray<unknown>> => {
  const api = await import("./api.ts");
  const { Duration, Effect: effect, Option: option, Schedule, Schema: schema, ...onicode } = api;
  const workflow = ((...input: Parameters<typeof api.workflow>) => {
    const current = evaluating.getStore();
    if (current === undefined || !current.open) {
      throw new Error(
        "Onicode.workflow was called after its file finished loading. Call it at the top of the file.",
      );
    }
    const definition = api.workflow(...input);
    current.registered.push(definition);
    return definition;
  }) as typeof api.workflow;
  Object.assign(globalThis, {
    Onicode: { ...onicode, workflow },
    Effect: effect,
    Schema: schema,
    Option: option,
    Duration,
    Schedule,
  });
  const loaded = (await evaluating.run(evaluation, () => import(url))) as {
    readonly default?: unknown;
    "module.exports"?: unknown;
  };
  // A file with no `import` or `export` loads as CommonJS, whose default is its `module.exports`:
  // an empty object unless the file set one, which says nothing about what it defines.
  const commonJs = "module.exports" in loaded;
  const exported =
    commonJs &&
    typeof loaded.default === "object" &&
    loaded.default !== null &&
    !Array.isArray(loaded.default) &&
    Object.keys(loaded.default).length === 0
      ? undefined
      : loaded.default;
  // One workflow exported by itself is as good as a list of one.
  const listed =
    exported === undefined
      ? []
      : Array.isArray(exported)
        ? exported
        : isDefinition(exported)
          ? [exported]
          : undefined;
  if (listed === undefined) {
    throw new Error(
      "The default export is not a workflow or a list of them. Call Onicode.workflow(…), or export what it returned.",
    );
  }
  return [...new Set([...evaluation.registered, ...listed])];
};

/**
 * The workflows a file defines: every `Onicode.workflow(…)` it calls, and any list it exports.
 * `load` tells one loading of a file from the next: Node keeps a module by its address, so the
 * same address would give back the file as it was the first time. `imports` collects the local
 * files it imported, including ones it could not find.
 */
export const loadDefinitions = Effect.fn("WorkflowRuntime.loadDefinitions")(function* (
  module: string,
  load = 0,
  imports = new Set<string>(),
  deadlineMs = LOAD_DEADLINE_MS,
) {
  const path = yield* Path.Path;
  const file = path.resolve(module);
  const url = NodeURL.pathToFileURL(file).href + (load === 0 ? "" : `?${load}`);
  const definitions = yield* Effect.tryPromise({
    try: () => {
      const evaluation: Evaluation = { registered: [], open: true };
      forget(file);
      reloadImports();
      importsOf.set(`?${load}`, imports);
      return within(evaluate(url, evaluation), deadlineMs).finally(() => {
        evaluation.open = false;
        importsOf.delete(`?${load}`);
        forget(file);
      });
    },
    catch: (cause) => new WorkflowDefinitionsLoadError({ module, cause }),
  }).pipe(loading.withPermits(1));
  if (definitions === undefined) {
    return yield* new WorkflowDefinitionsLoadError({
      module,
      cause: `It did not finish loading within ${deadlineMs / 1000} seconds. Something at the top of the file waits for good.`,
    });
  }
  if (!definitions.every(isDefinition)) {
    return yield* new WorkflowDefinitionsLoadError({
      module,
      cause:
        "Something it exports is not a workflow. Export only what `Onicode.workflow` returned.",
    });
  }
  return definitions;
});

/** What a load error says, with the line of `file` it points at when it names one. */
const loadProblem = (
  error: WorkflowDefinitionsLoadError,
  loadedFrom: string,
  file: string,
): WorkflowDefinitionProblem => {
  const cause = error.cause;
  const stack = cause instanceof Error ? (cause.stack ?? "") : "";
  const name = loadedFrom.split(/[\\/]/).at(-1) ?? loadedFrom;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Node names the place as `file:///…/name.ts:12` or `…/name.ts:12:5`, with a `?n` when reloaded.
  const match = new RegExp(`(?:^|[\\\\/])${escaped}(?:\\?\\d+)?:(\\d+)`).exec(stack);
  const line = match === null ? undefined : Number(match[1]);
  return { message: text(cause), file, ...(line === undefined ? {} : { line }) };
};

/**
 * What is wrong between files that each loaded, given the runs that have not ended, with the
 * files that could each be the cause.
 */
const definitionProblems = (
  files: ReadonlyArray<{
    readonly name: string;
    readonly definitions: ReadonlyArray<WorkflowDefinition>;
  }>,
  unfinished: ReadonlyArray<{ readonly workflow: string; readonly version: number }>,
  before: ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>> = new Map(),
): ReadonlyArray<{
  readonly problem: WorkflowDefinitionProblem;
  readonly files: ReadonlyArray<string>;
  readonly clash: boolean;
}> => {
  const where = new Map<string, Array<string>>();
  for (const file of files) {
    for (const definition of file.definitions) {
      where.set(engineTag(definition), [...(where.get(engineTag(definition)) ?? []), file.name]);
    }
  }
  const waiting = new Map<string, number>();
  for (const run of unfinished) {
    const tag = engineTag({ name: run.workflow, version: run.version });
    if (!where.has(tag)) waiting.set(tag, (waiting.get(tag) ?? 0) + 1);
  }
  return [
    ...[...where]
      .filter(([, names]) => names.length > 1)
      .map(([tag, names]) => ({
        problem: {
          message: `${tag} is defined twice, in ${[...new Set(names)].join(" and ")}. A workflow's name and version name one body.`,
        },
        files: [...new Set(names)],
        clash: true,
      })),
    ...[...waiting].map(([tag, runs]) => ({
      problem: {
        message: `${tag} is no longer defined, and ${runs} of its runs ${runs === 1 ? "has" : "have"} not ended. Keep that version until they end, or cancel them first.`,
      },
      files: [...before]
        .filter(([, definitions]) =>
          definitions.some((definition) => engineTag(definition) === tag),
        )
        .map(([name]) => name),
      clash: false,
    })),
  ];
};

/**
 * `engine` gives the layer that runs a set of definitions. It is asked for only once there is
 * something to run or `kept` says there are runs to read, since the engine's modules are not worth
 * loading for nothing. `where` is the folder of definition files, or one file.
 */
export const make = Effect.fn("WorkflowRuntime.make")(function* <E, R>(
  engine: Effect.Effect<
    (definitions: ReadonlyArray<WorkflowDefinition>) => Layer.Layer<Workflows.Workflows, E, R>
  >,
  where: string,
  kept: Effect.Effect<boolean>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(where);
  const single = DEFINITION_FILE.test(path.basename(target));
  const directory = single ? path.dirname(target) : target;
  yield* Effect.ignore(fileSystem.makeDirectory(directory, { recursive: true }));
  const outer = yield* Scope.Scope;
  const existingControl = yield* Effect.serviceOption(WorkflowTriggerControl);
  const triggerControl = Option.isSome(existingControl)
    ? existingControl.value
    : yield* makeInMemoryWorkflowTriggerControl();
  const baseServices = yield* Effect.context<R | Path.Path>();
  const services = Context.add(baseServices, WorkflowTriggerControl, triggerControl);
  const drainingFiles = new Map<
    string,
    { readonly workflowNames: ReadonlyArray<string>; readonly closureDir?: string }
  >();

  // One reload at a time, and callers during one wait for the engine that comes out of it.
  const lock = yield* Semaphore.make(1);
  let ready = Deferred.makeUnsafe<Workflows.Workflows["Service"]>();
  let engineScope: Scope.Closeable | undefined;
  let running: ReadonlyArray<WorkflowDefinition> = [];
  let imported = false;
  /** Each file and its local imports as last looked at, so one that did not change is not loaded again. */
  const seen = new Map<string, string>();
  /** The local files each file imported when it last loaded. */
  const helpers = new Map<string, ReadonlyArray<string>>();
  const snapshot = (source: string, files: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(files, (file) =>
        fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrNull)),
      ),
      (contents) => JSON.stringify([source, ...files.map((file, at) => [file, contents[at]])]),
    );
  /** The last version of each file that loaded, which runs while a newer one does not. */
  const good = new Map<string, ReadonlyArray<WorkflowDefinition>>();
  /** Files that loaded or went away since, kept apart until the change as a whole is taken. */
  const pending = new Map<string, ReadonlyArray<WorkflowDefinition> | null>();
  const broken = new Map<string, WorkflowDefinitionProblem>();
  /** Files whose change clashes with another file or drops what a run needs, and why. */
  const held = new Map<string, Array<WorkflowDefinitionProblem>>();
  let between: ReadonlyArray<WorkflowDefinitionProblem> = [];
  /** Code files in the folder that are not loaded because of their name. */
  let misnamed: ReadonlyArray<WorkflowDefinitionProblem> = [];
  let retrying = false;
  let unstarted = false;
  const readQuarantined =
    triggerControl.isQuarantined !== undefined
      ? triggerControl.isQuarantined()
      : Effect.succeed(false);
  const initialQuarantined = yield* readQuarantined;
  const state = yield* SubscriptionRef.make<{
    revision: number;
    problem: string | null;
    triggersQuarantined?: boolean;
  }>({
    revision: 0,
    problem: null,
    ...(initialQuarantined ? { triggersQuarantined: true } : {}),
  });
  const told = (problem: WorkflowDefinitionProblem) =>
    problem.file === undefined ? problem.message : `${problem.file}: ${problem.message}`;
  const report = Effect.gen(function* () {
    const problems = [...broken.values(), ...[...held.values()].flat(), ...misnamed, ...between];
    const isQuarantined = yield* readQuarantined;
    yield* SubscriptionRef.update(state, (current) => ({
      revision: current.revision + 1,
      problem: problems.length === 0 ? null : problems.map(told).join("\n"),
      ...(isQuarantined ? { triggersQuarantined: true } : {}),
    }));
  });

  /** Every name in the folder, or the one file. */
  const entries = Effect.gen(function* () {
    if (single) {
      return (yield* fileSystem.exists(target)) ? [path.basename(target)] : [];
    }
    // A folder that is not there yet is empty. One that cannot be read just now is not: it
    // fails, and what was loaded stays.
    if (!(yield* fileSystem.exists(directory))) return [];
    return (yield* fileSystem.readDirectory(directory)).toSorted();
  });
  const dirIdentity = (entry: string) =>
    Effect.map(
      fileSystem.stat(entry),
      (info) =>
        `${info.dev}:${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.birthtime)?.getTime()}`,
    );
  const statIdentity = (entry: string) =>
    Effect.map(
      fileSystem.stat(entry),
      (info) =>
        `${info.dev}:${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`,
    );
  const trackedHelpers = () => [...new Set([...helpers.values()].flat())].toSorted();
  const directoryEntriesIdentity = Effect.gen(function* () {
    // Track directory dev:ino:birthtime (not mtime) and exclude dotfiles so transient `.check-*`
    // drafts do not look like missed changes and tear down the directory watcher.
    const folder = yield* dirIdentity(directory);
    const listed = single
      ? [path.basename(target)]
      : (yield* fileSystem.readDirectory(directory))
          .filter((name) => !name.startsWith("."))
          .toSorted();
    const files = yield* Effect.forEach(
      listed,
      (name) =>
        statIdentity(path.join(directory, name)).pipe(
          Effect.map((identity) => `${name}:${identity}`),
          Effect.orElseSucceed(() => name),
        ),
      { concurrency: 8 },
    );
    return [folder, ...files] as const;
  });
  const statHelperPaths = (paths: ReadonlyArray<string>) =>
    Effect.forEach(
      paths,
      (helperPath) =>
        statIdentity(helperPath).pipe(
          Effect.map((identity) => [helperPath, `${helperPath}:${identity}`] as const),
          Effect.orElseSucceed(() => [helperPath, `${helperPath}:missing`] as const),
        ),
      { concurrency: 8 },
    );
  const formatFolderIdentity = (
    base: ReadonlyArray<string> | null,
    helperEntries: ReadonlyArray<string>,
  ) => (base === null ? "missing" : [...base, ...helperEntries].join("\n"));
  /** The folder, non-dot entries, and tracked helper imports, compared with the last read by poll. */
  const folderIdentity = Effect.gen(function* () {
    const base = yield* directoryEntriesIdentity;
    const helperStats = yield* statHelperPaths(trackedHelpers());
    return formatFolderIdentity(
      base,
      helperStats.map(([, entry]) => entry),
    );
  }).pipe(Effect.orElseSucceed(() => "missing"));
  const readIdentity = yield* SubscriptionRef.make(yield* folderIdentity);
  const definitionNames = (all: ReadonlyArray<string>) =>
    all.filter((entry) => DEFINITION_FILE.test(entry));
  const names = Effect.map(entries, definitionNames);

  /** A fresh engine for these definitions in its own scope, or the failure that stopped it. */
  const build = Effect.fn("WorkflowRuntime.build")(function* (
    definitions: ReadonlyArray<WorkflowDefinition>,
  ) {
    const scope = yield* Scope.fork(outer);
    const layerEngine = yield* engine;
    imported = true;
    const built = yield* Effect.suspend(() =>
      Layer.buildWithScope(layerEngine(definitions), scope),
    ).pipe(Effect.provideContext(services), Effect.exit);
    if (Exit.isFailure(built)) yield* Scope.close(scope, Exit.void);
    else engineScope = scope;
    return built;
  });

  const boot = Effect.fn("WorkflowRuntime.boot")(
    function* (definitions: ReadonlyArray<WorkflowDefinition>) {
      const next = Deferred.makeUnsafe<Workflows.Workflows["Service"]>();
      ready = next;
      const previous = running;
      if (engineScope !== undefined) yield* Scope.close(engineScope, Exit.void);
      engineScope = undefined;
      running = [];
      if (definitions.length === 0 && !imported && !(yield* kept)) {
        yield* Deferred.succeed(next, Workflows.disabled);
        return null;
      }
      const built = yield* build(definitions);
      if (Exit.isSuccess(built)) {
        running = definitions;
        yield* Deferred.succeed(next, Context.get(built.value, Workflows.Workflows));
        if (definitions.length > 0) {
          yield* Effect.logInfo("Workflows registered", {
            directory,
            workflows: definitions.map(engineTag),
          });
        }
        return null;
      }
      // What ran before comes back, so definitions that cannot start take nothing down.
      const restored = yield* build(previous);
      if (Exit.isSuccess(restored)) {
        running = previous;
        yield* Deferred.succeed(next, Context.get(restored.value, Workflows.Workflows));
      } else {
        // Nobody may be left waiting on an engine that never came up.
        yield* Deferred.succeed(next, Workflows.disabled);
      }
      return `The workflow engine did not start: ${text(Cause.squash(built.cause))}`;
    },
    // Once `ready` is replaced it must be settled, or every caller waits on it for good.
    Effect.uninterruptible,
  );

  // With no engine up no run can move, so the runs last seen still need their versions.
  let lastUnfinished: Effect.Success<Workflows.Workflows["Service"]["unfinished"]> = [];
  const unfinished = Effect.suspend(() =>
    running.length === 0
      ? Effect.succeed(lastUnfinished)
      : Effect.flatMap(Deferred.await(ready), (service) => service.unfinished).pipe(
          Effect.tap((runs) =>
            Effect.sync(() => {
              lastUnfinished = runs;
            }),
          ),
        ),
  );
  /** The workflows the file at `from` defines, or what is wrong with it as the file `name`. */
  const load = Effect.fn("WorkflowRuntime.load")(function* (from: string, name: string) {
    const load = ++loads;
    const imports = new Set<string>();
    const definitions = yield* loadDefinitions(from, load, imports).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    const helpers = [...imports].toSorted();
    if (definitions._tag === "Failure") {
      return { problem: loadProblem(definitions.failure, from, name), helpers } as const;
    }
    // Alone and with no runs to keep, a file can only be wrong by defining a version twice.
    const twice = definitionProblems([{ name, definitions: definitions.success }], [])[0];
    return twice === undefined
      ? ({ definitions: definitions.success, helpers } as const)
      : ({ problem: { ...twice.problem, file: name }, helpers } as const);
  });
  /** What would run with these files, in the folder's order. */
  const gathered = (files: ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>>) =>
    [...files]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, definitions]) => ({ name, definitions }));

  // Set once `reload` exists, which it schedules again; the indirection keeps its type inferred.
  let retryLater: Effect.Effect<void> = Effect.void;
  /** Take in what changed in the folder, and run the result unless something is wrong with it. */
  const reload = Effect.fn("WorkflowRuntime.reload")(function* () {
    const baseIdentity = yield* directoryEntriesIdentity.pipe(
      Effect.option,
      Effect.map(Option.getOrNull),
    );
    const priorHelperStats = new Map(yield* statHelperPaths(trackedHelpers()));
    yield* SubscriptionRef.set(
      readIdentity,
      formatFolderIdentity(baseIdentity, [...priorHelperStats.values()]),
    );
    const listed = yield* Effect.option(entries);
    if (Option.isNone(listed)) {
      yield* Effect.logWarning(
        "The workflows folder could not be read; its workflows stay as they are",
      );
      yield* retryLater;
      return false;
    }
    const present = definitionNames(listed.value);
    // A leading dot keeps a file out on purpose; any other code file left out is a surprise.
    const wasMisnamed = misnamed;
    misnamed = listed.value
      .filter((entry) => /^[^.].*\.(ts|mts|js|mjs)$/.test(entry) && !DEFINITION_FILE.test(entry))
      .map((entry) => ({ message: `It is not loaded. ${NAMING}`, file: entry }));
    const renamed =
      misnamed.map((problem) => problem.file).join("/") !==
      wasMisnamed.map((problem) => problem.file).join("/");
    let changed = false;
    let helpersChanged = false;
    for (const problem of misnamed) {
      if (!wasMisnamed.some((known) => known.file === problem.file)) {
        yield* Effect.logWarning(
          "A file in the workflows folder is not loaded because of its name",
          problem,
        );
      }
    }
    for (const name of present) {
      const file = path.join(directory, name);
      const source = yield* fileSystem.readFileString(file).pipe(Effect.option);
      if (Option.isNone(source)) continue;
      if (seen.get(name) === (yield* snapshot(source.value, helpers.get(name) ?? []))) continue;
      changed = true;
      const loaded = yield* load(file, name);
      const previousHelpers = helpers.get(name) ?? [];
      if (
        previousHelpers.length !== loaded.helpers.length ||
        previousHelpers.some((entry, index) => entry !== loaded.helpers[index])
      ) {
        helpersChanged = true;
      }
      helpers.set(name, loaded.helpers);
      seen.set(name, yield* snapshot(source.value, loaded.helpers));
      if (loaded.definitions === undefined) {
        broken.set(name, loaded.problem);
        pending.delete(name);
        yield* Effect.logWarning("A workflow definitions file was not loaded", loaded.problem);
        continue;
      }
      broken.delete(name);
      pending.set(name, loaded.definitions);
    }
    for (const name of [...seen.keys()].filter((known) => !present.includes(known))) {
      seen.delete(name);
      if ((helpers.get(name)?.length ?? 0) > 0) helpersChanged = true;
      helpers.delete(name);
      pending.set(name, null);
      broken.delete(name);
      changed = true;
    }
    if (helpersChanged && baseIdentity !== null) {
      // Keep the pre-read directory snapshot and existing helper stats so mid-reload edits stay visible.
      const nextTracked = trackedHelpers();
      const addedStats = new Map(
        yield* statHelperPaths(
          nextTracked.filter((helperPath) => !priorHelperStats.has(helperPath)),
        ),
      );
      yield* SubscriptionRef.set(
        readIdentity,
        formatFolderIdentity(
          baseIdentity,
          nextTracked.map(
            (helperPath) =>
              priorHelperStats.get(helperPath) ??
              addedStats.get(helperPath) ??
              `${helperPath}:missing`,
          ),
        ),
      );
    }
    // Asked again while something stands between files: the runs that held a version may be over.
    if (!changed && between.length === 0 && held.size === 0) {
      if (renamed) yield* report;
      return true;
    }
    const runs = yield* unfinished;
    // A change that clashes is held back like a file that does not load: that file keeps its last
    // good version, a new one stays out, and every other change is taken.
    held.clear();
    let next = new Map(good);
    let problems: ReturnType<typeof definitionProblems> = [];
    let blamed = true;
    while (blamed) {
      blamed = false;
      next = new Map(good);
      for (const [name, definitions] of pending) {
        if (held.has(name)) continue;
        if (definitions === null) next.delete(name);
        else next.set(name, definitions);
      }
      problems = definitionProblems(gathered(next), runs, good);
      for (const { problem, files: involved, clash } of problems) {
        const changing = involved.filter((name) => pending.has(name) && !held.has(name));
        // Between new files that define the same workflow, the first in the folder's order stays.
        const culprits =
          clash && changing.length === involved.length ? changing.slice(1) : changing;
        for (const name of culprits) {
          held.set(name, [...(held.get(name) ?? []), { ...problem, file: name }]);
          blamed = true;
        }
      }
    }
    if (held.size > 0) {
      yield* Effect.logWarning("Some workflow definition changes were not taken", {
        problems: [...held.values()].flat(),
      });
    }
    // What is left was so before any of these changes, so it holds none of them back.
    const standing = problems.map((entry) => entry.problem);
    if (standing.length > 0) {
      yield* Effect.logWarning("Workflow definitions have problems", { problems: standing });
    }
    const taking = [...pending.keys()].filter((name) => !held.has(name));
    // An engine that did not start is tried again, as the runs it tripped on may have ended.
    if (taking.length === 0 && !unstarted) {
      between = standing;
      yield* report;
      return true;
    }
    const failed = yield* boot(gathered(next).flatMap((file) => file.definitions));
    unstarted = failed !== null;
    // Kept pending until an engine runs them, so a retry still checks them against the runs of
    // the definitions that came back.
    if (failed === null) {
      good.clear();
      for (const [name, definitions] of next) good.set(name, definitions);
      for (const name of taking) pending.delete(name);
    }
    between = failed === null ? standing : [...standing, { message: failed }];
    yield* report;
    return true;
  });

  retryLater = Effect.suspend(() => {
    if (retrying) return Effect.void;
    retrying = true;
    return Effect.suspend(() => {
      retrying = false;
      return lock.withPermits(1)(reload());
    }).pipe(
      Effect.delay(LIST_RETRY),
      Effect.catchCause((cause) =>
        Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
      ),
      Effect.forkIn(outer),
      Effect.asVoid,
    );
  });

  yield* lock.withPermits(1)(reload());
  // No file defines anything yet, though runs kept from before may still be read.
  if (!(yield* Deferred.isDone(ready))) yield* boot([]);

  // The folder, not a file: an editor that saves by renaming replaces the file it was watching.
  // Its subfolders too, where shared helpers live, so a helper edit alone reaches the rescan.
  // A watch that fails ends after one rescan; the poll below opens it again.
  const watchFolder = Stream.unwrap(
    Effect.gen(function* () {
      const watching = yield* Deferred.make<void>();
      const markReady = () => Deferred.doneUnsafe(watching, Exit.void);
      const events = fileSystem.watch(directory, { onReady: markReady, recursive: !single }).pipe(
        Stream.as(undefined),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Stream.empty
            : Stream.fromEffectDrain(
                Effect.logWarning(
                  "Workflow definitions are not watched for changes",
                  Cause.pretty(cause),
                ),
              ),
        ),
        Stream.ensuring(Effect.sync(markReady)),
      );
      return Stream.merge(events, Stream.fromEffect(Deferred.await(watching)), {
        haltStrategy: "left",
      });
    }),
  );
  // A change no watch reported means one failed, missed its start, or sits on a replaced folder,
  // so each registers them all again and rescans.
  yield* Stream.make(false).pipe(
    Stream.concat(pollUnreportedChanges(folderIdentity, readIdentity).pipe(Stream.as(true))),
    Stream.switchMap((missed) => {
      const watched = watchDirectoryPath(directory, watchFolder);
      return missed ? Stream.concat(Stream.make(undefined), watched) : watched;
    }),
    Stream.debounce(RELOAD_SETTLE),
    Stream.runForEach(() =>
      lock
        .withPermits(1)(reload())
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
          ),
        ),
    ),
    Effect.forkIn(outer),
  );

  const reconcileDrainingUnlocked = Effect.fn("WorkflowRuntime.reconcileDraining")(function* () {
    if (drainingFiles.size === 0) return [] as ReadonlyArray<string>;
    const runs = yield* unfinished;
    const deleted: Array<string> = [];
    for (const [name, entry] of Array.from(drainingFiles.entries())) {
      if (!isValidSyncedWorkflowFilename(name)) {
        drainingFiles.delete(name);
        continue;
      }
      const activeCount = runs.filter((run) => entry.workflowNames.includes(run.workflow)).length;
      if (activeCount > 0) continue;
      yield* fileSystem.remove(path.join(directory, name), { force: true }).pipe(Effect.ignore);
      if (entry.closureDir !== undefined && isValidSyncedClosureDir(entry.closureDir)) {
        yield* fileSystem
          .remove(path.join(directory, ...entry.closureDir.split("/")), {
            recursive: true,
            force: true,
          })
          .pipe(Effect.ignore);
      }
      for (const wfName of entry.workflowNames) {
        yield* triggerControl.deleteState(wfName);
      }
      drainingFiles.delete(name);
      deleted.push(name);
    }
    if (deleted.length > 0) {
      yield* reload();
    }
    return deleted as ReadonlyArray<string>;
  });

  // Restore any persisted draining synced workflows across server restarts, and fail-closed any
  // workflow importing from `_synced/` that lost its trigger control entry (e.g. corrupt control file).
  const persistedControls = yield* triggerControl.listStates();
  const SYNCED_CLOSURE_IMPORT_PATTERN = /["']\.\/_synced\/[^"']+["']/;
  for (const [fileName, defs] of good.entries()) {
    const source = yield* fileSystem
      .readFileString(path.join(directory, fileName))
      .pipe(Effect.orElseSucceed(() => ""));
    if (!SYNCED_CLOSURE_IMPORT_PATTERN.test(source)) continue;
    for (const def of defs) {
      if (!persistedControls.has(def.name)) {
        yield* triggerControl.setState(def.name, {
          triggersEnabled: false,
          draining: false,
          syncOwned: true,
          fileName,
        });
      }
    }
  }
  const persistedDrainingByFile = new Map<
    string,
    { readonly workflowNames: Array<string>; closureDir?: string }
  >();
  for (const [wfName, control] of persistedControls.entries()) {
    if (!control.draining || control.syncOwned !== true) continue;
    if (control.fileName === undefined || !isValidSyncedWorkflowFilename(control.fileName)) {
      continue;
    }
    const existing = persistedDrainingByFile.get(control.fileName);
    if (existing === undefined) {
      persistedDrainingByFile.set(control.fileName, {
        workflowNames: [wfName],
        ...(control.closureDir !== undefined && isValidSyncedClosureDir(control.closureDir)
          ? { closureDir: control.closureDir }
          : {}),
      });
    } else {
      existing.workflowNames.push(wfName);
      if (
        existing.closureDir === undefined &&
        control.closureDir !== undefined &&
        isValidSyncedClosureDir(control.closureDir)
      ) {
        existing.closureDir = control.closureDir;
      }
    }
  }
  for (const [fileName, entry] of persistedDrainingByFile.entries()) {
    drainingFiles.set(fileName, entry);
  }
  if (drainingFiles.size > 0) {
    yield* lock.withPermits(1)(reconcileDrainingUnlocked());
  }

  yield* Effect.sleep(HELD_RETRY).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        held.size > 0 || unstarted || drainingFiles.size > 0
          ? lock.withPermits(1)(
              reconcileDrainingUnlocked().pipe(
                Effect.andThen(held.size > 0 || unstarted ? reload() : Effect.void),
              ),
            )
          : Effect.void,
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
    ),
    Effect.forever,
    Effect.forkIn(outer),
  );

  const current = Effect.suspend(() => Deferred.await(ready));
  // A watcher outlives the engine it began on: each reload hands it the next one's stream.
  const followed = <A>(pick: (service: Workflows.Workflows["Service"]) => Stream.Stream<A>) =>
    SubscriptionRef.changes(state).pipe(
      Stream.switchMap((at) =>
        Stream.unwrap(Effect.map(current, pick)).pipe(Stream.map((value) => [value, at] as const)),
      ),
    );
  const service = Workflows.Workflows.of({
    start: Effect.fn("Workflows.start")(function* (...input) {
      return yield* (yield* current).start(...input);
    }),
    signal: Effect.fn("Workflows.signal")(function* (...input) {
      return yield* (yield* current).signal(...input);
    }),
    answer: Effect.fn("Workflows.answer")(function* (...input) {
      return yield* (yield* current).answer(...input);
    }),
    resume: Effect.fn("Workflows.resume")(function* (...input) {
      return yield* (yield* current).resume(...input);
    }),
    cancel: Effect.fn("Workflows.cancel")(function* (...input) {
      return yield* (yield* current).cancel(...input);
    }),
    withdraw: Effect.fn("Workflows.withdraw")(function* (...input) {
      return yield* (yield* current).withdraw(...input);
    }),
    get: Effect.fn("Workflows.get")(function* (...input) {
      return yield* (yield* current).get(...input);
    }),
    list: Effect.fn("Workflows.list")(function* (...input) {
      return yield* (yield* current).list(...input);
    }),
    about: Effect.fn("Workflows.about")(function* (...input) {
      return yield* (yield* current).about(...input);
    }),
    waitFor: Effect.fn("Workflows.waitFor")(function* (...input) {
      // A reload replaces the engine, and a wait on the old one would never hear of the run again.
      while (true) {
        // Noted before the engine is read, so a reload that lands in between is still heard of.
        const { revision } = yield* SubscriptionRef.get(state);
        const live = yield* current;
        const reloaded = SubscriptionRef.changes(state).pipe(
          Stream.filter((at) => at.revision !== revision),
          Stream.runHead,
        );
        const waited = yield* live
          .waitFor(...input)
          .pipe(Effect.asSome, Effect.raceFirst(Effect.as(reloaded, Option.none())));
        if (Option.isSome(waited)) return waited.value;
      }
    }),
    questions: Effect.flatMap(current, (live) => live.questions),
    unfinished: Effect.flatMap(current, (live) => live.unfinished),
    hooks: Effect.flatMap(current, (live) => live.hooks),
    deliver: Effect.fn("Workflows.deliver")(function* (...input) {
      return yield* (yield* current).deliver(...input);
    }),
    stored: Effect.fn("Workflows.stored")(function* (...input) {
      return yield* (yield* current).stored(...input);
    }),
    storeSet: Effect.fn("Workflows.storeSet")(function* (...input) {
      return yield* (yield* current).storeSet(...input);
    }),
    storeDelete: Effect.fn("Workflows.storeDelete")(function* (...input) {
      return yield* (yield* current).storeDelete(...input);
    }),
    // Every reload starts a watcher over on a whole list, which is where the definition rides.
    watch: followed((live) => live.watch).pipe(
      Stream.map(([update, at]) => ("_tag" in update ? update : { ...update, definition: at })),
    ),
    counts: followed((live) => live.counts).pipe(Stream.map(([counts]) => counts)),
    sweep: Effect.flatMap(current, (live) => live.sweep),
  });

  const alone = { message: `This server reads its workflows from ${target} alone.` };
  /** Why `name` cannot be a file here, if it cannot. */
  const refused = (name: string): WorkflowDefinitionProblem | undefined =>
    single && name !== path.basename(target)
      ? alone
      : DEFINITION_FILE.test(name)
        ? undefined
        : { message: NAMING };
  /** What is wrong with the folder once `change` is made to the files that load. */
  const wouldBreak = Effect.fn("WorkflowRuntime.wouldBreak")(function* (
    change: (files: Map<string, ReadonlyArray<WorkflowDefinition>>) => void,
  ) {
    const files = new Map(good);
    change(files);
    return definitionProblems(gathered(files), yield* unfinished, good).map(
      (entry) => entry.problem,
    );
  });

  const refusal = (problems: ReadonlyArray<WorkflowDefinitionProblem>) => ({
    changed: false,
    problems,
  });
  /** What keeps a change to the file `name` from running, once it is made on disk. */
  const taken = Effect.fn("WorkflowRuntime.taken")(function* (name: string) {
    const listed = yield* reload();
    const problem = broken.get(name);
    return {
      changed: true,
      problems: listed
        ? [...(problem === undefined ? [] : [problem]), ...(held.get(name) ?? []), ...between]
        : [{ message: `${directory} could not be read just now, so the change does not run yet.` }],
    };
  });

  const save = Effect.fn("WorkflowRuntime.save")(function* (name: string, source: string) {
    const no = refused(name);
    if (no !== undefined) return refusal([no]);
    const file = path.join(directory, name);
    // Beside the real file, so what it imports resolves the same way. The dot keeps it out.
    const draft = path.join(directory, `.${name}.check-${loads + 1}${path.extname(name)}`);
    const checked = yield* fileSystem.writeFileString(draft, source).pipe(
      Effect.andThen(load(draft, name)),
      Effect.ensuring(Effect.ignore(fileSystem.remove(draft))),
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.succeed({
            problem: { message: `Could not write in ${directory}: ${text(error)}` },
          } as const),
      }),
    );
    if (!("definitions" in checked)) return refusal([checked.problem]);
    const definitions = checked.definitions;
    const problems = yield* wouldBreak((files) => files.set(name, definitions));
    if (problems.length > 0) return refusal(problems);
    const written = yield* fileSystem.writeFileString(file, source).pipe(Effect.result);
    if (written._tag === "Failure") {
      return refusal([{ message: `Could not write ${file}: ${text(written.failure)}` }]);
    }
    return yield* taken(name);
  });

  const remove = Effect.fn("WorkflowRuntime.remove")(function* (name: string) {
    const no = single ? alone : refused(name);
    if (no !== undefined) return refusal([no]);
    const problems = yield* wouldBreak((files) => files.delete(name));
    if (problems.length > 0) return refusal(problems);
    const removed = yield* fileSystem.remove(path.join(directory, name)).pipe(Effect.result);
    if (removed._tag === "Failure") {
      return refusal([{ message: `Could not delete ${name}: ${text(removed.failure)}` }]);
    }
    return yield* taken(name);
  });

  const applyApprovedSyncedWorkflow = Effect.fn("WorkflowRuntime.applyApprovedSyncedWorkflow")(
    function* (input: {
      readonly workflowKey: string;
      readonly stagingRoot: string;
      readonly closure: WorkflowImportClosure;
      readonly triggersEnabled?: boolean;
      readonly runsOnBlocked?: boolean;
    }) {
      if (
        !isValidSyncedWorkflowFilename(input.closure.entryFile) ||
        input.workflowKey.length === 0 ||
        input.workflowKey.includes("\0")
      ) {
        return refusal([
          {
            message: `Invalid synced workflow filename: ${input.closure.entryFile}`,
            file: input.closure.entryFile,
          },
        ]);
      }
      const no = refused(input.closure.entryFile);
      if (no !== undefined) return refusal([no]);
      const staged = yield* stageSyncedWorkflowPackage({
        workflowsDir: directory,
        stagingRoot: input.stagingRoot,
        workflowKey: input.workflowKey,
        closure: input.closure,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.result,
      );
      if (staged._tag === "Failure") {
        return refusal([{ message: staged.failure.detail, file: input.closure.entryFile }]);
      }
      const entry = input.closure.files.find((f) => f.relativePath === input.closure.entryFile);
      if (entry === undefined) {
        yield* fileSystem
          .remove(staged.success.stagedDir, { recursive: true, force: true })
          .pipe(Effect.ignore);
        return refusal([
          {
            message: `Workflow closure is missing entry file ${input.closure.entryFile}.`,
            file: input.closure.entryFile,
          },
        ]);
      }

      // Validate and load the staged workflow BEFORE touching any live workflow or helper files.
      const checked = yield* load(
        path.join(staged.success.stagedDir, input.closure.entryFile),
        input.closure.entryFile,
      );
      yield* fileSystem
        .remove(staged.success.stagedDir, { recursive: true, force: true })
        .pipe(Effect.ignore);
      if (!("definitions" in checked)) return refusal([checked.problem]);
      const definitions = checked.definitions;
      const problems = yield* wouldBreak((files) =>
        files.set(input.closure.entryFile, definitions),
      );
      if (problems.length > 0) return refusal(problems);

      // Never overwrite a pre-existing locally authored (non-sync-owned) workflow of the same name.
      const targetFile = path.join(directory, input.closure.entryFile);
      const existingFileDefs =
        good.get(input.closure.entryFile) ?? pending.get(input.closure.entryFile) ?? [];
      const allControlStates = yield* triggerControl.listStates();
      if (existingFileDefs.length > 0) {
        for (const existingDef of existingFileDefs) {
          const prevControl = yield* triggerControl.getState(existingDef.name);
          if (prevControl.syncOwned !== true) {
            return refusal([
              {
                message: `Refusing to overwrite locally authored workflow file ${input.closure.entryFile}.`,
                file: input.closure.entryFile,
              },
            ]);
          }
        }
      } else if (yield* fileSystem.exists(targetFile).pipe(Effect.orElseSucceed(() => false))) {
        const ownsTargetFile = Array.from(allControlStates.values()).some(
          (state) => state.syncOwned === true && state.fileName === input.closure.entryFile,
        );
        if (!ownsTargetFile) {
          return refusal([
            {
              message: `Refusing to overwrite pre-existing local workflow file ${input.closure.entryFile}.`,
              file: input.closure.entryFile,
            },
          ]);
        }
      }
      for (const definition of definitions) {
        const alreadyLoaded = Array.from(good.entries()).some(
          ([fileName, defs]) =>
            fileName !== input.closure.entryFile && defs.some((d) => d.name === definition.name),
        );
        if (alreadyLoaded) {
          return refusal([
            {
              message: `Refusing to overwrite workflow ${definition.name} owned by another local file.`,
              file: input.closure.entryFile,
            },
          ]);
        }
      }

      const helperFiles = input.closure.files.filter(
        (f) => f.relativePath !== input.closure.entryFile,
      );
      const closureSubdir =
        helperFiles.length > 0
          ? `${SYNCED_CLOSURE_ROOT}/${syncedWorkflowClosureDirName(input.workflowKey)}`
          : undefined;
      const entrySource =
        closureSubdir !== undefined
          ? rewriteRelativeImportsForIsolatedClosure(entry.content, closureSubdir)
          : entry.content;

      const obsoleteClosureDirs = new Set<string>();
      for (const existingDef of [...existingFileDefs, ...definitions]) {
        const prev = yield* triggerControl.getState(existingDef.name);
        if (
          prev.syncOwned === true &&
          prev.closureDir !== undefined &&
          prev.closureDir !== closureSubdir &&
          isValidSyncedClosureDir(prev.closureDir)
        ) {
          obsoleteClosureDirs.add(prev.closureDir);
        }
      }

      // Stage isolated helpers into a temp dir beside `_synced/<sha256Prefix>/` before touching live files.
      let helperRoot: string | undefined = undefined;
      let stagingHelperRoot: string | undefined = undefined;
      let backupHelperRoot: string | undefined = undefined;
      let hadExistingHelperRoot = false;
      if (closureSubdir !== undefined) {
        const syncedRoot = path.join(directory, SYNCED_CLOSURE_ROOT);
        const helperDirName = syncedWorkflowClosureDirName(input.workflowKey);
        helperRoot = path.join(syncedRoot, helperDirName);
        const nowMs = yield* Clock.currentTimeMillis;
        stagingHelperRoot = path.join(syncedRoot, `.tmp-${helperDirName}-${process.pid}-${nowMs}`);
        backupHelperRoot = path.join(syncedRoot, `.bak-${helperDirName}-${process.pid}-${nowMs}`);

        const stageResult = yield* Effect.gen(function* () {
          yield* fileSystem.makeDirectory(stagingHelperRoot!, { recursive: true });
          for (const helper of helperFiles) {
            const targetHelper = path.join(stagingHelperRoot!, ...helper.relativePath.split("/"));
            yield* fileSystem.makeDirectory(path.dirname(targetHelper), { recursive: true });
            yield* fileSystem.writeFileString(targetHelper, helper.content);
          }
        }).pipe(Effect.result);

        if (stageResult._tag === "Failure") {
          yield* fileSystem
            .remove(stagingHelperRoot, { recursive: true, force: true })
            .pipe(Effect.ignore);
          return refusal([
            {
              message: `Could not stage workflow helper files: ${text(stageResult.failure)}`,
              file: input.closure.entryFile,
            },
          ]);
        }

        hadExistingHelperRoot = yield* fileSystem
          .exists(helperRoot)
          .pipe(Effect.orElseSucceed(() => false));
        if (hadExistingHelperRoot) {
          yield* fileSystem
            .remove(backupHelperRoot, { recursive: true, force: true })
            .pipe(Effect.ignore);
          const backupRes = yield* fileSystem
            .rename(helperRoot, backupHelperRoot)
            .pipe(Effect.result);
          if (backupRes._tag === "Failure") {
            yield* fileSystem
              .remove(stagingHelperRoot, { recursive: true, force: true })
              .pipe(Effect.ignore);
            return refusal([
              {
                message: `Could not back up existing workflow helper directory ${helperRoot}: ${text(backupRes.failure)}`,
                file: input.closure.entryFile,
              },
            ]);
          }
        }

        const swapRes = yield* fileSystem.rename(stagingHelperRoot, helperRoot).pipe(Effect.result);
        if (swapRes._tag === "Failure") {
          if (hadExistingHelperRoot) {
            yield* fileSystem.rename(backupHelperRoot, helperRoot).pipe(Effect.ignore);
          }
          yield* fileSystem
            .remove(stagingHelperRoot, { recursive: true, force: true })
            .pipe(Effect.ignore);
          return refusal([
            {
              message: `Could not activate workflow helper directory ${helperRoot}: ${text(swapRes.failure)}`,
              file: input.closure.entryFile,
            },
          ]);
        }
      }

      // Default `triggersEnabled: false` for new installs; preserve user toggle on synced updates.
      const previousControlStates: Array<readonly [string, WorkflowLocalControlState | undefined]> =
        [];
      for (const definition of definitions) {
        const hadExisting = allControlStates.has(definition.name);
        const existingState = yield* triggerControl.getState(definition.name);
        previousControlStates.push([definition.name, hadExisting ? existingState : undefined]);
        const triggersEnabled =
          input.triggersEnabled !== undefined
            ? input.triggersEnabled
            : existingState.syncOwned === true
              ? existingState.triggersEnabled
              : false;
        yield* triggerControl.setState(definition.name, {
          triggersEnabled,
          draining: false,
          ...(input.runsOnBlocked === true ? { runsOnBlocked: true } : {}),
          syncOwned: true,
          fileName: input.closure.entryFile,
          ...(closureSubdir === undefined ? {} : { closureDir: closureSubdir }),
        });
      }
      drainingFiles.delete(input.closure.entryFile);

      const written = yield* fileSystem
        .writeFileString(targetFile, entrySource)
        .pipe(Effect.result);
      if (written._tag === "Failure") {
        if (helperRoot !== undefined) {
          yield* fileSystem
            .remove(helperRoot, { recursive: true, force: true })
            .pipe(Effect.ignore);
          if (hadExistingHelperRoot && backupHelperRoot !== undefined) {
            yield* fileSystem.rename(backupHelperRoot, helperRoot).pipe(Effect.ignore);
          }
        }
        for (const [name, prevState] of previousControlStates) {
          if (prevState === undefined) {
            yield* triggerControl.deleteState(name);
          } else {
            yield* triggerControl.setState(name, prevState);
          }
        }
        return refusal([{ message: `Could not write ${targetFile}: ${text(written.failure)}` }]);
      }
      if (hadExistingHelperRoot && backupHelperRoot !== undefined) {
        yield* fileSystem
          .remove(backupHelperRoot, { recursive: true, force: true })
          .pipe(Effect.ignore);
      }
      for (const oldDir of obsoleteClosureDirs) {
        yield* fileSystem
          .remove(path.join(directory, ...oldDir.split("/")), { recursive: true, force: true })
          .pipe(Effect.ignore);
      }
      return yield* taken(input.closure.entryFile);
    },
  );

  const drainAndDeleteSyncedWorkflow = Effect.fn("WorkflowRuntime.drainAndDeleteSyncedWorkflow")(
    function* (input: { readonly name: string; readonly closureDir?: string }) {
      if (!isValidSyncedWorkflowFilename(input.name)) {
        return { status: "skipped", unfinishedRuns: 0 } satisfies DrainSyncedWorkflowResult;
      }
      const definitions = good.get(input.name) ?? pending.get(input.name) ?? [];
      const allControlStates = yield* triggerControl.listStates();
      const persistedForFile = Array.from(allControlStates.entries()).filter(
        ([, state]) => state.syncOwned === true && state.fileName === input.name,
      );

      // Never drain or delete a local workflow that was not installed by sync.
      if (definitions.length > 0) {
        for (const def of definitions) {
          const prev = yield* triggerControl.getState(def.name);
          if (prev.syncOwned !== true) {
            return { status: "skipped", unfinishedRuns: 0 } satisfies DrainSyncedWorkflowResult;
          }
        }
      } else if (persistedForFile.length === 0) {
        return { status: "skipped", unfinishedRuns: 0 } satisfies DrainSyncedWorkflowResult;
      }

      const workflowNames = [
        ...new Set([...definitions.map((def) => def.name), ...persistedForFile.map(([n]) => n)]),
      ];
      let closureDir =
        input.closureDir !== undefined && isValidSyncedClosureDir(input.closureDir)
          ? input.closureDir
          : undefined;
      for (const wfName of workflowNames) {
        const prev = yield* triggerControl.getState(wfName);
        if (
          closureDir === undefined &&
          prev.closureDir !== undefined &&
          isValidSyncedClosureDir(prev.closureDir)
        ) {
          closureDir = prev.closureDir;
        }
        yield* triggerControl.setState(wfName, {
          ...prev,
          draining: true,
          syncOwned: true,
          fileName: input.name,
          ...(closureDir === undefined ? {} : { closureDir }),
        });
      }
      const runs = yield* unfinished;
      const unfinishedRuns = runs.filter((run) => workflowNames.includes(run.workflow)).length;
      if (unfinishedRuns === 0) {
        yield* fileSystem
          .remove(path.join(directory, input.name), { force: true })
          .pipe(Effect.ignore);
        if (closureDir !== undefined) {
          yield* fileSystem
            .remove(path.join(directory, ...closureDir.split("/")), {
              recursive: true,
              force: true,
            })
            .pipe(Effect.ignore);
        }
        for (const wfName of workflowNames) {
          yield* triggerControl.deleteState(wfName);
        }
        drainingFiles.delete(input.name);
        yield* reload();
        return { status: "deleted", unfinishedRuns: 0 } satisfies DrainSyncedWorkflowResult;
      }
      drainingFiles.set(input.name, {
        workflowNames,
        ...(closureDir === undefined ? {} : { closureDir }),
      });
      return { status: "draining", unfinishedRuns } satisfies DrainSyncedWorkflowResult;
    },
  );

  return Context.make(Workflows.Workflows, service).pipe(
    Context.add(
      WorkflowDefinitions,
      WorkflowDefinitions.of({
        read: Effect.gen(function* () {
          const files = yield* Effect.forEach(
            yield* Effect.orElseSucceed(names, () => []),
            (name) =>
              fileSystem.readFileString(path.join(directory, name)).pipe(
                Effect.orElseSucceed(() => ""),
                Effect.map((source) => {
                  const problem = broken.get(name);
                  return {
                    name,
                    source,
                    // A change waiting on an engine that did not start is what the file defines.
                    workflows: (
                      (held.has(name) ? undefined : pending.get(name)) ??
                      good.get(name) ??
                      []
                    ).map(engineTag),
                    problems: [
                      ...(problem === undefined ? [] : [problem]),
                      ...(held.get(name) ?? []),
                    ],
                  };
                }),
              ),
          );
          const at = yield* SubscriptionRef.get(state);
          // A file held back after it was deleted has no entry of its own to say so.
          const gone = [...held]
            .filter(([name]) => !files.some((file) => file.name === name))
            .flatMap(([, problems]) => problems);
          return { directory, single, files, problems: [...misnamed, ...between, ...gone], ...at };
        }),
        save: Effect.fn("WorkflowDefinitions.save")(function* (name, source) {
          return yield* lock.withPermits(1)(save(name, source));
        }),
        remove: Effect.fn("WorkflowDefinitions.remove")(function* (name) {
          return yield* lock.withPermits(1)(remove(name));
        }),
        setWorkflowTriggersEnabled: Effect.fn("WorkflowDefinitions.setWorkflowTriggersEnabled")(
          function* (workflowName, enabled) {
            const currentState = yield* triggerControl.getState(workflowName);
            yield* triggerControl.setState(workflowName, {
              ...currentState,
              triggersEnabled: enabled,
            });
          },
        ),
        getWorkflowControlState: Effect.fn("WorkflowDefinitions.getWorkflowControlState")(
          function* (workflowName) {
            return yield* triggerControl.getState(workflowName);
          },
        ),
        clearTriggerQuarantine: Effect.fn("WorkflowDefinitions.clearTriggerQuarantine")(
          function* () {
            const wasQuarantined = yield* readQuarantined;
            if (triggerControl.clearQuarantine !== undefined) {
              yield* triggerControl.clearQuarantine();
            }
            if (wasQuarantined) {
              yield* report;
            }
            return wasQuarantined;
          },
        ),
        applyApprovedSyncedWorkflow: Effect.fn("WorkflowDefinitions.applyApprovedSyncedWorkflow")(
          function* (input) {
            return yield* lock.withPermits(1)(applyApprovedSyncedWorkflow(input));
          },
        ),
        drainAndDeleteSyncedWorkflow: Effect.fn("WorkflowDefinitions.drainAndDeleteSyncedWorkflow")(
          function* (input) {
            return yield* lock.withPermits(1)(drainAndDeleteSyncedWorkflow(input));
          },
        ),
        reconcileDrainingWorkflows: Effect.fn("WorkflowDefinitions.reconcileDrainingWorkflows")(
          function* () {
            return yield* lock.withPermits(1)(reconcileDrainingUnlocked());
          },
        ),
      }),
    ),
  );
});

/**
 * Workflows behind the Labs switch. While off, `runtime` is not run: no definition file loads and
 * no engine runs, and every request is refused. Turning on runs it in a scope of its own, which
 * turning off closes; runs stay stored and go on once it is on again. `where` is as for `make`.
 */
export const gate = Effect.fn("WorkflowRuntime.gate")(function* <E, R>(
  runtime: Effect.Effect<
    Context.Context<Workflows.Workflows | WorkflowDefinitions>,
    E,
    R | Scope.Scope
  >,
  where: string,
) {
  const path = yield* Path.Path;
  const outer = yield* Scope.Scope;
  const services = yield* Effect.context<R>();
  const target = path.resolve(where);
  const single = DEFINITION_FILE.test(path.basename(target));
  const off = { message: Workflows.OFF };
  const offDefinitions = WorkflowDefinitions.of({
    read: Effect.succeed({
      directory: single ? path.dirname(target) : target,
      single,
      files: [],
      problems: [off],
      revision: 0,
      problem: null,
    }),
    save: Effect.fn("WorkflowDefinitions.save")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [off] });
    }),
    remove: Effect.fn("WorkflowDefinitions.remove")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [off] });
    }),
    setWorkflowTriggersEnabled: Effect.fn("WorkflowDefinitions.setWorkflowTriggersEnabled")(
      () => Effect.void,
    ),
    getWorkflowControlState: Effect.fn("WorkflowDefinitions.getWorkflowControlState")(() =>
      Effect.succeed(DEFAULT_WORKFLOW_CONTROL_STATE),
    ),
    clearTriggerQuarantine: Effect.fn("WorkflowDefinitions.clearTriggerQuarantine")(() =>
      Effect.succeed(false),
    ),
    applyApprovedSyncedWorkflow: Effect.fn("WorkflowDefinitions.applyApprovedSyncedWorkflow")(() =>
      Effect.succeed({ changed: false, problems: [off] }),
    ),
    drainAndDeleteSyncedWorkflow: Effect.fn("WorkflowDefinitions.drainAndDeleteSyncedWorkflow")(
      () =>
        Effect.succeed({
          status: "deleted",
          unfinishedRuns: 0,
        } satisfies DrainSyncedWorkflowResult),
    ),
    reconcileDrainingWorkflows: Effect.fn("WorkflowDefinitions.reconcileDrainingWorkflows")(() =>
      Effect.succeed([]),
    ),
  });
  const offContext = Context.make(Workflows.Workflows, Workflows.off).pipe(
    Context.add(WorkflowDefinitions, offDefinitions),
  );

  const lock = yield* Semaphore.make(1);
  let ready = Deferred.makeUnsafe<Context.Context<Workflows.Workflows | WorkflowDefinitions>>();
  Deferred.doneUnsafe(ready, Exit.succeed(offContext));
  let scope: Scope.Closeable | undefined;
  let wanted = false;
  const turns = yield* SubscriptionRef.make(0);

  const turn = Effect.fn("WorkflowRuntime.turn")(
    function* (on: boolean) {
      // Every settings write repeats the switch; a start that failed waits for it to be flipped.
      if (on === wanted) return;
      wanted = on;
      const next =
        Deferred.makeUnsafe<Context.Context<Workflows.Workflows | WorkflowDefinitions>>();
      ready = next;
      if (scope !== undefined) yield* Scope.close(scope, Exit.void);
      scope = undefined;
      if (on) {
        const opened = yield* Scope.fork(outer);
        const started = yield* runtime.pipe(
          Effect.provideService(Scope.Scope, opened),
          Effect.provideContext(services),
          Effect.exit,
        );
        if (Exit.isSuccess(started)) {
          scope = opened;
          yield* Deferred.succeed(next, started.value);
        } else {
          yield* Scope.close(opened, Exit.void);
          yield* Effect.logWarning("Workflows did not start", Cause.pretty(started.cause));
        }
      }
      if (scope === undefined) yield* Deferred.succeed(next, offContext);
      yield* SubscriptionRef.update(turns, (count) => count + 1);
      yield* Effect.logInfo(scope === undefined ? "Workflows are off" : "Workflows are on");
    },
    // Once `ready` is replaced it must be settled, or every caller waits on it for good.
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const live = Effect.suspend(() => Deferred.await(ready));
  const current = Effect.map(live, Context.get(Workflows.Workflows));
  const definitions = Effect.map(live, Context.get(WorkflowDefinitions));
  // A watcher outlives a turn: each one hands it the next service's stream.
  const followed = <A>(pick: (service: Workflows.Workflows["Service"]) => Stream.Stream<A>) =>
    SubscriptionRef.changes(turns).pipe(
      Stream.switchMap(() => Stream.unwrap(Effect.map(current, pick))),
    );
  const service = Workflows.Workflows.of({
    start: Effect.fn("Workflows.start")(function* (...input) {
      return yield* (yield* current).start(...input);
    }),
    signal: Effect.fn("Workflows.signal")(function* (...input) {
      return yield* (yield* current).signal(...input);
    }),
    answer: Effect.fn("Workflows.answer")(function* (...input) {
      return yield* (yield* current).answer(...input);
    }),
    resume: Effect.fn("Workflows.resume")(function* (...input) {
      return yield* (yield* current).resume(...input);
    }),
    cancel: Effect.fn("Workflows.cancel")(function* (...input) {
      return yield* (yield* current).cancel(...input);
    }),
    withdraw: Effect.fn("Workflows.withdraw")(function* (...input) {
      return yield* (yield* current).withdraw(...input);
    }),
    get: Effect.fn("Workflows.get")(function* (...input) {
      return yield* (yield* current).get(...input);
    }),
    list: Effect.fn("Workflows.list")(function* (...input) {
      return yield* (yield* current).list(...input);
    }),
    about: Effect.fn("Workflows.about")(function* (...input) {
      return yield* (yield* current).about(...input);
    }),
    waitFor: Effect.fn("Workflows.waitFor")(function* (...input) {
      // Off, nothing changes a run; a wait goes on once workflows are on again.
      while (true) {
        const turned = yield* SubscriptionRef.get(turns);
        const service = yield* current;
        const next = SubscriptionRef.changes(turns).pipe(
          Stream.filter((count) => count !== turned),
          Stream.runHead,
        );
        const waited = yield* service
          .waitFor(...input)
          .pipe(Effect.asSome, Effect.raceFirst(Effect.as(next, Option.none())));
        if (Option.isSome(waited)) return waited.value;
      }
    }),
    questions: Effect.flatMap(current, (service) => service.questions),
    unfinished: Effect.flatMap(current, (service) => service.unfinished),
    hooks: Effect.flatMap(current, (service) => service.hooks),
    deliver: Effect.fn("Workflows.deliver")(function* (...input) {
      return yield* (yield* current).deliver(...input);
    }),
    stored: Effect.fn("Workflows.stored")(function* (...input) {
      return yield* (yield* current).stored(...input);
    }),
    storeSet: Effect.fn("Workflows.storeSet")(function* (...input) {
      return yield* (yield* current).storeSet(...input);
    }),
    storeDelete: Effect.fn("Workflows.storeDelete")(function* (...input) {
      return yield* (yield* current).storeDelete(...input);
    }),
    watch: followed((service) => service.watch),
    counts: followed((service) => service.counts),
    sweep: Effect.flatMap(current, (service) => service.sweep),
  });

  return {
    turn,
    context: Context.make(Workflows.Workflows, service).pipe(
      Context.add(
        WorkflowDefinitions,
        WorkflowDefinitions.of({
          read: Effect.flatMap(definitions, (files) => files.read),
          save: Effect.fn("WorkflowDefinitions.save")(function* (name, source) {
            return yield* (yield* definitions).save(name, source);
          }),
          remove: Effect.fn("WorkflowDefinitions.remove")(function* (name) {
            return yield* (yield* definitions).remove(name);
          }),
          setWorkflowTriggersEnabled: Effect.fn("WorkflowDefinitions.setWorkflowTriggersEnabled")(
            function* (workflowName, enabled) {
              return yield* (yield* definitions).setWorkflowTriggersEnabled(workflowName, enabled);
            },
          ),
          getWorkflowControlState: Effect.fn("WorkflowDefinitions.getWorkflowControlState")(
            function* (workflowName) {
              return yield* (yield* definitions).getWorkflowControlState(workflowName);
            },
          ),
          clearTriggerQuarantine: Effect.fn("WorkflowDefinitions.clearTriggerQuarantine")(
            function* () {
              return yield* (yield* definitions).clearTriggerQuarantine();
            },
          ),
          applyApprovedSyncedWorkflow: Effect.fn("WorkflowDefinitions.applyApprovedSyncedWorkflow")(
            function* (input) {
              return yield* (yield* definitions).applyApprovedSyncedWorkflow(input);
            },
          ),
          drainAndDeleteSyncedWorkflow: Effect.fn(
            "WorkflowDefinitions.drainAndDeleteSyncedWorkflow",
          )(function* (input) {
            return yield* (yield* definitions).drainAndDeleteSyncedWorkflow(input);
          }),
          reconcileDrainingWorkflows: Effect.fn("WorkflowDefinitions.reconcileDrainingWorkflows")(
            function* () {
              return yield* (yield* definitions).reconcileDrainingWorkflows();
            },
          ),
        }),
      ),
    ),
  };
});

/**
 * The workflow service for this server, and its definition files: those in the `workflows`
 * folder of the Onicode home, or wherever `ONICODE_WORKFLOWS` points instead. A file that does not
 * load is reported and never stops the server. Nothing runs until `workflowsEnabled` is on.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const override = yield* definitionsOverride;
    const config = yield* ServerConfig.ServerConfig;
    const forge = Layer.succeed(WorkflowForge.WorkflowForge, yield* WorkflowForge.WorkflowForge);
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const where = Option.getOrElse(override, () => config.workflowsDir);
    const changes = yield* settings.subscribeChanges;
    const gated = yield* gate(
      make(
        Effect.map(
          Effect.promise((): Promise<typeof WorkflowEngine> => import("./WorkflowEngine.ts")),
          (engine) => (definitions) =>
            engine
              .layer(definitions)
              .pipe(Layer.provide(WorkflowAgentThreads.layer), Layer.provide(forge)),
        ),
        where,
        sql`SELECT 1 FROM workflow_runs LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orElseSucceed(() => true),
        ),
      ),
      where,
    );
    const enabled = yield* settings.getSettings.pipe(
      Effect.map((current) => current.workflowsEnabled),
      Effect.orElseSucceed(() => false),
    );
    yield* gated.turn(enabled);
    yield* changes.pipe(
      Stream.map((current) => current.workflowsEnabled),
      Stream.runForEach(gated.turn),
      Effect.forkScoped,
    );
    return gated.context;
  }),
);
