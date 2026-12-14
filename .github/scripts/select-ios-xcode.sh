#!/usr/bin/env bash
# Selects the newest installed Xcode providing iOS SDK >= 27.1 with iPhone Duo UIKit APIs
# (UIHingeInteraction, UIVerticalBarEdge, UIViewReservedRegion). Fails fast when no qualifying
# Xcode is installed so CI and TestFlight never silently build without iPhone Duo layout support.
# Runs on macOS bash 3.2.
set -euo pipefail

MIN_MAJOR=27
MIN_MINOR=1

version_at_least() {
  local version="$1" min_major="$2" min_minor="$3"
  local major minor
  IFS='.' read -r major minor _ <<< "$version"
  major="${major:-0}"
  minor="${minor:-0}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  if (( major > min_major )); then
    return 0
  fi
  (( major == min_major && minor >= min_minor ))
}

version_gt() {
  local a="$1" b="$2"
  local a_maj a_min a_pat b_maj b_min b_pat
  IFS='.' read -r a_maj a_min a_pat _ <<< "$a"
  IFS='.' read -r b_maj b_min b_pat _ <<< "$b"
  a_maj="${a_maj:-0}"; a_min="${a_min:-0}"; a_pat="${a_pat:-0}"
  b_maj="${b_maj:-0}"; b_min="${b_min:-0}"; b_pat="${b_pat:-0}"
  if (( a_maj != b_maj )); then (( a_maj > b_maj )); return; fi
  if (( a_min != b_min )); then (( a_min > b_min )); return; fi
  (( a_pat > b_pat ))
}

has_duo_uikit_apis() {
  local dev_dir="$1"
  local sdk_path headers
  sdk_path="$(DEVELOPER_DIR="$dev_dir" xcrun --sdk iphoneos --show-sdk-path 2>/dev/null || true)"
  [[ -n "$sdk_path" ]] || return 1
  headers="$sdk_path/System/Library/Frameworks/UIKit.framework/Headers"
  [[ -f "$headers/UIHingeInteraction.h" && -f "$headers/UIVerticalBarEdge.h" && -f "$headers/UIViewReservedRegion.h" ]]
}

candidates=()
current_dev="$(xcode-select -p 2>/dev/null || true)"
if [[ -n "$current_dev" && -d "$current_dev" ]]; then
  candidates+=("$current_dev")
fi
for app in /Applications/Xcode*.app; do
  if [[ -d "$app/Contents/Developer" ]]; then
    candidates+=("$app/Contents/Developer")
  fi
done

best_dev=""
best_sdk=""
seen_paths=""
for candidate in "${candidates[@]}"; do
  resolved="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
  case "$seen_paths" in
    *"|$resolved|"*) continue ;;
  esac
  seen_paths="${seen_paths}|$resolved|"

  sdk_ver="$(DEVELOPER_DIR="$resolved" xcrun --sdk iphoneos --show-sdk-version 2>/dev/null || true)"
  [[ -n "$sdk_ver" ]] || continue
  if ! version_at_least "$sdk_ver" "$MIN_MAJOR" "$MIN_MINOR"; then
    continue
  fi
  if ! has_duo_uikit_apis "$resolved"; then
    continue
  fi
  if [[ -z "$best_sdk" ]] || version_gt "$sdk_ver" "$best_sdk"; then
    best_dev="$resolved"
    best_sdk="$sdk_ver"
  fi
done

if [[ -z "$best_dev" ]]; then
  echo "Installed Xcode bundles:" >&2
  ls -ld /Applications/Xcode*.app >&2 || true
  echo "::error::iPhone Duo layout support requires Xcode ${MIN_MAJOR}.${MIN_MINOR}+ (iOS ${MIN_MAJOR}.${MIN_MINOR}+ SDK with UIHingeInteraction/UIVerticalBarEdge/UIViewReservedRegion). Use hosted runner xcode-27 or refresh self-hosted onicode-mac-base from macos-golden-gate-xcode:27.2." >&2
  exit 1
fi

current_resolved=""
if [[ -n "$current_dev" && -d "$current_dev" ]]; then
  current_resolved="$(cd "$current_dev" && pwd -P)"
fi

if [[ "$best_dev" != "$current_resolved" ]]; then
  if sudo -n xcode-select -s "$best_dev" 2>/dev/null; then
    :
  elif [[ -n "${GITHUB_ENV:-}" ]]; then
    sudo xcode-select -s "$best_dev"
  else
    echo "Note: active xcode-select is $current_resolved; exporting DEVELOPER_DIR=$best_dev" >&2
  fi
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "DEVELOPER_DIR=$best_dev" >> "$GITHUB_ENV"
fi

xcode_ver="$(DEVELOPER_DIR="$best_dev" xcodebuild -version | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
echo "Selected iOS Xcode: $best_dev ($xcode_ver, iOS SDK $best_sdk)"
