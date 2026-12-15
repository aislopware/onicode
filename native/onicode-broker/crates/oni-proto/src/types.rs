use minicbor::{Decode, Encode};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const TAG_DESCRIPTOR: &str = "oni/desc/v1";
pub const TAG_DESCRIPTOR_MANAGED: &str = "oni/desc/v1/managed";
pub const TAG_DESCRIPTOR_DEV: &str = "oni/desc/v1/dev";
pub const TAG_GRANT: &str = "oni/grant/v1";
pub const TAG_GRANT_BATCH: &str = "oni/grant/v1/batch";
pub const TAG_LEDGER: &str = "oni/ledger/v1";
pub const TAG_CATALOG: &str = "oni/catalog/v1";
pub const TAG_PAIR: &str = "oni/pair/v1";
pub const TAG_ACTION: &str = "oni/action/v1";
pub const TAG_OVERNIGHT_PASS: &str = "oni/overnight-pass/v1";

pub const BROKER_PROTOCOL_VERSION: u32 = 1;

pub const MAX_AGENT_NOTE_BYTES: usize = 280;
pub const MAX_DEFERRED_EXPIRY_SECS: u64 = 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(u8)]
pub enum SecretTier {
    /// Tier B: dev/staging non-destructive, eligible for standing grants / overnight pass (zero-exposure only).
    TierB = 0,
    /// Tier A: prod, Recovery & keys, browser login, sealed actions, unknown/unpinned — live biometric every-use ONLY.
    TierA = 1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum ExposureClass {
    /// Broker executes the request/action itself; agent never sees even a placeholder.
    Sealed = 1,
    /// Agent receives an opaque 192-bit placeholder; broker substitutes only on pinned host + header allowlist.
    PlaceholderMitm = 2,
    /// Plaintext break-glass (never allowed unattended; blocked for Bitwarden by default).
    PlaintextBreakglass = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum FieldKind {
    Password = 0,
    Username = 1,
    Totp = 2,
    Hidden = 3,
    Text = 4,
    SshPrivateKey = 5,
    Attachment = 6,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum LifetimeMode {
    Once = 0,
    Thread = 1,
    Standing = 2,
    OvernightPass = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum RouteTier {
    SealedFetch = 1,
    ReverseProxy = 2,
    MitmProxy = 3,
    SshAgent = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum SealKind {
    Ephemeral = 0,
    Static = 1,
    Pass = 2,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct OriginMeta {
    #[n(0)]
    pub thread_id: String,
    #[n(1)]
    pub run_id: String,
    #[n(2)]
    pub scheduled_task_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct FieldRef {
    /// 0=pw, 1=user, 2=totp, 3=hidden, 4=text, 5=sshPriv, 6=attachment
    #[n(0)]
    pub kind: u8,
    #[n(1)]
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct ItemReq {
    /// 0 = personal vault, 1 = organization vault
    #[n(0)]
    pub vault: u8,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub org_id: Option<Vec<u8>>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub cipher_id: Vec<u8>,
    #[n(3)]
    pub fields: Vec<FieldRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct RouteRule {
    /// Punycode normalized lowercase hostname (never wildcard).
    #[n(0)]
    pub host: String,
    #[n(1)]
    pub port: u16,
    #[n(2)]
    pub methods: Vec<String>,
    #[n(3)]
    pub path_globs: Vec<String>,
    #[n(4)]
    pub template: String,
    /// 1=sealed, 2=reverse, 3=mitm, 4=ssh
    #[n(5)]
    pub tier: u8,
    /// Explicitly permits private/internal enterprise IPs (RFC 1918 / tailnet) when approved by user.
    #[n(6)]
    #[serde(default)]
    pub allow_private_ip: bool,
    /// Pinned OpenSSH host key SHA-256 fingerprints (`SHA256:...`) required for `tier == 4` (SSH agent).
    #[n(7)]
    #[serde(default)]
    pub ssh_host_key_sha256: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct TimeWindow {
    /// Minutes since midnight UTC (0..1439)
    #[n(0)]
    pub start_min: u16,
    #[n(1)]
    pub end_min: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct LifetimeSpec {
    /// 0=once, 1=thread, 2=standing, 3=pass
    #[n(0)]
    pub mode: u8,
    #[n(1)]
    pub idle_secs: u64,
    #[n(2)]
    pub max_secs: u64,
    #[n(3)]
    pub windows: Vec<TimeWindow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct BudgetSpec {
    #[n(0)]
    pub max_requests: u32,
    #[n(1)]
    pub max_bytes: u64,
    #[n(2)]
    pub max_distinct_paths: u32,
}

/// Canonical Request Descriptor created & signed by `_onicode-broker`.
/// `seal_to` (per-request ephemeral X25519 pubkey or static broker KEM pubkey) is bound
/// inside the signed payload so the untrusted relay (`onicode-server`) cannot swap it.
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct Descriptor {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub broker_id: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub request_id: Vec<u8>,
    #[n(3)]
    pub created_at: u64,
    #[n(4)]
    pub expires_at: u64,
    #[n(5)]
    #[cbor(with = "minicbor::bytes")]
    pub nonce: Vec<u8>,
    #[n(6)]
    pub origin: OriginMeta,
    /// Claimed by untrusted server/agent; approver UI MUST label this "unverified".
    #[n(7)]
    pub agent_note: String,
    #[n(8)]
    pub items: Vec<ItemReq>,
    /// 1=sealed, 2=placeholder_mitm, 3=plaintext_breakglass
    #[n(9)]
    pub exposure: u8,
    #[n(10)]
    pub routes: Vec<RouteRule>,
    #[n(11)]
    pub lifetime: LifetimeSpec,
    #[n(12)]
    pub budget: BudgetSpec,
    /// 32-byte X25519 public key to HPKE-seal secrets to.
    #[n(13)]
    #[cbor(with = "minicbor::bytes")]
    pub seal_to: Vec<u8>,
    /// 0=ephemeral, 1=static, 2=pass
    #[n(14)]
    pub seal_kind: u8,
    /// 32-byte SHA-256 head of Scope Ledger known to broker.
    #[n(15)]
    #[cbor(with = "minicbor::bytes")]
    pub ledger_head: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedDescriptor {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub desc_cbor: Vec<u8>,
    /// 64-byte Ed25519 signature over `tag || 0x00 || desc_cbor`.
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ed_sig: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct NarrowedPolicy {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub items_mask: Vec<u8>,
    #[n(1)]
    pub routes: Vec<RouteRule>,
    #[n(2)]
    pub lifetime: LifetimeSpec,
    #[n(3)]
    pub budget: BudgetSpec,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SealedRef {
    #[n(0)]
    pub field_idx: u32,
    /// SHA-256 of the canonical `SealedValue` CBOR bytes.
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub env_hash: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct Decision {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub desc_hash: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(3)]
    pub counter: u64,
    #[n(4)]
    pub signed_at: u64,
    /// 0 = decline, 1 = approve
    #[n(5)]
    pub verdict: u8,
    #[n(6)]
    pub narrowed: NarrowedPolicy,
    #[n(7)]
    pub sealed: Vec<SealedRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedDecision {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub decision_cbor: Vec<u8>,
    /// 64-byte raw `r || s` P-256 ECDSA signature (strictly low-S normalized).
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
    #[n(2)]
    pub envelopes: Vec<SealedValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SealedValue {
    #[n(0)]
    pub field_idx: u32,
    /// 32-byte HPKE encapsulated X25519 key.
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub enc: Vec<u8>,
    /// HPKE ChaCha20-Poly1305 ciphertext + 16-byte tag.
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub ct: Vec<u8>,
}

/// Plaintext payload sealed inside `SealedValue.ct` (zeroized on drop).
#[derive(Clone, PartialEq, Eq, Encode, Decode, Zeroize, ZeroizeOnDrop)]
#[cbor(array)]
pub struct SealedPlaintext {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub value: Vec<u8>,
    #[n(1)]
    pub kind: u8,
    /// 0 = personal vault, 1 = org-shared
    #[n(2)]
    pub provenance: u8,
    #[n(3)]
    #[cbor(with = "minicbor::bytes")]
    pub ct_hash: Vec<u8>,
    #[n(4)]
    pub env_name: Option<String>,
}

/// Batch decision for Morning Digest Tier B approvals (1 biometric signature over sorted desc_hashes).
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct BatchDecision {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    pub desc_hashes: Vec<Vec<u8>>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(3)]
    pub counter: u64,
    #[n(4)]
    pub signed_at: u64,
    #[n(5)]
    pub decisions: Vec<Decision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedBatchDecision {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub batch_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
    #[n(2)]
    pub envelopes_per_decision: Vec<Vec<SealedValue>>,
}

/// Append-only Scope Ledger entry signed by approver (`apprSig` to raise privilege;
/// `apprRevoke` allowed for Unpin/Freeze/RevokeAll).
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct LedgerEntry {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    pub seq: u64,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub prev_hash: Vec<u8>,
    #[n(3)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(4)]
    pub signed_at: u64,
    /// Canonical JSON/CBOR operation payload (OrgKeyPin, CollectionPin, FolderPin, ItemPin, HostPin, Unpin, Freeze, RevokeAll).
    #[n(5)]
    pub op_kind: String,
    #[n(6)]
    #[cbor(with = "minicbor::bytes")]
    pub op_payload: Vec<u8>,
    /// Broker identity bound to this scope ledger so genesis entries cannot replay across brokers.
    #[n(7)]
    #[cbor(with = "minicbor::bytes")]
    #[serde(default)]
    pub broker_id: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedLedgerEntry {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub entry_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
    /// 0 = biometric apprSig, 1 = presence-free apprRevoke (ONLY valid for Unpin/Freeze/RevokeAll).
    #[n(2)]
    pub key_role: u8,
}

/// Approver-signed metadata-only Bitwarden catalog snapshot (production `catalog.publish_signed`).
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct CatalogPublishPayload {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub broker_id: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(3)]
    pub counter: u64,
    #[n(4)]
    pub published_at: u64,
    /// Metadata-only JSON array of catalog items (no secret values).
    #[n(5)]
    pub catalog_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedCatalogPublish {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub payload_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
}

/// Approver-signed Overnight Pass creation request (production `overnight.create_pass_signed`).
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct OvernightPassRequest {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub broker_id: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(3)]
    pub counter: u64,
    #[n(4)]
    pub signed_at: u64,
    #[n(5)]
    pub max_secs: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedOvernightPassRequest {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub req_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
}

/// Approver-signed administrative / revocation action (production `admin.action_signed`).
/// Actions:
/// - `"revoke_grant"` (target: grantId; `key_role` 0 or 1)
/// - `"revoke_all"` (target: empty; `key_role` 0 or 1)
/// - `"freeze_item"` (target: 16-byte cipher UUID/hex; `key_role` 0 or 1)
/// - `"revoke_approver"` (target: 16-byte appr_key_id b64url/hex; `key_role` 0)
/// - `"clear_unattended_suspension"` / `"clear_suspension"` (`key_role` 0)
/// - `"add_honey_item"` / `"remove_honey_item"` (target: 16-byte cipher UUID/hex; `key_role` 0)
/// - `"authorize_pairing"` (target: pairingId; `key_role` 0)
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct AdminActionPayload {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub broker_id: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(3)]
    pub counter: u64,
    #[n(4)]
    pub signed_at: u64,
    #[n(5)]
    pub action: String,
    #[n(6)]
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedAdminAction {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub action_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
    /// 0 = biometric apprSig, 1 = presence-free apprRevoke (ONLY allowed for revoke_grant / revoke_all).
    #[n(2)]
    pub key_role: u8,
}

/// Self-signed hardware approver registration bound to a broker pairing challenge nonce.
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct PairingRegistration {
    #[n(0)]
    pub tag: String,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub broker_id: Vec<u8>,
    #[n(2)]
    #[cbor(with = "minicbor::bytes")]
    pub challenge_nonce: Vec<u8>,
    #[n(3)]
    #[cbor(with = "minicbor::bytes")]
    pub appr_key_id: Vec<u8>,
    #[n(4)]
    #[cbor(with = "minicbor::bytes")]
    pub sig_pk_sec1: Vec<u8>,
    #[n(5)]
    #[cbor(with = "minicbor::bytes")]
    pub revoke_pk_sec1: Vec<u8>,
    #[n(6)]
    pub device_label: String,
    #[n(7)]
    pub signed_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode, Serialize, Deserialize)]
#[cbor(array)]
pub struct SignedPairingRegistration {
    #[n(0)]
    #[cbor(with = "minicbor::bytes")]
    pub reg_cbor: Vec<u8>,
    #[n(1)]
    #[cbor(with = "minicbor::bytes")]
    pub ecdsa_sig: Vec<u8>,
}
