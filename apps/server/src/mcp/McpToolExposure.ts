import type { McpToolExposureMode } from "@onicode/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "../codeMode/codeModeCatalogue.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

/** What a session's browser driver does itself, when it works the Browser panel's pages. */
const DRIVEN_PAGE_TOOLS: ReadonlySet<string> = new Set([
  "preview_navigate",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
]);

/** Two ways to read and act on one page make an agent mix their element refs. Varies by thread. */
const isWithheldForThread = (capabilities: ReadonlySet<string>, tool: string) =>
  capabilities.has("preview-driver") && DRIVEN_PAGE_TOOLS.has(tool);

type CodeModeUncoveredGroup = "preview";

/** Groups whose direct tools stay listed beside `run_code` until their surface ops ship. */
const CODE_MODE_UNCOVERED_GROUPS: ReadonlySet<CodeModeUncoveredGroup> = new Set(["preview"]);

const groupOf = (tool: string): CodeModeUncoveredGroup | undefined =>
  tool.startsWith("preview_") ? "preview" : undefined;

const CODE_MODE_DIRECT_ONLY_TOOLS: ReadonlySet<string> = new Set(
  CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly).map((op) => op.tool),
);

/**
 * Direct tools a code-mode thread reaches through `run_code` instead. Static per provider session
 * (the capability is fixed for one), so it holds on a stable list too.
 */
export const isWithheldForCodeMode = (capabilities: ReadonlySet<string>, tool: string) => {
  if (!capabilities.has("code-mode") || !CODE_MODE_COVERED_TOOLS.has(tool)) return false;
  if (CODE_MODE_DIRECT_ONLY_TOOLS.has(tool)) return false;
  const group = groupOf(tool);
  return group === undefined || !CODE_MODE_UNCOVERED_GROUPS.has(group);
};

/** Direct tools only: a code-mode op is never withheld for being covered by code mode. */
export const isWithheld = (capabilities: ReadonlySet<string>, tool: string) =>
  isWithheldForThread(capabilities, tool) || isWithheldForCodeMode(capabilities, tool);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: {
        readonly mode?: McpToolExposureMode | undefined;
        readonly capabilities?: ReadonlySet<string> | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("onicode/mcp/McpToolExposure") {}

const score = (
  tool: Pick<SearchableTool, "name" | "description">,
  terms: ReadonlyArray<string>,
) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      if (
        options?.mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }
      const found = tools()
        .filter(
          (tool) =>
            tool.name !== TOOL_SEARCH &&
            tool.name !== TOOL_CALL &&
            (tool.isEnabled === undefined || tool.isEnabled()) &&
            (options?.capabilities === undefined || !isWithheld(options.capabilities, tool.name)),
        )
        .map((tool) => ({ tool, score: score(tool, terms) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (options?.mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return results;
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found.map(({ name, description }) => ({ name, description }));
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};

/** Whether the thread's exposure hides a code-mode op, checked once per call. */
export const isOpWithheld = (
  capabilities: ReadonlySet<string>,
  op: { readonly op: string; readonly server: string; readonly tool: string },
) => {
  if (op.server === "browser") return !capabilities.has("browser-use");
  // Granted only where the OS's desktop role table is final (ProviderSessionManager).
  if (op.server === "computer") return !capabilities.has("computer");
  if (op.op.startsWith("device.")) return !capabilities.has("device");
  // Not `isWithheld`: an op stays callable when code mode withholds the direct tool it replaces.
  return op.server === "onicode" && isWithheldForThread(capabilities, op.tool);
};
