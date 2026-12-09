# Architecture

Onicode keeps execution in the environment that owns the workspace. Desktop and mobile clients
control it over authenticated RPC. A remote client must never substitute its own filesystem,
provider credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across desktop and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Providers (`packages/provider-*`).** Provider-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never provider names. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
For standalone environments, **All environments** is an explicit bulk edit of currently connected
servers, not a durable global default. When environments join a sync profile, shared settings,
instructions, and repository defaults replicate through the profile ledger below while per-machine
and per-checkout overrides stay local to each server.

## Cross-environment sync

Profile sync is opt-in and stores its replicated state in `<userdata>/profile.sqlite`, separate
from `<userdata>/statev2.sqlite` ([`ProfileLedger.ts`](../../apps/server/src/profileSync/ProfileLedger.ts)):

- **Why a separate database.** Standalone hosts pay zero storage or CPU cost, small replicated
  configuration and memory stay decoupled from multi-gigabyte thread transcripts, local ledger
  authoring can commit with `PRAGMA synchronous = FULL` (preventing sequence reuse across power
  loss) without slowing orchestration writes, and dev snapshots in
  [`migrate-dev-db.ts`](../../apps/server/scripts/migrate-dev-db.ts) drop `profile.sqlite` and
  profile keys so development instances never impersonate live replicas.
- **Convergence and membership.** Replicated records form a signed total-order LWW join-semilattice
  keyed by canonical content and author signature, so replicas converge without version vectors or
  three-way merges. Membership uses grow-only admit edges and resolves removals via a Dung
  grounded-extension fixpoint ([`ProfileMembership.ts`](../../apps/server/src/profileSync/ProfileMembership.ts)),
  so cyclic or conflicting removals halt deterministically as disputes regardless of arrival order.
- **Class A / B / C execution boundary.** Every synced setting and resource is classified at
  compile time ([`profileSync.ts`](../../packages/contracts/src/profileSync.ts)): Class A state
  applies automatically; Class B executable or credential-routing resources (skills, plugins, MCP
  transports, workflows, scripts, provider execution fields, custom theme CSS, relay endpoints)
  stage outside live paths and never materialize until locally approved in
  [`ProfileProjector.ts`](../../apps/server/src/profileSync/ProfileProjector.ts) (approvals stay
  local and never enter the ledger); Class C state (credentials, host posture, local paths) never
  replicates.
- **Forward-compatibility floor.** Mixed-version fleets depend on four invariants enforced from
  day one: unknown namespaces and their blobs are stored and relayed opaquely without
  materializing; entries with a higher `schema_ver` than the local build supports stay read-only so
  older servers never strip unknown fields by re-encoding; servers halt writes and materialization
  when a signed `min_protocol` exceeds their version; and a key's classification must never change
  in place from automatic to approval-gated (introduce a new key name instead so older servers do
  not auto-materialize it).

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events without doing I/O.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in
command decisions or the database transaction. Effects tied to a lost provider process are retired
on recovery rather than replayed.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

## Turn completion and checkpoints

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run is `completed` when its provider turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect on the thread's effect lane. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture. A Stop accepted while the turn was ending
still wins: the capture settles that run as interrupted.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Desktop process isolation

Native modules never load on the Electron main process startup path. Native capabilities that can
crash or stall (such as accessibility or window-capture helpers) run in isolated child processes or
workers with deadlines, never as top-level imports in main.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
