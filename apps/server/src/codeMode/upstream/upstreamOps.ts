import { oniError, type OniError } from "@onicode/contracts";
import { claudeMcpToolName, claudeMcpToolPrefix } from "@onicode/shared/mcpApp";
import * as Schema from "effect/Schema";
import type { McpClientError, McpSchema } from "effect/ai";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { UpstreamListing } from "./UpstreamMcpTypings.ts";

export const RESOURCES_LIST = "$resources.list";
export const RESOURCES_READ = "$resources.read";
const RAW_PREFIX = "$raw.";

/** Unwraps `mcp.<server>.$raw.<tool>`'s tool segment to `{ raw: true, tool }`. */
export const unwrapRawTool = (
  tool: string,
): { readonly raw: true; readonly tool: string } | { readonly raw: false; readonly tool: string } =>
  tool.startsWith(RAW_PREFIX) && tool.length > RAW_PREFIX.length
    ? { raw: true, tool: tool.slice(RAW_PREFIX.length) }
    : { raw: false, tool };

const ToolArgs = Schema.Record(Schema.String, Schema.Unknown);
const ListArgs = Schema.Struct({});
export const ReadArgs = Schema.Struct({ uri: Schema.String });

/** `mcp.<server>.<tool>`: server names hold no dot, so the first dot after the root ends the server. */
export const parseUpstreamOp = (
  name: string,
): { readonly server: string; readonly tool: string } | undefined => {
  if (!name.startsWith("mcp.")) return undefined;
  const rest = name.slice(4);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return undefined;
  return { server: rest.slice(0, dot), tool: rest.slice(dot + 1) };
};

/** MCP's default: a tool is a write unless its annotations say otherwise. */
const toolMeta = (server: string, tool: McpSchema.Tool): OpMeta => {
  const read = tool.annotations?.readOnlyHint === true;
  return {
    op: `mcp.${server}.${tool.name}`,
    tool: tool.name,
    server: "upstream",
    access: read ? "read" : "write",
    directOnly: false,
    directEquivalent: claudeMcpToolName(server, tool.name),
    inputSchema: ToolArgs,
  };
};

const resourceMetas = (server: string): ReadonlyArray<OpMeta> => [
  {
    op: `mcp.${server}.${RESOURCES_LIST}`,
    tool: RESOURCES_LIST,
    server: "upstream",
    access: "read",
    directOnly: false,
    directEquivalent: `${claudeMcpToolPrefix(server)}$resources_list`,
    inputSchema: ListArgs,
  },
  {
    op: `mcp.${server}.${RESOURCES_READ}`,
    tool: RESOURCES_READ,
    server: "upstream",
    access: "read",
    directOnly: false,
    directEquivalent: `${claudeMcpToolPrefix(server)}$resources_read`,
    inputSchema: ReadArgs,
  },
];

/**
 * The ops the thread's last listings give, sorted: one per tool (a name starting with `$` is
 * Onicode's and left out) and `$resources` for a server that declared resources.
 */
export const upstreamOpMetas = (
  listed: ReadonlyMap<string, UpstreamListing>,
  server?: string,
): ReadonlyArray<OpMeta> => {
  const metas: Array<OpMeta> = [];
  for (const [name, listing] of listed) {
    if (server !== undefined && name !== server) continue;
    for (const tool of listing.tools) {
      if (!tool.name.startsWith("$")) metas.push(toolMeta(name, tool));
    }
    if (listing.resources) metas.push(...resourceMetas(name));
  }
  return metas.toSorted((a, b) => (a.op < b.op ? -1 : a.op > b.op ? 1 : 0));
};

/** One op by name from the listings, or undefined when the list no longer has it. */
export const upstreamOpMeta = (
  listed: ReadonlyMap<string, UpstreamListing>,
  name: string,
): OpMeta | undefined => {
  const parsed = parseUpstreamOp(name);
  if (parsed === undefined) return undefined;
  const listing = listed.get(parsed.server);
  if (listing === undefined) return undefined;
  if (parsed.tool === RESOURCES_LIST || parsed.tool === RESOURCES_READ) {
    return listing.resources
      ? resourceMetas(parsed.server).find((meta) => meta.tool === parsed.tool)
      : undefined;
  }
  const unwrapped = unwrapRawTool(parsed.tool);
  if (unwrapped.tool.startsWith("$")) return undefined;
  const tool = listing.tools.find((candidate) => candidate.name === unwrapped.tool);
  if (tool === undefined) return undefined;
  const meta = toolMeta(parsed.server, tool);
  return unwrapped.raw ? { ...meta, op: name } : meta;
};

/** A server the boundary cannot list fails the script before it runs (canon 38). */
export const upstreamListingError = (
  server: string,
  error: McpClientError.McpClientError,
): OniError => {
  const reason = error.reason;
  const options = (why: string) => ({ reason: why, tool: `mcp.${server}`, data: { server } });
  if (reason._tag === "HttpError" && reason.status === 401) {
    return oniError(
      "unavailable",
      `${server} needs you to sign in again.`,
      options("sign_in_required"),
    );
  }
  if (reason._tag === "TimeoutError") {
    return oniError(
      "unavailable",
      `${server} did not answer in time.`,
      options("upstream_timeout"),
    );
  }
  return oniError(
    "unavailable",
    `${server} is unreachable: ${reason.message}`,
    options("upstream_unreachable"),
  );
};

export const isUpstreamName = (name: string) => name === "mcp" || name.startsWith("mcp.");
