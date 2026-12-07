# Skills

Onicode keeps one list of skills for each environment, and every agent there gets each skill once.
The list holds the skills you add to Onicode and the skills already in your agents' own folders, such
as `~/.claude/skills`, a project's `.claude/skills` or `.agents/skills`, Antigravity's skill folders,
and Codex's. Open it in **Settings → Skills** on desktop, or **Settings → Environments → (environment)
→ Skills** on mobile. Agents can do everything below too, through Onicode's skill tools.

## How agents get them

Each agent still loads its own folders itself. Onicode hands it the rest: skills you added to Onicode
and skills from other agents' folders. A skill in `~/.claude/skills` reaches Codex, Antigravity,
OpenCode and the others, and a skill in Codex's folders reaches Claude. When an agent has its own
skill of the same name, its own copy wins; the row says so.

Claude, Codex and Antigravity get skills as folders and pick one when a task calls for it. Other agents
get a skill's instructions with your message when you mention it with `$name` in the composer.

Onicode never moves, edits or deletes the skills in your agents' folders.

## Add a skill

Choose **Add skill**, then give a source:

- a git repository, such as `https://github.com/owner/repo` or `owner/repo`;
- a skills.sh registry entry, such as `owner/repo@skill`, or search the registry from the dialog;
- a folder on the environment, as an absolute path.

Onicode shows the skills it found before adding anything. Pick the ones you want. When a name is
already taken, give the new one another name: lowercase letters, digits, `-` and `_`.

To keep a copy of a skill from an agent's folder that you can update or delete in Onicode, choose
**Copy to Onicode** from its menu.

## Update and delete

**Check for update** fetches the skill's source again and shows what would change, file by file.
Nothing changes until you choose **Apply update**. If the skill changed on disk after the check, apply
fails; check again.

**Delete** removes Onicode's copy. Skills in an agent's folder or in a plugin have no Delete: switch
them off instead, or remove them where they live.

## Switch a skill off

The switch on each row turns a skill off for every agent on the environment. With a project chosen as
the scope in Settings, the switch applies to that project only. A project switch that matches the
environment's is dropped, so the project follows the environment again. To switch a skill for one
thread, ask an agent in that thread. Changes reach a thread's next agent session.

A row notes an agent the switch doesn't reach, such as a skill inside an Antigravity plugin.

## Skills from MCP servers

MCP servers you added in **Settings → Tools** can offer skills too. They appear in the list with the
server's name, and agents read them through that server.
