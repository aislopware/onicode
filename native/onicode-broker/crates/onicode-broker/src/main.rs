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
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::Mutex;

use crate::{
    control::{
        BrokerMode, BrokerRuntime, UnattendedTripSink, reload_persisted_state, run_control_server,
    },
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
    #[error("authorization required: {0}")]
    AuthorizationRequired(String),
    #[error("sas mismatch: {0}")]
    SasMismatch(String),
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
            BrokerError::AuthorizationRequired(_) => "authorization_required",
            BrokerError::SasMismatch(_) => "sas_mismatch",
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
        /// Exit cleanly when stdin reaches EOF (used by parent server supervision in `--managed` mode).
        #[arg(long)]
        exit_on_stdin_eof: bool,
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

fn read_private_socket_pointer(broker_dir: &Path) -> Option<PathBuf> {
    #[cfg(unix)]
    {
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
    #[cfg(not(unix))]
    {
        let _ = broker_dir;
        None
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
    let mut managed_dirs: Vec<PathBuf> = vec![sys::default_managed_state_dir()];
    if let Ok(oni_home) = std::env::var("ONICODE_HOME")
        && !oni_home.trim().is_empty()
    {
        let home_base = PathBuf::from(oni_home.trim());
        managed_dirs.push(home_base.join("userdata").join("broker"));
        managed_dirs.push(home_base.join("broker"));
    }
    for dir in &managed_dirs {
        if let Some(pointed) = read_private_socket_pointer(dir) {
            return pointed;
        }
        let direct = sys::default_managed_socket_path(dir);
        if direct.exists() {
            return direct;
        }
    }
    prod
}

#[cfg(target_os = "macos")]
fn extract_client_uid_from_plist(plist_xml: &str) -> Option<u32> {
    let mut lines = plist_xml.lines();
    while let Some(line) = lines.next() {
        if line.trim() == "<string>--client-uid</string>"
            && let Some(next) = lines.next()
            && let Some(inner) = next
                .trim()
                .strip_prefix("<string>")
                .and_then(|s| s.strip_suffix("</string>"))
            && let Ok(uid) = inner.trim().parse::<u32>()
        {
            return Some(uid);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn plist_uses_legacy_paths(plist_xml: &str) -> bool {
    plist_xml.contains("/var/run/onicode-broker")
        || plist_xml.contains("<string>/var/db/onicode-broker</string>")
}

fn cli_uds_rpc(socket_path: &Path, method: &str, params: Value) -> Result<Value, BrokerError> {
    let mut stream = StdUnixStream::connect(socket_path).map_err(|e| {
        BrokerError::Sys(format!(
            "cannot connect to running broker at {}: {e}",
            socket_path.display()
        ))
    })?;
    let io_timeout = Some(Duration::from_secs(15));
    let _ = stream.set_read_timeout(io_timeout);
    let _ = stream.set_write_timeout(io_timeout);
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

/// Ensure offline CLI operations never open SQLite as root inside a state directory owned by
/// `_onicode-broker` (which would create root-owned `-wal`/`-shm` files breaking the daemon).
fn open_store_offline_safely(dir: &Path) -> Result<BrokerStore, BrokerError> {
    if dir.exists() {
        let owner = sys::path_owner_uid(dir)?;
        let cur = sys::current_uid();
        if owner != cur {
            return Err(BrokerError::Unauthorized(format!(
                "refusing to open offline SQLite store at {} as uid {cur} (dir owned by uid {owner}); start the broker daemon and talk over UDS instead",
                dir.display()
            )));
        }
    }
    BrokerStore::open(dir)
}

async fn run(cli: Cli) -> Result<(), BrokerError> {
    match cli.command {
        Commands::Serve {
            managed,
            dev,
            state_dir,
            socket,
            client_uid,
            exit_on_stdin_eof,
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

            std::fs::create_dir_all(&state_dir)
                .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", state_dir.display())))?;
            sys::verify_owned_dir(&state_dir, 0o700)?;
            let _state_lock = sys::acquire_exclusive_lock(&state_dir.join("broker.lock"))?;
            let store = Arc::new(Mutex::new(BrokerStore::open(&state_dir)?));
            let ca = Arc::new(EphemeralCa::generate()?);

            let run_dir = socket_path
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| state_dir.clone());
            std::fs::create_dir_all(&run_dir)
                .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", run_dir.display())))?;
            let dir_mode = if mode == BrokerMode::Isolated {
                0o755
            } else {
                0o700
            };
            sys::verify_owned_dir(&run_dir, dir_mode)?;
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
            let push_config = PushGatewayConfig::from_env();
            let trip_sink = UnattendedTripSink {
                store: Arc::clone(&store),
                tls_config: Arc::clone(&tls_config),
                push_config: push_config.clone(),
            };
            let proxy_port = start_loopback_proxy(
                Arc::clone(&leases),
                Arc::clone(&ca),
                Arc::clone(&tls_config),
                Some(trip_sink),
            )
            .await?;

            let runtime = Arc::new(BrokerRuntime {
                mode,
                client_uid,
                proxy_port,
                ca_bundle_path: ca_bundle_path.to_string_lossy().into_owned(),
                run_dir,
                binary_sha256,
                store,
                leases,
                pairings: Mutex::new(HashMap::new()),
                tls_config,
                push_config,
            });

            let (reloaded_pending, reloaded_standing) = reload_persisted_state(&runtime).await?;

            // Periodic 30s background sweeper so expired leases, SSH agent sockets, overnight passes,
            // and persisted pending requests are cleaned up promptly even when idle.
            let sweep_rt = Arc::clone(&runtime);
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_secs(30));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    ticker.tick().await;
                    let now = leases::now_unix_secs();
                    {
                        let mut mgr = sweep_rt.leases.lock().await;
                        mgr.sweep_expired(now);
                    }
                    if sweep_rt.mode == BrokerMode::Isolated {
                        let store = sweep_rt.store.lock().await;
                        let _ = store.sweep_expired_pending_requests(now);
                    }
                }
            });

            let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

            // Graceful SIGTERM/SIGINT shutdown so leases & ephemeral SSH agent sockets are zeroized
            // and control.sock is removed cleanly.
            let sig_tx = shutdown_tx.clone();
            tokio::spawn(async move {
                #[cfg(unix)]
                {
                    use tokio::signal::unix::{SignalKind, signal};
                    let mut term = signal(SignalKind::terminate()).ok();
                    let mut interrupt = signal(SignalKind::interrupt()).ok();
                    tokio::select! {
                        _ = async {
                            if let Some(ref mut s) = term {
                                s.recv().await;
                            } else {
                                std::future::pending::<()>().await;
                            }
                        } => {}
                        _ = async {
                            if let Some(ref mut s) = interrupt {
                                s.recv().await;
                            } else {
                                std::future::pending::<()>().await;
                            }
                        } => {}
                    }
                    let _ = sig_tx.send(true);
                }
            });

            // Parent-death watchdog: when supervised with `--exit-on-stdin-eof`, kernel closes
            // stdin pipe immediately on parent crash / SIGKILL so the managed broker never orphans.
            if exit_on_stdin_eof {
                let eof_tx = shutdown_tx.clone();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 64];
                    let mut stdin = std::io::stdin().lock();
                    loop {
                        match stdin.read(&mut buf) {
                            Ok(0) | Err(_) => {
                                let _ = eof_tx.send(true);
                                break;
                            }
                            Ok(_) => {}
                        }
                    }
                });
            }

            tracing::info!(
                socket = %socket_path.display(),
                proxy_port,
                mode = mode.as_str(),
                reloaded_pending,
                reloaded_standing,
                "onicode-broker listening"
            );
            let res = run_control_server(&socket_path, Arc::clone(&runtime), shutdown_rx).await;
            // Explicitly clear live leases (dropping ephemeral SSH agent sockets & zeroizing memory).
            {
                let mut mgr = runtime.leases.lock().await;
                mgr.revoke_all();
            }
            let _ = std::fs::remove_file(&socket_path);
            drop(_state_lock);
            res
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
                    let tmp_bin = Path::new(&bin).with_extension("install.tmp");
                    std::fs::copy(&exe, &tmp_bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let chown_bin = Command::new("/usr/sbin/chown")
                        .args(["root:wheel", &tmp_bin.to_string_lossy()])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("chown binary: {e}")))?;
                    if !chown_bin.success() {
                        let _ = std::fs::remove_file(&tmp_bin);
                        return Err(BrokerError::Sys(
                            "chown root:wheel on installed binary failed".into(),
                        ));
                    }
                    std::fs::rename(&tmp_bin, &bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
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
                    let tmp_bin = Path::new(&bin).with_extension("install.tmp");
                    std::fs::copy(&exe, &tmp_bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    std::fs::rename(&tmp_bin, &bin).map_err(|e| BrokerError::Sys(e.to_string()))?;
                }
                std::fs::write("/etc/systemd/system/onicode-broker.service", unit)
                    .map_err(|e| BrokerError::Sys(e.to_string()))?;
                let _ = Command::new("systemctl").args(["daemon-reload"]).status();
                let en = Command::new("systemctl")
                    .args(["enable", "onicode-broker.service"])
                    .status()
                    .map_err(|e| BrokerError::Sys(format!("systemctl enable: {e}")))?;
                if !en.success() {
                    return Err(BrokerError::Sys(
                        "systemctl enable onicode-broker.service failed".into(),
                    ));
                }
                let restart = Command::new("systemctl")
                    .args(["restart", "onicode-broker.service"])
                    .status()
                    .map_err(|e| BrokerError::Sys(format!("systemctl restart: {e}")))?;
                if !restart.success() {
                    return Err(BrokerError::Sys(
                        "systemctl restart onicode-broker.service failed".into(),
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
            if let Some(parent) = target_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", parent.display())))?;
            }
            // Copy into root-owned staging file FIRST, verify signature on the immutable staging
            // file (eliminating user-dir TOCTOU swap!), then atomically rename into place.
            let tmp_dest =
                target_path.with_extension(format!("upgrade.tmp.{}", std::process::id()));
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::copy(&source, &tmp_dest)
                    .map_err(|e| BrokerError::Sys(format!("copy upgrade binary: {e}")))?;
                std::fs::set_permissions(&tmp_dest, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| {
                        let _ = std::fs::remove_file(&tmp_dest);
                        BrokerError::Sys(e.to_string())
                    })?;
                #[cfg(target_os = "macos")]
                {
                    let ch = std::process::Command::new("/usr/sbin/chown")
                        .args(["root:wheel", &tmp_dest.to_string_lossy()])
                        .status()
                        .map_err(|e| {
                            let _ = std::fs::remove_file(&tmp_dest);
                            BrokerError::Sys(format!("chown staging binary: {e}"))
                        })?;
                    if !ch.success() {
                        let _ = std::fs::remove_file(&tmp_dest);
                        return Err(BrokerError::Sys(
                            "chown root:wheel on staging binary failed".into(),
                        ));
                    }
                    if !skip_signature_check
                        && let Err(e) =
                            sys::verify_macos_developer_id_signature(&tmp_dest, &expected_team_id)
                    {
                        let _ = std::fs::remove_file(&tmp_dest);
                        return Err(e);
                    }
                }
                #[cfg(not(target_os = "macos"))]
                let _ = (&expected_team_id, skip_signature_check);

                std::fs::rename(&tmp_dest, target_path).map_err(|e| {
                    let _ = std::fs::remove_file(&tmp_dest);
                    BrokerError::Sys(format!("atomic replace binary: {e}"))
                })?;
            }
            #[cfg(target_os = "macos")]
            {
                use std::os::unix::fs::PermissionsExt;
                use std::process::Command;

                // Ensure upgraded installs prepare the non-volatile `/var/db/onicode-broker/{state,run}`
                // layout (0755 root:wheel parent so non-root clients can traverse to `run/control.sock`)
                // and migrate any legacy `/var/db/onicode-broker/broker.db` while the daemon is stopped!
                let base_dir = Path::new("/var/db/onicode-broker");
                let state_dir_p = base_dir.join("state");
                let run_dir_p = base_dir.join("run");
                let legacy_db = base_dir.join("broker.db");
                let new_db = state_dir_p.join("broker.db");

                if base_dir.exists() {
                    let _ =
                        std::fs::set_permissions(base_dir, std::fs::Permissions::from_mode(0o755));
                    let _ = Command::new("/usr/sbin/chown")
                        .args(["root:wheel", "/var/db/onicode-broker"])
                        .status();
                }
                for (dir, mode) in [(&state_dir_p, 0o700u32), (&run_dir_p, 0o755u32)] {
                    std::fs::create_dir_all(dir)
                        .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", dir.display())))?;
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode))
                        .map_err(|e| BrokerError::Sys(e.to_string()))?;
                    let _ = Command::new("/usr/sbin/chown")
                        .args(["_onicode-broker:_onicode-broker", &dir.to_string_lossy()])
                        .status();
                }

                let plist_path = "/Library/LaunchDaemons/dev.aislopware.onicode.broker.plist";
                let existing_plist = std::fs::read_to_string(plist_path).ok();
                let needs_plist_migration = existing_plist
                    .as_deref()
                    .is_some_and(plist_uses_legacy_paths);
                let needs_db_migration = legacy_db.is_file() && !new_db.exists();

                if needs_db_migration || needs_plist_migration {
                    // Stop running daemon before moving SQLite files or rewriting the LaunchDaemon plist
                    // so WAL/SHM stay consistent and launchd picks up the migrated paths cleanly.
                    let _ = Command::new("/bin/launchctl")
                        .args(["bootout", "system/dev.aislopware.onicode.broker"])
                        .status();
                    if needs_db_migration {
                        for suffix in ["", "-wal", "-shm"] {
                            let src = base_dir.join(format!("broker.db{suffix}"));
                            let dst = state_dir_p.join(format!("broker.db{suffix}"));
                            if src.exists() {
                                std::fs::rename(&src, &dst).map_err(|e| {
                                    BrokerError::Sys(format!(
                                        "migrate {} -> {}: {e}",
                                        src.display(),
                                        dst.display()
                                    ))
                                })?;
                                let _ = Command::new("/usr/sbin/chown")
                                    .args([
                                        "_onicode-broker:_onicode-broker",
                                        &dst.to_string_lossy(),
                                    ])
                                    .status();
                            }
                        }
                    }
                    if needs_plist_migration {
                        let preserved_uid = existing_plist
                            .as_deref()
                            .and_then(extract_client_uid_from_plist)
                            .or_else(|| {
                                std::env::var("SUDO_UID")
                                    .ok()
                                    .and_then(|s| s.parse::<u32>().ok())
                            })
                            .unwrap_or(501);
                        let updated_plist = sys::render_launchd_plist(&target, preserved_uid);
                        std::fs::write(plist_path, updated_plist).map_err(|e| {
                            BrokerError::Sys(format!("rewrite migrated plist {plist_path}: {e}"))
                        })?;
                        std::fs::set_permissions(
                            plist_path,
                            std::fs::Permissions::from_mode(0o644),
                        )
                        .map_err(|e| BrokerError::Sys(format!("chmod plist {plist_path}: {e}")))?;
                        let _ = Command::new("/usr/sbin/chown")
                            .args(["root:wheel", plist_path])
                            .status();
                    }
                    if Path::new(plist_path).exists() {
                        let boot = Command::new("/bin/launchctl")
                            .args(["bootstrap", "system", plist_path])
                            .status()
                            .map_err(|e| BrokerError::Sys(format!("launchctl bootstrap: {e}")))?;
                        if !boot.success() {
                            return Err(BrokerError::Sys(format!(
                                "launchctl bootstrap failed after migration with {boot}"
                            )));
                        }
                    }
                } else {
                    let st = Command::new("/bin/launchctl")
                        .args(["kickstart", "-k", "system/dev.aislopware.onicode.broker"])
                        .status()
                        .map_err(|e| BrokerError::Sys(format!("launchctl kickstart: {e}")))?;
                    if !st.success() {
                        return Err(BrokerError::Sys(format!(
                            "launchctl kickstart failed with {st}; daemon may still be running old binary"
                        )));
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let st = std::process::Command::new("systemctl")
                    .args(["restart", "onicode-broker.service"])
                    .status()
                    .map_err(|e| BrokerError::Sys(format!("systemctl restart: {e}")))?;
                if !st.success() {
                    return Err(BrokerError::Sys(format!(
                        "systemctl restart failed with {st}; daemon may still be running old binary"
                    )));
                }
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
            let sock = resolve_cli_socket(socket.clone());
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
                // If user explicitly supplied `--state-dir` without `--socket`, target ONLY that state dir!
                let live_sock = match (&socket, &state_dir) {
                    (None, Some(dir)) => {
                        let s = dir.join("control.sock");
                        s.exists().then_some(s)
                    }
                    _ => Some(sock.clone()),
                };
                if let Some(ref s) = live_sock
                    && let Ok(res) = cli_uds_rpc(
                        s,
                        "approver.pair_direct",
                        json!({
                            "apprKeyIdB64": kid_b64,
                            "sigPkSec1B64": sig_b64,
                            "revokePkSec1B64": revoke_pk_sec1,
                            "deviceLabel": device_label.clone().unwrap_or_else(|| "Paired Approver".into()),
                        }),
                    )
                {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                    return Ok(());
                }
                let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
                let store = open_store_offline_safely(&dir)?;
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
            println!("{}", serde_json::to_string_pretty(&res).unwrap());
            Ok(())
        }

        Commands::Status { socket, state_dir } => {
            let live_sock = match (&socket, &state_dir) {
                (None, Some(dir)) => {
                    let s = dir.join("control.sock");
                    s.exists().then_some(s)
                }
                _ => Some(resolve_cli_socket(socket)),
            };
            if let Some(ref sock) = live_sock
                && let Ok(res) = cli_uds_rpc(sock, "status", json!({}))
            {
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
                return Ok(());
            }
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = open_store_offline_safely(&dir)?;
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
            let live_sock = match (&socket, &state_dir) {
                (None, Some(dir)) => {
                    let s = dir.join("control.sock");
                    s.exists().then_some(s)
                }
                _ => Some(resolve_cli_socket(socket)),
            };
            if let Some(ref sock) = live_sock
                && let Ok(res) = cli_uds_rpc(sock, "lease.revoke_all", json!({}))
            {
                println!(
                    "Revoked {} active RAM lease(s) and {} standing grant(s).",
                    res["revoked"].as_u64().unwrap_or(0),
                    res["standingRevoked"].as_u64().unwrap_or(0)
                );
                return Ok(());
            }
            let dir = state_dir.unwrap_or_else(sys::default_production_state_dir);
            let store = open_store_offline_safely(&dir)?;
            let n = store.revoke_all_standing_grants()?;
            println!("Broker offline; revoked {n} persisted standing grant(s).");
            Ok(())
        }

        Commands::ClearSuspension { socket } => {
            let sock = resolve_cli_socket(socket.clone());
            let res = cli_uds_rpc(&sock, "admin.clear_suspension", json!({}))?;
            println!("{}", serde_json::to_string_pretty(&res).unwrap());
            Ok(())
        }
    }
}
