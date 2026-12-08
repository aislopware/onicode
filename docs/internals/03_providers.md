# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapterV2` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@onicode/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in Onicode is an Onicode bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in Onicode. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **Onicode MCP tools.** Inject the thread's authenticated MCP server so agents can reach Onicode tools, and
  keep turns working if that server is unreachable. A process that reads its credential only at
  spawn, like agy's profile plugin, pins it (`McpProviderSessions.pinCredentialToProcess`): a
  re-issue then leaves the pinned credential valid until the restarted process lists its tools, or
  65 minutes (its longest call) pass, instead of revoking it with the thread's other credentials.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after Onicode's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session.
- **Waiting versus working parent.** Set `background: true` on a subagent row once the parent
  works on while it runs: a background launch, a launch call that returned early, a steer that
  moved it aside. Set `background: false` while a wait call blocks the parent on it, and clear it
  when the wait or the parent's turn ends. Clients count a live `false` row anywhere in the run,
  and a row without the flag only at the run's tail, and say "Waiting on N subagents" instead of
  Thinking.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
- **User instructions ride the prompt, not the system prompt.** The user's saved instructions go
  in front of the user's text through the same inline-context path as handoffs, because only a user
  message survives compaction, `/clear`, rollback and provider switches the same way on every
  adapter. Whether a conversation still holds them is decided when the next turn starts, from the
  projection (`agent_instruction_deliveries` joined to runs and compaction items), not tracked by
  each adapter. A compaction no turn item records (between turns, or seen only as a drop in context
  use) must still reach it: the adapter stamps the provider thread's `nativeMetadata.compactedAt`,
  and any stamp at or after the delivery's, taken before the prompt went out, outdates it. An adapter that echoes the prompt back as a user message shows the block unless
  `ProviderEventIngestor` strips it; one with native subagents that never see the prompt needs
  `userInstructions` from the turn input, as Claude's `SubagentStart` hook does. The projection
  only sees a compaction when the next turn is planned, so a turn that compacts while it runs keeps
  going on whatever the summary kept. Claude restates the block from its `SessionStart` hook with
  `source: "compact"` and marks that compaction item `instructionsRestated`, which the projection
  then does not count (Claude Code swaps a hook string over 10,000 characters for a file path and a
  preview, so long context goes out as several strings); a `/compact` turn's own compaction restates nothing, as its copy may be
  stale. The other adapters have no hook that runs after an in-turn compaction, so they get it
  back only with the next prompted turn. A native fork copies its source's history, so its first
  turn plans against the source conversation's delivery, not its own empty row.

## Skills

The skill store ([`skills/`](../../apps/server/src/skills)) is the one managed list: installed skills
plus provider folders linked read-only. A provider loads its own folders; Onicode delivers the rest,
leaving out of each provider's delivery what its own scan lists (`nativeTo`). Never hide a native
copy instead: Claude's skill overrides are keyed by name, so they would hide the delivered copy too.

- **Claude** gets a read-only `--add-dir` view, not a plugin: Claude cuts plugin skills from its
  listing before add-dir ones when the listing overflows.
- **Antigravity** gets a per-process `--add-dir` view whose `.agents/skills.json` `exclude` hides
  switched-off skills. `exclude` matches folder names, so a skill whose frontmatter name differs
  from its folder escapes it. The store rewrites an installed skill's frontmatter `name` to its
  folder name for this reason.
  Never write under `~/.gemini`.
- **Codex** gets a view of links as its extra skills root. `skills/extraRoots/set` is global per
  app-server, so only machine-level skills go in it, never one thread's project skills. Codex scans
  a root recursively, so a skill's parent folder would hand it every sibling, switched-off ones too.
- **Other providers** get `$name` mentions expanded into the turn's text.
