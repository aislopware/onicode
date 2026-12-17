//! C-ABI bridge (`liboni_vault_core.a` / `.so`) for Swift (`Onicode Approver.app` & iOS
//! `oni-biometric-vault`) and Kotlin/JNI (Android `oni-biometric-vault`).
//! Every `extern "C"` export is wrapped in `std::panic::catch_unwind` so a Rust panic can NEVER
//! unwind across FFI and abort the host app. All plaintext vault keys and secret values remain
//! strictly inside Rust memory and are zeroized before return.

use std::collections::BTreeMap;
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::AssertUnwindSafe;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use ed25519_dalek::VerifyingKey;
use oni_proto::{
    cbor::{decode_canonical, encode_canonical, encode_canonical_with_limit},
    crypto::{
        MAX_CATALOG_OBJECT_BYTES, compute_pairing_sas, domain_separated, hpke_seal_value,
        verify_descriptor, verify_narrowing,
    },
    summary::render_summary,
    types::{
        AdminActionPayload, CatalogPublishPayload, Decision, FieldKind, NarrowedPolicy,
        OvernightPassRequest, PairingRegistration, SealedPlaintext, SealedRef, SignedAdminAction,
        SignedCatalogPublish, SignedDecision, SignedDescriptor, SignedOvernightPassRequest,
        SignedPairingRegistration, TAG_ACTION, TAG_CATALOG, TAG_GRANT, TAG_OVERNIGHT_PASS,
        TAG_PAIR,
    },
};
use serde::{Deserialize, Serialize};
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{
    VaultError,
    bitwarden::{
        KdfConfig, SymmetricKey64, decrypt_enc_string_utf8, derive_master_key, stretch_master_key,
        unwrap_symmetric_key,
    },
    client::{
        BitwardenAuthMethod, BitwardenSyncRequest, CatalogFieldSummary, CatalogItemSummary,
        VaultOrgSummary, sync_bitwarden_vault,
    },
    scope::{
        CollectionScope, ItemPin, MaintVaultKeyring, ScopeKeyring, ScopeKeyringEntry,
        validate_env_var_name,
    },
    totp::{generate_totp, parse_totp},
};

#[derive(Serialize)]
struct FfiResponse<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    two_factor_providers: Option<Vec<u8>>,
}

struct FfiErr {
    message: String,
    code: Option<String>,
    two_factor_providers: Option<Vec<u8>>,
}

impl From<String> for FfiErr {
    fn from(message: String) -> Self {
        Self {
            message,
            code: None,
            two_factor_providers: None,
        }
    }
}

impl From<&str> for FfiErr {
    fn from(s: &str) -> Self {
        Self {
            message: s.to_string(),
            code: None,
            two_factor_providers: None,
        }
    }
}

impl From<VaultError> for FfiErr {
    fn from(err: VaultError) -> Self {
        match err {
            VaultError::TwoFactorRequired { providers } => Self {
                message: format!(
                    "two-factor authentication required (providers: {:?})",
                    providers
                ),
                code: Some("two_factor_required".into()),
                two_factor_providers: Some(providers),
            },
            VaultError::AuthFailed(m) => Self {
                message: m,
                code: Some("auth_failed".into()),
                two_factor_providers: None,
            },
            VaultError::Network(m) => Self {
                message: m,
                code: Some("network_error".into()),
                two_factor_providers: None,
            },
            VaultError::ScopeViolation(m) => Self {
                message: m,
                code: Some("scope_violation".into()),
                two_factor_providers: None,
            },
            VaultError::AccountMismatch(m) => Self {
                message: m,
                code: Some("account_mismatch".into()),
                two_factor_providers: None,
            },
            VaultError::KdfDowngrade(m) => Self {
                message: m,
                code: Some("kdf_downgrade".into()),
                two_factor_providers: None,
            },
            other => Self {
                message: other.to_string(),
                code: None,
                two_factor_providers: None,
            },
        }
    }
}

fn format_json_response<T: Serialize>(res: Result<T, FfiErr>) -> String {
    let payload = match res {
        Ok(data) => FfiResponse {
            ok: true,
            data: Some(data),
            error: None,
            code: None,
            two_factor_providers: None,
        },
        Err(err) => FfiResponse {
            ok: false,
            data: None,
            error: Some(err.message),
            code: err.code,
            two_factor_providers: err.two_factor_providers,
        },
    };
    serde_json::to_string(&payload)
        .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize\"}".into())
}

fn string_to_c_char(s: String) -> *mut c_char {
    let json = Zeroizing::new(s);
    CString::new(json.as_str())
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"nul\"}").unwrap())
        .into_raw()
}

fn catch_ffi<F>(f: F) -> *mut c_char
where
    F: FnOnce() -> String,
{
    let out = match std::panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(json) => json,
        Err(_) => "{\"ok\":false,\"code\":\"internal_panic\",\"error\":\"internal rust panic in oni-vault-core\"}".into(),
    };
    string_to_c_char(out)
}

unsafe fn read_c_str<'a>(ptr: *const c_char) -> Result<&'a str, FfiErr> {
    if ptr.is_null() {
        return Err("null input pointer".into());
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|_| "input is not valid UTF-8".into())
}

fn decode_key32(b64: &str, label: &str) -> Result<Zeroizing<[u8; 32]>, FfiErr> {
    let bytes = Zeroizing::new(
        B64URL
            .decode(b64)
            .map_err(|e| format!("bad {label}: {e}"))?,
    );
    let arr: [u8; 32] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| format!("{label} must be 32 bytes"))?;
    Ok(Zeroizing::new(arr))
}

fn uuid_str_to_16_bytes(uuid: &str) -> Option<[u8; 16]> {
    let hex_clean: String = uuid.chars().filter(|c| *c != '-').collect();
    if hex_clean.len() != 32 {
        return None;
    }
    let bytes = hex::decode(&hex_clean).ok()?;
    bytes.try_into().ok()
}

/// Free a UTF-8 JSON C string previously returned by any `oni_vault_*` function, wiping its
/// heap buffer before deallocation so sensitive JSON payloads are zeroized.
///
/// # Safety
///
/// `ptr` must either be null or a pointer previously returned by an `oni_vault_*` FFI function
/// in this library that has not already been freed, and the caller must not have mutated its
/// terminating NUL byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let mut bytes = unsafe { CString::from_raw(ptr) }.into_bytes_with_nul();
            bytes.zeroize();
        }));
    }
}

#[derive(Deserialize)]
struct VerifyDescReq {
    broker_ed25519_pk_b64: String,
    signed_descriptor_b64: String,
    #[serde(default)]
    decrypted_item_names: Vec<String>,
    #[serde(default)]
    allow_dev_tag: bool,
}

#[derive(Serialize)]
struct VerifyDescRes {
    desc_hash_hex: String,
    broker_mode: String,
    compact_reason: String,
    verified_items: Vec<String>,
    verified_hosts: Vec<String>,
    exposure_label: String,
    lifetime_label: String,
    unverified_agent_note: Option<String>,
    seal_to_b64: String,
    created_at: u64,
    expires_at: u64,
    descriptor: oni_proto::types::Descriptor,
}

fn impl_verify_and_summarize(raw: &str) -> Result<VerifyDescRes, FfiErr> {
    let req: VerifyDescReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let pk_bytes = B64URL
        .decode(&req.broker_ed25519_pk_b64)
        .map_err(|e| e.to_string())?;
    let pk_arr: [u8; 32] = pk_bytes
        .try_into()
        .map_err(|_| "broker pk must be 32 bytes")?;
    let vk = VerifyingKey::from_bytes(&pk_arr).map_err(|e| e.to_string())?;
    let signed_bytes = B64URL
        .decode(&req.signed_descriptor_b64)
        .map_err(|e| e.to_string())?;
    let signed: SignedDescriptor = decode_canonical(&signed_bytes).map_err(|e| e.to_string())?;
    let allow_dev_tag = cfg!(any(test, debug_assertions)) && req.allow_dev_tag;
    let (desc, desc_hash) =
        verify_descriptor(&vk, &signed, allow_dev_tag).map_err(|e| e.to_string())?;
    let summary = render_summary(&desc, &req.decrypted_item_names);
    Ok(VerifyDescRes {
        desc_hash_hex: hex::encode(desc_hash),
        broker_mode: summary.broker_mode.into(),
        compact_reason: summary.compact_reason,
        verified_items: summary.verified_items,
        verified_hosts: summary.verified_hosts,
        exposure_label: summary.exposure_label.into(),
        lifetime_label: summary.lifetime_label,
        unverified_agent_note: summary.unverified_agent_note,
        seal_to_b64: B64URL.encode(&desc.seal_to),
        created_at: desc.created_at,
        expires_at: desc.expires_at,
        descriptor: desc,
    })
}

/// Verify a broker-signed CBOR descriptor and return a JSON summary string.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_verify_and_summarize(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_verify_and_summarize(raw)
        })())
    })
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

fn impl_unwrap_user_key(raw: &str) -> Result<UnwrapUserKeyRes, FfiErr> {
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
        other => return Err(format!("unsupported kdf_type {other}").into()),
    };
    let mk = derive_master_key(&req.master_password, &req.salt, kdf).map_err(|e| e.to_string())?;
    let stretched = stretch_master_key(&mk).map_err(|e| e.to_string())?;
    let user_key =
        unwrap_symmetric_key(&req.protected_user_key, &stretched).map_err(|e| e.to_string())?;
    let user_key_bytes = user_key.to_bytes();
    Ok(UnwrapUserKeyRes {
        user_key_b64: B64URL.encode(user_key_bytes.as_slice()),
    })
}

/// Derive the Bitwarden master key and unwrap the protected `UserKey`.
/// Prefer `oni_vault_bitwarden_sync` in production so `UserKey` never leaves Rust memory.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_unwrap_user_key(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_unwrap_user_key(raw)
        })())
    })
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct BitwardenSyncFfiReq {
    #[zeroize(skip)]
    server_url: String,
    #[zeroize(skip)]
    device_identifier: String,
    #[zeroize(skip)]
    device_name: String,
    auth: BitwardenAuthMethod,
    k_maint_b64: String,
    k_scope_b64: String,
    #[zeroize(skip)]
    #[serde(default)]
    existing_sealed_maint_b64: Option<String>,
    #[zeroize(skip)]
    #[serde(default)]
    existing_sealed_scope_b64: Option<String>,
    #[zeroize(skip)]
    #[serde(default)]
    collection_pins: BTreeMap<String, CollectionScope>,
    #[zeroize(skip)]
    #[serde(default)]
    item_pins: BTreeMap<String, ItemPin>,
    #[zeroize(skip)]
    #[serde(default)]
    extra_ca_pem: Option<String>,
    #[zeroize(skip)]
    #[serde(default)]
    allow_loopback_http: bool,
}

#[derive(Serialize)]
struct BitwardenSyncFfiRes {
    account_email: String,
    sealed_maint_b64: String,
    sealed_scope_b64: String,
    catalog_items: Vec<CatalogItemSummary>,
    organizations: Vec<VaultOrgSummary>,
    warnings: Vec<String>,
}

fn impl_bitwarden_sync(raw: &str) -> Result<BitwardenSyncFfiRes, FfiErr> {
    let req: BitwardenSyncFfiReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let k_maint = decode_key32(&req.k_maint_b64, "k_maint_b64")?;
    let k_scope = decode_key32(&req.k_scope_b64, "k_scope_b64")?;

    let existing_maint_keyring = match req.existing_sealed_maint_b64.as_deref() {
        Some(b64) if !b64.is_empty() => {
            let bytes = B64URL
                .decode(b64)
                .map_err(|e| format!("bad existing_sealed_maint_b64: {e}"))?;
            Some(MaintVaultKeyring::open(&bytes, &k_maint)?)
        }
        _ => None,
    };
    let existing_scope_keyring = match req.existing_sealed_scope_b64.as_deref() {
        Some(b64) if !b64.is_empty() => {
            let bytes = B64URL
                .decode(b64)
                .map_err(|e| format!("bad existing_sealed_scope_b64: {e}"))?;
            Some(ScopeKeyring::open(&bytes, &k_scope)?)
        }
        _ => None,
    };

    let allow_loopback_http = cfg!(any(test, debug_assertions)) && req.allow_loopback_http;
    let output = sync_bitwarden_vault(&BitwardenSyncRequest {
        server_url: req.server_url.clone(),
        device_identifier: req.device_identifier.clone(),
        device_name: req.device_name.clone(),
        auth: req.auth.clone(),
        existing_maint_keyring,
        existing_scope_keyring,
        collection_pins: req.collection_pins.clone(),
        item_pins: req.item_pins.clone(),
        extra_ca_pem: req.extra_ca_pem.clone(),
        allow_loopback_http,
    })?;

    let sealed_maint = output.maint_keyring.seal(&k_maint)?;
    let sealed_scope = output.scope_keyring.seal(&k_scope)?;

    Ok(BitwardenSyncFfiRes {
        account_email: output.account_email,
        sealed_maint_b64: B64URL.encode(&sealed_maint),
        sealed_scope_b64: B64URL.encode(&sealed_scope),
        catalog_items: output.catalog_items,
        organizations: output.organizations,
        warnings: output.warnings,
    })
}

/// Authenticate + read-only sync against Bitwarden Cloud or Self-Hosted Enterprise strictly inside
/// Rust, sealing `MaintVaultKeyring` under `K_maint` and `ScopeKeyring` under `K_scope`.
/// Master password, `UserKey`, `OrgKey`, and all secret values NEVER cross FFI!
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_bitwarden_sync(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_bitwarden_sync(raw)
        })())
    })
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct ListScopeItemsReq {
    k_scope_b64: String,
    #[zeroize(skip)]
    sealed_scope_b64: String,
}

#[derive(Serialize)]
struct ListScopeItemsRes {
    items: Vec<CatalogItemSummary>,
}

fn impl_list_scope_items(raw: &str) -> Result<ListScopeItemsRes, FfiErr> {
    let req: ListScopeItemsReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let k_scope = decode_key32(&req.k_scope_b64, "k_scope_b64")?;
    let sealed_bytes = B64URL
        .decode(&req.sealed_scope_b64)
        .map_err(|e| format!("bad sealed_scope_b64: {e}"))?;
    let keyring = ScopeKeyring::open(&sealed_bytes, &k_scope)?;

    let mut items = Vec::with_capacity(keyring.entries.len());
    for entry in keyring.entries.values() {
        // Fail closed: unknown / missing tier MUST be treated as Tier A (strict live biometric).
        let tier = match entry.tier {
            Some(oni_proto::types::SecretTier::TierB) => "tier_b",
            _ => "tier_a",
        };
        items.push(CatalogItemSummary {
            item_id: entry.cipher_id.clone(),
            name: entry.name.clone(),
            folder_name: entry.folder_name.clone(),
            org_id: entry.org_id.clone(),
            org_name: entry.org_name.clone(),
            tier: tier.into(),
            hosts: entry.host_pins.clone(),
            fields: entry
                .field_meta
                .iter()
                .map(|f| CatalogFieldSummary {
                    name: f.name.clone(),
                    secret: f.secret,
                    kind: f.kind,
                })
                .collect(),
            pinned: entry.pinned,
            changed_since_pin: entry.changed_since_pin,
        });
    }
    Ok(ListScopeItemsRes { items })
}

/// Return metadata-only catalog entries from an encrypted `ScopeKeyring` without exposing keys/values.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_list_scope_items(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_list_scope_items(raw)
        })())
    })
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct ApproveFromScopeReq {
    #[zeroize(skip)]
    broker_ed25519_pk_b64: String,
    #[zeroize(skip)]
    signed_descriptor_b64: String,
    #[zeroize(skip)]
    #[serde(default)]
    allow_dev_tag: bool,
    k_scope_b64: String,
    #[zeroize(skip)]
    sealed_scope_b64: String,
    #[zeroize(skip)]
    appr_key_id_b64: String,
    #[zeroize(skip)]
    counter: u64,
    #[zeroize(skip)]
    signed_at: u64,
    /// `0 = Decline`, `1 = Approve`
    #[zeroize(skip)]
    verdict: u8,
    /// Optional explicit Bitwarden item UUID picked by user when descriptor has zero `cipher_id`.
    #[zeroize(skip)]
    #[serde(default)]
    selected_cipher_id: Option<String>,
    /// Optional subset of field names to seal (defaults to descriptor fields or all entry fields).
    #[zeroize(skip)]
    #[serde(default)]
    selected_field_names: Option<Vec<String>>,
    /// Optional narrowed policy (defaults to exact descriptor policy).
    #[zeroize(skip)]
    #[serde(default)]
    narrowed: Option<NarrowedPolicy>,
    #[zeroize(skip)]
    #[serde(default)]
    unix_time_secs: Option<u64>,
    /// Set to `true` only after the user explicitly re-verified an item flagged `changed_since_pin`.
    #[zeroize(skip)]
    #[serde(default)]
    acknowledge_changed: bool,
}

#[derive(Serialize)]
struct ApproveFromScopeRes {
    desc_hash_hex: String,
    decision_cbor_b64: String,
    signing_message_b64: String,
    sealed_values_cbor_b64: Vec<String>,
    resolved_item_name: String,
    resolved_field_names: Vec<String>,
    compact_reason: String,
    broker_mode: String,
}

fn find_scope_entry<'a>(
    keyring: &'a ScopeKeyring,
    cipher_id_bytes: &[u8],
    selected_cipher_id: Option<&str>,
) -> Result<&'a ScopeKeyringEntry, FfiErr> {
    let is_zero_uuid = cipher_id_bytes.iter().all(|&b| b == 0);
    if !is_zero_uuid {
        for (id, entry) in &keyring.entries {
            if let Some(parsed) = uuid_str_to_16_bytes(id)
                && parsed.as_slice() == cipher_id_bytes
            {
                return Ok(entry);
            }
        }
        return Err(VaultError::ScopeViolation(
            "requested Bitwarden item is not in the approved local scope".into(),
        )
        .into());
    }
    if let Some(sel) = selected_cipher_id {
        return keyring.entries.get(sel).ok_or_else(|| {
            VaultError::ScopeViolation(format!(
                "selected item '{sel}' is not in the approved local scope"
            ))
            .into()
        });
    }
    Err(VaultError::ScopeViolation(
        "descriptor has unbound cipher_id; user must explicitly select a scoped Bitwarden item"
            .into(),
    )
    .into())
}

fn decrypt_scope_field_bytes(
    entry: &ScopeKeyringEntry,
    field_name: &str,
    field_kind: u8,
    unix_time_secs: u64,
) -> Result<(Zeroizing<Vec<u8>>, [u8; 32]), FfiErr> {
    let meta = entry
        .field_meta
        .iter()
        .find(|f| f.name == field_name)
        .ok_or_else(|| format!("field '{field_name}' not found in item '{}'", entry.name))?;

    let ct_hash_vec =
        hex::decode(&meta.ct_hash_hex).map_err(|e| format!("bad ct_hash_hex: {e}"))?;
    let ct_hash: [u8; 32] = ct_hash_vec
        .try_into()
        .map_err(|_| "ct_hash must be 32 bytes")?;

    let raw_bytes: Zeroizing<Vec<u8>> = if let Some(ref enc_str) = meta.enc_string {
        let key_vec = entry
            .item_key_64
            .as_ref()
            .ok_or("missing per-item key for encrypted field")?;
        let key = SymmetricKey64::from_bytes(key_vec)?;
        let actual_ct = crate::bitwarden::ciphertext_hash(enc_str);
        if actual_ct != ct_hash {
            return Err(VaultError::ScopeViolation(format!(
                "field '{field_name}' ciphertext hash mismatch"
            ))
            .into());
        }
        crate::bitwarden::decrypt_enc_string(enc_str, &key)?
    } else if let Some(raw) = entry.approved_fields.get(field_name) {
        Zeroizing::new(raw.clone())
    } else {
        return Err(
            format!("field '{field_name}' has neither enc_string nor approved snapshot").into(),
        );
    };

    if field_kind == FieldKind::Totp as u8 {
        let totp_str =
            std::str::from_utf8(&raw_bytes).map_err(|_| "TOTP field is not valid UTF-8")?;
        let spec = parse_totp(totp_str)?;
        let code = generate_totp(&spec, unix_time_secs)?;
        Ok((Zeroizing::new(code.into_bytes()), ct_hash))
    } else {
        Ok((raw_bytes, ct_hash))
    }
}

fn impl_approve_from_scope(raw: &str) -> Result<ApproveFromScopeRes, FfiErr> {
    let req: ApproveFromScopeReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if req.verdict > 1 {
        return Err(format!("invalid verdict {}", req.verdict).into());
    }

    // 1. Verify pinned broker Ed25519 signature over SignedDescriptor.
    let pk_bytes = B64URL
        .decode(&req.broker_ed25519_pk_b64)
        .map_err(|e| e.to_string())?;
    let pk_arr: [u8; 32] = pk_bytes
        .try_into()
        .map_err(|_| "broker pk must be 32 bytes")?;
    let vk = VerifyingKey::from_bytes(&pk_arr).map_err(|e| e.to_string())?;
    let signed_bytes = B64URL
        .decode(&req.signed_descriptor_b64)
        .map_err(|e| e.to_string())?;
    let signed: SignedDescriptor = decode_canonical(&signed_bytes).map_err(|e| e.to_string())?;
    let allow_dev_tag = cfg!(any(test, debug_assertions)) && req.allow_dev_tag;
    let (desc, desc_hash) =
        verify_descriptor(&vk, &signed, allow_dev_tag).map_err(|e| e.to_string())?;

    let unix_now = req.unix_time_secs.unwrap_or(req.signed_at);
    if desc.items.is_empty() {
        return Err("descriptor has no requested items".into());
    }
    if req.verdict == 1 && unix_now > desc.expires_at {
        return Err(VaultError::ScopeViolation("descriptor has expired".into()).into());
    }
    if req.verdict == 1 && desc.exposure == 3 {
        return Err(VaultError::ScopeViolation(
            "plaintext break-glass exposure is forbidden for Bitwarden scope approvals".into(),
        )
        .into());
    }

    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    if appr_key_id.len() != 16 {
        return Err("appr_key_id must be 16 bytes".into());
    }

    let narrowed = req.narrowed.clone().unwrap_or_else(|| NarrowedPolicy {
        items_mask: vec![1; desc.items.len()],
        routes: desc.routes.clone(),
        lifetime: desc.lifetime.clone(),
        budget: desc.budget.clone(),
    });
    if req.verdict == 1 {
        verify_narrowing(&desc, &narrowed).map_err(|e| e.to_string())?;
    }

    let mut sealed_values_cbor_b64 = Vec::new();
    let mut sealed_refs = Vec::new();
    let mut resolved_item_names: Vec<String> = vec![String::new(); desc.items.len()];
    let mut resolved_field_names = Vec::new();

    if req.verdict == 1 {
        let k_scope = decode_key32(&req.k_scope_b64, "k_scope_b64")?;
        let sealed_scope_bytes = B64URL
            .decode(&req.sealed_scope_b64)
            .map_err(|e| format!("bad sealed_scope_b64: {e}"))?;
        let keyring = ScopeKeyring::open(&sealed_scope_bytes, &k_scope)?;

        let is_unattended_lifetime = matches!(narrowed.lifetime.mode, 2 | 3);
        let mut field_idx: u32 = 0;

        for (item_i, item_req) in desc.items.iter().enumerate() {
            if narrowed.items_mask.get(item_i).copied().unwrap_or(0) == 0 {
                continue;
            }
            let entry = find_scope_entry(
                &keyring,
                &item_req.cipher_id,
                req.selected_cipher_id.as_deref(),
            )?;

            if entry.changed_since_pin && !req.acknowledge_changed {
                return Err(VaultError::ScopeViolation(format!(
                    "item '{}' changed since it was pinned; explicit re-verification required",
                    entry.name
                ))
                .into());
            }
            if is_unattended_lifetime {
                if entry.tier != Some(oni_proto::types::SecretTier::TierB) {
                    return Err(VaultError::ScopeViolation(format!(
                        "item '{}' is Tier A and cannot be approved for standing/overnight unattended use",
                        entry.name
                    ))
                    .into());
                }
                if !entry.pinned || entry.changed_since_pin {
                    return Err(VaultError::ScopeViolation(format!(
                        "item '{}' must be pinned and unchanged for unattended approval",
                        entry.name
                    ))
                    .into());
                }
            }
            if !entry.host_pins.is_empty() {
                for route in &narrowed.routes {
                    if !entry
                        .host_pins
                        .iter()
                        .any(|h| h.eq_ignore_ascii_case(&route.host))
                    {
                        return Err(VaultError::ScopeViolation(format!(
                            "route host '{}' is not in pinned hosts {:?} for item '{}'",
                            route.host, entry.host_pins, entry.name
                        ))
                        .into());
                    }
                }
            }

            resolved_item_names[item_i] = entry.name.clone();

            let target_metas: Vec<&crate::scope::ScopeFieldMeta> =
                if let Some(ref explicit) = req.selected_field_names {
                    let matched: Vec<_> = entry
                        .field_meta
                        .iter()
                        .filter(|m| {
                            explicit.iter().any(|n| n == &m.name)
                                && (item_req.fields.is_empty()
                                    || item_req
                                        .fields
                                        .iter()
                                        .any(|f| f.name.eq_ignore_ascii_case(&m.name)))
                        })
                        .collect();
                    if matched.is_empty() {
                        return Err(VaultError::ScopeViolation(format!(
                            "none of the selected fields {:?} are permitted for item '{}'",
                            explicit, entry.name
                        ))
                        .into());
                    }
                    matched
                } else if !item_req.fields.is_empty() {
                    let matched: Vec<_> = entry
                        .field_meta
                        .iter()
                        .filter(|m| {
                            item_req
                                .fields
                                .iter()
                                .any(|f| f.name.eq_ignore_ascii_case(&m.name))
                        })
                        .collect();
                    if matched.is_empty() {
                        return Err(VaultError::ScopeViolation(format!(
                            "requested fields do not match any field in item '{}'",
                            entry.name
                        ))
                        .into());
                    }
                    matched
                } else {
                    entry.field_meta.iter().collect()
                };

            if target_metas.is_empty() {
                return Err(format!(
                    "no sealable fields found in Bitwarden item '{}'",
                    entry.name
                )
                .into());
            }

            for meta in target_metas {
                if let Some(ref env_name) = meta.env_name {
                    validate_env_var_name(env_name)?;
                }
                let (pt_bytes, ct_hash) =
                    decrypt_scope_field_bytes(entry, &meta.name, meta.kind, unix_now)?;
                let pt = SealedPlaintext {
                    value: pt_bytes.to_vec(),
                    kind: meta.kind,
                    provenance: entry.provenance,
                    ct_hash: ct_hash.to_vec(),
                    env_name: meta.env_name.clone(),
                };
                let sealed =
                    hpke_seal_value(&desc.seal_to, &desc_hash, field_idx, &appr_key_id, &pt)
                        .map_err(|e| e.to_string())?;
                let sealed_cbor = encode_canonical(&sealed).map_err(|e| e.to_string())?;
                let env_hash = oni_proto::crypto::sha256(&sealed_cbor);
                sealed_refs.push(SealedRef {
                    field_idx,
                    env_hash: env_hash.to_vec(),
                });
                sealed_values_cbor_b64.push(B64URL.encode(&sealed_cbor));
                resolved_field_names.push(meta.name.clone());
                field_idx = field_idx.saturating_add(1);
            }
        }
    }

    let summary = render_summary(&desc, &resolved_item_names);
    let decision = Decision {
        tag: TAG_GRANT.to_string(),
        desc_hash: desc_hash.to_vec(),
        appr_key_id,
        counter: req.counter,
        signed_at: req.signed_at,
        verdict: req.verdict,
        narrowed,
        sealed: sealed_refs,
    };
    let decision_cbor = encode_canonical(&decision).map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_GRANT, &decision_cbor);

    Ok(ApproveFromScopeRes {
        desc_hash_hex: hex::encode(desc_hash),
        decision_cbor_b64: B64URL.encode(&decision_cbor),
        signing_message_b64: B64URL.encode(&signing_message),
        sealed_values_cbor_b64,
        resolved_item_name: resolved_item_names
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join(", "),
        resolved_field_names,
        compact_reason: summary.compact_reason,
        broker_mode: summary.broker_mode.into(),
    })
}

/// Atomic WYSIWYS approval preparation strictly inside Rust:
/// Verifies broker Ed25519 signature, opens `ScopeKeyring` under `K_scope`, verifies `ctHash`,
/// HPKE-seals fields directly to `desc.seal_to`, and returns `TAG_GRANT || 0x00 || decision_cbor`
/// for hardware P-256 signing.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_approve_from_scope(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_approve_from_scope(raw)
        })())
    })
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

fn impl_decrypt_and_seal_field(raw: &str) -> Result<DecryptAndSealFieldRes, FfiErr> {
    let req: DecryptAndSealFieldReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if let Some(ref env_name) = req.env_name {
        validate_env_var_name(env_name).map_err(|e| e.to_string())?;
    }
    let key_bytes = Zeroizing::new(
        B64URL
            .decode(&req.item_key_b64)
            .map_err(|e| e.to_string())?,
    );
    let key = SymmetricKey64::from_bytes(&key_bytes).map_err(|e| e.to_string())?;
    let decrypted = decrypt_enc_string_utf8(&req.enc_string, &key).map_err(|e| e.to_string())?;
    let final_value: Vec<u8> = if req.is_totp {
        let spec = parse_totp(&decrypted).map_err(|e| e.to_string())?;
        let code =
            generate_totp(&spec, req.unix_time_secs.unwrap_or(0)).map_err(|e| e.to_string())?;
        code.into_bytes()
    } else {
        decrypted.as_bytes().to_vec()
    };

    let ct_hash = crate::bitwarden::ciphertext_hash(&req.enc_string);
    let desc_hash_vec = hex::decode(&req.desc_hash_hex).map_err(|e| e.to_string())?;
    let desc_hash: [u8; 32] = desc_hash_vec
        .try_into()
        .map_err(|_| "desc_hash must be 32 bytes")?;
    let recipient_pk = B64URL
        .decode(&req.recipient_pk_b64)
        .map_err(|e| e.to_string())?;
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;

    let pt = SealedPlaintext {
        value: final_value,
        kind: req.field_kind,
        provenance: req.provenance,
        ct_hash: ct_hash.to_vec(),
        env_name: req.env_name.clone(),
    };
    let sealed = hpke_seal_value(&recipient_pk, &desc_hash, req.field_idx, &appr_key_id, &pt)
        .map_err(|e| e.to_string())?;
    let sealed_cbor = encode_canonical(&sealed).map_err(|e| e.to_string())?;
    let env_hash = oni_proto::crypto::sha256(&sealed_cbor);
    Ok(DecryptAndSealFieldRes {
        sealed_value_cbor_b64: B64URL.encode(&sealed_cbor),
        env_hash_hex: hex::encode(env_hash),
        ct_hash_hex: hex::encode(ct_hash),
    })
}

/// Decrypt a single Bitwarden field inside native Rust memory and immediately HPKE-seal it to
/// the broker's `seal_to` public key so plaintext NEVER crosses into JS!
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_decrypt_and_seal_field(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_decrypt_and_seal_field(raw)
        })())
    })
}

#[derive(Deserialize)]
struct PrepareDecisionReq {
    desc_hash_hex: String,
    appr_key_id_b64: String,
    counter: u64,
    signed_at: u64,
    verdict: u8,
    narrowed: NarrowedPolicy,
    sealed_values_cbor_b64: Vec<String>,
}

#[derive(Serialize)]
struct PrepareDecisionRes {
    decision_cbor_b64: String,
    signing_message_b64: String,
}

fn impl_prepare_decision(raw: &str) -> Result<PrepareDecisionRes, FfiErr> {
    let req: PrepareDecisionReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if req.verdict > 1 {
        return Err(format!("invalid verdict {}", req.verdict).into());
    }
    let desc_hash = hex::decode(&req.desc_hash_hex).map_err(|e| e.to_string())?;
    if desc_hash.len() != 32 {
        return Err("desc_hash must be 32 bytes".into());
    }
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    if appr_key_id.len() != 16 {
        return Err("appr_key_id must be 16 bytes".into());
    }
    let mut sealed_refs = Vec::with_capacity(req.sealed_values_cbor_b64.len());
    for sv_b64 in &req.sealed_values_cbor_b64 {
        let sv_cbor = B64URL.decode(sv_b64).map_err(|e| e.to_string())?;
        let sv: oni_proto::types::SealedValue =
            decode_canonical(&sv_cbor).map_err(|e| e.to_string())?;
        let env_hash = oni_proto::crypto::sha256(&sv_cbor);
        sealed_refs.push(SealedRef {
            field_idx: sv.field_idx,
            env_hash: env_hash.to_vec(),
        });
    }
    let decision = Decision {
        tag: TAG_GRANT.to_string(),
        desc_hash,
        appr_key_id,
        counter: req.counter,
        signed_at: req.signed_at,
        verdict: req.verdict,
        narrowed: req.narrowed,
        sealed: sealed_refs,
    };
    let decision_cbor = encode_canonical(&decision).map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_GRANT, &decision_cbor);
    Ok(PrepareDecisionRes {
        decision_cbor_b64: B64URL.encode(&decision_cbor),
        signing_message_b64: B64URL.encode(&signing_message),
    })
}

/// Build the canonical CBOR `Decision` and return the exact domain-separated bytes
/// (`TAG_GRANT || 0x00 || decision_cbor`) for Secure Enclave / StrongBox P-256 signing.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_prepare_decision(req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_prepare_decision(raw)
        })())
    })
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

fn impl_assemble_signed_decision(raw: &str) -> Result<AssembleSignedDecisionRes, FfiErr> {
    let req: AssembleSignedDecisionReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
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
    let signed = SignedDecision {
        decision_cbor,
        ecdsa_sig,
        envelopes,
    };
    let signed_cbor = encode_canonical(&signed).map_err(|e| e.to_string())?;
    Ok(AssembleSignedDecisionRes {
        signed_decision_b64: B64URL.encode(&signed_cbor),
    })
}

/// Assemble a canonical CBOR `SignedDecision` from `decision_cbor`, a 64-byte raw low-S P-256
/// signature, and the HPKE-sealed `SealedValue` envelopes.
///
/// # Safety
///
/// `req_json` must either be null or point to a valid, NUL-terminated UTF-8 C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_assemble_signed_decision(
    req_json: *const c_char,
) -> *mut c_char {
    catch_ffi(|| {
        format_json_response((|| {
            let raw = unsafe { read_c_str(req_json)? };
            impl_assemble_signed_decision(raw)
        })())
    })
}

// ---------------------------------------------------------------------------
// Production Signed Control-Plane Payloads (Catalog, Overnight Pass, Admin, Pairing)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct PrepareCatalogPublishReq {
    broker_id_hex: String,
    appr_key_id_b64: String,
    counter: u64,
    signed_at: u64,
    catalog_json: String,
}

#[derive(Serialize)]
struct PreparePayloadRes {
    payload_cbor_b64: String,
    signing_message_b64: String,
}

fn impl_prepare_catalog_publish(raw: &str) -> Result<PreparePayloadRes, FfiErr> {
    let req: PrepareCatalogPublishReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let broker_id = hex::decode(&req.broker_id_hex).map_err(|e| e.to_string())?;
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    let payload = CatalogPublishPayload {
        tag: TAG_CATALOG.into(),
        broker_id,
        appr_key_id,
        counter: req.counter,
        published_at: req.signed_at,
        catalog_json: req.catalog_json,
    };
    let cbor = encode_canonical_with_limit(&payload, MAX_CATALOG_OBJECT_BYTES)
        .map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_CATALOG, &cbor);
    Ok(PreparePayloadRes {
        payload_cbor_b64: B64URL.encode(&cbor),
        signing_message_b64: B64URL.encode(&signing_message),
    })
}

#[derive(Deserialize)]
struct AssembleSignedEnvelopeReq {
    payload_cbor_b64: String,
    ecdsa_sig_raw_low_s_b64: String,
}

#[derive(Serialize)]
struct AssembleSignedEnvelopeRes {
    signed_cbor_b64: String,
}

fn impl_assemble_catalog_publish(raw: &str) -> Result<AssembleSignedEnvelopeRes, FfiErr> {
    let req: AssembleSignedEnvelopeReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let payload_cbor = B64URL
        .decode(&req.payload_cbor_b64)
        .map_err(|e| e.to_string())?;
    let ecdsa_sig = B64URL
        .decode(&req.ecdsa_sig_raw_low_s_b64)
        .map_err(|e| e.to_string())?;
    if ecdsa_sig.len() != 64 {
        return Err("ecdsa_sig must be 64 bytes".into());
    }
    let signed = SignedCatalogPublish {
        payload_cbor,
        ecdsa_sig,
    };
    let cbor = encode_canonical_with_limit(&signed, MAX_CATALOG_OBJECT_BYTES)
        .map_err(|e| e.to_string())?;
    Ok(AssembleSignedEnvelopeRes {
        signed_cbor_b64: B64URL.encode(&cbor),
    })
}

#[derive(Deserialize)]
struct PrepareOvernightPassReq {
    broker_id_hex: String,
    appr_key_id_b64: String,
    counter: u64,
    signed_at: u64,
    max_secs: u64,
}

fn impl_prepare_overnight_pass(raw: &str) -> Result<PreparePayloadRes, FfiErr> {
    let req: PrepareOvernightPassReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let broker_id = hex::decode(&req.broker_id_hex).map_err(|e| e.to_string())?;
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    let payload = OvernightPassRequest {
        tag: TAG_OVERNIGHT_PASS.into(),
        broker_id,
        appr_key_id,
        counter: req.counter,
        signed_at: req.signed_at,
        max_secs: req.max_secs,
    };
    let cbor = encode_canonical(&payload).map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_OVERNIGHT_PASS, &cbor);
    Ok(PreparePayloadRes {
        payload_cbor_b64: B64URL.encode(&cbor),
        signing_message_b64: B64URL.encode(&signing_message),
    })
}

fn impl_assemble_overnight_pass(raw: &str) -> Result<AssembleSignedEnvelopeRes, FfiErr> {
    let req: AssembleSignedEnvelopeReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let request_cbor = B64URL
        .decode(&req.payload_cbor_b64)
        .map_err(|e| e.to_string())?;
    let ecdsa_sig = B64URL
        .decode(&req.ecdsa_sig_raw_low_s_b64)
        .map_err(|e| e.to_string())?;
    if ecdsa_sig.len() != 64 {
        return Err("ecdsa_sig must be 64 bytes".into());
    }
    let signed = SignedOvernightPassRequest {
        req_cbor: request_cbor,
        ecdsa_sig,
    };
    let cbor = encode_canonical(&signed).map_err(|e| e.to_string())?;
    Ok(AssembleSignedEnvelopeRes {
        signed_cbor_b64: B64URL.encode(&cbor),
    })
}

#[derive(Deserialize)]
struct PrepareAdminActionReq {
    broker_id_hex: String,
    appr_key_id_b64: String,
    counter: u64,
    signed_at: u64,
    action: String,
    #[serde(default)]
    target_id: Option<String>,
}

fn impl_prepare_admin_action(raw: &str) -> Result<PreparePayloadRes, FfiErr> {
    let req: PrepareAdminActionReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let broker_id = hex::decode(&req.broker_id_hex).map_err(|e| e.to_string())?;
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    let payload = AdminActionPayload {
        tag: TAG_ACTION.into(),
        broker_id,
        appr_key_id,
        counter: req.counter,
        signed_at: req.signed_at,
        action: req.action,
        target: req.target_id.unwrap_or_default(),
    };
    let cbor = encode_canonical(&payload).map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_ACTION, &cbor);
    Ok(PreparePayloadRes {
        payload_cbor_b64: B64URL.encode(&cbor),
        signing_message_b64: B64URL.encode(&signing_message),
    })
}

#[derive(Deserialize)]
struct AssembleAdminActionReq {
    payload_cbor_b64: String,
    ecdsa_sig_raw_low_s_b64: String,
    #[serde(default)]
    key_role: u8,
}

fn impl_assemble_admin_action(raw: &str) -> Result<AssembleSignedEnvelopeRes, FfiErr> {
    let req: AssembleAdminActionReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let action_cbor = B64URL
        .decode(&req.payload_cbor_b64)
        .map_err(|e| e.to_string())?;
    let ecdsa_sig = B64URL
        .decode(&req.ecdsa_sig_raw_low_s_b64)
        .map_err(|e| e.to_string())?;
    if ecdsa_sig.len() != 64 {
        return Err("ecdsa_sig must be 64 bytes".into());
    }
    let signed = SignedAdminAction {
        action_cbor,
        ecdsa_sig,
        key_role: req.key_role,
    };
    let cbor = encode_canonical(&signed).map_err(|e| e.to_string())?;
    Ok(AssembleSignedEnvelopeRes {
        signed_cbor_b64: B64URL.encode(&cbor),
    })
}

#[derive(Deserialize)]
struct PreparePairingReq {
    broker_id_hex: String,
    broker_ed25519_pk_b64: String,
    broker_kem_pk_b64: String,
    challenge_b64: String,
    appr_key_id_b64: String,
    sig_pk_sec1_b64: String,
    revoke_pk_sec1_b64: String,
    device_label: String,
    signed_at: u64,
}

#[derive(Serialize)]
struct PreparePairingRes {
    payload_cbor_b64: String,
    signing_message_b64: String,
    pairing_sas: String,
}

fn impl_prepare_pairing(raw: &str) -> Result<PreparePairingRes, FfiErr> {
    let req: PreparePairingReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let broker_id = hex::decode(&req.broker_id_hex).map_err(|e| e.to_string())?;
    let broker_ed_pk: [u8; 32] = B64URL
        .decode(&req.broker_ed25519_pk_b64)
        .map_err(|e| e.to_string())?
        .try_into()
        .map_err(|_| "broker_ed25519_pk must be 32 bytes")?;
    let broker_kem_pk: [u8; 32] = B64URL
        .decode(&req.broker_kem_pk_b64)
        .map_err(|e| e.to_string())?
        .try_into()
        .map_err(|_| "broker_kem_pk must be 32 bytes")?;
    let challenge_nonce = B64URL
        .decode(&req.challenge_b64)
        .map_err(|e| e.to_string())?;
    let appr_key_id = B64URL
        .decode(&req.appr_key_id_b64)
        .map_err(|e| e.to_string())?;
    let sig_pk_sec1 = B64URL
        .decode(&req.sig_pk_sec1_b64)
        .map_err(|e| e.to_string())?;
    let revoke_pk_sec1 = B64URL
        .decode(&req.revoke_pk_sec1_b64)
        .map_err(|e| e.to_string())?;
    let sas = compute_pairing_sas(
        &broker_ed_pk,
        &broker_kem_pk,
        &sig_pk_sec1,
        &challenge_nonce,
    );

    let reg = PairingRegistration {
        tag: TAG_PAIR.into(),
        broker_id,
        challenge_nonce,
        appr_key_id,
        sig_pk_sec1,
        revoke_pk_sec1,
        device_label: req.device_label,
        signed_at: req.signed_at,
    };
    let cbor = encode_canonical(&reg).map_err(|e| e.to_string())?;
    let signing_message = domain_separated(TAG_PAIR, &cbor);
    Ok(PreparePairingRes {
        payload_cbor_b64: B64URL.encode(&cbor),
        signing_message_b64: B64URL.encode(&signing_message),
        pairing_sas: sas,
    })
}

fn impl_assemble_pairing(raw: &str) -> Result<AssembleSignedEnvelopeRes, FfiErr> {
    let req: AssembleSignedEnvelopeReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let reg_cbor = B64URL
        .decode(&req.payload_cbor_b64)
        .map_err(|e| e.to_string())?;
    let ecdsa_sig = B64URL
        .decode(&req.ecdsa_sig_raw_low_s_b64)
        .map_err(|e| e.to_string())?;
    if ecdsa_sig.len() != 64 {
        return Err("ecdsa_sig must be 64 bytes".into());
    }
    let signed = SignedPairingRegistration {
        reg_cbor,
        ecdsa_sig,
    };
    let cbor = encode_canonical(&signed).map_err(|e| e.to_string())?;
    Ok(AssembleSignedEnvelopeRes {
        signed_cbor_b64: B64URL.encode(&cbor),
    })
}

#[derive(Deserialize)]
struct ParsePairUriReq {
    uri: String,
}

#[derive(Serialize)]
struct ParsePairUriRes {
    broker_id_hex: String,
    broker_ed25519_pk_b64: String,
    broker_kem_pk_b64: String,
    challenge_b64: Option<String>,
    mode: Option<String>,
}

fn impl_parse_pair_uri(raw: &str) -> Result<ParsePairUriRes, FfiErr> {
    let req: ParsePairUriReq = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let parsed = Url::parse(req.uri.trim()).map_err(|e| format!("invalid pairing URI: {e}"))?;
    if parsed.scheme() != "onicode" || parsed.host_str() != Some("broker-pair") {
        return Err("pairing URI must start with onicode://broker-pair".into());
    }
    let mut id_hex = None;
    let mut sig_b64 = None;
    let mut kem_b64 = None;
    let mut challenge_b64 = None;
    let mut mode = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "id" => id_hex = Some(v.into_owned()),
            "sig" => sig_b64 = Some(v.into_owned()),
            "kem" => kem_b64 = Some(v.into_owned()),
            "challenge" => challenge_b64 = Some(v.into_owned()),
            "mode" => mode = Some(v.into_owned()),
            _ => {}
        }
    }
    let broker_id_hex = id_hex.ok_or("pairing URI missing id")?;
    let broker_ed25519_pk_b64 = sig_b64.ok_or("pairing URI missing sig")?;
    let broker_kem_pk_b64 = kem_b64.ok_or("pairing URI missing kem")?;
    let id_bytes = hex::decode(&broker_id_hex).map_err(|e| format!("bad id hex: {e}"))?;
    let sig_bytes = B64URL
        .decode(&broker_ed25519_pk_b64)
        .map_err(|e| format!("bad sig b64: {e}"))?;
    let kem_bytes = B64URL
        .decode(&broker_kem_pk_b64)
        .map_err(|e| format!("bad kem b64: {e}"))?;
    let sig_arr: [u8; 32] = sig_bytes
        .try_into()
        .map_err(|_| "pairing URI sig must be 32 bytes")?;
    let kem_arr: [u8; 32] = kem_bytes
        .try_into()
        .map_err(|_| "pairing URI kem must be 32 bytes")?;
    if id_bytes.len() != 16 {
        return Err("pairing URI id must be 16 bytes".into());
    }
    let expected_id = oni_proto::crypto::compute_broker_id(&sig_arr, &kem_arr);
    if expected_id.as_slice() != id_bytes.as_slice() {
        return Err("pairing URI broker id does not match SHA-256(sig||kem)".into());
    }
    Ok(ParsePairUriRes {
        broker_id_hex,
        broker_ed25519_pk_b64,
        broker_kem_pk_b64,
        challenge_b64,
        mode,
    })
}

#[derive(Deserialize)]
struct VerifyEd25519Req {
    broker_ed25519_pk_b64: String,
    domain_tag: String,
    payload_b64: String,
    sig_b64: String,
}

#[derive(Serialize)]
struct VerifyEd25519Res {
    valid: bool,
}

fn impl_verify_ed25519(req_json: &str) -> Result<VerifyEd25519Res, FfiErr> {
    let req: VerifyEd25519Req =
        serde_json::from_str(req_json).map_err(|e| format!("bad json: {e}"))?;
    let valid = (|| -> Option<bool> {
        let pk_vec = B64URL.decode(&req.broker_ed25519_pk_b64).ok()?;
        let pk_arr: [u8; 32] = pk_vec.try_into().ok()?;
        let payload = B64URL.decode(&req.payload_b64).ok()?;
        let sig_vec = B64URL.decode(&req.sig_b64).ok()?;
        let sig_arr: [u8; 64] = sig_vec.try_into().ok()?;
        let vk = VerifyingKey::from_bytes(&pk_arr).ok()?;
        let sig = ed25519_dalek::Signature::from_bytes(&sig_arr);
        let msg = domain_separated(&req.domain_tag, &payload);
        Some(vk.verify_strict(&msg, &sig).is_ok())
    })()
    .unwrap_or(false);
    Ok(VerifyEd25519Res { valid })
}

/// Unified panic-safe JSON operation dispatcher shared by C-ABI (`oni_vault_call`) and Android JNI.
pub fn dispatch_json_op(op: &str, req_json: &str) -> String {
    match std::panic::catch_unwind(AssertUnwindSafe(|| match op {
        "verify_ed25519" => format_json_response(impl_verify_ed25519(req_json)),
        "verify_and_summarize" => format_json_response(impl_verify_and_summarize(req_json)),
        #[cfg(any(test, debug_assertions))]
        "unwrap_user_key" => format_json_response(impl_unwrap_user_key(req_json)),
        "bitwarden_sync" => format_json_response(impl_bitwarden_sync(req_json)),
        "list_scope_items" => format_json_response(impl_list_scope_items(req_json)),
        "approve_from_scope" => format_json_response(impl_approve_from_scope(req_json)),
        #[cfg(any(test, debug_assertions))]
        "decrypt_and_seal_field" => format_json_response(impl_decrypt_and_seal_field(req_json)),
        "prepare_decision" => format_json_response(impl_prepare_decision(req_json)),
        "assemble_signed_decision" => format_json_response(impl_assemble_signed_decision(req_json)),
        "prepare_catalog_publish" => format_json_response(impl_prepare_catalog_publish(req_json)),
        "assemble_catalog_publish" => format_json_response(impl_assemble_catalog_publish(req_json)),
        "prepare_overnight_pass" => format_json_response(impl_prepare_overnight_pass(req_json)),
        "assemble_overnight_pass" => format_json_response(impl_assemble_overnight_pass(req_json)),
        "prepare_admin_action" => format_json_response(impl_prepare_admin_action(req_json)),
        "assemble_admin_action" => format_json_response(impl_assemble_admin_action(req_json)),
        "prepare_pairing" => format_json_response(impl_prepare_pairing(req_json)),
        "assemble_pairing" => format_json_response(impl_assemble_pairing(req_json)),
        "parse_pair_uri" => format_json_response(impl_parse_pair_uri(req_json)),
        other => format_json_response::<()>(Err(format!("unknown oni_vault op '{other}'").into())),
    })) {
        Ok(json) => json,
        Err(_) => "{\"ok\":false,\"code\":\"internal_panic\",\"error\":\"internal rust panic in oni-vault-core\"}".into(),
    }
}

/// Generic panic-safe C-ABI dispatcher for all `oni_vault_core` operations.
///
/// # Safety
///
/// `op` and `req_json` must either be null or point to valid, NUL-terminated UTF-8 C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oni_vault_call(op: *const c_char, req_json: *const c_char) -> *mut c_char {
    catch_ffi(|| {
        let op_str = match unsafe { read_c_str(op) } {
            Ok(s) => s,
            Err(e) => return format_json_response::<()>(Err(e)),
        };
        let req_str = match unsafe { read_c_str(req_json) } {
            Ok(s) => s,
            Err(e) => return format_json_response::<()>(Err(e)),
        };
        dispatch_json_op(op_str, req_str)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bitwarden::encrypt_enc_string_type2;
    use crate::scope::ScopeFieldMeta;
    use ed25519_dalek::SigningKey as EdSigningKey;
    use oni_proto::{
        crypto::{
            compute_approver_key_id, generate_hpke_keypair, hpke_open_value, sign_descriptor,
            sign_p256_low_s, verify_p256_low_s,
        },
        types::{
            BudgetSpec, Descriptor, FieldRef, ItemReq, LifetimeSpec, OriginMeta, RouteRule,
            TAG_DESCRIPTOR,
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
        assert_eq!(verify_res["data"]["broker_mode"], "isolated");
        let desc_hash_hex = verify_res["data"]["desc_hash_hex"].as_str().unwrap();
        let seal_to_b64 = verify_res["data"]["seal_to_b64"].as_str().unwrap();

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
        let sig = sign_p256_low_s(&appr_sk, TAG_GRANT, &decision_cbor);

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
    }

    #[test]
    fn atomic_approve_from_scope_never_exposes_plaintext_across_ffi() {
        let broker_ed = EdSigningKey::generate(&mut UnwrapErr(SysRng));
        let (kem_sk, kem_pk) = generate_hpke_keypair().unwrap();
        let cipher_uuid = "44444444-4444-4444-4444-444444444444";
        let cipher_bytes = uuid_str_to_16_bytes(cipher_uuid).unwrap().to_vec();

        let desc = Descriptor {
            tag: TAG_DESCRIPTOR.into(),
            broker_id: vec![0x11; 16],
            request_id: vec![0x22; 16],
            created_at: 1_797_000_000,
            expires_at: 1_797_000_900,
            nonce: vec![0x33; 16],
            origin: OriginMeta {
                thread_id: "thread:atomic".into(),
                run_id: "run:atomic".into(),
                scheduled_task_id: None,
            },
            agent_note: "Atomic test".into(),
            items: vec![ItemReq {
                vault: 0,
                org_id: None,
                cipher_id: cipher_bytes,
                fields: vec![FieldRef {
                    kind: 3,
                    name: "CF_API_TOKEN".into(),
                }],
            }],
            exposure: 1,
            routes: vec![RouteRule {
                host: "api.cloudflare.com".into(),
                port: 443,
                methods: vec!["GET".into()],
                path_globs: vec!["/client/v4/**".into()],
                template: "cloudflare".into(),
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
                max_requests: 10,
                max_bytes: 1_000_000,
                max_distinct_paths: 5,
            },
            seal_to: kem_pk.to_vec(),
            seal_kind: 0,
            ledger_head: vec![0x00; 32],
        };
        let signed_desc = sign_descriptor(&broker_ed, &desc).unwrap();
        let signed_desc_b64 = B64URL.encode(encode_canonical(&signed_desc).unwrap());

        let item_key = SymmetricKey64 {
            enc_key: [0x21; 32],
            mac_key: [0x42; 32],
        };
        let enc_val =
            encrypt_enc_string_type2(b"cf-atomic-secret-xyz", &item_key, &[0x99; 16]).unwrap();
        let ct_hex = hex::encode(crate::bitwarden::ciphertext_hash(&enc_val));

        let mut scope = ScopeKeyring::default();
        scope.entries.insert(
            cipher_uuid.into(),
            ScopeKeyringEntry {
                cipher_id: cipher_uuid.into(),
                name: "env: Cloudflare".into(),
                folder_name: Some("Dev env".into()),
                org_id: None,
                org_name: None,
                provenance: 0,
                tier: Some(oni_proto::types::SecretTier::TierB),
                host_pins: vec!["api.cloudflare.com".into()],
                field_meta: vec![ScopeFieldMeta {
                    name: "CF_API_TOKEN".into(),
                    kind: 3,
                    secret: true,
                    enc_string: Some(enc_val),
                    ct_hash_hex: ct_hex.clone(),
                    env_name: Some("CF_API_TOKEN".into()),
                }],
                pinned: true,
                changed_since_pin: false,
                item_key_64: Some(item_key.to_bytes().to_vec()),
                approved_fields: BTreeMap::new(),
                ct_hashes: BTreeMap::from([("CF_API_TOKEN".into(), ct_hex)]),
            },
        );
        let k_scope = [0x77u8; 32];
        let sealed_scope_b64 = B64URL.encode(scope.seal(&k_scope).unwrap());

        let appr_sk = P256SigningKey::generate();
        let appr_key_id =
            compute_approver_key_id(appr_sk.verifying_key().to_sec1_point(false).as_bytes());

        let resp_str = dispatch_json_op(
            "approve_from_scope",
            &json!({
                "broker_ed25519_pk_b64": B64URL.encode(broker_ed.verifying_key().to_bytes()),
                "signed_descriptor_b64": signed_desc_b64,
                "allow_dev_tag": false,
                "k_scope_b64": B64URL.encode(k_scope),
                "sealed_scope_b64": sealed_scope_b64,
                "appr_key_id_b64": B64URL.encode(appr_key_id),
                "counter": 1,
                "signed_at": 1_797_000_010,
                "verdict": 1,
            })
            .to_string(),
        );
        assert!(!resp_str.contains("cf-atomic-secret-xyz"));
        let parsed: Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(parsed["ok"], true, "{parsed}");

        let sv_cbor = B64URL
            .decode(
                parsed["data"]["sealed_values_cbor_b64"][0]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
        let sv: oni_proto::types::SealedValue = decode_canonical(&sv_cbor).unwrap();
        let desc_hash: [u8; 32] = hex::decode(parsed["data"]["desc_hash_hex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let opened = hpke_open_value(&kem_sk, &desc_hash, &appr_key_id, &sv).unwrap();
        assert_eq!(opened.value, b"cf-atomic-secret-xyz");
    }

    #[test]
    fn verify_ed25519_checks_domain_separated_signatures() {
        use ed25519_dalek::{Signer as _, SigningKey};
        let sk = SigningKey::from_bytes(&[0x55; 32]);
        let payload = b"hello-broker-payload";
        let msg = domain_separated("onicode.test.v1", payload);
        let sig = sk.sign(&msg);
        let req = json!({
            "broker_ed25519_pk_b64": B64URL.encode(sk.verifying_key().to_bytes()),
            "domain_tag": "onicode.test.v1",
            "payload_b64": B64URL.encode(payload),
            "sig_b64": B64URL.encode(sig.to_bytes()),
        });
        let ok_resp: Value =
            serde_json::from_str(&dispatch_json_op("verify_ed25519", &req.to_string())).unwrap();
        assert_eq!(ok_resp["ok"], true);
        assert_eq!(ok_resp["data"]["valid"], true);

        let bad_tag = json!({
            "broker_ed25519_pk_b64": B64URL.encode(sk.verifying_key().to_bytes()),
            "domain_tag": "onicode.other.v1",
            "payload_b64": B64URL.encode(payload),
            "sig_b64": B64URL.encode(sig.to_bytes()),
        });
        let bad_resp: Value =
            serde_json::from_str(&dispatch_json_op("verify_ed25519", &bad_tag.to_string()))
                .unwrap();
        assert_eq!(bad_resp["ok"], true);
        assert_eq!(bad_resp["data"]["valid"], false);
    }

    #[test]
    fn approve_from_scope_enforces_per_item_field_binding_with_explicit_selection() {
        let broker_ed = EdSigningKey::generate(&mut UnwrapErr(SysRng));
        let (kem_sk, kem_pk) = generate_hpke_keypair().unwrap();

        let uuid_a = "11111111-1111-1111-1111-111111111111";
        let bytes_a = uuid_str_to_16_bytes(uuid_a).unwrap().to_vec();
        let uuid_b = "22222222-2222-2222-2222-222222222222";
        let bytes_b = uuid_str_to_16_bytes(uuid_b).unwrap().to_vec();

        let desc = Descriptor {
            tag: TAG_DESCRIPTOR.into(),
            broker_id: vec![0x11; 16],
            request_id: vec![0x22; 16],
            created_at: 1_797_000_000,
            expires_at: 1_797_000_900,
            nonce: vec![0x33; 16],
            origin: OriginMeta {
                thread_id: "t-multi".into(),
                run_id: "r-multi".into(),
                scheduled_task_id: None,
            },
            agent_note: "multi".into(),
            items: vec![
                ItemReq {
                    vault: 0,
                    org_id: None,
                    cipher_id: bytes_a,
                    fields: vec![FieldRef {
                        kind: 0,
                        name: "username".into(),
                    }],
                },
                ItemReq {
                    vault: 0,
                    org_id: None,
                    cipher_id: bytes_b,
                    fields: vec![FieldRef {
                        kind: 0,
                        name: "password".into(),
                    }],
                },
            ],
            exposure: 1,
            routes: vec![RouteRule {
                host: "api.example.com".into(),
                port: 443,
                methods: vec!["GET".into()],
                path_globs: vec!["/*".into()],
                template: "bearer".into(),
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
                max_requests: 10,
                max_bytes: 65536,
                max_distinct_paths: 5,
            },
            seal_to: kem_pk.to_vec(),
            seal_kind: 0,
            ledger_head: vec![0x00; 32],
        };
        let signed_desc = sign_descriptor(&broker_ed, &desc).unwrap();
        let signed_desc_b64 = B64URL.encode(encode_canonical(&signed_desc).unwrap());

        let mut scope = ScopeKeyring::default();
        for (uuid, name, user_val, pass_val) in [
            (
                uuid_a,
                "Item A",
                b"alice".as_slice(),
                b"item-a-secret".as_slice(),
            ),
            (
                uuid_b,
                "Item B",
                b"bob".as_slice(),
                b"item-b-secret".as_slice(),
            ),
        ] {
            scope.entries.insert(
                uuid.into(),
                ScopeKeyringEntry {
                    cipher_id: uuid.into(),
                    name: name.into(),
                    folder_name: None,
                    org_id: None,
                    org_name: None,
                    provenance: 0,
                    tier: Some(oni_proto::types::SecretTier::TierB),
                    host_pins: vec!["api.example.com".into()],
                    field_meta: vec![
                        crate::scope::ScopeFieldMeta {
                            name: "username".into(),
                            kind: 0,
                            secret: false,
                            enc_string: None,
                            ct_hash_hex: "aa".repeat(32),
                            env_name: None,
                        },
                        crate::scope::ScopeFieldMeta {
                            name: "password".into(),
                            kind: 0,
                            secret: true,
                            enc_string: None,
                            ct_hash_hex: "bb".repeat(32),
                            env_name: None,
                        },
                    ],
                    pinned: true,
                    changed_since_pin: false,
                    item_key_64: None,
                    approved_fields: BTreeMap::from([
                        ("username".into(), user_val.to_vec()),
                        ("password".into(), pass_val.to_vec()),
                    ]),
                    ct_hashes: BTreeMap::from([
                        ("username".into(), "aa".repeat(32)),
                        ("password".into(), "bb".repeat(32)),
                    ]),
                },
            );
        }
        let k_scope = [0x88u8; 32];
        let sealed_scope_b64 = B64URL.encode(scope.seal(&k_scope).unwrap());
        let appr_sk = P256SigningKey::generate();
        let appr_key_id =
            compute_approver_key_id(appr_sk.verifying_key().to_sec1_point(false).as_bytes());

        let resp_str = dispatch_json_op(
            "approve_from_scope",
            &json!({
                "broker_ed25519_pk_b64": B64URL.encode(broker_ed.verifying_key().to_bytes()),
                "signed_descriptor_b64": signed_desc_b64,
                "allow_dev_tag": false,
                "k_scope_b64": B64URL.encode(k_scope),
                "sealed_scope_b64": sealed_scope_b64,
                "appr_key_id_b64": B64URL.encode(appr_key_id),
                "counter": 1,
                "signed_at": 1_797_000_010,
                "verdict": 1,
                "selected_field_names": ["username", "password"],
            })
            .to_string(),
        );
        let parsed: Value = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(parsed["ok"], true, "{parsed}");
        let sealed_arr = parsed["data"]["sealed_values_cbor_b64"].as_array().unwrap();
        // Only 2 fields total (Item A username + Item B password) — NEVER Item A password!
        assert_eq!(sealed_arr.len(), 2);
        let desc_hash: [u8; 32] = hex::decode(parsed["data"]["desc_hash_hex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let sv0: oni_proto::types::SealedValue =
            decode_canonical(&B64URL.decode(sealed_arr[0].as_str().unwrap()).unwrap()).unwrap();
        let sv1: oni_proto::types::SealedValue =
            decode_canonical(&B64URL.decode(sealed_arr[1].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(
            hpke_open_value(&kem_sk, &desc_hash, &appr_key_id, &sv0)
                .unwrap()
                .value,
            b"alice"
        );
        assert_eq!(
            hpke_open_value(&kem_sk, &desc_hash, &appr_key_id, &sv1)
                .unwrap()
                .value,
            b"item-b-secret"
        );
    }
}
