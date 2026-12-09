# Secrets

Onicode can read credentials from a secret provider, so the credential stays in your password
manager and Onicode saves only a reference to it. Agents can also ask you for a secret in a
private card instead of in the chat.

## Secret providers

Onicode supports **1Password** and **Bitwarden**. The matching CLI runs on the machine that hosts
the Onicode server; when you use Onicode on another machine or from your phone, that is the remote
host, not the device in front of you.

If you use [Synced machines](./synced-machines.md), secret provider definitions can sync across
your machines (with local approval on each receiving machine), while sign-ins, API keys, and
unlocked sessions always stay local to each host.

### 1Password

Onicode reads 1Password secrets with the
[1Password CLI](https://developer.1password.com/docs/cli/) (`op`), so `op` must be installed and
signed in on the server host.

A desktop sign-in asks for approval on that machine, which a remote user cannot answer. On a remote
or headless server, sign `op` in with a [service account](./secrets-1password-service-account.md) or a
[Connect server](./secrets-1password-connect.md) instead.

To add one, open **Settings → Secrets**, select **Add provider**, choose **1Password**, and enter a
name and the 1Password account: the shorthand, sign-in address (without `https://`), or ID that
`op account list` shows.

### Bitwarden

Onicode reads Bitwarden secrets with the [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`),
so `bw` must be installed on the server host. Each Bitwarden provider runs in its own isolated
app-data directory so Onicode never interferes with or invalidates a `bw` session you use in your
terminal.

To set up Bitwarden:

1. Open **Settings → Secrets**, select **Add provider**, and choose **Bitwarden**. Leave the server
   URL blank for official Bitwarden cloud, or enter your self-hosted Bitwarden or Vaultwarden URL.
2. Sign in with your Bitwarden personal API key (**Client ID** and **Client secret**). Those
   credentials go straight to the server and are never synced.
3. Unlock the vault with your master password. Your master password is never saved, and the
   unlocked session lives only in server memory until you lock it or the server stops.

Signing in to Bitwarden with an API key (`authenticate`) and unlocking it with a master password
(`unlock`) remotely from desktop or mobile both work only over localhost, real TLS
(`https://`/`wss://`), an SSH tunnel, or a verified Tailscale connection. Plaintext `http://` and
`ws://` LAN connections, raw CGNAT addresses (`100.64.0.0/10`) without a verified Tailscale route,
and spoofed proxy headers are refused.

While a Bitwarden vault is unlocked in server memory on a host, full-access agents and other
processes running as your OS user on that host can trigger reads through the unlocked provider.
Lock the vault in **Settings → Secrets** when you no longer need it unlocked.

## Use a secret reference

Credential fields across Settings support secret references, including provider environment
variables and credentials, [MCP servers](./tools.md) (environment variables, headers, and OAuth
client secrets), [plugins](./plugins.md) (secret configuration fields),
[issue trackers](./source-control.md), source control tokens, text generators, usage limit keys,
cloud speech credentials, and device host tokens.

Pick **Value** next to a field to save the credential itself, or pick a secret provider and enter a
reference:

- **1Password:** `op://vault/item/field` (use **Copy Secret Reference** in 1Password).
- **Bitwarden:** `bw://<item-uuid>/<field>`, where `<field>` is `password`, `username`, `notes`, or
  `field:<name>` for a custom field (TOTP codes are not exposed). Using the item UUID keeps the
  reference valid if you rename the item.

Select the check button next to a reference to read it now. If it reads, features using it pick up
the new value. Onicode reads secrets when it needs them, such as when a provider or MCP server
starts; update the credential in 1Password or Bitwarden and refresh to use the new value.

## When a secret cannot be read

If 1Password or Bitwarden is locked or signed out, the provider or feature that needs the secret
shows an error naming the secret provider. Unlock 1Password on the server's machine (or unlock
Bitwarden in **Settings → Secrets**), then refresh in **Settings → Providers**. Onicode never
replaces a saved credential it cannot read with another login.

## Remove a secret provider

When you remove a secret provider in **Settings → Secrets**, Onicode lists the fields that read
from it. Removing it clears those fields, so set them again before you need them. Your vault in
1Password or Bitwarden is not touched.

## When an agent asks for a secret

An agent that needs a token or password shows a secret request card in the thread instead of asking
you to paste it into the chat. Type or paste the value and select **Save securely**, or select
**Decline**. You can answer from desktop or mobile. A login can come as one card with a field for
each value, such as an email and a password. The eye button shows what you typed in a masked field.

On your phone, a password manager can fill the card, so nothing is copied or pasted. On iOS, tap
**Passwords** above the keyboard to fill a saved password. On iOS 18 and later you can also touch
and hold the field and choose **AutoFill → Passwords**: a password manager that supports it, such
as Bitwarden, then lets you pick any field of any item, such as a custom field, a note, or an SSH
key. On Android, pick the suggestion your password manager shows for the field. A masked field takes
a login's password and an unmasked one, such as an email, its username, so keep a token you want
to fill this way as a login's password. The password manager unlocks with Face ID or your
fingerprint as it always does.

A desktop field cannot be filled that way. When your phone gets Onicode notifications, the desktop
card says the request is on your phone too: answer it there and the desktop card closes.

The card names the project and the machine the value goes to. That line comes from Onicode, while
the title and the reason are the agent's words, so check where the value goes before you answer.

If the environment has a secret provider, a card that asks for one value also lets you pick it and
enter a reference instead of the value. A card with several fields takes typed values only.
Answering with a reference needs permission to manage providers, as saving a reference in Settings
does; a session without it sees only the value field. Onicode reads the secret once, when you
answer. If the secret provider is locked, the card says so and the request stays open: unlock it
and try again, or enter the value.

The value never appears in the conversation. It goes into a private file, one per field, that the
agent's commands can read for about 24 hours, and the card says so.
