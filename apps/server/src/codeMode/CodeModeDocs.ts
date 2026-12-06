import { oniError, type OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { sha256Hex } from "./codeModeHash.ts";
import { codeModeRoots } from "./codeModePaths.ts";
import { CODE_MODE_BUILT_IN_TOOLS, CODE_MODE_OP_ROWS } from "./codeModeOps.ts";
import { docRewriter, emitNamespaceFile, type TypingOp } from "./codeModeTypings.ts";
import { UI_SHARED_TYPINGS } from "./ui/uiShared.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

export const CODE_MODE_INDEX_MAX_CHARS = 4_000;

/** The VM's globals and the shapes every op shares. Kept in step with `codeModePrelude.ts`. */
const CORE_DTS = `// Errors, call options, images and the script's globals.
/** What kind of failure. \`reason\` names the exact one. */
type OniErrorCode =
  | "not_found"
  | "invalid_arguments"
  | "permission_denied"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "result_too_large"
  | "call_limit"
  | "upstream_error"
  | "internal";

/** Every host call rejects with an OniError, except when its \`signal\` aborts it. */
declare class OniError extends Error {
  readonly name: "OniError";
  readonly code: OniErrorCode;
  /** The exact failure, such as \`thread_not_found\` or \`spilled\`. */
  readonly reason?: string;
  /** The method that failed, such as \`oni.issues.comment\`. */
  readonly tool?: string;
  readonly hint?: string;
  /**
   * The failure's own fields. \`rate_limited\`: \`{ retryAfterMs }\`. \`result_too_large\` with reason \`spilled\`:
   * \`{ spilled, bytes, format }\`, a path \`oni.fs.read\` and \`oni.fs.lines\` read.
   */
  readonly data?: Record<string, unknown>;
}

interface CallOptions {
  /** Aborting cancels the call on the host; the promise rejects with \`signal.reason\`. An aborted write may still have happened. */
  signal?: AbortSignal;
}

/** An image the host holds. Screenshots arrive as an ImageRef, never as bytes. */
interface ImageRef {
  readonly id: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  /** Size in bytes of the stored image. */
  readonly bytes: number;
  readonly sha256: string;
}

/** Attaches the image to this result so you see it. A statement: call it, don't await or return it. */
declare function image(ref: ImageRef): void;

declare const console: {
  log(...data: unknown[]): void;
  info(...data: unknown[]): void;
  warn(...data: unknown[]): void;
  error(...data: unknown[]): void;
  debug(...data: unknown[]): void;
};
declare function setTimeout(handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): number;
declare function clearTimeout(id: number | undefined): void;
declare function setInterval(handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): number;
declare function clearInterval(id: number | undefined): void;
declare class AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  throwIfAborted(): void;
  static timeout(ms: number): AbortSignal;
  static any(signals: Iterable<AbortSignal>): AbortSignal;
}
declare class AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}
`;

/** Ops with no MCP tool: their descriptions and results, written by hand. */
const NON_TOOL_DOCS: Readonly<
  Record<string, { readonly description: string; readonly output: string }>
> = {
  "oni.fs.read": {
    description:
      "Reads a file's text, up to 256 KiB from `offset`; read on from `nextOffset` until `eof`. Reads a spill path too.",
    output:
      "{ readonly text: string; readonly bytes: number; readonly nextOffset: number; readonly eof: boolean }",
  },
  "oni.fs.lines": {
    description:
      "Reads lines of a file, 1-based from `startLine` (default 1), `limit` lines (default 200, at most 2,000). `totalLines` is set once the end was read.",
    output: "{ readonly lines: string[]; readonly totalLines?: number; readonly eof: boolean }",
  },
  "oni.fs.write": {
    description:
      "Writes a file's whole text, replacing it. `createDirs` makes missing parent directories. Refused where Claude's own Edit would be, and in protected paths such as `.git`, `.claude/settings*` and hooks.",
    output: "{ readonly bytes: number }",
  },
  "oni.fs.edit": {
    description:
      'Replaces `oldString` with `newString` in a file. It must occur exactly once unless `replaceAll`; otherwise it throws `conflict` with `reason: "edit_mismatch"` and `data.matches`.',
    output: "{ readonly replacements: number }",
  },
  "oni.fs.remove": {
    description:
      "Deletes a file, a link (never its target) or an empty directory; `recursive` deletes a directory's tree, after checking every entry, so one refused entry deletes nothing.",
    output: "{ readonly removed: number }",
  },
  "oni.attachments.stage": {
    description:
      "Stages a workspace file as a pending upload: an image (PNG, JPEG, GIF, WebP by its bytes, at most 10 MiB) or any other file (at most 50 MiB). Pass the result in `attachments` of a send.",
    output:
      '{ readonly type: "image" | "file"; readonly id: string; readonly name: string; readonly mimeType: string; readonly sizeBytes: number }',
  },
  "oni.images.bytes": {
    description: "The bytes of an image, at most 4 MiB. The only way image bytes enter the script.",
    output: "Uint8Array",
  },
};

const EXEC_STATUS_DTS = `interface ExecStatus {
  readonly execId: string;
  readonly status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  readonly callCount: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  /** The exec's result once it ended; \`text\` is what the script returned, as JSON text. */
  readonly result?: { readonly ok: boolean; readonly execId: string; readonly text?: string; readonly error?: OniError };
}`;

const FETCH_DTS = `interface FetchInit {
  /** GET (the default) and HEAD read; any other method writes. */
  method?: string;
  headers?: Record<string, string> | ReadonlyArray<readonly [string, string]>;
  body?: string | Uint8Array | ArrayBuffer;
}
interface FetchHeaders {
  get(name: string): string | null;
  has(name: string): boolean;
  forEach(callback: (value: string, name: string) => void): void;
}
interface FetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly redirected: boolean;
  readonly headers: FetchHeaders;
  readonly bodyUsed: boolean;
  text(): Promise<string>;
  json(): Promise<any>;
  bytes(): Promise<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
/**
 * HTTP from the sandbox: https anywhere, http only to this machine, the LAN or the tailnet. A GET
 * or HEAD to a host other than localhost, 127.x or [::1], and every other method, may need the
 * user's approval. Redirects are followed for GET and HEAD only, never off localhost, and only
 * to origins the script fetches by literal URL when it names any; otherwise the 3xx is returned.
 */
function fetch(url: string, init?: FetchInit): Promise<FetchResponse>;`;

/**
 * Ops the prelude shims (`codeModeOpShims.ts`) take positional arguments, so their typings are
 * written by hand; each entry replaces the generated functions of the ops it names.
 */
const SHIM_DOCS: ReadonlyArray<{
  readonly op: string;
  readonly replaces: ReadonlyArray<string>;
  readonly declaration: string;
}> = [
  {
    op: "oni.exec.status",
    replaces: ["oni.exec.status"],
    declaration: `${EXEC_STATUS_DTS}
/** The status of an exec this thread started. */
function status(execId: string): Promise<ExecStatus>;`,
  },
  {
    op: "oni.exec.wait",
    replaces: ["oni.exec.wait"],
    declaration: `/** The status once the exec has ended or \`timeoutMs\` (default and at most 120000) passed. */
function wait(execId: string, options?: { timeoutMs?: number }): Promise<ExecStatus>;`,
  },
  {
    op: "oni.exec.stop",
    replaces: ["oni.exec.stop"],
    declaration: `/** Stops another exec of this thread, then returns its status. */
function stop(execId: string): Promise<ExecStatus>;`,
  },
  { op: "oni.fetch", replaces: ["oni.fetch.read", "oni.fetch.write"], declaration: FETCH_DTS },
  {
    op: "oni.vars.list",
    replaces: ["oni.vars.list"],
    declaration: `/** The thread's saved values, newest version of each. A script's top-level bindings are saved when it ends. */
function list(): Promise<Array<{ name: string; type: string; size: number; exec: string; pinned: boolean }>>;`,
  },
  {
    op: "oni.vars.history",
    replaces: ["oni.vars.history"],
    declaration: `/** Earlier versions of a saved value, newest first; \`limit\` defaults to and is at most 100. */
function history(name: string, options?: { limit?: number }): Promise<Array<{ exec: string; seq: number; kind: "final" | "overwritten"; line: number | null; col: number | null; type: string; size: number; preview: string }>>;`,
  },
  {
    op: "oni.vars.get",
    replaces: ["oni.vars.get"],
    declaration: `/** A saved value, or the version an exec saved (\`exec\`, \`seq\` from \`history\`). A free name in a script already reads the newest one. */
function get(name: string, options?: { exec?: string; seq?: number }): Promise<any>;`,
  },
  {
    op: "oni.vars.delete",
    replaces: ["oni.vars.delete"],
    declaration: `/** Forgets a saved value; later scripts no longer see it. */
function _delete(name: string): Promise<void>;
export { _delete as delete };`,
  },
  {
    op: "oni.vars.pin",
    replaces: ["oni.vars.pin"],
    declaration: `/** Keeps a saved value when the thread's state is over its limit and older values are evicted. */
function pin(name: string): Promise<void>;`,
  },
  {
    op: "oni.exec.calls",
    replaces: ["oni.exec.calls"],
    declaration: `/** The calls an exec of this thread made, in order; page with \`cursor\`. \`limit\` defaults to and is at most 500. */
function calls(execId: string, options?: { cursor?: number; limit?: number }): Promise<{ rows: Array<{ seq: number; op: string; status: string; bytes: number; recorded: boolean }>; nextCursor?: number }>;`,
  },
  {
    op: "oni.exec.callResult",
    replaces: ["oni.exec.callResult"],
    declaration: `/** What a recorded call of an exec returned, without calling again. Results over 2 MiB are not recorded. */
function callResult(execId: string, seq: number): Promise<any>;`,
  },
];
const SHIM_REPLACED: ReadonlySet<string> = new Set(SHIM_DOCS.flatMap((shim) => shim.replaces));

const IMAGE_RESULT_TOOLS: ReadonlySet<string> = new Set(["preview_snapshot", "html_preview"]);

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Image ops return an `ImageRef` in place of base64 `data`, never the pixels themselves. */
const imageResultSchema = (schema: JsonObject, save: boolean): JsonObject => {
  const SCREENSHOT_KEYS = new Set(["screenshot", "fullScreenshot"]);
  const withoutData = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(withoutData);
    if (!isObject(node)) return node;
    const next: Record<string, unknown> = { ...node };
    if (Array.isArray(next.anyOf)) next.anyOf = next.anyOf.map(withoutData);
    if (isObject(next.properties) && "data" in next.properties) {
      const { data: _data, ...properties } = next.properties;
      next.properties = properties;
      if (Array.isArray(next.required))
        next.required = next.required.filter((key) => key !== "data");
    }
    return next;
  };
  const strip = (node: unknown, key?: string): unknown => {
    if (Array.isArray(node)) return node.map((item) => strip(item, key));
    if (!isObject(node)) return node;
    if (key !== undefined && SCREENSHOT_KEYS.has(key)) return withoutData(node);
    const next: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(node)) {
      next[field] =
        field === "properties" && isObject(value)
          ? Object.fromEntries(
              Object.entries(value).map(([name, child]) => [name, strip(child, name)]),
            )
          : strip(value, field === "$defs" ? undefined : key);
    }
    return next;
  };
  const withImage = (node: JsonObject): JsonObject => {
    if (Array.isArray(node.anyOf)) {
      return {
        ...node,
        anyOf: node.anyOf.map((branch) => (isObject(branch) ? withImage(branch) : branch)),
      };
    }
    if (!isObject(node.properties)) return node;
    return {
      ...node,
      properties: {
        ...node.properties,
        image: { ts: "ImageRef", description: "The screenshot; pass it to `image()` to see it." },
        ...(save
          ? { screenshotPath: { type: "string", description: "Where the PNG was saved." } }
          : {}),
      },
    };
  };
  return withImage(strip(schema) as JsonObject);
};

const jsonSchemaOf = (schema: Parameters<typeof Tool.getJsonSchemaFromSchema>[0]) =>
  Tool.getJsonSchemaFromSchema(schema) as JsonObject;

const isEmptySchema = (schema: JsonObject) =>
  Object.keys(schema).filter((key) => key !== "$defs" && key !== "description").length === 0 ||
  schema.type === "null";

/** Every op as the emitter takes it, grouped into one file per `oni` namespace. */
const typingOps = (): ReadonlyMap<string, ReadonlyArray<TypingOp>> => {
  const rows = new Map(CODE_MODE_OP_ROWS.map((row) => [row.op, row]));
  const files = new Map<string, Array<TypingOp>>();
  const add = (op: TypingOp) => {
    const file = `${op.op.split(".").slice(0, 2).join(".")}.d.ts`;
    files.set(file, [...(files.get(file) ?? []), op]);
  };
  for (const shim of SHIM_DOCS) add({ op: shim.op, input: {}, declaration: shim.declaration });
  for (const meta of CODE_MODE_OP_CATALOGUE) {
    // A direct-only op is never callable from a script, so the script is never shown it.
    if (!meta.op.startsWith("oni.") || meta.directOnly || SHIM_REPLACED.has(meta.op)) continue;
    const row = rows.get(meta.op);
    let op: TypingOp;
    if (row !== undefined) {
      const tool = CODE_MODE_BUILT_IN_TOOLS[row.tool]!;
      const success = jsonSchemaOf(row.docsResultSchema);
      op = {
        op: meta.op,
        description: row.description ?? tool.description,
        input: jsonSchemaOf(row.docsSchema),
        output: isEmptySchema(success)
          ? undefined
          : IMAGE_RESULT_TOOLS.has(row.tool)
            ? imageResultSchema(success, meta.op === "oni.preview.saveSnapshot")
            : success,
      };
    } else {
      const docs = NON_TOOL_DOCS[meta.op];
      op = {
        op: meta.op,
        description: docs?.description,
        input: jsonSchemaOf(meta.inputSchema),
        output: docs === undefined ? undefined : { ts: docs.output },
      };
    }
    add(op);
  }
  return files;
};

export interface CodeModeDocFiles {
  readonly files: Readonly<Record<string, string>>;
  readonly buildHash: string;
}

/** A split tool named in another tool's text means the op that does what that text says. */
const SPLIT_TOOL_PROSE_OPS: Readonly<Record<string, string>> = {
  schedule_task: "oni.schedules.update",
  oni_thread_configure: "oni.threads.configure",
  oni_pending_request: "oni.pendingRequests.respond",
};

/** The typings, one file per namespace and surface; the hash names their directory. */
export const buildDocFiles = (): CodeModeDocFiles => {
  const paths = new Map<string, string>(Object.entries(SPLIT_TOOL_PROSE_OPS));
  // A direct-only tool keeps its name: a script can't call it, so it has no op to point at.
  for (const row of CODE_MODE_OP_ROWS) {
    if (!row.directOnly && !paths.has(row.tool)) paths.set(row.tool, row.op);
  }
  const escapeDoc = docRewriter(paths);
  const files: Record<string, string> = { "core.d.ts": CORE_DTS };
  for (const [file, ops] of typingOps()) {
    files[file] = emitNamespaceFile(file.replace(/\.d\.ts$/, ""), ops, escapeDoc);
  }
  for (const surface of UI_SURFACES) files[`${surface.root}.d.ts`] = surface.typings;
  if (UI_SURFACES.length > 0) files["ui.d.ts"] = UI_SHARED_TYPINGS;
  const buildHash = sha256Hex(
    JSON.stringify(Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))),
  ).slice(0, 16);
  return { files, buildHash };
};

const NAMESPACE_LINE_MAX = 220;

const namespaceLines = (files: Readonly<Record<string, string>>) =>
  Object.keys(files)
    .filter((file) => file.startsWith("oni."))
    .toSorted()
    .map((file) => {
      const namespace = file.replace(/\.d\.ts$/, "");
      if (SHIM_DOCS.some((shim) => shim.op === namespace)) return `- \`${namespace}(…)\``;
      // A nested namespace is one `name.*` entry; its methods are in the file.
      const methods = new Set(
        CODE_MODE_OP_CATALOGUE.filter(
          (op) => !op.directOnly && op.op.startsWith(`${namespace}.`),
        ).map((op) => {
          const method = op.op.slice(namespace.length + 1);
          const dot = method.indexOf(".");
          return dot < 0 ? method : `${method.slice(0, dot)}.*`;
        }),
      );
      const line = `- \`${namespace}\`: ${[...methods].join(", ")}`;
      return line.length <= NAMESPACE_LINE_MAX ? line : `${line.slice(0, NAMESPACE_LINE_MAX - 1)}…`;
    });

/** A UI surface's line names its root's methods; its target stays out, so the index is stable. */
const surfaceLines = () =>
  UI_SURFACES.map((surface) => {
    const root = surface.handles.find((handle) => handle.name === surface.rootClass);
    const methods = (root?.methods ?? []).map((method) => method.name).join(", ");
    return `- \`${surface.root}\`: ${methods}`;
  });

/**
 * Design §5's rules, one line per namespace, and where the exact typings are. Byte-stable across
 * threads: each thread's `mcp` typings folder comes in its turn context instead.
 */
export const buildIndex = (dir: string, files: Readonly<Record<string, string>>) => {
  const index = [
    "Run a TypeScript script against Onicode. It is how you reach `oni.*`. Calls are async and return typed data. An Onicode tool name in a note or result, such as `task_status`, means its op (`oni.tasks.status`); a direct tool such as `request_secret` has no op and is called directly.",
    "",
    "The sandbox has no files, network, shell or `process`. `setTimeout`, `setInterval` and `AbortController` work as on the web.",
    "",
    "Put work that needs no judgment between steps into one script: loops, chained calls, filtering large results. Keep scripts short. Return only what you need next. The trailing expression or `return` is the result; `console.log` output comes back with it. A large result is cut and the rest saved to a file the result names; read it with `oni.fs.read` or `oni.fs.lines`.",
    "",
    "Failed calls throw `OniError { code, message, reason?, tool?, hint?, data? }`. Branch on `code` (`not_found`, `conflict`, `rate_limited`, …), not on `message`; on `rate_limited` wait `data.retryAfterMs`. Let unexpected errors throw: the failure comes back to you.",
    "",
    "Images arrive as `ImageRef`. `image(ref)` is a statement that attaches the image to the result so you see it. End the script when the next step depends on what you see.",
    "",
    "A script that may write can need the user's approval before it starts; while it runs, only an op whose typings mention a card, or an MCP server, asks the user.",
    "",
    `Exact typings: one \`<namespace>.d.ts\` per namespace below in \`${dir}\` (\`core.d.ts\` has OniError, ImageRef, image() and the globals). Read the files you need in one parallel batch before writing the script.`,
    "",
    "`mcp.<server>.<tool>(args)` calls the user's own MCP servers; your turn context names the folder with their typings.",
    "",
    "A result with `detached: true` means the script moved to the background: it ran long, or a server asked the user for input. Its result arrives later as a new message. End your turn; do not poll the script or run it again.",
    "",
    ...namespaceLines(files),
    ...surfaceLines(),
    ...(UI_SURFACES.length > 0
      ? ["UI surfaces also have locators and `expect`, typed in `<surface>.d.ts` and `ui.d.ts`."]
      : []),
  ].join("\n");
  return index.length <= CODE_MODE_INDEX_MAX_CHARS
    ? index
    : `${index.slice(0, CODE_MODE_INDEX_MAX_CHARS - 1)}…`;
};

export class CodeModeDocs extends Context.Service<
  CodeModeDocs,
  {
    /** Writes the typings once per build, read-only; idempotent. */
    readonly ensure: () => Effect.Effect<
      { readonly dir: string; readonly index: string },
      OniError
    >;
    /** The host's private copy for the type-check, never the directory the model reads. */
    readonly ensureTypeCheckCopy: () => Effect.Effect<
      { readonly dir: string; readonly files: ReadonlyArray<string> },
      OniError
    >;
  }
>()("onicode/codeMode/CodeModeDocs") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { files, buildHash } = buildDocFiles();
  const roots = codeModeRoots(config.stateDir);
  const dir = path.join(roots.docs, buildHash);
  const typeCheckDir = path.join(roots.typecheck, buildHash);
  const index = buildIndex(dir, files);
  const lock = yield* Semaphore.make(1);
  let docsReady = false;
  let typeCheckReady = false;

  const ioFailed = (error: unknown) =>
    oniError("internal", "The code mode typings could not be written.", {
      reason: "io_failed",
      data: { message: String(error) },
    });

  /** Removes other builds' trees and crashed staging; releases before this one made those dirs 0555. */
  const sweepStale = Effect.fn("CodeModeDocs.sweepStale")(
    function* (target: string) {
      const parent = path.dirname(target);
      const keep = path.basename(target);
      if (!(yield* fs.exists(parent))) return;
      for (const entry of yield* fs.readDirectory(parent)) {
        if (entry === keep || entry.startsWith(`${keep}.staging-`)) continue;
        const stale = path.join(parent, entry);
        yield* fs.chmod(stale, 0o755).pipe(Effect.ignore);
        yield* fs.remove(stale, { recursive: true, force: true });
      }
    },
    Effect.catch((error) => Effect.logWarning("Old code mode typings were not removed.", error)),
  );

  /** Writes every file into a fresh directory beside `target`, then renames it into place. */
  const writeTree = Effect.fn("CodeModeDocs.writeTree")(function* (target: string) {
    yield* sweepStale(target);
    if (yield* fs.exists(target)) return;
    const staging = `${target}.staging-${process.pid}`;
    yield* fs.remove(staging, { recursive: true, force: true });
    yield* fs.makeDirectory(staging, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      const filePath = path.join(staging, file);
      yield* fs.writeFileString(filePath, text);
      yield* fs.chmod(filePath, 0o444);
    }
    yield* fs
      .rename(staging, target)
      .pipe(
        Effect.catch((error) =>
          fs
            .exists(target)
            .pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error)))),
        ),
      );
  }, Effect.mapError(ioFailed));

  return CodeModeDocs.of({
    ensure: Effect.fn("CodeMode.ensureDocs")(function* () {
      if (!docsReady) {
        yield* lock.withPermits(1)(
          docsReady
            ? Effect.void
            : writeTree(dir).pipe(Effect.tap(() => Effect.sync(() => (docsReady = true)))),
        );
      }
      return { dir, index };
    }),
    ensureTypeCheckCopy: Effect.fn("CodeMode.ensureTypeCheckCopy")(function* () {
      if (!typeCheckReady) {
        yield* lock.withPermits(1)(
          typeCheckReady
            ? Effect.void
            : writeTree(typeCheckDir).pipe(
                Effect.tap(() => Effect.sync(() => (typeCheckReady = true))),
              ),
        );
      }
      return { dir: typeCheckDir, files: Object.keys(files).toSorted() };
    }),
  });
});

export const layer = Layer.effect(CodeModeDocs, make);
