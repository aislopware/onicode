use ed25519_dalek::{
    Signature as EdSignature, Signer as _, SigningKey as EdSigningKey, Verifier as _,
    VerifyingKey as EdVerifyingKey,
};
use hpke::{
    Deserializable, OpModeR, OpModeS, Serializable, aead::ChaCha20Poly1305, kdf::HkdfSha256,
    kem::X25519HkdfSha256,
};
use p256::ecdsa::{
    Signature as P256Signature, SigningKey as P256SigningKey, VerifyingKey as P256VerifyingKey,
};
use p256::elliptic_curve::scalar::IsHigh as _;
use rand::{
    SeedableRng as _,
    rngs::{StdRng, SysRng},
};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::{
    ProtoError, ProtoResult,
    cbor::{
        decode_canonical, decode_canonical_with_limit, encode_canonical,
        encode_canonical_with_limit,
    },
    types::{
        AdminActionPayload, CatalogPublishPayload, Descriptor, LedgerEntry, NarrowedPolicy,
        OvernightPassRequest, PairingRegistration, SealedPlaintext, SealedValue, SignedAdminAction,
        SignedCatalogPublish, SignedDescriptor, SignedLedgerEntry, SignedOvernightPassRequest,
        SignedPairingRegistration, TAG_ACTION, TAG_CATALOG, TAG_DESCRIPTOR, TAG_DESCRIPTOR_DEV,
        TAG_DESCRIPTOR_MANAGED, TAG_LEDGER, TAG_OVERNIGHT_PASS, TAG_PAIR,
    },
};

pub const MAX_CATALOG_OBJECT_BYTES: usize = 2 * 1024 * 1024; // 2 MiB for metadata-only vault catalogs

pub const HPKE_INFO: &[u8] = b"oni/seal/v1";

/// Domain-separated message: `tag || 0x00 || payload`.
pub fn domain_separated(tag: &str, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(tag.len() + 1 + payload.len());
    out.extend_from_slice(tag.as_bytes());
    out.push(0x00);
    out.extend_from_slice(payload);
    out
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// `brokerId = SHA-256(ed25519_pk || x25519_pk)[..16]`.
pub fn compute_broker_id(ed_pk: &[u8; 32], kem_pk: &[u8; 32]) -> [u8; 16] {
    let mut hasher = Sha256::new();
    hasher.update(ed_pk);
    hasher.update(kem_pk);
    let digest: [u8; 32] = hasher.finalize().into();
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

pub fn compute_approver_key_id(p256_sec1_pk: &[u8]) -> [u8; 16] {
    let digest = sha256(p256_sec1_pk);
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

/// Derive a deterministic 6-digit Short Authentication String (`XXX-XXX`) for out-of-band
/// verification during hardware approver pairing.
pub fn compute_pairing_sas(
    broker_ed_pk: &[u8; 32],
    broker_kem_pk: &[u8; 32],
    appr_sig_pk_sec1: &[u8],
    challenge_nonce: &[u8],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(TAG_PAIR.as_bytes());
    hasher.update([0u8]);
    hasher.update(broker_ed_pk);
    hasher.update(broker_kem_pk);
    hasher.update(appr_sig_pk_sec1);
    hasher.update(challenge_nonce);
    let digest: [u8; 32] = hasher.finalize().into();
    let num = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{:03}-{:03}", num / 1000, num % 1000)
}

/// Sign a canonical `Descriptor` with the broker's Ed25519 key.
pub fn sign_descriptor(
    signing_key: &EdSigningKey,
    descriptor: &Descriptor,
) -> ProtoResult<SignedDescriptor> {
    let desc_cbor = encode_canonical(descriptor)?;
    let msg = domain_separated(&descriptor.tag, &desc_cbor);
    let sig = signing_key.sign(&msg);
    Ok(SignedDescriptor {
        desc_cbor,
        ed_sig: sig.to_bytes().to_vec(),
    })
}

/// Verify a `SignedDescriptor` with the pinned broker Ed25519 public key.
/// Accepts both `TAG_DESCRIPTOR` (Tier B isolated UID) and `TAG_DESCRIPTOR_MANAGED` (Tier A managed).
/// When `allow_dev_tag` is `false` (production approvers), dev-tagged descriptors are rejected.
pub fn verify_descriptor(
    verifying_key: &EdVerifyingKey,
    signed: &SignedDescriptor,
    allow_dev_tag: bool,
) -> ProtoResult<(Descriptor, [u8; 32])> {
    let desc: Descriptor = decode_canonical(&signed.desc_cbor)?;
    let tag_allowed = desc.tag == TAG_DESCRIPTOR
        || desc.tag == TAG_DESCRIPTOR_MANAGED
        || (allow_dev_tag && desc.tag == TAG_DESCRIPTOR_DEV);
    if !tag_allowed {
        return Err(ProtoError::InvalidTag {
            expected: TAG_DESCRIPTOR,
            actual: desc.tag,
        });
    }
    let sig_bytes: [u8; 64] = signed
        .ed_sig
        .as_slice()
        .try_into()
        .map_err(|_| ProtoError::InvalidKeyOrSigLength)?;
    let sig = EdSignature::from_bytes(&sig_bytes);
    let msg = domain_separated(&desc.tag, &signed.desc_cbor);
    verifying_key
        .verify(&msg, &sig)
        .map_err(|_| ProtoError::SignatureInvalid)?;
    let desc_hash = sha256(&signed.desc_cbor);
    Ok((desc, desc_hash))
}

/// Verify an approver-signed metadata-only catalog snapshot (`TAG_CATALOG`).
pub fn verify_signed_catalog_publish(
    verifying_key: &P256VerifyingKey,
    expected_broker_id: &[u8; 16],
    signed: &SignedCatalogPublish,
) -> ProtoResult<CatalogPublishPayload> {
    verify_p256_low_s(
        verifying_key,
        TAG_CATALOG,
        &signed.payload_cbor,
        &signed.ecdsa_sig,
    )?;
    let payload: CatalogPublishPayload =
        decode_canonical_with_limit(&signed.payload_cbor, MAX_CATALOG_OBJECT_BYTES)?;
    if payload.tag != TAG_CATALOG {
        return Err(ProtoError::InvalidTag {
            expected: TAG_CATALOG,
            actual: payload.tag,
        });
    }
    if payload.broker_id.as_slice() != expected_broker_id.as_slice() {
        return Err(ProtoError::InvalidField("broker_id mismatch".into()));
    }
    Ok(payload)
}

/// Verify an approver-signed Overnight Pass creation request (`TAG_OVERNIGHT_PASS`).
pub fn verify_signed_overnight_pass(
    verifying_key: &P256VerifyingKey,
    expected_broker_id: &[u8; 16],
    signed: &SignedOvernightPassRequest,
) -> ProtoResult<OvernightPassRequest> {
    verify_p256_low_s(
        verifying_key,
        TAG_OVERNIGHT_PASS,
        &signed.req_cbor,
        &signed.ecdsa_sig,
    )?;
    let req: OvernightPassRequest = decode_canonical(&signed.req_cbor)?;
    if req.tag != TAG_OVERNIGHT_PASS {
        return Err(ProtoError::InvalidTag {
            expected: TAG_OVERNIGHT_PASS,
            actual: req.tag,
        });
    }
    if req.broker_id.as_slice() != expected_broker_id.as_slice() {
        return Err(ProtoError::InvalidField("broker_id mismatch".into()));
    }
    Ok(req)
}

/// Verify an approver-signed admin/revocation action (`TAG_ACTION`).
/// `key_role == 1` (`apprRevoke`, presence-free) is strictly limited to downgrade actions
/// (`revoke_grant`, `revoke_all`). Privilege/recovery actions require `key_role == 0` (`apprSig`).
pub fn verify_signed_admin_action(
    sig_vk: &P256VerifyingKey,
    revoke_vk: &P256VerifyingKey,
    expected_broker_id: &[u8; 16],
    signed: &SignedAdminAction,
) -> ProtoResult<AdminActionPayload> {
    let payload: AdminActionPayload = decode_canonical(&signed.action_cbor)?;
    if payload.tag != TAG_ACTION {
        return Err(ProtoError::InvalidTag {
            expected: TAG_ACTION,
            actual: payload.tag,
        });
    }
    if payload.broker_id.as_slice() != expected_broker_id.as_slice() {
        return Err(ProtoError::InvalidField("broker_id mismatch".into()));
    }
    let vk = match signed.key_role {
        0 => sig_vk,
        1 => {
            if !matches!(
                payload.action.as_str(),
                "revoke_grant" | "revoke_all" | "freeze_item"
            ) {
                return Err(ProtoError::InvalidField(format!(
                    "presence-free revoke key not permitted for action '{}'",
                    payload.action
                )));
            }
            revoke_vk
        }
        other => {
            return Err(ProtoError::InvalidField(format!(
                "unknown admin key_role {other}"
            )));
        }
    };
    verify_p256_low_s(vk, TAG_ACTION, &signed.action_cbor, &signed.ecdsa_sig)?;
    Ok(payload)
}

/// Verify an approver-signed Scope Ledger entry (`TAG_LEDGER`), bound to `expected_broker_id`.
/// `key_role == 1` (`apprRevoke`) is ONLY permitted for tightening ops (`Unpin`, `Freeze`, `RevokeAll`).
pub fn verify_signed_ledger_entry(
    sig_vk: &P256VerifyingKey,
    revoke_vk: &P256VerifyingKey,
    expected_broker_id: &[u8; 16],
    signed: &SignedLedgerEntry,
) -> ProtoResult<(LedgerEntry, [u8; 32])> {
    let entry: LedgerEntry = decode_canonical(&signed.entry_cbor)?;
    if entry.tag != TAG_LEDGER {
        return Err(ProtoError::InvalidTag {
            expected: TAG_LEDGER,
            actual: entry.tag,
        });
    }
    if entry.broker_id.as_slice() != expected_broker_id.as_slice() {
        return Err(ProtoError::InvalidField(
            "ledger entry broker_id mismatch".into(),
        ));
    }
    let vk = match signed.key_role {
        0 => sig_vk,
        1 => {
            if !matches!(entry.op_kind.as_str(), "Unpin" | "Freeze" | "RevokeAll") {
                return Err(ProtoError::InvalidField(format!(
                    "presence-free revoke key cannot sign ledger op '{}'",
                    entry.op_kind
                )));
            }
            revoke_vk
        }
        other => {
            return Err(ProtoError::InvalidField(format!(
                "unknown ledger key_role {other}"
            )));
        }
    };
    verify_p256_low_s(vk, TAG_LEDGER, &signed.entry_cbor, &signed.ecdsa_sig)?;
    let entry_hash = sha256(&signed.entry_cbor);
    Ok((entry, entry_hash))
}

/// Verify a self-signed hardware approver pairing registration (`TAG_PAIR`).
pub fn verify_signed_pairing_registration(
    expected_broker_id: &[u8; 16],
    expected_nonce: &[u8],
    signed: &SignedPairingRegistration,
) -> ProtoResult<PairingRegistration> {
    let reg: PairingRegistration = decode_canonical(&signed.reg_cbor)?;
    if reg.tag != TAG_PAIR {
        return Err(ProtoError::InvalidTag {
            expected: TAG_PAIR,
            actual: reg.tag,
        });
    }
    if reg.broker_id.as_slice() != expected_broker_id.as_slice() {
        return Err(ProtoError::InvalidField("broker_id mismatch".into()));
    }
    if reg.challenge_nonce.as_slice() != expected_nonce {
        return Err(ProtoError::InvalidField("challenge_nonce mismatch".into()));
    }
    let expected_key_id = compute_approver_key_id(&reg.sig_pk_sec1);
    if reg.appr_key_id.as_slice() != expected_key_id.as_slice() {
        return Err(ProtoError::InvalidField(
            "appr_key_id does not match SHA-256(sig_pk_sec1)[..16]".into(),
        ));
    }
    let vk = P256VerifyingKey::from_sec1_bytes(&reg.sig_pk_sec1)
        .map_err(|_| ProtoError::InvalidKeyOrSigLength)?;
    // Also validate revoke_pk_sec1 is a valid SEC1 P-256 public key.
    let _ = P256VerifyingKey::from_sec1_bytes(&reg.revoke_pk_sec1)
        .map_err(|_| ProtoError::InvalidKeyOrSigLength)?;
    verify_p256_low_s(&vk, TAG_PAIR, &signed.reg_cbor, &signed.ecdsa_sig)?;
    Ok(reg)
}

pub fn encode_catalog_object<T: minicbor::Encode<()>>(value: &T) -> ProtoResult<Vec<u8>> {
    encode_canonical_with_limit(value, MAX_CATALOG_OBJECT_BYTES)
}

/// Sign `tag || 0x00 || payload` with a P-256 ECDSA key, producing a low-S normalized 64-byte `r || s`.
pub fn sign_p256_low_s(signing_key: &P256SigningKey, tag: &str, payload: &[u8]) -> [u8; 64] {
    let msg = domain_separated(tag, payload);
    let sig: P256Signature = signing_key.sign(&msg);
    sig.normalize_s().to_bytes().into()
}

/// Verify a 64-byte raw `r || s` P-256 ECDSA signature, strictly rejecting high-S signatures.
pub fn verify_p256_low_s(
    verifying_key: &P256VerifyingKey,
    tag: &str,
    payload: &[u8],
    sig_raw: &[u8],
) -> ProtoResult<()> {
    let sig = P256Signature::from_slice(sig_raw).map_err(|_| ProtoError::InvalidKeyOrSigLength)?;
    if bool::from(sig.s().is_high()) {
        return Err(ProtoError::HighSEcdsaSignature);
    }
    let msg = domain_separated(tag, payload);
    verifying_key
        .verify(&msg, &sig)
        .map_err(|_| ProtoError::SignatureInvalid)
}

/// Build HPKE AAD binding the sealed value to `(desc_hash, field_idx, appr_key_id)`.
pub fn hpke_aad(desc_hash: &[u8; 32], field_idx: u32, appr_key_id: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(32 + 4 + appr_key_id.len());
    aad.extend_from_slice(desc_hash);
    aad.extend_from_slice(&field_idx.to_be_bytes());
    aad.extend_from_slice(appr_key_id);
    aad
}

/// Generate an X25519 HPKE keypair `(secret_bytes, public_bytes)` using fallible OS entropy.
pub fn generate_hpke_keypair() -> ProtoResult<(Zeroizing<[u8; 32]>, [u8; 32])> {
    let mut rng = StdRng::try_from_rng(&mut SysRng)
        .map_err(|e| ProtoError::Hpke(format!("os rng failed: {e}")))?;
    let (sk, pk) = <X25519HkdfSha256 as hpke::Kem>::gen_keypair_with_rng(&mut rng);
    let mut sk_bytes = Zeroizing::new([0u8; 32]);
    sk.write_exact(&mut *sk_bytes);
    let mut pk_bytes = [0u8; 32];
    pk.write_exact(&mut pk_bytes);
    Ok((sk_bytes, pk_bytes))
}

/// HPKE Base seal (RFC 9180: X25519-HKDF-SHA256 / HKDF-SHA256 / ChaCha20-Poly1305)
/// of a `SealedPlaintext` to the broker's `seal_to` X25519 public key.
pub fn hpke_seal_value(
    recipient_pk_bytes: &[u8],
    desc_hash: &[u8; 32],
    field_idx: u32,
    appr_key_id: &[u8],
    plaintext: &SealedPlaintext,
) -> ProtoResult<SealedValue> {
    let recipient_pk = <X25519HkdfSha256 as hpke::Kem>::PublicKey::from_bytes(recipient_pk_bytes)
        .map_err(|e| ProtoError::Hpke(e.to_string()))?;
    let mut rng = StdRng::try_from_rng(&mut SysRng)
        .map_err(|e| ProtoError::Hpke(format!("os rng failed: {e}")))?;
    let (enc, mut sender_ctx) = hpke::setup_sender_with_rng::<
        ChaCha20Poly1305,
        HkdfSha256,
        X25519HkdfSha256,
    >(&OpModeS::Base, &recipient_pk, HPKE_INFO, &mut rng)
    .map_err(|e| ProtoError::Hpke(e.to_string()))?;

    let pt_bytes = Zeroizing::new(encode_canonical(plaintext)?);
    let aad = hpke_aad(desc_hash, field_idx, appr_key_id);
    let ct = sender_ctx
        .seal(&pt_bytes, &aad)
        .map_err(|e| ProtoError::Hpke(e.to_string()))?;

    Ok(SealedValue {
        field_idx,
        enc: enc.to_bytes().to_vec(),
        ct,
    })
}

/// HPKE Base open of a `SealedValue` using the broker's `seal_to` X25519 secret key.
pub fn hpke_open_value(
    recipient_sk_bytes: &[u8; 32],
    desc_hash: &[u8; 32],
    appr_key_id: &[u8],
    sealed: &SealedValue,
) -> ProtoResult<SealedPlaintext> {
    let sk = <X25519HkdfSha256 as hpke::Kem>::PrivateKey::from_bytes(recipient_sk_bytes)
        .map_err(|e| ProtoError::Hpke(e.to_string()))?;
    let enc = <X25519HkdfSha256 as hpke::Kem>::EncappedKey::from_bytes(&sealed.enc)
        .map_err(|e| ProtoError::Hpke(e.to_string()))?;

    let mut recv_ctx = hpke::setup_receiver::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base,
        &sk,
        &enc,
        HPKE_INFO,
    )
    .map_err(|e| ProtoError::Hpke(e.to_string()))?;

    let aad = hpke_aad(desc_hash, sealed.field_idx, appr_key_id);
    let pt_bytes = Zeroizing::new(
        recv_ctx
            .open(&sealed.ct, &aad)
            .map_err(|e| ProtoError::Hpke(e.to_string()))?,
    );
    decode_canonical(&pt_bytes)
}

fn lifetime_rank(mode: u8) -> Result<u8, ProtoError> {
    match mode {
        0 => Ok(0), // Once (most restrictive)
        1 => Ok(1), // Thread
        3 => Ok(2), // OvernightPass (hours)
        2 => Ok(3), // Standing (days, least restrictive)
        other => Err(ProtoError::NarrowingViolation(format!(
            "unknown lifetime mode {other}"
        ))),
    }
}

/// Verify that `narrowed` is strictly a subset (never an expansion) of `descriptor`.
pub fn verify_narrowing(descriptor: &Descriptor, narrowed: &NarrowedPolicy) -> ProtoResult<()> {
    if lifetime_rank(narrowed.lifetime.mode)? > lifetime_rank(descriptor.lifetime.mode)? {
        return Err(ProtoError::NarrowingViolation(
            "narrowed lifetime mode exceeds requested mode".into(),
        ));
    }
    if narrowed.lifetime.idle_secs > descriptor.lifetime.idle_secs
        || narrowed.lifetime.max_secs > descriptor.lifetime.max_secs
    {
        return Err(ProtoError::NarrowingViolation(
            "narrowed lifetime TTL exceeds requested TTL".into(),
        ));
    }
    // Narrowed policy cannot drop required time windows if descriptor specified any.
    if !descriptor.lifetime.windows.is_empty() {
        if narrowed.lifetime.windows.is_empty() {
            return Err(ProtoError::NarrowingViolation(
                "narrowed lifetime cannot drop required time windows".into(),
            ));
        }
        for nw in &narrowed.lifetime.windows {
            let covered = descriptor
                .lifetime
                .windows
                .iter()
                .any(|dw| dw.start_min == nw.start_min && dw.end_min == nw.end_min);
            if !covered {
                return Err(ProtoError::NarrowingViolation(
                    "narrowed time window not permitted by descriptor".into(),
                ));
            }
        }
    }
    if narrowed.budget.max_requests > descriptor.budget.max_requests
        || narrowed.budget.max_bytes > descriptor.budget.max_bytes
        || narrowed.budget.max_distinct_paths > descriptor.budget.max_distinct_paths
    {
        return Err(ProtoError::NarrowingViolation(
            "narrowed budget exceeds requested budget".into(),
        ));
    }
    for nr in &narrowed.routes {
        let matching = descriptor.routes.iter().find(|dr| {
            dr.host == nr.host
                && dr.port == nr.port
                && dr.tier == nr.tier
                && dr.template == nr.template
                && (!nr.allow_private_ip || dr.allow_private_ip)
                && nr.methods.iter().all(|m| dr.methods.contains(m))
                && !nr.path_globs.is_empty()
                && nr
                    .path_globs
                    .iter()
                    .all(|ng| dr.path_globs.iter().any(|dg| dg == ng || dg == "/**"))
                && (dr.ssh_host_key_sha256.is_empty()
                    || (!nr.ssh_host_key_sha256.is_empty()
                        && nr
                            .ssh_host_key_sha256
                            .iter()
                            .all(|fp| dr.ssh_host_key_sha256.contains(fp))))
        });
        if matching.is_none() {
            return Err(ProtoError::NarrowingViolation(format!(
                "narrowed route {}:{} not permitted by descriptor",
                nr.host, nr.port
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BudgetSpec, FieldRef, ItemReq, LifetimeSpec, OriginMeta, RouteRule};
    use p256::elliptic_curve::Generate as _;
    use rand::{rand_core::UnwrapErr, rngs::SysRng};

    fn sample_descriptor(kem_pk: [u8; 32]) -> Descriptor {
        Descriptor {
            tag: TAG_DESCRIPTOR.into(),
            broker_id: vec![0x11; 16],
            request_id: vec![0x22; 16],
            created_at: 1_797_000_000,
            expires_at: 1_797_000_900,
            nonce: vec![0x33; 16],
            origin: OriginMeta {
                thread_id: "thread:1".into(),
                run_id: "run:1".into(),
                scheduled_task_id: None,
            },
            agent_note: "Purge CDN cache".into(),
            items: vec![ItemReq {
                vault: 0,
                org_id: None,
                cipher_id: vec![0x44; 16],
                fields: vec![FieldRef {
                    kind: 3,
                    name: "CF_USER_API_KEY".into(),
                }],
            }],
            exposure: 1,
            routes: vec![RouteRule {
                host: "api.cloudflare.com".into(),
                port: 443,
                methods: vec!["GET".into(), "POST".into()],
                path_globs: vec!["/client/v4/zones/*/purge_cache".into()],
                template: "cloudflare".into(),
                tier: 1,
                allow_private_ip: false,
                ssh_host_key_sha256: vec![],
            }],
            lifetime: LifetimeSpec {
                mode: 1,
                idle_secs: 1800,
                max_secs: 28800,
                windows: vec![],
            },
            budget: BudgetSpec {
                max_requests: 50,
                max_bytes: 5_000_000,
                max_distinct_paths: 10,
            },
            seal_to: kem_pk.to_vec(),
            seal_kind: 0,
            ledger_head: vec![0x55; 32],
        }
    }

    #[test]
    fn ed25519_descriptor_and_hpke_roundtrip() {
        let ed_sk = EdSigningKey::generate(&mut UnwrapErr(SysRng));
        let ed_vk = ed_sk.verifying_key();
        let (kem_sk, kem_pk) = generate_hpke_keypair().unwrap();
        let desc = sample_descriptor(kem_pk);

        let signed = sign_descriptor(&ed_sk, &desc).unwrap();
        let (verified, desc_hash) = verify_descriptor(&ed_vk, &signed, false).unwrap();
        assert_eq!(verified, desc);

        let appr_id = vec![0x99; 16];
        let pt = SealedPlaintext {
            value: b"super-secret-cf-token".to_vec(),
            kind: 3,
            provenance: 0,
            ct_hash: vec![0xaa; 32],
            env_name: Some("CF_USER_API_KEY".into()),
        };
        let sealed = hpke_seal_value(&verified.seal_to, &desc_hash, 0, &appr_id, &pt).unwrap();
        let opened = hpke_open_value(&kem_sk, &desc_hash, &appr_id, &sealed).unwrap();
        assert_eq!(opened.value, b"super-secret-cf-token");

        // Wrong AAD (different field_idx) must fail AEAD verification.
        let mut tampered = sealed.clone();
        tampered.field_idx = 1;
        assert!(hpke_open_value(&kem_sk, &desc_hash, &appr_id, &tampered).is_err());
    }

    #[test]
    fn dev_tag_rejected_by_production_approver() {
        let ed_sk = EdSigningKey::generate(&mut UnwrapErr(SysRng));
        let (_, kem_pk) = generate_hpke_keypair().unwrap();
        let mut desc = sample_descriptor(kem_pk);
        desc.tag = TAG_DESCRIPTOR_DEV.into();
        let signed = sign_descriptor(&ed_sk, &desc).unwrap();
        assert!(matches!(
            verify_descriptor(&ed_sk.verifying_key(), &signed, false),
            Err(ProtoError::InvalidTag { .. })
        ));
        assert!(verify_descriptor(&ed_sk.verifying_key(), &signed, true).is_ok());
    }

    #[test]
    fn p256_low_s_sign_and_verify() {
        let sk = P256SigningKey::generate();
        let vk = *sk.verifying_key();
        let sig = sign_p256_low_s(&sk, "oni/grant/v1", b"payload");
        verify_p256_low_s(&vk, "oni/grant/v1", b"payload", &sig).unwrap();
        assert!(verify_p256_low_s(&vk, "oni/desc/v1", b"payload", &sig).is_err());

        // Construct the malleable high-S counterpart (r, n - s) and assert strict rejection.
        let parsed = P256Signature::from_slice(&sig).unwrap();
        let (r, s) = parsed.split_scalars();
        let high_s_sig = P256Signature::from_scalars(r, -s).unwrap();
        assert!(bool::from(high_s_sig.s().is_high()));
        assert!(matches!(
            verify_p256_low_s(&vk, "oni/grant/v1", b"payload", &high_s_sig.to_bytes()),
            Err(ProtoError::HighSEcdsaSignature)
        ));
    }

    #[test]
    fn rfc8032_ed25519_test_vector_1_and_cryptokit_interop() {
        // RFC 8032 §7.1 TEST 1 (empty message)
        let seed: [u8; 32] =
            hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
                .unwrap()
                .try_into()
                .unwrap();
        let expected_pk =
            hex::decode("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
                .unwrap();
        let expected_sig = hex::decode(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
             5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        .unwrap();

        let sk = EdSigningKey::from_bytes(&seed);
        let vk = sk.verifying_key();
        assert_eq!(vk.as_bytes(), expected_pk.as_slice());

        let sig = sk.sign(b"");
        assert_eq!(sig.to_bytes().as_slice(), expected_sig.as_slice());
        vk.verify(b"", &sig).unwrap();

        // Independently generated Apple CryptoKit Curve25519.Signing signature for the same key & b"".
        // CryptoKit uses hedged/randomized Ed25519 signing, so the bytes differ from RFC 8032's
        // deterministic `expected_sig` while still verifying under the same RFC 8032 public key.
        let cryptokit_sig_bytes: [u8; 64] = hex::decode(
            "c7bc3b6c8ac76697b353171190be5546bfd4301bd47204b7289c21306fcca007\
             dbee12baa37d6b35a65481261a6c1a91a84255190c97a31307c9637d97bc0106",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let cryptokit_sig = EdSignature::from_bytes(&cryptokit_sig_bytes);
        vk.verify(b"", &cryptokit_sig).unwrap();
    }

    #[test]
    fn rfc6979_p256_deterministic_vector_and_sec1_roundtrip() {
        // RFC 6979 Appendix A.2.5 (NIST P-256 + SHA-256)
        let priv_bytes: [u8; 32] =
            hex::decode("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721")
                .unwrap()
                .try_into()
                .unwrap();
        let sk = P256SigningKey::from_bytes(&priv_bytes.into()).unwrap();
        let sec1 = sk.verifying_key().to_sec1_point(false);
        assert_eq!(sec1.as_bytes().len(), 65);
        assert_eq!(sec1.as_bytes()[0], 0x04);
        let vk = P256VerifyingKey::from_sec1_bytes(sec1.as_bytes()).unwrap();

        let sig_sample: P256Signature = sk.sign(b"sample");
        let expected_sample = hex::decode(
            "efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716\
             f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8",
        )
        .unwrap();
        assert_eq!(sig_sample.to_bytes().as_slice(), expected_sample.as_slice());
        // RFC 6979 "sample" s is high-S; normalizing yields a low-S signature accepted by verify.
        assert!(bool::from(sig_sample.s().is_high()));
        let norm_sample = sig_sample.normalize_s();
        assert!(!bool::from(norm_sample.s().is_high()));
        vk.verify(b"sample", &norm_sample).unwrap();

        let sig_test: P256Signature = sk.sign(b"test");
        let expected_test = hex::decode(
            "f1abb023518351cd71d881567b1ea663ed3efcf6c5132b354f28d3b0b7d38367\
             019f4113742a2b14bd25926b49c649155f267e60d3814b4c0cc84250e46f0083",
        )
        .unwrap();
        assert_eq!(sig_test.to_bytes().as_slice(), expected_test.as_slice());
        assert!(!bool::from(sig_test.s().is_high()));
        vk.verify(b"test", &sig_test).unwrap();
    }

    #[test]
    fn rfc9180_hpke_base_cryptokit_interop_vector() {
        // Independently sealed by Apple CryptoKit HPKE.Sender (X25519-HKDF-SHA256 / HKDF-SHA256 / ChaCha20Poly1305)
        // using Onicode's exact HPKE_INFO ("oni/seal/v1").
        let sk_bytes =
            hex::decode("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20")
                .unwrap();
        let enc_bytes =
            hex::decode("47a10aa2dc34b79b3c3ddd2abe94d4535c42efd58395b67e3db6c0c2ce8ec737")
                .unwrap();
        let ct_bytes = hex::decode(
            "d2f31e83cc16966402ad6097dcce0ad24331b1beabe554a76451457bee889851\
             1da6dc4a934f13f262794b651df827",
        )
        .unwrap();

        let sk = <X25519HkdfSha256 as hpke::Kem>::PrivateKey::from_bytes(&sk_bytes).unwrap();
        let enc = <X25519HkdfSha256 as hpke::Kem>::EncappedKey::from_bytes(&enc_bytes).unwrap();
        let mut recv = hpke::setup_receiver::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &sk,
            &enc,
            HPKE_INFO,
        )
        .unwrap();
        let opened = recv.open(&ct_bytes, b"cryptokit-rust-interop-aad").unwrap();
        assert_eq!(opened, b"hello-from-apple-cryptokit-hpke");

        // Wrong AAD must fail AEAD authentication.
        let mut recv_bad = hpke::setup_receiver::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base,
            &sk,
            &enc,
            HPKE_INFO,
        )
        .unwrap();
        assert!(recv_bad.open(&ct_bytes, b"wrong-aad").is_err());
    }
}
