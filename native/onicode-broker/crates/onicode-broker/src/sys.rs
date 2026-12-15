//! Process hardening, parent-directory ownership checks, UDS peer UID verification,
//! separate-UID daemon installation (macOS LaunchDaemon / Linux systemd), and macOS
//! Developer ID signature verification for upgrades.
//! This is the ONLY module in the workspace permitted to call `unsafe` OS syscalls.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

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
/// and NOT group/world writable. Used in isolated production mode before starting the broker
/// daemon so a same-UID agent can never swap the binary or config.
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

/// Verify that a connected Unix domain socket peer's UID matches `allowed_uid` or root (0).
pub fn check_peer_uid(
    stream: &tokio::net::UnixStream,
    allowed_uid: u32,
) -> Result<u32, BrokerError> {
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

/// Return the owning UID of an existing path (without following symlinks).
pub fn path_owner_uid(path: &Path) -> Result<u32, BrokerError> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| BrokerError::Sys(format!("stat {}: {e}", path.display())))?;
    Ok(meta.uid())
}

/// Compute lowercase hex SHA-256 of a file (used for binary version/drift checks).
pub fn compute_file_sha256(path: &Path) -> Result<String, BrokerError> {
    let bytes = fs::read(path)
        .map_err(|e| BrokerError::Sys(format!("read {} for sha256: {e}", path.display())))?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

/// Verify a candidate broker binary's macOS Developer ID signature + Apple-anchored
/// `subject.OU` designated requirement before replacing the root-owned broker binary.
#[cfg(target_os = "macos")]
pub fn verify_macos_developer_id_signature(
    binary: &Path,
    expected_team_id: &str,
) -> Result<(), BrokerError> {
    use std::process::Command;
    let team = expected_team_id.trim();
    if team.len() != 10 || !team.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(BrokerError::InvalidRequest(format!(
            "invalid Apple TeamIdentifier '{expected_team_id}'"
        )));
    }
    // Leading `=` is REQUIRED by codesign(1) so `-R` parses a literal requirement expression
    // instead of treating the string as a file path!
    let requirement =
        format!("=anchor apple generic and certificate leaf[subject.OU] = \"{team}\"");
    let verify = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "--deep", "-R"])
        .arg(&requirement)
        .arg(binary)
        .output()
        .map_err(|e| BrokerError::Sys(format!("codesign --verify failed: {e}")))?;
    if !verify.status.success() {
        return Err(BrokerError::Unauthorized(format!(
            "codesign Apple-anchored Developer ID verification failed for {}: {}",
            binary.display(),
            String::from_utf8_lossy(&verify.stderr).trim()
        )));
    }
    Ok(())
}

/// Non-volatile separate-UID state directory (`0700 _onicode-broker`).
pub fn default_production_state_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/var/db/onicode-broker/state")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("/var/lib/onicode-broker")
    }
}

/// Non-volatile separate-UID control socket path.
/// On macOS, `/var/run` is tmpfs-cleared on reboot (breaking non-root LaunchDaemons with KeepAlive),
/// so we place `run/` inside `/var/db/onicode-broker/run/` (`0755 _onicode-broker:_onicode-broker`).
pub fn default_production_socket_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/var/db/onicode-broker/run/control.sock")
    }
    #[cfg(not(target_os = "macos"))]
    {
        PathBuf::from("/run/onicode-broker/control.sock")
    }
}

/// Verify `path` is a real (non-symlink) directory owned by the current effective UID, and
/// enforce `expected_mode` (`0o700` for Managed/Dev, `0o755` for Isolated). Fails closed if
/// another user pre-created or symlinked the directory.
pub fn verify_owned_dir(path: &Path, expected_mode: u32) -> Result<(), BrokerError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| BrokerError::Sys(format!("lstat {}: {e}", path.display())))?;
        if meta.file_type().is_symlink() {
            return Err(BrokerError::Sys(format!(
                "refusing symlink directory {}",
                path.display()
            )));
        }
        if !meta.is_dir() {
            return Err(BrokerError::Sys(format!(
                "path {} is not a directory",
                path.display()
            )));
        }
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid {
            return Err(BrokerError::Sys(format!(
                "directory {} is owned by uid {}, expected {}",
                path.display(),
                meta.uid(),
                euid
            )));
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(expected_mode)).map_err(
            |e| BrokerError::Sys(format!("chmod {:o} {}: {e}", expected_mode, path.display())),
        )?;
        let after = std::fs::symlink_metadata(path)
            .map_err(|e| BrokerError::Sys(format!("re-lstat {}: {e}", path.display())))?;
        if after.file_type().is_symlink()
            || after.uid() != euid
            || (after.mode() & 0o777) != expected_mode
        {
            return Err(BrokerError::Sys(format!(
                "directory {} failed ownership/mode verification",
                path.display()
            )));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (path, expected_mode);
        Ok(())
    }
}

/// Acquire a non-blocking exclusive advisory flock on `lock_path` so two broker processes can
/// never concurrently open the same state database or race over the same socket.
pub fn acquire_exclusive_lock(lock_path: &Path) -> Result<std::fs::File, BrokerError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(lock_path)
            .map_err(|e| BrokerError::Sys(format!("open lock {}: {e}", lock_path.display())))?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(BrokerError::Sys(format!(
                "another onicode-broker instance already holds {}: {err}",
                lock_path.display()
            )));
        }
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|e| BrokerError::Sys(format!("open lock {}: {e}", lock_path.display())))
    }
}

/// Tier A (`--managed`, default-on) state directory inside user's private Onicode userdata dir
/// (never `$TMPDIR`).
pub fn default_managed_state_dir() -> PathBuf {
    if let Ok(state_dir) = std::env::var("ONICODE_BROKER_STATE_DIR")
        && !state_dir.trim().is_empty()
    {
        return PathBuf::from(state_dir);
    }
    let home = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/tmp"));
    home.join(".onicode").join("userdata").join("broker")
}

pub fn default_managed_socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("control.sock")
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(any(target_os = "macos", test))]
pub fn render_launchd_plist(binary_path: &str, client_uid: u32) -> String {
    let escaped_bin = xml_escape(binary_path);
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
    <string>{escaped_bin}</string>
    <string>serve</string>
    <string>--state-dir</string>
    <string>/var/db/onicode-broker/state</string>
    <string>--socket</string>
    <string>/var/db/onicode-broker/run/control.sock</string>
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
  <string>/var/db/onicode-broker/state/broker.out.log</string>
  <key>StandardErrorPath</key>
  <string>/var/db/onicode-broker/state/broker.err.log</string>
</dict>
</plist>
"#
    )
}

#[cfg(any(not(target_os = "macos"), test))]
pub fn render_systemd_unit(binary_path: &str, client_uid: u32) -> String {
    let quoted_bin = binary_path.replace('\\', "\\\\").replace('"', "\\\"");
    format!(
        r#"[Unit]
Description=Onicode Zero-Exposure Secret Broker
After=network-online.target

[Service]
Type=simple
User=onicode-broker
Group=onicode-broker
RuntimeDirectory=onicode-broker
RuntimeDirectoryMode=0755
StateDirectory=onicode-broker
StateDirectoryMode=0700
ExecStart="{quoted_bin}" serve --client-uid {client_uid}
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_manifests_use_non_volatile_macos_socket_and_0755_linux_runtime_dir() {
        let plist =
            render_launchd_plist("/Library/Application Support/Onicode/onicode-broker", 501);
        assert!(plist.contains("<string>_onicode-broker</string>"));
        assert!(plist.contains("/var/db/onicode-broker/run/control.sock"));
        assert!(!plist.contains("/var/run/onicode-broker"));

        let unit = render_systemd_unit("/usr/local/libexec/onicode-broker", 1000);
        assert!(unit.contains("RuntimeDirectoryMode=0755"));
        assert!(unit.contains("StateDirectoryMode=0700"));
    }
}
