#!/usr/bin/env bash
# Selects the newest non-beta installed Xcode 27.1+ bundle:
#   --platform ios   (default): requires iOS SDK >= 27.1 with iPhone Duo UIKit APIs
#                               (UIHingeInteraction, UIVerticalBarEdge, UIViewReservedRegion).
#   --platform macos          : requires Xcode >= 27.1 and macOS SDK >= 27.0, preferring the
#                               highest installed SDK and Xcode version (e.g. 27.3 when available).
# Fails fast when no qualifying Xcode is installed so CI and releases never silently fall back to
# an older default Xcode symlink. Runs on macOS bash 3.2.
set -euo pipefail

PLATFORM="ios"
while (( $# > 0 )); do
  case "$1" in
    --platform)
      if (( $# < 2 )); then
        echo "Missing value for --platform. Expected ios or macos." >&2
        exit 2
      fi
      shift
      PLATFORM="$1"
      ;;
    --platform=*)
      PLATFORM="${1#--platform=}"
      ;;
    *)
      echo "Usage: select-ios-xcode.sh [--platform ios|macos]" >&2
      exit 2
      ;;
  esac
  shift
done

case "$PLATFORM" in
  ios)
    SDK_KIND="iphoneos"
    MIN_XCODE_MAJOR=27
    MIN_XCODE_MINOR=1
    MIN_SDK_MAJOR=27
    MIN_SDK_MINOR=1
    ;;
  macos)
    SDK_KIND="macosx"
    MIN_XCODE_MAJOR=27
    MIN_XCODE_MINOR=1
    MIN_SDK_MAJOR=27
    MIN_SDK_MINOR=0
    ;;
  *)
    echo "Unsupported --platform '$PLATFORM' (expected ios or macos)" >&2
    exit 2
    ;;
esac

version_at_least() {
  local version="$1" min_major="$2" min_minor="$3"
  local major minor
  IFS='.' read -r major minor _ <<< "$version"
  major="${major%%[!0-9]*}"
  minor="${minor%%[!0-9]*}"
  major="${major:-0}"
  minor="${minor:-0}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  if (( 10#$major > 10#$min_major )); then
    return 0
  fi
  (( 10#$major == 10#$min_major && 10#$minor >= 10#$min_minor ))
}

version_cmp() {
  local a="$1" b="$2"
  local a_maj a_min a_pat b_maj b_min b_pat
  IFS='.' read -r a_maj a_min a_pat _ <<< "$a"
  IFS='.' read -r b_maj b_min b_pat _ <<< "$b"
  a_maj="${a_maj%%[!0-9]*}"; a_min="${a_min%%[!0-9]*}"; a_pat="${a_pat%%[!0-9]*}"
  b_maj="${b_maj%%[!0-9]*}"; b_min="${b_min%%[!0-9]*}"; b_pat="${b_pat%%[!0-9]*}"
  a_maj="${a_maj:-0}"; a_min="${a_min:-0}"; a_pat="${a_pat:-0}"
  b_maj="${b_maj:-0}"; b_min="${b_min:-0}"; b_pat="${b_pat:-0}"
  if (( 10#$a_maj != 10#$b_maj )); then (( 10#$a_maj > 10#$b_maj )) && echo 1 || echo -1; return; fi
  if (( 10#$a_min != 10#$b_min )); then (( 10#$a_min > 10#$b_min )) && echo 1 || echo -1; return; fi
  if (( 10#$a_pat != 10#$b_pat )); then (( 10#$a_pat > 10#$b_pat )) && echo 1 || echo -1; return; fi
  echo 0
}

has_duo_uikit_apis() {
  local dev_dir="$1"
  local sdk_path headers
  sdk_path="$(DEVELOPER_DIR="$dev_dir" xcrun --sdk iphoneos --show-sdk-path 2>/dev/null || true)"
  [[ -n "$sdk_path" ]] || return 1
  headers="$sdk_path/System/Library/Frameworks/UIKit.framework/Headers"
  [[ -f "$headers/UIHingeInteraction.h" && -f "$headers/UIVerticalBarEdge.h" && -f "$headers/UIViewReservedRegion.h" ]]
}

xcode_version_info() {
  local dev_dir="$1"
  DEVELOPER_DIR="$dev_dir" xcodebuild -version 2>/dev/null || true
}

is_beta_xcode() {
  local dev_dir="$1" ver_info="$2"
  local app_bundle="${dev_dir%/Contents/Developer}"
  case "$(basename "$app_bundle")" in
    *[Bb]eta*) return 0 ;;
  esac
  case "$ver_info" in
    *[Bb]eta*) return 0 ;;
  esac
  return 1
}

candidates=()
if [[ -n "${DEVELOPER_DIR:-}" && -d "${DEVELOPER_DIR}" ]]; then
  candidates+=("${DEVELOPER_DIR}")
fi
# Read the system active path without DEVELOPER_DIR masking it.
current_dev="$(env -u DEVELOPER_DIR xcode-select -p 2>/dev/null || true)"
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
best_xcode=""
best_xcode_desc=""
seen_paths=""
if (( ${#candidates[@]} > 0 )); then
  for candidate in "${candidates[@]}"; do
    resolved="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
    case "$seen_paths" in
      *"|$resolved|"*) continue ;;
    esac
    seen_paths="${seen_paths}|$resolved|"

    sdk_ver="$(DEVELOPER_DIR="$resolved" xcrun --sdk "$SDK_KIND" --show-sdk-version 2>/dev/null || true)"
    [[ -n "$sdk_ver" ]] || continue
    if ! version_at_least "$sdk_ver" "$MIN_SDK_MAJOR" "$MIN_SDK_MINOR"; then
      continue
    fi
    if [[ "$PLATFORM" == "ios" ]] && ! has_duo_uikit_apis "$resolved"; then
      continue
    fi
    ver_info="$(xcode_version_info "$resolved")"
    if is_beta_xcode "$resolved" "$ver_info"; then
      continue
    fi
    xcode_num="$(printf '%s\n' "$ver_info" | awk 'NR == 1 { print $2 }')"
    xcode_num="${xcode_num:-0}"
    if ! version_at_least "$xcode_num" "$MIN_XCODE_MAJOR" "$MIN_XCODE_MINOR"; then
      continue
    fi
    xcode_desc="$(printf '%s\n' "$ver_info" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"

    should_select=0
    if [[ -z "$best_sdk" ]]; then
      should_select=1
    else
      sdk_cmp="$(version_cmp "$sdk_ver" "$best_sdk")"
      if (( sdk_cmp > 0 )); then
        should_select=1
      elif (( sdk_cmp == 0 )); then
        xcode_cmp="$(version_cmp "$xcode_num" "$best_xcode")"
        if (( xcode_cmp > 0 )); then
          should_select=1
        fi
      fi
    fi

    if (( should_select == 1 )); then
      best_dev="$resolved"
      best_sdk="$sdk_ver"
      best_xcode="$xcode_num"
      best_xcode_desc="$xcode_desc"
    fi
  done
fi

if [[ -z "$best_dev" ]]; then
  echo "Installed Xcode bundles:" >&2
  ls -ld /Applications/Xcode*.app >&2 || true
  if [[ "$PLATFORM" == "ios" ]]; then
    echo "::error::iPhone Duo layout support requires a non-beta Xcode ${MIN_XCODE_MAJOR}.${MIN_XCODE_MINOR}+ (iOS ${MIN_SDK_MAJOR}.${MIN_SDK_MINOR}+ SDK with UIHingeInteraction/UIVerticalBarEdge/UIViewReservedRegion). Use hosted runner xcode-27 or refresh self-hosted onicode-mac-base from macos-golden-gate-xcode:27.3." >&2
  else
    echo "::error::macOS desktop builds require a non-beta Xcode ${MIN_XCODE_MAJOR}.${MIN_XCODE_MINOR}+ (macOS ${MIN_SDK_MAJOR}.${MIN_SDK_MINOR}+ SDK). Use hosted runner xcode-27 or refresh self-hosted onicode-mac-base from macos-golden-gate-xcode:27.3." >&2
  fi
  exit 1
fi

current_resolved=""
if [[ -n "$current_dev" && -d "$current_dev" ]]; then
  current_resolved="$(cd "$current_dev" && pwd -P)"
fi

if [[ "$best_dev" != "$current_resolved" ]]; then
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    if ! sudo -n xcode-select -s "$best_dev"; then
      echo "::warning::Unable to switch system xcode-select to $best_dev; relying on DEVELOPER_DIR=$best_dev in GITHUB_ENV." >&2
    fi
  elif ! sudo -n xcode-select -s "$best_dev" 2>/dev/null; then
    echo "Note: active xcode-select is $current_resolved; run 'export DEVELOPER_DIR=\"$best_dev\"' to use this Xcode." >&2
  fi
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "DEVELOPER_DIR=$best_dev" >> "$GITHUB_ENV"
fi

if [[ "$PLATFORM" == "ios" ]]; then
  echo "Selected iOS Xcode: $best_dev (${best_xcode_desc:-Xcode}, iOS SDK $best_sdk)"
else
  echo "Selected macOS Xcode: $best_dev (${best_xcode_desc:-Xcode}, macOS SDK $best_sdk)"
fi
