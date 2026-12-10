# Memory

Agents in Onicode share one memory. When an agent learns something worth keeping, such as how you
like commits written, a correction you made, or where a project's staging database lives, it saves
a short note. Later threads see those notes, whichever provider runs them.

Memory is always on. There is nothing to set up.

## What agents see

Each note has a title, a one-line description, a body, and a kind: **About you**, **Feedback**,
**Project**, or **Reference**. Notes belong either to a repository or to **All projects**:

- A repository's notes are shared by every project and worktree of that repository, on this
  environment. A folder without a Git remote counts as its own repository. When it gains a
  remote later, its notes join that repository's; where both have a note of the same name, the
  repository's stays and the other is kept in its history.
- Notes under **All projects** (**Everywhere**) reach every thread and sync across your linked
  environments, so agents reserve them for personal or machine-wide preferences (or rules you
  explicitly ask to apply everywhere). Repository-specific workflows stay in that repository's
  memory by default. When a repository note and an **All projects** note conflict, the repository
  note wins.

At the start of each turn, the agent gets an index of the notes for its project: one line per
note with its title and description. It reads a full note when the line looks relevant. When a note
changes, the next turn gets the lines that changed. When there are more notes than the index holds,
your preferences and corrections and the notes for all projects are listed first; the rest stay
reachable through search. Agents can search memory together with your earlier threads, including
the latest messages of archived threads and subagent threads, by keywords or by a plain question.

## Your provider's own memory

In Onicode threads, Claude Code's auto memory and Codex memories are turned off, so the
provider's memory does not drift away from Onicode's. Notes you already have are copied into
Onicode:

- Claude Code memory for a project goes to that project's repository.
- Codex memories go to **All projects**.

New notes in those folders are copied in later as well. Onicode never changes or deletes the
originals, and the provider's memory still works when you run it outside Onicode. A note you
deleted in Onicode is not copied in again.

## Undo a save

When an agent saves or updates a note, its row in the transcript shows **Memory saved** (or
**Global memory saved** when the save reaches **Everywhere**) with **Undo**. Undo puts the note
back the way it was, or removes it if the agent created it. If the note changed again since that
save, Undo leaves it as it is.

## Settings → Memory

**Settings → Memory**, also in the command palette, is a read-only view of what Onicode remembers
across **Everywhere** (notes shared across all projects), your **Active repositories**, and **Other
folders** (stored notes not currently attached to a project). Clicking a **Memory saved** notice in
a thread opens the saved note (or the matching scope when several notes were saved together).

Inside a repository, notes are grouped into **Preferences** (`About you` and `Feedback`) and
**Facts** (`Project` and `Reference`). To add, update, or forget a note, ask Onicode in a thread for
that repository (or any thread for **Everywhere**) — or open a note and choose **Ask Onicode** to
start a draft thread referencing it.

Notes are stored as Markdown files in `userdata/memory` inside the Onicode home.

## Automatic tidying

Over time, notes repeat each other or go stale. Inside any active repository in **Settings →
Memory**:

- turn on **Tidy memory nightly** to schedule a nightly consolidation run (4:00 by default) on the
  project's default model;
- use **Tidy now** to start a consolidation thread immediately, even when nightly tidying is off.

Tidying merges duplicates and fixes or removes notes that no longer hold for that repository (it
cannot change **Everywhere** notes). When several projects share the repository, it runs in the one
selected in Settings. Nightly tidying is a [scheduled task](./project-settings.md), so you can
change its schedule there, and it uses your provider subscription like any other thread.

## What agents cannot do

- Agents cannot save secrets. A note that looks like a key, token, or password is refused; the
  agent is asked to save where the secret lives instead.
- Saves are refused in plan mode, in workflow runs and unattended scheduled tasks (other than the
  nightly tidy), in threads started from a [linked environment](./remote-access.md), and from
  [outside agents](./outside-agents.md). Outside agents can still read and search notes under
  **All projects**.
- Inside a project thread, agents cannot silently change or delete an **Everywhere** note without
  explicitly targeting global memory.
- A turn can save at most 20 notes, and a repository holds at most 2,000.
- Invisible and direction-changing characters are removed from notes before they are saved.
