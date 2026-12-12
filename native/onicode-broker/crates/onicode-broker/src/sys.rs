//! Process hardening, parent-directory ownership checks, UDS peer UID verification,
//! and separate-UID daemon installation (macOS LaunchDaemon / Linux systemd).
//! This is the ONLY module in the workspace permitted to call `unsafe` OS syscalls.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::BrokerError;

/// Harden the broker process at startup: disable core dumps and ptrace attach.
pub fn harden_process() {
    unsafe {
        let zero = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        let _ = libc::setrlimit(libc::RLIMIT_CORE, &zero);

        #[cfg(target_os = "macos")]
        {
            const PT_DENY_ATTACH: libc::c_int = 31;
            let _ = libc::ptrace(PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0);
        }

        #[cfg(target_os = "linux")]
        {
            let _ = libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        }
    }
}

/// Verify that `path` and every ancestor directory up to `/` is owned by root (uid 0)
/// and NOT group/world writable. Used in production mode before starting the broker daemon
/// so a same-UID agent can never swap the binary or config.
pub fn verify_root_owned_ancestry(path: &Path) -> Result<(), BrokerError> {
    let canonical = fs::canonicalize(path)
        .map_err(|e| BrokerError::Sys(format!("cannot canonicalize {}: {e}", path.display())))?;
    let mut cur: Option<&Path> = Some(canonical.as_path());
    while let Some(dir) = cur {
        let meta = fs::symlink_metadata(dir)
            .map_err(|e| BrokerError::Sys(format!("stat {}: {e}", dir.display())))?;
        if meta.uid() != 0 {
            return Err(BrokerError::Sys(format!(
                "refusing to start: {} is owned by uid {}, expected root (0)",
                dir.display(),
                meta.uid()
            )));
        }
        let mode = meta.mode() & 0o777;
        if (mode & 0o022) != 0 {
            return Err(BrokerError::Sys(format!(
                "refusing to start: {} has group/world write bits ({mode:o})",
                dir.display()
            )));
        }
        cur = dir.parent();
    }
    Ok(())
}

/// Ensure state directory exists with strict `0700` permissions.
pub fn ensure_private_dir(dir: &Path) -> Result<(), BrokerError> {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(dir)
        .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", dir.display())))?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| BrokerError::Sys(format!("chmod 0700 {}: {e}", dir.display())))?;
    Ok(())
}

/// Return current effective UID.
pub fn current_uid() -> u32 {
    unsafe { libc::geteuid() }
}

/// Verify that a connected Unix domain socket peer's UID matches `allowed_uid`.
pub fn check_peer_uid(stream: &tokio::net::UnixStream, allowed_uid: u32) -> Result<u32, BrokerError> {
    let cred = stream
        .peer_cred()
        .map_err(|e| BrokerError::Sys(format!("peer_cred failed: {e}")))?;
    let uid = cred.uid();
    if uid != allowed_uid && uid != 0 {
        return Err(BrokerError::Unauthorized(format!(
            "peer uid {uid} not authorized (expected {allowed_uid})"
        )));
    }
    Ok(uid)
}

pub fn default_production_state_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/var/db/onicode-broker")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("/var/lib/onicode-broker")
    }
}

pub fn default_production_socket_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/var/run/onicode-broker/control.sock")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("/run/onicode-broker/control.sock")
    }
}

pub fn render_launchd_plist(binary_path: &str, client_uid: u32) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.aislopware.onicode.broker</string>
  <key>UserName</key>
  <string>_onicode-broker</string>
  <key>GroupName</key>
  <string>_onicode-broker</string>
  <key>ProgramArguments</key>
  <array>
    <string>{binary_path}</string>
    <string>serve</string>
    <string>--client-uid</string>
    <string>{client_uid}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>/var/db/onicode-broker/broker.out.log</string>
  <key>StandardErrorPath</key>
  <string>/var/db/onicode-broker/broker.err.log</string>
</dict>
</plist>
"#
    )
}

pub fn render_systemd_unit(binary_path: &str, client_uid: u32) -> String {
    format!(
        r#"[Unit]
Description=Onicode Zero-Exposure Secret Broker
After=network-online.target

[Service]
Type=simple
User=onicode-broker
Group=onicode-broker
RuntimeDirectory=onicode-broker
RuntimeDirectoryMode=0750
StateDirectory=onicode-broker
StateDirectoryMode=0700
ExecStart={binary_path} serve --client-uid {client_uid}
Restart=always
RestartSec=2
ProtectHome=yes
ProtectSystem=strict
ProtectProc=invisible
NoNewPrivileges=yes
MemoryDenyWriteExecute=yes
PrivateTmp=yes
LimitCORE=0

[Install]
WantedBy=multi-user.target
"#
    )
}
