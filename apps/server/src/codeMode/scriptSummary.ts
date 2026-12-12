import type { CodeModeScriptAction, CodeModeScriptSummary } from "@onicode/contracts";
import { graphemeFloor } from "@onicode/shared/String";

import { parseScriptSource } from "./scriptEntry.ts";
import { parseUpstreamOp } from "./upstream/upstreamOps.ts";

const MAX_SUMMARY_ACTIONS = 6;
const MAX_TITLE_CHARS = 72;
const MAX_TARGET_CHARS = 48;
const MAX_AST_DEPTH = 64;
const MAX_AST_NODES = 8_000;
const MAX_CACHE_ENTRIES = 512;
/** Scripts above this size skip full AST walk and still preserve explicit title / comment. */
const MAX_AST_SOURCE_CHARS = 128 * 1024;

/** Split ops whose presentation tool id in `ONICODE_MCP_TOOLS` is more specific than the handler tool. */
const OP_PRESENTATION_TOOL_OVERRIDES: Readonly<Record<string, string>> = {
  "oni.queue.list": "oni_queue_list",
  "oni.queue.read": "oni_queue_read",
  "oni.queue.edit": "oni_queue_edit",
  "oni.queue.cancel": "oni_queue_cancel",
  "oni.queue.reorder": "oni_queue_reorder",
  "oni.queue.promoteToSteer": "oni_queue_promote_to_steer",
  "oni.pendingRequests.list": "oni_pending_request_list",
  "oni.pendingRequests.read": "oni_pending_request_read",
  "oni.pendingRequests.respond": "oni_pending_request_respond",
  "oni.threads.configuration": "oni_thread_configuration",
  "oni.threads.transfer.fork": "oni_thread_fork",
  "oni.threads.transfer.mergeBack": "oni_thread_merge_back",
  "oni.threads.transfer.status": "oni_thread_transfers",
  "oni.attachments.stage": "oni_attachment_prepare_upload",
};

/**
 * Pure static op -> presentation tool id table (kept free of toolkit imports so `WireProjection`
 * never forms an import cycle). Verified against `CODE_MODE_OP_CATALOGUE` in `scriptSummary.test.ts`.
 */
export const ONI_OP_PRESENTATION_TOOLS: Readonly<Record<string, string>> = {
  // Pull requests and CI
  "oni.pullRequests.link": "link_pull_request",
  "oni.pullRequests.linkMany": "link_pull_requests",
  "oni.pullRequests.unlink": "unlink_pull_request",
  "oni.pullRequests.unlinkMany": "unlink_pull_requests",
  "oni.pullRequests.listLinked": "list_thread_pull_requests",
  "oni.pullRequests.watch": "watch_pull_request",
  "oni.pullRequests.unwatch": "unwatch_pull_request",
  "oni.pullRequests.writeGuides": "write_pull_request_guides",
  "oni.pullRequests.readGuide": "read_pull_request_guide",
  "oni.pullRequests.read": "pull_request_read",
  "oni.pullRequests.list": "pull_request_list",
  "oni.pullRequests.create": "pull_request_create",
  "oni.pullRequests.update": "pull_request_update",
  "oni.pullRequests.respond": "pull_request_respond",
  "oni.pullRequests.review": "pull_request_review",
  "oni.pullRequests.merge": "pull_request_merge",
  "oni.ci.logs": "ci_logs",
  "oni.ci.rerun": "ci_rerun",
  // Issues
  "oni.issues.list": "list_issues",
  "oni.issues.read": "read_issue",
  "oni.issues.create": "create_issue",
  "oni.issues.comment": "comment_on_issue",
  "oni.issues.setState": "set_issue_state",
  "oni.issues.link": "link_issue",
  "oni.issues.unlink": "unlink_issue",
  "oni.issues.listLinked": "list_thread_issues",
  // Orchestration
  "oni.orchestrator.capabilities": "orchestrator_capabilities",
  "oni.tasks.delegate": "delegate_task",
  "oni.tasks.status": "task_status",
  "oni.tasks.acknowledge": "task_status",
  "oni.tasks.cancel": "task_cancel",
  "oni.tasks.backgroundWait": "oni_background_wait",
  "oni.workflows.stop": "oni_workflow_stop",
  "oni.workflows.submitOutput": "oni_submit_output",
  "oni.schedules.create": "schedule_task",
  "oni.schedules.update": "schedule_task",
  "oni.schedules.list": "list_scheduled_tasks",
  "oni.schedules.delete": "delete_scheduled_task",
  "oni.schedules.runNow": "run_scheduled_task_now",
  "oni.secrets.request": "request_secret",
  // Threads
  "oni.threads.createMany": "create_threads",
  "oni.threads.launch": "oni_thread_launch",
  "oni.threads.list": "oni_thread_list",
  "oni.threads.search": "oni_thread_search",
  "oni.threads.read": "oni_thread_read",
  "oni.threads.readAndAcknowledge": "oni_thread_read",
  "oni.threads.rename": "oni_thread_update",
  "oni.threads.regenerateTitle": "oni_thread_update",
  "oni.threads.send": "oni_thread_send",
  "oni.threads.sendAttachments": "oni_thread_send_attachments",
  "oni.threads.wait": "oni_thread_wait",
  "oni.threads.interrupt": "oni_thread_interrupt",
  "oni.threads.handoff": "oni_thread_handoff",
  "oni.threads.configuration": "oni_thread_configuration",
  "oni.threads.configure": "oni_thread_configure",
  "oni.threads.transfer.fork": "oni_thread_fork",
  "oni.threads.transfer.mergeBack": "oni_thread_merge_back",
  "oni.threads.transfer.status": "oni_thread_transfers",
  "oni.threads.organize.pin": "oni_thread_organize",
  "oni.threads.organize.unpin": "oni_thread_organize",
  "oni.threads.organize.snooze": "oni_thread_organize",
  "oni.threads.organize.unsnooze": "oni_thread_organize",
  "oni.threads.organize.settle": "oni_thread_organize",
  "oni.threads.organize.unsettle": "oni_thread_organize",
  "oni.threads.organize.archive": "oni_thread_organize",
  "oni.threads.organize.unarchive": "oni_thread_organize",
  "oni.threads.organize.markUnread": "oni_thread_organize",
  // Pending requests and queue
  "oni.pendingRequests.list": "oni_pending_request_list",
  "oni.pendingRequests.read": "oni_pending_request_read",
  "oni.pendingRequests.respond": "oni_pending_request_respond",
  "oni.queue.list": "oni_queue_list",
  "oni.queue.read": "oni_queue_read",
  "oni.queue.edit": "oni_queue_edit",
  "oni.queue.cancel": "oni_queue_cancel",
  "oni.queue.reorder": "oni_queue_reorder",
  "oni.queue.promoteToSteer": "oni_queue_promote_to_steer",
  // Attachments
  "oni.attachments.prepareUpload": "oni_attachment_prepare_upload",
  "oni.attachments.discard": "oni_attachment_discard",
  "oni.attachments.stage": "oni_attachment_prepare_upload",
  // Projects, environment, theme, MCP, skills, plugins
  "oni.projects.list": "oni_project_list",
  "oni.projects.read": "oni_project_read",
  "oni.projects.create": "oni_project_create",
  "oni.projects.update": "oni_project_update",
  "oni.projects.delete": "oni_project_delete",
  "oni.projects.clone": "oni_project_clone",
  "oni.environment.read": "oni_environment_read",
  "oni.environment.updatePreferences": "oni_environment_preferences_update",
  "oni.environment.links": "oni_environment_links",
  "oni.environment.link": "oni_environment_link",
  "oni.environment.unlink": "oni_environment_unlink",
  "oni.mcpServers.list": "oni_mcp_servers_read",
  "oni.mcpServers.set": "oni_mcp_server_update",
  "oni.mcpServers.remove": "oni_mcp_server_update",
  "oni.mcpServers.trustRepository": "oni_mcp_repository_server_trust",
  "oni.instructions.read": "oni_instructions_read",
  "oni.instructions.propose": "oni_instructions_propose",
  "oni.skills.list": "oni_skills_list",
  "oni.skills.read": "oni_skill_read",
  "oni.skills.search": "oni_skill_search",
  "oni.skills.install": "oni_skill_install",
  "oni.skills.update": "oni_skill_update",
  "oni.skills.remove": "oni_skill_delete",
  "oni.skills.import": "oni_skill_import",
  "oni.skills.setEnabled": "oni_skill_set_enabled",
  "oni.plugins.list": "oni_plugins_read",
  "oni.plugins.rescan": "oni_plugins_read",
  "oni.plugins.install": "oni_plugin_install",
  "oni.plugins.update": "oni_plugin_update",
  "oni.plugins.uninstall": "oni_plugin_uninstall",
  "oni.theme.read": "oni_theme_read",
  "oni.theme.set": "oni_theme_set",
  // Sync, memory, worktrees
  "oni.sync.status": "sync_status",
  "oni.sync.members": "sync_members",
  "oni.sync.pendingApprovals": "sync_pending_approvals",
  "oni.sync.reconcile": "sync_reconcile",
  "oni.memory.read": "oni_memory_read",
  "oni.memory.search": "oni_memory_search",
  "oni.memory.save": "oni_memory_save",
  "oni.memory.update": "oni_memory_update",
  "oni.memory.delete": "oni_memory_delete",
  "oni.worktrees.list": "oni_worktree_list",
  "oni.worktrees.status": "oni_worktree_status",
  "oni.worktrees.handoff": "oni_worktree_handoff",
  // Preview, HTML, messages
  "oni.preview.list": "oni_preview_list",
  "oni.preview.close": "oni_preview_close",
  "oni.preview.status": "preview_status",
  "oni.preview.open": "preview_open",
  "oni.preview.navigate": "preview_navigate",
  "oni.preview.dialog": "preview_dialog",
  "oni.preview.resize": "preview_resize",
  "oni.preview.setAppearance": "preview_set_appearance",
  "oni.preview.snapshot": "preview_snapshot",
  "oni.preview.saveSnapshot": "preview_snapshot",
  "oni.preview.act": "preview_act",
  "oni.preview.evaluate": "preview_evaluate",
  "oni.preview.waitFor": "preview_wait_for",
  "oni.preview.startRecording": "preview_recording_start",
  "oni.preview.stopRecording": "preview_recording_stop",
  "oni.html.preview": "html_preview",
  "oni.html.render": "html_render",
  "oni.messages.sendToUser": "send_to_user",
};

const COMMENT_DIRECTIVE =
  /^(?:@ts-|eslint-|biome-|oxlint-|prettier-|istanbul\b|v8\b|c8\b|region\b|endregion\b|sourceMappingURL=|!)/i;

const PR_URL_NUMBER = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/i;

const BROWSER_NAVIGATE_METHODS = new Set(["goto", "newPage", "reload", "goBack", "goForward"]);
const BROWSER_CLICK_METHODS = new Set(["click", "dblclick", "check", "uncheck", "hover"]);
const BROWSER_FILL_METHODS = new Set([
  "fill",
  "pressSequentially",
  "type",
  "press",
  "selectOption",
  "setInputFiles",
]);
const BROWSER_INSPECT_METHODS = new Set([
  "see",
  "state",
  "vision",
  "snapshot",
  "evaluate",
  "textContent",
  "innerText",
  "allTextContents",
]);
const BROWSER_WAIT_METHODS = new Set(["waitForURL", "waitForLoadState", "waitFor"]);

const DEVICE_INTERACT_METHODS = new Set([
  "click",
  "dblclick",
  "fill",
  "pressSequentially",
  "press",
  "swipe",
  "pinch",
  "longPress",
  "back",
  "home",
  "rotate",
]);

const COMPUTER_INTERACT_METHODS = new Set([
  "click",
  "double_click",
  "dblclick",
  "right_click",
  "drag",
  "fill",
  "type_text",
  "press",
  "press_key",
  "hotkey",
  "menu",
  "invoke_menu",
  "scroll",
  "set_value",
]);

const FS_READ_METHODS = new Set([
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "existsSync",
  "open",
  "createReadStream",
]);

const FS_WRITE_METHODS = new Set([
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "mkdir",
  "mkdirSync",
  "rm",
  "rmSync",
  "unlink",
  "unlinkSync",
  "rename",
  "renameSync",
  "copyFile",
  "copyFileSync",
]);

const SHELL_DIRECT_CALLEES = new Set([
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "spawn",
  "spawnSync",
]);

const SHELL_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS = new Set(["env", "sudo", "command", "nohup", "time", "exec"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function clampText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, graphemeFloor(collapsed, maxChars - 1)).trimEnd()}…`;
}

function nonEmptyTrimmed(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clamped = clampText(value, maxChars);
  return clamped.length > 0 ? clamped : undefined;
}

function safeHostFromUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Handle template literal prefixes like "https://api.github.com/repos/" cleanly.
  const match = /^https?:\/\/([^/\s?#]+)/i.exec(trimmed);
  const authority = match?.[1];
  if (!authority) return undefined;
  // Strip any userinfo (`user:pass@host`) so credentials never surface in UI labels.
  const atIndex = authority.lastIndexOf("@");
  const hostPort = (atIndex === -1 ? authority : authority.slice(atIndex + 1)).trim();
  if (!hostPort || hostPort.includes("${")) return undefined;
  return clampText(hostPort, MAX_TARGET_CHARS);
}

function safeFileBasename(raw: string): string | undefined {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!trimmed) return undefined;
  const slash = trimmed.lastIndexOf("/");
  const base = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  if (!base || base === "." || base === "..") return undefined;
  return clampText(base, MAX_TARGET_CHARS);
}

function safeShellProgram(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/u);
  for (let index = 0; index < tokens.length; index += 1) {
    let token = tokens[index]!;
    if (!token) continue;
    // Stop at shell control operators before finding a program.
    if (/^(?:&&|\|\||[|;&<>()]+)$/u.test(token)) break;
    token = token.replace(/^['"]|['"]$/g, "");
    if (!token) continue;
    if (SHELL_ENV_ASSIGNMENT.test(token)) continue;
    const base = safeFileBasename(token) ?? token;
    if (SHELL_WRAPPERS.has(base)) {
      if (base === "env") {
        while (index + 1 < tokens.length && tokens[index + 1]!.startsWith("-")) index += 1;
      }
      continue;
    }
    if (!/^[A-Za-z0-9._@+-]+$/u.test(base)) return undefined;
    return clampText(base, MAX_TARGET_CHARS);
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function extractPrNumberFromRecord(
  record: Record<string, unknown> | undefined,
): number | undefined {
  if (!record) return undefined;
  const direct = positiveInt(record.number);
  if (direct !== undefined) return direct;
  if (typeof record.url === "string") {
    const match = PR_URL_NUMBER.exec(record.url);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function browserVerbForMethod(method: string): string {
  if (BROWSER_NAVIGATE_METHODS.has(method)) return "navigate";
  if (BROWSER_CLICK_METHODS.has(method)) return "click";
  if (BROWSER_FILL_METHODS.has(method)) return "fill";
  if (method === "screenshot") return "screenshot";
  if (BROWSER_WAIT_METHODS.has(method)) return "wait";
  if (BROWSER_INSPECT_METHODS.has(method)) return "inspect";
  return "use";
}

function deviceVerbForMethod(method: string): string {
  if (method === "open" || method === "launch") return "launch";
  if (method === "install") return "install";
  if (method === "screenshot" || method === "snapshot") return "screenshot";
  if (method === "logs") return "logs";
  if (method === "close") return "close";
  if (DEVICE_INTERACT_METHODS.has(method)) return "interact";
  return "use";
}

function computerVerbForMethod(method: string): string {
  if (method === "launch" || method === "launch_app") return "launch";
  if (method === "screenshot" || method === "get_desktop_state" || method === "get_window_state") {
    return "screenshot";
  }
  if (COMPUTER_INTERACT_METHODS.has(method)) return "interact";
  return "use";
}

function resolveOniOpToolId(op: string): string | undefined {
  return ONI_OP_PRESENTATION_TOOLS[op];
}

/**
 * Classifies a live runtime `CodeModeInterpreter.gate()` call (`op` + evaluated `args`) into a
 * structured `CodeModeScriptAction`, sharing the exact same presentation format as static AST.
 */
export function classifyRuntimeCodeModeOp(
  op: string,
  args: unknown,
  resolvedTool?: string,
): CodeModeScriptAction {
  if (op === "image") {
    return { kind: "image", op: "image", verb: "attach" };
  }
  const upstream = parseUpstreamOp(op);
  if (upstream !== undefined) {
    const record = asRecord(args);
    const delegatedName =
      upstream.tool === "call" && typeof record?.name === "string"
        ? nonEmptyTrimmed(record.name, MAX_TARGET_CHARS)
        : undefined;
    return {
      kind: "mcp",
      op,
      server: upstream.server,
      target: delegatedName ?? nonEmptyTrimmed(upstream.tool, MAX_TARGET_CHARS),
    };
  }
  const record = asRecord(args);
  if (op.startsWith("browser.")) {
    const method = op.slice(op.lastIndexOf(".") + 1);
    const target =
      typeof record?.url === "string"
        ? safeHostFromUrl(record.url)
        : typeof record?.text === "string"
          ? nonEmptyTrimmed(record.text, MAX_TARGET_CHARS)
          : undefined;
    return {
      kind: "browser",
      op,
      verb: browserVerbForMethod(method),
      ...(target === undefined ? {} : { target }),
    };
  }
  if (op.startsWith("device.")) {
    const method = op.slice(op.lastIndexOf(".") + 1);
    const target =
      typeof record?.appId === "string"
        ? nonEmptyTrimmed(record.appId, MAX_TARGET_CHARS)
        : typeof record?.device === "string"
          ? nonEmptyTrimmed(record.device, MAX_TARGET_CHARS)
          : undefined;
    return {
      kind: "device",
      op,
      verb: deviceVerbForMethod(method),
      ...(target === undefined ? {} : { target }),
    };
  }
  if (op.startsWith("computer.")) {
    const method = op.slice(op.lastIndexOf(".") + 1);
    const target =
      typeof record?.app === "string"
        ? nonEmptyTrimmed(record.app, MAX_TARGET_CHARS)
        : typeof record?.name === "string"
          ? nonEmptyTrimmed(record.name, MAX_TARGET_CHARS)
          : undefined;
    return {
      kind: "computer",
      op,
      verb: computerVerbForMethod(method),
      ...(target === undefined ? {} : { target }),
    };
  }
  const tool = resolvedTool
    ? (OP_PRESENTATION_TOOL_OVERRIDES[op] ?? resolvedTool)
    : resolveOniOpToolId(op);
  const prNumber =
    op.startsWith("oni.pullRequests.") || op.startsWith("oni.ci.")
      ? extractPrNumberFromRecord(record)
      : undefined;
  const target =
    op === "oni.pullRequests.list" || op === "oni.memory.search" || op === "oni.threads.search"
      ? nonEmptyTrimmed(record?.query, MAX_TARGET_CHARS)
      : op === "oni.issues.read" || op === "oni.issues.comment" || op === "oni.issues.setState"
        ? nonEmptyTrimmed(record?.key, MAX_TARGET_CHARS)
        : undefined;
  return {
    kind: "oni_op",
    op,
    ...(tool === undefined ? {} : { tool }),
    ...(prNumber === undefined ? {} : { pullRequestNumber: prNumber }),
    ...(target === undefined ? {} : { target }),
  };
}

interface AstNode {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
  readonly [key: string]: unknown;
}

type Binding =
  | { readonly kind: "path"; readonly segments: ReadonlyArray<string> }
  | {
      readonly kind: "surface";
      readonly surface: "browser" | "device" | "computer";
      readonly target?: string | undefined;
    }
  | { readonly kind: "mcp"; readonly server: string }
  | { readonly kind: "fs" }
  | { readonly kind: "fs_fn"; readonly verb: "read" | "write" }
  | { readonly kind: "shell_tag" }
  | { readonly kind: "shell_fn" }
  | { readonly kind: "child_process" };

function isAstNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function unwrapExpression(node: unknown): AstNode | undefined {
  let current = node;
  for (let step = 0; step < 8 && isAstNode(current); step += 1) {
    switch (current.type) {
      case "AwaitExpression":
        current = current.argument;
        continue;
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
        current = current.expression;
        continue;
      default:
        return current;
    }
  }
  return isAstNode(current) ? current : undefined;
}

function stringLiteralValue(node: unknown): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr.type === "TemplateLiteral" && Array.isArray(expr.quasis) && expr.quasis.length > 0) {
    const first = expr.quasis[0] as {
      readonly value?: { readonly cooked?: unknown; readonly raw?: unknown };
    };
    const cooked = first?.value?.cooked;
    const raw = first?.value?.raw;
    if (typeof cooked === "string") return cooked;
    if (typeof raw === "string") return raw;
  }
  return undefined;
}

function numberLiteralValue(node: unknown): number | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && typeof expr.value === "number") return expr.value;
  return undefined;
}

function objectLiteralProperty(node: unknown, key: string): AstNode | undefined {
  const expr = unwrapExpression(node);
  if (!expr || expr.type !== "ObjectExpression" || !Array.isArray(expr.properties)) {
    return undefined;
  }
  for (const prop of expr.properties) {
    if (!isAstNode(prop) || prop.type !== "Property" || prop.computed === true) continue;
    const propKey = prop.key;
    if (!isAstNode(propKey)) continue;
    const name =
      propKey.type === "Identifier" && typeof propKey.name === "string"
        ? propKey.name
        : propKey.type === "Literal" && typeof propKey.value === "string"
          ? propKey.value
          : undefined;
    if (name === key && isAstNode(prop.value)) return prop.value;
  }
  return undefined;
}

function extractPrNumberFromAstArg(arg: unknown): number | undefined {
  const num = numberLiteralValue(objectLiteralProperty(arg, "number"));
  if (num !== undefined && Number.isSafeInteger(num) && num > 0) return num;
  const url = stringLiteralValue(objectLiteralProperty(arg, "url"));
  if (url !== undefined) {
    const match = PR_URL_NUMBER.exec(url);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function memberPropertyName(node: AstNode): string | undefined {
  if (node.computed === true) {
    return stringLiteralValue(node.property);
  }
  const prop = node.property;
  return isAstNode(prop) && prop.type === "Identifier" && typeof prop.name === "string"
    ? prop.name
    : undefined;
}

interface ResolvedChain {
  readonly segments: ReadonlyArray<string>;
  readonly rootSurface?: "browser" | "device" | "computer" | undefined;
  readonly rootTarget?: string | undefined;
  readonly rootMcpServer?: string | undefined;
}

/**
 * Resolves a member/call chain into segments (e.g. `oni.pullRequests.read` -> `["oni","pullRequests","read"]`)
 * and carries surface handle context through chained calls like `browser.page().getByRole("button").click()`.
 */
function resolveCalleeChain(
  node: unknown,
  bindings: ReadonlyMap<string, Binding>,
  depth = 0,
): ResolvedChain | undefined {
  if (depth > 16) return undefined;
  const expr = unwrapExpression(node);
  if (!expr) return undefined;

  if (expr.type === "Identifier" && typeof expr.name === "string") {
    const bound = bindings.get(expr.name);
    if (bound?.kind === "path") return { segments: bound.segments };
    if (bound?.kind === "surface") {
      return {
        segments: [bound.surface],
        rootSurface: bound.surface,
        rootTarget: bound.target,
      };
    }
    if (bound?.kind === "mcp") {
      return { segments: ["mcp", bound.server], rootMcpServer: bound.server };
    }
    return { segments: [expr.name] };
  }

  if (expr.type === "MemberExpression") {
    const prop = memberPropertyName(expr);
    if (prop === undefined) return undefined;
    const obj = resolveCalleeChain(expr.object, bindings, depth + 1);
    if (!obj) return undefined;
    return {
      ...obj,
      segments: [...obj.segments, prop],
    };
  }

  if (expr.type === "CallExpression") {
    const inner = resolveCalleeChain(expr.callee, bindings, depth + 1);
    if (!inner) return undefined;
    const args = Array.isArray(expr.arguments) ? expr.arguments : [];
    const head = inner.segments[0];
    const last = inner.segments.at(-1);
    if (head === "browser" || inner.rootSurface === "browser") {
      const locatorTarget =
        last === "getByText" || last === "getByLabel" || last === "getByPlaceholder"
          ? nonEmptyTrimmed(stringLiteralValue(args[0]), MAX_TARGET_CHARS)
          : last === "getByRole"
            ? (nonEmptyTrimmed(
                stringLiteralValue(objectLiteralProperty(args[1], "name")),
                MAX_TARGET_CHARS,
              ) ?? nonEmptyTrimmed(stringLiteralValue(args[0]), MAX_TARGET_CHARS))
            : undefined;
      return {
        segments: ["browser"],
        rootSurface: "browser",
        rootTarget: locatorTarget ?? inner.rootTarget,
      };
    }
    if (head === "device" || inner.rootSurface === "device") {
      return {
        segments: ["device"],
        rootSurface: "device",
        rootTarget: inner.rootTarget,
      };
    }
    if (head === "computer" || inner.rootSurface === "computer") {
      const appTarget =
        last === "app" ? nonEmptyTrimmed(stringLiteralValue(args[0]), MAX_TARGET_CHARS) : undefined;
      return {
        segments: ["computer"],
        rootSurface: "computer",
        rootTarget: appTarget ?? inner.rootTarget,
      };
    }
    if (head === "Bun" && last === "file") {
      const fileTarget = stringLiteralValue(args[0]);
      return {
        segments: ["Bun", "file"],
        rootTarget: fileTarget ? safeFileBasename(fileTarget) : undefined,
      };
    }
  }

  return undefined;
}

function bindingFromInit(
  init: unknown,
  bindings: ReadonlyMap<string, Binding>,
): Binding | undefined {
  const expr = unwrapExpression(init);
  if (!expr) return undefined;

  if (expr.type === "CallExpression") {
    const resolved = resolveCalleeChain(expr.callee, bindings);
    if (!resolved) return undefined;
    const head = resolved.segments[0];
    const last = resolved.segments.at(-1);
    const args = Array.isArray(expr.arguments) ? expr.arguments : [];
    if (head === "browser" || resolved.rootSurface === "browser") {
      if (
        last === "page" ||
        last === "newPage" ||
        last === "locator" ||
        last === "getByRole" ||
        last === "getByText" ||
        last === "getByLabel" ||
        last === "getByPlaceholder" ||
        last === "getByTestId" ||
        last === "first" ||
        last === "last" ||
        last === "nth" ||
        last === "filter" ||
        last === "contentFrame"
      ) {
        const urlHost =
          last === "newPage"
            ? (() => {
                const raw = stringLiteralValue(args[0]);
                return raw ? safeHostFromUrl(raw) : undefined;
              })()
            : undefined;
        return { kind: "surface", surface: "browser", target: urlHost ?? resolved.rootTarget };
      }
    }
    if (head === "device" || resolved.rootSurface === "device") {
      if (
        last === "screen" ||
        last === "locator" ||
        last === "getByRole" ||
        last === "getByText" ||
        last === "getByLabel" ||
        last === "getByPlaceholder" ||
        last === "getByTestId"
      ) {
        return { kind: "surface", surface: "device", target: resolved.rootTarget };
      }
    }
    if (head === "computer" || resolved.rootSurface === "computer") {
      if (last === "app" || last === "window" || last === "modal" || last === "menuBar") {
        const appTarget =
          last === "app"
            ? nonEmptyTrimmed(stringLiteralValue(args[0]), MAX_TARGET_CHARS)
            : resolved.rootTarget;
        return { kind: "surface", surface: "computer", target: appTarget };
      }
    }
    return undefined;
  }

  const chain = resolveCalleeChain(expr, bindings);
  if (!chain || chain.segments.length === 0) return undefined;
  const [head, second] = chain.segments;
  if (head === "oni") return { kind: "path", segments: chain.segments };
  if (head === "browser" && second === "obu") return { kind: "path", segments: chain.segments };
  if (head === "device" && second === "command") return { kind: "path", segments: chain.segments };
  if (head === "computer" && second === "tools") return { kind: "path", segments: chain.segments };
  if (head === "mcp" && second !== undefined && chain.segments.length === 2) {
    return { kind: "mcp", server: second };
  }
  if (head === "Bun" && second === "$") return { kind: "shell_tag" };
  return undefined;
}

function extractLeadingCommentTitle(
  comments: ReadonlyArray<{ readonly value: string; readonly start: number }>,
  firstCodeStart: number | undefined,
): string | undefined {
  for (const comment of comments) {
    if (firstCodeStart !== undefined && comment.start > firstCodeStart) break;
    const lines = comment.value
      .split("\n")
      .map((line) => line.replace(/^\s*\*+\s?/u, "").trim())
      .filter((line) => line.length > 0);
    for (const line of lines) {
      if (COMMENT_DIRECTIVE.test(line)) continue;
      // Ignore commented-out code snippets (ending with `;` or `{` or starting with `import `).
      if (/[;{}]$/u.test(line) || /^(?:import|export|const|let|var|return|await)\b/u.test(line)) {
        continue;
      }
      const clamped = clampText(line, MAX_TITLE_CHARS);
      if (clamped.length >= 3) return clamped;
    }
  }
  return undefined;
}

function actionKey(action: CodeModeScriptAction): string {
  return [
    action.kind,
    action.op,
    action.tool ?? "",
    action.server ?? "",
    action.target ?? "",
    action.pullRequestNumber ?? "",
    action.verb ?? "",
  ].join("\u0000");
}

function classifyCallExpression(
  node: AstNode,
  bindings: ReadonlyMap<string, Binding>,
): CodeModeScriptAction | undefined {
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  const callee = unwrapExpression(node.callee);
  if (!callee) return undefined;

  // Direct global or imported function call: fetch(...), image(...), readFile(...), execSync(...)
  if (callee.type === "Identifier" && typeof callee.name === "string") {
    const name = callee.name;
    if (name === "image") {
      return { kind: "image", op: "image", verb: "attach" };
    }
    if (name === "fetch") {
      const rawUrl = stringLiteralValue(args[0]);
      const host = rawUrl ? safeHostFromUrl(rawUrl) : undefined;
      return { kind: "fetch", op: "fetch", verb: "fetch", ...(host ? { target: host } : {}) };
    }
    const bound = bindings.get(name);
    if (bound?.kind === "fs_fn") {
      const rawPath = stringLiteralValue(args[0]);
      const base = rawPath ? safeFileBasename(rawPath) : undefined;
      return {
        kind: "fs",
        op: `fs.${name}`,
        verb: bound.verb,
        ...(base ? { target: base } : {}),
      };
    }
    if (bound?.kind === "shell_fn") {
      const rawCmd = stringLiteralValue(args[0]);
      const prog = rawCmd ? safeShellProgram(rawCmd) : undefined;
      return { kind: "shell", op: name, verb: "run", ...(prog ? { target: prog } : {}) };
    }
    return undefined;
  }

  const chain = resolveCalleeChain(callee, bindings);
  if (!chain || chain.segments.length < 2) return undefined;
  const [head, ...rest] = chain.segments;
  if (head === undefined) return undefined;
  const last = rest.at(-1)!;
  const fullPath = chain.segments.join(".");

  // 1. oni.* built-in ops
  if (head === "oni") {
    const tool = resolveOniOpToolId(fullPath);
    const prNumber =
      fullPath.startsWith("oni.pullRequests.") || fullPath.startsWith("oni.ci.")
        ? extractPrNumberFromAstArg(args[0])
        : undefined;
    const queryTarget =
      fullPath === "oni.pullRequests.list" ||
      fullPath === "oni.memory.search" ||
      fullPath === "oni.threads.search"
        ? nonEmptyTrimmed(
            stringLiteralValue(objectLiteralProperty(args[0], "query")),
            MAX_TARGET_CHARS,
          )
        : fullPath === "oni.issues.read" ||
            fullPath === "oni.issues.comment" ||
            fullPath === "oni.issues.setState"
          ? nonEmptyTrimmed(
              stringLiteralValue(objectLiteralProperty(args[0], "key")),
              MAX_TARGET_CHARS,
            )
          : undefined;
    return {
      kind: "oni_op",
      op: fullPath,
      ...(tool === undefined ? {} : { tool }),
      ...(prNumber === undefined ? {} : { pullRequestNumber: prNumber }),
      ...(queryTarget === undefined ? {} : { target: queryTarget }),
    };
  }

  // 2. mcp.<server>.<tool>(...)
  if (head === "mcp" && rest.length >= 2) {
    const server = rest[0]!;
    const mcpTool = rest.slice(1).join(".");
    const delegatedName =
      mcpTool === "call"
        ? nonEmptyTrimmed(
            stringLiteralValue(objectLiteralProperty(args[0], "name")),
            MAX_TARGET_CHARS,
          )
        : undefined;
    return {
      kind: "mcp",
      op: `mcp.${server}.${mcpTool}`,
      server,
      target: delegatedName ?? nonEmptyTrimmed(mcpTool, MAX_TARGET_CHARS),
    };
  }

  // 3. browser.* (skip pure builders like browser.page() or getByRole() when not invoking an action)
  if (head === "browser" || chain.rootSurface === "browser") {
    if (
      last === "page" ||
      last === "locator" ||
      last === "getByRole" ||
      last === "getByText" ||
      last === "getByLabel" ||
      last === "getByPlaceholder" ||
      last === "getByAltText" ||
      last === "getByTitle" ||
      last === "getByTestId" ||
      last === "filter" ||
      last === "first" ||
      last === "last" ||
      last === "nth" ||
      last === "or" ||
      last === "and" ||
      last === "contentFrame"
    ) {
      return undefined;
    }
    const urlTarget =
      last === "goto" || last === "newPage"
        ? (() => {
            const raw = stringLiteralValue(args[0]);
            return raw ? safeHostFromUrl(raw) : undefined;
          })()
        : undefined;
    const target = urlTarget ?? chain.rootTarget;
    return {
      kind: "browser",
      op: `browser.${last}`,
      verb: browserVerbForMethod(last),
      ...(target === undefined ? {} : { target }),
    };
  }

  // 4. device.*
  if (head === "device" || chain.rootSurface === "device") {
    if (
      last === "screen" ||
      last === "locator" ||
      last === "getByRole" ||
      last === "getByText" ||
      last === "getByLabel" ||
      last === "getByPlaceholder" ||
      last === "getByTestId"
    ) {
      return undefined;
    }
    const argTarget =
      last === "launch" || last === "install"
        ? nonEmptyTrimmed(stringLiteralValue(args[0]), MAX_TARGET_CHARS)
        : undefined;
    const target = argTarget ?? chain.rootTarget;
    return {
      kind: "device",
      op: `device.${last}`,
      verb: deviceVerbForMethod(last),
      ...(target === undefined ? {} : { target }),
    };
  }

  // 5. computer.*
  if (head === "computer" || chain.rootSurface === "computer") {
    if (last === "app" || last === "window" || last === "modal" || last === "menuBar") {
      return undefined;
    }
    const argTarget =
      last === "launch_app" || last === "bring_to_front" || last === "kill_app"
        ? nonEmptyTrimmed(
            stringLiteralValue(objectLiteralProperty(args[0], "app_name")) ??
              stringLiteralValue(objectLiteralProperty(args[0], "name")) ??
              stringLiteralValue(args[0]),
            MAX_TARGET_CHARS,
          )
        : undefined;
    const target = argTarget ?? chain.rootTarget;
    return {
      kind: "computer",
      op: `computer.${last}`,
      verb: computerVerbForMethod(last),
      ...(target === undefined ? {} : { target }),
    };
  }

  // 6. Bun.* (Bun.spawn, Bun.spawnSync, Bun.write, Bun.file(...).text/json)
  if (head === "Bun") {
    if (last === "spawn" || last === "spawnSync") {
      const firstArg = unwrapExpression(args[0]);
      let program: string | undefined;
      if (firstArg?.type === "ArrayExpression" && Array.isArray(firstArg.elements)) {
        const firstElem = stringLiteralValue(firstArg.elements[0]);
        if (firstElem) program = safeShellProgram(firstElem);
      } else if (firstArg?.type === "ObjectExpression") {
        const cmdProp = unwrapExpression(objectLiteralProperty(firstArg, "cmd"));
        if (cmdProp?.type === "ArrayExpression" && Array.isArray(cmdProp.elements)) {
          const firstElem = stringLiteralValue(cmdProp.elements[0]);
          if (firstElem) program = safeShellProgram(firstElem);
        }
      }
      return {
        kind: "shell",
        op: `Bun.${last}`,
        verb: "run",
        ...(program ? { target: program } : {}),
      };
    }
    if (last === "write") {
      const rawPath = stringLiteralValue(args[0]);
      const base = rawPath ? safeFileBasename(rawPath) : undefined;
      return { kind: "fs", op: "Bun.write", verb: "write", ...(base ? { target: base } : {}) };
    }
    if (
      rest[0] === "file" &&
      (last === "text" || last === "json" || last === "bytes" || last === "arrayBuffer")
    ) {
      return {
        kind: "fs",
        op: "Bun.file",
        verb: "read",
        ...(chain.rootTarget ? { target: chain.rootTarget } : {}),
      };
    }
  }

  // 7. Imported node:fs or node:child_process namespaces
  const headBinding = bindings.get(head);
  if (headBinding?.kind === "fs") {
    const verb = FS_READ_METHODS.has(last)
      ? "read"
      : FS_WRITE_METHODS.has(last)
        ? "write"
        : undefined;
    if (verb !== undefined) {
      const rawPath = stringLiteralValue(args[0]);
      const base = rawPath ? safeFileBasename(rawPath) : undefined;
      return { kind: "fs", op: `fs.${last}`, verb, ...(base ? { target: base } : {}) };
    }
  }
  if (headBinding?.kind === "child_process" && SHELL_DIRECT_CALLEES.has(last)) {
    const rawCmd = stringLiteralValue(args[0]);
    const prog = rawCmd ? safeShellProgram(rawCmd) : undefined;
    return {
      kind: "shell",
      op: `child_process.${last}`,
      verb: "run",
      ...(prog ? { target: prog } : {}),
    };
  }

  return undefined;
}

function classifyTaggedTemplate(
  node: AstNode,
  bindings: ReadonlyMap<string, Binding>,
): CodeModeScriptAction | undefined {
  const tag = unwrapExpression(node.tag);
  if (!tag) return undefined;
  let isBunShell = false;
  if (tag.type === "Identifier" && typeof tag.name === "string") {
    const bound = bindings.get(tag.name);
    if (bound?.kind === "shell_tag" || tag.name === "$") isBunShell = true;
  } else {
    const chain = resolveCalleeChain(tag, bindings);
    if (
      chain &&
      chain.segments.length === 2 &&
      chain.segments[0] === "Bun" &&
      chain.segments[1] === "$"
    ) {
      isBunShell = true;
    }
  }
  if (!isBunShell) return undefined;
  const rawTemplate = stringLiteralValue(node.quasi);
  const program = rawTemplate ? safeShellProgram(rawTemplate) : undefined;
  return {
    kind: "shell",
    op: "Bun.$",
    verb: "run",
    ...(program ? { target: program } : {}),
  };
}

function extractAstSummary(code: string): {
  readonly actions: ReadonlyArray<CodeModeScriptAction>;
  readonly totalActions: number;
  readonly commentTitle: string | undefined;
} {
  if (code.length === 0 || code.length > MAX_AST_SOURCE_CHARS) {
    return { actions: [], totalActions: 0, commentTitle: undefined };
  }
  let parsed: ReturnType<typeof parseScriptSource>;
  try {
    parsed = parseScriptSource(code);
  } catch {
    return { actions: [], totalActions: 0, commentTitle: undefined };
  }

  const program = parsed.program as unknown as AstNode & { readonly body?: ReadonlyArray<AstNode> };
  const body = Array.isArray(program?.body) ? program.body : [];
  const firstNonImport = body.find(
    (stmt) => stmt.type !== "ImportDeclaration" && stmt.type !== "EmptyStatement",
  );
  const commentTitle = extractLeadingCommentTitle(
    parsed.comments,
    typeof firstNonImport?.start === "number" ? firstNonImport.start : undefined,
  );

  const bindings = new Map<string, Binding>();
  const actions: CodeModeScriptAction[] = [];
  const seenKeys = new Set<string>();
  let totalActions = 0;
  let visited = 0;

  const pushAction = (action: CodeModeScriptAction | undefined) => {
    if (!action) return;
    totalActions += 1;
    const key = actionKey(action);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    if (actions.length < MAX_SUMMARY_ACTIONS) {
      actions.push(action);
    }
  };

  const recordImport = (stmt: AstNode) => {
    const source =
      isAstNode(stmt.source) && typeof stmt.source.value === "string" ? stmt.source.value : "";
    const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
    const normalized = source.startsWith("node:") ? source.slice(5) : source;
    for (const spec of specifiers) {
      if (!isAstNode(spec)) continue;
      const localName =
        isAstNode(spec.local) && typeof spec.local.name === "string" ? spec.local.name : undefined;
      if (!localName) continue;
      if (normalized === "bun") {
        const imported =
          spec.type === "ImportSpecifier" &&
          isAstNode(spec.imported) &&
          typeof spec.imported.name === "string"
            ? spec.imported.name
            : undefined;
        if (imported === "$") bindings.set(localName, { kind: "shell_tag" });
      } else if (normalized === "fs" || normalized === "fs/promises") {
        if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
          bindings.set(localName, { kind: "fs" });
        } else if (
          spec.type === "ImportSpecifier" &&
          isAstNode(spec.imported) &&
          typeof spec.imported.name === "string"
        ) {
          const imported = spec.imported.name;
          if (FS_READ_METHODS.has(imported))
            bindings.set(localName, { kind: "fs_fn", verb: "read" });
          else if (FS_WRITE_METHODS.has(imported))
            bindings.set(localName, { kind: "fs_fn", verb: "write" });
        }
      } else if (normalized === "child_process") {
        if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
          bindings.set(localName, { kind: "child_process" });
        } else if (
          spec.type === "ImportSpecifier" &&
          isAstNode(spec.imported) &&
          typeof spec.imported.name === "string"
        ) {
          if (SHELL_DIRECT_CALLEES.has(spec.imported.name)) {
            bindings.set(localName, { kind: "shell_fn" });
          }
        }
      }
    }
  };

  const recordDeclarator = (decl: AstNode) => {
    const id = decl.id;
    const init = decl.init;
    if (!isAstNode(id) || !init) return;
    if (id.type === "Identifier" && typeof id.name === "string") {
      const binding = bindingFromInit(init, bindings);
      if (binding) bindings.set(id.name, binding);
      return;
    }
    if (id.type === "ObjectPattern" && Array.isArray(id.properties)) {
      const chain = resolveCalleeChain(init, bindings);
      if (!chain) return;
      for (const prop of id.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const propName =
          isAstNode(prop.key) && prop.key.type === "Identifier" && typeof prop.key.name === "string"
            ? prop.key.name
            : undefined;
        const localName =
          isAstNode(prop.value) &&
          prop.value.type === "Identifier" &&
          typeof prop.value.name === "string"
            ? prop.value.name
            : propName;
        if (propName && localName) {
          bindings.set(localName, { kind: "path", segments: [...chain.segments, propName] });
        }
      }
    }
  };

  const walk = (node: unknown, depth: number) => {
    if (depth > MAX_AST_DEPTH || visited >= MAX_AST_NODES) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    if (!isAstNode(node)) return;
    visited += 1;

    switch (node.type) {
      case "ImportDeclaration":
        recordImport(node);
        return;
      case "VariableDeclarator":
        recordDeclarator(node);
        break;
      case "CallExpression":
        pushAction(classifyCallExpression(node, bindings));
        break;
      case "TaggedTemplateExpression":
        pushAction(classifyTaggedTemplate(node, bindings));
        break;
      default:
        break;
    }

    for (const key of Object.keys(node)) {
      if (
        key === "type" ||
        key === "start" ||
        key === "end" ||
        key === "loc" ||
        key === "range" ||
        key === "typeAnnotation" ||
        key === "returnType" ||
        key === "typeParameters"
      ) {
        continue;
      }
      const value = node[key];
      if (value !== null && typeof value === "object") {
        walk(value, depth + 1);
      }
    }
  };

  walk(body, 0);
  return { actions, totalActions, commentTitle };
}

// Bounded LRU cache keyed by exact script source.
const astSummaryCache = new Map<
  string,
  {
    readonly actions: ReadonlyArray<CodeModeScriptAction>;
    readonly totalActions: number;
    readonly commentTitle: string | undefined;
  }
>();

function cachedAstSummary(code: string) {
  const existing = astSummaryCache.get(code);
  if (existing !== undefined) {
    // Refresh recency for LRU eviction.
    astSummaryCache.delete(code);
    astSummaryCache.set(code, existing);
    return existing;
  }
  const computed = extractAstSummary(code);
  if (astSummaryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = astSummaryCache.keys().next();
    if (oldest.done !== true) astSummaryCache.delete(oldest.value);
  }
  astSummaryCache.set(code, computed);
  return computed;
}

function extractExplicitRunCodeTitle(input: unknown): string | undefined {
  const record = asRecord(input);
  if (!record) return undefined;
  const nestedArgs = asRecord(record.arguments) ?? asRecord(record.args);
  return (
    nonEmptyTrimmed(record.title, MAX_TITLE_CHARS) ??
    nonEmptyTrimmed(record.toolSummary, MAX_TITLE_CHARS) ??
    nonEmptyTrimmed(nestedArgs?.title, MAX_TITLE_CHARS) ??
    nonEmptyTrimmed(nestedArgs?.toolSummary, MAX_TITLE_CHARS)
  );
}

function extractRunCodeSource(input: unknown): string | undefined {
  const record = asRecord(input);
  if (!record) return undefined;
  if (typeof record.code === "string") return record.code;
  const nestedArgs = asRecord(record.arguments) ?? asRecord(record.args);
  return typeof nestedArgs?.code === "string" ? nestedArgs.code : undefined;
}

/**
 * Computes a structured `CodeModeScriptSummary` for a `run_code` tool input using explicit title +
 * cached `oxc-parser` AST extraction + leading comment fallback.
 */
export function summarizeRunCodeInput(input: unknown): CodeModeScriptSummary | undefined {
  const explicit = extractExplicitRunCodeTitle(input);
  const code = extractRunCodeSource(input);
  if (explicit === undefined && (code === undefined || code.trim().length === 0)) {
    return undefined;
  }
  const ast =
    code !== undefined
      ? cachedAstSummary(code)
      : { actions: [], totalActions: 0, commentTitle: undefined };
  const title = explicit ?? ast.commentTitle;
  if (title === undefined && ast.actions.length === 0) return undefined;
  return {
    ...(title === undefined ? {} : { title }),
    ...(explicit !== undefined
      ? { explicitTitle: true }
      : title !== undefined
        ? { explicitTitle: false }
        : {}),
    actions: ast.actions,
    totalActions: ast.totalActions,
  };
}

export type CodeModeSummarySourceKind = "title" | "ast" | "comment" | "none";

export function codeModeSummarySourceKind(
  summary: CodeModeScriptSummary | undefined,
): CodeModeSummarySourceKind {
  if (!summary) return "none";
  if (summary.explicitTitle === true && summary.title) return "title";
  if (summary.actions.length > 0) return "ast";
  if (summary.title) return "comment";
  return "none";
}
