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
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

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
    let json = Zeroizing::new(
        serde_json::to_string(&payload)
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize\"}".into()),
    );
    CString::new(json.as_str())
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"nul\"}").unwrap())
        .into_raw()
}

unsafe fn read_c_str<'a>(ptr: *const c_char) -> Result<&'a str, String> {
    if ptr.is_null() {
        return Err("null input pointer".into());
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|_| "input is not valid UTF-8".into())
}

/// Free a UTF-8 JSON C string previously returned by any `oni_vault_*` function, wiping its
/// heap buffer before deallocation so sensitive JSON payloads (e.g. `user_key_b64`) are zeroized.
///
/// # Safety
///
/// `ptr` must either be null or a pointer previously returned by an `oni_vault_*` FFI function
/// in this library that has not already been freed, and the caller must not have mutated its
/// terminating NUL byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        let mut bytes = unsafe { CString::from_raw(ptr) }.into_bytes_with_nul();
        bytes.zeroize();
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

/// Verify a broker-signed CBOR descriptor and return a JSON summary string.
///
/// # Safety
///
/// `req_json` must either be null (in which case an error JSON response is returned) or point to
/// a valid, NUL-terminated UTF-8 C string readable for the duration of this call. The caller must
/// free the returned pointer with [`oni_vault_free_string`].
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

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct UnwrapUserKeyReq {
    master_password: String,
    #[zeroize(skip)]
    salt: String,
    #[zeroize(skip)]
    kdf_type: u8,
    #[zeroize(skip)]
    kdf_iterations: u32,
    #[zeroize(skip)]
    kdf_memory_mib: Option<u32>,
    #[zeroize(skip)]
    kdf_parallelism: Option<u32>,
    #[zeroize(skip)]
    protected_user_key: String,
}

#[derive(Serialize, Zeroize, ZeroizeOnDrop)]
struct UnwrapUserKeyRes {
    user_key_b64: String,
}

/// Derive the Bitwarden master key and unwrap the protected `UserKey` strictly inside Rust.
///
/// # Safety
///
/// `req_json` must either be null (in which case an error JSON response is returned) or point to
/// a valid, NUL-terminated UTF-8 C string readable for the duration of this call. The caller must
/// free the returned pointer with [`oni_vault_free_string`].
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
        let user_key_bytes = user_key.to_bytes();
        Ok(UnwrapUserKeyRes {
            user_key_b64: B64URL.encode(user_key_bytes.as_slice()),
        })
    })();
    to_c_json(result)
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct DecryptAndSealFieldReq {
    item_key_b64: String,
    #[zeroize(skip)]
    enc_string: String,
    #[zeroize(skip)]
    is_totp: bool,
    #[zeroize(skip)]
    unix_time_secs: Option<u64>,
    #[zeroize(skip)]
    recipient_pk_b64: String,
    #[zeroize(skip)]
    desc_hash_hex: String,
    #[zeroize(skip)]
    field_idx: u32,
    #[zeroize(skip)]
    appr_key_id_b64: String,
    #[zeroize(skip)]
    field_kind: u8,
    #[zeroize(skip)]
    provenance: u8,
    #[zeroize(skip)]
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
///
/// # Safety
///
/// `req_json` must either be null (in which case an error JSON response is returned) or point to
/// a valid, NUL-terminated UTF-8 C string readable for the duration of this call. The caller must
/// free the returned pointer with [`oni_vault_free_string`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_decrypt_and_seal_field(req_json: *const c_char) -> *mut c_char {
    let result = (|| -> Result<DecryptAndSealFieldRes, String> {
        let raw = unsafe { read_c_str(req_json)? };
        let req: DecryptAndSealFieldReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        if let Some(ref env_name) = req.env_name {
            validate_env_var_name(env_name).map_err(|e| e.to_string())?;
        }
        let key_bytes = Zeroizing::new(B64URL.decode(&req.item_key_b64).map_err(|e| e.to_string())?);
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
            env_name: req.env_name.clone(),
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
/// (`TAG_GRANT || 0x00 || decision_cbor`) for Secure Enclave / StrongBox P-256 signing.
///
/// # Safety
///
/// `req_json` must either be null (in which case an error JSON response is returned) or point to
/// a valid, NUL-terminated UTF-8 C string readable for the duration of this call. The caller must
/// free the returned pointer with [`oni_vault_free_string`].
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
///
/// # Safety
///
/// `req_json` must either be null (in which case an error JSON response is returned) or point to
/// a valid, NUL-terminated UTF-8 C string readable for the duration of this call. The caller must
/// free the returned pointer with [`oni_vault_free_string`].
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bitwarden::encrypt_enc_string_type2;
    use ed25519_dalek::SigningKey as EdSigningKey;
    use oni_proto::{
        cbor::encode_canonical,
        crypto::{
            compute_approver_key_id, generate_hpke_keypair, hpke_open_value, sign_descriptor,
            sign_p256_low_s, verify_p256_low_s,
        },
        types::{
            BudgetSpec, Descriptor, FieldRef, ItemReq, LifetimeSpec, NarrowedPolicy, OriginMeta,
            RouteRule, SignedDecision, TAG_DESCRIPTOR, TAG_GRANT,
        },
    };
    use p256::{ecdsa::SigningKey as P256SigningKey, elliptic_curve::Generate as _};
    use rand::{rand_core::UnwrapErr, rngs::SysRng};
    use serde_json::{Value, json};

    unsafe fn call_json_ffi(
        func: unsafe extern "C" fn(*const c_char) -> *mut c_char,
        payload: &Value,
    ) -> Value {
        let c_in = CString::new(payload.to_string()).unwrap();
        let ptr = unsafe { func(c_in.as_ptr()) };
        assert!(!ptr.is_null());
        let text = unsafe { CStr::from_ptr(ptr) }.to_str().unwrap().to_string();
        unsafe { oni_vault_free_string(ptr) };
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn ffi_handles_null_pointer_safely() {
        let ptr = unsafe { oni_vault_verify_and_summarize(std::ptr::null()) };
        assert!(!ptr.is_null());
        let text = unsafe { CStr::from_ptr(ptr) }.to_str().unwrap().to_string();
        unsafe { oni_vault_free_string(ptr) };
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["ok"], false);
        // Freeing null must be a safe no-op.
        unsafe { oni_vault_free_string(std::ptr::null_mut()) };
    }

    #[test]
    fn ffi_verify_decrypt_seal_prepare_and_assemble_roundtrip() {
        let broker_ed = EdSigningKey::generate(&mut UnwrapErr(SysRng));
        let (kem_sk, kem_pk) = generate_hpke_keypair().unwrap();
        let desc = Descriptor {
            tag: TAG_DESCRIPTOR.into(),
            broker_id: vec![0x11; 16],
            request_id: vec![0x22; 16],
            created_at: 1_797_000_000,
            expires_at: 1_797_000_900,
            nonce: vec![0x33; 16],
            origin: OriginMeta {
                thread_id: "thread:ffi".into(),
                run_id: "run:ffi".into(),
                scheduled_task_id: None,
            },
            agent_note: "FFI roundtrip".into(),
            items: vec![ItemReq {
                vault: 0,
                org_id: None,
                cipher_id: vec![0x44; 16],
                fields: vec![FieldRef {
                    kind: 3,
                    name: "API_TOKEN".into(),
                }],
            }],
            exposure: 1,
            routes: vec![RouteRule {
                host: "api.example.com".into(),
                port: 443,
                methods: vec!["GET".into()],
                path_globs: vec!["/v1/**".into()],
                template: "default".into(),
                tier: 1,
            }],
            lifetime: LifetimeSpec {
                mode: 1,
                idle_secs: 600,
                max_secs: 3600,
                windows: vec![],
            },
            budget: BudgetSpec {
                max_requests: 10,
                max_bytes: 1_000_000,
                max_distinct_paths: 5,
            },
            seal_to: kem_pk.to_vec(),
            seal_kind: 0,
            ledger_head: vec![0x55; 32],
        };
        let signed_desc = sign_descriptor(&broker_ed, &desc).unwrap();
        let signed_desc_cbor = encode_canonical(&signed_desc).unwrap();

        // 1. Verify and summarize descriptor over C-ABI.
        let verify_res = unsafe {
            call_json_ffi(
                oni_vault_verify_and_summarize,
                &json!({
                    "broker_ed25519_pk_b64": B64URL.encode(broker_ed.verifying_key().to_bytes()),
                    "signed_descriptor_b64": B64URL.encode(&signed_desc_cbor),
                    "decrypted_item_names": ["env: Example"],
                    "allow_dev_tag": false,
                }),
            )
        };
        assert_eq!(verify_res["ok"], true, "{verify_res}");
        let desc_hash_hex = verify_res["data"]["desc_hash_hex"].as_str().unwrap();
        let seal_to_b64 = verify_res["data"]["seal_to_b64"].as_str().unwrap();

        // 2. Decrypt a Bitwarden Type-2 field and HPKE-seal it inside Rust over C-ABI.
        let item_key = SymmetricKey64 {
            enc_key: [0x21; 32],
            mac_key: [0x42; 32],
        };
        let enc_field =
            encrypt_enc_string_type2(b"super-secret-ffi-value", &item_key, &[0x77; 16]).unwrap();
        let appr_sk = P256SigningKey::generate();
        let appr_sec1 = appr_sk.verifying_key().to_sec1_point(false);
        let appr_key_id = compute_approver_key_id(appr_sec1.as_bytes());

        let seal_res = unsafe {
            call_json_ffi(
                oni_vault_decrypt_and_seal_field,
                &json!({
                    "item_key_b64": B64URL.encode(item_key.to_bytes().as_slice()),
                    "enc_string": enc_field,
                    "is_totp": false,
                    "unix_time_secs": null,
                    "recipient_pk_b64": seal_to_b64,
                    "desc_hash_hex": desc_hash_hex,
                    "field_idx": 0,
                    "appr_key_id_b64": B64URL.encode(appr_key_id),
                    "field_kind": 3,
                    "provenance": 0,
                    "env_name": "API_TOKEN",
                }),
            )
        };
        assert_eq!(seal_res["ok"], true, "{seal_res}");
        let sealed_cbor_b64 = seal_res["data"]["sealed_value_cbor_b64"].as_str().unwrap();

        // 3. Prepare Decision CBOR + signing message over C-ABI.
        let narrowed = NarrowedPolicy {
            items_mask: vec![1],
            routes: desc.routes.clone(),
            lifetime: desc.lifetime.clone(),
            budget: desc.budget.clone(),
        };
        let prep_res = unsafe {
            call_json_ffi(
                oni_vault_prepare_decision,
                &json!({
                    "desc_hash_hex": desc_hash_hex,
                    "appr_key_id_b64": B64URL.encode(appr_key_id),
                    "counter": 1,
                    "signed_at": 1_797_000_010,
                    "verdict": 1,
                    "narrowed": narrowed,
                    "sealed_values_cbor_b64": [sealed_cbor_b64],
                }),
            )
        };
        assert_eq!(prep_res["ok"], true, "{prep_res}");
        let decision_cbor_b64 = prep_res["data"]["decision_cbor_b64"].as_str().unwrap();
        let decision_cbor = B64URL.decode(decision_cbor_b64).unwrap();
        let expected_signing_msg =
            oni_proto::crypto::domain_separated(TAG_GRANT, &decision_cbor);
        assert_eq!(
            B64URL
                .decode(prep_res["data"]["signing_message_b64"].as_str().unwrap())
                .unwrap(),
            expected_signing_msg
        );
        let sig = sign_p256_low_s(&appr_sk, TAG_GRANT, &decision_cbor);

        // 4. Assemble SignedDecision over C-ABI and open it as the broker.
        let asm_res = unsafe {
            call_json_ffi(
                oni_vault_assemble_signed_decision,
                &json!({
                    "decision_cbor_b64": decision_cbor_b64,
                    "ecdsa_sig_raw_low_s_b64": B64URL.encode(sig),
                    "sealed_values_cbor_b64": [sealed_cbor_b64],
                }),
            )
        };
        assert_eq!(asm_res["ok"], true, "{asm_res}");
        let signed_dec_bytes = B64URL
            .decode(asm_res["data"]["signed_decision_b64"].as_str().unwrap())
            .unwrap();
        let signed_dec: SignedDecision = decode_canonical(&signed_dec_bytes).unwrap();
        verify_p256_low_s(
            appr_sk.verifying_key(),
            TAG_GRANT,
            &signed_dec.decision_cbor,
            &signed_dec.ecdsa_sig,
        )
        .unwrap();
        let desc_hash: [u8; 32] = hex::decode(desc_hash_hex).unwrap().try_into().unwrap();
        let opened =
            hpke_open_value(&kem_sk, &desc_hash, &appr_key_id, &signed_dec.envelopes[0]).unwrap();
        assert_eq!(opened.value, b"super-secret-ffi-value");

        // 5. Verify `is_totp: true` over C-ABI seals the computed RFC 6238 code (never the seed).
        let enc_totp = encrypt_enc_string_type2(
            b"otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=30&algorithm=SHA1",
            &item_key,
            &[0x88; 16],
        )
        .unwrap();
        let totp_res = unsafe {
            call_json_ffi(
                oni_vault_decrypt_and_seal_field,
                &json!({
                    "item_key_b64": B64URL.encode(item_key.to_bytes().as_slice()),
                    "enc_string": enc_totp,
                    "is_totp": true,
                    "unix_time_secs": 59,
                    "recipient_pk_b64": seal_to_b64,
                    "desc_hash_hex": desc_hash_hex,
                    "field_idx": 1,
                    "appr_key_id_b64": B64URL.encode(appr_key_id),
                    "field_kind": 2,
                    "provenance": 0,
                    "env_name": null,
                }),
            )
        };
        assert_eq!(totp_res["ok"], true, "{totp_res}");
        let totp_sealed_bytes = B64URL
            .decode(totp_res["data"]["sealed_value_cbor_b64"].as_str().unwrap())
            .unwrap();
        let totp_sealed: oni_proto::types::SealedValue =
            decode_canonical(&totp_sealed_bytes).unwrap();
        let totp_opened = hpke_open_value(&kem_sk, &desc_hash, &appr_key_id, &totp_sealed).unwrap();
        assert_eq!(totp_opened.value, b"94287082");

        // 6. Verify `oni_vault_unwrap_user_key` enforces KDF floor and unwraps a valid protected key.
        let low_kdf_res = unsafe {
            call_json_ffi(
                oni_vault_unwrap_user_key,
                &json!({
                    "master_password": "correct-horse",
                    "salt": "user@example.com",
                    "kdf_type": 0,
                    "kdf_iterations": 1000,
                    "protected_user_key": enc_field,
                }),
            )
        };
        assert_eq!(low_kdf_res["ok"], false, "{low_kdf_res}");

        let mk = derive_master_key(
            "correct-horse",
            "user@example.com",
            KdfConfig::Pbkdf2Sha256 {
                iterations: crate::bitwarden::MIN_PBKDF2_ITERATIONS,
            },
        )
        .unwrap();
        let stretched = stretch_master_key(&mk).unwrap();
        let expected_user_key = SymmetricKey64 {
            enc_key: [0xaa; 32],
            mac_key: [0xbb; 32],
        };
        let protected_user_key = encrypt_enc_string_type2(
            expected_user_key.to_bytes().as_slice(),
            &stretched,
            &[0x12; 16],
        )
        .unwrap();
        let unwrap_res = unsafe {
            call_json_ffi(
                oni_vault_unwrap_user_key,
                &json!({
                    "master_password": "correct-horse",
                    "salt": "user@example.com",
                    "kdf_type": 0,
                    "kdf_iterations": crate::bitwarden::MIN_PBKDF2_ITERATIONS,
                    "protected_user_key": protected_user_key,
                }),
            )
        };
        assert_eq!(unwrap_res["ok"], true, "{unwrap_res}");
        assert_eq!(
            unwrap_res["data"]["user_key_b64"].as_str().unwrap(),
            B64URL.encode(expected_user_key.to_bytes().as_slice())
        );
    }
}
