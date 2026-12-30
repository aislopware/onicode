# Install Onicode

Onicode runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install Onicode on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Onicode first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `onicode` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.ps1 | iex
```

Set `ONICODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx onicode@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Start server and open web app | `onicode` (or `onicode ./my-project`)                                        |
| Start server without browser  | `onicode serve`                                                              |
| Set up remote access          | `onicode up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `onicode service install` ([Background service](./background-service.md))    |
| Update                        | `onicode update`                                                             |
| Reclaim database space        | `onicode doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `onicode uninstall`                                                          |

If `onicode` reports a server is already running, connect with `onicode pair` or pass a separate `--base-dir`. Run `onicode --help` for all commands.

### Intel Macs

There is no standalone `onicode` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/aislopware/onicode/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/aislopware/onicode
cd onicode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download the installer for your platform:

| Platform       | Download                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| macOS          | [Onicode for Mac](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/macos/latest/download) |
| Linux AppImage | [AppImage](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/linux/latest/download)        |
| Debian, Ubuntu | [.deb](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/linux/latest/download?format=deb) |
| Windows        | [Installer](https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/windows/latest/download)     |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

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
Extracted AppImage copies cannot update themselves — if you extracted the app,
point your shortcut to the original AppImage or install the `.deb` on Debian or Ubuntu.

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

The desktop app bundles `onicode` and sets it up on first launch (manage anytime under **Settings → About → onicode command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `onicode app` (or `onicode app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Onicode manages its own server runtime inside WSL automatically. With **WSL only** on, the `onicode` command installs inside that distro, where it uses the same server and data as the app.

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

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when Onicode can't update that installation.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Onicode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
ONICODE_CODEX_PROBE_TIMEOUT_MS=60000 ONICODE_CLAUDE_PROBE_TIMEOUT_MS=60000 onicode serve
```

| Provider       | Environment variable                    |
| -------------- | --------------------------------------- |
| Codex          | `ONICODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude         | `ONICODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build     | `ONICODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity    | `ONICODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro           | `ONICODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx             | `ONICODE_FX_PROBE_TIMEOUT_MS`           |
| Pi             | `ONICODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code      | `ONICODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode       | `ONICODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| GitHub Copilot | `ONICODE_COPILOT_PROBE_TIMEOUT_MS`      |
| ACP Registry   | `ONICODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Onicode works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Onicode](./updating.md): keep apps, servers, and providers up to date.
