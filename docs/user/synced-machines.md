# Synced machines

Synced machines keeps your Onicode setup consistent across all the computers you use (such as a
laptop, a desktop workstation, and an always-on server) without any Onicode cloud service. Syncing
is optional: machines that do not join a profile keep working standalone.

Your phone does not run its own sync replica, but the mobile app syncs portable appearance and
preferences (including custom themes published from your desktop), lets you manage synced machines,
discover and connect to other machines in your profile in one tap, approve or revert incoming items,
sign providers in on a remote host, approve Bitwarden secret leases, and revoke a lost laptop from
anywhere.

## What syncs, what asks first, and what stays local

Synced machines separates safe configuration from anything that can run code or route credentials:

- **Syncs automatically:** Portable server settings (thread defaults, worktree branch naming and
  cleanup policy, pull request style, auto-settle rules, and model favorites and preferences),
  shared [instructions](./instructions.md) (**All my machines** and **This repo, all machines**),
  shared global and repository [memory](./memory.md), unified theme palettes and backgrounds across
  desktop and mobile, user keybinding rules (routed through one writable profile gateway), portable
  desktop and mobile preferences (appearance, language, chat and diff preferences, sidebar layout,
  and saved PR/issue views), and read-only visibility of scheduled tasks owned by other machines.
  Every settings row shows a scope indicator (synced, device override, or local-only) with a
  popover to reset any per-device override back to the shared profile value.
- **Syncs end-to-end encrypted (on by default for new profiles, toggleable):** Provider API keys,
  sensitive provider environment variables, Antigravity file-backed OAuth tokens, Codex and Cursor
  managed sign-ins, MCP server static secrets and OAuth grants (coordinated by a single elected
  refresher so rotating refresh tokens never collide), source control tokens, cloud speech keys,
  text generator / usage source / device host keys, and S3 relay credentials. Each credential is
  encrypted with a per-entry AES-256-GCM key wrapped individually for every active machine's X25519
  public key, bound to its destination URL/host so a redirected endpoint cannot steal a secret,
  re-encrypted on member removal so revoked machines cannot decrypt future credential updates
  (rotate any credentials that were previously synced to a lost or compromised device), and never
  written to `.oniprofile.enc` backups. Credentials belonging to items that require approval (such
  as MCP servers or custom provider environments) wait until that item is approved on the receiving
  machine.
- **Directional execution trust & approval:** Anything that can run code, change where credentials
  are sent, or inject custom CSS into the app is protected by execution review. This includes
  [skills](./skills.md), [plugins](./plugins.md), [MCP server](./tools.md) transports,
  [workflows](./workflows.md), default project scripts, provider environment variables and custom
  endpoints, custom theme CSS, [text generators](./text-generation.md), usage limit sources, device
  hosts, and relay endpoints.
  - Each receiving machine can grant **directional auto-apply trust** to specific peers in
    **Settings → Synced machines** (enabled by default for the admitting host when joining a
    profile, and toggleable per member at any time; disabled automatically when your organization's
    [managed policy](./managed-policy.md) disallows it).
  - Changes from a trusted peer auto-apply with full audit history and **one-click revert** under
    **Needs attention** on both desktop and mobile. High-impact boundary entries (secret providers,
    encrypted relays, device hosts, member changes, remote-loading custom CSS, and workflow
    `runsOn` ownership changes) always require explicit local approval regardless of trust.
  - Incoming entries that require review stay inactive under **Needs attention** until you approve
    or reject them individually or in a single **Approve all / Reject all** batch. When an approved
    item changes, the previously approved version keeps running until you approve the update.
- **Stays on one machine:** Claude CLI OS Keychain sign-ins, Zero-Exposure Bitwarden Broker keys,
  paired approvers, and leases, whether each provider is enabled on that machine, **Default
  permission mode**, host capability switches (browser, device, remote desktop, microphone,
  snapshot, and computer access), local paths and worktree directories, local instructions
  (**This machine** and **This checkout** — visible read-only to other machines with one-click
  promotion to **All my machines**), and repository `.mcp.json` trust approvals.

A few behaviors are worth knowing up front:

- **Profile → Device layering and non-destructive first join:** By default, synced preferences
  inherit cleanly from your profile. Local overrides apply only to the current device and can be
  cleared individually from any setting's scope popover or all at once via **Remove local
  overrides** in **Settings → Synced machines**. When joining a profile for the first time, any
  differing client preferences are preserved in a 24-hour review banner with one-click undo.
  Privacy-sensitive telemetry (`Error reporting`) always follows a **most-private-wins** rule:
  turning it off on any device syncs the saved setting everywhere (other running desktop apps apply
  the change on restart).
- **Fleet alignment & readiness:** **Settings → Synced machines** displays each machine's live
  transport link (direct peer, relay, or offline), sync alignment summary, and per-host provider
  readiness so you can spot drift or missing local sign-ins at a glance.
- **Workflows:** Synced workflows support an optional `runsOn` host assignment so triggers run on
  only one designated machine and stay disabled on other hosts, preventing duplicate runs.
- **Scheduled tasks:** Each scheduled task stays owned by one machine so it runs in only one place.
  Other machines show it read-only, and you can move ownership to another machine when needed.

## Create a profile and add machines

1. Open **Settings → Synced machines** on a connected environment (desktop or mobile) and create a
   sync profile.
2. Connect the new machine in the same desktop or mobile app, then add it to the profile from
   **Settings → Synced machines**. Your app coordinates the join directly between the two servers,
   with no manual pairing code to copy.
3. Once a machine is part of your profile, other desktop and mobile clients connected to any member
   automatically discover it under **Settings → Connections** and can connect in one click using a
   short-lived signed session voucher (with pairing fallback if needed).

Machines on the same local network or Tailscale tailnet maintain persistent live sync sessions for
sub-second updates. Machines you reach only over SSH sync through your desktop app while both are
connected, even when desktop runs without a local server.

## Sync offline machines with an Encrypted Relay

If your machines are rarely online at the same time (for example, two laptops), configure an
optional **Encrypted Relay** in **Settings → Synced machines** using storage you already own:

- **Folder relay:** Point each machine at a synced folder such as iCloud Drive, Syncthing, Dropbox,
  or a mounted network share. The folder path stays local to each machine.
- **S3-compatible relay:** Point the profile at an S3-compatible bucket (such as Cloudflare R2,
  Amazon S3, Backblaze B2, MinIO, or Garage). Public endpoints must use HTTPS; private LAN and
  Tailscale hosts may use HTTP.

Every update and bundle is encrypted end-to-end before leaving each machine. The storage provider
cannot read or forge your configuration. When **Sync credentials** is enabled, S3 relay credentials
also sync peer-to-peer (encrypted per active member) so newly joined machines do not need to
re-enter S3 keys manually.

## Encrypted backups (`.oniprofile.enc`)

You can export a passphrase-encrypted `.oniprofile.enc` snapshot from **Settings → Synced
machines** or the command palette. Backups include your active synced settings, instructions,
memory, and shared bundles; they never include raw secrets, provider sign-ins, machine keys, or
local approvals.

Restoring a `.oniprofile.enc` file creates a fresh profile from the backed-up state. Any items that
can run code or route credentials start pending local approval on the restored machine.

## Sticky repository bindings

Shared repository settings, shared repository memory, and **This repo, all machines** instructions
follow a checkout through an explicit **repository binding** instead of blindly trusting whatever
Git remote URL a folder reports.

- Repositories cloned through Onicode, worktrees of an already bound checkout, and projects that
  existed before you joined a profile bind automatically.
- When you add an unfamiliar local folder whose remote matches a synced repository, Onicode asks
  whether to apply the synced repository settings or keep that checkout isolated.
- Changing a folder's Git remote URL later never silently rebinds it. Onicode asks before switching
  bindings, and you can bind, rebind, or unlink any checkout at any time in **Settings → Synced
  machines**.

## Remove a machine or revoke a lost laptop

To remove a machine (or respond to a lost or stolen laptop), open **Settings → Synced machines** on
any remaining machine or from your phone and remove it from the profile:

- If the removed machine previously admitted other machines to the profile, choose which of those
  machines to keep and which to revoke.
- By default, removal also offers to **roll back recent auto-applied executable entries** authored
  by the removed machine and revokes any directional auto-apply trust previously granted to it.
- Removing a machine signs out its sessions and peer links across your connected servers, rotates
  relay encryption keys so future updates cannot be read by it, and displays a checklist of static
  tokens that were synced to the removed machine so you know which keys to rotate.
- If you use an Encrypted Relay, also rotate the S3 credentials (or revoke the lost device's access
  to the shared folder) so the lost device cannot delete or disrupt stored relay objects. Revoke any
  Bitwarden broker approvers/leases and rotate provider sign-ins that were active on the lost machine
  as well.

To stop syncing a healthy machine without removing it from the fleet's history or wiping its setup,
use **Leave profile**. That machine keeps its effective settings as a standalone setup and stops
syncing future changes.
