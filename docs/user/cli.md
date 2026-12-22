# CLI reference (`onicode`)

The `onicode` command runs and manages Onicode servers, background services, remote access, threads, workflows, and diagnostics. Run `onicode --help` or `onicode <command> --help` for full flags.

See [Install Onicode](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.sh | sh`, `irm https://raw.githubusercontent.com/aislopware/onicode/main/scripts/install.ps1 | iex`, or `npx onicode@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `onicode [path]` / `onicode start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `onicode serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `onicode app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `onicode up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t3 connect`             | Manage T3 Connect (`t3 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `onicode status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `onicode pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onicode service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `onicode update [version]` | Update `onicode` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `onicode install`          | Install this version as the `onicode` command. To install the background service, run `onicode service install`.                                              |
| `onicode uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.onicode/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onicode thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-oni-thread). |
| `onicode project`  | Manage projects on the host (e.g. `onicode project add <path> --track <folder>`).                                                                                                                                               |
| `onicode workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onicode environment` | Name this environment on every device (`onicode environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `onicode auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `onicode theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `onicode policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `onicode doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `onicode browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `onicode browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `onicode trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `onicode triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Onicode triage playbook.                    |
| `onicode feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
