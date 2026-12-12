use ed25519_dalek::{Signature as EdSignature, Signer as _, SigningKey as EdSigningKey, Verifier as _, VerifyingKey as EdVerifyingKey};
use hpke::{
    Deserializable, OpModeR, OpModeS, Serializable, aead::ChaCha20Poly1305, kdf::HkdfSha256,
    kem::X25519HkdfSha256,
};
use p256::ecdsa::{
    Signature as P256Signature, SigningKey as P256SigningKey, VerifyingKey as P256VerifyingKey,
};
use rand::RngCore as _;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

struct HpkeOsRng;
impl hpke::rand_core::RngCore for HpkeOsRng {
    fn next_u32(&mut self) -> u32 {
        rand::rngs::OsRng.next_u32()
    }
    fn next_u64(&mut self) -> u64 {
        rand::rngs::OsRng.next_u64()
    }
    fn fill_bytes(&mut self, dest: &mut [u8]) {
        rand::rngs::OsRng.fill_bytes(dest);
    }
}
impl hpke::rand_core::CryptoRng for HpkeOsRng {}

use crate::{
    ProtoError, ProtoResult,
    cbor::{decode_canonical, encode_canonical},
    types::{
        Descriptor, NarrowedPolicy, SealedPlaintext, SealedValue, SignedDescriptor,
        TAG_DESCRIPTOR, TAG_DESCRIPTOR_DEV,
    },
};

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
/// When `allow_dev_tag` is `false` (production approvers), dev-tagged descriptors are rejected.
pub fn verify_descriptor(
    verifying_key: &EdVerifyingKey,
    signed: &SignedDescriptor,
    allow_dev_tag: bool,
) -> ProtoResult<(Descriptor, [u8; 32])> {
    let desc: Descriptor = decode_canonical(&signed.desc_cbor)?;
    if desc.tag != TAG_DESCRIPTOR && !(allow_dev_tag && desc.tag == TAG_DESCRIPTOR_DEV) {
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

/// Sign `tag || 0x00 || payload` with a P-256 ECDSA key, producing a low-S normalized 64-byte `r || s`.
pub fn sign_p256_low_s(signing_key: &P256SigningKey, tag: &str, payload: &[u8]) -> [u8; 64] {
    let msg = domain_separated(tag, payload);
    let sig: P256Signature = signing_key.sign(&msg);
    let normalized = sig.normalize_s().unwrap_or(sig);
    normalized.to_bytes().into()
}

/// Verify a 64-byte raw `r || s` P-256 ECDSA signature, strictly rejecting high-S signatures.
pub fn verify_p256_low_s(
    verifying_key: &P256VerifyingKey,
    tag: &str,
    payload: &[u8],
    sig_raw: &[u8],
) -> ProtoResult<()> {
    let sig = P256Signature::from_slice(sig_raw).map_err(|_| ProtoError::InvalidKeyOrSigLength)?;
    if sig.normalize_s().is_some() {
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

/// Generate an X25519 HPKE keypair `(secret_bytes, public_bytes)`.
pub fn generate_hpke_keypair() -> (Zeroizing<[u8; 32]>, [u8; 32]) {
    let mut rng = HpkeOsRng;
    let (sk, pk) = <X25519HkdfSha256 as hpke::Kem>::gen_keypair(&mut rng);
    let sk_bytes: [u8; 32] = sk.to_bytes().as_slice().try_into().expect("32-byte X25519 sk");
    let pk_bytes: [u8; 32] = pk.to_bytes().as_slice().try_into().expect("32-byte X25519 pk");
    (Zeroizing::new(sk_bytes), pk_bytes)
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
    let mut rng = HpkeOsRng;
    let (enc, mut sender_ctx) = hpke::setup_sender::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256, _>(
        &OpModeS::Base,
        &recipient_pk,
        HPKE_INFO,
        &mut rng,
    )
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
                && nr.methods.iter().all(|m| dr.methods.contains(m))
                && !nr.path_globs.is_empty()
                && nr.path_globs.iter().all(|ng| {
                    dr.path_globs
                        .iter()
                        .any(|dg| dg == ng || dg == "/**")
                })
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
        let ed_sk = EdSigningKey::generate(&mut rand::rngs::OsRng);
        let ed_vk = ed_sk.verifying_key();
        let (kem_sk, kem_pk) = generate_hpke_keypair();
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
        let ed_sk = EdSigningKey::generate(&mut rand::rngs::OsRng);
        let (_, kem_pk) = generate_hpke_keypair();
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
        let sk = P256SigningKey::random(&mut rand::rngs::OsRng);
        let vk = *sk.verifying_key();
        let sig = sign_p256_low_s(&sk, "oni/grant/v1", b"payload");
        verify_p256_low_s(&vk, "oni/grant/v1", b"payload", &sig).unwrap();
        assert!(verify_p256_low_s(&vk, "oni/desc/v1", b"payload", &sig).is_err());
    }
}
