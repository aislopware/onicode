#![forbid(unsafe_code)]

//! Sealed Actions: closed-registry non-shell action templates only.
//! Arbitrary binaries/args from untrusted P_user are strictly forbidden.
//! In `Isolated` (separate-UID) mode, `adb` MUST reside in a root-owned, non-writable ancestry
//! (NEVER user-writable Homebrew/PATH binaries, eliminating separate-UID privilege escalation).

use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::{BrokerError, scrubber::SecretScrubber};

const MAX_SEALED_ACTION_OUTPUT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedActionTemplate {
    /// Pair an Android device over ADB using a pairing code on stdin (`adb pair <host:port>`).
    AdbPair,
}

impl SealedActionTemplate {
    pub fn from_name(name: &str) -> Result<Self, BrokerError> {
        match name.trim() {
            "adb_pair" => Ok(Self::AdbPair),
            other => Err(BrokerError::PolicyDenied(format!(
                "unknown sealed action template '{other}'"
            ))),
        }
    }

    pub fn resolve_binary_path(self, require_root_owned: bool) -> Result<PathBuf, BrokerError> {
        match self {
            Self::AdbPair => resolve_adb_binary(require_root_owned),
        }
    }
}

fn resolve_adb_binary(require_root_owned: bool) -> Result<PathBuf, BrokerError> {
    if require_root_owned {
        // In separate-UID Isolated mode, NEVER execute user-writable Homebrew/env/PATH binaries!
        for fixed in ["/usr/bin/adb", "/usr/local/libexec/onicode/adb"] {
            let p = PathBuf::from(fixed);
            if p.is_file() && crate::sys::verify_root_owned_ancestry(&p).is_ok() {
                return Ok(p);
            }
        }
        return Err(BrokerError::PolicyDenied(
            "sealed adb_pair disabled in isolated mode: no root-owned trusted adb binary installed"
                .into(),
        ));
    }

    if let Ok(explicit) = std::env::var("ONICODE_ADB_PATH")
        && !explicit.trim().is_empty()
    {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Ok(p);
        }
    }
    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(sdk) = std::env::var(env_key)
            && !sdk.trim().is_empty()
        {
            let p = PathBuf::from(sdk.trim()).join("platform-tools").join("adb");
            if p.is_file() {
                return Ok(p);
            }
        }
    }
    for fixed in [
        "/opt/homebrew/bin/adb",
        "/usr/local/bin/adb",
        "/usr/bin/adb",
    ] {
        let p = PathBuf::from(fixed);
        if p.is_file() {
            return Ok(p);
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("adb");
            if p.is_file() {
                return Ok(p);
            }
        }
    }
    Err(BrokerError::Sys(
        "adb binary not found (set ONICODE_ADB_PATH or ANDROID_HOME)".into(),
    ))
}

#[derive(Debug, Clone)]
pub struct SealedActionSpec {
    pub template: SealedActionTemplate,
    pub target_host_port: String,
    pub timeout_secs: u64,
    pub require_root_owned: bool,
}

#[derive(Debug, Clone)]
pub struct SealedActionOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub scrubbed: bool,
}

pub fn validate_action_spec(spec: &SealedActionSpec) -> Result<(String, u16), BrokerError> {
    let trimmed = spec.target_host_port.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '[' | ']' | '-'))
    {
        return Err(BrokerError::PolicyDenied(
            "invalid sealed action target endpoint".into(),
        ));
    }
    let (host, port_str) = trimmed.rsplit_once(':').ok_or_else(|| {
        BrokerError::PolicyDenied("sealed action target must be <host:port>".into())
    })?;
    let port = port_str
        .parse::<u16>()
        .map_err(|_| BrokerError::PolicyDenied("invalid sealed action port".into()))?;
    let clean_host = host
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if clean_host.is_empty() {
        return Err(BrokerError::PolicyDenied("empty sealed action host".into()));
    }
    Ok((clean_host, port))
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    while out.len() < MAX_SEALED_ACTION_OUTPUT_BYTES {
        let Ok(n) = reader.read(&mut chunk).await else {
            break;
        };
        if n == 0 {
            break;
        }
        let take = n.min(MAX_SEALED_ACTION_OUTPUT_BYTES - out.len());
        out.extend_from_slice(&chunk[..take]);
    }
    out
}

pub async fn run_sealed_action(
    spec: &SealedActionSpec,
    stdin_secret: &[u8],
    scrubber: &SecretScrubber,
) -> Result<SealedActionOutput, BrokerError> {
    validate_action_spec(spec)?;
    let bin = spec.template.resolve_binary_path(spec.require_root_owned)?;
    if spec.require_root_owned {
        crate::sys::verify_root_owned_ancestry(Path::new(&bin))?;
    }
    let args = match spec.template {
        SealedActionTemplate::AdbPair => vec!["pair".to_string(), spec.target_host_port.clone()],
    };
    let tmp_home = std::env::temp_dir().join(format!(
        "oni-sealed-{}-{}",
        std::process::id(),
        crate::leases::generate_id("a").unwrap_or_else(|_| "0".into())
    ));
    let _ = std::fs::create_dir_all(&tmp_home);
    let _cleanup = TempDirGuard(tmp_home.clone());

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .env_clear()
        .env("HOME", &tmp_home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| BrokerError::Sys(format!("spawn {} failed: {e}", bin.display())))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_secret).await;
        let _ = stdin.write_all(b"\n").await;
        let _ = stdin.shutdown().await;
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let timeout = std::time::Duration::from_secs(spec.timeout_secs.clamp(1, 300));

    let (status, raw_stdout, raw_stderr) = tokio::time::timeout(timeout, async {
        let out_fut = async move {
            match stdout_pipe {
                Some(r) => read_capped(r).await,
                None => Vec::new(),
            }
        };
        let err_fut = async move {
            match stderr_pipe {
                Some(r) => read_capped(r).await,
                None => Vec::new(),
            }
        };
        let (st_res, out_buf, err_buf) = tokio::join!(child.wait(), out_fut, err_fut);
        let st = st_res.map_err(|e| BrokerError::Sys(e.to_string()))?;
        Ok::<_, BrokerError>((st, out_buf, err_buf))
    })
    .await
    .map_err(|_| BrokerError::Sys("sealed action timed out".into()))??;

    let out_scrubbed = scrubber.contains_secret(&raw_stdout);
    let err_scrubbed = scrubber.contains_secret(&raw_stderr);
    let out_bytes = scrubber.scrub(&raw_stdout);
    let err_bytes = scrubber.scrub(&raw_stderr);

    Ok(SealedActionOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&err_bytes).into_owned(),
        scrubbed: out_scrubbed || err_scrubbed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_closed_template_arguments_and_rejects_flags() {
        let good = SealedActionSpec {
            template: SealedActionTemplate::AdbPair,
            target_host_port: "192.168.1.50:37123".into(),
            timeout_secs: 10,
            require_root_owned: false,
        };
        assert_eq!(
            validate_action_spec(&good).unwrap(),
            ("192.168.1.50".to_string(), 37123)
        );
        assert_eq!(
            SealedActionTemplate::from_name("adb_pair").unwrap(),
            SealedActionTemplate::AdbPair
        );
        assert!(SealedActionTemplate::from_name("sh").is_err());

        let flag_injection = SealedActionSpec {
            template: SealedActionTemplate::AdbPair,
            target_host_port: "--help".into(),
            timeout_secs: 10,
            require_root_owned: false,
        };
        assert!(validate_action_spec(&flag_injection).is_err());

        let shell_metachars = SealedActionSpec {
            template: SealedActionTemplate::AdbPair,
            target_host_port: "127.0.0.1:5555;sh".into(),
            timeout_secs: 10,
            require_root_owned: false,
        };
        assert!(validate_action_spec(&shell_metachars).is_err());
    }
}
