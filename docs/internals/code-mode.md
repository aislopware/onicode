# Code mode

Code mode gives agent sessions one `run_code` tool. Each script runs as a fresh Bun process
whose working directory is the thread's checkout, with Onicode's ops, the user's MCP servers and
the browser, device and computer drivers as globals that call back into the server. Onicode
neither confines nor inspects what a script does: the provider approves a script as a whole, as
it approves a shell command, and nothing in memory survives the process. The traps below cross
the provider adapters, the MCP layer, the contracts, and packaging.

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
tools.

## A script is approved like a shell command

Claude's CLI judges `mcp__onicode__run_code` with the same mode, rules and auto classifier it
applies to `Bash`, and Onicode's `canUseTool` shows the script card only when the CLI leaves the
call open. Antigravity's permission request for `run_code` gets the disposition its own shell
commands get. Neither offers "always allow": a standing grant on `run_code` would cover every
future script, where Bash's covers one command prefix.

Other providers take the generic path: `CodeModeService` decides at entry from the runtime mode
alone, and the adapters let the provider's own approval of `run_code` through so nobody is asked
twice.

| Mode                                              | Script                                     |
| ------------------------------------------------- | ------------------------------------------ |
| Full access, Auto                                 | runs                                       |
| Auto-accept edits, Approval required, Plan        | one card (`HubApprovalRegistry.askScript`) |
| Read-only sandbox                                 | `permission_denied`                        |
| `approvalPolicy: "never"` where a card would show | `permission_denied { approval_required }`  |

A generic exec detaches to the background after 45 s in the foreground: third-party MCP clients
drop a tool call at about 60 s, and a detached exec's result wakes the thread instead. Its card
waits inside the exec, so the 45 s include the wait, and an approval after it still runs. A card
nobody answers expires after an hour; until then the exec holds a background slot.

Inside a script, only ops that ask on their own card (instruction proposals, plugin consent) and
MCP servers asking the user for input stop for the person.

## `run_code` is never in Claude's allow list

The adapter lists every Onicode tool but `run_code` in `allowedTools`, never `mcp__onicode__*`
([`ClaudeCodeMode`](../../apps/server/src/orchestration-v2/Adapters/ClaudeCodeMode.ts)). Keeping
it out is the whole mechanism by which the CLI judges a script like Bash: an allow rule would run
every script unasked, past the auto classifier too. A new allow list for Claude must keep
`run_code` out.

## Claude's path rules need the real path, anchored with `//`

Claude anchors a rule path that starts with one `/` at the project (or `~/.claude` for user
settings); only `//` means the filesystem root. The deny rules that keep Claude's own edit tools
out of a thread's code-mode directories are written with `//` on both the logical and the real
path ([`ClaudeCodeMode`](../../apps/server/src/orchestration-v2/Adapters/ClaudeCodeMode.ts)), or a
symlinked directory routes around them.

## The Bun process

The runner spawns
`bun --no-orphans --install=fallback --no-env-file --config=<own bunfig> --preload <preload> -`.
Each flag guards a trap measured on Bun 1.4.5:

- **Stop kills the process group.** `--no-orphans` ends a script's children when Bun exits or
  its parent dies, but not when Bun itself gets SIGTERM or SIGKILL: the children keep running.
  POSIX spawns Bun `detached` and sends SIGKILL to the negative PID; a forced kill first walks
  the descendant tree with `ps`, since a child that left the group survives the group kill.
  Windows runs `taskkill /T /F`.
- **`--install=fallback`.** The default `auto` mode refuses to install in any directory that has
  `node_modules`, so an npm import fails with `Cannot find package` in nearly every checkout.
  `fallback` installs into Bun's global cache and leaves the checkout's `package.json` and
  `node_modules` alone.
- **`--no-env-file` and Onicode's own `--config`.** Bun otherwise loads the checkout's `.env*`
  and its `bunfig.toml`, whose `preload` entries run before Onicode's preload. The script gets the
  environment the provider's shell gets, filtered like a terminal's
  ([`childProcessEnv`](../../packages/shared/src/childProcessEnv.ts)), and nothing the project
  adds behind the agent's back.
- **The script goes on stdin.** The entry is `<cwd>/[stdin]`, so `import "./src/x.ts"` resolves
  from the checkout, and no command-line length limit applies (Windows caps it at 32 Ki). Stack
  frames name `[stdin]`, which the runner rewrites to `script.ts`.

## The model reads text; clients read `_meta`

A `run_code` result's text is plain, header first, so nothing the script printed or returned is
escaped for the model ([`codeModeResult`](../../apps/server/src/codeMode/codeModeResult.ts)).
The structured `RunCodeEnvelope` goes under `_meta["io.onicode/runCode"]`, which no provider
passes to its model, and which Claude and agy drop from the result they report. So the server
also hands the envelope to the adapter through `McpProviderSessions.recordRunCodeResult`, and
the adapter puts it on the turn item with `runCodeItemOutput`. A provider with no such adapter
keeps only the text; readers then rebuild `ok`, the exec id and the background flags from the
header (`runCodeEnvelopeFromText`), and lose the memory list. The header format, the note lines
after the value and their readers in [`toolOutput`](../../packages/shared/src/toolOutput.ts)
change together.

## MCP Apps ride on the envelope

User servers reach agents only through the hub, so a tool's MCP App
([`CodeModeMcpApps`](../../apps/server/src/codeMode/CodeModeMcpApps.ts)) is captured there, when
the listed tool declares `_meta.ui.resourceUri`, and travels in the envelope's `mcpApp` with the
call's arguments and result. The `run_code` item, whichever provider reported it, then shows one
app: the script's last app call. The reference sits under `oniMcpApp`, the key a direct call's
output used, because the projection's inline-output match looks for that key. Readers take a
script's app only from the envelope (`mcpAppFromToolItem`), never from the value the script
returned. App requests (`McpAppRequests`) go to the server through the pool, which holds a thread's
servers only while its session or one of its scripts runs.

## Bun is installed on demand, not bundled

Packaged builds carry no Bun. `BunRuntime` / `makeBunBinary`
([`bunBinary`](../../apps/server/src/codeMode/bunBinary.ts)) is shared between
code mode and browser use: it takes `ONICODE_BUN_BINARY`, then the
`@oven/bun-<platform>` package that the server's devDependency puts there in
dev and CI, then the pinned npm tarball through
[`PinnedTool`](../../apps/server/src/tools/PinnedTool.ts) into Onicode home. A
session with code mode starts the download in the background, `run_code` waits
for it. When that install fails or the platform has no build, a `bun` on PATH
of at least the pinned version (`major.minor.patch`) stands in for the server's
life: code mode has no fallback mode, so a blocked registry would otherwise
take the MCP hub, browser and devices with it. With neither, the call fails
`unavailable { runtime_unavailable }` and the next call retries. Bumping Bun
means new `bytes` and `sha256` for every platform's tarball.

The code-mode dependencies that stay in the server, such as `oxc-parser`, load native bindings
that cannot run from inside an ASAR. The desktop build unpacks them in its `asarUnpack` globs,
with a separate Windows list ([`build-desktop-artifact.ts`](../../scripts/build-desktop-artifact.ts)),
and the CLI bundle keeps them external
([`cli-external-packages.ts`](../../scripts/lib/cli-external-packages.ts)). A new native
dependency needs an entry in both, or code mode works in dev and fails packaged.

## The index is byte-stable

The index (`buildIndex` in [`CodeModeDocs`](../../apps/server/src/codeMode/CodeModeDocs.ts)) is
the `run_code` description on every provider and Antigravity's system prompt addition, so it sits
in the cached prompt prefix. It holds only facts that are the same for every session of an
environment: no thread, time or per-session value, or every turn pays for an uncached prefix.

Claude Code caps an MCP tool description at 4,096 characters, so the index names functions but
cannot type them. Claude and Antigravity also get every op's signature in their system prompt
(`buildSignatureSection`), under the same byte-stability rule. Without it, models spent a turn or
more per task guessing and reading typings files; with it, the mcp-tool-use benchmark showed fewer
model calls than direct tools. Other providers get only the index.

The user's MCP servers vary per thread and list asynchronously, so their signatures cannot join
that cached prefix. They ride in the `code_mode_mcp_docs` turn note instead (`serverSignatures` in
[`UpstreamMcpTypings`](../../apps/server/src/codeMode/upstream/UpstreamMcpTypings.ts)), whose text
changes only when a server's tools do; a server still loading, or past the note's budget, is left
to its typings file.
