#![forbid(unsafe_code)]

//! Unix Domain Socket Control Plane (`u32be len || UTF-8 JSON`, max 4 MiB for metadata catalogs).
//! `onicode-server` and `oni-secret` are treated as one untrusted principal (`P_user`).
//! Security objects (`SignedDescriptor`, `SignedDecision`, `SignedLedgerEntry`,
//! `SignedCatalogPublish`, `SignedOvernightPassRequest`, `SignedAdminAction`,
//! `SignedPairingRegistration`) travel as opaque base64url canonical CBOR strings; `P_user` may
//! NEVER grant privileges, only request descriptors, relay hardware-signed payloads, invoke
//! granted leases (bound to `threadId`/`callerToken`), or revoke leases.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use oni_proto::{
    cbor::{decode_canonical, decode_canonical_with_limit, encode_canonical},
    crypto::{
        MAX_CATALOG_OBJECT_BYTES, compute_pairing_sas, generate_hpke_keypair, hpke_open_value,
        sha256, sign_descriptor, verify_descriptor, verify_narrowing, verify_p256_low_s,
        verify_signed_admin_action, verify_signed_catalog_publish, verify_signed_ledger_entry,
        verify_signed_overnight_pass, verify_signed_pairing_registration,
    },
    types::{
        BROKER_PROTOCOL_VERSION, BudgetSpec, Descriptor, FieldKind, FieldRef, ItemReq,
        LifetimeSpec, OriginMeta, RouteRule, SignedAdminAction, SignedCatalogPublish,
        SignedDecision, SignedDescriptor, SignedLedgerEntry, SignedOvernightPassRequest,
        SignedPairingRegistration, TAG_DESCRIPTOR, TAG_DESCRIPTOR_DEV, TAG_DESCRIPTOR_MANAGED,
        TAG_GRANT,
    },
};
use p256::ecdsa::VerifyingKey as P256VerifyingKey;
use rand::{TryRng as _, rngs::SysRng};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq as _;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Mutex;
use tokio::time::timeout;
use zeroize::Zeroizing;

use crate::{
    BrokerError,
    http_engine::{SealedFetchRequest, execute_sealed_fetch},
    leases::{
        ActiveLease, ChargeOutcome, LeaseField, LeaseManager, PendingRequestState,
        generate_caller_token, generate_id, generate_placeholder, now_unix_secs,
    },
    policy::normalize_host,
    push_client::{
        PushGatewayConfig, build_budget_circuit_breaker_alert, build_honey_secret_alert,
        send_broker_alert,
    },
    scrubber::SecretScrubber,
    sealed_actions::{
        SealedActionSpec, SealedActionTemplate, run_sealed_action, validate_action_spec,
    },
    ssh_agent::{parse_non_ca_private_key, spawn_ephemeral_ssh_agent},
    store::{BrokerStore, PairedApprover, StoredPendingRequest, StoredStandingGrant},
};

pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024; // 4 MiB (supports signed 2 MiB catalog publish)
const PAIRING_SESSION_TTL_SECS: u64 = 300;
const MAX_CLOCK_SKEW_SECS: u64 = 300;
const MAX_PENDING_REQUESTS: usize = 256;
const MAX_PENDING_PAIRINGS: usize = 32;
const MAX_SAS_ATTEMPTS: u8 = 3;
const UDS_IDLE_READ_TIMEOUT: Duration = Duration::from_secs(60);
const UDS_BODY_READ_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrokerMode {
    Isolated,
    Managed,
    Dev,
}

impl BrokerMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Isolated => "isolated",
            Self::Managed => "managed",
            Self::Dev => "dev",
        }
    }

    pub fn descriptor_tag(self) -> &'static str {
        match self {
            Self::Isolated => TAG_DESCRIPTOR,
            Self::Managed => TAG_DESCRIPTOR_MANAGED,
            Self::Dev => TAG_DESCRIPTOR_DEV,
        }
    }
}

pub struct PendingPairingSession {
    pub challenge: Vec<u8>,
    pub expires_at: u64,
    pub failed_attempts: u8,
    pub submitted: Option<SubmittedPairing>,
}

pub struct SubmittedPairing {
    pub appr_key_id: Vec<u8>,
    pub sig_pk_sec1: Vec<u8>,
    pub revoke_pk_sec1: Vec<u8>,
    pub device_label: String,
    pub sas: String,
}

/// Async persistence hook triggered when any unattended lease trips its budget circuit breaker
/// (via HTTP fetch, proxy, SSH agent, or sealed action). Persists `unattended_suspended = 1`,
/// revokes all standing grants in SQLite, appends an audit entry, and fires an outbound push alert.
#[derive(Clone)]
pub struct UnattendedTripSink {
    pub store: Arc<Mutex<BrokerStore>>,
    pub tls_config: Arc<rustls::ClientConfig>,
    pub push_config: Option<PushGatewayConfig>,
}

impl UnattendedTripSink {
    pub async fn persist_trip(&self, grant_id: &str, reason: &str) {
        let now = now_unix_secs();
        let broker_id = {
            let store = self.store.lock().await;
            if let Err(e) = store.persist_unattended_trip_atomic() {
                tracing::error!(error = %e, grant_id = %grant_id, "failed to persist atomic unattended tripwire");
            }
            let _ = store.append_audit(
                now,
                "unattended_budget_circuit_breaker",
                &json!({ "grantId": grant_id, "reason": reason }).to_string(),
                "{}",
            );
            store.broker_id
        };
        if let Some(ref push_cfg) = self.push_config {
            let alert = build_budget_circuit_breaker_alert(&broker_id, grant_id, reason, now);
            let tls = Arc::clone(&self.tls_config);
            let cfg = push_cfg.clone();
            tokio::spawn(async move {
                let _ = send_broker_alert(tls, &cfg, &alert).await;
            });
        }
    }

    pub async fn persist_standing_usage(
        &self,
        grant_id: &str,
        requests_used: u32,
        bytes_used: u64,
        distinct_paths: &HashSet<String>,
        last_used_at: u64,
    ) {
        let paths_vec: Vec<&String> = distinct_paths.iter().collect();
        let paths_json = serde_json::to_string(&paths_vec).unwrap_or_else(|_| "[]".to_string());
        let store = self.store.lock().await;
        if let Err(e) = store.update_standing_grant_usage(
            grant_id,
            requests_used,
            bytes_used,
            &paths_json,
            last_used_at,
        ) {
            tracing::warn!(grant_id = %grant_id, error = %e, "failed to persist standing grant usage accounting");
        }
    }
}

pub struct BrokerRuntime {
    pub mode: BrokerMode,
    pub client_uid: u32,
    pub proxy_port: u16,
    pub ca_bundle_path: String,
    pub run_dir: PathBuf,
    pub binary_sha256: String,
    pub store: Arc<Mutex<BrokerStore>>,
    pub leases: Arc<Mutex<LeaseManager>>,
    pub pairings: Mutex<HashMap<String, PendingPairingSession>>,
    pub tls_config: Arc<rustls::ClientConfig>,
    pub push_config: Option<PushGatewayConfig>,
}

impl BrokerRuntime {
    pub fn trip_sink(&self) -> UnattendedTripSink {
        UnattendedTripSink {
            store: Arc::clone(&self.store),
            tls_config: Arc::clone(&self.tls_config),
            push_config: self.push_config.clone(),
        }
    }
}

fn verify_fresh_timestamp(ts: u64, now: u64, label: &str) -> Result<(), BrokerError> {
    if ts > now.saturating_add(MAX_CLOCK_SKEW_SECS) || now > ts.saturating_add(MAX_CLOCK_SKEW_SECS)
    {
        return Err(BrokerError::Unauthorized(format!(
            "{label} timestamp {ts} outside ±{MAX_CLOCK_SKEW_SECS}s freshness window (now={now})"
        )));
    }
    Ok(())
}

fn collect_ssh_host_key_pins(routes: &[RouteRule]) -> HashSet<String> {
    let mut pins = HashSet::new();
    for r in routes {
        for fp in &r.ssh_host_key_sha256 {
            let trimmed = fp.trim();
            if !trimmed.is_empty() {
                pins.insert(trimmed.to_string());
            }
        }
    }
    pins
}

#[derive(Deserialize)]
struct RpcRequest {
    v: Option<u32>,
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct RpcResponse {
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    ok: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    err: Option<RpcErrorObj>,
}

#[derive(Serialize)]
struct RpcErrorObj {
    code: String,
    message: String,
}

fn uuid_or_hex_to_16_bytes(raw: &str) -> Option<Vec<u8>> {
    let clean: String = raw.trim().chars().filter(|c| *c != '-').collect();
    if clean.len() != 32 {
        return None;
    }
    hex::decode(&clean).ok()
}

/// Reload persisted broker metadata (`unattended_suspended`), active pending approval requests
/// (ONLY in Isolated mode), and active standing grants (for Isolated/Dev modes) on startup.
pub async fn reload_persisted_state(
    rt: &Arc<BrokerRuntime>,
) -> Result<(usize, usize), BrokerError> {
    let now = now_unix_secs();
    let (suspended, pending_rows, standing_rows, broker_ed_vk, static_kem_sk, approvers_by_id) = {
        let store = rt.store.lock().await;
        // Fail closed if SQLite metadata cannot be read!
        let suspended = store.is_unattended_suspended()?;
        // Pending ephemeral KEM keys are persisted ONLY in Isolated mode.
        let pending = if rt.mode == BrokerMode::Isolated {
            store.load_active_pending_requests(now)?
        } else {
            Vec::new()
        };
        let standing = if rt.mode != BrokerMode::Managed {
            store.load_active_standing_grants(now)?
        } else {
            Vec::new()
        };
        let mut approvers = HashMap::new();
        for a in store.list_approvers()? {
            approvers.insert(a.appr_key_id.clone(), a);
        }
        (
            suspended,
            pending,
            standing,
            store.ed_verifying_key(),
            Zeroizing::new(*store.static_kem_sk),
            approvers,
        )
    };

    let mut reloaded_pending = 0usize;
    let mut reloaded_standing = 0usize;
    let mut ssh_spawns: Vec<(String, HashSet<String>)> = Vec::new();

    {
        let mut mgr = rt.leases.lock().await;
        mgr.unattended_suspended = suspended;

        for row in pending_rows {
            if let Ok(desc) = decode_canonical::<Descriptor>(&row.descriptor_cbor) {
                mgr.pending_requests.insert(
                    row.request_id_hex,
                    PendingRequestState {
                        desc_hash: row.desc_hash,
                        signed_descriptor_cbor: row.signed_descriptor_cbor,
                        descriptor: desc,
                        ephemeral_kem_sk: row.ephemeral_kem_sk,
                    },
                );
                reloaded_pending += 1;
            }
        }
    }

    if !suspended {
        let store_lock = rt.store.lock().await;
        let mut prepared_leases: Vec<(ActiveLease, Option<HashSet<String>>)> = Vec::new();
        for sg in standing_rows {
            let Ok(signed_desc) = decode_canonical::<SignedDescriptor>(&sg.signed_descriptor_cbor)
            else {
                continue;
            };
            let Ok((desc, desc_hash)) =
                verify_descriptor(&broker_ed_vk, &signed_desc, rt.mode == BrokerMode::Dev)
            else {
                continue;
            };
            let Ok(signed_dec) = decode_canonical::<SignedDecision>(&sg.signed_decision_cbor)
            else {
                continue;
            };
            let Ok(decision) =
                decode_canonical::<oni_proto::types::Decision>(&signed_dec.decision_cbor)
            else {
                continue;
            };
            if decision.tag != TAG_GRANT
                || decision.verdict != 1
                || decision.desc_hash.as_slice() != desc_hash.as_slice()
            {
                continue;
            }
            if signed_dec.envelopes.len() != decision.sealed.len() {
                continue;
            }
            let Some(approver) = approvers_by_id.get(&decision.appr_key_id) else {
                continue;
            };
            if approver.revoked {
                continue;
            }
            let Ok(vk) = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1) else {
                continue;
            };
            if verify_p256_low_s(
                &vk,
                TAG_GRANT,
                &signed_dec.decision_cbor,
                &signed_dec.ecdsa_sig,
            )
            .is_err()
            {
                continue;
            }
            if verify_narrowing(&desc, &decision.narrowed).is_err() {
                continue;
            }

            // Skip standing grant if any approved item has since been frozen!
            let mut cipher_ids = Vec::new();
            let mut any_frozen = false;
            for (idx, it) in desc.items.iter().enumerate() {
                if decision.narrowed.items_mask.get(idx).copied().unwrap_or(0) != 0 {
                    if store_lock
                        .is_frozen_cipher_id(&it.cipher_id)
                        .unwrap_or(true)
                    {
                        any_frozen = true;
                        break;
                    }
                    cipher_ids.push(it.cipher_id.clone());
                }
            }
            if any_frozen {
                continue;
            }

            let mut lease_fields = Vec::new();
            let mut has_ssh_key = false;
            let mut seen_field_idxs = HashSet::new();
            let mut open_ok = true;
            for env in &signed_dec.envelopes {
                if !seen_field_idxs.insert(env.field_idx) {
                    open_ok = false;
                    break;
                }
                let Ok(env_cbor) = encode_canonical(env) else {
                    open_ok = false;
                    break;
                };
                let env_hash = sha256(&env_cbor);
                let bound = decision.sealed.iter().any(|s| {
                    s.field_idx == env.field_idx && s.env_hash.as_slice() == env_hash.as_slice()
                });
                if !bound {
                    open_ok = false;
                    break;
                }
                let Ok(pt) =
                    hpke_open_value(&static_kem_sk, &desc_hash, &decision.appr_key_id, env)
                else {
                    open_ok = false;
                    break;
                };
                let is_secret = pt.kind != FieldKind::Text as u8;
                let Ok(placeholder) = generate_placeholder() else {
                    open_ok = false;
                    break;
                };
                let var_name = pt
                    .env_name
                    .clone()
                    .unwrap_or_else(|| format!("ONI_SECRET_{}", env.field_idx));
                if crate::policy::validate_env_var_name(&var_name).is_err() {
                    open_ok = false;
                    break;
                }
                if pt.kind == FieldKind::SshPrivateKey as u8 {
                    let Ok(pem) = std::str::from_utf8(&pt.value) else {
                        open_ok = false;
                        break;
                    };
                    if parse_non_ca_private_key(pem).is_err() {
                        open_ok = false;
                        break;
                    }
                    has_ssh_key = true;
                }
                lease_fields.push(LeaseField {
                    name: var_name,
                    env_name: pt.env_name.clone(),
                    placeholder,
                    is_secret,
                    kind: pt.kind,
                    value: pt.value.clone(),
                });
            }
            if !open_ok {
                continue;
            }

            let ssh_pins = if has_ssh_key {
                let pins = collect_ssh_host_key_pins(&decision.narrowed.routes);
                if pins.is_empty() {
                    continue;
                }
                Some(pins)
            } else {
                None
            };
            let Ok(caller_token) = generate_caller_token() else {
                continue;
            };
            let distinct_paths: HashSet<String> =
                serde_json::from_str(&sg.distinct_paths_json).unwrap_or_default();
            // Do not reactivate a standing grant whose persisted budget is already exhausted!
            if sg.requests_used >= decision.narrowed.budget.max_requests
                || sg.bytes_used >= decision.narrowed.budget.max_bytes
                || distinct_paths.len() as u32 > decision.narrowed.budget.max_distinct_paths
            {
                continue;
            }
            prepared_leases.push((
                ActiveLease {
                    grant_id: sg.grant_id.clone(),
                    item_label: sg.item_id.clone(),
                    cipher_ids,
                    appr_key_id: decision.appr_key_id.clone(),
                    thread_id: desc.origin.thread_id.clone(),
                    caller_token,
                    scheduled_task_id: sg.scheduled_task_id.clone(),
                    unattended: true,
                    pass_id: None,
                    routes: decision.narrowed.routes.clone(),
                    lifetime: decision.narrowed.lifetime.clone(),
                    budget: decision.narrowed.budget.clone(),
                    created_at: decision.signed_at,
                    last_used_at: if sg.last_used_at > 0 {
                        sg.last_used_at
                    } else {
                        decision.signed_at
                    },
                    expires_at: sg.expires_at,
                    requests_used: sg.requests_used,
                    bytes_used: sg.bytes_used,
                    distinct_paths,
                    once_in_flight: false,
                    fields: lease_fields,
                    ssh_agent: None,
                },
                ssh_pins,
            ));
        }
        drop(store_lock);

        {
            let mut mgr = rt.leases.lock().await;
            for (lease, ssh_pins) in prepared_leases {
                let gid = lease.grant_id.clone();
                mgr.insert_lease(lease);
                if let Some(pins) = ssh_pins {
                    ssh_spawns.push((gid, pins));
                }
                reloaded_standing += 1;
            }
        }

        let trip_sink = rt.trip_sink();
        for (gid, pins) in ssh_spawns {
            match spawn_ephemeral_ssh_agent(
                &rt.run_dir,
                gid.clone(),
                Arc::clone(&rt.leases),
                pins,
                rt.client_uid,
                Some(trip_sink.clone()),
            ) {
                Ok(handle) => {
                    let mut mgr = rt.leases.lock().await;
                    if let Some(l) = mgr.leases.get_mut(&gid) {
                        l.ssh_agent = Some(handle);
                    }
                }
                Err(e) => {
                    tracing::warn!(grant_id = %gid, error = %e, "failed to spawn ssh agent for reloaded standing grant; revoking");
                    let mut mgr = rt.leases.lock().await;
                    if mgr.revoke_lease(&gid) {
                        reloaded_standing = reloaded_standing.saturating_sub(1);
                    }
                }
            }
        }
    }

    Ok((reloaded_pending, reloaded_standing))
}

pub async fn run_control_server(
    socket_path: &Path,
    runtime: Arc<BrokerRuntime>,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(), BrokerError> {
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| BrokerError::Sys(format!("mkdir {}: {e}", parent.display())))?;
    }
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }
    let listener = UnixListener::bind(socket_path)
        .map_err(|e| BrokerError::Sys(format!("bind {}: {e}", socket_path.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Managed/Dev live inside 0700 user dir (0600 socket); Isolated lives in 0755 dir with peer UID checks.
        let sock_mode = if runtime.mode == BrokerMode::Isolated {
            0o666
        } else {
            0o600
        };
        std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(sock_mode))
            .map_err(|e| BrokerError::Sys(format!("chmod {}: {e}", socket_path.display())))?;
    }

    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    return Ok(());
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => {
                        let rt = Arc::clone(&runtime);
                        tokio::spawn(async move {
                            let _ = handle_client(stream, rt).await;
                        });
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "control uds accept transient error");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

async fn handle_client(mut stream: UnixStream, rt: Arc<BrokerRuntime>) -> Result<(), BrokerError> {
    let peer_uid = crate::sys::check_peer_uid(&stream, rt.client_uid)?;
    loop {
        let mut len_buf = [0u8; 4];
        match timeout(UDS_IDLE_READ_TIMEOUT, stream.read_exact(&mut len_buf)).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Ok(Err(e)) => return Err(BrokerError::Sys(e.to_string())),
            Err(_) => return Ok(()),
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        if len == 0 || len > MAX_FRAME_BYTES {
            return Err(BrokerError::InvalidRequest(format!(
                "frame size {len} out of bounds"
            )));
        }
        let mut payload = vec![0u8; len];
        timeout(UDS_BODY_READ_TIMEOUT, stream.read_exact(&mut payload))
            .await
            .map_err(|_| BrokerError::InvalidRequest("control frame read timed out".into()))?
            .map_err(|e| BrokerError::Sys(e.to_string()))?;

        let req: RpcRequest = match serde_json::from_slice(&payload) {
            Ok(r) => r,
            Err(e) => {
                write_frame(
                    &mut stream,
                    &RpcResponse {
                        id: Value::Null,
                        ok: None,
                        err: Some(RpcErrorObj {
                            code: "invalid_json".into(),
                            message: e.to_string(),
                        }),
                    },
                )
                .await?;
                continue;
            }
        };

        if let Some(v) = req.v
            && v != BROKER_PROTOCOL_VERSION
        {
            write_frame(
                &mut stream,
                &RpcResponse {
                    id: req.id,
                    ok: None,
                    err: Some(RpcErrorObj {
                        code: "protocol_version_mismatch".into(),
                        message: format!(
                            "client protocol v{v} incompatible with broker protocol v{BROKER_PROTOCOL_VERSION}"
                        ),
                    }),
                },
            )
            .await?;
            continue;
        }

        let resp = match dispatch(&rt, peer_uid, &req.method, req.params).await {
            Ok(val) => RpcResponse {
                id: req.id,
                ok: Some(val),
                err: None,
            },
            Err(err) => RpcResponse {
                id: req.id,
                ok: None,
                err: Some(RpcErrorObj {
                    code: err.code().into(),
                    message: err.to_string(),
                }),
            },
        };
        write_frame(&mut stream, &resp).await?;
    }
}

async fn write_frame(stream: &mut UnixStream, resp: &RpcResponse) -> Result<(), BrokerError> {
    let bytes = serde_json::to_vec(resp).map_err(|e| BrokerError::Sys(e.to_string()))?;
    let len = (bytes.len() as u32).to_be_bytes();
    stream
        .write_all(&len)
        .await
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    stream
        .write_all(&bytes)
        .await
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    Ok(())
}

async fn dispatch(
    rt: &Arc<BrokerRuntime>,
    peer_uid: u32,
    method: &str,
    params: Value,
) -> Result<Value, BrokerError> {
    match method {
        "hello" | "status" => {
            let (
                broker_id,
                ed_pk,
                kem_pk,
                approver_count,
                ledger_seq,
                ledger_head,
                audit_count,
                audit_head,
            ) = {
                let store = rt.store.lock().await;
                let (audit_count, audit_head) = store.audit_head_fast()?;
                let (ledger_seq, ledger_head) = store.ledger_seq_and_head()?;
                let approvers = store.list_approvers()?;
                (
                    hex::encode(store.broker_id),
                    B64URL.encode(store.ed_verifying_key().to_bytes()),
                    B64URL.encode(store.static_kem_pk),
                    approvers.iter().filter(|a| !a.revoked).count(),
                    ledger_seq,
                    hex::encode(ledger_head),
                    audit_count,
                    hex::encode(audit_head),
                )
            };
            let (active_leases, pending_count, pass_ids, unattended_suspended) = {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now_unix_secs());
                (
                    mgr.leases.len(),
                    mgr.pending_requests.len(),
                    mgr.active_pass_ids(),
                    mgr.unattended_suspended,
                )
            };
            Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "protocolVersion": BROKER_PROTOCOL_VERSION,
                "mode": rt.mode.as_str(),
                "devMode": rt.mode == BrokerMode::Dev,
                "binarySha256": rt.binary_sha256,
                "brokerId": broker_id,
                "brokerEd25519Pk": ed_pk,
                "brokerKemPk": kem_pk,
                "proxyPort": rt.proxy_port,
                "caBundlePath": rt.ca_bundle_path,
                "activeLeaseCount": active_leases,
                "pendingRequestCount": pending_count,
                "overnightPassCount": pass_ids.len(),
                "overnightPassIds": pass_ids,
                "unattendedSuspended": unattended_suspended,
                "approverCount": approver_count,
                "ledgerSeq": ledger_seq,
                "ledgerHeadHex": ledger_head,
                "auditCount": audit_count,
                "auditHeadHex": audit_head,
            }))
        }

        "approver.list" => {
            let store = rt.store.lock().await;
            let approvers: Vec<Value> = store
                .list_approvers()?
                .into_iter()
                .map(|a| {
                    json!({
                        "apprKeyIdB64": B64URL.encode(&a.appr_key_id),
                        "deviceLabel": a.device_label,
                        "lastCounter": a.last_counter,
                        "revoked": a.revoked,
                        "pairedAt": a.paired_at,
                    })
                })
                .collect();
            Ok(json!({ "approvers": approvers }))
        }

        "approver.pair_start" => {
            let now = now_unix_secs();
            let pairing_id = generate_id("pair")?;
            let mut challenge = vec![0u8; 16];
            SysRng
                .try_fill_bytes(&mut challenge)
                .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
            let challenge_b64 = B64URL.encode(&challenge);
            let expires_at = now + PAIRING_SESSION_TTL_SECS;

            let (broker_id_hex, ed_pk_b64, kem_pk_b64) = {
                let store = rt.store.lock().await;
                (
                    hex::encode(store.broker_id),
                    B64URL.encode(store.ed_verifying_key().to_bytes()),
                    B64URL.encode(store.static_kem_pk),
                )
            };

            let mut pairings = rt.pairings.lock().await;
            pairings.retain(|_, s| s.expires_at > now);
            if pairings.len() >= MAX_PENDING_PAIRINGS {
                return Err(BrokerError::InvalidRequest(
                    "too many concurrent pairing sessions".into(),
                ));
            }
            pairings.insert(
                pairing_id.clone(),
                PendingPairingSession {
                    challenge,
                    expires_at,
                    failed_attempts: 0,
                    submitted: None,
                },
            );

            let uri = format!(
                "onicode://broker-pair?id={broker_id_hex}&sig={ed_pk_b64}&kem={kem_pk_b64}&challenge={challenge_b64}&mode={}&pid={pairing_id}",
                rt.mode.as_str()
            );
            Ok(json!({
                "pairingId": pairing_id,
                "uri": uri,
                "brokerId": broker_id_hex,
                "brokerEd25519Pk": ed_pk_b64,
                "brokerKemPk": kem_pk_b64,
                "challengeB64": challenge_b64,
                "expiresAt": expires_at,
            }))
        }

        "approver.pair_submit" => {
            let now = now_unix_secs();
            let pairing_id = params["pairingId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing pairingId".into()))?;
            let signed_b64 = params["signedRegistrationB64"].as_str().ok_or_else(|| {
                BrokerError::InvalidRequest("missing signedRegistrationB64".into())
            })?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed: SignedPairingRegistration = decode_canonical(&raw)?;

            let (broker_id, broker_ed_pk, broker_kem_pk) = {
                let store = rt.store.lock().await;
                (
                    store.broker_id,
                    store.ed_verifying_key().to_bytes(),
                    store.static_kem_pk,
                )
            };

            let mut pairings = rt.pairings.lock().await;
            pairings.retain(|_, s| s.expires_at > now);
            let session = pairings.get_mut(pairing_id).ok_or_else(|| {
                BrokerError::LeaseExpired("pairing session expired or unknown".into())
            })?;
            if session.submitted.is_some() {
                return Err(BrokerError::InvalidRequest(
                    "pairing session already has a submitted registration; start a new pairing session"
                        .into(),
                ));
            }
            let reg = verify_signed_pairing_registration(&broker_id, &session.challenge, &signed)?;
            verify_fresh_timestamp(reg.signed_at, now, "pairing registration")?;

            let sas = compute_pairing_sas(
                &broker_ed_pk,
                &broker_kem_pk,
                &reg.sig_pk_sec1,
                &session.challenge,
            );
            let appr_key_id_b64 = B64URL.encode(&reg.appr_key_id);
            let device_label = reg.device_label.clone();
            session.submitted = Some(SubmittedPairing {
                appr_key_id: reg.appr_key_id,
                sig_pk_sec1: reg.sig_pk_sec1,
                revoke_pk_sec1: reg.revoke_pk_sec1,
                device_label: reg.device_label,
                sas,
            });

            // SECURITY: NEVER return `sas` to P_user! The user reads the 6-digit SAS directly
            // off the hardware approver screen and submits it to `approver.pair_confirm`.
            Ok(json!({
                "pairingId": pairing_id,
                "apprKeyIdB64": appr_key_id_b64,
                "deviceLabel": device_label,
                "status": "awaiting_sas_confirmation",
            }))
        }

        "approver.pair_inspect" => {
            let now = now_unix_secs();
            let pairing_id = params["pairingId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing pairingId".into()))?;
            let mut pairings = rt.pairings.lock().await;
            pairings.retain(|_, s| s.expires_at > now);
            let session = pairings.get(pairing_id).ok_or_else(|| {
                BrokerError::LeaseExpired("pairing session expired or unknown".into())
            })?;
            // SECURITY: NEVER return `sas` here either — only non-secret device label & key ID
            // so an existing paired approver can bind its Touch ID authorization to the submitted key.
            match &session.submitted {
                Some(sub) => Ok(json!({
                    "pairingId": pairing_id,
                    "hasSubmitted": true,
                    "apprKeyIdB64": B64URL.encode(&sub.appr_key_id),
                    "deviceLabel": sub.device_label,
                })),
                None => Ok(json!({
                    "pairingId": pairing_id,
                    "hasSubmitted": false,
                })),
            }
        }

        "approver.pair_confirm" => {
            let now = now_unix_secs();
            let pairing_id = params["pairingId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing pairingId".into()))?;
            let supplied_sas = params["sas"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing sas".into()))?
                .trim();
            let signed_auth_b64 = params.get("signedAuthB64").and_then(|v| v.as_str());

            // Peek submitted registration metadata first so we fail fast on missing/unsubmitted
            // sessions without burning an authorizing approver's counter and can bind `authorize_pairing`
            // cryptographically to `(pairingId, apprKeyIdB64, supplied_sas)`.
            let expected_appr_key_id_b64 = {
                let mut pairings = rt.pairings.lock().await;
                pairings.retain(|_, s| s.expires_at > now);
                let session = pairings.get(pairing_id).ok_or_else(|| {
                    BrokerError::LeaseExpired("pairing session expired or unknown".into())
                })?;
                let sub = session.submitted.as_ref().ok_or_else(|| {
                    BrokerError::InvalidRequest(
                        "approver has not submitted registration yet".into(),
                    )
                })?;
                B64URL.encode(&sub.appr_key_id)
            };

            let active_approvers = {
                let store = rt.store.lock().await;
                store
                    .list_approvers()?
                    .into_iter()
                    .filter(|a| !a.revoked)
                    .count()
            };

            // Authorization gate BEFORE confirming pairing:
            // - Isolated mode (Tier B): ALWAYS requires root (`sudo onicode-broker pair --confirm-pairing-id ... --sas ...`)
            //   OR (when >= 1 approver already paired) a biometric `SignedAdminAction` (`action = "authorize_pairing"`,
            //   `target = "<pairingId>:<apprKeyIdB64>:<sas>"`) from an already-paired approver.
            // - Managed mode (Tier A): first approver pairs out-of-the-box via SAS; adding subsequent approvers
            //   requires root OR a biometric `SignedAdminAction` (`action = "authorize_pairing"`) from an existing approver.
            let mut authorized_by_existing_approver = false;
            if let Some(auth_b64) = signed_auth_b64 {
                let raw = B64URL
                    .decode(auth_b64)
                    .map_err(|e| BrokerError::InvalidRequest(format!("bad signedAuthB64: {e}")))?;
                let signed: SignedAdminAction = decode_canonical(&raw)?;
                if signed.key_role != 0 {
                    return Err(BrokerError::Unauthorized(
                        "authorize_pairing requires biometric K_sig (key_role=0)".into(),
                    ));
                }
                let preview: oni_proto::types::AdminActionPayload =
                    decode_canonical(&signed.action_cbor)?;
                let store = rt.store.lock().await;
                let existing = store.get_approver(&preview.appr_key_id)?.ok_or_else(|| {
                    BrokerError::Unauthorized("unknown authorizing approver".into())
                })?;
                if existing.revoked {
                    return Err(BrokerError::Unauthorized(
                        "authorizing approver is revoked".into(),
                    ));
                }
                let sig_vk = P256VerifyingKey::from_sec1_bytes(&existing.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad sig pk: {e}")))?;
                let rev_vk = P256VerifyingKey::from_sec1_bytes(&existing.revoke_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad revoke pk: {e}")))?;
                let verified =
                    verify_signed_admin_action(&sig_vk, &rev_vk, &store.broker_id, &signed)?;
                verify_fresh_timestamp(verified.signed_at, now, "authorize_pairing")?;
                let expected_bound_target =
                    format!("{pairing_id}:{expected_appr_key_id_b64}:{supplied_sas}");
                if verified.action != "authorize_pairing"
                    || verified.target.trim() != expected_bound_target
                {
                    return Err(BrokerError::Unauthorized(
                        "signedAuthB64 does not authorize this pairing registration and SAS".into(),
                    ));
                }
                store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;
                authorized_by_existing_approver = true;
            }

            let needs_elevated_auth = match rt.mode {
                BrokerMode::Isolated => true,
                BrokerMode::Managed => active_approvers > 0,
                BrokerMode::Dev => false,
            };
            if needs_elevated_auth && peer_uid != 0 && !authorized_by_existing_approver {
                return Err(BrokerError::AuthorizationRequired(
                    "confirming pairing requires root (`sudo onicode-broker pair --confirm-pairing-id <id> --sas <sas>`) or biometric authorization from an existing paired approver".into(),
                ));
            }

            let submitted = {
                let mut pairings = rt.pairings.lock().await;
                pairings.retain(|_, s| s.expires_at > now);
                let session = pairings.get_mut(pairing_id).ok_or_else(|| {
                    BrokerError::LeaseExpired("pairing session expired or unknown".into())
                })?;
                let sub_sas = session
                    .submitted
                    .as_ref()
                    .ok_or_else(|| {
                        BrokerError::InvalidRequest(
                            "approver has not submitted registration yet".into(),
                        )
                    })?
                    .sas
                    .clone();
                if !bool::from(supplied_sas.as_bytes().ct_eq(sub_sas.as_bytes())) {
                    session.failed_attempts = session.failed_attempts.saturating_add(1);
                    if session.failed_attempts >= MAX_SAS_ATTEMPTS {
                        pairings.remove(pairing_id);
                        return Err(BrokerError::SasMismatch(
                            "pairing session cancelled after 3 failed SAS verification attempts"
                                .into(),
                        ));
                    }
                    return Err(BrokerError::SasMismatch(
                        "6-digit SAS verification code mismatch".into(),
                    ));
                }
                pairings.remove(pairing_id).unwrap().submitted.unwrap()
            };

            // Hold ONE `store` lock across BOTH the active_approvers authorization re-check AND
            // `register_approver` to eliminate concurrent first-enrollment TOCTOU races!
            let appr_key_id_b64 = B64URL.encode(&submitted.appr_key_id);
            {
                let store = rt.store.lock().await;
                let cur_active = store
                    .list_approvers()?
                    .into_iter()
                    .filter(|a| !a.revoked)
                    .count();
                let still_needs_elevated = match rt.mode {
                    BrokerMode::Isolated => true,
                    BrokerMode::Managed => cur_active > 0,
                    BrokerMode::Dev => false,
                };
                if still_needs_elevated && peer_uid != 0 && !authorized_by_existing_approver {
                    return Err(BrokerError::AuthorizationRequired(
                        "an approver is already enrolled; additional enrollment requires root or biometric authorization from an existing paired approver".into(),
                    ));
                }
                store.register_approver(&PairedApprover {
                    appr_key_id: submitted.appr_key_id,
                    device_label: submitted.device_label.clone(),
                    sig_pk_sec1: submitted.sig_pk_sec1,
                    revoke_pk_sec1: submitted.revoke_pk_sec1,
                    last_counter: 0,
                    revoked: false,
                    paired_at: now,
                })?;
                let _ = store.append_audit(
                    now,
                    "approver_paired",
                    &json!({
                        "apprKeyIdB64": appr_key_id_b64,
                        "deviceLabel": submitted.device_label,
                    })
                    .to_string(),
                    "{}",
                );
            }

            Ok(json!({
                "paired": true,
                "apprKeyIdB64": appr_key_id_b64,
                "deviceLabel": submitted.device_label,
            }))
        }

        "approver.pair_direct" => {
            if peer_uid != 0 && rt.mode != BrokerMode::Dev {
                return Err(BrokerError::Unauthorized(
                    "approver.pair_direct requires root (sudo onicode-broker pair)".into(),
                ));
            }
            let appr_key_id =
                B64URL
                    .decode(params["apprKeyIdB64"].as_str().ok_or_else(|| {
                        BrokerError::InvalidRequest("missing apprKeyIdB64".into())
                    })?)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let sig_pk_sec1 =
                B64URL
                    .decode(params["sigPkSec1B64"].as_str().ok_or_else(|| {
                        BrokerError::InvalidRequest("missing sigPkSec1B64".into())
                    })?)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let revoke_pk_sec1 = match params["revokePkSec1B64"].as_str() {
                Some(b) => B64URL
                    .decode(b)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?,
                None => sig_pk_sec1.clone(),
            };
            let device_label = params["deviceLabel"]
                .as_str()
                .unwrap_or("Paired Approver")
                .to_string();
            let now = now_unix_secs();
            let store = rt.store.lock().await;
            store.register_approver(&PairedApprover {
                appr_key_id: appr_key_id.clone(),
                device_label: device_label.clone(),
                sig_pk_sec1,
                revoke_pk_sec1,
                last_counter: 0,
                revoked: false,
                paired_at: now,
            })?;
            let _ = store.append_audit(
                now,
                "approver_paired_direct",
                &json!({
                    "apprKeyIdB64": B64URL.encode(&appr_key_id),
                    "deviceLabel": device_label,
                })
                .to_string(),
                "{}",
            );
            Ok(json!({ "paired": true }))
        }

        "catalog.list" => {
            let query = params
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let store = rt.store.lock().await;
            let raw = store.load_catalog_snapshot()?;
            let items: Vec<Value> = match raw {
                Some(s) => serde_json::from_str::<Vec<Value>>(&s).unwrap_or_default(),
                None => vec![],
            };
            let filtered: Vec<Value> = if query.is_empty() {
                items
            } else {
                items
                    .into_iter()
                    .filter(|item| item.to_string().to_ascii_lowercase().contains(&query))
                    .collect()
            };
            Ok(json!({ "items": filtered }))
        }

        "catalog.publish_signed" => {
            let signed_b64 = params["signedCatalogB64"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing signedCatalogB64".into()))?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed: SignedCatalogPublish =
                decode_canonical_with_limit(&raw, MAX_CATALOG_OBJECT_BYTES)?;
            let payload_preview: oni_proto::types::CatalogPublishPayload =
                decode_canonical_with_limit(&signed.payload_cbor, MAX_CATALOG_OBJECT_BYTES)?;

            let now = now_unix_secs();
            let store = rt.store.lock().await;
            if payload_preview.broker_id.as_slice() != store.broker_id.as_slice() {
                return Err(BrokerError::Unauthorized(
                    "catalog broker_id mismatch".into(),
                ));
            }
            let approver = store
                .get_approver(&payload_preview.appr_key_id)?
                .ok_or_else(|| BrokerError::Unauthorized("unknown approver".into()))?;
            if approver.revoked {
                return Err(BrokerError::Unauthorized("approver revoked".into()));
            }
            let vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                .map_err(|e| BrokerError::Crypto(format!("bad approver pk: {e}")))?;
            let verified = verify_signed_catalog_publish(&vk, &store.broker_id, &signed)?;
            verify_fresh_timestamp(verified.published_at, now, "catalog publish")?;
            // Verify JSON array validity BEFORE advancing approver counter.
            let parsed_items: Vec<Value> =
                serde_json::from_str(&verified.catalog_json).map_err(|e| {
                    BrokerError::InvalidRequest(format!("catalog_json must be array: {e}"))
                })?;
            store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;
            store.save_catalog_snapshot(&verified.catalog_json, now)?;
            let _ = store.append_audit(
                now,
                "catalog_published",
                &json!({
                    "itemCount": parsed_items.len(),
                    "approver": approver.device_label,
                })
                .to_string(),
                "{}",
            );
            Ok(json!({ "saved": true, "itemCount": parsed_items.len() }))
        }

        "scope.append_signed" => {
            let signed_b64 = params["signedEntryB64"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing signedEntryB64".into()))?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed: SignedLedgerEntry = decode_canonical(&raw)?;
            let preview: oni_proto::types::LedgerEntry = decode_canonical(&signed.entry_cbor)?;

            let now = now_unix_secs();
            let (verified, entry_hash, durable_err) = {
                let store = rt.store.lock().await;
                let approver = store
                    .get_approver(&preview.appr_key_id)?
                    .ok_or_else(|| BrokerError::Unauthorized("unknown approver".into()))?;
                if approver.revoked {
                    return Err(BrokerError::Unauthorized("approver revoked".into()));
                }
                let sig_vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad approver sig pk: {e}")))?;
                let rev_vk = P256VerifyingKey::from_sec1_bytes(&approver.revoke_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad approver revoke pk: {e}")))?;
                let (verified, entry_hash) =
                    verify_signed_ledger_entry(&sig_vk, &rev_vk, &store.broker_id, &signed)?;
                verify_fresh_timestamp(verified.signed_at, now, "scope ledger entry")?;

                let prev_hash: [u8; 32] =
                    verified.prev_hash.as_slice().try_into().map_err(|_| {
                        BrokerError::InvalidRequest("prev_hash must be 32 bytes".into())
                    })?;
                store.append_scope_ledger(verified.seq, &prev_hash, &entry_hash, &raw)?;
                let durable_err: Option<BrokerError> = if verified.op_kind == "RevokeAll" {
                    store.revoke_all_standing_grants().err()
                } else if verified.op_kind == "Freeze"
                    && let Ok(val) = serde_json::from_slice::<Value>(&verified.op_payload)
                    && let Some(cid) = val
                        .get("cipherId")
                        .or_else(|| val.get("itemId"))
                        .and_then(|v| v.as_str())
                        .and_then(uuid_or_hex_to_16_bytes)
                {
                    store.freeze_cipher_id(&hex::encode(&cid), now).err()
                } else {
                    None
                };
                let _ = store.append_audit(
                    now,
                    "scope_ledger_appended",
                    &json!({
                        "seq": verified.seq,
                        "opKind": verified.op_kind,
                        "entryHashHex": hex::encode(entry_hash),
                        "approver": approver.device_label,
                    })
                    .to_string(),
                    "{}",
                );
                (verified, entry_hash, durable_err)
            };

            // Enforce ledger tightening ops immediately on live RAM leases BEFORE propagating any durable error!
            if verified.op_kind == "RevokeAll" {
                let mut mgr = rt.leases.lock().await;
                mgr.revoke_all();
            } else if verified.op_kind == "Freeze"
                && let Ok(val) = serde_json::from_slice::<Value>(&verified.op_payload)
                && let Some(cid) = val
                    .get("cipherId")
                    .or_else(|| val.get("itemId"))
                    .and_then(|v| v.as_str())
                    .and_then(uuid_or_hex_to_16_bytes)
            {
                let mut mgr = rt.leases.lock().await;
                mgr.revoke_by_cipher_id(&cid);
            }

            if let Some(err) = durable_err {
                return Err(err);
            }

            Ok(json!({
                "seq": verified.seq,
                "entryHashHex": hex::encode(entry_hash),
            }))
        }

        "scope.list" => {
            let store = rt.store.lock().await;
            let (seq, head) = store.ledger_seq_and_head()?;
            let entries: Vec<Value> = store
                .list_scope_ledger()?
                .into_iter()
                .map(|r| {
                    json!({
                        "seq": r.seq,
                        "prevHashHex": hex::encode(&r.prev_hash),
                        "entryHashHex": hex::encode(&r.entry_hash),
                        "signedEntryB64": B64URL.encode(&r.signed_entry_cbor),
                    })
                })
                .collect();
            Ok(json!({
                "seq": seq,
                "headHex": hex::encode(head),
                "entries": entries,
            }))
        }

        "honey.list" => {
            let store = rt.store.lock().await;
            Ok(json!({ "items": store.list_honey_items()? }))
        }

        "grant.request" => {
            let thread_id = params["threadId"].as_str().unwrap_or("unknown").to_string();
            let run_id = params["runId"].as_str().unwrap_or("unknown").to_string();
            let scheduled_task_id = params["scheduledTaskId"].as_str().map(str::to_string);
            let agent_note = params["reason"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(280)
                .collect::<String>();
            let item_label = params["itemLabel"].as_str().unwrap_or("secret").to_string();

            let now = now_unix_secs();
            let approval_ttl_secs = params["approvalTtlSecs"]
                .as_u64()
                .or_else(|| params["ttlSecs"].as_u64())
                .unwrap_or(1800)
                .clamp(60, 24 * 3600);
            let lease_idle_secs = params["leaseIdleSecs"]
                .as_u64()
                .unwrap_or(1800)
                .clamp(60, 24 * 3600);
            let lease_max_secs = params["leaseMaxSecs"]
                .as_u64()
                .unwrap_or(28_800)
                .clamp(60, 30 * 24 * 3600);
            let exposure_u64 = params["exposure"].as_u64().unwrap_or(1);
            let exposure = u8::try_from(exposure_u64)
                .ok()
                .filter(|&e| e == 1 || e == 2)
                .ok_or_else(|| {
                    BrokerError::InvalidRequest(format!(
                        "invalid exposure {exposure_u64}: must be 1 (Brokered) or 2 (Ephemeral)"
                    ))
                })?;
            let lifetime_mode_u64 = params["lifetimeMode"].as_u64().unwrap_or(1);
            let lifetime_mode = u8::try_from(lifetime_mode_u64)
                .ok()
                .filter(|&m| m <= 3)
                .ok_or_else(|| {
                    BrokerError::InvalidRequest(format!(
                        "invalid lifetimeMode {lifetime_mode_u64}: must be 0..=3"
                    ))
                })?;

            if lifetime_mode == 2 && rt.mode == BrokerMode::Managed {
                return Err(BrokerError::PolicyDenied(
                    "persistent standing grants (lifetimeMode=2) require Isolated separate-UID mode (Tier B)"
                        .into(),
                ));
            }
            {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now);
                if matches!(lifetime_mode, 2 | 3) && mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire".into(),
                    ));
                }
                if mgr.pending_requests.len() >= MAX_PENDING_REQUESTS {
                    return Err(BrokerError::InvalidRequest(
                        "too many pending grant requests".into(),
                    ));
                }
            }

            let raw_routes: Vec<RouteRule> =
                serde_json::from_value(params.get("routes").cloned().unwrap_or(json!([])))
                    .map_err(|e| BrokerError::InvalidRequest(format!("invalid routes: {e}")))?;
            // Normalize & validate every route host before signing the descriptor!
            let mut routes = Vec::with_capacity(raw_routes.len());
            for mut r in raw_routes {
                r.host = normalize_host(&r.host, r.allow_private_ip)
                    .map_err(BrokerError::InvalidRequest)?;
                routes.push(r);
            }

            let parsed_items: Vec<ItemReq> = match params.get("items") {
                None => Vec::new(),
                Some(v) => {
                    if let Ok(canonical) = serde_json::from_value::<Vec<ItemReq>>(v.clone()) {
                        canonical
                    } else if let Some(arr) = v.as_array() {
                        let mut out = Vec::with_capacity(arr.len());
                        for entry in arr {
                            let field_names: Vec<String> = entry
                                .get("fields")
                                .and_then(|f| f.as_array())
                                .map(|fs| {
                                    fs.iter()
                                        .filter_map(|s| s.as_str().map(String::from))
                                        .collect()
                                })
                                .unwrap_or_default();
                            let item_id_str = entry
                                .get("item_id")
                                .or_else(|| entry.get("itemId"))
                                .and_then(|s| s.as_str())
                                .unwrap_or(item_label.as_str());
                            let cipher_id = uuid_or_hex_to_16_bytes(item_id_str)
                                .unwrap_or_else(|| vec![0u8; 16]);
                            let org_id = entry
                                .get("org_id")
                                .or_else(|| entry.get("orgId"))
                                .and_then(|s| s.as_str())
                                .and_then(uuid_or_hex_to_16_bytes);
                            let vault = if org_id.is_some() { 1 } else { 0 };
                            // Preserve empty fields when the caller did not name explicit fields;
                            // never fabricate a bogus field named after `item_label`, which would
                            // reject real Bitwarden fields like `password` during approver sealing.
                            let fields: Vec<FieldRef> = field_names
                                .into_iter()
                                .map(|name| FieldRef { kind: 3, name })
                                .collect();
                            out.push(ItemReq {
                                vault,
                                org_id,
                                cipher_id,
                                fields,
                            });
                        }
                        out
                    } else {
                        return Err(BrokerError::InvalidRequest(
                            "malformed items parameter: expected array".into(),
                        ));
                    }
                }
            };
            let items: Vec<ItemReq> = if !parsed_items.is_empty() {
                parsed_items
            } else {
                let cipher_id = params["itemId"]
                    .as_str()
                    .and_then(uuid_or_hex_to_16_bytes)
                    .unwrap_or_else(|| vec![0u8; 16]);
                let top_level_fields: Vec<FieldRef> = params
                    .get("fields")
                    .and_then(|f| f.as_array())
                    .map(|fs| {
                        fs.iter()
                            .filter_map(|s| {
                                s.as_str().map(|name| FieldRef {
                                    kind: 3,
                                    name: name.to_string(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                vec![ItemReq {
                    vault: 0,
                    org_id: None,
                    cipher_id,
                    fields: top_level_fields,
                }]
            };

            // Honey Secret tripwire & Frozen item enforcement!
            let (is_honey, is_frozen) = {
                let store = rt.store.lock().await;
                let mut hit_honey = false;
                let mut hit_frozen = false;
                for it in &items {
                    if store.is_honey_cipher_id(&it.cipher_id)? {
                        hit_honey = true;
                        break;
                    }
                    if store.is_frozen_cipher_id(&it.cipher_id)? {
                        hit_frozen = true;
                    }
                }
                (hit_honey, hit_frozen)
            };
            if is_honey {
                let killed = {
                    let mut mgr = rt.leases.lock().await;
                    mgr.kill_all_unattended()
                };
                let (broker_id, durable_ok) = {
                    let store = rt.store.lock().await;
                    let durable = match store.persist_unattended_trip_atomic() {
                        Ok(_) => true,
                        Err(e) => {
                            tracing::error!(error = %e, "honey tripwire durable persistence failed");
                            false
                        }
                    };
                    let _ = store.append_audit(
                        now,
                        "honey_secret_tripwire",
                        &json!({ "item": item_label, "killedUnattended": killed, "durable": durable }).to_string(),
                        &json!({ "threadId": thread_id, "runId": run_id }).to_string(),
                    );
                    (store.broker_id, durable)
                };
                if let Some(ref push_cfg) = rt.push_config {
                    let alert = build_honey_secret_alert(&broker_id, &item_label, now);
                    let tls = Arc::clone(&rt.tls_config);
                    let cfg = push_cfg.clone();
                    tokio::spawn(async move {
                        let _ = send_broker_alert(tls, &cfg, &alert).await;
                    });
                }
                let detail = if durable_ok {
                    "HONEY SECRET TRIPWIRE TRIGGERED: all unattended grants revoked"
                } else {
                    "HONEY SECRET TRIPWIRE TRIGGERED: live unattended grants revoked (warning: durable store update failed)"
                };
                return Err(BrokerError::PolicyDenied(detail.into()));
            }
            if is_frozen {
                return Err(BrokerError::PolicyDenied(
                    "requested secret item is frozen by approver policy".into(),
                ));
            }

            let mut request_id = vec![0u8; 16];
            let mut nonce = vec![0u8; 16];
            SysRng
                .try_fill_bytes(&mut request_id)
                .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
            SysRng
                .try_fill_bytes(&mut nonce)
                .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;

            let (seal_to, ephemeral_sk, seal_kind) = if lifetime_mode == 2 {
                let store = rt.store.lock().await;
                (store.static_kem_pk.to_vec(), None, 1u8)
            } else {
                let (sk, pk) = generate_hpke_keypair()?;
                (
                    pk.to_vec(),
                    Some(sk),
                    if lifetime_mode == 3 { 2u8 } else { 0u8 },
                )
            };

            let req_id_hex = hex::encode(&request_id);
            let (desc, signed_cbor, desc_hash) = {
                let store = rt.store.lock().await;
                let ledger_head = store.ledger_head()?.to_vec();
                let desc = Descriptor {
                    tag: rt.mode.descriptor_tag().into(),
                    broker_id: store.broker_id.to_vec(),
                    request_id: request_id.clone(),
                    created_at: now,
                    expires_at: now + approval_ttl_secs,
                    nonce,
                    origin: OriginMeta {
                        thread_id: thread_id.clone(),
                        run_id: run_id.clone(),
                        scheduled_task_id,
                    },
                    agent_note,
                    items,
                    exposure,
                    routes,
                    lifetime: LifetimeSpec {
                        mode: lifetime_mode,
                        idle_secs: lease_idle_secs,
                        max_secs: lease_max_secs,
                        windows: vec![],
                    },
                    budget: BudgetSpec {
                        max_requests: params["maxRequests"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .unwrap_or(200)
                            .clamp(1, 100_000),
                        max_bytes: params["maxBytes"]
                            .as_u64()
                            .unwrap_or(50 * 1024 * 1024)
                            .clamp(1024, 1024 * 1024 * 1024),
                        max_distinct_paths: params["maxDistinctPaths"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .unwrap_or(50)
                            .clamp(1, 10_000),
                    },
                    seal_to,
                    seal_kind,
                    ledger_head,
                };
                let signed = sign_descriptor(&store.ed_signing_key, &desc)?;
                let signed_cbor = encode_canonical(&signed)?;
                let desc_hash = sha256(&signed.desc_cbor);
                // Persist pending requests ONLY in Isolated separate-UID mode so 16h Morning Digest
                // survives daemon restarts; in Managed/Dev mode keep ephemeral KEM keys strictly in RAM!
                if rt.mode == BrokerMode::Isolated {
                    store.save_pending_request(&StoredPendingRequest {
                        request_id_hex: req_id_hex.clone(),
                        request_id: request_id.clone(),
                        desc_hash,
                        signed_descriptor_cbor: signed_cbor.clone(),
                        descriptor_cbor: signed.desc_cbor,
                        ephemeral_kem_sk: ephemeral_sk.clone(),
                        expires_at: desc.expires_at,
                    })?;
                }
                (desc, signed_cbor, desc_hash)
            };

            {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now);
                mgr.pending_requests.insert(
                    req_id_hex.clone(),
                    PendingRequestState {
                        desc_hash,
                        signed_descriptor_cbor: signed_cbor.clone(),
                        descriptor: desc,
                        ephemeral_kem_sk: ephemeral_sk,
                    },
                );
            }

            Ok(json!({
                "requestId": req_id_hex,
                "signedDescriptorB64": B64URL.encode(&signed_cbor),
                "descHashHex": hex::encode(desc_hash),
            }))
        }

        "relay.push_decision" => {
            let req_id_hex = params["requestId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing requestId".into()))?;
            let signed_b64 = params["signedDecisionB64"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing signedDecisionB64".into()))?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed_dec: SignedDecision = decode_canonical(&raw)?;
            let decision: oni_proto::types::Decision = decode_canonical(&signed_dec.decision_cbor)?;

            let (desc_hash, descriptor, signed_descriptor_cbor, ephemeral_kem_sk) = {
                let mgr = rt.leases.lock().await;
                let p = mgr.pending_requests.get(req_id_hex).ok_or_else(|| {
                    BrokerError::InvalidRequest(format!("pending request {req_id_hex} not found"))
                })?;
                (
                    p.desc_hash,
                    p.descriptor.clone(),
                    p.signed_descriptor_cbor.clone(),
                    p.ephemeral_kem_sk.as_ref().map(|k| Zeroizing::new(**k)),
                )
            };

            let now = now_unix_secs();
            if now > descriptor.expires_at {
                {
                    let mut mgr = rt.leases.lock().await;
                    mgr.pending_requests.remove(req_id_hex);
                }
                if rt.mode == BrokerMode::Isolated {
                    let store = rt.store.lock().await;
                    let _ = store.remove_pending_request(req_id_hex);
                }
                return Err(BrokerError::LeaseExpired("descriptor expired".into()));
            }
            if decision.tag != TAG_GRANT {
                return Err(BrokerError::Unauthorized(format!(
                    "invalid decision tag '{}'",
                    decision.tag
                )));
            }
            if decision.desc_hash.as_slice() != desc_hash.as_slice() {
                return Err(BrokerError::Unauthorized(
                    "decision desc_hash mismatch".into(),
                ));
            }
            if decision.verdict != 0 && decision.verdict != 1 {
                return Err(BrokerError::InvalidRequest(format!(
                    "invalid decision verdict {}",
                    decision.verdict
                )));
            }

            // Phase 1: Cryptographic signature & policy validation BEFORE mutating counter or pending state!
            let (approver_label, static_kem_sk) = {
                let store = rt.store.lock().await;
                let approver = store
                    .get_approver(&decision.appr_key_id)?
                    .ok_or_else(|| BrokerError::Unauthorized("unknown approver device".into()))?;
                if approver.revoked {
                    return Err(BrokerError::Unauthorized(
                        "approver device is revoked".into(),
                    ));
                }
                if decision.counter <= approver.last_counter {
                    return Err(BrokerError::Unauthorized(
                        "stale or replayed approver counter".into(),
                    ));
                }
                let vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad approver pk: {e}")))?;
                verify_p256_low_s(
                    &vk,
                    TAG_GRANT,
                    &signed_dec.decision_cbor,
                    &signed_dec.ecdsa_sig,
                )?;
                (approver.device_label, Zeroizing::new(*store.static_kem_sk))
            };

            if decision.verdict == 0 {
                // Commit decline: advance counter + consume pending request.
                {
                    let store = rt.store.lock().await;
                    store.advance_approver_counter(&decision.appr_key_id, decision.counter)?;
                    if rt.mode == BrokerMode::Isolated {
                        let _ = store.remove_pending_request(req_id_hex);
                    }
                    let _ = store.append_audit(
                        now,
                        "grant_declined",
                        &json!({ "requestId": req_id_hex }).to_string(),
                        "{}",
                    );
                }
                {
                    let mut mgr = rt.leases.lock().await;
                    mgr.pending_requests.remove(req_id_hex);
                }
                return Ok(json!({ "status": "declined" }));
            }

            verify_narrowing(&descriptor, &decision.narrowed)?;

            if decision.narrowed.lifetime.mode == 2 && rt.mode == BrokerMode::Managed {
                return Err(BrokerError::PolicyDenied(
                    "standing grants (mode 2) are forbidden in Managed mode".into(),
                ));
            }
            if signed_dec.envelopes.len() != decision.sealed.len() {
                return Err(BrokerError::Unauthorized(
                    "decision sealed envelope count mismatch".into(),
                ));
            }

            // Collect approved cipher IDs and reject if any is frozen.
            let mut cipher_ids = Vec::new();
            {
                let store = rt.store.lock().await;
                for (idx, it) in descriptor.items.iter().enumerate() {
                    if decision.narrowed.items_mask.get(idx).copied().unwrap_or(0) != 0 {
                        if store.is_frozen_cipher_id(&it.cipher_id)? {
                            return Err(BrokerError::PolicyDenied(
                                "cannot approve grant: item is frozen".into(),
                            ));
                        }
                        cipher_ids.push(it.cipher_id.clone());
                    }
                }
            }

            let kem_sk: Zeroizing<[u8; 32]> = ephemeral_kem_sk.unwrap_or(static_kem_sk);
            let mut lease_fields = Vec::new();
            let mut has_ssh_key = false;
            let mut seen_field_idxs = HashSet::new();
            let mut public_env = serde_json::Map::new();
            for env in &signed_dec.envelopes {
                if !seen_field_idxs.insert(env.field_idx) {
                    return Err(BrokerError::Unauthorized(
                        "duplicate field_idx in sealed envelopes".into(),
                    ));
                }
                let env_cbor = encode_canonical(env)?;
                let env_hash = sha256(&env_cbor);
                let bound = decision.sealed.iter().any(|s| {
                    s.field_idx == env.field_idx && s.env_hash.as_slice() == env_hash.as_slice()
                });
                if !bound {
                    return Err(BrokerError::Unauthorized(
                        "sealed envelope hash not signed in decision".into(),
                    ));
                }
                let pt = hpke_open_value(&kem_sk, &desc_hash, &decision.appr_key_id, env)?;
                let is_secret = pt.kind != FieldKind::Text as u8;
                let placeholder = generate_placeholder()?;
                let var_name = pt
                    .env_name
                    .clone()
                    .unwrap_or_else(|| format!("ONI_SECRET_{}", env.field_idx));
                crate::policy::validate_env_var_name(&var_name)
                    .map_err(|e| BrokerError::PolicyDenied(format!("unsafe env var name: {e}")))?;
                if pt.kind == FieldKind::SshPrivateKey as u8 {
                    let pem = std::str::from_utf8(&pt.value).map_err(|_| {
                        BrokerError::Crypto("SSH private key field is not valid UTF-8".into())
                    })?;
                    parse_non_ca_private_key(pem)?;
                    has_ssh_key = true;
                } else if is_secret {
                    public_env.insert(var_name.clone(), Value::String(placeholder.clone()));
                } else {
                    public_env.insert(
                        var_name.clone(),
                        Value::String(String::from_utf8_lossy(&pt.value).into_owned()),
                    );
                }
                lease_fields.push(LeaseField {
                    name: var_name,
                    env_name: pt.env_name.clone(),
                    placeholder,
                    is_secret,
                    kind: pt.kind,
                    value: pt.value.clone(),
                });
            }

            let ssh_pins = if has_ssh_key {
                let pins = collect_ssh_host_key_pins(&decision.narrowed.routes);
                if pins.is_empty() {
                    return Err(BrokerError::PolicyDenied(
                        "SSH key leases require pinned ssh_host_key_sha256 host key fingerprints in signed routes"
                            .into(),
                    ));
                }
                Some(pins)
            } else {
                None
            };

            let grant_id = generate_id("g")?;
            let caller_token = generate_caller_token()?;
            let max_secs = decision.narrowed.lifetime.max_secs.max(60);
            let mut expires_at = now + max_secs;
            let unattended = matches!(decision.narrowed.lifetime.mode, 2 | 3);
            let mut budget = decision.narrowed.budget.clone();
            if decision.narrowed.lifetime.mode == 0 {
                budget.max_requests = 1;
            }

            // Pre-check unattended suspension & Overnight Pass availability BEFORE committing counter!
            let pass_id_and_expiry = {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now);
                if unattended && mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire".into(),
                    ));
                }
                if !mgr.pending_requests.contains_key(req_id_hex) {
                    return Err(BrokerError::InvalidRequest(
                        "pending request already consumed".into(),
                    ));
                }
                if decision.narrowed.lifetime.mode == 3 {
                    let active = mgr.active_pass_ids().into_iter().next().ok_or_else(|| {
                        BrokerError::PolicyDenied(
                            "overnight pass lease requires an active overnight pass".into(),
                        )
                    })?;
                    let pass_exp = mgr
                        .overnight_passes
                        .get(&active)
                        .map(|p| p.expires_at)
                        .unwrap_or(expires_at);
                    Some((active, pass_exp))
                } else {
                    None
                }
            };
            if let Some((_, pass_exp)) = &pass_id_and_expiry {
                expires_at = expires_at.min(*pass_exp);
            }

            // Phase 2: Commit counter + consume pending request + activate lease + persist standing grant.
            {
                let mut mgr = rt.leases.lock().await;
                if unattended && mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire".into(),
                    ));
                }
                if mgr.pending_requests.remove(req_id_hex).is_none() {
                    return Err(BrokerError::InvalidRequest(
                        "pending request already consumed".into(),
                    ));
                }
            }
            {
                let store = rt.store.lock().await;
                store.advance_approver_counter(&decision.appr_key_id, decision.counter)?;
                if rt.mode == BrokerMode::Isolated {
                    let _ = store.remove_pending_request(req_id_hex);
                }
            }

            {
                let mut mgr = rt.leases.lock().await;
                let pass_id = if let Some((active, _)) = pass_id_and_expiry {
                    for f in &mut lease_fields {
                        if f.is_secret {
                            f.value = mgr.seal_under_pass(&active, &f.value)?;
                        }
                    }
                    Some(active)
                } else {
                    None
                };
                mgr.insert_lease(ActiveLease {
                    grant_id: grant_id.clone(),
                    item_label: params["itemLabel"]
                        .as_str()
                        .unwrap_or("Bitwarden secret")
                        .into(),
                    cipher_ids,
                    appr_key_id: decision.appr_key_id.clone(),
                    thread_id: descriptor.origin.thread_id.clone(),
                    caller_token: caller_token.clone(),
                    scheduled_task_id: descriptor.origin.scheduled_task_id.clone(),
                    unattended,
                    pass_id,
                    routes: decision.narrowed.routes.clone(),
                    lifetime: decision.narrowed.lifetime.clone(),
                    budget,
                    created_at: now,
                    last_used_at: now,
                    expires_at,
                    requests_used: 0,
                    bytes_used: 0,
                    distinct_paths: HashSet::new(),
                    once_in_flight: false,
                    fields: lease_fields,
                    ssh_agent: None,
                });
            }

            let ssh_auth_sock = if let Some(pins) = ssh_pins {
                match spawn_ephemeral_ssh_agent(
                    &rt.run_dir,
                    grant_id.clone(),
                    Arc::clone(&rt.leases),
                    pins,
                    rt.client_uid,
                    Some(rt.trip_sink()),
                ) {
                    Ok(handle) => {
                        let sock = handle.socket_path.to_string_lossy().into_owned();
                        let mut mgr = rt.leases.lock().await;
                        if let Some(l) = mgr.leases.get_mut(&grant_id) {
                            l.ssh_agent = Some(handle);
                        }
                        Some(sock)
                    }
                    Err(e) => {
                        let mut mgr = rt.leases.lock().await;
                        mgr.revoke_lease(&grant_id);
                        return Err(e);
                    }
                }
            } else {
                None
            };

            // Persist standing grant ONLY AFTER SSH provisioning succeeded and confirm suspension did not trip!
            if decision.narrowed.lifetime.mode == 2 {
                let suspended_now = rt.leases.lock().await.unattended_suspended;
                if suspended_now {
                    rt.leases.lock().await.revoke_lease(&grant_id);
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants were suspended before standing grant could be saved"
                            .into(),
                    ));
                }
                let store = rt.store.lock().await;
                if let Err(e) = store.save_standing_grant(&StoredStandingGrant {
                    grant_id: grant_id.clone(),
                    scheduled_task_id: descriptor.origin.scheduled_task_id.clone(),
                    item_id: params["itemLabel"].as_str().unwrap_or("standing").into(),
                    appr_key_id: decision.appr_key_id.clone(),
                    signed_decision_cbor: raw.clone(),
                    signed_descriptor_cbor: signed_descriptor_cbor.clone(),
                    expires_at,
                    revoked: false,
                    requests_used: 0,
                    bytes_used: 0,
                    distinct_paths_json: "[]".into(),
                    last_used_at: now,
                }) {
                    drop(store);
                    rt.leases.lock().await.revoke_lease(&grant_id);
                    return Err(e);
                }
            }

            {
                let store = rt.store.lock().await;
                let _ = store.append_audit(
                    now,
                    "grant_approved",
                    &json!({
                        "grantId": grant_id,
                        "approver": approver_label,
                        "hosts": decision.narrowed.routes.iter().map(|r| &r.host).collect::<Vec<_>>(),
                        "unattended": unattended,
                    })
                    .to_string(),
                    &json!({ "threadId": descriptor.origin.thread_id }).to_string(),
                );
            }

            Ok(json!({
                "status": "granted",
                "grantId": grant_id,
                "callerToken": caller_token,
                "expiresAt": expires_at,
                "env": public_env,
                "proxyPort": rt.proxy_port,
                "caBundlePath": rt.ca_bundle_path,
                "sshAuthSock": ssh_auth_sock,
            }))
        }

        "lease.list" => {
            let thread_filter = params.get("threadId").and_then(|v| v.as_str());
            let mut mgr = rt.leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            Ok(json!({ "grants": mgr.summaries(thread_filter) }))
        }

        "lease.env" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let thread_id = params.get("threadId").and_then(|v| v.as_str());
            let caller_token = params.get("callerToken").and_then(|v| v.as_str());
            let scheduled_task_id = params.get("scheduledTaskId").and_then(|v| v.as_str());
            let mut mgr = rt.leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            mgr.authorize_lease_caller(grant_id, thread_id, caller_token, scheduled_task_id)?;
            let lease = mgr
                .leases
                .get(grant_id)
                .ok_or_else(|| BrokerError::LeaseExpired(format!("grant {grant_id} not active")))?;
            let mut env = serde_json::Map::new();
            for f in &lease.fields {
                if f.kind == FieldKind::SshPrivateKey as u8 {
                    continue;
                }
                let key = f.env_name.clone().unwrap_or_else(|| f.name.clone());
                if f.is_secret {
                    env.insert(key, Value::String(f.placeholder.clone()));
                } else {
                    env.insert(
                        key,
                        Value::String(String::from_utf8_lossy(&f.value).into_owned()),
                    );
                }
            }
            Ok(json!({
                "grantId": grant_id,
                "env": env,
                "proxyUrl": format!("http://127.0.0.1:{}", rt.proxy_port),
                "reverseProxyBase": format!("http://127.0.0.1:{}/__oni_rev/{grant_id}", rt.proxy_port),
                "caBundlePath": rt.ca_bundle_path,
                "sshAuthSock": lease.ssh_agent.as_ref().map(|h| h.socket_path.to_string_lossy().into_owned()),
                "hosts": lease.routes.iter().map(|r| &r.host).collect::<Vec<_>>(),
            }))
        }

        "lease.revoke" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let removed = {
                let mut mgr = rt.leases.lock().await;
                mgr.revoke_lease(grant_id)
            };
            // Propagate durable SQLite errors so revocation never falsely reports success if a
            // Standing grant could still reload after restart!
            let standing_removed = {
                let store = rt.store.lock().await;
                store.revoke_standing_grant(grant_id)?
            };
            Ok(json!({ "revoked": removed || standing_removed }))
        }

        "lease.revoke_all" => {
            let count = {
                let mut mgr = rt.leases.lock().await;
                mgr.revoke_all()
            };
            let standing = {
                let store = rt.store.lock().await;
                let standing = store.revoke_all_standing_grants()?;
                let _ = store.append_audit(
                    now_unix_secs(),
                    "revoke_all",
                    &json!({ "activeRevoked": count, "standingRevoked": standing }).to_string(),
                    "{}",
                );
                standing
            };
            Ok(json!({ "revoked": count, "standingRevoked": standing }))
        }

        "fetch" => {
            let req: SealedFetchRequest = serde_json::from_value(params)
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now_unix_secs());
                mgr.authorize_lease_caller(
                    &req.grant_id,
                    req.thread_id.as_deref(),
                    req.caller_token.as_deref(),
                    req.scheduled_task_id.as_deref(),
                )?;
            }
            let sink = rt.trip_sink();
            let resp =
                execute_sealed_fetch(&rt.leases, &rt.tls_config, req, true, Some(&sink)).await?;
            Ok(serde_json::to_value(resp).unwrap_or(Value::Null))
        }

        "sealed.run" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let template_name = params["template"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing template".into()))?;
            let target_host_port = params["targetHostPort"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing targetHostPort".into()))?
                .to_string();
            let timeout_secs = params["timeoutSecs"].as_u64().unwrap_or(30);
            let field_name = params.get("fieldName").and_then(|v| v.as_str());
            let thread_id = params.get("threadId").and_then(|v| v.as_str());
            let caller_token = params.get("callerToken").and_then(|v| v.as_str());
            let scheduled_task_id = params.get("scheduledTaskId").and_then(|v| v.as_str());

            let template = SealedActionTemplate::from_name(template_name)?;
            let spec = SealedActionSpec {
                template,
                target_host_port,
                timeout_secs,
                require_root_owned: rt.mode == BrokerMode::Isolated,
            };
            let (target_host, target_port) = validate_action_spec(&spec)?;

            struct SealedActionSecrets {
                stdin_secret: Zeroizing<Vec<u8>>,
                raw_secrets: Vec<Zeroizing<Vec<u8>>>,
            }
            let mut tripped_unattended = false;
            let mut standing_snapshot: Option<(u32, u64, HashSet<String>, u64)> = None;
            let action_secrets: Result<SealedActionSecrets, BrokerError> = {
                let mut mgr = rt.leases.lock().await;
                let now = now_unix_secs();
                mgr.sweep_expired(now);
                mgr.authorize_lease_caller(grant_id, thread_id, caller_token, scheduled_task_id)?;
                let lease = mgr
                    .leases
                    .get(grant_id)
                    .ok_or_else(|| BrokerError::LeaseExpired("lease expired".into()))?;
                // SECURITY: REQUIRE an explicitly signed tier=1 route authorizing this sealed action template
                // and exact `<host:port>`! Prevents piping unrelated API tokens into `sealed.run`.
                let route_authorized = lease.routes.iter().any(|r| {
                    r.tier == 1
                        && r.template.eq_ignore_ascii_case(template_name)
                        && r.host
                            .trim_matches(|c| c == '[' || c == ']')
                            .eq_ignore_ascii_case(&target_host)
                        && r.port == target_port
                });
                if !route_authorized {
                    return Err(BrokerError::PolicyDenied(format!(
                        "sealed action '{template_name}' to {target_host}:{target_port} is not authorized by signed lease routes"
                    )));
                }
                let target_field = match field_name {
                    Some(name) => lease.fields.iter().find(|f| f.name == name),
                    None => lease.fields.iter().find(|f| f.is_secret),
                }
                .ok_or_else(|| {
                    BrokerError::PolicyDenied("matching secret field not found".into())
                })?;
                let secret_val = if let Some(ref pass_id) = lease.pass_id {
                    mgr.open_under_pass(pass_id, &target_field.value)?
                } else {
                    Zeroizing::new(target_field.value.clone())
                };
                let all_raws: Vec<Zeroizing<Vec<u8>>> = lease
                    .fields
                    .iter()
                    .filter(|f| f.is_secret)
                    .filter_map(|f| {
                        if let Some(ref pid) = lease.pass_id {
                            mgr.open_under_pass(pid, &f.value).ok()
                        } else {
                            Some(Zeroizing::new(f.value.clone()))
                        }
                    })
                    .collect();
                match mgr.charge_lease_usage(
                    grant_id,
                    &format!("sealed:{template_name}"),
                    0,
                    now,
                    false,
                ) {
                    Ok(ChargeOutcome::Allowed) => {
                        if let Some(l) = mgr.leases.get(grant_id)
                            && l.lifetime.mode == 2
                        {
                            standing_snapshot = Some((
                                l.requests_used,
                                l.bytes_used,
                                l.distinct_paths.clone(),
                                l.last_used_at,
                            ));
                        }
                        Ok(SealedActionSecrets {
                            stdin_secret: secret_val,
                            raw_secrets: all_raws,
                        })
                    }
                    Ok(ChargeOutcome::UnattendedCircuitBreakerTripped) => {
                        tripped_unattended = true;
                        Err(BrokerError::PolicyDenied(
                            "unattended sealed action budget exceeded; all unattended grants suspended".into(),
                        ))
                    }
                    Err(e) => Err(e),
                }
            };
            if tripped_unattended {
                rt.trip_sink()
                    .persist_trip(grant_id, "sealed_action_budget_exceeded")
                    .await;
            }
            if let Some((reqs, bytes, paths, last_used)) = standing_snapshot {
                rt.trip_sink()
                    .persist_standing_usage(grant_id, reqs, bytes, &paths, last_used)
                    .await;
            }
            let SealedActionSecrets {
                stdin_secret,
                raw_secrets,
            } = action_secrets?;

            let slices: Vec<&[u8]> = raw_secrets.iter().map(|s| s.as_slice()).collect();
            let scrubber = SecretScrubber::new(&slices);
            let run_res = run_sealed_action(&spec, &stdin_secret, &scrubber).await;
            {
                let mut mgr = rt.leases.lock().await;
                mgr.finish_request_if_once(grant_id);
            }
            let out = run_res?;

            Ok(json!({
                "exitCode": out.exit_code,
                "stdout": out.stdout,
                "stderr": out.stderr,
                "scrubbed": out.scrubbed,
            }))
        }

        "relay.pull" => {
            let now = now_unix_secs();
            let pending: Vec<Value> = {
                let mut mgr = rt.leases.lock().await;
                mgr.sweep_expired(now);
                mgr.pending_requests
                    .iter()
                    .map(|(req_id, p)| {
                        json!({
                            "requestId": req_id,
                            "signedDescriptorB64": B64URL.encode(&p.signed_descriptor_cbor),
                            "descHashHex": hex::encode(p.desc_hash),
                            "expiresAt": p.descriptor.expires_at,
                        })
                    })
                    .collect()
            };
            let ledger_head = {
                let store = rt.store.lock().await;
                let _ = store.sweep_expired_pending_requests(now);
                hex::encode(store.ledger_head()?)
            };
            Ok(json!({
                "pending": pending,
                "ledgerHeadHex": ledger_head,
            }))
        }

        "overnight.create_pass_signed" => {
            let signed_b64 = params["signedRequestB64"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing signedRequestB64".into()))?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed: SignedOvernightPassRequest = decode_canonical(&raw)?;
            let preview: oni_proto::types::OvernightPassRequest =
                decode_canonical(&signed.req_cbor)?;

            let now = now_unix_secs();
            let (approver_label, appr_key_id, max_secs) = {
                let store = rt.store.lock().await;
                if preview.broker_id.as_slice() != store.broker_id.as_slice() {
                    return Err(BrokerError::Unauthorized(
                        "overnight pass broker_id mismatch".into(),
                    ));
                }
                let approver = store
                    .get_approver(&preview.appr_key_id)?
                    .ok_or_else(|| BrokerError::Unauthorized("unknown approver".into()))?;
                if approver.revoked {
                    return Err(BrokerError::Unauthorized("approver revoked".into()));
                }
                let vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad approver pk: {e}")))?;
                let verified = verify_signed_overnight_pass(&vk, &store.broker_id, &signed)?;
                verify_fresh_timestamp(verified.signed_at, now, "overnight pass request")?;
                store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;
                (
                    approver.device_label,
                    verified.appr_key_id,
                    verified.max_secs,
                )
            };

            let (pass_id, expires_at) = {
                let mut mgr = rt.leases.lock().await;
                if mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire; clear via signed admin action or admin CLI"
                            .into(),
                    ));
                }
                let pass_id = mgr.create_overnight_pass(max_secs, Some(appr_key_id))?;
                let expires_at = mgr
                    .overnight_passes
                    .get(&pass_id)
                    .map(|p| p.expires_at)
                    .unwrap_or(0);
                (pass_id, expires_at)
            };
            {
                let store = rt.store.lock().await;
                let _ = store.append_audit(
                    now,
                    "overnight_pass_created",
                    &json!({
                        "passId": pass_id,
                        "expiresAt": expires_at,
                        "approver": approver_label,
                    })
                    .to_string(),
                    "{}",
                );
            }
            Ok(json!({ "passId": pass_id, "expiresAt": expires_at }))
        }

        "admin.action_signed" => {
            let signed_b64 = params["signedActionB64"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing signedActionB64".into()))?;
            let raw = B64URL
                .decode(signed_b64)
                .map_err(|e| BrokerError::InvalidRequest(format!("bad b64: {e}")))?;
            let signed: SignedAdminAction = decode_canonical(&raw)?;
            let preview: oni_proto::types::AdminActionPayload =
                decode_canonical(&signed.action_cbor)?;

            let now = now_unix_secs();
            let (verified, approver_label) = {
                let store = rt.store.lock().await;
                if preview.broker_id.as_slice() != store.broker_id.as_slice() {
                    return Err(BrokerError::Unauthorized(
                        "admin action broker_id mismatch".into(),
                    ));
                }
                let approver = store
                    .get_approver(&preview.appr_key_id)?
                    .ok_or_else(|| BrokerError::Unauthorized("unknown approver".into()))?;
                if approver.revoked {
                    return Err(BrokerError::Unauthorized("approver revoked".into()));
                }
                let sig_vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad sig pk: {e}")))?;
                let rev_vk = P256VerifyingKey::from_sec1_bytes(&approver.revoke_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad revoke pk: {e}")))?;
                let verified =
                    verify_signed_admin_action(&sig_vk, &rev_vk, &store.broker_id, &signed)?;
                verify_fresh_timestamp(verified.signed_at, now, "admin action")?;
                store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;
                (verified, approver.device_label)
            };

            let result_val = match verified.action.as_str() {
                "revoke_all" => {
                    let count = {
                        let mut mgr = rt.leases.lock().await;
                        mgr.revoke_all()
                    };
                    let standing = {
                        let store = rt.store.lock().await;
                        store.revoke_all_standing_grants()?
                    };
                    json!({ "action": "revoke_all", "revoked": count, "standingRevoked": standing })
                }
                "revoke_grant" => {
                    let target = verified.target.trim();
                    if target.is_empty() {
                        return Err(BrokerError::InvalidRequest("missing target".into()));
                    }
                    let active = {
                        let mut mgr = rt.leases.lock().await;
                        mgr.revoke_lease(target)
                    };
                    let standing = {
                        let store = rt.store.lock().await;
                        store.revoke_standing_grant(target)?
                    };
                    json!({
                        "action": "revoke_grant",
                        "grantId": target,
                        "revoked": active || standing,
                    })
                }
                "revoke_approver" => {
                    let target = verified.target.trim();
                    if target.is_empty() {
                        return Err(BrokerError::InvalidRequest("missing target".into()));
                    }
                    // Require exact 16-byte approver key ID so a 32-char hex string is never
                    // mis-decoded as 24-byte base64url!
                    let target_bytes = B64URL
                        .decode(target)
                        .ok()
                        .filter(|b| b.len() == 16)
                        .or_else(|| hex::decode(target).ok().filter(|b| b.len() == 16))
                        .ok_or_else(|| {
                            BrokerError::InvalidRequest(
                                "bad target approver id: expected 16-byte base64url or 32-char hex"
                                    .into(),
                            )
                        })?;
                    let (revoked, standing_revoked) = {
                        let store = rt.store.lock().await;
                        let revoked = store.revoke_approver(&target_bytes)?;
                        let standing = store.revoke_standing_grants_for_approver(&target_bytes)?;
                        (revoked, standing)
                    };
                    let active_revoked = {
                        let mut mgr = rt.leases.lock().await;
                        mgr.revoke_by_approver(&target_bytes)
                    };
                    json!({
                        "action": "revoke_approver",
                        "revoked": revoked,
                        "activeRevoked": active_revoked,
                        "standingRevoked": standing_revoked,
                    })
                }
                "freeze_item" => {
                    let target = verified.target.trim();
                    let bytes = uuid_or_hex_to_16_bytes(target).ok_or_else(|| {
                        BrokerError::InvalidRequest("target must be 16-byte UUID/hex".into())
                    })?;
                    {
                        let store = rt.store.lock().await;
                        store.freeze_cipher_id(&hex::encode(&bytes), now)?;
                    }
                    let active_revoked = {
                        let mut mgr = rt.leases.lock().await;
                        mgr.revoke_by_cipher_id(&bytes)
                    };
                    json!({
                        "action": "freeze_item",
                        "frozen": true,
                        "activeRevoked": active_revoked,
                    })
                }
                "clear_unattended_suspension" | "clear_suspension" => {
                    // Persist durable clear BEFORE mutating live RAM state!
                    {
                        let store = rt.store.lock().await;
                        store.set_unattended_suspended(false)?;
                    }
                    {
                        let mut mgr = rt.leases.lock().await;
                        mgr.clear_unattended_suspension();
                    }
                    json!({ "action": "clear_unattended_suspension", "cleared": true })
                }
                "add_honey_item" => {
                    let target = verified.target.trim();
                    let bytes = uuid_or_hex_to_16_bytes(target).ok_or_else(|| {
                        BrokerError::InvalidRequest("target must be 16-byte UUID/hex".into())
                    })?;
                    let store = rt.store.lock().await;
                    store.add_honey_item(&hex::encode(bytes), target, now)?;
                    json!({ "action": "add_honey_item", "added": true })
                }
                "remove_honey_item" => {
                    let target = verified.target.trim();
                    let bytes = uuid_or_hex_to_16_bytes(target).ok_or_else(|| {
                        BrokerError::InvalidRequest("target must be 16-byte UUID/hex".into())
                    })?;
                    let store = rt.store.lock().await;
                    let removed = store.remove_honey_item(&hex::encode(bytes))?;
                    json!({ "action": "remove_honey_item", "removed": removed })
                }
                other => {
                    return Err(BrokerError::InvalidRequest(format!(
                        "unknown admin action '{other}'"
                    )));
                }
            };

            {
                let store = rt.store.lock().await;
                let _ = store.append_audit(
                    now,
                    "admin_action",
                    &json!({
                        "action": verified.action,
                        "approver": approver_label,
                    })
                    .to_string(),
                    "{}",
                );
            }
            Ok(result_val)
        }

        "admin.clear_suspension" => {
            if peer_uid != 0 && rt.mode != BrokerMode::Dev {
                return Err(BrokerError::Unauthorized(
                    "admin.clear_suspension requires root or signed admin.action_signed".into(),
                ));
            }
            {
                let store = rt.store.lock().await;
                store.set_unattended_suspended(false)?;
                let _ = store.append_audit(
                    now_unix_secs(),
                    "clear_unattended_suspension",
                    &json!({ "peerUid": peer_uid }).to_string(),
                    "{}",
                );
            }
            {
                let mut mgr = rt.leases.lock().await;
                mgr.clear_unattended_suspension();
            }
            Ok(json!({ "cleared": true }))
        }

        // --- Dev-mode test-only RPCs (strictly forbidden in Managed AND Isolated modes!) ---
        "catalog.publish" => {
            if rt.mode != BrokerMode::Dev {
                return Err(BrokerError::Unauthorized(
                    "unsigned catalog.publish is only permitted in --dev mode; use catalog.publish_signed".into(),
                ));
            }
            let items = params
                .get("items")
                .ok_or_else(|| BrokerError::InvalidRequest("missing items".into()))?;
            let json_str = serde_json::to_string(items)
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let store = rt.store.lock().await;
            store.save_catalog_snapshot(&json_str, now_unix_secs())?;
            Ok(json!({ "saved": true }))
        }

        "approver.pair_dev" => {
            if rt.mode != BrokerMode::Dev {
                return Err(BrokerError::Unauthorized(
                    "approver.pair_dev is only allowed in --dev mode; use approver.pair_start/submit/confirm".into(),
                ));
            }
            let appr_key_id =
                B64URL
                    .decode(params["apprKeyIdB64"].as_str().ok_or_else(|| {
                        BrokerError::InvalidRequest("missing apprKeyIdB64".into())
                    })?)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let sig_pk_sec1 =
                B64URL
                    .decode(params["sigPkSec1B64"].as_str().ok_or_else(|| {
                        BrokerError::InvalidRequest("missing sigPkSec1B64".into())
                    })?)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let revoke_pk_sec1 =
                B64URL
                    .decode(params["revokePkSec1B64"].as_str().ok_or_else(|| {
                        BrokerError::InvalidRequest("missing revokePkSec1B64".into())
                    })?)
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let device_label = params["deviceLabel"]
                .as_str()
                .unwrap_or("Dev Approver")
                .to_string();
            let store = rt.store.lock().await;
            store.register_approver(&PairedApprover {
                appr_key_id,
                device_label,
                sig_pk_sec1,
                revoke_pk_sec1,
                last_counter: 0,
                revoked: false,
                paired_at: now_unix_secs(),
            })?;
            Ok(json!({ "paired": true }))
        }

        "overnight.create_pass" => {
            if rt.mode != BrokerMode::Dev {
                return Err(BrokerError::Unauthorized(
                    "unsigned overnight.create_pass is forbidden outside --dev; use overnight.create_pass_signed"
                        .into(),
                ));
            }
            let max_secs = params["maxSecs"]
                .as_u64()
                .unwrap_or(8 * 3600)
                .min(12 * 3600);
            let (pass_id, expires_at) = {
                let mut mgr = rt.leases.lock().await;
                if mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire".into(),
                    ));
                }
                let pass_id = mgr.create_overnight_pass(max_secs, None)?;
                let expires_at = mgr
                    .overnight_passes
                    .get(&pass_id)
                    .map(|p| p.expires_at)
                    .unwrap_or(0);
                (pass_id, expires_at)
            };
            {
                let store = rt.store.lock().await;
                let _ = store.append_audit(
                    now_unix_secs(),
                    "overnight_pass_created",
                    &json!({ "passId": pass_id, "expiresAt": expires_at }).to_string(),
                    "{}",
                );
            }
            Ok(json!({ "passId": pass_id, "expiresAt": expires_at }))
        }

        "overnight.shred_pass" => {
            let pass_id = params["passId"].as_str().unwrap_or("*");
            let revoked = {
                let mut mgr = rt.leases.lock().await;
                if pass_id == "*" || pass_id.is_empty() {
                    let all_ids = mgr.active_pass_ids();
                    let mut total = 0usize;
                    for id in all_ids {
                        total += mgr.shred_overnight_pass(&id);
                    }
                    total
                } else {
                    mgr.shred_overnight_pass(pass_id)
                }
            };
            Ok(json!({ "shredded": true, "revokedLeases": revoked }))
        }

        "audit.head" => {
            let store = rt.store.lock().await;
            let (count, head) = store.verify_audit_chain()?;
            Ok(json!({ "count": count, "headHex": hex::encode(head) }))
        }

        other => Err(BrokerError::InvalidRequest(format!(
            "unknown method: {other}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_engine::{EphemeralCa, build_upstream_tls_config};
    use oni_proto::{
        crypto::{compute_approver_key_id, hpke_seal_value, sign_p256_low_s},
        types::{
            AdminActionPayload, CatalogPublishPayload, Decision, NarrowedPolicy,
            OvernightPassRequest, PairingRegistration, SealedPlaintext, SealedRef, TAG_ACTION,
            TAG_CATALOG, TAG_OVERNIGHT_PASS, TAG_PAIR,
        },
    };
    use p256::ecdsa::SigningKey as P256SigningKey;
    use p256::elliptic_curve::Generate as _;

    fn make_runtime(tmp: &Path, mode: BrokerMode) -> Arc<BrokerRuntime> {
        let store = BrokerStore::open(tmp).unwrap();
        let _ca = EphemeralCa::generate().unwrap();
        Arc::new(BrokerRuntime {
            mode,
            client_uid: crate::sys::current_uid(),
            proxy_port: 19999,
            ca_bundle_path: tmp.join("ca.pem").to_string_lossy().into_owned(),
            run_dir: tmp.to_path_buf(),
            binary_sha256: "test-sha".into(),
            store: Arc::new(Mutex::new(store)),
            leases: Arc::new(Mutex::new(LeaseManager::default())),
            pairings: Mutex::new(HashMap::new()),
            tls_config: build_upstream_tls_config(),
            push_config: None,
        })
    }

    #[tokio::test]
    async fn full_production_signed_pairing_catalog_pass_standing_reload_and_honey_clear() {
        let tmp =
            std::env::temp_dir().join(format!("oni-broker-prod-{}", generate_id("t").unwrap()));
        let rt = make_runtime(&tmp, BrokerMode::Isolated);
        let uid = crate::sys::current_uid();

        // Dev RPCs MUST fail in Isolated & Managed modes!
        assert!(
            dispatch(&rt, uid, "approver.pair_dev", json!({}))
                .await
                .is_err()
        );
        assert!(
            dispatch(&rt, uid, "catalog.publish", json!({ "items": [] }))
                .await
                .is_err()
        );
        assert!(
            dispatch(&rt, uid, "overnight.create_pass", json!({}))
                .await
                .is_err()
        );

        // 1. Production SAS-verified pairing!
        let appr_sk = P256SigningKey::generate();
        let appr_pk_sec1 = appr_sk
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec();
        let revoke_sk = P256SigningKey::generate();
        let revoke_pk_sec1 = revoke_sk
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec();
        let appr_key_id = compute_approver_key_id(&appr_pk_sec1).to_vec();

        let start = dispatch(&rt, uid, "approver.pair_start", json!({}))
            .await
            .unwrap();
        let pairing_id = start["pairingId"].as_str().unwrap().to_string();
        let broker_id = hex::decode(start["brokerId"].as_str().unwrap()).unwrap();
        let challenge = B64URL
            .decode(start["challengeB64"].as_str().unwrap())
            .unwrap();

        let reg = PairingRegistration {
            tag: TAG_PAIR.into(),
            broker_id: broker_id.clone(),
            challenge_nonce: challenge.clone(),
            appr_key_id: appr_key_id.clone(),
            sig_pk_sec1: appr_pk_sec1.clone(),
            revoke_pk_sec1: revoke_pk_sec1.clone(),
            device_label: "MacBook Touch ID".into(),
            signed_at: now_unix_secs(),
        };
        let reg_cbor = encode_canonical(&reg).unwrap();
        let reg_sig = sign_p256_low_s(&appr_sk, TAG_PAIR, &reg_cbor);
        let signed_reg = SignedPairingRegistration {
            reg_cbor,
            ecdsa_sig: reg_sig.to_vec(),
        };
        let signed_reg_b64 = B64URL.encode(encode_canonical(&signed_reg).unwrap());
        let sub = dispatch(
            &rt,
            uid,
            "approver.pair_submit",
            json!({
                "pairingId": pairing_id,
                "signedRegistrationB64": signed_reg_b64,
            }),
        )
        .await
        .unwrap();
        // SECURITY: `approver.pair_submit` must NEVER leak `sas` back to P_user!
        assert!(sub.get("sas").is_none());

        // Duplicate `pair_submit` for the same session must be rejected (no silent overwrite).
        assert!(
            dispatch(
                &rt,
                uid,
                "approver.pair_submit",
                json!({ "pairingId": pairing_id, "signedRegistrationB64": signed_reg_b64 })
            )
            .await
            .is_err()
        );

        // `approver.pair_inspect` exposes deviceLabel & apprKeyIdB64 without leaking `sas`.
        let inspect = dispatch(
            &rt,
            uid,
            "approver.pair_inspect",
            json!({ "pairingId": pairing_id }),
        )
        .await
        .unwrap();
        assert_eq!(inspect["hasSubmitted"], true);
        assert!(inspect.get("sas").is_none());

        // Compute the SAS out-of-band on the hardware approver side (just like Approver.app / Mobile).
        let broker_ed_pk: [u8; 32] = B64URL
            .decode(start["brokerEd25519Pk"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let broker_kem_pk: [u8; 32] = B64URL
            .decode(start["brokerKemPk"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let sas = compute_pairing_sas(&broker_ed_pk, &broker_kem_pk, &appr_pk_sec1, &challenge);

        // Non-root confirm in Isolated mode MUST fail with `authorization_required`!
        if uid != 0 {
            let auth_err = dispatch(
                &rt,
                uid,
                "approver.pair_confirm",
                json!({ "pairingId": pairing_id, "sas": sas }),
            )
            .await
            .unwrap_err();
            assert_eq!(auth_err.code(), "authorization_required");
        }
        // Wrong SAS as root rejected with distinct `sas_mismatch` error code:
        let sas_err = dispatch(
            &rt,
            0,
            "approver.pair_confirm",
            json!({ "pairingId": pairing_id, "sas": "000-000" }),
        )
        .await
        .unwrap_err();
        assert_eq!(sas_err.code(), "sas_mismatch");
        // Correct SAS as root pairs approver:
        let conf = dispatch(
            &rt,
            0,
            "approver.pair_confirm",
            json!({ "pairingId": pairing_id, "sas": sas }),
        )
        .await
        .unwrap();
        assert_eq!(conf["paired"], true);

        // 2. Signed catalog publish in production mode!
        let cat_payload = CatalogPublishPayload {
            tag: TAG_CATALOG.into(),
            broker_id: broker_id.clone(),
            appr_key_id: appr_key_id.clone(),
            counter: 1,
            published_at: now_unix_secs(),
            catalog_json: json!([{ "itemId": "11111111-1111-1111-1111-111111111111", "name": "env: Cloudflare" }]).to_string(),
        };
        let cat_cbor = encode_canonical(&cat_payload).unwrap();
        let cat_sig = sign_p256_low_s(&appr_sk, TAG_CATALOG, &cat_cbor);
        let signed_cat = SignedCatalogPublish {
            payload_cbor: cat_cbor,
            ecdsa_sig: cat_sig.to_vec(),
        };
        let cat_res = dispatch(
            &rt,
            uid,
            "catalog.publish_signed",
            json!({ "signedCatalogB64": B64URL.encode(encode_canonical(&signed_cat).unwrap()) }),
        )
        .await
        .unwrap();
        assert_eq!(cat_res["itemCount"], 1);

        // 3. Signed overnight pass in production mode!
        let pass_req = OvernightPassRequest {
            tag: TAG_OVERNIGHT_PASS.into(),
            broker_id: broker_id.clone(),
            appr_key_id: appr_key_id.clone(),
            counter: 2,
            signed_at: now_unix_secs(),
            max_secs: 3600,
        };
        let pass_cbor = encode_canonical(&pass_req).unwrap();
        let pass_sig = sign_p256_low_s(&appr_sk, TAG_OVERNIGHT_PASS, &pass_cbor);
        let signed_pass = SignedOvernightPassRequest {
            req_cbor: pass_cbor,
            ecdsa_sig: pass_sig.to_vec(),
        };
        let pass_res = dispatch(
            &rt,
            uid,
            "overnight.create_pass_signed",
            json!({ "signedRequestB64": B64URL.encode(encode_canonical(&signed_pass).unwrap()) }),
        )
        .await
        .unwrap();
        assert!(pass_res["passId"].as_str().unwrap().starts_with("pass_"));

        // 4. Register an explicit Honey Secret via signed admin action (biometric K_sig, key_role=0),
        // verify tripwire, verify K_revoke (key_role=1) CAN sign `revoke_all` but CANNOT clear suspension,
        // and verify K_sig (key_role=0) clears suspension!
        let honey_uuid = "deadbeef-dead-beef-dead-beefdeadbeef";
        let add_honey = AdminActionPayload {
            tag: TAG_ACTION.into(),
            broker_id: broker_id.clone(),
            appr_key_id: appr_key_id.clone(),
            counter: 3,
            signed_at: now_unix_secs(),
            action: "add_honey_item".into(),
            target: honey_uuid.into(),
        };
        let ah_cbor = encode_canonical(&add_honey).unwrap();
        let ah_sig = sign_p256_low_s(&appr_sk, TAG_ACTION, &ah_cbor);
        dispatch(
            &rt,
            uid,
            "admin.action_signed",
            json!({
                "signedActionB64": B64URL.encode(encode_canonical(&SignedAdminAction {
                    action_cbor: ah_cbor,
                    ecdsa_sig: ah_sig.to_vec(),
                    key_role: 0,
                }).unwrap())
            }),
        )
        .await
        .unwrap();

        // Requesting the honey cipher_id trips circuit breaker & persists suspension!
        assert!(
            dispatch(
                &rt,
                uid,
                "grant.request",
                json!({
                    "threadId": "thread:bad",
                    "itemId": honey_uuid,
                    "itemLabel": "Decoy",
                })
            )
            .await
            .is_err()
        );
        let st = dispatch(&rt, uid, "status", json!({})).await.unwrap();
        assert_eq!(st["unattendedSuspended"], true);

        // Presence-free K_revoke (key_role=1) MUST succeed for downgrade `revoke_all`...
        let rev_all = AdminActionPayload {
            tag: TAG_ACTION.into(),
            broker_id: broker_id.clone(),
            appr_key_id: appr_key_id.clone(),
            counter: 4,
            signed_at: now_unix_secs(),
            action: "revoke_all".into(),
            target: String::new(),
        };
        let ra_cbor = encode_canonical(&rev_all).unwrap();
        let ra_sig = sign_p256_low_s(&revoke_sk, TAG_ACTION, &ra_cbor);
        dispatch(
            &rt,
            uid,
            "admin.action_signed",
            json!({
                "signedActionB64": B64URL.encode(encode_canonical(&SignedAdminAction {
                    action_cbor: ra_cbor,
                    ecdsa_sig: ra_sig.to_vec(),
                    key_role: 1,
                }).unwrap())
            }),
        )
        .await
        .unwrap();

        // ...but K_revoke MUST be rejected for privilege-raising `clear_unattended_suspension`!
        let bad_clr = AdminActionPayload {
            tag: TAG_ACTION.into(),
            broker_id: broker_id.clone(),
            appr_key_id: appr_key_id.clone(),
            counter: 5,
            signed_at: now_unix_secs(),
            action: "clear_unattended_suspension".into(),
            target: String::new(),
        };
        let bad_clr_cbor = encode_canonical(&bad_clr).unwrap();
        let bad_clr_sig = sign_p256_low_s(&revoke_sk, TAG_ACTION, &bad_clr_cbor);
        assert!(
            dispatch(
                &rt,
                uid,
                "admin.action_signed",
                json!({
                    "signedActionB64": B64URL.encode(encode_canonical(&SignedAdminAction {
                        action_cbor: bad_clr_cbor.clone(),
                        ecdsa_sig: bad_clr_sig.to_vec(),
                        key_role: 1,
                    }).unwrap())
                }),
            )
            .await
            .is_err()
        );

        // Biometric K_sig (key_role=0) clears suspension cleanly!
        let clr_sig = sign_p256_low_s(&appr_sk, TAG_ACTION, &bad_clr_cbor);
        dispatch(
            &rt,
            uid,
            "admin.action_signed",
            json!({
                "signedActionB64": B64URL.encode(encode_canonical(&SignedAdminAction {
                    action_cbor: bad_clr_cbor,
                    ecdsa_sig: clr_sig.to_vec(),
                    key_role: 0,
                }).unwrap())
            }),
        )
        .await
        .unwrap();
        let st2 = dispatch(&rt, uid, "status", json!({})).await.unwrap();
        assert_eq!(st2["unattendedSuspended"], false);

        // 5. Standing grant (mode 2) + pending request survive simulated daemon restart!
        let stand_req = dispatch(
            &rt,
            uid,
            "grant.request",
            json!({
                "threadId": "thread:cron",
                "runId": "run:1",
                "scheduledTaskId": "task:nightly",
                "itemLabel": "env: Cloudflare",
                "lifetimeMode": 2,
                "leaseMaxSecs": 86400,
                "routes": [{
                    "host": "api.cloudflare.com",
                    "port": 443,
                    "methods": ["GET"],
                    "path_globs": ["/client/v4/**"],
                    "template": "cloudflare",
                    "tier": 1
                }]
            }),
        )
        .await
        .unwrap();
        let req_id = stand_req["requestId"].as_str().unwrap().to_string();
        let signed_desc: SignedDescriptor = decode_canonical(
            &B64URL
                .decode(stand_req["signedDescriptorB64"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap();
        let broker_vk = rt.store.lock().await.ed_verifying_key();
        let (desc, desc_hash) = verify_descriptor(&broker_vk, &signed_desc, false).unwrap();

        // Also create a deferred Morning Digest request (stays pending across restart!).
        let _deferred = dispatch(
            &rt,
            uid,
            "grant.request",
            json!({
                "threadId": "thread:digest",
                "itemLabel": "env: Deferred",
                "approvalTtlSecs": 57600,
                "routes": [{
                    "host": "api.github.com",
                    "port": 443,
                    "methods": ["GET"],
                    "path_globs": ["/user"],
                    "template": "github",
                    "tier": 1
                }]
            }),
        )
        .await
        .unwrap();

        // Approve standing grant
        let pt = SealedPlaintext {
            value: b"cf-standing-secret".to_vec(),
            kind: 3,
            provenance: 0,
            ct_hash: vec![0xab; 32],
            env_name: Some("CF_API_KEY".into()),
        };
        let env = hpke_seal_value(&desc.seal_to, &desc_hash, 0, &appr_key_id, &pt).unwrap();
        let env_hash = sha256(&encode_canonical(&env).unwrap()).to_vec();
        let dec = Decision {
            tag: TAG_GRANT.into(),
            desc_hash: desc_hash.to_vec(),
            appr_key_id: appr_key_id.clone(),
            counter: 6,
            signed_at: now_unix_secs(),
            verdict: 1,
            narrowed: NarrowedPolicy {
                items_mask: vec![1],
                routes: desc.routes.clone(),
                lifetime: desc.lifetime.clone(),
                budget: desc.budget.clone(),
            },
            sealed: vec![SealedRef {
                field_idx: 0,
                env_hash,
            }],
        };
        let dec_cbor = encode_canonical(&dec).unwrap();
        let dec_sig = sign_p256_low_s(&appr_sk, TAG_GRANT, &dec_cbor);
        let grant_res = dispatch(
            &rt,
            uid,
            "relay.push_decision",
            json!({
                "requestId": req_id,
                "signedDecisionB64": B64URL.encode(encode_canonical(&SignedDecision {
                    decision_cbor: dec_cbor,
                    ecdsa_sig: dec_sig.to_vec(),
                    envelopes: vec![env],
                }).unwrap()),
                "itemLabel": "env: Cloudflare",
            }),
        )
        .await
        .unwrap();
        let grant_id = grant_res["grantId"].as_str().unwrap().to_string();

        // Simulate daemon restart on same SQLite directory!
        drop(rt);
        let rt2 = make_runtime(&tmp, BrokerMode::Isolated);
        let (reloaded_pending, reloaded_standing) = reload_persisted_state(&rt2).await.unwrap();
        assert_eq!(
            reloaded_pending, 1,
            "deferred Morning Digest request must survive restart"
        );
        assert_eq!(
            reloaded_standing, 1,
            "standing grant must reload automatically on startup"
        );

        // Reloaded standing grant enforces scheduledTaskId isolation!
        assert!(
            dispatch(
                &rt2,
                uid,
                "lease.env",
                json!({ "grantId": grant_id, "scheduledTaskId": "task:other" })
            )
            .await
            .is_err()
        );
        let ok_env = dispatch(
            &rt2,
            uid,
            "lease.env",
            json!({ "grantId": grant_id, "scheduledTaskId": "task:nightly" }),
        )
        .await
        .unwrap();
        assert!(
            ok_env["env"]["CF_API_KEY"]
                .as_str()
                .unwrap()
                .starts_with("oni_sec_v1_")
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn managed_mode_blocks_dev_rpcs_and_standing_grants_and_enforces_thread_token() {
        let tmp =
            std::env::temp_dir().join(format!("oni-broker-mgr-{}", generate_id("m").unwrap()));
        let rt = make_runtime(&tmp, BrokerMode::Managed);
        let uid = crate::sys::current_uid();

        // Dev RPCs forbidden in Managed mode.
        assert!(
            dispatch(&rt, uid, "approver.pair_dev", json!({}))
                .await
                .is_err()
        );
        assert!(
            dispatch(&rt, uid, "catalog.publish", json!({ "items": [] }))
                .await
                .is_err()
        );

        // Standing grants (mode 2) forbidden in Managed mode.
        assert!(
            dispatch(
                &rt,
                uid,
                "grant.request",
                json!({
                    "threadId": "t1",
                    "itemLabel": "env: CI",
                    "lifetimeMode": 2,
                })
            )
            .await
            .is_err()
        );

        let st = dispatch(&rt, uid, "status", json!({})).await.unwrap();
        assert_eq!(st["mode"], "managed");
        assert_eq!(st["protocolVersion"], BROKER_PROTOCOL_VERSION);

        // Restricted lease must reject `sealed.run` for mismatched template OR mismatched target host:port
        // BEFORE opening secrets, charging usage, or spawning adb!
        let now = now_unix_secs();
        let tok = generate_caller_token().unwrap();
        {
            let mut mgr = rt.leases.lock().await;
            mgr.insert_lease(ActiveLease {
                grant_id: "g_sealed_test".into(),
                item_label: "ADB Pair".into(),
                cipher_ids: vec![],
                appr_key_id: vec![0xbb; 16],
                thread_id: "t_adb".into(),
                caller_token: tok.clone(),
                scheduled_task_id: None,
                unattended: false,
                pass_id: None,
                routes: vec![RouteRule {
                    host: "192.168.1.50".into(),
                    port: 37123,
                    methods: vec!["POST".into()],
                    path_globs: vec!["/**".into()],
                    template: "adb_pair".into(),
                    tier: 1,
                    allow_private_ip: true,
                    ssh_host_key_sha256: vec![],
                }],
                lifetime: LifetimeSpec {
                    mode: 1,
                    idle_secs: 600,
                    max_secs: 3600,
                    windows: vec![],
                },
                budget: BudgetSpec {
                    max_requests: 5,
                    max_bytes: 1_000_000,
                    max_distinct_paths: 5,
                },
                created_at: now,
                last_used_at: now,
                expires_at: now + 3600,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: HashSet::new(),
                once_in_flight: false,
                fields: vec![LeaseField {
                    name: "PAIRING_CODE".into(),
                    env_name: None,
                    placeholder: generate_placeholder().unwrap(),
                    is_secret: true,
                    kind: 3,
                    value: b"123456".to_vec(),
                }],
                ssh_agent: None,
            });
            mgr.insert_lease(ActiveLease {
                grant_id: "g_api_only".into(),
                item_label: "GitHub Token".into(),
                cipher_ids: vec![],
                appr_key_id: vec![0xbb; 16],
                thread_id: "t_adb".into(),
                caller_token: tok.clone(),
                scheduled_task_id: None,
                unattended: false,
                pass_id: None,
                routes: vec![RouteRule {
                    host: "api.github.com".into(),
                    port: 443,
                    methods: vec!["GET".into()],
                    path_globs: vec!["/**".into()],
                    template: "github".into(),
                    tier: 1,
                    allow_private_ip: false,
                    ssh_host_key_sha256: vec![],
                }],
                lifetime: LifetimeSpec {
                    mode: 1,
                    idle_secs: 600,
                    max_secs: 3600,
                    windows: vec![],
                },
                budget: BudgetSpec {
                    max_requests: 5,
                    max_bytes: 1_000_000,
                    max_distinct_paths: 5,
                },
                created_at: now,
                last_used_at: now,
                expires_at: now + 3600,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: HashSet::new(),
                once_in_flight: false,
                fields: vec![LeaseField {
                    name: "GH_TOKEN".into(),
                    env_name: None,
                    placeholder: generate_placeholder().unwrap(),
                    is_secret: true,
                    kind: 3,
                    value: b"ghp_secret".to_vec(),
                }],
                ssh_agent: None,
            });
        }
        // Wrong target host:port on adb_pair lease -> PolicyDenied and 0 requests_used!
        let bad_target = dispatch(
            &rt,
            uid,
            "sealed.run",
            json!({
                "grantId": "g_sealed_test",
                "template": "adb_pair",
                "targetHostPort": "192.168.1.99:37123",
                "callerToken": tok,
            }),
        )
        .await;
        assert!(matches!(bad_target, Err(BrokerError::PolicyDenied(_))));
        assert_eq!(
            rt.leases.lock().await.leases["g_sealed_test"].requests_used,
            0
        );

        // API lease (template="github") trying to run `adb_pair` -> PolicyDenied and 0 requests_used!
        let bad_tpl = dispatch(
            &rt,
            uid,
            "sealed.run",
            json!({
                "grantId": "g_api_only",
                "template": "adb_pair",
                "targetHostPort": "api.github.com:443",
                "callerToken": tok,
            }),
        )
        .await;
        assert!(matches!(bad_tpl, Err(BrokerError::PolicyDenied(_))));
        assert_eq!(rt.leases.lock().await.leases["g_api_only"].requests_used, 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
