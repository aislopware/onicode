#!/bin/bash
# Runs aislopware/onicode's Mac jobs on this MacBook. For each queued job labelled onicode-mac it
# clones a fresh VM from the base image, gives it a one-job (JIT) runner, and deletes it after.
# The cache disk outlives the VMs. While it can take jobs it writes the MAC_RUNNER_HEARTBEAT
# variable that .github/scripts/route-runners.cjs reads; without a fresh one, jobs go to hosted
# macOS. Started by ~/Library/LaunchAgents/dev.aislopware.onicode-mac-agent.plist; uses the gh
# login in this user's keychain (scopes repo and admin:org). Runbook: infra/ci-runners/README.md.
export PATH=/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin
REPO=aislopware/onicode
ORG=aislopware
LABEL=onicode-mac
GROUP=macbook
BASE=onicode-mac-base
DIR="$HOME/onicode-mac"
CACHE_DISK="$DIR/cache.img"
POLL_SECONDS=20
# A runner that gets no job this long after starting gives up: the job was cancelled meanwhile.
IDLE_LIMIT_SECONDS=900
JOB_LIMIT_SECONDS=$((6 * 3600))

log() { echo "$(date '+%F %T') $*"; }

heartbeat() {
  local now
  now=$(date +%s)
  gh api -X PATCH "repos/$REPO/actions/variables/MAC_RUNNER_HEARTBEAT" \
    -f name=MAC_RUNNER_HEARTBEAT -f value="$now" >/dev/null 2>&1 \
    || gh api -X POST "repos/$REPO/actions/variables" \
      -f name=MAC_RUNNER_HEARTBEAT -f value="$now" >/dev/null 2>&1
}

# 0: a job waits for onicode-mac. 1: none. 2: GitHub did not answer.
# Mac jobs run only on schedule and workflow_dispatch (see route-runners.cjs).
waiting_job() {
  local status event ids id
  for status in queued in_progress; do
    for event in schedule workflow_dispatch; do
      ids=$(gh api "repos/$REPO/actions/runs?status=$status&event=$event&branch=main&per_page=30" \
        --jq '.workflow_runs[].id') || return 2
      for id in $ids; do
        gh api "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100" \
          --jq "[.jobs[] | select(.status == \"queued\" and (.labels | index(\"$LABEL\")))] | length > 0" \
          | grep -q true && return 0
      done
    done
  done
  return 1
}

# Runs one job in a fresh VM and deletes the VM. Returns non-zero when the VM never got ready.
run_job() {
  local name vm_pid exec_pid response jit runner_id started busy=false
  name="job-$(date +%s)"
  log "$name: cloning $BASE"
  tart clone "$BASE" "$name" || return 1
  tart run "$name" --no-graphics --disk="$CACHE_DISK" >> "$DIR/vm.log" 2>&1 &
  vm_pid=$!
  cleanup() {
    kill -INT "$vm_pid" 2>/dev/null
    for _ in $(seq 1 120); do kill -0 "$vm_pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$vm_pid" 2>/dev/null
    wait "$vm_pid" 2>/dev/null
    tart delete "$name" 2>/dev/null
    [ -n "$runner_id" ] && gh api -X DELETE "orgs/$ORG/actions/runners/$runner_id" >/dev/null 2>&1
    log "$name: deleted"
  }
  # The guest agent answers once macOS is up; the runner needs the cache disk mounted too.
  for _ in $(seq 1 90); do
    tart exec "$name" test -d /Volumes/ci-cache/_work 2>/dev/null && break
    sleep 2
  done
  if ! tart exec "$name" test -d /Volumes/ci-cache/_work 2>/dev/null; then
    log "$name: never got ready"
    cleanup
    return 1
  fi
  response=$(gh api -X POST "orgs/$ORG/actions/runners/generate-jitconfig" \
    -f name="macbook-$name" -F runner_group_id="$group_id" \
    -f 'labels[]=self-hosted' -f 'labels[]=macOS' -f 'labels[]=ARM64' -f "labels[]=$LABEL" \
    -f work_folder=/Volumes/ci-cache/_work) || { log "$name: no JIT config"; cleanup; return 1; }
  jit=$(jq -r .encoded_jit_config <<< "$response")
  runner_id=$(jq -r .runner.id <<< "$response")
  log "$name: runner $runner_id waiting for a job"
  tart exec "$name" /bin/bash -lc "cd ~/actions-runner && exec ./run.sh --jitconfig $jit" \
    >> "$DIR/runner.log" 2>&1 &
  exec_pid=$!
  started=$(date +%s)
  while kill -0 "$exec_pid" 2>/dev/null; do
    sleep "$POLL_SECONDS"
    if [ "$busy" = false ]; then
      [ "$(gh api "orgs/$ORG/actions/runners/$runner_id" --jq .busy 2>/dev/null)" = true ] && busy=true
      if [ "$busy" = false ] && (( $(date +%s) - started > IDLE_LIMIT_SECONDS )); then
        log "$name: no job came; giving up"
        break
      fi
    fi
    if (( $(date +%s) - started > JOB_LIMIT_SECONDS )); then
      log "$name: over the job limit"
      break
    fi
  done
  kill "$exec_pid" 2>/dev/null
  log "$name: runner finished (took a job: $busy)"
  cleanup
}

# launchd appends every log here; keep each under 10 MB.
for file in "$DIR"/agent.log "$DIR"/vm.log "$DIR"/runner.log; do
  [ -f "$file" ] && [ "$(stat -f %z "$file")" -gt 10485760 ] && : > "$file"
done
log "agent starting"
group_id=$(gh api "orgs/$ORG/actions/runner-groups" --jq ".runner_groups[] | select(.name == \"$GROUP\") | .id")
[ -n "$group_id" ] || { log "no runner group $GROUP"; exit 1; }
job_pid=""
failures=0
paused_until=0
last_beat=0
trap '[ -n "$job_pid" ] && kill "$job_pid" 2>/dev/null; wait; exit 0' TERM INT
while true; do
  now=$(date +%s)
  if [ -n "$job_pid" ] && ! kill -0 "$job_pid" 2>/dev/null; then
    if wait "$job_pid"; then failures=0; else failures=$((failures + 1)); fi
    job_pid=""
    # Two VMs in a row that never got ready: stop reporting in for a while, so jobs go hosted.
    if (( failures >= 2 )); then
      paused_until=$((now + 1800))
      failures=0
      log "pausing for 30 minutes after failed VM starts"
    fi
  fi
  if (( now >= paused_until )) && (( now - last_beat >= 60 )); then
    heartbeat && last_beat=$now
  fi
  if [ -z "$job_pid" ] && (( now >= paused_until )); then
    waiting_job && { run_job & job_pid=$!; }
  fi
  sleep "$POLL_SECONDS"
done
