# GitHub Actions runner for aislopware/onicode on GCE. Ubuntu 26.04 like the hosted ubuntu-26.04 image.
FROM ubuntu:26.04
ARG RUNNER_VERSION=2.338.2
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget git git-lfs jq zstd unzip zip xz-utils tar sudo build-essential \
      python3 python3-venv python3-pip pkg-config libatomic1 libsecret-1-dev libicu-dev ccache \
      openssh-client rsync file time tzdata locales gnupg lsb-release xvfb xauth dbus-x11 gh tmux \
      nodejs npm iproute2 procps psmisc \
    && rm -rf /var/lib/apt/lists/*
# Chromium's shared libraries, so Playwright never needs apt during a job.
RUN npx -y playwright@1 install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.npm
RUN userdel -r ubuntu 2>/dev/null; useradd -m -u 1001 -s /bin/bash runner \
    && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 440 /etc/sudoers.d/runner
USER runner
WORKDIR /home/runner
RUN curl -fsSL https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz | tar xz
# Hosted images ship rustup; the Rust job and the scenarios' resource monitor build use it.
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path
ENV PATH=/home/runner/.cargo/bin:/home/runner/.local/bin:$PATH
USER root
RUN (/home/runner/bin/installdependencies.sh || true) && rm -rf /var/lib/apt/lists/*
COPY job-started.sh job-completed.sh entrypoint.sh /opt/onicode-ci/
RUN chmod 755 /opt/onicode-ci/*.sh
USER runner
ENTRYPOINT ["/opt/onicode-ci/entrypoint.sh"]
