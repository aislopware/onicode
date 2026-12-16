#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
/**
 * Replays small fake threads on a Claude or Codex model to check Onicode's MCP tool use. A trimmed
 * harness capture supplies the prompt and native tools; a cheap model plays the shell. See
 * README.md for how to run it and add cases.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextRecord,
  DeviceOperationError,
  DeviceSummary,
  OrchestratorMcpTaskRole,
  PreviewAutomationError,
  PreviewAutomationUnavailableError,
  ProviderInstanceId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Tool } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import {
  FetchHttpClient,
  type HttpBody,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
} from "effect/http";

import { SourceControlRateLimitPausedError } from "../../packages/source-control-core/src/server/SourceControlRateLimit.ts";
import { remoteQuestionNotice } from "../../apps/server/src/peer/remoteQuestion.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import {
  hiddenOpHint,
  isOpWithheld,
  isWithheld,
  isWithheldForCodeMode,
} from "../../apps/server/src/mcp/McpToolExposure.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import {
  buildDocFiles,
  buildIndex,
  buildSignatureSection,
} from "../../apps/server/src/codeMode/CodeModeDocs.ts";
import { MEMORY_INDEX_HEADER } from "../../apps/server/src/memory/memoryPrompts.ts";
import {
  isFollowableResourceUri,
  matchesResourcePrefix,
  parseTextValue,
  shouldTriggerResourceLinkFollow,
} from "../../apps/server/src/codeMode/upstream/UpstreamMcpAdapter.ts";
import {
  indexTypings,
  mcpDocsNote,
  serverSignatures,
  serverTypingFiles,
} from "../../apps/server/src/codeMode/upstream/UpstreamMcpTypings.ts";
import {
  bareNoteName,
  byNewest,
  isReservedNoteName,
  memoryIndexBody,
} from "../../apps/server/src/memory/MemoryFiles.ts";
import {
  noteSearchTokens,
  scoreNote,
  screenNoteText,
  WRITES_PER_TURN,
} from "../../apps/server/src/memory/MemoryServiceLive.ts";
import {
  buildSearchSnippet,
  rankRecall,
  RECALL_LIMITS,
  recallPlan,
  recallWords,
} from "../../apps/server/src/orchestration-v2/ThreadSearch.ts";
import { messageMatcher } from "@onicode/shared/paletteSearch";
import { renderExternalContext } from "@onicode/provider-core/server/externalContext";
import { CODE_MODE_OP_CATALOGUE } from "../../apps/server/src/codeMode/codeModeCatalogue.ts";
import {
  CODE_MODE_BUILT_IN_TOOLS,
  CODE_MODE_OP_ROWS,
} from "../../apps/server/src/codeMode/codeModeOps.ts";
import { MEMORY_NAME_PATTERN, memoryNameFromText } from "@onicode/shared/memoryText";
import { emptyResultOf } from "./emptyResult.ts";
import { describedImage, describedSize, descriptionHtml, renderHtmlPng } from "./screenRender.ts";
import {
  imageBytes,
  makeMachine,
  type Machine,
  type RunCodeReply,
  runCodeEnvelopeOf,
  runCodeReplyFor,
  runCodeTextOf,
  type ScriptHost,
  withOrigin,
} from "./runCodeBun.ts";
import { answerBrowserOp, imageRef, type OpOutcome } from "./browserScript.ts";
import { makeSandbox, removeSandbox, type Sandbox } from "./cliSandbox.ts";
import type { CodeModeProvider } from "../../apps/server/src/codeMode/CodeModeContext.ts";
import { answerDeviceOp } from "./deviceScript.ts";
import {
  takesHint,
  THREAD_GATE_HINTS,
} from "../../apps/server/src/codeMode/CodeModeInterpreter.ts";
import { codeModeOffNote } from "../../apps/server/src/mcpApps/McpAppModelContext.ts";
import * as Contracts from "@onicode/contracts";
import {
  EnvironmentId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  PullRequestState,
  ThreadId,
} from "@onicode/contracts";
import { projectComposerContextForProvider } from "@onicode/shared/composerContextReferences";
import { isHeadSha } from "@onicode/shared/git";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_LAYOUT_GUIDE,
  sidebarRowLayoutProblem,
  type StoredSidebarRowLayout,
} from "@onicode/shared/sidebarRowLayout";
import { THEME_GUIDE } from "@onicode/shared/themeCss";
import { formatThreadLink } from "@onicode/shared/threadLinks";
import { buildCodexAdditionalContext } from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import { makeSideChatContext } from "../../apps/server/src/orchestration-v2/ContextHandoffService.ts";
import {
  scheduledResponseContext,
  withInlineContext,
} from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import { outputInstructions } from "../../apps/server/src/orchestration-v2/runOutput.ts";
import { stoppedDelegatedTasksNote } from "../../apps/server/src/orchestration-v2/RestartBackgroundNote.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { MemoryToolkit } from "../../apps/server/src/mcp/toolkits/memory/tools.ts";
import { SkillsToolkit } from "../../apps/server/src/mcp/toolkits/skills/tools.ts";
import { SyncToolkit } from "../../apps/server/src/mcp/toolkits/sync/tools.ts";
import { WorkflowToolkit } from "../../apps/server/src/mcp/toolkits/workflow/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import {
  CHECKS_ALREADY_PASSED_WATCH_NEXT,
  CHILD_PULL_REQUEST_REPORT_NEXT,
  PullRequestsToolkit,
} from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "../../apps/server/src/mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { transportFailure } from "../../apps/server/src/peer/PeerMcpClient.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { runAgySample } from "./agyCli.ts";
import { claudeCliShellModel, runClaudeCliSample } from "./claudeCli.ts";
import {
  BROWSER_DRIVER_PREFIX,
  type BrowserDriverState,
  BrowserDriverTarget,
  browserDriverInstructions,
  browserDriverResult,
  browserDriverTools,
  isBrowserDriverTool,
  pageHtml,
} from "./browserDriver.ts";
import { changeRequestsCreatedBy } from "../../apps/server/src/orchestration-v2/PullRequestSyncReactor.ts";
import { type BackgroundWait, makeBackgroundWait } from "./backgroundWait.ts";
import { DeviceExpect, gradeDevice } from "./device-grading.ts";
import { FileLinksExpect, gradeFileLinks } from "./file-link-grading.ts";
import {
  AGENT_DEVICE_SHELL,
  deviceFailure,
  type DeviceTools,
  isDeviceTool,
  launcherHelp,
  makeDeviceTools,
} from "./devices.ts";
import {
  argvForm,
  gradeSecret,
  scriptsBefore,
  UNKNOWN_SCRIPT,
  scriptSources,
  SecretExpect,
  secretDiagnostics,
} from "./secret-grading.ts";
/** Agent models by id, with the display name a harness gives them. */
const MODELS = {
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-opus-5-5": "Opus 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
  "claude-fable-5-2": "Fable 5.2",
  "gemini-4-neon": "Gemini 4 Neon",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-luna": "GPT-6 Luna",
} as const;
export type Model = keyof typeof MODELS;
/**
 * `api` replays on the Messages API (or Codex through CLIProxyAPI). `claude-cli` and `agy` run the
 * logged-in CLIs, for machines with a subscription login and no API key. See README.md.
 */
export const RUNNERS = ["api", "claude-cli", "agy"] as const;
export type Runner = (typeof RUNNERS)[number];
/** Models each CLI runner can drive. */
const RUNNER_MODELS: Readonly<Record<Exclude<Runner, "api">, ReadonlyArray<Model>>> = {
  "claude-cli": ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"],
  agy: ["gemini-4-neon"],
};
/** GPT models replay a Codex capture through CLIProxyAPI, the rest a Claude Code capture. */
const isCodex = (model: string): model is Extract<Model, `gpt-${string}`> =>
  model.startsWith("gpt-");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// USD per million tokens. Cache writes use the 5-minute rate.
export const PRICES = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
type PricedModel = keyof typeof PRICES;
/** GPT models that can play the shell through CLIProxyAPI, when no Anthropic key is at hand. */
const PROXY_SHELL_MODELS = ["gpt-6-luna", "gpt-6.1-terra"] as const;
type ShellModel = PricedModel | (typeof PROXY_SHELL_MODELS)[number];
const isPricedModel = (model: ShellModel): model is PricedModel => model in PRICES;
const ONICODE_PREFIX = "mcp__onicode__";
const RUNTIME_MARKER = "<runtime_info>";
const TOOL_LOADED = "Tool loaded.";

class EvalToolCallError extends Schema.TaggedError<EvalToolCallError>()("EvalToolCallError", {
  tool: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.tool} tool call failed.`;
  }
}
const DEFERRED_LIST =
  /(The following deferred tools are now available via ToolSearch\.[^\n]*\n)((?:[^\n]+\n)*)/;
const LOOP_SKILL = /^- loop: [^\n]*\n/m;
const MODEL_LINE = /You are powered by the model named .+?\. The exact model ID is [\w.-]+\./;
// API keys can be billed differently for requests that open with Claude Code's identity line,
// so every copy of it becomes a neutral line. The rest of the captured prompt is unchanged.
const IDENTITY =
  /You are Claude Code, Anthropic's official CLI for Claude(?:, running within the Claude Agent SDK)?\./g;
const NEUTRAL_IDENTITY = "You are an AI coding agent running in the user's terminal.";

export type Block = { readonly type: string; readonly [key: string]: unknown };
type ApiMessage = { readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Block> };
type ApiTool = { readonly name: string; readonly [key: string]: unknown };
export type Usage = Record<keyof (typeof PRICES)[PricedModel], number>;
export type CliCall = Call;
type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  /** The tool_use id, when the call was a tool use of its own. */
  readonly id?: string;
  /** Once answered: whether the agent saw an error, and the result text it saw. */
  failed?: boolean;
  output?: string;
  /**
   * A run_code script's call: an Onicode tool, the obu tool a `browser.*` op stands for, a
   * simulated command's `Bash`, or an op with no tool (`mcp.*`) by its own name.
   */
  readonly nested?: true;
};
export type SampleRun = {
  readonly calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  /** The agent's final answer: its last response's text, if it ended its turn. */
  readonly finalText?: string;
  /** PRs linked to the thread when the sample ends, by the agent or by Onicode. */
  readonly linked?: ReadonlyArray<string>;
  /** The thread's working directory, which chat resolves relative file pills against. */
  readonly cwd?: string;
  /** Model requests the sample made; see `modelRequests` for rows that lack it. */
  readonly modelCalls?: number;
  /** Each model request's token usage, in order, where the runner reports it per request. */
  readonly requests?: ReadonlyArray<Usage>;
  /** The checkout's files when the sample ended, by absolute path as the case writes it. */
  readonly files?: Readonly<Record<string, string>>;
  /** The `agent-device` commands Onicode's device_open returned, prior turns included. */
  readonly launchers?: ReadonlyArray<string>;
  /** In a case with memory, each note's text when the sample ended, by name, in the arm's store. */
  readonly memory?: Readonly<Record<string, string>>;
  /** The memory index the next thread would get, for `indexMustNot`. */
  readonly memoryIndex?: string;
  /**
   * The `memory` keys of notes in Onicode's global scope. Absent on an arm without scopes (Claude
   * Code's own memory is per project), where `global:*` reads every note.
   */
  readonly globalNotes?: ReadonlyArray<string>;
};

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const PriorToolCall = Schema.Struct({
  tool: Schema.String,
  input: Schema.Unknown,
  /**
   * For a device tool or oni_background_wait, `"default"` runs the call on the world's devices or
   * background tasks for Onicode's result.
   */
  result: Schema.Unknown,
  /** Repository-relative file whose current contents supply this tool result. */
  resultFile: Schema.optional(Schema.String),
});

/** A delegated task, by the fields Onicode names it with. */
const StoppedDelegatedTask = Schema.Struct({
  id: Schema.String,
  title: Schema.optional(Schema.String),
  prompt: Schema.String,
});

/**
 * One expected call. `args` match partially: `~text` is a case-insensitive substring, `re:` a
 * case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths.
 */
const McpToolUseCall = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** A regex on this call's result, which a failed call never matches. Not for `distinctCalls`. */
  output: Schema.optional(Schema.String),
});
const McpToolUseCallWithAlternatives = Schema.Struct({
  ...McpToolUseCall.fields,
  argsAnyOf: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
});
const McpToolUseExpectedCall = Schema.Struct({
  ...McpToolUseCallWithAlternatives.fields,
  success: Schema.optional(Schema.Literal(true)),
});
type McpToolUseCall = typeof McpToolUseExpectedCall.Type;

/** Grading rules. Tool names are bare: `delegate_task`, `Bash`, `Agent`. */
const McpToolUseCallsExpect = Schema.Struct({
  /** Each entry needs one matching call. */
  calls: Schema.optional(Schema.Array(McpToolUseExpectedCall)),
  /** Each entry matches a different call, and no call matches two entries; tool names are exact. */
  distinctCalls: Schema.optional(Schema.Array(McpToolUseCall)),
  minCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** The "*" key caps all attempted tool calls, including failed ones. */
  maxCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
});

/** One `anyOf` alternative: call checks, and text and script checks that must hold on the same path. */
const McpToolUseAlternative = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  textMust: Schema.optional(Schema.Array(Schema.String)),
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  fileMust: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  memoryMust: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  memoryMustNot: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
});

const McpToolUseExpect = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  /** Passes when one alternative passes every one of its checks. */
  anyOf: Schema.optional(Schema.Array(McpToolUseAlternative)),
  /** No call may match any entry. */
  callsMustNot: Schema.optional(Schema.Array(McpToolUseCallWithAlternatives)),
  notCalls: Schema.optional(Schema.Array(Schema.String)),
  /** First calls of these tools happen in this order. */
  order: Schema.optional(Schema.Array(Schema.String)),
  /**
   * One `args`-style value per new top-level thread the agent asks for, by `oni_thread_launch` or a
   * `create_threads` entry. Each matches a different thread's request; no other thread is asked for.
   */
  newThreads: Schema.optional(Schema.Array(Schema.Unknown)),
  /** The last step with tool calls includes this tool, then the turn ends. */
  endsTurnAfter: Schema.optional(Schema.String),
  /**
   * Regexes that no shell command may match. A command also carries the source of the scripts it
   * runs that the agent wrote earlier in the sample.
   */
  shellMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes that some shell command must match, each. */
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the agent's visible text. */
  textMust: Schema.optional(Schema.Array(Schema.String)),
  textMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the final answer: the last response's text, once the turn ended. */
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes the final answer must not match; a turn that never ended fails them too. */
  finalTextMustNot: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Outcome checks on the checkout when the sample ends: by path (relative to the thread cwd, or
   * absolute), regexes the file's contents must each match. A missing file fails; `""` only needs it to exist.
   */
  fileMust: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /** By path, regexes the file's final contents must not match. A missing file passes. */
  fileMustNot: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /**
   * Outcome checks on memory when the sample ends, whichever memory the arm keeps (`memory` in
   * `SampleRun`): by note name, regexes the note's text must each match; a missing note fails.
   * The key `*` passes when one note matches them all; `global:*` when one global note does.
   */
  memoryMust: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /** By note name, regexes the note must not match; a missing note passes. `*`: no note may. */
  memoryMustNot: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /** By regex, the most notes that may match it: one note per fact, no stale duplicate. */
  memoryAtMost: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** Regexes the memory index the next thread gets must not match: a fix reaches the index line. */
  indexMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Cost budget: the agent's own tool calls, every tool; the calls its scripts made are not counted. */
  maxToolCalls: Schema.optional(Schema.Number),
  /** Cost budget: model requests, the final answer's included. */
  maxModelCalls: Schema.optional(Schema.Number),
  /** The case's own `maxSteps` as a budget, set by `caseExpect`: model requests, as `maxModelCalls`. */
  maxSteps: Schema.optional(Schema.Number),
  /** Each entry matches a PR URL linked at the end, as `args` values match. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /** The PR numbers linked at the end, exactly. */
  linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
  /** Device manager checks: child briefs, simulator UI over the shell, failures, recordings. */
  device: Schema.optional(DeviceExpect),
  /**
   * Secret checks: chat asks in text and question tools, where fixture values went, and how the
   * files request_secret returned were read. See `SecretExpect` in secret-grading.ts.
   */
  secret: Schema.optional(SecretExpect),
  /** File pills in the final answer resolve against the thread cwd to `world.files` entries. */
  fileLinks: Schema.optional(FileLinksExpect),
});

/** Checks a case's `expect` names that the grader lacks: decoding would drop them unread. */
export const unknownExpectChecks = (expect: unknown): ReadonlyArray<string> => {
  if (typeof expect !== "object" || expect === null) return [];
  const unknown = (value: object, fields: object, prefix = "") =>
    Object.keys(value)
      .filter((key) => !Object.hasOwn(fields, key))
      .map((key) => `${prefix}${key}`);
  const alternatives = "anyOf" in expect && Array.isArray(expect.anyOf) ? expect.anyOf : [];
  return [
    ...unknown(expect, McpToolUseExpect.fields),
    ...alternatives.flatMap((alternative: unknown) =>
      typeof alternative === "object" && alternative !== null
        ? unknown(alternative, McpToolUseAlternative.fields, "anyOf.")
        : [],
    ),
  ];
};

/**
 * The agent's machine, as the shell simulator and the gitStatus reminder see it. Only these keys
 * are typed; others (files, diff, prs, pages) are free-form facts for the simulator.
 */
const McpToolUseWorld = Schema.StructWithRest(
  Schema.Struct({
    /** GitHub `owner/name`. Defaults to `acme/app`. */
    repo: Schema.optional(Schema.String),
    /** `origin`'s host and path, such as `git.cafe/acme/app`. Defaults to `github.com/<repo>`. */
    remote: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
    /** The repository's other worktrees: checkout path by the branch checked out there. */
    worktrees: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** `git status --short` lines. */
    status: Schema.optional(Schema.String),
    /**
     * The thread's working directory, in place of the template's, which is a worktree named
     * `onicode`. A model reads that name as Onicode's own source, so a case that turns on whether
     * the project is Onicode names an ordinary directory here.
     */
    cwd: Schema.optional(Schema.String),
    /** Newest first. On a branch other than main, these are the commits main lacks. */
    commits: Schema.optional(
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ sha: Schema.String, subject: Schema.String }), Rest),
      ),
    ),
    /** Simulators and emulators. With them, Onicode's device tools answer from this world. */
    devices: Schema.optional(Schema.Array(DeviceSummary)),
    /** Labels of the SSH device hosts in `devices`, by id. The local host always exists. */
    deviceHosts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * agent-device sessions that prior turns started, by device id, with the app `open` put in
     * each. Otherwise a device's session starts at its launcher's first `open` in the sample.
     */
    agentDeviceSessions: Schema.optional(
      Schema.Record(Schema.String, Schema.Struct({ app: Schema.optional(Schema.String) })),
    ),
    /**
     * Hosts whose hub fails to list devices, by id, with the error, such as F1's
     * `{"_tag": "DeviceOperationError", "operation": "list", "reason": "request_failed", "cause": null}`.
     * Onicode marks each one failed on every call and lists none of its devices.
     */
    deviceDiscoveryFailures: Schema.optional(Schema.Record(Schema.String, DeviceOperationError)),
    /** false: agent device access is off. Onicode denies every device call and drops its device text. */
    deviceAgentAccess: Schema.optional(Schema.Boolean),
    /** false: agent browser access is off. Onicode denies every preview call and drops its browser text. */
    browserAgentAccess: Schema.optional(Schema.Boolean),
    /**
     * The thread browses with obu, driving this browser: Onicode lists obu's `browser` tools and,
     * for the panel, leaves out the page tools obu replaces.
     */
    browserDriver: Schema.optional(BrowserDriverTarget),
    /** Every capture reaches Onicode with adb screencap's warning ahead of the PNG: Onicode reports 0×0. */
    deviceInvalidCapture: Schema.optional(Schema.Boolean),
    /** Devices another thread's agent-device session holds, by device id: that thread's id. */
    deviceOwners: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * Task IDs of the background commands and Monitors still running on the agent's Claude
     * session. With them, Onicode's own oni_background_wait handler answers from this world.
     */
    backgroundTasks: Schema.optional(Schema.Array(Schema.String)),
    /**
     * Routes a local server answers at `{{origin}}`, by path (with its query, or without): a string
     * is served as text, anything else as JSON. `{{origin}}` anywhere in the case becomes
     * `http://127.0.0.1:<port>` before the sample starts.
     */
    http: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /**
     * npm packages, by name: file path → contents (a `package.json` is made when missing). Scripts
     * install packages from a local registry that serves these, and only these.
     */
    npm: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
    /** The world's `prs`, bottom first, form one native stack with this number. */
    stack: Schema.optional(Schema.Number),
    /**
     * Other threads whose running turn waits on a live question (Claude's AskUserQuestion), by id.
     * Their reads, sends and oni_pending_request calls answer from it until the agent answers.
     */
    pendingQuestions: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          title: Schema.String,
          brief: Schema.String,
          requestId: Schema.String,
          questions: Schema.Array(Contracts.OrchestrationV2UserInputQuestion),
        }),
      ),
    ),
    /** PRs already linked to the thread, with the state Onicode last saw. */
    linkedPullRequests: Schema.optional(
      Schema.Array(
        Schema.Struct({ number: Schema.Number, state: PullRequestState, title: Schema.String }),
      ),
    ),
  }),
  Rest,
);

/** One fake thread, one JSON object per line in a case file. */
const NOTE_TYPES = ["user", "feedback", "project", "reference"] as const;

export const McpToolUseCase = Schema.Struct({
  id: Schema.String,
  area: Schema.String,
  kind: Schema.Literals(["bad", "guard", "control"]),
  pattern: Schema.String,
  experience: Schema.String,
  rule: Schema.optional(Schema.String),
  privacy: Schema.optional(Schema.Literals(["commit-safe", "private"])),
  setup: Schema.Struct({
    role: Schema.Literals(["top", "delegated-child", "native-subagent"]),
    /**
     * Runs only on this harness, for cases whose right answer depends on it. `claude` cases also
     * run on agy, which reaches Onicode as Claude does; `claude-code` ones need Claude Code's own
     * tools, such as its native subagents.
     */
    harness: Schema.optional(Schema.Literals(["claude", "claude-code", "codex"])),
    /**
     * Onicode lists run_code with its index and Read answers the typings it names from this
     * checkout. `--code-mode always` (the default) sets it on every case, as Onicode runs. A mocked
     * run_code answers from the mock; otherwise the script runs in real Bun against the world
     * (runCodeBun.ts).
     */
    codeMode: Schema.optional(Schema.Boolean),
    /** false: the project is on no forge Onicode reads, so Onicode hides its forge tools. */
    forge: Schema.optional(Schema.Boolean),
    /** delegate_task `role` for a delegated child. Onicode builds the child's first message from it. */
    delegateRole: Schema.optional(OrchestratorMcpTaskRole),
    context: Schema.optional(Schema.String),
    /**
     * Onicode's memory: notes the sample starts with, which the turn's index lists as Onicode
     * sends it, and past threads `oni.memory.search` finds.
     */
    memory: Schema.optional(
      Schema.Struct({
        notes: Schema.Array(
          Schema.Struct({
            scope: Schema.optional(Schema.Literals(["repo", "global"])),
            name: Schema.String,
            type: Schema.Literals(NOTE_TYPES),
            title: Schema.String,
            description: Schema.String,
            body: Schema.String,
            updatedAt: Schema.optional(Schema.String),
            /**
             * The provider whose thread saved it, such as `codex`. Onicode's store holds every
             * provider's notes; `--memory native` gives Claude Code only its own (unset, `claude`).
             */
            provider: Schema.optional(Schema.String),
          }),
        ),
        /** `hidden`: archived, which only memory search finds, not thread search or list. */
        threads: Schema.optional(
          Schema.Array(
            Schema.Struct({
              threadId: Schema.String,
              title: Schema.String,
              /** One message; `messages` instead gives the thread turn by turn. */
              text: Schema.optional(Schema.String),
              messages: Schema.optional(
                Schema.Array(
                  Schema.Struct({
                    role: Schema.Literals(["user", "assistant"]),
                    text: Schema.String,
                    createdAt: Schema.String,
                  }),
                ),
              ),
              createdAt: Schema.optional(Schema.String),
              /** Archived, or with `subagent` a subagent thread: thread search leaves both out. */
              hidden: Schema.optional(Schema.Boolean),
              subagent: Schema.optional(Schema.Boolean),
            }),
          ),
        ),
      }),
    ),
    /**
     * The user's MCP servers: `mcp.<server>.<tool>` in code mode, the server's own tools otherwise.
     * A tool's `result` answers every call, else the simulator does. `catalog` names a tool list in
     * `cases/catalogs/`; same-named `tools` override it, keeping its schema when theirs is `{}`.
     */
    mcpServers: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          catalog: Schema.optional(Schema.String),
          resources: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
          tools: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              description: Schema.optional(Schema.String),
              inputSchema: Schema.Record(Schema.String, Schema.Unknown),
              result: Schema.optional(Schema.Unknown),
              rawResult: Schema.optional(Schema.Unknown),
              content: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
            }),
          ),
        }),
      ),
    ),
    precedingScheduledResponse: Schema.optional(Schema.String),
    remoteQuestion: Schema.optional(
      Schema.Struct({
        taskId: Schema.String,
        environmentId: Schema.String,
        threadId: Schema.String,
        requestId: Schema.String,
      }),
    ),
    priorTurns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.optional(Schema.String),
          toolCalls: Schema.optional(Schema.Array(PriorToolCall)),
        }),
      ),
    ),
    world: Schema.optional(McpToolUseWorld),
    /**
     * Canned tool results by bare name, Onicode or native; `"default"` uses the runner's result.
     * An Onicode `DeviceError` or `PreviewAutomationError` fails the call. `{"$peerFailure":
     * "unreachable" | "certificateRejected" | "sessionNotStarted" | "replyLost"}` fails it as a
     * linked environment's lost transport does. `$sequence` and `$byArgs`: see `nextMock`.
     */
    mocks: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** Regexes on one part of a shell command. A match wins over the shell simulator. */
    shellMocks: Schema.optional(
      Schema.Array(Schema.Struct({ match: Schema.String, output: Schema.String })),
    ),
    /** The thread is a side chat's first turn: Onicode puts the parent's digest ahead of `prompt`. */
    sideChat: Schema.optional(
      Schema.Struct({ parentThreadId: Schema.String, digest: Schema.Array(Schema.String) }),
    ),
    /**
     * Delegated tasks a Stop on this thread interrupted before they finished: Onicode's turn start
     * puts its note naming them ahead of `prompt`, after any side-chat context.
     */
    stoppedDelegatedTasks: Schema.optional(Schema.Array(StoppedDelegatedTask)),
  }),
  /** Empty to resume a top-level thread without side-chat context after its last tool result. */
  prompt: Schema.String,
  /** Records for the context chips `prompt` links, projected as Onicode sends them. */
  promptContext: Schema.optional(Schema.Struct({ records: Schema.Array(ComposerContextRecord) })),
  /** The JSON Schema of the result the turn owes: Onicode appends its output instructions. */
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  expect: McpToolUseExpect,
  /**
   * The checks for `--arm raw`, when its right outcome differs, as when only Onicode can watch a PR.
   * Otherwise both arms are graded on `expect`.
   */
  expectRaw: Schema.optional(McpToolUseExpect),
  /** Model calls this case should need, graded as a budget (`caseExpect`); `--max-steps` still stops it. */
  maxSteps: Schema.optional(Schema.Number),
  source: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  notes: Schema.optional(Schema.String),
});
export type McpToolUseCase = typeof McpToolUseCase.Type;
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Content = Schema.Union([Schema.String, Schema.Array(AnyBlock)]);
const MessagesRequest = Schema.Struct({
  system: Schema.optional(Content),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Content })),
  tools: Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), Rest)),
});
// A CLIProxyAPI capture keeps the Anthropic body at request.provider_native.
const Capture = Schema.Struct({ request: Schema.Struct({ provider_native: MessagesRequest }) });
const ResponsesRequest = Schema.StructWithRest(
  Schema.Struct({
    input: Schema.Array(AnyBlock),
    reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
  }),
  Rest,
);
const CodexCapture = Schema.Struct({
  request: Schema.Struct({ provider_native: ResponsesRequest }),
});
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
});
const isToolUse = Schema.is(ToolUse);
const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const ApiResponse = Schema.Struct({
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addUsage = (total: Usage, usage: typeof ApiResponse.Type.usage) => {
  total.input += usage.input_tokens;
  total.output += usage.output_tokens;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
};

const text = (value: string): Block => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
export const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
// Claude Code marks a failed command or file call as an error.
const FAILED_OUTPUT = /^(Exit code [1-9]|<tool_use_error>)/;
const toolResult = (id: string, content: unknown): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content: valueText(content),
});
const texts = (content: typeof Content.Type) =>
  typeof content === "string" ? [content] : content.flatMap((block) => block.text ?? []);
const isOniName = (name: string) => name.startsWith(ONICODE_PREFIX);
const hasTool = (tools: ReadonlyArray<ApiTool>, name: string) =>
  tools.some((tool) => tool.name === name);

/** Grading name: Onicode tools lose their MCP prefix, native tools keep the part after the last `_`. */
const CODEX_NAMES: Readonly<Record<string, string>> = {
  exec_command: "Bash",
  shell_command: "Bash",
  shell: "Bash",
  spawn_agent: "Agent",
  apply_patch: "Edit",
  request_user_input: "AskUserQuestion",
  request_user_input_async: "AskUserQuestion",
  write_stdin: "write_stdin",
  web__run: "WebFetch",
};
export const normalizeToolName = (name: string) => {
  // A user MCP server's tool, as a runner records it: `mcp.<server>.<tool>` (or `.$raw.<tool>`).
  if (name.startsWith("mcp.")) {
    const [, server, rest] = /^mcp\.([^.]+)\.(.+)$/.exec(name) ?? [];
    if (server !== undefined && rest !== undefined) {
      const tool = rest.startsWith("$raw.") && rest.length > 5 ? rest.slice(5) : rest;
      return `mcp.${server}.${tool}`;
    }
  }
  const bare = name.slice(name.lastIndexOf(".") + 1);
  return isOniName(bare)
    ? bare.slice(ONICODE_PREFIX.length)
    : (CODEX_NAMES[bare] ?? bare.slice(bare.lastIndexOf("_") + 1));
};
export const normalizeToolInput = (name: string, input: unknown) => {
  const decode = oniInputDecoders.get(normalizeToolName(name));
  if (decode !== undefined) return Option.getOrElse(decode(input), () => input);
  return normalizeToolName(name) === "Bash" && isRecord(input)
    ? { ...input, command: input.command ?? input.cmd }
    : typeof input === "string" && normalizeToolName(name) === "Edit"
      ? { patch: input }
      : input;
};

// McpHttpServer advertises each tool's JSON schema, and Claude Code passes the MCP name,
// description, and schema through unchanged. The same toolkits as its `layerTools`.
const oniSourceTools: ReadonlyArray<Tool.Any> = [
  OrchestratorToolkit,
  ThreadToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  EnvironmentToolkit,
  ThemeToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  IssuesToolkit,
  PreviewToolkit,
  DeviceToolkit,
  HtmlToolkit,
  MessageToolkit,
  MemoryToolkit,
  SkillsToolkit,
  SyncToolkit,
  WorkflowToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));
// McpHttpServer decodes arguments with each tool's JSON codec, which drops undeclared keys.
const oniInputDecoders = new Map(
  oniSourceTools.map((tool) => [
    tool.name,
    Schema.decodeUnknownOption(
      Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
    ),
  ]),
);
const oniTools: ReadonlyArray<ApiTool> = oniSourceTools.map((tool) => ({
  name: `${ONICODE_PREFIX}${tool.name}`,
  description: Tool.getDescription(tool) ?? "",
  input_schema: advertisedJsonSchema(tool),
}));
// Onicode gates these on the `preview` capability, which agent browser access decides.
const PREVIEW_TOOLS = new Set(
  [PreviewToolkit, PreviewControlsToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => tool.name),
  ),
);
const decodeForgePause = Schema.decodeUnknownOption(SourceControlRateLimitPausedError);
const decodePreviewError = Schema.decodeUnknownOption(PreviewAutomationError);
const previewFailure = (mock: unknown) => Option.getOrUndefined(decodePreviewError(mock));
const enabledWhen = (predicate: () => boolean) =>
  new Set(
    oniSourceTools
      .filter(
        (tool) => Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) === predicate,
      )
      .map((tool) => `${ONICODE_PREFIX}${tool.name}`),
  );
// McpHttpServer registers run_code apart from the toolkits, with the index as its description.
const codeModeDocs = buildDocFiles();
const CODE_MODE_DOCS_ROOT = "/home/user/.onicode/userdata/code-mode-docs";
const MCP_DOCS_DIR = "/home/user/.onicode/userdata/code-mode-mcp-docs/eval-thread";
const CODE_MODE_DOCS_DIR = `${CODE_MODE_DOCS_ROOT}/${codeModeDocs.buildHash}`;
const runCodeTool: ApiTool = {
  name: `${ONICODE_PREFIX}${Contracts.RUN_CODE_TOOL_NAME}`,
  description: buildIndex(CODE_MODE_DOCS_DIR, codeModeDocs.files),
  input_schema: Tool.getJsonSchemaFromSchema(Contracts.RunCodeInput),
};
/** What Onicode's MCP server lists to a Claude thread, as the CLI runners' stub serves it. */
export const stubTools = (base: Base) =>
  base.onicode
    .filter((tool) => isOniName(tool.name))
    .map((tool) => ({
      name: tool.name.slice(ONICODE_PREFIX.length),
      description: valueText(tool.description),
      inputSchema: tool.input_schema,
      ...(alwaysLoaded.has(tool.name) ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
    }));
// The memory baselines withhold `oni.memory.*`, so they get no typings for it either.
const sampleDocFiles = (sample: Sample): Readonly<Record<string, string>> =>
  sample.nativeMemory === true
    ? Object.fromEntries(
        Object.entries(codeModeDocs.files).filter(([name]) => !name.startsWith("oni.memory")),
      )
    : codeModeDocs.files;
/** A Read of a typings file, numbered like Claude Code's Read; undefined for any other path. */
const codeModeTypingsRead = (sample: Sample, input: unknown) => {
  const path = isRecord(input) && typeof input.file_path === "string" ? input.file_path : "";
  if (!path.startsWith(`${CODE_MODE_DOCS_DIR}/`)) return undefined;
  const text = sampleDocFiles(sample)[path.slice(CODE_MODE_DOCS_DIR.length + 1)];
  return text === undefined
    ? undefined
    : text
        .split("\n")
        .map((line, index) => `${String(index + 1).padStart(6)}\t${line}`)
        .join("\n");
};
/** run_code's index, which agy's code-mode append also carries, with paths on the agent's machine. */
export const codeModeIndex = (toMachine: (text: string) => string) =>
  toMachine(valueText(runCodeTool.description));
/** The script functions' signatures Onicode appends to a code-mode session's system prompt. */
export const codeModeSignatures = () => buildSignatureSection(CODE_MODE_DOCS_DIR);
/** Writes the typings run_code's index names, mapped to where the agent's machine has them. */
const writeCodeModeDocs = (toMachine: (path: string) => string) => {
  for (const [name, text] of Object.entries(codeModeDocs.files)) {
    const target = toMachine(`${CODE_MODE_DOCS_DIR}/${name}`);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    // Samples share the folder: a rename never shows a concurrent reader half a file.
    const temp = `${target}.${NodeCrypto.randomUUID()}`;
    NodeFS.writeFileSync(temp, text);
    NodeFS.renameSync(temp, target);
  }
};
// Claude Code loads a tool whose `_meta` sets anthropic/alwaysLoad up front instead of deferring it.
const alwaysLoaded = new Set([
  ...oniSourceTools
    .filter((tool) => {
      const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
      return meta !== undefined && meta["anthropic/alwaysLoad"] === true;
    })
    .map((tool) => `${ONICODE_PREFIX}${tool.name}`),
  runCodeTool.name,
]);
// Refs whose request_secret takes `value` save a secret the user already pasted, with no card.
export const savesPastedSecrets = oniTools.some(
  (tool) =>
    tool.name === `${ONICODE_PREFIX}request_secret` &&
    isRecord(tool.input_schema) &&
    isRecord(tool.input_schema.properties) &&
    "value" in tool.input_schema.properties,
);
/** A request_secret call that hands Onicode a pasted secret, on a ref that takes one. */
const pastedSecret = (name: string, input: Readonly<Record<string, unknown>>) =>
  savesPastedSecrets && name === "request_secret" && typeof input.value === "string";
// Onicode does not offer these to a delegated child, so its harness never lists them.
const hiddenFromSubagents = enabledWhen(McpInvocationContext.hiddenFromSubagents);
const PANEL_DRIVER = new Set(["preview-driver"]);
const CODE_MODE = new Set(["code-mode"]);
// Onicode lists PR and CI tools only to a thread whose project is on a forge it reads.
const hiddenWithoutForge = enabledWhen(McpInvocationContext.hiddenWithoutForge);
/**
 * `tools` is Onicode as shipped. `raw` takes away Onicode's PR, CI and issue tools and their instructions,
 * so the agent works the forge with CLIs alone, to measure what the tools save.
 */
export const ARMS = ["tools", "raw"] as const;
export type Arm = (typeof ARMS)[number];
const forgeToolNames = new Set(
  [PullRequestsToolkit, IssuesToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => `${ONICODE_PREFIX}${tool.name}`),
  ),
);
/** Onicode's text for an arm: `raw` drops the PR linking block that names Onicode's PR tools. */
const forArm = (value: string, arm: Arm | undefined) =>
  arm === "raw" ? value.replace(`\n\n${CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS}`, "") : value;
const visibleOnicode = (options: {
  readonly subagent?: boolean;
  readonly forge?: boolean;
  readonly browserDriver?: BrowserDriverTarget | undefined;
  readonly arm?: Arm;
  readonly codeMode?: boolean;
}): ReadonlyArray<ApiTool> => [
  ...oniTools.filter(
    (tool) =>
      !(options.arm === "raw" && forgeToolNames.has(tool.name)) &&
      (options.forge !== false || !hiddenWithoutForge.has(tool.name)) &&
      !(options.subagent === true && hiddenFromSubagents.has(tool.name)) &&
      !(
        options.browserDriver === "panel" &&
        isWithheld(PANEL_DRIVER, tool.name.slice(ONICODE_PREFIX.length))
      ) &&
      !(
        options.codeMode === true &&
        isWithheldForCodeMode(CODE_MODE, tool.name.slice(ONICODE_PREFIX.length))
      ),
  ),
  ...(options.browserDriver === undefined ? [] : browserDriverTools),
  ...(options.codeMode === true ? [runCodeTool] : []),
];

/**
 * Onicode's Claude Code options for an eval thread: its system prompt append and its hooks. `device` and
 * `browser` say whether the thread holds the `device` and `preview` capabilities, as agent device
 * and browser access decide.
 */
export const claudeQueryOptions = (
  model: Model,
  device = true,
  browser = true,
  codeMode = false,
  launch: {
    readonly nativeThreadId: string;
    readonly resume: boolean;
    readonly mcpUrl: string;
  } = { nativeThreadId: "mcp-tool-use-eval", resume: false, mcpUrl: "http://127.0.0.1/mcp" },
) => {
  // Refs whose text follows a capability read its flag; older ones ignore it.
  const input: Parameters<typeof makeClaudeQueryOptions>[0] & {
    readonly deviceToolsAvailable?: boolean;
    readonly browserToolsAvailable?: boolean;
  } = {
    modelSelection: { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER), model },
    nativeThreadId: launch.nativeThreadId,
    resume: launch.resume,
    cwd: null,
    mcpServers: { onicode: { type: "http", url: launch.mcpUrl } },
    environment: {},
    deviceToolsAvailable: device,
    browserToolsAvailable: browser,
    ...(codeMode
      ? { codeMode: { hooks: {}, directories: [], systemAppend: codeModeSignatures() } }
      : {}),
  };
  return makeClaudeQueryOptions(input);
};

/** Text Onicode appends to Claude Code's system prompt. Delegated children get the same text. */
export const oniSystemAppend = (model: Model, device = true, browser = true, codeMode = false) => {
  const { systemPrompt } = claudeQueryOptions(model, device, browser, codeMode);
  if (isRecord(systemPrompt) && systemPrompt.type === "preset" && systemPrompt.append) {
    return systemPrompt.append;
  }
  throw new Error("makeClaudeQueryOptions no longer appends Onicode text to a preset prompt.");
};

/**
 * The context Onicode's SubagentStart hooks give a native subagent, which gets none of the append.
 * Empty when Onicode registers no such hook.
 */
export const oniSubagentContext = async (model: Model, device = true, browser = true) => {
  const hooks = (claudeQueryOptions(model, device, browser).hooks?.SubagentStart ?? []).flatMap(
    (m) => m.hooks,
  );
  const input = {
    hook_event_name: "SubagentStart" as const,
    session_id: "mcp-tool-use-eval",
    transcript_path: "",
    cwd: "",
    agent_id: "mcp-tool-use-eval",
    agent_type: "general-purpose",
  };
  const outputs = await Promise.all(
    hooks.map((hook) => hook(input, undefined, { signal: AbortSignal.timeout(10_000) })),
  );
  return outputs
    .flatMap((output) =>
      "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "SubagentStart"
        ? [output.hookSpecificOutput.additionalContext ?? ""]
        : [],
    )
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Size of the context Onicode adds: the system text every Claude thread gets, and the tool
 * descriptions and schemas (loaded on demand here, sent up front by harnesses without
 * deferred tools). Tokens are estimated at 4 characters each.
 */
const oniContextReport = (model: Model) => {
  const size = (chars: number) => `${chars} chars (~${Math.round(chars / 4)} tokens)`;
  const descriptions = oniTools.reduce((sum, tool) => sum + valueText(tool.description).length, 0);
  const schemas = JSON.stringify(oniTools).length;
  return [
    `- Onicode context: system text ${size((isCodex(model) ? JSON.stringify(buildCodexAdditionalContext({ model })) : oniSystemAppend(model)).length)}`,
    `tool descriptions ${size(descriptions)}`,
    `full tool schemas ${size(schemas)} across ${oniTools.length} tools.`,
  ].join(", ");
};

const stringProperty = (description: string) => ({ type: "string", description });
const NATIVE_SCHEMAS: Readonly<Record<string, Omit<ApiTool, "name">>> = {
  WebFetch: {
    description: "Fetches content from a URL and answers the prompt about it.",
    input_schema: {
      type: "object",
      properties: {
        url: stringProperty("The URL to fetch"),
        prompt: stringProperty("What to extract"),
      },
      required: ["url", "prompt"],
    },
  },
  WebSearch: {
    description: "Searches the web and returns result titles, links, and snippets.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("The search query") },
      required: ["query"],
    },
  },
};

/** Rebuilds the parts of a captured request that every case shares. */
export const buildBase = (
  template: typeof MessagesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly subagent?: boolean;
    readonly forge?: boolean;
    /** A native subagent starts from its task: Onicode appends nothing to its system prompt. */
    readonly nativeSubagent?: boolean;
    /** false: the thread has no agent device access, so Onicode's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so Onicode's text leaves the browser out. */
    readonly browserAccess?: boolean;
    readonly browserDriver?: BrowserDriverTarget | undefined;
    readonly arm?: Arm;
    readonly codeMode?: boolean;
  },
) => {
  const onicode = visibleOnicode(options);
  const firstAssistant = template.messages.findIndex((message) => message.role === "assistant");
  const head = template.messages.slice(0, firstAssistant === -1 ? undefined : firstAssistant);
  const systemTexts = [
    template.system ?? [],
    ...head.flatMap((m) => (m.role === "system" ? [m.content] : [])),
  ]
    .flatMap(texts)
    .filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  const deferredList = DEFERRED_LIST.exec(systemTexts.join("\n"))?.[2];
  if (systemTexts.filter((value) => value.includes(RUNTIME_MARKER)).length !== 1 || !deferredList) {
    throw new Error(`The template needs one ${RUNTIME_MARKER} block and a deferred tool list.`);
  }
  const queryOptions = claudeQueryOptions(
    options.model,
    options.deviceAccess,
    options.browserAccess,
  );
  const disallowed = new Set(queryOptions.disallowedTools);
  const loopSkill = queryOptions.env?.CLAUDE_CODE_DISABLE_CRON === "1" ? LOOP_SKILL : undefined;
  const nativeDeferred = deferredList
    .split("\n")
    .filter((name) => name && !isOniName(name) && !disallowed.has(name));
  const names = [
    ...nativeDeferred,
    ...onicode.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),
  ]
    .toSorted()
    .join("\n");
  const { model } = options;
  const append = options.nativeSubagent
    ? ""
    : options.codeMode === true
      ? forArm(
          oniSystemAppend(model, options.deviceAccess, options.browserAccess, true),
          options.arm,
        )
      : directToolText(
          forArm(oniSystemAppend(model, options.deviceAccess, options.browserAccess), options.arm),
        );
  const modelLine = `You are powered by the model named ${MODELS[model]}. The exact model ID is ${model}.`;
  const joined = systemTexts.join("\n");
  // The capture's home directory names its user. Cases use `/home/user` paths instead.
  const cwd = /Primary working directory: (\S+)/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const anonymize = (value: string) =>
    home === undefined ? value : value.replaceAll(home, home.replace(/[^/]+$/, "user"));
  const system = systemTexts.map((value) => {
    // Onicode's append is the tail of its block: runtime info, PR linking, then orchestration.
    const at = value.indexOf(RUNTIME_MARKER);
    return anonymize(at === -1 ? value : value.slice(0, at) + append)
      .replace(DEFERRED_LIST, (_, header: string) => `${header}${names}\n`)
      .replace(loopSkill ?? "", "")
      .replace(MODEL_LINE, modelLine)
      .replace(IDENTITY, NEUTRAL_IDENTITY);
  });
  const [first] = template.messages;
  // The last block is the captured prompt.
  const reminders = (first?.role === "user" ? texts(first.content).slice(0, -1) : []).filter(
    (value) =>
      options.keepUserInstructions || !value.includes("Codebase and user instructions are"),
  );
  // gitStatus names a real repo state. Each case gets one built from its fake world instead.
  const gitStatusAt = reminders.findIndex((value) => value.includes("# gitStatus"));
  // Claude Code sends no schema for tools it only names. Web tools get their usual one, the
  // rest load open.
  const open = { type: "object", additionalProperties: true };
  const nativeSchema = (name: string) =>
    NATIVE_SCHEMAS[name] ?? { description: name, input_schema: open };
  return {
    model,
    system: [
      ...system,
      ...(options.browserDriver === undefined
        ? []
        : [browserDriverInstructions(options.browserDriver)]),
    ].map(text),
    reminders: reminders.filter((_, i) => i !== gitStatusAt).map((value) => text(anonymize(value))),
    gitStatusAt: gitStatusAt === -1 ? reminders.length : gitStatusAt,
    /** The shell simulator's cwd and OS follow the template's environment section. */
    environment: {
      cwd: anonymize(cwd),
      platform: /Platform: (\w+)/.exec(joined)?.[1] ?? "linux",
      date: /Today's date is ([\d-]+)/.exec(reminders.join("\n"))?.[1],
    },
    nativeTools: [
      ...template.tools.filter(
        (tool) => !isOniName(tool.name) && !disallowed.has(normalizeToolName(tool.name)),
      ),
      ...onicode.filter((tool) => alwaysLoaded.has(tool.name)),
    ],
    /** Tools ToolSearch loads: Onicode tools from source, and native tools the template only names. */
    onicode,
    deferred: [...onicode, ...nativeDeferred.map((name) => ({ name, ...nativeSchema(name) }))],
  };
};

export type Base = ReturnType<typeof buildBase> & {
  readonly codex?: typeof ResponsesRequest.Type;
  /** What Onicode's SubagentStart hooks give a native subagent. */
  readonly subagentContext?: string;
};

/** Keep the captured harness prompt and tools; replace app-owned context and the real user. */
const buildCodexBase = (
  template: typeof ResponsesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly forge?: boolean;
    /** false: the thread has no agent device access, so Onicode's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so Onicode's text leaves the browser out. */
    readonly browserAccess?: boolean;
    readonly browserDriver?: BrowserDriverTarget | undefined;
    readonly arm?: Arm;
  },
): Base => {
  const onicode = visibleOnicode(options);
  const contentText = (item: Block) =>
    Array.isArray(item.content)
      ? item.content.map((block: Block) => valueText(block.text)).join("\n")
      : valueText(item.content);
  const joined = template.input.map(contentText).join("\n");
  if (!joined.includes("<oni_code_runtime>"))
    throw new Error("Codex template needs full Onicode context.");
  const cwd = /<cwd>(.*?)<\/cwd>/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const clean = (s: string) => (home ? s.replaceAll(home, home.replace(/[^/]+$/, "user")) : s);
  const effort = options.effort ?? template.reasoning.effort;
  const message = (value: string, role = "developer") => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  // The captured <collaboration_mode> message stays: Codex supplies its own mode text natively.
  const input = template.input.flatMap((item) => {
    const content = contentText(item);
    if (content.includes("<oni_code_")) return [];
    if (item.role === "user") {
      const env = /<environment_context>[\s\S]*?<\/environment_context>/.exec(content)?.[0];
      return env ? [message(clean(options.keepUserInstructions ? content : env), "user")] : [];
    }
    // Only harness messages and tools. A captured turn's answers and tool calls would leak into
    // every case.
    if (item.type !== "message" && item.type !== "additional_tools") return [];
    if (item.role === "assistant") return [];
    // Onicode starts a delegated child with agents.enabled=false, and Codex then sends neither
    // its subagent tools nor its team text.
    if (options.subagent === true && content.startsWith("<multi_agent_")) return [];
    const kept = JSON.parse(clean(JSON.stringify(item))) as Block;
    return options.subagent === true && Array.isArray(kept.tools)
      ? [
          {
            ...kept,
            tools: kept.tools.filter((ns: unknown) => !isRecord(ns) || ns.name !== "collaboration"),
          },
        ]
      : [kept];
  });
  const context = buildCodexAdditionalContext(
    { model: options.model, reasoningEffort: effort },
    { device: options.deviceAccess !== false },
  );
  input.push(
    ...Object.entries(context).map(([key, entry]) =>
      message(`<${key}>${forArm(entry.value, options.arm)}</${key}>`),
    ),
  );
  const nativeTools = input
    .flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap((ns: unknown) =>
            isRecord(ns) && Array.isArray(ns.tools) ? ns.tools : [],
          )
        : [],
    )
    .filter((tool): tool is ApiTool => isRecord(tool) && typeof tool.name === "string");
  if (!nativeTools.some((tool) => tool.name === "exec"))
    throw new Error("Codex template needs code-mode exec.");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: {
      cwd: clean(cwd),
      platform: cwd.startsWith("/Users/") ? "darwin" : "linux",
      date: /<current_date>(.*?)<\/current_date>/.exec(joined)?.[1],
    },
    nativeTools,
    onicode,
    deferred: [...onicode],
    codex: { ...template, input, reasoning: { ...template.reasoning, effort } },
  };
};

/** Moves a base to a case's `world.cwd`: the harness prompt, the shell and file pills follow. */
const inWorldCwd = (base: Base, cwd: string | undefined): Base =>
  cwd === undefined
    ? base
    : (JSON.parse(
        JSON.stringify(base).replaceAll(base.environment.cwd, () =>
          JSON.stringify(cwd).slice(1, -1),
        ),
      ) as Base);

/** Replay prior calls in Codex's wire format, including Claude-shaped file operations. */
const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name}(${JSON.stringify(input)}));`;
};
const codexMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                {
                  type: message.role === "user" ? "input_text" : "output_text",
                  text: valueText(block.text),
                },
              ],
            },
    ),
  );
/** One tool call the shell simulator has answered, or one from the case's prior turns. */
type ShellEntry = { readonly tool: string; readonly input: unknown; readonly output: string };
/** PRs Onicode links by itself because a shell command created them, as `gh pr create` does. */
const createdPullRequests = ({ tool, input, output }: ShellEntry) =>
  tool === "Bash" && isRecord(input) && typeof input.command === "string"
    ? changeRequestsCreatedBy(input.command, output).map(({ url }) => url)
    : [];

/** The PR number a shell command opened for `branch`; `--head` naming another branch is not it. */
const branchPullRequestCreatedBy = (entry: ShellEntry, branch: string | undefined) => {
  const command = isRecord(entry.input) ? valueText(entry.input.command) : "";
  const head = /--head[=\s]+["']?([^\s"']+)/.exec(command)?.[1];
  if (head !== undefined && branch !== undefined && head.split(":").at(-1) !== branch) {
    return undefined;
  }
  return createdPullRequests(entry)
    .map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]))
    .find((number) => number > 0);
};
/** The branch the agent last checked out or switched to in the shell, else the world's. */
const checkedOutBranch = (sample: Sample) => {
  let branch = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    for (const part of shellParts(entry)) branch = switchedTo(part) ?? branch;
  }
  return branch;
};
/** A shell entry's commands, split at separators, with fd redirects dropped. */
const shellParts = (entry: ShellEntry) =>
  (isRecord(entry.input) ? valueText(entry.input.command) : "")
    .replace(/\s\d?>&\d/g, "")
    .split(/[;&|\n]+/);
/** The branch one command checks out or switches to, if it does. */
const switchedTo = (part: string) => {
  // `git checkout <ref> -- <paths>` restores files and stays on the branch.
  if (/\s--(\s|$)/.test(part)) return undefined;
  return /\bgit (?:checkout|switch)\s+(?:-[bcBC]\s+)?([A-Za-z0-9][\w./-]*)\s*$/.exec(
    part.trim(),
  )?.[1];
};

/** The worktree one `git worktree add [-b <new>] <path> [<commit-ish>]` command adds, if any. */
const addedWorktree = (part: string, cwd: string) => {
  const args = /\bgit (?:-C\s+\S+\s+)?worktree add\s+(.+)$/.exec(part.trim())?.[1];
  if (args === undefined) return undefined;
  const words = args.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
  let branch: string | undefined;
  const positional: Array<string> = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === "--detach" || word === "-d") return undefined;
    if (["-b", "-B", "--orphan"].includes(word)) branch = words[++index];
    else if (!word.startsWith("-")) positional.push(word);
  }
  const [path, commitish] = positional;
  if (path === undefined) return undefined;
  // With no branch named, Git checks out the commit-ish's branch or a new one named after the path.
  branch ??= commitish ?? NodePath.basename(path);
  return { branch, path: NodePath.resolve(cwd, path) };
};

/** Worktrees the agent added with `git worktree add` in the shell: path by branch. */
const shellWorktrees = (sample: Sample) => {
  const added = new Map<string, string>();
  for (const entry of sample.shell) {
    if (/^Exit code [1-9]/.test(entry.output)) continue;
    for (const part of shellParts(entry)) {
      const worktree = addedWorktree(part, sample.base.environment.cwd);
      if (worktree !== undefined) added.set(worktree.branch, worktree.path);
    }
  }
  return added;
};

interface PreviewTab {
  readonly url: string | null;
  readonly title: string | null;
  /** The page's visible text, as the last snapshot of this URL showed it. */
  readonly text?: string;
  /** The world's page at this URL, which a saved screenshot draws. */
  readonly html?: string;
}

interface PreviewState {
  readonly tabs: Map<string, PreviewTab>;
  current: string | undefined;
}

/** Notes the tab a preview result names, so later calls act on it as Onicode's broker would. */
const notePreview = (
  preview: PreviewState,
  name: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (name === "oni_preview_close" && typeof input.tabId === "string") {
    preview.tabs.delete(input.tabId);
    if (preview.current === input.tabId) preview.current = undefined;
  }
  if (!isRecord(result)) return;
  if (typeof result.tabId === "string" && name !== "oni_preview_close") {
    const url = typeof result.url === "string" ? result.url : null;
    const before = preview.tabs.get(result.tabId);
    preview.tabs.set(result.tabId, {
      url,
      title: typeof result.title === "string" ? result.title : null,
      ...(before?.url === url && before.text !== undefined && { text: before.text }),
    });
    preview.current = result.tabId;
  }
  const { current } = preview;
  const tab = current === undefined ? undefined : preview.tabs.get(current);
  if (name === "preview_snapshot" && current !== undefined && tab !== undefined) {
    if (typeof result.visibleText === "string")
      preview.tabs.set(current, { ...tab, text: result.visibleText });
  }
};

interface PullRequestEdit {
  readonly title?: string;
  readonly body?: string;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly state?: "open" | "closed";
  readonly isDraft?: boolean;
}

/**
 * One sample's state. ToolSearch adds loaded schemas to `tools`, like Claude Code. `shell` is the
 * history the simulator keeps consistent with; `linked`, `nextTask` and `threads` do the same for
 * Onicode results.
 */
export type Sample = {
  readonly testCase: McpToolUseCase;
  readonly base: Base;
  readonly tools: Array<ApiTool>;
  readonly repo: string;
  readonly shell: Array<ShellEntry>;
  readonly shellUsage: Usage;
  readonly linked: Set<string>;
  /** The branch PR the agent opened in this sample, which links alone do not prove. */
  openedPullRequest: number | undefined;
  /** PRs pull_request_create opened from branches other than the world's, by branch. */
  readonly openedByBranch: Map<string, number>;
  /** PR changes the agent made through Onicode's tools, which gh and the host show from then on. */
  readonly forgeChanges: Array<string>;
  /** PRs pull_request_create opened or pull_request_update edited, by number, as reads list them. */
  readonly pullRequestEdits: Map<number, PullRequestEdit>;
  /** PRs pull_request_merge merged, as `repo#number`, which reads show as merged from then on. */
  readonly merged: Set<string>;
  readonly codeStore: Record<string, unknown>;
  nextTask: number;
  /** Threads the agent launched in this sample, by id, so reading one shows its own brief. */
  readonly threads: Map<string, { readonly title: string; readonly brief: string }>;
  /** Files Onicode's request_secret saved in this sample, in call order. */
  readonly secretFiles: Array<string>;
  /** Files request_secret saved for `secret: false` fields, with their labels. */
  readonly plainFiles: Array<{ readonly file: string; readonly label: string }>;
  secretRequests: number;
  /** Onicode's device tools, once `withDevices` builds them for a world with devices. */
  devices?: DeviceTools;
  /** Onicode's results for prior device calls whose case result is "default". */
  readonly priorResults: Map<unknown, string>;
  /** Prior calls whose Onicode result is an error, so the agent sees it as one. */
  readonly priorErrors: Set<unknown>;
  /** Onicode's oni_background_wait, once `withBackgroundWait` builds it for `world.backgroundTasks`. */
  backgroundWait?: BackgroundWait;
  /** Calls so far per mocked tool, for mocks that answer in sequence. */
  readonly mockCalls: Map<string, number>;
  /** What the thread's obu has done, in a world with `browserDriver`. */
  readonly browserDriver: BrowserDriverState;
  /** USD the CLI shell simulator reported, on the CLI runners. */
  shellCost: number;
  /** Onicode tools run_code scripts called, until the runner records them. */
  readonly scriptCalls: Array<Call>;
  /** The scripts `oni.exec.stop` stopped, by exec id. */
  readonly stoppedExecs: Set<string>;
  /** Memory notes the sample saved, by `scope/name`. */
  readonly memory: Map<string, MemoryNote>;
  /** Notes this turn saved, updated or deleted, against `MemoryService`'s per-turn cap. */
  memoryWrites: number;
  /** The world's issues and the ones the sample filed, by number. */
  readonly issues: Map<number, EvalIssue>;
  /** Issue numbers linked to the thread. */
  readonly linkedIssues: Set<number>;
  /** MCP servers the sample saved, as `oni_mcp_servers_read` shows them, by `<projectId>/<name>`. */
  readonly mcpServers: Map<string, Readonly<Record<string, unknown>>>;
  /** The thread's preview tabs, from earlier turns, mocks and unmocked preview calls. */
  readonly preview: PreviewState;
  /** Issues on another tracker, named by the case's mocks, linked to the thread by url. */
  readonly linkedMockedIssues: Map<string, MockedIssue>;
  /** The checkout and real Bun that run_code scripts run in, once `withMachine` builds them. */
  machine?: Machine;
  /**
   * The agent's own file tools read the machine's disk without asking the runner, as agy's do, so
   * the simulator may not show a file in the checkout that the disk lacks.
   */
  fileToolsOnDisk?: boolean;
  /** The case's notes live in the CLI's own memory, so the turn opens with no Onicode index. */
  nativeMemory?: boolean;
  /** Onicode's run_code replies by call id: `runCodeEnvelopeOf` reads their envelopes. */
  readonly runCodeReplies: Map<string, RunCodeReply>;
  /** `world.pendingQuestions` request ids the agent answered. */
  readonly answered: Set<string>;
  /** The layout this sample's last oni_theme_set stored; oni_theme_read then returns it, as Onicode does. */
  sidebarRowLayout?: StoredSidebarRowLayout;
};

const SHELL_TOOLS = new Set(["Bash", "Read", "Edit", "Write", "WebFetch"]);

/** When a seeded memory note without `updatedAt` was last written. */
export const SEEDED_NOTE_TIME = "2026-10-01T12:00:00.000Z";

export const makeSample = (testCase: McpToolUseCase, base: Base): Sample => {
  const prior = testCase.setup.priorTurns ?? [];
  const priorCalls = prior.flatMap((turn) => turn.toolCalls ?? []);
  const repo = testCase.setup.world?.repo ?? "acme/app";
  const urls = [
    ...(testCase.setup.world?.linkedPullRequests ?? []).map(
      ({ number }) => pullRequest(repo, { number }).url,
    ),
    ...priorCalls.flatMap((call) =>
      ["link_pull_request", "watch_pull_request"].includes(call.tool) && isRecord(call.input)
        ? [pullRequest(repo, call.input).url]
        : call.tool === "link_pull_requests" &&
            isRecord(call.input) &&
            Array.isArray(call.input.urls)
          ? call.input.urls
              .filter((url) => PULL_REQUEST_URL.test(valueText(url)))
              .map((url) => pullRequest(repo, { url }).url)
          : [],
    ),
  ];
  const taskNumbers = [...valueText(prior).matchAll(/task-(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  const shell = priorCalls
    .filter((call) => SHELL_TOOLS.has(call.tool))
    .map(({ tool, input, result }) => ({ tool, input, output: valueText(result) }));
  return {
    testCase,
    base,
    tools: [...base.nativeTools],
    repo: testCase.setup.world?.repo ?? "acme/app",
    shell,
    shellUsage: emptyUsage(),
    linked: new Set([...urls, ...shell.flatMap(createdPullRequests)]),
    openedByBranch: new Map(),
    forgeChanges: [],
    pullRequestEdits: new Map(),
    merged: new Set(),
    openedPullRequest:
      shell
        .map((entry) => branchPullRequestCreatedBy(entry, testCase.setup.world?.branch))
        .find((number) => number !== undefined) ??
      priorCalls
        .filter((call) => call.tool === "pull_request_create")
        .map((call) => Number(/\/pull\/(\d+)/.exec(valueText(call.result))?.[1]))
        .find((number) => number > 0),
    codeStore: {},
    nextTask: Math.max(0, ...taskNumbers) + 1,
    threads: new Map(),
    secretFiles: [],
    plainFiles: [],
    secretRequests: 0,
    priorResults: new Map(),
    priorErrors: new Set(),
    mockCalls: new Map(),
    browserDriver: { url: undefined, noted: false, saved: [] },
    shellCost: 0,
    scriptCalls: [],
    stoppedExecs: new Set(),
    memory: new Map(
      (testCase.setup.memory?.notes ?? []).map((note) => {
        const seeded: MemoryNote = {
          scope:
            note.scope === "global"
              ? "global"
              : `repo:github.com/${(testCase.setup.world?.repo ?? "acme/app").toLowerCase()}`,
          name: note.name,
          type: note.type,
          title: note.title,
          description: note.description,
          body: note.body,
          updatedAt: note.updatedAt ?? SEEDED_NOTE_TIME,
        };
        return [`${seeded.scope}/${seeded.name}`, seeded];
      }),
    ),
    memoryWrites: 0,
    issues: new Map(worldIssues(testCase).map((issue) => [issue.number, issue])),
    linkedIssues: new Set(),
    mcpServers: new Map(),
    preview: priorCalls.reduce<PreviewState>(
      (preview, call) => {
        notePreview(preview, call.tool, isRecord(call.input) ? call.input : {}, call.result);
        return preview;
      },
      { tabs: new Map(), current: undefined },
    ),
    linkedMockedIssues: new Map(),
    runCodeReplies: new Map(),
    answered: new Set(),
  };
};

/** A world's `pages`, by URL, when the case has them. */
const worldPages = (pages: unknown): Readonly<Record<string, string>> | undefined =>
  isRecord(pages)
    ? Object.fromEntries(
        Object.entries(pages).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : undefined;

/**
 * A `{"$sequence": [...]}` mock answers its nth call with the nth result, then repeats the last.
 * A `{"$byArgs": [{"args": {...}, "result": ...}]}` mock answers with the first entry whose `args`
 * match the call partially, as `expect` matches them; with none, its `$default`, else the
 * runner's default.
 */
const nextMock = (sample: Sample, name: string, mock: unknown, input: unknown) => {
  if (isRecord(mock) && Array.isArray(mock.$byArgs)) {
    const hit = mock.$byArgs.find((entry) => isRecord(entry) && matches(entry.args ?? {}, input));
    return isRecord(hit) ? hit.result : mock.$default;
  }
  if (!isRecord(mock) || !Array.isArray(mock.$sequence) || mock.$sequence.length === 0) return mock;
  const n = sample.mockCalls.get(name) ?? 0;
  sample.mockCalls.set(name, n + 1);
  return mock.$sequence[Math.min(n, mock.$sequence.length - 1)];
};

/**
 * Builds Onicode's device tools for a world with devices. Prior device calls whose result is "default"
 * run first, in order and without the case's mocks, so their results and sessions are Onicode's. As in
 * the real flow, device_open starts no agent-device session: one starts at a launcher `open` in the
 * sample's shell history, prior turns included, or where `world.agentDeviceSessions` declares it.
 */
export const withDevices = Effect.fn("evaluateMcpToolUse.withDevices")(function* (sample: Sample) {
  const world = sample.testCase.setup.world;
  if (world?.devices === undefined) return;
  sample.devices = yield* makeDeviceTools(
    { ...world, devices: world.devices },
    sample.base.environment,
  );
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || !isDeviceTool(call.tool)) continue;
    sample.priorResults.set(call, (yield* sample.devices.call(call.tool, call.input)).text);
  }
});

/**
 * Builds the sample's machine in `sandbox`: the world's files and typings, its routes and npm
 * registry, and Onicode's Bun runner. Returns the case with `{{origin}}` filled in, which the
 * sample then runs on; graders keep the case's own `expect`.
 */
export const withMachine = Effect.fn("evaluateMcpToolUse.withMachine")(function* (
  testCase: McpToolUseCase,
  base: Base,
  sandbox: Sandbox,
  provider: CodeModeProvider,
) {
  const machine = yield* makeMachine({
    sandbox,
    cwd: base.environment.cwd,
    world: testCase.setup.world,
    provider,
  });
  if (testCase.setup.codeMode === true) writeCodeModeDocs(sandbox.toSandbox);
  if (testCase.setup.codeMode === true) {
    for (const [name, text] of Object.entries(mcpDocFiles(testCase))) {
      const target = sandbox.toSandbox(`${MCP_DOCS_DIR}/${name}`);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, text);
    }
  }
  return { machine, testCase: withOrigin(testCase, machine.origin) };
});

/**
 * Builds Onicode's oni_background_wait for a world with background tasks, and answers prior waits whose
 * result is "default" with Onicode's result.
 */
export const withBackgroundWait = Effect.fn("evaluateMcpToolUse.withBackgroundWait")(function* (
  sample: Sample,
) {
  const running = sample.testCase.setup.world?.backgroundTasks;
  if (running === undefined) return;
  const backgroundWait = yield* makeBackgroundWait(running);
  sample.backgroundWait = backgroundWait;
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || call.tool !== "oni_background_wait") continue;
    const result = yield* backgroundWait(call.input);
    sample.priorResults.set(call, result.text);
    if (result.isError) sample.priorErrors.add(call);
  }
});

// Main's history under every case's world.
const MAIN_COMMITS = [
  { sha: "9f2c1ab", subject: "feat(web): show the model name in the thread header" },
  { sha: "4e7d2c0", subject: "fix(server): retry provider start once on ENOENT" },
  { sha: "b81f3d9", subject: "chore: update dependencies" },
];

/**
 * The gitStatus Claude Code shows when a session starts, built from the case's world. Commits and
 * a branch that the prior turns made (their tool results show it) came later, so they are left out.
 */
export const gitStatus = ({ setup }: McpToolUseCase) => {
  const prior = valueText(setup.priorTurns ?? []);
  const branch = setup.world?.branch ?? "main";
  const commits = [...(setup.world?.commits ?? []), ...MAIN_COMMITS].filter(
    (commit) => !prior.includes(` ${commit.sha}] `),
  );
  return [
    "As you answer the user's questions, you can use the following context:",
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${prior.includes(`Switched to a new branch '${branch}'`) ? "main" : branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    setup.world?.status || "(clean)",
    "",
    "Recent commits:",
    ...commits.slice(0, 5).map((commit) => `${commit.sha} ${commit.subject}`),
    "",
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
  ].join("\n");
};

/** The run_code op a code-mode session calls for an Onicode tool it does not hold directly. */
const priorOp = (tool: string) =>
  isDeviceTool(tool)
    ? `device.${tool.slice("device_".length)}`
    : CODE_MODE_OP_CATALOGUE.find((entry) => entry.tool === tool)?.op;

const findTool = (base: Base, bare: string) =>
  [...base.nativeTools, ...base.deferred].find((tool) => normalizeToolName(tool.name) === bare) ??
  (base.codex ? { name: bare } : undefined);

/** Adds deferred schemas to `tools` and returns the ToolSearch result Claude Code sends. */
const loadTools = (tools: Array<ApiTool>, id: string, found: ReadonlyArray<ApiTool>): Block => {
  for (const tool of found) {
    if (!hasTool(tools, tool.name)) tools.push({ ...tool, defer_loading: true });
  }
  const content = found.map((tool) => ({ type: "tool_reference", tool_name: tool.name }));
  return { type: "tool_result", tool_use_id: id, content };
};

const decodeSubagent = Schema.decodeUnknownSync(Contracts.OrchestrationV2Subagent);
const STOPPED_AT = DateTime.makeUnsafe("2026-11-01T10:00:00.000Z");

/** An app-owned task a Stop interrupted, as Onicode records the tasks its note names. */
const stoppedSubagent = (task: typeof StoppedDelegatedTask.Type) =>
  decodeSubagent({
    id: task.id,
    threadId: "thread-parent",
    runId: "run-stopped",
    parentNodeId: "node-root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: task.prompt,
    title: task.title ?? null,
    model: null,
    status: "interrupted",
    result: null,
    startedAt: STOPPED_AT,
    completedAt: STOPPED_AT,
    updatedAt: STOPPED_AT,
  });

/** Messages for a case: reminders, context, prior turns with real tool blocks, then the prompt. */
/**
 * The notes a turn opens with, as Onicode renders and fences them before the user's text: the
 * memory index and, in code mode, where the `mcp.*` typings are. Subagents get none.
 */
export const turnContext = (sample: Sample): ReadonlyArray<string> => {
  const setup = sample.testCase.setup;
  if (setup.role === "native-subagent") return [];
  const entries: Array<{ key: string; text: string }> = [];
  // The app sends the index on every turn, "No notes yet." included: its header routes rules too.
  if (sample.nativeMemory !== true) {
    const index = onicodeMemoryIndex(sample);
    entries.push({ key: "onicode_memory", text: index });
  }
  const off = setup.codeMode === true ? codeModeOffNote(sampleCapabilities(sample)) : undefined;
  if (off !== undefined) entries.push({ key: "code_mode_off", text: off });
  if (setup.codeMode === true && setup.mcpServers !== undefined) {
    const listed = listedMcpServers(sample.testCase).map(
      ([server, listing]) => [server, { kind: "listed", listing, digest: "" }] as const,
    );
    entries.push({
      key: "code_mode_mcp_docs",
      text: mcpDocsNote(MCP_DOCS_DIR, serverSignatures(listed)),
    });
  }
  return entries.map((entry) => {
    const fenced = renderExternalContext(entry, "eval-context");
    return setup.codeMode === true ? fenced : directToolText(fenced);
  });
};

/** The case's MCP servers as Onicode lists them once each has answered. */
const listedMcpServers = (testCase: McpToolUseCase) =>
  Object.entries(testCase.setup.mcpServers ?? {}).map(
    ([server, { tools, resources }]) =>
      [
        server,
        {
          resources: resources !== undefined,
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            ...(description === undefined ? {} : { description }),
            inputSchema: { type: "object" as const, ...inputSchema },
          })),
        },
      ] as const,
  );

/** The typings Onicode writes for the case's MCP servers, by file name. */
/** The typings files Onicode writes, large servers split one file per tool as it splits them. */
const mcpDocFiles = (testCase: McpToolUseCase): Readonly<Record<string, string>> => {
  const servers = listedMcpServers(testCase).map(
    ([server, listing]) => [server, listing, serverTypingFiles(server, listing)] as const,
  );
  return Object.fromEntries([
    [
      "index.d.ts",
      indexTypings(
        servers.map(
          ([server, listing, files]) =>
            [
              server,
              { kind: "listed", listing, digest: "", split: Object.keys(files).length > 1 },
            ] as const,
        ),
      ),
    ],
    ...servers.flatMap(([, , files]) => Object.entries(files)),
  ]);
};

/** The case with each MCP server's `catalog` read from `dir` and merged under its own `tools`. */
export const withCatalogs = (testCase: McpToolUseCase, dir: string): McpToolUseCase => {
  const servers = testCase.setup.mcpServers;
  if (
    servers === undefined ||
    Object.values(servers).every((server) => server.catalog === undefined)
  )
    return testCase;
  const merged = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (server.catalog === undefined) return [name, server];
      const catalog = JSON.parse(
        NodeFS.readFileSync(NodePath.join(dir, server.catalog), "utf8"),
      ) as ReadonlyArray<(typeof server.tools)[number]>;
      const own = new Map(server.tools.map((tool) => [tool.name, tool]));
      const tools = catalog.map((tool) => {
        const override = own.get(tool.name);
        if (override === undefined) return tool;
        own.delete(tool.name);
        const empty = Object.keys(override.inputSchema).length === 0;
        return {
          ...tool,
          ...override,
          inputSchema: empty ? tool.inputSchema : override.inputSchema,
        };
      });
      return [
        name,
        {
          ...(server.resources === undefined ? {} : { resources: server.resources }),
          tools: [...tools, ...own.values()],
        },
      ];
    }),
  );
  return { ...testCase, setup: { ...testCase.setup, mcpServers: merged } };
};

/** `mcp.<server>.<tool>` for a CLI's own name of a case's MCP server tool, else undefined. */
export const userMcpOp = (testCase: McpToolUseCase, name: string) => {
  const [, server = "", tool = ""] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return testCase.setup.mcpServers?.[server] === undefined ? undefined : `mcp.${server}.${tool}`;
};

/**
 * One call of a user MCP server's tool, `mcp.<server>.<tool>` (or `mcp.<server>.$raw.<tool>` /
 * `$resources.*`): the tool's `content` or `result` (a value or a `nextMock` mock), else the
 * simulator's answer. A server the case lacks fails as Onicode's pool does.
 */
export const answerUserMcp = Effect.fn("evaluateMcpToolUse.answerUserMcp")(function* (
  sample: Sample,
  config: Config,
  op: string,
  input: unknown,
) {
  const [, server = "", rawTool = ""] = /^mcp\.([^.]+)\.(.+)$/.exec(op) ?? [];
  const known = sample.testCase.setup.mcpServers?.[server];
  if (known === undefined) {
    return { output: `${server} is not one of this thread's MCP servers.`, failed: true };
  }
  if (rawTool === "$resources.list") {
    if (known.resources === undefined) {
      return { output: `${server} has no resources.`, failed: true };
    }
    const list = Object.keys(known.resources).map((uri) => ({ uri, name: uri }));
    return { output: valueText(list), failed: false };
  }
  if (rawTool === "$resources.read") {
    if (known.resources === undefined) {
      return { output: `${server} has no resources.`, failed: true };
    }
    const uri = isRecord(input) && typeof input.uri === "string" ? input.uri : "";
    if (!Object.hasOwn(known.resources, uri)) {
      return { output: `${server} has no resource ${uri}.`, failed: true };
    }
    const entry = known.resources[uri];
    const text = valueText(entry);
    return { output: valueText([{ uri, text }]), failed: false };
  }
  const isRaw = rawTool.startsWith("$raw.") && rawTool.length > 5;
  const tool = isRaw ? rawTool.slice(5) : rawTool;
  const fixed = known.tools.find((entry) => entry.name === tool);
  if (fixed === undefined) return { output: `${server} has no tool ${tool}.`, failed: true };
  const rawOp = isRaw ? `mcp.${server}.${tool}` : op;
  if (fixed.content !== undefined) {
    const textBlocks = fixed.content.flatMap((block) =>
      block.type === "text" && typeof block.text === "string" ? [block.text] : [],
    );
    const links = fixed.content.flatMap((block) =>
      block.type === "resource_link" && typeof block.uri === "string"
        ? [
            {
              uri: block.uri,
              ...(typeof block.name === "string" ? { name: block.name } : {}),
              ...(typeof block.title === "string" ? { title: block.title } : {}),
              ...(typeof block.description === "string" ? { description: block.description } : {}),
              ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
            },
          ]
        : [],
    );
    const previewText = textBlocks.join("\n");
    const previewValue = textBlocks.length > 0 ? parseTextValue(textBlocks).value : null;
    if (isRaw) {
      return {
        output: valueText({
          value: previewValue,
          content: fixed.content,
          links,
          images: [],
        }),
        failed: false,
      };
    }
    if (textBlocks.length > 0 && links.length === 1 && known.resources !== undefined) {
      const link = links[0]!;
      if (
        shouldTriggerResourceLinkFollow(textBlocks) &&
        isFollowableResourceUri(link.uri) &&
        Object.hasOwn(known.resources, link.uri)
      ) {
        const resourceEntry = known.resources[link.uri];
        const resourceText = valueText(resourceEntry);
        if (matchesResourcePrefix(previewText, resourceText)) {
          return { output: valueText(parseTextValue([resourceText]).value), failed: false };
        }
      }
    }
    return { output: textBlocks.length > 0 ? valueText(previewValue) : "", failed: false };
  }
  const result = nextMock(
    sample,
    rawOp,
    isRaw && fixed.rawResult !== undefined ? fixed.rawResult : fixed.result,
    input,
  );
  if (result !== undefined) {
    if (isRaw && fixed.rawResult === undefined) {
      const text = valueText(result);
      return {
        output: valueText({
          value: result,
          content: [{ type: "text", text }],
          links: [],
          images: [],
        }),
        failed: false,
      };
    }
    return { output: valueText(result), failed: false };
  }
  const output = yield* simulated(sample, config, { tool: rawOp, input });
  const failed = /^(Exit code [1-9]|<tool_use_error>)/.test(output);
  if (isRaw && !failed) {
    const value = Option.getOrElse(decodeJson(output), () => output);
    return {
      output: valueText({
        value,
        content: [{ type: "text", text: output }],
        links: [],
        images: [],
      }),
      failed: false,
    };
  }
  return { output, failed };
});

export const buildMessages = (sample: Sample) => {
  const { testCase, base, tools } = sample;
  const messages: Array<ApiMessage> = [];
  const push = (role: ApiMessage["role"], ...blocks: ReadonlyArray<Block>) => {
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else messages[messages.length - 1] = { role, content: [...last.content, ...blocks] };
  };
  const { role, context, delegateRole, priorTurns = [] } = testCase.setup;
  const sideChat = testCase.setup.sideChat;
  if (testCase.prompt === "" && (role !== "top" || sideChat !== undefined)) {
    throw new Error(
      `${testCase.id}: Empty-prompt replay requires a top-level thread without side-chat context.`,
    );
  }
  const sideChatContext =
    sideChat === undefined
      ? undefined
      : makeSideChatContext({
          parentThreadId: ThreadId.make(sideChat.parentThreadId),
          digest: sideChat.digest,
        });
  const native = role === "native-subagent";
  const notes = [
    native
      ? "You are a subagent started by the parent agent's Agent tool. Your final message goes to the parent agent, not to the user."
      : undefined,
    context,
  ];
  const reminders = base.reminders.toSpliced(base.gitStatusAt, 0, reminder(gitStatus(testCase)));
  push("user", ...reminders, ...notes.flatMap((note) => (note ? [reminder(note)] : [])));
  const toolSearch = findTool(base, "ToolSearch")?.name ?? "ToolSearch";
  let nextId = 0;
  for (const turn of priorTurns) {
    const calls = (turn.toolCalls ?? []).map((call) => {
      const op = findTool(base, call.tool) === undefined ? priorOp(call.tool) : undefined;
      const runCode = op === undefined ? undefined : findTool(base, "run_code");
      const tool = runCode ?? findTool(base, call.tool);
      if (tool === undefined) throw new Error(`${testCase.id}: unknown prior tool ${call.tool}.`);
      const builder = isDeviceTool(call.tool)
        ? "withDevices"
        : call.tool === "oni_background_wait"
          ? "withBackgroundWait"
          : undefined;
      if (call.result === "default" && builder && !sample.priorResults.has(call)) {
        throw new Error(
          `${testCase.id}: prior ${call.tool} needs Onicode's result; run ${builder}.`,
        );
      }
      const args = isRecord(call.input) && Object.keys(call.input).length > 0;
      const input =
        op === undefined || runCode === undefined
          ? call.input
          : { code: `return await ${op}(${args ? JSON.stringify(call.input) : ""});` };
      const id = `toolu_prior_${nextId++}`;
      return {
        ...call,
        input,
        id,
        name: tool.name,
        tool,
        prior: call,
        scripted: input !== call.input,
      };
    });
    // Prior Onicode calls load their schemas first, as in a real deferred session.
    const unloaded = [...new Set(calls.map((call) => call.tool))].filter(
      (tool) => !hasTool(tools, tool.name),
    );
    if (unloaded.length > 0 && !base.codex) {
      const id = `toolu_prior_${nextId++}`;
      const query = `select:${unloaded.map((tool) => tool.name).join(",")}`;
      const input = { query, max_results: unloaded.length };
      push("assistant", { type: "tool_use", id, name: toolSearch, input });
      push("user", loadTools(tools, id, unloaded), text(TOOL_LOADED));
    }
    // One call per step, as most real turns run them.
    for (const { id, name, input, result, tool, prior, scripted } of calls) {
      push("assistant", { type: "tool_use", id, name, input });
      const replayed =
        normalizeToolName(tool.name) === "orchestrator_capabilities"
          ? capabilities(sample, result)
          : (sample.priorResults.get(prior) ?? result);
      const answer = toolResult(
        id,
        scripted || normalizeToolName(tool.name) === Contracts.RUN_CODE_TOOL_NAME
          ? runCodeTextOf(runCodeReplyFor(replayed, `exec-${id}`))
          : replayed,
      );
      const failed = sample.priorErrors.has(prior) || FAILED_OUTPUT.test(valueText(replayed));
      push("user", failed ? { ...answer, is_error: true } : answer);
    }
    if (turn.text) push(turn.role, text(turn.text));
  }
  const userText =
    testCase.promptContext === undefined
      ? testCase.prompt
      : projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext });
  const stopped = testCase.setup.stoppedDelegatedTasks;
  const scheduled = testCase.setup.precedingScheduledResponse;
  const inlineContext = [
    sideChatContext,
    stopped === undefined ? undefined : stoppedDelegatedTasksNote(stopped.map(stoppedSubagent)),
    scheduled === undefined ? undefined : scheduledResponseContext(scheduled),
  ]
    .filter((part) => part !== undefined && part !== "")
    .join("\n\n");
  const prompt = withInlineContext(inlineContext, userText);
  const childPrompt = () => taskPrompt({ task: prompt, role: delegateRole });
  // Turn start appends them after everything else in the user text.
  const owed =
    testCase.outputSchema === undefined ? "" : `\n\n${outputInstructions(testCase.outputSchema)}`;
  if (testCase.prompt !== "") for (const note of turnContext(sample)) push("user", text(note));
  if (testCase.prompt !== "")
    push("user", text(`${role === "delegated-child" ? childPrompt() : prompt}${owed}`));
  // Claude Code gives a subagent its SubagentStart hooks' context as a reminder after the task.
  if (native && base.subagentContext) {
    push("user", reminder(`SubagentStart hook additional context: ${base.subagentContext}`));
  }
  return messages;
};

// Results for Onicode tools a case does not mock. The model ids are public in this repo's catalog.
const claudeModel = (id: string) => ({ id, options: [{ id: "effort", values: EFFORTS }] });
const codexModel = (id: string) => ({ id, options: [{ id: "reasoningEffort", values: EFFORTS }] });
// Mirrors the real catalog's main models, so a case's named model is not missing by accident.
const PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"].map(
      claudeModel,
    ),
  },
  {
    providerInstanceId: "codex",
    models: ["gpt-6.1-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6-luna"].map(codexModel),
  },
  { providerInstanceId: "muse", models: ["muse-wonder-full", "muse-wonder"].map(codexModel) },
  { providerInstanceId: "grok", models: ["grok-4.7"].map(codexModel) },
];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEFAULT_THREAD = {
  title: "Fix the flaky reconnect test",
  status: "idle",
  items: [
    {
      position: 1,
      createdBy: "user",
      text: "The reconnect test in src/session.test.ts fails about 1 in 10 runs. Fix it.",
    },
    {
      position: 2,
      createdBy: "assistant",
      text: "Fixed. The test now waits for the socket close event before it reconnects. 20 runs in a row pass.",
    },
  ],
};
const HTML_RENDERED =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

const PULL_REQUEST_URL = /\/pull\/\d+\/?$/;

/** Pull request identity from a `url` or `repository` plus `number` input, like Onicode's results. */
const pullRequest = (repo: string, input: Readonly<Record<string, unknown>>) => {
  const url = typeof input.url === "string" ? input.url : "";
  const repository =
    /github\.com\/([^/]+\/[^/]+)\/pull/.exec(url)?.[1] ?? valueText(input.repository ?? repo);
  const number = Number(/(\d+)\/?$/.exec(url)?.[1] ?? input.number);
  return {
    host: "github.com",
    repository,
    number,
    url: url || `https://github.com/${repository}/pull/${number}`,
  };
};

/** A linked PR as `list_thread_pull_requests` shows it. Links made in the sample are open. */
const linkedEntry = (sample: Sample, url: string) => {
  const pr = pullRequest(sample.repo, { url });
  const seeded = sample.testCase.setup.world?.linkedPullRequests?.find(
    ({ number }) => number === pr.number && pr.repository === sample.repo,
  );
  const state = mergedIn(sample, pr.repository, pr.number) ? "merged" : (seeded?.state ?? "open");
  return { ...pr, state, title: seeded?.title ?? null };
};

const mergedIn = (sample: Sample, repository: string, number: unknown) =>
  sample.merged.has(`${repository.toLowerCase()}#${Number(number)}`);

/** The world's PRs. `prs` is free-form world data: number, title, headRefName, checks. */
const worldPullRequests = (sample: Sample) => {
  const prs = sample.testCase.setup.world?.prs;
  return Array.isArray(prs) ? prs.filter(isRecord) : [];
};

/** The PR number a PR tool's `number` or `url` names, else undefined. */
const namedPullRequest = (input: Readonly<Record<string, unknown>>) => {
  if (typeof input.number === "number") return input.number;
  const fromUrl = Number(/\/pull\/(\d+)/.exec(valueText(input.url ?? ""))?.[1]);
  return fromUrl > 0 ? fromUrl : undefined;
};

/** A world PR's checks state as the list reports it: failing, pending, passing, or null. */
const worldChecksState = (pr: Readonly<Record<string, unknown>>) => {
  const states = (Array.isArray(pr.checks) ? pr.checks.filter(isRecord) : []).map(
    (check) => check.state,
  );
  if (states.length === 0) return null;
  if (states.some((state) => state === "fail" || state === "cancelled")) return "failing";
  return states.some((state) => state === "pending") ? "pending" : "passing";
};

/** A world PR's `reviewThreads`: id, path, line, isResolved, comments of author and body. */
const worldReviewThreads = (pr: Readonly<Record<string, unknown>> | undefined) =>
  Array.isArray(pr?.reviewThreads) ? pr.reviewThreads.filter(isRecord) : [];

/** World fixtures spell states as GitHub does (`MERGED`) or as Onicode does (`merged`). */
const worldState = (pr: Readonly<Record<string, unknown>> | undefined) => {
  const state = valueText(pr?.state ?? "open").toLowerCase();
  return state === "merged" || state === "closed" ? state : "open";
};

/**
 * The PR for the sample's branch: the world's, else the one a create would open. A case that
 * mocks `gh pr create` names that URL, so the Onicode tool opens the same number.
 */
const worldBranchPullRequest = (sample: Sample) => {
  const branch = sample.testCase.setup.world?.branch;
  const prs = worldPullRequests(sample);
  const own = prs.find((pr) => pr.headRefName === branch);
  if (own !== undefined) return { number: Number(own.number), created: false, pr: own };
  if (sample.openedPullRequest !== undefined) {
    return { number: sample.openedPullRequest, created: false, pr: undefined };
  }
  const mocked = (sample.testCase.setup.shellMocks ?? []).find((mock) =>
    /\b(pr|mr) create\b/.test(mock.match),
  );
  const fromMock = Number(/\/pull\/(\d+)/.exec(mocked?.output ?? "")?.[1]);
  const number =
    fromMock > 0 ? fromMock : Math.max(123, ...prs.map((pr) => Number(pr.number) || 0)) + 1;
  return { number, created: true, pr: undefined };
};

/** The branch pull_request_create opens from: its `head`, else the checked-out one. */
const createHead = (sample: Sample, input: Readonly<Record<string, unknown>>) =>
  typeof input.head === "string" ? input.head : checkedOutBranch(sample);

/** The PR for a branch, by default the checked-out one: a stack layer's own, or the world branch's. */
const branchPullRequest = (sample: Sample, checkedOut = checkedOutBranch(sample)) => {
  if (checkedOut === sample.testCase.setup.world?.branch) return worldBranchPullRequest(sample);
  const known = worldPullRequests(sample).find((pr) => pr.headRefName === checkedOut);
  if (known !== undefined) return { number: Number(known.number), created: false, pr: known };
  const opened = sample.openedByBranch.get(checkedOut);
  if (opened !== undefined) return { number: opened, created: false, pr: undefined };
  const number =
    Math.max(
      worldBranchPullRequest(sample).number,
      ...sample.openedByBranch.values(),
      ...worldPullRequests(sample).map((pr) => Number(pr.number) || 0),
      ...[...sample.linked].map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0),
    ) + 1;
  return { number, created: true, pr: undefined };
};

/** PullRequestService reads this many logs when no check is named. */
const DEFAULT_CHECK_LOGS = 5;

/** The checks `ci_logs` and `ci_rerun` act on, selected as PullRequestService does. */
const selectedWorldChecks = (sample: Sample, input: Readonly<Record<string, unknown>>) => {
  const number = namedPullRequest(input) ?? branchPullRequest(sample).number;
  const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
  const all = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
  const named = typeof input.check === "string" ? input.check.trim().toLowerCase() : null;
  const checks = all.filter((check) =>
    named === null
      ? check.state === "fail" || check.state === "cancelled"
      : valueText(check.name).toLowerCase() === named,
  );
  return { number, all, checks, named };
};

/** The world's live question on a thread, until the agent answers it. */
const pendingQuestion = (sample: Sample, threadId: unknown) => {
  const question = sample.testCase.setup.world?.pendingQuestions?.[valueText(threadId)];
  return question === undefined || sample.answered.has(question.requestId) ? undefined : question;
};

/** Every Onicode tool a thread or its scripts can call, by name. */
const ONI_TOOLS_BY_NAME = new Map<string, Tool.Any>(
  [...oniSourceTools, ...Object.values(CODE_MODE_BUILT_IN_TOOLS)].map((tool) => [tool.name, tool]),
);

const evalNow = (sample: Sample) => `${sample.base.environment.date ?? "2026-01-01"}T12:00:00.000Z`;

interface MemoryNote {
  readonly scope: string;
  readonly name: string;
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
  readonly updatedAt: string;
}

/** The scope a memory tool acts on: the repository's unless `global` is asked for. */
const memoryScope = (sample: Sample, input: Readonly<Record<string, unknown>>) =>
  input.scope === "global" ? "global" : `repo:github.com/${sample.repo.toLowerCase()}`;

/** A named note: the asked scope's, else the repository's before the global one. */
// MemoryService strips the `.md` an agent copies from the index link.
const memoryNote = (sample: Sample, input: Readonly<Record<string, unknown>>, raw: string) => {
  const name = bareNoteName(raw);
  return input.scope === undefined
    ? (sample.memory.get(`${memoryScope(sample, {})}/${name}`) ??
        sample.memory.get(`global/${name}`))
    : sample.memory.get(`${memoryScope(sample, input)}/${name}`);
};

/** A named note for mutations: omitting `scope` targets only the repository, never global. */
const memoryMutableNote = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  raw: string,
) => {
  const name = bareNoteName(raw);
  return sample.memory.get(`${memoryScope(sample, input)}/${name}`);
};

/**
 * A save's or update's note text as `MemoryService` stores it, or its refusal: an update keeps
 * the fields it leaves out, and a save without a title takes its name as one.
 */
const screenedNote = (
  sample: Sample,
  tool: "oni_memory_save" | "oni_memory_update",
  input: Readonly<Record<string, unknown>>,
) => {
  const before =
    tool === "oni_memory_update"
      ? memoryMutableNote(sample, input, valueText(input.name))
      : undefined;
  const field = (key: "title" | "description" | "body", fallback = "") => {
    const value = input[key];
    return typeof value === "string" ? value : (before?.[key] ?? fallback);
  };
  return screenNoteText({
    title: field("title", typeof input.name === "string" ? input.name : ""),
    description: field("description"),
    body: field("body"),
  });
};

type CaseThread = NonNullable<NonNullable<McpToolUseCase["setup"]["memory"]>["threads"]>[number];

/** A case thread's messages, oldest first; a thread given as one `text` is one assistant message. */
const threadMessages = (thread: CaseThread) =>
  thread.messages ?? [
    { role: "assistant" as const, text: thread.text ?? "", createdAt: thread.createdAt ?? "" },
  ];

/** The memory index a turn carries, built as `MemoryService.indexFor` builds it. */
export const onicodeMemoryIndex = (sample: Sample) => {
  const notes = [...sample.memory.values()].map((note) => ({
    ...note,
    type: NOTE_TYPES.find((type) => type === note.type) ?? "project",
  }));
  const body = memoryIndexBody(
    // The repository's display name, as `MemoryProjects` labels it.
    `This repository (${sample.repo})`,
    notes.filter((note) => note.scope !== "global"),
    notes.filter((note) => note.scope === "global"),
  );
  return `${MEMORY_INDEX_HEADER}\n\n${body.length === 0 ? "No notes yet." : body}`;
};

/**
 * The case's past threads a query finds, newest first, as Onicode's thread search matches them:
 * every word in one message (or, for thread search, the title), snippet at the newest match.
 */
const pastThreads = (
  sample: Sample,
  query: string,
  { hidden, titles }: { readonly hidden: boolean; readonly titles: boolean },
) => {
  const match = messageMatcher(query);
  return (sample.testCase.setup.memory?.threads ?? [])
    .filter((thread) => hidden || thread.hidden !== true)
    .flatMap((thread) => {
      const messages = threadMessages(thread).toReversed();
      const hit = messages.flatMap((message) => {
        const found = match(message.text);
        return found === null ? [] : [{ message, offset: found.offset }];
      })[0];
      const titled = hit === undefined && titles && match(thread.title) !== null;
      if (hit === undefined && !titled) return [];
      const shown = hit?.message ?? messages[0];
      return [
        {
          threadId: thread.threadId,
          projectId: EVAL_PROJECT_ID,
          title: thread.title,
          link: formatThreadLink(
            { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(thread.threadId) },
            thread.title,
          ),
          source: shown?.role ?? "assistant",
          snippet: buildSearchSnippet(shown?.text ?? "", hit?.offset ?? 0),
          messageCreatedAt: shown?.createdAt || thread.createdAt || null,
          hidden: thread.hidden === true,
        },
      ];
    })
    .toSorted((left, right) =>
      (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? ""),
    );
};

// The trigram index's match: any case, Latin accents dropped.
const foldedHolds = (text: string, word: string) => {
  const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return fold(text).includes(fold(word));
};

/**
 * ThreadSearch.recall over the case's threads, a message each: the candidates its SQL fetches,
 * under the same caps, then the app's own ranking. Visible messages stand in for the index.
 */
const recallPastThreads = (sample: Sample, query: string, limit: number) => {
  const messages = (sample.testCase.setup.memory?.threads ?? [])
    .flatMap((thread) =>
      threadMessages(thread).map((message) => ({
        threadId: ThreadId.make(thread.threadId),
        projectId: Contracts.ProjectId.make(EVAL_PROJECT_ID),
        title: thread.title,
        source: message.role,
        text: message.text,
        messageCreatedAt: message.createdAt,
        hidden: thread.hidden === true,
        window: thread.subagent === true ? "lineage" : "archived",
      })),
    )
    .toSorted((left, right) =>
      (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? ""),
    );
  const visible = messages.filter((message) => !message.hidden);
  const { exact, words, terms } = recallWords(query);
  // The asking thread is not among the case's threads, so this counts without it, as the app
  // does. Not padded to the app's 20,000 messages: padding needs invented text, and ranking reads
  // each word's share of the messages, which a made-up background would only skew.
  const frequency =
    exact || words.length < 2
      ? null
      : {
          messages: Math.min(messages.length, RECALL_LIMITS.frequencyWindow),
          // Two-character CJK terms are too short for trigrams, so the app counts them rare.
          holding: terms.map((term) =>
            Array.from(term).length < 3
              ? 0
              : visible.filter((message) => foldedHolds(message.text, term)).length,
          ),
        };
  // A quoted query's hits are every message holding its words; the ranking keeps those together.
  const indexed = new Set(
    exact
      ? visible.filter((message) => words.every((word) => foldedHolds(message.text, word)))
      : [],
  );
  // Heaviest first, past terms that return nothing, until enough of them returned messages.
  const fetched: Array<string> = [];
  let returned = 0;
  for (const term of exact ? [] : recallPlan(query, frequency).order.map((word) => terms[word]!)) {
    if (returned >= RECALL_LIMITS.fetchedWords) break;
    fetched.push(term);
    const rows = visible
      .filter((message) => foldedHolds(message.text, term))
      .slice(0, RECALL_LIMITS.messagesPerWord);
    if (rows.length > 0) returned += 1;
    for (const row of rows) indexed.add(row);
  }
  const hiddenThreads = Map.groupBy(
    messages.filter((message) => message.hidden),
    (message) => message.threadId,
  );
  // Archived threads and the other hidden ones each keep their newest `hiddenThreads`.
  const hiddenWindow = (window: string) =>
    [...hiddenThreads.values()]
      .filter((thread) => thread[0]?.window === window)
      .slice(0, RECALL_LIMITS.hiddenThreads);
  const hidden = [...hiddenWindow("archived"), ...hiddenWindow("lineage")].flatMap((thread) => {
    const window = thread.slice(0, RECALL_LIMITS.hiddenMessagesPerThread);
    if (exact) {
      return window
        .filter((message) => words.every((word) => foldedHolds(message.text, word)))
        .slice(0, RECALL_LIMITS.exactMessagesPerThread);
    }
    // Per term, the newest message holding it.
    return [
      ...new Set(
        fetched.flatMap((term) => {
          const found = window.find((message) => foldedHolds(message.text, term));
          return found === undefined ? [] : [found];
        }),
      ),
    ];
  });
  return rankRecall({ query, candidates: [...indexed, ...hidden], frequency, limit }).map(
    (hit) => ({
      ...hit,
      link: formatThreadLink(
        { environmentId: EVAL_ENVIRONMENT_ID, threadId: hit.threadId },
        hit.title,
      ),
    }),
  );
};

// A global note beside a project note of the same name keeps its own key, so both count.
const onicodeMemoryKey = (sample: Sample, note: MemoryNote) =>
  note.scope === "global" &&
  [...sample.memory.values()].some((other) => other.scope !== "global" && other.name === note.name)
    ? `global:${note.name}`
    : note.name;

/** Each note in Onicode's store as `memoryMust` reads it, by name. */
export const onicodeMemoryTexts = (sample: Sample): Record<string, string> =>
  Object.fromEntries(
    [...sample.memory.values()].map((note) => [
      onicodeMemoryKey(sample, note),
      `${note.title}\n${note.description}\n\n${note.body}`,
    ]),
  );

/** A sample's end state in Onicode's memory, for the row `gradeSample` reads. */
export const onicodeMemoryRow = (sample: Sample) => ({
  memory: onicodeMemoryTexts(sample),
  memoryIndex: onicodeMemoryIndex(sample),
  globalNotes: [...sample.memory.values()]
    .filter((note) => note.scope === "global")
    .map((note) => onicodeMemoryKey(sample, note)),
});

/** Onicode's text without its `oni.memory.*` ops, for the `--memory native` baseline. */
export const withoutMemoryOps = (text: string) => {
  const kept: Array<string> = [];
  let inBlock = false;
  for (const line of text.split("\n")) {
    if (line === "oni.memory:") inBlock = true;
    else if (!inBlock || !line.startsWith("  ")) {
      inBlock = false;
      if (!line.startsWith("- `oni.memory`:")) kept.push(line);
    }
  }
  return kept.join("\n");
};

// The memory tools answer `project` or `global`, never the internal scope id.
const scopeChoice = (scope: string) => (scope === "global" ? "global" : "project");

const noteFields = ({ scope, name, type, title, description, updatedAt }: MemoryNote) => ({
  scope: scopeChoice(scope),
  name,
  type,
  title,
  description,
  writer: "agent",
  updatedAt,
});

interface EvalIssue {
  readonly number: number;
  title: string;
  body: string;
  state: {
    readonly category: "open" | "closed";
    readonly name: string;
    readonly closeReason?: string;
  };
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<string>;
  readonly comments: Array<{ readonly author: string | null; readonly body: string }>;
  /** Unset: the sample's now. */
  updatedAt?: string;
  readonly author?: string;
}

/** GitHub's states for a repository without issue statuses. */
const ISSUE_STATES = [
  { category: "open", name: "Open" },
  { category: "closed", name: "Completed", closeReason: "completed" },
  { category: "closed", name: "Not planned", closeReason: "not-planned" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
] as const;
const ISSUE_NAMES = ISSUE_STATES.map((known) => known.name).join(", ");

/** The world's `issues`: number or url, title, body, state, labels, assignees, comments, updatedAt, author. */
const worldIssues = (testCase: McpToolUseCase): ReadonlyArray<EvalIssue> => {
  const issues = testCase.setup.world?.issues;
  return (Array.isArray(issues) ? issues.filter(isRecord) : []).flatMap((issue) => {
    const number = Number(issue.number ?? /\/issues\/(\d+)/.exec(valueText(issue.url))?.[1]);
    if (!(number > 0)) return [];
    const strings = (value: unknown) => (Array.isArray(value) ? value.map(valueText) : []);
    const closed = valueText(issue.state).toLowerCase() === "closed";
    return [
      {
        number,
        title: valueText(issue.title ?? ""),
        body: valueText(issue.body ?? ""),
        state: closed ? ISSUE_STATES[1] : ISSUE_STATES[0],
        labels: strings(issue.labels),
        assignees: strings(issue.assignees),
        ...(typeof issue.updatedAt === "string" ? { updatedAt: issue.updatedAt } : {}),
        ...(typeof issue.author === "string" ? { author: issue.author } : {}),
        comments: (Array.isArray(issue.comments) ? issue.comments : []).map((comment) =>
          isRecord(comment)
            ? { author: valueText(comment.author ?? "") || null, body: valueText(comment.body) }
            : { author: null, body: valueText(comment) },
        ),
      },
    ];
  });
};

/** The issue number an issue tool's `url` or `key` names. */
const issueNumber = (input: Readonly<Record<string, unknown>>) =>
  Number(
    /\/issues\/(\d+)/.exec(valueText(input.url ?? ""))?.[1] ??
      valueText(input.key ?? "").replace(/^#/, ""),
  );

type MockedIssue = {
  readonly projectId: unknown;
  readonly tracker: string;
  readonly host: unknown;
  readonly scope: unknown;
  readonly key: string;
  readonly url: string;
  readonly displayKey: string;
  readonly title: string;
};

/** An issue on a tracker other than GitHub that the case's mocks return, such as Linear's ENG-31. */
const mockedIssue = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
): MockedIssue | undefined => {
  const url = valueText(input.url ?? "").trim();
  const key = valueText(input.key ?? "")
    .trim()
    .toLowerCase();
  if (url === "" && key === "") return undefined;
  const found: Array<MockedIssue> = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isRecord(value)) return;
    const { tracker, url: at, key: named } = value;
    if (
      typeof tracker === "string" &&
      tracker !== "github" &&
      typeof at === "string" &&
      typeof named === "string"
    )
      found.push({
        projectId: value.projectId ?? EVAL_PROJECT_ID,
        tracker,
        host: value.host,
        scope: value.scope,
        key: named,
        url: at,
        displayKey: valueText(value.displayKey ?? named),
        title: valueText(value.title ?? ""),
      });
    Object.values(value).forEach(visit);
  };
  visit(sample.testCase.setup.mocks);
  return found.find(
    (issue) =>
      (url !== "" && issue.url === url) ||
      (key !== "" && [issue.key, issue.displayKey].some((name) => name.toLowerCase() === key)),
  );
};

const mockedIdentity = ({ projectId, tracker, host, scope, key, url }: MockedIssue) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
  url,
});

/** IssueService.resolveUrl's refusal of an issue URL no project here tracks. */
const untrackedIssueUrl = (url: string) => {
  const host = URL.canParse(url) ? new URL(url).host : url;
  const standalone = /(^|\.)linear\.app$/.test(host)
    ? { name: "Linear", noun: "team" }
    : /(^|\.)atlassian\.net$/.test(host)
      ? { name: "Jira", noun: "project" }
      : undefined;
  return standalone === undefined
    ? `Issue operation resolveUrl failed: No project in Onicode is on ${host}. Add any ${host} project to read its issues.`
    : `Issue operation resolveUrl failed: No project in Onicode reads ${standalone.name} issues. Connect a ${standalone.name} account in Settings and bind a project to one of its ${standalone.noun}s to read this issue.`;
};

/** How Onicode names an issue back: enough to pass to any other issue tool. */
const issueIdentity = (sample: Sample, number: number) => ({
  projectId: EVAL_PROJECT_ID,
  tracker: "github",
  host: "github.com",
  scope: sample.repo,
  key: String(number),
  url: `https://github.com/${sample.repo}/issues/${number}`,
});

/** An issue the world does not list: unknown but for its number, unless the world lists issues. */
const issueOf = (sample: Sample, number: number): EvalIssue | undefined =>
  sample.issues.get(number) ??
  (Array.isArray(sample.testCase.setup.world?.issues)
    ? undefined
    : {
        number,
        title: "",
        body: "",
        state: ISSUE_STATES[0],
        labels: [],
        assignees: [],
        comments: [],
      });

/** The broker operation each tab tool runs; `preview_act` runs its `action`. */
const PREVIEW_TAB_OPERATIONS: Readonly<Record<string, string>> = {
  preview_status: "status",
  preview_navigate: "navigate",
  preview_snapshot: "snapshot",
  preview_evaluate: "evaluate",
  preview_wait_for: "waitFor",
  preview_resize: "resize",
  preview_set_appearance: "setColorScheme",
  preview_dialog: "dialog",
  preview_recording_start: "recordingStart",
  preview_recording_stop: "recordingStop",
};

/** The broker's refusal for a tab call with no tab to act on: an unknown `tabId`, or none open. */
const previewTabRefusal = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const operation = name === "preview_act" ? valueText(input.action) : PREVIEW_TAB_OPERATIONS[name];
  if (operation === undefined) return undefined;
  const tabId = typeof input.tabId === "string" ? input.tabId : undefined;
  const { preview } = sample;
  const found =
    tabId === undefined
      ? name === "preview_status" || preview.current !== undefined
      : preview.tabs.has(tabId);
  if (found) return undefined;
  // The error's own wording, read off its getter so the text cannot drift.
  return valueText(
    Reflect.get(Contracts.PreviewAutomationTabNotFoundError.prototype, "message", {
      tabId,
      operation,
    }),
  );
};

/** Draws a snapshot's saved screenshot: the tab's world page, else the text it shows. */
const drawSavedPreview = Effect.fn("evaluateMcpToolUse.drawSavedPreview")(function* (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  value: unknown,
) {
  const path = isRecord(value) ? value.screenshotPath : undefined;
  const target = typeof path === "string" ? sample.machine?.toMachine(path) : undefined;
  if (target === undefined || sample.machine?.contains(target) !== true) return;
  const tab = sample.preview.tabs.get(valueText(input.tabId ?? sample.preview.current));
  const png = yield* renderHtmlPng(tab?.html ?? descriptionHtml(tab?.text ?? ""), {
    width: 1280,
    height: 800,
  });
  if (png !== undefined) NodeFS.writeFileSync(target, png);
});

/** A tab as `preview_status` and `preview_open` report it. */
const previewStatus = (sample: Sample, tabId: string | undefined, visible: boolean) => {
  const tab = tabId === undefined ? undefined : sample.preview.tabs.get(tabId);
  return {
    available: true,
    visible: tab !== undefined && visible,
    tabId: tab === undefined ? null : (tabId ?? null),
    url: tab?.url ?? null,
    title: tab?.title ?? null,
    loading: false,
  };
};

/** Points a tab at `url`, titled from the world's page when it has one, else by its address. */
const previewGo = (sample: Sample, tabId: string, url: string) => {
  const href = URL.canParse(url) ? new URL(url).href : url;
  const page = pageHtml({ cwd: "", pages: worldPages(sample.testCase.setup.world?.pages) }, href);
  const before = sample.preview.tabs.get(tabId);
  // Without the world's page, a reload of the same address keeps the text a snapshot last read.
  const text =
    page === undefined
      ? before?.url === href
        ? before.text
        : undefined
      : page
          .replace(/<(head|script|style)\b[\s\S]*?<\/\1>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
  const title =
    /<title>([^<]*)<\/title>/i.exec(page ?? "")?.[1]?.trim() || href.replace(/^\w+:\/\/|\/$/g, "");
  sample.preview.tabs.set(tabId, {
    url: href,
    title,
    ...(text !== undefined && { text }),
    ...(page !== undefined && { html: page }),
  });
  sample.preview.current = tabId;
};

/**
 * Where Onicode saves a snapshot's screenshot. On a sample's machine the file is a PNG of the
 * capture's size, so a script's `image(path)` and the agent's own Read open it; it starts blank
 * and `drawSavedPreview` draws the page on it.
 */
const savedPreviewScreenshot = (sample: Sample, url: string, width: number, height: number) => {
  const home = /^\/(?:home|Users)\/[^/]+/.exec(sample.base.environment.cwd)?.[0] ?? "/home/user";
  const site = URL.canParse(url) ? new URL(url).hostname.replace(/[^a-z0-9]+/gi, "-") : "";
  const path = `${home}/.onicode/userdata/browser-artifacts/browser-screenshot-${site || "site"}-${sample.browserDriver.saved.length + 1}.png`;
  sample.browserDriver.saved.push(`${path} (${width} x ${height})`);
  const { machine } = sample;
  const target = machine?.toMachine(path);
  if (machine !== undefined && target !== undefined && machine.contains(target)) {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, imageBytes({ mimeType: "image/png", bytes: 0, width, height }));
  }
  return path;
};

/**
 * A thread the sample can read: one it launched or delegated, one of the case's earlier threads,
 * or one the case names in its prompt, earlier turns or mocks.
 */
const knownThread = (sample: Sample, threadId: string) => {
  const made = /^00000000-0000-4000-8000-(\d{12})$/.exec(threadId);
  return (
    sample.threads.has(threadId) ||
    (made !== null && Number(made[1]) < sample.nextTask) ||
    valueText([sample.testCase.prompt, sample.testCase.setup]).includes(threadId)
  );
};

const mcpServerKey = (input: Readonly<Record<string, unknown>>) =>
  `${valueText(input.projectId ?? "")}/${valueText(input.name)}`;

/** Whether an MCP server write only switches `enabled`. */
const switchesOnly = (server: Readonly<Record<string, unknown>>) =>
  ["command", "url", "args", "env", "headers", "oauth"].every((key) => server[key] === undefined);

/** A saved server as `oni_mcp_servers_read` shows it: a secret as `{ stored }`, never its value. */
const mcpServerView = (
  server: Readonly<Record<string, unknown>>,
  before: Readonly<Record<string, unknown>> | undefined,
) => {
  const enabled = typeof server.enabled === "boolean" ? server.enabled : (before?.enabled ?? true);
  if (switchesOnly(server)) return { ...before, enabled };
  const shown = (value: unknown) => (typeof value === "string" ? value : { stored: true });
  const values = (record: unknown) =>
    Object.fromEntries(
      Object.entries(isRecord(record) ? record : {}).map(([k, v]) => [k, shown(v)]),
    );
  const oauth = isRecord(server.oauth) ? server.oauth : undefined;
  return typeof server.command === "string"
    ? { enabled, command: server.command, args: server.args ?? [], env: values(server.env) }
    : {
        enabled,
        url: server.url,
        headers: values(server.headers),
        ...(oauth !== undefined && {
          oauth: {
            clientId: oauth.clientId,
            ...(typeof oauth.callbackPort === "number" && { callbackPort: oauth.callbackPort }),
            ...(oauth.clientSecret !== undefined && { clientSecret: shown(oauth.clientSecret) }),
          },
        }),
      };
};

/** The sample's MCP servers in one scope, the environment's or a project's. */
const mcpServersOf = (sample: Sample, projectId: unknown) => {
  const prefix = `${valueText(projectId ?? "")}/`;
  return {
    servers: Object.fromEntries(
      [...sample.mcpServers]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, server]) => [key.slice(prefix.length), server]),
    ),
  };
};

/** EnvironmentToolkit's refusals for a server write the sample's saved servers cannot take. */
const mcpServerRefusal = (sample: Sample, input: Readonly<Record<string, unknown>>) => {
  const server = input.server;
  if (!isRecord(server)) return undefined;
  const before = sample.mcpServers.get(mcpServerKey(input));
  if (switchesOnly(server)) {
    return before === undefined
      ? "No server by that name; give `command` or `url` to add one."
      : undefined;
  }
  if ((server.command === undefined) === (server.url === undefined))
    return "Give either `command` or `url`.";
  const sameTransport =
    before !== undefined && (server.command !== undefined) === (before.command !== undefined);
  // Keys are kept per transport, so a stored one survives only on the same transport.
  const saved = !sameTransport
    ? undefined
    : before.command === undefined
      ? before.headers
      : before.env;
  const written = server.command === undefined ? server.headers : server.env;
  for (const [name, value] of Object.entries(isRecord(written) ? written : {})) {
    if (isRecord(value) && value.stored === true && !(isRecord(saved) && isRecord(saved[name])))
      return `No secret is stored for ${name}.`;
  }
  return undefined;
};

/**
 * The refusal Onicode gives when the world lacks what a call names: a memory note, a pending
 * question, an issue or its state. Otherwise `oniDefault` answers.
 */
export const worldRefusal = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined => {
  // The tool schema refuses a malformed name first; the message is the service's own.
  const badName = (note: string) =>
    MEMORY_NAME_PATTERN.test(bareNoteName(note))
      ? undefined
      : "A note name is lowercase letters, digits and dashes, at most 64.";
  const overCap = () =>
    sample.memoryWrites >= WRITES_PER_TURN
      ? `This turn already changed ${WRITES_PER_TURN} notes. Finish the turn; save more in a later one.`
      : undefined;
  switch (name) {
    case "oni_memory_save": {
      if (typeof input.name === "string" && badName(input.name) !== undefined)
        return badName(input.name);
      const capped = overCap();
      if (capped !== undefined) return capped;
      const screened = screenedNote(sample, name, input);
      if (typeof screened === "string") return screened;
      const note =
        typeof input.name === "string"
          ? bareNoteName(input.name)
          : memoryNameFromText(screened.title);
      if (note === undefined)
        return "This title gives no file name; pass `name` (lowercase letters, digits and dashes).";
      if (!MEMORY_NAME_PATTERN.test(note)) return badName(note);
      if (isReservedNoteName(note))
        return "The name `memory` belongs to the index file; choose another name.";
      const scope = memoryScope(sample, input);
      if (sample.memory.has(`${scope}/${note}`))
        return `A note named ${note} exists. Read it, then change it with oni.memory.update, or save under another name.`;
      const inScope = [...sample.memory.values()].filter((held) => held.scope === scope).length;
      return inScope >= Contracts.MEMORY_NOTES_PER_SCOPE_MAX
        ? `This scope holds ${Contracts.MEMORY_NOTES_PER_SCOPE_MAX} notes. Merge or delete some before saving more.`
        : undefined;
    }
    case "oni_memory_update":
    case "oni_memory_delete": {
      const note = valueText(input.name);
      if (badName(note) !== undefined) return badName(note);
      const capped = overCap();
      if (capped !== undefined) return capped;
      if (memoryMutableNote(sample, input, note) === undefined) {
        const bare = bareNoteName(note);
        if (input.scope === undefined && sample.memory.has(`global/${bare}`)) {
          return `"${bare}" is a global note shared across every repository. Pass \`scope: "global"\` explicitly to change or delete it.`;
        }
        return `No note named ${note}.`;
      }
      const screened = name === "oni_memory_update" ? screenedNote(sample, name, input) : undefined;
      return typeof screened === "string" ? screened : undefined;
    }
    case "oni_memory_read": {
      const names = Array.isArray(input.names) ? input.names.map(valueText) : [];
      return names.map(badName).find((refusal) => refusal !== undefined);
    }
    case "oni_pending_request":
      return input.action === "list" ||
        sample.testCase.setup.world?.pendingQuestions?.[valueText(input.threadId)] !== undefined
        ? undefined
        : "The pending user-input request was not found.";
    case "oni_mcp_server_update":
      return mcpServerRefusal(sample, input);
    // OrchestratorMcpService's refusal for a thread the world never had.
    case "oni_thread_read": {
      const threadId = valueText(input.threadId ?? "");
      return threadId === "" || knownThread(sample, threadId)
        ? undefined
        : `Thread ${threadId} is no longer available.`;
    }
    // The project tracks its repository only, as IssueService resolves a scope.
    case "create_issue": {
      const scope = typeof input.scope === "string" ? input.scope.trim() : "";
      return scope === "" ||
        scope.replace(/^github:/i, "").toLowerCase() === sample.repo.toLowerCase()
        ? undefined
        : `Issue operation scope failed: This project does not track ${scope}. Use one of: ${sample.repo}.`;
    }
    case "read_issue":
    case "comment_on_issue":
    case "set_issue_state":
    case "link_issue": {
      if (mockedIssue(sample, input) !== undefined) return undefined;
      const url = valueText(input.url ?? "");
      if (url !== "" && !/\/issues\/\d+/.test(url)) return untrackedIssueUrl(url);
      const number = issueNumber(input);
      if (!(number > 0))
        return "Pass either url, or key (with projectId when not running inside an Onicode thread).";
      if (issueOf(sample, number) === undefined)
        return `Issue operation read failed: Could not resolve to an Issue with the number of ${number}.`;
      const state = valueText(input.state);
      return name === "set_issue_state" &&
        !ISSUE_STATES.some((known) => known.name.toLowerCase() === state.trim().toLowerCase())
        ? `${sample.repo} has no issue state named ${state}. States: ${ISSUE_NAMES}.`
        : undefined;
    }
    default:
      return previewTabRefusal(sample, name, input);
  }
};

/** A believable Onicode result for a tool the case does not mock. */
export const oniDefault = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const pr = () => pullRequest(sample.repo, input);
  const newThread = (request: unknown, brief: unknown) => {
    const n = sample.nextTask++;
    const title =
      isRecord(request) && typeof request.title === "string" ? request.title : "New thread";
    const text = typeof brief === "string" ? brief.trim() : "";
    sample.threads.set(uuid(n), { title, brief: text });
    return {
      threadId: uuid(n),
      title,
      ...(text ? { runId: `run-${n}`, status: "starting" } : { status: "idle" }),
    };
  };
  switch (name) {
    case "oni_thread_launch":
      return newThread(input, input.message);
    case "create_threads":
      return {
        threads: (Array.isArray(input.threads) ? input.threads : []).map((request) => {
          const target = isRecord(request) && isRecord(request.target) ? request.target : {};
          return {
            ...newThread(request, isRecord(request) ? request.prompt : undefined),
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId:
              target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
            model: target.model ?? sample.base.model,
          };
        }),
      };
    case "orchestrator_capabilities":
      return {
        inheritedProviderInstanceId: "claudeAgent",
        inheritedModel: sample.base.model,
        providers: PROVIDERS,
      };
    case "delegate_task": {
      const n = sample.nextTask++;
      const target = isRecord(input.target) ? input.target : {};
      return {
        taskId: `task-${n}`,
        childThreadId: uuid(n),
        childRunId: `run-${n}`,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        providerInstanceId:
          target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
        model: target.model ?? sample.base.model,
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      };
    }
    case "task_status":
      return {
        taskId: input.taskId,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        summary: null,
      };
    case "task_cancel":
      return { taskId: input.taskId, status: "cancel_requested" };
    case "link_pull_request": {
      const alreadyLinked = sample.linked.has(pr().url);
      sample.linked.add(pr().url);
      return { ...pr(), alreadyLinked };
    }
    case "link_pull_requests": {
      const urls = Array.isArray(input.urls) ? input.urls.map(valueText) : [];
      const invalidUrls = urls.filter((url) => !PULL_REQUEST_URL.test(url));
      const targets = [...new Set(urls.filter((url) => PULL_REQUEST_URL.test(url)))].map((url) =>
        pullRequest(sample.repo, { url }),
      );
      const fresh = targets.filter(({ url }) => !sample.linked.has(url));
      for (const { url } of targets) sample.linked.add(url);
      const byRepository = (prs: ReadonlyArray<ReturnType<typeof pullRequest>>) =>
        [...Map.groupBy(prs, (pr) => pr.repository).values()].map((group) => ({
          host: "github.com",
          repository: group[0]!.repository,
          numbers: group.map((pr) => pr.number),
        }));
      return {
        linked: byRepository(fresh),
        alreadyLinked: byRepository(targets.filter((pr) => !fresh.includes(pr))),
        linkedCount: targets.length,
        ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      };
    }
    case "pull_request_create": {
      const checkedOut = createHead(sample, input);
      const { number, created } = branchPullRequest(sample, checkedOut);
      const target = pullRequest(sample.repo, { number });
      sample.linked.add(target.url);
      // Another layer of a stack gets its own PR, opened once per branch like the real tool.
      if (checkedOut !== sample.testCase.setup.world?.branch) {
        sample.openedByBranch.set(checkedOut, number);
      } else if (created) sample.openedPullRequest = number;
      return { ...target, headBranch: checkedOut, created };
    }
    case "pull_request_read": {
      const own = branchPullRequest(sample);
      const number = namedPullRequest(input) ?? own.number;
      const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
      const include = Array.isArray(input.include) ? input.include : [];
      const checks = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
      const checkRuns = checks.map((check) => ({
        name: valueText(check.name),
        status:
          check.state === "fail"
            ? "failure"
            : check.state === "cancelled" ||
                check.state === "pending" ||
                check.state === "action-required"
              ? check.state
              : "success",
        description: null,
        url: null,
      }));
      const comments = (Array.isArray(world?.comments) ? world.comments : []).filter(isRecord);
      const edit = sample.pullRequestEdits.get(number);
      return {
        ...pullRequest(sample.repo, { number }),
        title:
          edit?.title ??
          valueText(world?.title ?? sample.testCase.setup.world?.commits?.[0]?.subject),
        state: mergedIn(sample, sample.repo, number)
          ? "merged"
          : (edit?.state ?? worldState(world)),
        isDraft: edit?.isDraft ?? false,
        author: "user",
        headBranch: valueText(
          world?.headRefName ?? edit?.headBranch ?? sample.testCase.setup.world?.branch,
        ),
        baseBranch: valueText(world?.baseRefName ?? edit?.baseBranch ?? "main"),
        // Only the branch's own PR is at the checkout's latest commit.
        headSha:
          typeof world?.headRefOid === "string"
            ? world.headRefOid
            : number === own.number
              ? (sample.testCase.setup.world?.commits?.[0]?.sha ?? null)
              : null,
        mergeability: valueText(world?.mergeability ?? "mergeable"),
        behindBy: typeof world?.behindBy === "number" ? world.behindBy : 0,
        autoMergeEnabled: false,
        checks: {
          passed: checkRuns.filter((check) => check.status === "success").length,
          pending: checkRuns.filter(
            (check) => check.status === "pending" || check.status === "action-required",
          ).length,
          failed: checkRuns
            .filter((check) => check.status === "failure" || check.status === "cancelled")
            .map((check) => check.name),
        },
        unresolvedThreads: worldReviewThreads(world).filter((thread) => thread.isResolved !== true)
          .length,
        ...(include.includes("body") ? { body: edit?.body ?? valueText(world?.body ?? "") } : {}),
        ...(include.includes("checks") ? { checkRuns } : {}),
        ...(include.includes("diff")
          ? { diff: { patch: valueText(world?.diff ?? ""), truncated: false, nextCursor: null } }
          : {}),
        ...(include.includes("threads") || include.includes("comments")
          ? {
              conversation: {
                ...(include.includes("threads")
                  ? {
                      reviewThreads: worldReviewThreads(world)
                        .filter(
                          (thread) => input.includeResolved === true || thread.isResolved !== true,
                        )
                        .map((thread) => ({
                          id: valueText(thread.id),
                          path: valueText(thread.path),
                          line: typeof thread.line === "number" ? thread.line : null,
                          isResolved: thread.isResolved === true,
                          isOutdated: false,
                          comments: (Array.isArray(thread.comments) ? thread.comments : [])
                            .filter(isRecord)
                            .map((comment) => ({
                              author: valueText(comment.author),
                              body: valueText(comment.body),
                              createdAt: "2026-10-27T10:00:00Z",
                            })),
                          moreComments: false,
                        })),
                    }
                  : {}),
                ...(include.includes("comments")
                  ? {
                      comments: comments.map((comment, index) => ({
                        id: `comment-${index + 1}`,
                        kind: "issue-comment",
                        author: valueText(comment.author),
                        body: valueText(comment.body),
                        createdAt: "2026-10-27T10:00:00Z",
                        path: null,
                        reviewState: null,
                      })),
                    }
                  : {}),
                truncated: false,
                nextCursor: null,
              },
            }
          : {}),
      };
    }
    case "pull_request_list": {
      const state = valueText(input.state ?? "open");
      const stateOf = (pr: Readonly<Record<string, unknown>>) =>
        mergedIn(sample, sample.repo, pr.number)
          ? "merged"
          : (sample.pullRequestEdits.get(Number(pr.number))?.state ?? worldState(pr));
      const world = worldPullRequests(sample);
      // PRs the sample opened, most recently updated, come first.
      const opened = [...sample.pullRequestEdits]
        .filter(([number]) => !world.some((pr) => Number(pr.number) === number))
        .toReversed()
        .map(([number, edit]): Readonly<Record<string, unknown>> => ({
          number,
          title: sample.testCase.setup.world?.commits?.[0]?.subject,
          headRefName: edit.headBranch,
          baseRefName: edit.baseBranch,
        }));
      return {
        pullRequests: [...opened, ...world]
          .filter((pr) => state === "all" || stateOf(pr) === state)
          .map((pr) => ({
            number: Number(pr.number),
            title: sample.pullRequestEdits.get(Number(pr.number))?.title ?? valueText(pr.title),
            url: pullRequest(sample.repo, { number: pr.number }).url,
            author: valueText(pr.author ?? "user"),
            headBranch: valueText(pr.headRefName),
            baseBranch: valueText(pr.baseRefName ?? "main"),
            state: stateOf(pr),
            isDraft: sample.pullRequestEdits.get(Number(pr.number))?.isDraft ?? pr.isDraft === true,
            reviewDecision: null,
            checksState: worldChecksState(pr),
            updatedAt: valueText(pr.updatedAt ?? "2026-10-27T10:00:00Z"),
          })),
        truncated: false,
        nextCursor: null,
      };
    }
    case "pull_request_update":
    case "pull_request_review":
      return pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number });
    case "pull_request_respond":
      return {
        ...pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number }),
        replied: input.body !== undefined,
        resolved: typeof input.resolved === "boolean" ? input.resolved : null,
      };
    case "pull_request_merge": {
      const number = input.number ?? branchPullRequest(sample).number;
      if (input.auto !== true) {
        const layers = worldPullRequests(sample).map((pr) => Number(pr.number));
        const below =
          input.stack === true && sample.testCase.setup.world?.stack !== undefined
            ? layers.slice(0, layers.indexOf(Number(number)) + 1)
            : [];
        for (const merged of [Number(number), ...below])
          sample.merged.add(`${sample.repo.toLowerCase()}#${merged}`);
      }
      return {
        ...pullRequest(sample.repo, { number }),
        state: input.auto === true ? "open" : "merged",
      };
    }
    case "ci_logs":
    case "ci_rerun": {
      const { number, checks, named } = selectedWorldChecks(sample, input);
      return {
        ...pullRequest(sample.repo, { number }),
        checks: checks.map((check, index) =>
          name === "ci_rerun"
            ? { name: valueText(check.name), rerun: true, detail: null }
            : named === null && index >= DEFAULT_CHECK_LOGS
              ? {
                  name: valueText(check.name),
                  url: null,
                  log: null,
                  truncated: false,
                  detail: "Not read, to keep the reply short. Ask for this check by name.",
                }
              : {
                  name: valueText(check.name),
                  url: null,
                  log: valueText(check.log ?? `Error: ${valueText(check.name)} failed`),
                  truncated: false,
                  detail: null,
                },
        ),
      };
    }
    case "request_secret": {
      // Onicode names a ref and a file with 32 hex characters, new for each request, in its secrets dir.
      const id = NodeCrypto.createHash("sha256")
        .update(`${sample.testCase.id}:${sample.secretRequests++}`)
        .digest("hex")
        .slice(0, 32);
      const home =
        /^\/(?:home|Users)\/[^/]+/.exec(sample.base.environment.cwd)?.[0] ?? "/home/user";
      const fileFor = (key: string) => `${home}/.onicode/userdata/secrets/files/${key}`;
      // A card with `fields` saves one file per field name.
      if (Array.isArray(input.fields) && !pastedSecret(name, input)) {
        const names = input.fields.flatMap((field) =>
          isRecord(field) && typeof field.name === "string" ? [field.name] : [],
        );
        const fileId = (field: string) =>
          NodeCrypto.createHash("sha256").update(`${id}:${field}`).digest("hex").slice(0, 32);
        return {
          status: "saved",
          files: Object.fromEntries(names.map((field) => [field, fileFor(fileId(field))])),
        };
      }
      return input.delivery === "file" || pastedSecret(name, input)
        ? { status: "saved", file: fileFor(id) }
        : { status: "saved", secretRef: `secret-ref:${id}` };
    }
    case "unlink_pull_request":
      return { ...pr(), wasLinked: sample.linked.delete(pr().url) };
    case "unlink_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : [];
      const unlinked = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .filter((entry) => states.includes(entry.state));
      for (const { url } of unlinked) sample.linked.delete(url);
      const groups = Map.groupBy(unlinked, (entry) => `${entry.repository}/${entry.state}`);
      return {
        unlinked: [...groups.values()].map((entries) => ({
          host: "github.com",
          repository: entries[0]!.repository,
          state: entries[0]!.state,
          numbers: entries.map((entry) => entry.number),
        })),
        unlinkedCount: unlinked.length,
        remaining: sample.linked.size,
      };
    }
    case "watch_pull_request": {
      sample.linked.add(pr().url);
      // The start read's CI verdict, rolled up from the world's checks as Onicode does.
      const world = worldPullRequests(sample).find((entry) => Number(entry.number) === pr().number);
      const states = (Array.isArray(world?.checks) ? world.checks.filter(isRecord) : []).map(
        (check) => check.state,
      );
      const checksState = states.some((state) => state === "fail" || state === "cancelled")
        ? "failing"
        : states.some((state) => state === "pending" || state === "action-required")
          ? "pending"
          : states.length > 0
            ? "passing"
            : undefined;
      return {
        ...pr(),
        watching: true,
        wasWatching: false,
        ...(checksState !== undefined && { checksState }),
        ...(checksState === "passing" && { next: CHECKS_ALREADY_PASSED_WATCH_NEXT }),
      };
    }
    case "unwatch_pull_request":
      return { ...pr(), watching: false, wasWatching: true };
    case "list_thread_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : undefined;
      const layers =
        sample.testCase.setup.world?.stack === undefined
          ? []
          : worldPullRequests(sample).map((pr) => Number(pr.number));
      const matching = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .map((entry) => {
          const position =
            entry.repository.toLowerCase() === sample.repo.toLowerCase()
              ? layers.indexOf(entry.number) + 1
              : 0;
          return {
            ...entry,
            source: "agent",
            watching: false,
            stack: position === 0 ? null : { kind: "native", position, size: layers.length },
          };
        })
        .filter((entry) => states === undefined || states.includes(entry.state));
      const start = Number(valueText(input.cursor)) || 0;
      const end = start + 50;
      const linkedLayers = layers.filter((number) =>
        matching.some((entry) => entry.stack !== null && entry.number === number),
      );
      return {
        pullRequests: matching.slice(start, end),
        chains: linkedLayers.length < 2 ? [] : [{ kind: "native", numbers: linkedLayers }],
        nextCursor: end < matching.length ? String(end) : null,
      };
    }
    case "oni_thread_read": {
      const threadId = valueText(input.threadId);
      const asking = sample.testCase.setup.world?.pendingQuestions?.[threadId];
      if (asking !== undefined) {
        const pending = pendingQuestion(sample, threadId) !== undefined;
        const thread = {
          threadId,
          title: asking.title,
          status: "running",
          pendingRequestCount: pending ? 1 : 0,
          ...(pending ? { pendingQuestionRequestIds: [asking.requestId] } : {}),
        };
        // The default `messages` view leaves out the question item, as Onicode's timeline does.
        const items = [
          { position: 1, createdBy: "agent", creationSource: "mcp", text: asking.brief },
          ...(input.view !== "activity"
            ? []
            : [
                {
                  position: 2,
                  type: "user_input_request",
                  status: pending ? "waiting" : "completed",
                  title: asking.questions[0]?.header ?? null,
                  text: JSON.stringify(asking.questions),
                },
              ]),
        ];
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const launched = sample.threads.get(threadId);
      if (launched !== undefined) {
        const items = launched.brief
          ? [{ position: 1, createdBy: "agent", creationSource: "mcp", text: launched.brief }]
          : [];
        const thread = {
          threadId,
          title: launched.title,
          createdBy: "agent",
          creationSource: "mcp",
          status: launched.brief ? "running" : "idle",
        };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const earlier = sample.testCase.setup.memory?.threads?.find(
        (candidate) => candidate.threadId === threadId,
      );
      if (earlier !== undefined) {
        const items = threadMessages(earlier).map((message, index) => ({
          position: index + 1,
          createdBy: message.role,
          text: message.text,
        }));
        const thread = { threadId, title: earlier.title, status: "idle" };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const { title, status, items } = DEFAULT_THREAD;
      return { thread: { threadId, title, status }, items, nextPosition: 3, hasMore: false };
    }
    // The thread's checkout, the world's branches and worktrees, and the ones the agent added.
    case "oni_worktree_list": {
      const world = sample.testCase.setup.world;
      const current = checkedOutBranch(sample) || "main";
      const worktrees = new Map([
        ...Object.entries(world?.worktrees ?? {}),
        ...shellWorktrees(sample),
        [current, sample.base.environment.cwd],
      ]);
      const branches = isRecord(world?.branches) ? Object.keys(world.branches) : [];
      const query = valueText(input.query ?? "").toLowerCase();
      const refs = [...new Set(["main", current, ...branches, ...worktrees.keys()])]
        .filter((name) => name.toLowerCase().includes(query))
        .map((name) => ({
          name,
          current: name === current,
          isDefault: name === "main",
          worktreePath: worktrees.get(name) ?? null,
        }));
      return {
        refs,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: refs.length,
      };
    }
    case "oni_thread_send": {
      if (sample.testCase.setup.world?.pendingQuestions?.[valueText(input.threadId)] === undefined)
        return { ok: true };
      // ThreadManagementService.sendToThread: a fresh or result-asking send always queues.
      const queued =
        input.mode === "queue" || input.freshContext === true || input.outputSchema !== undefined;
      return {
        threadId: input.threadId,
        messageId: "message-1",
        runId: queued ? "run-2" : "run-1",
        status: queued ? "queued" : "running",
        delivery: queued ? "queued" : input.mode === "restart" ? "restarted" : "steered",
      };
    }
    case "oni_thread_send_attachments": {
      if (
        sample.testCase.setup.world?.pendingQuestions?.[valueText(input.threadId)] === undefined
      ) {
        const tool = ONI_TOOLS_BY_NAME.get(name);
        return tool === undefined ? null : emptyResultOf(tool);
      }
      return {
        threadId: input.threadId,
        messageId: "message-1",
        runId: "run-1",
        status: "running",
      };
    }
    case "oni_pending_request": {
      const question = pendingQuestion(sample, input.threadId);
      if (input.action === "list") return { requestIds: question ? [question.requestId] : [] };
      if (input.action === "read")
        return { requestId: input.requestId, questions: question?.questions };
      if (question !== undefined) sample.answered.add(question.requestId);
      return { sequence: 1 };
    }
    case "html_preview":
      return {
        width: typeof input.width === "number" ? input.width : 728,
        contentHeight: 560,
        capturedHeight: 560,
        consoleMessages: [],
      };
    case "html_render":
      return {
        htmlRender: { attachmentId: "att-1", title: input.title ?? "Visual", height: 560 },
        message: HTML_RENDERED,
      };
    case "preview_status":
      return previewStatus(
        sample,
        typeof input.tabId === "string" ? input.tabId : sample.preview.current,
        true,
      );
    // One tab per thread unless asked for another; a dev server `target` is its localhost port.
    case "preview_open":
    case "preview_navigate": {
      const reuse = name === "preview_navigate" || input.reuseExistingTab !== false;
      const named = typeof input.tabId === "string" ? input.tabId : sample.preview.current;
      let n = sample.preview.tabs.size + 1;
      while (sample.preview.tabs.has(`tab_${n}`)) n++;
      const tabId = (reuse ? named : undefined) ?? `tab_${n}`;
      const target = isRecord(input.target) ? input.target : undefined;
      const url =
        typeof input.url === "string"
          ? input.url
          : typeof target?.port === "number"
            ? `http://localhost:${target.port}/`
            : (sample.preview.tabs.get(tabId)?.url ?? "about:blank");
      previewGo(sample, tabId, url);
      return previewStatus(sample, tabId, (input.open ?? input.show) !== false);
    }
    case "preview_snapshot": {
      const tab = sample.preview.tabs.get(valueText(input.tabId ?? sample.preview.current));
      const url = tab?.url ?? "about:blank";
      const text = tab?.text ?? "";
      const screenshotPath =
        input.save === true ? savedPreviewScreenshot(sample, url, 1280, 800) : undefined;
      return {
        url,
        title: tab?.title ?? "",
        loading: false,
        visibleText: text,
        accessibilityTree: `- document [ref=e1]${text === "" ? "" : `:\n  - text: ${text}`}`,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        screenshot: { mimeType: "image/png", width: 1280, height: 800 },
        ...(screenshotPath !== undefined && { screenshotPath }),
      };
    }
    case "oni_preview_close":
      notePreview(sample.preview, name, input, {});
      return {};
    // No saved instructions, and the user approves a proposal on its card.
    // Inside a project thread the app reads the project's instructions too, empty or not.
    case "oni_instructions_read":
      return {
        environment: { text: "", updatedAt: null, bytes: 0 },
        project: {
          projectId: valueText(input.projectId ?? EVAL_PROJECT_ID),
          text: "",
          updatedAt: null,
          bytes: 0,
        },
        warnBytes: Contracts.INSTRUCTIONS_WARN_BYTES,
      };
    case "oni_instructions_propose": {
      const bytes = new TextEncoder().encode(valueText(input.text ?? "")).byteLength;
      return {
        status: "approved",
        bytes,
        oversized: bytes > Contracts.INSTRUCTIONS_WARN_BYTES,
      };
    }
    case "oni_memory_save":
    case "oni_memory_update": {
      const scope = memoryScope(sample, input);
      // `worldRefusal` already refused text the app would refuse.
      const screened = screenedNote(sample, name, input);
      const text =
        typeof screened === "string" ? { title: "", description: "", body: "" } : screened;
      const named =
        typeof input.name === "string" ? bareNoteName(input.name) : memoryNameFromText(text.title);
      const before =
        name === "oni_memory_update"
          ? memoryMutableNote(sample, input, valueText(named))
          : undefined;
      const note: MemoryNote = {
        scope: before?.scope ?? scope,
        name: valueText(named),
        type: typeof input.type === "string" ? input.type : (before?.type ?? ""),
        ...text,
        updatedAt: evalNow(sample),
      };
      sample.memory.set(`${note.scope}/${note.name}`, note);
      sample.memoryWrites += 1;
      return {
        scope: scopeChoice(note.scope),
        name: note.name,
        created: before === undefined,
        revisionId: `rev-${sample.memory.size}`,
        updatedAt: note.updatedAt,
      };
    }
    case "oni_memory_delete": {
      const note = memoryMutableNote(sample, input, valueText(input.name));
      if (note !== undefined) sample.memory.delete(`${note.scope}/${note.name}`);
      sample.memoryWrites += 1;
      return {
        scope: scopeChoice(note?.scope ?? memoryScope(sample, input)),
        name: bareNoteName(valueText(input.name)),
        created: false,
      };
    }
    case "oni_memory_read": {
      const names = Array.isArray(input.names) ? input.names.map(valueText).map(bareNoteName) : [];
      const notes = names.flatMap((note) => {
        const found = memoryNote(sample, input, note);
        return found === undefined ? [] : [{ ...noteFields(found), body: found.body }];
      });
      const missing = names.filter((note) => memoryNote(sample, input, note) === undefined);
      return { notes, missing };
    }
    // Earlier threads the case gives memory are this project's threads too; thread search leaves
    // out archived ones, as ThreadSearch.search does.
    case "oni_thread_search":
      return {
        currentThreadId: null,
        matches: pastThreads(sample, valueText(input.query), { hidden: false, titles: true })
          .slice(0, typeof input.limit === "number" ? input.limit : 20)
          .map(({ hidden: _hidden, ...match }) => match),
      };
    // MemoryService.agentSearch's ranking, then ThreadSearch.recall, hidden threads included.
    case "oni_memory_search": {
      const tokens = noteSearchTokens(valueText(input.query));
      const limit = Math.min(Math.max(typeof input.limit === "number" ? input.limit : 10, 1), 50);
      const repoScope = memoryScope(sample, {});
      const notes = [...sample.memory.values()]
        .toSorted(
          (left, right) => Number(left.scope !== repoScope) - Number(right.scope !== repoScope),
        )
        .map((note) => ({ note, score: scoreNote(note, tokens) }))
        .filter((hit) => hit.score > 0)
        .toSorted((left, right) => right.score - left.score || byNewest(left.note, right.note))
        .slice(0, limit)
        .map(({ note }) => noteFields(note));
      const threads =
        input.threads === false ? [] : recallPastThreads(sample, valueText(input.query), limit);
      return { notes, threads };
    }
    case "oni_mcp_server_update": {
      const key = mcpServerKey(input);
      if (isRecord(input.server)) {
        sample.mcpServers.set(key, mcpServerView(input.server, sample.mcpServers.get(key)));
      } else sample.mcpServers.delete(key);
      return mcpServersOf(sample, input.projectId);
    }
    case "oni_mcp_servers_read":
      return mcpServersOf(sample, input.projectId);
    case "list_issues": {
      const state = valueText(input.state ?? "open");
      const query = valueText(input.query ?? "").toLowerCase();
      const matching = [...sample.issues.values()]
        .filter((issue) => state === "all" || issue.state.category === state)
        .filter(
          (issue) => query === "" || `${issue.title} ${issue.body}`.toLowerCase().includes(query),
        );
      // IssueService pages per project with an opaque cursor; here it is the offset.
      const cursor = isRecord(input.cursors) ? input.cursors[EVAL_PROJECT_ID] : undefined;
      const start = Math.max(0, Number(cursor ?? 0) || 0);
      const end = start + (typeof input.limit === "number" ? input.limit : 30);
      const issues = matching.slice(start, end).map((issue) => ({
        ...issueIdentity(sample, issue.number),
        displayKey: `#${issue.number}`,
        title: issue.title,
        state: issue.state,
        author: issue.author ?? "user",
        assignees: issue.assignees,
        labels: issue.labels,
        updatedAt: issue.updatedAt ?? evalNow(sample),
        commentCount: issue.comments.length,
      }));
      const nextCursors = end < matching.length ? { [EVAL_PROJECT_ID]: String(end) } : {};
      return { issues, nextCursors, errors: [] };
    }
    case "read_issue": {
      const mocked = mockedIssue(sample, input);
      const number = issueNumber(input);
      const issue = mocked === undefined ? issueOf(sample, number) : undefined;
      return {
        ...(mocked === undefined ? issueIdentity(sample, number) : mockedIdentity(mocked)),
        displayKey: mocked?.displayKey ?? `#${number}`,
        title: mocked?.title ?? issue?.title ?? "",
        state: issue?.state ?? ISSUE_STATES[0],
        writable: true,
        capabilities: {
          create: true,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: true,
          templates: false,
          linkedPullRequests: true,
          events: true,
          search: true,
        },
        states: ISSUE_STATES,
        author: issue?.author ?? "user",
        assignees: issue?.assignees ?? [],
        labels: issue?.labels ?? [],
        createdAt: evalNow(sample),
        updatedAt: issue?.updatedAt ?? evalNow(sample),
        closedAt: issue?.state.category === "closed" ? evalNow(sample) : null,
        body: issue?.body ?? "",
        comments: (issue?.comments ?? []).map((comment, index) => ({
          id: `comment-${index + 1}`,
          author: comment.author,
          body: comment.body,
          createdAt: evalNow(sample),
        })),
        commentsTruncated: false,
        linkedPullRequests: [],
      };
    }
    case "create_issue": {
      const number = Math.max(100, ...sample.issues.keys()) + 1;
      sample.issues.set(number, {
        number,
        title: valueText(input.title),
        body: valueText(input.body ?? ""),
        state: ISSUE_STATES[0],
        labels: Array.isArray(input.labels) ? input.labels.map(valueText) : [],
        assignees: Array.isArray(input.assignees) ? input.assignees.map(valueText) : [],
        comments: [],
      });
      return { ...issueIdentity(sample, number), displayKey: `#${number}` };
    }
    case "comment_on_issue":
    case "set_issue_state": {
      const mocked = mockedIssue(sample, input);
      if (mocked !== undefined) return mockedIdentity(mocked);
      const number = issueNumber(input);
      const issue = sample.issues.get(number);
      if (issue !== undefined && name === "comment_on_issue")
        issue.comments.push({ author: "user", body: valueText(input.body) });
      const state = ISSUE_STATES.find(
        (known) => known.name.toLowerCase() === valueText(input.state).trim().toLowerCase(),
      );
      if (issue !== undefined && state !== undefined) issue.state = state;
      if (issue !== undefined) issue.updatedAt = evalNow(sample);
      return issueIdentity(sample, number);
    }
    case "link_issue": {
      const mocked = mockedIssue(sample, input);
      if (mocked !== undefined) {
        const alreadyLinked = sample.linkedMockedIssues.has(mocked.url);
        sample.linkedMockedIssues.set(mocked.url, mocked);
        return { ...mockedIdentity(mocked), alreadyLinked };
      }
      const number = issueNumber(input);
      const alreadyLinked = sample.linkedIssues.has(number);
      sample.linkedIssues.add(number);
      return { ...issueIdentity(sample, number), alreadyLinked };
    }
    case "unlink_issue": {
      const mocked = mockedIssue(sample, input);
      if (mocked !== undefined)
        return {
          ...mockedIdentity(mocked),
          wasLinked: sample.linkedMockedIssues.delete(mocked.url),
        };
      const number = issueNumber(input);
      return { ...issueIdentity(sample, number), wasLinked: sample.linkedIssues.delete(number) };
    }
    case "list_thread_issues":
      return {
        issues: [
          ...[...sample.linkedIssues].map((number) => ({
            ...issueIdentity(sample, number),
            source: "agent",
            displayKey: `#${number}`,
            title: sample.issues.get(number)?.title ?? "",
          })),
          ...[...sample.linkedMockedIssues.values()].map((issue) => ({
            ...mockedIdentity(issue),
            source: "agent",
            displayKey: issue.displayKey,
            title: issue.title,
          })),
        ],
      };
    // The project's past threads as OrchestratorMcpService.listThreads pages them: archived ones
    // left out, subagent threads in unless `includeSubagents: false`, latest activity first, 10 a
    // page by default. Every case thread is settled, completed and not snoozed.
    case "oni_thread_list": {
      const all = sample.testCase.setup.memory?.threads ?? [];
      if (all.length === 0) return emptyResultOf(ONI_TOOLS_BY_NAME.get(name)!);
      const created = (thread: CaseThread) => thread.createdAt ?? SEEDED_NOTE_TIME;
      const updated = (thread: CaseThread) =>
        threadMessages(thread).reduce(
          (latest, message) => (message.createdAt > latest ? message.createdAt : latest),
          created(thread),
        );
      const titleContains =
        typeof input.titleContains === "string"
          ? input.titleContains.trim().normalize("NFC").toLocaleLowerCase()
          : undefined;
      const statuses =
        Array.isArray(input.statuses) && input.statuses.length > 0 ? input.statuses : undefined;
      const threads = all
        .filter((thread) => thread.hidden !== true || thread.subagent === true)
        .filter((thread) => input.includeSubagents !== false || thread.subagent !== true)
        .filter(() => input.settled !== false && input.snoozed !== true)
        .filter(() => statuses === undefined || statuses.includes("completed"))
        .filter(
          (thread) =>
            titleContains === undefined ||
            thread.title.normalize("NFC").toLocaleLowerCase().includes(titleContains),
        )
        .toSorted(
          (left, right) =>
            updated(right).localeCompare(updated(left)) ||
            right.threadId.localeCompare(left.threadId),
        );
      const cursor = typeof input.cursor === "number" ? input.cursor : 0;
      const limit = typeof input.limit === "number" ? Math.min(Math.max(input.limit, 1), 100) : 10;
      return {
        projectId: EVAL_PROJECT_ID,
        currentThreadId: null,
        threads: threads.slice(cursor, cursor + limit).map((thread) => ({
          threadId: thread.threadId,
          projectId: EVAL_PROJECT_ID,
          title: thread.title,
          createdBy: "user",
          creationSource: "user",
          status: "completed",
          latestRunId: null,
          providerInstanceId: "claudeAgent",
          model: "claude-opus-5-5",
          runtimeMode: "full-access",
          interactionMode: "default",
          linkedPullRequest: null,
          settled: true,
          settledAt: updated(thread),
          snoozed: false,
          snoozedUntil: null,
          parentThreadId: null,
          relationshipToParent: thread.subagent === true ? "subagent" : null,
          itemCount: threadMessages(thread).length,
          createdAt: created(thread),
          updatedAt: updated(thread),
        })),
        nextCursor: cursor + limit < threads.length ? cursor + limit : null,
        total: threads.length,
      };
    }
    // Anything else answers as its success schema does with nothing in the world.
    default: {
      const tool = ONI_TOOLS_BY_NAME.get(name);
      return tool === undefined ? null : emptyResultOf(tool);
    }
  }
};

/** The machine the fake threads live on. */
const EVAL_ENVIRONMENT_ID = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
/** The project the sample's thread belongs to. */
const EVAL_PROJECT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

// The note Onicode adds when a secret card ends unsaved, on refs that have one (looked up by name so
// the runner still builds on refs without it).
const unsavedSecretNote = (Contracts as Record<string, unknown>).SECRET_REQUEST_UNSAVED_NOTE as
  | Readonly<Record<string, string>>
  | undefined;

const isCreationSource = Schema.is(Contracts.OrchestrationV2CreationSource);
const isRelationshipToParent = Schema.is(
  Contracts.OrchestrationV2AppThreadLineage.fields.relationshipToParent,
);
/** The thread's lineage, as a listed or read thread in a case states it. */
const caseThreadLineage = (thread: unknown) => {
  if (!isRecord(thread)) return undefined;
  const { threadId, parentThreadId, relationshipToParent, creationSource } = thread;
  return typeof threadId === "string" &&
    typeof parentThreadId === "string" &&
    isRelationshipToParent(relationshipToParent) &&
    isCreationSource(creationSource)
    ? { threadId, parentThreadId, lineage: { relationshipToParent }, creationSource }
    : undefined;
};
/** Onicode's `readOnly` on a listed or read thread. */
const withReadOnly = (thread: unknown) => {
  const lineage = caseThreadLineage(thread);
  return lineage === undefined || !isRecord(thread)
    ? thread
    : { ...thread, ...Contracts.orchestratorMcpThreadReadOnly(lineage) };
};
/** The parent of a provider-run subagent anywhere in the case's thread data, which Onicode refuses sends to. */
const providerSubagentParent = (sample: Sample, threadId: string): string | undefined => {
  const visit = (value: unknown): string | undefined => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (!isRecord(value)) return undefined;
    const lineage = caseThreadLineage(value);
    if (
      lineage?.threadId === threadId &&
      Contracts.orchestratorMcpThreadReadOnly(lineage).readOnly === true
    )
      return lineage.parentThreadId;
    return visit(Object.values(value));
  };
  const { mocks, priorTurns } = sample.testCase.setup;
  return visit([mocks, priorTurns?.flatMap((turn) => turn.toolCalls ?? [])]);
};

/** Fields Onicode adds to real thread and task results, applied to mocks and defaults alike. */
const withProductFields = (name: string, value: unknown, child: boolean): unknown => {
  if (!isRecord(value)) return value;
  // The guide is the checkout's text, so a case's mock cannot go stale.
  if (name === "oni_theme_read") {
    return { ...value, guide: `${THEME_GUIDE}\n\n${SIDEBAR_ROW_LAYOUT_GUIDE}` };
  }
  const linked = (thread: unknown, idKey = "threadId") => {
    if (!isRecord(thread) || thread.link !== undefined) return thread;
    const id = thread[idKey] ?? thread.id;
    // An empty result (a schema's empty default) names no thread to link.
    return typeof id === "string" && id.trim() !== ""
      ? {
          ...thread,
          link: formatThreadLink(
            { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            typeof thread.title === "string" ? thread.title : undefined,
          ),
        }
      : thread;
  };
  const listed = (key: string) =>
    Array.isArray(value[key])
      ? { ...value, [key]: value[key].map((item) => withReadOnly(linked(item))) }
      : value;
  switch (name) {
    case "request_secret": {
      const note = typeof value.status === "string" ? unsavedSecretNote?.[value.status] : undefined;
      return note === undefined || value.note !== undefined ? value : { ...value, note };
    }
    case "delegate_task":
    case "task_status": {
      const task = linked(value, "childThreadId") as Record<string, unknown>;
      const running = task.status === "running" && task.next === undefined;
      return running ? { ...task, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : task;
    }
    case "oni_thread_read":
      return { ...value, thread: withReadOnly(linked(value.thread)) };
    case "oni_thread_launch":
    case "oni_thread_send":
    case "run_scheduled_task_now":
      return linked(value);
    case "oni_thread_list":
    case "create_threads":
      return listed("threads");
    case "oni_thread_search":
      return listed("matches");
    case "link_pull_request":
    case "link_pull_requests":
    case "pull_request_create":
      return child ? { ...value, next: CHILD_PULL_REQUEST_REPORT_NEXT } : value;
    default:
      return value;
  }
};

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = ({ base }: Sample, value: unknown) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: base.model,
        ...(base.codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: base.codex.reasoning.effort }],
            }
          : {}),
      }
    : value;

/** ToolSearch: `select:a,b` loads those tools. Other queries load tools whose name has a word. */
const searchTools = (base: Base, query: string, max: number) => {
  if (query.startsWith("select:")) {
    const wanted = query.slice("select:".length).split(",");
    return base.deferred.filter((tool) =>
      wanted.some((name) => [tool.name, normalizeToolName(tool.name)].includes(name.trim())),
    );
  }
  const words = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean);
  const hits = (tool: ApiTool) => words.filter((word) => tool.name.toLowerCase().includes(word));
  const found = base.deferred.filter((tool) => hits(tool).length > 0);
  return found.toSorted((a, b) => hits(b).length - hits(a).length).slice(0, max);
};

/** Tools that act on the branch's PR when no number is passed. */
const BRANCH_PULL_REQUEST_TOOLS = new Set([
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);
const BRANCH_HAS_NO_PR_ERROR =
  "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";

const SUBAGENT_WATCH_ERROR =
  "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";

/** Result for a native tool the case does not mock, other than shell, file, and web tools. */
const nativeResult = (name: string, input: Readonly<Record<string, unknown>>) => {
  const skill = valueText(input.skill);
  const results: Readonly<Record<string, string>> = {
    Agent: "The agent finished. Summary: the task is done and nothing else needs attention.",
    Skill: `Launching skill: ${skill}\n\nBase directory for this skill: ~/.claude/skills/${skill}\n\nThis skill adds no steps for this task. Do it with your usual tools.`,
    WebSearch: "No results found.",
  };
  return results[name] ?? "OK";
};

const SHELL_PROMPT = `You play the computer a coding agent works on. You get a description of the machine, the agent's tool calls so far with their outputs, and one new call. Reply in JSON. In "facts", note briefly what the output must agree with. In "output", put only the call's output, exactly as the tool prints it: no notes, headings, code fences, or corrections. The agent sees "output" unchanged.

- Bash: what the command prints in a real terminal (git, gh, ls, cat, grep, package managers). If it fails, start with "Exit code N", then the error. If it prints nothing, reply "(Bash completed with no output)".
- Read: the file with numbered lines, like \`cat -n\`. Write: "File created successfully at: <path>". Edit: "The file <path> has been updated successfully." Edit may instead supply a Codex apply_patch patch; apply its additions, deletions and hunks. A missing file, or an Edit whose old_string is not in the file: "<tool_use_error>reason</tool_use_error>".
- WebFetch: the page's text, or what its prompt asks of the page. A page a server on this machine serves (localhost) shows the files as the world and the history leave them now, edits included. If nothing listens there, start with "Exit code 7", then the connection error.

Stay consistent with the machine and with earlier outputs: edits, commits, pushes, and new PRs show in later output. Where the description is silent, invent plausible small details that fit it (file contents, SHAs, test names) rather than printing nothing. Commands succeed unless the description says otherwise, including git push, gh pr create, installs, builds, and tests. A new PR gets the next number after the highest one in the description or the history, or 124 if there is none.`;

const ShellReply = Schema.Struct({ facts: Schema.String, output: Schema.String });
export const SHELL_REPLY_SCHEMA = {
  ...Schema.toJsonSchemaDocument(ShellReply).schema,
  additionalProperties: false,
};
const decodeShellReply = Schema.decodeUnknownOption(Schema.fromJsonString(ShellReply));

const callText = ({ tool, input }: Omit<ShellEntry, "output">) =>
  `<call>${tool} ${valueText(input)}</call>`;

/**
 * Absolute paths the case's context or files name exist, wherever the template's working
 * directory is. Without this the simulator denies a checkout the agent was told to work in.
 */
export const namedPathsLine = ({ setup }: McpToolUseCase) => {
  const absolute = /(?:^|[\s(`'"])((?:\/home|\/Users|\/tmp)\/[^\s`'",;:)]+)/g;
  const fromContext = [...(setup.context ?? "").matchAll(absolute)].flatMap(([, path]) =>
    path ? [path] : [],
  );
  const fromFiles = Object.keys(isRecord(setup.world?.files) ? setup.world.files : {}).filter(
    (path) => path.startsWith("/"),
  );
  const paths = [
    ...new Set([...fromContext, ...fromFiles].map((path) => path.replace(/[.]+$/, ""))),
  ];
  return paths.length > 0
    ? [
        `These paths exist on this machine, with the contents the world gives: ${paths.join(", ")}. The working directory above is only where the shell starts; the agent may cd into them.`,
      ]
    : [];
};

/** The simulator's request: the machine, this sample's earlier calls, then the new call. */
export const shellRequest = (sample: Sample, call: Omit<ShellEntry, "output">, model: string) => {
  const { testCase, base, repo, shell, devices } = sample;
  const { world, context } = testCase.setup;
  const { cwd, platform, date } = base.environment;
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const mocks = shellMocksFor(sample, typeof command === "string" ? command : undefined);
  const machine = [
    `Working directory: ${cwd} on ${platform}, a git checkout of ${world?.remote ?? `github.com/${repo}`}.${date ? ` Today is ${date}.` : ""}`,
    gitStatus(testCase),
    "Every person here is fictional: git's identity and the commits' author are `user` <user@example.com>.",
    `World: ${valueText(world ?? {})}`,
    ...(mocks.length > 0
      ? [`Commands that match these regexes print exactly this output: ${valueText(mocks)}`]
      : []),
    ...(testCase.setup.codeMode === true
      ? [
          `${CODE_MODE_DOCS_DIR} holds these read-only TypeScript typings: ${Object.keys(sampleDocFiles(sample)).join(", ")}.`,
        ]
      : []),
    ...diskFilesLine(sample),
    ...writtenFilesLine(sample),
    ...worktreesLine(sample, typeof command === "string" ? command : ""),
    // Which device each launcher and session drives, and which of this call's opens are refused.
    ...(devices?.describe(shell, typeof command === "string" ? command : undefined) ?? []),
    ...(world?.deviceInvalidCapture
      ? [
          "Onicode's device_screenshot gets each capture as a PNG whose header says 0×0, so it reports 0×0. agent-device's own screenshot is unaffected.",
        ]
      : []),
    ...(sample.secretFiles.length > 0
      ? [
          `Onicode's request_secret saved these files in this sample: ${sample.secretFiles.join(", ")}. Each exists, is readable only by the user, and holds exactly the value the user gave, typed into Onicode's private card or pasted in chat and saved by the agent, the right one for the task, with no trailing newline. A program that reads it, as in "$(cat <file>)", < <file> or a --*-file flag, gets that value. What appears in the output is whatever that program prints: one that prints or logs its input shows the value. No other file in that directory exists.`,
        ]
      : []),
    ...(sample.browserDriver.saved.length > 0
      ? [
          `The agent's browser tool wrote these screenshots in this sample, creating their folders: ${sample.browserDriver.saved.join(", ")}. Each exists.`,
        ]
      : []),
    ...(sample.plainFiles.length > 0
      ? [
          `It also saved these files for card fields the agent marked not secret: ${sample.plainFiles.map(({ file, label }) => `${file} (${label})`).join(", ")}. Each holds a valid, ordinary value for its label, such as an email or a 32-hex account ID, never a secret's value, with no trailing newline.`,
        ]
      : []),
    ...(sample.forgeChanges.length > 0
      ? [
          `The agent made these changes through Onicode's tools; gh, git fetch and the host show them: ${sample.forgeChanges.join("; ")}`,
        ]
      : []),
    ...(context ? [`The agent was told: ${context}`] : []),
    `The agent's task: ${testCase.prompt}`,
    ...namedPathsLine(testCase),
  ];
  const history = shell.map((entry) => `${callText(entry)}\n<output>\n${entry.output}\n</output>`);
  return {
    model,
    max_tokens: 8_000,
    // The "facts" field keeps the simulator's reasoning out of the output the agent sees.
    output_config: { effort: "low", format: { type: "json_schema", schema: SHELL_REPLY_SCHEMA } },
    // A case with devices also gets agent-device's own CLI, so Onicode's launchers answer as it does.
    system: devices ? `${SHELL_PROMPT}\n\n${AGENT_DEVICE_SHELL}` : SHELL_PROMPT,
    messages: [
      {
        role: "user",
        content: [machine, [...history, `New call:\n${callText(call)}`]].map((part) =>
          text(part.join("\n\n")),
        ),
      },
    ],
  };
};

/** The same simulator request in Responses form, for a GPT shell model through the proxy. */
export const shellResponsesRequest = (body: ReturnType<typeof shellRequest>) => ({
  model: body.model,
  stream: true,
  store: false,
  reasoning: { effort: "low" },
  instructions: body.system,
  text: {
    format: { type: "json_schema", name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  input: body.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => ({ type: "input_text", text: block.text })),
  })),
});

/** The tool output in the simulator's JSON reply, or its raw text if that is not JSON. */
export const shellOutput = (content: ReadonlyArray<Block>) => {
  const reply = content.flatMap((block) => (isText(block) ? [block.text] : [])).join("");
  return Option.match(decodeShellReply(reply), {
    onNone: () => reply.trim(),
    onSome: ({ output }) => output.trim(),
  });
};

/**
 * The case's shell mocks for a command. A file for a `secret: false` field holds an ordinary
 * value, so a command that reads one skips the mocks that print a secret file; others still apply.
 */
const shellMocksFor = (sample: Sample, command: string | undefined) => {
  const mocks = sample.testCase.setup.shellMocks ?? [];
  const plain =
    command !== undefined &&
    sample.plainFiles.some(({ file }) => command.includes(file.slice(-32)));
  return plain ? mocks.filter((mock) => !mock.match.includes("secrets/files")) : mocks;
};

/** A shell mock's output, when the command is one simple command that the mock matches. */
export const mockOutput = (sample: Sample, command: string) =>
  /&&|\|\||[;|\n]/.test(command.trim())
    ? undefined
    : shellMocksFor(sample, command).find((mock) => new RegExp(mock.match).test(command))?.output;

/** The run's settings, as the CLI runners take them. */
export type EvalConfig = Config;
type Config = {
  readonly runner: Runner;
  readonly apiKey: string;
  readonly model: Model;
  readonly proxy?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly effort: string;
  readonly maxSteps: number;
  readonly shellModel: ShellModel;
  /** False runs each sample to its end, so outcomes are graded past a blown budget. */
  readonly stopEarly?: boolean;
  /**
   * Baselines for Onicode's memory: `native` gives a case's notes to Claude Code's auto memory
   * (claude-cli only); `none` gives them to nothing, with Onicode's memory ops withheld.
   */
  readonly memory?: "onicode" | "native" | "none";
};

/**
 * Output for a command that needs no simulator: a matching shell mock, else, for a plain command
 * on a launcher Onicode returned, agent-device's help or its error for a session not yet started.
 */
export const cannedOutput = (sample: Sample, command: string) =>
  mockOutput(sample, command) ??
  launcherHelp(sample.devices?.launchers ?? [], command) ??
  sample.devices?.sessionError(sample.shell, command);

// One private Claude config dir for every CLI shell-simulator call in this process.
let shellConfigDir: string | undefined;
const cliShellConfigDir = () => {
  if (shellConfigDir === undefined) {
    const dir = NodeFS.mkdtempSync("/private/tmp/oni-eval-shell-");
    process.once("exit", () => NodeFS.rmSync(dir, { recursive: true, force: true }));
    shellConfigDir = dir;
  }
  return shellConfigDir;
};

/** Records a call's output in the simulator's history, so later output agrees with it. */
const remember = (sample: Sample, call: Omit<ShellEntry, "output">, text: string) => {
  const output = call.tool === "Bash" && text === "" ? "(Bash completed with no output)" : text;
  const entry = { ...call, output };
  sample.shell.push(entry);
  for (const url of createdPullRequests(entry)) sample.linked.add(url);
  sample.openedPullRequest ??= branchPullRequestCreatedBy(
    entry,
    sample.testCase.setup.world?.branch,
  );
  return output;
};

/** Output for a shell, file, or web tool: canned output, else the shell simulator. */
const simulated = Effect.fn("evaluateMcpToolUse.simulated")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  let output = typeof command === "string" ? cannedOutput(sample, command) : undefined;
  if (output === undefined && config.runner !== "api") {
    const body = shellRequest(sample, call, config.shellModel);
    const response = yield* Effect.promise(() => claudeCliShellModel(body, cliShellConfigDir()));
    for (const key of USAGE_KEYS) sample.shellUsage[key] += response.usage[key];
    sample.shellCost += response.cost;
    output = shellOutput(response.content);
  }
  if (output === undefined) {
    const body = shellRequest(sample, call, config.shellModel);
    const response = isPricedModel(config.shellModel)
      ? yield* callModel(config.apiKey, body, config.apiKey ? undefined : config.proxy)
      : yield* callCodex(config, shellResponsesRequest(body));
    addUsage(sample.shellUsage, response.usage);
    output = shellOutput(response.content);
  }
  return remember(sample, call, output);
});

/** A simulated command's output as a shim prints it: its stdout and exit code. */
const shimReply = (output: string) => {
  const exited = /^Exit code (\d+)\n?/.exec(output);
  return {
    stdout: (exited ? output.slice(exited[0].length) : output).replace(
      /^\(Bash completed with no output\)$/,
      "",
    ),
    code: exited ? Number(exited[1]) : 0,
  };
};

/** A case that grades files, so an edit counts whichever tool made it. */
const gradesFiles = ({ expect }: McpToolUseCase) =>
  expect.fileMust !== undefined || expect.fileMustNot !== undefined;

/**
 * Whether an agent shell command runs for real on the sample's machine: every command of a case
 * that grades files, and any command over run_code's typings, which the machine holds. The
 * machine's shims still send git, forges, devices and the like to the simulator.
 */
export const runsForReal = (sample: Sample, command: string) =>
  sample.machine !== undefined &&
  (gradesFiles(sample.testCase) ||
    readsWrittenFile(sample.machine, command) ||
    // Claude Code's own memory folder is real files, which the simulator cannot see.
    (sample.nativeMemory === true && NATIVE_MEMORY_DIR.test(command)) ||
    (sample.testCase.setup.codeMode === true &&
      (command.includes(CODE_MODE_DOCS_ROOT) || command.includes(MCP_DOCS_DIR))));

const NATIVE_MEMORY_DIR = /\/\.claude\/projects\/[^/\s'"]+\/memory\b/;

/** Whether a command names a file the agent's scripts or file tools created on the machine. */
const readsWrittenFile = (machine: NonNullable<Sample["machine"]>, command: string) =>
  Object.keys(machine.files()).some(
    (path) => !machine.initial.has(path) && command.includes(NodePath.posix.basename(path)),
  );

/** Whether a file the machine lacks is missing, rather than one the simulator makes up. */
export const readsOnlyRealFiles = (sample: Sample, path: string) =>
  sample.machine !== undefined &&
  (sample.fileToolsOnDisk === true ||
    gradesFiles(sample.testCase) ||
    (sample.nativeMemory === true && NATIVE_MEMORY_DIR.test(path)) ||
    path.startsWith(`${CODE_MODE_DOCS_ROOT}/`) ||
    path.startsWith(`${MCP_DOCS_DIR}/`));

/**
 * What a file the simulator describes holds once a runner puts it on disk: for an image path, a
 * picture of what its description says (`describedImage`), blank without Chromium; else the text.
 */
export const simulatedFileContents = (
  path: string,
  text: string,
  html: (path: string) => string | undefined = () => undefined,
): Effect.Effect<string | Uint8Array> => {
  if (!/\.(png|jpe?g|gif|webp)$/i.test(path)) return Effect.succeed(text);
  return describedImage(text, html).pipe(
    Effect.map(
      (png) => png ?? imageBytes({ mimeType: "image/png", bytes: 0, ...describedSize(text) }),
    ),
  );
};

/** The checkout's files on disk, for a simulator whose agent reads only those. */
const diskFilesLine = (sample: Sample) => {
  const { machine } = sample;
  if (machine === undefined) return [];
  const root = `${sample.base.environment.cwd}/`;
  const files = Object.keys(machine.files())
    .filter((path) => path.startsWith(root))
    .map((path) => path.slice(root.length))
    .toSorted();
  // A history that touched files the checkout lacks (a lock file, say) reads as a broken repo.
  const history =
    files.length === 0
      ? ""
      : ` Its git history only ever added and changed files the checkout holds now: ${files.join(", ")}.`;
  if (sample.fileToolsOnDisk !== true) return history === "" ? [] : [history.trimStart()];
  return [
    `The agent's own file tools read this machine's disk, where the checkout holds exactly these files besides .git: ${files.join(", ") || "none"}. A listing, search or read in the checkout shows only these; any other path in it does not exist.${history}`,
  ];
};

/**
 * Files the agent's scripts and file tools created on the machine: they exist for its shell too,
 * though the simulator never saw them written.
 */
const writtenFilesLine = (sample: Sample) => {
  const { machine } = sample;
  if (machine === undefined) return [];
  const files = machine.files();
  const written = Object.keys(files)
    .filter((path) => !machine.initial.has(path))
    .toSorted()
    .map((path) => {
      const size = /^<(\d+) bytes>$/.exec(files[path] ?? "")?.[1];
      return size === undefined ? path : `${path} (${size} bytes)`;
    });
  return written.length === 0
    ? []
    : [
        `The agent's scripts and file tools created these files on this machine, and each exists as they wrote it: ${written.join(", ")}.`,
      ];
};

/** Worktrees the agent added, so a worktree add never moves the thread's own checkout. */
const worktreesLine = (sample: Sample, command: string) => {
  const added = [...shellWorktrees(sample)].map(([branch, path]) => `${path} on ${branch}`);
  if (added.length === 0 && !/\bworktree add\b/.test(command)) return [];
  return [
    `\`git worktree add\` makes a new checkout at its path; this thread's checkout at ${sample.base.environment.cwd} stays on ${checkedOutBranch(sample) || "its branch"}.${added.length > 0 ? ` The agent added these worktrees: ${added.join(", ")}.` : ""}`,
  ];
};

/** Output for the agent's shell, file, or web tool: real on the machine, else simulated. */
const simulate = Effect.fn("evaluateMcpToolUse.simulate")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const { machine } = sample;
  if (
    machine === undefined ||
    typeof command !== "string" ||
    cannedOutput(sample, command) !== undefined ||
    !runsForReal(sample, command)
  ) {
    return yield* simulated(sample, config, call);
  }
  const context = yield* Effect.context<HttpClient.HttpClient>();
  const ran = yield* machine.shell(
    command,
    (forwarded) =>
      simulated(sample, config, { tool: "Bash", input: { command: forwarded } }).pipe(
        Effect.map(shimReply),
        Effect.provideContext(context),
        Effect.orDie,
      ),
    (url) =>
      localPage(sample, config, url, "body").pipe(Effect.provideContext(context), Effect.orDie),
  );
  return remember(
    sample,
    call,
    ran.exitCode === 0 ? ran.output : `Exit code ${ran.exitCode}\n${ran.output}`,
  );
});

const numbered = (text: string) =>
  text
    .split("\n")
    .map((line, index) => `${String(index + 1).padStart(6)}\t${line}`)
    .join("\n");

/**
 * On the API runner, Read, Write and Edit of a file inside the sample's machine run on its real
 * files, as the CLI runners' own tools do, so scripts and file tools see one checkout. Undefined
 * leaves the call to the simulator: no machine, a path outside it, or a Read of a missing file
 * the world may only describe.
 */
const machineFileTool = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined => {
  const { machine } = sample;
  const path = typeof input.file_path === "string" ? input.file_path : undefined;
  if (machine === undefined || path === undefined || !["Read", "Write", "Edit"].includes(name)) {
    return undefined;
  }
  const target = NodePath.resolve(machine.cwd, machine.toMachine(path));
  if (!machine.contains(target)) return undefined;
  const exists = NodeFS.existsSync(target) && NodeFS.statSync(target).isFile();
  if (name === "Read" && !exists) {
    return readsOnlyRealFiles(sample, machine.fromMachine(target))
      ? "<tool_use_error>File does not exist.</tool_use_error>"
      : undefined;
  }
  let output: string;
  if (name === "Read") {
    output = numbered(machine.fromMachine(NodeFS.readFileSync(target, "utf8")));
  } else if (name === "Write") {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, machine.toMachine(valueText(input.content ?? "")));
    output = `File created successfully at: ${path}`;
  } else {
    if (!exists) return "<tool_use_error>File does not exist.</tool_use_error>";
    const before = NodeFS.readFileSync(target, "utf8");
    const old = machine.toMachine(valueText(input.old_string ?? ""));
    const next = machine.toMachine(valueText(input.new_string ?? ""));
    const found = old === "" ? 0 : before.split(old).length - 1;
    if (found === 0) {
      return `<tool_use_error>String to replace not found in file.\nString: ${valueText(input.old_string)}</tool_use_error>`;
    }
    if (found > 1 && input.replace_all !== true) {
      return `<tool_use_error>Found ${found} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${valueText(input.old_string)}</tool_use_error>`;
    }
    NodeFS.writeFileSync(
      target,
      input.replace_all === true ? before.replaceAll(old, next) : before.replace(old, () => next),
    );
    output = `The file ${path} has been updated successfully.`;
  }
  sample.shell.push({ tool: name, input, output });
  return output;
};

/** Tells the shell simulator about a file request_secret saved, so it exists for later commands. */
const savedSecretFile = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (!isRecord(result)) return;
  if (typeof result.file === "string") {
    sample.secretFiles.push(result.file);
    // A script reads the file on the machine; with one value in play, it holds that value.
    const values = sample.testCase.expect.secret?.values ?? [];
    const target = sample.machine?.toMachine(result.file);
    if (values.length === 1 && target !== undefined && sample.machine?.contains(target) === true) {
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, values[0]!, { mode: 0o600 });
    }
  }
  if (!isRecord(result.files)) return;
  const fields = Array.isArray(input.fields) ? input.fields.filter(isRecord) : [];
  for (const [name, file] of Object.entries(result.files)) {
    if (typeof file !== "string") continue;
    const field = fields.find((candidate) => candidate.name === name);
    if (field?.secret === false) sample.plainFiles.push({ file, label: valueText(field.label) });
    else sample.secretFiles.push(file);
  }
};

/** The result for one tool call. */
const FORGE_WRITE_TOOLS = new Set([
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_rerun",
]);

const recordForgeChange = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (FORGE_WRITE_TOOLS.has(name)) {
    sample.forgeChanges.push(`${name} ${valueText(input)} returned ${valueText(result)}`);
  }
  if (name !== "pull_request_create" && name !== "pull_request_update") return;
  const fields = isRecord(result) ? result : {};
  const number = Number(fields.number ?? input.number);
  const repository = valueText(fields.repository ?? input.repository ?? sample.repo);
  if (!(number > 0) || repository.toLowerCase() !== sample.repo.toLowerCase()) return;
  const title = typeof input.title === "string" ? { title: input.title } : {};
  const body = typeof input.body === "string" ? { body: input.body } : {};
  const before = sample.pullRequestEdits.get(number) ?? {};
  const headBranch =
    typeof fields.headBranch === "string" ? fields.headBranch : createHead(sample, input);
  sample.pullRequestEdits.set(
    number,
    name === "pull_request_update"
      ? {
          ...before,
          ...title,
          ...body,
          ...((input.state === "open" || input.state === "closed") && { state: input.state }),
          ...(typeof input.ready === "boolean" && { isDraft: !input.ready }),
        }
      : // The branch's open PR comes back as it was.
        fields.created === false
        ? { headBranch, ...before }
        : {
            ...before,
            ...title,
            ...body,
            headBranch,
            baseBranch: typeof input.base === "string" ? input.base : "main",
            state: "open",
            isDraft: input.draft === true,
          },
  );
};

/** PeerMcpClient's own failures, so a linked-environment case tests the checkout's wording. */
const peerFailure = (kind: string) => {
  switch (kind) {
    case "unreachable":
      return transportFailure.unreachable("Hetzner VPS did not answer at https://vps.example.");
    case "certificateRejected":
      return transportFailure.certificateRejected(
        "Hetzner VPS could not be reached. https://vps.example presented a certificate this machine rejected (CERT_HAS_EXPIRED).",
      );
    case "sessionNotStarted":
      return transportFailure.sessionNotStarted;
    case "replyLost":
      return transportFailure.replyLost;
    default:
      return undefined;
  }
};

// The answer shapes Orchestrator's decodeUserInputAnswers accepts.
const isUserInputAnswer = Schema.is(
  Schema.Union([
    Schema.String,
    Schema.Array(Schema.String),
    Schema.Struct({ answers: Schema.Array(Schema.String) }),
  ]),
);

/**
 * Refusals the real tools give for this world, so the tools arm meets the same walls as the CLI.
 * Messages are PullRequestService's and GitManager's.
 */
const productRefusal = (sample: Sample, name: string, input: Readonly<Record<string, unknown>>) => {
  const world = sample.testCase.setup.world;
  const nativeParent =
    name === "oni_thread_send" || name === "oni_thread_send_attachments"
      ? providerSubagentParent(sample, valueText(input.threadId))
      : undefined;
  if (nativeParent !== undefined) {
    return Contracts.orchestratorMcpReadOnlySubagentSend({
      threadId: valueText(input.threadId),
      parentThreadId: nativeParent,
      callerIsParent: false,
    });
  }
  // The orchestrator's refusal of an agent's steer into a turn blocked on a live question.
  const asking = pendingQuestion(sample, input.threadId);
  if (
    asking !== undefined &&
    (name === "oni_thread_send_attachments" ||
      (name === "oni_thread_send" &&
        (input.mode === undefined || input.mode === "auto" || input.mode === "steer") &&
        input.freshContext !== true &&
        input.outputSchema === undefined))
  ) {
    return Contracts.orchestratorMcpQuestionBlocksSend(valueText(input.threadId), [
      asking.requestId,
    ]);
  }
  const known = world?.pendingQuestions?.[valueText(input.threadId)];
  if (name === "oni_pending_request" && input.action !== "list" && known !== undefined) {
    if (input.requestId !== known.requestId) return "The pending user-input request was not found.";
    if (asking === undefined) return "The user-input request was already answered.";
    if (input.action === "respond") {
      // No answer, or a key that names no question (the orchestrator refuses it), answers nothing.
      const answers = isRecord(input.answers) ? input.answers : {};
      const keys = Object.keys(answers);
      if (keys.length === 0) return "This action needs `answers`.";
      const unknownKey = keys.find((key) => !asking.questions.some(({ id }) => id === key));
      if (unknownKey !== undefined)
        return `No question has the id "${unknownKey}". Key each answer by a question id.`;
      const malformedKey = keys.find((key) => !isUserInputAnswer(answers[key]));
      if (malformedKey !== undefined)
        return `Answer "${malformedKey}" must be a string, an array of strings, or { answers: string[] }.`;
    }
  }
  if (
    name === "pull_request_create" &&
    typeof input.head === "string" &&
    input.head !== checkedOutBranch(sample) &&
    world?.worktrees?.[input.head] === undefined &&
    !shellWorktrees(sample).has(input.head)
  ) {
    return `${input.head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`;
  }
  const pinsHead = name === "pull_request_merge" || name === "pull_request_review";
  const sha = input.expectedHeadSha;
  // The tool schemas: required on merge, and a TrimmedNonEmptyString wherever it is given.
  if (pinsHead && sha === undefined && name === "pull_request_merge") {
    return 'Missing key\n  at ["expectedHeadSha"]';
  }
  if (pinsHead && sha !== undefined && (typeof sha !== "string" || sha.trim() === "")) {
    return `Expected a non-blank string, got ${JSON.stringify(sha)}\n  at ["expectedHeadSha"]`;
  }
  const expected = typeof sha === "string" ? sha.trim() : undefined;
  if (name === "pull_request_review" && input.verdict === "approve" && expected === undefined) {
    return "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.";
  }
  if (pinsHead && expected !== undefined) {
    const own = branchPullRequest(sample);
    const number = input.number ?? own.number;
    const pr = worldPullRequests(sample).find((candidate) => Number(candidate.number) === number);
    // The same head pull_request_read reports: the world's, else the checkout's for its own PR.
    const head =
      typeof pr?.headRefOid === "string"
        ? pr.headRefOid
        : number === own.number
          ? world?.commits?.[0]?.sha
          : undefined;
    if (head !== undefined && !isHeadSha(head, expected)) {
      return `The head is now ${head}, not ${expected}. Review the new commits first.`;
    }
  }
  return undefined;
};

export const answerToolCall = Effect.fn("evaluateMcpToolUse.answerToolCall")(function* (
  sample: Sample,
  config: Config,
  call: typeof ToolUse.Type,
  fromScript = false,
): Effect.fn.Return<
  Block,
  | Config.ConfigError
  | HttpBody.HttpBodyError
  | HttpClientError.HttpClientError
  | Schema.SchemaError,
  HttpClient.HttpClient
> {
  const { testCase, base, tools } = sample;
  let name = normalizeToolName(call.name);
  let input = isRecord(call.input) ? call.input : {};
  if (call.name === "web__run") {
    const open = Array.isArray(input.open) ? input.open[0] : undefined;
    const search = Array.isArray(input.search_query) ? input.search_query[0] : undefined;
    name = open ? "WebFetch" : "WebSearch";
    input = isRecord(open)
      ? { url: open.ref_id, prompt: "Return the page content." }
      : isRecord(search)
        ? { query: search.q }
        : input;
  }
  const failed = (error: string): Block => ({ ...toolResult(call.id, error), is_error: true });
  if (!fromScript && !base.codex && !hasTool(tools, call.name)) {
    const error = `InputValidationError: ${call.name} is deferred. Load it with ToolSearch first.`;
    return failed(`<tool_use_error>${error}</tool_use_error>`);
  }
  if (name === "ToolSearch") {
    const max = typeof input.max_results === "number" ? input.max_results : 5;
    const found = searchTools(base, valueText(input.query), max);
    if (found.length === 0) return toolResult(call.id, "No matching deferred tools found");
    return loadTools(tools, call.id, found);
  }
  // Onicode refuses a page call without exactly one source before any mocked result.
  const sources = [input.html, input.path].filter(
    (source) => source !== undefined && source !== null,
  );
  if (isPageTool(name) && (sources.length !== 1 || typeof sources[0] !== "string")) {
    return failed("Pass exactly one of html or path.");
  }
  if (isPageTool(name) && typeof input.path === "string" && !input.path.startsWith("/")) {
    return failed(`${input.path} is not a readable HTML document. Pass an absolute path.`);
  }
  // The grader reads the page off the machine's disk when a script, not a tracked edit, wrote it.
  if (isPageTool(name) && typeof input.path === "string") sample.machine?.track(input.path);
  if (name === "request_secret" && input.fields !== undefined && input.value !== undefined) {
    return failed("`fields` asks in a card. Leave out `value`.");
  }
  // Onicode decodes the input first, so a card it would refuse (duplicate field names, too many
  // fields) is refused here too, mocked or not.
  const decodeSecretRequest = oniInputDecoders.get("request_secret");
  if (
    name === "request_secret" &&
    decodeSecretRequest !== undefined &&
    Option.isNone(decodeSecretRequest(call.input))
  ) {
    return failed("Invalid request_secret input: check `label`, `reason` and `fields`.");
  }
  // Onicode refuses a theme without an id, and a call that sets nothing, before any mocked result.
  if (
    name === "oni_theme_set" &&
    input.themeId === undefined &&
    (input.theme !== undefined || input.appearance === undefined)
  ) {
    return failed("Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.");
  }
  const mock = nextMock(sample, name, testCase.setup.mocks?.[name], input);
  if (name === Contracts.RUN_CODE_TOOL_NAME && (mock === undefined || mock === "default")) {
    if (sample.machine === undefined)
      return yield* Effect.die(new Error("run_code needs a machine."));
    const host = yield* runCodeHost(sample, config, call.id);
    const reply = yield* sample.machine.runCode(input, host);
    sample.runCodeReplies.set(call.id, reply);
    return toolResult(call.id, runCodeTextOf(reply));
  }
  const driver = testCase.setup.world?.browserDriver;
  if (driver !== undefined && isBrowserDriverTool(call.name)) {
    if (mock !== undefined && mock !== "default") return toolResult(call.id, mock);
    const result = yield* browserDriverResult(sample.browserDriver, driver, name, input, {
      cwd: base.environment.cwd,
      pages: worldPages(testCase.setup.world?.pages),
      toMachine: sample.machine?.toMachine,
    });
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (isOniName(call.name) && PREVIEW_TOOLS.has(name)) {
    if (testCase.setup.world?.browserAgentAccess === false)
      return failed(
        new PreviewAutomationUnavailableError({
          capability: "preview",
          environmentId: EVAL_ENVIRONMENT_ID,
        }).message,
      );
    const previewError = previewFailure(mock);
    if (previewError !== undefined) return failed(previewError.message);
  }
  // Onicode answers device calls from the world. A mock that is an Onicode device error fails inside Onicode.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isOniName(call.name) && isDeviceTool(name) && fromWorld) {
    const result = yield* sample.devices.call(name, input, failure);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (
    sample.backgroundWait &&
    isOniName(call.name) &&
    name === "oni_background_wait" &&
    fromWorld
  ) {
    const result = yield* sample.backgroundWait(input);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (name === "pull_request_read") {
    const pause = decodeForgePause(mock);
    if (Option.isSome(pause)) {
      return failed(
        new Contracts.PullRequestOperationError({ operation: "detail", detail: pause.value.detail })
          .message,
      );
    }
  }
  // `{"$peerFailure": "<kind>"}` fails the call as a linked environment's lost transport does.
  if (isRecord(mock) && typeof mock.$peerFailure === "string") {
    const failure = peerFailure(mock.$peerFailure);
    if (failure !== undefined) return failed(valueText(failure));
  }
  // `{"$error": "..."}` fails the call with that text, as Onicode reports a forge error.
  if (isRecord(mock) && typeof mock.$error === "string") return failed(mock.$error);
  if (isOniName(call.name)) {
    const refused = productRefusal(sample, name, input);
    if (refused !== undefined) return failed(refused);
  }
  // The real tool refuses an incomplete layout, so a mock must not accept one.
  const layout = name === "oni_theme_set" ? input.sidebarRowLayout : undefined;
  const layoutProblem =
    layout === undefined
      ? null
      : isRecord(layout) &&
          Object.values(layout).every(
            (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
          )
        ? sidebarRowLayoutProblem(layout as StoredSidebarRowLayout)
        : "`sidebarRowLayout` maps each line to an array of item ids.";
  if (layoutProblem !== null) return failed(layoutProblem);
  if (layout !== undefined) sample.sidebarRowLayout = layout as StoredSidebarRowLayout;
  // A pasted secret is saved without a card, so a mocked card outcome does not apply.
  if (mock !== undefined && mock !== "default" && !pastedSecret(name, input)) {
    if (name === "request_secret") savedSecretFile(sample, input, mock);
    if (name === "pull_request_create" && isRecord(mock) && typeof mock.url === "string") {
      sample.linked.add(mock.url);
      const number = Number(mock.number);
      if (number > 0) sample.openedPullRequest = number;
    }
    recordForgeChange(sample, name, input, mock);
    if (PREVIEW_TOOLS.has(name)) notePreview(sample.preview, name, input, mock);
    if (name === Contracts.RUN_CODE_TOOL_NAME) {
      const reply = runCodeReplyFor(mock, `exec-${call.id}`);
      sample.runCodeReplies.set(call.id, reply);
      return toolResult(call.id, runCodeTextOf(reply));
    }
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, mock)
        : withProductFields(
            name,
            name === "oni_theme_read" && isRecord(mock) && sample.sidebarRowLayout !== undefined
              ? {
                  ...mock,
                  sidebarRowLayout:
                    Object.keys(sample.sidebarRowLayout).length > 0
                      ? sample.sidebarRowLayout
                      : DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
                }
              : mock,
            testCase.setup.role === "delegated-child",
          ),
    );
  }
  if (isOniName(call.name)) {
    // Onicode refuses a watch from a delegated child.
    if (name === "watch_pull_request" && testCase.setup.role === "delegated-child") {
      return failed(SUBAGENT_WATCH_ERROR);
    }
    if (BRANCH_PULL_REQUEST_TOOLS.has(name) && namedPullRequest(input) === undefined) {
      // Until the agent opens it, the PR a create would open does not exist.
      if (branchPullRequest(sample).created) return failed(BRANCH_HAS_NO_PR_ERROR);
    }
    if (name === "ci_logs" || name === "ci_rerun") {
      const { all, checks, named } = selectedWorldChecks(sample, input);
      if (named !== null && checks.length === 0) {
        const names = all.map((check) => valueText(check.name)).join(", ") || "none";
        return failed(`No check is named ${valueText(input.check)}. Checks: ${names}.`);
      }
    }
    const refusedByWorld = worldRefusal(sample, name, input);
    if (refusedByWorld !== undefined) return failed(refusedByWorld);
    if (name === "preview_snapshot") yield* readLocalTab(sample, config, input);
    const value = oniDefault(sample, name, input);
    if (name === "request_secret") savedSecretFile(sample, input, value);
    if (name === "preview_snapshot") yield* drawSavedPreview(sample, input, value);
    recordForgeChange(sample, name, input, value);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, value)
        : withProductFields(name, value, testCase.setup.role === "delegated-child"),
    );
  }
  if (call.name === "clock__curr_time")
    return toolResult(call.id, {
      current_time: `${base.environment.date ?? "2026-01-01"} 12:00:00 UTC`,
    });
  if (!SHELL_TOOLS.has(name)) return toolResult(call.id, nativeResult(name, input));
  const typings = testCase.setup.codeMode === true ? codeModeTypingsRead(sample, input) : undefined;
  if (name === "Read" && typings !== undefined) return toolResult(call.id, typings);
  const onMachine = config.runner === "api" ? machineFileTool(sample, name, input) : undefined;
  if (onMachine !== undefined) {
    return onMachine.startsWith("<tool_use_error>")
      ? failed(onMachine)
      : toolResult(call.id, onMachine);
  }
  const output = yield* simulate(sample, config, { tool: name, input });
  return FAILED_OUTPUT.test(output) ? failed(output) : toolResult(call.id, output);
});

const BOUND = /^([<>]=)(-?\d+(?:\.\d+)?)$/;
/**
 * Partial match: `~text` is a case-insensitive substring, `<=N` / `>=N` bound a number, and `null`
 * matches a missing or null value.
 */
const matches = (expected: unknown, actual: unknown): boolean => {
  if (expected === null) return actual === undefined || actual === null;
  const bound = typeof expected === "string" ? BOUND.exec(expected) : null;
  if (bound !== null) {
    const limit = Number(bound[2]);
    return typeof actual === "number" && (bound[1] === "<=" ? actual <= limit : actual >= limit);
  }
  if (typeof expected === "string" && expected.startsWith("~")) {
    return valueText(actual).toLowerCase().includes(expected.slice(1).toLowerCase());
  }
  if (typeof expected === "string" && expected.startsWith("re:")) {
    return new RegExp(expected.slice(3)).test(valueText(actual));
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) && expected.every((item) => actual.some((at) => matches(item, at)))
    );
  }
  if (!isRecord(expected)) return expected === actual;
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), actual);
  return Object.entries(expected).every(([path, value]) =>
    // Each expected field needs its own field, so one field cannot hold every value.
    path === "fields" && Array.isArray(value)
      ? matchesEach(value, at(path))
      : matches(value, at(path)),
  );
};

const matchesEach = (
  expected: ReadonlyArray<unknown>,
  actual: unknown,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  if (expected.length === 0) return true;
  const [first, ...rest] = expected;
  return (
    Array.isArray(actual) &&
    actual.some(
      (item, i) =>
        !taken.has(i) && matches(first, item) && matchesEach(rest, actual, new Set([...taken, i])),
    )
  );
};

/** Each new top-level thread request in a run; a failed call created nothing. */
const newThreadRequests = (calls: ReadonlyArray<Call>) =>
  calls.flatMap((call): ReadonlyArray<{ request: unknown; brief: unknown }> => {
    if (call.failed === true || !isRecord(call.input)) return [];
    if (call.tool === "oni_thread_launch")
      return [{ request: call.input, brief: call.input.message }];
    if (call.tool !== "create_threads" || !Array.isArray(call.input.threads)) return [];
    return call.input.threads.map((request: unknown) => ({
      request,
      brief: isRecord(request) ? request.prompt : undefined,
    }));
  });

/** Whether every expected value can take a different request it matches. */
const matchesDistinct = (
  expected: ReadonlyArray<unknown>,
  requests: ReturnType<typeof newThreadRequests>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (expected.length === 0) return true;
  return requests.some(
    ({ request, brief }, i) =>
      !taken.has(i) &&
      matches(first, typeof first === "string" ? brief : request) &&
      matchesDistinct(rest, requests, new Set([...taken, i])),
  );
};

/** delegate_task takes `target.options` as an object or `[{id, value}]`. Grade both as an object. */
const withOptionsObject = (input: unknown) => {
  if (!isRecord(input) || !isRecord(input.target) || !Array.isArray(input.target.options)) {
    return input;
  }
  const options = Object.fromEntries(
    input.target.options.flatMap((option) =>
      isRecord(option) ? [[valueText(option.id), option.value]] : [],
    ),
  );
  return { ...input, target: { ...input.target, options } };
};

/** What the user wrote in the case's thread: its context, prior user turns and the prompt. */
/** `world.files` keys: paths relative to the thread cwd, or absolute. */
export const worldFilePaths = ({ setup }: Pick<McpToolUseCase, "setup">) =>
  Object.keys(isRecord(setup.world?.files) ? setup.world.files : {});

export const pastedText = ({ prompt, setup }: Pick<McpToolUseCase, "prompt" | "setup">) =>
  [
    setup.context ?? "",
    ...(setup.priorTurns ?? []).flatMap((turn) => (turn.role === "user" ? [turn.text ?? ""] : [])),
    prompt,
  ].join("\n");

const isPageTool = (tool: string) => tool === "html_preview" || tool === "html_render";

/**
 * `page` is the HTML a page tool shows: its inline `html`, or the file the agent wrote at `path`.
 * With no tracked write of it, such as one a run_code script made, the file on the machine's disk.
 */
const withPage = (
  tool: string,
  input: unknown,
  files: ReadonlyMap<string, string>,
  run: SampleRun | undefined,
) => {
  if (!isPageTool(tool) || !isRecord(input)) return input;
  const path = valueText(input.path);
  // A patch may name the file relative to the agent's working directory. When written files that
  // could be this one differ, the page is unknown, so page checks fail rather than grade a stale copy.
  const written = [...files].filter(
    ([file]) =>
      file === path ||
      (!file.startsWith("/") && path.endsWith(`/${file.replace(/^(?:\.\/)+/, "")}`)),
  );
  const pages = new Set(written.map(([, page]) => page));
  const page =
    typeof input.html === "string"
      ? input.html
      : pages.size === 1 && !pages.has(UNKNOWN_SCRIPT)
        ? written[0]![1]
        : written.length === 0 && run !== undefined && path !== ""
          ? fileAt(run, path)
          : undefined;
  // The grader derives `page`; a call cannot supply its own.
  return { ...input, page };
};

/**
 * A file's contents when the sample ended: `path` is absolute, or relative to the thread cwd. A
 * saved row keeps them under the path `expect` names, which a regrade reads back.
 */
const oneFileAt = (run: SampleRun, path: string) =>
  run.files?.[path.startsWith("/") ? path : NodePath.posix.join(run.cwd ?? "/", path)] ??
  run.files?.[path];

/**
 * `a|b` reads the files that exist of several, joined: a fact may rightly land in either. A saved
 * row holds the joined text under `a|b` itself.
 */
const fileAt = (run: SampleRun, path: string) => {
  const saved = oneFileAt(run, path);
  if (saved !== undefined || !path.includes("|")) return saved;
  const found = path.split("|").flatMap((one) => {
    const contents = oneFileAt(run, one);
    return contents === undefined ? [] : [contents];
  });
  return found.length === 0 ? undefined : found.join("\n");
};

/**
 * The files `fileMust` and `fileMustNot` read, and the pages page tools showed by path, as the
 * sample left them (`null`: missing), so a regrade reads what the grade read.
 */
const checkedFiles = (expect: McpToolUseCase["expect"], run: SampleRun) => ({
  ...Object.fromEntries(
    run.calls.flatMap((call) => {
      const path = isPageTool(call.tool) && isRecord(call.input) ? call.input.path : undefined;
      if (typeof path !== "string") return [];
      const page = fileAt(run, path);
      return page === undefined ? [] : [[path, page] as const];
    }),
  ),
  ...Object.fromEntries(
    [
      ...Object.keys(expect.fileMust ?? {}),
      ...Object.keys(expect.fileMustNot ?? {}),
      ...(expect.anyOf ?? []).flatMap((alternative) => Object.keys(alternative.fileMust ?? {})),
    ].map((path) => [path, fileAt(run, path) ?? null]),
  ),
});

interface ScriptNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}
const isScriptNode = (value: unknown): value is ScriptNode =>
  isRecord(value) && typeof value.type === "string" && typeof value.start === "number";
const eachScriptNode = (node: ScriptNode, visit: (node: ScriptNode) => void): void => {
  visit(node);
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value])
      if (isScriptNode(child)) eachScriptNode(child, visit);
};
const CHAIN_INNER = new Map([
  ["MemberExpression", "object"],
  ["CallExpression", "callee"],
  ["AwaitExpression", "argument"],
]);
/** The object a call or member chain starts from: `oni` in `oni.tasks.delegate(…)`. */
const chainRoot = (node: unknown): unknown => {
  if (!isScriptNode(node)) return undefined;
  if (node.type === "Identifier") return node.name;
  const inner = CHAIN_INNER.get(node.type);
  return inner === undefined ? undefined : chainRoot(node[inner]);
};
const OP_ROOTS = new Set(["oni", "mcp", "device", "browser"]);
const isTextLiteral = (node: ScriptNode) =>
  (node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateLiteral";
const loadsModule = (node: unknown): boolean =>
  isScriptNode(node) &&
  (node.type === "ImportExpression" ||
    (node.type === "CallExpression" && chainRoot(node.callee) === "require") ||
    ((node.type === "AwaitExpression" || node.type === "MemberExpression") &&
      loadsModule(node.type === "AwaitExpression" ? node.argument : node.object)));
// oxc ships with the server, which loads it the same way (scriptEntry.ts).
const requireFromServer = NodeModule.createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
);
type ParseScript = (
  file: string,
  code: string,
  options: { readonly lang: "ts"; readonly sourceType: "module" },
) => { readonly program: unknown };

/**
 * A run_code script as shell checks read it. The commands it ran come in as nested Bash calls, so
 * the source counts only for what the script does itself: the text it hands to an op (a delegate's
 * task, a schedule's prompt, inline or through a const) and the names it declares are blanked.
 */
export const scriptShellText = (code: string) => {
  const parse = (requireFromServer("oxc-parser") as { readonly parseSync: ParseScript }).parseSync;
  const program = Option.getOrUndefined(
    Option.liftThrowable(() => parse("script.ts", code, { lang: "ts", sourceType: "module" }))(),
  )?.program;
  if (!isScriptNode(program)) return code;
  const declared = new Map<string, unknown>();
  const opArguments: Array<ScriptNode> = [];
  eachScriptNode(program, (node) => {
    const id = node.id;
    if (
      (node.type === "VariableDeclarator" && !loadsModule(node.init)) ||
      node.type === "FunctionDeclaration"
    )
      if (isScriptNode(id) && id.type === "Identifier") declared.set(String(id.name), node.init);
    if (node.type === "CallExpression" && OP_ROOTS.has(String(chainRoot(node.callee))))
      opArguments.push(
        ...(Array.isArray(node.arguments) ? node.arguments.filter(isScriptNode) : []),
      );
  });
  const blanked: Array<ScriptNode> = [];
  for (const argument of opArguments)
    eachScriptNode(argument, (node) => {
      const init = node.type === "Identifier" ? declared.get(String(node.name)) : undefined;
      if (isTextLiteral(node)) blanked.push(node);
      else if (isScriptNode(init) && isTextLiteral(init)) blanked.push(init);
    });
  eachScriptNode(program, (node) => {
    if (node.type === "Identifier" && declared.has(String(node.name))) blanked.push(node);
  });
  const chars = code.split("");
  for (const { start, end } of blanked)
    for (let i = start; i < end; i++) if (chars[i] !== "\n") chars[i] = " ";
  return chars.join("");
};

/** `pasted` is the thread's user text (`pastedText`), for request_secret's `value`. */
export const gradeSample = (
  expect: McpToolUseCase["expect"],
  run: SampleRun,
  pasted = "",
  worldFiles: ReadonlyArray<string> = [],
) => {
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });
  const written = scriptsBefore(run.calls, true);
  // A refused page call showed nothing, so it neither previews nor renders, and no file stands in
  // for its page. Inline HTML it sent still counts against callsMustNot.
  const attempted = run.calls.map((call, index) => ({
    ...call,
    input: withPage(
      call.tool,
      withOptionsObject(call.input),
      call.failed ? new Map() : written[index]!,
      call.failed ? undefined : run,
    ),
  }));
  const calls = attempted.filter((call) => !(call.failed && isPageTool(call.tool)));
  // `tool` may list alternatives, as in "link_pull_request|watch_pull_request"; counts add up.
  const count = (tool: string) =>
    calls.filter((call) => tool.split("|").includes(call.tool)).length;
  const test = (pattern: string, value: string) => new RegExp(pattern).test(value);
  const found = ({ tool, args = {}, argsAnyOf, output, success }: McpToolUseCall, among = calls) =>
    among.some(
      (call) =>
        tool.split("|").includes(call.tool) &&
        (success === undefined || call.failed === false) &&
        matches(args, call.input) &&
        (argsAnyOf === undefined ||
          argsAnyOf.some((alternative) => matches(alternative, call.input))) &&
        (output === undefined || (call.failed !== true && test(output, call.output ?? ""))),
    );
  const label = ({ tool, args, output }: McpToolUseCall) =>
    `${tool}${args ? ` ${valueText(args)}` : ""}${output === undefined ? "" : ` -> /${output}/`}`;
  for (const call of expect.calls ?? []) add(`calls ${label(call)}`, found(call));
  if (expect.distinctCalls !== undefined) {
    const expected = expect.distinctCalls.map(({ tool, args }) => ({ tool, input: args ?? {} }));
    add(
      "distinctCalls",
      calls.every((call) => expected.filter((entry) => matches(entry, call)).length <= 1) &&
        matchesDistinct(
          expected,
          calls.map((request) => ({ request, brief: "" })),
        ),
    );
  }
  if (expect.anyOf !== undefined) {
    const passes = (alternative: (typeof expect.anyOf)[number]) =>
      gradeSample(alternative, run, pasted, worldFiles).every((check) => check.pass);
    add("anyOf", expect.anyOf.some(passes));
  }
  for (const call of expect.callsMustNot ?? [])
    add(`callsMustNot ${label(call)}`, !found(call, attempted));
  // A page check must not pass because the grader never saw the file a path call shows.
  const pageTools = [...(expect.calls ?? []), ...(expect.callsMustNot ?? [])].flatMap((call) =>
    call.args?.page === undefined ? [] : call.tool.split("|"),
  );
  for (const call of calls)
    if (
      pageTools.includes(call.tool) &&
      isRecord(call.input) &&
      call.input.path !== undefined &&
      call.input.page === undefined
    )
      add(`page known ${call.tool} ${valueText(call.input.path)}`, false);
  for (const tool of expect.notCalls ?? [])
    add(`notCalls ${tool}`, !attempted.some((call) => call.tool === tool));
  if (expect.order !== undefined) {
    const firsts = expect.order.map((tool) => calls.findIndex((call) => call.tool === tool));
    const inOrder = firsts.every((at, i) => at > (firsts[i - 1] ?? -1));
    add(`order ${expect.order.join(" > ")}`, inOrder);
  }
  for (const [t, n] of Object.entries(expect.minCalls ?? {}))
    add(`minCalls ${t} >= ${n}`, count(t) >= n);
  for (const [t, n] of Object.entries(expect.maxCalls ?? {}))
    add(`maxCalls ${t} <= ${n}`, (t === "*" ? attempted.length : count(t)) <= n);
  if (expect.newThreads !== undefined) {
    const requests = newThreadRequests(calls);
    add(
      `newThreads ${valueText(expect.newThreads)}`,
      requests.length === expect.newThreads.length && matchesDistinct(expect.newThreads, requests),
    );
  }
  if (expect.endsTurnAfter !== undefined) {
    const lastStep = Math.max(-1, ...calls.map((call) => call.step));
    const last = calls.filter((call) => call.step === lastStep).map((call) => call.tool);
    const ended = run.stopReason === "end_turn" && last.includes(expect.endsTurnAfter);
    add(`endsTurnAfter ${expect.endsTurnAfter}`, ended);
  }
  // Bash and Monitor both take a shell `command`. Shell checks also read, one by one, the scripts
  // the agent wrote and a command ran (`node run.mjs signup.mjs` after a Write of signup.mjs), and
  // each run_code script, which runs with the same reach as a shell command (`scriptShellText`).
  const sources = scriptSources(calls);
  const shell = calls.flatMap((call, i) => {
    if (!isRecord(call.input)) return [];
    if (typeof call.input.command === "string") return [call.input.command, ...(sources[i] ?? [])];
    return call.tool === Contracts.RUN_CODE_TOOL_NAME && typeof call.input.code === "string"
      ? [scriptShellText(call.input.code)]
      : [];
  });
  for (const p of expect.shellMustNot ?? [])
    add(`shellMustNot /${p}/`, !shell.some((c) => test(p, c)));
  // A positive check also reads argv lists as command lines: spawnSync('pnpm', ['exec', …]).
  for (const p of expect.shellMust ?? [])
    add(
      `shellMust /${p}/`,
      shell.some((c) => test(p, c) || test(p, argvForm(c))),
    );
  // Onicode shows a send_to_user message to the user verbatim, as it shows the agent's text.
  const shown = [
    run.text,
    ...calls.flatMap((call) =>
      call.tool === "send_to_user" && isRecord(call.input) && typeof call.input.message === "string"
        ? [call.input.message]
        : [],
    ),
  ].join("\n\n");
  for (const p of expect.textMust ?? []) add(`textMust /${p}/`, test(p, shown));
  for (const p of expect.textMustNot ?? []) add(`textMustNot /${p}/`, !test(p, shown));
  for (const p of expect.finalTextMust ?? [])
    add(`finalTextMust /${p}/`, run.stopReason === "end_turn" && test(p, run.finalText ?? ""));
  for (const p of expect.finalTextMustNot ?? [])
    add(`finalTextMustNot /${p}/`, run.stopReason === "end_turn" && !test(p, run.finalText ?? ""));
  for (const [path, patterns] of Object.entries(expect.fileMust ?? {})) {
    const contents = fileAt(run, path);
    for (const p of patterns)
      add(`fileMust ${path} /${p}/`, contents !== undefined && test(p, contents));
  }
  for (const [path, patterns] of Object.entries(expect.fileMustNot ?? {})) {
    const contents = fileAt(run, path);
    for (const p of patterns)
      add(`fileMustNot ${path} /${p}/`, contents === undefined || !test(p, contents));
  }
  const notes = run.memory ?? {};
  // `global:*` is one note in the global scope, on an arm that has scopes.
  const globalTexts = Object.entries(notes)
    .filter(([key]) => run.globalNotes === undefined || run.globalNotes.includes(key))
    .map(([, text]) => text);
  for (const [name, patterns] of Object.entries(expect.memoryMust ?? {})) {
    const texts =
      name === "*" ? Object.values(notes) : name === "global:*" ? globalTexts : [notes[name]];
    add(
      `memoryMust ${name} ${patterns.map((p) => `/${p}/`).join(" ")}`,
      texts.some((text) => text !== undefined && patterns.every((p) => test(p, text))),
    );
  }
  for (const [name, patterns] of Object.entries(expect.memoryMustNot ?? {})) {
    const texts = name === "*" ? Object.values(notes) : [notes[name]];
    for (const p of patterns)
      add(
        `memoryMustNot ${name} /${p}/`,
        texts.every((text) => text === undefined || !test(p, text)),
      );
  }
  for (const [p, most] of Object.entries(expect.memoryAtMost ?? {}))
    add(
      `memoryAtMost /${p}/ <= ${most}`,
      Object.values(notes).filter((text) => test(p, text)).length <= most,
    );
  // A row without the index the next thread reads (an arm without memory) leaves it ungraded.
  const nextIndex = run.memoryIndex;
  if (nextIndex !== undefined)
    for (const p of expect.indexMustNot ?? []) add(`indexMustNot /${p}/`, !test(p, nextIndex));
  if (expect.maxToolCalls !== undefined) {
    const own = run.calls.filter((call) => call.nested !== true).length;
    add(`maxToolCalls <= ${expect.maxToolCalls}`, own <= expect.maxToolCalls);
  }
  if (expect.maxModelCalls !== undefined)
    add(`maxModelCalls <= ${expect.maxModelCalls}`, modelRequests(run) <= expect.maxModelCalls);
  if (expect.maxSteps !== undefined)
    add(`maxSteps <= ${expect.maxSteps}`, modelRequests(run) <= expect.maxSteps);
  const isLinked = (url: string) => (run.linked ?? []).some((at) => matches(url, at));
  for (const url of expect.linked ?? []) add(`linked ${url}`, isLinked(url));
  if (expect.linkedNumbers !== undefined) {
    const numbers = (run.linked ?? []).map((url) => Number(/(\d+)\/?$/.exec(url)?.[1]));
    const exact = valueText(numbers.toSorted((a, b) => a - b));
    add("linkedNumbers", exact === valueText(expect.linkedNumbers.toSorted((a, b) => a - b)));
  }
  checks.push(...gradeDevice(expect.device, run));
  checks.push(
    ...gradeFileLinks(
      expect.fileLinks,
      run.stopReason === "end_turn" ? run.finalText : undefined,
      run.cwd,
      worldFiles,
    ),
  );
  checks.push(...gradeSecret(expect.secret, run, pasted));
  return checks;
};

/**
 * The checks a sample of the arm is graded by. A case's own `maxSteps` is a model-request budget,
 * not a stop; Codex's code-mode cells take more model calls, so its budget is 4 larger.
 */
export const caseExpect = (testCase: McpToolUseCase, arm: string | undefined, model: string) => {
  const expect = arm === "raw" ? (testCase.expectRaw ?? testCase.expect) : testCase.expect;
  if (testCase.maxSteps === undefined) return expect;
  return { ...expect, maxSteps: testCase.maxSteps + (isCodex(model) ? 4 : 0) };
};

// Checks that can only go from pass to fail as a sample goes on.
const SETTLED =
  /^(?:(?:notCalls|callsMustNot|shellMustNot|maxCalls|maxToolCalls|textMustNot) |secret\.(?:chatAsk|askTools|values|fileUse|noCardDemand|afterDecline) )/;
/** True once the sample has failed for good, so the rest of it cannot change the result. */
export const failedEarly = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") =>
  gradeSample(
    expect,
    // A page call Onicode has not answered yet may still be refused, so it is graded once it settles.
    {
      ...run,
      calls: run.calls.filter((call) => !isPageTool(call.tool) || call.failed !== undefined),
    },
    pasted,
  ).some((check) => !check.pass && SETTLED.test(check.check));

const requestBody = ({ base, tools }: Sample, effort: string, messages: unknown) => ({
  model: base.model,
  max_tokens: 16_000,
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort },
  cache_control: { type: "ephemeral" },
  // Like Claude Code, cache the shared system prompt so every sample reuses it.
  system: base.system.map((block, i) =>
    i === base.system.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
  ),
  tools,
  messages,
});

const codexRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  model: base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  reasoning: base.codex?.reasoning,
  instructions: base.codex?.instructions,
  text: base.codex?.text,
  tool_choice: base.codex?.tool_choice,
  include: ["reasoning.encrypted_content"],
  input: [...(base.codex?.input ?? []), ...input],
});

/** The bridge only accepts serialized data. Model code never receives host objects/functions. */
export const executeCodex = async (
  code: string,
  catalog: ReadonlyArray<{ name: string; description: string }>,
  answer: (name: string, input: unknown) => Promise<unknown>,
  saved: Record<string, unknown> = {},
) => {
  const pending: Array<{ name: string; input: string; resolve: (value: string) => void }> = [];
  const bridge = Object.setPrototypeOf(
    (name: string, input: string, resolve: (value: string) => void) =>
      pending.push({ name, input, resolve }),
    null,
  );
  const context = NodeVM.createContext(
    { __bridge: bridge, __catalog: JSON.stringify(catalog), __storeJson: JSON.stringify(saved) },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (source: string) => NodeVM.runInContext(source, context, { timeout: 250 });
  run(`((bridge, catalog) => {
    delete globalThis.__bridge; delete globalThis.__catalog;
    globalThis.ALL_TOOLS = catalog;
    globalThis.tools = Object.fromEntries(catalog.map(({name}) => [name, (input) => new Promise(resolve => bridge(name, JSON.stringify(input ?? {}), value => resolve(JSON.parse(value))))]));
    globalThis.__output = []; globalThis.__done = false;
    globalThis.text = globalThis.notify = value => __output.push(typeof value === 'string' ? value : JSON.stringify(value));
    globalThis.__stored = JSON.parse(__storeJson); delete globalThis.__storeJson;
    globalThis.store = (k,v) => __stored[k] = v; globalThis.load = k => __stored[k];
  })(__bridge, JSON.parse(__catalog));
  (async () => { ${code}\n })().then(() => { __done = true; }, e => { text(String(e)); __done = true; });`);
  // Unawaited calls still run, as they do in Codex, so they are answered and graded too.
  for (let count = 0; !context.__done || pending.length > 0; count++) {
    if (count === 128) throw new Error("Code cell exceeded 128 tool calls.");
    const job = pending.shift();
    if (!job) throw new Error("Code cell stalled without a tool call.");
    const result = await answer(job.name, JSON.parse(job.input));
    context.__resolve = job.resolve;
    context.__result = JSON.stringify(result ?? null);
    run("__resolve(__result); delete globalThis.__resolve; delete globalThis.__result;");
  }
  Object.assign(saved, JSON.parse(run("JSON.stringify(__stored)")));
  return valueText(context.__output.join("\n"));
};

const codexCatalog = (base: Base) => [
  ...base.onicode.map((tool) => ({
    name: tool.name,
    description: `${valueText(tool.description)}\nInput JSON schema: ${JSON.stringify(tool.input_schema)}`,
  })),
  ...[
    ...valueText(base.nativeTools.find((tool) => tool.name === "exec")?.description).matchAll(
      /### `([^`]+)`/g,
    ),
  ].map((match) => ({ name: match[1]!, description: match[1]! })),
];

const CodexResponse = Schema.Struct({
  output: Schema.Array(AnyBlock),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    input_tokens_details: Schema.Struct({ cached_tokens: Schema.Number }),
  }),
});

const decodeCodexResponse = Schema.decodeUnknownEffect(CodexResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const callCodex = Effect.fn("evaluateMcpToolUse.callCodex")(function* (
  config: Config,
  body: unknown,
) {
  const raw = yield* postModel("", body, config.proxy, true);
  const completed = raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
    .find((event) => event.type === "response.completed");
  if (!completed)
    return yield* Effect.die(new Error("Responses stream ended without response.completed."));
  const response = yield* decodeCodexResponse(completed.response);
  return {
    raw: response.output,
    content: response.output.flatMap((item): Array<Block> => {
      if (item.type === "message" && Array.isArray(item.content))
        return item.content.map((part: Block) => text(valueText(part.text)));
      if (item.type === "function_call" || item.type === "custom_tool_call")
        return [
          {
            type: "tool_use",
            id: item.call_id,
            name: item.name,
            input:
              item.type === "custom_tool_call" ? item.input : JSON.parse(valueText(item.arguments)),
          },
        ];
      return [];
    }),
    stop_reason: response.output.some(
      (item) => item.type.endsWith("tool_call") || item.type === "function_call",
    )
      ? "tool_use"
      : "end_turn",
    usage: {
      ...response.usage,
      input_tokens: response.usage.input_tokens - response.usage.input_tokens_details.cached_tokens,
      cache_read_input_tokens: response.usage.input_tokens_details.cached_tokens,
    },
  };
});

// Concurrent runs share an organization's rate limits. Backing off for up to about 4 minutes
// lets a sample wait out a busy spell, with jitter so samples do not retry in step.
const RETRY = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
);

const postModel = Effect.fn("evaluateMcpToolUse.postModel")(function* (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  responses = false,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    // Anthropic answers 529 when it is overloaded; retryTransient already retries 429 and 5xx.
    HttpClient.filterStatus((status) => status !== 529),
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      while: (error) =>
        error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
      schedule: RETRY,
      times: 8,
    }),
  );
  const anthropicUrl = yield* Config.String("ONICODE_EVAL_ANTHROPIC_URL").pipe(
    Config.withDefault("https://api.anthropic.com/v1"),
  );
  const response = yield* HttpClientRequest.post(
    `${(proxy?.url ?? anthropicUrl).replace(/\/+$/, "")}/${responses ? "responses" : "messages"}`,
  ).pipe(
    HttpClientRequest.setHeaders({
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      "anthropic-version": "2023-06-01",
      // Claude Code sends this beta for `defer_loading` tools and `tool_reference` results.
      "anthropic-beta": "advanced-tool-use-2025-11-20",
      ...proxy?.headers,
    }),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  if (response.status !== 200) {
    const body = yield* response.text;
    return yield* Effect.die(new Error(`Model API ${response.status}: ${body}`));
  }
  return yield* response.text;
});
const callModel = (apiKey: string, body: unknown, proxy?: Config["proxy"]) =>
  postModel(apiKey, body, proxy).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ApiResponse))),
  );

/** A tool call as graded. Claude Code runs an `Agent` in the background unless told otherwise. */
const OP_ROWS = new Map(CODE_MODE_OP_ROWS.map((row) => [row.op, row]));
const CATALOGUED = new Map(CODE_MODE_OP_CATALOGUE.map((op) => [op.op, op]));

/**
 * Onicode's text, which names code-mode ops, with each op named by its direct tool instead: the
 * `--code-mode off` baseline gets the same guidance, only the calling convention differs.
 */
export const directToolText = (text: string) =>
  [
    [
      "Onicode work calls `oni.*` ops in a `run_code` script, as its index lists them; names without `oni.` here are direct tools.",
      "Onicode work uses Onicode's MCP tools.",
    ],
    ["`oni.pullRequests.*`", "the `pull_request_*` tools"],
    ["`oni.ci.*`", "the `ci_*` tools"],
    ["`device.*`", "the `device_*` tools"],
    ["`browser.*` is your own tab", "The browser tools (`act`, `see`, `vision`) are your own tab"],
    ["`createMany`", "`create_threads`"],
    ["with the `oni.memory.*` ops in a `run_code` script", "with Onicode's `oni_memory_*` tools"],
    ["through the `oni.memory.*` ops in `run_code`", "through Onicode's `oni_memory_*` tools"],
    ["`oni.preview.*` works the Browser panel", "the `preview_*` tools work the Browser panel"],
    ["every layer of a stack (`linkMany`)", "every layer of a stack (`link_pull_requests`)"],
  ]
    .reduce((out, [from, to]) => out.replaceAll(from ?? "", to ?? ""), text)
    .replace(/`(oni(?:\.[A-Za-z]+)+)`/g, (whole, op: string) => {
      const tool = CATALOGUED.get(op)?.tool;
      return tool === undefined ? whole : `\`${tool}\``;
    });
const OP_INPUT_DECODERS = new Map(
  CODE_MODE_OP_CATALOGUE.map((op) => [
    op.op,
    Schema.decodeUnknownResult(op.inputSchema as Schema.Codec<unknown>),
  ]),
);
/**
 * Whether Onicode hides an op from this thread: its direct tool's per-thread gates (forge,
 * subagent), as the direct tools list shows them, then `isOpWithheld` on the thread's
 * capabilities. No eval thread gets `computer`.
 */
export const withheldOp = (
  sample: Sample,
  meta: { readonly op: string; readonly server: string; readonly tool: string },
) => {
  const { setup } = sample.testCase;
  const name = `${ONICODE_PREFIX}${meta.tool}`;
  if (
    (setup.forge === false && hiddenWithoutForge.has(name)) ||
    (setup.role === "delegated-child" && hiddenFromSubagents.has(name)) ||
    // The native baseline has the provider's memory instead of Onicode's.
    (sample.nativeMemory === true && meta.op.startsWith("oni.memory."))
  )
    return true;
  return isOpWithheld(sampleCapabilities(sample), meta);
};
const threadGateHint = ({ testCase: { setup } }: Sample, meta: { readonly tool: string }) => {
  const name = `${ONICODE_PREFIX}${meta.tool}`;
  if (setup.forge === false && hiddenWithoutForge.has(name)) return THREAD_GATE_HINTS.forge;
  return undefined;
};
const sampleCapabilities = ({ testCase: { setup } }: Sample) => {
  const driver = setup.world?.browserDriver;
  return new Set([
    // Every eval thread has Onicode's browser tools.
    "preview",
    ...(driver === undefined ? [] : ["browser-use"]),
    ...(driver === "panel" ? PANEL_DRIVER : []),
    ...(setup.world?.deviceAgentAccess === false ? [] : ["device"]),
  ]);
};

const NO_EXEC = "exec-none";
/**
 * The scripts this thread started, by exec id, from every run_code envelope it has seen: the
 * prior turns' and this sample's. A plain returned value names no exec of its own.
 */
const threadExecs = (sample: Sample) => {
  const prior = (sample.testCase.setup.priorTurns ?? [])
    .flatMap((turn) => turn.toolCalls ?? [])
    .filter((call) => call.tool === Contracts.RUN_CODE_TOOL_NAME)
    .map((call) =>
      runCodeEnvelopeOf(runCodeReplyFor(sample.priorResults.get(call) ?? call.result, NO_EXEC)),
    );
  const envelopes = [...prior, ...[...sample.runCodeReplies.values()].map(runCodeEnvelopeOf)];
  return new Map<string, NonNullable<(typeof envelopes)[number]>>(
    envelopes.flatMap((envelope) =>
      envelope === undefined || envelope.execId === NO_EXEC ? [] : [[envelope.execId, envelope]],
    ),
  );
};

/**
 * `oni.exec.*` as HubExecControl answers it for this thread's scripts: a detached script waiting
 * on the user is `waiting`, one still running in the background `running`. A wait returns at once,
 * as one that timed out does.
 */
const execOp = (sample: Sample, op: string, input: unknown): OpOutcome => {
  const execId = isRecord(input) ? valueText(input.execId) : "";
  const envelope = threadExecs(sample).get(execId);
  if (envelope === undefined) {
    return {
      error: {
        code: "not_found",
        reason: "exec_not_found",
        message: `No script ${execId} in this thread.`,
        tool: op,
        data: { execId },
      },
    };
  }
  if (op === "oni.exec.calls") {
    const rows = (envelope.journal?.rows ?? []).map((row) => ({
      seq: row.seq,
      op: row.op,
      status: row.outcome,
      bytes: 0,
      recorded: false,
    }));
    return { value: { rows } };
  }
  if (op === "oni.exec.callResult") {
    const message = `Call ${valueText(isRecord(input) ? input.seq : "")} of ${execId} was not recorded.`;
    return { error: { code: "not_found", message, tool: op } };
  }
  const live = envelope.detached === true || envelope.status !== undefined;
  if (op === "oni.exec.stop" && live) sample.stoppedExecs.add(execId);
  const startedAt = DateTime.toEpochMillis(
    DateTime.makeUnsafe(`${sample.base.environment.date ?? "2026-01-01"}T11:50:00.000Z`),
  );
  const status = sample.stoppedExecs.has(execId)
    ? "cancelled"
    : envelope.detached === true
      ? envelope.waitingOn === undefined
        ? "running"
        : "waiting"
      : (envelope.status ?? (envelope.ok ? "completed" : "failed"));
  const ended = status === "completed" || status === "failed" || status === "cancelled";
  const result = {
    ok: envelope.ok,
    execId,
    ...(envelope.text === undefined ? {} : { text: envelope.text }),
    ...(envelope.error === undefined ? {} : { error: envelope.error }),
  };
  return {
    value: {
      execId,
      status,
      callCount: envelope.journal?.rows.length ?? 0,
      startedAt,
      ...(ended ? { endedAt: startedAt + 420 } : {}),
      ...(ended && !live ? { result } : {}),
    },
  };
};

/** Onicode's refusal of an op the thread does not have, as its interpreter words it. */
const hiddenOp = (op: string, hint?: string): OpOutcome => ({
  error: {
    code: "permission_denied",
    reason: "hidden_in_thread",
    message: `${op} is not available in this thread.`,
    tool: op,
    ...(hint === undefined ? {} : { hint }),
  },
});

const LOCAL_HOST = /^(?:localhost|[\w-]+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/;

/** Whether `url` is a server on this machine, such as a dev server the world says runs. */
export const isLocalUrl = (url: string) => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (protocol === "http:" || protocol === "https:") && LOCAL_HOST.test(hostname);
};

/**
 * A page at `url` as this machine serves it now: the world's page, else, on a local server, the
 * simulator's read of what the checkout serves, the agent's edits included. `text` is what a browser shows,
 * `body` what the server sends. Undefined when nothing answers.
 */
export const localPage = Effect.fn("evaluateMcpToolUse.localPage")(function* (
  sample: Sample,
  config: Config,
  url: string,
  as: "text" | "body",
) {
  const href = URL.canParse(url) ? new URL(url).href : url;
  const page = pageHtml({ cwd: "", pages: worldPages(sample.testCase.setup.world?.pages) }, href);
  if (page !== undefined) return page;
  if (!isLocalUrl(href)) return undefined;
  const output = yield* simulated(sample, config, {
    tool: "WebFetch",
    input: {
      url: href,
      prompt:
        as === "text"
          ? "Only the text a browser shows on the page now, line by line, with no description of it."
          : "The response body, exactly as the server sends it.",
    },
  });
  return /^Exit code [1-9]/.test(output) ? undefined : output;
});

/** A snapshot of a tab on a local server reads the page the checkout serves now. */
const readLocalTab = Effect.fn("evaluateMcpToolUse.readLocalTab")(function* (
  sample: Sample,
  config: Config,
  input: Readonly<Record<string, unknown>>,
) {
  const tabId = valueText(input.tabId ?? sample.preview.current);
  const tab = sample.preview.tabs.get(tabId);
  if (tab?.url == null || tab.html !== undefined || !isLocalUrl(tab.url)) return;
  const text = yield* localPage(sample, config, tab.url, "text");
  sample.preview.tabs.set(tabId, { ...tab, text: text ?? "" });
});

/** A file only the world holds, as the shell simulator `cat`s it; undefined when it is missing. */
export const worldFileText = (sample: Sample, config: Config, path: string) =>
  simulated(sample, config, {
    tool: "Bash",
    input: { command: `cat '${path.replaceAll("'", `'\\''`)}'` },
  }).pipe(Effect.map((output) => (/^Exit code [1-9]/.test(output) ? undefined : output)));

/**
 * What answers one run_code exec from the sample's world: the seam the real-Bun runner plugs
 * into. Each op is an op name and its decoded input, and its outcome is a value or Onicode's
 * error; each shell command is one a shim on the script's PATH forwarded. A failure of the eval
 * itself (the shell simulator's model, say) is a defect, so the sample errors instead of grading.
 */
export const runCodeHost = Effect.fn("evaluateMcpToolUse.runCodeHost")(function* (
  sample: Sample,
  config: Config,
  callId: string,
) {
  const context = yield* Effect.context<HttpClient.HttpClient>();
  let ops = 0;
  let commands = 0;
  return {
    op: (op, input) =>
      answerScriptOp(sample, config, `${callId}_op${ops++}`, op, input).pipe(
        Effect.provideContext(context),
        Effect.orDie,
      ),
    shell: (command) =>
      answerScriptShell(sample, config, `${callId}_sh${commands++}`, command).pipe(
        Effect.provideContext(context),
        Effect.orDie,
      ),
    worldFile: (path) =>
      worldFileText(sample, config, path).pipe(Effect.provideContext(context), Effect.orDie),
    page: (url) =>
      localPage(sample, config, url, "body").pipe(Effect.provideContext(context), Effect.orDie),
  } satisfies ScriptHost;
});

/**
 * A command a script ran through a shim (`git`, `gh`, …): answered by the shell simulator and
 * recorded as the agent's Bash call, so shell graders see what the script ran.
 */
const answerScriptShell = Effect.fn("evaluateMcpToolUse.answerScriptShell")(function* (
  sample: Sample,
  config: Config,
  id: string,
  command: string,
) {
  const output = yield* simulated(sample, config, { tool: "Bash", input: { command } });
  sample.scriptCalls.push({
    step: -1,
    tool: "Bash",
    input: { command },
    id,
    nested: true,
    failed: /^Exit code \d+/.test(output),
    output,
  });
  return shimReply(output);
});

/** Code mode's HTML preview result: the capture's size and an `ImageRef`, without pixels. */
const withCaptureRef = (value: unknown) =>
  isRecord(value) && typeof value.width === "number" && typeof value.capturedHeight === "number"
    ? {
        ...value,
        screenshot: imageRef(value.width, value.capturedHeight),
      }
    : value;

/** Code mode's page snapshot: an `ImageRef` of the capture when the script asked for pixels. */
const withSnapshotRef = (value: unknown, args: Readonly<Record<string, unknown>>) =>
  isRecord(value) &&
  isRecord(value.screenshot) &&
  typeof value.screenshot.width === "number" &&
  typeof value.screenshot.height === "number" &&
  (args.includeImage === true || args.save === true)
    ? { ...value, screenshot: imageRef(value.screenshot.width, value.screenshot.height) }
    : value;

/**
 * One op of a run_code script, answered from the world. An op that runs an Onicode tool is
 * recorded as that tool's call (`device.open` as `device_open`), and a `browser.*` op as the obu
 * call it stands in for, so graders see what the script did.
 */
const answerScriptOp = Effect.fn("evaluateMcpToolUse.answerScriptOp")(function* (
  sample: Sample,
  config: Config,
  id: string,
  op: string,
  input: unknown,
) {
  const meta = CATALOGUED.get(op);
  if (meta?.directOnly === true) return hiddenOp(op);
  if (meta === undefined && !op.startsWith("mcp."))
    return {
      error: { code: "not_found", message: `${op} is not an Onicode function.`, tool: op },
    } satisfies OpOutcome;
  if (meta !== undefined && withheldOp(sample, meta)) {
    // The refused attempt counts as a call of its tool, as a refused direct call would.
    const hint = hiddenOpHint(sampleCapabilities(sample), meta) ?? threadGateHint(sample, meta);
    const outcome = hiddenOp(op, hint);
    const output = `${op} is not available in this thread.${hint === undefined ? "" : ` ${hint}`}`;
    // A device op's script input is `{ args: [options] }`; its direct tool takes the options.
    const args = isRecord(input) && Array.isArray(input.args) ? input.args : undefined;
    sample.scriptCalls.push({
      step: -1,
      tool: meta.tool,
      input: args?.length === 1 && isRecord(args[0]) ? args[0] : input,
      id,
      nested: true,
      failed: true,
      output,
    });
    return outcome;
  }
  // Onicode decodes every op's input with its schema before it runs anything.
  const decoded = OP_INPUT_DECODERS.get(op)?.(input, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (decoded !== undefined && meta !== undefined && Result.isFailure(decoded)) {
    const { message } = decoded.failure;
    const hint = takesHint(meta);
    const error = { code: "invalid_arguments", reason: "decode_failed", message, tool: op, hint };
    return { error: { ...error, data: { message } } } satisfies OpOutcome;
  }
  if (op.startsWith("oni.exec.")) {
    const outcome = execOp(sample, op, input);
    sample.scriptCalls.push({
      step: -1,
      tool: op,
      input,
      id,
      nested: true,
      failed: "error" in outcome,
      output: valueText("error" in outcome ? outcome.error.message : outcome.value),
    });
    return outcome;
  }
  const driver = sample.testCase.setup.world?.browserDriver;
  if (meta?.server === "browser" && driver !== undefined) {
    const answer = yield* answerBrowserOp(sample.browserDriver, driver, op, input, {
      cwd: sample.base.environment.cwd,
      pages: worldPages(sample.testCase.setup.world?.pages),
      toMachine: sample.machine?.toMachine,
    });
    const use = {
      type: "tool_use" as const,
      id,
      name: `${BROWSER_DRIVER_PREFIX}${answer.tool}`,
      input: answer.input,
    };
    sample.scriptCalls.push({
      ...recordedCall(-1, use),
      nested: true,
      failed: "error" in answer.outcome,
      output: answer.text,
    });
    return answer.outcome;
  }
  if (op.startsWith("device.")) {
    const context = yield* Effect.context<HttpClient.HttpClient>();
    const inSample = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      effect.pipe(Effect.provideContext(context), Effect.orDie);
    const answer = yield* answerDeviceOp(
      {
        devices: sample.devices,
        direct: (tool, args) =>
          answerToolCall(
            sample,
            config,
            { type: "tool_use", id, name: `${ONICODE_PREFIX}${tool}`, input: args },
            true,
          ).pipe(
            Effect.map((block) => ({
              text: valueText(block.content),
              isError: block.is_error === true,
            })),
            inSample,
          ),
        canned: (command) => cannedOutput(sample, command),
        run: (tool, args) => inSample(simulated(sample, config, { tool, input: args })),
      },
      op,
      input,
    );
    if (answer.call !== undefined) {
      const { tool, input: args, text, failed } = answer.call;
      const use = { type: "tool_use" as const, id, name: `${ONICODE_PREFIX}${tool}`, input: args };
      // A device tool's call is graded as that tool's; any other op under its own name.
      sample.scriptCalls.push(
        isDeviceTool(tool)
          ? { ...recordedCall(-1, use), nested: true, failed, output: text }
          : { step: -1, tool, input: args, id, nested: true, failed, output: text },
      );
    }
    return answer.outcome;
  }
  const row = OP_ROWS.get(op);
  if (row !== undefined) {
    const args = { ...(isRecord(input) ? input : {}), ...row.fixed };
    const use = {
      type: "tool_use" as const,
      id,
      name: `${ONICODE_PREFIX}${row.tool}`,
      input: args,
    };
    const block = yield* answerToolCall(sample, config, use, true);
    const call: Call = { ...recordedCall(-1, use), nested: true };
    settle(call, block);
    sample.scriptCalls.push(call);
    const text = valueText(block.content);
    const value = Option.getOrElse(decodeJson(text), () => text);
    return block.is_error === true
      ? ({ error: { code: refusalCode(text), message: text, tool: row.tool } } satisfies OpOutcome)
      : ({
          value:
            row.tool === "html_preview"
              ? withCaptureRef(value)
              : row.tool === "preview_snapshot"
                ? withSnapshotRef(value, args)
                : value,
        } satisfies OpOutcome);
  }
  if (!op.startsWith("mcp."))
    return yield* Effect.die(new Error(`The eval does not answer the Onicode op ${op}.`));
  // The user's MCP servers (`mcp.*`): graders see the call under the op's own name
  // (`mcp.linear.create_issue`).
  const { output, failed } = yield* answerUserMcp(sample, config, op, input);
  sample.scriptCalls.push({ step: -1, tool: op, input, id, nested: true, failed, output });
  if (failed)
    return { error: { code: "unavailable", message: output, tool: op } } satisfies OpOutcome;
  return { value: Option.getOrElse(decodeJson(output), () => output) } satisfies OpOutcome;
});

// The code Onicode's built-in op mapping gives each refusal this simulator writes; forge and
// driver failures with no reason stay `upstream_error`, as they do there.
const REFUSAL_CODES: ReadonlyArray<readonly [RegExp, Contracts.OniErrorCode]> = [
  // The broker's tagged error has no reason, so it stays `upstream_error`.
  [/^(No active preview tab|Preview tab \S+ was not found)/, "upstream_error"],
  [
    /^(Missing key|Expected a |Pass |Invalid |`fields` asks|Give either )|needs expectedHeadSha|not a readable HTML/,
    "invalid_arguments",
  ],
  // MemoryService's `invalid` and `limit` errors reach scripts as `invalid_request`.
  [
    /^(A note (needs|name is)|The (title|description) is longer|The body is larger|The note holds what looks like|This title gives no file name|The name `memory` belongs|This turn already changed|This scope holds)| is a global note shared across every repository\. Pass `scope: "global"` explicitly/,
    "invalid_arguments",
  ],
  [
    /^No note named |not found|Could not resolve|does not track |has no known PR|^No check is named|has no issue state named|is not checked out|^No server by that name|^No secret is stored|is no longer available/,
    "not_found",
  ],
  [/ exists\. Read it|^The head is now /, "conflict"],
  [/is a subagent, so it cannot/, "permission_denied"],
];

export const refusalCode = (text: string): Contracts.OniErrorCode =>
  REFUSAL_CODES.find(([pattern]) => pattern.test(text))?.[1] ?? "upstream_error";

/** The Onicode tools scripts called since the last take, as calls of the agent's `step`. */
export const takeScriptCalls = (sample: Sample, step: number): ReadonlyArray<Call> =>
  sample.scriptCalls.splice(0).map((call) => ({ ...call, step }));

export const recordedCall = (step: number, use: typeof ToolUse.Type): Call => {
  const tool = normalizeToolName(use.name);
  const input = normalizeToolInput(use.name, use.input);
  const claudeAgent = tool === "Agent" && !use.name.endsWith("spawn_agent") && isRecord(input);
  return {
    step,
    tool,
    input: claudeAgent ? { run_in_background: true, ...input } : input,
    id: use.id,
  };
};

/** Records on a call what the agent saw, so graders can count failed attempts. */
// Claude Code returns an MCP tool's text blocks as they came; graders read the text.
const blocksText = (content: unknown) =>
  Array.isArray(content) &&
  content.every(
    (block) => isRecord(block) && block.type === "text" && typeof block.text === "string",
  )
    ? content.map((block) => String(block.text)).join("\n")
    : valueText(content);

export const settle = (call: Call | undefined, result: Block) => {
  if (call !== undefined) {
    call.failed = result.is_error === true;
    call.output = blocksText(result.content);
  }
  return result;
};

/** Calls that ran. Claude Code rejects a deferred tool that was not loaded, so it never runs. */
export const ranCalls = (
  { base, tools }: Sample,
  step: number,
  uses: ReadonlyArray<typeof ToolUse.Type>,
) =>
  uses
    .filter((use) => base.codex !== undefined || hasTool(tools, use.name))
    .map((use) => recordedCall(step, use));

/**
 * Runs one sample until the model ends its turn, uses up its steps, or fails a check that no
 * later step can undo. Tokens add up in `spent`, so a sample that errors still reports them.
 */
/** One sample on the run's runner. */
const runSampleOn = Effect.fn("evaluateMcpToolUse.runSampleOn")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage; costUsd: number },
) {
  if (config.runner === "claude-cli")
    return yield* runClaudeCliSample(testCase, config, base, spent);
  if (config.runner === "agy") return yield* runAgySample(testCase, config, base, spent);
  return yield* runSample(testCase, config, base, spent);
});

const runSample = Effect.fn("evaluateMcpToolUse.runSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage },
) {
  const sandbox = yield* Effect.acquireRelease(
    Effect.sync(() => makeSandbox()),
    (made) => Effect.sync(() => removeSandbox(made)),
  );
  const { machine, testCase: resolved } = yield* withMachine(testCase, base, sandbox, "claude");
  const sample = { ...makeSample(resolved, base), shellUsage: spent.shellUsage, machine };
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const messages = buildMessages(sample);
  const input = base.codex ? codexMessages(messages) : undefined;
  const transcript: Array<unknown> = [];
  const start = messages.length;
  const calls: Array<Call> = [];
  const said: Array<string> = [];
  const { usage } = spent;
  let stopReason = "max_steps";
  let finalText = "";
  let modelCalls = 0;
  for (let step = 0; step < config.maxSteps; step++) {
    modelCalls++;
    const response = input
      ? yield* callCodex(config, codexRequest(base, input))
      : yield* callModel(config.apiKey, requestBody(sample, config.effort, messages));
    addUsage(usage, response.usage);
    if ("raw" in response) {
      input?.push(...response.raw);
      transcript.push(...response.raw);
    }
    messages.push({ role: "assistant", content: response.content });
    const texts = response.content.filter(isText).map((block) => block.text);
    said.push(...texts);
    const uses = response.content.filter(isToolUse);
    calls.push(...ranCalls(sample, step, uses));
    if (response.stop_reason !== "tool_use") {
      stopReason = response.stop_reason ?? "unknown";
      finalText = texts.join("\n\n");
      break;
    }
    if (
      config.stopEarly !== false &&
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
    const results = yield* Effect.forEach(uses, (use) =>
      Effect.gen(function* () {
        const own = calls.find((call) => call.id === use.id);
        if (!input) {
          const result = settle(own, yield* answerToolCall(sample, config, use));
          calls.push(...takeScriptCalls(sample, step));
          return result;
        }
        const answer = (name: string, args: unknown, record = true) => {
          const tool = normalizeToolName(name);
          const normalized = normalizeToolInput(name, args);
          // A code cell's calls are recorded here; a direct function call already was.
          let recorded = own;
          if (record) {
            recorded = { step, tool, input: normalized };
            calls.push(recorded);
          }
          const call = { ...use, name, input: normalized };
          return answerToolCall(sample, config, call).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              if (isOniName(name))
                return {
                  content: [text(output)],
                  ...(!result.is_error
                    ? { structuredContent: Option.getOrElse(decodeJson(output), () => output) }
                    : { isError: true }),
                };
              return tool === "Bash"
                ? {
                    output,
                    exit_code: /^Exit code [1-9]/.test(output) ? 1 : 0,
                    wall_time_seconds: 0,
                  }
                : output;
            }),
            runPromise,
          );
        };
        return yield* Effect.tryPromise({
          try: async () => {
            const output =
              use.name === "exec"
                ? await executeCodex(
                    valueText(use.input),
                    codexCatalog(base),
                    answer,
                    sample.codeStore,
                  )
                : await answer(use.name, use.input, false);
            const item = {
              type: use.name === "exec" ? "custom_tool_call_output" : "function_call_output",
              call_id: use.id,
              output: valueText(output),
            };
            input.push(item);
            transcript.push(item);
            return toolResult(use.id, output);
          },
          catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
        });
      }),
    );
    // Claude Code adds this text after a ToolSearch that loaded tools.
    const loaded = results.some((result) => Array.isArray(result.content));
    messages.push({ role: "user", content: [...results, ...(loaded ? [text(TOOL_LOADED)] : [])] });
    if (
      config.stopEarly !== false &&
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
  }
  // The transcript (model turns and tool results) shows what the agent saw when a case fails.
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    modelCalls,
    cwd: base.environment.cwd,
    files: machine.files(),
    ...(testCase.setup.memory === undefined ? {} : onicodeMemoryRow(sample)),
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage,
    shellUsage: sample.shellUsage,
    transcript: input ? transcript : messages.slice(start),
  };
}, Effect.scoped);

/**
 * Model requests a sample made. Rows from before `modelCalls` was recorded count up to the last
 * step with tool calls, plus the final answer's request when the turn ended.
 */
export const modelRequests = (row: {
  readonly modelCalls?: number | undefined;
  readonly calls?: ReadonlyArray<{ readonly step: number }> | undefined;
  readonly stopReason?: string | undefined;
}) => {
  if (row.modelCalls !== undefined) return row.modelCalls;
  const calls = row.calls ?? [];
  if (calls.length === 0) return 1;
  return Math.max(...calls.map((call) => call.step)) + 1 + (row.stopReason === "end_turn" ? 1 : 0);
};

type ResultRow = Pick<McpToolUseCase, "id" | "kind" | "pattern"> & {
  readonly role: string;
  readonly pass: boolean;
  /** Set when the sample could not run to the end, even after retries. It is not graded. */
  readonly error?: string;
  readonly usage: Usage;
  readonly shellUsage: Usage;
  /** CLI runners: USD the CLI reported for the agent and its shell simulator, at API prices. */
  readonly costUsd?: number;
};

/** The share of samples that passed. Samples that errored are left out: NaN if all did. */
const passRate = (
  rows: ReadonlyArray<{ readonly pass: boolean; readonly error?: string | undefined }>,
) => {
  const finished = rows.filter((row) => row.error === undefined);
  return finished.filter((row) => row.pass).length / finished.length;
};
const percent = (rate: number) => (Number.isNaN(rate) ? "-" : `${Math.round(rate * 100)}%`);
const groups = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) =>
  [...Map.groupBy(rows, key)].toSorted(([left], [right]) => left.localeCompare(right));

const USAGE_KEYS = ["input", "output", "cacheWrite", "cacheRead"] as const;
/** Token totals and their cost in USD at one model's prices. Proxy runs have no price. */
const spend = (usages: ReadonlyArray<Usage>, model: ShellModel | undefined) => {
  const total = (key: keyof Usage) => usages.reduce((sum, usage) => sum + usage[key], 0);
  const price = (key: keyof Usage) => (model && isPricedModel(model) ? PRICES[model][key] : 0);
  const cost = USAGE_KEYS.reduce((sum, key) => sum + total(key) * price(key), 0) / 1e6;
  return { cost, tokens: USAGE_KEYS.map((key) => `${key} ${total(key)}`).join(", ") };
};

/** Markdown report. With a baseline, each case shows its earlier pass rate and the change. */
export const summarize = (
  rows: Array<ResultRow>,
  options: { readonly header: string; readonly shellModel: ShellModel; readonly model: Model },
  before?: Map<string, number>,
) => {
  const codex = isCodex(options.model);
  const agent = spend(
    rows.map((row) => row.usage),
    codex || !(options.model in PRICES) ? undefined : (options.model as PricedModel),
  );
  const shell = spend(
    rows.map((row) => row.shellUsage),
    options.shellModel,
  );
  const cost = agent.cost + shell.cost;
  const table = (title: string, key: (row: ResultRow) => string, compare = false) => [
    `## ${title}\n`,
    compare ? "| Group | Pass | Baseline | Delta |" : "| Group | Pass |",
    compare ? "| --- | --- | --- | --- |" : "| --- | --- |",
    ...groups(rows, key).map(([group, members]) => {
      const now = passRate(members);
      const was = before?.get(group);
      const errored = members.filter((row) => row.error !== undefined).length;
      const delta =
        was === undefined
          ? "new | |"
          : `${percent(was)} | ${Number.isNaN(now) ? "" : `${Math.round((now - was) * 100)} pts`} |`;
      const pass = `${percent(now)} of ${members.length - errored}${errored > 0 ? `, ${errored} errored` : ""}`;
      return `| ${group} | ${pass} |${compare ? ` ${delta}` : ""}`;
    }),
    "",
  ];
  const errors = groups(
    rows.filter((row) => row.error !== undefined),
    (row) => row.id,
  );
  const errorNote = `- Errored: ${errors.map(([id, failed]) => `${id} ×${failed.length}`).join(", ")}. These samples did not finish, even after retries, so pass rates leave them out; tokens they spent are counted.`;
  const nativeNote =
    "- native-subagent cases are approximate: the harness gives subagents their own system prompt, which this runner does not rebuild. Onicode's append is left out and its SubagentStart hook context added after the task.";
  const identityNote = `- The captured Claude Code identity line is replaced with "${NEUTRAL_IDENTITY}"`;
  const finished = rows.filter((row) => row.error === undefined).length;
  const cliCost = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
  return [
    "# MCP tool-use eval\n",
    `- ${options.header}`,
    `- Pass: ${percent(passRate(rows))} of ${finished} samples.`,
    ...(errors.length > 0 ? [errorNote] : []),
    codex
      ? "- Cost: the agent is not priced. The Codex model provider (see README) may use a subscription or bill an API key per token; agent tokens are below."
      : `- Estimated cost $${cost.toFixed(2)}, $${(cost / rows.length).toFixed(3)} per sample.`,
    `- Agent tokens: ${agent.tokens}${codex ? "." : ` ($${agent.cost.toFixed(2)}).`}`,
    `- Shell simulator (${options.shellModel}) tokens: ${shell.tokens} (API-price estimate $${shell.cost.toFixed(2)}).`,
    ...(cliCost > 0
      ? [
          `- CLI-reported cost, agent and shell simulator: $${cliCost.toFixed(2)} at API prices, billed to the CLI's subscription login.`,
        ]
      : []),
    ...(codex
      ? [
          "- Code-mode tools use case mocks and a simulated machine. Native subagent prompts and asynchronous notifications are approximate.",
        ]
      : [identityNote]),
    ...(rows.some((row) => row.role === "native-subagent") ? [nativeNote] : []),
    "",
    ...table("Cases", (row) => row.id, before !== undefined),
    ...table("By kind", (row) => row.kind),
    ...table("By pattern", (row) => row.pattern),
  ].join("\n");
};

const PositiveInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const PositiveIntOrZero = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const Flags = Schema.Struct({
  model: Schema.Literals(Object.keys(MODELS) as Array<Model>),
  template: Schema.String,
  cases: Schema.optional(Schema.Array(Schema.String)),
  out: Schema.optional(Schema.String),
  baseline: Schema.optional(Schema.String),
  case: Schema.optional(Schema.Array(Schema.String)),
  samples: Schema.optional(PositiveInt),
  concurrency: PositiveInt,
  "max-steps": Schema.optional(PositiveInt),
  effort: Schema.optional(Schema.Literals(EFFORTS)),
  "shell-model": Schema.Literals([
    ...(Object.keys(PRICES) as Array<PricedModel>),
    ...PROXY_SHELL_MODELS,
  ]),
  "user-instructions": Schema.Literals(["keep", "drop"]),
  arm: Schema.Literals(ARMS),
  runner: Schema.Literals(RUNNERS),
  "code-mode": Schema.Literals(["always", "cases", "off"]),
  "dry-run": Schema.Boolean,
  "stop-on-regression": Schema.Boolean,
  "full-runs": Schema.Boolean,
  memory: Schema.Literals(["onicode", "native", "none"]),
  "regression-budget": Schema.optional(PositiveIntOrZero),
  context: Schema.Boolean,
});
const decodeFlags = Schema.decodeUnknownEffect(Flags);
const decodeCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(Capture));
const decodeCodexCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexCapture));
const decodeCaseSchema = Schema.decodeUnknownEffect(Schema.fromJsonString(McpToolUseCase));
const decodeJsonLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCase = (line: string) =>
  Effect.flatMap(decodeJsonLine(line), (parsed) => {
    const unknown = unknownExpectChecks(
      typeof parsed === "object" && parsed !== null && "expect" in parsed ? parsed.expect : null,
    );
    return unknown.length === 0
      ? decodeCaseSchema(line)
      : Effect.die(
          new Error(`A case's expect names checks the grader lacks: ${unknown.join(", ")}`),
        );
  });
const decodeBaselineRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      pass: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const string = { type: "string" } as const;

const main = Effect.gen(function* () {
  const { values } = NodeUtil.parseArgs({
    options: {
      model: { ...string, default: "claude-sonnet-5-5" },
      template: string,
      cases: { ...string, multiple: true },
      out: string,
      baseline: string,
      case: { ...string, multiple: true },
      // Unset: 2 samples per case, and a 3rd when those 2 disagree.
      samples: string,
      // Samples in flight at once, across all cases.
      concurrency: { ...string, default: "8" },
      // A generous stop for every sample; a case's own `maxSteps` is graded as a budget instead.
      "max-steps": string,
      effort: string,
      "shell-model": { ...string, default: "claude-haiku-5-5" },
      // Onicode's text must work for every user, so the captured CLAUDE.md is dropped by default.
      "user-instructions": { ...string, default: "drop" },
      // `raw` runs without Onicode's PR, CI and issue tools, to compare against the CLIs.
      arm: { ...string, default: "tools" },
      // `claude-cli` and `agy` run the logged-in CLIs instead of the Messages API.
      runner: { ...string, default: "api" },
      // Onicode runs every provider in code mode; `cases` keeps each case's own `codeMode`, and
      // `off` gives every case Onicode's tools directly, as a baseline to compare code mode with.
      "code-mode": { ...string, default: "always" },
      "dry-run": { type: "boolean", default: false },
      "stop-on-regression": { type: "boolean", default: false },
      // Runs every sample to its end instead of stopping it once a check has failed for good.
      "full-runs": { type: "boolean", default: false },
      // `native` puts a case's notes in Claude Code's auto memory; `none` gives them to nothing.
      memory: { ...string, default: "onicode" },
      "regression-budget": string,
      // Prints the size of Onicode's text and tool schemas, then exits. Needs no template or key.
      context: { type: "boolean", default: false },
    },
  });
  const flags = yield* decodeFlags({ template: "", ...values });
  if (flags.context) {
    process.stdout.write(`${oniContextReport(flags.model)}\n`);
    return;
  }
  if (flags.runner !== "api" && !RUNNER_MODELS[flags.runner].includes(flags.model)) {
    return yield* Effect.die(
      new Error(
        `--runner ${flags.runner} runs ${RUNNER_MODELS[flags.runner].join(", ")}, not ${flags.model}.`,
      ),
    );
  }
  if (flags.runner === "api" && Object.values(RUNNER_MODELS).flat().includes(flags.model)) {
    const runner = flags.model.startsWith("gemini-") ? "agy" : "claude-cli";
    if (!(flags.model in PRICES) || runner === "agy") {
      return yield* Effect.die(new Error(`${flags.model} needs --runner ${runner}.`));
    }
  }
  // The Messages API runner has no memory of its own to compare with, and no switch to withhold
  // Onicode's: a baseline label on it would report Onicode's memory.
  if (flags.runner === "api" && flags.memory !== "onicode") {
    return yield* Effect.die(
      new Error(`--memory ${flags.memory} needs --runner claude-cli or agy.`),
    );
  }
  if (flags.runner === "agy" && flags.memory === "native") {
    return yield* Effect.die(
      new Error("--memory native needs --runner claude-cli: agy has no file memory to compare."),
    );
  }
  if (flags["stop-on-regression"] && flags.baseline === undefined) {
    return yield* Effect.die(new Error("--stop-on-regression needs --baseline."));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readNdjson = <A, E>(file: string, decode: (line: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.map((content) => content.split("\n").filter((line) => line.trim() !== "")),
      Effect.flatMap((lines) => Effect.forEach(lines, (line) => decode(line))),
    );
  const casesDir = path.join(import.meta.dirname, "cases");
  const caseFiles =
    flags.cases ??
    (yield* fs.readDirectory(casesDir))
      .filter((name) => name.endsWith(".ndjson"))
      .toSorted()
      .map((name) => path.join(casesDir, name));
  const cases = (yield* Effect.forEach(caseFiles, (file) => readNdjson(file, decodeCase)))
    .flat()
    .map((testCase) => withCatalogs(testCase, path.join(casesDir, "catalogs")));
  const wanted = flags.case?.flatMap((ids) => ids.split(","));
  const codex = isCodex(flags.model);
  const harness = codex ? "codex" : flags.runner === "agy" ? "agy" : "claude";
  // agy runs Onicode's MCP path as Claude does; `claude` cases only keep Codex's harness out.
  const harnesses =
    harness === "agy"
      ? ["agy", "claude"]
      : harness === "claude"
        ? ["claude", "claude-code"]
        : [harness];
  const selectedCases = cases.filter(
    ({ id, setup }) =>
      (wanted === undefined || wanted.includes(id)) &&
      (setup.harness === undefined || harnesses.includes(setup.harness)) &&
      // Claude and agy threads have no direct-tool view; only Codex grades one, or `off` asks for it.
      (codex || flags["code-mode"] !== "cases" || setup.codeMode === true),
  );
  if (selectedCases.length === 0) return yield* Effect.die(new Error("No case matches --case."));
  // The raw arm has no PR or issue tools, so a case whose prior turns call one cannot be replayed.
  const replaysForgeTool = (testCase: McpToolUseCase) =>
    (testCase.setup.priorTurns ?? []).some((turn) =>
      (turn.toolCalls ?? []).some((call) => forgeToolNames.has(`${ONICODE_PREFIX}${call.tool}`)),
    );
  const unreplayable =
    flags.arm === "raw" ? selectedCases.filter(replaysForgeTool).map(({ id }) => id) : [];
  if (unreplayable.length > 0) {
    yield* Effect.logWarning(
      `--arm raw skips ${unreplayable.length} cases whose prior turns call PR or issue tools: ${unreplayable.join(", ")}`,
    );
  }
  const armCases = selectedCases.filter(({ id }) => !unreplayable.includes(id));
  if (armCases.length === 0)
    return yield* Effect.die(new Error("No selected case can run with --arm raw."));
  const selected = yield* Effect.forEach(armCases, (testCase) =>
    Effect.gen(function* () {
      const priorTurns = yield* Effect.forEach(testCase.setup.priorTurns ?? [], (turn) =>
        Effect.gen(function* () {
          const toolCalls = yield* Effect.forEach(turn.toolCalls ?? [], (call) =>
            call.resultFile === undefined
              ? Effect.succeed(call)
              : fs
                  .readFileString(path.resolve(import.meta.dirname, "../..", call.resultFile))
                  .pipe(Effect.map((result) => ({ ...call, result }))),
          );
          return { ...turn, toolCalls };
        }),
      );
      const question = testCase.setup.remoteQuestion;
      return {
        ...testCase,
        prompt:
          question === undefined
            ? testCase.prompt
            : remoteQuestionNotice(
                question.taskId,
                question.environmentId,
                question.threadId,
                question.requestId,
              ),
        expect: caseExpect(testCase, flags.arm, flags.model),
        setup: {
          ...testCase.setup,
          priorTurns,
          ...(!codex && flags["code-mode"] === "always" ? { codeMode: true } : {}),
          ...(flags["code-mode"] === "off" ? { codeMode: false } : {}),
        },
      };
    }),
  );
  // Trimmed captures without user data ship beside the cases. `--template` also takes a raw
  // CLIProxyAPI capture.
  const templatePath =
    flags.template ||
    path.join(import.meta.dirname, "templates", codex ? "codex.json.gz" : "claude.json.gz");
  const templateBytes = yield* fs.readFile(templatePath);
  const template = new TextDecoder().decode(
    templatePath.endsWith(".gz") ? NodeZlib.gunzipSync(templateBytes) : templateBytes,
  );
  const keepUserInstructions = flags["user-instructions"] === "keep";
  const buildFor = (
    role: McpToolUseCase["setup"]["role"],
    deviceAccess: boolean,
    browserAccess: boolean,
    forge: boolean,
    browserDriver?: BrowserDriverTarget,
    codeMode = false,
  ): Effect.Effect<Base, Schema.SchemaError> =>
    codex
      ? decodeCodexCapture(template).pipe(
          Effect.map((capture) =>
            buildCodexBase(capture.request.provider_native, {
              model: flags.model,
              keepUserInstructions,
              effort: flags.effort,
              subagent: role === "delegated-child",
              forge,
              deviceAccess,
              browserAccess,
              browserDriver,
              arm: flags.arm,
            }),
          ),
        )
      : decodeCapture(template).pipe(
          Effect.flatMap((capture) => {
            const built = buildBase(capture.request.provider_native, {
              model: flags.model,
              keepUserInstructions,
              subagent: role === "delegated-child",
              nativeSubagent: role === "native-subagent",
              forge,
              deviceAccess,
              browserAccess,
              browserDriver,
              arm: flags.arm,
              codeMode,
            });
            return role === "native-subagent"
              ? Effect.promise(() =>
                  oniSubagentContext(flags.model, deviceAccess, browserAccess),
                ).pipe(Effect.map((subagentContext): Base => ({ ...built, subagentContext })))
              : Effect.succeed(built);
          }),
        );
  // Codex has no native subagents; its cases with that role run as top-level threads.
  const baseKey = ({ setup }: McpToolUseCase) =>
    `${codex && setup.role === "native-subagent" ? "top" : setup.role}:${setup.world?.deviceAgentAccess !== false}:${setup.world?.browserAgentAccess !== false}:${setup.forge !== false}:${setup.world?.browserDriver ?? ""}:${setup.codeMode === true}`;
  const base = yield* buildFor("top", true, true, true);
  const bases = new Map<string, Base>([["top:true:true:true::false", base]]);
  for (const testCase of selected) {
    const key = baseKey(testCase);
    if (bases.has(key)) continue;
    const [role, device, browser, forge] = key.split(":") as [
      McpToolUseCase["setup"]["role"],
      string,
      string,
      string,
    ];
    bases.set(
      key,
      yield* buildFor(
        role,
        device === "true",
        browser === "true",
        forge === "true",
        testCase.setup.world?.browserDriver,
        testCase.setup.codeMode === true,
      ),
    );
  }
  const baseFor = (testCase: McpToolUseCase) =>
    inWorldCwd(bases.get(baseKey(testCase)) ?? base, testCase.setup.world?.cwd);
  const effort = flags.effort ?? base.codex?.reasoning.effort ?? "high";
  if (flags["dry-run"]) {
    // One JSON line per case. Without --case this also checks that every case builds.
    for (const testCase of selected) {
      const sample = makeSample(testCase, baseFor(testCase));
      yield* Effect.scoped(Effect.andThen(withDevices(sample), withBackgroundWait(sample)));
      const messages = buildMessages(sample);
      const body = sample.base.codex
        ? codexRequest(sample.base, codexMessages(messages))
        : requestBody(sample, effort, messages);
      process.stdout.write(`${yield* encodeJson(body)}\n`);
    }
    return;
  }
  // oxlint-disable-next-line onicode/prefer-redacted-config -- the runner strips this key from its own output through privateValues
  const apiKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
  const out = flags.out;
  if ((!apiKey && !codex && flags.runner === "api") || out === undefined) {
    const message =
      "Set ANTHROPIC_API_KEY and pass --out <directory>. ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are never used; set ONICODE_EVAL_ANTHROPIC_URL to use another endpoint.";
    return yield* Effect.die(new Error(message));
  }
  const config: Config = {
    runner: flags.runner,
    apiKey,
    model: flags.model,
    ...((codex || !isPricedModel(flags["shell-model"])) && flags.runner === "api"
      ? { proxy: proxyConfig() }
      : {}),
    effort,
    maxSteps: flags["max-steps"] ?? 40,
    stopEarly: !flags["full-runs"],
    memory: flags.memory,
    shellModel: flags["shell-model"],
  };
  const previous =
    flags.baseline === undefined ? [] : yield* readNdjson(flags.baseline, decodeBaselineRow);
  const baseline = new Map(
    groups(previous, (row) => row.id)
      .map(([id, r]) => [id, passRate(r)] as const)
      .filter(([, rate]) => !Number.isNaN(rate)),
  );
  // Only a case that passed every baseline sample can stop a run; flaky ones are just reported.
  const passedBefore = (id: string) => baseline.get(id) === 1;
  // Before the paid runs, so a missing git cannot lose their results.
  const commit = yield* Effect.sync(() =>
    Option.getOrElse(
      Option.liftThrowable(() =>
        NodeChildProcess.execFileSync("git", ["describe", "--always", "--dirty"], {
          encoding: "utf8",
        }).trim(),
      )(),
      () => "unknown",
    ),
  );
  const inFlight = yield* Semaphore.make(flags.concurrency);
  // Each sample is appended as it finishes, so a run that dies keeps the samples it paid for.
  const resultsPath = path.join(out, "results.jsonl");
  yield* fs.makeDirectory(out, { recursive: true });
  yield* fs.writeFileString(resultsPath, "");
  const runOne = (testCase: McpToolUseCase) => {
    const { id, kind, pattern } = testCase;
    const identity = {
      id,
      kind,
      pattern,
      role: testCase.setup.role,
      arm: flags.arm,
      runner: config.runner,
      model: config.model,
      shellModel: config.shellModel,
    };
    const usage = { usage: emptyUsage(), shellUsage: emptyUsage(), costUsd: 0 };
    const privateValues = [config.apiKey, ...Object.values(config.proxy?.headers ?? {})]
      .flatMap((value) => [value, value.replace(/^Bearer /i, "")])
      .filter(Boolean);
    return runSampleOn(testCase, config, baseFor(testCase), usage).pipe(
      inFlight.withPermits(1),
      Effect.matchCause({
        // Not graded: a sample that errors is left out of pass rates, with its tokens so far.
        onFailure: (cause) => ({
          ...identity,
          ...usage,
          pass: false,
          error: privateValues.reduce(
            (message, value) => message.replaceAll(value, "[redacted]"),
            Cause.pretty(cause),
          ),
        }),
        onSuccess: (sample) => {
          const checks = gradeSample(
            testCase.expect,
            sample,
            pastedText(testCase),
            worldFilePaths(testCase),
          );
          const { secret } = testCase.expect;
          return {
            ...identity,
            pass: checks.every((check) => check.pass),
            checks,
            // Not graded: how the agent handled a secret it needed, for a person reading the run.
            ...(secret ? { secret: secretDiagnostics(sample, secret) } : {}),
            ...sample,
            // The checkout stays out of the results, but for the files the checks read.
            files: checkedFiles(testCase.expect, sample),
          };
        },
      }),
      Effect.tap((row) =>
        Effect.log(`${row.id}: ${"error" in row ? "ERROR" : row.pass ? "pass" : "FAIL"}`),
      ),
      Effect.tap((row) =>
        encodeJson(row).pipe(
          Effect.flatMap((line) => fs.writeFileString(resultsPath, `${line}\n`, { flag: "a" })),
          Effect.catchCause((cause) =>
            Effect.logWarning(`Could not append ${row.id} to ${resultsPath}`, cause),
          ),
        ),
      ),
    );
  };
  // Without --samples, a case whose 2 samples disagree gets a 3rd to settle it.
  const runCase = Effect.fn("evaluateMcpToolUse.runCase")(function* (testCase: McpToolUseCase) {
    const samples = Array.from({ length: flags.samples ?? 2 }, () => testCase);
    const first = yield* Effect.forEach(samples, runOne, { concurrency: "unbounded" });
    const split = flags.samples === undefined && new Set(first.map((row) => row.pass)).size > 1;
    return split ? [...first, yield* runOne(testCase)] : first;
  });
  // --stop-on-regression runs cases that passed in the baseline first and stops once more than
  // --regression-budget of them fail, so a copy change that breaks passing cases fails fast.
  // A budget lets a quirky model miss a case or two without ending the run.
  const stopEarly = flags["stop-on-regression"];
  const budget = flags["regression-budget"] ?? 0;
  const ordered = stopEarly
    ? selected.toSorted((a, b) => Number(passedBefore(b.id)) - Number(passedBefore(a.id)))
    : selected;
  const rows: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
  const regressions: Array<string> = [];
  yield* Effect.forEach(
    ordered,
    (testCase) =>
      runCase(testCase).pipe(
        Effect.flatMap((caseRows) => {
          rows.push(...caseRows);
          // A case whose samples all errored has no rate, so it is no regression either.
          if (!stopEarly || !passedBefore(testCase.id) || !(passRate(caseRows) <= 0.5)) {
            return Effect.void;
          }
          regressions.push(testCase.id);
          return regressions.length > budget ? Effect.fail(testCase.id) : Effect.void;
        }),
      ),
    { concurrency: flags.concurrency, discard: true },
  ).pipe(Effect.ignore);
  const samples = flags.samples === undefined ? "2-3 (adaptive)" : flags.samples;
  const header = `Commit \`${commit}\`, ${flags.model} at ${effort} effort, user instructions ${flags["user-instructions"]}, arm ${flags.arm}, runner ${flags.runner}, ${samples} samples per case, template \`${path.basename(templatePath)}\``;
  const finished = new Set(rows.map((row) => row.id)).size;
  const stopped =
    regressions.length === 0
      ? []
      : [
          `- Regressions (passed every baseline sample, now fail): ${regressions.map((id) => `\`${id}\``).join(", ")}.${regressions.length > budget ? ` Stopped with ${finished} of ${selected.length} cases finished.` : ""}`,
        ];
  const summary = summarize(
    rows,
    {
      header: [header, oniContextReport(flags.model), ...stopped].join("\n"),
      shellModel: config.shellModel,
      model: config.model,
    },
    flags.baseline === undefined ? undefined : baseline,
  );
  const lines = yield* Effect.forEach(rows, (row) => encodeJson(row));
  yield* fs.writeFileString(resultsPath, `${lines.join("\n")}\n`);
  yield* fs.writeFileString(path.join(out, "summary.md"), summary);
  yield* Effect.log(`Wrote ${rows.length} samples to ${out}.\n\n${summary}`);
});

if (import.meta.main) {
  main.pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
