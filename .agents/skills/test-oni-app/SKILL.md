---
name: test-oni-app
description: Test Onicode's web and desktop UI in its built-in Browser panel against isolated development state, including pairing recovery and fixtures. For the native apps use test-oni-mobile.
---

# Test Onicode desktop

The affected flow works in the running app (reuse your dev server or start `vp run dev:desktop`) and looks right: look at the rendered result, fix what feels off, and capture the state that proves it.

- Never run against `~/.onicode/userdata`, and never set `VITE_HTTP_URL` or `VITE_WS_URL`. State belongs in the worktree's ignored `.onicode`.
- Use only the built-in Browser panel; do not install or switch to another automation system.
- Do not pay for a model to see a turn render: use the `Replay (dev)` provider. When real provider behavior matters, use that provider's cheapest model.
- Stop only processes you started, and leave the server and panel up while the user inspects.
- Keep credentials out of screenshots, commits and replies, except a pairing URL the user asked you to share.

Read [references/notes.md](references/notes.md) for pairing, replayed turns and sharing, and [references/sqlite-fixtures.md](references/sqlite-fixtures.md) before touching SQLite.
