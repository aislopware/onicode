// oxlint-disable effecttsgo/node-builtin-import -- reads this directory's own source.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

/**
 * §3.14: every `invalid_request`, `orchestration_error`, `not_found` and `conflict` literal under
 * `apps/server/src/mcp`, by file and in source order. A row's text must appear on its site's line or
 * the two after it. Code mode maps `not_found` and `conflict` to their own `OniError` codes, so a
 * site that means one of those must say so; a new site without a row fails here.
 */
type SiteCode = "invalid_request" | "orchestration_error" | "not_found" | "conflict";

const SITES: Readonly<Record<string, ReadonlyArray<readonly [string, SiteCode]>>> = {
  "McpClientOAuth.ts": [['"invalid_request",', "invalid_request"]],
  "McpHttpServer.ts": [
    ["Preview snapshot did not contain requested PNG pix", "invalid_request"],
    ["Preview snapshot produced an invalid image (", "invalid_request"],
  ],
  "McpToolAccess.ts": [
    ["This action acts as the calling thread, which is h", "invalid_request"],
    ["This environment cannot reach linked environments.", "orchestration_error"],
  ],
  "OrchestratorMcpService.ts": [
    [
      'if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));',
      "orchestration_error",
    ],
    ['return failure("invalid_request", error.message);', "invalid_request"],
    ['return failure("orchestration_error", error.message);', "orchestration_error"],
    ['return failure("invalid_request", error.message);', "invalid_request"],
    ["Model ${model} on provider ${provider.instanceId} ", "invalid_request"],
    ["Unable to read project ${projectId}: ${error.messa", "orchestration_error"],
    ["Project ${projectId} was not found.", "not_found"],
    ["Unable to read server settings.", "orchestration_error"],
    ["Project ${project.id} has no default model, so thi", "invalid_request"],
    ["Unable to read thread ${threadId}: ${errorMessage(", "orchestration_error"],
    ["Unable to read thread ${threadId}: ${errorMessage(", "orchestration_error"],
    ["Unable to read server settings.", "orchestration_error"],
    ["Provider instance ${instanceId} uses driver ${prov", "invalid_request"],
    ["Could not load server settings: ${error.message}", "orchestration_error"],
    ['Unknown provider pool "${input.poolId}".', "invalid_request"],
    ['Provider pool "${explicitPool.poolId}" uses driver', "invalid_request"],
    ['Provider instance "${input.providerInstanceId}" do', "invalid_request"],
    ['Provider pool "${pool.poolId}" (${pool.driver}) do', "invalid_request"],
    ["Unable to acknowledge delegated task ${taskId}: ${", "orchestration_error"],
    ["Unable to acknowledge delegated task ${task.id}: $", "orchestration_error"],
    ["Unable to watch delegated task ${taskId}: ${errorM", "orchestration_error"],
    ["Could not load scheduled task: ${error.message}", "orchestration_error"],
    ["bindToCurrentThread needs an agent running inside ", "invalid_request"],
    ["accountRouting applies only to unbound scheduled t", "invalid_request"],
    ["Could not load scheduled task: ${error.message}", "orchestration_error"],
    ["Could not schedule task: ${error.message}", "orchestration_error"],
    ["Could not schedule task: ${error.message}", "conflict"],
    ["Could not list scheduled tasks: ${error.message}", "orchestration_error"],
    ["bindToCurrentThread needs an agent running inside ", "invalid_request"],
    ["accountRouting applies only to unbound scheduled t", "invalid_request"],
    ["Could not update scheduled task: ${error.message}", "orchestration_error"],
    ["Could not update scheduled task: ${error.message}", "conflict"],
    ["Could not delete scheduled task: ${error.message}", "orchestration_error"],
    ["`fields` values are saved as files or leases. Leav", "invalid_request"],
    ["A pasted `value` is saved as a file. Leave out `de", "invalid_request"],
    [
      '.pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));',
      "orchestration_error",
    ],
    ["Zero-exposure secret broker is not configured on t", "orchestration_error"],
    ["Secret broker rejected request: ${error.detail}", "orchestration_error"],
    ["Could not record the secret request: ${errorMessag", "orchestration_error"],
    ["Unable to read the secret request: ${errorMessage(", "orchestration_error"],
    ["The lease was approved, but its summary could not ", "orchestration_error"],
    [
      '.pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));',
      "orchestration_error",
    ],
    ["The user saved the secret, but it could not be rea", "orchestration_error"],
    ["Unable to read server settings.", "orchestration_error"],
    ["A local task runs in this thread's project. Omit t", "invalid_request"],
    ["Unable to read the project's repositories: ${error", "orchestration_error"],
    ["Unable to read the parent worktree: ${error.detail", "orchestration_error"],
    ["Unable to read the project's repositories: ${error", "orchestration_error"],
    ['Project "${project.title}" tracks ${taskPlan.track', "invalid_request"],
    ["Unable to resolve the parent checkout commit.", "invalid_request"],
    ['Isolation "worktree" creates the child checkout in', "invalid_request"],
    ["Unable to create delegated task: ${userFacingDispa", "orchestration_error"],
    ["Delegated task command did not produce a task proj", "orchestration_error"],
    ["Unable to dispose delegated task ${input.taskId} c", "orchestration_error"],
    ["Unable to create thread ${index + 1}: ${userFacing", "orchestration_error"],
    ["Unable to start thread ${index + 1}: ${userFacingD", "orchestration_error"],
    ["Unable to record thread ${index + 1} in the parent", "orchestration_error"],
    ["Unable to list threads: ${errorMessage(error)}", "orchestration_error"],
    ["Unable to send to thread ${input.threadId}: ${user", "orchestration_error"],
    ["Unable to stop thread ${input.threadId}.", "orchestration_error"],
    ["Unable to interrupt thread ${input.threadId}: ${us", "orchestration_error"],
    [
      'error.reason === "superseded" ? "thread_not_interruptible" : "orchestration_error",',
      "orchestration_error",
    ],
  ],
  "ThreadMetadataMcpService.ts": [
    ["Unable to locate thread ${threadId}: ${errorMessag", "orchestration_error"],
    ["Unable to ${input.action} for thread ${threadId}: ", "orchestration_error"],
    [
      '.pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));',
      "orchestration_error",
    ],
    ["Thread ${threadId} metadata update completed witho", "orchestration_error"],
  ],
  "WorktreeMcpService.ts": [
    ["Thread '${scope.thread.threadId}' is archived and ", "invalid_request"],
    ['Effect.mapError((error) => failure("invalid_request", error.detail)),', "invalid_request"],
    ["Project workspace '${projectCwd}' is not a git rep", "invalid_request"],
    ["Branch '${input.branch}' already exists${ checkout", "invalid_request"],
    ["Could not determine the current branch of the proj", "invalid_request"],
    ["Thread '${scope.thread.threadId}' was archived whi", "invalid_request"],
  ],
  "delegatedTaskModes.ts": [
    ["Provider ${target?.modelSelection.instanceId} does", "invalid_request"],
  ],
  "screenshotResults.ts": [
    ["Preview snapshot did not contain requested PNG pix", "invalid_request"],
  ],
  "threadAccess.ts": [
    ["The operation could not be completed.", "orchestration_error"],
    [
      '? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })',
      "invalid_request",
    ],
    ['? new OrchestratorMcpFailure({ code: "conflict", message: error.message })', "conflict"],
    ['code: "orchestration_error",', "orchestration_error"],
    ["timeoutMs (${timeoutMs}) must be between 1 and ${M", "invalid_request"],
  ],
  "toolkits/attachment/handlers.ts": [
    ["Attachments must be pending uploads or already bel", "invalid_request"],
    ["Only the caller that prepared a pending upload can", "invalid_request"],
    ["Unarchive the target thread before sending attachm", "conflict"],
    ['code: "invalid_request",', "invalid_request"],
    ['code: "orchestration_error",', "orchestration_error"],
  ],
  "toolkits/environment/handlers.ts": [
    ['new OrchestratorMcpFailure({ code: "invalid_request", message });', "invalid_request"],
    [
      'const missing = (message: string) => new OrchestratorMcpFailure({ code: "not_found", message });',
      "not_found",
    ],
    ['error.reason === "not_found"', "not_found"],
    ['? "not_found"', "not_found"],
    ['? "conflict"', "conflict"],
    ['? "orchestration_error"', "orchestration_error"],
    [': "invalid_request",', "invalid_request"],
    [
      'new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),',
      "orchestration_error",
    ],
    ["A `secretRef` belongs to this environment and cann", "invalid_request"],
    ["A `secretRef` can only be used from the thread tha", "invalid_request"],
    ["The secret for ${key} is no longer available. Ask ", "invalid_request"],
    [
      '? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })',
      "orchestration_error",
    ],
    ["No plugin ${id} is installed.", "not_found"],
    ['? "not_found" : error.reason === "exists"', "not_found"],
    ['? "conflict" : error.reason === "storage"', "conflict"],
    ["No provider install ${source.nativeId} is waiting ", "not_found"],
    ["is already imported as ${pluginId}.", "conflict"],
    [
      'new OrchestratorMcpFailure({ code: "invalid_request", message: problem });',
      "invalid_request",
    ],
    ["${inspection.name} is already installed as ${inspec", "conflict"],
    ["${inspection.name} is already installed as ${inspec", "conflict"],
    ['(error) => error.code === "conflict",', "conflict"],
    ['() => Effect.succeed({ status: "conflict" as const }),', "conflict"],
    [
      'isOrchestratorMcpFailure(error) && error.code !== "orchestration_error",',
      "orchestration_error",
    ],
    ["The project's linked repository changed before thi", "conflict"],
    ['code: error.changed === true ? "conflict" : "orchestration_error"', "orchestration_error"],
    [': error.reason === "conflict" ? "conflict"', "conflict"],
    ['? "conflict" : error.reason === "too_large"', "conflict"],
    ['? "invalid_request" : "orchestration_error", message: error.message,', "invalid_request"],
    [': "orchestration_error", message: error.message, });', "orchestration_error"],
  ],
  "toolkits/environment/tools.ts": [
    ['Schema.Literals(["approved", "declined", "expired", "conflict", "unchanged"])', "conflict"],
  ],
  "toolkits/html/handlers.ts": [
    ['? "invalid_request"', "invalid_request"],
    [': "orchestration_error",', "orchestration_error"],
    ["Pass exactly one of html or path.", "invalid_request"],
  ],
  "toolkits/memory/handlers.ts": [
    ['error.code === "not_found"', "not_found"],
    ['? "not_found"', "not_found"],
    ['error.code === "conflict"', "conflict"],
    ['? "conflict"', "conflict"],
    ['? "orchestration_error"', "orchestration_error"],
    [': "invalid_request",', "invalid_request"],
  ],
  "toolkits/orchestrator/handlers.ts": [
    ['? "orchestration_error"', "orchestration_error"],
    ['? "conflict"', "conflict"],
    [': "invalid_request",', "invalid_request"],
    ['? "invalid_request"', "invalid_request"],
    [': "orchestration_error",', "orchestration_error"],
    ["A new scheduled task needs `prompt` and `schedule`", "invalid_request"],
    ['error.reason === "not_found"', "not_found"],
    ['? "invalid_request"', "invalid_request"],
    [': "orchestration_error",', "orchestration_error"],
    [
      'new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),',
      "orchestration_error",
    ],
  ],
  "toolkits/preview/handlers.ts": [
    ["${action} does not take modifiers; only press does", "invalid_request"],
    [
      'new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),',
      "invalid_request",
    ],
  ],
  "toolkits/project/handlers.ts": [
    ["The project was updated, but Settings did not save", "orchestration_error"],
    [
      'return new OrchestratorMcpFailure({ code: "invalid_request", message: error.detail });',
      "invalid_request",
    ],
    ["The project was not found.", "not_found"],
    ["The workspace is already registered to a project.", "conflict"],
    ["The project is not empty; force=true is required t", "conflict"],
    ["worktreePath must be one of the project's git work", "invalid_request"],
    ["Could not read the project's current branch for th", "orchestration_error"],
    ["Title generation requires a message or attachments", "invalid_request"],
    ["outputSchema needs a message that asks for the res", "invalid_request"],
    ["A new thread accepts only pending attachment uploa", "invalid_request"],
    ["scratch:true picks its own project and folder; omi", "invalid_request"],
    ['code: "orchestration_error",', "orchestration_error"],
    ["A launch retry must use the original project.", "invalid_request"],
    ["The project was not found.", "not_found"],
    ["${error.message} No thread was created. ${worktree", "invalid_request"],
    ['Cannot combine poolId "${input.poolId}" with accou', "invalid_request"],
    ['Conflicting poolId "${input.poolId}" and accountRo', "invalid_request"],
    ['Unknown provider pool "${requestedPoolId}".', "invalid_request"],
    ['Provider instance "${validatedModelSelection.insta', "invalid_request"],
    ['Provider instance "${validatedModelSelection.insta', "invalid_request"],
    ["Pass modelSelection: the project has no default mo", "invalid_request"],
    ['code: "orchestration_error",', "orchestration_error"],
    ['code: "invalid_request",', "invalid_request"],
    ['code: "invalid_request",', "invalid_request"],
    ["Every message needs a createdAt that is a date.", "invalid_request"],
    ["The project was not found.", "not_found"],
    ["Subagent branches require a Git bundle.", "invalid_request"],
    ["A bundle lands in a new worktree; omit worktreePat", "invalid_request"],
    ['? "invalid_request"', "invalid_request"],
    [': "orchestration_error",', "orchestration_error"],
    ["The project was not found.", "not_found"],
    ["A project started from its title takes only a titl", "invalid_request"],
    ['code: "orchestration_error",', "orchestration_error"],
    ['"No project" is the built-in scratch project and c', "invalid_request"],
    ['code: "orchestration_error",', "orchestration_error"],
  ],
  "toolkits/pullRequests/tools.ts": [['"conflict", "push-hooks-unapproved",', "conflict"]],
  "toolkits/theme/handlers.ts": [
    [
      'new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),',
      "invalid_request",
    ],
    ["Give `themeId`, `appearance`, `sidebarRowLayout`, ", "invalid_request"],
    ["`\\`sidebarRowLayout\\` was not set: ${layoutProblem}`", "invalid_request"],
    [
      'new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),',
      "invalid_request",
    ],
  ],
  "toolkits/skills/handlers.ts": [
    ['? "not_found" : error.reason === "slug-taken"', "not_found"],
    ['? "conflict" : error.reason === "io"', "conflict"],
    ['? "orchestration_error" : "invalid_request",', "orchestration_error"],
    [': "invalid_request", message: error.message,', "invalid_request"],
    ["Pass `source` to preview it", "invalid_request"],
  ],
  "toolkits/sync/handlers.ts": [
    [
      'new OrchestratorMcpFailure({ code: "invalid_request", message: error.detail });',
      "invalid_request",
    ],
    ['new OrchestratorMcpFailure({ code: "not_found", message: error.detail });', "not_found"],
    ['new OrchestratorMcpFailure({ code: "conflict", message: error.detail });', "conflict"],
    [
      'new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail });',
      "orchestration_error",
    ],
  ],
  "toolkits/thread/handlers.ts": [
    ["The pending user-input request was not found.", "not_found"],
    ['code: "conflict",', "conflict"],
    ["This action needs \\`${name}\\`.", "invalid_request"],
    ["The scheduled task was not found.", "not_found"],
    [
      'new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),',
      "orchestration_error",
    ],
    ['Unknown provider pool "${input.accountRouting.pool', "invalid_request"],
    ['Provider pool "${pool.poolId}" (${pool.driver}) do', "invalid_request"],
    ['Provider instance "${modelSelection.instanceId}" i', "invalid_request"],
    ["This thread has no MCP server or skill named ${nex", "not_found"],
    ["The queued message was not found.", "not_found"],
    ["A queued message cannot be edited into a provider ", "invalid_request"],
    ["The agent wrote the value, so it is told what in", "invalid_request"],
    ["group requires `group` with an id and name.", "invalid_request"],
    ['Thread is already in the group "${current.name}" (', "invalid_request"],
  ],
  "toolkits/workflow/handlers.ts": [
    ['new OrchestratorMcpFailure({ code: "invalid_request", message });', "invalid_request"],
  ],
  "toolkits/worktree/handlers.ts": [["The project was not found.", "not_found"]],
};

const SITE = /"(invalid_request|orchestration_error|not_found|conflict)"/g;

const sourceFiles = (directory: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".testkit.ts")
      ? [path]
      : [];
  });

const sitesOf = (file: string) => {
  const lines = NodeFS.readFileSync(file, "utf8").split("\n");
  return lines.flatMap((line, index) =>
    Array.from(line.matchAll(SITE), (match) => ({
      line: index + 1,
      code: match[1] as SiteCode,
      context: lines
        .slice(index, index + 3)
        .map((text) => text.trim())
        .join(" ")
        .replace(/\s+/g, " "),
    })),
  );
};

describe("orchestrator failure codes", () => {
  it("lists every site with the code it means", () => {
    const root = import.meta.dirname;
    const problems: Array<string> = [];
    const files = sourceFiles(root).map((file) =>
      NodePath.relative(root, file).split(NodePath.sep).join("/"),
    );
    for (const file of new Set([...files, ...Object.keys(SITES)])) {
      const rows = [...(SITES[file] ?? [])];
      const sites = files.includes(file) ? sitesOf(NodePath.join(root, file)) : [];
      for (const site of sites) {
        const row = rows.findIndex(
          ([text, code]) => code === site.code && site.context.includes(text),
        );
        if (row === -1) problems.push(`${file}:${site.line} "${site.code}" has no row`);
        else rows.splice(row, 1);
      }
      for (const [text, code] of rows)
        problems.push(`${file}: no "${code}" site for ${JSON.stringify(text)}`);
    }
    expect(problems).toEqual([]);
  });
});
