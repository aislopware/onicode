import type { ProviderInteractionMode } from "@onicode/contracts";

import { opensWithSlashCommand } from "./ProviderAdapter.ts";

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle Onicode, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle Onicode itself means the app they run: \`oni.theme.read\`, then \`oni.theme.set\`. One who says they are working on Onicode's source, or on a project's own styles, wants a file edit.`;

// Triggers only: each op's contract lives in its tool description, which run_code's typings carry.
const PRECEDENCE = `The user's current message and project instruction files override these defaults; Onicode's permission checks still apply.`;

export const ONICODE_DEVICE_RULE = `- Simulators and emulators: \`device.*\`, which the user watches in the Device panel; \`simctl\`, \`adb\` and ssh for builds, installs, logs and what it lacks.`;
const DEVICE_RULE = ONICODE_DEVICE_RULE;

/** Whether the session may drive simulators and emulators (`device.*`). */
export const hasDeviceAccess = (capabilities: ReadonlySet<string> | undefined) =>
  capabilities?.has("device") === true;

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const onicodeOrchestrationSections = (
  nativeSubagents = true,
  device = false,
  { themeRouting = false }: { readonly themeRouting?: boolean } = {},
): ReadonlyArray<string> => [
  `## Onicode

${PRECEDENCE}

Ordinary coding needs no Onicode tools. Onicode work calls \`oni.*\` ops in a \`run_code\` script, as its index lists them; names without \`oni.\` here are direct tools.

- ${
    nativeSubagents
      ? 'Subagents: your native subagent tool for a child on your provider and one of its models with no extra settings (Claude `Agent` with `run_in_background:false`; Codex `spawn_agent`, then wait); otherwise `oni.tasks.delegate` (another provider or model, also as a native agent type, user-asked settings, children past native slots, `isolation:"worktree"`, or when the user names it). A background agent is `oni.tasks.delegate`, never a background `Agent`.'
      : 'Subagents: `oni.tasks.delegate`, also for your own provider and model; `isolation:"worktree"` gives the child its own checkout.'
  } Targets: \`oni.orchestrator.capabilities\`; say so when the one asked for is absent. Workflows only when asked.
- A delegate wakes you when done: follow its \`next\`, no polling. \`oni.tasks.cancel\` stops one you no longer need and its later runs; never \`oni.threads.interrupt\` a \`childThreadId\`. Each review round is a new delegate given the brief and findings; fix small ones yourself.
- Top-level threads (\`oni.threads.launch\`, \`createMany\`) only when the user asks for one; "subagent", "delegate" and "parallel" mean delegates. Name threads by their \`link\`, verbatim, never a bare id. Read a given thread (\`oni.threads.read\`) before answering about it; settle one with \`oni.threads.organize.settle\`.
- A login, password, token, PIN, pairing or authorization code, or sudo password only the user can give: open \`request_secret\`'s private card at once rather than offer it, so it never passes through chat; a value from an earlier thread is not reused.
- Other machines: \`oni.environment.links\`, \`oni_environment_link\`; \`oni_thread_handoff\` moves this thread.
- MCP servers for Onicode's agents: \`oni.mcpServers.set\`. Asked only to schedule: \`oni.schedules.create\`, without running the prompt.${themeRouting ? `\n${THEME_ROUTING}` : ""}\n- ${
    themeRouting
      ? `Asked by name to change what Onicode's own sidebar thread rows show: \`oni.theme.set\` does that too`
      : `\`oni.theme.set\` also arranges Onicode's own sidebar thread rows. Asked by name to change what they show: use it`
  }, never settings.json, and Onicode's source only when asked to edit it. Any other sidebar is the project's: edit its files.${device ? `\n${DEVICE_RULE}` : ""}`,
  `### Visuals and browser

- Charts for trend or comparison data, and visuals the user asks for: \`oni.html.preview\`, then \`oni.html.render\`. Local images: absolute paths, unresized.
- \`browser.*\` is your own tab, which the user can watch (where it is off, \`oni.preview.*\` works the Browser panel). Use it for browser work asked for, a page or tab the user names, and a cheap look at your own visual change; other pages through web fetch or search unless blocked or empty. A browser or tool the user names wins; start another only for the project's tests or after two failed calls on one step. Close tabs you opened unless in use.`,
];

/** Onicode's tools are `oni.*` ops in `run_code`; the device line only for sessions with `device`. */
export const onicodeOrchestrationInstructions = (device: boolean) =>
  `\n\n${onicodeOrchestrationSections(true, device).join("\n\n")}\n`;

const ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Onicode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

const ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## Onicode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Onicode supplies a different interaction-mode instruction.`;

export interface OniAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasOniMcp: boolean;
  readonly hasDeviceTools: boolean;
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
    input.previousState.hasDeviceTools === input.state.hasDeviceTools
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? ONICODE_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : ONICODE_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasOniMcp
      ? [onicodeOrchestrationInstructions(input.state.hasDeviceTools).trim()]
      : []),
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
  readonly hasDeviceTools: boolean;
  readonly orchestrationDelivered: boolean;
  /** Whether the device line went out, with the text or after it once `device` was granted. */
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasOniMcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered
      ? onicodeOrchestrationInstructions(input.hasDeviceTools)
      : input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? DEVICE_RULE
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
): string | undefined {
  return hasOniMcp ? onicodeOrchestrationInstructions(hasDeviceTools) : undefined;
}
