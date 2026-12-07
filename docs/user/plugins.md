# Plugins

A plugin bundles skills, commands, subagents, hooks, rules and MCP servers into one folder. Onicode
installs plugins once per environment, and every agent there gets the parts its provider can use.
Manage them in **Settings → Plugins** on desktop, or **Settings → Environments → your environment →
Plugins** on mobile. Agents can list them, and can install, update or uninstall one after you approve
it. Approving needs the same access as setting up providers.

Onicode reads plugins written for Claude Code, Codex, Cursor and Antigravity, and the Agent Plugins
format they share.

## Add a plugin

Choose **Add plugin** and enter either:

- the full path of a folder on the environment's machine, such as `/Users/me/plugins/review`, or
- a Git URL (`https://…` or `git@…`), with an optional branch, tag or commit and a folder inside the
  repository.

Onicode fetches a copy and shows a review before anything runs:

- **It runs these on this machine**: the hooks, MCP servers and programs the plugin starts.
- **What each agent gets**: for each part, whether Claude, Codex, Antigravity and the other agents
  get it as is, converted to their own format, through Onicode, or not at all.
- The files, their size and any warnings.
- Settings the plugin asks for. Values marked sensitive go to the environment's secret store.

**Install** copies the plugin into Onicode. **Cancel** throws the fetched copy away. Git submodules
are not fetched, and a plugin with links that point outside its own folder is refused.

## What each agent gets

| Part                                                          | Claude              | Codex                                           | Antigravity              | Other agents    |
| ------------------------------------------------------------- | ------------------- | ----------------------------------------------- | ------------------------ | --------------- |
| MCP servers                                                   | Through Onicode     | Through Onicode                                 | Through Onicode          | Through Onicode |
| Skills                                                        | Yes                 | Yes                                             | Yes                      | Through Onicode |
| Rules                                                         | Through Onicode     | Through Onicode                                 | Through Onicode          | Through Onicode |
| Commands                                                      | Yes                 | As skills                                       | As skills                | No              |
| Subagents                                                     | Yes                 | No                                              | Yes                      | No              |
| Hooks                                                         | Claude-format hooks | Claude-format hooks, converted (not on Windows) | Antigravity-format hooks | No              |
| Language servers, output styles, monitors, programs on `PATH` | Yes                 | No                                              | No                       | No              |

A plugin's MCP servers join the environment's other servers, so agents reach them through code mode.
Its rules go into every thread's instructions before your own, marked lowest precedence, so yours win
when they disagree.

## Updates

Onicode never updates a plugin on its own. Choose **Check for update** from the plugin's menu to fetch
its source again. If anything changed, the review lists the changed files and anything the new
version runs that the old one did not. **Update** keeps your settings.

## Turn off and uninstall

The switch next to a plugin turns it off without removing it. Agent sessions get the change when they
next start. **Uninstall** deletes its files, its data and its stored settings.

## Plugins installed in your agents

Plugins you installed in Claude Code, Codex, Cursor or Antigravity appear in Onicode on their own,
switched on if they were on there. Onicode copies them once and turns the agents' own copies off in
the threads it runs, so each agent loads a plugin once. Grok Build is the exception: its SDK still
loads the plugins in `~/.cursor/plugins`. Onicode never changes the agents' files, so the plugins
still work when you use those agents outside Onicode.

When an agent updates a plugin Onicode copied, the plugin says the agent has a newer version: choose
**Check for update…** to review and install it. When you uninstall it in the agent, the plugin says
so and Onicode keeps using its copy until you uninstall it here too. Onicode notices both when it
starts and when you choose **Look again**.

**Installed by your agents** lists the ones Onicode did not take over: a plugin you uninstalled in
Onicode (choose **Import** to bring it back), one whose name another plugin already uses, or one
Onicode could not read. **Look again** checks the agents for new plugins; an agent with full access
can look again too.

## Settings

A plugin that asks for settings shows **Settings…** in its menu. A sensitive value is never shown
again; leave its field empty to keep the stored one, or choose **Clear** to remove an optional one. A plugin missing a required setting stays
installed, but the MCP servers that need it don't start until you fill it in.
