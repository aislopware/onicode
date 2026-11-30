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

# Checkout leaves untracked files here (`clean: false` on self-hosted runners) because deleting and
# reinstalling node_modules for every job saturated office-1's SATA disk. Everything else goes.
if [ -d "$GITHUB_WORKSPACE/.git" ]; then
  git -C "$GITHUB_WORKSPACE" clean -ffdxq -e node_modules || fail "could not clean the workspace"
fi
