# Self-hosted CI runners

Two self-hosted pools take CI jobs beside GitHub's hosted runners: scale-to-zero GCE Spot VMs
(Linux x64) and a maintainer's MacBook (macOS and iOS). Both run only code a maintainer pushed:
the repository is public, and a fork's pull request always goes to a hosted runner. Each runner's
job-started hook refuses anything else.

## GCE: Linux (`gce-linux`)

Six runners (`gce-ci-1` through `-6`, runner group `gce-linux`, which admits only this repository)
take the six `Test Server` shards, which are CPU-bound and gain most from warm local caches. Each
runner carries a shard-affinity label (`gce-shard-1`..`gce-shard-6`) so `test_server-N` hits the
same warm task/vitest cache on every run instead of thrashing across shards. They run on two
`c3d-highcpu-16` Spot VMs across two US regions (`onicode-ci-1` in `us-central1-a` for `1..3`,
`onicode-ci-2` in `us-east1-b` for `4..6` — staying within the default 24 vCPU/region C3D and 32
vCPU global quotas while doubling free Hyperdisk Balanced IOPS to 6,000 IOPS / 280 MB/s).

Each runner is a container from [`gce/image/`](gce/image) with its own persistent volume for the
runner registration, `_work`, `node_modules`, pnpm store, Playwright Chromium, vitest and task
caches. Nothing they cache counts against the repository's 10 GB of Actions cache, and keeping
caches local avoids GCE network egress.

### Scale-to-zero, budget guard, and isolation

- **Auto-stop on idle ([`idle-shutdown.sh`](gce/idle-shutdown.sh)):** `onicode-ci-idle.timer` runs
  every minute. After 15 minutes with no `Runner.Worker` process and no runner job log activity
  (including a 15-second pre-poweroff re-check so newly dispatched jobs are not interrupted), the VM
  powers off cleanly (`TERMINATED` = $0/hr compute while preserving the 80 GB Hyperdisk Balanced
  volume). A boot-time guard ([`budget-check.sh`](gce/budget-check.sh), `Before=docker.service`) enforces a hard monthly runtime cap (`MAX_MONTHLY_HOURS=260` per VM)
  before runner containers start, alongside GCP billing budgets (gross credit guard at ~90 USD and
  net tripwire at ~4 USD). If a Spot VM is preempted mid-shard, use **Re-run all jobs** (not
  _Re-run failed jobs_) so `changes` wakes the VM or routes to hosted.
- **On-demand wake and hosted fallback ([`route-runners.cjs`](../../.github/scripts/route-runners.cjs)):**
  When `Test Server` runs, the `changes` job queries `gce-linux` runners via `OFFICE_RUNNERS_TOKEN`
  (read-only org PAT). If enough runners are already online and idle, jobs route immediately with
  zero GCP calls. Otherwise it authenticates via GitHub OIDC Workload Identity Federation
  (`GCE_WIF_PROVIDER` / `GCE_WIF_SA`, scoped exclusively to `compute.instances.get` and
  `compute.instances.start`), wakes only the VMs needed, waits up to 60 s for runners to come
  online, and routes any remainder to hosted `ubuntu-26.04`. Setting repository variable
  `GCE_RUNNERS_PAUSED=true` pauses GCE routing immediately. A PR labelled `ci:gce` or `ci:hosted`
  forces one side.
- **Isolation:** Each VM runs with `--no-service-account --no-scopes`, IAP-only SSH firewall
  (`35.235.240.0/20` on TCP 22), and [`guard.nft`](gce/guard.nft) (`Requires=onicode-ci-guard.service`
  on `docker.service` so Docker fails closed) blocking container traffic to the VPC, GCE metadata
  server (`169.254.169.254`), other Docker networks, and the host. Containers use Docker's embedded
  DNS via host `systemd-resolved` (so RFC 6761 `localhost.` resolves locally while direct container
  traffic to `169.254.169.254` stays blocked), mount `/tmp` on `tmpfs` (4 GB) so SQLite/git
  `fsync`-heavy server tests stay off network-attached Hyperdisk latency, get no Docker socket, and
  are capped at 6 vCPUs / 10 GB RAM each.

Setup on a fresh VM (`onicode-ci-1` for `1 3`, `onicode-ci-2` for `4 6`):

```sh
gcloud --configuration=onicode-ci compute scp --recurse --tunnel-through-iap \
  --zone=us-central1-a infra/ci-runners/gce onicode-ci-1:/tmp/gce
gh api -X POST orgs/aislopware/actions/runners/registration-token --jq .token \
  | gcloud --configuration=onicode-ci compute ssh --tunnel-through-iap \
      --zone=us-central1-a onicode-ci-1 -- 'sudo /tmp/gce/provision-vm.sh 1 3 && rm -rf /tmp/gce'
```

## MacBook: macOS and iOS (`onicode-mac`)

The Mac jobs (release builds, nightly iOS scenarios, the iOS dev client, the iOS native module
tests) go to a maintainer's MacBook Pro (M2 Pro, 32 GB) while it reports in, and to hosted
`macos-26` (macOS desktop) / `xcode-27` (iOS 27.1+ / iPhone Duo SDK) otherwise. Hosted macOS is slower (a cold iOS dev client build took 395 s on the
MacBook and over 26 minutes hosted) and often has no capacity for arm64 jobs.

[`agent.sh`](macbook/agent.sh), a LaunchAgent on the MacBook, watches for queued `onicode-mac`
jobs. For each one it clones a fresh VM from the `onicode-mac-base` tart image, registers a
one-job (JIT) runner in the `macbook` runner group, and deletes the VM afterwards. Nothing a job
leaves behind reaches the next one, except the caches. A second APFS disk,
`~/onicode-mac/cache.img`, is attached to every VM and holds them all: ccache, the pnpm store,
CocoaPods, DerivedData, Electron, cargo and rustup, Vite+, the iOS dev client store, Metro's
cache (TMPDIR is on it) and the runner's work folder, so checkouts and tool downloads persist.
The workflows skip their Actions cache steps on the MacBook.

While it can take jobs, the agent writes the `MAC_RUNNER_HEARTBEAT` repository variable every
minute; [`route-runners.cjs`](../../.github/scripts/route-runners.cjs) sends a Mac job there only
when that is under three minutes old, and only for main's scheduled or hand-started runs (the
runner group and [`job-started.sh`](macbook/job-started.sh) admit nothing else). A MacBook that
sleeps, goes offline or fails to start two VMs in a row stops the heartbeat, and the next jobs
run hosted. A job already sent there waits for it.

It uses the gh login in the MacBook user's keychain (scopes `repo` and `admin:org`). Logs are in
`~/onicode-mac/`. Each VM gets 8 of the 10 cores and 20 GB; pf inside the VM blocks the LAN and
the tailnet, which a job could undo with the image's passwordless sudo.

Setup, on the MacBook (the cache disk is sparse and grows to at most 150 GB):

```sh
brew trust openai/tools && brew install openai/tools/tart gh jq
gh auth login -h github.com -p https -w -s admin:org
mkdir -p ~/onicode-mac && cp agent.sh job-started.sh provision-base.sh ~/onicode-mac/
mkfile -n 150g ~/onicode-mac/cache.img
tart clone zot.jmango360.dev/cirruslabs/macos-golden-gate-xcode:27.2 onicode-mac-base
tart set onicode-mac-base --cpu 8 --memory 20480
tart run onicode-mac-base --no-graphics --disk="$HOME/onicode-mac/cache.img" &
tart exec -i onicode-mac-base sh -c 'cat > /tmp/job-started.sh' < ~/onicode-mac/job-started.sh
tart exec -i onicode-mac-base bash -l < ~/onicode-mac/provision-base.sh
# Bake the iOS scenario simulator template (its first boot takes minutes), then shut the base down.
tart exec -i onicode-mac-base env RUNNER_ENVIRONMENT=self-hosted bash -l < .github/scripts/create-ios-scenario-simulator.sh
tart exec onicode-mac-base xcrun simctl delete "Scenario iPhone"
tart stop onicode-mac-base
cp dev.aislopware.onicode-mac-agent.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.aislopware.onicode-mac-agent.plist
```

The `macbook` runner group admits only this repository and `release.yml`, `ios-dev-client.yml`,
`scenarios.yml` and `ci.yml` on main; a workflow that starts using the MacBook needs an entry
there, in `job-started.sh` and in the agent's routing. To refresh the image, for a new Xcode,
stop and delete the existing base (`tart stop onicode-mac-base`, `tart delete onicode-mac-base`),
then clone the new Cirrus image to `onicode-mac-base` and provision it again; the cache disk stays.
To stop using the MacBook, `launchctl bootout gui/$(id -u)/dev.aislopware.onicode-mac-agent`:
the heartbeat goes stale and every Mac job runs hosted.
