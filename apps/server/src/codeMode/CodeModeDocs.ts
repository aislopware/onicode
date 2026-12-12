import { oniError, type OniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { takesLinkedEnvironment } from "../mcp/McpToolAccess.ts";
import { isOpWithheld } from "../mcp/McpToolExposure.ts";
import { BUN_VERSION } from "./bunBinary.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { sha256Hex } from "./codeModeHash.ts";
import { codeModeRoots } from "./codeModePaths.ts";
import { CODE_MODE_BUILT_IN_TOOLS, CODE_MODE_OP_ROWS } from "./codeModeOps.ts";
import {
  docRewriter,
  emitNamespaceFile,
  emitSplitNamespaceFiles,
  compactInput,
  compactResult,
  SPLIT_TYPINGS_CHARS,
  toolNameRewriter,
  type TypingOp,
} from "./codeModeTypings.ts";
import { UI_SHARED_TYPINGS } from "./ui/uiShared.ts";
import { UI_SURFACES } from "./UiSurfaceSpec.ts";

export const CODE_MODE_INDEX_MAX_CHARS = 4_000;

/** The shapes every op shares and the globals Bun lacks. Kept in step with `codeModePreload.ts`. */
const CORE_DTS = `// OniError, CallOptions, ImageRef, image() and mcp. Bun's own globals are Bun's.
/** What kind of failure. \`reason\` names the exact one. */
type OniErrorCode =
  | "not_found"
  | "invalid_arguments"
  | "permission_denied"
  | "conflict"
  | "rate_limited"
  | "unavailable"
  | "result_too_large"
  | "upstream_error"
  | "internal";

/** Every Onicode call rejects with an OniError, except when its \`signal\` aborts it. */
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
   * \`{ spilled, bytes, format }\`, the file the result was saved to: \`await Bun.file(spilled).json()\`, or for
   * \`format: "jsonl"\` \`.text()\` with one JSON value per line.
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

/**
 * Attaches an image to this result so you see it: an ImageRef, a PNG, JPEG or WebP file's path (relative to the
 * working directory), or its bytes. Awaiting it is optional; a failure fails the script unless you catch it.
 */
declare function image(source: ImageRef | string | Uint8Array | ArrayBuffer): Promise<void>;

/** The user's MCP servers, one property per server, typed in the folder your turn context names. */
interface McpServers {}
declare const mcp: McpServers;
`;

/** Ops with no MCP tool: their descriptions and results, written by hand. */
const NON_TOOL_DOCS: Readonly<
  Record<string, { readonly description: string; readonly output: string }>
> = {
  "oni.attachments.stage": {
    description:
      "Stages a workspace file as a pending upload: an image (PNG, JPEG, GIF, WebP by its bytes, at most 10 MiB) or any other file (at most 50 MiB). Pass the result in `attachments` of a send.",
    output:
      '{ readonly type: "image" | "file"; readonly id: string; readonly name: string; readonly mimeType: string; readonly sizeBytes: number }',
  },
  "oni.images.bytes": {
    description: "The bytes of an `ImageRef`, at most 4 MiB.",
    output: "Uint8Array",
  },
};

const EXEC_STATUS_DTS = `interface ExecStatus {
  readonly execId: string;
  readonly status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  readonly callCount: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  /** The exec's result once it ended; \`text\` is the result text \`run_code\` gave for it. */
  readonly result?: { readonly ok: boolean; readonly execId: string; readonly text?: string; readonly error?: OniError };
}`;

/**
 * Ops the preload shims (`codeModeOpShims.ts`) take positional arguments, so their typings are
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
function status(execId: string, opts?: CallOptions): Promise<ExecStatus>;`,
  },
  {
    op: "oni.exec.wait",
    replaces: ["oni.exec.wait"],
    declaration: `/** The status once the exec has ended or \`timeoutMs\` (default and at most 120000) passed. A background or detached exec's result arrives as a new message on its own: rather than waiting on one, end your turn. */
function wait(execId: string, options?: { timeoutMs?: number }, opts?: CallOptions): Promise<ExecStatus>;`,
  },
  {
    op: "oni.exec.stop",
    replaces: ["oni.exec.stop"],
    declaration: `/** Stops another exec of this thread, then returns its status. */
function stop(execId: string, opts?: CallOptions): Promise<ExecStatus>;`,
  },
  {
    op: "oni.exec.calls",
    replaces: ["oni.exec.calls"],
    declaration: `/** The Onicode calls an exec of this thread made, in order; page with \`cursor\`. \`limit\` defaults to and is at most 500. */
function calls(execId: string, options?: { cursor?: number; limit?: number }, opts?: CallOptions): Promise<{ rows: Array<{ seq: number; op: string; status: string; bytes: number; recorded: boolean }>; nextCursor?: number }>;`,
  },
  {
    op: "oni.exec.callResult",
    replaces: ["oni.exec.callResult"],
    declaration: `/** What a recorded call of an exec returned, without calling again: the call's own result type. Results over 2 MiB are not recorded. */
function callResult(execId: string, seq: number, opts?: CallOptions): Promise<unknown>;`,
  },
];
const SHIM_REPLACED: ReadonlySet<string> = new Set(SHIM_DOCS.flatMap((shim) => shim.replaces));

const IMAGE_RESULT_TOOLS: ReadonlySet<string> = new Set(["preview_snapshot", "html_preview"]);

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Image ops return their screenshot as an `ImageRef` in place of base64 `data`, never the pixels. */
const imageResultSchema = (
  schema: JsonObject,
  save: boolean,
  pixelsAlways: boolean,
): JsonObject => {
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
    if (!isObject(node.properties) || !("screenshot" in node.properties)) return node;
    // First, so the one-line signature, which shows only the first keys, names them.
    const { screenshot: _screenshot, ...rest } = node.properties;
    return {
      ...node,
      properties: {
        screenshot: pixelsAlways
          ? { ts: "ImageRef", description: "Pass it to `image()` to see it." }
          : {
              ts: "ImageRef | { mimeType: string; width: number; height: number }",
              description:
                "With `includeImage`, an `ImageRef` to pass to `image()`; otherwise only its size.",
            },
        ...(save
          ? { screenshotPath: { type: "string", description: "Where the PNG was saved." } }
          : {}),
        ...rest,
      },
    };
  };
  return withImage(strip(schema) as JsonObject);
};

const jsonSchemaOf = (schema: Parameters<typeof Tool.getJsonSchemaFromSchema>[0]) =>
  Tool.getJsonSchemaFromSchema(schema) as JsonObject;

/**
 * A tool's success schema as the typings return it. `Schema.Void` encodes as `null`, `Schema.Unknown`
 * as `{}`, and an empty `Schema.Struct` as "not null", which is the `{}` the tool answers.
 */
const toolOutput = (success: JsonObject): JsonObject | { readonly ts: string } => {
  const keys = Object.keys(success).filter((key) => key !== "$defs" && key !== "description");
  if (success.type === "null") return { ts: "void" };
  if (keys.length === 0) return { ts: "unknown" };
  if (keys.length === 1 && isObject(success.not) && success.not.type === "null") {
    return { ts: "Record<string, never>" };
  }
  return success;
};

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
      const success = toolOutput(jsonSchemaOf(row.docsResultSchema));
      op = {
        op: meta.op,
        description: row.description ?? tool.description,
        input: jsonSchemaOf(row.docsSchema),
        output:
          IMAGE_RESULT_TOOLS.has(row.tool) && typeof success.ts !== "string"
            ? imageResultSchema(
                success,
                meta.op === "oni.preview.saveSnapshot",
                meta.op !== "oni.preview.snapshot",
              )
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

/**
 * Optional inputs left out of the signatures: another environment (marked per namespace or op from
 * `takesLinkedEnvironment`), and the retry key, which the typings document.
 */
const CONTEXT_KEYS: ReadonlySet<string> = new Set(["environmentId", "clientRequestId"]);
const RETRY_ONLY_KEYS: ReadonlySet<string> = new Set(["clientRequestId"]);

const CATALOGUE_BY_OP = new Map(CODE_MODE_OP_CATALOGUE.map((meta) => [meta.op, meta]));
const LINKED_ENV_OPS: ReadonlySet<string> = new Set(
  CODE_MODE_OP_ROWS.filter((row) => {
    const tool = CODE_MODE_BUILT_IN_TOOLS[row.tool];
    return tool !== undefined && takesLinkedEnvironment(tool);
  }).map((row) => row.op),
);

const SURFACE_CAPABILITY: Readonly<Record<(typeof UI_SURFACES)[number]["root"], string>> = {
  browser: "browser-use",
  device: "device",
  computer: "computer",
};

/**
 * Every script op, one line each under its namespace: `fn(input) → result`, by top-level keys.
 * Enough to write most calls without opening the typings, which hold docs, limits and nested types.
 */
export const buildSignatures = (capabilities?: ReadonlySet<string>): string => {
  const lines: Array<string> = [];
  for (const allOps of typingOps().values()) {
    const ops =
      capabilities === undefined
        ? allOps
        : allOps.filter((op) => {
            const meta = CATALOGUE_BY_OP.get(op.op);
            return meta === undefined || !isOpWithheld(capabilities, meta);
          });
    if (ops.length === 0) continue;
    const namespace = ops[0]!.op.split(".").slice(0, 2).join(".");
    const allTakeEnv = ops.every((op) => LINKED_ENV_OPS.has(op.op));
    lines.push(allTakeEnv ? `${namespace} (environmentId?):` : `${namespace}:`);
    for (const op of ops) {
      const name = op.op.slice(namespace.length + 1);
      if (op.declaration !== undefined) {
        const fn = /function \w+(\([^)]*\)): Promise<(.*)>;/.exec(op.declaration);
        lines.push(fn === null ? `  ${name}(…)` : `  ${name}${fn[1]} → ${fn[2]}`);
        continue;
      }
      const output =
        op.output === undefined
          ? "unknown"
          : typeof op.output.ts === "string"
            ? op.output.ts
            : compactResult(op.output as JsonObject);
      const omit = allTakeEnv || !LINKED_ENV_OPS.has(op.op) ? CONTEXT_KEYS : RETRY_ONLY_KEYS;
      lines.push(`  ${name}(${compactInput(op.input, omit)}) → ${output}`);
    }
  }
  const surfaces =
    capabilities === undefined
      ? UI_SURFACES
      : UI_SURFACES.filter((surface) => capabilities.has(SURFACE_CAPABILITY[surface.root]));
  for (const surface of surfaces) lines.push(...surfaceSignatures(surface));
  const methodsOf = (surface: (typeof UI_SURFACES)[number], suffix: string) =>
    new Set(
      surface.handles
        .filter((handle) => handle.name.endsWith(suffix))
        .flatMap((handle) => handle.methods.map((method) => method.name)),
    );
  // Only what every surface has; a surface's extras are named with it.
  const shared = (suffix: string) => {
    const [first, ...rest] = surfaces.map((surface) => methodsOf(surface, suffix));
    return [...(first ?? [])].filter((name) => rest.every((methods) => methods.has(name)));
  };
  const extras = (suffix: string) => {
    const common = new Set(shared(suffix));
    return surfaces
      .flatMap((surface) => {
        const own = [...methodsOf(surface, suffix)].filter((name) => !common.has(name));
        return own.length === 0 ? [] : [`; ${surface.root} also ${own.join(", ")}`];
      })
      .join("");
  };
  if (surfaces.length > 0) {
    lines.push(
      `Locator (every surface, as in Playwright): ${shared("Locator").join(", ")}${extras("Locator")}`,
      `expect(locator): ${shared("Expect").join(", ")}${extras("Expect")}`,
    );
  }
  return lines.join("\n");
};

/**
 * All always-on `oni.*` signatures without capability-dependent UI surfaces or `preview-driver`
 * omissions. Session-invariant per build so Claude's snapshotted system prompt stays static across
 * threads, worktrees, and capability toggles.
 */
export const buildCoreSignatures = (): string => {
  const lines: Array<string> = [];
  for (const allOps of typingOps().values()) {
    if (allOps.length === 0) continue;
    const namespace = allOps[0]!.op.split(".").slice(0, 2).join(".");
    const allTakeEnv = allOps.every((op) => LINKED_ENV_OPS.has(op.op));
    lines.push(allTakeEnv ? `${namespace} (environmentId?):` : `${namespace}:`);
    for (const op of allOps) {
      const name = op.op.slice(namespace.length + 1);
      if (op.declaration !== undefined) {
        const fn = /function \w+(\([^)]*\)): Promise<(.*)>;/.exec(op.declaration);
        lines.push(fn === null ? `  ${name}(…)` : `  ${name}${fn[1]} → ${fn[2]}`);
        continue;
      }
      const output =
        op.output === undefined
          ? "unknown"
          : typeof op.output.ts === "string"
            ? op.output.ts
            : compactResult(op.output as JsonObject);
      const omit = allTakeEnv || !LINKED_ENV_OPS.has(op.op) ? CONTEXT_KEYS : RETRY_ONLY_KEYS;
      lines.push(`  ${name}(${compactInput(op.input, omit)}) → ${output}`);
    }
  }
  return lines.join("\n");
};

/**
 * Capability-dependent UI surfaces (`browser`, `device`, `computer`) plus shared Locator/expect
 * lines and the `preview-driver` precedence note. Delivered in turn context so mid-conversation
 * toggles reach resumed threads even when the system prompt is snapshotted.
 */
export const buildSurfaceSignatures = (capabilities: ReadonlySet<string>): string => {
  const lines: Array<string> = [];
  const surfaces = UI_SURFACES.filter((surface) =>
    capabilities.has(SURFACE_CAPABILITY[surface.root]),
  );
  for (const surface of surfaces) lines.push(...surfaceSignatures(surface));
  const methodsOf = (surface: (typeof UI_SURFACES)[number], suffix: string) =>
    new Set(
      surface.handles
        .filter((handle) => handle.name.endsWith(suffix))
        .flatMap((handle) => handle.methods.map((method) => method.name)),
    );
  const shared = (suffix: string) => {
    const [first, ...rest] = surfaces.map((surface) => methodsOf(surface, suffix));
    return [...(first ?? [])].filter((name) => rest.every((methods) => methods.has(name)));
  };
  const extras = (suffix: string) => {
    const common = new Set(shared(suffix));
    return surfaces
      .flatMap((surface) => {
        const own = [...methodsOf(surface, suffix)].filter((name) => !common.has(name));
        return own.length === 0 ? [] : [`; ${surface.root} also ${own.join(", ")}`];
      })
      .join("");
  };
  if (surfaces.length > 0) {
    lines.push(
      `Locator (every surface, as in Playwright): ${shared("Locator").join(", ")}${extras("Locator")}`,
      `expect(locator): ${shared("Expect").join(", ")}${extras("Expect")}`,
    );
  }
  if (capabilities.has("preview-driver")) {
    lines.push(
      "Browser panel page driving: use `browser.*` (`browser.page()`, `browser.obu`) instead of `oni.preview.{navigate,snapshot,saveSnapshot,act,evaluate,waitFor}`.",
    );
  }
  return lines.join("\n");
};

/**
 * What a surface stands in for. Code mode drops the browser and device servers' own instructions,
 * which say this, so a script would otherwise launch Playwright or drive simctl itself.
 */
const SURFACE_NOTES: Readonly<Record<string, string>> = {
  browser:
    "for browser work, in place of starting a browser of your own (Playwright, Puppeteer, Chromium); `browser.info()` says which browser it drives.",
  device:
    "the user's iOS simulators and Android emulators, in place of simctl, adb or agent-device UI commands.",
  computer:
    "apps on the user's desktop, by their accessibility tree; a CSS `locator()` is refused.",
};

/** Handles a surface's root block already spells out, or the shared Locator lines cover. */
const SHARED_HANDLE = /(?:Root|Locator|Expect)$/;

/**
 * A UI surface: its root object from the typings, one line per method without docs, then each
 * other handle by its method names.
 */
const surfaceSignatures = (surface: (typeof UI_SURFACES)[number]) => {
  const { root, typings } = surface;
  const head = `declare const ${root}: {`;
  const start = typings.indexOf(head);
  const end = typings.indexOf("\n};", start);
  if (start < 0 || end < 0) return [];
  const body = typings
    .slice(start + head.length, end)
    .replace(/\/\*\*[\s\S]*?\*\/\s*/g, "")
    .replace(/\n\s+(?=[^\s\w}])/g, " ");
  const prefix = surface.rootClass.replace(/Root$/, "");
  return [
    `${root}: ${SURFACE_NOTES[root] ?? ""}`.trimEnd(),
    ...body
      .split("\n")
      .map((line) => line.trimEnd().replace(/;$/, ""))
      .filter((line) => line.trim().length > 0),
    ...surface.handles
      .filter((handle) => !SHARED_HANDLE.test(handle.name))
      .map(
        (handle) =>
          `  ${handle.name.replace(prefix, "")}: ${handle.methods.map((method) => method.name).join(", ")}`,
      ),
  ];
};

/**
 * The system-prompt section listing every script function: a model writes most calls from it
 * without opening the typings. `dir` is where the typings are.
 */
export const buildSignatureSection = (dir: string, capabilities?: ReadonlySet<string>) =>
  [
    "# Onicode script functions",
    `For \`run_code\` scripts. One line per function, \`fn(input) → result\`. An input key shows its type unless it is a string; results list every top-level key and a list's first item keys; \`?\` marks optional, \`…\` more. Namespaces or functions marked \`environmentId?\` also target another linked environment. Docs, limits and nested types are in \`${dir}\`: \`oni.memory.d.ts\` per namespace, and for a namespace with a folder one file per function, such as \`oni.threads/list.d.ts\`. Write scripts straight from these lines: a wrong input throws an OniError naming the field, which costs less than reading typings first. Open a file only for a nested shape or a limit the line leaves out. A screenshot is an \`ImageRef\`: \`image(ref)\` shows it to you, \`Bun.write(path, await oni.images.bytes(ref))\` saves it.`,
    "",
    buildSignatures(capabilities),
  ].join("\n");

/** Build-static signature section without capability-dependent UI surfaces. */
export const buildCoreSignatureSection = (dir: string) =>
  [
    "# Onicode script functions",
    `For \`run_code\` scripts. One line per function, \`fn(input) → result\`. An input key shows its type unless it is a string; results list every top-level key and a list's first item keys; \`?\` marks optional, \`…\` more. Namespaces or functions marked \`environmentId?\` also target another linked environment. Docs, limits and nested types are in \`${dir}\`: \`oni.memory.d.ts\` per namespace, and for a namespace with a folder one file per function, such as \`oni.threads/list.d.ts\`. Write scripts straight from these lines: a wrong input throws an OniError naming the field, which costs less than reading typings first. Open a file only for a nested shape or a limit the line leaves out. A screenshot is an \`ImageRef\`: \`image(ref)\` shows it to you, \`Bun.write(path, await oni.images.bytes(ref))\` saves it.`,
    "",
    buildCoreSignatures(),
  ].join("\n");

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

/** The globals the preload defines, which the module `onicode` also exports. */
const GLOBALS = [
  "oni",
  ...UI_SURFACES.map((surface) => surface.root),
  ...(UI_SURFACES.length > 0 ? ["expect"] : []),
  "mcp",
  "image",
  "OniError",
];

/** References every file and declares the module `onicode` over the globals they declare. */
const indexDts = (files: ReadonlyArray<string>) =>
  [
    '// Onicode\'s script typings. Each name is a global, and `import { oni, image } from "onicode"` gives the same values.',
    ...files.map((file) => `/// <reference path="./${file}" />`),
    "",
    "type OnicodeGlobals = {",
    ...GLOBALS.map((name) => `  ${name}: typeof ${name};`),
    "};",
    "type OnicodeOniError = OniError;",
    'declare module "onicode" {',
    ...GLOBALS.map((name) => `  export const ${name}: OnicodeGlobals["${name}"];`),
    "  export type OniError = OnicodeOniError;",
    "}",
    "",
  ].join("\n");

let cachedToolNameRewriter: ((text: string) => string) | undefined;
let cachedDocRewriter: ((text: string) => string) | undefined;

const flatToolPaths = (): Map<string, string> => {
  const paths = new Map<string, string>(Object.entries(SPLIT_TOOL_PROSE_OPS));
  // A direct-only tool keeps its name: a script can't call it, so it has no op to point at.
  for (const row of CODE_MODE_OP_ROWS) {
    if (!row.directOnly && !paths.has(row.tool)) paths.set(row.tool, row.op);
  }
  return paths;
};

/** Rewrites legacy flat MCP tool names (e.g. `preview_open`) in runtime error text without escaping `*\/`. */
export const rewriteFlatToolNames = (text: string): string => {
  cachedToolNameRewriter ??= toolNameRewriter(flatToolPaths());
  return cachedToolNameRewriter(text);
};

/**
 * The typings, one file per namespace and surface, a large namespace's split one per function;
 * the hash names their directory.
 */
export const buildDocFiles = (): CodeModeDocFiles => {
  cachedDocRewriter ??= docRewriter(flatToolPaths());
  const escapeDoc = cachedDocRewriter;
  const files: Record<string, string> = { "core.d.ts": CORE_DTS };
  for (const [file, ops] of typingOps()) {
    const title = file.replace(/\.d\.ts$/, "");
    const whole = emitNamespaceFile(title, ops, escapeDoc);
    if (whole.length <= SPLIT_TYPINGS_CHARS) files[file] = whole;
    else Object.assign(files, emitSplitNamespaceFiles(title, ops, escapeDoc));
  }
  for (const surface of UI_SURFACES) files[`${surface.root}.d.ts`] = surface.typings;
  if (UI_SURFACES.length > 0) files["ui.d.ts"] = UI_SHARED_TYPINGS;
  files["index.d.ts"] = indexDts(Object.keys(files));
  const buildHash = sha256Hex(
    JSON.stringify(Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))),
  ).slice(0, 16);
  return { files, buildHash };
};

const NAMESPACE_LINE_MAX = 220;

const namespaceLines = (files: Readonly<Record<string, string>>) =>
  Object.keys(files)
    .filter((file) => file.startsWith("oni.") && !file.includes("/"))
    .toSorted()
    .map((file) => {
      const namespace = file.replace(/\.d\.ts$/, "");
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
 * The run_code fact sheet: the runtime, the result, background and approval, then one line per
 * namespace. Byte-stable across threads: each thread's `mcp` typings folder comes in its turn
 * context instead.
 */
export const buildIndex = (dir: string, files: Readonly<Record<string, string>>) => {
  const index = [
    `Runs a TypeScript script with Bun ${BUN_VERSION} in a new process whose working directory is the thread's checkout: Bun and Node APIs, files, \`fetch\`, \`Bun.$\`, subprocesses, and npm imports (a missing package installs on first use; \`pkg@1.2.3\` pins a version). The process, and every process it started, ends when the script's top level settles. Nothing in memory carries over to the next call; files do.`,
    "",
    `Globals: \`oni\` (Onicode), \`browser\`, \`device\`, \`computer\`, \`mcp\` (MCP servers, \`mcp.<server>.<tool>(args)\`, typed in the folder your turn context names), \`image\`, \`OniError\`; also \`import { oni, image } from "onicode"\`. \`Object.keys(oni.ci)\` lists a namespace's functions. Typings with return types: \`${dir}\`, per namespace plus \`core.d.ts\` and \`index.d.ts\`.`,
    "",
    "The result is plain text: `[<status> · <seconds> s · <execId>]`, stdout and stderr interleaved, then a top-level `return` or trailing expression (a string as is, else JSON), or the error with Bun's stack trace at script line numbers; failed Onicode calls throw `OniError { code, reason?, tool?, hint?, data? }`. Then `Images:`, `Memory saved:` and, after a failure, the last Onicode calls. Long output is cut to head and tail with a path to the full text (plus `; value:` raw JSON/text when cut).",
    "",
    "`image(pathOrBytesOrImageRef)` shows PNG/JPEG/WebP; screenshots arrive as `ImageRef`.",
    "",
    "`background: true` answers `[running · <execId> · background]` at once; the result arrives as a new message when the script ends, within 6 hours. A foreground script still running at 59.5 minutes (45 seconds on providers other than Claude and Antigravity), or waiting on an MCP question, moves there the same way: `[running · <execId> · detached]`, with its calls so far.",
    "",
    "The user approves a script as a whole, like a shell command; inside it, only card-prompting ops and MCP input prompts ask the user.",
    "",
    "A tool name in a note or result means its op (`task_status` for a result: `oni.tasks.acknowledge`); a direct tool such as `request_secret` has no op.",
    "",
    ...namespaceLines(files),
    ...surfaceLines(),
    ...(UI_SURFACES.length > 0
      ? ["UI surfaces also expose locators and `expect` (`<surface>.d.ts`, `ui.d.ts`)."]
      : []),
  ].join("\n");
  return index.length <= CODE_MODE_INDEX_MAX_CHARS
    ? index
    : `${index.slice(0, CODE_MODE_INDEX_MAX_CHARS - 1)}…`;
};

/** Resumed conversations whose system prompt was snapshotted still read older builds' typings. */
export const STALE_DOCS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const STALE_DOCS_KEEP_MAX = 20;
export const STALE_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

export class CodeModeDocs extends Context.Service<
  CodeModeDocs,
  {
    /** Writes the typings once per build, read-only; idempotent. */
    readonly ensure: (capabilities?: ReadonlySet<string>) => Effect.Effect<
      {
        readonly dir: string;
        readonly index: string;
        readonly signatures: string;
        /** Build-static core `oni.*` signatures (no capability-dependent UI surfaces). */
        readonly coreSignatures: string;
        /** Capability-dependent UI surface signatures for turn-context delivery. */
        readonly surfaceSignatures: string;
      },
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
  const index = buildIndex(dir, files);
  const fullSignatures = buildSignatureSection(dir);
  const coreSignatures = buildCoreSignatureSection(dir);
  const signaturesCache = new Map<string, string>();
  const surfaceCache = new Map<string, string>();
  const signaturesFor = (capabilities?: ReadonlySet<string>) => {
    if (capabilities === undefined) return fullSignatures;
    const key = [...capabilities].toSorted().join("\0");
    let cached = signaturesCache.get(key);
    if (cached === undefined) {
      cached = buildSignatureSection(dir, capabilities);
      signaturesCache.set(key, cached);
    }
    return cached;
  };
  const surfacesFor = (capabilities?: ReadonlySet<string>) => {
    if (capabilities === undefined) return "";
    const key = [...capabilities].toSorted().join("\0");
    let cached = surfaceCache.get(key);
    if (cached === undefined) {
      cached = buildSurfaceSignatures(capabilities);
      surfaceCache.set(key, cached);
    }
    return cached;
  };
  const lock = yield* Semaphore.make(1);
  let docsReady = false;

  const ioFailed = (error: unknown) =>
    oniError("internal", "The code mode typings could not be written.", {
      reason: "io_failed",
      data: { message: String(error) },
    });

  /** Windows refuses to delete 0444 files; walk subdirectories before removing a stale tree. */
  const makeTreeWritable = Effect.fnUntraced(function* (root: string): Effect.fn.Return<void> {
    const info = yield* fs.stat(root).pipe(Effect.option);
    if (Option.isNone(info)) return;
    if (info.value.type === "Directory") {
      yield* fs.chmod(root, 0o755).pipe(Effect.ignore);
      const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      for (const entry of entries) {
        yield* makeTreeWritable(path.join(root, entry));
      }
    } else {
      yield* fs.chmod(root, 0o644).pipe(Effect.ignore);
    }
  });

  const entryMtimeMs = (entryPath: string) =>
    fs.stat(entryPath).pipe(
      Effect.map((info) =>
        Option.match(info.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        }),
      ),
      Effect.orElseSucceed(() => 0),
    );

  /**
   * Prunes orphaned staging dirs (>1 h) and old build trees untouched for >=30 d (keeping at most
   * the 20 newest including `keep`), so snapshotted transcripts and concurrent servers keep their
   * typings intact across daily upgrades.
   */
  const sweepStale = Effect.fn("CodeModeDocs.sweepStale")(
    function* (target: string) {
      const parent = path.dirname(target);
      const keep = path.basename(target);
      if (!(yield* fs.exists(parent))) return;
      const now = yield* Clock.currentTimeMillis;
      const buildEntries: Array<{ readonly fullPath: string; readonly mtimeMs: number }> = [];
      for (const entry of yield* fs.readDirectory(parent)) {
        if (entry === keep || entry === `${keep}.staging-${process.pid}`) continue;
        const fullPath = path.join(parent, entry);
        const mtimeMs = yield* entryMtimeMs(fullPath);
        if (entry.includes(".staging-")) {
          if (now - mtimeMs >= STALE_STAGING_MAX_AGE_MS) {
            yield* makeTreeWritable(fullPath);
            yield* fs.remove(fullPath, { recursive: true, force: true });
          }
          continue;
        }
        buildEntries.push({ fullPath, mtimeMs });
      }
      buildEntries.sort((left, right) => right.mtimeMs - left.mtimeMs);
      const keepOthers = Math.max(0, STALE_DOCS_KEEP_MAX - 1);
      for (let i = 0; i < buildEntries.length; i++) {
        const candidate = buildEntries[i]!;
        if (i < keepOthers && now - candidate.mtimeMs < STALE_DOCS_MAX_AGE_MS) continue;
        yield* makeTreeWritable(candidate.fullPath);
        yield* fs.remove(candidate.fullPath, { recursive: true, force: true });
      }
    },
    Effect.catch((error) => Effect.logWarning("Old code mode typings were not removed.", error)),
  );

  /** Writes every file into a fresh directory beside `target`, then renames it into place. */
  const writeTree = Effect.fn("CodeModeDocs.writeTree")(function* (target: string) {
    yield* sweepStale(target);
    if (yield* fs.exists(target)) {
      const now = DateTime.toDateUtc(yield* DateTime.now);
      yield* fs.utimes(target, now, now).pipe(Effect.ignore);
      return;
    }
    const staging = `${target}.staging-${process.pid}`;
    yield* makeTreeWritable(staging);
    yield* fs.remove(staging, { recursive: true, force: true });
    yield* fs.makeDirectory(staging, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      const filePath = path.join(staging, file);
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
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
    ensure: Effect.fn("CodeMode.ensureDocs")(function* (capabilities?: ReadonlySet<string>) {
      if (!docsReady) {
        yield* lock.withPermits(1)(
          docsReady
            ? Effect.void
            : writeTree(dir).pipe(Effect.tap(() => Effect.sync(() => (docsReady = true)))),
        );
      }
      return {
        dir,
        index,
        signatures: signaturesFor(capabilities),
        coreSignatures,
        surfaceSignatures: surfacesFor(capabilities),
      };
    }),
  });
});

export const layer = Layer.effect(CodeModeDocs, make);
