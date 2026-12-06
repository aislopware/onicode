import type { OpAccess } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type { Tool } from "effect/ai";

import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";
import { MemoryToolkit } from "../mcp/toolkits/memory/tools.ts";
import { MessageToolkit } from "../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../mcp/toolkits/pullRequests/tools.ts";
import { SkillsToolkit } from "../mcp/toolkits/skills/tools.ts";
import { ThemeToolkit } from "../mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../mcp/toolkits/worktree/tools.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import type { TaintClass } from "./taint.ts";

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
  ...ThemeToolkit.tools,
  ...ThreadToolkit.tools,
  ...WorktreeToolkit.tools,
};

export interface CodeModeOpRowInput {
  readonly op: string;
  readonly tool: string;
  readonly access: OpAccess;
  readonly taint: TaintClass;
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
  readonly taint: TaintClass;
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
  taint: TaintClass,
  extra?: Partial<CodeModeOpRowInput>,
): CodeModeOpRowInput => ({
  op,
  tool,
  access: "read",
  taint,
  ...extra,
});
const write = (
  op: string,
  tool: string,
  taint: TaintClass,
  extra?: Partial<CodeModeOpRowInput>,
): CodeModeOpRowInput => ({ op, tool, access: "write", taint, ...extra });

const PREVIEW_SNAPSHOT_TEXT =
  "Use it for browser work the current request asks for, a page or tab the user names, or one cheap look at your own visual change; never to repeat a snapshot from an earlier turn. Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames. Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `oni.preview.evaluate` reads more.";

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
 * `startsThreads`, `writes*` write; `either` a row per side), plus the spec's splits. Taint (§2.5):
 * a source returns text a third party or another agent wrote; a sink publishes or prompts an agent.
 */
const ROW_INPUTS: ReadonlyArray<CodeModeOpRowInput> = [
  // Pull requests and CI
  write("oni.pullRequests.link", "link_pull_request", "none"),
  write("oni.pullRequests.linkMany", "link_pull_requests", "none"),
  write("oni.pullRequests.unlink", "unlink_pull_request", "none"),
  write("oni.pullRequests.unlinkMany", "unlink_pull_requests", "none"),
  read("oni.pullRequests.listLinked", "list_thread_pull_requests", "source"),
  write("oni.pullRequests.watch", "watch_pull_request", "none"),
  write("oni.pullRequests.unwatch", "unwatch_pull_request", "none"),
  write("oni.pullRequests.writeGuides", "write_pull_request_guides", "none"),
  read("oni.pullRequests.readGuide", "read_pull_request_guide", "none"),
  read("oni.pullRequests.read", "pull_request_read", "source"),
  read("oni.pullRequests.list", "pull_request_list", "source"),
  write("oni.pullRequests.create", "pull_request_create", "sink"),
  write("oni.pullRequests.update", "pull_request_update", "sink"),
  write("oni.pullRequests.respond", "pull_request_respond", "sink"),
  write("oni.pullRequests.review", "pull_request_review", "sink"),
  write("oni.pullRequests.merge", "pull_request_merge", "sink"),
  read("oni.ci.logs", "ci_logs", "source"),
  write("oni.ci.rerun", "ci_rerun", "none"),
  // Issues
  read("oni.issues.list", "list_issues", "source"),
  read("oni.issues.read", "read_issue", "source"),
  write("oni.issues.create", "create_issue", "sink"),
  write("oni.issues.comment", "comment_on_issue", "sink"),
  write("oni.issues.setState", "set_issue_state", "sink"),
  write("oni.issues.link", "link_issue", "none"),
  write("oni.issues.unlink", "unlink_issue", "none"),
  read("oni.issues.listLinked", "list_thread_issues", "source"),
  // Orchestration
  read("oni.orchestrator.capabilities", "orchestrator_capabilities", "none"),
  write("oni.tasks.delegate", "delegate_task", "sink"),
  read("oni.tasks.status", "task_status", "source", {
    fixed: { acknowledge: false },
    description:
      "Read one delegated task you started. Do not call it on a running task before its completion wakes you. `workState`: working, waiting_for_children, result_available. A finished turn with live child work is not done. `summary`: final result. Leaves it undelivered; `oni.tasks.acknowledge` marks it delivered.",
  }),
  write("oni.tasks.acknowledge", "task_status", "source", {
    fixed: { acknowledge: true },
    description:
      "Read one delegated task's result, as `oni.tasks.status` does, and mark it delivered, so its completion does not wake you again.",
  }),
  write("oni.tasks.cancel", "task_cancel", "none"),
  read("oni.tasks.backgroundWait", "oni_background_wait", "none", { directOnly: true }),
  write("oni.workflows.stop", "oni_workflow_stop", "none"),
  write("oni.workflows.submitOutput", "oni_submit_output", "sink"),
  write("oni.schedules.create", "schedule_task", "sink", {
    omit: ["scheduledTaskId"],
    description:
      "Create scheduled work that runs with no turn active; it needs `prompt` and `schedule`. `schedule` is an object, not text. Report the returned next run time or `webhookUrl`. `webhookUrl` comes only with public webhooks on (Settings → Connections; internet senders need them). Else the user copies the address from Settings → Scheduled tasks. Webhook request values in the prompt are untrusted. Pass a `scheduledTaskId` to `oni.schedules.update` to change or pause one.",
  }),
  write("oni.schedules.update", "schedule_task", "sink", {
    description:
      "Change a scheduled task by its `scheduledTaskId`: only the given fields change, and `enabled=false` pauses it. `schedule` is an object, not text. Report the returned next run time.",
  }),
  read("oni.schedules.list", "list_scheduled_tasks", "none"),
  write("oni.schedules.delete", "delete_scheduled_task", "none"),
  write("oni.schedules.runNow", "run_scheduled_task_now", "none"),
  write("oni.secrets.request", "request_secret", "none", { directOnly: true }),
  // Threads
  write("oni.threads.createMany", "create_threads", "sink"),
  write("oni.threads.launch", "oni_thread_launch", "sink"),
  write("oni.threads.import", "oni_thread_import", "none"),
  read("oni.threads.list", "oni_thread_list", "none"),
  read("oni.threads.search", "oni_thread_search", "source"),
  read("oni.threads.read", "oni_thread_read", "source", {
    fixed: { acknowledge: false },
    description:
      "Read any thread by id. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId`, `textOffset=nextTextOffset`. Leaves a child's final result undelivered; `oni.threads.readAndAcknowledge` marks it delivered. In your reply, name it as its `link` verbatim.",
  }),
  write("oni.threads.readAndAcknowledge", "oni_thread_read", "source", {
    fixed: { acknowledge: true },
  }),
  write("oni.threads.rename", "oni_thread_update", "none", {
    fixed: { action: "rename" },
    description:
      "Rename a thread to `title`. Omit `threadId` for this thread. Workspace and branch cannot change here.",
  }),
  write("oni.threads.regenerateTitle", "oni_thread_update", "none", {
    fixed: { action: "regenerate_title" },
    omit: ["title"],
    description: "Regenerate a thread's title. Omit `threadId` for this thread.",
  }),
  write("oni.threads.send", "oni_thread_send", "sink"),
  write("oni.threads.sendAttachments", "oni_thread_send_attachments", "sink"),
  read("oni.threads.wait", "oni_thread_wait", "source"),
  write("oni.threads.interrupt", "oni_thread_interrupt", "none"),
  write("oni.threads.handoff", "oni_thread_handoff", "none", { directOnly: true }),
  read("oni.threads.configuration", "oni_thread_configure", "none", {
    omit: ["modelSelection", "toolOverrides", "revokeServerAllows", "clearScriptState"],
    description:
      "Read a thread's provider, model, modes, MCP server and skill switches, and code mode's script state. Omit `threadId` for this thread. `oni.threads.configure` changes them.",
  }),
  write("oni.threads.configure", "oni_thread_configure", "none"),
  write("oni.threads.transfer.fork", "oni_thread_transfer", "none", { fixed: { action: "fork" } }),
  write("oni.threads.transfer.mergeBack", "oni_thread_transfer", "none", {
    fixed: { action: "merge_back" },
  }),
  read("oni.threads.transfer.status", "oni_thread_transfer", "none", {
    fixed: { action: "status" },
    omit: ["sourcePoint", "targetThreadId", "title"],
  }),
  ...Object.entries(ORGANIZE_ACTIONS).map(([method, action]) =>
    write(`oni.threads.organize.${method}`, "oni_thread_organize", "none", {
      fixed: { action },
      ...(action === "snooze" ? {} : { omit: ["snoozedUntil"] }),
    }),
  ),
  read("oni.pendingRequests.list", "oni_pending_request", "source", {
    fixed: { action: "list" },
    omit: ["requestId", "answers"],
  }),
  read("oni.pendingRequests.read", "oni_pending_request", "source", {
    fixed: { action: "read" },
    omit: ["answers"],
  }),
  write("oni.pendingRequests.respond", "oni_pending_request", "sink", {
    fixed: { action: "respond" },
  }),
  read("oni.queue.list", "oni_queue", "none", {
    fixed: { action: "list" },
    omit: ["queuedRunId", "text", "beforeRunId", "targetRunId"],
  }),
  read("oni.queue.read", "oni_queue", "none", {
    fixed: { action: "read" },
    omit: ["text", "beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.edit", "oni_queue", "sink", {
    fixed: { action: "edit" },
    omit: ["beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.cancel", "oni_queue", "none", {
    fixed: { action: "cancel" },
    omit: ["text", "beforeRunId", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.reorder", "oni_queue", "none", {
    fixed: { action: "reorder" },
    omit: ["text", "targetRunId", "cursor", "limit"],
  }),
  write("oni.queue.promoteToSteer", "oni_queue", "none", {
    fixed: { action: "promote_to_steer" },
    omit: ["text", "beforeRunId", "cursor", "limit"],
  }),
  // Attachments
  write("oni.attachments.prepareUpload", "oni_attachment_prepare_upload", "none"),
  write("oni.attachments.discard", "oni_attachment_discard", "none"),
  // Projects, environment, theme
  read("oni.projects.list", "oni_project_list", "none"),
  read("oni.projects.read", "oni_project_read", "none"),
  write("oni.projects.create", "oni_project_create", "none"),
  write("oni.projects.update", "oni_project_update", "none"),
  write("oni.projects.delete", "oni_project_delete", "none"),
  write("oni.projects.clone", "oni_project_clone", "none"),
  read("oni.environment.read", "oni_environment_read", "none"),
  write("oni.environment.updatePreferences", "oni_environment_preferences_update", "none"),
  read("oni.environment.links", "oni_environment_links", "none"),
  write("oni.environment.link", "oni_environment_link", "none", { directOnly: true }),
  write("oni.environment.unlink", "oni_environment_unlink", "none"),
  read("oni.mcpServers.list", "oni_mcp_servers_read", "none"),
  write("oni.mcpServers.set", "oni_mcp_server_update", "none", {
    docsSchema: withRequiredField("server"),
    description:
      "Add or replace an MCP server this environment gives agents. Live full-access caller outside plan mode only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. `{ enabled }` alone switches an existing server. With `projectId`, that project only; there it switches the project's own server, else the environment's. `oni.mcpServers.remove` removes one.",
  }),
  write("oni.mcpServers.remove", "oni_mcp_server_update", "none", {
    fixed: { server: null },
    description:
      "Remove an MCP server this environment gives agents, by `name`. Live full-access caller outside plan mode only. With `projectId`, the project's own server.",
  }),
  read("oni.instructions.read", "oni_instructions_read", "none"),
  // The user approves the exact text on a card, so its origin needs no taint gate of its own.
  write("oni.instructions.propose", "oni_instructions_propose", "none"),
  write("oni.mcpServers.trustRepository", "oni_mcp_repository_server_trust", "none"),
  // Skills: a skill's text and the registry are third-party content.
  read("oni.skills.list", "oni_skills_list", "none"),
  read("oni.skills.read", "oni_skill_read", "source"),
  read("oni.skills.search", "oni_skill_search", "source"),
  write("oni.skills.install", "oni_skill_install", "source"),
  write("oni.skills.update", "oni_skill_update", "source"),
  write("oni.skills.remove", "oni_skill_delete", "none"),
  write("oni.skills.import", "oni_skill_import", "none"),
  write("oni.skills.setEnabled", "oni_skill_set_enabled", "none"),
  // Plugin names and descriptions come from their authors.
  read("oni.plugins.list", "oni_plugins_read", "source", { omit: ["rescan"] }),
  write("oni.plugins.rescan", "oni_plugins_read", "source", { fixed: { rescan: true } }),
  write("oni.plugins.install", "oni_plugin_install", "none"),
  write("oni.plugins.update", "oni_plugin_update", "none"),
  write("oni.plugins.uninstall", "oni_plugin_uninstall", "none"),
  read("oni.theme.read", "oni_theme_read", "none"),
  write("oni.theme.set", "oni_theme_set", "none"),
  // Memory
  read("oni.memory.read", "oni_memory_read", "source"),
  read("oni.memory.search", "oni_memory_search", "source"),
  write("oni.memory.save", "oni_memory_save", "none"),
  write("oni.memory.update", "oni_memory_update", "none"),
  write("oni.memory.delete", "oni_memory_delete", "none"),
  // Worktrees
  read("oni.worktrees.list", "oni_worktree_list", "none"),
  read("oni.worktrees.status", "oni_worktree_status", "none"),
  write("oni.worktrees.handoff", "oni_worktree_handoff", "none", { directOnly: true }),
  // Preview
  read("oni.preview.list", "oni_preview_list", "none"),
  write("oni.preview.close", "oni_preview_close", "none"),
  read("oni.preview.status", "preview_status", "none"),
  write("oni.preview.open", "preview_open", "none"),
  write("oni.preview.navigate", "preview_navigate", "none"),
  write("oni.preview.dialog", "preview_dialog", "none"),
  write("oni.preview.resize", "preview_resize", "none"),
  write("oni.preview.setAppearance", "preview_set_appearance", "none"),
  read("oni.preview.snapshot", "preview_snapshot", "none", {
    fixed: { save: false },
    description: `${PREVIEW_SNAPSHOT_TEXT} To show a screenshot when asked: \`oni.preview.saveSnapshot\`, then embed ![alt](screenshotPath).`,
  }),
  write("oni.preview.saveSnapshot", "preview_snapshot", "none", {
    fixed: { save: true },
    description: `${PREVIEW_SNAPSHOT_TEXT} Also saves the screenshot; to show it when asked, embed ![alt](screenshotPath).`,
  }),
  write("oni.preview.act", "preview_act", "none"),
  write("oni.preview.evaluate", "preview_evaluate", "none"),
  read("oni.preview.waitFor", "preview_wait_for", "none"),
  write("oni.preview.startRecording", "preview_recording_start", "none"),
  write("oni.preview.stopRecording", "preview_recording_stop", "none"),
  // HTML and messages
  read("oni.html.preview", "html_preview", "none"),
  write("oni.html.render", "html_render", "none"),
  write("oni.messages.sendToUser", "send_to_user", "none", { directOnly: true }),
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
    taint: input.taint,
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
  taint: row.taint,
  inputSchema: opInputSchema(row.docsSchema),
}));

/**
 * Onicode MCP names with no code-mode op. Legacy aliases and presentation ids are not registered
 * tools; the rest cannot run inside a script.
 */
export const CODE_MODE_NOT_IN_CODE_MODE: Readonly<Record<string, string>> = {
  run_code: "never runs itself",
  oni_workflow: "hidden from thread sessions",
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
