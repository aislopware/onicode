#!/bin/bash
# Runs every minute via onicode-ci-idle.timer. Accurately tracks monthly VM runtime and powers off
# cleanly when all local runner containers have been idle for IDLE_MINUTES (GCE stops billing
# vCPU/RAM while preserving Hyperdisk caches) or when the monthly runtime cap is reached.
set -euo pipefail

IDLE_MINUTES="${IDLE_MINUTES:-12}"
BOOT_GRACE_SECONDS="${BOOT_GRACE_SECONDS:-300}"
# Hard cap per VM: 260h/mo on c3d-highcpu-16 Spot keeps 2 VMs + disks within the $100 GCP credit.
MAX_MONTHLY_HOURS="${MAX_MONTHLY_HOURS:-260}"
MAX_MONTHLY_SECONDS=$((MAX_MONTHLY_HOURS * 3600))

STATE_DIR="/var/lib/onicode-ci"
RUN_DIR="/run/onicode-ci"
mkdir -p "$STATE_DIR" "$RUN_DIR"

MONTH_FILE="$STATE_DIR/runtime-$(date -u +%Y-%m).sec"
IDLE_FILE="$RUN_DIR/idle-minutes"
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

active_workers=0
for cid in $(docker ps --filter 'name=^/?onicode-ci-' -q 2>/dev/null); do
  if docker top "$cid" -o pid,comm 2>/dev/null | awk 'NR>1 && $2 == "Runner.Worker" { found=1 } END { exit !found }'; then
    active_workers=$((active_workers + 1))
  fi
done

if [ "$active_workers" -gt 0 ]; then
  echo 0 > "$IDLE_FILE"
  exit 0
fi

if [ "$runtime" -ge "$MAX_MONTHLY_SECONDS" ]; then
  logger -t onicode-ci-idle "Monthly runtime cap reached (${runtime}s >= ${MAX_MONTHLY_SECONDS}s) with 0 active jobs; powering off."
  systemctl poweroff
  exit 0
fi

idle=$(cat "$IDLE_FILE" 2>/dev/null || echo 0)
[[ "$idle" =~ ^[0-9]+$ ]] || idle=0
idle=$((idle + 1))
echo "$idle" > "$IDLE_FILE"

if [ "$uptime_sec" -ge "$BOOT_GRACE_SECONDS" ] && [ "$idle" -ge "$IDLE_MINUTES" ]; then
  logger -t onicode-ci-idle "Idle for ${idle}m (uptime ${uptime_sec}s, monthly ${runtime}s); powering off."
  systemctl poweroff
fi
