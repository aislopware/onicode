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
use zeroize::Zeroizing;

use crate::{
    BrokerError,
    http_engine::{SealedFetchRequest, execute_sealed_fetch},
    leases::{
        ActiveLease, LeaseField, LeaseManager, PendingRequestState, generate_caller_token,
        generate_id, generate_placeholder, now_unix_secs,
    },
    policy::normalize_host,
    push_client::{PushGatewayConfig, build_honey_secret_alert, send_broker_alert},
    scrubber::SecretScrubber,
    sealed_actions::{SealedActionSpec, SealedActionTemplate, run_sealed_action},
    ssh_agent::{EphemeralSshKey, spawn_ephemeral_ssh_agent},
    store::{BrokerStore, PairedApprover, StoredPendingRequest, StoredStandingGrant},
};

pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024; // 4 MiB (supports signed 2 MiB catalog publish)
const PAIRING_SESSION_TTL_SECS: u64 = 300;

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
    pub submitted: Option<SubmittedPairing>,
}

pub struct SubmittedPairing {
    pub appr_key_id: Vec<u8>,
    pub sig_pk_sec1: Vec<u8>,
    pub revoke_pk_sec1: Vec<u8>,
    pub device_label: String,
    pub sas: String,
}

pub struct BrokerRuntime {
    pub mode: BrokerMode,
    pub client_uid: u32,
    pub proxy_port: u16,
    pub ca_bundle_path: String,
    pub run_dir: PathBuf,
    pub binary_sha256: String,
    pub store: Mutex<BrokerStore>,
    pub leases: Arc<Mutex<LeaseManager>>,
    pub pairings: Mutex<HashMap<String, PendingPairingSession>>,
    pub tls_config: Arc<rustls::ClientConfig>,
    pub push_config: Option<PushGatewayConfig>,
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
/// (for 16h Morning Digest), and active standing grants (for Isolated/Dev modes) on startup.
pub async fn reload_persisted_state(
    rt: &Arc<BrokerRuntime>,
) -> Result<(usize, usize), BrokerError> {
    let now = now_unix_secs();
    let (suspended, pending_rows, standing_rows, broker_ed_vk, static_kem_sk, approvers_by_id) = {
        let store = rt.store.lock().await;
        let suspended = store.is_unattended_suspended().unwrap_or(false);
        let pending = store.load_active_pending_requests(now).unwrap_or_default();
        let standing = if rt.mode != BrokerMode::Managed {
            store.load_active_standing_grants(now).unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut approvers = HashMap::new();
        for a in store.list_approvers().unwrap_or_default() {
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

    if !suspended {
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
            if decision.verdict != 1 || decision.desc_hash.as_slice() != desc_hash.as_slice() {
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

            let mut lease_fields = Vec::new();
            let mut ssh_keys = Vec::new();
            let mut open_ok = true;
            for env in &signed_dec.envelopes {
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
                if pt.kind == FieldKind::SshPrivateKey as u8
                    && let Ok(pem) = String::from_utf8(pt.value.clone())
                {
                    ssh_keys.push(EphemeralSshKey {
                        label: var_name.clone(),
                        openssh_pem: pem,
                        allowed_host_key_sha256: HashSet::new(),
                    });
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

            let ssh_agent = if !ssh_keys.is_empty() {
                spawn_ephemeral_ssh_agent(&rt.run_dir, &sg.grant_id, ssh_keys, rt.client_uid).ok()
            } else {
                None
            };
            let Ok(caller_token) = generate_caller_token() else {
                continue;
            };
            mgr.insert_lease(ActiveLease {
                grant_id: sg.grant_id.clone(),
                item_label: sg.item_id.clone(),
                thread_id: desc.origin.thread_id.clone(),
                caller_token,
                scheduled_task_id: sg.scheduled_task_id.clone(),
                unattended: true,
                pass_id: None,
                routes: decision.narrowed.routes.clone(),
                lifetime: decision.narrowed.lifetime.clone(),
                budget: decision.narrowed.budget.clone(),
                created_at: decision.signed_at,
                last_used_at: now,
                expires_at: sg.expires_at,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: HashSet::new(),
                fields: lease_fields,
                ssh_agent,
            });
            reloaded_standing += 1;
        }
    }

    Ok((reloaded_pending, reloaded_standing))
}

pub async fn run_control_server(
    socket_path: &Path,
    runtime: Arc<BrokerRuntime>,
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
        let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(sock_mode));
    }

    loop {
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|e| BrokerError::Sys(format!("accept uds: {e}")))?;
        let rt = Arc::clone(&runtime);
        tokio::spawn(async move {
            let _ = handle_client(stream, rt).await;
        });
    }
}

async fn handle_client(mut stream: UnixStream, rt: Arc<BrokerRuntime>) -> Result<(), BrokerError> {
    let peer_uid = crate::sys::check_peer_uid(&stream, rt.client_uid)?;
    loop {
        let mut len_buf = [0u8; 4];
        match stream.read_exact(&mut len_buf).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(BrokerError::Sys(e.to_string())),
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        if len == 0 || len > MAX_FRAME_BYTES {
            return Err(BrokerError::InvalidRequest(format!(
                "frame size {len} out of bounds"
            )));
        }
        let mut payload = vec![0u8; len];
        stream
            .read_exact(&mut payload)
            .await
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
            pairings.insert(
                pairing_id.clone(),
                PendingPairingSession {
                    challenge,
                    expires_at,
                    submitted: None,
                },
            );

            let uri = format!(
                "onicode://broker-pair?id={broker_id_hex}&sig={ed_pk_b64}&kem={kem_pk_b64}&challenge={challenge_b64}&mode={}",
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
            let reg = verify_signed_pairing_registration(&broker_id, &session.challenge, &signed)?;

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
                sas: sas.clone(),
            });

            Ok(json!({
                "pairingId": pairing_id,
                "sas": sas,
                "apprKeyIdB64": appr_key_id_b64,
                "deviceLabel": device_label,
                "status": "awaiting_sas_confirmation",
            }))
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

            let submitted = {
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
                if !bool::from(supplied_sas.as_bytes().ct_eq(sub.sas.as_bytes())) {
                    return Err(BrokerError::Unauthorized(
                        "6-digit SAS verification code mismatch".into(),
                    ));
                }
                // In Isolated mode, once at least one approver is already paired, adding additional
                // approvers requires root (`sudo onicode-broker pair`) so an untrusted same-UID
                // caller cannot silently add a rogue device.
                let active_approvers = {
                    let store = rt.store.lock().await;
                    store
                        .list_approvers()?
                        .into_iter()
                        .filter(|a| !a.revoked)
                        .count()
                };
                if rt.mode == BrokerMode::Isolated && active_approvers > 0 && peer_uid != 0 {
                    return Err(BrokerError::Unauthorized(
                        "adding additional approvers in isolated mode requires sudo (`sudo onicode-broker pair`)".into(),
                    ));
                }
                pairings.remove(pairing_id).unwrap().submitted.unwrap()
            };

            let appr_key_id_b64 = B64URL.encode(&submitted.appr_key_id);
            {
                let store = rt.store.lock().await;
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
            store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;

            // Verify JSON array validity before saving metadata catalog.
            let parsed_items: Vec<Value> =
                serde_json::from_str(&verified.catalog_json).map_err(|e| {
                    BrokerError::InvalidRequest(format!("catalog_json must be array: {e}"))
                })?;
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
            let (verified, entry_hash) = verify_signed_ledger_entry(&sig_vk, &rev_vk, &signed)?;

            let prev_hash: [u8; 32] =
                verified.prev_hash.as_slice().try_into().map_err(|_| {
                    BrokerError::InvalidRequest("prev_hash must be 32 bytes".into())
                })?;
            store.append_scope_ledger(verified.seq, &prev_hash, &entry_hash, &raw)?;
            let _ = store.append_audit(
                now,
                "scope_ledger_appended",
                &json!({
                    "seq": verified.seq,
                    "entryHashHex": hex::encode(entry_hash),
                    "approver": approver.device_label,
                })
                .to_string(),
                "{}",
            );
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
            let exposure = params["exposure"].as_u64().unwrap_or(1) as u8;
            let lifetime_mode = params["lifetimeMode"].as_u64().unwrap_or(1) as u8;

            if lifetime_mode == 2 && rt.mode == BrokerMode::Managed {
                return Err(BrokerError::PolicyDenied(
                    "persistent standing grants (lifetimeMode=2) require Isolated separate-UID mode (Tier B)"
                        .into(),
                ));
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
                            let fields: Vec<FieldRef> = if field_names.is_empty() {
                                vec![FieldRef {
                                    kind: 3,
                                    name: item_label.clone(),
                                }]
                            } else {
                                field_names
                                    .into_iter()
                                    .map(|name| FieldRef { kind: 3, name })
                                    .collect()
                            };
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
                vec![ItemReq {
                    vault: 0,
                    org_id: None,
                    cipher_id,
                    fields: vec![FieldRef {
                        kind: 3,
                        name: item_label.clone(),
                    }],
                }]
            };

            // Honey Secret tripwire: triggered ONLY on user-configured honey cipher IDs!
            let is_honey = {
                let store = rt.store.lock().await;
                let mut hit = false;
                for it in &items {
                    if store.is_honey_cipher_id(&it.cipher_id)? {
                        hit = true;
                        break;
                    }
                }
                hit
            };
            if is_honey {
                let killed = {
                    let mut mgr = rt.leases.lock().await;
                    mgr.kill_all_unattended()
                };
                let broker_id = {
                    let store = rt.store.lock().await;
                    let _ = store.set_unattended_suspended(true);
                    let _ = store.revoke_all_standing_grants();
                    let _ = store.append_audit(
                        now,
                        "honey_secret_tripwire",
                        &json!({ "item": item_label, "killedUnattended": killed }).to_string(),
                        &json!({ "threadId": thread_id, "runId": run_id }).to_string(),
                    );
                    store.broker_id
                };
                if let Some(ref push_cfg) = rt.push_config {
                    let alert = build_honey_secret_alert(&broker_id, &item_label, now);
                    let tls = Arc::clone(&rt.tls_config);
                    let cfg = push_cfg.clone();
                    tokio::spawn(async move {
                        let _ = send_broker_alert(tls, &cfg, &alert).await;
                    });
                }
                return Err(BrokerError::PolicyDenied(
                    "HONEY SECRET TRIPWIRE TRIGGERED: all unattended grants revoked".into(),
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
                        max_requests: params["maxRequests"].as_u64().unwrap_or(200) as u32,
                        max_bytes: params["maxBytes"].as_u64().unwrap_or(50 * 1024 * 1024),
                        max_distinct_paths: params["maxDistinctPaths"].as_u64().unwrap_or(50)
                            as u32,
                    },
                    seal_to,
                    seal_kind,
                    ledger_head,
                };
                let signed = sign_descriptor(&store.ed_signing_key, &desc)?;
                let signed_cbor = encode_canonical(&signed)?;
                let desc_hash = sha256(&signed.desc_cbor);
                // Persist pending request so 16h Morning Digest survives daemon restarts!
                store.save_pending_request(&StoredPendingRequest {
                    request_id_hex: req_id_hex.clone(),
                    request_id: request_id.clone(),
                    desc_hash,
                    signed_descriptor_cbor: signed_cbor.clone(),
                    descriptor_cbor: signed.desc_cbor,
                    ephemeral_kem_sk: ephemeral_sk.clone(),
                    expires_at: desc.expires_at,
                })?;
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
                {
                    let store = rt.store.lock().await;
                    let _ = store.remove_pending_request(req_id_hex);
                }
                return Err(BrokerError::LeaseExpired("descriptor expired".into()));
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
                let vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                    .map_err(|e| BrokerError::Crypto(format!("bad approver pk: {e}")))?;
                verify_p256_low_s(
                    &vk,
                    TAG_GRANT,
                    &signed_dec.decision_cbor,
                    &signed_dec.ecdsa_sig,
                )?;
                store.advance_approver_counter(&decision.appr_key_id, decision.counter)?;
                (approver.device_label, Zeroizing::new(*store.static_kem_sk))
            };

            {
                let mut mgr = rt.leases.lock().await;
                if mgr.pending_requests.remove(req_id_hex).is_none() {
                    return Err(BrokerError::InvalidRequest(
                        "pending request already consumed".into(),
                    ));
                }
            }
            {
                let store = rt.store.lock().await;
                let _ = store.remove_pending_request(req_id_hex);
            }

            if decision.verdict == 0 {
                let store = rt.store.lock().await;
                let _ = store.append_audit(
                    now,
                    "grant_declined",
                    &json!({ "requestId": req_id_hex }).to_string(),
                    "{}",
                );
                return Ok(json!({ "status": "declined" }));
            }

            verify_narrowing(&descriptor, &decision.narrowed)?;

            if decision.narrowed.lifetime.mode == 2 && rt.mode == BrokerMode::Managed {
                return Err(BrokerError::PolicyDenied(
                    "standing grants (mode 2) are forbidden in Managed mode".into(),
                ));
            }

            let kem_sk: Zeroizing<[u8; 32]> = ephemeral_kem_sk.unwrap_or(static_kem_sk);
            let mut lease_fields = Vec::new();
            let mut ssh_keys = Vec::new();
            let mut public_env = serde_json::Map::new();
            for env in &signed_dec.envelopes {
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
                    let pem = String::from_utf8(pt.value.clone()).map_err(|_| {
                        BrokerError::Crypto("SSH private key field is not valid UTF-8".into())
                    })?;
                    ssh_keys.push(EphemeralSshKey {
                        label: var_name.clone(),
                        openssh_pem: pem,
                        allowed_host_key_sha256: HashSet::new(),
                    });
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

            let grant_id = generate_id("g")?;
            let caller_token = generate_caller_token()?;
            let max_secs = decision.narrowed.lifetime.max_secs.max(60);
            let expires_at = now + max_secs;
            let unattended = matches!(decision.narrowed.lifetime.mode, 2 | 3);
            let mut budget = decision.narrowed.budget.clone();
            if decision.narrowed.lifetime.mode == 0 {
                budget.max_requests = 1;
            }

            if decision.narrowed.lifetime.mode == 2 {
                let store = rt.store.lock().await;
                store.save_standing_grant(&StoredStandingGrant {
                    grant_id: grant_id.clone(),
                    scheduled_task_id: descriptor.origin.scheduled_task_id.clone(),
                    item_id: params["itemLabel"].as_str().unwrap_or("standing").into(),
                    signed_decision_cbor: raw.clone(),
                    signed_descriptor_cbor: signed_descriptor_cbor.clone(),
                    expires_at,
                    revoked: false,
                })?;
            }

            let ssh_agent = if !ssh_keys.is_empty() {
                Some(spawn_ephemeral_ssh_agent(
                    &rt.run_dir,
                    &grant_id,
                    ssh_keys,
                    rt.client_uid,
                )?)
            } else {
                None
            };
            let ssh_auth_sock = ssh_agent
                .as_ref()
                .map(|h| h.socket_path.to_string_lossy().into_owned());

            {
                let mut mgr = rt.leases.lock().await;
                let pass_id = if decision.narrowed.lifetime.mode == 3 {
                    let active = mgr.active_pass_ids().into_iter().next().ok_or_else(|| {
                        BrokerError::PolicyDenied(
                            "overnight pass lease requires an active overnight pass".into(),
                        )
                    })?;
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
                    fields: lease_fields,
                    ssh_agent,
                });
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
            let standing_removed = {
                let store = rt.store.lock().await;
                store.revoke_standing_grant(grant_id).unwrap_or(false)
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
            let resp = execute_sealed_fetch(&rt.leases, &rt.tls_config, req, true).await?;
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
            let (stdin_secret, raw_secrets) = {
                let mut mgr = rt.leases.lock().await;
                let now = now_unix_secs();
                mgr.sweep_expired(now);
                mgr.authorize_lease_caller(grant_id, thread_id, caller_token, scheduled_task_id)?;
                let lease = mgr
                    .leases
                    .get(grant_id)
                    .ok_or_else(|| BrokerError::LeaseExpired("lease expired".into()))?;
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
                mgr.charge_lease_usage(grant_id, &format!("sealed:{template_name}"), 0, now)?;
                (secret_val, all_raws)
            };

            let slices: Vec<&[u8]> = raw_secrets.iter().map(|s| s.as_slice()).collect();
            let scrubber = SecretScrubber::new(&slices);
            let out = run_sealed_action(
                &SealedActionSpec {
                    template,
                    target_host_port,
                    timeout_secs,
                },
                &stdin_secret,
                &scrubber,
            )
            .await?;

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
            let (approver_label, max_secs) = {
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
                store.advance_approver_counter(&verified.appr_key_id, verified.counter)?;
                (approver.device_label, verified.max_secs)
            };

            let (pass_id, expires_at) = {
                let mut mgr = rt.leases.lock().await;
                if mgr.unattended_suspended {
                    return Err(BrokerError::PolicyDenied(
                        "unattended grants are suspended by security tripwire; clear via signed admin action or admin CLI"
                            .into(),
                    ));
                }
                let pass_id = mgr.create_overnight_pass(max_secs)?;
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
                        store.revoke_standing_grant(target).unwrap_or(false)
                    };
                    json!({ "action": "revoke_grant", "revoked": active || standing })
                }
                "revoke_approver" => {
                    let target = verified.target.trim();
                    if target.is_empty() {
                        return Err(BrokerError::InvalidRequest("missing target".into()));
                    }
                    let target_bytes = B64URL
                        .decode(target)
                        .or_else(|_| hex::decode(target))
                        .map_err(|e| {
                            BrokerError::InvalidRequest(format!("bad target approver id: {e}"))
                        })?;
                    let store = rt.store.lock().await;
                    let revoked = store.revoke_approver(&target_bytes)?;
                    json!({ "action": "revoke_approver", "revoked": revoked })
                }
                "clear_unattended_suspension" | "clear_suspension" => {
                    {
                        let mut mgr = rt.leases.lock().await;
                        mgr.clear_unattended_suspension();
                    }
                    {
                        let store = rt.store.lock().await;
                        store.set_unattended_suspended(false)?;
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
                let mut mgr = rt.leases.lock().await;
                mgr.clear_unattended_suspension();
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
                let pass_id = mgr.create_overnight_pass(max_secs)?;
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
            store: Mutex::new(store),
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
        let sub = dispatch(
            &rt,
            uid,
            "approver.pair_submit",
            json!({
                "pairingId": pairing_id,
                "signedRegistrationB64": B64URL.encode(encode_canonical(&signed_reg).unwrap()),
            }),
        )
        .await
        .unwrap();
        let sas = sub["sas"].as_str().unwrap().to_string();
        // Wrong SAS rejected:
        assert!(
            dispatch(
                &rt,
                uid,
                "approver.pair_confirm",
                json!({ "pairingId": pairing_id, "sas": "000-000" })
            )
            .await
            .is_err()
        );
        // Correct SAS pairs approver:
        let conf = dispatch(
            &rt,
            uid,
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

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
