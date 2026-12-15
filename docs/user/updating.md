# Updating Onicode

The app you use and the server running your agents can be on different machines.
When a server is behind your desktop or mobile app, the update button at the bottom
of the desktop sidebar and **Settings → Environments** offer to update it.

## When a new version is out

The desktop app looks for a new version shortly after it starts, every hour, and when your computer
wakes or unlocks, and downloads it in the background. When it is ready, a prompt offers **Restart to
update**. **Later** hides the prompt for four hours, or one hour once the update has waited a day; the
update button at the bottom of the sidebar installs it any time before then.

Servers running as an Onicode background service also download new versions in advance. Preparing an
update leaves the app and server running so restarting stays quick when you choose to update.

You rarely need to click. On macOS, quitting Onicode installs the waiting update. When your screen is
locked or nobody has used the computer for 15 minutes, Onicode restarts into the update by itself, as
long as no thread on this computer is running or waiting for your answer. Coming back before the
restart stops it.

Restarting takes a moment. Threads, drafts, and settings are saved, and running threads continue on
their own unless you turned off **Continue threads after restarts**. See **Before you update**.

Some releases are required, and so is any update that has waited two days. Onicode then shows **Update
required** or **Time to update** and stays there until you restart into the new version. Once the
download is ready it restarts by itself after a one-minute countdown, so a machine nobody is watching
updates too. With **Continue threads after restarts** off it waits for you to click instead, because
running threads would stop. If the download or the install fails, **Not now** lets you keep working
and the update button retries.

After a restart into a new version, Onicode confirms that the app was updated.

### On your phone or tablet

The mobile app downloads small updates by itself and installs them the next time you leave the app.
If you stay in the app, it asks after five minutes whether to install now, and again every half hour.
Installing takes a second. Your threads run on your machines, so nothing stops while the app
restarts.

Some versions need a new app from TestFlight or Google Play. The app tells you when one is there and
**Update** opens it; **Later** hides the notice for four hours. When the version you run is no longer
supported, **Update required** comes back until you install the new one.

## Update everything at once

The update button at the bottom of the sidebar updates every connected machine
in one step. It updates outdated providers, then servers that are behind, then
the desktop app you are using. Servers move to the
version your desktop app is installing. A remote
desktop app installs the latest release. Hover the button to see what it will
update.

While it runs, the button widens to show progress. It names a machine that is
taking longer than usual, and offers **Retry** for a server that failed. Click
it to see every machine. The desktop app restarts once each server has started
its own restart, after a short countdown. Choose **Later** to keep working and
restart from the update button when you are ready. A server still restarting
finishes on its own, and the button keeps showing it after the desktop app
restarts.

Each server checks that it can install the release before it restarts. If the
release is not available to a server yet, its update fails, the server keeps
running, and you can retry. The confirmation lists each machine it skips and
why, such as a machine that is offline or needs a manual update. Use
**Settings → Environments** for those.

If a desktop app restarts on its old version, Onicode tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to retry.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue threads after restarts**
below.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

**Settings → Maintenance → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
Onicode must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread that finished its turn to wait on a subagent, a background task, a Claude
monitor or `sleep` timer, or a command or other monitor the agent said it was waiting on is woken and told that this work
stopped. Other background shells and monitors, such as a dev server and its
watchdog, do not wake it; the thread learns about them with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three consecutive crash recoveries
of an unfinished turn, the thread waits for your next message, even when crashes
are more than five minutes apart. A completed turn or a planned shutdown resets
that limit.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older Onicode versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  Onicode on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command on the named host to update the detected global npm install or installed `onicode` command, then restart the server with your usual options.                                    |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `onicode` command.                  |

On the host, run:

```sh
onicode update <client-version>
```

Replace `<client-version>` with the version shown in the notice. The command
asks before restarting the background service; if you decline, run
`onicode service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If you decline the restart for a background service installed by an older
release, the service can stay down after a crash or reboot until you run
`onicode service restart`.

If you run the server with `npx` rather than an installed `onicode`, there is
nothing to update on the host: stop the server and relaunch it as
`npx onicode@<client-version>` with the same subcommand and options.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

Only one server can use an Onicode home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

## If the desktop app does not start

If the desktop app's server fails at startup, Onicode shows an "Onicode could
not start" window instead of the app. If the window reports an incompatible
migration history, use the build that last wrote to the database or install a
compatible update. Choose **Update** if a newer version is available, or **Copy
details** to include the error in a bug report.

## Registries and proxies

Each server checks Onicode releases, and providers installed with npm, through
its own npm, so the checks use npm's configured registry, authentication, and
proxy settings. Providers installed with Homebrew or pnpm check through those
tools.
Configure npm on the server's machine. If that registry cannot be reached, the
release shows as unavailable; Onicode does not try the public registry instead.
Machines without npm check the public npm registry directly.

## Update providers

**Settings → Providers** shows provider updates for the selected environment.
**Update all** updates every outdated provider on every connected environment
at once. Hover it to see which providers it will update. A provider is left out
when any of its enabled, outdated instances offers only a manual update command,
or when its instances use different update commands, such as two instances that
run different CLI installs. Update those by hand, or point every instance of the
provider at the same CLI.

After a successful provider CLI update, Onicode refreshes model discovery for
every enabled instance of that provider using its own configuration. Connected
clients receive the refreshed catalogs automatically. Provider update checks
must be enabled to download the latest Onicode model catalog.

Provider updates do not restart running chats. An existing session can keep
using the previous CLI until it ends. If discovery fails, check the provider
status and refresh it again.

While an update runs, new chats with that provider wait for it to finish. If an
installer hangs, open the provider's update status and choose **Cancel update**
(on mobile, **Cancel … update** on the environment's page). Onicode asks the
installer to stop and frees the provider once it exits. A cancelled installer
can leave the CLI half-updated; run the update again, or reinstall the CLI if
it no longer starts.

Turn on **Automatically update provider CLIs** in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

To update an environment from your phone, open **Settings → Environments** and
select it. **Check for updates** finds the latest release. Keep the app open while the environment updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
Onicode downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

The mobile app downloads updates in the background and apply them when you next leave the app.
It saves drafts and queued messages before restarting. If you keep the app open
for a long time, it may ask to install immediately; choosing **Later** leaves the
update queued for the next suitable moment.
