# Instructions

Instructions are standing rules you give every agent, whatever the provider: "use pnpm", "answer
in British English", "never push to main". Write them once in Onicode and each conversation starts
with them, so you stop repeating yourself and switching providers keeps the same rules.

## Where to write them

Open **Settings → Instructions** or the command palette, or type `/instructions` in the composer,
on desktop and mobile. From a thread, `/instructions` opens that thread's project first.

There are two kinds:

- **Environment instructions** apply to every project on that machine.
- **Project instructions** apply only to threads in that project. With a project selected in
  Settings, you edit that project's text.

Agents get both, environment first, then the project's. When the two disagree, say which wins in
the text itself; agents read the project's rules last.

Clearing the text and saving removes them. Editing and removing them needs the same access as
setting up providers, so a paired device with lesser access can't change what your agents follow.

An open editor shows changes saved elsewhere, on another device or by an approved card. If you
have unsaved edits, it keeps them and asks whether to load the saved version or keep yours.

## When agents see them

A conversation gets your instructions with its first message. Agents get them again when the
conversation loses them, after a compaction, after `/clear`, or after you roll back past the
message that carried them, and when you change them: the agent is told the new text replaces the
old. When you remove them, the agent is told they no longer apply.

Saving a change does not interrupt a running turn; the next message carries it.

Claude's own subagents get your instructions when they start. Subagents other providers start
themselves (Codex, Antigravity) only see what their parent passes on. Threads you or an agent
delegate through Onicode are full conversations and get them as usual.

Files such as `AGENTS.md` and `CLAUDE.md` in your repository still work as before: providers load
those themselves. Use Onicode instructions for rules that are yours rather than the repository's,
or that should hold across every provider.

## Size

Every message that carries them spends tokens, so keep them short. Past 32 KB Onicode warns you;
it still saves them.

## Agents can suggest changes

When you tell an agent something like "from now on, always run the linter before committing", it
may ask to add that to your instructions. You see the change as a diff on a card in the thread and
choose **Approve** or **Decline**. Approving needs the same access as editing them, so a device
without it can only decline. Nothing changes until you approve, and agents can never edit
your instructions themselves. If they changed while the card was open, approving still adds the
change when it fits the new text, such as a new paragraph. When it no longer fits, your newer text
stays, the card shows as expired, and the agent is told to look again.

Older mobile app versions show the same card as text, with the diff in it.
