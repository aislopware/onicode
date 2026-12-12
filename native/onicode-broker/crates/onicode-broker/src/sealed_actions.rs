#![forbid(unsafe_code)]

//! Sealed Action Runner (Red-Team D2 hardened):
//! - Runs fixed-argv local binaries (`adb pair`, `security unlock-keychain`, etc.)
//! - Strictly requires an ABSOLUTE binary path on an approved prefix (never PATH lookup!)
//! - Spawns with EMPTY environment (`env_clear()`), clean temp `HOME`,
//!   `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, fixed `/tmp` cwd
//! - Delivers secret ONLY via stdin (never argv so `ps` never leaks it!)
//! - Scrubs stdout & stderr with `SecretScrubber` before returning to agent.

use std::path::Path;
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::{BrokerError, scrubber::SecretScrubber};

const ALLOWED_BINARY_PREFIXES: &[&str] = &[
    "/usr/bin/",
    "/bin/",
    "/usr/sbin/",
    "/sbin/",
    "/opt/homebrew/bin/",
    "/usr/local/bin/",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedActionRequest {
    pub binary_abs_path: String,
    pub args: Vec<String>,
    pub append_newline_stdin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedActionOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn validate_sealed_binary_path(path: &str) -> Result<(), BrokerError> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(BrokerError::PolicyDenied(format!(
            "sealed action binary must be an absolute path: {path}"
        )));
    }
    if path.contains("..") {
        return Err(BrokerError::PolicyDenied(
            "sealed action path must not contain '..'".into(),
        ));
    }
    if !ALLOWED_BINARY_PREFIXES.iter().any(|pref| path.starts_with(pref)) {
        return Err(BrokerError::PolicyDenied(format!(
            "sealed action binary '{path}' is outside allowed system directories"
        )));
    }
    // Reject symlinks pointing outside system dirs by checking canonicalized target.
    let canon = std::fs::canonicalize(p)
        .map_err(|e| BrokerError::PolicyDenied(format!("cannot resolve binary {path}: {e}")))?;
    let canon_str = canon.to_string_lossy();
    if !ALLOWED_BINARY_PREFIXES
        .iter()
        .any(|pref| canon_str.starts_with(pref))
        && !canon_str.starts_with("/opt/homebrew/Cellar/")
        && !canon_str.starts_with("/System/")
    {
        return Err(BrokerError::PolicyDenied(format!(
            "sealed action binary resolves outside trusted prefix: {canon_str}"
        )));
    }
    Ok(())
}

pub async fn run_sealed_action(
    req: &SealedActionRequest,
    secret_stdin: &[u8],
) -> Result<SealedActionOutput, BrokerError> {
    validate_sealed_binary_path(&req.binary_abs_path)?;
    // Reject any arg that accidentally contains the secret value.
    if !secret_stdin.is_empty()
        && let Ok(s) = std::str::from_utf8(secret_stdin)
        && req.args.iter().any(|a| a.contains(s))
    {
        return Err(BrokerError::PolicyDenied(
            "secret must never be passed in argv (stdin only)".into(),
        ));
    }

    let tmp_home = std::env::temp_dir().join(format!(
        "oni-sealed-{}",
        crate::leases::generate_id("home")
    ));
    crate::sys::ensure_private_dir(&tmp_home)?;

    let mut cmd = Command::new(&req.binary_abs_path);
    cmd.args(&req.args)
        .current_dir(&tmp_home)
        .env_clear()
        .env("HOME", &tmp_home)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| BrokerError::Sys(format!("spawn sealed action failed: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(secret_stdin).await;
        if req.append_newline_stdin {
            let _ = stdin.write_all(b"\n").await;
        }
        let _ = stdin.shutdown().await;
    }

    let out = child
        .wait_with_output()
        .await
        .map_err(|e| BrokerError::Sys(format!("wait sealed action failed: {e}")))?;
    let _ = std::fs::remove_dir_all(&tmp_home);

    let scrubber = SecretScrubber::new(&[secret_stdin]);
    let clean_stdout = String::from_utf8_lossy(&scrubber.scrub(&out.stdout)).into_owned();
    let clean_stderr = String::from_utf8_lossy(&scrubber.scrub(&out.stderr)).into_owned();

    Ok(SealedActionOutput {
        exit_code: out.status.code().unwrap_or(-1),
        stdout: clean_stdout,
        stderr: clean_stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sealed_action_scrubs_echoed_secret_and_blocks_relative_binary() {
        assert!(validate_sealed_binary_path("adb").is_err());
        assert!(validate_sealed_binary_path("/tmp/evil-shim").is_err());

        let cat_path = if Path::new("/bin/cat").exists() {
            "/bin/cat"
        } else {
            "/usr/bin/cat"
        };
        let out = run_sealed_action(
            &SealedActionRequest {
                binary_abs_path: cat_path.into(),
                args: vec![],
                append_newline_stdin: false,
            },
            b"super-secret-pin-987654",
        )
        .await
        .unwrap();
        assert_eq!(out.exit_code, 0);
        assert!(!out.stdout.contains("super-secret-pin-987654"));
        assert!(out.stdout.contains("[REDACTED_SECRET]"));
    }
}
