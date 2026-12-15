# Secrets

Onicode protects credentials in two ways: the **Zero-Exposure Bitwarden Broker** lets agents make
authenticated API, CLI, and SSH calls without ever seeing the underlying secret, and private
**secret request cards** let you hand a one-off credential to an agent without pasting it into chat.

## Zero-Exposure Bitwarden Broker

The zero-exposure broker ships enabled by default on **macOS** and **Linux (glibc)** hosts. It pairs
your Bitwarden or Vaultwarden account with a hardware-backed approver — **Onicode Approver** (Touch
ID / Secure Enclave on macOS) or the **Onicode mobile app** (Face ID, Touch ID, or Android
biometrics) — so vault decryption and grant signing stay off the agent's path.

### How it works

1. **Zero-exposure grants:** When an agent asks for a credential via a Bitwarden lease, your
   approver displays the exact item, fields, target hosts, and lifetime signed by the broker
   (**What You See Is What You Sign**) and seals the secret directly to the broker's ephemeral HPKE
   key after biometric approval.
2. **Host-pinned injection & response scrubbing:** The broker injects the credential only into
   requests targeting the approved hosts (via `oni.secrets.fetch`, sealed proxy, or pinned SSH
   agent) and scrubs matching secret material from responses and logs. Plaintext never enters the
   agent context, thread transcript, or environment.
3. **Managed vs. Isolated mode:**
   - **Managed mode (default):** Starts automatically with `onicode-server` as your OS user. It
     isolates secrets from agent prompts, thread transcripts, and cross-thread leaks with zero
     extra setup.
   - **Isolated mode (optional hardening):** Runs the broker under a dedicated OS user
     (`sudo onicode-broker install --client-uid $(id -u)`), so even a full-access shell on the host
     cannot read broker memory or sealed state. Pairing confirmation in Isolated mode uses a
     6-digit Short Authentication String (SAS) verified on the approver.

### Set up Bitwarden

Open **Settings → Secrets** on desktop (or **Settings → Agents → Secrets** on mobile):

1. **Pair an approver:** Pair this Mac's `Onicode Approver` (Touch ID) or your paired phone
   (Face ID / Touch ID / Android biometrics) with the environment's broker.
2. **Sync your Bitwarden vault:** Sign in to official Bitwarden cloud or enter your self-hosted
   Bitwarden / Vaultwarden server URL.
   - On **mobile**, vault sync runs directly on your phone inside the native vault core; your
     Bitwarden credentials never pass through `onicode-server`.
   - On **macOS desktop**, syncing the local approver requires a secure local connection
     (`localhost`, HTTPS/WSS, an SSH tunnel, or verified Tailscale; plaintext non-loopback `http://`
     and `ws://`, raw CGNAT ranges, and spoofed proxy headers are refused). Your master password is
     never written to disk.
3. **Manage leases and overnight passes:** Active leases, deferred requests, overnight passes, and
   morning activity digests can be reviewed or revoked at any time from **Settings → Secrets** on
   desktop or mobile.

> **Host support:** The native broker runs on macOS and Linux (glibc). Windows and musl Linux hosts
> do not run the broker; Settings shows a notice there and direct stored credentials plus private
> secret request cards remain available.

### Migrating from earlier secret providers

Earlier versions of Onicode supported 1Password (`op://`) and Bitwarden CLI (`bw://`) secret
references in Settings. Those legacy integrations have been removed in favor of the open-source
Zero-Exposure Bitwarden Broker. On upgrade, Onicode preserves your settings, threads, and database,
and fails closed on any retired secret reference by clearing the legacy reference and disabling the
affected provider instance, MCP server, or text generator until you reconfigure it.

## When an agent asks for a secret

An agent that needs a token or password shows a secret request card in the thread instead of asking
you to paste it into the chat.

- **Bitwarden lease cards:** When the broker is paired, the agent can request a zero-exposure lease
  scoped to specific target hosts and lifetime (`once`, `thread`, `standing`, or `overnight_pass`).
  Verify the broker-signed preview and approve with biometrics on your Mac or phone, or decline.
- **Direct value cards:** For one-off credentials, type or paste the value and select **Save
  securely**, or select **Decline**. You can answer from desktop or mobile. A login can come as
  one card with a field for each value, such as an email and a password. The eye button shows what
  you typed in a masked field.

On your phone, a password manager can fill a direct value card, so nothing is copied or pasted. On
iOS, tap **Passwords** above the keyboard to fill a saved password. On iOS 18 and later you can
also touch and hold the field and choose **AutoFill → Passwords**: a password manager that supports
it, such as Bitwarden, then lets you pick any field of any item, such as a custom field, a note, or
an SSH key. On Android, pick the suggestion your password manager shows for the field. A masked
field takes a login's password and an unmasked one, such as an email, its username, so keep a token
you want to fill this way as a login's password. The password manager unlocks with Face ID or your
fingerprint as it always does.

A desktop field cannot be filled that way. When your phone gets Onicode notifications, the desktop
card says the request is on your phone too: answer it there and the desktop card closes.

The card names the project and the machine the value goes to. That line comes from Onicode, while
the title and the reason are the agent's words, so check where the value goes before you answer.

For direct value cards, the value never appears in the conversation. It goes into a private file,
one per field, that the agent's commands can read for about 24 hours, and the card says so.
