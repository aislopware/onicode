#!/bin/bash
# GCE runners execute only code a maintainer pushed: never a fork's PR, never another repository.
set -u
fail() { echo "::error::gce-linux refuses this job: $*"; exit 1; }
[ "$GITHUB_REPOSITORY" = aislopware/onicode ] || fail "repository $GITHUB_REPOSITORY"
case "$GITHUB_EVENT_NAME" in
  push|workflow_dispatch|schedule|merge_group) ;;
  pull_request)
    head=$(jq -r '.pull_request.head.repo.full_name // ""' "$GITHUB_EVENT_PATH")
    [ "$head" = "$GITHUB_REPOSITORY" ] || fail "pull request from $head" ;;
  *) fail "event $GITHUB_EVENT_NAME" ;;
esac

# Checkout leaves untracked files here (`clean: false` on self-hosted runners) so node_modules
# stays warm across runs. Everything else is removed.
if [ -d "$GITHUB_WORKSPACE/.git" ]; then
  git -C "$GITHUB_WORKSPACE" clean -ffdxq -e node_modules || fail "could not clean the workspace"
fi
