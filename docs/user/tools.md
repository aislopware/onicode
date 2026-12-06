# MCP servers and skills

Onicode can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Add, edit and remove servers in **Settings → Tools**, or ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to Onicode's secret store,
never into settings.json. You can also edit the environment's `<oni-home>/userdata/settings.json`
(`~/.onicode/userdata/settings.json` by default) yourself. Onicode reads the file as soon as it's saved.
Agent sessions get the change when they next start.

**Found in your agents** in Settings → Tools lists the servers Claude, Codex, Grok Build, Kiro,
Antigravity and fx load from their own config files on that environment. **Add to Onicode** copies one
into Onicode's list, so every agent gets it. `${NAME}` references come along; keys and other values
written into the agent's config don't, so the form asks for them again. Onicode never changes those
files. A server that signs in with OAuth needs signing in again in Onicode.

If the file isn't valid JSON or holds a value Onicode can't read, Onicode runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters, with no `__` and no `_` at the end.
Onicode leaves out a server whose name or entry it can't read and keeps the rest of the file working;
the server log names the server, and the entry stays in the file as you wrote it. Otherwise the JSON
from a server's docs works as written. Never put a key or token in this file. Name an environment
variable instead, as `${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

Onicode fills in variables when an agent session starts, from the environment Onicode runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session.
In a Claude thread, `/mcp` shows it as not started and names the variable; agents see it too.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. Changing a server's `url` in the app or through an agent clears
its saved headers and OAuth client secret too, so they never reach the new address; changing its
OAuth issuer or token endpoint clears the client secret. Onicode reads a value you write as written:
a key typed into the file reaches the server as written. Header values and OAuth client secrets show
hidden in the app, and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In Settings → Tools, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

With **Settings → Labs → MCP gateway** on, Onicode signs in to such servers itself, and every agent
that gets your servers reaches them through Onicode, which keeps the sign-in out of the agent's
config. With it off, only Claude and Codex use `oauth`; other agents connect without it.

With **Settings → Labs → [Code mode](./code-mode.md)** on, Onicode also signs in to them for code
mode, whose scripts call your servers through Onicode. A script that calls one of your servers may
ask before it runs; **Allow `server` in this thread** on its card lets later scripts in that thread
use the server without asking. **Script state** in Thread details lists those servers, as does
**Script state** in a thread's menu on mobile; **Revoke** takes one back. In a Claude thread, `/mcp`
lists them too.

Set `"enabled": false` on a server to switch it off without removing it. The names `onicode` and
`onicode-direct` are taken by Onicode's own servers. While computer use or browser use is on,
Onicode's own `computer` or `browser` server replaces one of yours with that name. On OpenCode 2.x
both run side by side.

These servers come on top of the ones each agent loads from its own config, which Onicode never
edits. Claude, Codex, Grok Build, OpenCode and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
Onicode signed in to through the MCP gateway. OpenCode 1.x gets
them only when Onicode starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

Antigravity loads every server's tools at the start of a session and keeps only as many as fit its
tool budget, so a large server can lose tools. Its Gemini models also refuse a turn when one tool
definition is malformed. When that happens, the turn fails with Gemini's message, and Antigravity
runs without your servers in that thread until its tools change. Switch the server with the bad tool
off with `"enabled": false`; the others come back the next time Antigravity starts for the thread.

## Skills

Switch skills on and off in **Settings → Skills**; see [Skills](./skills.md). In the file,
`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Claude, Codex, OpenCode and Antigravity hide them everywhere; other agents still see the
ones in their own folders, but Onicode no longer hands them a skill that is switched off.

## Per project

Ask an agent to add a server for one project only, or to switch one off there. In the file,
`projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.

## Per thread

Ask an agent to switch a server or skill on or off for one thread. The switch takes effect in the
thread's next agent session. It can't change while that thread is working, so an agent can't switch
its own thread's tools mid-turn.
