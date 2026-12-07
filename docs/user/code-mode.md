# Code mode

Agents batch many tool calls into one short TypeScript script instead of calling tools one at a
time. A script can read threads, drive the browser, a device or an app, call your MCP servers,
read and write files in the project, and fetch web pages, in one step. That saves turns and
context on work such as checking ten pull requests or filling a form across several pages.

## Which agents use it

Every thread uses code mode, whatever its provider: Claude, Antigravity, Codex, OpenCode, Cursor,
Grok Build, Pi, Kiro, fx, Muse Code, Command Code and ACP Registry agents. There is no switch. Claude
needs Claude Code 2.1.98 or newer and Antigravity needs 1.5.25 or newer; with an older one, the
provider shows an error asking you to update it, and a message to the thread is refused until you do.

## What agents get

- A `run_code` tool that runs their scripts with [Bun](https://bun.sh) on the machine Onicode runs
  on, in the thread's project folder, next to Onicode's own tools. Onicode downloads Bun the first
  time a thread needs it, and uses a recent `bun` you have installed when the download fails.
- No separate browser, device and computer tools: scripts reach the same
  [browser](./browser-use.md), [devices](./devices.md) and, on macOS, [apps](./computer-use.md)
  from inside a script.
- Your [MCP servers](./tools.md) through Onicode: scripts call them, and they stay out of the
  agent's own MCP config. **Settings → Tools** marks them **Used through code mode**.

Each script starts fresh. What one script leaves in files is there for the next; nothing else
carries over. A script, and every program it started, ends when the script finishes.

## Approve a script

A script can do whatever a shell command in the project can, so it is approved the way the
provider approves a shell command. When it asks, you get one **Run this script?** card showing the
script, collapsed when it is long, and **Background** when it keeps running after the turn.
There is no "always allow" for scripts: to stop being asked, pick a more permissive
[permission mode](./permission-modes.md).

- **Claude**: Claude Code judges `run_code` as it judges a Bash command, under the thread's
  permission mode and your permission rules. In **Auto**, Claude's classifier decides and asks you
  when it is unsure.
- **Antigravity**: a script runs under **Full access** and asks in every other mode.
- **Other providers**: the thread's permission mode alone decides, and the provider's own approval
  prompts don't apply to scripts. Scripts run under **Full access** and **Auto**, ask under
  **Auto-accept edits**, **Approval required** and **Plan**, and are refused in a read-only
  sandbox. A card nobody answers within an hour expires, and the script doesn't run. An agent
  that doesn't say which MCP server a call goes to may show its own prompt first.

While a script runs, only an Onicode action that has its own card, such as proposing an
instruction change, and an MCP server asking you for input stop to ask you.

## Background scripts

A script that waits on something slow can keep running for up to 6 hours after the turn ends. A
script still running after about an hour moves to the background on its own; on providers other
than Claude and Antigravity, that happens after 45 seconds. Its result comes back to the thread
when it ends. Its row in the thread shows it running; **Stop background script** on that row ends
it, with every program it started, and leaves the thread and its other scripts running.

## Limits

Claude's `PreToolUse` hooks, yours and those of plugins, see the `run_code` call and its whole
script, not each call inside it. Claude's permission rules apply to the script as a whole, as they
do to a Bash command.

Rules and hooks written for `Bash`, such as a `Bash(rm:*)` deny rule, keep guarding Claude's own
shell commands in every mode, **Full access** included. They don't cover a script, or the commands
it runs itself with `Bun.$` or `child_process`.

A script loads your project's TypeScript settings but not its `.env` files or `bunfig.toml`; it
gets the same environment variables the agent's own shell commands get.
