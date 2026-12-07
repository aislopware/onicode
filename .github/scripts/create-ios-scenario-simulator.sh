#!/usr/bin/env bash
# Creates the slim "Scenario iPhone" the iOS scenarios run on.
# Runs on macOS bash 3.2.
set -euo pipefail

name="Scenario iPhone"
# Remote push (apsd) and universal links (swcd) stay on.
keep=store,web

# The newest iOS runtime and the first iPhone it supports: not every device type boots on every
# runtime. Runtimes for one device only, such as iOS-27-2-iPhone19-4, are left out.
read -r runtime type < <(xcrun simctl list runtimes available -j | jq -er '
  [.runtimes[] | select(.platform == "iOS" and (.identifier | test("iOS-[0-9-]+$")))]
  | max_by(.version | split(".") | map(tonumber))
  | "\(.identifier) \(first(.supportedDeviceTypes[] | select(.productFamily == "iPhone")).identifier)"')

command -v simslim > /dev/null || brew install mobai-app/tap/simslim

udid="$(xcrun simctl create "$name" "$type" "$runtime")"
simslim on "$udid" --except "$keep" --preserve-boot-state
