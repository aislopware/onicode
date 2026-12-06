# Code mode

Code mode gives agent sessions one `run_code` tool whose scripts call Onicode's
ops, the user's MCP servers, and the browser, device and computer drivers in a VM on the server.
Each call keeps the disposition it would get as a direct call, so one card covers the script. The
traps below cross the provider adapters, the MCP layer, the contracts, and packaging.

## Every session runs code mode

Every provider session's credential carries the `code-mode` capability
([`ProviderSessionManager`](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts)), so
`run_code` always exists, the user's MCP servers reach scripts through the hub and never the
provider, and the browser is `browser.*` rather than a `browser` MCP server. Only `computer.*`
depends on the host: it replaces the `computer` stdio server where the OS's role table is final
([computer use](./computer-use.md#code-mode)). There is no setting: `codeMode` stays in settings
only for old clients, and the server always serves it as `true`, so their Labs switch springs back.
A provider session's `supportsCodeMode` is ignored and stays on the wire for stored events and
released clients. A runtime too old to carry code mode is refused (Claude Code below
`CLAUDE_RUN_CODE_MIN_VERSION`, Antigravity below the plugin release) rather than given direct
tools. Clients key script-state surfaces on the environment's `codeMode` capability, which older
servers lack.

## Providers other than Claude and Antigravity take the generic path

`CodeModeService` judges every driver but Claude and Antigravity by the generic rows of
[`directCallDisposition`](../../apps/server/src/codeMode/directCallDisposition.ts): the runtime mode
alone, with asks on a `hub-exec` script card (`HubApprovalRegistry.askScript`). An adapter with its
own boundary must return an explicit boolean, or its sessions get `run_code` judged as generic. The
generic path decides at entry, so adapters let the provider's own approval of Onicode's `run_code`
through (ACP permission requests, OpenCode's `onicode_run_code` rule, Pi's `tool_call` hook, Codex's
per-tool `approval_mode = "approve"`);
otherwise the person is asked twice.

A generic exec detaches to the background after 45 s in the foreground: third-party MCP clients
drop a tool call at about 60 s, and a detached exec's result wakes the thread instead. Its script
card waits inside the exec, so the 45 s include the wait and an approval after it still runs. A
card nobody answers expires after an hour, and until it is answered the detached exec holds a
background slot but none of the background memory half (`HubExecControl.askBeforeVm`): its VM has
not started, and unanswered cards would otherwise starve every queued background script.

## `run_code` is never in Claude's allow list

The adapter lists every Onicode tool but `run_code` in `allowedTools`, never `mcp__onicode__*`
([`ClaudeCodeMode`](../../apps/server/src/orchestration-v2/Adapters/ClaudeCodeMode.ts)): an allow
rule would approve a script without the decision Onicode's hook and `canUseTool` make for it. A new
allow list for Claude must keep `run_code` out.

## Claude's path rules need the real path, anchored with `//`

Claude anchors a rule path that starts with one `/` at the project (or `~/.claude` for user
settings); only `//` means the filesystem root. The deny rules that keep Claude's own edit tools
out of a thread's code-mode directories are written with `//` on both the logical and the real
path ([`ClaudeCodeMode`](../../apps/server/src/orchestration-v2/Adapters/ClaudeCodeMode.ts)), or a
symlinked state dir routes around them. `directCallDisposition` reads the user's rules with the
same anchoring, so the two must change together.

## A code-mode card never sets `pushHooks`

Old clients hide an approval's `prompt` when `pushHooks` is set, which would hide the script. A
script's pushes go in `pushHooksByCwd` beside `codeMode`, and `prompt` carries an English rendering
of the whole card for clients that know neither field. Card fields that old clients decode, such as
a manifest entry's `access` and `disposition`, are open strings on the wire for the same reason.

## Runtime files are unpacked per platform

The VM reads `quickjs-wasi`'s `.wasm` from disk, oxc and rolldown load native bindings, and `tsrs`
runs a binary that reads `lib.*.d.ts` beside it. None of them work from inside an ASAR. The desktop
build unpacks them in its `asarUnpack` globs, with a separate Windows list
([`build-desktop-artifact.ts`](../../scripts/build-desktop-artifact.ts)), and the CLI bundle keeps
them external ([`cli-external-packages.ts`](../../scripts/lib/cli-external-packages.ts)). A new
code-mode runtime dependency needs an entry in both, or code mode works in dev and fails packaged.
