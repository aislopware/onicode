# Notes

## Install and open

`vp run mobile:install <ios|android> [device-id]`, run from the checkout under test on the device's host, installs the dev client for this checkout's native fingerprint. It takes seconds from a cache; otherwise it builds, in the `Mobile Dev Client` workflow when HEAD is pushed and `gh` may dispatch it, else locally (5-15 minutes). It prints one JSON line, and on failure names the next command. A missing client is an install step, not a blocker, unless the user prohibits it.

For a device opened in an agent-device session elsewhere (pool, cloud, remote host):

- Add `--session <s> --config <file>`, with the `--config` file from `targetArgs`, and run it from the directory the session was opened in. Without `--config` a pool's gateway refuses the install, wrongly saying agent-device is too old.
- Run `vp run mobile:install <ios|android> --prepare` before opening the device: a build can outlast the lease.
- ARM Android devices need `--abi arm64-v8a` on both commands; pool emulators are x86_64, the default. `--metro <url>` also opens the app against Metro.

Start Metro with `vp run dev:client` in `apps/mobile`, then `open dev.aislopware.onicode.dev <development-client URL>`. Add `&disableAutoLaunch=1&disableFab=1` to that URL when developer chrome hides the screen. The device must reach both Metro and the backend.

## Pair

From the repository root, with the `agentDevice.command` and `targetArgs` that `device_open` returned stored in `agent_device_command` and the Bash array `agent_device_target_args`:

```bash
.agents/skills/test-oni-mobile/scripts/pair-client.sh \
  <server-port> <base-dir> <device-reachable-backend-origin> \
  "$agent_device_command" "${agent_device_target_args[@]}"
```

For a backend on the device's host the origin is `http://127.0.0.1:<server-port>` on an iOS Simulator and `http://10.0.2.2:<server-port>` on an Android Emulator. A physical device needs a LAN origin or `adb reverse`.

Test with meaningful projects and threads. Before reading or seeding SQLite, read the [fixture reference](../../test-oni-app/references/sqlite-fixtures.md); stop the test server before writing to it.

## Accessibility audit

UI changes also need an audit of the touched screens, without regressions against a base capture when there is one:

```bash
vp run mobile:audit capture --platform <ios|android> --screen <name> \
  --out /tmp/mobile-audit/after --agent-device "$agent_device_command" \
  -- "${agent_device_target_args[@]}"
vp run mobile:audit compare --before /tmp/mobile-audit/before \
  --after /tmp/mobile-audit/after --out /tmp/mobile-audit/diff --fail-on-regression
```

With no baseline, replace `compare` with `vp run mobile:audit report --dir /tmp/mobile-audit/after --out /tmp/mobile-audit/report`.

Put the `report.md` summary and annotated PNGs in your reply (by absolute path) and in the PR description (uploaded with `ghdrop` or as forge assets).
