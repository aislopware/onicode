#![forbid(unsafe_code)]

//! Sealed Actions: closed-registry non-shell action templates only.
//! Arbitrary binaries/args from untrusted P_user are strictly forbidden to prevent separate-UID escape
//! and zero-exposure exfiltration via `/bin/sh`, `/usr/bin/rev`, `curl`, etc.

use std::path::PathBuf;
use std::process::Stdio;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::{BrokerError, scrubber::SecretScrubber};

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

    pub fn resolve_binary_path(self) -> Result<PathBuf, BrokerError> {
        match self {
            Self::AdbPair => resolve_adb_binary(),
        }
    }
}

fn resolve_adb_binary() -> Result<PathBuf, BrokerError> {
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
}

#[derive(Debug, Clone)]
pub struct SealedActionOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub scrubbed: bool,
}

pub fn validate_action_spec(spec: &SealedActionSpec) -> Result<(), BrokerError> {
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
    Ok(())
}

pub async fn run_sealed_action(
    spec: &SealedActionSpec,
    stdin_secret: &[u8],
    scrubber: &SecretScrubber,
) -> Result<SealedActionOutput, BrokerError> {
    validate_action_spec(spec)?;
    let bin = spec.template.resolve_binary_path()?;
    let args = match spec.template {
        SealedActionTemplate::AdbPair => vec!["pair".to_string(), spec.target_host_port.clone()],
    };
    let tmp_home = std::env::temp_dir().join(format!(
        "oni-sealed-{}-{}",
        std::process::id(),
        crate::leases::generate_id("a").unwrap_or_else(|_| "0".into())
    ));
    let _ = std::fs::create_dir_all(&tmp_home);

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .env_clear()
        .env("HOME", &tmp_home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| BrokerError::Sys(format!("spawn {} failed: {e}", bin.display())))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_secret).await;
        let _ = stdin.write_all(b"\n").await;
        let _ = stdin.shutdown().await;
    }

    let timeout = std::time::Duration::from_secs(spec.timeout_secs.clamp(1, 300));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| BrokerError::Sys("sealed action timed out".into()))?
        .map_err(|e| BrokerError::Sys(e.to_string()))?;

    let out_scrubbed = scrubber.contains_secret(&output.stdout);
    let err_scrubbed = scrubber.contains_secret(&output.stderr);
    let out_bytes = scrubber.scrub(&output.stdout);
    let err_bytes = scrubber.scrub(&output.stderr);
    let _ = std::fs::remove_dir_all(&tmp_home);

    Ok(SealedActionOutput {
        exit_code: output.status.code().unwrap_or(-1),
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
        };
        assert!(validate_action_spec(&good).is_ok());
        assert_eq!(
            SealedActionTemplate::from_name("adb_pair").unwrap(),
            SealedActionTemplate::AdbPair
        );
        assert!(SealedActionTemplate::from_name("sh").is_err());

        let flag_injection = SealedActionSpec {
            template: SealedActionTemplate::AdbPair,
            target_host_port: "--help".into(),
            timeout_secs: 10,
        };
        assert!(validate_action_spec(&flag_injection).is_err());

        let shell_metachars = SealedActionSpec {
            template: SealedActionTemplate::AdbPair,
            target_host_port: "127.0.0.1:5555;sh".into(),
            timeout_secs: 10,
        };
        assert!(validate_action_spec(&shell_metachars).is_err());
    }
}
