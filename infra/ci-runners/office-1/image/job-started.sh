#!/bin/bash
# office-1 runs only code a maintainer pushed: never a fork's pull request, never another repository.
set -u
fail() { echo "::error::office-linux refuses this job: $*"; exit 1; }
[ "$GITHUB_REPOSITORY" = aislopware/onicode ] || fail "repository $GITHUB_REPOSITORY"
case "$GITHUB_EVENT_NAME" in
  push|workflow_dispatch|schedule|merge_group) ;;
  pull_request)
    head=$(jq -r '.pull_request.head.repo.full_name // ""' "$GITHUB_EVENT_PATH")
    [ "$head" = "$GITHUB_REPOSITORY" ] || fail "pull request from $head" ;;
  *) fail "event $GITHUB_EVENT_NAME" ;;
esac
