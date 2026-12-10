#!/bin/bash
# Runs every minute via onicode-ci-idle.timer. Tracks monthly VM runtime and powers off cleanly
# when all local runner containers have no active Runner.Worker and no job log activity for
# IDLE_MINUTES (so GCE stops billing vCPU/RAM while preserving Hyperdisk caches).
set -euo pipefail

IDLE_MINUTES="${IDLE_MINUTES:-15}"
BOOT_GRACE_SECONDS="${BOOT_GRACE_SECONDS:-300}"
SHUTDOWN_RECHECK_SECONDS="${SHUTDOWN_RECHECK_SECONDS:-15}"
# Hard cap per VM: 260h/mo on c3d-highcpu-16 Spot keeps 2 VMs + disks within the $100 GCP credit.
MAX_MONTHLY_HOURS="${MAX_MONTHLY_HOURS:-260}"
MAX_MONTHLY_SECONDS=$((MAX_MONTHLY_HOURS * 3600))

STATE_DIR="/var/lib/onicode-ci"
RUN_DIR="/run/onicode-ci"
mkdir -p "$STATE_DIR" "$RUN_DIR"

MONTH_FILE="$STATE_DIR/runtime-$(date -u +%Y-%m).sec"
TICK_FILE="$RUN_DIR/last-tick-epoch"

now=$(date +%s)
uptime_sec=$(awk '{print int($1)}' /proc/uptime)
last_tick=$(cat "$TICK_FILE" 2>/dev/null || echo "")
if [[ "$last_tick" =~ ^[0-9]+$ ]] && [ "$now" -gt "$last_tick" ]; then
  delta=$((now - last_tick))
else
  delta=$((uptime_sec < 120 ? uptime_sec : 60))
fi
echo "$now" > "$TICK_FILE"

runtime=$(cat "$MONTH_FILE" 2>/dev/null || echo 0)
[[ "$runtime" =~ ^[0-9]+$ ]] || runtime=0
runtime=$((runtime + delta))
tmp_month=$(mktemp "$STATE_DIR/.runtime.XXXXXX")
echo "$runtime" > "$tmp_month"
mv -f "$tmp_month" "$MONTH_FILE"

has_active_worker() {
  local cid
  for cid in $(docker ps --filter 'name=^/?onicode-ci-' -q 2>/dev/null); do
    if docker top "$cid" -o pid,comm 2>/dev/null | awk 'NR>1 && $2 == "Runner.Worker" { found=1 } END { exit !found }'; then
      return 0
    fi
  done
  return 1
}

has_recent_job_activity() {
  local cid
  for cid in $(docker ps --filter 'name=^/?onicode-ci-' -q 2>/dev/null); do
    if docker logs --since "${IDLE_MINUTES}m" "$cid" 2>&1 | grep -Eq 'Running job:|completed with result:'; then
      return 0
    fi
  done
  return 1
}

if has_active_worker; then
  exit 0
fi

if [ "$runtime" -ge "$MAX_MONTHLY_SECONDS" ]; then
  logger -t onicode-ci-idle "Monthly runtime cap reached (${runtime}s >= ${MAX_MONTHLY_SECONDS}s) with 0 active jobs; powering off."
  systemctl poweroff
  exit 0
fi

if [ "$uptime_sec" -lt "$((IDLE_MINUTES * 60))" ] || [ "$uptime_sec" -lt "$BOOT_GRACE_SECONDS" ]; then
  exit 0
fi

if has_recent_job_activity; then
  exit 0
fi

# Re-check after a short grace window so a job dispatched right at the idle boundary is never killed.
sleep "$SHUTDOWN_RECHECK_SECONDS"
if has_active_worker || has_recent_job_activity; then
  exit 0
fi

logger -t onicode-ci-idle "No job activity for ${IDLE_MINUTES}m (uptime ${uptime_sec}s, monthly ${runtime}s); powering off."
systemctl poweroff
