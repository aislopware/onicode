# Instructions

Instructions are standing rules you give every agent, whatever the provider: "use pnpm", "answer
in British English", "never push to main". Write them once in Onicode and each conversation starts
with them, so you stop repeating yourself and switching providers keeps the same rules.

## Where to write them

Open **Settings → Instructions** or the command palette, or type `/instructions` in the composer,
on desktop and mobile. From a thread, `/instructions` opens that thread's project first.

There are up to four scopes, from broadest to most specific:

- **All my machines** (when [Synced machines](./synced-machines.md) is enabled): shared standing
  rules synced to every machine in your profile.
- **This machine**: environment instructions that apply to every project on this server only (for
  example, host-specific paths or local tooling).
- **This repo, all machines** (when Synced machines is enabled and the project is bound to a
  repository): shared repository rules synced across bound checkouts of that repository.
- **This checkout**: project instructions that apply only to this specific checkout on this
  machine.

With no project selected, **Settings → Instructions** edits **All my machines** and **This
machine**. If you already have machine instructions and turn on Synced machines, use **Share
sections…** to move selected Markdown sections into **All my machines** while keeping host-specific
sections local. With a project selected, you edit **This repo, all machines** and **This
checkout**. Standalone machines without a sync profile show only the local machine and project
scopes.

Agents receive all non-empty scopes in order: plugin rules, **All my machines**, **This machine**,
**This repo, all machines**, and **This checkout**. When two scopes disagree, say which wins in the
text itself; agents read the most specific scope last.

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

Every message that carries instructions spends tokens, so keep them short. Onicode checks the
combined size across active scopes:

- Past **24 KB** (24,000 bytes), Onicode warns you for **Antigravity**, which drops instructions
  beyond that limit.
- Past **32 KB**, Onicode warns you for all providers; it still saves your instructions.

## Agents can suggest changes

When you ask an agent to update your instructions — for example, "add to my instructions: always
run the linter before committing" — it proposes the edit for your local instructions (**This
machine** or **This checkout**). Plain "remember this" preferences and workflow rules go to
[Memory](./memory.md) instead. You see the change as a diff on a card in the thread and choose
**Approve** or **Decline**. Approving needs the
same access as editing them, so a device without it can only decline. Nothing changes until you
approve, and agents can never edit your instructions themselves or write directly to shared tiers.
If they changed while the card was open, approving still adds the change when it fits the new text,
such as a new paragraph. When it no longer fits, your newer text stays, the card shows as expired,
and the agent is told to look again.

Older mobile app versions show the same card as text, with the diff in it.
