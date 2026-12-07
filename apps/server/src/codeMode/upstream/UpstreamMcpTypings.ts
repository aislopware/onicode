// @effect-diagnostics nodeBuiltinImport:off - a synchronous digest of small generated files.
// The typings of a thread's upstream MCP servers: `index.d.ts` and one `mcp-<server>.d.ts` per
// server under `<stateDir>/code-mode-mcp-docs/<thread>/`, which the model reads.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@onicode/contracts";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { codeModeThreadDirs } from "../codeModePaths.ts";
import { compactInput, compactResult } from "../codeModeTypings.ts";
import {
  docComment,
  emitType,
  inputIsOptional,
  propertyKey,
  quote,
  sanitizeDescription,
} from "./jsonSchemaEmitter.ts";

const MCP_DOCS_INDEX = "index.d.ts";

/** What one listing of a server gave: its tools and whether `initialize` declared resources. */
export interface UpstreamListing {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly resources: boolean;
}

/** Server names are `[a-z0-9_-]`; anything else an older environment kept is hex-escaped. */
export const serverFileName = (server: string): string =>
  `mcp-${server.replace(/[^a-z0-9_-]/g, (char) => `%${char.codePointAt(0)!.toString(16)}`)}.d.ts`;

const RESOURCE_LIST_TYPE =
  "Promise<Array<{ uri: string; name: string; title?: string; description?: string; mimeType?: string } & { [key: string]: unknown }>>";
const RESOURCE_READ_TYPE =
  "Promise<Array<{ uri: string; mimeType?: string; text?: string; blob?: string; image?: ImageRef } & { [key: string]: unknown }>>";

/** One server's file: inputs exact, outputs as their schemas say, open to more keys. */
export const serverTypings = (server: string, listing: UpstreamListing): string => {
  const access = propertyKey(server) === server ? `mcp.${server}` : `mcp[${quote(server)}]`;
  const lines: Array<string> = [
    `// Tools of the MCP server ${quote(server)}: call them as ${access}.<tool>(args).`,
    "// Onicode rewrites this file when the server's tool list changes.",
    ...(listing.tools.some((tool) => tool.outputSchema === undefined)
      ? [
          "// A tool without an output schema returns unknown: its one text block, parsed as JSON when it is",
          "// JSON, or else `{ content }` with each block as the server sent it and images as ImageRef.",
        ]
      : []),
    "interface McpServers {",
    `  readonly ${propertyKey(server)}: {`,
  ];
  for (const tool of listing.tools) {
    if (tool.name.startsWith("$")) {
      lines.push(
        `    // ${quote(tool.name)} is left out: names starting with $ belong to Onicode.`,
      );
      continue;
    }
    const args = emitType(tool.inputSchema, "input", 2);
    const optional = inputIsOptional(tool.inputSchema) ? "?" : "";
    const output =
      tool.outputSchema === undefined ? "unknown" : emitType(tool.outputSchema, "output", 2);
    const doc = docComment(tool.description ?? tool.title, "    ");
    lines.push(
      `${doc}    ${propertyKey(tool.name)}(args${optional}: ${args}): Promise<${output}>;`,
    );
  }
  if (listing.resources) {
    lines.push(
      "    readonly $resources: {",
      "      /** The server's resources. */",
      `      list(): ${RESOURCE_LIST_TYPE};`,
      "      /** The contents of one resource: binary as base64 `blob`, an image as `image` for image(). */",
      `      read(uri: string): ${RESOURCE_READ_TYPE};`,
      "    };",
    );
  }
  lines.push("  };", "}", "");
  return lines.join("\n");
};

export type ServerState =
  | { readonly kind: "loading" }
  | { readonly kind: "listed"; readonly listing: UpstreamListing; readonly digest: string }
  | { readonly kind: "failed"; readonly reason: string };

const TOOL_LINE_MAX = 600;

/** A listed server's tools with their required arguments: `create_issue(team, title)`. */
const toolSummary = (listing: UpstreamListing) => {
  const line = listing.tools
    .filter((tool) => !tool.name.startsWith("$"))
    .map((tool) => {
      const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
      return `${tool.name}(${required.join(", ")})`;
    })
    .join(", ");
  return line.length <= TOOL_LINE_MAX ? line : `${line.slice(0, TOOL_LINE_MAX - 1)}…`;
};

/** The index, static per server set and state; never a timestamp, so unchanged lists rewrite nothing. */
export const indexTypings = (servers: ReadonlyArray<readonly [string, ServerState]>) =>
  [
    "// MCP servers this thread's scripts reach through `mcp`: mcp.<server>.<tool>(args).",
    "// Each server's tools, with their required arguments, and the file that types them; `mcp` itself is in the code mode typings.",
    "interface McpServers {}",
    ...servers.map(([server, state]) => {
      const file = serverFileName(server);
      if (state.kind === "loading") return `// ${server}: ${file} (loading)`;
      if (state.kind === "failed") return `// ${server}: ${file} (could not be listed)`;
      return `// ${server}: ${file}: ${toolSummary(state.listing)}`;
    }),
    "",
  ].join("\n");

const SIGNATURES_MAX_CHARS = 6000;
const DESCRIPTION_MAX_CHARS = 160;
const NO_KEYS: ReadonlySet<string> = new Set();

/** A description's opening, cut at a sentence end where one fits. */
const brief = (text: string) => {
  const flat = Array.from(sanitizeDescription(text).replace(/\s+/g, " ").trim());
  if (flat.length <= DESCRIPTION_MAX_CHARS) return flat.join("");
  const cut = flat.slice(0, DESCRIPTION_MAX_CHARS).join("");
  const end = cut.lastIndexOf(". ");
  return end > 40 ? cut.slice(0, end + 1) : `${flat.slice(0, DESCRIPTION_MAX_CHARS - 1).join("")}…`;
};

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

/**
 * Listed servers' tools, one line each, so a script can be written without reading the files.
 * Servers past the budget, and those still loading, are left to their files.
 */
export const serverSignatures = (servers: ReadonlyArray<readonly [string, ServerState]>) => {
  const blocks: Array<string> = [];
  let size = 0;
  let omitted = false;
  for (const [server, state] of servers) {
    if (state.kind !== "listed") {
      omitted = true;
      continue;
    }
    const access = propertyKey(server) === server ? `mcp.${server}` : `mcp[${quote(server)}]`;
    const lines = state.listing.tools
      .filter((tool) => !tool.name.startsWith("$"))
      .map((tool) => {
        const name = propertyKey(tool.name) === tool.name ? tool.name : `[${quote(tool.name)}]`;
        const about = tool.description ?? tool.title;
        const doc = about === undefined ? "" : ` // ${brief(about)}`;
        return `  ${name}(${toolInput(tool)})${toolResult(tool)}${doc}`;
      });
    const block = [`${access}:`, ...lines].join("\n");
    if (size + block.length > SIGNATURES_MAX_CHARS) {
      omitted = true;
      continue;
    }
    size += block.length;
    blocks.push(block);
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
    `${where} Their tools, as input → result; a tool without a result type returns its text, parsed as JSON when it is JSON:`,
    signatures.text,
    ...(signatures.omitted ? ["Read the files for servers not listed here."] : []),
  ].join("\n");
};

const digestOf = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

interface ThreadState {
  readonly servers: Map<string, ServerState>;
  /** Servers whose typings changed since the model last heard, for the next turn's context. */
  readonly changes: Set<string>;
  /** The first server set is no change: the turn context's standing entry names the folder. */
  primed: boolean;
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
    /** Replaces the thread's servers: new ones show `(loading)`, dropped ones lose their file. */
    readonly setServers: (
      threadId: ThreadId,
      servers: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /** Writes the server's file when its tools changed. */
    readonly listed: (
      threadId: ThreadId,
      server: string,
      listing: UpstreamListing,
    ) => Effect.Effect<void>;
    /** Marks the server unlisted in the index; a file from an earlier listing stays. */
    readonly failed: (threadId: ThreadId, server: string, reason: string) => Effect.Effect<void>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Servers whose typings changed since the last call, sorted, each with its current version or
     * state; the call clears them. Claude drops a note it has seen word for word, so two changes
     * of one server must never read the same.
     */
    readonly takeChanges: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpTypings") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const lock = yield* KeyedLock.make<ThreadId>();
  const threads = new Map<ThreadId, ThreadState>();

  const dir = (threadId: ThreadId) => codeModeThreadDirs(config.stateDir, threadId).mcpDocs;

  const stateOf = (threadId: ThreadId) => {
    const known = threads.get(threadId);
    if (known !== undefined) return known;
    const fresh: ThreadState = { servers: new Map(), changes: new Set(), primed: false };
    threads.set(threadId, fresh);
    return fresh;
  };

  /** Read-only for the agent (its denies say so too); replaced by rename, never edited in place. */
  const writeFile = Effect.fn("UpstreamMcpTypings.writeFile")(function* (
    threadId: ThreadId,
    name: string,
    text: string,
  ) {
    const target = path.join(dir(threadId), name);
    const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
    yield* fs.makeDirectory(dir(threadId), { recursive: true });
    yield* fs.writeFileString(temporary, text, { mode: 0o444 });
    yield* fs
      .rename(temporary, target)
      .pipe(Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
  });

  const writeIndex = (threadId: ThreadId, state: ThreadState) =>
    writeFile(threadId, MCP_DOCS_INDEX, indexTypings([...state.servers]));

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
  ) {
    yield* lock
      .withLock(
        threadId,
        Effect.gen(function* () {
          const state = stateOf(threadId);
          const wanted = new Set(servers);
          for (const server of state.servers.keys()) {
            if (wanted.has(server)) continue;
            state.servers.delete(server);
            if (state.primed) state.changes.add(server);
            yield* fs.remove(path.join(dir(threadId), serverFileName(server)), { force: true });
          }
          for (const server of servers) {
            if (state.servers.has(server)) continue;
            state.servers.set(server, { kind: "loading" });
            if (state.primed) state.changes.add(server);
          }
          state.primed = true;
          yield* writeIndex(threadId, state);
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
          const text = serverTypings(server, listing);
          const digest = digestOf(text);
          state.servers.set(server, { kind: "listed", listing, digest });
          if (previous.kind === "listed" && previous.digest === digest) return;
          if (previous.kind === "listed") state.changes.add(server);
          yield* writeFile(threadId, serverFileName(server), text);
          if (previous.kind !== "listed") yield* writeIndex(threadId, state);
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

  const takeChanges = (threadId: ThreadId) =>
    Effect.sync((): ReadonlyArray<string> => {
      const state = threads.get(threadId);
      if (state === undefined || state.changes.size === 0) return [];
      const changed = [...state.changes].toSorted().map((server) => {
        const entry = state.servers.get(server);
        if (entry === undefined) return `${server} (removed)`;
        if (entry.kind === "listed") return `${server} (typings ${entry.digest.slice(0, 8)})`;
        return `${server} (${entry.kind === "loading" ? "loading" : "could not be listed"})`;
      });
      state.changes.clear();
      return changed;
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
    takeChanges,
  });
});

export const layer = Layer.effect(UpstreamMcpTypings, make);
