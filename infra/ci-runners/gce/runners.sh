#!/bin/bash
# Starts or stops Onicode CI runners on a GCE VM. A runner registers on its first start, reading
# a registration token from stdin:
#   gh api -X POST orgs/aislopware/actions/runners/registration-token --jq .token
# Usage: runners.sh up <first> <last> | runners.sh down <first> <last>
set -euo pipefail
cmd=${1:?usage: runners.sh up|down <first> <last>}
first=${2:-1}
last=${3:-3}
token=""
for n in $(seq "$first" "$last"); do
  name=onicode-ci-$n
  case "$cmd" in
    up)
      docker volume inspect "$name" >/dev/null 2>&1 || docker volume create "$name" >/dev/null
      if ! docker run --rm -v "$name:/home/runner" --entrypoint test onicode-ci-runner:latest -f /home/runner/.runner; then
        [ -n "$token" ] || read -r token
        docker run --rm -v "$name:/home/runner" -e RUNNER_NAME="gce-ci-$n" -e RUNNER_SHARD="$n" -e RUNNER_TOKEN="$token" \
          -e REGISTER_ONLY=1 --network onicode-ci --dns-search=. onicode-ci-runner:latest
      fi
      docker rm -f "$name" >/dev/null 2>&1 || true
      # 3 runners on a 16-vCPU / 32 GB c3d-highcpu-16: each can burst to 6 vCPUs, capped at 10 GB.
      # tmpfs /tmp keeps SQLite/git fsync-heavy test suites off network-attached Hyperdisk IOPS.
      docker run -d --name "$name" --hostname "gce-ci-$n" --restart unless-stopped \
        --stop-timeout 20 --network onicode-ci --dns-search=. \
        --tmpfs /tmp:rw,exec,size=4g,mode=1777 \
        --cpus 6 --memory 10g --memory-swap 10g --pids-limit 8192 --shm-size 2g \
        --ulimit nofile=65536:65536 --log-opt max-size=10m --log-opt max-file=2 \
        -e RUNNER_NAME="gce-ci-$n" -e RUNNER_SHARD="$n" -v "$name:/home/runner" onicode-ci-runner:latest >/dev/null
      echo "$name started" ;;
    down) docker stop -t 20 "$name" >/dev/null && echo "$name stopped" ;;
    *) echo "Unknown command: $cmd (expected up or down)" >&2; exit 2 ;;
  esac
done
