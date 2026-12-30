# Running Onicode in the background

Run Onicode as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `onicode` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| Set up access from other devices        | `onicode up`                                                        |
| Check how other devices reach it        | `onicode status`                                                    |
| Install and start (or repair)           | `onicode service install`                                           |
| Check status and log path               | `onicode service status`                                            |
| Update to a newer release               | `onicode update`                                                    |
| Restart                                 | `onicode service restart`                                           |
| Stop and remove from startup            | `onicode service uninstall`                                         |
| Remove service, launcher, and downloads | `onicode uninstall` (keeps `~/.onicode/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `onicode pair` or `onicode up` on the host to connect a device.
- `onicode update` asks before restarting (pass `--yes` in scripts). Pin a version with `onicode update 0.0.42` or downgrade with `--allow-downgrade`.

## Use the desktop app on the same computer

Only one server can use a Onicode home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, run `onicode pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `onicode service uninstall`, then turn **Local environment** back on.

## Local network access

New services bind to localhost only. Run `onicode up --lan` (sets `ONICODE_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `onicode up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `ONICODE_HOST` overrides `ONICODE_LAN`.

Run `onicode up --tailnet-only` (sets `ONICODE_TAILNET_ONLY=true`) to answer only on this machine and its Tailscale addresses, so devices on your local network can't connect.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Onicode home directory (`~/.onicode/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
ONICODE_PORT=3773
ONICODE_HOST=127.0.0.1
```

- `PATH`, `ONICODE_HOME`, `ONICODE_BOOT_SERVICE_UNIT`, and `ONICODE_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `onicode service restart` after editing (and `chmod 600 ~/.onicode/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so Onicode starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `onicode` path in `~/Library/LaunchAgents/dev.aislopware.onicode.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`onicode-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
onicode service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `onicode service restart` for OOM-killer protection to take effect, or `onicode service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where Onicode keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older Onicode
can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `onicode service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run Onicode as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status onicode.service`, then run `onicode service install`.                                                |
| `restart-pending`                      | Run `onicode service restart` to switch to the newly installed version.                                                                         |

## Reclaim database space

Onicode automatically prunes old internal history while keeping conversations. To keep large databases small, turn on **Settings → Labs → Delete old tool calls** on each machine. Once its database passes 1 GiB, Onicode then permanently deletes tool calls, their output and reasoning that nobody has needed for a while:

- **Subagents:** after 2 days without activity. The parent thread keeps the prompt and the answer.
- **Other threads:** after 30 days without activity.
- **Compacted threads:** 2 days after a compaction, long tool input and output from before it goes. The calls stay with the start and end of a long input, and commands keep the last 2,000 characters of their output.

Messages, answers, plans, failed steps, checkpoints, rendered pages, side chats and anything a live fork still shows stay. Turning it off stops the deletion but does not bring anything back. The provider's own session files are separate and are not changed.

With or without it, very long tool input and output is shortened when it is saved.

Onicode returns freed space to the disk in the background while you keep working. With 1 GiB or more to return, that takes minutes to a few hours. To get it back at once, use **Reclaim** in **Settings → Maintenance** on any client. Onicode on that machine goes offline for a few minutes, and running agents stop. Databases from older versions never shrink on their own until you do this once.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
onicode doctor          # Interactive repair (auto-stops/restarts a background service)
onicode doctor --dry-run
onicode doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `onicode doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
