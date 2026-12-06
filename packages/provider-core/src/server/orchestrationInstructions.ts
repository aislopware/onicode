import type { ProviderInteractionMode } from "@onicode/contracts";

import { opensWithSlashCommand } from "./ProviderAdapter.ts";

/** The op a code-mode script calls for each direct tool these instructions name. */
const CODE_MODE_OPS = {
  delegate_task: "oni.tasks.delegate",
  orchestrator_capabilities: "oni.orchestrator.capabilities",
  oni_thread_send: "oni.threads.send",
  task_cancel: "oni.tasks.cancel",
  task_status: "oni.tasks.status",
  oni_thread_interrupt: "oni.threads.interrupt",
  oni_thread_launch: "oni.threads.launch",
  create_threads: "oni.threads.createMany",
  oni_thread_read: "oni.threads.read",
  oni_thread_organize: "oni.threads.organize.settle",
  oni_environment_links: "oni.environment.links",
  schedule_task: "oni.schedules.create",
  oni_mcp_server_update: "oni.mcpServers.set",
  html_preview: "oni.html.preview",
  html_render: "oni.html.render",
} as const;

const CODE_MODE_TOOL_RULE = `- Code mode: call the \`oni.*\` ops below in a \`run_code\` script, as its index lists them; names without \`oni.\` are direct tools. A direct Onicode tool name you meet elsewhere, such as a note's \`task_status\`, means its \`oni.*\` op (\`oni.tasks.status\`).
`;

const BROWSER_USE_RULES = `It is not the user's own browser: when they name theirs or another tool for a task, use what they named.`;
const BROWSER_WHEN_RULES = `Never use your browser unasked to verify or show your own edit. Use it when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat browser calls from an earlier turn. Public pages: web fetch or search, unless browser work was asked (then the browser only, no web fetch) or a page you must read comes back blocked or empty. Close a tab you opened before you reply, unless the user asked for it or uses it.`;
const ownBrowserExceptions = (calls: string) =>
  `The project's own tests and scripts, a debug port the task names, and a browser the user or their instructions tell you to use for the task are not that. If two ${calls} calls fail on one step, quote the error; another browser is then allowed.`;

const BROWSER_RULES = `- Your browser is Onicode's, a tab of your own that the user can watch: \`browser.*\` in \`run_code\`. If a script says it is not available in this thread, the \`browser\` tools (\`act\`, \`see\`, \`vision\`) when you have them, else \`oni.preview.*\`. Recording is \`oni.preview.startRecording\` and \`oni.preview.stopRecording\` either way, of a Browser panel tab. ${BROWSER_USE_RULES} \`browser.info()\` says which browser it drives; go by its note. ${BROWSER_WHEN_RULES}
- With \`browser.*\`, never start a browser of your own (Chrome, a headless shell, Playwright, Puppeteer) or attach to one over a debug port to read a page or take a screenshot: \`browser.obu.vision\` takes one at a \`size\`, of the \`full\` page, as an image to \`image()\`; to keep it as a file, write \`oni.images.bytes\` with \`oni.fs.write\`. ${ownBrowserExceptions("browser")}`;

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const onicodeOrchestrationSections = (nativeSubagents = true): ReadonlyArray<string> => {
  const t = (tool: keyof typeof CODE_MODE_OPS) => CODE_MODE_OPS[tool];
  return [
    `## Onicode orchestration

Ordinary coding tasks need no Onicode tools.

${CODE_MODE_TOOL_RULE}- ${
      nativeSubagents
        ? `Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`${t("delegate_task")}\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`${t("delegate_task")}\` by name. A native type on another provider's model counts too. Background agent: \`${t("delegate_task")}\`, never a background \`Agent\`.`
        : `Use \`${t("delegate_task")}\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
    } Workflow only when asked.
- Call \`${t("orchestrator_capabilities")}\` once per thread, before the first \`${t("delegate_task")}\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`${t("delegate_task")}\` (brief, findings, objections), never a \`${t("oni_thread_send")}\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`${t("task_cancel")}\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`${t("task_status")}\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`${t("task_cancel")}\`, never \`${t("oni_thread_interrupt")}\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
    `- \`${t("oni_thread_launch")}\` and \`${t("create_threads")}\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`${t("oni_thread_read")}\` it before you answer about it. Asked to settle a thread, this one too: \`${t("oni_thread_organize")}\`.
- Another machine: \`${t("oni_environment_links")}\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to Onicode tools. Continuing this thread there: \`oni_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`oni_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, run \`sudo -S -p '' <cmd> < "$file"\` with the returned file; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`${t("schedule_task")}\` without running its prompt.
- Adding or changing an MCP server for Onicode's agents: \`${t("oni_mcp_server_update")}\`, never settings.json.
- Onicode tools may load late. Try the name once before you call it absent.`,
    `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`${t("html_preview")}\`, then \`${t("html_render")}\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`${t("html_render")}\`.
${BROWSER_RULES}`,
  ];
};

/** Onicode's tools are `oni.*` ops in `run_code`. */
export const ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS = `

${onicodeOrchestrationSections().join("\n\n")}
`;

const ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Onicode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

const ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Onicode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

export interface OniAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasOniMcp: boolean;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function oniAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: OniAcpInstructionState;
  readonly previousState?: OniAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (opensWithSlashCommand(input.prompt)) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasOniMcp === input.state.hasOniMcp
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasOniMcp ? [ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim()] : []),
  ];
  return `<oni_code_instructions>\n${instructions.join("\n\n")}\n</oni_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

function prependOniOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<oni_code_orchestration_instructions>${instructions.trim()}</oni_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function oniOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasOniMcp: boolean;
  readonly orchestrationDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasOniMcp) return input.prompt;
  const instructions = [
    input.orchestrationDelivered ? undefined : ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependOniOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function oniOrchestrationSystemPrompt(hasOniMcp: boolean): string | undefined {
  return hasOniMcp ? ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS : undefined;
}
