# Updating Onicode

Onicode clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

The desktop app and servers running as a Onicode background service download updates in advance. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. On a connection Windows or NetworkManager marks as metered, the desktop app shows the update as ready to download and waits for you to click it.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline, manual-only, or already refused by the server's own check) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once Onicode starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older Onicode versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).                  |
| Installed `onicode` CLI             | Run `onicode update <version>` on the host (then `onicode service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx onicode@<version>` and your usual flags.                                 |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update** on a provider or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- On mobile, **Settings → Environments** says when connected environments are behind and updates them together with **Update all**; open one to update only that one. A provider's own page in **Settings → Providers** can install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations Onicode can't update itself, and it is hidden while a project is selected.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).
- When a newer store release has been out for about half a day and your device has not installed it, the thread list shows **Update available**. Dismissing it hides that release; **Settings → About** keeps the link.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the Onicode home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside Onicode, since stopping the service closes Onicode's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop onicode`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default Onicode home: `mkdir -m 700 ~/oni-backup && cp ~/.onicode/userdata/statev2.sqlite* ~/oni-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`onicode update --yes --base-dir <Onicode home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that Onicode home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.44.0` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so Onicode refuses the remote update and leaves everything running unchanged.

#### If the error gives a `onicode service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `onicode service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the Onicode home directory (`<Onicode home>`) and database path for the service:

- The default Onicode home is `~/.onicode` on Linux/macOS and `%USERPROFILE%\.onicode` on Windows (`$HOME\.onicode` in PowerShell).
- If the service uses a custom home, run `onicode service status` or inspect the installed service definition:
  - **Linux**: Check `ONICODE_HOME` in `systemctl --user cat onicode.service` (`~/.config/systemd/user/onicode.service`).
  - **macOS**: Check `ONICODE_HOME` in `~/Library/LaunchAgents/dev.aislopware.onicode.service.plist`.
  - **Windows**: Check the `--base-dir` argument in the `onicode-<domain>-<user>` task's action in Task Scheduler.
- The database is `<Onicode home>/userdata/statev2.sqlite`.

Then follow these steps in order:

1. **Disconnect all Onicode SSH environments for this home** on every desktop before stopping the service. Keep them disconnected on every desktop until recovery is complete, so a desktop SSH environment does not reconnect and start another server against the same database while the service is stopped. Regular SSH terminals can stay open.
2. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - **Linux**: Run `systemctl --user stop onicode.service`. Keep the unit installed.
   - **macOS**: Run `launchctl bootout gui/$(id -u)/dev.aislopware.onicode.service`. Keep the plist (`~/Library/LaunchAgents/dev.aislopware.onicode.service.plist`).
   - **Windows**: Open Task Scheduler, find the `onicode-<domain>-<user>` task (for `%USERDOMAIN%` and `%USERNAME%`), **disable** it, and then **End** it. Keep the task.
3. **Wait for both the launcher and server processes to exit completely** before touching the database:
   - **Linux**: Confirm `systemctl --user status onicode.service` shows the service is inactive with no running processes.
   - **macOS**: Confirm `launchctl print gui/$(id -u)/dev.aislopware.onicode.service` reports that the service could not be found (plain `bootout` can return before shutdown finishes).
   - **Windows**: Confirm the task shows Ready/Disabled in Task Scheduler and no `onicode.exe` process for this home is still running.
4. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup):
   - **Linux / macOS** (replace `~/.onicode` with your `<Onicode home>`):
     ```sh
     mkdir -m 700 ~/oni-backup && cp ~/.onicode/userdata/statev2.sqlite* ~/oni-backup/
     ```
   - **Windows (PowerShell)** (replace `$HOME\.onicode` with your `<Onicode home>`):
     ```powershell
     New-Item -ItemType Directory "$HOME\oni-backup" -ErrorAction Stop | Out-Null
     Copy-Item "$HOME\.onicode\userdata\statev2.sqlite*" "$HOME\oni-backup\" -ErrorAction Stop
     ```
   Use a new backup directory name if `oni-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
5. **Run the update in a fresh terminal outside Onicode** (a fresh PowerShell window on Windows):
   - **Linux / macOS**:
     ```sh
     onicode update --yes --base-dir ~/.onicode
     ```
   - **Windows (PowerShell)**:
     ```powershell
     onicode update --yes --base-dir "$HOME\.onicode"
     ```
   Replace `~/.onicode` / `$HOME\.onicode` with your `<Onicode home>` so an outside shell's `ONICODE_HOME` cannot redirect the update. To install an exact release, pass it (`onicode update <version> --yes --base-dir <Onicode home>`).
6. **Check and repair the service**: With the updated `onicode` CLI and the same `--base-dir`, check `onicode service status --base-dir <Onicode home>`. If the service is stopped, disabled, or missing (including on Windows after disabling the Task Scheduler task), run `onicode service install --base-dir <Onicode home>`. Once the service is running again, you can reconnect the Onicode SSH environments from step 1.
