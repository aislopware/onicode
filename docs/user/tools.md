# MCP servers and skills

Onicode can add MCP servers to the agent sessions on an environment and hide skills from its
agents. There's no settings page for this yet: edit the environment's
`<oni-home>/userdata/settings.json` (`~/.onicode/userdata/settings.json` by default), or ask an agent to.
Onicode reads the file as soon as it's saved. Agent sessions get the change when they next start.

If the file isn't valid JSON or holds a value Onicode can't read, Onicode runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Add servers under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Every `env` and `headers` value counts as a secret. When the file loads, Onicode moves it to the
environment's secret store and rewrites the entry in its own form, with the value left empty and
`"valueRedacted": true`. Keep that line to keep the secret, or write a new value over it to replace
it. If the secret store can't take a value, it stays in the file, the server log says so, and the
next load tries again. Secrets are stored under the server's name, so after renaming a server its
secret values show as empty again; write them in once more. Set `"enabled": false` on a server to
switch it off without removing it. The names `onicode` and `onicode-direct` are taken by Onicode's
own servers. While computer use or browser use is on, Onicode's own `computer` or `browser` server
replaces one of yours with that name. On OpenCode 2.x both run side by side.

These servers come on top of the ones each agent loads from its own config, which Onicode never
edits. Claude, Codex, Cursor, OpenCode and the ACP agents (such as Grok, Kiro and Antigravity) get
them; an ACP agent that doesn't support URL servers gets only the command ones. OpenCode 1.x gets
them only when Onicode starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

Antigravity loads every server's tools at the start of a session and keeps only as many as fit its
tool budget, so a large server can lose tools. Its Gemini models also refuse a turn when one tool
definition is malformed. If Antigravity turns start failing after you add a server, switch that
server off for the project with `"enabled": false`.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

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
