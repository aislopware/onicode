import * as Context from "effect/Context";
import { Tool } from "effect/ai";
import { describe, expect, it } from "@effect/vitest";

import { BUILT_IN_TOOLKITS } from "./builtInToolkits.ts";

/**
 * Every built-in tool's MCP hints as R(eadonly), D(estructive), I(dempotent): providers auto-approve
 * and code mode classifies calls by them, so a change here is a reviewed decision. A tool left
 * unannotated is destructive (`Tool.Destructive` defaults to true).
 */
const HINTS: Readonly<Record<string, string>> = {
  oni_attachment_prepare_upload: "-D-",
  oni_attachment_discard: "-D-",
  oni_thread_send_attachments: "-D-",
  device_list: "R-I",
  device_open: "--I",
  device_close: "-DI",
  device_screenshot: "R-I",
  oni_environment_read: "R--",
  oni_environment_preferences_update: "-D-",
  oni_mcp_servers_read: "R--",
  oni_mcp_server_update: "-D-",
  oni_instructions_read: "R--",
  oni_instructions_propose: "---",
  oni_mcp_repository_server_trust: "-D-",
  oni_memory_save: "---",
  oni_memory_update: "---",
  oni_memory_delete: "-D-",
  oni_memory_read: "R--",
  oni_memory_search: "R--",
  html_render: "R--",
  html_preview: "R-I",
  list_issues: "R-I",
  read_issue: "R-I",
  create_issue: "---",
  comment_on_issue: "---",
  set_issue_state: "--I",
  link_issue: "--I",
  unlink_issue: "-DI",
  list_thread_issues: "R-I",
  send_to_user: "R--",
  orchestrator_capabilities: "R-I",
  delegate_task: "-D-",
  task_status: "--I",
  task_cancel: "-D-",
  oni_workflow_stop: "-D-",
  oni_background_wait: "R--",
  schedule_task: "-D-",
  list_scheduled_tasks: "R-I",
  delete_scheduled_task: "-D-",
  request_secret: "---",
  create_threads: "-D-",
  oni_thread_list: "R-I",
  oni_thread_read: "--I",
  oni_thread_update: "-D-",
  oni_thread_send: "-D-",
  oni_thread_wait: "R-I",
  oni_thread_interrupt: "-D-",
  oni_environment_links: "R-I",
  oni_environment_link: "---",
  oni_environment_unlink: "-DI",
  oni_thread_handoff: "-D-",
  preview_dialog: "-D-",
  preview_status: "R-I",
  preview_open: "---",
  preview_navigate: "---",
  preview_resize: "--I",
  preview_set_appearance: "--I",
  preview_act: "-D-",
  preview_evaluate: "-D-",
  preview_wait_for: "R-I",
  preview_recording_start: "---",
  preview_recording_stop: "---",
  preview_snapshot: "---",
  oni_preview_list: "R--",
  oni_preview_close: "-D-",
  oni_thread_launch: "-D-",
  oni_thread_import: "-DI",
  oni_project_list: "R--",
  oni_project_read: "R--",
  oni_project_create: "-D-",
  oni_project_update: "-D-",
  oni_project_delete: "-D-",
  oni_project_clone: "-D-",
  link_pull_request: "--I",
  link_pull_requests: "--I",
  unlink_pull_request: "-DI",
  unlink_pull_requests: "-DI",
  list_thread_pull_requests: "R-I",
  watch_pull_request: "--I",
  unwatch_pull_request: "--I",
  write_pull_request_guides: "---",
  read_pull_request_guide: "R-I",
  pull_request_read: "R-I",
  pull_request_list: "R-I",
  pull_request_create: "--I",
  pull_request_update: "--I",
  pull_request_respond: "---",
  pull_request_review: "---",
  pull_request_merge: "-D-",
  ci_logs: "R-I",
  ci_rerun: "---",
  oni_theme_read: "R--",
  oni_theme_set: "-D-",
  run_scheduled_task_now: "-D-",
  oni_thread_search: "R--",
  oni_thread_configure: "-D-",
  oni_thread_transfer: "-D-",
  oni_thread_organize: "-D-",
  oni_pending_request: "-D-",
  oni_queue: "-D-",
  oni_skills_list: "R-I",
  oni_skill_read: "R-I",
  oni_skill_search: "R-I",
  oni_skill_install: "---",
  oni_skill_update: "-D-",
  oni_skill_delete: "-D-",
  oni_skill_import: "---",
  oni_skill_set_enabled: "--I",
  oni_submit_output: "R--",
  oni_worktree_handoff: "-D-",
  oni_worktree_status: "R-I",
  oni_worktree_list: "R--",
};

describe("built-in tool annotations", () => {
  it("match the audited table", () => {
    const actual = Object.fromEntries(
      Object.values(BUILT_IN_TOOLKITS).flatMap((entry) =>
        Object.values<Tool.Any>(entry.toolkit.tools).map((tool) => {
          const hint = (flag: string, on: boolean) => (on ? flag : "-");
          return [
            tool.name,
            hint("R", Context.get(tool.annotations, Tool.Readonly)) +
              hint("D", Context.get(tool.annotations, Tool.Destructive)) +
              hint("I", Context.get(tool.annotations, Tool.Idempotent)),
          ];
        }),
      ),
    );
    expect(actual).toEqual(HINTS);
  });
});
