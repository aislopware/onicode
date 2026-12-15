#![forbid(unsafe_code)]

//! Deterministic CBOR protocol objects, domain-separated signatures (Ed25519 + P-256 low-S),
//! RFC 9180 HPKE sealing, and WYSIWYS approval summary rendering for Onicode's Zero-Exposure
//! Bitwarden Broker. Zero I/O.

pub mod cbor;
pub mod crypto;
pub mod summary;
pub mod types;

use thiserror::Error;

pub const MAX_SECURITY_OBJECT_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum ProtoError {
    #[error("security object exceeds {MAX_SECURITY_OBJECT_BYTES} byte limit")]
    ObjectTooLarge,
    #[error("cbor decode error: {0}")]
    CborDecode(String),
    #[error("cbor encode error: {0}")]
    CborEncode(String),
    #[error("non-canonical cbor encoding rejected")]
    NonCanonicalCbor,
    #[error("invalid protocol tag: expected {expected}, got {actual}")]
    InvalidTag {
        expected: &'static str,
        actual: String,
    },
    #[error("invalid key or signature length")]
    InvalidKeyOrSigLength,
    #[error("high-S ECDSA signature rejected")]
    HighSEcdsaSignature,
    #[error("signature verification failed")]
    SignatureInvalid,
    #[error("hpke operation failed: {0}")]
    Hpke(String),
    #[error("policy narrowing violation: {0}")]
    NarrowingViolation(String),
    #[error("invalid field value: {0}")]
    InvalidField(String),
}

pub type ProtoResult<T> = Result<T, ProtoError>;
