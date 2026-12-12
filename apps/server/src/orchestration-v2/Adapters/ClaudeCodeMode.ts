import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import { oniError, OniError, RUN_CODE_TOOL_NAME, decodeRunCodeInput } from "@onicode/contracts";
import type { OnicodeApprovalCard } from "@onicode/provider-acp/server/adapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { scriptCard } from "../../codeMode/CodeModeBoundary.ts";
import type { CodeModeDirs, CodeModeThreadDirs } from "../../codeMode/CodeModeDirs.ts";
import type { HubExecControl } from "../../codeMode/HubExecControl.ts";
import {
  CODE_MODE_DIRECT_TOOL_NAMES,
  CODE_MODE_READ_ONLY_DIRECT_TOOL_NAMES,
} from "../../mcp/McpToolExposure.ts";

/**
 * The first Claude Code that honours an MCP tool's `_meta` `anthropic/alwaysLoad` and
 * `anthropic/maxResultSizeChars` (its persist-layer fix), which `run_code` sets.
 */
export const CLAUDE_RUN_CODE_MIN_VERSION = "2.1.98";
export const CLAUDE_RUN_CODE_TOOL = `mcp__onicode__${RUN_CODE_TOOL_NAME}`;

/** What the adapter needs for code mode; the driver builds it from its env. */
export interface ClaudeCodeMode {
  /** The installed CLI's version, when known: an older one loads `run_code` lazily and cuts it. */
  readonly cliVersion: Effect.Effect<string | null | undefined>;
  readonly hub: HubExecControl["Service"];
  readonly dirs: CodeModeDirs["Service"];
}

const versionParts = (version: string) =>
  (/^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())?.slice(1) ?? []).map(Number);

/** A CLI reporting a version below {@link CLAUDE_RUN_CODE_MIN_VERSION}; an unknown one passes. */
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

/**
 * Direct Onicode MCP tools pre-approved for Claude code-mode sessions.
 * Never `run_code` or a `mcp__onicode__*` wildcard: the CLI's mode, the user's rules and `auto`
 * judge `run_code` as they judge Bash. Covered tools are unlisted and refused at call time.
 */
export const CLAUDE_CODE_MODE_ALLOWED_TOOLS: ReadonlyArray<string> =
  CODE_MODE_DIRECT_TOOL_NAMES.filter((name) => name !== RUN_CODE_TOOL_NAME).map(
    (name) => `mcp__onicode__${name}`,
  );

/**
 * Read-only subset of {@link CLAUDE_CODE_MODE_ALLOWED_TOOLS} for read-only sandboxes (e.g. Plan mode).
 */
export const CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS: ReadonlyArray<string> =
  CODE_MODE_READ_ONLY_DIRECT_TOOL_NAMES.filter((name) => name !== RUN_CODE_TOOL_NAME).map(
    (name) => `mcp__onicode__${name}`,
  );

export const CLAUDE_RUN_CODE_READ_ONLY_REASON =
  "Scripts can't run in a read-only sandbox. The script did not run.";

type ClaudeRunCodeVerdict =
  | { readonly _tag: "Deny"; readonly reason: string }
  | { readonly _tag: "Ask"; readonly card: OnicodeApprovalCard };

const encodeError = Schema.encodeEffect(Schema.fromJsonString(OniError));

/**
 * §3.1 `canUseTool`, reached only where the CLI would prompt for a Bash command: a read-only
 * sandbox, where Bash is not offered, denies; anything else is one card showing the whole script.
 */
export const claudeRunCodeVerdict = Effect.fn("ClaudeCodeMode.verdict")(function* (input: {
  readonly toolInput: unknown;
  readonly readOnlySandbox: boolean;
}) {
  if (input.readOnlySandbox) {
    return {
      _tag: "Deny",
      reason: CLAUDE_RUN_CODE_READ_ONLY_REASON,
    } satisfies ClaudeRunCodeVerdict;
  }
  const decoded = yield* decodeRunCodeInput(input.toolInput).pipe(Effect.result);
  if (decoded._tag === "Failure") {
    const error = oniError("invalid_arguments", `run_code: ${decoded.failure.message}`, {
      reason: "decode_failed",
      tool: RUN_CODE_TOOL_NAME,
    });
    return {
      _tag: "Deny",
      reason: yield* encodeError(error).pipe(Effect.orElseSucceed(() => error.message)),
    } satisfies ClaudeRunCodeVerdict;
  }
  return {
    _tag: "Ask",
    card: scriptCard({
      script: decoded.success.code,
      background: decoded.success.background === true,
    }),
  } satisfies ClaudeRunCodeVerdict;
});

/** Claude's `//<absolute>` rule form; a Windows path takes its POSIX form, as the CLI reads it. */
const absoluteRulePath = (path: string) => {
  const posix = /^[A-Za-z]:[\\/]/.test(path)
    ? `/${path[0]!.toLowerCase()}${path.slice(2).replace(/\\/g, "/")}`
    : path.replace(/\\/g, "/");
  return `/${posix.replace(/\/+$/, "")}`;
};

/**
 * Write-denying rules for directories. Claude checks Write and NotebookEdit against `Edit(path)`
 * rules and matches no path in a `Write(...)` or `NotebookEdit(...)` rule.
 */
export const claudeEditDenyRules = (paths: ReadonlyArray<string>) =>
  [...new Set(paths.map(absoluteRulePath))].map((path) => `Edit(${path}/**)`);

type ClaudeCodeModeDirs = Pick<
  CodeModeThreadDirs,
  "docs" | "docsRoot" | "spills" | "media" | "mcpDocs"
>;

/**
 * The thread's code-mode directories Claude's own tools read: `additionalDirectories`.
 * Includes `docsRoot` when distinct from `docs` so snapshotted resumed sessions can still read
 * retained older build typings without permission prompts.
 */
export const claudeCodeModeDirectories = (dirs: ClaudeCodeModeDirs) => [
  ...(dirs.docsRoot !== undefined && dirs.docsRoot !== dirs.docs ? [dirs.docsRoot] : []),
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
  return { directories, deny: claudeEditDenyRules([...directories, ...realPaths]) };
};

const restatedPaths = (dirs: ClaudeCodeModeDirs) =>
  `Code mode keeps its typings in ${dirs.docs}, the typings of the user's MCP servers (mcp.*) in ${dirs.mcpDocs}, spilled results in ${dirs.spills} and images in ${dirs.media}. Read them with Bun's fs in a script or with the Read tool.`;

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
