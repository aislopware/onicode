---
name: test-oni-mobile
description: Test Onicode's native iOS and Android app on a device from its Device panel, against isolated development state. Covers dev-client installs, Metro, mobile pairing and the accessibility audit.
---

# Test Onicode Mobile

The affected flow works in the native app and feels right: look at the `device_screenshot` images, fix what feels off, and hand back the evidence. A UI change also needs an accessibility audit of the screens it touches.

- Never run against `~/.onicode/userdata`; the backend is `vp run dev:desktop` with the worktree's ignored `.onicode` state.
- Drive the device only through `device_list`, `device_open` and the `agentDevice.command` it returns, with every `targetArgs` on each call, and follow the `quickStart` it returns. If those tools or the device are unavailable, report the blocker and stop; do not switch to another automation system.
- At teardown remove the disposable connection, close the AgentDevice session, call `device_close` (with `shutdown: true` for a leased or cloud device, which otherwise keeps billing), and stop only your own backend and Metro.
- Never commit audit artifacts or screenshots.

Read [references/notes.md](references/notes.md) first: installing the dev client, Metro, pairing and the audit commands.
