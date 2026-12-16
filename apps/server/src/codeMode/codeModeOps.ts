import type { OpAccess } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type { Tool } from "effect/ai";

import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";
import { MemoryToolkit, memorySaveDescription } from "../mcp/toolkits/memory/tools.ts";
import { MessageToolkit } from "../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../mcp/toolkits/pullRequests/tools.ts";
import { SkillsToolkit } from "../mcp/toolkits/skills/tools.ts";
import { SyncToolkit } from "../mcp/toolkits/sync/tools.ts";
import { ThemeToolkit } from "../mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../mcp/toolkits/worktree/tools.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";

/** Every built-in tool a code-mode op can run, by MCP name. */
export const CODE_MODE_BUILT_IN_TOOLS: Readonly<Record<string, Tool.Any>> = {
  ...AttachmentToolkit.tools,
  ...DeviceToolkit.tools,
  ...EnvironmentToolkit.tools,
  ...HtmlToolkit.tools,
  ...IssuesToolkit.tools,
  ...MemoryToolkit.tools,
  ...MessageToolkit.tools,
  ...OrchestratorToolkit.tools,
  ...PreviewToolkit.tools,
  ...PreviewControlsToolkit.tools,
  ...ProjectToolkit.tools,
  ...PullRequestsToolkit.tools,
  ...SkillsToolkit.tools,
  ...SyncToolkit.tools,
  ...ThemeToolkit.tools,
  ...ThreadToolkit.tools,
  ...WorktreeToolkit.tools,
};

export interface CodeModeOpRowInput {
  readonly op: string;
  readonly tool: string;
  readonly access: OpAccess;
  readonly directOnly?: true;
  readonly directEquivalent?: string;
  /** Arguments a split or multiplexer pins; the built-in run adds them, never the interpreter. */
  readonly fixed?: Readonly<Record<string, Schema.Json>>;
  /** Parameters the row hides without pinning them (a read split of a tool that writes when they are set). */
  readonly omit?: ReadonlyArray<string>;
  /** Overrides the derived docs schema when the tool's parameters are not a plain struct of those keys. */
  readonly docsSchema?: (parameters: Schema.Top) => Schema.Top;
  /** Result keys a script never needs (guidance for a model driving the tool directly). */
  readonly omitResult?: ReadonlyArray<string>;
  /** The typings' text when the tool's own says what this split pins or hides. */
  readonly description?: string;
}

export interface CodeModeOpRow {
  readonly op: string;
  readonly tool: string;
  readonly server: "onicode";
  readonly access: OpAccess;
  readonly directOnly: boolean;
  readonly directEquivalent?: string | undefined;
  readonly fixed?: Readonly<Record<string, Schema.Json>> | undefined;
  /** What `CodeModeDocs` types: the tool's parameters minus the fixed keys, decoded-side checks intact. */
  readonly docsSchema: Schema.Top;
  readonly omitResult?: ReadonlyArray<string> | undefined;
  readonly description?: string | undefined;
  /** What `CodeModeDocs` types as the result: the tool's success minus `omitResult`. */
  readonly docsResultSchema: Schema.Top;
}

type StructLike = Schema.Top & {
  readonly fields: Readonly<Record<string, Schema.Top>>;
  readonly mapFields: (
    f: (fields: Readonly<Record<string, Schema.Top>>) => Readonly<Record<string, Schema.Top>>,
  ) => Schema.Top;
};

const asStruct = (tool: string, schema: Schema.Top): StructLike => {
  const candidate = schema as Partial<StructLike>;
  if (typeof candidate.mapFields !== "function" || candidate.fields === undefined) {
    throw new Error(
      `Code mode row for ${tool} needs its own docsSchema: parameters are not a struct.`,
    );
  }
  return schema as StructLike;
};

const omitFields = (
  tool: string,
  schema: Schema.Top,
  keys: ReadonlyArray<string>,
  kind: "parameter" | "result key",
) => {
  if (keys.length === 0) return schema;
  const struct = asStruct(tool, schema);
  for (const key of keys) {
    if (!(key in struct.fields)) {
      throw new Error(`Code mode row for ${tool} names unknown ${kind} ${key}.`);
    }
  }
  return struct.mapFields(Struct.omit(keys));
};

/** The non-null member of a `Schema.NullOr` field, for a split that pins the other case. */
const withRequiredField = (field: string) => (parameters: Schema.Top) => {
  const struct = asStruct(field, parameters);
  const nullable = struct.fields[field] as Schema.Top & {
    readonly members?: ReadonlyArray<Schema.Top>;
  };
  const member = nullable.members?.find((schema) => schema.ast._tag !== "Null");
  if (member === undefined) throw new Error(`Field ${field} is not nullable.`);
  return struct.mapFields(Struct.assign({ [field]: member }));
};

const read = (
  op: string,
  tool: string,
  extra?: Partial<CodeModeOpRowInput>,
): CodeModeOpRowInput => ({ op, tool, access: "read", ...extra });
const write = (
  op: string,
  tool: string,
  extra?: Partial<CodeModeOpRowInput>,
): CodeModeOpRowInput => ({ op, tool, access: "write", ...extra });

const PREVIEW_SNAPSHOT_TEXT =
  "Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames. Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `oni.preview.evaluate` reads more.";

/** Parameters `oni_thread_configure` still accepts from older callers and ignores. */
const IGNORED_CONFIGURE_KEYS = ["revokeServerAllows", "clearScriptState"];

const ORGANIZE_ACTIONS = {
  pin: "pin",
  unpin: "unpin",
  snooze: "snooze",
  unsnooze: "unsnooze",
  settle: "settle",
  unsettle: "unsettle",
  archive: "archive",
  unarchive: "unarchive",
  markUnread: "mark_unread",
} as const;

/**
 * One row per MCP-toolkit op: access from the handler's kind (`reads*` read; `actsAsCaller`,
 * `startsThreads`, `writes*` write; `either` a row per side), plus the spec's splits.
 */
const ROW_INPUTS: ReadonlyArray<CodeModeOpRowInput> = [
  // Pull requests and CI
  write("oni.pullRequests.link", "link_pull_request"),
  write("oni.pullRequests.linkMany", "link_pull_requests"),
  write("oni.pullRequests.unlink", "unlink_pull_request"),
  write("oni.pullRequests.unlinkMany", "unlink_pull_requests"),
  read("oni.pullRequests.listLinked", "list_thread_pull_requests"),
  write("oni.pullRequests.watch", "watch_pull_request"),
  write("oni.pullRequests.unwatch", "unwatch_pull_request"),
  write("oni.pullRequests.writeGuides", "write_pull_request_guides"),
  read("oni.pullRequests.readGuide", "read_pull_request_guide"),
  read("oni.pullRequests.read", "pull_request_read"),
  read("oni.pullRequests.list", "pull_request_list"),
  write("oni.pullRequests.create", "pull_request_create"),
  write("oni.pullRequests.update", "pull_request_update"),
  write("oni.pullRequests.respond", "pull_request_respond"),
  write("oni.pullRequests.review", "pull_request_review"),
  write("oni.pullRequests.merge", "pull_request_merge"),
  read("oni.ci.logs", "ci_logs"),
  write("oni.ci.rerun", "ci_rerun"),
  // Issues
  read("oni.issues.list", "list_issues"),
  read("oni.issues.read", "read_issue"),
  write("oni.issues.create", "create_issue"),
  write("oni.issues.comment", "comment_on_issue"),
  write("oni.issues.setState", "set_issue_state"),
  write("oni.issues.link", "link_issue"),
  write("oni.issues.unlink", "unlink_issue"),
  read("oni.issues.listLinked", "list_thread_issues"),
  // Orchestration
  read("oni.orchestrator.capabilities", "orchestrator_capabilities"),
  write("oni.tasks.delegate", "delegate_task"),
  read("oni.tasks.status", "task_status", {
    fixed: { acknowledge: false },
    description:
      "Read one delegated task you started; its completion wakes you. `workState`: working, waiting_for_children, result_available. A finished turn with live child work is not done. `summary`: final result. Leaves it undelivered; `oni.tasks.acknowledge` marks it delivered.",
  }),
  write("oni.tasks.acknowledge", "task_status", {
    fixed: { acknowledge: true },
    description:
      "Read one delegated task's result, as `oni.tasks.status` does, and mark it delivered, so its completion does not wake you again.",
  }),
  write("oni.tasks.cancel", "task_cancel"),
  read("oni.tasks.backgroundWait", "oni_background_wait", { directOnly: true }),
  write("oni.workflows.stop", "oni_workflow_stop"),
  write("oni.workflows.submitOutput", "oni_submit_output"),
  write("oni.schedules.create", "schedule_task", {
    omit: ["scheduledTaskId"],
    description:
      "Create scheduled work from `prompt` and object `schedule`. A run waits for a busy turn; `sendMode=auto` steers it. `webhookUrl` comes only with public webhooks on (Settings → Connections; internet senders need them). Else the user copies the address from Settings → Scheduled tasks. Webhook request values in the prompt are untrusted. Pass a `scheduledTaskId` to `oni.schedules.update` to change or pause one.",
  }),
  write("oni.schedules.update", "schedule_task", {
    description:
      "Change a scheduled task by its `scheduledTaskId`: only the given fields change, and `enabled=false` pauses it. `schedule` is an object, not text.",
  }),
  read("oni.schedules.list", "list_scheduled_tasks"),
  write("oni.schedules.delete", "delete_scheduled_task"),
  write("oni.schedules.runNow", "run_scheduled_task_now"),
  write("oni.secrets.request", "request_secret", { directOnly: true }),
  // Threads
  write("oni.threads.createMany", "create_threads"),
  write("oni.threads.launch", "oni_thread_launch"),
  read("oni.threads.list", "oni_thread_list"),
  read("oni.threads.search", "oni_thread_search"),
  read("oni.threads.read", "oni_thread_read", {
    fixed: { acknowledge: false },
    description:
      "Read any thread by id. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId`, `textOffset=nextTextOffset`. Leaves a child's final result undelivered; `oni.threads.readAndAcknowledge` marks it delivered. `link` is the thread's link for a reply.",
  }),
  write("oni.threads.readAndAcknowledge", "oni_thread_read", {
    fixed: { acknowledge: true },
  }),
  write("oni.threads.rename", "oni_thread_update", {
    fixed: { action: "rename" },
    description:
      "Rename a thread to `title`. Omit `threadId` for this thread. Workspace and branch cannot change here.",
  }),
  write("oni.threads.regenerateTitle", "oni_thread_update", {
    fixed: { action: "regenerate_title" },
    omit: ["title"],
    description: "Regenerate a thread's title. Omit `threadId` for this thread.",
  }),
  write("oni.threads.send", "oni_thread_send"),
  write("oni.threads.sendAttachments", "oni_thread_send_attachments"),
  read("oni.threads.wait", "oni_thread_wait"),
  write("oni.threads.interrupt", "oni_thread_interrupt"),
  write("oni.threads.handoff", "oni_thread_handoff", { directOnly: true }),
  read("oni.threads.configuration", "oni_thread_configure", {
    omit: ["modelSelection", "accountRouting", "toolOverrides", ...IGNORED_CONFIGURE_KEYS],
    description:
      "Read a thread's provider, model, modes, and MCP server and skill switches. Omit `threadId` for this thread. `oni.threads.configure` changes them.",
  }),
  write("oni.threads.configure", "oni_thread_configure", {
    omit: IGNORED_CONFIGURE_KEYS,
    description:
      "Set a thread's provider, model, and options with `modelSelection`. `toolOverrides` switches servers by name at once; skills from its next session, and not while it works. Omit `threadId` for this thread. Permission modes stay. Values from `oni.orchestrator.capabilities`.",
  }),
  write("oni.threads.transfer.fork", "oni_thread_transfer", { fixed: { action: "fork" } }),
  write("oni.threads.transfer.mergeBack", "oni_thread_transfer", {
    fixed: { action: "merge_back" },
  }),
  read("oni.threads.transfer.status", "oni_thread_transfer", {
    fixed: { action: "status" },
    omit: ["sourcePoint", "targetThreadId", "title"],
  }),
  ...Object.entries(ORGANIZE_ACTIONS).map(([method, action]) =>
    write(`oni.threads.organize.${method}`, "oni_thread_organize", {
      fixed: { action },
      ...(action === "snooze" ? {} : { omit: ["snoozedUntil"] }),
    }),
  ),
  read("oni.pendingRequests.list", "oni_pending_request", {
    fixed: { action: "list" },
    omit: ["requestId", "answers"],
  }),
  read("oni.pendingRequests.read", "oni_pending_request", {
    fixed: { action: "read" },
    omit: ["answers"],
  }),
  write("oni.pendingRequests.respond", "oni_pending_request", {
    fixed: { action: "respond" },
  }),
  read("oni.queue.list", "oni_queue", {
    fixed: { action: "list" },
    omit: ["queuedRunId", "text", "beforeRunId", "targetRunId"],
  }),
  read("oni.queue.read", "oni_queue", {
    fixed: { action: "read" },
    omit: ["text", "beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.edit", "oni_queue", {
    fixed: { action: "edit" },
    omit: ["beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.cancel", "oni_queue", {
    fixed: { action: "cancel" },
    omit: ["text", "beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.reorder", "oni_queue", {
    fixed: { action: "reorder" },
    omit: ["text", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.promoteToSteer", "oni_queue", {
    fixed: { action: "promote_to_steer" },
    omit: ["text", "beforeRunId", "cursor", "limit"],
  }),
  // Attachments
  write("oni.attachments.prepareUpload", "oni_attachment_prepare_upload"),
  write("oni.attachments.discard", "oni_attachment_discard"),
  // Projects, environment, theme
  read("oni.projects.list", "oni_project_list"),
  read("oni.projects.read", "oni_project_read"),
  write("oni.projects.create", "oni_project_create"),
  write("oni.projects.update", "oni_project_update"),
  write("oni.projects.delete", "oni_project_delete"),
  write("oni.projects.clone", "oni_project_clone"),
  read("oni.environment.read", "oni_environment_read"),
  write("oni.environment.updatePreferences", "oni_environment_preferences_update"),
  read("oni.environment.links", "oni_environment_links"),
  write("oni.environment.link", "oni_environment_link", { directOnly: true }),
  write("oni.environment.unlink", "oni_environment_unlink"),
  read("oni.mcpServers.list", "oni_mcp_servers_read"),
  write("oni.mcpServers.set", "oni_mcp_server_update", {
    docsSchema: withRequiredField("server"),
    description:
      "Add or replace an MCP server this environment gives agents. Live full-access caller outside plan mode only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered: `clientId`, optional `clientSecret`, and optional `callbackPort` when its redirect is registered at a fixed localhost port, as Slack's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. `{ enabled }` alone switches an existing server. With `projectId`, that project only; there it switches the project's own server, else the environment's. `oni.mcpServers.remove` removes one.",
  }),
  write("oni.mcpServers.remove", "oni_mcp_server_update", {
    fixed: { server: null },
    description:
      "Remove an MCP server this environment gives agents, by `name`. Live full-access caller outside plan mode only. With `projectId`, the project's own server.",
  }),
  read("oni.instructions.read", "oni_instructions_read"),
  write("oni.instructions.propose", "oni_instructions_propose"),
  write("oni.mcpServers.trustRepository", "oni_mcp_repository_server_trust"),
  read("oni.skills.list", "oni_skills_list"),
  read("oni.skills.read", "oni_skill_read"),
  read("oni.skills.search", "oni_skill_search"),
  write("oni.skills.install", "oni_skill_install"),
  write("oni.skills.update", "oni_skill_update"),
  write("oni.skills.remove", "oni_skill_delete"),
  write("oni.skills.import", "oni_skill_import"),
  write("oni.skills.setEnabled", "oni_skill_set_enabled"),
  read("oni.plugins.list", "oni_plugins_read", {
    omit: ["rescan"],
    description:
      "List the plugins installed here (skills, commands, agents, hooks, MCP servers and rules Onicode gives every agent), or one by `id`. `native`: plugins Claude Code, Codex, Antigravity or Cursor installed themselves, and whether Onicode imported them. `oni.plugins.rescan` looks for new ones first.",
  }),
  write("oni.plugins.rescan", "oni_plugins_read", {
    fixed: { rescan: true },
    description:
      "Look again for plugins Claude Code, Codex, Antigravity or Cursor installed themselves, import new ones as Onicode does at start, then list them as `oni.plugins.list` does. Live full-access caller outside plan mode only.",
  }),
  write("oni.plugins.install", "oni_plugin_install"),
  write("oni.plugins.update", "oni_plugin_update"),
  write("oni.plugins.uninstall", "oni_plugin_uninstall"),
  read("oni.theme.read", "oni_theme_read"),
  write("oni.theme.set", "oni_theme_set"),
  // Profile sync (read-only inspection + reconcile trigger; never approvals or membership writes)
  read("oni.sync.status", "sync_status"),
  read("oni.sync.members", "sync_members"),
  read("oni.sync.pendingApprovals", "sync_pending_approvals"),
  write("oni.sync.reconcile", "sync_reconcile"),
  // Memory
  read("oni.memory.read", "oni_memory_read"),
  read("oni.memory.search", "oni_memory_search"),
  write("oni.memory.save", "oni_memory_save", {
    description: memorySaveDescription("`oni.instructions.propose`"),
  }),
  write("oni.memory.update", "oni_memory_update"),
  write("oni.memory.delete", "oni_memory_delete"),
  // Worktrees
  read("oni.worktrees.list", "oni_worktree_list"),
  read("oni.worktrees.status", "oni_worktree_status"),
  write("oni.worktrees.handoff", "oni_worktree_handoff", { directOnly: true }),
  // Preview
  read("oni.preview.list", "oni_preview_list"),
  write("oni.preview.close", "oni_preview_close"),
  read("oni.preview.status", "preview_status"),
  write("oni.preview.open", "preview_open"),
  write("oni.preview.navigate", "preview_navigate"),
  write("oni.preview.dialog", "preview_dialog"),
  write("oni.preview.resize", "preview_resize"),
  write("oni.preview.setAppearance", "preview_set_appearance"),
  read("oni.preview.snapshot", "preview_snapshot", {
    fixed: { save: false },
    description: `${PREVIEW_SNAPSHOT_TEXT} \`oni.preview.saveSnapshot\` also saves the screenshot as a file.`,
  }),
  write("oni.preview.saveSnapshot", "preview_snapshot", {
    fixed: { save: true },
    description: `${PREVIEW_SNAPSHOT_TEXT} Also saves the screenshot to \`screenshotPath\`; \`![alt](screenshotPath)\` in a reply shows it to the user.`,
  }),
  write("oni.preview.act", "preview_act"),
  write("oni.preview.evaluate", "preview_evaluate"),
  read("oni.preview.waitFor", "preview_wait_for"),
  write("oni.preview.startRecording", "preview_recording_start"),
  write("oni.preview.stopRecording", "preview_recording_stop"),
  // HTML and messages
  read("oni.html.preview", "html_preview"),
  write("oni.html.render", "html_render"),
  write("oni.messages.sendToUser", "send_to_user", { directOnly: true }),
];

/** The JSON side of a docs schema: what the script passes and what the built-in handle accepts. */
const opInputSchema = (docsSchema: Schema.Top): Schema.Top =>
  Schema.toEncoded(Schema.toCodecJson(docsSchema));

const buildRow = (input: CodeModeOpRowInput): CodeModeOpRow => {
  const tool = CODE_MODE_BUILT_IN_TOOLS[input.tool];
  if (tool === undefined)
    throw new Error(`Code mode op ${input.op} names unknown tool ${input.tool}.`);
  const parameters = tool.parametersSchema as Schema.Top;
  const hidden = [...Object.keys(input.fixed ?? {}), ...(input.omit ?? [])];
  const base = input.docsSchema === undefined ? parameters : input.docsSchema(parameters);
  return {
    op: input.op,
    tool: input.tool,
    server: "onicode",
    access: input.access,
    directOnly: input.directOnly === true,
    ...(input.directEquivalent === undefined ? {} : { directEquivalent: input.directEquivalent }),
    ...(input.fixed === undefined ? {} : { fixed: input.fixed }),
    docsSchema: omitFields(input.tool, base, hidden, "parameter"),
    ...(input.omitResult === undefined ? {} : { omitResult: input.omitResult }),
    ...(input.description === undefined ? {} : { description: input.description }),
    docsResultSchema: omitFields(
      input.tool,
      tool.successSchema as Schema.Top,
      input.omitResult ?? [],
      "result key",
    ),
  };
};

export const CODE_MODE_OP_ROWS: ReadonlyArray<CodeModeOpRow> = ROW_INPUTS.map(buildRow);

export const CODE_MODE_OP_ROW_METAS: ReadonlyArray<OpMeta> = CODE_MODE_OP_ROWS.map((row) => ({
  op: row.op,
  tool: row.tool,
  server: row.server,
  access: row.access,
  directOnly: row.directOnly,
  ...(row.directEquivalent === undefined ? {} : { directEquivalent: row.directEquivalent }),
  inputSchema: opInputSchema(row.docsSchema),
}));

/**
 * Onicode MCP names with no code-mode op. Legacy aliases and presentation ids are not registered
 * tools; the rest cannot run inside a script.
 */
export const CODE_MODE_NOT_IN_CODE_MODE: Readonly<Record<string, string>> = {
  run_code: "never runs itself",
  oni_workflow: "hidden from thread sessions",
  oni_thread_force_stop: "hidden from thread sessions",
  oni_thread_group: "feature-gated direct tool; hidden while thread groups are off",
  oni_thread_import: "only a linked environment calls it",
  oni_instructions_peer: "only a linked environment calls it",
  oni_plugin_peer: "only a linked environment calls it",
  update_scheduled_task: "legacy alias of schedule_task",
  oni_thread_start: "legacy alias of oni_thread_launch",
  preview_click: "presentation id of preview_act",
  preview_press: "presentation id of preview_act",
  preview_type: "presentation id of preview_act",
  preview_hover: "presentation id of preview_act",
  preview_select: "presentation id of preview_act",
  preview_drag: "presentation id of preview_act",
  preview_upload: "presentation id of preview_act",
  preview_scroll: "presentation id of preview_act",
  oni_queue_list: "presentation id of oni_queue",
  oni_queue_read: "presentation id of oni_queue",
  oni_queue_edit: "presentation id of oni_queue",
  oni_queue_cancel: "presentation id of oni_queue",
  oni_queue_reorder: "presentation id of oni_queue",
  oni_queue_promote_to_steer: "presentation id of oni_queue",
  oni_pending_request_list: "presentation id of oni_pending_request",
  oni_pending_request_read: "presentation id of oni_pending_request",
  oni_pending_request_respond: "presentation id of oni_pending_request",
  oni_thread_configuration: "presentation id of oni_thread_configure",
  oni_thread_fork: "presentation id of oni_thread_transfer",
  oni_thread_merge_back: "presentation id of oni_thread_transfer",
  oni_thread_transfers: "presentation id of oni_thread_transfer",
};
