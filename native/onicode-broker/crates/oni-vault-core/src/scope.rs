#![forbid(unsafe_code)]

//! Main-Organization Safe Access Engine:
//! - Scope Keyring (`K_scope` separated from `K_maint` UserKey/OrgKey so daily approvals never load OrgKey/UserKey)
//! - Scope Ledger pinning (`OrgKeyPin`, `CollectionPin`, `ItemPin` with `ctHash`, `itemKeyCommit`, TOFU `hostPins`, sticky `flagsSeen`)
//! - Duplicate-EncString cross-cipher detection (defeats server field mix-and-match)
//! - Coworker env-name RCE guard + attachment isolation
//! - Deterministic `compute_effective_policy()` (monotone: can only tighten, never loosen)

use std::collections::BTreeMap;

use aes_gcm::{Aes256Gcm, KeyInit as AeadKeyInit, Nonce, aead::Aead};
use hmac::{Hmac, KeyInit as MacKeyInit, Mac};
use oni_proto::types::{ExposureClass, SecretTier};
use rand::{TryRng as _, rngs::SysRng};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use url::Url;
use zeroize::{Zeroize, Zeroizing};

use crate::{VaultError, VaultResult, bitwarden::SymmetricKey64};

type HmacSha256 = Hmac<Sha256>;

/// Hard denylist of environment variable names that could cause RCE, proxy bypass, or CA/config
/// hijacking if a coworker in Main Org renames a Bitwarden text field.
const ENV_NAME_EXACT_DENYLIST: &[&str] = &[
    "PATH",
    "HOME",
    "SHELL",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "PWD",
    "IFS",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "BUN_TLS_CA",
    "DENO_CERT",
    "GIT_SSH_COMMAND",
    "GIT_SSH",
    "GIT_EXEC_PATH",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_PARAMETERS",
    "GIT_SSL_CAINFO",
    "GIT_SSL_NO_VERIFY",
    "KUBECONFIG",
    "SSH_AUTH_SOCK",
    "SSH_ASKPASS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "AWS_CA_BUNDLE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "BW_SESSION",
    "BW_CLIENTID",
    "BW_CLIENTSECRET",
    "BW_PASSWORD",
    "CARGO_HTTP_CAINFO",
    "JAVA_TOOL_OPTIONS",
    "RUSTC_WRAPPER",
    "PROMPT_COMMAND",
    "EDITOR",
    "VISUAL",
    "PAGER",
];

const ENV_NAME_PREFIX_DENYLIST: &[&str] = &[
    "DYLD_",
    "LD_",
    "GIT_",
    "PYTHON",
    "RUBY",
    "PERL",
    "BASH_FUNC_",
    "NPM_CONFIG_",
    "ONICODE_",
    "BITWARDENCLI_",
    "ELECTRON_",
    "GLAB_CONFIG_",
];

const ENV_NAME_SUFFIX_DENYLIST: &[&str] =
    &["_PROXY", "_CA_BUNDLE", "_CA_FILE", "_CAINFO", "_CA_CERTS"];

const PROD_NAME_HEURISTICS: &[&str] = &[
    "prod",
    "production",
    "live",
    "billing",
    "finance",
    "payroll",
    "hr",
    "root",
    "admin",
    "recovery",
    "master",
    "signing",
    "apns",
    "playstore",
];

/// Validate a Bitwarden field name before allowing it to become an env var in `oni secret run`.
/// Must match `^[A-Z][A-Z0-9_]{1,63}$` and pass exact/prefix/suffix RCE denylists.
pub fn validate_env_var_name(name: &str) -> VaultResult<()> {
    let bytes = name.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return Err(VaultError::ScopeViolation(format!(
            "env var name length out of range: {name}"
        )));
    }
    if !bytes[0].is_ascii_uppercase() {
        return Err(VaultError::ScopeViolation(format!(
            "env var name must start with A-Z: {name}"
        )));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(VaultError::ScopeViolation(format!(
            "env var name contains invalid characters: {name}"
        )));
    }
    if ENV_NAME_EXACT_DENYLIST.contains(&name)
        || ENV_NAME_PREFIX_DENYLIST.iter().any(|p| name.starts_with(p))
        || ENV_NAME_SUFFIX_DENYLIST.iter().any(|s| name.ends_with(s))
    {
        return Err(VaultError::ScopeViolation(format!(
            "env var name '{name}' is blocked by RCE/proxy denylist"
        )));
    }
    Ok(())
}

/// Extract a clean, punycode-normalized lowercase hostname from a Bitwarden `login.uris[].uri`.
/// Strips embedded `user:pass@`, paths (webhook tokens!), and query params.
/// Rejects non-http(s), wildcards, and IP literals (unless `allow_ip_literal` is true).
pub fn extract_clean_hostname(raw_uri: &str, allow_ip_literal: bool) -> Option<String> {
    let trimmed = raw_uri.trim();
    if trimmed.is_empty() || trimmed.contains('*') {
        return None;
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    match parsed.host()? {
        url::Host::Domain(domain) => {
            let norm = domain.trim_end_matches('.').to_ascii_lowercase();
            if norm.is_empty() || norm.contains('*') || norm == "localhost" {
                return None;
            }
            Some(norm)
        }
        url::Host::Ipv4(ip) if allow_ip_literal => Some(ip.to_string()),
        url::Host::Ipv6(ip) if allow_ip_literal => Some(ip.to_string()),
        _ => None,
    }
}

/// Compute `HMAC-SHA256(pin_key, material)` to commit to an OrgKey or `cipher.key`
/// without storing plaintext keys in the ledger.
pub fn key_commitment(pin_key: &[u8; 32], key_bytes: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as MacKeyInit>::new_from_slice(pin_key).expect("32B HMAC key");
    mac.update(key_bytes);
    mac.finalize().into_bytes().into()
}

pub fn verify_key_commitment(pin_key: &[u8; 32], key_bytes: &[u8], expected: &[u8; 32]) -> bool {
    let computed = key_commitment(pin_key, key_bytes);
    computed.ct_eq(expected).unwrap_u8() == 1
}

/// Detect server mix-and-match and ciphertext-to-plaintext decryption oracle attacks: verify no
/// `EncString` ciphertext appears twice anywhere in a sync payload (neither across distinct
/// ciphers/folders/collections NOR duplicated within the same cipher, e.g. copying `login.password`
/// into `cipher.name` or a non-secret `Text` field). Compares canonical decoded `(type, iv, ct, mac)`
/// digests so `02.` / `+2.` formatting variations cannot evade detection.
pub fn detect_duplicate_enc_strings<'a, I>(cipher_fields: I) -> VaultResult<()>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    let mut seen: BTreeMap<[u8; 32], &'a str> = BTreeMap::new();
    for (owner_id, enc_string) in cipher_fields {
        if enc_string.trim().is_empty() {
            continue;
        }
        let fp = crate::bitwarden::canonical_enc_string_fingerprint(enc_string);
        if let Some(prev_owner) = seen.insert(fp, owner_id) {
            return Err(VaultError::ScopeViolation(format!(
                "duplicate EncString detected across {prev_owner} and {owner_id} (possible mix-and-match or decryption oracle attack)"
            )));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CollectionScope {
    Excluded,
    TierA,
    TierB,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct StickyFlags {
    pub reprompt: bool,
    pub hide_passwords: bool,
    pub deleted: bool,
    pub frozen: bool,
}

impl StickyFlags {
    /// Flags can ONLY tighten once seen; server can never loosen them on subsequent syncs.
    pub fn merge_tighten(&mut self, current: &StickyFlags) {
        self.reprompt |= current.reprompt;
        self.hide_passwords |= current.hide_passwords;
        self.deleted |= current.deleted;
        self.frozen |= current.frozen;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldPin {
    pub field_ref: String,
    pub ct_hash_hex: String,
    pub env_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemPin {
    pub cipher_id: String,
    pub org_id: Option<String>,
    pub pinned_tier: SecretTier,
    pub field_pins: Vec<FieldPin>,
    pub item_key_commit_hex: Option<String>,
    /// User-pinned exact hosts (TOFU). Org-authored URIs/tags are never auto-trusted.
    pub host_pins: Vec<String>,
    pub auth_template: Option<String>,
    pub flags_seen: StickyFlags,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectivePolicyInput<'a> {
    pub decrypted_name: &'a str,
    pub folder_name: Option<&'a str>,
    pub current_collection_ids: &'a [String],
    pub collection_pins: &'a BTreeMap<String, CollectionScope>,
    pub item_pin: Option<&'a ItemPin>,
    pub current_flags: StickyFlags,
    pub org_env_tag: Option<&'a str>,
    pub changed_since_pin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectivePolicy {
    pub tier: SecretTier,
    pub max_exposure: ExposureClass,
    pub overnight_eligible: bool,
    pub deny_reason: Option<String>,
    pub warnings: Vec<String>,
}

/// Deterministic effective policy engine (A2.3).
/// Guarantees:
/// - Unpinned items or items in any unpinned/excluded collection => Tier A + warning.
/// - `deleted` or `frozen` => hard deny.
/// - `reprompt`, `prod` tag, prod name heuristic, or `Recovery & keys` folder => Tier A.
/// - `hide_passwords` => never plaintext, zero-exposure only.
/// - `overnight_eligible` => ONLY Tier B && !changed_since_pin && !deleted && !frozen.
pub fn compute_effective_policy(input: &EffectivePolicyInput<'_>) -> EffectivePolicy {
    let mut warnings = Vec::new();
    let mut flags = input
        .item_pin
        .map(|p| p.flags_seen.clone())
        .unwrap_or_default();
    flags.merge_tighten(&input.current_flags);

    if flags.deleted {
        return EffectivePolicy {
            tier: SecretTier::TierA,
            max_exposure: ExposureClass::Sealed,
            overnight_eligible: false,
            deny_reason: Some("item is deleted in vault".into()),
            warnings,
        };
    }
    if flags.frozen {
        return EffectivePolicy {
            tier: SecretTier::TierA,
            max_exposure: ExposureClass::Sealed,
            overnight_eligible: false,
            deny_reason: Some("item is frozen in scope ledger".into()),
            warnings,
        };
    }

    let mut tier = match input.item_pin {
        Some(pin) => pin.pinned_tier,
        None => {
            warnings.push("unpinned item: requires explicit classification (Tier A)".into());
            SecretTier::TierA
        }
    };

    // Collection membership check: unknown or TierA/Excluded collection forces Tier A.
    for col_id in input.current_collection_ids {
        match input.collection_pins.get(col_id) {
            Some(CollectionScope::TierB) => {}
            Some(CollectionScope::TierA) => {
                tier = SecretTier::TierA;
            }
            Some(CollectionScope::Excluded) | None => {
                tier = SecretTier::TierA;
                warnings.push(format!(
                    "item belongs to unpinned/excluded collection {col_id}"
                ));
            }
        }
    }

    if flags.reprompt {
        tier = SecretTier::TierA;
        warnings.push("master-password reprompt flag is set".into());
    }

    // Org tag can ONLY raise tier to Tier A, never lower it.
    if let Some(tag) = input.org_env_tag {
        let lower = tag.trim().to_ascii_lowercase();
        if lower == "prod" || lower == "production" || lower == "live" {
            tier = SecretTier::TierA;
        }
    }

    // Name heuristic check.
    let lower_name = input.decrypted_name.to_ascii_lowercase();
    if PROD_NAME_HEURISTICS.iter().any(|h| {
        lower_name
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|tok| tok == *h)
    }) {
        tier = SecretTier::TierA;
    }

    // Personal "Recovery & keys" folder is always Tier A.
    if let Some(folder) = input.folder_name
        && folder.to_ascii_lowercase().contains("recovery")
    {
        tier = SecretTier::TierA;
    }

    if input.changed_since_pin {
        warnings.push("ciphertext hash changed since pin: re-verification required".into());
    }

    // Zero-exposure only: Bitwarden items never permit PlaintextBreakglass (both `hide_passwords`
    // and `TierB` require zero-exposure, and Bitwarden defaults to PlaceholderMitm even for Tier A).
    let max_exposure = ExposureClass::PlaceholderMitm;

    let overnight_eligible =
        tier == SecretTier::TierB && !input.changed_since_pin && !flags.deleted && !flags.frozen;

    EffectivePolicy {
        tier,
        max_exposure,
        overnight_eligible,
        deny_reason: None,
        warnings,
    }
}

/// Metadata + ciphertext reference for a single scoped Bitwarden field.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopeFieldMeta {
    pub name: String,
    /// `oni_proto::types::FieldKind`: 0=pw, 1=user, 2=totp, 3=hidden, 4=text, 5=sshPriv, 6=attachment
    pub kind: u8,
    pub secret: bool,
    /// Original Bitwarden Type-2 `EncString` (used when `item_key_64` is present so `ct_hash` is re-verified on decrypt).
    #[serde(default)]
    pub enc_string: Option<String>,
    pub ct_hash_hex: String,
    #[serde(default)]
    pub env_name: Option<String>,
}

/// Entry stored inside the encrypted Scope Keyring (encrypted with `K_scope`, NOT `UserKey`/`OrgKey`).
#[derive(Clone, Serialize, Deserialize)]
pub struct ScopeKeyringEntry {
    pub cipher_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub folder_name: Option<String>,
    #[serde(default)]
    pub org_id: Option<String>,
    #[serde(default)]
    pub org_name: Option<String>,
    #[serde(default)]
    pub provenance: u8,
    #[serde(default)]
    pub tier: Option<SecretTier>,
    #[serde(default)]
    pub host_pins: Vec<String>,
    #[serde(default)]
    pub field_meta: Vec<ScopeFieldMeta>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub changed_since_pin: bool,
    /// Per-item 64-byte `cipher.key` when available, otherwise None (uses snapshot values below).
    pub item_key_64: Option<Vec<u8>>,
    /// Approved field snapshots for items without `cipher.key`, keyed by field ref.
    pub approved_fields: BTreeMap<String, Vec<u8>>,
    /// Pinned ciphertext hashes per field ref.
    pub ct_hashes: BTreeMap<String, String>,
}

impl Drop for ScopeKeyringEntry {
    fn drop(&mut self) {
        if let Some(ref mut k) = self.item_key_64 {
            k.zeroize();
        }
        for v in self.approved_fields.values_mut() {
            v.zeroize();
        }
    }
}

/// Maintenance-only Bitwarden Vault Keyring encrypted under `K_maint` (NEVER loaded on daily
/// approval path — ONLY loaded during vault enrollment, collection scope changes, or key refresh).
#[derive(Clone, Serialize, Deserialize)]
pub struct MaintVaultKeyring {
    pub server_url: String,
    pub email: String,
    pub device_identifier: String,
    pub kdf_type: u8,
    pub kdf_iterations: u32,
    pub kdf_memory_mib: Option<u32>,
    pub kdf_parallelism: Option<u32>,
    pub user_key_64: Vec<u8>,
    pub org_keys: BTreeMap<String, Vec<u8>>,
    /// `org_id -> hex(HMAC-SHA256(pin_key_32, org_key_64))` pinned at enrollment.
    pub org_key_pins: BTreeMap<String, String>,
    pub pin_key_32: [u8; 32],
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub access_token_expires_at: u64,
    #[serde(default)]
    pub collection_pins: BTreeMap<String, CollectionScope>,
    #[serde(default)]
    pub item_pins: BTreeMap<String, ItemPin>,
}

impl Drop for MaintVaultKeyring {
    fn drop(&mut self) {
        self.user_key_64.zeroize();
        for k in self.org_keys.values_mut() {
            k.zeroize();
        }
        self.pin_key_32.zeroize();
        if let Some(ref mut t) = self.access_token {
            t.zeroize();
        }
        if let Some(ref mut t) = self.refresh_token {
            t.zeroize();
        }
    }
}

impl MaintVaultKeyring {
    pub fn seal(&self, k_maint: &[u8; 32]) -> VaultResult<Vec<u8>> {
        let json = Zeroizing::new(
            serde_json::to_vec(self).map_err(|e| VaultError::DecryptFailed(e.to_string()))?,
        );
        let cipher = <Aes256Gcm as AeadKeyInit>::new_from_slice(k_maint)
            .map_err(|_| VaultError::DecryptFailed("aes-gcm init".into()))?;
        let mut nonce_bytes = [0u8; 12];
        SysRng
            .try_fill_bytes(&mut nonce_bytes)
            .map_err(|e| VaultError::DecryptFailed(format!("os rng failed: {e}")))?;
        let ct = cipher
            .encrypt(&Nonce::from(nonce_bytes), json.as_slice())
            .map_err(|_| VaultError::DecryptFailed("maint keyring seal failed".into()))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    pub fn open(sealed: &[u8], k_maint: &[u8; 32]) -> VaultResult<Self> {
        if sealed.len() < 12 + 16 {
            return Err(VaultError::MalformedCipher(
                "truncated maint keyring".into(),
            ));
        }
        let cipher = <Aes256Gcm as AeadKeyInit>::new_from_slice(k_maint)
            .map_err(|_| VaultError::DecryptFailed("aes-gcm init".into()))?;
        let nonce: [u8; 12] = sealed[..12].try_into().expect("checked >= 28 bytes");
        let pt = Zeroizing::new(
            cipher
                .decrypt(&Nonce::from(nonce), &sealed[12..])
                .map_err(|_| VaultError::DecryptFailed("maint keyring open failed".into()))?,
        );
        serde_json::from_slice(&pt).map_err(|e| VaultError::DecryptFailed(e.to_string()))
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct ScopeKeyring {
    pub entries: BTreeMap<String, ScopeKeyringEntry>,
}

impl Drop for ScopeKeyring {
    fn drop(&mut self) {
        self.entries.clear();
    }
}

impl ScopeKeyring {
    pub fn seal(&self, k_scope: &[u8; 32]) -> VaultResult<Vec<u8>> {
        let json = Zeroizing::new(
            serde_json::to_vec(self).map_err(|e| VaultError::DecryptFailed(e.to_string()))?,
        );
        let cipher = <Aes256Gcm as AeadKeyInit>::new_from_slice(k_scope)
            .map_err(|_| VaultError::DecryptFailed("aes-gcm init".into()))?;
        let mut nonce_bytes = [0u8; 12];
        SysRng
            .try_fill_bytes(&mut nonce_bytes)
            .map_err(|e| VaultError::DecryptFailed(format!("os rng failed: {e}")))?;
        let ct = cipher
            .encrypt(&Nonce::from(nonce_bytes), json.as_slice())
            .map_err(|_| VaultError::DecryptFailed("scope keyring seal failed".into()))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    pub fn open(sealed: &[u8], k_scope: &[u8; 32]) -> VaultResult<Self> {
        if sealed.len() < 12 + 16 {
            return Err(VaultError::MalformedCipher(
                "truncated scope keyring".into(),
            ));
        }
        let cipher = <Aes256Gcm as AeadKeyInit>::new_from_slice(k_scope)
            .map_err(|_| VaultError::DecryptFailed("aes-gcm init".into()))?;
        let nonce: [u8; 12] = sealed[..12].try_into().expect("checked >= 28 bytes");
        let pt = Zeroizing::new(
            cipher
                .decrypt(&Nonce::from(nonce), &sealed[12..])
                .map_err(|_| VaultError::DecryptFailed("scope keyring open failed".into()))?,
        );
        serde_json::from_slice(&pt).map_err(|e| VaultError::DecryptFailed(e.to_string()))
    }

    pub fn extract_item_key(&self, cipher_id: &str) -> VaultResult<Option<SymmetricKey64>> {
        match self
            .entries
            .get(cipher_id)
            .and_then(|e| e.item_key_64.as_ref())
        {
            Some(bytes) => Ok(Some(SymmetricKey64::from_bytes(bytes)?)),
            None => Ok(None),
        }
    }
}

/// Set of allowed Bitwarden HTTP endpoints for our strictly read-only client (defeats account recovery
/// / member confirmation key substitution attacks).
pub fn is_allowed_bitwarden_endpoint(method: &str, path: &str) -> bool {
    let m = method.to_ascii_uppercase();
    let p = path.split('?').next().unwrap_or(path);
    let lower = p.to_ascii_lowercase();
    if p.contains("..")
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
        || p.contains('\\')
    {
        return false;
    }
    match (m.as_str(), p) {
        (
            "POST",
            "/identity/accounts/prelogin" | "/accounts/prelogin" | "/api/accounts/prelogin",
        ) => true,
        ("POST", "/identity/connect/token" | "/connect/token") => true,
        ("GET", "/api/config" | "/config") => true,
        ("GET", "/api/sync" | "/sync") => true,
        ("GET", "/api/accounts/revision-date" | "/accounts/revision-date") => true,
        ("POST", "/api/auth-requests" | "/auth-requests") => true,
        ("GET", p)
            if p.starts_with("/api/ciphers/")
                || p.starts_with("/ciphers/")
                || p.starts_with("/api/auth-requests/")
                || p.starts_with("/auth-requests/") =>
        {
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_name_rce_guard_blocks_coworker_attacks() {
        assert!(validate_env_var_name("CF_USER_API_KEY").is_ok());
        assert!(validate_env_var_name("JMANGO_GITLAB_API_PAT").is_ok());
        for dangerous in [
            "NODE_OPTIONS",
            "GIT_SSH_COMMAND",
            "DYLD_INSERT_LIBRARIES",
            "LD_PRELOAD",
            "BASH_ENV",
            "PATH",
            "SSL_CERT_FILE",
            "KUBECONFIG",
            "HTTPS_PROXY",
            "NPM_CONFIG_REGISTRY",
            "PYTHONPATH",
            "BW_SESSION",
            "ONICODE_BROKER_SOCKET",
            "lower_case",
            "1BAD",
        ] {
            assert!(
                validate_env_var_name(dangerous).is_err(),
                "{dangerous} should have been rejected"
            );
        }
    }

    #[test]
    fn uri_cleaner_strips_credentials_and_webhook_paths() {
        assert_eq!(
            extract_clean_hostname(
                "https://user:secret@api.cloudflare.com/client/v4?token=abc",
                false
            ),
            Some("api.cloudflare.com".into())
        );
        assert_eq!(
            extract_clean_hostname("https://hooks.slack.com/services/T00/B00/SECRET", false),
            Some("hooks.slack.com".into())
        );
        assert_eq!(extract_clean_hostname("https://*.pages.dev", false), None);
        assert_eq!(extract_clean_hostname("https://192.168.1.1", false), None);
        assert_eq!(
            extract_clean_hostname("https://192.168.1.1/login", true),
            Some("192.168.1.1".into())
        );
    }

    #[test]
    fn duplicate_enc_string_detector_catches_mix_and_match() {
        let ok = [("c1", "2.iv1|ct1|mac1"), ("c2", "2.iv2|ct2|mac2")];
        assert!(detect_duplicate_enc_strings(ok).is_ok());

        let attack = [("c1", "2.iv1|ct1|mac1"), ("c2", "2.iv1|ct1|mac1")];
        assert!(detect_duplicate_enc_strings(attack).is_err());
    }

    #[test]
    fn effective_policy_strictly_protects_main_org() {
        let mut col_pins = BTreeMap::new();
        col_pins.insert("col-dev".into(), CollectionScope::TierB);
        col_pins.insert("col-prod".into(), CollectionScope::TierA);

        let dev_pin = ItemPin {
            cipher_id: "c-dev".into(),
            org_id: Some("org-main".into()),
            pinned_tier: SecretTier::TierB,
            field_pins: vec![],
            item_key_commit_hex: None,
            host_pins: vec!["api.newrelic.com".into()],
            auth_template: None,
            flags_seen: StickyFlags::default(),
        };

        // Valid Tier B dev item -> overnight eligible
        let p = compute_effective_policy(&EffectivePolicyInput {
            decrypted_name: "env: New Relic (staging)",
            folder_name: Some("Dev env"),
            current_collection_ids: &["col-dev".into()],
            collection_pins: &col_pins,
            item_pin: Some(&dev_pin),
            current_flags: StickyFlags::default(),
            org_env_tag: Some("staging"),
            changed_since_pin: false,
        });
        assert_eq!(p.tier, SecretTier::TierB);
        assert!(p.overnight_eligible);

        // Coworker adds item to unpinned/prod collection -> escalates to Tier A, blocks overnight!
        let p_esc = compute_effective_policy(&EffectivePolicyInput {
            decrypted_name: "env: New Relic (staging)",
            folder_name: Some("Dev env"),
            current_collection_ids: &["col-dev".into(), "col-prod".into()],
            collection_pins: &col_pins,
            item_pin: Some(&dev_pin),
            current_flags: StickyFlags::default(),
            org_env_tag: Some("staging"),
            changed_since_pin: false,
        });
        assert_eq!(p_esc.tier, SecretTier::TierA);
        assert!(!p_esc.overnight_eligible);

        // Ciphertext changed since pin (coworker swapped credential!) -> blocks overnight!
        let p_changed = compute_effective_policy(&EffectivePolicyInput {
            decrypted_name: "env: New Relic (staging)",
            folder_name: Some("Dev env"),
            current_collection_ids: &["col-dev".into()],
            collection_pins: &col_pins,
            item_pin: Some(&dev_pin),
            current_flags: StickyFlags::default(),
            org_env_tag: Some("staging"),
            changed_since_pin: true,
        });
        assert!(!p_changed.overnight_eligible);
        assert!(!p_changed.warnings.is_empty());

        // `hide_passwords` flag enforces zero-exposure (never PlaintextBreakglass).
        let p_hide = compute_effective_policy(&EffectivePolicyInput {
            decrypted_name: "env: New Relic (staging)",
            folder_name: Some("Dev env"),
            current_collection_ids: &["col-dev".into()],
            collection_pins: &col_pins,
            item_pin: Some(&dev_pin),
            current_flags: StickyFlags {
                hide_passwords: true,
                ..StickyFlags::default()
            },
            org_env_tag: Some("staging"),
            changed_since_pin: false,
        });
        assert_eq!(p_hide.max_exposure, ExposureClass::PlaceholderMitm);
    }

    #[test]
    fn scope_keyring_seals_and_opens_with_k_scope() {
        let mut kr = ScopeKeyring::default();
        kr.entries.insert(
            "cipher-1".into(),
            ScopeKeyringEntry {
                cipher_id: "cipher-1".into(),
                name: "Test Item".into(),
                folder_name: None,
                org_id: None,
                org_name: None,
                provenance: 0,
                tier: Some(SecretTier::TierB),
                host_pins: vec![],
                field_meta: vec![],
                pinned: true,
                changed_since_pin: false,
                item_key_64: Some(vec![0x77; 64]),
                approved_fields: BTreeMap::new(),
                ct_hashes: BTreeMap::new(),
            },
        );
        let k_scope = [0x99u8; 32];
        let sealed = kr.seal(&k_scope).unwrap();
        let opened = ScopeKeyring::open(&sealed, &k_scope).unwrap();
        assert!(opened.extract_item_key("cipher-1").unwrap().is_some());
        assert!(ScopeKeyring::open(&sealed, &[0x11u8; 32]).is_err());

        // Flip 1 bit in ciphertext -> AEAD authentication failure.
        let mut tampered_ct = sealed.clone();
        let last = tampered_ct.len() - 1;
        tampered_ct[last] ^= 0x01;
        assert!(ScopeKeyring::open(&tampered_ct, &k_scope).is_err());

        // Flip 1 bit in nonce -> AEAD authentication failure.
        let mut tampered_nonce = sealed.clone();
        tampered_nonce[0] ^= 0x01;
        assert!(ScopeKeyring::open(&tampered_nonce, &k_scope).is_err());

        // Truncated buffer -> MalformedCipher.
        assert!(matches!(
            ScopeKeyring::open(&sealed[..16], &k_scope),
            Err(VaultError::MalformedCipher(_))
        ));
    }

    #[test]
    fn read_only_bitwarden_endpoint_allowlist() {
        assert!(is_allowed_bitwarden_endpoint(
            "POST",
            "/identity/connect/token"
        ));
        assert!(is_allowed_bitwarden_endpoint(
            "GET",
            "/api/sync?excludeDomains=true"
        ));
        assert!(!is_allowed_bitwarden_endpoint("POST", "/api/ciphers"));
        assert!(!is_allowed_bitwarden_endpoint(
            "PUT",
            "/api/organizations/1/users/2/confirm"
        ));
        assert!(!is_allowed_bitwarden_endpoint(
            "POST",
            "/api/organizations/1/users/2/reset-password-enrollment"
        ));
    }

    #[test]
    fn duplicate_enc_string_blocks_same_cipher_decryption_oracle() {
        let same_cipher = vec![
            ("cipher-1", "2.AAAAAAAAAAAAAAAAAAAAAA==|BBBB|CCCC"),
            ("cipher-1", "02.AAAAAAAAAAAAAAAAAAAAAA==|BBBB|CCCC"),
        ];
        assert!(detect_duplicate_enc_strings(same_cipher).is_err());
    }
}
