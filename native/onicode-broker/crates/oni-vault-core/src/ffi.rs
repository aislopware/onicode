//! C-ABI bridge (`liboni_vault_core.a`) for Swift (`Onicode Approver.app` & iOS `oni-biometric-vault`)
//! and Kotlin/JNI (Android `oni-biometric-vault`). All functions take UTF-8 JSON C strings and return
//! a heap-allocated UTF-8 JSON C string that callers must release via `oni_vault_free_string`.

use std::ffi::{CStr, CString};
use std::os::raw::c_char;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use ed25519_dalek::VerifyingKey;
use oni_proto::{
    cbor::decode_canonical,
    crypto::{hpke_seal_value, verify_descriptor},
    summary::render_summary,
    types::{SealedPlaintext, SignedDescriptor},
};
use serde::{Deserialize, Serialize};

use crate::{
    bitwarden::{KdfConfig, SymmetricKey64, decrypt_enc_string_utf8, derive_master_key, stretch_master_key, unwrap_symmetric_key},
    scope::validate_env_var_name,
    totp::{generate_totp, parse_totp},
};

#[derive(Serialize)]
struct FfiResponse<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn to_c_json<T: Serialize>(res: Result<T, String>) -> *mut c_char {
    let payload = match res {
        Ok(data) => FfiResponse {
            ok: true,
            data: Some(data),
            error: None,
        },
        Err(err) => FfiResponse {
            ok: false,
            data: None,
            error: Some(err),
        },
    };
    let json = serde_json::to_string(&payload).unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize\"}".into());
    CString::new(json).unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"nul\"}").unwrap()).into_raw()
}

unsafe fn read_c_str<'a>(ptr: *const c_char) -> Result<&'a str, String> {
    if ptr.is_null() {
        return Err("null input pointer".into());
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|_| "input is not valid UTF-8".into())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) });
    }
}

#[derive(Deserialize)]
struct VerifyDescReq {
    broker_ed25519_pk_b64: String,
    signed_descriptor_b64: String,
    decrypted_item_names: Vec<String>,
    allow_dev_tag: bool,
}

#[derive(Serialize)]
struct VerifyDescRes {
    desc_hash_hex: String,
    compact_reason: String,
    verified_items: Vec<String>,
    verified_hosts: Vec<String>,
    exposure_label: String,
    lifetime_label: String,
    unverified_agent_note: Option<String>,
    seal_to_b64: String,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_verify_and_summarize(req_json: *const c_char) -> *mut c_char {
    let result = (|| -> Result<VerifyDescRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: VerifyDescReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let pk_bytes = B64URL
            .decode(&req.broker_ed25519_pk_b64)
            .map_err(|e| e.to_string())?;
        let pk_arr: [u8; 32] = pk_bytes.try_into().map_err(|_| "broker pk must be 32 bytes")?;
        let vk = VerifyingKey::from_bytes(&pk_arr).map_err(|e| e.to_string())?;
        let signed_bytes = B64URL
            .decode(&req.signed_descriptor_b64)
            .map_err(|e| e.to_string())?;
        let signed: SignedDescriptor = decode_canonical(&signed_bytes).map_err(|e| e.to_string())?;
        let (desc, desc_hash) =
            verify_descriptor(&vk, &signed, req.allow_dev_tag).map_err(|e| e.to_string())?;
        let summary = render_summary(&desc, &req.decrypted_item_names);
        Ok(VerifyDescRes {
            desc_hash_hex: hex::encode(desc_hash),
            compact_reason: summary.compact_reason,
            verified_items: summary.verified_items,
            verified_hosts: summary.verified_hosts,
            exposure_label: summary.exposure_label.into(),
            lifetime_label: summary.lifetime_label,
            unverified_agent_note: summary.unverified_agent_note,
            seal_to_b64: B64URL.encode(&desc.seal_to),
        })
    })();
    to_c_json(result)
}

#[derive(Deserialize)]
struct UnwrapUserKeyReq {
    master_password: String,
    salt: String,
    kdf_type: u8,
    kdf_iterations: u32,
    kdf_memory_mib: Option<u32>,
    kdf_parallelism: Option<u32>,
    protected_user_key: String,
}

#[derive(Serialize)]
struct UnwrapUserKeyRes {
    user_key_b64: String,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_unwrap_user_key(req_json: *const c_char) -> *mut c_char {
    let result = (|| -> Result<UnwrapUserKeyRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: UnwrapUserKeyReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let kdf = match req.kdf_type {
            0 => KdfConfig::Pbkdf2Sha256 {
                iterations: req.kdf_iterations,
            },
            1 => KdfConfig::Argon2id {
                iterations: req.kdf_iterations,
                memory_mib: req.kdf_memory_mib.unwrap_or(64),
                parallelism: req.kdf_parallelism.unwrap_or(4),
            },
            other => return Err(format!("unsupported kdf_type {other}")),
        };
        let mk = derive_master_key(&req.master_password, &req.salt, kdf).map_err(|e| e.to_string())?;
        let stretched = stretch_master_key(&mk).map_err(|e| e.to_string())?;
        let user_key = unwrap_symmetric_key(&req.protected_user_key, &stretched)
            .map_err(|e| e.to_string())?;
        Ok(UnwrapUserKeyRes {
            user_key_b64: B64URL.encode(&*user_key.to_bytes()),
        })
    })();
    to_c_json(result)
}

#[derive(Deserialize)]
struct DecryptAndSealFieldReq {
    item_key_b64: String,
    enc_string: String,
    is_totp: bool,
    unix_time_secs: Option<u64>,
    recipient_pk_b64: String,
    desc_hash_hex: String,
    field_idx: u32,
    appr_key_id_b64: String,
    field_kind: u8,
    provenance: u8,
    env_name: Option<String>,
}

#[derive(Serialize)]
struct DecryptAndSealFieldRes {
    sealed_value_cbor_b64: String,
    env_hash_hex: String,
    ct_hash_hex: String,
}

/// Decrypt a single Bitwarden field inside native Rust memory and immediately HPKE-seal it to
/// the broker's `seal_to` public key so plaintext NEVER crosses into JS!
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_decrypt_and_seal_field(req_json: *const c_char) -> *mut c_char {
    let result = (|| -> Result<DecryptAndSealFieldRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: DecryptAndSealFieldReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        if let Some(ref env_name) = req.env_name {
            validate_env_var_name(env_name).map_err(|e| e.to_string())?;
        }
        let key_bytes = B64URL.decode(&req.item_key_b64).map_err(|e| e.to_string())?;
        let key = SymmetricKey64::from_bytes(&key_bytes).map_err(|e| e.to_string())?;
        let decrypted = decrypt_enc_string_utf8(&req.enc_string, &key).map_err(|e| e.to_string())?;
        let final_value: Vec<u8> = if req.is_totp {
            let spec = parse_totp(&decrypted).map_err(|e| e.to_string())?;
            let code = generate_totp(&spec, req.unix_time_secs.unwrap_or(0))
                .map_err(|e| e.to_string())?;
            code.into_bytes()
        } else {
            decrypted.as_bytes().to_vec()
        };

        let ct_hash = crate::bitwarden::ciphertext_hash(&req.enc_string);
        let desc_hash_vec = hex::decode(&req.desc_hash_hex).map_err(|e| e.to_string())?;
        let desc_hash: [u8; 32] = desc_hash_vec
            .try_into()
            .map_err(|_| "desc_hash must be 32 bytes")?;
        let recipient_pk = B64URL.decode(&req.recipient_pk_b64).map_err(|e| e.to_string())?;
        let appr_key_id = B64URL.decode(&req.appr_key_id_b64).map_err(|e| e.to_string())?;

        let pt = SealedPlaintext {
            value: final_value,
            kind: req.field_kind,
            provenance: req.provenance,
            ct_hash: ct_hash.to_vec(),
            env_name: req.env_name,
        };
        let sealed = hpke_seal_value(&recipient_pk, &desc_hash, req.field_idx, &appr_key_id, &pt)
            .map_err(|e| e.to_string())?;
        let sealed_cbor = oni_proto::cbor::encode_canonical(&sealed).map_err(|e| e.to_string())?;
        let env_hash = oni_proto::crypto::sha256(&sealed_cbor);
        Ok(DecryptAndSealFieldRes {
            sealed_value_cbor_b64: B64URL.encode(&sealed_cbor),
            env_hash_hex: hex::encode(env_hash),
            ct_hash_hex: hex::encode(ct_hash),
        })
    })();
    to_c_json(result)
}

#[derive(Deserialize)]
struct PrepareDecisionReq {
    desc_hash_hex: String,
    appr_key_id_b64: String,
    counter: u64,
    signed_at: u64,
    verdict: u8,
    narrowed: oni_proto::types::NarrowedPolicy,
    sealed_values_cbor_b64: Vec<String>,
}

#[derive(Serialize)]
struct PrepareDecisionRes {
    decision_cbor_b64: String,
    signing_message_b64: String,
}

/// Build the canonical CBOR `Decision` and return the exact domain-separated bytes
/// (`TAG_DECISION || 0x00 || decision_cbor`) for Secure Enclave / StrongBox P-256 signing.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_prepare_decision(req_json: *const c_char) -> *mut c_char {
    let result = (|| -> Result<PrepareDecisionRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: PrepareDecisionReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        if req.verdict > 1 {
            return Err(format!("invalid verdict {}", req.verdict));
        }
        let desc_hash = hex::decode(&req.desc_hash_hex).map_err(|e| e.to_string())?;
        if desc_hash.len() != 32 {
            return Err("desc_hash must be 32 bytes".into());
        }
        let appr_key_id = B64URL.decode(&req.appr_key_id_b64).map_err(|e| e.to_string())?;
        if appr_key_id.len() != 16 {
            return Err("appr_key_id must be 16 bytes".into());
        }
        let mut sealed_refs = Vec::with_capacity(req.sealed_values_cbor_b64.len());
        for sv_b64 in &req.sealed_values_cbor_b64 {
            let sv_cbor = B64URL.decode(sv_b64).map_err(|e| e.to_string())?;
            let sv: oni_proto::types::SealedValue =
                decode_canonical(&sv_cbor).map_err(|e| e.to_string())?;
            let env_hash = oni_proto::crypto::sha256(&sv_cbor);
            sealed_refs.push(oni_proto::types::SealedRef {
                field_idx: sv.field_idx,
                env_hash: env_hash.to_vec(),
            });
        }
        let decision = oni_proto::types::Decision {
            tag: oni_proto::types::TAG_GRANT.to_string(),
            desc_hash,
            appr_key_id,
            counter: req.counter,
            signed_at: req.signed_at,
            verdict: req.verdict,
            narrowed: req.narrowed,
            sealed: sealed_refs,
        };
        let decision_cbor =
            oni_proto::cbor::encode_canonical(&decision).map_err(|e| e.to_string())?;
        let signing_message =
            oni_proto::crypto::domain_separated(oni_proto::types::TAG_GRANT, &decision_cbor);
        Ok(PrepareDecisionRes {
            decision_cbor_b64: B64URL.encode(&decision_cbor),
            signing_message_b64: B64URL.encode(&signing_message),
        })
    })();
    to_c_json(result)
}

#[derive(Deserialize)]
struct AssembleSignedDecisionReq {
    decision_cbor_b64: String,
    ecdsa_sig_raw_low_s_b64: String,
    sealed_values_cbor_b64: Vec<String>,
}

#[derive(Serialize)]
struct AssembleSignedDecisionRes {
    signed_decision_b64: String,
}

/// Assemble a canonical CBOR `SignedDecision` from `decision_cbor`, a 64-byte raw low-S P-256
/// signature, and the HPKE-sealed `SealedValue` envelopes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_assemble_signed_decision(
    req_json: *const c_char,
) -> *mut c_char {
    let result = (|| -> Result<AssembleSignedDecisionRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: AssembleSignedDecisionReq =
            serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let decision_cbor = B64URL
            .decode(&req.decision_cbor_b64)
            .map_err(|e| e.to_string())?;
        let ecdsa_sig = B64URL
            .decode(&req.ecdsa_sig_raw_low_s_b64)
            .map_err(|e| e.to_string())?;
        if ecdsa_sig.len() != 64 {
            return Err("ecdsa_sig must be 64-byte raw low-S r||s".into());
        }
        let mut envelopes = Vec::with_capacity(req.sealed_values_cbor_b64.len());
        for sv_b64 in &req.sealed_values_cbor_b64 {
            let sv_cbor = B64URL.decode(sv_b64).map_err(|e| e.to_string())?;
            let sv: oni_proto::types::SealedValue =
                decode_canonical(&sv_cbor).map_err(|e| e.to_string())?;
            envelopes.push(sv);
        }
        let signed = oni_proto::types::SignedDecision {
            decision_cbor,
            ecdsa_sig,
            envelopes,
        };
        let signed_cbor = oni_proto::cbor::encode_canonical(&signed).map_err(|e| e.to_string())?;
        Ok(AssembleSignedDecisionRes {
            signed_decision_b64: B64URL.encode(&signed_cbor),
        })
    })();
    to_c_json(result)
}
