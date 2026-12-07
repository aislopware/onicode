#!/bin/bash
# The runner's job-started hook inside the MacBook's CI VM. The repository is public, so before any
# step runs it refuses every job but this repository's own scheduled or hand-started runs of the
# Mac workflows on main; the runner group admits only those too. Then it trims the cache disk.
set -euo pipefail
refuse() { echo "::error::This runner takes only aislopware/onicode's Mac jobs on main ($1)."; exit 1; }
[[ "${GITHUB_REPOSITORY:-}" == aislopware/onicode ]] || refuse "repository ${GITHUB_REPOSITORY:-}"
[[ "${GITHUB_REF:-}" == refs/heads/main ]] || refuse "ref ${GITHUB_REF:-}"
case "${GITHUB_EVENT_NAME:-}" in schedule | workflow_dispatch) ;; *) refuse "event ${GITHUB_EVENT_NAME:-}" ;; esac
case "${GITHUB_WORKFLOW_REF:-}" in
  aislopware/onicode/.github/workflows/release.yml@refs/heads/main) ;;
  aislopware/onicode/.github/workflows/ios-dev-client.yml@refs/heads/main) ;;
  aislopware/onicode/.github/workflows/scenarios.yml@refs/heads/main) ;;
  aislopware/onicode/.github/workflows/ci.yml@refs/heads/main) ;;
  *) refuse "workflow ${GITHUB_WORKFLOW_REF:-}" ;;
esac

cache=/Volumes/ci-cache
# TMPDIR is on the cache disk so Metro's cache survives the VM; nothing else in it should.
find "$cache/tmp" -mindepth 1 -maxdepth 1 ! -name metro-cache -exec rm -rf {} +
if [[ -d "$cache/tmp/metro-cache" ]] && (( $(du -sk "$cache/tmp/metro-cache" | cut -f1) > 4 * 1024 * 1024 )); then
  rm -rf "$cache/tmp/metro-cache"
fi
# Nearly full: drop what rebuilds by itself. ccache keeps itself under CCACHE_MAXSIZE.
used=$(df -P "$cache" | awk 'NR == 2 { print int($5) }')
if (( used > 85 )); then
  echo "Cache disk ${used}% full; clearing build products."
  rm -rf "$cache/home/DerivedData/"* "$cache/_work/_temp/"* "$cache/home/dot-cache/onicode/native-clients"
fi
