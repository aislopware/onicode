# Code mode

Agents batch many tool calls into one short script instead of calling tools one at a time. A
script can read threads, drive the browser, a device or
an app, call your MCP servers, and keep results for its next run, in one step. That saves turns
and context on work such as checking ten pull requests or filling a form across several pages.

## Which agents use it

Every thread uses code mode, whatever its provider: Claude, Antigravity, Codex, OpenCode, Cursor,
Grok Build, Pi, Kiro, fx, Muse Code, Command Code and ACP Registry agents. There is no switch. Claude
needs Claude Code 2.1.317 or newer and Antigravity needs 1.5.25 or newer; with an older one, the
provider shows an error asking you to update it, and a message to the thread is refused until you do.

## What agents get

- A `run_code` tool that runs their scripts on the server, next to Onicode's own tools.
- No separate browser, device and computer tools: scripts reach the same
  [browser](./browser-use.md), [devices](./devices.md) and, on macOS, [apps](./computer-use.md)
  from inside a script.
- Your [MCP servers](./tools.md) through Onicode: scripts call them, and they stay out of the
  agent's own MCP config. **Settings → Tools** marks them **Used through code mode**.

## Approve a script

Each call in a script keeps the approval it would need on its own, under the thread's
[permission mode](./permission-modes.md) and the provider's permission rules. A script whose calls
need no approval runs. Otherwise you get one **Run this script?** card for the whole script before
it starts. The card shows:

- the script, collapsed when it is long;
- every call it makes, marked **Reads**, **Changes** or **Plans**, with its target; a shield marks
  the calls that asked;
- values and functions it uses from earlier scripts, and the npm packages it loads;
- **Untrusted content** when it reads something someone else wrote, such as a web page, an issue,
  an MCP tool's answer or another script's result, and then publishes, such as a comment, a push
  or text it types into a page or app;
- **Background** when it keeps running after the turn.

**Allow `server` in this thread** on a card lets later scripts in that thread call that MCP server
without asking. It appears only when allowing the server would leave nothing else to ask about.
Changing that server's command, URL or settings takes the allow back.

A script with a call the agent may never make does not run, and the agent is told which call.

On providers other than Claude and Antigravity, the thread's permission mode alone decides, and
the provider's own approval prompts don't apply to scripts. Scripts that only read run. Scripts
that change something run under **Full access** and **Auto**, ask on the card under the approval
modes (**Auto-accept edits** lets file edits through), and are refused in **Plan** mode. A card
nobody answers within an hour expires, and the script doesn't run.

## Background scripts

A script that waits on something slow can keep running for up to 6 hours after the turn ends. On
providers other than Claude and Antigravity, a script still running after 45 seconds moves to the
background, and its result comes back to the thread when it ends. Its
row in the thread shows it running; **Stop background script** on that row ends it and leaves the
thread and its other scripts running.

## Script state

Scripts can save values, functions and npm packages for later scripts in the same thread, so a
second run picks up where the first stopped. **Script state** lists what a thread's scripts saved,
how much space it takes, and the servers allowed in the thread:

- On desktop, in the thread details card; the thread's menu also has **Clear script state…**.
- On mobile, in the row above the composer, the thread's menu, or the command palette.

**Clear script state** removes everything the thread's scripts saved; later scripts start fresh.
**Revoke** takes back a server's allow, so scripts ask again before calling it. Ask an agent and it
can do either for you.

Reverting a thread to an earlier turn drops what later scripts saved. An archived thread's state
is deleted after 7 days. **Settings → Maintenance** shows how much space script state takes on
each machine.

## Limits

Claude's `PreToolUse` hooks, yours and those of plugins, see the `run_code` call and its script,
not each call inside it. Claude's permission rules still apply to each call.
