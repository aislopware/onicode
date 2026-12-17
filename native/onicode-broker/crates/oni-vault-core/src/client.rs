#![forbid(unsafe_code)]

//! Read-Only Native Bitwarden HTTPS Client (shared across macOS Approver, iOS, and Android).
//! Supports official Bitwarden Cloud (US/EU) and Self-Hosted Bitwarden Enterprise:
//! - Strictly enforces `scope::is_allowed_bitwarden_endpoint()` before every HTTP call.
//! - Supports Master Password + 2FA, Enterprise API Key (`client_credentials`), and Refresh Tokens.
//! - Decrypts Personal + Main Organization vaults, verifies OrgKey commitments & duplicate-EncString
//!   mix-and-match attacks, and emits separate `MaintVaultKeyring` (`K_maint`) and `ScopeKeyring` (`K_scope`).

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use oni_proto::types::{FieldKind, SecretTier};
use rand::{TryRng as _, rngs::SysRng};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{
    VaultError, VaultResult,
    bitwarden::{
        KdfConfig, SymmetricKey64, ciphertext_hash, compute_master_password_hash,
        decrypt_enc_string, decrypt_enc_string_utf8, derive_master_key_with_policy,
        stretch_master_key, unwrap_org_key_rsa_verified, unwrap_symmetric_key,
    },
    scope::{
        CollectionScope, EffectivePolicyInput, ItemPin, MaintVaultKeyring, ScopeFieldMeta,
        ScopeKeyring, ScopeKeyringEntry, StickyFlags, compute_effective_policy,
        detect_duplicate_enc_strings, extract_clean_hostname, is_allowed_bitwarden_endpoint,
        key_commitment, validate_env_var_name, verify_key_commitment,
    },
};

const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HTTP_GLOBAL_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_SYNC_RESPONSE_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB

/// Bitwarden client identification headers expected by official Bitwarden Cloud/Enterprise
/// (`ClientVersionValidator`, `SyncController`) and Vaultwarden.
///
/// `BITWARDEN_CLIENT_VERSION` is pinned to `2025.10.0`:
/// - Satisfies mandatory `Bitwarden-Client-Version` presence on `/identity/connect/token`
///   (enforced by Bitwarden Server 2026.4+ and Vaultwarden).
/// - Satisfies `SSHKeyCipherMinimumVersion` (`2024.12.0`) and `DenyLegacyUserMinimumVersion`
///   (`2025.6.0`) so `/api/sync` includes SSH key ciphers.
/// - Remains below `MinimumClientVersionForV2Encryption` across both Bitwarden Server 2026.4-2026.10
///   (`2025.11.0`) and 2026.11+ / Vaultwarden (`2026.10.1`) until `oni-vault-core` implements
///   V2 COSE (`EncryptionType.CoseEncrypt0B64`) private-key unwrapping.
const BITWARDEN_CLIENT_NAME: &str = "cli";
const BITWARDEN_CLIENT_VERSION: &str = "2025.10.0";
/// `DeviceType::SDK` (`21`) in Bitwarden's `DeviceType` enum, sent in both the `Device-Type`
/// HTTP header and `deviceType` token form field.
const BITWARDEN_DEVICE_TYPE: &str = "21";
const BITWARDEN_USER_AGENT: &str = concat!("Onicode-Vault-Core/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct TwoFactorAuth {
    #[zeroize(skip)]
    pub provider: u8,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize, Zeroize, ZeroizeOnDrop)]
pub enum BitwardenAuthMethod {
    Password {
        #[zeroize(skip)]
        email: String,
        master_password: String,
        two_factor: Option<TwoFactorAuth>,
    },
    ApiKey {
        #[zeroize(skip)]
        #[serde(default)]
        email: Option<String>,
        #[zeroize(skip)]
        client_id: String,
        client_secret: String,
        master_password: String,
    },
    RefreshToken {
        #[zeroize(skip)]
        email: String,
        refresh_token: String,
    },
}

#[derive(Clone)]
pub struct BitwardenSyncRequest {
    pub server_url: String,
    pub device_identifier: String,
    pub device_name: String,
    pub auth: BitwardenAuthMethod,
    pub existing_maint_keyring: Option<MaintVaultKeyring>,
    pub existing_scope_keyring: Option<ScopeKeyring>,
    pub collection_pins: BTreeMap<String, CollectionScope>,
    pub item_pins: BTreeMap<String, ItemPin>,
    /// Optional custom PEM CA bundle for self-hosted enterprise Bitwarden servers.
    pub extra_ca_pem: Option<String>,
    /// Test-only escape hatch allowing `http://127.0.0.1` loopback mock servers.
    pub allow_loopback_http: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogFieldSummary {
    pub name: String,
    pub secret: bool,
    pub kind: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItemSummary {
    pub item_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_name: Option<String>,
    pub tier: String,
    pub hosts: Vec<String>,
    pub fields: Vec<CatalogFieldSummary>,
    pub pinned: bool,
    pub changed_since_pin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultOrgSummary {
    pub org_id: String,
    pub name: String,
    pub key_commit_hex: String,
    pub collections: Vec<VaultCollectionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCollectionSummary {
    pub collection_id: String,
    pub org_id: String,
    pub name: String,
    pub hide_passwords: bool,
}

pub struct BitwardenSyncOutput {
    pub account_email: String,
    pub maint_keyring: MaintVaultKeyring,
    pub scope_keyring: ScopeKeyring,
    pub catalog_items: Vec<CatalogItemSummary>,
    pub organizations: Vec<VaultOrgSummary>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone)]
struct BitwardenEndpoints {
    identity_base: String,
    api_base: String,
}

fn resolve_endpoints(
    server_url: &str,
    allow_loopback_http: bool,
) -> VaultResult<BitwardenEndpoints> {
    let trimmed = server_url.trim().trim_end_matches('/');
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme)
        .map_err(|e| VaultError::Network(format!("invalid Bitwarden server URL: {e}")))?;

    let host = parsed
        .host_str()
        .ok_or_else(|| VaultError::Network("Bitwarden URL missing host".into()))?
        .to_ascii_lowercase();

    match parsed.scheme() {
        "https" => {}
        "http" if allow_loopback_http && (host == "127.0.0.1" || host == "localhost") => {}
        other => {
            return Err(VaultError::Network(format!(
                "refusing insecure scheme '{other}' for Bitwarden server (https required)"
            )));
        }
    }

    if host == "vault.bitwarden.com" || host == "bitwarden.com" {
        return Ok(BitwardenEndpoints {
            identity_base: "https://identity.bitwarden.com".into(),
            api_base: "https://api.bitwarden.com".into(),
        });
    }
    if host == "vault.bitwarden.eu" || host == "bitwarden.eu" {
        return Ok(BitwardenEndpoints {
            identity_base: "https://identity.bitwarden.eu".into(),
            api_base: "https://api.bitwarden.eu".into(),
        });
    }

    let origin = parsed.origin().ascii_serialization();
    Ok(BitwardenEndpoints {
        identity_base: format!("{origin}/identity"),
        api_base: format!("{origin}/api"),
    })
}

fn build_http_agent_with_os_paths(
    extra_ca_pem: Option<&str>,
    os_cert_paths: &[&str],
) -> VaultResult<ureq::Agent> {
    let mut custom_ders: Vec<ureq::tls::Certificate<'static>> = Vec::new();
    let trimmed_extra = extra_ca_pem.map(str::trim).filter(|s| !s.is_empty());

    for path in os_cert_paths {
        if let Ok(bytes) = std::fs::read(path) {
            for cert in CertificateDer::pem_slice_iter(&bytes).flatten() {
                custom_ders.push(ureq::tls::Certificate::from_der(cert.as_ref()).to_owned());
            }
            if !custom_ders.is_empty() {
                break;
            }
        }
    }

    if let Some(pem) = trimmed_extra {
        let mut parsed_extra = 0usize;
        for cert in CertificateDer::pem_slice_iter(pem.as_bytes()).flatten() {
            custom_ders.push(ureq::tls::Certificate::from_der(cert.as_ref()).to_owned());
            parsed_extra += 1;
        }
        if parsed_extra == 0 {
            return Err(VaultError::Network(
                "extra_ca_pem did not contain any valid PEM certificates".into(),
            ));
        }
    }

    let root_certs = if trimmed_extra.is_some() || !custom_ders.is_empty() {
        ureq::tls::RootCerts::new_with_certs(&custom_ders)
    } else {
        // Backed by `ureq`'s `rustls-webpki-roots` feature (never panics on iOS/Android).
        ureq::tls::RootCerts::WebPki
    };

    #[allow(deprecated)]
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .root_certs(root_certs)
        .build();

    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(HTTP_CONNECT_TIMEOUT))
        .timeout_global(Some(HTTP_GLOBAL_TIMEOUT))
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(BITWARDEN_USER_AGENT)
        .tls_config(tls)
        .build();

    Ok(ureq::Agent::new_with_config(config))
}

fn apply_bitwarden_headers<B>(req: ureq::RequestBuilder<B>) -> ureq::RequestBuilder<B> {
    req.header("Bitwarden-Client-Name", BITWARDEN_CLIENT_NAME)
        .header("Bitwarden-Client-Version", BITWARDEN_CLIENT_VERSION)
        .header("Device-Type", BITWARDEN_DEVICE_TYPE)
}

fn build_http_agent(extra_ca_pem: Option<&str>) -> VaultResult<ureq::Agent> {
    build_http_agent_with_os_paths(
        extra_ca_pem,
        &[
            "/etc/ssl/cert.pem",
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
        ],
    )
}

fn check_allowed_url(method: &str, full_url: &str) -> VaultResult<()> {
    let parsed = Url::parse(full_url)
        .map_err(|e| VaultError::Network(format!("bad Bitwarden endpoint URL: {e}")))?;
    if !is_allowed_bitwarden_endpoint(method, parsed.path()) {
        return Err(VaultError::ScopeViolation(format!(
            "blocked disallowed Bitwarden endpoint: {method} {}",
            parsed.path()
        )));
    }
    Ok(())
}

type KdfParts = (u8, u32, Option<u32>, Option<u32>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreloginKdfSettings {
    #[serde(alias = "KdfType", alias = "kdf", alias = "Kdf", default)]
    kdf_type: Option<u8>,
    #[serde(
        alias = "Iterations",
        alias = "kdfIterations",
        alias = "KdfIterations",
        default
    )]
    iterations: Option<u32>,
    #[serde(alias = "Memory", alias = "kdfMemory", alias = "KdfMemory", default)]
    memory: Option<u32>,
    #[serde(
        alias = "Parallelism",
        alias = "kdfParallelism",
        alias = "KdfParallelism",
        default
    )]
    parallelism: Option<u32>,
}

impl PreloginKdfSettings {
    fn as_complete_parts(&self) -> Option<KdfParts> {
        let kdf_type = self.kdf_type?;
        let iterations = self.iterations?;
        if kdf_type == 1 && (self.memory.is_none() || self.parallelism.is_none()) {
            return None;
        }
        Some((kdf_type, iterations, self.memory, self.parallelism))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MasterPasswordUnlockPayload {
    #[serde(alias = "Salt", default)]
    salt: Option<String>,
    #[serde(alias = "Kdf", default)]
    kdf: Option<PreloginKdfSettings>,
    #[serde(alias = "MasterKeyEncryptedUserKey", default)]
    master_key_encrypted_user_key: Option<String>,
    #[serde(alias = "MasterKeyWrappedUserKey", default)]
    master_key_wrapped_user_key: Option<String>,
}

impl MasterPasswordUnlockPayload {
    fn encrypted_user_key(&self) -> Option<&str> {
        non_empty_trimmed(self.master_key_encrypted_user_key.as_deref())
            .or_else(|| non_empty_trimmed(self.master_key_wrapped_user_key.as_deref()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserDecryptionOptionsPayload {
    #[serde(alias = "MasterPasswordUnlock", default)]
    master_password_unlock: Option<MasterPasswordUnlockPayload>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreloginResponse {
    #[serde(alias = "Kdf", default)]
    kdf: u8,
    #[serde(alias = "KdfIterations", default)]
    kdf_iterations: Option<u32>,
    #[serde(alias = "KdfMemory", default)]
    kdf_memory: Option<u32>,
    #[serde(alias = "KdfParallelism", default)]
    kdf_parallelism: Option<u32>,
    #[serde(alias = "Salt", default)]
    salt: Option<String>,
    #[serde(alias = "KdfSettings", default)]
    kdf_settings: Option<PreloginKdfSettings>,
}

struct PreloginParams {
    kdf_type: u8,
    kdf_iterations: u32,
    kdf_memory: Option<u32>,
    kdf_parallelism: Option<u32>,
    /// Explicit Bitwarden account salt (if server returned one distinct from email).
    salt: Option<String>,
}

fn default_pbkdf2_iter() -> u32 {
    600_000
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    #[serde(alias = "Key")]
    key: Option<String>,
    #[serde(alias = "Kdf")]
    kdf: Option<u8>,
    #[serde(alias = "KdfIterations", alias = "kdfIterations")]
    kdf_iterations: Option<u32>,
    #[serde(alias = "KdfMemory", alias = "kdfMemory")]
    kdf_memory: Option<u32>,
    #[serde(alias = "KdfParallelism", alias = "kdfParallelism")]
    kdf_parallelism: Option<u32>,
    #[serde(
        alias = "UserDecryptionOptions",
        alias = "userDecryptionOptions",
        default
    )]
    user_decryption_options: Option<UserDecryptionOptionsPayload>,
    #[serde(alias = "TwoFactorProviders")]
    two_factor_providers: Option<Vec<serde_json::Value>>,
    #[serde(alias = "TwoFactorProviders2")]
    two_factor_providers2: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(alias = "ErrorModel", alias = "errorModel")]
    error_model: Option<serde_json::Value>,
    #[serde(alias = "Message")]
    message: Option<String>,
    error_description: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPayload {
    #[serde(alias = "Profile")]
    profile: SyncProfile,
    #[serde(alias = "UserDecryption", default)]
    user_decryption: Option<UserDecryptionOptionsPayload>,
    #[serde(alias = "Folders", default)]
    folders: Vec<SyncFolder>,
    #[serde(alias = "Collections", default)]
    collections: Vec<SyncCollection>,
    #[serde(alias = "Ciphers", default)]
    ciphers: Vec<SyncCipher>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPublicKeyEncryptionKeyPair {
    #[serde(alias = "WrappedPrivateKey", default)]
    wrapped_private_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncAccountKeys {
    #[serde(alias = "PublicKeyEncryptionKeyPair", default)]
    public_key_encryption_key_pair: Option<SyncPublicKeyEncryptionKeyPair>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncProfile {
    #[serde(alias = "Email", default)]
    email: Option<String>,
    #[serde(alias = "Key")]
    key: Option<String>,
    #[serde(alias = "PrivateKey")]
    private_key: Option<String>,
    #[serde(alias = "AccountKeys", default)]
    account_keys: Option<SyncAccountKeys>,
    #[serde(alias = "Organizations", default)]
    organizations: Vec<SyncOrganization>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncOrganization {
    #[serde(alias = "Id")]
    id: String,
    #[serde(alias = "Name", default)]
    name: String,
    #[serde(alias = "Key")]
    key: Option<String>,
    #[serde(alias = "Enabled", default = "default_true")]
    enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncFolder {
    #[serde(alias = "Id")]
    id: String,
    #[serde(alias = "Name")]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncCollection {
    #[serde(alias = "Id")]
    id: String,
    #[serde(alias = "OrganizationId")]
    organization_id: String,
    #[serde(alias = "Name")]
    name: Option<String>,
    #[serde(alias = "HidePasswords", default)]
    hide_passwords: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncCipher {
    #[serde(alias = "Id")]
    id: String,
    #[serde(alias = "OrganizationId")]
    organization_id: Option<String>,
    #[serde(alias = "FolderId")]
    folder_id: Option<String>,
    #[serde(alias = "Name")]
    name: Option<String>,
    #[serde(alias = "Key")]
    key: Option<String>,
    #[serde(alias = "Reprompt", default)]
    reprompt: u8,
    #[serde(alias = "DeletedDate")]
    deleted_date: Option<String>,
    #[serde(alias = "CollectionIds", default)]
    collection_ids: Vec<String>,
    #[serde(alias = "Login")]
    login: Option<SyncLogin>,
    #[serde(alias = "SshKey")]
    ssh_key: Option<SyncSshKey>,
    #[serde(alias = "Fields", default)]
    fields: Option<Vec<SyncField>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncLogin {
    #[serde(alias = "Username")]
    username: Option<String>,
    #[serde(alias = "Password")]
    password: Option<String>,
    #[serde(alias = "Totp")]
    totp: Option<String>,
    #[serde(alias = "Uris", default)]
    uris: Option<Vec<SyncUri>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncUri {
    #[serde(alias = "Uri")]
    uri: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncSshKey {
    #[serde(alias = "PrivateKey")]
    private_key: Option<String>,
    #[serde(alias = "PublicKey")]
    public_key: Option<String>,
    #[serde(alias = "KeyFingerprint")]
    key_fingerprint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncField {
    #[serde(alias = "Name")]
    name: Option<String>,
    #[serde(alias = "Value")]
    value: Option<String>,
    #[serde(rename = "type", alias = "Type", default)]
    field_type: u8,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn kdf_from_parts(
    kdf_type: u8,
    iterations: u32,
    memory_mib: Option<u32>,
    parallelism: Option<u32>,
) -> VaultResult<KdfConfig> {
    match kdf_type {
        0 => Ok(KdfConfig::Pbkdf2Sha256 { iterations }),
        1 => Ok(KdfConfig::Argon2id {
            iterations,
            memory_mib: memory_mib.unwrap_or(64),
            parallelism: parallelism.unwrap_or(4),
        }),
        other => Err(VaultError::MalformedCipher(format!(
            "unsupported Bitwarden kdf type {other}"
        ))),
    }
}

fn fetch_prelogin(
    agent: &ureq::Agent,
    endpoints: &BitwardenEndpoints,
    email: &str,
) -> VaultResult<PreloginParams> {
    let url = format!("{}/accounts/prelogin", endpoints.identity_base);
    check_allowed_url("POST", &url)?;
    let body = serde_json::json!({ "email": email.trim().to_lowercase() }).to_string();
    let mut resp = apply_bitwarden_headers(agent.post(&url))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .send(body.as_bytes())
        .map_err(|e| VaultError::Network(format!("prelogin failed: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_string()
        .map_err(|e| VaultError::Network(format!("prelogin read: {e}")))?;
    if !(200..300).contains(&status) {
        return Err(VaultError::AuthFailed(format!(
            "prelogin returned HTTP {status}"
        )));
    }
    let parsed: PreloginResponse = serde_json::from_str(&text)
        .map_err(|e| VaultError::Network(format!("prelogin json: {e}")))?;
    let (kdf_type, kdf_iterations_opt, kdf_memory, kdf_parallelism) =
        if let Some(ref settings) = parsed.kdf_settings {
            if let Some((t, it, mem, par)) = settings.as_complete_parts() {
                (t, Some(it), mem, par)
            } else if settings.kdf_type == Some(1) {
                let merged_iter = settings.iterations.or(parsed.kdf_iterations);
                let merged_mem = settings.memory.or(parsed.kdf_memory);
                let merged_par = settings.parallelism.or(parsed.kdf_parallelism);
                (1, merged_iter, merged_mem, merged_par)
            } else {
                (
                    parsed.kdf,
                    parsed.kdf_iterations,
                    parsed.kdf_memory,
                    parsed.kdf_parallelism,
                )
            }
        } else {
            (
                parsed.kdf,
                parsed.kdf_iterations,
                parsed.kdf_memory,
                parsed.kdf_parallelism,
            )
        };
    if kdf_type == 1
        && (kdf_iterations_opt.is_none() || kdf_memory.is_none() || kdf_parallelism.is_none())
    {
        return Err(VaultError::Network(
            "Bitwarden prelogin returned incomplete Argon2id KDF metadata".into(),
        ));
    }
    let kdf_iterations = kdf_iterations_opt.unwrap_or_else(default_pbkdf2_iter);
    let salt = parsed.salt.filter(|s| !s.is_empty());
    Ok(PreloginParams {
        kdf_type,
        kdf_iterations,
        kdf_memory,
        kdf_parallelism,
        salt,
    })
}

fn non_empty_trimmed(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn extract_jwt_email(access_token: &str) -> Option<String> {
    let payload_b64 = access_token.split('.').nth(1)?;
    let decoded = B64URL
        .decode(payload_b64)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload_b64))
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    claims
        .get("email")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
}

fn check_existing_server_match(
    existing: &MaintVaultKeyring,
    endpoints: &BitwardenEndpoints,
    allow_loopback_http: bool,
) -> VaultResult<()> {
    let existing_ep = resolve_endpoints(&existing.server_url, allow_loopback_http)?;
    if existing_ep.identity_base != endpoints.identity_base
        || existing_ep.api_base != endpoints.api_base
    {
        return Err(VaultError::AccountMismatch(
            "Bitwarden server URL does not match existing sealed maintenance keyring".into(),
        ));
    }
    Ok(())
}

fn check_kdf_downgrade(existing: &MaintVaultKeyring, kdf_parts: KdfParts) -> VaultResult<()> {
    let (kdf_type, kdf_iter, kdf_mem, kdf_par) = kdf_parts;
    if existing.kdf_type == 1 && kdf_type == 0 {
        return Err(VaultError::KdfDowngrade(
            "Bitwarden server attempted KDF downgrade from Argon2id to PBKDF2".into(),
        ));
    }
    if existing.kdf_type == kdf_type && kdf_iter < existing.kdf_iterations {
        return Err(VaultError::KdfDowngrade(format!(
            "Bitwarden server attempted KDF iteration downgrade ({kdf_iter} < {})",
            existing.kdf_iterations
        )));
    }
    if existing.kdf_type == 1 && kdf_type == 1 {
        let prev_mem = existing.kdf_memory_mib.unwrap_or(64);
        let next_mem = kdf_mem.unwrap_or(64);
        if next_mem < prev_mem {
            return Err(VaultError::KdfDowngrade(format!(
                "Bitwarden server attempted Argon2id memory downgrade ({next_mem} MiB < {prev_mem} MiB)"
            )));
        }
        let prev_par = existing.kdf_parallelism.unwrap_or(4);
        let next_par = kdf_par.unwrap_or(4);
        if next_par < prev_par {
            return Err(VaultError::KdfDowngrade(format!(
                "Bitwarden server attempted Argon2id parallelism downgrade ({next_par} < {prev_par})"
            )));
        }
    }
    Ok(())
}

fn exchange_token(
    agent: &ureq::Agent,
    endpoints: &BitwardenEndpoints,
    email: Option<&str>,
    form: &[(&str, &str)],
) -> VaultResult<TokenResponse> {
    let url = format!("{}/connect/token", endpoints.identity_base);
    check_allowed_url("POST", &url)?;
    let mut req_builder =
        apply_bitwarden_headers(agent.post(&url)).header("Accept", "application/json");
    if let Some(em) = non_empty_trimmed(email) {
        let auth_email = B64URL.encode(em.to_lowercase().as_bytes());
        req_builder = req_builder.header("Auth-Email", &auth_email);
    }
    let mut resp = req_builder
        .send_form(form.iter().copied())
        .map_err(|e| VaultError::Network(format!("token request failed: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .with_config()
        .limit(2 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| VaultError::Network(format!("token read: {e}")))?;
    let parsed: TokenResponse = match serde_json::from_str(&text) {
        Ok(p) => p,
        Err(_) if !(200..300).contains(&status) => {
            return Err(VaultError::Network(format!(
                "Bitwarden token endpoint returned non-JSON HTTP {status}"
            )));
        }
        Err(e) => {
            return Err(VaultError::Network(format!(
                "token json (HTTP {status}): {e}"
            )));
        }
    };
    if let Some(ref map) = parsed.two_factor_providers2 {
        let providers: Vec<u8> = map.keys().filter_map(|k| k.parse::<u8>().ok()).collect();
        if !providers.is_empty() {
            return Err(VaultError::TwoFactorRequired { providers });
        }
    }
    if let Some(ref list) = parsed.two_factor_providers {
        let providers: Vec<u8> = list
            .iter()
            .filter_map(|v| {
                v.as_u64()
                    .map(|n| n as u8)
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u8>().ok()))
            })
            .collect();
        if !providers.is_empty() {
            return Err(VaultError::TwoFactorRequired { providers });
        }
    }
    if !(200..300).contains(&status) || parsed.access_token.is_none() {
        let detail = parsed
            .error_description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                parsed
                    .error_model
                    .as_ref()
                    .and_then(|v| v.get("Message").or_else(|| v.get("message")))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                parsed
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                parsed
                    .error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_owned)
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(VaultError::AuthFailed(format!(
            "Bitwarden token exchange failed: {detail}"
        )));
    }
    Ok(parsed)
}

/// Authenticate (or refresh) against Bitwarden Cloud or Self-Hosted Enterprise, execute read-only
/// `GET /api/sync?excludeDomains=true`, verify Main-Org key commitments & duplicate-EncString
/// invariants, and produce separate `MaintVaultKeyring` (`K_maint`) + `ScopeKeyring` (`K_scope`)
/// + metadata-only catalog snapshot.
pub fn sync_bitwarden_vault(req: &BitwardenSyncRequest) -> VaultResult<BitwardenSyncOutput> {
    let endpoints = resolve_endpoints(&req.server_url, req.allow_loopback_http)?;
    let agent = build_http_agent(req.extra_ca_pem.as_deref())?;
    let mut warnings = Vec::new();
    let now = now_unix_secs();

    enum AuthSession {
        Password {
            caller_email: String,
            master_password: Zeroizing<String>,
            pre_kdf_parts: KdfParts,
            pre_kdf_salt: String,
            pre_master_key: Zeroizing<[u8; 32]>,
            pre_kdf_warning: Option<String>,
            tok_key: Option<String>,
            tok_mpu: Option<MasterPasswordUnlockPayload>,
        },
        ApiKey {
            caller_email: Option<String>,
            master_password: Zeroizing<String>,
            tok_kdf_parts: Option<KdfParts>,
            tok_key: Option<String>,
            tok_mpu: Option<MasterPasswordUnlockPayload>,
        },
        RefreshToken {
            email: String,
            kdf_parts: KdfParts,
        },
    }

    let (access_token, refresh_token, expires_at, auth_session) = match &req.auth {
        BitwardenAuthMethod::Password {
            email,
            master_password,
            two_factor,
        } => {
            let normalized_email = email.trim().to_lowercase();
            if let Some(existing) = req.existing_maint_keyring.as_ref() {
                check_existing_server_match(existing, &endpoints, req.allow_loopback_http)?;
                if !existing.email.is_empty()
                    && !existing.email.eq_ignore_ascii_case(&normalized_email)
                {
                    return Err(VaultError::AccountMismatch(
                        "Bitwarden login email does not match existing sealed maintenance keyring"
                            .into(),
                    ));
                }
            }
            let pre = fetch_prelogin(&agent, &endpoints, email)?;
            let pre_kdf_parts: KdfParts = (
                pre.kdf_type,
                pre.kdf_iterations,
                pre.kdf_memory,
                pre.kdf_parallelism,
            );
            if let Some(existing) = req.existing_maint_keyring.as_ref() {
                check_kdf_downgrade(existing, pre_kdf_parts)?;
            }
            let kdf = kdf_from_parts(
                pre_kdf_parts.0,
                pre_kdf_parts.1,
                pre_kdf_parts.2,
                pre_kdf_parts.3,
            )?;
            let pre_kdf_salt = pre
                .salt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(normalized_email.as_str())
                .to_owned();
            let (mk, pre_kdf_warning) =
                derive_master_key_with_policy(master_password, &pre_kdf_salt, kdf)?;
            let pw_hash = compute_master_password_hash(&mk, master_password);
            let mut form: Vec<(&str, String)> = vec![
                ("grant_type", "password".into()),
                ("username", normalized_email.clone()),
                ("password", pw_hash.to_string()),
                ("scope", "api offline_access".into()),
                ("client_id", BITWARDEN_CLIENT_NAME.into()),
                ("deviceType", BITWARDEN_DEVICE_TYPE.into()),
                ("deviceIdentifier", req.device_identifier.clone()),
                ("deviceName", req.device_name.clone()),
            ];
            if let Some(tf) = two_factor {
                form.push(("twoFactorToken", tf.token.clone()));
                form.push(("twoFactorProvider", tf.provider.to_string()));
                form.push(("twoFactorRemember", "0".into()));
            }
            let refs: Vec<(&str, &str)> = form.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let tok = exchange_token(&agent, &endpoints, Some(email), &refs)?;
            let access = tok.access_token.unwrap_or_default();
            let exp = now.saturating_add(tok.expires_in.unwrap_or(3600));
            (
                access,
                tok.refresh_token,
                exp,
                AuthSession::Password {
                    caller_email: normalized_email,
                    master_password: Zeroizing::new(master_password.clone()),
                    pre_kdf_parts,
                    pre_kdf_salt,
                    pre_master_key: mk,
                    pre_kdf_warning,
                    tok_key: tok.key,
                    tok_mpu: tok
                        .user_decryption_options
                        .and_then(|u| u.master_password_unlock),
                },
            )
        }
        BitwardenAuthMethod::ApiKey {
            email,
            client_id,
            client_secret,
            master_password,
        } => {
            if let Some(existing) = req.existing_maint_keyring.as_ref() {
                check_existing_server_match(existing, &endpoints, req.allow_loopback_http)?;
            }
            let trimmed_id = client_id.trim();
            let trimmed_secret = client_secret.trim();
            let form = [
                ("grant_type", "client_credentials"),
                ("client_id", trimmed_id),
                ("client_secret", trimmed_secret),
                ("scope", "api"),
                ("deviceType", BITWARDEN_DEVICE_TYPE),
                ("deviceIdentifier", req.device_identifier.as_str()),
                ("deviceName", req.device_name.as_str()),
            ];
            // Bitwarden API key login identifies the account via `client_id` + `client_secret`
            // without sending `Auth-Email`; authoritative KDF params, salt, and account email are
            // resolved from the authenticated token + `/api/sync` payloads below.
            let tok = exchange_token(&agent, &endpoints, None, &form)?;
            let access = tok.access_token.unwrap_or_default();
            let exp = now.saturating_add(tok.expires_in.unwrap_or(3600));
            let tok_kdf_parts = match (tok.kdf, tok.kdf_iterations) {
                (Some(0), Some(iter)) => Some((0, iter, tok.kdf_memory, tok.kdf_parallelism)),
                (Some(1), Some(iter))
                    if tok.kdf_memory.is_some() && tok.kdf_parallelism.is_some() =>
                {
                    Some((1, iter, tok.kdf_memory, tok.kdf_parallelism))
                }
                _ => None,
            };
            (
                access,
                tok.refresh_token,
                exp,
                AuthSession::ApiKey {
                    caller_email: non_empty_trimmed(email.as_deref()).map(str::to_lowercase),
                    master_password: Zeroizing::new(master_password.clone()),
                    tok_kdf_parts,
                    tok_key: tok.key,
                    tok_mpu: tok
                        .user_decryption_options
                        .and_then(|u| u.master_password_unlock),
                },
            )
        }
        BitwardenAuthMethod::RefreshToken {
            email,
            refresh_token,
        } => {
            let existing = req.existing_maint_keyring.as_ref().ok_or_else(|| {
                VaultError::AuthFailed(
                    "refresh token sync requires existing sealed maintenance keyring".into(),
                )
            })?;
            if !existing.email.eq_ignore_ascii_case(email.trim()) {
                return Err(VaultError::ScopeViolation(
                    "refresh token email does not match sealed maintenance keyring".into(),
                ));
            }
            let existing_ep = resolve_endpoints(&existing.server_url, req.allow_loopback_http)?;
            if existing_ep.identity_base != endpoints.identity_base
                || existing_ep.api_base != endpoints.api_base
            {
                return Err(VaultError::ScopeViolation(
                    "refresh token server_url does not match sealed maintenance keyring".into(),
                ));
            }
            let form = [
                ("grant_type", "refresh_token"),
                ("client_id", BITWARDEN_CLIENT_NAME),
                ("refresh_token", refresh_token.as_str()),
            ];
            let tok = exchange_token(&agent, &endpoints, Some(email), &form)?;
            let access = tok.access_token.unwrap_or_default();
            let exp = now.saturating_add(tok.expires_in.unwrap_or(3600));
            (
                access,
                tok.refresh_token.or_else(|| Some(refresh_token.clone())),
                exp,
                AuthSession::RefreshToken {
                    email: email.trim().to_lowercase(),
                    kdf_parts: (
                        existing.kdf_type,
                        existing.kdf_iterations,
                        existing.kdf_memory_mib,
                        existing.kdf_parallelism,
                    ),
                },
            )
        }
    };

    // Execute strictly read-only GET /api/sync?excludeDomains=true
    let sync_url = format!("{}/sync?excludeDomains=true", endpoints.api_base);
    check_allowed_url("GET", &sync_url)?;
    let mut sync_resp = apply_bitwarden_headers(agent.get(&sync_url))
        .header("Authorization", &format!("Bearer {access_token}"))
        .header("Accept", "application/json")
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .call()
        .map_err(|e| VaultError::Network(format!("vault sync failed: {e}")))?;
    let status = sync_resp.status().as_u16();
    let sync_text = sync_resp
        .body_mut()
        .with_config()
        .limit(MAX_SYNC_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|e| VaultError::Network(format!("vault sync read: {e}")))?;
    if !(200..300).contains(&status) {
        return Err(VaultError::AuthFailed(format!(
            "Bitwarden /api/sync returned HTTP {status}"
        )));
    }
    let sync: SyncPayload = serde_json::from_str(&sync_text)
        .map_err(|e| VaultError::Network(format!("vault sync json: {e}")))?;

    let sync_mpu = sync
        .user_decryption
        .as_ref()
        .and_then(|u| u.master_password_unlock.as_ref());
    let profile_email = non_empty_trimmed(sync.profile.email.as_deref()).map(str::to_lowercase);

    // Resolve authoritative account email, KDF parameters, and unwrap/reuse UserKey strictly in Rust.
    let (email, kdf_parts, user_key) = match auth_session {
        AuthSession::Password {
            caller_email,
            master_password,
            pre_kdf_parts,
            pre_kdf_salt,
            pre_master_key,
            pre_kdf_warning,
            tok_key,
            tok_mpu,
        } => {
            if let Some(ref pe) = profile_email
                && !pe.eq_ignore_ascii_case(&caller_email)
            {
                return Err(VaultError::ScopeViolation(
                    "Bitwarden profile email does not match login email".into(),
                ));
            }
            let auth_kdf_parts = sync_mpu
                .and_then(|m| m.kdf.as_ref())
                .and_then(PreloginKdfSettings::as_complete_parts)
                .or_else(|| {
                    tok_mpu
                        .as_ref()
                        .and_then(|m| m.kdf.as_ref())
                        .and_then(PreloginKdfSettings::as_complete_parts)
                })
                .unwrap_or(pre_kdf_parts);
            let auth_salt = non_empty_trimmed(sync_mpu.and_then(|m| m.salt.as_deref()))
                .or_else(|| non_empty_trimmed(tok_mpu.as_ref().and_then(|m| m.salt.as_deref())))
                .unwrap_or(pre_kdf_salt.as_str());
            let (mk, final_warning) = if auth_kdf_parts != pre_kdf_parts
                || !auth_salt.eq_ignore_ascii_case(&pre_kdf_salt)
            {
                if let Some(existing) = req.existing_maint_keyring.as_ref() {
                    check_kdf_downgrade(existing, auth_kdf_parts)?;
                }
                let kdf = kdf_from_parts(
                    auth_kdf_parts.0,
                    auth_kdf_parts.1,
                    auth_kdf_parts.2,
                    auth_kdf_parts.3,
                )?;
                derive_master_key_with_policy(&master_password, auth_salt, kdf)?
            } else {
                (pre_master_key, pre_kdf_warning)
            };
            if let Some(w) = final_warning {
                warnings.push(w);
            }
            let protected_key = sync_mpu
                .and_then(MasterPasswordUnlockPayload::encrypted_user_key)
                .or_else(|| {
                    tok_mpu
                        .as_ref()
                        .and_then(MasterPasswordUnlockPayload::encrypted_user_key)
                })
                .or_else(|| non_empty_trimmed(sync.profile.key.as_deref()))
                .or_else(|| non_empty_trimmed(tok_key.as_deref()))
                .ok_or_else(|| VaultError::MalformedCipher("missing profile.key in sync".into()))?;
            let stretched = stretch_master_key(&mk)?;
            let uk = unwrap_symmetric_key(protected_key, &stretched).map_err(|err| match err {
                VaultError::MacMismatch => VaultError::AuthFailed(
                    "Master password could not decrypt your Bitwarden UserKey (HMAC verification failed). Verify your master password and try again."
                        .into(),
                ),
                other => other,
            })?;
            if let Some(existing) = req.existing_maint_keyring.as_ref()
                && existing.email.is_empty()
            {
                let same_user_key = existing.user_key_64.len() == 64
                    && bool::from(
                        uk.to_bytes()
                            .as_slice()
                            .ct_eq(existing.user_key_64.as_slice()),
                    );
                if !same_user_key {
                    return Err(VaultError::AccountMismatch(
                        "Bitwarden login resolved to a different vault account than the existing sealed keyring"
                            .into(),
                    ));
                }
            }
            (caller_email, auth_kdf_parts, uk)
        }
        AuthSession::ApiKey {
            caller_email,
            master_password,
            tok_kdf_parts,
            tok_key,
            tok_mpu,
        } => {
            let jwt_email = extract_jwt_email(&access_token);
            let mpu_salt = non_empty_trimmed(sync_mpu.and_then(|m| m.salt.as_deref()))
                .or_else(|| non_empty_trimmed(tok_mpu.as_ref().and_then(|m| m.salt.as_deref())));
            let server_email = profile_email.clone().or_else(|| jwt_email.clone());
            let resolved_email = server_email
                .clone()
                .or_else(|| caller_email.clone())
                .unwrap_or_default();

            let existing_email_differs =
                req.existing_maint_keyring.as_ref().is_some_and(|existing| {
                    !existing.email.is_empty()
                        && server_email
                            .as_deref()
                            .is_some_and(|se| !existing.email.eq_ignore_ascii_case(se))
                });
            let defer_kdf_check = existing_email_differs
                || server_email.is_none()
                || req
                    .existing_maint_keyring
                    .as_ref()
                    .is_some_and(|existing| existing.email.is_empty());

            let server_kdf_parts = sync_mpu
                .and_then(|m| m.kdf.as_ref())
                .and_then(PreloginKdfSettings::as_complete_parts)
                .or_else(|| {
                    tok_mpu
                        .as_ref()
                        .and_then(|m| m.kdf.as_ref())
                        .and_then(PreloginKdfSettings::as_complete_parts)
                })
                .or(tok_kdf_parts);

            if let (Some(existing), Some(kp)) =
                (req.existing_maint_keyring.as_ref(), server_kdf_parts)
                && !defer_kdf_check
            {
                check_kdf_downgrade(existing, kp)?;
            }

            let (resolved_kdf_parts, prelogin_salt) = match (server_kdf_parts, mpu_salt) {
                (Some(kp), Some(_)) => (kp, None),
                (Some(kp), None) => {
                    let salt = if !resolved_email.is_empty() {
                        fetch_prelogin(&agent, &endpoints, &resolved_email)
                            .ok()
                            .and_then(|p| p.salt)
                    } else {
                        None
                    };
                    (kp, salt)
                }
                (None, _) => {
                    let prelogin_email = if !resolved_email.is_empty() {
                        resolved_email.as_str()
                    } else {
                        return Err(VaultError::AuthFailed(
                            "Bitwarden API key sync could not determine account email for KDF lookup"
                                .into(),
                        ));
                    };
                    let pre = fetch_prelogin(&agent, &endpoints, prelogin_email)?;
                    (
                        (
                            pre.kdf_type,
                            pre.kdf_iterations,
                            pre.kdf_memory,
                            pre.kdf_parallelism,
                        ),
                        pre.salt,
                    )
                }
            };

            let kdf_salt = mpu_salt
                .or_else(|| non_empty_trimmed(prelogin_salt.as_deref()))
                .or(profile_email.as_deref())
                .or(jwt_email.as_deref())
                .or(caller_email.as_deref())
                .ok_or_else(|| {
                    VaultError::AuthFailed(
                        "Bitwarden API key sync could not determine account KDF salt".into(),
                    )
                })?;

            if let Some(existing) = req.existing_maint_keyring.as_ref()
                && !defer_kdf_check
            {
                check_kdf_downgrade(existing, resolved_kdf_parts)?;
            }
            let kdf = kdf_from_parts(
                resolved_kdf_parts.0,
                resolved_kdf_parts.1,
                resolved_kdf_parts.2,
                resolved_kdf_parts.3,
            )?;
            let (mk, warn) = derive_master_key_with_policy(&master_password, kdf_salt, kdf)?;
            let protected_key = sync_mpu
                .and_then(MasterPasswordUnlockPayload::encrypted_user_key)
                .or_else(|| {
                    tok_mpu
                        .as_ref()
                        .and_then(MasterPasswordUnlockPayload::encrypted_user_key)
                })
                .or_else(|| non_empty_trimmed(sync.profile.key.as_deref()))
                .or_else(|| non_empty_trimmed(tok_key.as_deref()))
                .ok_or_else(|| VaultError::MalformedCipher("missing profile.key in sync".into()))?;
            let stretched = stretch_master_key(&mk)?;
            let uk = unwrap_symmetric_key(protected_key, &stretched).map_err(|err| match err {
                VaultError::MacMismatch => VaultError::AuthFailed(
                    "Master password could not decrypt your Bitwarden UserKey (HMAC verification failed). Verify your master password for this API key account and try again."
                        .into(),
                ),
                other => other,
            })?;

            let persisted_email = if let Some(existing) = req.existing_maint_keyring.as_ref() {
                let same_user_key = existing.user_key_64.len() == 64
                    && bool::from(
                        uk.to_bytes()
                            .as_slice()
                            .ct_eq(existing.user_key_64.as_slice()),
                    );
                if existing.email.is_empty() {
                    if same_user_key {
                        check_kdf_downgrade(existing, resolved_kdf_parts)?;
                        resolved_email
                    } else {
                        return Err(VaultError::AccountMismatch(
                            "Bitwarden API key resolved to a different vault account than the existing sealed keyring; confirm account switch to replace the existing vault"
                                .into(),
                        ));
                    }
                } else if existing_email_differs {
                    if same_user_key {
                        check_kdf_downgrade(existing, resolved_kdf_parts)?;
                        warnings.push(
                            "Bitwarden server reported a different profile email for the existing vault key; kept pinned account email."
                                .into(),
                        );
                        existing.email.clone()
                    } else {
                        return Err(VaultError::AccountMismatch(format!(
                            "Bitwarden API key resolved to a different vault account ({resolved_email}); confirm account switch to replace the existing vault"
                        )));
                    }
                } else if server_email.is_none() {
                    if same_user_key {
                        check_kdf_downgrade(existing, resolved_kdf_parts)?;
                        existing.email.clone()
                    } else {
                        return Err(VaultError::AccountMismatch(
                            "Bitwarden API key sync did not return a server account email and vault key differs from existing sealed keyring"
                                .into(),
                        ));
                    }
                } else {
                    resolved_email
                }
            } else {
                resolved_email
            };

            if let Some(w) = warn {
                warnings.push(w);
            }
            (persisted_email, resolved_kdf_parts, uk)
        }
        AuthSession::RefreshToken { email, kdf_parts } => {
            if let Some(ref pe) = profile_email
                && !pe.eq_ignore_ascii_case(&email)
            {
                return Err(VaultError::ScopeViolation(
                    "refresh token profile email does not match sealed maintenance keyring".into(),
                ));
            }
            let existing = req
                .existing_maint_keyring
                .as_ref()
                .ok_or_else(|| VaultError::AuthFailed("missing existing user key".into()))?;
            let uk = SymmetricKey64::from_bytes(&existing.user_key_64)?;
            (email, kdf_parts, uk)
        }
    };

    // Establish or reuse `pin_key_32` for HMAC commitments of Organization Keys.
    let pin_key_32: [u8; 32] = if let Some(ref existing) = req.existing_maint_keyring {
        existing.pin_key_32
    } else {
        let mut pk = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut pk)
            .map_err(|e| VaultError::DecryptFailed(format!("os rng failed: {e}")))?;
        pk
    };

    let mut org_key_pins = req
        .existing_maint_keyring
        .as_ref()
        .map(|m| m.org_key_pins.clone())
        .unwrap_or_default();
    let mut org_keys: BTreeMap<String, SymmetricKey64> = BTreeMap::new();
    let mut org_names: HashMap<String, String> = HashMap::new();

    // Unwrap RSA PrivateKey once during enrollment/refresh to verify org keys.
    // Supports both legacy `profile.privateKey` and modern `profile.accountKeys.publicKeyEncryptionKeyPair.wrappedPrivateKey`.
    let enc_private_key = non_empty_trimmed(sync.profile.private_key.as_deref()).or_else(|| {
        non_empty_trimmed(
            sync.profile
                .account_keys
                .as_ref()
                .and_then(|ak| ak.public_key_encryption_key_pair.as_ref())
                .and_then(|kp| kp.wrapped_private_key.as_deref()),
        )
    });
    let rsa_pkcs8_opt: Option<Zeroizing<Vec<u8>>> = match enc_private_key {
        Some(enc_pk) => Some(
            decrypt_enc_string(enc_pk, &user_key).map_err(|err| match err {
                VaultError::MacMismatch => VaultError::DecryptFailed(
                    "Bitwarden profile privateKey failed HMAC verification against UserKey".into(),
                ),
                other => other,
            })?,
        ),
        None => None,
    };

    for org in &sync.profile.organizations {
        if !org.enabled {
            continue;
        }
        org_names.insert(org.id.clone(), org.name.clone());
        let Some(ref enc_org_key) = org.key else {
            continue;
        };
        let Some(ref pkcs8) = rsa_pkcs8_opt else {
            continue;
        };
        let unwrapped = unwrap_org_key_rsa_verified(enc_org_key, pkcs8, Some(&user_key.mac_key))
            .map_err(|err| match err {
                VaultError::MacMismatch => VaultError::DecryptFailed(format!(
                    "Bitwarden organization '{}' ({}) key failed HMAC verification",
                    org.name, org.id
                )),
                other => other,
            })?;
        let unwrapped_bytes = unwrapped.to_bytes();
        if let Some(pinned_hex) = org_key_pins.get(&org.id) {
            let expected_vec = hex::decode(pinned_hex)
                .map_err(|_| VaultError::ScopeViolation("corrupt org_key_pin hex".into()))?;
            let expected: [u8; 32] = expected_vec
                .try_into()
                .map_err(|_| VaultError::ScopeViolation("corrupt org_key_pin len".into()))?;
            if !verify_key_commitment(&pin_key_32, unwrapped_bytes.as_slice(), &expected) {
                return Err(VaultError::ScopeViolation(format!(
                    "organization '{}' ({}) key commitment mismatch — possible org-key injection attack",
                    org.name, org.id
                )));
            }
        } else {
            let commit = key_commitment(&pin_key_32, unwrapped_bytes.as_slice());
            if req.existing_maint_keyring.is_some() {
                warnings.push(format!(
                    "Discovered newly joined Bitwarden organization '{}' ({}) — review scope pins before approving org items.",
                    org.name, org.id
                ));
            }
            org_key_pins.insert(org.id.clone(), hex::encode(commit));
        }
        org_keys.insert(org.id.clone(), unwrapped);
    }

    // Decrypt folders & collections.
    let mut folder_names: HashMap<String, String> = HashMap::new();
    for f in &sync.folders {
        if let Some(ref enc_name) = f.name
            && let Ok(name) = decrypt_enc_string_utf8(enc_name, &user_key)
        {
            folder_names.insert(f.id.clone(), name.to_string());
        }
    }

    let mut collections_by_org: BTreeMap<String, Vec<VaultCollectionSummary>> = BTreeMap::new();
    let mut collection_hide_passwords: HashMap<String, bool> = HashMap::new();
    for col in &sync.collections {
        collection_hide_passwords.insert(col.id.clone(), col.hide_passwords);
        let col_name = if let (Some(ok), Some(enc_name)) =
            (org_keys.get(&col.organization_id), col.name.as_deref())
        {
            decrypt_enc_string_utf8(enc_name, ok)
                .map(|s| s.to_string())
                .unwrap_or_else(|_| col.id.clone())
        } else {
            col.id.clone()
        };
        collections_by_org
            .entry(col.organization_id.clone())
            .or_default()
            .push(VaultCollectionSummary {
                collection_id: col.id.clone(),
                org_id: col.organization_id.clone(),
                name: col_name,
                hide_passwords: col.hide_passwords,
            });
    }

    let organizations: Vec<VaultOrgSummary> = sync
        .profile
        .organizations
        .iter()
        .filter(|o| o.enabled && org_key_pins.contains_key(&o.id))
        .map(|o| VaultOrgSummary {
            org_id: o.id.clone(),
            name: o.name.clone(),
            key_commit_hex: org_key_pins.get(&o.id).cloned().unwrap_or_default(),
            collections: collections_by_org.remove(&o.id).unwrap_or_default(),
        })
        .collect();

    // Anti-mix-and-match & anti-decryption-oracle: collect EVERY EncString across folders,
    // collections, and ciphers (including cipher.key, name, login.*, uris, ssh_key.*, AND all
    // custom field names & values) so a malicious server cannot copy a secret ciphertext into any
    // plaintext metadata field!
    let mut all_enc_refs: Vec<(&str, &str)> = Vec::new();
    for folder in &sync.folders {
        if let Some(ref nm) = folder.name {
            all_enc_refs.push((folder.id.as_str(), nm.as_str()));
        }
    }
    for col in &sync.collections {
        if let Some(ref nm) = col.name {
            all_enc_refs.push((col.id.as_str(), nm.as_str()));
        }
    }
    for c in &sync.ciphers {
        if let Some(ref ck) = c.key {
            all_enc_refs.push((c.id.as_str(), ck.as_str()));
        }
        if let Some(ref nm) = c.name {
            all_enc_refs.push((c.id.as_str(), nm.as_str()));
        }
        if let Some(ref login) = c.login {
            if let Some(ref u) = login.username {
                all_enc_refs.push((c.id.as_str(), u.as_str()));
            }
            if let Some(ref pw) = login.password {
                all_enc_refs.push((c.id.as_str(), pw.as_str()));
            }
            if let Some(ref totp) = login.totp {
                all_enc_refs.push((c.id.as_str(), totp.as_str()));
            }
            if let Some(ref uris) = login.uris {
                for u in uris {
                    if let Some(ref uri) = u.uri {
                        all_enc_refs.push((c.id.as_str(), uri.as_str()));
                    }
                }
            }
        }
        if let Some(ref ssh) = c.ssh_key {
            if let Some(ref pk) = ssh.private_key {
                all_enc_refs.push((c.id.as_str(), pk.as_str()));
            }
            if let Some(ref pubk) = ssh.public_key {
                all_enc_refs.push((c.id.as_str(), pubk.as_str()));
            }
        }
        if let Some(ref fields) = c.fields {
            for f in fields {
                if let Some(ref fn_enc) = f.name {
                    all_enc_refs.push((c.id.as_str(), fn_enc.as_str()));
                }
                if let Some(ref v) = f.value {
                    all_enc_refs.push((c.id.as_str(), v.as_str()));
                }
            }
        }
    }
    detect_duplicate_enc_strings(all_enc_refs)?;

    // Merge collection & item pins from request + existing maint keyring, strictly preserving
    // monotonic StickyFlags so a caller pin update can NEVER loosen previously observed flags!
    let mut collection_pins = req
        .existing_maint_keyring
        .as_ref()
        .map(|m| m.collection_pins.clone())
        .unwrap_or_default();
    for (k, v) in &req.collection_pins {
        collection_pins.insert(k.clone(), *v);
    }
    let mut item_pins = req
        .existing_maint_keyring
        .as_ref()
        .map(|m| m.item_pins.clone())
        .unwrap_or_default();
    for (k, v) in &req.item_pins {
        let mut merged = v.clone();
        if let Some(prev) = item_pins.get(k) {
            merged.flags_seen.merge_tighten(&prev.flags_seen);
        }
        item_pins.insert(k.clone(), merged);
    }

    let mut scope_keyring = ScopeKeyring::default();
    let mut catalog_items = Vec::new();

    for c in &sync.ciphers {
        if c.deleted_date.is_some() {
            if let Some(pin) = item_pins.get_mut(&c.id) {
                pin.flags_seen.deleted = true;
            }
            continue;
        }
        let base_key: &SymmetricKey64 = match c.organization_id.as_deref() {
            Some(oid) => match org_keys.get(oid) {
                Some(ok) => ok,
                None => continue,
            },
            None => &user_key,
        };
        // NEVER silently fall back to `base_key` if a non-empty `cipher.key` fails to unwrap!
        let per_item_key: Option<SymmetricKey64> = match c.key.as_deref() {
            Some(enc_ck) if !enc_ck.is_empty() => match unwrap_symmetric_key(enc_ck, base_key) {
                Ok(k) => Some(k),
                Err(_) => {
                    warnings.push(format!(
                        "Skipped cipher {} because its per-item key failed authenticated unwrap",
                        c.id
                    ));
                    continue;
                }
            },
            _ => None,
        };
        let effective_key = per_item_key.as_ref().unwrap_or(base_key);

        let name = match c.name.as_deref() {
            Some(enc_n) => match decrypt_enc_string_utf8(enc_n, effective_key) {
                Ok(n) => n.to_string(),
                Err(_) => continue,
            },
            None => continue,
        };

        let folder_name = c
            .folder_id
            .as_deref()
            .and_then(|fid| folder_names.get(fid))
            .cloned();
        let org_name = c
            .organization_id
            .as_deref()
            .and_then(|oid| org_names.get(oid))
            .cloned();

        let hide_passwords = c
            .collection_ids
            .iter()
            .any(|cid| collection_hide_passwords.get(cid).copied().unwrap_or(false));
        let current_flags = StickyFlags {
            reprompt: c.reprompt != 0,
            hide_passwords,
            deleted: c.deleted_date.is_some(),
            frozen: false,
        };

        let mut field_meta = Vec::new();
        let mut catalog_fields = Vec::new();
        let mut approved_fields: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut ct_hashes: BTreeMap<String, String> = BTreeMap::new();
        let mut suggested_hosts: Vec<String> = Vec::new();
        let mut org_env_tag: Option<String> = None;

        // Helper closure to record a field cleanly without leaking plaintext into catalog.
        // Reject duplicate field names so a coworker custom field cannot overwrite `password`/`totp`.
        let mut add_field = |field_name: String,
                             kind: FieldKind,
                             secret: bool,
                             enc_str: &str,
                             env_hint: Option<String>| {
            if ct_hashes.contains_key(&field_name) {
                return;
            }
            let ct_hex = hex::encode(ciphertext_hash(enc_str));
            ct_hashes.insert(field_name.clone(), ct_hex.clone());
            // When cipher lacks a per-item `cipher.key`, snapshot field bytes inside `ScopeKeyring`
            // (encrypted under `K_scope`) so daily approval never loads `UserKey`/`OrgKey`.
            if per_item_key.is_none()
                && let Ok(pt) = decrypt_enc_string(enc_str, effective_key)
            {
                approved_fields.insert(field_name.clone(), pt.to_vec());
            }
            let safe_env = env_hint
                .filter(|n| validate_env_var_name(n).is_ok())
                .or_else(|| {
                    if validate_env_var_name(&field_name).is_ok() {
                        Some(field_name.clone())
                    } else {
                        None
                    }
                });
            catalog_fields.push(CatalogFieldSummary {
                name: field_name.clone(),
                secret,
                kind: kind as u8,
            });
            field_meta.push(ScopeFieldMeta {
                name: field_name,
                kind: kind as u8,
                secret,
                enc_string: if per_item_key.is_some() {
                    Some(enc_str.to_string())
                } else {
                    None
                },
                ct_hash_hex: ct_hex,
                env_name: safe_env,
            });
        };

        if let Some(ref login) = c.login {
            if let Some(ref u) = login.username
                && !u.is_empty()
            {
                add_field("username".into(), FieldKind::Username, false, u, None);
            }
            if let Some(ref p) = login.password
                && !p.is_empty()
            {
                add_field("password".into(), FieldKind::Password, true, p, None);
            }
            if let Some(ref t) = login.totp
                && !t.is_empty()
            {
                add_field("totp".into(), FieldKind::Totp, true, t, None);
            }
            if let Some(ref uris) = login.uris {
                for u in uris {
                    if let Some(ref enc_u) = u.uri
                        && let Ok(dec_u) = decrypt_enc_string_utf8(enc_u, effective_key)
                        && let Some(host) = extract_clean_hostname(&dec_u, false)
                        && !suggested_hosts.contains(&host)
                    {
                        suggested_hosts.push(host);
                    }
                }
            }
        }

        if let Some(ref ssh) = c.ssh_key
            && let Some(ref pk) = ssh.private_key
            && !pk.is_empty()
        {
            add_field(
                "ssh_private_key".into(),
                FieldKind::SshPrivateKey,
                true,
                pk,
                None,
            );
            let _ = (&ssh.public_key, &ssh.key_fingerprint);
        }

        if let Some(ref fields) = c.fields {
            for f in fields {
                let Some(ref enc_fn) = f.name else { continue };
                let Some(ref enc_fv) = f.value else { continue };
                if enc_fv.is_empty() {
                    continue;
                }
                let Ok(fname) = decrypt_enc_string_utf8(enc_fn, effective_key) else {
                    continue;
                };
                let fname_str = fname.trim().to_string();
                if fname_str.is_empty() {
                    continue;
                }
                let is_hidden = f.field_type == 1;
                if !is_hidden && let Ok(dec_val) = decrypt_enc_string_utf8(enc_fv, effective_key) {
                    let lower = fname_str.to_ascii_lowercase();
                    if lower == "oni:env" {
                        org_env_tag = Some(dec_val.trim().to_string());
                    } else if lower == "oni:hosts" {
                        for part in dec_val.split(',') {
                            if let Some(h) = extract_clean_hostname(part, false)
                                && !suggested_hosts.contains(&h)
                            {
                                suggested_hosts.push(h);
                            }
                        }
                    } else if (lower.ends_with("_url")
                        || lower.ends_with("_host")
                        || lower.ends_with("_endpoint"))
                        && let Some(h) = extract_clean_hostname(&dec_val, false)
                        && !suggested_hosts.contains(&h)
                    {
                        suggested_hosts.push(h);
                    }
                }
                let kind = if is_hidden {
                    FieldKind::Hidden
                } else {
                    FieldKind::Text
                };
                add_field(fname_str, kind, is_hidden, enc_fv, None);
            }
        }

        if field_meta.is_empty() {
            continue;
        }

        if let Some(pin_mut) = item_pins.get_mut(&c.id) {
            pin_mut.flags_seen.merge_tighten(&current_flags);
        }
        let item_pin = item_pins.get(&c.id);
        let prev_entry = req
            .existing_scope_keyring
            .as_ref()
            .and_then(|sk| sk.entries.get(&c.id));

        let item_key_changed = if let Some(pin) = item_pin
            && let Some(ref expected_hex) = pin.item_key_commit_hex
        {
            match hex::decode(expected_hex)
                .ok()
                .and_then(|v| <[u8; 32]>::try_from(v).ok())
            {
                Some(expected_arr) => {
                    let eff_bytes = effective_key.to_bytes();
                    !verify_key_commitment(&pin_key_32, eff_bytes.as_slice(), &expected_arr)
                }
                None => true,
            }
        } else {
            false
        };

        let changed_since_pin = item_key_changed
            || if let Some(pin) = item_pin {
                let pin_modified = pin
                    .field_pins
                    .iter()
                    .any(|fp| ct_hashes.get(&fp.field_ref) != Some(&fp.ct_hash_hex));
                let new_field_added = !pin.field_pins.is_empty()
                    && ct_hashes
                        .keys()
                        .any(|k| !pin.field_pins.iter().any(|fp| &fp.field_ref == k));
                pin_modified || new_field_added
            } else if let Some(prev) = prev_entry {
                prev.ct_hashes.len() != ct_hashes.len()
                    || prev
                        .ct_hashes
                        .iter()
                        .any(|(k, v)| ct_hashes.get(k) != Some(v))
            } else {
                false
            };

        let policy = compute_effective_policy(&EffectivePolicyInput {
            decrypted_name: &name,
            folder_name: folder_name.as_deref(),
            current_collection_ids: &c.collection_ids,
            collection_pins: &collection_pins,
            item_pin,
            current_flags,
            org_env_tag: org_env_tag.as_deref(),
            changed_since_pin,
        });
        if policy.deny_reason.is_some() {
            continue;
        }

        // Respect user-pinned TOFU hosts when pinned; otherwise expose suggested hosts as unpinned hints.
        let hosts = if let Some(pin) = item_pin
            && !pin.host_pins.is_empty()
        {
            pin.host_pins.clone()
        } else {
            suggested_hosts
        };

        let tier_str = match policy.tier {
            SecretTier::TierA => "tier_a",
            SecretTier::TierB => "tier_b",
        };

        let provenance = if c.organization_id.is_some() {
            1u8
        } else {
            0u8
        };
        let pinned = item_pin.is_some();

        scope_keyring.entries.insert(
            c.id.clone(),
            ScopeKeyringEntry {
                cipher_id: c.id.clone(),
                name: name.clone(),
                folder_name: folder_name.clone(),
                org_id: c.organization_id.clone(),
                org_name: org_name.clone(),
                provenance,
                tier: Some(policy.tier),
                host_pins: hosts.clone(),
                field_meta,
                pinned,
                changed_since_pin,
                item_key_64: per_item_key.as_ref().map(|k| k.to_bytes().to_vec()),
                approved_fields,
                ct_hashes,
            },
        );

        catalog_items.push(CatalogItemSummary {
            item_id: c.id.clone(),
            name,
            folder_name,
            org_id: c.organization_id.clone(),
            org_name,
            tier: tier_str.into(),
            hosts,
            fields: catalog_fields,
            pinned,
            changed_since_pin,
        });
    }

    let account_email = email.clone();
    let maint_keyring = MaintVaultKeyring {
        server_url: req.server_url.clone(),
        email,
        device_identifier: req.device_identifier.clone(),
        kdf_type: kdf_parts.0,
        kdf_iterations: kdf_parts.1,
        kdf_memory_mib: kdf_parts.2,
        kdf_parallelism: kdf_parts.3,
        user_key_64: user_key.to_bytes().to_vec(),
        org_keys: org_keys
            .into_iter()
            .map(|(k, v)| (k, v.to_bytes().to_vec()))
            .collect(),
        org_key_pins,
        pin_key_32,
        access_token: Some(access_token),
        refresh_token,
        access_token_expires_at: expires_at,
        collection_pins,
        item_pins,
    };

    Ok(BitwardenSyncOutput {
        account_email,
        maint_keyring,
        scope_keyring,
        catalog_items,
        organizations,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use crate::bitwarden::{derive_master_key_unchecked, encrypt_enc_string_type2};

    #[test]
    fn resolves_cloud_and_self_hosted_endpoints_and_blocks_http() {
        let us = resolve_endpoints("https://vault.bitwarden.com", false).unwrap();
        assert_eq!(us.identity_base, "https://identity.bitwarden.com");
        assert_eq!(us.api_base, "https://api.bitwarden.com");

        let eu = resolve_endpoints("https://vault.bitwarden.eu/", false).unwrap();
        assert_eq!(eu.identity_base, "https://identity.bitwarden.eu");
        assert_eq!(eu.api_base, "https://api.bitwarden.eu");

        let ent = resolve_endpoints("https://bw.internal.example", false).unwrap();
        assert_eq!(ent.identity_base, "https://bw.internal.example/identity");
        assert_eq!(ent.api_base, "https://bw.internal.example/api");

        assert!(resolve_endpoints("http://bw.internal.example", false).is_err());

        // Regression test (Opus #3): WebPki root certs MUST build cleanly without panicking when
        // no OS cert files exist (iOS / Android sandbox), and invalid extra_ca_pem MUST error!
        let _mobile_agent = build_http_agent_with_os_paths(None, &[]).unwrap();
        assert!(build_http_agent_with_os_paths(Some("not-a-valid-pem"), &[]).is_err());
    }

    fn read_http_request(
        stream: &mut std::net::TcpStream,
    ) -> (String, HashMap<String, String>, String) {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut chunk).unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP request headers");
            raw.extend_from_slice(&chunk[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
        };
        let header_text = String::from_utf8_lossy(&raw[..header_end]);
        let mut lines = header_text.split("\r\n");
        let first_line = lines.next().unwrap_or("").to_string();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        let body_start = header_end + 4;
        let content_length = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        while raw.len().saturating_sub(body_start) < content_length {
            let n = stream.read(&mut chunk).unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP request body");
            raw.extend_from_slice(&chunk[..n]);
        }
        let body_end = (body_start + content_length).min(raw.len());
        let body = String::from_utf8_lossy(&raw[body_start..body_end]).to_string();
        (first_line, headers, body)
    }

    fn assert_bitwarden_client_headers(headers: &HashMap<String, String>) {
        assert_eq!(
            headers.get("bitwarden-client-name").map(String::as_str),
            Some("cli")
        );
        let version = headers
            .get("bitwarden-client-version")
            .map(String::as_str)
            .expect("missing Bitwarden-Client-Version header");
        assert_eq!(version, "2025.10.0");
        let parts: Vec<u32> = version
            .split('.')
            .map(|p| p.parse::<u32>().expect("numeric version component"))
            .collect();
        assert_eq!(parts.len(), 3);
        let ver_tuple = (parts[0], parts[1], parts[2]);
        assert!(
            ver_tuple >= (2024, 12, 0),
            "version must satisfy SSHKeyCipherMinimumVersion"
        );
        assert!(
            ver_tuple < (2025, 11, 0),
            "version must stay below V2 COSE encryption gates (2025.11.0 / 2026.10.1)"
        );
        assert_eq!(headers.get("device-type").map(String::as_str), Some("21"));
        assert_eq!(
            headers.get("user-agent").map(String::as_str),
            Some(BITWARDEN_USER_AGENT)
        );
    }

    fn make_mock_sync_fixture() -> (String, String, String, SymmetricKey64) {
        let email = "dev@example.com";
        let password = "correct-horse-battery-staple";
        // Use 100k PBKDF2 to also verify enterprise legacy warning + compatibility.
        let kdf = KdfConfig::Pbkdf2Sha256 {
            iterations: 100_000,
        };
        let mk = derive_master_key_unchecked(password, email, kdf).unwrap();
        let stretched = stretch_master_key(&mk).unwrap();

        let user_key = SymmetricKey64 {
            enc_key: [0x12; 32],
            mac_key: [0x34; 32],
        };
        let item_key = SymmetricKey64 {
            enc_key: [0x56; 32],
            mac_key: [0x78; 32],
        };
        let iv = [0x9au8; 16];
        let protected_user_key =
            encrypt_enc_string_type2(user_key.to_bytes().as_slice(), &stretched, &iv).unwrap();
        let enc_item_key =
            encrypt_enc_string_type2(item_key.to_bytes().as_slice(), &user_key, &iv).unwrap();
        let enc_folder_name = encrypt_enc_string_type2(b"Dev env", &user_key, &iv).unwrap();
        let enc_cipher_name = encrypt_enc_string_type2(b"env: Cloudflare", &item_key, &iv).unwrap();
        let enc_field_name = encrypt_enc_string_type2(b"CF_USER_API_KEY", &item_key, &iv).unwrap();
        let enc_field_val =
            encrypt_enc_string_type2(b"cf-real-token-9999", &item_key, &iv).unwrap();
        let enc_uri =
            encrypt_enc_string_type2(b"https://api.cloudflare.com/client/v4", &item_key, &iv)
                .unwrap();

        let sync_json = serde_json::json!({
            "profile": {
                "key": protected_user_key,
                "privateKey": null,
                "organizations": []
            },
            "folders": [
                { "id": "folder-1", "name": enc_folder_name }
            ],
            "collections": [],
            "ciphers": [
                {
                    "id": "11111111-2222-3333-4444-555555555555",
                    "organizationId": null,
                    "folderId": "folder-1",
                    "type": 1,
                    "name": enc_cipher_name,
                    "key": enc_item_key,
                    "reprompt": 0,
                    "deletedDate": null,
                    "collectionIds": [],
                    "login": {
                        "uris": [{ "uri": enc_uri }]
                    },
                    "fields": [
                        { "name": enc_field_name, "value": enc_field_val, "type": 1 }
                    ]
                }
            ]
        })
        .to_string();

        (email.into(), password.into(), sync_json, user_key)
    }

    #[test]
    fn full_mock_bitwarden_enterprise_sync_decrypt_and_scope_isolation() {
        let (email, password, sync_json, _user_key) = make_mock_sync_fixture();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"kdfMemory":null,"kdfParallelism":null}"#
                            .to_string(),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    assert!(
                        req_body.split('&').any(|pair| pair == "deviceType=21"),
                        "token form body missing deviceType=21: {req_body}"
                    );
                    assert!(
                        req_body.split('&').any(|pair| pair == "client_id=cli"),
                        "token form body missing client_id=cli: {req_body}"
                    );
                    (
                        "200 OK",
                        r#"{"access_token":"tok-abc","refresh_token":"ref-xyz","expires_in":3600}"#
                            .to_string(),
                    )
                } else if first_line.contains("/api/sync") {
                    assert_eq!(
                        headers.get("cache-control").map(String::as_str),
                        Some("no-store")
                    );
                    assert_eq!(headers.get("pragma").map(String::as_str), Some("no-cache"));
                    ("200 OK", sync_json.clone())
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::Password {
                email,
                master_password: password,
                two_factor: None,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();

        server.join().unwrap();

        assert_eq!(out.catalog_items.len(), 1);
        assert_eq!(out.catalog_items[0].name, "env: Cloudflare");
        assert_eq!(out.catalog_items[0].hosts, vec!["api.cloudflare.com"]);
        assert_eq!(out.catalog_items[0].folder_name.as_deref(), Some("Dev env"));
        // Catalog MUST NOT contain secret value!
        assert!(
            !serde_json::to_string(&out.catalog_items)
                .unwrap()
                .contains("cf-real-token-9999")
        );
        // Legacy 100k PBKDF2 produces warning instead of bricking enterprise account.
        assert!(!out.warnings.is_empty());

        // ScopeKeyring seals/opens under K_scope and holds per-item key, NOT UserKey!
        let k_scope = [0x42u8; 32];
        let sealed_scope = out.scope_keyring.seal(&k_scope).unwrap();
        let opened_scope = ScopeKeyring::open(&sealed_scope, &k_scope).unwrap();
        let entry = opened_scope
            .entries
            .get("11111111-2222-3333-4444-555555555555")
            .unwrap();
        assert_eq!(entry.name, "env: Cloudflare");
        assert!(entry.item_key_64.is_some());
        assert_eq!(entry.field_meta.len(), 1);
    }

    #[test]
    fn api_key_and_refresh_token_grants_send_bitwarden_client_headers() {
        let (email, password, sync_json, _user_key) = make_mock_sync_fixture();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // ApiKey (legacy token Kdf without MasterPasswordUnlock.salt) sends: token, sync, prelogin (3 requests)
        // RefreshToken sends: token, sync (2 requests)
        let server = thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"salt":null}"#.to_string(),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    if req_body.contains("grant_type=client_credentials") {
                        assert!(
                            req_body.split('&').any(|pair| pair == "deviceType=21"),
                            "api_key form body missing deviceType=21: {req_body}"
                        );
                        assert!(
                            !headers.contains_key("auth-email"),
                            "client_credentials should not send Auth-Email header"
                        );
                    } else if req_body.contains("grant_type=refresh_token") {
                        assert!(
                            req_body.split('&').any(|pair| pair == "client_id=cli"),
                            "refresh_token form body missing client_id=cli: {req_body}"
                        );
                    }
                    (
                        "200 OK",
                        r#"{"access_token":"tok-abc","refresh_token":"ref-next","expires_in":3600,"Kdf":0,"KdfIterations":100000}"#
                            .to_string(),
                    )
                } else if first_line.contains("/api/sync") {
                    ("200 OK", sync_json.clone())
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let api_out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: Some(email.clone()),
                client_id: "user.test-client".into(),
                client_secret: "secret-val".into(),
                master_password: password,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(api_out.catalog_items.len(), 1);
        assert_eq!(api_out.account_email, email);

        let refresh_out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::RefreshToken {
                email,
                refresh_token: "ref-next".into(),
            },
            existing_maint_keyring: Some(api_out.maint_keyring),
            existing_scope_keyring: Some(api_out.scope_keyring),
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(refresh_out.catalog_items.len(), 1);

        server.join().unwrap();
    }

    #[test]
    fn token_exchange_surfaces_error_model_message_when_error_description_absent() {
        let cases: &[(&str, &str, &str)] = &[
            (
                "400 Bad Request",
                r#"{"error":"invalid_grant","ErrorModel":{"Message":"Username or password is incorrect. Try again."}}"#,
                "Username or password is incorrect. Try again.",
            ),
            (
                "400 Bad Request",
                r#"{"error":"invalid_client_version","error_description":"Error description wins","ErrorModel":{"Message":"ErrorModel loses"}}"#,
                "Error description wins",
            ),
            (
                "400 Bad Request",
                r#"{"error":"","error_description":"   ","errorModel":{"message":"Vaultwarden camelCase error"}}"#,
                "Vaultwarden camelCase error",
            ),
            (
                "400 Bad Request",
                r#"{"error":"invalid_grant","error_description":"Survives non-object ErrorModel","ErrorModel":"unexpected-string"}"#,
                "Survives non-object ErrorModel",
            ),
            (
                "400 Bad Request",
                r#"{"error":"invalid_grant","ErrorModel":null,"message":"Top-level compact error"}"#,
                "Top-level compact error",
            ),
            (
                "400 Bad Request",
                r#"{"error":"invalid_grant","ErrorModel":null}"#,
                "invalid_grant",
            ),
            (
                "502 Bad Gateway",
                "<html><body>Bad Gateway</body></html>",
                "Bitwarden token endpoint returned non-JSON HTTP 502",
            ),
        ];

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_cases: Vec<(String, String)> = cases
            .iter()
            .map(|(status, body, _)| ((*status).to_string(), (*body).to_string()))
            .collect();
        let server = thread::spawn(move || {
            for (status, body) in server_cases {
                let (mut stream, _) = listener.accept().unwrap();
                let (_first_line, headers, _req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let content_type = if body.starts_with('{') {
                    "application/json"
                } else {
                    "text/html"
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let endpoints = resolve_endpoints(&format!("http://127.0.0.1:{port}"), true).unwrap();
        let agent = build_http_agent_with_os_paths(None, &[]).unwrap();

        for (_, _, expected) in cases {
            let err = exchange_token(
                &agent,
                &endpoints,
                Some("dev@example.com"),
                &[("grant_type", "password")],
            )
            .err()
            .unwrap();
            assert!(
                err.to_string().contains(expected),
                "expected error containing {expected:?}, got: {err}"
            );
        }

        server.join().unwrap();
    }

    #[test]
    fn api_key_sync_uses_authoritative_server_salt_and_kdf_without_caller_email() {
        let (real_email, password, base_sync_json, user_key) = make_mock_sync_fixture();
        // Inject Bitwarden 2026 profile.email + userDecryption.masterPasswordUnlock + accountKeys
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = sync_val["profile"]["key"].as_str().unwrap().to_string();

        // Also verify `profile.accountKeys.publicKeyEncryptionKeyPair.wrappedPrivateKey` fallback
        use rand::{rand_core::UnwrapErr, rngs::SysRng};
        use rsa::{Oaep, PrivateKey, pkcs8::EncodePrivateKey as _};
        use sha1::Sha1;
        let mut rng = UnwrapErr(SysRng);
        let priv_key = PrivateKey::new(&mut rng, 2048).unwrap();
        let pub_key = priv_key.to_public_key();
        let pkcs8_der = priv_key.to_pkcs8_der().unwrap();
        let org_key = SymmetricKey64 {
            enc_key: [0xaa; 32],
            mac_key: [0xbb; 32],
        };
        let enc_priv_key =
            encrypt_enc_string_type2(pkcs8_der.as_bytes(), &user_key, &[0x21; 16]).unwrap();
        let enc_org_ct = pub_key
            .encrypt(&mut rng, Oaep::<Sha1>::new(), org_key.to_bytes().as_slice())
            .unwrap();
        let enc_org_key = format!(
            "4.{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, enc_org_ct)
        );
        sync_val["profile"]["email"] = serde_json::json!(real_email);
        sync_val["profile"]["privateKey"] = serde_json::Value::Null;
        sync_val["profile"]["accountKeys"] = serde_json::json!({
            "publicKeyEncryptionKeyPair": {
                "wrappedPrivateKey": enc_priv_key
            }
        });
        sync_val["profile"]["organizations"] = serde_json::json!([
            { "id": "org-1", "name": "Acme Org", "key": enc_org_key, "enabled": true }
        ]);
        sync_val["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": real_email,
                "kdf": { "kdfType": 0, "iterations": 100000, "memory": null, "parallelism": null },
                "masterKeyEncryptedUserKey": protected_uk
            }
        });
        let sync_json = sync_val.to_string();
        let token_json = serde_json::json!({
            "access_token": "tok-apikey",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "HasMasterPassword": true,
                "MasterPasswordUnlock": {
                    "Salt": real_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // 3 runs x (token + sync) = 6 requests
        let server = thread::spawn(move || {
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, _req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/connect/token") {
                    ("200 OK", token_json.clone())
                } else if first_line.contains("/api/sync") {
                    ("200 OK", sync_json.clone())
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        // Case 1: email omitted completely (`None`)
        let out_none = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "  user.test-client  ".into(),
                client_secret: "  secret-val  ".into(),
                master_password: password.clone(),
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(out_none.account_email, real_email);
        assert_eq!(out_none.maint_keyring.email, real_email);
        assert_eq!(out_none.catalog_items.len(), 1);
        assert_eq!(out_none.organizations.len(), 1);
        assert_eq!(out_none.organizations[0].org_id, "org-1");

        // Case 2: caller passes a mismatched email -> server's authoritative salt & profile email win
        let out_wrong_email = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: Some("wrong-email@example.com".into()),
                client_id: "user.test-client".into(),
                client_secret: "secret-val".into(),
                master_password: password,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(out_wrong_email.account_email, real_email);
        assert_eq!(out_wrong_email.catalog_items.len(), 1);

        // Case 3: wrong master password -> returns actionable AuthFailed instead of bare MacMismatch
        let wrong_pw_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.test-client".into(),
                client_secret: "secret-val".into(),
                master_password: "definitely-wrong-password".into(),
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(wrong_pw_err, VaultError::AuthFailed(_)),
            "expected AuthFailed for wrong master password, got: {wrong_pw_err:?}"
        );
        assert!(
            wrong_pw_err.to_string().contains("Master password"),
            "expected actionable message, got: {wrong_pw_err}"
        );

        server.join().unwrap();
    }

    #[test]
    fn api_key_sync_enforces_kdf_downgrade_protection_for_same_account() {
        let (real_email, password, base_sync_json, _user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        sync_val["profile"]["email"] = serde_json::json!(real_email);
        let sync_json = sync_val.to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, _req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/connect/token") {
                    (
                        "200 OK",
                        r#"{"access_token":"tok-abc","expires_in":3600,"Kdf":0,"KdfIterations":100000}"#
                            .to_string(),
                    )
                } else {
                    ("200 OK", sync_json.clone())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let existing = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: real_email,
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            kdf_type: 0,
            kdf_iterations: 600_000,
            kdf_memory_mib: None,
            kdf_parallelism: None,
            user_key_64: vec![0u8; 64],
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };

        let err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.test-client".into(),
                client_secret: "secret-val".into(),
                master_password: password,
            },
            existing_maint_keyring: Some(existing),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(err, VaultError::KdfDowngrade(_)),
            "expected KdfDowngrade, got: {err:?}"
        );

        server.join().unwrap();
    }

    #[test]
    fn api_key_sync_falls_back_to_prelogin_with_server_profile_email_when_token_omits_kdf() {
        let (real_email, password, base_sync_json, _user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        sync_val["profile"]["email"] = serde_json::json!(real_email);
        let sync_json = sync_val.to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Order: token (no Kdf) -> sync (has profile.email) -> prelogin (using profile.email!)
        let expected_email = real_email.clone();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/connect/token") {
                    (
                        "200 OK",
                        r#"{"access_token":"tok-no-kdf","expires_in":3600}"#.to_string(),
                    )
                } else if first_line.contains("/api/sync") {
                    ("200 OK", sync_json.clone())
                } else if first_line.contains("/identity/accounts/prelogin") {
                    assert!(
                        req_body.contains(&expected_email),
                        "prelogin must query server profile email, got: {req_body}"
                    );
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"kdfMemory":null,"kdfParallelism":null}"#
                            .to_string(),
                    )
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.test-client".into(),
                client_secret: "secret-val".into(),
                master_password: password,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(out.account_email, real_email);
        assert_eq!(out.catalog_items.len(), 1);

        server.join().unwrap();
    }

    #[test]
    fn password_sync_re_derives_key_when_master_password_unlock_salt_differs_from_prelogin() {
        let email = "alias@example.com";
        let actual_salt = "canonical-salt@example.com";
        let password = "correct-horse-battery-staple";
        let kdf = KdfConfig::Pbkdf2Sha256 {
            iterations: 100_000,
        };
        let mk_real = derive_master_key_unchecked(password, actual_salt, kdf).unwrap();
        let stretched_real = stretch_master_key(&mk_real).unwrap();

        let user_key = SymmetricKey64 {
            enc_key: [0x12; 32],
            mac_key: [0x34; 32],
        };
        let iv = [0x9au8; 16];
        let protected_uk =
            encrypt_enc_string_type2(user_key.to_bytes().as_slice(), &stretched_real, &iv).unwrap();
        let enc_cipher_name =
            encrypt_enc_string_type2(b"env: Canonical", &user_key, &[0x11; 16]).unwrap();
        let enc_field_name =
            encrypt_enc_string_type2(b"API_TOKEN", &user_key, &[0x12; 16]).unwrap();
        let enc_field_val =
            encrypt_enc_string_type2(b"secret-val", &user_key, &[0x13; 16]).unwrap();

        let sync_json = serde_json::json!({
            "profile": {
                "email": email,
                "key": protected_uk,
                "privateKey": null,
                "organizations": []
            },
            "userDecryption": {
                "masterPasswordUnlock": {
                    "salt": actual_salt,
                    "kdf": { "kdfType": 0, "iterations": 100000 },
                    "masterKeyEncryptedUserKey": protected_uk
                }
            },
            "folders": [],
            "collections": [],
            "ciphers": [
                {
                    "id": "11111111-2222-3333-4444-555555555555",
                    "organizationId": null,
                    "folderId": null,
                    "type": 1,
                    "name": enc_cipher_name,
                    "key": null,
                    "reprompt": 0,
                    "deletedDate": null,
                    "collectionIds": [],
                    "fields": [{ "name": enc_field_name, "value": enc_field_val, "type": 1 }]
                }
            ]
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, _req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"salt":null}"#.to_string(),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    (
                        "200 OK",
                        r#"{"access_token":"tok-pw","expires_in":3600}"#.to_string(),
                    )
                } else {
                    ("200 OK", sync_json.clone())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::Password {
                email: email.into(),
                master_password: password.into(),
                two_factor: None,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(out.catalog_items.len(), 1);
        assert_eq!(out.catalog_items[0].name, "env: Canonical");

        server.join().unwrap();
    }

    #[test]
    fn vaultwarden_dual_user_key_fields_parse_without_duplicate_field_error() {
        let (real_email, password, base_sync_json, _user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = sync_val["profile"]["key"].as_str().unwrap().to_string();
        sync_val["profile"]["email"] = serde_json::json!(real_email);
        // Vaultwarden 1.35+ emits BOTH `masterKeyEncryptedUserKey` and `masterKeyWrappedUserKey`
        sync_val["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": real_email,
                "kdf": { "kdfType": 0, "iterations": 100000, "memory": null, "parallelism": null },
                "masterKeyEncryptedUserKey": protected_uk,
                "masterKeyWrappedUserKey": protected_uk
            }
        });
        let sync_json = sync_val.to_string();
        let token_json = serde_json::json!({
            "access_token": "tok-vw",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "HasMasterPassword": true,
                "MasterPasswordUnlock": {
                    "Salt": real_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk,
                    "MasterKeyWrappedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Run 1: ApiKey (token + sync = 2); Run 2: Password (prelogin + token + sync = 3) => 5
        let server = thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, headers, _req_body) = read_http_request(&mut stream);
                assert_bitwarden_client_headers(&headers);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"salt":null}"#.to_string(),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    ("200 OK", token_json.clone())
                } else {
                    ("200 OK", sync_json.clone())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let api_out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.vw".into(),
                client_secret: "secret".into(),
                master_password: password.clone(),
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(api_out.account_email, real_email);

        let pw_out = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::Password {
                email: real_email,
                master_password: password,
                two_factor: None,
            },
            existing_maint_keyring: Some(api_out.maint_keyring),
            existing_scope_keyring: Some(api_out.scope_keyring),
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(pw_out.catalog_items.len(), 1);

        server.join().unwrap();
    }

    #[test]
    fn spoofed_profile_email_cannot_bypass_kdf_downgrade_or_poison_keyring() {
        let (real_email, password, base_sync_json, user_key) = make_mock_sync_fixture();
        let mut spoofed_sync: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = spoofed_sync["profile"]["key"].as_str().unwrap().to_string();
        spoofed_sync["profile"]["email"] = serde_json::json!("x@evil.example");
        spoofed_sync["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": real_email,
                "kdf": { "kdfType": 0, "iterations": 100000 },
                "masterKeyEncryptedUserKey": protected_uk
            }
        });
        let spoofed_sync_json = spoofed_sync.to_string();
        let spoofed_token_json = serde_json::json!({
            "access_token": "tok-spoof",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "MasterPasswordUnlock": {
                    "Salt": real_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Run 1: Password with spoofed profile.email (prelogin + token + sync = 3) -> ScopeViolation
        // Run 2: ApiKey with spoofed profile.email + downgraded KDF (token + sync = 2) -> KdfDowngrade
        // Run 3: ApiKey with spoofed profile.email + same KDF (token + sync = 2) -> keeps pinned email + warns
        let server = thread::spawn(move || {
            for _ in 0..7 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, _headers, _req_body) = read_http_request(&mut stream);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        r#"{"kdf":0,"kdfIterations":100000,"salt":null}"#.to_string(),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    ("200 OK", spoofed_token_json.clone())
                } else {
                    ("200 OK", spoofed_sync_json.clone())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        // 1) Password mode MUST reject spoofed profile.email instead of persisting x@evil.example
        let pw_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::Password {
                email: real_email.clone(),
                master_password: password.clone(),
                two_factor: None,
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(pw_err, VaultError::ScopeViolation(_)),
            "expected ScopeViolation for spoofed profile.email in Password mode, got: {pw_err:?}"
        );

        // 2) ApiKey mode with same UserKey + spoofed profile.email MUST STILL reject KDF downgrade
        let existing_strong = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: real_email.clone(),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            kdf_type: 1,
            kdf_iterations: 3,
            kdf_memory_mib: Some(64),
            kdf_parallelism: Some(4),
            user_key_64: user_key.to_bytes().to_vec(),
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        let api_downgrade = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.a".into(),
                client_secret: "sec".into(),
                master_password: password.clone(),
            },
            existing_maint_keyring: Some(existing_strong),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(api_downgrade, VaultError::KdfDowngrade(_)),
            "expected KdfDowngrade even with spoofed profile.email, got: {api_downgrade:?}"
        );

        // 3) ApiKey mode with same UserKey + same KDF + spoofed profile.email preserves pinned email
        let existing_same_kdf = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: real_email.clone(),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            kdf_type: 0,
            kdf_iterations: 100_000,
            kdf_memory_mib: None,
            kdf_parallelism: None,
            user_key_64: user_key.to_bytes().to_vec(),
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        let kept = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.a".into(),
                client_secret: "sec".into(),
                master_password: password,
            },
            existing_maint_keyring: Some(existing_same_kdf),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(kept.account_email, real_email);
        assert_eq!(kept.maint_keyring.email, real_email);
        assert!(
            kept.warnings
                .iter()
                .any(|w| w.contains("different profile email")),
            "expected warning when server spoofed profile email, got: {:?}",
            kept.warnings
        );

        server.join().unwrap();
    }

    #[test]
    fn check_kdf_downgrade_blocks_argon2id_memory_and_parallelism_downgrades() {
        let existing = MaintVaultKeyring {
            server_url: "https://vault.bitwarden.com".into(),
            email: "alice@example.com".into(),
            device_identifier: "dev-1".into(),
            kdf_type: 1,
            kdf_iterations: 3,
            kdf_memory_mib: Some(64),
            kdf_parallelism: Some(4),
            user_key_64: vec![0u8; 64],
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        assert!(check_kdf_downgrade(&existing, (1, 3, Some(64), Some(4))).is_ok());
        assert!(matches!(
            check_kdf_downgrade(&existing, (1, 3, Some(32), Some(4))),
            Err(VaultError::KdfDowngrade(_))
        ));
        assert!(matches!(
            check_kdf_downgrade(&existing, (1, 3, Some(64), Some(2))),
            Err(VaultError::KdfDowngrade(_))
        ));
        assert!(matches!(
            check_kdf_downgrade(&existing, (0, 600_000, None, None)),
            Err(VaultError::KdfDowngrade(_))
        ));

        // Omitting memory/parallelism (`None`, effective 64 MiB / p4) MUST NOT bypass stronger pins
        let mut stronger = existing.clone();
        stronger.kdf_memory_mib = Some(256);
        stronger.kdf_parallelism = Some(8);
        assert!(matches!(
            check_kdf_downgrade(&stronger, (1, 3, None, None)),
            Err(VaultError::KdfDowngrade(_))
        ));
        assert!(matches!(
            check_kdf_downgrade(&stronger, (1, 3, Some(256), None)),
            Err(VaultError::KdfDowngrade(_))
        ));

        // Pinned `None` (effective 64 MiB / p4) MUST still reject weaker explicit memory/parallelism
        let mut implicit_default = existing;
        implicit_default.kdf_memory_mib = None;
        implicit_default.kdf_parallelism = None;
        assert!(matches!(
            check_kdf_downgrade(&implicit_default, (1, 3, Some(16), Some(4))),
            Err(VaultError::KdfDowngrade(_))
        ));
        assert!(matches!(
            check_kdf_downgrade(&implicit_default, (1, 3, Some(64), Some(1))),
            Err(VaultError::KdfDowngrade(_))
        ));
    }

    #[test]
    fn api_key_sync_prefers_prelogin_explicit_salt_over_profile_email_and_does_not_persist_salt_as_email()
     {
        let profile_email = "alias@example.com";
        let prelogin_salt = "custom-salt-value";
        let password = "correct-horse-battery-staple";
        let kdf = KdfConfig::Pbkdf2Sha256 {
            iterations: 100_000,
        };
        let mk = derive_master_key_unchecked(password, prelogin_salt, kdf).unwrap();
        let stretched = stretch_master_key(&mk).unwrap();
        let user_key = SymmetricKey64 {
            enc_key: [0x22; 32],
            mac_key: [0x44; 32],
        };
        let protected_uk =
            encrypt_enc_string_type2(user_key.to_bytes().as_slice(), &stretched, &[0x33; 16])
                .unwrap();

        let sync_with_email = serde_json::json!({
            "profile": { "email": profile_email, "key": protected_uk, "privateKey": null, "organizations": [] },
            "folders": [], "collections": [], "ciphers": []
        })
        .to_string();

        // Case 2: opaque mpu_salt with no profile/jwt/caller email -> account_email must stay empty
        let sync_opaque_salt_only = serde_json::json!({
            "profile": { "email": null, "key": protected_uk, "privateKey": null, "organizations": [] },
            "userDecryption": {
                "masterPasswordUnlock": {
                    "salt": prelogin_salt,
                    "kdf": { "kdfType": 0, "iterations": 100000 },
                    "masterKeyEncryptedUserKey": protected_uk
                }
            },
            "folders": [], "collections": [], "ciphers": []
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Run 1: token (legacy Kdf, no MPU salt) -> sync -> prelogin (returns explicit salt) = 3
        // Run 2: token -> sync (opaque MPU salt, no email anywhere) = 2
        // Total = 5
        let server = thread::spawn(move || {
            for idx in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, _headers, _req_body) = read_http_request(&mut stream);
                let (status, body) = if first_line.contains("/identity/accounts/prelogin") {
                    (
                        "200 OK",
                        format!(r#"{{"kdf":0,"kdfIterations":100000,"salt":"{prelogin_salt}"}}"#),
                    )
                } else if first_line.contains("/identity/connect/token") {
                    (
                        "200 OK",
                        r#"{"access_token":"tok-salt","expires_in":3600,"kdf":0,"kdfIterations":100000}"#
                            .to_string(),
                    )
                } else if idx < 3 {
                    ("200 OK", sync_with_email.clone())
                } else {
                    ("200 OK", sync_opaque_salt_only.clone())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let out_prelogin = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.salt".into(),
                client_secret: "sec".into(),
                master_password: password.into(),
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(out_prelogin.account_email, profile_email);

        let out_opaque = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "00000000-0000-4000-8000-000000000001".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.opaque".into(),
                client_secret: "sec".into(),
                master_password: password.into(),
            },
            existing_maint_keyring: None,
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .unwrap();
        assert_eq!(
            out_opaque.account_email, "",
            "opaque KDF salt must never be persisted as account_email"
        );

        server.join().unwrap();
    }

    #[test]
    fn api_key_sync_rejects_different_account_or_server_when_existing_keyring_provided() {
        let (bob_email, password, base_sync_json, bob_user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = sync_val["profile"]["key"].as_str().unwrap().to_string();
        sync_val["profile"]["email"] = serde_json::json!(bob_email);
        sync_val["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": bob_email,
                "kdf": { "kdfType": 0, "iterations": 100000 },
                "masterKeyEncryptedUserKey": protected_uk
            }
        });
        let sync_json = sync_val.to_string();
        let token_json = serde_json::json!({
            "access_token": "tok-bob",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "MasterPasswordUnlock": {
                    "Salt": bob_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Only the same-server different-account check hits the server (2 requests: token + sync).
        // The server-mismatch check fails before any HTTP request.
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, _headers, _req_body) = read_http_request(&mut stream);
                let body = if first_line.contains("/identity/connect/token") {
                    token_json.clone()
                } else {
                    sync_json.clone()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let mut alice_key = bob_user_key.to_bytes().to_vec();
        alice_key[0] ^= 0xff;

        // 1) Different server -> AccountMismatch before hitting network (never false KdfDowngrade)
        let existing_other_server = MaintVaultKeyring {
            server_url: "https://vault.bitwarden.com".into(),
            email: bob_email.clone(),
            device_identifier: "dev-1".into(),
            kdf_type: 1,
            kdf_iterations: 3,
            kdf_memory_mib: Some(64),
            kdf_parallelism: Some(4),
            user_key_64: alice_key.clone(),
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        let server_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "dev-1".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.bob".into(),
                client_secret: "sec".into(),
                master_password: password.clone(),
            },
            existing_maint_keyring: Some(existing_other_server),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(server_err, VaultError::AccountMismatch(_)),
            "expected AccountMismatch on server change, got: {server_err:?}"
        );

        // 2) Same server, different account (email-less API key) -> AccountMismatch (even with stronger KDF on Alice)
        let existing_alice = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: "alice@example.com".into(),
            device_identifier: "dev-1".into(),
            kdf_type: 1,
            kdf_iterations: 3,
            kdf_memory_mib: Some(64),
            kdf_parallelism: Some(4),
            user_key_64: alice_key,
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        let acct_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "dev-1".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.bob".into(),
                client_secret: "sec".into(),
                master_password: password,
            },
            existing_maint_keyring: Some(existing_alice),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(acct_err, VaultError::AccountMismatch(_)),
            "expected AccountMismatch on email-less API key account switch, got: {acct_err:?}"
        );

        server.join().unwrap();
    }

    #[test]
    fn prelogin_rejects_partial_argon2id_kdf_settings() {
        let cases = [
            r#"{"kdfSettings":{"kdfType":1,"iterations":3}}"#,
            r#"{"kdfSettings":{"kdfType":1,"memory":64,"parallelism":4}}"#,
            r#"{"kdf":1,"kdfIterations":3,"kdfMemory":null,"kdfParallelism":null}"#,
            r#"{"kdf":1,"kdfMemory":64,"kdfParallelism":4}"#,
        ];
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_cases: Vec<String> = cases.iter().map(|s| (*s).to_string()).collect();
        let server = thread::spawn(move || {
            for body in server_cases {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = read_http_request(&mut stream);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let endpoints = resolve_endpoints(&format!("http://127.0.0.1:{port}"), true).unwrap();
        let agent = build_http_agent_with_os_paths(None, &[]).unwrap();
        for case in cases {
            let err = fetch_prelogin(&agent, &endpoints, "alice@example.com")
                .err()
                .unwrap();
            assert!(
                err.to_string().contains("incomplete Argon2id KDF metadata"),
                "case {case}: expected explicit incomplete Argon2id error, got: {err}"
            );
        }
        server.join().unwrap();
    }

    #[test]
    fn switching_away_from_email_less_existing_keyring_requires_account_mismatch() {
        let (bob_email, password, base_sync_json, bob_user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = sync_val["profile"]["key"].as_str().unwrap().to_string();
        sync_val["profile"]["email"] = serde_json::json!(bob_email);
        sync_val["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": bob_email,
                "kdf": { "kdfType": 0, "iterations": 100000 },
                "masterKeyEncryptedUserKey": protected_uk
            }
        });
        let sync_json = sync_val.to_string();
        let token_json = serde_json::json!({
            "access_token": "tok-bob",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "MasterPasswordUnlock": {
                    "Salt": bob_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Run 1: ApiKey against email-less existing keyring with different UserKey + stronger KDF (token + sync = 2)
        // Run 2: Password against email-less existing keyring with different UserKey (prelogin + token + sync = 3)
        // Total = 5
        let server = thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, _headers, _req_body) = read_http_request(&mut stream);
                let body = if first_line.contains("/identity/accounts/prelogin") {
                    r#"{"kdf":0,"kdfIterations":100000,"salt":null}"#.to_string()
                } else if first_line.contains("/identity/connect/token") {
                    token_json.clone()
                } else {
                    sync_json.clone()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let mut other_key = bob_user_key.to_bytes().to_vec();
        other_key[0] ^= 0xaa;
        let existing_emailless_strong = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: String::new(),
            device_identifier: "dev-1".into(),
            kdf_type: 1,
            kdf_iterations: 3,
            kdf_memory_mib: Some(64),
            kdf_parallelism: Some(4),
            user_key_64: other_key.clone(),
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };

        let api_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "dev-1".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: None,
                client_id: "user.bob".into(),
                client_secret: "sec".into(),
                master_password: password.clone(),
            },
            existing_maint_keyring: Some(existing_emailless_strong),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(api_err, VaultError::AccountMismatch(_)),
            "expected AccountMismatch switching away from email-less keyring via ApiKey, got: {api_err:?}"
        );

        let existing_emailless_same_kdf = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: String::new(),
            device_identifier: "dev-1".into(),
            kdf_type: 0,
            kdf_iterations: 100_000,
            kdf_memory_mib: None,
            kdf_parallelism: None,
            user_key_64: other_key,
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };
        let pw_err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "dev-1".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::Password {
                email: bob_email,
                master_password: password,
                two_factor: None,
            },
            existing_maint_keyring: Some(existing_emailless_same_kdf),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(pw_err, VaultError::AccountMismatch(_)),
            "expected AccountMismatch switching away from email-less keyring via Password, got: {pw_err:?}"
        );

        server.join().unwrap();
    }

    #[test]
    fn api_key_sync_without_server_email_verifies_user_key_even_when_caller_email_matches_existing()
    {
        let (bob_email, password, base_sync_json, bob_user_key) = make_mock_sync_fixture();
        let mut sync_val: serde_json::Value = serde_json::from_str(&base_sync_json).unwrap();
        let protected_uk = sync_val["profile"]["key"].as_str().unwrap().to_string();
        // Server omits BOTH profile.email and JWT email, providing salt only via MasterPasswordUnlock
        sync_val["profile"]["email"] = serde_json::Value::Null;
        sync_val["userDecryption"] = serde_json::json!({
            "masterPasswordUnlock": {
                "salt": bob_email,
                "kdf": { "kdfType": 0, "iterations": 100000 },
                "masterKeyEncryptedUserKey": protected_uk
            }
        });
        let sync_json = sync_val.to_string();
        let token_json = serde_json::json!({
            "access_token": "tok-no-jwt-email",
            "expires_in": 3600,
            "UserDecryptionOptions": {
                "MasterPasswordUnlock": {
                    "Salt": bob_email,
                    "Kdf": { "KdfType": 0, "Iterations": 100000 },
                    "MasterKeyEncryptedUserKey": protected_uk
                }
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // 2 requests: token + sync
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let (first_line, _headers, _req_body) = read_http_request(&mut stream);
                let body = if first_line.contains("/identity/connect/token") {
                    token_json.clone()
                } else {
                    sync_json.clone()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let mut alice_key = bob_user_key.to_bytes().to_vec();
        alice_key[0] ^= 0x55;
        let existing_alice = MaintVaultKeyring {
            server_url: format!("http://127.0.0.1:{port}"),
            email: "alice@example.com".into(),
            device_identifier: "dev-1".into(),
            kdf_type: 0,
            kdf_iterations: 100_000,
            kdf_memory_mib: None,
            kdf_parallelism: None,
            user_key_64: alice_key,
            org_keys: BTreeMap::new(),
            org_key_pins: BTreeMap::new(),
            pin_key_32: [0u8; 32],
            access_token: None,
            refresh_token: None,
            access_token_expires_at: 0,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
        };

        // Caller passes Alice's email, server returns no email at all, API key belongs to Bob -> AccountMismatch!
        let err = sync_bitwarden_vault(&BitwardenSyncRequest {
            server_url: format!("http://127.0.0.1:{port}"),
            device_identifier: "dev-1".into(),
            device_name: "Onicode Test".into(),
            auth: BitwardenAuthMethod::ApiKey {
                email: Some("alice@example.com".into()),
                client_id: "user.bob".into(),
                client_secret: "sec".into(),
                master_password: password,
            },
            existing_maint_keyring: Some(existing_alice),
            existing_scope_keyring: None,
            collection_pins: BTreeMap::new(),
            item_pins: BTreeMap::new(),
            extra_ca_pem: None,
            allow_loopback_http: true,
        })
        .err()
        .unwrap();
        assert!(
            matches!(err, VaultError::AccountMismatch(_)),
            "expected AccountMismatch when server omits email and caller_email spoofs existing account, got: {err:?}"
        );

        server.join().unwrap();
    }
}
