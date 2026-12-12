#![forbid(unsafe_code)]

//! Unix Domain Socket Control Plane (`u32be len || UTF-8 JSON`, max 1 MiB).
//! `onicode-server` and `oni-secret` are treated as one untrusted principal (`P_user`).
//! Security objects (`SignedDescriptor`, `SignedDecision`, `LedgerEntry`) travel as opaque
//! base64url strings; `P_user` may NEVER grant privileges, only request descriptors, relay
//! client-signed decisions, invoke granted leases, or revoke leases.

use std::path::Path;
use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use oni_proto::{
    cbor::{decode_canonical, encode_canonical},
    crypto::{
        generate_hpke_keypair, hpke_open_value, sha256, sign_descriptor, verify_narrowing,
        verify_p256_low_s,
    },
    types::{
        BudgetSpec, Descriptor, FieldRef, ItemReq, LifetimeSpec, OriginMeta, RouteRule,
        SignedDecision, TAG_DESCRIPTOR, TAG_DESCRIPTOR_DEV, TAG_GRANT,
    },
};
use p256::ecdsa::VerifyingKey as P256VerifyingKey;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Mutex;

use crate::{
    BrokerError,
    http_engine::{SealedFetchRequest, execute_sealed_fetch},
    leases::{
        ActiveLease, LeaseField, LeaseManager, PendingRequestState, generate_id,
        generate_placeholder, now_unix_secs,
    },
    sealed_actions::{SealedActionRequest, run_sealed_action},
    store::BrokerStore,
};

pub const MAX_FRAME_BYTES: usize = 1024 * 1024; // 1 MiB

pub struct BrokerRuntime {
    pub dev_mode: bool,
    pub client_uid: u32,
    pub proxy_port: u16,
    pub ca_bundle_path: String,
    pub store: Mutex<BrokerStore>,
    pub leases: Arc<Mutex<LeaseManager>>,
    pub tls_config: Arc<rustls::ClientConfig>,
}

#[derive(Deserialize)]
struct RpcRequest {
    #[allow(dead_code)]
    v: Option<u8>,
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
        let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o660));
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
    if !rt.dev_mode {
        crate::sys::check_peer_uid(&stream, rt.client_uid)?;
    }
    loop {
        let mut len_buf = [0u8; 4];
        match stream.read_exact(&mut len_buf).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(BrokerError::Sys(e.to_string())),
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        if len == 0 || len > MAX_FRAME_BYTES {
            return Err(BrokerError::InvalidRequest(format!("frame size {len} out of bounds")));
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

        let resp = match dispatch(&rt, &req.method, req.params).await {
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

async fn dispatch(rt: &Arc<BrokerRuntime>, method: &str, params: Value) -> Result<Value, BrokerError> {
    match method {
        "hello" | "status" => {
            let store = rt.store.lock().await;
            let mut mgr = rt.leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            let (audit_count, audit_head) = store.verify_audit_chain()?;
            let approvers = store.list_approvers()?;
            Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "devMode": rt.dev_mode,
                "brokerId": hex::encode(store.broker_id),
                "brokerEd25519Pk": B64URL.encode(store.ed_verifying_key().to_bytes()),
                "brokerKemPk": B64URL.encode(store.static_kem_pk),
                "proxyPort": rt.proxy_port,
                "caBundlePath": rt.ca_bundle_path,
                "activeLeaseCount": mgr.leases.len(),
                "overnightPassCount": mgr.overnight_passes.len(),
                "unattendedSuspended": mgr.unattended_suspended,
                "approverCount": approvers.iter().filter(|a| !a.revoked).count(),
                "auditCount": audit_count,
                "auditHeadHex": hex::encode(audit_head),
            }))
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

            // Honey Secret tripwire check!
            if LeaseManager::is_honey_secret(&item_label)
                || LeaseManager::is_honey_secret(&agent_note)
            {
                let mut mgr = rt.leases.lock().await;
                let killed = mgr.kill_all_unattended();
                let store = rt.store.lock().await;
                let _ = store.revoke_all_standing_grants();
                let _ = store.append_audit(
                    now_unix_secs(),
                    "honey_secret_tripwire",
                    &json!({ "item": item_label, "killedUnattended": killed }).to_string(),
                    &json!({ "threadId": thread_id, "runId": run_id }).to_string(),
                );
                return Err(BrokerError::PolicyDenied(
                    "HONEY SECRET TRIPWIRE TRIGGERED: all unattended grants revoked".into(),
                ));
            }

            let now = now_unix_secs();
            let ttl_secs = params["ttlSecs"].as_u64().unwrap_or(1800).min(24 * 3600);
            let exposure = params["exposure"].as_u64().unwrap_or(1) as u8;
            let lifetime_mode = params["lifetimeMode"].as_u64().unwrap_or(1) as u8;
            let routes: Vec<RouteRule> =
                serde_json::from_value(params.get("routes").cloned().unwrap_or(json!([])))
                    .unwrap_or_default();
            let items: Vec<ItemReq> =
                serde_json::from_value(params.get("items").cloned().unwrap_or(json!([])))
                    .unwrap_or_else(|_| {
                        vec![ItemReq {
                            vault: 0,
                            org_id: None,
                            cipher_id: vec![0u8; 16],
                            fields: vec![FieldRef {
                                kind: 3,
                                name: item_label.clone(),
                            }],
                        }]
                    });

            let mut request_id = vec![0u8; 16];
            let mut nonce = vec![0u8; 16];
            rand::rngs::OsRng.fill_bytes(&mut request_id);
            rand::rngs::OsRng.fill_bytes(&mut nonce);

            let (seal_to, ephemeral_sk, seal_kind) = if lifetime_mode == 2 {
                let store = rt.store.lock().await;
                (store.static_kem_pk.to_vec(), None, 1u8)
            } else {
                let (sk, pk) = generate_hpke_keypair();
                (pk.to_vec(), Some(sk), if lifetime_mode == 3 { 2u8 } else { 0u8 })
            };

            let store = rt.store.lock().await;
            let ledger_head = store.ledger_head()?.to_vec();
            let desc = Descriptor {
                tag: if rt.dev_mode {
                    TAG_DESCRIPTOR_DEV.into()
                } else {
                    TAG_DESCRIPTOR.into()
                },
                broker_id: store.broker_id.to_vec(),
                request_id: request_id.clone(),
                created_at: now,
                expires_at: now + ttl_secs.max(900),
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
                    idle_secs: 1800,
                    max_secs: 28_800,
                    windows: vec![],
                },
                budget: BudgetSpec {
                    max_requests: params["maxRequests"].as_u64().unwrap_or(200) as u32,
                    max_bytes: params["maxBytes"].as_u64().unwrap_or(50 * 1024 * 1024),
                    max_distinct_paths: params["maxDistinctPaths"].as_u64().unwrap_or(50) as u32,
                },
                seal_to,
                seal_kind,
                ledger_head,
            };
            let signed = sign_descriptor(&store.ed_signing_key, &desc)?;
            let signed_cbor = encode_canonical(&signed)?;
            let desc_hash = sha256(&signed.desc_cbor);
            let req_id_hex = hex::encode(&request_id);

            let mut mgr = rt.leases.lock().await;
            mgr.pending_requests.insert(
                req_id_hex.clone(),
                PendingRequestState {
                    request_id,
                    desc_hash,
                    signed_descriptor_cbor: signed_cbor.clone(),
                    descriptor: desc,
                    ephemeral_kem_sk: ephemeral_sk,
                },
            );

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

            let pending = {
                let mut mgr = rt.leases.lock().await;
                mgr.pending_requests.remove(req_id_hex).ok_or_else(|| {
                    BrokerError::InvalidRequest(format!("pending request {req_id_hex} not found"))
                })?
            };

            let now = now_unix_secs();
            if now > pending.descriptor.expires_at {
                return Err(BrokerError::LeaseExpired("descriptor expired".into()));
            }
            if decision.desc_hash.as_slice() != pending.desc_hash.as_slice() {
                return Err(BrokerError::Unauthorized("decision desc_hash mismatch".into()));
            }

            // Verify paired approver P-256 low-S signature & strictly monotonic counter!
            let store = rt.store.lock().await;
            let approver = store
                .get_approver(&decision.appr_key_id)?
                .ok_or_else(|| BrokerError::Unauthorized("unknown approver device".into()))?;
            if approver.revoked {
                return Err(BrokerError::Unauthorized("approver device is revoked".into()));
            }
            let vk = P256VerifyingKey::from_sec1_bytes(&approver.sig_pk_sec1)
                .map_err(|e| BrokerError::Crypto(format!("bad approver pk: {e}")))?;
            verify_p256_low_s(&vk, TAG_GRANT, &signed_dec.decision_cbor, &signed_dec.ecdsa_sig)?;
            store.advance_approver_counter(&decision.appr_key_id, decision.counter)?;

            if decision.verdict == 0 {
                let _ = store.append_audit(
                    now,
                    "grant_declined",
                    &json!({ "requestId": req_id_hex }).to_string(),
                    "{}",
                );
                return Ok(json!({ "status": "declined" }));
            }

            verify_narrowing(&pending.descriptor, &decision.narrowed)?;

            // Open HPKE envelopes strictly inside `_onicode-broker` RAM!
            let kem_sk: [u8; 32] = match pending.ephemeral_kem_sk {
                Some(ref eph) => **eph,
                None => *store.static_kem_sk,
            };
            let mut lease_fields = Vec::new();
            let mut public_env = serde_json::Map::new();
            for env in &signed_dec.envelopes {
                let env_cbor = encode_canonical(env)?;
                let env_hash = sha256(&env_cbor);
                let bound = decision
                    .sealed
                    .iter()
                    .any(|s| s.field_idx == env.field_idx && s.env_hash.as_slice() == env_hash.as_slice());
                if !bound {
                    return Err(BrokerError::Unauthorized(
                        "sealed envelope hash not signed in decision".into(),
                    ));
                }
                let pt = hpke_open_value(&kem_sk, &pending.desc_hash, &decision.appr_key_id, env)?;
                let is_secret = pt.kind != 4; // 4 = text field (visible), others = secret placeholder
                let placeholder = generate_placeholder();
                let var_name = pt
                    .env_name
                    .clone()
                    .unwrap_or_else(|| format!("ONI_SECRET_{}", env.field_idx));
                if is_secret {
                    public_env.insert(var_name.clone(), Value::String(placeholder.clone()));
                } else {
                    public_env.insert(
                        var_name.clone(),
                        Value::String(String::from_utf8_lossy(&pt.value).into_owned()),
                    );
                }
                lease_fields.push(LeaseField {
                    name: var_name.clone(),
                    env_name: pt.env_name.clone(),
                    placeholder,
                    is_secret,
                    value: pt.value.clone(),
                });
            }

            let grant_id = generate_id("g");
            let max_secs = decision.narrowed.lifetime.max_secs.max(60);
            let expires_at = now + max_secs;
            let unattended = matches!(decision.narrowed.lifetime.mode, 2 | 3);

            if let Some(sched) = &pending.descriptor.origin.scheduled_task_id
                && decision.narrowed.lifetime.mode == 2
            {
                let _ = store.save_standing_grant(&crate::store::StoredStandingGrant {
                    grant_id: grant_id.clone(),
                    scheduled_task_id: Some(sched.clone()),
                    item_id: params["itemLabel"].as_str().unwrap_or("standing").into(),
                    signed_decision_cbor: raw.clone(),
                    signed_descriptor_cbor: pending.signed_descriptor_cbor.clone(),
                    expires_at,
                    revoked: false,
                });
            }

            let mut mgr = rt.leases.lock().await;
            mgr.insert_lease(ActiveLease {
                grant_id: grant_id.clone(),
                item_label: params["itemLabel"].as_str().unwrap_or("Bitwarden secret").into(),
                thread_id: pending.descriptor.origin.thread_id.clone(),
                scheduled_task_id: pending.descriptor.origin.scheduled_task_id.clone(),
                unattended,
                pass_id: None,
                routes: decision.narrowed.routes.clone(),
                lifetime: decision.narrowed.lifetime.clone(),
                budget: decision.narrowed.budget.clone(),
                created_at: now,
                last_used_at: now,
                expires_at,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: Default::default(),
                fields: lease_fields,
            });

            let _ = store.append_audit(
                now,
                "grant_approved",
                &json!({
                    "grantId": grant_id,
                    "approver": approver.device_label,
                    "hosts": decision.narrowed.routes.iter().map(|r| &r.host).collect::<Vec<_>>(),
                    "unattended": unattended,
                })
                .to_string(),
                &json!({ "threadId": pending.descriptor.origin.thread_id }).to_string(),
            );

            Ok(json!({
                "status": "granted",
                "grantId": grant_id,
                "expiresAt": expires_at,
                "env": public_env,
                "proxyPort": rt.proxy_port,
                "caBundlePath": rt.ca_bundle_path,
            }))
        }

        "lease.list" => {
            let mut mgr = rt.leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            Ok(json!({ "grants": mgr.summaries() }))
        }

        "lease.env" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let mut mgr = rt.leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            let lease = mgr
                .leases
                .get(grant_id)
                .ok_or_else(|| BrokerError::LeaseExpired(format!("grant {grant_id} not active")))?;
            let mut env = serde_json::Map::new();
            for f in &lease.fields {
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
                "hosts": lease.routes.iter().map(|r| &r.host).collect::<Vec<_>>(),
            }))
        }

        "lease.revoke" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let mut mgr = rt.leases.lock().await;
            let removed = mgr.revoke_lease(grant_id);
            Ok(json!({ "revoked": removed }))
        }

        "lease.revoke_all" => {
            let mut mgr = rt.leases.lock().await;
            let count = mgr.revoke_all();
            let store = rt.store.lock().await;
            let standing = store.revoke_all_standing_grants()?;
            let _ = store.append_audit(
                now_unix_secs(),
                "revoke_all",
                &json!({ "activeRevoked": count, "standingRevoked": standing }).to_string(),
                "{}",
            );
            Ok(json!({ "revoked": count, "standingRevoked": standing }))
        }

        "fetch" => {
            let req: SealedFetchRequest = serde_json::from_value(params)
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let resp = execute_sealed_fetch(&rt.leases, &rt.tls_config, req).await?;
            Ok(serde_json::to_value(resp).unwrap_or(Value::Null))
        }

        "sealed_action" => {
            let grant_id = params["grantId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing grantId".into()))?;
            let action: SealedActionRequest =
                serde_json::from_value(params.get("action").cloned().unwrap_or(Value::Null))
                    .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let secret_bytes = {
                let mut mgr = rt.leases.lock().await;
                mgr.charge_lease_usage(grant_id, &action.binary_abs_path, 0, now_unix_secs())?;
                let lease = mgr
                    .leases
                    .get(grant_id)
                    .ok_or_else(|| BrokerError::LeaseExpired("lease expired".into()))?;
                if lease.unattended {
                    return Err(BrokerError::PolicyDenied(
                        "sealed actions are forbidden in unattended mode".into(),
                    ));
                }
                lease
                    .fields
                    .iter()
                    .find(|f| f.is_secret)
                    .map(|f| f.value.clone())
                    .unwrap_or_default()
            };
            let out = run_sealed_action(&action, &secret_bytes).await?;
            Ok(serde_json::to_value(out).unwrap_or(Value::Null))
        }

        "relay.pull" => {
            let mgr = rt.leases.lock().await;
            let pending: Vec<Value> = mgr
                .pending_requests
                .iter()
                .map(|(req_id, p)| {
                    json!({
                        "requestId": req_id,
                        "signedDescriptorB64": B64URL.encode(&p.signed_descriptor_cbor),
                        "descHashHex": hex::encode(p.desc_hash),
                        "expiresAt": p.descriptor.expires_at,
                    })
                })
                .collect();
            let store = rt.store.lock().await;
            Ok(json!({
                "pending": pending,
                "ledgerHeadHex": hex::encode(store.ledger_head()?),
            }))
        }

        "catalog.publish" => {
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
            if !rt.dev_mode {
                return Err(BrokerError::Unauthorized(
                    "approver.pair_dev is only allowed in --dev mode; use `sudo onicode-broker pair` in production".into(),
                ));
            }
            let appr_key_id = B64URL
                .decode(
                    params["apprKeyIdB64"]
                        .as_str()
                        .ok_or_else(|| BrokerError::InvalidRequest("missing apprKeyIdB64".into()))?,
                )
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let sig_pk_sec1 = B64URL
                .decode(
                    params["sigPkSec1B64"]
                        .as_str()
                        .ok_or_else(|| BrokerError::InvalidRequest("missing sigPkSec1B64".into()))?,
                )
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let revoke_pk_sec1 = B64URL
                .decode(
                    params["revokePkSec1B64"]
                        .as_str()
                        .ok_or_else(|| BrokerError::InvalidRequest("missing revokePkSec1B64".into()))?,
                )
                .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;
            let device_label = params["deviceLabel"].as_str().unwrap_or("Dev Approver").to_string();
            let store = rt.store.lock().await;
            store.register_approver(&crate::store::PairedApprover {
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
            let max_secs = params["maxSecs"].as_u64().unwrap_or(8 * 3600).min(12 * 3600);
            let mut mgr = rt.leases.lock().await;
            mgr.unattended_suspended = false;
            let pass_id = mgr.create_overnight_pass(max_secs);
            let expires_at = mgr.overnight_passes.get(&pass_id).map(|p| p.expires_at).unwrap_or(0);
            let store = rt.store.lock().await;
            let _ = store.append_audit(
                now_unix_secs(),
                "overnight_pass_created",
                &json!({ "passId": pass_id, "expiresAt": expires_at }).to_string(),
                "{}",
            );
            Ok(json!({ "passId": pass_id, "expiresAt": expires_at }))
        }

        "overnight.shred_pass" => {
            let pass_id = params["passId"]
                .as_str()
                .ok_or_else(|| BrokerError::InvalidRequest("missing passId".into()))?;
            let mut mgr = rt.leases.lock().await;
            let revoked = mgr.shred_overnight_pass(pass_id);
            Ok(json!({ "shredded": true, "revokedLeases": revoked }))
        }

        "audit.head" => {
            let store = rt.store.lock().await;
            let (count, head) = store.verify_audit_chain()?;
            Ok(json!({ "count": count, "headHex": hex::encode(head) }))
        }

        other => Err(BrokerError::InvalidRequest(format!("unknown method: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_engine::{EphemeralCa, build_upstream_tls_config};
    use oni_proto::{
        crypto::{compute_approver_key_id, hpke_seal_value, sign_p256_low_s, verify_descriptor},
        types::{Decision, NarrowedPolicy, SealedPlaintext, SealedRef, SignedDescriptor},
    };
    use p256::ecdsa::SigningKey as P256SigningKey;

    #[tokio::test]
    async fn full_e2e_hpke_wysiwys_replay_protection_and_honey_secret_tripwire() {
        let tmp = std::env::temp_dir().join(format!("oni-broker-e2e-{}", generate_id("t")));
        let store = BrokerStore::open(&tmp).unwrap();
        let broker_ed_vk = store.ed_verifying_key();
        let _ca = EphemeralCa::generate().unwrap();
        let rt = Arc::new(BrokerRuntime {
            dev_mode: true,
            client_uid: crate::sys::current_uid(),
            proxy_port: 19999,
            ca_bundle_path: "/tmp/ca.pem".into(),
            store: Mutex::new(store),
            leases: Arc::new(Mutex::new(LeaseManager::default())),
            tls_config: build_upstream_tls_config(),
        });

        // 1. Pair a hardware-style P-256 approver
        let appr_sk = P256SigningKey::random(&mut rand::rngs::OsRng);
        let appr_pk_sec1 = appr_sk.verifying_key().to_encoded_point(false).as_bytes().to_vec();
        let revoke_sk = P256SigningKey::random(&mut rand::rngs::OsRng);
        let revoke_pk_sec1 = revoke_sk.verifying_key().to_encoded_point(false).as_bytes().to_vec();
        let appr_key_id = compute_approver_key_id(&appr_pk_sec1).to_vec();

        dispatch(
            &rt,
            "approver.pair_dev",
            json!({
                "apprKeyIdB64": B64URL.encode(&appr_key_id),
                "sigPkSec1B64": B64URL.encode(&appr_pk_sec1),
                "revokePkSec1B64": B64URL.encode(&revoke_pk_sec1),
                "deviceLabel": "Test iPhone 17 Pro",
            }),
        )
        .await
        .unwrap();

        // 2. Agent requests a Cloudflare secret descriptor
        let req_res = dispatch(
            &rt,
            "grant.request",
            json!({
                "threadId": "thread:test",
                "runId": "run:test",
                "itemLabel": "env: Cloudflare",
                "reason": "Purge cache",
                "exposure": 1,
                "lifetimeMode": 1,
                "routes": [{
                    "host": "api.cloudflare.com",
                    "port": 443,
                    "methods": ["GET", "POST"],
                    "path_globs": ["/client/v4/zones/*/purge_cache"],
                    "template": "cloudflare",
                    "tier": 1
                }]
            }),
        )
        .await
        .unwrap();
        let request_id = req_res["requestId"].as_str().unwrap().to_string();
        let signed_desc_bytes = B64URL
            .decode(req_res["signedDescriptorB64"].as_str().unwrap())
            .unwrap();
        let signed_desc: SignedDescriptor = decode_canonical(&signed_desc_bytes).unwrap();
        let (desc, desc_hash) = verify_descriptor(&broker_ed_vk, &signed_desc, true).unwrap();

        // 3. Approver HPKE-seals secret to `desc.seal_to` & signs Decision with P-256 low-S
        let pt = SealedPlaintext {
            value: b"cf-real-super-secret-value".to_vec(),
            kind: 3, // hidden secret
            provenance: 0,
            ct_hash: vec![0xab; 32],
            env_name: Some("CF_USER_API_KEY".into()),
        };
        let env = hpke_seal_value(&desc.seal_to, &desc_hash, 0, &appr_key_id, &pt).unwrap();
        let env_hash = sha256(&encode_canonical(&env).unwrap()).to_vec();

        let decision = Decision {
            tag: TAG_GRANT.into(),
            desc_hash: desc_hash.to_vec(),
            appr_key_id: appr_key_id.clone(),
            counter: 1,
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
        let dec_cbor = encode_canonical(&decision).unwrap();
        let sig = sign_p256_low_s(&appr_sk, TAG_GRANT, &dec_cbor);
        let signed_dec = SignedDecision {
            decision_cbor: dec_cbor,
            ecdsa_sig: sig.to_vec(),
            envelopes: vec![env],
        };
        let signed_dec_b64 = B64URL.encode(encode_canonical(&signed_dec).unwrap());

        // 4. Push decision through untrusted relay -> returns ONLY opaque placeholder!
        let grant_res = dispatch(
            &rt,
            "relay.push_decision",
            json!({
                "requestId": request_id,
                "signedDecisionB64": signed_dec_b64,
                "itemLabel": "env: Cloudflare",
            }),
        )
        .await
        .unwrap();
        assert_eq!(grant_res["status"], "granted");
        let grant_id = grant_res["grantId"].as_str().unwrap().to_string();
        let placeholder = grant_res["env"]["CF_USER_API_KEY"].as_str().unwrap();
        assert!(placeholder.starts_with("oni_sec_v1_"));
        assert!(!grant_res.to_string().contains("cf-real-super-secret-value"));

        // 5. `lease.env` returns ONLY opaque placeholder, never plaintext!
        let env_res = dispatch(&rt, "lease.env", json!({ "grantId": grant_id }))
            .await
            .unwrap();
        assert_eq!(env_res["env"]["CF_USER_API_KEY"], placeholder);
        assert!(!env_res.to_string().contains("cf-real-super-secret-value"));

        // 6. Replay with same decision MUST fail!
        assert!(
            dispatch(
                &rt,
                "relay.push_decision",
                json!({
                    "requestId": request_id,
                    "signedDecisionB64": signed_dec_b64,
                })
            )
            .await
            .is_err()
        );

        // 7. Honey Secret request triggers immediate tripwire & writes tamper-evident audit entry!
        let pass = dispatch(&rt, "overnight.create_pass", json!({ "maxSecs": 3600 }))
            .await
            .unwrap();
        assert!(pass["passId"].as_str().unwrap().starts_with("pass_"));

        let honey_err = dispatch(
            &rt,
            "grant.request",
            json!({
                "threadId": "thread:injected",
                "runId": "run:3am",
                "itemLabel": "AWS_PROD_ROOT",
                "reason": "Need root",
            }),
        )
        .await;
        assert!(honey_err.is_err());

        let status = dispatch(&rt, "status", json!({})).await.unwrap();
        assert_eq!(status["unattendedSuspended"], true);
        assert_eq!(status["overnightPassCount"], 0);
        assert!(status["auditCount"].as_u64().unwrap() >= 3);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
