# Install Onicode

Onicode runs coding agents on your computer and lets you control them from its
desktop or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch Onicode and configure providers afterwards.

## Command line

```bash
curl -fsSL https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.ps1 | iex
```

This installs the `onicode` command to `~/.local/bin`. If that folder is not on your
`PATH` yet, the installer says so and, for zsh, bash on Linux, and fish, prints
a command to add it. On Windows, `onicode` works in the same PowerShell window right
away; add the folder to your `PATH` for new windows. If a `onicode` that the
installer or the desktop app did not create is already there, it leaves that
one alone and stops. Set `ONICODE_VERSION` to pin an exact version.

| Task                                          | Command                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| Start the server and print pairing details    | `onicode`                                                                    |
| Same, without adding this folder as a project | `onicode serve`                                                              |
| Use it from your other devices                | `onicode up` ([details](./remote-access.md))                                 |
| Keep it running in the background             | `onicode service install` ([details](./background-service.md))               |
| Move to the newest release                    | `onicode update`                                                             |
| Reclaim database space                        | `onicode doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                               | `onicode uninstall`                                                          |

Run `onicode help` or `onicode --help` for the full reference. To start in a new working
directory, use an explicit path such as `onicode ./my-project`. A bare directory name
is accepted only if it already exists.

If `onicode` or `onicode start` reports an already running server, run the `onicode pair`
command it names and paste the pairing URL it prints into **Add environment** in
the desktop or mobile app. Stop it before starting a replacement, or use a
different `--base-dir` for an independent server.

To try Onicode once without installing it, run `npx onicode@latest` instead (needs
Node.js for `npx`). It offers to install the `onicode` command first. If you say no,
it asks again at the next minor release, and `npx onicode install` installs it later.
`npx onicode` always runs the version npm picked, even when a `onicode` is installed.

### Intel Macs

There is no `onicode` executable or desktop app for Intel Macs. To run a server there, build it from source with `vp`, which provides the Node version it needs
([Install vp](https://github.com/aislopware/onicode#install-vp)):

```bash
git clone https://github.com/aislopware/onicode
cd onicode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

`onicode update` and the background service do not apply to a server run this way;
update it with `git pull` and a rebuild.

## Desktop app

The desktop app is available for macOS on Apple silicon, for Linux on x86_64 and for Windows on x64.
Download the newest release:

| Platform       | Download                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| macOS          | [Onicode for Mac](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/macos/latest/download) |
| Linux AppImage | [AppImage](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/linux/latest/download)        |
| Debian, Ubuntu | [.deb](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/linux/latest/download?format=deb) |
| Windows        | [Installer](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/windows/latest/download)     |

On macOS, unzip the download and move **Onicode** to Applications. The app updates
itself from then on. If you used the earlier native Onicode, it updates to this app on its own.

macOS scans each new program before it first runs, so agents that build or
download programs can keep XProtect busy and use a lot of CPU. To skip those
scans for agents the desktop app runs on this Mac, choose **Allow** on the Welcome
page or next to **Developer Tools access** in **Settings → About**, then drag Onicode
into the list. If Privacy & Security has no Developer Tools entry, run
`spctl developer-mode enable-terminal` in Terminal once and try again. The grant
does not cover the background service or Onicode servers on other machines.

### Linux

To launch the AppImage, open a terminal in its download folder. Replace
`Onicode.AppImage` below with the exact filename you downloaded:

```bash
chmod +x ./Onicode.AppImage
./Onicode.AppImage
```

After its first update, the AppImage is named `Onicode.AppImage` (`Onicode-arm64.AppImage`
on ARM) in the same folder and keeps that name through later updates. Point
launchers and shortcuts there; the downloaded filename keeps working as a link to it.

On Debian and Ubuntu, add Onicode's APT repository once, and `apt upgrade` keeps
it current with the rest of the system:

```bash
sudo install -d /etc/apt/keyrings
sudo curl -fsSLo /etc/apt/keyrings/onicode.asc https://onicode-apt.jmango360.dev/key.asc
echo "deb [signed-by=/etc/apt/keyrings/onicode.asc] https://onicode-apt.jmango360.dev latest main" |
  sudo tee /etc/apt/sources.list.d/onicode.list
sudo apt update && sudo apt install onicode
```

To install a downloaded `.deb` without the repository, run
`sudo apt install ./onicode_*.deb`. Either way the app also updates itself like
the AppImage and asks for your password to install each update. If your desktop
has no password prompt, that update fails; run `sudo apt upgrade` with the
repository added, or download the new `.deb` and install it the same way.

### Windows

Run the downloaded installer. It installs Onicode for your user, with no
administrator prompt, and the app updates itself from then on. The installer is
not code-signed, so Windows SmartScreen may say it protected your PC: choose
**More info**, then **Run anyway**.

To run agents and projects in WSL, choose a distro in **Settings → Sharing &
access**, and install the provider CLIs inside that distro. Onicode installs its
own server runtime there; the first launch after an app update takes longer.

### The `onicode` command

The desktop app includes the `onicode` command-line tool. A new install sets it up
on first launch; after an update, or any time, choose **Install** next to
**onicode command** in **Settings → About**. On macOS and Linux it adds a `onicode` link
in `~/.local/bin` (or `~/bin`); on Windows it adds the app's command folder to
your `PATH`. Open a new terminal afterwards. If the folder is not on your
`PATH`, **Add to PATH** on the Welcome page or in **Settings → About** adds one
line to your shell's startup file. **Remove** takes it off, and the app does not
add it again. If you already have another `onicode`, it stays as it is.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
onicode app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `onicode app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `onicode app`.
Files dropped on a thread still attach to that thread.

## Mobile app

The iOS and Android apps are not distributed publicly. Build one for your own phone from
source, following [Onicode Mobile](../../apps/mobile/README.md#your-own-app). The phone connects
to a server on another machine. Follow [remote access](./remote-access.md) to link it with a
pairing URL.

If the app crashes during launch, open Settings → Diagnostics on the next launch
that succeeds. It lists startup crashes from the last 7 days with the error and
component stack that platform crash reports leave out. Copy the report and paste it
into a GitHub issue. Error messages can quote values from the app, so read it over
before sharing.

## Providers

Open **Settings → Providers** in the desktop app, select the environment,
and enable the providers you use. Installation, login, and configuration belong
to that environment's machine, even when you connect from a phone or another
computer.

| Provider            | Install and authenticate                                                                                                                                  | Guide                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**           | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.                          | [Codex](./providers-codex.md)             |
| **Claude**          | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`.                   | [Claude](./providers-claude.md)           |
| **Grok Build**      | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                                       | [Grok Build](./providers-grok.md)         |
| **Command Code**    | Install [Command Code](./providers-command-code.md#set-up-command-code) with Node.js 22 or newer, then run `command-code login`.                          | [Command Code](./providers-command-code.md) |
| **Antigravity**     | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                                   | [Antigravity](./providers-antigravity.md) |
| **OpenCode**        | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                                    | [OpenCode](./providers-opencode.md)       |
| **Kiro**            | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                                  | [Kiro](./providers-kiro.md)               |
| **Pi**              | Install [Pi](./providers-pi.md#set-up-pi) (Node.js 22.19+) and run `pi` → `/login`.                                                                       | [Pi](./providers-pi.md)                   |
| **Muse Code**       | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                                             | [Muse Code](./providers-muse.md)          |
| **fx**              | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`.                                                        | [fx](./providers-fx.md)                   |
| **ACP Registry**    | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                                               | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a provider works in its CLI but Onicode reports a timeout while checking it,
allow more time in the Onicode server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
ONICODE_CODEX_PROBE_TIMEOUT_MS=60000 ONICODE_CLAUDE_PROBE_TIMEOUT_MS=60000 onicode serve
```

For a remote environment, set these on the machine running the Onicode server.
Keep them in your launcher or service configuration to retain them across
updates, then restart the server. For systemd, add
`Environment=ONICODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Provider instances can also
set their own overrides in Settings → Providers.

Each variable extends that provider's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Providers with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Provider            | Environment variable                    |
| ------------------- | --------------------------------------- |
| Codex               | `ONICODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `ONICODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build          | `ONICODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity         | `ONICODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro                | `ONICODE_KIRO_PROBE_TIMEOUT_MS`         |
| Command Code        | `ONICODE_COMMAND_CODE_PROBE_TIMEOUT_MS` |
| fx                  | `ONICODE_FX_PROBE_TIMEOUT_MS`           |
| Pi                  | `ONICODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code           | `ONICODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode            | `ONICODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry agents | `ONICODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery, including OpenCode server startup. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a host available.
- [Updating Onicode](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure Onicode for everyone on a machine.
