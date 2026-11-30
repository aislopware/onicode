# Self-hosted CI runners

Two machines in the maintainers' office take CI jobs beside GitHub's hosted runners. Both run
only code a maintainer pushed: the repository is public, and a fork's pull request always goes to
a hosted runner. Each runner's job-started hook refuses anything else.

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

## Mac Studio: macOS and iOS (`onicode-ios`)

The `onicode-gh` tart VM runs the macOS and iOS jobs (release builds, iOS scenarios, the iOS dev
client) for this repository and `oni-browser-use`; [Releases](../../docs/operations/release.md)
covers what its job-started hook admits. The Mac Studio is shared with the company's GitLab runner
and emulators, so the VM runs only while GitHub has work for it:
[`ondemand.sh`](mac-studio/ondemand.sh), started by its LaunchAgent, starts the VM when a job for
`onicode-ios` is queued and stops it after 15 minutes with none queued or running. A job therefore
waits a minute or two for the VM to boot. It needs the same read-only token in
`~/onicode-gh/github-token`; its log is `~/onicode-gh/ondemand.log`. Add a workflow that uses
`onicode-ios` to its `WATCHED` list, or its jobs wait until something else wakes the VM.

The VM's `--net-softnet-block` runs `softnet` as root. A Homebrew upgrade drops the binary's setuid
bit, so tart uses sudo instead: `/etc/sudoers.d/softnet` allows `/opt/homebrew/bin/softnet` without
a password. Without it the VM fails to start and `vm.log` says "root privileges are required".
