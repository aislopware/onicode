#![forbid(unsafe_code)]

//! Lightweight, zero-tokio user-side CLI shim (`oni-secret run <grantId> -- <cmd>`).
//! Talks to `onicode-broker` over Unix socket (`u32be len || JSON`), fetches ONLY
//! opaque placeholders + proxy URL + combined CA bundle path (+ optional ephemeral SSH_AUTH_SOCK),
//! and execs `<cmd>`. Zero plaintext secrets ever enter this process or the child environment!
//!
//! Security: NEVER silently falls back from production/managed sockets to `$TMPDIR` dev sockets!

use std::env;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Duration;

use serde_json::{Value, json};

const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
const UDS_IO_TIMEOUT: Duration = Duration::from_secs(15);

fn current_uid_string() -> String {
    if let Ok(out) = Command::new("/usr/bin/id").arg("-u").output()
        && out.status.success()
    {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()) {
            return s;
        }
    }
    if let Ok(uid) = env::var("UID")
        && !uid.trim().is_empty()
        && uid.trim().chars().all(|c| c.is_ascii_digit())
    {
        return uid.trim().to_string();
    }
    "0".to_string()
}

fn is_reserved_shim_env(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "HTTP_PROXY"
            | "HTTPS_PROXY"
            | "ALL_PROXY"
            | "NO_PROXY"
            | "SSL_CERT_FILE"
            | "SSL_CERT_DIR"
            | "NODE_EXTRA_CA_CERTS"
            | "REQUESTS_CA_BUNDLE"
            | "CURL_CA_BUNDLE"
            | "GIT_SSL_CAINFO"
            | "AWS_CA_BUNDLE"
            | "DENO_CERT"
            | "CARGO_HTTP_CAINFO"
            | "NPM_CONFIG_CAFILE"
            | "ONICODE_REVERSE_PROXY_BASE"
            | "SSH_AUTH_SOCK"
            | "PATH"
            | "HOME"
            | "SHELL"
            | "NODE_OPTIONS"
            | "ELECTRON_RUN_AS_NODE"
            | "BASH_ENV"
            | "ENV"
            | "IFS"
    ) || upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || upper.starts_with("GIT_")
}

fn read_private_socket_pointer(broker_dir: &std::path::Path) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let pointer_path = broker_dir.join("active.socket");
    let meta = std::fs::symlink_metadata(&pointer_path).ok()?;
    if !meta.file_type().is_file() || (meta.mode() & 0o077) != 0 {
        return None;
    }
    let raw = std::fs::read_to_string(&pointer_path).ok()?;
    let target = raw.trim();
    if target.is_empty() {
        return None;
    }
    let sock = PathBuf::from(target);
    if sock.is_absolute() && sock.exists() {
        Some(sock)
    } else {
        None
    }
}

fn resolve_socket_path() -> Result<PathBuf, String> {
    if let Ok(sock) = env::var("ONICODE_BROKER_SOCKET")
        && !sock.trim().is_empty()
    {
        return Ok(PathBuf::from(sock));
    }

    // 1. Prefer Tier B isolated separate-UID production broker socket.
    #[cfg(target_os = "macos")]
    let prod_candidates = [
        PathBuf::from("/var/db/onicode-broker/run/control.sock"),
        PathBuf::from("/var/run/onicode-broker/control.sock"),
    ];
    #[cfg(not(target_os = "macos"))]
    let prod_candidates = [PathBuf::from("/run/onicode-broker/control.sock")];

    for p in &prod_candidates {
        if p.exists() {
            return Ok(p.clone());
        }
    }

    // 2. Tier A default-on managed broker in private user app userdata (`0700`).
    let mut managed_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(state_dir) = env::var("ONICODE_BROKER_STATE_DIR")
        && !state_dir.trim().is_empty()
    {
        managed_dirs.push(PathBuf::from(state_dir.trim()));
    }
    if let Ok(oni_home) = env::var("ONICODE_HOME")
        && !oni_home.trim().is_empty()
    {
        let home_base = PathBuf::from(oni_home.trim());
        managed_dirs.push(home_base.join("userdata").join("broker"));
        managed_dirs.push(home_base.join("broker"));
    }
    if let Ok(home) = env::var("HOME")
        && !home.trim().is_empty()
    {
        managed_dirs.push(
            PathBuf::from(home)
                .join(".onicode")
                .join("userdata")
                .join("broker"),
        );
    }
    for dir in &managed_dirs {
        if let Some(pointed) = read_private_socket_pointer(dir) {
            return Ok(pointed);
        }
        let direct = dir.join("control.sock");
        if direct.exists() {
            return Ok(direct);
        }
    }

    // 3. NEVER fall back silently to `$TMPDIR` unless `ONICODE_BROKER_DEV=1` is explicitly set!
    if env::var("ONICODE_BROKER_DEV").ok().as_deref() == Some("1") {
        let uid = current_uid_string();
        return Ok(env::temp_dir()
            .join(format!("onicode-broker-dev-{uid}"))
            .join("control.sock"));
    }

    Err(format!(
        "onicode-broker is not running (checked {} and ~/.onicode/userdata/broker/control.sock; set ONICODE_BROKER_SOCKET or start Onicode)",
        prod_candidates[0].display()
    ))
}

fn rpc_call(method: &str, params: Value) -> Result<Value, String> {
    let sock_path = resolve_socket_path()?;
    let mut stream = UnixStream::connect(&sock_path)
        .map_err(|e| format!("cannot connect to broker at {}: {e}", sock_path.display()))?;
    let _ = stream.set_read_timeout(Some(UDS_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(UDS_IO_TIMEOUT));
    let req = json!({ "v": 1, "id": 1, "method": method, "params": params });
    let bytes = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
    stream
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).map_err(|e| e.to_string())?;

    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).map_err(|e| e.to_string())?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(format!(
            "broker frame length {len} exceeds maximum {MAX_FRAME_BYTES}"
        ));
    }
    let mut resp_buf = vec![0u8; len];
    stream
        .read_exact(&mut resp_buf)
        .map_err(|e| e.to_string())?;
    let resp: Value = serde_json::from_slice(&resp_buf).map_err(|e| e.to_string())?;
    if let Some(err) = resp.get("err") {
        return Err(format!(
            "broker error ({}): {}",
            err["code"].as_str().unwrap_or("unknown"),
            err["message"].as_str().unwrap_or("")
        ));
    }
    Ok(resp.get("ok").cloned().unwrap_or(Value::Null))
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!(
            "Usage:\n  oni-secret run <grantId> -- <command> [args...]\n  oni-secret status\n  oni-secret revoke <grantId>"
        );
        return ExitCode::from(2);
    }

    match args[0].as_str() {
        "status" => match rpc_call("status", json!({})) {
            Ok(v) => {
                println!("{}", serde_json::to_string_pretty(&v).unwrap());
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("{e}");
                ExitCode::FAILURE
            }
        },
        "revoke" => {
            let Some(grant_id) = args.get(1) else {
                eprintln!("Usage: oni-secret revoke <grantId>");
                return ExitCode::from(2);
            };
            match rpc_call("lease.revoke", json!({ "grantId": grant_id })) {
                Ok(v) => {
                    println!("{v}");
                    if v.get("revoked").and_then(Value::as_bool) == Some(true) {
                        ExitCode::SUCCESS
                    } else {
                        eprintln!("grant '{grant_id}' was not revoked on this broker");
                        ExitCode::FAILURE
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    ExitCode::FAILURE
                }
            }
        }
        "run" => {
            let Some(grant_id) = args.get(1) else {
                eprintln!("Usage: oni-secret run <grantId> -- <command> [args...]");
                return ExitCode::from(2);
            };
            let sep_idx = args.iter().position(|a| a == "--");
            let cmd_args = match sep_idx {
                Some(i) if i + 1 < args.len() => &args[i + 1..],
                _ => {
                    eprintln!("Usage: oni-secret run <grantId> -- <command> [args...]");
                    return ExitCode::from(2);
                }
            };
            let mut env_params = serde_json::Map::new();
            env_params.insert("grantId".into(), Value::String(grant_id.clone()));
            if let Ok(tok) = env::var("ONICODE_LEASE_TOKEN")
                && !tok.trim().is_empty()
            {
                env_params.insert("callerToken".into(), Value::String(tok));
            }
            if let Ok(tid) = env::var("ONICODE_THREAD_ID")
                && !tid.trim().is_empty()
            {
                env_params.insert("threadId".into(), Value::String(tid));
            }
            if let Ok(task_id) = env::var("ONICODE_SCHEDULED_TASK_ID")
                && !task_id.trim().is_empty()
            {
                env_params.insert("scheduledTaskId".into(), Value::String(task_id));
            }

            let lease = match rpc_call("lease.env", Value::Object(env_params)) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    return ExitCode::FAILURE;
                }
            };

            let mut cmd = Command::new(&cmd_args[0]);
            cmd.args(&cmd_args[1..]);

            if let Some(proxy_url) = lease["proxyUrl"].as_str() {
                // Only set HTTPS_PROXY / https_proxy (the broker proxy is HTTPS CONNECT + reverse proxy,
                // never plaintext HTTP forward proxy).
                for k in ["HTTPS_PROXY", "https_proxy"] {
                    cmd.env(k, proxy_url);
                }
                let no_proxy = "localhost,127.0.0.1,::1,.local";
                cmd.env("NO_PROXY", no_proxy);
                cmd.env("no_proxy", no_proxy);
            }
            if let Some(ca_path) = lease["caBundlePath"].as_str() {
                for k in [
                    "SSL_CERT_FILE",
                    "NODE_EXTRA_CA_CERTS",
                    "REQUESTS_CA_BUNDLE",
                    "CURL_CA_BUNDLE",
                    "GIT_SSL_CAINFO",
                    "AWS_CA_BUNDLE",
                    "DENO_CERT",
                    "CARGO_HTTP_CAINFO",
                    "npm_config_cafile",
                ] {
                    cmd.env(k, ca_path);
                }
            }
            if let Some(rev_base) = lease["reverseProxyBase"].as_str() {
                cmd.env("ONICODE_REVERSE_PROXY_BASE", rev_base);
            }
            if let Some(ssh_sock) = lease["sshAuthSock"].as_str() {
                cmd.env("SSH_AUTH_SOCK", ssh_sock);
            }
            if let Some(env_map) = lease["env"].as_object() {
                for (k, v) in env_map {
                    if is_reserved_shim_env(k) {
                        continue;
                    }
                    if let Some(vs) = v.as_str() {
                        cmd.env(k, vs);
                    }
                }
            }

            match cmd.status() {
                Ok(st) => ExitCode::from(st.code().unwrap_or(1) as u8),
                Err(e) => {
                    eprintln!("failed to spawn {}: {e}", cmd_args[0]);
                    ExitCode::FAILURE
                }
            }
        }
        other => {
            eprintln!("Unknown subcommand: {other}");
            ExitCode::from(2)
        }
    }
}
