# Grok Build

Run Grok Build locally in Onicode through the bundled Cursor SDK.

## Prerequisites and sign-in

- **Node.js 22.13+** on the environment's machine.
- A **paid Grok Build plan** via browser sign-in or `CURSOR_API_KEY`.
- Open **Settings → Providers → Grok Build** and choose **Sign in** (works on remote environments and configured mobile instances too).

Each Grok Build instance keeps its own login separate from the desktop app and CLI. A configured `CURSOR_API_KEY` overrides browser sign-in. **Change account** or **Sign out** stops running threads for that instance while keeping history (to revoke a key early, delete it in your account dashboard).

## Upgrading

Existing Cursor SDK threads, provider settings, and sign-in carry over. If you configure Onicode with provider IDs, Grok Build still uses `cursor`. The SDK still uses `CURSOR_API_KEY` and the CLI still accepts `agent` commands.

Threads from the retired Grok Build ACP integration remain readable in Onicode. To continue work, choose Grok Build or another provider. Onicode can carry conversation context forward, while the new provider starts its own session. Set up Grok Build sign-in if you previously used the Grok CLI or `XAI_API_KEY` with the ACP integration.

## Capabilities and limits

- Supports streaming text, reasoning, tool activity, plans, image attachments, mid-turn text steering (steers with attachments or mode changes restart the run), and **Edit from here** / checkpoint rewind (rewinding to the first message starts a fresh session).
- **Subagents**: `task` subagents appear as read-only child threads; message the parent thread to interact.
- **Forking**: Uses a [portable handoff](./portable-handoffs.md) into a fresh Grok Build session.
- **Cloud agents**: Not yet supported—runs operate locally in your Onicode workspace.
- **Permissions**: **Full access** disables the SDK's sandbox; restricted modes enable it. On Windows, the Cursor SDK has no filesystem sandbox, so **Auto** and **Supervised** run without filesystem isolation when the SDK's Auto-review is enabled, while **Auto-accept edits** cannot start on Windows.

## MCP servers and plugins

Grok Build gets MCP servers from Onicode only, like every agent: see [MCP servers and skills](./tools.md). Onicode copies the servers in `~/.cursor/mcp.json` into its own list and turns off the SDK's own copy, so each server runs once. The SDK still loads plugins from `~/.cursor/plugins`.

After adding or changing skills or plugins, run **Restart agent session** from the command palette.
