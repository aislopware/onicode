#!/bin/bash
# Runs Before=docker.service on boot. If this VM already reached its monthly runtime cap, power off
# immediately before runner containers register with GitHub.
set -euo pipefail
MAX_MONTHLY_HOURS="${MAX_MONTHLY_HOURS:-260}"
MAX_MONTHLY_SECONDS=$((MAX_MONTHLY_HOURS * 3600))
MONTH_FILE="/var/lib/onicode-ci/runtime-$(date -u +%Y-%m).sec"
runtime=$(cat "$MONTH_FILE" 2>/dev/null || echo 0)
if [[ "$runtime" =~ ^[0-9]+$ ]] && [ "$runtime" -ge "$MAX_MONTHLY_SECONDS" ]; then
  logger -t onicode-ci-budget "Monthly runtime cap already reached (${runtime}s >= ${MAX_MONTHLY_SECONDS}s); refusing to start runners and powering off."
  systemctl poweroff --no-block
  exit 1
fi
