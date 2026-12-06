# Code mode

Code mode gives Claude and Antigravity sessions one `run_code` tool whose scripts call Onicode's
ops, the user's MCP servers, and the browser, device and computer drivers in a VM on the server.
Each call keeps the disposition it would get as a direct call, so one card covers the script. The
traps below cross the provider adapters, the MCP layer, the contracts, and packaging.

## Routing follows the session's capability, not the setting

A session learns whether it has code mode when its credential is issued: the `code-mode`
capability decides whether `run_code` exists, which of the user's servers leave the provider's
config for the hub, and whether the browser, device and computer servers are replaced. The Labs
setting only decides the next credential
([`ProviderSessionManager`](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts)).
Code that reads `settings.codeMode` to route a live session's call disagrees with what that
session was told. Clients key on the environment's `codeMode` capability for the same reason:
script state and server allows outlive the setting, so their surfaces stay while Labs is off.

## `run_code` is outside Onicode's allow wildcard

Without code mode, Claude gets `mcp__onicode__*` in `allowedTools`. With it, the adapter lists
every Onicode tool but `run_code` instead
([`ClaudeAdapterV2`](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)): an allow
rule would approve a script without the decision Onicode's hook and `canUseTool` make for it. A new
wildcard or allow list for Claude must keep `run_code` out.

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
