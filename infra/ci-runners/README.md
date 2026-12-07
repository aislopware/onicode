# Self-hosted CI runners

One machine in the maintainers' office takes CI jobs beside GitHub's hosted runners. It runs
only code a maintainer pushed: the repository is public, and a fork's pull request always goes to
a hosted runner. Each runner's job-started hook refuses anything else. macOS and iOS jobs run on
hosted runners.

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
