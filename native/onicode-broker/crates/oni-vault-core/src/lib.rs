//! Zero-IO Bitwarden 2026 cryptography, Main-Organization Scope Keyring/Ledger policy engine,
//! RFC 6238 TOTP, and C-ABI bridge shared across macOS Approver, iOS, Android, and Broker.

pub mod bitwarden;
pub mod ffi;
pub mod scope;
pub mod totp;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("kdf parameters below security floor: {0}")]
    KdfDowngrade(String),
    #[error("unauthenticated Type-0 EncString rejected")]
    UnauthenticatedCipherType,
    #[error("unsupported EncString type: {0}")]
    UnsupportedCipherType(u8),
    #[error("malformed EncString or EncBuffer: {0}")]
    MalformedCipher(String),
    #[error("hmac verification failed")]
    MacMismatch,
    #[error("decryption failed: {0}")]
    DecryptFailed(String),
    #[error("rsa decryption failed: {0}")]
    RsaFailed(String),
    #[error("attachment exceeds 5 MiB limit")]
    AttachmentTooLarge,
    #[error("invalid totp specification: {0}")]
    InvalidTotp(String),
    #[error("scope security violation: {0}")]
    ScopeViolation(String),
    #[error("protocol error: {0}")]
    Proto(#[from] oni_proto::ProtoError),
}

pub type VaultResult<T> = Result<T, VaultError>;
