# Remote access

Drive Onicode from your phone or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

Other devices reach the host over your local network or your [Tailscale](https://tailscale.com) tailnet. Only [mobile notifications](./mobile-notifications.md) pass through a push gateway.

## Pair over a LAN or private network

- **Desktop host**: Set **Settings → Sharing & access → Network access** to **Tailnet only** or **LAN and tailnet** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `onicode up --lan` (background service) or `onicode serve --lan` (foreground), or `--tailnet-only` instead of `--lan` to accept only devices on your tailnet. Then run `onicode pair` to generate a QR code / pairing URL (`onicode://pair` opens directly in the desktop app).
- **Custom certificate authorities**: On Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `onicode environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH). Onicode automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `onicode serve --tailscale-serve` or `onicode pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Connect from your tailnet

When a connected machine runs Tailscale, choose **Add environment → Tailscale** to see the
devices on its tailnet, grouped by owner, with tagged devices last. Devices running an Onicode
server that answers on its default port, 3773, are marked. On mobile, the list appears in
**Add environment** once the phone is connected to a machine on the tailnet.

Picking a server with **Tailscale sign-in** on connects right away. For any other server,
Onicode fills in its address and asks for a pairing code.

To let devices sign in without a code, open **Settings → Sharing & access** on the host and
turn on **Tailscale sign-in**. Network access must be **Tailnet only** or **LAN and tailnet**.
On mobile, open the machine under **Settings → Environments** and use the switch under
**Sharing**. For a command-line host, use either switch from a connected app, or set
`"tailnetSignIn": true` in its `settings.json` under `~/.onicode/userdata`. Onicode then
asks Tailscale who each connecting device is and signs in:

- Devices logged in to Tailscale as the same user as the host. A tagged host has no user, so
  this does not apply to it.
- Devices your tailnet policy grants the `onicode.com/cap/environment` capability.

A grant also works with Headscale 0.29 and later. For example, to let a group reach tagged
Onicode hosts read-only:

```json
"grants": [
  {
    "src": ["group:reviewers"],
    "dst": ["tag:onicode"],
    "ip": ["tcp:3773"],
    "app": { "onicode.com/cap/environment": [{ "access": "read" }] }
  }
]
```

`{ "access": "read" }` lets those devices view threads, terminals, and files. Any other value,
such as `{}`, gives the same permissions as a default pairing code. Sign-in only works when
the connection arrives over the tailnet itself; `tailscale serve`, and Tailscale running in
userspace networking mode, hide who is connecting, so those devices still need a pairing
code. Signed-in devices appear under **Authorized clients**, where you can revoke them.

### Public access

By default, Onicode is only reachable on your machine, local network, or tailnet. To let external
services or cloud apps reach specific endpoints on an environment, open **Settings → Sharing &
access** (under **Connections**) on desktop — or **Settings → Environments →** the machine on
mobile — and use the switches under **Public access**. Both switches are off by default:

- **Public webhooks** publishes `/api/hooks/…` so services on the internet, such as GitHub, can
  call the webhook addresses of [scheduled tasks](./project-settings.md#webhook-automations) and
  [workflows](./workflows.md#triggers).
- **Public agents** publishes `/mcp`, its sign-in endpoints and the one-time upload addresses its
  tools hand out, so cloud apps, such as ChatGPT and Claude, can connect as
  [outside agents](./outside-agents.md) and send files. Every app still needs your approval.

Turning either switch on starts [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) at an
address such as `https://<machine>.<tailnet>.ts.net:8443`. Turning one switch off stops its routes
immediately; turning both off removes the Funnel route. Nothing else of Onicode's API is ever
public.

Funnel needs:

- Tailscale installed, running, and logged in on the machine.
- HTTPS certificates turned on for the tailnet, under **DNS** in the Tailscale admin console.
- The `funnel` node attribute for this machine in the tailnet policy file, under **Access
  controls**. Without it Tailscale refuses, and Settings says so.
- Port 8443 free of other `tailscale serve` or `tailscale funnel` routes on the machine.
- On Linux, [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)
  for the user running Onicode (for example, `sudo tailscale set --operator=$USER`).

If public access cannot start, Settings shows why. Fix the cause; Onicode tries again every 30
seconds. There is no hosted relay: requests sent while the machine is offline or the switch is off
fail, and nothing is held for later.

A [managed policy](./managed-policy.md#clients) whose `clients` leaves out `remote` keeps public
access off. A policy with `webhookTasks: false` also blocks **Public webhooks**.

### Machines that are often offline

Onicode learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

Onicode learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). Onicode downloads its runtime to `~/.onicode/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `onicode auth session revoke <id>`.
- If you open the Onicode app on the host itself while a server started over SSH uses the host's default Onicode home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer Onicode version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: Onicode lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `ONICODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo onicode browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the Onicode server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `ONICODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Remote desktop

See and control a machine's whole screen from the desktop app or your phone,
for the moments an agent's work needs a GUI: a permission prompt, a simulator
that will not boot, an installer.

On the machine you want to reach, open the Onicode desktop app and turn on
**Settings → Sharing & access → Remote desktop → Share this screen**. macOS
asks for Screen Recording, and for Accessibility so viewers can use the mouse
and keyboard. The setting is per machine and can only be turned on from that
machine. Keep the app running there; while sharing is on, closing its window on
macOS hides it instead.

Then, from another device:

- **Desktop:** open the command palette and choose **Open remote desktop**, or
  use the screen button on the machine's row in **Settings → Environments**.
  The header has a full screen button; in full screen, hold Esc to leave.
- **Phone:** **Settings → Environments →** the machine **→ Remote desktop →
  View screen**.

On a phone the screen works like a laptop trackpad. Your finger moves the
pointer from wherever it is, and taps click at the pointer, so a small target
is easy to hit:

| Gesture                        | Result                             |
| ------------------------------ | ---------------------------------- |
| Drag with one finger           | Move the pointer                   |
| Tap                            | Click                              |
| Tap twice                      | Double-click                       |
| Tap with two fingers           | Right-click                        |
| Tap with three fingers         | Middle-click                       |
| Tap, then touch again and drag | Drag, or select                    |
| Touch and hold, then drag      | Drag, or select                    |
| Drag with two fingers          | Scroll                             |
| Pinch                          | Zoom; the view follows the pointer |

The screen opens zoomed in far enough to read, on the machine's pointer, and
coming back to a screen returns to where you were reading. The magnifier in
the toolbar switches between that and the whole screen. Opening the keyboard
does not resize the picture: it only slides up when the keyboard would cover
the pointer, and slides back when the keyboard closes.

Turn the phone sideways for a wider picture. The toolbar moves to the side,
and comes back above the keyboard while you type.

The **⋯** menu switches to **Direct touch**, where a tap clicks under your
finger, one finger moves the picture, a long press right-clicks, and a long
press followed by a drag drags, with a magnifier above your finger showing
what is under it. Two fingers scroll and pinch as before. It
also has **Paste from this device**, which pastes your phone's clipboard into
the machine, and the shortcuts a phone cannot type, such as ⌘Tab. The toolbar
opens the keyboard and has the keys a phone keyboard lacks, through F12;
⌃ ⌥ ⇧ ⌘ apply to the next key, click or drag. Press one twice to keep it held
until you press it again.

Things to know:

- The picture travels directly between the two devices, not through the
  Onicode server, so they need a route to each other: the same network or the
  same tailnet. A connection that only reaches the server through SSH
  forwarding or a public HTTPS proxy cannot open the screen.
- Anyone whose connection may use that machine's terminals can view and
  control its screen while sharing is on. **Sharing & access** lists who is
  watching and can disconnect them.
- Control works on macOS hosts. Windows and Linux hosts share their screen
  view-only for now.
- A host with several displays shows one at a time; pick it in the header on
  desktop or the toolbar on a phone.
- Shortcuts your own device reserves, such as ⌘Tab, never reach the app. On
  desktop, send them from the keyboard menu in the header.
- Text you copy on one side can be pasted on the other. A copy on the shared
  machine reaches every connected viewer; the desktop app sends its own
  clipboard when you click into the picture, and a phone sends it when you
  choose **Paste from this device**. Only text is shared, up to 64,000
  characters. If macOS on the shared machine asks before apps read the
  clipboard, **Settings → Sharing & access → Remote desktop** there says so
  and names the setting to change.
- A dropped connection, such as a phone moving from Wi-Fi to mobile data,
  reconnects by itself for up to 30 seconds. If the shared machine ends the
  session, the viewer stops and offers **Retry**.
- The shared machine's display stays awake while someone is connected.
- Sound is not sent.

## Link another environment

Link two Onicode machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `onicode environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS or Tailscale address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update Onicode on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Review comments, terminal excerpts and page annotations come along when Onicode is up to date on both machines. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update Onicode on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `onicode/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `onicode auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `onicode pair`, `onicode auth pairing create`, or `onicode auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`). Re-pair with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same Onicode home, **Open in** still works locally).

## Troubleshooting

Open **Settings → Environments**, select the machine, and choose **Details**: the first failed check names the cause. For MCP connections, see [Outside agents](./outside-agents.md).
