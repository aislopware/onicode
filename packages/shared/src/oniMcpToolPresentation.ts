export type OniMcpToolLogo = "onicode";

export interface OniMcpToolPresentation {
  readonly displayName: string;
  readonly logo: OniMcpToolLogo;
}

export type OniMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "output-submit"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "memory-save"
  | "memory-update"
  | "memory-delete"
  | "memory-read"
  | "memory-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "sync-status"
  | "sync-members"
  | "sync-pending-approvals"
  | "sync-reconcile"
  | "instructions-read"
  | "instructions-propose"
  | "theme-read"
  | "theme-set"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "plugin-list"
  | "plugin-install"
  | "plugin-update"
  | "plugin-uninstall"
  | "skill-list"
  | "skill-read"
  | "skill-search"
  | "skill-install"
  | "skill-update"
  | "skill-delete"
  | "skill-import"
  | "skill-switch"
  | "mcp-repository-trust"
  | "mcp-repository-untrust"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "run-code";

export interface OniMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "onicode" | "browser" | "device" | "pull-request";
  readonly summaryAction: OniMcpToolSummaryAction;
}

function tool(
  labels: OniMcpToolDefinition["labels"],
  summaryAction: OniMcpToolSummaryAction,
  icon: OniMcpToolDefinition["icon"] = "onicode",
  displayName = `${labels[0]} ${labels[3]}`,
): OniMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Older Codex threads' history names "onicode-direct"; agy names the server from Onicode's profile
// plugin "onicode_onicode".
const ONICODE_MCP_SERVER_ALIASES = new Set([
  "onicode",
  "oni_code",
  "onicode-direct",
  "onicode_direct",
  "oni_code_direct",
  "onicode_onicode",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

// `sha256: null` removes the trusted copy, so that call reads as a removal.
const MCP_REPOSITORY_SERVER_UNTRUST = tool(
  ["Remove", "Removing", "Removed", "a trusted project MCP server"],
  "mcp-repository-untrust",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const ONICODE_MCP_TOOL_DEFINITIONS = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "Onicode threads"], "thread-create"),
  oni_thread_start: tool(["Start", "Starting", "Started", "an Onicode thread"], "thread-create"),
  oni_thread_list: tool(["List", "Listing", "Listed", "Onicode threads"], "thread-list"),
  oni_thread_read: tool(["Read", "Reading", "Read", "an Onicode thread"], "thread-read"),
  oni_thread_send: tool(["Send", "Sending", "Sent", "to an Onicode thread"], "thread-send"),
  oni_thread_wait: tool(["Wait", "Waiting", "Waited", "for an Onicode thread"], "thread-wait"),
  oni_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  oni_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  oni_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "an Onicode thread"],
    "thread-interrupt",
  ),
  oni_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "an Onicode thread"],
    "thread-interrupt",
  ),
  oni_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  oni_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  oni_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  oni_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  oni_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  oni_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "output-submit"),
  oni_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  oni_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  oni_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  oni_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  oni_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  oni_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  oni_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  oni_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  oni_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  oni_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  oni_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  oni_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  oni_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  oni_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  oni_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  oni_memory_save: tool(["Save", "Saving", "Saved", "a memory note"], "memory-save"),
  oni_memory_update: tool(["Update", "Updating", "Updated", "a memory note"], "memory-update"),
  oni_memory_delete: tool(["Delete", "Deleting", "Deleted", "a memory note"], "memory-delete"),
  oni_memory_read: tool(["Read", "Reading", "Read", "memory notes"], "memory-read"),
  oni_memory_search: tool(["Search", "Searching", "Searched", "memory"], "memory-search"),
  oni_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  oni_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  oni_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  oni_thread_update: tool(
    ["Update", "Updating", "Updated", "Onicode thread metadata"],
    "thread-update",
  ),
  oni_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  oni_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  oni_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  oni_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  oni_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  oni_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  oni_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  oni_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  oni_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  sync_status: tool(["Read", "Reading", "Read", "profile sync status"], "sync-status"),
  sync_members: tool(["List", "Listing", "Listed", "synced machines"], "sync-members"),
  sync_pending_approvals: tool(
    ["List", "Listing", "Listed", "pending sync approvals"],
    "sync-pending-approvals",
  ),
  sync_reconcile: tool(
    ["Reconcile", "Reconciling", "Reconciled", "profile sync"],
    "sync-reconcile",
  ),
  oni_instructions_read: tool(
    ["Read", "Reading", "Read", "your instructions"],
    "instructions-read",
  ),
  oni_instructions_propose: tool(
    ["Propose", "Proposing", "Proposed", "an instructions change"],
    "instructions-propose",
  ),
  oni_instructions_peer: tool(
    ["Update", "Updating", "Updated", "instructions from another environment"],
    "instructions-propose",
  ),
  oni_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  oni_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  oni_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  oni_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  oni_plugins_read: tool(["List", "Listing", "Listed", "plugins"], "plugin-list"),
  oni_plugin_install: tool(["Install", "Installing", "Installed", "a plugin"], "plugin-install"),
  oni_plugin_update: tool(["Update", "Updating", "Updated", "a plugin"], "plugin-update"),
  oni_plugin_uninstall: tool(
    ["Uninstall", "Uninstalling", "Uninstalled", "a plugin"],
    "plugin-uninstall",
  ),
  oni_plugin_peer: tool(
    ["Manage", "Managing", "Managed", "a plugin from another environment"],
    "plugin-update",
  ),
  oni_mcp_repository_server_trust: tool(
    ["Trust", "Trusting", "Trusted", "a project MCP server"],
    "mcp-repository-trust",
  ),
  oni_skills_list: tool(["List", "Listing", "Listed", "skills"], "skill-list"),
  oni_skill_read: tool(["Read", "Reading", "Read", "a skill"], "skill-read"),
  oni_skill_search: tool(["Search", "Searching", "Searched", "skills"], "skill-search"),
  oni_skill_install: tool(["Install", "Installing", "Installed", "skills"], "skill-install"),
  oni_skill_update: tool(["Update", "Updating", "Updated", "a skill"], "skill-update"),
  oni_skill_delete: tool(["Delete", "Deleting", "Deleted", "a skill"], "skill-delete"),
  oni_skill_import: tool(["Import", "Importing", "Imported", "a skill"], "skill-import"),
  oni_skill_set_enabled: tool(["Switch", "Switching", "Switched", "a skill"], "skill-switch"),
  oni_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  oni_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  oni_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  oni_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  oni_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  oni_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  oni_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  oni_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  oni_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  oni_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  oni_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  run_code: tool(["Run", "Running", "Ran", "a script"], "run-code"),
} satisfies Record<string, OniMcpToolDefinition>;

/** Every Onicode MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type OniMcpToolId = keyof typeof ONICODE_MCP_TOOL_DEFINITIONS;

const ONICODE_MCP_TOOLS: Readonly<Record<string, OniMcpToolDefinition>> =
  ONICODE_MCP_TOOL_DEFINITIONS;

export const ONICODE_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(ONICODE_MCP_TOOLS));

// Keep in sync with the toolkits' Tool.Readonly annotations; ClaudeAdapter.test.ts checks this.
export const ONICODE_READ_ONLY_MCP_TOOL_NAMES: ReadonlyArray<string> = [
  "orchestrator_capabilities",
  "list_scheduled_tasks",
  "oni_background_wait",
  "oni_thread_list",
  "oni_thread_wait",
  "oni_worktree_status",
  "oni_worktree_list",
  "oni_project_list",
  "oni_project_read",
  "oni_thread_search",
  "oni_memory_read",
  "oni_memory_search",
  "oni_preview_list",
  "oni_environment_read",
  "oni_environment_links",
  "sync_status",
  "sync_members",
  "sync_pending_approvals",
  "oni_mcp_servers_read",
  "oni_instructions_read",
  "oni_skills_list",
  "oni_skill_read",
  "oni_skill_search",
  "oni_theme_read",
  "html_preview",
  "html_render",
  "send_to_user",
  "oni_submit_output",
];

const ONICODE_NAMESPACE_PREFIXES = [
  "onicode-direct",
  "onicode_direct",
  "oni_code_direct",
  "onicode_onicode",
  "onicode",
  "oni_code",
] as const;

function normalizeOniMcpToolLabel(value: string): string {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  for (const suffix of ["completed", "complete"] as const) {
    if (lower.endsWith(suffix) && trimmed.length > suffix.length) {
      const before = trimmed.charAt(trimmed.length - suffix.length - 1);
      if (/\s/.test(before)) {
        return trimmed.slice(0, trimmed.length - suffix.length).trimEnd();
      }
    }
  }
  return trimmed;
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveOniMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseOniMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseOniMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

function parseNamespaceToolName(label: string): string | null {
  const lower = label.toLowerCase();
  for (const prefix of ONICODE_NAMESPACE_PREFIXES) {
    if (!lower.startsWith(prefix) || label.length <= prefix.length) continue;
    const afterPrefix = label.slice(prefix.length);
    const firstChar = afterPrefix.charAt(0);
    if (firstChar === "." || firstChar === ":" || firstChar === "/") {
      const tool = afterPrefix.slice(1);
      if (tool.length > 0) return tool;
      continue;
    }
    const trimmedAfter = afterPrefix.trimStart();
    if (trimmedAfter.startsWith("·")) {
      const tool = trimmedAfter.slice(1).trimStart();
      if (tool.length > 0) return tool;
    }
  }
  return null;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseOniMcpToolName(value: string): string | null {
  const label = normalizeOniMcpToolLabel(value);
  if (label.length > 5 && label.slice(0, 5).toLowerCase() === "mcp__") {
    const rest = label.slice(5);
    const sepIndex = rest.indexOf("__");
    if (sepIndex > 0 && sepIndex + 2 < rest.length) {
      const server = rest.slice(0, sepIndex);
      const tool = rest.slice(sepIndex + 2);
      return ONICODE_MCP_SERVER_ALIASES.has(server.toLowerCase()) ? tool : null;
    }
  }

  const namespacedTool = parseNamespaceToolName(label);
  if (namespacedTool !== null) {
    return namespacedTool;
  }

  const prefixed =
    /^(?:mcp[-_]{1,2})?(?:onicode(?:_onicode)?|oni[-_ ]code)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(
      label,
    );
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(ONICODE_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^onicode-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(ONICODE_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function isOniMcpServerName(server: string): boolean {
  return ONICODE_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

export function resolveOniMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveOniMcpToolName(toolName);
  return name !== null && Object.hasOwn(ONICODE_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  oni_queue: (action) => `oni_queue_${action}`,
  oni_pending_request: (action) => `oni_pending_request_${action}`,
  oni_thread_transfer: (action) =>
    ({
      fork: "oni_thread_fork",
      merge_back: "oni_thread_merge_back",
      status: "oni_thread_transfers",
    })[action],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveOniMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): OniMcpToolDefinition | null {
  const name = toolName == null ? null : resolveOniMcpToolName(toolName);
  if (name === null || !Object.hasOwn(ONICODE_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "oni_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  if (name === "oni_mcp_repository_server_trust" && fields?.sha256 === null) {
    return MCP_REPOSITORY_SERVER_UNTRUST;
  }
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(ONICODE_MCP_TOOLS, actionTool)
    ? ONICODE_MCP_TOOLS[actionTool]!
    : ONICODE_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => OniMcpToolSummaryAction | undefined>
> = {
  oni_thread_configure: ({ modelSelection, toolOverrides, revokeServerAllows, clearScriptState }) =>
    modelSelection !== undefined
      ? "thread-configure"
      : toolOverrides !== undefined ||
          (Array.isArray(revokeServerAllows) && revokeServerAllows.length > 0) ||
          clearScriptState === true
        ? "thread-update"
        : "thread-configuration",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveOniMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): OniMcpToolSummaryAction | null {
  const definition = resolveOniMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveOniMcpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveOniMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): OniMcpToolPresentation | null {
  const definition = resolveOniMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "onicode" };
}
