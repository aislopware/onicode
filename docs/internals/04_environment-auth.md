# Environment authentication

The environment issues its own sessions and enforces their capabilities. See
[SECURITY.md](../../SECURITY.md) for the overall threat model.

## Scoped sessions and delegation

- **Narrowing only.** Pairing delegates a set of scopes. Exchanging a bootstrap credential can
  narrow a grant, never widen it. Creating another pairing link requires both `access:write` and
  every scope being delegated. Client labels and device metadata have no authorization role.
- **`access:write` hands out what the session holds and revokes anything.** Every route that
  returns a credential to the caller requires `access:write` and every scope that credential
  carries: a pairing link and a link code from a linked environment.
  Revoking is not capped by the caller's scopes.
- **Why the default grant includes access management.** `terminal:operate` and
  `orchestration:operate` already grant OS-user execution (which can invoke `onicode auth session issue`),
  so withholding access management from the default grant would not be a real boundary. Narrower
  clients receive explicit scopes.
- **No recoverable secrets in read models.** Only the creation response returns a raw pairing
  credential; access listings expose metadata only.
- **Bearer sessions.** Every session is a bearer token. A [peer link](./05_remote.md#peer-links)'s
  session renews on use: its token is never reissued, so the session row alone holds the deadline,
  moved 30 days out at most once a day. Only an unexpired, unrevoked row moves, so an idle link
  still ends and a revoke is final. Outside-agent and thread CLI sessions never renew.
- **Desktop bootstrap replaces earlier sessions.** Desktop restarts forget the previous local
  token, so its reusable bootstrap grant revokes earlier sessions for the same subject in the same
  [transaction](../../apps/server/src/persistence/AuthSessions.ts) that inserts the new one; a failed
  replacement leaves the old credential usable. Pairing sessions do not follow this rule.
- **WebSocket tickets and per-RPC authorization.** Clients mint short-lived tickets over
  authenticated HTTP so long-lived tokens never appear in socket URLs. A ticket names the route it
  opens: the RPC socket (`rpc`), the media routes (`media`: device hub, preview stream), or the
  blind sync bridge (`profile-pipe`: `/profile-sync/pipe`). Clients that predate route-named
  tickets mint ones that open `rpc` or `media`, so the server keeps accepting those there;
  `profile-pipe` always requires an explicit `profile-pipe` ticket and `access:write` on both
  bridged servers ([`EnvironmentAuth.ts`](../../apps/server/src/auth/EnvironmentAuth.ts),
  [`ProfileTransport.ts`](../../apps/server/src/profileSync/ProfileTransport.ts)).
  A successful handshake grants no extra authority: every RPC declares and checks its required
  scope in [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts).
- **Secret references need `providers:manage`.** A request that names a secret for the server to
  read needs `providers:manage` on top of its method's scope, whether the reference is saved in
  settings or used once, as in a secret request answered with a reference. Typed values need only
  the method's scope. Clients hide the secret provider picker from sessions without it.
- **Approving an instructions or plugin card needs `providers:manage`.** Accepting one writes what
  that scope guards. `RpcAuthorization` enforces it: clients answer every card through the same
  unguarded runtime-request command, so they only turn Approve off through the same
  `approvesProvidersManageCard` rule. Declining stays open to any session.
- **Project scripts need `orchestration:operate`.** The host runs a saved project script itself,
  on worktree creation and on settle, so saving one needs `orchestration:operate` on top of
  `settings:write`, whether it arrives in a settings patch or a project update.
- **Sync approval scopes follow the resource they activate.** Approving a synced Class B entry via
  `profileSync.approve` requires the scopes that own that namespace rather than a single flat sync
  grant ([`profileSync.ts`](../../packages/contracts/src/profileSync.ts),
  [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts)): workflows require
  `terminal:operate` + `providers:manage`, default project scripts and schedules require
  `orchestration:operate` + `settings:write`, and other Class B namespaces (skills, plugins, MCP
  transports, provider execution config, custom theme CSS, relays, and remote endpoints) require
  `providers:manage` + `settings:write`. Sync administration and membership mutations require
  `access:write`, `settings:write`, and `providers:manage`.
- **Backward-compatible scope evolution.** Token exchange intersects requested scopes with the
  pairing grant, dropping retired/unknown names and failing before consuming a link if none remain.
  Stored grants are never expanded when scopes split. Auth responses preserve legacy `scopes`
  alongside exact `permissions`, and permission errors keep a legacy `requiredScope` beside the
  exact `requiredPermission`, so older clients and servers stay compatible. Unknown response
  permissions are ignored; grant inputs stay strict.

## Non-standard principals

- **`/mcp` admits outside agents, peer links, and `onicode thread`.** Outside agents (subject
  `outside-agent`) and peer links (`mcp-client`, carrying a signed `peerLink` claim) sign in
  through [`McpOAuth`](../../apps/server/src/auth/McpOAuth.ts); outside agents may also use static
  bearer tokens. Client registration is stateless (HMAC-signed `client_id`) so unauthenticated
  callers cannot grow server state. Legacy `mcp-client` sessions without the signed `peerLink`
  claim stay rejected. `onicode thread` gets a short-lived `thread-cli` session from the running
  server. On public requests ([`IsPublicRequest`](../../apps/server/src/publicAccess/publicRequest.ts)),
  [`McpHttpServer`](../../apps/server/src/mcp/McpHttpServer.ts) skips internal provider thread
  tokens so only signed-in outside-agent credentials work over Funnel.
- **Grants are read-only or a runtime-mode ceiling, not raw scopes.** Every MCP tool must statically
  declare its access level in [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts).
  Every other HTTP and WebSocket route rejects `outside-agent`, `mcp-client`, and `thread-cli`
  subjects, except the read-only thread routes in
  [`linkThreadHttp`](../../apps/server/src/peer/linkThreadHttp.ts) and client pairing, both
  restricted to peer links. Inside MCP the credential sets the limits and tool parameters only pick
  targets ([`threadAccess`](../../apps/server/src/mcp/threadAccess.ts)).
- **In-app approval and static agent tokens cannot widen authority.** Answering a pending sign-in
  or issuing a static agent token requires `access:write`, intersects the requested access level
  with the approving session's scopes, and checks managed policy server-side in
  [`McpOAuth`](../../apps/server/src/auth/McpOAuth.ts). Single-use agent approval codes
  (`mcp-approval:agent:<level>`) are purpose-bound, hidden from normal pairing listings, and
  enforce the same narrowing and policy checks at mint time.
- **The OAuth consent page is the only browser page the server serves.**
  [`mcpOAuthHtml.ts`](../../apps/server/src/auth/mcpOAuthHtml.ts) serves static HTML with
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'`,
  no scripts, and `<meta http-equiv="refresh">` polling while waiting for in-app approval. Code
  submissions redirect back to the consent page before redirecting off-origin to the client's
  callback.
- **Thread-only tools refuse outside callers in handlers.** Tools that act as a calling thread
  (`request_secret`, `delegate_task`) are hidden from these callers, but hiding is only discovery:
  handlers still refuse with `thread_credential_required`.
- **Only the broadest mode drives workflows.** A workflow run picks its own modes, so only a caller
  at the broadest mode a thread may run in here (full access, or an administrator's ceiling below
  it) can start or change runs, change what workflows store, or read webhook paths. Narrower
  callers can still read runs.
- **A project's worktree layout commands run only as a person approved them.** The commands come
  from the project folder's `onicode.json` and run as the server's OS user, so each runs only after a
  client session holding `terminal:operate` approved its exact text for that project.
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) is the only place they run and
  checks the approval, managed policy, and who asked at every run. Recording an approval is a
  client RPC only: `onicode/no-layout-command-approval-writes` keeps the write side out of every
  other module, MCP tools included. For an agent's own worktree request, a thread below Full access
  gets neither these commands nor the project's setup script, approved or not. The asking thread's
  modes are read when each is about to run, a thread recorded above the administrator's
  `maxRuntimeMode` is not in Full access, and neither is an asking thread that can no longer be
  read. A command that waited for another one's turn is checked again, who asked, file and
  approval, before it starts; one refused then ran nothing, so the project's `remove` does not run
  for it either.
- **A repository's push hooks run for an agent below Full access only as a person approved
  them.** `pull_request_create` pushes as the server's OS user, and Git would run the checkout's
  `pre-push` and `reference-transaction` hooks, which the agent may have written. By the rule
  above for who is in Full access, a thread below it gets every Git command of that call with
  hooks off (`GitVcsDriver.RepositoryHooks`), except the push itself once a person approved the
  hooks by a digest of their contents. Hooks are the files in the hooks directory and the ones
  Git's configuration defines (`hook.<name>.command` with `hook.<name>.event`, which Git 2.54 and
  later run, read from every configuration file Git reads and whatever those include). Off means
  `-c core.hooksPath=/dev/null` on the command line, which every supported Git honors, and
  `hook.<name>.enabled=false` for each configured hook. The driver reads the hooks again as its
  last step before starting that push. If they are not the approved ones, nothing is pushed and
  the person is asked about the hooks as they are now; if none is left to run, the push goes ahead
  with hooks off and no request. A hook file or a setting that cannot be read (anything but a
  missing file) fails the push: unknown never counts as no hook.
  The approved push gets a hooks directory of its own for as long as it runs, made under
  `push-hooks` in the server's state directory (outside every checkout, and not the system temp
  directory), holding one launcher per approved hook that starts the hook by its own path (so
  husky's `$0`-relative lookups still work); a file that appears among the repository's hooks
  during the push is not run, and every configured hook but the approved ones is disabled. Git
  skips a hook file it may not execute and pushes without it, so before Git starts the driver
  writes one more script there the same way and runs it. Unless that script ran and exited 0
  (the directory is on a `noexec` mount, the run was refused, or it did not end in time), nothing
  is pushed and the tool says the hooks could not be started. That is checked for the launchers
  only: a hook the launcher cannot start in turn fails the push in Git, as any failing hook does.
  Windows has no such permission and is not checked. The digest covers what it names and no more: each configured
  hook's name, command and the points of the push that start it, each hook file Git starts and, where that file is the shim husky 9
  and Vite+ install (`. "$(dirname "$0")/h"`), the runner `h` beside it and the script of the
  hook's name one directory up, such as `.husky/pre-push`. A named file edited after that last
  read and before Git starts it runs as edited, as does a configured hook added in that time.
  Only hooks are limited: other programs Git's configuration can name for a push, such as
  `core.sshCommand`, a credential helper or a remote helper, run as configured.
  The tool asks by MCP elicitation
  ([`McpClientInput`](../../apps/server/src/mcp/McpClientInput.ts)): a sessionless client is
  answered with the request and calls the tool again with the reply, so a handler that asks must
  be safe to run from the start twice. It reads that reply before any push
  (`McpClientInput.answered`): a decline pushes nothing, whatever the hooks are by then. A call
  asks at most three times; the request's state carries the count, so it holds across a
  sessionless client's calls. A client that cannot be asked gets the push with hooks off.
  The Claude and Codex adapters never answer a request Onicode's own tool made, whatever the
  turn's runtime mode and whatever was allowed for the session: it always reaches the person.
  In those threads the approval is the person's answer in the app, not the client's reply. The
  request is kept with the thread's MCP session under an id of its own and the state it was
  asked for; the adapter, which receives the person's pending-request response, leaves the
  answer with the thread's requests that ask that message; and the tool pushes only when the
  request the reply names (by the id in its state) holds an approval for that state. That reads
  the request once and ends it. A reply of "accept" for a request the person did not approve,
  or one that is gone because the server restarted or the thread's session was replaced, pushes
  nothing: the tool fails saying Onicode has no approval from the person, and the next call
  asks again. A decline or cancel in the reply pushes nothing whatever the app recorded.
  For a client Onicode shows no request for (an outside MCP client that declared elicitation,
  or a provider whose adapter does not pass on the person's answer), the client's reply is all
  there is and is taken as the person's answer.
  What those files go on to run, such as a package script or a file they source, is not part of
  the digest, so an approval is for the named files and not for everything the push executes.
- **Peer-link client pairing.** Only a full-access peer link may mint a one-time client pairing on
  the linked environment (its agents can already run `onicode auth pairing create`). The linked side
  enforces this itself, and the operation stays a human-triggered RPC/HTTP route rather than an MCP
  tool. The same route mints a code that links another environment at a chosen access level, and
  the linking side's RPC requires the caller to hold that level's scopes.
- **The issuer comes from the request.** The issuer URL uses `Host` and `X-Forwarded-Proto`, so one
  server answers over loopback, the LAN, Tailscale Serve, and Tailscale Funnel (where the public
  listener rewrites both headers to the Funnel origin). A proxy that rewrites `Host` or drops the
  protocol header breaks OAuth.
- **Tailnet identity counts only on a direct tailnet socket.**
  [TailnetAccess](../../apps/server/src/tailnet/TailnetAccess.ts) signs a device in by asking
  `tailscale whois` about the socket peer, trusted only when both ends are tailnet addresses.
  Loopback (`tailscale serve`, userspace tailscaled, local processes) is refused. Never take the
  peer from `X-Forwarded-For` or another header. A tagged host admits only devices an ACL grant
  gives `onicode.com/cap/environment`; sessions use subject `tailnet:<nodeId>` and are revoked with
  the other remote sessions when a managed policy keeps clients local.
- **`profile-replica` authenticates `/profile-sync` via mutual SIGMA-I only.** Replicas prove
  membership with `Ed25519`/`X25519` keys bound to `profile_id` and both `member_id`s
  ([`ProfileCrypto.ts`](../../apps/server/src/profileSync/ProfileCrypto.ts),
  [`ProfileTransport.ts`](../../apps/server/src/profileSync/ProfileTransport.ts)). `/profile-sync`
  rejects RPC tokens, peer links, Tailscale Funnel requests, and loopback trust, and a
  `profile-replica` identity has no access to any other route.
- **`profile-pipe` forwards ciphertext without sharing credentials.** When desktop bridges two
  same-profile servers through `/profile-sync/pipe`
  ([`DesktopProfilePipe.ts`](../../apps/desktop/src/profileSync/DesktopProfilePipe.ts))—either when
  `localEnvironmentEnabled` is off and the two servers are not already directly connected, or when
  two same-profile servers cannot reach each other directly—it enforces managed policy fail-closed
  (denying pipes when a policy file is unreadable or corrupt), mints a `profile-pipe` WebSocket
  ticket on each side (`access:write` required on both, cross-checking `peerMemberId`), and relays
  opaque binary frames. Neither server receives the other's credentials, desktop never sees
  plaintext or member keys, and mismatched profiles fail SIGMA-I verification on the first handshake
  frame.
- **Sync administration and approvals are excluded from MCP and Code Mode.** Agent surfaces
  ([`codeModeOps.ts`](../../apps/server/src/codeMode/codeModeOps.ts),
  [`mcp/toolkits/sync/handlers.ts`](../../apps/server/src/mcp/toolkits/sync/handlers.ts)) expose
  only read-only status/inspection and triggering reconciliation (`oni.sync.*`). Approving Class B
  items, trusting skill origins, admitting or removing members, configuring relays, and exporting
  backups stay client-RPC-only so agents cannot self-approve synced code execution or rewrite
  fleet membership.

### Desktop frontend selection

The [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) authorizes code and future edits to run with the desktop bridge and the existing app origin. Keep this decision outside renderer IPC, synced settings, deep links and agent tools. The desktop preference pins a canonical build folder or a development server origin and worktree public key. A URL alone cannot establish which checkout now owns a port.

The [Vite plugin](../../apps/web/vite/desktopFrontend.ts) keeps its signing key outside the served tree. The [desktop proxy](../../apps/desktop/src/electron/FrontendServer.ts) verifies fresh proofs for the connection and assets before serving them on the desktop origin. Vite hot reload notifications use the normal WebSocket, so use a trusted network. After a disconnect, the desktop keeps the override and reconnects only to the same pinned key. Once it installs the new instance, new requests reject the old one; per-request challenges already stop replayed proofs. The renderer can check whether an override is active and restore the bundled frontend. Only the native picker can select a new source.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory,
or a folder a worktree links in from outside it). Writes stay inside the workspace root, symlinks
included; see [`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, with one exception: the URL of an HTML page opened from a workspace
also serves the files that page loads (styles, scripts, images, media, fonts and other pages) from
the page's own folder and the folders below it. It serves no hidden file, and no file that a link
in that folder points to outside it. Because `filesystem:read` is checked only at mint time, an
issued URL remains valid until it expires even if the session or grant is revoked.

Host videos can change in place, so their [HTTP responses](../../apps/server/src/http.ts) omit cache
validators: file metadata cannot prove byte identity for `If-Range`, and weak validators would turn
native-player seeks into full downloads.
