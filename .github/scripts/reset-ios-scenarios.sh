#!/usr/bin/env bash
# Leaves the self-hosted macOS runner as the next iOS scenarios run expects it: no stale
# agent-device daemon or detached xcodebuild runner holding simulator handles, no simulator
# running, no scenario simulator or half-made template left over, no template for a runtime that
# is gone, and nothing listening on the scenario ports. The runner kills only processes that carry
# its tracking variable, which e2e does not pass to the daemon, Metro, and server it starts.
# shellcheck disable=SC2046,SC2086 # PID lists split on purpose; macOS bash 3.2 has no mapfile.
set -uo pipefail

read_json_pid() {
  local file="$1" key="$2" pid=""
  [[ -f "$file" ]] || return 0
  pid="$(jq -r --arg k "$key" '.[$k] | select(type == "number" and . > 1 and (. == floor))' "$file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] && echo "$pid"
}

read_json_port() {
  local file="$1" key="$2" port=""
  [[ -f "$file" ]] || return 0
  port="$(jq -r --arg k "$key" '.[$k] | select(type == "number" and . > 0 and (. == floor))' "$file" 2>/dev/null || true)"
  [[ "$port" =~ ^[0-9]+$ ]] && echo "$port"
}

is_agent_device_process() {
  local pid="$1" cmd=""
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [[ "$pid" -eq "$$" || "$pid" -eq "$PPID" ]] && return 1
  cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  [[ -n "$cmd" ]] || return 1
  case "$cmd" in
    *agent-device*|*/daemon.js*|*AgentDeviceRunner*|*xcodebuild*test-without-building*) return 0 ;;
    *) return 1 ;;
  esac
}

collect_pid_tree() {
  local pid="$1" child=""
  echo "$pid"
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    [[ "$child" =~ ^[0-9]+$ ]] && collect_pid_tree "$child"
  done
}

# Stop any wedged agent-device daemon and detached xcodebuild runner recorded under
# ~/.agent-device before shutting down simulators, while preserving apple-runner/derived cache.
cleanup_agent_device_state() {
  local state_dir="${AGENT_DEVICE_STATE_DIR:-$HOME/.agent-device}"
  local lease_dir="${AGENT_DEVICE_IOS_RUNNER_LEASE_DIR:-$state_dir/apple-runner/leases}"
  local candidate_pids="" verified_pids="" tree_pids="" alive="" port="" pid="" f=""

  if [[ -d "$state_dir" ]]; then
    candidate_pids="$candidate_pids $(read_json_pid "$state_dir/daemon.json" pid)"
    candidate_pids="$candidate_pids $(read_json_pid "$state_dir/daemon.lock/owner.json" pid)"
    candidate_pids="$candidate_pids $(read_json_pid "$state_dir/daemon.reclaim.lock" pid)"
    for port in $(read_json_port "$state_dir/daemon.json" port) $(read_json_port "$state_dir/daemon.json" httpPort); do
      candidate_pids="$candidate_pids $(lsof -t -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
    done
  fi

  if [[ -d "$lease_dir" ]]; then
    for f in "$lease_dir"/*.json; do
      [[ -f "$f" ]] || continue
      candidate_pids="$candidate_pids $(read_json_pid "$f" runnerPid)"
      candidate_pids="$candidate_pids $(read_json_pid "$f" ownerPid)"
    done
    for f in "$lease_dir"/*.json.lock/owner.json; do
      [[ -f "$f" ]] || continue
      candidate_pids="$candidate_pids $(read_json_pid "$f" pid)"
    done
    for f in "$lease_dir"/pending/*.json; do
      [[ -f "$f" ]] || continue
      candidate_pids="$candidate_pids $(read_json_pid "$f" ownerPid)"
    done
  fi

  for pid in $(printf '%s\n' $candidate_pids | awk '/^[0-9]+$/ && !seen[$0]++'); do
    if is_agent_device_process "$pid"; then
      verified_pids="$verified_pids $pid"
    fi
  done

  if [[ -n "${verified_pids// /}" ]]; then
    for pid in $verified_pids; do
      tree_pids="$tree_pids $(collect_pid_tree "$pid")"
    done
    tree_pids="$(printf '%s\n' $tree_pids | awk '/^[0-9]+$/ && !seen[$0]++')"
    echo "Stopping stale agent-device processes: $tree_pids"
    kill $tree_pids 2>/dev/null || true
    for _ in {1..10}; do
      alive=""
      for pid in $tree_pids; do
        kill -0 "$pid" 2>/dev/null && alive="$alive $pid"
      done
      [[ -z "${alive// /}" ]] && break
      sleep 0.5
    done
    [[ -n "${alive// /}" ]] && kill -9 $alive 2>/dev/null || true
  fi

  if [[ -d "$state_dir" ]]; then
    rm -rf \
      "$state_dir/daemon.json" \
      "$state_dir/daemon.lock" \
      "$state_dir/daemon.reclaim.lock" \
      "$state_dir/daemon-shutdown-report.json" \
      "$state_dir/sessions" \
      "$state_dir/allocations" \
      "$state_dir/device-claims"
  fi
  if [[ -d "$lease_dir" ]]; then
    rm -rf "$lease_dir"
  fi
}

cleanup_agent_device_state

xcrun simctl shutdown all
xcrun simctl list devices -j |
  jq -r '.devices[][] | select(
    .name == "Scenario iPhone"
    or (.name | startswith("Scenario iPhone preparing "))
    or ((.name | startswith("Scenario iPhone template ")) and (.isAvailable | not))
  ) | .udid' |
  while read -r udid; do xcrun simctl delete "$udid"; done

ports=("${ONICODE_SCENARIO_SERVER_PORT:-13990}" "${ONICODE_SCENARIO_METRO_PORT:-8190}")
listeners() { for port in "${ports[@]}"; do lsof -t -nP -iTCP:"$port" -sTCP:LISTEN; done; }
pids="$(listeners)"
[[ -z "$pids" ]] && exit 0
echo "Stopping what still listens on ${ports[*]}: $pids"
kill $pids
for _ in {1..20}; do
  [[ -z "$(listeners)" ]] && exit 0
  sleep 0.5
done
kill -9 $(listeners) 2>/dev/null
[[ -z "$(listeners)" ]] || { echo "::error::Ports ${ports[*]} are still in use."; exit 1; }
