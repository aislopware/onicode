#!/bin/bash
# Provisions an Ubuntu 24.04 GCE VM to host Onicode's Dockerized GitHub Actions runners with
# nftables egress isolation, monthly runtime cap, and idle auto-shutdown.
# Run as root from the uploaded gce/ directory: sudo ./provision-vm.sh <first> <last>
set -euo pipefail
first=${1:?usage: provision-vm.sh <first> <last>}
last=${2:?usage: provision-vm.sh <first> <last>}
src=$(cd "$(dirname "$0")" && pwd)

# Read optional registration token upfront before apt-get/docker can consume stdin.
token=""
if [ ! -t 0 ]; then
  IFS= read -r token || true
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq </dev/null
apt-get install -y -qq --no-install-recommends docker.io nftables ca-certificates curl jq </dev/null

mkdir -p /srv/onicode-ci /etc/onicode-ci /opt/onicode-ci /var/lib/onicode-ci
cp -r "$src/image" /srv/onicode-ci/
install -m 755 "$src/runners.sh" /srv/onicode-ci/runners.sh
install -m 644 "$src/guard.nft" /etc/onicode-ci/guard.nft
install -m 644 "$src/onicode-ci-guard.service" /etc/systemd/system/onicode-ci-guard.service
install -m 755 "$src/budget-check.sh" /opt/onicode-ci/budget-check.sh
install -m 644 "$src/onicode-ci-budget.service" /etc/systemd/system/onicode-ci-budget.service
install -m 755 "$src/idle-shutdown.sh" /opt/onicode-ci/idle-shutdown.sh
install -m 644 "$src/onicode-ci-idle.service" /etc/systemd/system/onicode-ci-idle.service
install -m 644 "$src/onicode-ci-idle.timer" /etc/systemd/system/onicode-ci-idle.timer

# Fail closed: never start CI containers without the nftables guard or after the monthly budget cap.
mkdir -p /etc/systemd/system/docker.service.d
cat > /etc/systemd/system/docker.service.d/onicode-ci.conf <<'EOF'
[Unit]
Requires=onicode-ci-guard.service onicode-ci-budget.service
After=onicode-ci-guard.service onicode-ci-budget.service

[Service]
TimeoutStopSec=35
EOF

systemctl daemon-reload
systemctl enable --now onicode-ci-guard.service onicode-ci-budget.service
systemctl enable --now docker

if ! docker network inspect onicode-ci >/dev/null 2>&1; then
  docker network create --subnet 10.214.0.0/24 \
    -o com.docker.network.bridge.name=br-onicode-ci \
    -o com.docker.network.bridge.enable_icc=false \
    onicode-ci
fi

docker build -t onicode-ci-runner:latest /srv/onicode-ci/image </dev/null

if [ -n "$token" ]; then
  printf '%s\n' "$token" | /srv/onicode-ci/runners.sh up "$first" "$last"
else
  /srv/onicode-ci/runners.sh up "$first" "$last" </dev/null
fi

systemctl enable --now onicode-ci-idle.timer
echo "Provisioning complete for runners $first..$last"
