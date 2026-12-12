#![forbid(unsafe_code)]

//! Lightweight, zero-tokio user-side CLI shim (`oni-secret run <grantId> -- <cmd>`).
//! Talks to `_onicode-broker` over Unix socket (`u32be len || JSON`), fetches ONLY
//! opaque placeholders + proxy URL + combined CA bundle path, and execs `<cmd>`.
//! Zero plaintext secrets ever enter this process or the child process's environment!

use std::env;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, ExitCode};

use serde_json::{Value, json};

const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;

fn current_uid_string() -> String {
    if let Ok(uid) = env::var("UID")
        && !uid.trim().is_empty()
    {
        return uid.trim().to_string();
    }
    if let Ok(out) = Command::new("/usr/bin/id").arg("-u").output()
        && out.status.success()
    {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    "0".to_string()
}

fn default_socket_path() -> PathBuf {
    if let Ok(sock) = env::var("ONICODE_BROKER_SOCKET")
        && !sock.trim().is_empty()
    {
        return PathBuf::from(sock);
    }
    #[cfg(target_os = "macos")]
    let prod = PathBuf::from("/var/run/onicode-broker/control.sock");
    #[cfg(not(target_os = "macos"))]
    let prod = PathBuf::from("/run/onicode-broker/control.sock");
    if prod.exists() {
        return prod;
    }
    let uid = current_uid_string();
    env::temp_dir()
        .join(format!("onicode-broker-dev-{uid}"))
        .join("control.sock")
}

fn rpc_call(method: &str, params: Value) -> Result<Value, String> {
    let sock_path = default_socket_path();
    let mut stream = UnixStream::connect(&sock_path)
        .map_err(|e| format!("cannot connect to broker at {}: {e}", sock_path.display()))?;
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
        return Err(format!("broker frame length {len} exceeds maximum {MAX_FRAME_BYTES}"));
    }
    let mut resp_buf = vec![0u8; len];
    stream.read_exact(&mut resp_buf).map_err(|e| e.to_string())?;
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
        eprintln!("Usage:\n  oni-secret run <grantId> -- <command> [args...]\n  oni-secret status\n  oni-secret revoke <grantId>");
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
                    ExitCode::SUCCESS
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
            let lease = match rpc_call("lease.env", json!({ "grantId": grant_id })) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    return ExitCode::FAILURE;
                }
            };

            let mut cmd = Command::new(&cmd_args[0]);
            cmd.args(&cmd_args[1..]);

            if let Some(proxy_url) = lease["proxyUrl"].as_str() {
                for k in ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] {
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
            if let Some(env_map) = lease["env"].as_object() {
                for (k, v) in env_map {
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
