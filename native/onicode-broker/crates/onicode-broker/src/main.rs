#![deny(unsafe_code)]

mod control;
mod http_engine;
mod leases;
mod policy;
mod push_client;
mod scrubber;
mod sealed_actions;
mod ssh_agent;
mod store;
#[allow(unsafe_code)]
mod sys;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::Mutex;

use crate::{
    control::{BrokerMode, BrokerRuntime, reload_persisted_state, run_control_server},
    http_engine::{EphemeralCa, build_upstream_tls_config, start_loopback_proxy},
    leases::LeaseManager,
    push_client::PushGatewayConfig,
    store::BrokerStore,
};

#[derive(Debug, Error)]
pub enum BrokerError {
    #[error("system error: {0}")]
    Sys(String),
    #[error("store error: {0}")]
    Store(String),
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
    #[error("lease expired: {0}")]
    LeaseExpired(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("upstream error: {0}")]
    Upstream(String),
    #[error("protocol error: {0}")]
    Proto(#[from] oni_proto::ProtoError),
}

impl BrokerError {
    pub fn code(&self) -> &'static str {
        match self {
            BrokerError::Sys(_) => "sys_error",
            BrokerError::Store(_) => "store_error",
            BrokerError::Crypto(_) => "crypto_error",
            BrokerError::Unauthorized(_) => "unauthorized",
            BrokerError::PolicyDenied(_) => "policy_denied",
            BrokerError::LeaseExpired(_) => "lease_expired",
            BrokerError::InvalidRequest(_) => "invalid_request",
            BrokerError::Upstream(_) => "upstream_error",
            BrokerError::Proto(_) => "proto_error",
        }
    }
}

#[derive(Parser)]
#[command(
    name = "onicode-broker",
    version,
    about = "Onicode Zero-Exposure Bitwarden Secret Broker"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the broker daemon (isolated separate-UID by default, `--managed` for Tier A default-on, or `--dev`).
    Serve {
        /// Tier A default-on hardened user-mode broker (private app userdata dir, NO unsigned dev RPCs).
        #[arg(long, conflicts_with = "dev")]
        managed: bool,
        /// Local development/test mode only (enables unsigned dev RPCs and $TMPDIR state).
        #[arg(long, conflicts_with = "managed")]
        dev: bool,
        #[arg(long)]
        state_dir: Option<PathBuf>,
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        client_uid: Option<u32>,
    },
    /// Install & start the separate-UID isolated broker daemon (Tier B; requires sudo).
    Install {
        #[arg(long)]
        client_uid: u32,
        #[arg(long)]
        binary_path: Option<String>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Upgrade the installed separate-UID broker binary safely (verifies Developer ID signature on macOS).
    Upgrade {
        /// Path to the newly bundled `onicode-broker` binary inside Onicode.app or CLI install.
        #[arg(long)]
        source: PathBuf,
        #[arg(long)]
        binary_path: Option<String>,
        /// Expected Apple Developer TeamIdentifier (defaults to Onicode team UK58J62H8L).
        #[arg(long, default_value = "UK58J62H8L")]
        expected_team_id: String,
        /// Skip macOS codesign verification (local unsigned dev builds only).
        #[arg(long)]
        skip_signature_check: bool,
    },
    /// Generate a pairing URI or register a hardware approver via the running broker's control socket.
    Pair {
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        state_dir: Option<PathBuf>,
        #[arg(long)]
        approver_key_id: Option<String>,
        #[arg(long)]
        sig_pk_sec1: Option<String>,
        #[arg(long)]
        revoke_pk_sec1: Option<String>,
        #[arg(long)]
        device_label: Option<String>,
        /// Confirm a pending SAS pairing session by pairingId + 6-digit SAS code.
        #[arg(long)]
        confirm_pairing_id: Option<String>,
        #[arg(long)]
        sas: Option<String>,
    },
    /// Print live broker status (talks over UDS without opening SQLite directly as root).
    Status {
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        state_dir: Option<PathBuf>,
    },
    /// Emergency local kill switch: revoke ALL live in-RAM leases AND persisted standing grants.
    RevokeAll {
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        state_dir: Option<PathBuf>,
    },
    /// Clear unattended circuit-breaker suspension on the running broker (requires sudo).
    ClearSuspension {
        #[arg(long)]
        socket: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let cli = Cli::parse();
    if let Err(err) = run(cli).await {
        eprintln!("onicode-broker error: {err}");
        std::process::exit(1);
    }
}

fn resolve_cli_socket(explicit: Option<PathBuf>) -> PathBuf {
    if let Some(p) = explicit {
        return p;
    }
    if let Ok(env_sock) = std::env::var("ONICODE_BROKER_SOCKET")
        && !env_sock.trim().is_empty()
    {
        return PathBuf::from(env_sock);
    }
    let prod = sys::default_production_socket_path();
    if prod.exists() {
        return prod;
    }
    let managed_dir = sys::default_managed_state_dir();
    let managed = sys::default_managed_socket_path(&managed_dir);
    if managed.exists() {
        return managed;
    }
    prod
}

fn cli_uds_rpc(socket_path: &Path, method: &str, params: Value) -> Result<Value, BrokerError> {
    let mut stream = StdUnixStream::connect(socket_path).map_err(|e| {
        BrokerError::Sys(format!(
            "cannot connect to running broker at {}: {e}",
            socket_path.display()
        ))
    })?;
    let req = json!({ "v": 1, "id": 1, "method": method, "params": params });
    let bytes = serde_json::to_vec(&req).map_err(|e| BrokerError::Sys(e.to_string()))?;
    stream
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    stream
        .write_all(&bytes)
        .map_err(|e| BrokerError::Sys(e.to_string()))?;

    let mut len_buf = [0u8; 4];
    stream
        .read_exact(&mut len_buf)
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > control::MAX_FRAME_BYTES {
        return Err(BrokerError::Sys(format!("invalid broker frame len {len}")));
    }
    let mut resp_buf = vec![0u8; len];
    stream
        .read_exact(&mut resp_buf)
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    let resp: Value =
        serde_json::from_slice(&resp_buf).map_err(|e| BrokerError::Sys(e.to_string()))?;
    if let Some(err) = resp.get("err") {
        return Err(BrokerError::Sys(format!(
            "{}: {}",
            err["code"].as_str().unwrap_or("error"),
            err["message"].as_str().unwrap_or("")
        )));
    }
    Ok(resp.get("ok").cloned().unwrap_or(Value::Null))
}

async fn run(cli: Cli) -> Result<(), BrokerError> {
    match cli.command {
        Commands::Serve {
            managed,
            dev,
            state_dir,
            socket,
            client_uid,
        } => {
            let mode = if dev {
                BrokerMode::Dev
            } else if managed {
                BrokerMode::Managed
            } else {
                BrokerMode::Isolated
            };

            let exe = std::env::current_exe()
                .map_err(|e| BrokerError::Sys(format!("current_exe: {e}")))?;
            let binary_sha256 = sys::compute_file_sha256(&exe).unwrap_or_default();

            match mode {
                BrokerMode::Isolated => {
                    sys::harden_process();
                    sys::verify_root_owned_ancestry(&exe)?;
                }
                BrokerMode::Managed => {
                    sys::harden_process();
                }
                BrokerMode::Dev => {}
            }

            let state_dir = state_dir.unwrap_or_else(|| match mode {
                BrokerMode::Dev => {
                    std::env::temp_dir().join(format!("onicode-broker-dev-{}", sys::current_uid()))
                }
                BrokerMode::Managed => sys::default_managed_state_dir(),
                BrokerMode::Isolated => sys::default_production_state_dir(),
            });
            let socket_path = socket.unwrap_or_else(|| match mode {
                BrokerMode::Dev => state_dir.join("control.sock"),
                BrokerMode::Managed => sys::default_managed_socket_path(&state_dir),
                BrokerMode::Isolated => sys::default_production_socket_path(),
            });
            let client_uid = client_uid.unwrap_or_else(sys::current_uid);

            let store = BrokerStore::open(&state_dir)?;
            let ca = Arc::new(EphemeralCa::generate()?);

            let run_dir = socket_path
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| state_dir.clone());
            std::fs::create_dir_all(&run_dir)
                .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", run_dir.display())))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = if mode == BrokerMode::Isolated {
                    0o755
                } else {
                    0o700
                };
                let _ =
                    std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(dir_mode));
            }
            let ca_bundle_path = run_dir.join("ca-bundle.pem");
            let ca_tmp_path = run_dir.join(format!(".ca-bundle.pem.tmp.{}", std::process::id()));
            let mut combined_pem = String::new();
            for existing_roots in [
                "/etc/ssl/cert.pem",
                "/etc/ssl/certs/ca-certificates.crt",
                "/etc/pki/tls/certs/ca-bundle.crt",
            ] {
                if let Ok(roots) = std::fs::read_to_string(existing_roots) {
                    combined_pem.push_str(&roots);
                    combined_pem.push('\n');
                    break;
                }
            }
            if let Ok(extra_path) = std::env::var("ONICODE_BROKER_EXTRA_CA_BUNDLE")
                && !extra_path.trim().is_empty()
                && let Ok(extra_roots) = std::fs::read_to_string(extra_path.trim())
            {
                combined_pem.push_str(&extra_roots);
                combined_pem.push('\n');
            }
            combined_pem.push_str(&ca.ca_cert_pem);
            std::fs::write(&ca_tmp_path, &combined_pem)
                .map_err(|e| BrokerError::Sys(format!("write ca bundle tmp: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ =
                    std::fs::set_permissions(&ca_tmp_path, std::fs::Permissions::from_mode(0o444));
            }
            std::fs::rename(&ca_tmp_path, &ca_bundle_path)
                .map_err(|e| BrokerError::Sys(format!("rename ca bundle: {e}")))?;

            let leases = Arc::new(Mutex::new(LeaseManager::default()));
            let tls_config = build_upstream_tls_config();
            let proxy_port = start_loopback_proxy(
                Arc::clone(&leases),
                Arc::clone(&ca),
                Arc::clone(&tls_config),
            )
            .await?;

            let runtime = Arc::new(BrokerRuntime {
                mode,
                client_uid,
                proxy_port,
                ca_bundle_path: ca_bundle_path.to_string_lossy().into_owned(),
                run_dir,
                binary_sha256,
                store: Mutex::new(store),
                leases,
                pairings: Mutex::new(HashMap::new()),
                tls_config,
                push_config: PushGatewayConfig::from_env(),
            });

            let (reloaded_pending, reloaded_standing) = reload_persisted_state(&runtime).await?;

            tracing::info!(
                socket = %socket_path.display(),
                proxy_port,
                mode = mode.as_str(),
                reloaded_pending,
                reloaded_standing,
                "onicode-broker listening"
            );
            run_control_server(&socket_path, runtime).await
        }

        Commands::Install {
            client_uid,
            binary_path,
            dry_run,
        } => {
            let bin = binary_path.unwrap_or_else(|| {
                #[cfg(target_os = "macos")]
                {
                    "/Library/Application Support/Onicode/onicode-broker".to_string()
                }
                #[cfg(not(target_os = "macos"))]
                {
                    "/usr/local/libexec/onicode-broker".to_string()
                }
            });
            #[cfg(target_os = "macos")]
            let unit = sys::render_launchd_plist(&bin, client_uid);
            #[cfg(not(target_os = "macos"))]
            let unit = sys::render_systemd_unit(&bin, client_uid);

            if dry_run {
                println!("{unit}");
                return Ok(());
            }
            if sys::current_uid() != 0 {
                return Err(BrokerError::Unauthorized(
                    "install must be run via sudo (root required to create separate-UID daemon)"
                        .into(),
                ));
            }
            #[cfg(target_os = "macos")]
            {
                use std::os::unix::fs::PermissionsExt;
                use std::process::Command;
                let user = "_onicode-broker";
                let group = "_onicode-broker";

                // 1. Ensure dedicated `_onicode-broker` group exists and obtain its PrimaryGroupID!
                let group_gid: String = {
                    let existing_gid = Command::new("/usr/bin/dscl")
                        .args([".", "-read", "/Groups/_onicode-broker", "PrimaryGroupID"])
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                        .and_then(|o| {
                            String::from_utf8_lossy(&o.stdout)
                                .split_whitespace()
                                .last()
                                .map(String::from)
                        });
                    if let Some(gid) = existing_gid {
                        gid
                    } else {
                        let free_gid = (350u32..499)
                            .find(|g| {
                                !Command::new("/usr/bin/dscl")
                                    .args([
                                        ".",
                                        "-search",
                                        "/Groups",
                                        "PrimaryGroupID",
                                        &g.to_string(),
                                    ])
                                    .output()
                                    .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
                                    .unwrap_or(true)
                            })
                            .ok_or_else(|| {
                                BrokerError::Sys("no free system GID in 350..499".into())
                            })?
                            .to_string();
                        for args in [
                            vec![".", "-create", "/Groups/_onicode-broker"],
                            vec![
                                ".",
                                "-create",
                                "/Groups/_onicode-broker",
                                "PrimaryGroupID",
                                &free_gid,
                            ],
                            vec![
                                ".",
                                "-create",
                                "/Groups/_onicode-broker",
                                "RealName",
                                "Onicode Zero-Exposure Secret Broker",
                            ],
                        ] {
                            let st = Command::new("/usr/bin/dscl")
                                .args(&args)
                                .status()
                                .map_err(|e| BrokerError::Sys(format!("dscl group failed: {e}")))?;
                            if !st.success() {
                                return Err(BrokerError::Sys(format!(
                                    "dscl {:?} exited with {st}",
                                    args
                                )));
                            }
                        }
                        free_gid
                    }
                };

                // 2. Ensure `_onicode-broker` user exists with PrimaryGroupID matching `_onicode-broker`!
                let user_exists = Command::new("/usr/bin/id")
                    .arg(user)
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !user_exists {
                    let uid_str = (350u32..499)
                        .find(|u| {
                            !Command::new("/usr/bin/dscl")
                                .args([".", "-search", "/Users", "UniqueID", &u.to_string()])
                                .output()
                                .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
                                .unwrap_or(true)
                        })
                        .ok_or_else(|| BrokerError::Sys("no free system UID in 350..499".into()))?
                        .to_string();
                    for args in [
                        vec![".", "-create", "/Users/_onicode-broker"],
                        vec![
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "UniqueID",
                            &uid_str,
                        ],
                        vec![
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "PrimaryGroupID",
                            &group_gid,
                        ],
                        vec![
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "UserShell",
                            "/usr/bin/false",
                        ],
                        vec![
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "NFSHomeDirectory",
                            "/var/empty",
                        ],
                        vec![
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "RealName",
                            "Onicode Zero-Exposure Secret Broker",
                        ],
                    ] {
                        let status = Command::new("/usr/bin/dscl")
                            .args(&args)
                            .status()
                            .map_err(|e| BrokerError::Sys(format!("dscl failed: {e}")))?;
                        if !status.success() {
                            return Err(BrokerError::Sys(format!(
                                "dscl {:?} exited with {status}",
                                args
                            )));
                        }
                    }
                } else {
                    let _ = Command::new("/usr/bin/dscl")
                        .args([
                            ".",
                            "-create",
                            "/Users/_onicode-broker",
                            "PrimaryGroupID",
                            &group_gid,
                        ])
                        .status();
                }

                // 3. Create non-volatile parent + state (0700) + run (0755) dirs surviving macOS reboots!
                std::fs::create_dir_all("/var/db/onicode-broker")
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
                std::fs::set_permissions(
                    "/var/db/onicode-broker",
                    std::fs::Permissions::from_mode(0o755),
                )
                .map_err(|e| BrokerError::Sys(e.to_string()))?;
                let _ = Command::new("/usr/sbin/chown")
                    .args(["root:wheel", "/var/db/onicode-broker"])
                    .status();

                for (dir, mode) in [
                    ("/var/db/onicode-broker/state", 0o700u32),
                    ("/var/db/onicode-broker/run", 0o755u32),
                ] {
                    std::fs::create_dir_all(dir).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let chown = Command::new("/usr/sbin/chown")
                        .args([format!("{user}:{group}"), dir.to_string()])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("chown {dir}: {e}")))?;
                    if !chown.success() {
                        return Err(BrokerError::Sys(format!("chown {dir} failed")));
                    }
                }

                if let Ok(exe) = std::env::current_exe()
                    && exe != Path::new(&bin)
                {
                    if let Some(parent) = Path::new(&bin).parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| BrokerError::Sys(e.to_string()))?;
                        let _ = std::fs::set_permissions(
                            parent,
                            std::fs::Permissions::from_mode(0o755),
                        );
                        let _ = Command::new("/usr/sbin/chown")
                            .args(["root:wheel", &parent.to_string_lossy()])
                            .status();
                    }
                    std::fs::copy(&exe, &bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let _ = Command::new("/usr/sbin/chown")
                        .args(["root:wheel", &bin])
                        .status();
                }

                let plist_path = "/Library/LaunchDaemons/dev.aislopware.onicode.broker.plist";
                std::fs::write(plist_path, unit).map_err(|e| BrokerError::Sys(e.to_string()))?;
                std::fs::set_permissions(plist_path, std::fs::Permissions::from_mode(0o644))
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
                let _ = Command::new("/usr/sbin/chown")
                    .args(["root:wheel", plist_path])
                    .status();
                let _ = Command::new("/bin/launchctl")
                    .args(["bootout", "system/dev.aislopware.onicode.broker"])
                    .status();
                let boot = Command::new("/bin/launchctl")
                    .args(["bootstrap", "system", plist_path])
                    .status()
                    .map_err(|e| BrokerError::Sys(format!("launchctl bootstrap: {e}")))?;
                if !boot.success() {
                    return Err(BrokerError::Sys(format!(
                        "launchctl bootstrap {plist_path} failed; check `sudo launchctl print system/dev.aislopware.onicode.broker`"
                    )));
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                use std::os::unix::fs::PermissionsExt;
                use std::process::Command;
                let user = "onicode-broker";
                let user_exists = Command::new("id")
                    .arg(user)
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !user_exists {
                    let st = Command::new("useradd")
                        .args([
                            "--system",
                            "--no-create-home",
                            "--shell",
                            "/usr/sbin/nologin",
                            user,
                        ])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("useradd: {e}")))?;
                    if !st.success() {
                        return Err(BrokerError::Sys("useradd onicode-broker failed".into()));
                    }
                }
                for (dir, mode) in [
                    ("/var/lib/onicode-broker", 0o700u32),
                    ("/run/onicode-broker", 0o755u32),
                ] {
                    std::fs::create_dir_all(dir).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let chown = Command::new("chown")
                        .args([format!("{user}:{user}"), dir.to_string()])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("chown {dir}: {e}")))?;
                    if !chown.success() {
                        return Err(BrokerError::Sys(format!("chown {dir} failed")));
                    }
                }
                if let Ok(exe) = std::env::current_exe()
                    && exe != Path::new(&bin)
                {
                    if let Some(parent) = Path::new(&bin).parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    }
                    std::fs::copy(&exe, &bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                }
                std::fs::write("/etc/systemd/system/onicode-broker.service", unit)
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
                let _ = Command::new("systemctl").args(["daemon-reload"]).status();
                let en = Command::new("systemctl")
                    .args(["enable", "--now", "onicode-broker.service"])
                    .status()
                    .map_err(|e| BrokerError::Sys(format!("systemctl enable: {e}")))?;
                if !en.success() {
                    return Err(BrokerError::Sys(
                        "systemctl enable --now onicode-broker.service failed".into(),
                    ));
                }
            }
            println!(
                "Installed and started isolated broker service for binary {bin} (client_uid={client_uid})."
            );
            Ok(())
        }

        Commands::Upgrade {
            source,
            binary_path,
            expected_team_id,
            skip_signature_check,
        } => {
            if sys::current_uid() != 0 {
                return Err(BrokerError::Unauthorized(
                    "upgrade must be run via sudo".into(),
                ));
            }
            if !source.is_file() {
                return Err(BrokerError::InvalidRequest(format!(
                    "source binary {} does not exist",
                    source.display()
                )));
            }
            #[cfg(target_os = "macos")]
            if !skip_signature_check {
                sys::verify_macos_developer_id_signature(&source, &expected_team_id)?;
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (&expected_team_id, skip_signature_check);

            let target = binary_path.unwrap_or_else(|| {
                #[cfg(target_os = "macos")]
                {
                    "/Library/Application Support/Onicode/onicode-broker".to_string()
                }
                #[cfg(not(target_os = "macos"))]
                {
                    "/usr/local/libexec/onicode-broker".to_string()
                }
            });
            let target_path = Path::new(&target);
            let tmp_dest = target_path.with_extension("upgrade.tmp");
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::copy(&source, &tmp_dest)
                    .map_err(|e| BrokerError::Sys(format!("copy upgrade binary: {e}")))?;
                std::fs::set_permissions(&tmp_dest, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
                #[cfg(target_os = "macos")]
                {
                    let _ = std::process::Command::new("/usr/sbin/chown")
                        .args(["root:wheel", &tmp_dest.to_string_lossy()])
                        .status();
                }
                std::fs::rename(&tmp_dest, target_path)
                    .map_err(|e| BrokerError::Sys(format!("atomic replace binary: {e}")))?;
            }
            #[cfg(target_os = "macos")]
            {
                let _ = std::process::Command::new("/bin/launchctl")
                    .args(["kickstart", "-k", "system/dev.aislopware.onicode.broker"])
                    .status();
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = std::process::Command::new("systemctl")
                    .args(["restart", "onicode-broker.service"])
                    .status();
            }
            println!(
                "Upgraded isolated broker binary at {target} (sha256={}).",
                sys::compute_file_sha256(target_path).unwrap_or_default()
            );
            Ok(())
        }

        Commands::Pair {
            socket,
            state_dir,
            approver_key_id,
            sig_pk_sec1,
            revoke_pk_sec1,
            device_label,
            confirm_pairing_id,
            sas,
        } => {
            let sock = resolve_cli_socket(socket);
            if let (Some(pid), Some(code)) = (confirm_pairing_id, sas) {
                let res = cli_uds_rpc(
                    &sock,
                    "approver.pair_confirm",
                    json!({ "pairingId": pid, "sas": code }),
                )?;
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
                return Ok(());
            }
            if let (Some(kid_b64), Some(sig_b64)) = (approver_key_id, sig_pk_sec1) {
                if sock.exists() {
                    let res = cli_uds_rpc(
                        &sock,
                        "approver.pair_direct",
                        json!({
                            "apprKeyIdB64": kid_b64,
                            "sigPkSec1B64": sig_b64,
                            "revokePkSec1B64": revoke_pk_sec1,
                            "deviceLabel": device_label.unwrap_or_else(|| "Paired Approver".into()),
                        }),
                    )?;
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                    return Ok(());
                }
                let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
                let store = BrokerStore::open(&dir)?;
                let appr_key_id = B64URL.decode(kid_b64).map_err(|e| {
                    BrokerError::InvalidRequest(format!("bad approver_key_id: {e}"))
                })?;
                let sig_pk = B64URL
                    .decode(sig_b64)
                    .map_err(|e| BrokerError::InvalidRequest(format!("bad sig_pk_sec1: {e}")))?;
                let rev_pk = match revoke_pk_sec1 {
                    Some(b) => B64URL.decode(b).map_err(|e| {
                        BrokerError::InvalidRequest(format!("bad revoke_pk_sec1: {e}"))
                    })?,
                    None => sig_pk.clone(),
                };
                store.register_approver(&crate::store::PairedApprover {
                    appr_key_id,
                    device_label: device_label.unwrap_or_else(|| "Paired Approver".into()),
                    sig_pk_sec1: sig_pk,
                    revoke_pk_sec1: rev_pk,
                    last_counter: 0,
                    revoked: false,
                    paired_at: leases::now_unix_secs(),
                })?;
                println!("Registered paired hardware approver.");
                return Ok(());
            }
            // Start a real challenge-bound pairing session on the running daemon!
            let res = cli_uds_rpc(&sock, "approver.pair_start", json!({}))?;
            println!("{}", res["uri"].as_str().unwrap_or(""));
            Ok(())
        }

        Commands::Status { socket, state_dir } => {
            let sock = resolve_cli_socket(socket);
            if sock.exists() {
                let res = cli_uds_rpc(&sock, "status", json!({}))?;
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
                return Ok(());
            }
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
            let (count, head) = store.verify_audit_chain()?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "running": false,
                    "brokerId": hex::encode(store.broker_id),
                    "approvers": store.list_approvers()?.len(),
                    "auditCount": count,
                    "auditHeadHex": hex::encode(head),
                }))
                .unwrap()
            );
            Ok(())
        }

        Commands::RevokeAll { socket, state_dir } => {
            let sock = resolve_cli_socket(socket);
            if sock.exists() {
                let res = cli_uds_rpc(&sock, "lease.revoke_all", json!({}))?;
                println!(
                    "Revoked {} active RAM lease(s) and {} standing grant(s).",
                    res["revoked"].as_u64().unwrap_or(0),
                    res["standingRevoked"].as_u64().unwrap_or(0)
                );
                return Ok(());
            }
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
            let n = store.revoke_all_standing_grants()?;
            println!("Broker offline; revoked {n} persisted standing grant(s).");
            Ok(())
        }

        Commands::ClearSuspension { socket } => {
            let sock = resolve_cli_socket(socket);
            let res = cli_uds_rpc(&sock, "admin.clear_suspension", json!({}))?;
            println!("{}", serde_json::to_string_pretty(&res).unwrap());
            Ok(())
        }
    }
}
