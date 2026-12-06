import type { HookCallbackMatcher, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import {
  oniError,
  OniError,
  RUN_CODE_TOOL_NAME,
  decodeRunCodeInput,
  type ThreadId,
} from "@onicode/contracts";
import type { CodeModeGrants } from "@onicode/provider-core/server/CodeModeGrants";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import { ONICODE_MCP_TOOL_NAMES } from "@onicode/shared/oniMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type BoundaryDecision,
  CODE_MODE_WRITES_ENABLED,
  type CodeModeBoundary,
} from "../../codeMode/CodeModeBoundary.ts";
import type { CodeModeDirs, CodeModeThreadDirs } from "../../codeMode/CodeModeDirs.ts";
import { claudeHookMayDefer } from "../../codeMode/directCallDisposition.ts";
import type { HubExecControl } from "../../codeMode/HubExecControl.ts";
import type { ClaudeRuleCache } from "./ClaudeRuleCache.ts";

/** The first Claude Code whose `initialize` reports `hook_on_failure_supported` (SDK 0.3.317). */
export const CLAUDE_RUN_CODE_MIN_VERSION = "2.1.317";
export const CLAUDE_RUN_CODE_TOOL = `mcp__onicode__${RUN_CODE_TOOL_NAME}`;

/** What the adapter needs for code mode; the driver builds it from its env. */
export interface ClaudeCodeMode {
  /** The installed CLI's version, when known: an older one cannot run the `run_code` guard. */
  readonly cliVersion: Effect.Effect<string | null | undefined>;
  readonly boundary: Pick<CodeModeBoundary["Service"], "decide" | "card" | "allowServers">;
  readonly grants: CodeModeGrants["Service"];
  readonly hub: HubExecControl["Service"];
  readonly rules: ClaudeRuleCache["Service"];
  readonly dirs: CodeModeDirs["Service"];
}

const versionParts = (version: string) =>
  (/^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())?.slice(1) ?? []).map(Number);

/**
 * A CLI that reports a version below the first that honours `onFailure: "block"`, which the
 * PreToolUse hook guarding `run_code` needs. An unknown version is let through.
 */
export const claudeCliTooOld = (version: string | null | undefined) => {
  if (version === null || version === undefined) return false;
  const have = versionParts(version);
  const need = versionParts(CLAUDE_RUN_CODE_MIN_VERSION);
  if (have.length !== 3) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index]! !== need[index]!) return have[index]! < need[index]!;
  }
  return false;
};

/** Never `run_code`: the hook and `canUseTool` decide it, so no allow rule may skip them. */
export const CLAUDE_CODE_MODE_ALLOWED_TOOLS: ReadonlyArray<string> = [...ONICODE_MCP_TOOL_NAMES]
  .filter((name) => name !== RUN_CODE_TOOL_NAME)
  .map((name) => `mcp__onicode__${name}`);

type ClaudeRunCodeVerdict =
  | { readonly _tag: "Deny"; readonly reason: string }
  | { readonly _tag: "Allow" }
  /** `{}`: Claude's `auto` classifier decides, on a provisional grant. */
  | { readonly _tag: "Defer" }
  | { readonly _tag: "Ask"; readonly decision: BoundaryDecision };

export interface ClaudeRunCodeCall {
  readonly threadId: ThreadId;
  readonly policy: ProviderAdapterV2RuntimePolicy;
  /** The hook's `permission_mode`, else the mode the turn opened with. */
  readonly liveMode: string;
  readonly toolInput: unknown;
  readonly toolUseId: string;
  readonly agentId?: string | undefined;
}

const encodeError = Schema.encodeEffect(Schema.fromJsonString(OniError));

const errorReason = (error: OniError) =>
  encodeError(error).pipe(Effect.orElseSucceed(() => error.message));

const decideCall = Effect.fnUntraced(function* (
  codeMode: ClaudeCodeMode,
  call: ClaudeRunCodeCall,
  countDisposition = true,
) {
  const decoded = yield* decodeRunCodeInput(call.toolInput).pipe(Effect.result);
  if (decoded._tag === "Failure") {
    return {
      _tag: "Undecodable" as const,
      reason: yield* errorReason(
        oniError("invalid_arguments", `run_code: ${decoded.failure.message}`, {
          reason: "decode_failed",
          tool: RUN_CODE_TOOL_NAME,
        }),
      ),
    };
  }
  const rules = codeMode.rules.get(call.threadId);
  const decision = yield* codeMode.boundary.decide({
    threadId: call.threadId,
    provider: "claude",
    input: decoded.success,
    policy: call.policy,
    liveMode: call.liveMode,
    rules,
    managedOnly: codeMode.rules.managedOnly(call.threadId),
    writesEnabled: CODE_MODE_WRITES_ENABLED,
    countDisposition,
  });
  return { _tag: "Decided" as const, decision, rules };
});

/** Only the card shows push hooks, so only its approval carries their digests. */
const grantOf = (call: ClaudeRunCodeCall, decision: BoundaryDecision, onCard = false) => ({
  threadId: call.threadId,
  toolUseId: call.toolUseId,
  ...(call.agentId === undefined ? {} : { agentId: call.agentId }),
  inputDigest: decision.inputDigest,
  codeSha256: decision.codeSha256,
  approvedPushDigests: onCard ? { ...decision.pushDigests } : {},
  manifestDigest: decision.manifestDigest,
  dispositions: decision.entries.flatMap(({ op, origin, disposition }) =>
    disposition === "deny"
      ? []
      : [{ op, ...(origin === undefined ? {} : { origin }), disposition }],
  ),
});

const denyReason = (decision: BoundaryDecision) => {
  const denied = decision.entries.find((entry) => entry.disposition === "deny");
  return denied === undefined
    ? "The script is not allowed here."
    : `The script calls ${denied.op}, which is not allowed here.`;
};

/** §3.5 PreToolUse: decides, writes the grant and returns. It never sends a control request. */
export const claudeRunCodePreToolUse = Effect.fn("ClaudeCodeMode.preToolUse")(function* (
  codeMode: ClaudeCodeMode,
  call: ClaudeRunCodeCall,
) {
  const decided = yield* decideCall(codeMode, call);
  if (decided._tag === "Undecodable") {
    return { _tag: "Deny", reason: decided.reason } satisfies ClaudeRunCodeVerdict;
  }
  const { decision, rules } = decided;
  switch (decision._tag) {
    case "Reject":
      return {
        _tag: "Deny",
        reason: yield* errorReason(
          decision.error ?? oniError("invalid_arguments", "The script was rejected."),
        ),
      } satisfies ClaudeRunCodeVerdict;
    case "Deny":
      return { _tag: "Deny", reason: denyReason(decision) } satisfies ClaudeRunCodeVerdict;
    case "Allow":
      yield* codeMode.grants.put({
        ...grantOf(call, decision),
        stage: "approved",
        source: "parity",
      });
      return { _tag: "Allow" } satisfies ClaudeRunCodeVerdict;
    case "Ask": {
      // A native subagent may run under its own mode, where the CLI need not ask the classifier.
      if (
        call.agentId === undefined &&
        claudeHookMayDefer({ liveMode: call.liveMode, rules, ops: decision.ops ?? [] })
      ) {
        yield* codeMode.grants.put({
          ...grantOf(call, decision),
          stage: "provisional",
          source: "auto",
        });
        return { _tag: "Defer" } satisfies ClaudeRunCodeVerdict;
      }
      return { _tag: "Ask", decision } satisfies ClaudeRunCodeVerdict;
    }
  }
});

/**
 * §3.5 `canUseTool`: recomputed, since a hook's `allow` is not honoured in plan and the CLI asks
 * anyway. `Ask` leaves the card to the caller, which answers through `claudeRunCodeAnswer`.
 */
export const claudeRunCodeCanUseTool = Effect.fn("ClaudeCodeMode.canUseTool")(function* (
  codeMode: ClaudeCodeMode,
  call: ClaudeRunCodeCall,
) {
  // PreToolUse already counted this call's disposition.
  const decided = yield* decideCall(codeMode, call, false);
  const remove = codeMode.grants.remove({ threadId: call.threadId, toolUseId: call.toolUseId });
  if (decided._tag === "Undecodable") {
    yield* remove;
    return { _tag: "Deny", reason: decided.reason } satisfies ClaudeRunCodeVerdict;
  }
  const { decision } = decided;
  switch (decision._tag) {
    case "Reject":
      yield* remove;
      return {
        _tag: "Deny",
        reason: yield* errorReason(
          decision.error ?? oniError("invalid_arguments", "The script was rejected."),
        ),
      } satisfies ClaudeRunCodeVerdict;
    case "Deny":
      yield* remove;
      return { _tag: "Deny", reason: denyReason(decision) } satisfies ClaudeRunCodeVerdict;
    case "Allow":
      yield* codeMode.grants.upsert({
        ...grantOf(call, decision),
        stage: "approved",
        source: "parity",
      });
      return { _tag: "Allow" } satisfies ClaudeRunCodeVerdict;
    case "Ask":
      return { _tag: "Ask", decision } satisfies ClaudeRunCodeVerdict;
  }
});

/**
 * The card's answer: approval replaces a provisional grant; anything else leaves none. A thread
 * allow joins Onicode's own list and never reaches the CLI as a rule (canon 50 R6).
 */
export const claudeRunCodeAnswer = Effect.fn("ClaudeCodeMode.answer")(function* (
  codeMode: ClaudeCodeMode,
  call: ClaudeRunCodeCall,
  decision: BoundaryDecision,
  approved: boolean,
  forThread = false,
) {
  if (approved) {
    yield* codeMode.grants.upsert({
      ...grantOf(call, decision, true),
      stage: "approved",
      source: "user_card",
    });
    if (forThread) yield* codeMode.boundary.allowServers(call.threadId, decision);
  } else {
    yield* codeMode.grants.remove({ threadId: call.threadId, toolUseId: call.toolUseId });
  }
});

export const claudeRunCodeHookOutput = (verdict: ClaudeRunCodeVerdict): HookJSONOutput => {
  switch (verdict._tag) {
    case "Defer":
      return {};
    case "Allow":
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
    case "Ask":
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };
    case "Deny":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.reason,
        },
      };
  }
};

/** Claude's `//<absolute>` rule form; a Windows path takes its POSIX form, as the CLI reads it. */
const absoluteRulePath = (path: string) => {
  const posix = /^[A-Za-z]:[\\/]/.test(path)
    ? `/${path[0]!.toLowerCase()}${path.slice(2).replace(/\\/g, "/")}`
    : path.replace(/\\/g, "/");
  return `/${posix.replace(/\/+$/, "")}`;
};

type ClaudeCodeModeDirs = Pick<CodeModeThreadDirs, "docs" | "spills" | "media" | "mcpDocs">;

/** The thread's code-mode directories Claude's own tools read: `additionalDirectories`. */
export const claudeCodeModeDirectories = (dirs: ClaudeCodeModeDirs) => [
  dirs.docs,
  dirs.spills,
  dirs.media,
  dirs.mcpDocs,
];

/**
 * The thread's code-mode directories: readable by Claude's own tools, never written by them, on
 * both the logical and the real path, so a symlinked state dir cannot route around the rule.
 */
export const claudeCodeModeDirectoryRules = (
  dirs: ClaudeCodeModeDirs,
  realPaths: ReadonlyArray<string>,
) => {
  const directories = claudeCodeModeDirectories(dirs);
  const paths = [...new Set([...directories, ...realPaths].map(absoluteRulePath))];
  return {
    directories,
    deny: paths.flatMap((path) => [
      `Write(${path}/**)`,
      `Edit(${path}/**)`,
      `NotebookEdit(${path}/**)`,
    ]),
  };
};

const restatedPaths = (dirs: ClaudeCodeModeDirs) =>
  `Code mode keeps its typings in ${dirs.docs}, the typings of the user's MCP servers (mcp.*) in ${dirs.mcpDocs}, spilled results in ${dirs.spills} and images in ${dirs.media}. Read them with oni.fs.read in a script or with the Read tool.`;

/** Restated after a compaction, since the summary may drop the paths the model was told. */
export const claudeCodeModeCompactionHooks = (
  dirs: ClaudeCodeModeDirs,
): Readonly<Record<"PreCompact" | "SessionStart", ReadonlyArray<HookCallbackMatcher>>> => ({
  PreCompact: [{ hooks: [async () => ({ systemMessage: restatedPaths(dirs) })] }],
  SessionStart: [
    {
      hooks: [
        async (input) =>
          input.hook_event_name === "SessionStart" && input.source === "compact"
            ? {
                hookSpecificOutput: {
                  hookEventName: "SessionStart",
                  additionalContext: restatedPaths(dirs),
                },
              }
            : {},
      ],
    },
  ],
});
