#!/bin/bash
# /home/runner is a named volume, filled from the image on first use. It keeps the runner's
# registration, its self-updates, the tool caches and _work across VM stop/start cycles.
set -euo pipefail
cd /home/runner
if [ ! -f .runner ]; then
  [ -n "${RUNNER_TOKEN:-}" ] || { echo "Not registered, and no RUNNER_TOKEN to register with." >&2; exit 1; }
  labels="gce-linux"
  if [ -n "${RUNNER_SHARD:-}" ]; then
    labels="${labels},gce-shard-${RUNNER_SHARD}"
  fi
  ./config.sh --unattended --url https://github.com/aislopware --token "$RUNNER_TOKEN" \
    --name "$RUNNER_NAME" --runnergroup gce-linux --labels "$labels" --work _work --replace
  [ "${REGISTER_ONLY:-}" = 1 ] && exit 0
fi
unset RUNNER_TOKEN
export ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/onicode-ci/job-started.sh
export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/onicode-ci/job-completed.sh
exec ./run.sh
