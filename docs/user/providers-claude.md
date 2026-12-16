# Claude

Onicode drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. Onicode installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. Onicode never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into Onicode.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. On the environment's machine,
create the second login:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another Claude instance in **Settings > Providers**:

| Instance        | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

On mobile, tap **Add Claude account** in **Settings > Providers** and enter a name and the
config folder. The login itself still happens on the environment's machine.

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this provider will not find them.

Check the account reported in provider settings after signing in. Existing
threads can switch only between Claude instances with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

For presets that differ only in API keys or endpoints, use the instance's
**Environment variables**. Variable assignments do not belong in **Launch arguments**.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the machine running Onicode. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and pull request descriptions. On a remote connection,
Onicode uses the Claude configuration on the connected server.

## Compact long conversations

Set **Auto-compact after** in the Claude provider settings to an integer of at
least `100000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see what fills the context window, see
[Context, MCP servers and Claude Code settings](#context-mcp-servers-and-claude-code-settings).

**Background compaction** in **Settings > Labs** lets Onicode prepare a summary
on a copy of the conversation. Each summary
[counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled),
even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's
settings to skip background summaries while keeping automatic and manual
compaction.

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The mobile app shows the same chip, labelled with the
token count: tap it to keep the full history for that message. While a scheduled task's
fresh session is the latest one, your message goes back to your own conversation without
summarizing. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Compact idle threads** in **Settings > Providers > Advanced** controls this for threads
over 200,000 tokens. Each Claude provider's settings can override it:

- **When you return** shows the **Compact** chip described above. This is the default.
- **Before the cache expires (beta)** tries to compact an idle thread shortly before its
  prompt cache expires, while the history is still cached.
  The compaction appears in the thread as a `/compact` turn sent by Onicode.
  If the window is missed, such as when you enable this mode after the cache has
  expired or the server restarts before compaction runs, it falls back to
  **When you return**. Switch the chip to **Keep** to keep the full history for that message.
- **Never** skips idle compaction and Claude's resume prompt. **Auto-compact after**
  still applies, and you can still compact by hand.
- **Scheduled tasks**: A task that continues the same thread sends `/compact` right after its run
  when its next run comes after the cache expires. **Never** turns this off.

## Context, MCP servers and Claude Code settings

Send `/context` in a thread to see what fills Claude's context window by category: the
system prompt, tools, MCP tools, memory files such as `CLAUDE.md`, skills, custom agents,
and the conversation. Expand a category to see what it holds. On desktop, select a memory
file to open it. On desktop, select the Context row in the thread details card to show the
same breakdown under it.

Send `/mcp` to see the MCP servers the thread's Claude session loaded, their status and
tools. Claude gets MCP servers from Onicode only: the servers in Claude Code's own settings,
its claude.ai connectors and a repository's `.mcp.json` stay out of the session. When a
Claude MCP server needs sign-in, open **Settings → Tools**, select **Sign in** next to the
server, approve in your browser, and paste the final redirect URL into Onicode (**Finish
sign-in**). Connectors added on `claude.ai` authenticate there instead. See
[MCP servers](./tools.md) for how Onicode copies yours in.

`/status`, `/agents`, `/skills`, `/memory`, `/output-style`, `/hooks`, `/permissions` and
`/plugin` show what the session is using: its version and account, subagents, skills,
memory files, output styles, hooks, permission rules, and installed plugins and
marketplaces. These views are read-only. To change a setting, ask the agent to do it.

Claude Code's auto memory is off in Onicode threads. Agents use Onicode's
[memory](./memory.md) instead, which imports your existing Claude Code memory notes.

All of these views read the thread's running Claude session, so send a message first if
the thread has none. A command followed by arguments, such as `/mcp reconnect github`,
goes to Claude as a normal command.

## Usage limits

If your Claude subscription runs out of usage mid-turn, the thread shows which
limit was reached and the remaining wait when Claude provides a reset time.
Claude Code holds the turn until that window reopens, so it can keep showing as
working. Wait for the reset, or stop the turn and continue later. The warning's
timestamp shows when the displayed wait started.

## Steering

Steering follows Claude Code. If Claude has not read your message and a shell command or
subagent has been running for three seconds, Onicode asks Claude to move that work to the
background so Claude can read your message while the work continues. Other tools may need to
finish first. The message shows as unread until then.

A waiting steer shows an hourglass. To have Claude read it at once, select the arrow
beside the hourglass (**Send now**), or press the
steer shortcut (`thread.steerQueuedMessage`) when no queued message can take it. Running
commands, subagents and MCP calls move to the background and keep running. When nothing
can move, Claude stops the step it is on and continues from your message.

If you press Stop, a steer Claude had not read is sent as the next turn, and messages you
queued stay held. Press Stop again to stop that turn too. If Claude drops the steer before
reading it, the message is also sent as the next turn, after any messages queued before
it. If Claude exits or the server restarts first, the message waits in the queue in that
same place until you resume it.

Results and questions from delegated tasks reach Claude the same way. A question Claude
had not read is queued again. A task result Claude had not read is queued again too,
unless you press Stop, which discards it.

## Skills

Claude skills come from the config directory's `skills` folder and the project's
`.claude/skills` folder. If both define the same name, the config-directory copy
wins. Skills disabled in Claude's settings do not appear in the composer.

Use `$` in the composer to select a skill. Enabled installed Claude plugins also
contribute skills under names such as `plugin:review`. Skills marked `disable-model-invocation`
can still be started by you. Invoke those one per message: Claude directly runs
only the last named skill and may try to start earlier ones through its Skill
tool, which refuses skills reserved for manual invocation.

## Task lists

To show Claude task lists in the desktop app, add
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Variables** in the Claude instance's
**Environment** section in **Settings > Providers**. Each update shows as a Tasks
row in the thread; open it to see every step.

## Auto mode

**Auto** on a Claude thread is Claude Code's own auto mode. `disableAutoMode` in Claude's managed,
user, or project settings turns it off: Onicode then shows **Auto** as unavailable in that project,
and a thread already set to it asks about each action. See [Permission modes](permission-modes.md).

## Code mode

Claude batches Onicode and MCP tool calls into one script with `run_code`; see
[Code mode](./code-mode.md). It needs Claude Code 2.1.98 or newer. Claude Code approves a script as
it approves a Bash command: your permission rules, and those of plugins, apply to the script as a
whole, and your `PreToolUse` hooks see the whole script, not each call inside it. Rules and hooks
written for `Bash` don't cover a script or the commands it runs.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses Onicode's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- Onicode looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If Onicode does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops Onicode from turning it on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide when it asks first.

## OpenRouter

Create a Claude instance with its own config directory, such as
`~/.claude_openrouter`, and keep **Binary path** set to `claude`. In that instance's
**Environment variables**, use:

| Variable               | Value                                     |
| ---------------------- | ----------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`               |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key, marked Sensitive |
| `ANTHROPIC_API_KEY`    | An explicitly empty value                 |

If that Claude config directory has a cached Anthropic login, run `/logout` in a
Claude Code session using that directory before starting the router setup. Cached
login credentials can conflict with the router token.

Select the model you want in Onicode. For an OpenRouter model outside the built-in
list, open that Claude instance in **Settings > Providers** and add its full model
ID with **Add custom model**. Then select it in the chat model picker.
`ANTHROPIC_DEFAULT_*_MODEL` variables map Claude Code aliases such as `sonnet`; they
do not replace the explicit model ID selected in Onicode. Custom models may have
fewer effort, thinking, or context controls than built-in models.

Verify the model used in OpenRouter's activity dashboard. For current compatibility
requirements, use the
[OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration).

## Other routers

A local router uses an ordinary Claude provider instance. Give it a separate
config directory and put the router's endpoint and credential variables in that
instance's **Environment variables**. The router must run where the environment
can reach it. Follow the [Claude Code Router instructions](https://github.com/musistudio/claude-code-router)
for its installation and routing configuration.
