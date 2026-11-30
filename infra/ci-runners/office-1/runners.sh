#!/bin/bash
# Starts the Onicode CI runners on office-1. A runner registers on its first start, with a
# registration token on stdin: `gh api -X POST orgs/aislopware/actions/runners/registration-token --jq .token`.
# Usage: runners.sh up <first> <last>   (reads a token from stdin when a runner is new)
set -euo pipefail
cmd=$1 first=${2:-1} last=${3:-4}
token=""
for n in $(seq "$first" "$last"); do
  name=onicode-ci-$n
  case "$cmd" in
    up)
      docker volume inspect "$name" >/dev/null 2>&1 || docker volume create "$name" >/dev/null
      if ! docker run --rm -v "$name:/home/runner" --entrypoint test onicode-ci-runner:latest -f /home/runner/.runner; then
        [ -n "$token" ] || read -r token
        docker run --rm -v "$name:/home/runner" -e RUNNER_NAME="office-1-ci-$n" -e RUNNER_TOKEN="$token" \
          -e REGISTER_ONLY=1 --network onicode-ci onicode-ci-runner:latest
      fi
      docker rm -f "$name" >/dev/null 2>&1 || true
      # 4 CPUs and 10 GB each; onicode-ci.slice caps all of them together at 12 CPUs and 16 GB.
      docker run -d --name "$name" --hostname "office-ci-$n" --restart unless-stopped \
        --cgroup-parent onicode-ci.slice --network onicode-ci \
        --cpus 4 --memory 10g --memory-swap 10g --pids-limit 8192 --shm-size 2g \
        --ulimit nofile=65536:65536 --log-opt max-size=10m --log-opt max-file=2 \
        -e RUNNER_NAME="office-1-ci-$n" -v "$name:/home/runner" onicode-ci-runner:latest >/dev/null
      echo "$name started" ;;
    down) docker stop -t 30 "$name" >/dev/null && echo "$name stopped" ;;
  esac
done
