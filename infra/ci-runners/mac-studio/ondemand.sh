#!/bin/bash
# Runs the onicode-gh VM (GitHub Actions runner for aislopware, label onicode-ios) only while
# GitHub has a job for it, and stops it after IDLE_MINUTES with nothing queued and nothing running.
# Started by ~/Library/LaunchAgents/dev.jmango360.onicode-gh-ondemand.plist. It only ever starts and
# stops the VM named onicode-gh: the GitLab runner's VMs are not its business.
# The token (~/onicode-gh/github-token, read-only: organization self-hosted runners, and Actions on
# the two repositories) answers "is a job waiting" and "is the runner busy".
export PATH=/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin
VM=onicode-gh
RUNNER=onicode-gh
IDLE_MINUTES=${IDLE_MINUTES:-15}
POLL_SECONDS=${POLL_SECONDS:-20}
# The workflows with jobs for onicode-ios. A reusable workflow's jobs are listed under its caller.
WATCHED=(
  "aislopware/onicode scenarios.yml"
  "aislopware/onicode ios-dev-client.yml"
  "aislopware/onicode release.yml"
  "aislopware/oni-browser-use release.yml"
)
token_file="$HOME/onicode-gh/github-token"
log() { echo "$(date '+%F %T') $*"; }

api() {
  curl -fsS -m 15 -H "Authorization: Bearer $(cat "$token_file")" \
    -H "Accept: application/vnd.github+json" "https://api.github.com/$1"
}

# 0: a job waits for onicode-ios. 1: none. 2: GitHub did not answer.
waiting_job() {
  local entry repo workflow status runs id
  for entry in "${WATCHED[@]}"; do
    read -r repo workflow <<< "$entry"
    for status in queued in_progress; do
      runs=$(api "repos/$repo/actions/workflows/$workflow/runs?status=$status&per_page=20") || return 2
      for id in $(jq -r '.workflow_runs[].id' <<< "$runs"); do
        api "repos/$repo/actions/runs/$id/jobs?filter=latest&per_page=100" \
          | jq -e '[.jobs[] | select(.status == "queued" and (.labels | index("onicode-ios")))] | length > 0' >/dev/null \
          && return 0
      done
    done
  done
  return 1
}

# Prints online/offline and busy true/false.
runner_state() {
  api "orgs/aislopware/actions/runners?per_page=100" \
    | jq -er --arg name "$RUNNER" '.runners[] | select(.name == $name) | "\(.status) \(.busy)"'
}

vm_pid=""
# The VM runs while the `tart run` this script started does.
vm_running() { [ -n "$vm_pid" ] && kill -0 "$vm_pid" 2>/dev/null; }
start_vm() {
  log "starting $VM"
  tart run "$VM" --no-graphics --net-softnet-block=100.64.0.0/10 --root-disk-opts=caching=cached \
    >> "$HOME/onicode-gh/vm.log" 2>&1 &
  vm_pid=$!
  started_at=$(date +%s)
  last_active=$started_at
}

# `tart run` shuts the guest down on SIGINT. Other tart commands are avoided: from a LaunchAgent,
# their startup garbage collection hangs opening a directory.
stop_vm() {
  log "stopping $VM: $1"
  kill -INT "$vm_pid" 2>/dev/null
  for _ in $(seq 1 120); do kill -0 "$vm_pid" 2>/dev/null || break; sleep 1; done
  kill -KILL "$vm_pid" 2>/dev/null
  wait "$vm_pid" 2>/dev/null
  vm_pid=""
}

trap 'vm_running && stop_vm "supervisor exiting"; exit 0' TERM INT

last_active=$(date +%s)
started_at=0
log "watching for onicode-ios jobs"
while true; do
  now=$(date +%s)
  waiting_job; waiting=$?
  if vm_running; then
    state=$(runner_state) || state="unknown unknown"
    read -r status busy <<< "$state"
    if [ "$busy" = true ] || [ "$waiting" -ne 1 ]; then
      last_active=$now
    elif (( now - last_active >= IDLE_MINUTES * 60 )); then
      stop_vm "idle ${IDLE_MINUTES}m"
    fi
    # A VM whose runner never came online is restarted.
    if [ "$status" = offline ] && [ "$waiting" -eq 0 ] && (( now - started_at > 600 )); then
      stop_vm "runner offline 10m after start"
    fi
  elif [ "$waiting" -eq 0 ]; then
    start_vm
  fi
  sleep "$POLL_SECONDS"
done
