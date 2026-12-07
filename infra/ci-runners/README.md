# Self-hosted CI runners

Two machines take CI jobs beside GitHub's hosted runners: office-1 (Linux) and a maintainer's
MacBook (macOS and iOS). Both run only code a maintainer pushed: the repository is public, and a
fork's pull request always goes to a hosted runner. Each runner's job-started hook refuses
anything else.

## office-1: Linux (`office-linux`)

Two runners (`office-1-ci-1` and `-2`, runner group `office-linux`, which admits only this
repository) take the server test shards, which are CPU-bound and gain most from a runner's own test
cache. Each is a container from [`image/`](office-1/image) with its own volume for the runner's
registration, `_work` and tool caches (pnpm store, Playwright, vitest and the server test task
cache). Nothing they cache counts against the repository's 10 GB of Actions cache.

The runners' volumes sit on office-1's slow SATA disk. With four runners taking every kind of job,
the disk stalled at 100%: lint, build and the web and app tests, which read `node_modules` hard,
ran up to twice as long as on hosted runners, and Electron scenario shards timed out. So only the
server shards come here, a runner keeps `node_modules` between jobs (checkout's `clean` is off on
self-hosted runners and the job-started hook cleans everything else), and the slice caps the
runners' disk bandwidth and IOPS.

office-1 also runs other people's services, so the runners are boxed in:

- [`onicode-ci.slice`](office-1/onicode-ci.slice) caps both together at 8 CPUs, 12 GB with no swap,
  and a share of the disk, and gives them the lowest CPU and disk weight on the host. Each
  container also stops at 4 CPUs and 10 GB.
- [`guard.nft`](office-1/guard.nft) lets their network (`onicode-ci`, bridge `br-onicode-ci`)
  reach the internet and nothing else: no LAN, tailnet, other docker network or the host itself.
  They get no docker socket.

[`.github/scripts/route-runners.cjs`](../../.github/scripts/route-runners.cjs) gives the server
shards to idle office runners and the rest to hosted runners: GitHub never moves a queued job from
one label to another, so it asks first. It reads runner status with the read-only token in the
`OFFICE_RUNNERS_TOKEN` secret (a fine-grained token of the org's self-hosted runners; it is in
Bitwarden as "GitHub PAT - onicode-ci-runner-status"). Without it, or when office-1 is down,
everything runs hosted. A pull request labelled `ci:office` or `ci:hosted` sends all the server
shards to one side.

Setup, as `ubuntu` on office-1 (the slice and guard units go to `/etc/systemd/system`, `guard.nft`
to `/etc/onicode-ci`):

```sh
cd /srv/onicode-ci/image && docker build -t onicode-ci-runner:latest .
docker network create --subnet 10.214.0.0/24 -o com.docker.network.bridge.name=br-onicode-ci \
  -o com.docker.network.bridge.enable_icc=false onicode-ci
sudo systemctl enable --now onicode-ci-guard.service
# From a machine with org admin on gh; registers new runners, then (re)starts both.
gh api -X POST orgs/aislopware/actions/runners/registration-token --jq .token \
  | ssh office-1 /srv/onicode-ci/runners.sh up 1 2
```

`runners.sh up` recreates the containers and keeps their volumes; `runners.sh down 1 2` stops them.
A rebuilt image reaches a runner only when its container is recreated, and its volume keeps the
runner's own self-updates. Deleting a volume unregisters nothing: remove the runner in the org's
settings too.

## MacBook: macOS and iOS (`onicode-mac`)

The Mac jobs (release builds, nightly iOS scenarios, the iOS dev client, the iOS native module
tests) go to a maintainer's MacBook Pro (M2 Pro, 32 GB) while it reports in, and to hosted
`macos-26` otherwise. Hosted macOS is slower (a cold iOS dev client build took 395 s on the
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
tart clone zot.jmango360.dev/cirruslabs/macos-tahoe-xcode:26.5 onicode-mac-base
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
clone the new Cirrus image to `onicode-mac-base` and provision it again; the cache disk stays.
To stop using the MacBook, `launchctl bootout gui/$(id -u)/dev.aislopware.onicode-mac-agent`:
the heartbeat goes stale and every Mac job runs hosted.
