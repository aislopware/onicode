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
    /// Generate a TTY pairing QR payload for registering a hardware approving device (requires sudo in prod).
    Pair {
        #[arg(long)]
        state_dir: Option<PathBuf>,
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
            // Write public-only combined CA bundle (system roots + ephemeral CA public cert).
            let ca_bundle_path = state_dir.join("ca-bundle.pem");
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
            std::fs::write(&ca_bundle_path, &combined_pem)
                .map_err(|e| BrokerError::Sys(format!("write ca bundle: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&ca_bundle_path, std::fs::Permissions::from_mode(0o444));
            }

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
                std::fs::write("/Library/LaunchDaemons/dev.aislopware.onicode.broker.plist", unit)
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
            }
            #[cfg(not(target_os = "macos"))]
            {
                std::fs::write("/etc/systemd/system/onicode-broker.service", unit)
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
            }
            println!("Installed broker service unit for binary {bin} (client_uid={client_uid}).");
            Ok(())
        }

        Commands::Pair { state_dir } => {
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = BrokerStore::open(&dir)?;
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
