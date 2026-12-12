import * as Context from "effect/Context";
import { Tool } from "effect/ai";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "../codeMode/codeModeCatalogue.ts";
import { CODE_MODE_BUILT_IN_TOOLS } from "../codeMode/codeModeOps.ts";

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

const CODE_MODE_DIRECT_ONLY_TOOLS: ReadonlySet<string> = new Set(
  CODE_MODE_OP_CATALOGUE.filter((op) => op.directOnly).map((op) => op.tool),
);

/**
 * Thread-visible direct Onicode MCP tools outside `CODE_MODE_OP_CATALOGUE` (e.g. feature-gated
 * tools not covered by code mode that remain directly callable when enabled).
 */
const CODE_MODE_UNCOVERED_THREAD_DIRECT_TOOLS: ReadonlyArray<string> = ["oni_thread_group"];

/**
 * Single source of truth for registered, thread-visible Onicode MCP tools that remain directly
 * callable alongside `run_code` (never `run_code` itself). Drift-guarded against the live MCP
 * server tool list in `AgentContextBudget.test.ts`.
 */
export const CODE_MODE_DIRECT_TOOL_NAMES: ReadonlyArray<string> = [
  ...new Set([...CODE_MODE_DIRECT_ONLY_TOOLS, ...CODE_MODE_UNCOVERED_THREAD_DIRECT_TOOLS]),
];

/**
 * Subset of {@link CODE_MODE_DIRECT_TOOL_NAMES} annotated `Tool.Readonly === true`, safe to
 * pre-approve in read-only sandboxes (e.g. Claude Plan mode).
 */
export const CODE_MODE_READ_ONLY_DIRECT_TOOL_NAMES: ReadonlyArray<string> =
  CODE_MODE_DIRECT_TOOL_NAMES.filter((name) => {
    const tool = CODE_MODE_BUILT_IN_TOOLS[name];
    return tool !== undefined && Context.get(tool.annotations, Tool.Readonly);
  });

/**
 * Direct tools a code-mode thread reaches through `run_code` instead. Static per provider session
 * (the capability is fixed for one), so it holds on a stable list too.
 */
export const isWithheldForCodeMode = (capabilities: ReadonlySet<string>, tool: string) =>
  capabilities.has("code-mode") &&
  CODE_MODE_COVERED_TOOLS.has(tool) &&
  !CODE_MODE_DIRECT_ONLY_TOOLS.has(tool);

/** Direct tools only: a code-mode op is never withheld for being covered by code mode. */
export const isWithheld = (capabilities: ReadonlySet<string>, tool: string) =>
  isWithheldForThread(capabilities, tool) || isWithheldForCodeMode(capabilities, tool);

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

/** The setting behind an op `isOpWithheld` hides for a missing capability, as its direct tool names it. */
export const hiddenOpHint = (
  capabilities: ReadonlySet<string>,
  op: { readonly op: string; readonly server: string; readonly tool: string },
) => {
  if (op.server === "browser" && !capabilities.has("browser-use"))
    return "“Agents browse with obu” is off in Settings → Integrations; `oni.preview.*` works the Browser panel.";
  if (op.op.startsWith("device.") && !capabilities.has("device"))
    return "Agent device access is off. The user turns on the Device hub and Agent device access in Settings → Integrations → Devices; it applies when a session next starts, such as in a new thread.";
  if (op.server === "computer" && !capabilities.has("computer"))
    return "“Agent computer access” is off in Settings → Integrations → Computer; it applies when a session next starts, such as in a new thread.";
  if (
    op.server === "onicode" &&
    capabilities.has("preview-driver") &&
    DRIVEN_PAGE_TOOLS.has(op.tool)
  )
    return "This thread drives Browser panel pages through `browser.*` (`browser.page()`, `browser.obu`). Use `browser.*` instead of `oni.preview.*` for navigation, snapshots, clicks, and evaluation.";
  return undefined;
};
