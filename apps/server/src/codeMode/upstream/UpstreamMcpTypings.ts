// oxlint-disable effecttsgo/node-builtin-import -- a synchronous digest of small generated files.
// The typings of a thread's upstream MCP servers: `index.d.ts` and one `mcp-<server>.d.ts` per
// server under `<stateDir>/code-mode-mcp-docs/<thread>/`, which the model reads. A large server's
// file lists its tools, each typed in `mcp-<server>/<tool>.d.ts`.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { codeModeThreadDirs, MCP_TOOLS_FILE } from "../codeModePaths.ts";
import { compactInput, compactResult, SPLIT_TYPINGS_CHARS } from "../codeModeTypings.ts";
import {
  docComment,
  emitType,
  inputIsOptional,
  propertyKey,
  quote,
  sanitizeDescription,
} from "./jsonSchemaEmitter.ts";

const MCP_DOCS_INDEX = "index.d.ts";

const encodeToolNames = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.String))),
);
/** What one listing of a server gave: its tools and whether `initialize` declared resources. */
export interface UpstreamListing {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly resources: boolean;
}

/** Server names are `[a-z0-9_-]`; anything else an older environment kept is hex-escaped. */
export const serverFileName = (server: string): string =>
  `mcp-${server.replace(/[^a-z0-9_-]/g, (char) => `%${char.codePointAt(0)!.toString(16)}`)}.d.ts`;

/** The folder a split server's per-tool files go in. */
const serverDirName = (server: string): string => serverFileName(server).replace(/\.d\.ts$/, "");

const RESOURCE_LIST_TYPE =
  "Promise<Array<{ uri: string; name: string; title?: string; description?: string; mimeType?: string } & { [key: string]: unknown }>>";
const RESOURCE_READ_TYPE =
  "Promise<Array<{ uri: string; mimeType?: string; text?: string; blob?: string; image?: ImageRef } & { [key: string]: unknown }>>";

const accessOf = (server: string) =>
  propertyKey(server) === server ? `mcp.${server}` : `mcp[${quote(server)}]`;

/** A tool as a member access: `.list_issues`, or `["list-issues"]`. */
const memberOf = (name: string) => (propertyKey(name) === name ? `.${name}` : `[${quote(name)}]`);

/** `name` with each character outside `[A-Za-z0-9_-]` hex-escaped, so it is safe in a file name. */
const fileSafe = (name: string) =>
  name.replace(/[^A-Za-z0-9_-]/gu, (char) => `%${char.codePointAt(0)!.toString(16)}`);

const DESCRIPTION_MAX_CHARS = 160;

/** A description's opening, cut at a sentence end where one fits. */
const brief = (text: string) => {
  const flat = Array.from(sanitizeDescription(text).replace(/\s+/g, " ").trim());
  if (flat.length <= DESCRIPTION_MAX_CHARS) return flat.join("");
  const cut = flat.slice(0, DESCRIPTION_MAX_CHARS).join("");
  const end = cut.lastIndexOf(". ");
  return end > 40 ? cut.slice(0, end + 1) : `${flat.slice(0, DESCRIPTION_MAX_CHARS - 1).join("")}…`;
};

const NO_OUTPUT_NOTE = [
  "// A tool without an output schema returns unknown: structuredContent if present, else text",
  "// (parsed as JSON, array of JSON objects/arrays, or joined text), else embedded resource text,",
  "// else ImageRef[] for image-only results, else null (never wrapped in `{ content }`).",
];

const MCP_RAW_RESULT_LINES = [
  "interface McpRawResult<T = unknown> {",
  "  readonly value: T;",
  "  readonly content: readonly unknown[];",
  "  readonly links: readonly {",
  "    readonly uri: string;",
  "    readonly name?: string;",
  "    readonly title?: string;",
  "    readonly description?: string;",
  "    readonly mimeType?: string;",
  "  }[];",
  "  readonly images: readonly ImageRef[];",
  "  readonly structuredContent?: unknown;",
  "  readonly _meta?: Record<string, unknown>;",
  "}",
  "interface McpTool<Args, Result = unknown> {",
  "  (args: Args): Promise<Result>;",
  "  $raw(args: Args): Promise<McpRawResult<Result>>;",
  "}",
  "interface McpOptionalTool<Args, Result = unknown> {",
  "  (args?: Args): Promise<Result>;",
  "  $raw(args?: Args): Promise<McpRawResult<Result>>;",
  "}",
];

const resourceLines = (pad: string) => [
  `${pad}readonly $resources: {`,
  `${pad}  /** The server's resources. */`,
  `${pad}  list(): ${RESOURCE_LIST_TYPE};`,
  `${pad}  /** The contents of one resource: binary as base64 \`blob\`, an image as \`image\` for image(). */`,
  `${pad}  read(uri: string | { readonly uri: string }): ${RESOURCE_READ_TYPE};`,
  `${pad}};`,
];

/** A tool's declaration as a callable member four spaces in, with `.$raw(args)` via `McpTool`. */
const toolDeclaration = (tool: McpSchema.Tool) => {
  const args = emitType(tool.inputSchema, "input", 2);
  const kind = inputIsOptional(tool.inputSchema) ? "McpOptionalTool" : "McpTool";
  const output =
    tool.outputSchema === undefined ? undefined : emitType(tool.outputSchema, "output", 2);
  const params = output === undefined ? args : `${args}, ${output}`;
  const doc = docComment(tool.description ?? tool.title, "    ");
  return `${doc}    readonly ${propertyKey(tool.name)}: ${kind}<${params}>;`;
};

const leftOut = (tool: McpSchema.Tool) =>
  `// ${quote(tool.name)} is left out: names starting with $ belong to Onicode.`;

const requiredOf = (tool: McpSchema.Tool): ReadonlyArray<string> =>
  Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((name): name is string => typeof name === "string")
    : [];

/** `create_issue(team, title)`, with names that are not identifiers quoted. */
const callShape = (tool: McpSchema.Tool) =>
  `${propertyKey(tool.name)}(${requiredOf(tool).map(propertyKey).join(", ")})`;

/** One server's file: inputs exact, outputs as their schemas say, open to more keys. */
export const serverTypings = (server: string, listing: UpstreamListing): string =>
  serverTypingFiles(server, listing, Number.POSITIVE_INFINITY)[serverFileName(server)]!;

/**
 * One server's files by name: `mcp-<server>.d.ts` alone, or past `splitAt` characters a listing of
 * the tools in it and one file per tool in `mcp-<server>/`, as Onicode's own large namespaces are.
 */
export const serverTypingFiles = (
  server: string,
  listing: UpstreamListing,
  splitAt = SPLIT_TYPINGS_CHARS,
): Readonly<Record<string, string>> => {
  const file = serverFileName(server);
  const access = accessOf(server);
  const tools = listing.tools.map((tool) => ({
    tool,
    text: tool.name.startsWith("$") ? `    ${leftOut(tool)}` : toolDeclaration(tool),
  }));
  const header = [
    `// Tools of the MCP server ${quote(server)}: call them as ${access}.<tool>(args).`,
    "// Results are never wrapped in `{ content }`; call `.<tool>.$raw(args)` for `{ value, content, links, images, structuredContent?, _meta? }`.",
    "// Onicode rewrites this file when the server's tool list changes.",
    ...(listing.tools.some((tool) => tool.outputSchema === undefined) ? NO_OUTPUT_NOTE : []),
  ];
  const whole = [
    ...header,
    "interface McpServers {",
    `  readonly ${propertyKey(server)}: {`,
    ...tools.map(({ text }) => text),
    ...(listing.resources ? resourceLines("    ") : []),
    "  };",
    "}",
    "",
  ].join("\n");
  if (whole.length <= splitAt) return { [file]: whole };
  // One interface per server, which each tool's file adds to, so the files merge as one program.
  const members = `McpTools_${fileSafe(server).replace(/[%-]/g, "$")}`;
  const folder = serverDirName(server);
  const files: Record<string, string> = {};
  const listed: Array<string> = [];
  const taken = new Set<string>();
  for (const { tool, text } of tools) {
    if (tool.name.startsWith("$")) {
      listed.push(leftOut(tool));
      continue;
    }
    // Case-insensitive file systems would merge `Foo` and `foo`.
    const base = fileSafe(tool.name).slice(0, 100) || "%";
    let stem = base;
    for (let index = 2; taken.has(stem.toLowerCase()); index += 1) stem = `${base}~${index}`;
    taken.add(stem.toLowerCase());
    const toolFile = `${folder}/${stem}.d.ts`;
    const about = tool.description ?? tool.title;
    const doc = about === undefined ? "" : ` ${brief(about)}`;
    listed.push(`// ${callShape(tool)} → ${toolFile}${doc}`);
    files[toolFile] = [
      `// ${access}${memberOf(tool.name)}: ${file} lists the server's other tools.`,
      `interface ${members} {`,
      text.replace(/^ {2}/gm, ""),
      "}",
      "",
    ].join("\n");
  }
  files[file] = [
    ...header,
    `// One file per tool below, with its doc and types: read the one you call.`,
    ...listed,
    "interface McpServers {",
    `  readonly ${propertyKey(server)}: ${members};`,
    "}",
    `interface ${members} {`,
    ...(listing.resources ? resourceLines("  ") : []),
    "}",
    "",
  ].join("\n");
  return files;
};

export type ServerState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "listed";
      readonly listing: UpstreamListing;
      readonly digest: string;
      /** Whether its tools are typed one file each. */
      readonly split?: boolean;
      /** Tier 1 turn-note block, computed once per digest when eligible. */
      readonly signatures?: string;
      /** Tier 2 compact turn-note block, computed once per digest when eligible. */
      readonly compactSignatures?: string;
    }
  | { readonly kind: "failed"; readonly reason: string };

const TOOL_LINE_MAX = 600;

/** A listed server's tools with their required arguments: `create_issue(team, title)`. */
const toolSummary = (listing: UpstreamListing) => {
  const line = Array.from(
    listing.tools
      .filter((tool) => !tool.name.startsWith("$"))
      .map(callShape)
      .join(", "),
  );
  return line.length <= TOOL_LINE_MAX
    ? line.join("")
    : `${line.slice(0, TOOL_LINE_MAX - 1).join("")}…`;
};

/** The index, static per server set and state; never a timestamp, so unchanged lists rewrite nothing. */
export const indexTypings = (servers: ReadonlyArray<readonly [string, ServerState]>) =>
  [
    "// MCP servers this thread's scripts reach through `mcp`: mcp.<server>.<tool>(args).",
    "// Each server's tools, with their required arguments, and the file that types them; `mcp` itself is in the code mode typings.",
    ...MCP_RAW_RESULT_LINES,
    "interface McpServers {}",
    ...servers.map(([server, state]) => {
      const file = serverFileName(server);
      if (state.kind === "loading") return `// ${server}: ${file} (loading)`;
      if (state.kind === "failed") return `// ${server}: ${file} (could not be listed)`;
      const split = state.split === true ? ` (one file per tool in ${serverDirName(server)}/)` : "";
      return `// ${server}: ${file}${split}: ${toolSummary(state.listing)}`;
    }),
    "",
  ].join("\n");

const SIGNATURES_MAX_CHARS = 12_000;
const FULL_SERVER_MAX_TOOLS = 12;
const FULL_SERVER_MAX_CHARS = 2_400;
const COMPACT_SERVER_MAX_TOOLS = 24;
const COMPACT_SERVER_MAX_CHARS = 3_200;
const NAMES_ONLY_MAX_TOOLS = 40;
const NO_KEYS: ReadonlySet<string> = new Set();

/** A tool's input on one line; a schema the compact form can't read shows as `…`. */
const toolInput = (tool: McpSchema.Tool) => {
  try {
    return compactInput(tool.inputSchema as Parameters<typeof compactInput>[0], NO_KEYS);
  } catch {
    return "…";
  }
};

const toolResult = (tool: McpSchema.Tool) => {
  if (tool.outputSchema === undefined) return "";
  try {
    return ` → ${compactResult(tool.outputSchema as Parameters<typeof compactResult>[0])}`;
  } catch {
    return "";
  }
};

/** One listed server's tools for the turn note, one line each (tier 1: with brief descriptions). */
const signatureBlock = (server: string, listing: UpstreamListing) =>
  [
    `${accessOf(server)}:`,
    ...listing.tools
      .filter((tool) => !tool.name.startsWith("$"))
      .map((tool) => {
        const name = memberOf(tool.name).replace(/^\./, "");
        const about = tool.description ?? tool.title;
        const doc = about === undefined ? "" : ` // ${brief(about)}`;
        return `  ${name}(${toolInput(tool)})${toolResult(tool)}${doc}`;
      }),
  ].join("\n");

/** Tier 2: compact input/output signatures without descriptions when a server overflows tier 1. */
const compactSignatureBlock = (server: string, listing: UpstreamListing) =>
  [
    `${accessOf(server)} (${serverFileName(server)}):`,
    ...listing.tools
      .filter((tool) => !tool.name.startsWith("$"))
      .map((tool) => {
        const name = memberOf(tool.name).replace(/^\./, "");
        return `  ${name}(${toolInput(tool)})${toolResult(tool)}`;
      }),
  ].join("\n");

/** Tier 3: tool names + typing file pointer so a large server is never silently dropped. */
const namesOnlyBlock = (server: string, listing: UpstreamListing, split: boolean) => {
  const names = listing.tools
    .filter((tool) => !tool.name.startsWith("$"))
    .map((tool) => memberOf(tool.name).replace(/^\./, ""));
  const shown = names.slice(0, NAMES_ONLY_MAX_TOOLS);
  const extra = names.length > shown.length ? `, … (+${names.length - shown.length} more)` : "";
  const where = split ? `${serverDirName(server)}/<tool>.d.ts` : serverFileName(server);
  return `${accessOf(server)} (${where}): ${shown.join(", ")}${extra}`;
};

/**
 * Degrades listed servers across 3 tiers (full → compact → names+path) within budget.
 * Sorted by name so loading flaps do not re-tier earlier servers.
 */
export const serverSignatures = (servers: ReadonlyArray<readonly [string, ServerState]>) => {
  const sorted = [...servers].toSorted(([left], [right]) => left.localeCompare(right));
  const blocks: Array<string> = [];
  const unlisted: Array<string> = [];
  let size = 0;
  let omitted = false;
  for (const [server, state] of sorted) {
    if (state.kind !== "listed") {
      omitted = true;
      unlisted.push(`${server} (${state.kind === "loading" ? "loading" : "unavailable"})`);
      continue;
    }
    const visibleToolCount = state.listing.tools.filter(
      (tool) => !tool.name.startsWith("$"),
    ).length;
    if (visibleToolCount <= FULL_SERVER_MAX_TOOLS) {
      const full = state.signatures ?? signatureBlock(server, state.listing);
      if (full.length <= FULL_SERVER_MAX_CHARS && size + full.length <= SIGNATURES_MAX_CHARS) {
        size += full.length;
        blocks.push(full);
        continue;
      }
    }
    if (visibleToolCount <= COMPACT_SERVER_MAX_TOOLS) {
      const compact = state.compactSignatures ?? compactSignatureBlock(server, state.listing);
      if (
        compact.length <= COMPACT_SERVER_MAX_CHARS &&
        size + compact.length <= SIGNATURES_MAX_CHARS
      ) {
        size += compact.length;
        blocks.push(compact);
        omitted = true;
        continue;
      }
    }
    const summary = namesOnlyBlock(server, state.listing, state.split === true);
    omitted = true;
    if (size + summary.length <= SIGNATURES_MAX_CHARS) {
      size += summary.length;
      blocks.push(summary);
    } else {
      unlisted.push(`${server} (${serverFileName(server)})`);
    }
  }
  if (unlisted.length > 0) {
    const remaining = SIGNATURES_MAX_CHARS - size;
    if (remaining > 20) {
      const footer = `Other servers: ${unlisted.join(", ")}`;
      blocks.push(footer.length <= remaining ? footer : `${footer.slice(0, remaining - 1)}…`);
    }
  }
  return { text: blocks.join("\n"), omitted };
};

/** The turn note that names the folder holding a thread's `mcp.*` typings, and their signatures. */
export const mcpDocsNote = (
  dir: string,
  signatures: ReturnType<typeof serverSignatures> = { text: "", omitted: true },
) => {
  const where = `The typings of your mcp.* servers are index.d.ts and the files it names in ${dir}.`;
  if (signatures.text === "") return where;
  return [
    `${where} Their tools, as input → result; results are never wrapped in { content } (a tool without a result type returns structuredContent, parsed JSON / JSON array / joined text, embedded resource text, ImageRef[], or null; use .<tool>.$raw(args) for raw content, links, and images):`,
    signatures.text,
    ...(signatures.omitted
      ? [
          "Read the files for servers not listed here; a server with many tools lists them in its file, each typed in a file of its own.",
        ]
      : []),
  ].join("\n");
};

const digestOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** Builds a listed ServerState caching only the tier blocks eligible for this server's size. */
const buildListedServerState = (
  server: string,
  listing: UpstreamListing,
  files: Readonly<Record<string, string>>,
): Extract<ServerState, { readonly kind: "listed" }> => {
  const visibleToolCount = listing.tools.filter((tool) => !tool.name.startsWith("$")).length;
  let signatures: string | undefined;
  if (visibleToolCount <= FULL_SERVER_MAX_TOOLS) {
    const full = signatureBlock(server, listing);
    if (full.length <= FULL_SERVER_MAX_CHARS) signatures = full;
  }
  let compactSignatures: string | undefined;
  if (visibleToolCount <= COMPACT_SERVER_MAX_TOOLS) {
    const compact = compactSignatureBlock(server, listing);
    if (compact.length <= COMPACT_SERVER_MAX_CHARS) compactSignatures = compact;
  }
  const digest = digestOf(
    [...Object.entries(files).flat(), signatures ?? "", compactSignatures ?? ""].join("\0"),
  );
  const split = Object.keys(files).length > 1;
  return {
    kind: "listed",
    listing,
    digest,
    split,
    ...(signatures === undefined ? {} : { signatures }),
    ...(compactSignatures === undefined ? {} : { compactSignatures }),
  };
};

interface ThreadState {
  readonly servers: Map<string, ServerState>;
  /** Servers whose typings changed since the model last heard, for the next turn's context. */
  readonly changes: Set<string>;
  /** The entries of `changes` read for a turn or steer that has not been delivered yet. */
  readonly offered: Set<string>;
  /** Digests of files already written into this thread's mcp-docs directory. */
  readonly writtenFiles: Map<string, string>;
  /** The first server set is no change: the turn context's standing entry names the folder. */
  primed: boolean;
  /** True until `index.d.ts` and `tools.json` reflect the current `servers` map on disk. */
  indexDirty: boolean;
}

export class UpstreamMcpTypings extends Context.Service<
  UpstreamMcpTypings,
  {
    /** The thread's typings directory. */
    readonly dir: (threadId: ThreadId) => string;
    /** Whether the thread's scripts reach any user MCP server, so its directory is worth naming. */
    readonly hasServers: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** The turn note for the thread's servers: their folder and the signatures of those listed. */
    readonly note: (threadId: ThreadId) => Effect.Effect<string>;
    /**
     * Replaces the thread's servers: new ones show `(loading)`, dropped ones lose their file, and
     * those in `reset` (same name, new config) start over as new. `initialListings` seeds known
     * listings in the same pass so `index.d.ts` and `tools.json` are written once.
     */
    readonly setServers: (
      threadId: ThreadId,
      servers: ReadonlyArray<string>,
      reset?: ReadonlyArray<string>,
      initialListings?: ReadonlyMap<string, UpstreamListing>,
    ) => Effect.Effect<void>;
    /** Writes the server's files and the index when its tools changed. */
    readonly listed: (
      threadId: ThreadId,
      server: string,
      listing: UpstreamListing,
    ) => Effect.Effect<void>;
    /** Marks the server unlisted in the index; a file from an earlier listing stays. */
    readonly failed: (threadId: ThreadId, server: string, reason: string) => Effect.Effect<void>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Servers whose typings changed since the model last heard, sorted, each with its current
     * version or state. Claude drops a note it has seen word for word, so two changes of one
     * server must never read the same.
     */
    readonly pendingChanges: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * The provider took the turn or steer that carried the pending changes: those it read are
     * cleared, and a server that changed again since stays pending.
     */
    readonly changesDelivered: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpTypings") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const lock = yield* KeyedLock.make<ThreadId>();
  const threads = new Map<ThreadId, ThreadState>();
  // Windows refuses to rename over a read-only file, and every rewrite is a rename.
  const readOnlyMode = (yield* HostProcess.Platform) === "win32" ? 0o644 : 0o444;

  const dir = (threadId: ThreadId) => codeModeThreadDirs(config.stateDir, threadId).mcpDocs;

  const stateOf = (threadId: ThreadId) => {
    const known = threads.get(threadId);
    if (known !== undefined) return known;
    const fresh: ThreadState = {
      servers: new Map(),
      changes: new Set(),
      offered: new Set(),
      writtenFiles: new Map(),
      primed: false,
      indexDirty: true,
    };
    threads.set(threadId, fresh);
    return fresh;
  };

  /** Read-only for the agent (its denies say so too); replaced by rename, never edited in place. */
  const writeFile = Effect.fn("UpstreamMcpTypings.writeFile")(function* (
    threadId: ThreadId,
    name: string,
    text: string,
  ) {
    const state = stateOf(threadId);
    const digest = digestOf(text);
    const target = path.join(dir(threadId), name);
    if (
      state.writtenFiles.get(name) === digest &&
      (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return;
    }
    const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
    yield* fs.makeDirectory(dir(threadId), { recursive: true });
    yield* fs.writeFileString(temporary, text, { mode: readOnlyMode });
    yield* fs
      .rename(temporary, target)
      .pipe(Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
    state.writtenFiles.set(name, digest);
  });

  /** The index, and the listed tool names that `Object.keys(mcp.<server>)` reads. */
  const writeIndex = Effect.fn("UpstreamMcpTypings.writeIndex")(function* (
    threadId: ThreadId,
    state: ThreadState,
  ) {
    state.indexDirty = true;
    yield* writeFile(threadId, MCP_DOCS_INDEX, indexTypings([...state.servers]));
    const names = [...state.servers].flatMap(([server, entry]) =>
      entry.kind === "listed"
        ? [
            [
              server,
              entry.listing.tools.map((tool) => tool.name).filter((name) => !name.startsWith("$")),
            ] as const,
          ]
        : [],
    );
    yield* writeFile(threadId, MCP_TOOLS_FILE, encodeToolNames(Object.fromEntries(names)));
    state.indexDirty = false;
  });

  /**
   * A server's files: its per-tool folder is staged whole and swapped in, so no stale tool file
   * outlives a listing, then its own file.
   */
  const writeServer = Effect.fn("UpstreamMcpTypings.writeServer")(function* (
    threadId: ThreadId,
    server: string,
    files: Readonly<Record<string, string>>,
  ) {
    const folder = path.join(dir(threadId), serverDirName(server));
    const nested = Object.entries(files).filter(([name]) => name.includes("/"));
    if (nested.length === 0) {
      yield* fs.remove(folder, { recursive: true, force: true });
    } else {
      const staging = `${folder}.${NodeCrypto.randomUUID()}.tmp`;
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(staging, { recursive: true });
        for (const [name, text] of nested) {
          yield* fs.writeFileString(path.join(staging, path.basename(name)), text, {
            mode: readOnlyMode,
          });
        }
        yield* fs.remove(folder, { recursive: true, force: true });
        yield* fs.rename(staging, folder);
      }).pipe(
        Effect.onError(() =>
          fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      );
    }
    yield* writeFile(threadId, serverFileName(server), files[serverFileName(server)]!);
  });

  const logFailure =
    (operation: string, threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not write code-mode MCP typings.", {
            operation,
            threadId,
            cause,
          }),
        ),
        Effect.asVoid,
      );

  const setServers = Effect.fn("UpstreamMcpTypings.setServers")(function* (
    threadId: ThreadId,
    servers: ReadonlyArray<string>,
    reset: ReadonlyArray<string> = [],
    initialListings?: ReadonlyMap<string, UpstreamListing>,
  ) {
    yield* lock
      .withLock(
        threadId,
        Effect.gen(function* () {
          const state = stateOf(threadId);
          const wanted = new Set(servers);
          const fresh = new Set(reset);
          for (const [server, entry] of state.servers) {
            const keep = wanted.has(server);
            if (keep && (!fresh.has(server) || entry.kind === "loading")) continue;
            state.indexDirty = true;
            // A server whose config moved keeps no type of the old one, even if its listing fails.
            if (keep) state.servers.set(server, { kind: "loading" });
            else state.servers.delete(server);
            if (state.primed) state.changes.add(server);
            state.writtenFiles.delete(serverFileName(server));
            yield* fs.remove(path.join(dir(threadId), serverFileName(server)), { force: true });
            yield* fs.remove(path.join(dir(threadId), serverDirName(server)), {
              recursive: true,
              force: true,
            });
          }
          for (const server of servers) {
            if (state.servers.has(server)) continue;
            state.indexDirty = true;
            state.servers.set(server, { kind: "loading" });
            if (state.primed) state.changes.add(server);
          }
          if (initialListings !== undefined) {
            for (const [server, listing] of initialListings) {
              const previous = state.servers.get(server);
              if (previous === undefined) continue;
              const files = serverTypingFiles(server, listing);
              const next = buildListedServerState(server, listing, files);
              if (previous.kind === "listed" && previous.digest === next.digest) continue;
              state.servers.set(server, next);
              const wrote = yield* writeServer(threadId, server, files).pipe(
                Effect.as(true),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Could not write code-mode MCP typings.", {
                    operation: "setServers.initialListing",
                    threadId,
                    server,
                    cause,
                  }).pipe(
                    Effect.andThen(Effect.sync(() => state.servers.set(server, previous))),
                    Effect.as(false),
                  ),
                ),
              );
              if (!wrote) continue;
              state.indexDirty = true;
              if (previous.kind === "listed") state.changes.add(server);
            }
          }
          state.primed = true;
          if (state.indexDirty) yield* writeIndex(threadId, state);
        }),
      )
      .pipe(logFailure("setServers", threadId));
  });

  const listed = Effect.fn("UpstreamMcpTypings.listed")(function* (
    threadId: ThreadId,
    server: string,
    listing: UpstreamListing,
  ) {
    yield* lock
      .withLock(
        threadId,
        Effect.gen(function* () {
          const state = stateOf(threadId);
          const previous = state.servers.get(server);
          // A listing that lands after the server left the thread writes nothing.
          if (previous === undefined) return;
          const files = serverTypingFiles(server, listing);
          // Built once per listing, not per turn note.
          const next = buildListedServerState(server, listing, files);
          if (previous.kind === "listed" && previous.digest === next.digest) return;
          state.servers.set(server, next);
          // Recorded only once written, so the same listing tries again after a failed write.
          yield* writeServer(threadId, server, files).pipe(
            Effect.andThen(writeIndex(threadId, state)),
            Effect.onError(() => Effect.sync(() => state.servers.set(server, previous))),
          );
          if (previous.kind === "listed") state.changes.add(server);
        }),
      )
      .pipe(logFailure("listed", threadId));
  });

  const failed = Effect.fn("UpstreamMcpTypings.failed")(function* (
    threadId: ThreadId,
    server: string,
    reason: string,
  ) {
    yield* lock
      .withLock(
        threadId,
        Effect.gen(function* () {
          const state = stateOf(threadId);
          const previous = state.servers.get(server);
          // A stale list keeps serving: only a server never listed is shown as failed.
          if (previous === undefined || previous.kind === "listed") return;
          state.servers.set(server, { kind: "failed", reason });
          if (previous.kind !== "failed") yield* writeIndex(threadId, state);
        }),
      )
      .pipe(logFailure("failed", threadId));
  });

  const forgetThread = Effect.fn("UpstreamMcpTypings.forgetThread")(function* (threadId: ThreadId) {
    yield* lock
      .withLock(
        threadId,
        Effect.suspend(() => {
          threads.delete(threadId);
          return fs.remove(dir(threadId), { recursive: true, force: true });
        }),
      )
      .pipe(logFailure("forgetThread", threadId));
  });

  const changeOf = (state: ThreadState, server: string) => {
    const entry = state.servers.get(server);
    if (entry === undefined) return `${server} (removed)`;
    if (entry.kind === "listed") return `${server} (typings ${entry.digest.slice(0, 8)})`;
    return `${server} (${entry.kind === "loading" ? "loading" : "could not be listed"})`;
  };

  const pendingChanges = (threadId: ThreadId) =>
    Effect.sync((): ReadonlyArray<string> => {
      const state = threads.get(threadId);
      if (state === undefined || state.changes.size === 0) return [];
      const changed = [...state.changes].toSorted().map((server) => changeOf(state, server));
      for (const change of changed) state.offered.add(change);
      return changed;
    });

  const changesDelivered = (threadId: ThreadId) =>
    Effect.sync(() => {
      const state = threads.get(threadId);
      if (state === undefined) return;
      for (const server of state.changes) {
        if (state.offered.has(changeOf(state, server))) state.changes.delete(server);
      }
      state.offered.clear();
    });

  const hasServers = (threadId: ThreadId) =>
    Effect.sync(() => (threads.get(threadId)?.servers.size ?? 0) > 0);

  const note = (threadId: ThreadId) =>
    Effect.sync(() =>
      mcpDocsNote(dir(threadId), serverSignatures([...(threads.get(threadId)?.servers ?? [])])),
    );

  return UpstreamMcpTypings.of({
    dir,
    hasServers,
    note,
    setServers,
    listed,
    failed,
    forgetThread,
    pendingChanges,
    changesDelivered,
  });
});

export const layer = Layer.effect(UpstreamMcpTypings, make);
