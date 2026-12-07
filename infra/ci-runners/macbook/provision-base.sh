#!/bin/bash
# Prepares the MacBook's base CI VM image (onicode-mac-base) from Cirrus Labs' macOS + Xcode image.
# Runs inside that VM as admin, with the cache disk attached, and is safe to run again:
#   tart run onicode-mac-base --no-graphics --disk=~/onicode-mac/cache.img &
#   tart exec -i onicode-mac-base bash -l < provision-base.sh   (job-started.sh goes in first)
# Every cache lives on the cache disk, linked from where the tools look, so each job's fresh VM
# starts warm. Runbook: infra/ci-runners/README.md.
set -euo pipefail
cache=/Volumes/ci-cache

if [[ ! -d "$cache" ]]; then
  # tart attaches the cache disk as an internal disk; it is the physical one with no partitions.
  disk=""
  for candidate in $(diskutil list physical | awk '/^\/dev\// { print $1 }'); do
    grep -qE '^ +[1-9][0-9]*:' <<< "$(diskutil list "$candidate")" || { disk=$candidate; break; }
  done
  [[ -n "$disk" ]] || { echo "No blank cache disk attached." >&2; exit 1; }
  sudo diskutil eraseDisk APFS ci-cache "$disk"
  sudo chown "$USER:staff" "$cache"
fi
mkdir -p "$cache"/{_work,tmp,home}

brew install --quiet ccache jq mobai-app/tap/simslim
# CocoaPods 1.17 fails with "unknown keyword: quirks_mode" under json 3 on the image's Ruby 4.
gem uninstall json -v '>= 3' --all --executables --ignore-dependencies 2>/dev/null || true

link() {
  local path="$HOME/$1" target="$cache/home/$2"
  mkdir -p "$target" "$(dirname "$path")"
  if [[ ! -L "$path" ]]; then
    [[ -d "$path" ]] && cp -R "$path/." "$target/" && rm -rf "$path"
    ln -s "$target" "$path"
  fi
}
link Library/Caches/CocoaPods CocoaPods
link Library/Caches/ccache ccache
link Library/Caches/electron electron
link Library/Caches/electron-builder electron-builder
link Library/Caches/org.swift.swiftpm swiftpm
link Library/Caches/Homebrew Homebrew
link Library/Developer/Xcode/DerivedData DerivedData
link Library/pnpm pnpm
link .cache dot-cache
link .cargo cargo
link .rustup rustup
link .vite-plus vite-plus
link .local/share/vite-plus vite-plus-local
link actions-runner actions-runner

[[ -x "$HOME/.cargo/bin/rustup" ]] \
  || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --no-modify-path
# The runner starts from a login shell, which reads ~/.profile; hosted runners have cargo on PATH.
grep -q '.cargo/bin' "$HOME/.profile" || echo "export PATH=\"$HOME/.cargo/bin:\$PATH\"" >> "$HOME/.profile"

if [[ ! -x "$HOME/actions-runner/run.sh" ]]; then
  url=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest \
    | jq -er '.assets[] | select(.name | test("osx-arm64-[0-9.]+\\.tar\\.gz$")) | .browser_download_url')
  curl -fsSL "$url" | tar -xz -C "$HOME/actions-runner"
fi
mkdir -p "$HOME/runner-hooks"
install -m 755 /tmp/job-started.sh "$HOME/runner-hooks/job-started.sh"
cat > "$HOME/actions-runner/.env" <<ENV
ACTIONS_RUNNER_HOOK_JOB_STARTED=$HOME/runner-hooks/job-started.sh
TMPDIR=$cache/tmp/
CCACHE_DIR=$HOME/Library/Caches/ccache
CCACHE_MAXSIZE=20G
ENV

# Jobs reach the internet, not the LAN or the tailnet. DNS goes through the host's NAT gateway.
sudo tee /etc/pf.anchors/onicode-ci > /dev/null <<'PF'
table <private> { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16, fc00::/7, fe80::/10 }
pass out quick proto { udp, tcp } to 192.168.64.1 port 53
block drop out quick to <private>
PF
grep -q onicode-ci /etc/pf.conf || printf 'anchor "onicode-ci"\nload anchor "onicode-ci" from "/etc/pf.anchors/onicode-ci"\n' | sudo tee -a /etc/pf.conf > /dev/null
sudo tee /Library/LaunchDaemons/dev.aislopware.onicode-ci-pf.plist > /dev/null <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.aislopware.onicode-ci-pf</string>
  <key>ProgramArguments</key><array><string>/sbin/pfctl</string><string>-E</string><string>-f</string><string>/etc/pf.conf</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
PLIST
sudo launchctl bootstrap system /Library/LaunchDaemons/dev.aislopware.onicode-ci-pf.plist 2>/dev/null \
  || sudo /sbin/pfctl -E -f /etc/pf.conf 2>/dev/null
echo "Provisioned."
