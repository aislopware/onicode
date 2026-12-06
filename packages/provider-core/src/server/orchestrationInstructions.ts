import type { ProviderInteractionMode } from "@onicode/contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";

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

const DIRECT_BROWSER_RULES = `- Your browser is Onicode's, a tab of your own that the user can watch: the \`browser\` tools (\`act\`, \`see\`, \`vision\`) when you have them, else \`preview_*\`. Recording is \`preview_recording_*\` either way, of a Browser panel tab. ${BROWSER_USE_RULES} If the \`browser\` tools' instructions describe a different browser, go by them. ${BROWSER_WHEN_RULES}
- With the \`browser\` tools, never start a browser of your own (Chrome, a headless shell, Playwright, Puppeteer) or attach to one over a debug port to read a page or take a screenshot: \`vision\` saves the image to \`path\`, at a \`size\`, of the \`full\` page. ${ownBrowserExceptions("`browser`")}`;

/** Code mode drives the browser from \`run_code\`; the direct \`browser\` tools stay only where it cannot. */
const CODE_MODE_BROWSER_RULES = `- Your browser is Onicode's, a tab of your own that the user can watch: \`browser.*\` in \`run_code\`. If a script says it is not available in this thread, the \`browser\` tools (\`act\`, \`see\`, \`vision\`) when you have them, else \`oni.preview.*\`. Recording is \`oni.preview.startRecording\` and \`oni.preview.stopRecording\` either way, of a Browser panel tab. ${BROWSER_USE_RULES} \`browser.info()\` says which browser it drives; go by its note. ${BROWSER_WHEN_RULES}
- With \`browser.*\`, never start a browser of your own (Chrome, a headless shell, Playwright, Puppeteer) or attach to one over a debug port to read a page or take a screenshot: \`browser.obu.vision\` takes one at a \`size\`, of the \`full\` page, as an image to \`image()\`; to keep it as a file, write \`oni.images.bytes\` with \`oni.fs.write\`. ${ownBrowserExceptions("browser")}`;

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const onicodeOrchestrationSections = (
  nativeSubagents = true,
  codeMode = false,
): ReadonlyArray<string> => {
  const t = (tool: keyof typeof CODE_MODE_OPS) => (codeMode ? CODE_MODE_OPS[tool] : tool);
  return [
    `## Onicode orchestration

Ordinary coding tasks need no Onicode tools.

${codeMode ? CODE_MODE_TOOL_RULE : ""}- ${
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
${codeMode ? CODE_MODE_BROWSER_RULES : DIRECT_BROWSER_RULES}`,
  ];
};

export const ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS = `

${onicodeOrchestrationSections().join("\n\n")}
`;

/** For a code-mode session, whose Onicode tools are `oni.*` ops in `run_code`. */
export const ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS = `

${onicodeOrchestrationSections(true, true).join("\n\n")}
`;

export const ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Onicode browser

When browser work was asked, the browser Onicode gives you does it: the \`browser\` tools (\`act\`, \`see\`, \`vision\`) when you have them, whose instructions say which browser they drive. Otherwise \`preview_*\`, a tab of your own in the Browser panel that the user can watch: \`preview_status\` first, then \`preview_open\` if no tab can be automated, and snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two browser calls fail on one step. Then quote the error and switch.
`;

const ONICODE_CODE_DEVICE_TOOLS = [
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
];

const deviceToolInstructions = (loadTools: string) => `## Onicode devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you have the device's \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${ONICODE_CODE_DEVICE_TOOLS.map((tool) => `mcp__onicode__${tool}`).join(",")}\`.`,
);

const ONICODE_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred Onicode tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any Onicode tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `oni_thread_*`, `oni_project_*`, `oni_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const ONICODE_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the Onicode tools are absent and \`ONICODE_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$ONICODE_ACP_MCP_NODE" \${ONICODE_ACP_MCP_ENTRYPOINT:+"$ONICODE_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`ONICODE_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`ONICODE_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:ONICODE_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Onicode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

const ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Onicode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

/** Code mode withholds the direct `device_*` tools, so their guidance would name missing tools. */
export const hasDirectDeviceTools = (capabilities: ReadonlySet<string> | undefined) =>
  capabilities?.has("device") === true && !capabilities.has("code-mode");

export interface OniAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasOniMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
  /** A code-mode session drives the browser and Onicode through `run_code`; direct-tool text is left out. */
  readonly codeMode?: boolean | undefined;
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
    input.previousState.hasOniMcp === input.state.hasOniMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.toolExposure === input.state.toolExposure &&
    (input.previousState.codeMode === true) === (input.state.codeMode === true)
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(!input.state.hasOniMcp
      ? []
      : input.state.codeMode === true
        ? // Code mode drives the browser and devices through run_code; the device text, the terminal
          // fallback and the proxy name only direct tools code mode withholds.
          [ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS.trim()]
        : [
            ONICODE_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
            ...(input.state.hasDeviceTools ? [ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
            ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
            ...(input.state.toolExposure === "deferred-proxy"
              ? [ONICODE_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
              : []),
            ONICODE_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
          ]),
  ];
  return `<oni_code_instructions>\n${instructions.join("\n\n")}\n</oni_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

/** Code mode drives the browser and devices through `run_code`, whose description is the index. */
const orchestrationInstructions = (hasDeviceTools: boolean, codeMode: boolean) =>
  codeMode
    ? ONICODE_CODE_MODE_ORCHESTRATION_INSTRUCTIONS
    : hasDeviceTools
      ? `${ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS}\n${ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
      : ONICODE_CODE_ORCHESTRATION_INSTRUCTIONS;

function prependOniOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<oni_code_orchestration_instructions>${instructions.trim()}</oni_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function oniOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasOniMcp: boolean;
  readonly hasDeviceTools: boolean;
  /** The session's credential carries `code-mode`. */
  readonly codeMode?: boolean | undefined;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasOniMcp) return input.prompt;
  const codeMode = input.codeMode === true;
  const instructions = [
    !input.orchestrationDelivered
      ? orchestrationInstructions(input.hasDeviceTools, codeMode)
      : !codeMode && input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? ONICODE_CODE_DEVICE_TOOL_INSTRUCTIONS
        : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependOniOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function oniOrchestrationSystemPrompt(
  hasOniMcp: boolean,
  hasDeviceTools: boolean,
  codeMode = false,
): string | undefined {
  return hasOniMcp ? orchestrationInstructions(hasDeviceTools, codeMode) : undefined;
}
