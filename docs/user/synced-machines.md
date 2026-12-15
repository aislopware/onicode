# Synced machines

Synced machines keeps your Onicode setup consistent across all the computers you use (such as a
laptop, a desktop workstation, and an always-on server) without any Onicode cloud service. Syncing
is optional: machines that do not join a profile keep working standalone.

Your phone does not run its own sync replica, but the mobile app lets you manage synced machines,
approve incoming items, sign providers in on a remote host, approve Bitwarden secret leases, and revoke a lost
laptop from anywhere.

## What syncs, what asks first, and what stays local

Synced machines separates safe configuration from anything that can run code or route credentials:

- **Syncs automatically:** Portable server settings (thread defaults, worktree branch naming, pull
  request style, auto-settle rules, and model favorites and preferences), shared
  [instructions](./instructions.md) (**All my machines** and **This repo, all machines**), shared
  global and repository [memory](./memory.md), theme palettes and backgrounds, user keybinding
  rules, portable desktop preferences, and read-only visibility of scheduled tasks owned by other
  machines.
- **Syncs end-to-end encrypted (on by default for new profiles, toggleable):** Provider API keys,
  sensitive provider environment variables, Antigravity file-backed OAuth tokens, Codex and Cursor
  managed sign-ins, MCP server static secrets and OAuth grants, source control tokens, cloud speech
  keys, text generator / usage source / device host keys, and S3 relay credentials. Each credential
  is encrypted with a per-entry AES-256-GCM key wrapped individually for every active machine's
  X25519 public key, bound to its destination URL/host so a redirected endpoint cannot steal a
  secret, re-encrypted on member removal so revoked machines cannot decrypt future credential
  updates (rotate any credentials that were previously synced to a lost or compromised device), and
  never written to `.oniprofile.enc` backups. Credentials belonging to items that require approval
  (such as MCP servers or custom provider environments) wait until that item is approved on the
  receiving machine.
- **Asks for approval on each machine:** Anything that can run code, change where credentials are
  sent, or inject custom CSS into the app. This includes [skills](./skills.md),
  [plugins](./plugins.md), [MCP server](./tools.md) transports, [workflows](./workflows.md),
  default project scripts, provider environment variables and custom endpoints, custom theme CSS,
  [text generators](./text-generation.md), usage limit sources, device hosts, and relay endpoints.
  Incoming items stay inactive and appear under **Needs attention** on each receiving machine until
  you review and approve them locally. When an approved item changes, the previously approved
  version keeps running until you approve the update.
- **Stays on one machine:** Claude CLI OS Keychain sign-ins, Zero-Exposure Bitwarden Broker keys,
  paired approvers, and leases, whether each provider is enabled on that machine, **Default permission
  mode**, host capability switches (browser, device, and computer access), local paths and worktree
  directories, local instructions (**This machine** and **This checkout**), repository `.mcp.json`
  trust approvals, and mobile app preferences.

A few behaviors are worth knowing up front:

- **One shared profile, no confusing per-machine copies:** By default, when a machine joins a sync
  profile it adopts the shared profile cleanly and drops its separate per-machine overrides, so all
  synced machines appear together under one profile in Settings instead of separate per-machine
  entries. If you ever opt in to a machine-specific override, you can clear it individually or use
  **Remove local overrides** in **Settings → Synced machines** to restore full shared-profile
  inheritance in one click. Turning a provider, skill, or MCP server off on a specific machine
  cannot be undone by a shared repository setting.
- **Auto-updating skills:** Every skill requires manual approval the first time it arrives on a
  machine. On later updates to a skill you already approved, you can opt in locally on that machine
  to trust future updates from the originating machine automatically (unless your organization's
  [managed policy](./managed-policy.md) disables it). Auto-accepted skill history with diff
  summaries, one-click revoke, and rollback stays available under **Needs attention** on both
  desktop and mobile even when no pending approvals remain.
- **Workflows:** Approving a synced workflow installs its definition on the receiving machine with
  its triggers turned off, so schedules and webhooks never fire twice unless you turn them on
  there.
- **Scheduled tasks:** Each scheduled task stays owned by one machine so it runs in only one place.
  Other machines show it read-only, and you can move ownership to another machine when needed.

## Create a profile and add machines

1. Open **Settings → Synced machines** on a connected environment (desktop or mobile) and create a
   sync profile.
2. Connect the new machine in the same desktop or mobile app, then add it to the profile from
   **Settings → Synced machines**. Your app coordinates the join directly between the two servers,
   with no manual pairing code to copy.

Machines on the same local network or Tailscale tailnet sync directly with each other. Machines you
reach only over SSH sync through your desktop app while both are connected, even when desktop runs
without a local server.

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
- Removing a machine signs out its sessions and peer links across your connected servers and
  rotates relay encryption keys so future updates cannot be read by it.
- If you use an Encrypted Relay, also rotate the S3 credentials (or revoke the lost device's access
  to the shared folder) so the lost device cannot delete or disrupt stored relay objects. Revoke any
  Bitwarden broker approvers/leases and rotate provider sign-ins that were active on the lost machine
  as well.

To stop syncing a healthy machine without removing it from the fleet's history or wiping its setup,
use **Leave profile**. That machine keeps its effective settings as a standalone setup and stops
syncing future changes.
