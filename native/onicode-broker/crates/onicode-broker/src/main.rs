#![deny(unsafe_code)]

mod control;
mod http_engine;
#[allow(dead_code)]
mod leases;
#[allow(dead_code)]
mod policy;
#[allow(dead_code)]
mod push_client;
mod scrubber;
#[allow(dead_code)]
mod sealed_actions;
#[allow(dead_code)]
mod ssh_agent;
mod store;
#[allow(unsafe_code, dead_code)]
mod sys;

use std::path::PathBuf;
use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use clap::{Parser, Subcommand};
use thiserror::Error;
use tokio::sync::Mutex;

use crate::{
    control::{BrokerRuntime, run_control_server},
    http_engine::{EphemeralCa, build_upstream_tls_config, start_loopback_proxy},
    leases::LeaseManager,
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
#[command(name = "onicode-broker", about = "Onicode Zero-Exposure Separate-UID Bitwarden Broker")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the broker daemon (production separate-UID or `--dev` local testing).
    Serve {
        #[arg(long)]
        dev: bool,
        #[arg(long)]
        state_dir: Option<PathBuf>,
        #[arg(long)]
        socket: Option<PathBuf>,
        #[arg(long)]
        client_uid: Option<u32>,
    },
    /// Print LaunchDaemon / systemd installation manifest and verify root-owned paths.
    Install {
        #[arg(long)]
        client_uid: u32,
        #[arg(long)]
        binary_path: Option<String>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Generate a TTY pairing QR payload or register a paired hardware approver (requires sudo in prod).
    Pair {
        #[arg(long)]
        state_dir: Option<PathBuf>,
        /// Base64URL approver key ID (16 bytes) to register
        #[arg(long)]
        approver_key_id: Option<String>,
        /// Base64URL uncompressed SEC1 P-256 signing public key (65 bytes)
        #[arg(long)]
        sig_pk_sec1: Option<String>,
        /// Base64URL uncompressed SEC1 P-256 revocation public key (65 bytes)
        #[arg(long)]
        revoke_pk_sec1: Option<String>,
        /// Friendly device label (e.g. "iPhone 16 Pro")
        #[arg(long)]
        device_label: Option<String>,
    },
    /// Print broker identity and audit chain head.
    Status {
        #[arg(long)]
        state_dir: Option<PathBuf>,
    },
    /// Emergency local kill switch: revoke all standing grants in broker DB.
    RevokeAll {
        #[arg(long)]
        state_dir: Option<PathBuf>,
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

async fn run(cli: Cli) -> Result<(), BrokerError> {
    match cli.command {
        Commands::Serve {
            dev,
            state_dir,
            socket,
            client_uid,
        } => {
            if !dev {
                sys::harden_process();
                let exe = std::env::current_exe()
                    .map_err(|e| BrokerError::Sys(format!("current_exe: {e}")))?;
                sys::verify_root_owned_ancestry(&exe)?;
            }

            let state_dir = state_dir.unwrap_or_else(|| {
                if dev {
                    std::env::temp_dir().join(format!("onicode-broker-dev-{}", sys::current_uid()))
                } else {
                    sys::default_production_state_dir()
                }
            });
            let socket_path = socket.unwrap_or_else(|| {
                if dev {
                    state_dir.join("control.sock")
                } else {
                    sys::default_production_socket_path()
                }
            });
            let client_uid = client_uid.unwrap_or_else(sys::current_uid);

            let store = BrokerStore::open(&state_dir)?;
            let ca = Arc::new(EphemeralCa::generate()?);
            // Write public-only combined CA bundle atomically into the client-readable socket dir (`0755`),
            // avoiding `EACCES` on restarts (0444 overwrite) and `0700` state_dir traversal errors.
            let run_dir = socket_path
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| state_dir.clone());
            std::fs::create_dir_all(&run_dir)
                .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", run_dir.display())))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // Keep dev run_dir owner-only (0700); production separate-UID mode needs 0755 so
                // `client_uid` can traverse to `control.sock` & `ca-bundle.pem`.
                let mode = if dev { 0o700 } else { 0o755 };
                let _ = std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(mode));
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
            combined_pem.push_str(&ca.ca_cert_pem);
            std::fs::write(&ca_tmp_path, &combined_pem)
                .map_err(|e| BrokerError::Sys(format!("write ca bundle tmp: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&ca_tmp_path, std::fs::Permissions::from_mode(0o444));
            }
            std::fs::rename(&ca_tmp_path, &ca_bundle_path)
                .map_err(|e| BrokerError::Sys(format!("rename ca bundle: {e}")))?;

            let leases = Arc::new(Mutex::new(LeaseManager::default()));
            let tls_config = build_upstream_tls_config();
            let proxy_port =
                start_loopback_proxy(Arc::clone(&leases), Arc::clone(&ca), Arc::clone(&tls_config))
                    .await?;

            let runtime = Arc::new(BrokerRuntime {
                dev_mode: dev,
                client_uid,
                proxy_port,
                ca_bundle_path: ca_bundle_path.to_string_lossy().into_owned(),
                store: Mutex::new(store),
                leases,
                tls_config,
            });

            tracing::info!(
                socket = %socket_path.display(),
                proxy_port,
                dev,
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
                    "install must be run via sudo (root required to create separate-UID daemon)".into(),
                ));
            }
            #[cfg(target_os = "macos")]
            {
                use std::os::unix::fs::PermissionsExt;
                use std::process::Command;
                let user = "_onicode-broker";
                let user_exists = Command::new("/usr/bin/id")
                    .arg(user)
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !user_exists {
                    // Allocate a free system UID in 300..499 via dscl.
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
                        vec![".", "-create", "/Users/_onicode-broker", "UniqueID", &uid_str],
                        vec![".", "-create", "/Users/_onicode-broker", "PrimaryGroupID", "20"],
                        vec![".", "-create", "/Users/_onicode-broker", "UserShell", "/usr/bin/false"],
                        vec![".", "-create", "/Users/_onicode-broker", "NFSHomeDirectory", "/var/empty"],
                        vec![".", "-create", "/Users/_onicode-broker", "RealName", "Onicode Zero-Exposure Secret Broker"],
                    ] {
                        let status = Command::new("/usr/bin/dscl")
                            .args(&args)
                            .status()
                            .map_err(|e| BrokerError::Sys(format!("dscl failed: {e}")))?;
                        if !status.success() {
                            return Err(BrokerError::Sys(format!("dscl {:?} exited with {status}", args)));
                        }
                    }
                }
                for (dir, mode) in [
                    ("/var/db/onicode-broker", 0o700u32),
                    ("/var/run/onicode-broker", 0o755u32),
                ] {
                    std::fs::create_dir_all(dir).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let chown = Command::new("/usr/sbin/chown")
                        .args([format!("{user}:wheel"), dir.to_string()])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("chown {dir}: {e}")))?;
                    if !chown.success() {
                        return Err(BrokerError::Sys(format!("chown {dir} failed")));
                    }
                }
                if let Ok(exe) = std::env::current_exe()
                    && exe != PathBuf::from(&bin)
                {
                    if let Some(parent) = PathBuf::from(&bin).parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    }
                    std::fs::copy(&exe, &bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                }
                let plist_path = "/Library/LaunchDaemons/dev.aislopware.onicode.broker.plist";
                std::fs::write(plist_path, unit).map_err(|e| BrokerError::Sys(e.to_string()))?;
                std::fs::set_permissions(plist_path, std::fs::Permissions::from_mode(0o644))
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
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
                        .args(["--system", "--no-create-home", "--shell", "/usr/sbin/nologin", user])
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
                    && exe != PathBuf::from(&bin)
                {
                    if let Some(parent) = PathBuf::from(&bin).parent() {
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
                    return Err(BrokerError::Sys("systemctl enable --now onicode-broker.service failed".into()));
                }
            }
            println!("Installed and started broker service unit for binary {bin} (client_uid={client_uid}).");
            Ok(())
        }

        Commands::Pair {
            state_dir,
            approver_key_id,
            sig_pk_sec1,
            revoke_pk_sec1,
            device_label,
        } => {
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
            if let (Some(kid_b64), Some(sig_b64)) = (approver_key_id, sig_pk_sec1) {
                let appr_key_id = B64URL
                    .decode(kid_b64)
                    .map_err(|e| BrokerError::InvalidRequest(format!("bad approver_key_id: {e}")))?;
                let sig_pk = B64URL
                    .decode(sig_b64)
                    .map_err(|e| BrokerError::InvalidRequest(format!("bad sig_pk_sec1: {e}")))?;
                let rev_pk = match revoke_pk_sec1 {
                    Some(b) => B64URL
                        .decode(b)
                        .map_err(|e| BrokerError::InvalidRequest(format!("bad revoke_pk_sec1: {e}")))?,
                    None => sig_pk.clone(),
                };
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                store.register_approver(&crate::store::PairedApprover {
                    appr_key_id,
                    device_label: device_label.unwrap_or_else(|| "Paired Approver".into()),
                    sig_pk_sec1: sig_pk,
                    revoke_pk_sec1: rev_pk,
                    last_counter: 0,
                    revoked: false,
                    paired_at: now,
                })?;
                println!("Registered paired hardware approver.");
                return Ok(());
            }
            let uri = format!(
                "onicode://broker-pair?id={}&sig={}&kem={}",
                hex::encode(store.broker_id),
                B64URL.encode(store.ed_verifying_key().to_bytes()),
                B64URL.encode(store.static_kem_pk),
            );
            println!("{uri}");
            Ok(())
        }

        Commands::Status { state_dir } => {
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
            let (count, head) = store.verify_audit_chain()?;
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "brokerId": hex::encode(store.broker_id),
                    "approvers": store.list_approvers()?.len(),
                    "auditCount": count,
                    "auditHeadHex": hex::encode(head),
                }))
                .unwrap()
            );
            Ok(())
        }

        Commands::RevokeAll { state_dir } => {
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
            let n = store.revoke_all_standing_grants()?;
            println!("Revoked {n} standing grant(s).");
            Ok(())
        }
    }
}
