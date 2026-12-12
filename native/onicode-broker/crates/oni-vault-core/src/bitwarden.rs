#![forbid(unsafe_code)]

use aes::Aes256;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit, block_padding::Pkcs7};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use rsa::{Oaep, RsaPrivateKey, pkcs8::DecodePrivateKey};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{VaultError, VaultResult};

type Aes256CbcDec = cbc::Decryptor<Aes256>;
type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type HmacSha256 = Hmac<Sha256>;

pub const MIN_PBKDF2_ITERATIONS: u32 = 600_000;
pub const MIN_ARGON2_MEMORY_MIB: u32 = 64;
pub const MIN_ARGON2_ITERATIONS: u32 = 3;
pub const MIN_ARGON2_PARALLELISM: u32 = 4;
pub const MAX_ATTACHMENT_BYTES: usize = 5 * 1024 * 1024;

/// 64-byte Bitwarden symmetric key: `enc_key[0..32] || mac_key[32..64]`.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SymmetricKey64 {
    pub enc_key: [u8; 32],
    pub mac_key: [u8; 32],
}

impl SymmetricKey64 {
    pub fn from_bytes(bytes: &[u8]) -> VaultResult<Self> {
        if bytes.len() != 64 {
            return Err(VaultError::MalformedCipher(format!(
                "expected 64-byte symmetric key, got {}",
                bytes.len()
            )));
        }
        let mut enc_key = [0u8; 32];
        let mut mac_key = [0u8; 32];
        enc_key.copy_from_slice(&bytes[..32]);
        mac_key.copy_from_slice(&bytes[32..64]);
        Ok(Self { enc_key, mac_key })
    }

    pub fn to_bytes(&self) -> Zeroizing<[u8; 64]> {
        let mut out = Zeroizing::new([0u8; 64]);
        out[..32].copy_from_slice(&self.enc_key);
        out[32..64].copy_from_slice(&self.mac_key);
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KdfConfig {
    Pbkdf2Sha256 {
        iterations: u32,
    },
    Argon2id {
        iterations: u32,
        /// In MiB as returned by Bitwarden API (`KdfMemory`).
        memory_mib: u32,
        parallelism: u32,
    },
}

impl KdfConfig {
    /// Enforce minimum KDF security floor (defeats server KDF downgrade attacks).
    pub fn validate_floor(&self) -> VaultResult<()> {
        match *self {
            KdfConfig::Pbkdf2Sha256 { iterations } => {
                if iterations < MIN_PBKDF2_ITERATIONS {
                    return Err(VaultError::KdfDowngrade(format!(
                        "PBKDF2 iterations {iterations} < {MIN_PBKDF2_ITERATIONS}"
                    )));
                }
                Ok(())
            }
            KdfConfig::Argon2id {
                iterations,
                memory_mib,
                parallelism,
            } => {
                if memory_mib < MIN_ARGON2_MEMORY_MIB
                    || iterations < MIN_ARGON2_ITERATIONS
                    || parallelism < MIN_ARGON2_PARALLELISM
                {
                    return Err(VaultError::KdfDowngrade(format!(
                        "Argon2id m={memory_mib}MiB t={iterations} p={parallelism} below floor"
                    )));
                }
                Ok(())
            }
        }
    }
}

/// Derive 32-byte Bitwarden Master Key from password + email/salt with KDF floor validation.
pub fn derive_master_key(
    password: &str,
    salt: &str,
    kdf: KdfConfig,
) -> VaultResult<Zeroizing<[u8; 32]>> {
    kdf.validate_floor()?;
    derive_master_key_unchecked(password, salt, kdf)
}

/// Internal derivation (also used by test vectors with smaller KDF counts).
pub fn derive_master_key_unchecked(
    password: &str,
    salt: &str,
    kdf: KdfConfig,
) -> VaultResult<Zeroizing<[u8; 32]>> {
    let normalized_salt = salt.trim().to_lowercase();
    let mut master_key = Zeroizing::new([0u8; 32]);
    match kdf {
        KdfConfig::Pbkdf2Sha256 { iterations } => {
            pbkdf2_hmac::<Sha256>(
                password.as_bytes(),
                normalized_salt.as_bytes(),
                iterations,
                &mut *master_key,
            );
        }
        KdfConfig::Argon2id {
            iterations,
            memory_mib,
            parallelism,
        } => {
            // Bitwarden hashes email salt with SHA-256 first and converts KdfMemory MiB -> KiB.
            let salt_hash: [u8; 32] = Sha256::digest(normalized_salt.as_bytes()).into();
            let memory_kib = memory_mib
                .checked_mul(1024)
                .ok_or_else(|| VaultError::KdfDowngrade("memory overflow".into()))?;
            let params = Params::new(memory_kib, iterations, parallelism, Some(32))
                .map_err(|e| VaultError::DecryptFailed(e.to_string()))?;
            let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
            argon2
                .hash_password_into(password.as_bytes(), &salt_hash, &mut *master_key)
                .map_err(|e| VaultError::DecryptFailed(e.to_string()))?;
        }
    }
    Ok(master_key)
}

/// Bitwarden Stretched Master Key: HKDF-Expand-SHA256 ONLY (NO HKDF-Extract!).
pub fn stretch_master_key(master_key: &[u8; 32]) -> VaultResult<SymmetricKey64> {
    let hkdf = Hkdf::<Sha256>::from_prk(master_key)
        .map_err(|_| VaultError::DecryptFailed("invalid master key PRK".into()))?;
    let mut enc_key = [0u8; 32];
    let mut mac_key = [0u8; 32];
    hkdf.expand(b"enc", &mut enc_key)
        .map_err(|_| VaultError::DecryptFailed("hkdf expand enc failed".into()))?;
    hkdf.expand(b"mac", &mut mac_key)
        .map_err(|_| VaultError::DecryptFailed("hkdf expand mac failed".into()))?;
    Ok(SymmetricKey64 { enc_key, mac_key })
}

/// Encrypt raw bytes into a Bitwarden Type-2 `EncString` (`2.<iv>|<ct>|<mac>`).
pub fn encrypt_enc_string_type2(
    plaintext: &[u8],
    key: &SymmetricKey64,
    iv: &[u8; 16],
) -> VaultResult<String> {
    let ct = Aes256CbcEnc::new(&key.enc_key.into(), iv.into()).encrypt_padded_vec_mut::<Pkcs7>(plaintext);
    let mut mac = <HmacSha256 as Mac>::new_from_slice(&key.mac_key)
        .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
    mac.update(iv);
    mac.update(&ct);
    let tag = mac.finalize().into_bytes();
    Ok(format!(
        "2.{}|{}|{}",
        B64.encode(iv),
        B64.encode(&ct),
        B64.encode(tag)
    ))
}

/// Decrypt a Bitwarden `EncString`.
/// Strictly enforces Type-2 (`AesCbc256_HmacSha256_B64`) with constant-time MAC check BEFORE decrypt.
/// Rejects unauthenticated Type-0 (`AesCbc256_B64`) to prevent padding oracle & malleability attacks.
pub fn decrypt_enc_string(enc_string: &str, key: &SymmetricKey64) -> VaultResult<Zeroizing<Vec<u8>>> {
    let (type_str, rest) = enc_string
        .split_once('.')
        .ok_or_else(|| VaultError::MalformedCipher("missing type prefix".into()))?;
    let enc_type: u8 = type_str
        .parse()
        .map_err(|_| VaultError::MalformedCipher("non-numeric type".into()))?;

    match enc_type {
        0 => Err(VaultError::UnauthenticatedCipherType),
        2 => {
            let mut parts = rest.split('|');
            let iv_b64 = parts
                .next()
                .ok_or_else(|| VaultError::MalformedCipher("missing iv".into()))?;
            let ct_b64 = parts
                .next()
                .ok_or_else(|| VaultError::MalformedCipher("missing ct".into()))?;
            let mac_b64 = parts
                .next()
                .ok_or_else(|| VaultError::MalformedCipher("missing mac".into()))?;
            if parts.next().is_some() {
                return Err(VaultError::MalformedCipher("extra pipe segments".into()));
            }

            let iv = B64
                .decode(iv_b64)
                .map_err(|_| VaultError::MalformedCipher("bad iv b64".into()))?;
            let ct = B64
                .decode(ct_b64)
                .map_err(|_| VaultError::MalformedCipher("bad ct b64".into()))?;
            let expected_mac = B64
                .decode(mac_b64)
                .map_err(|_| VaultError::MalformedCipher("bad mac b64".into()))?;

            if iv.len() != 16 || expected_mac.len() != 32 || ct.is_empty() || ct.len() % 16 != 0 {
                return Err(VaultError::MalformedCipher("invalid iv/ct/mac lengths".into()));
            }

            let mut mac = <HmacSha256 as Mac>::new_from_slice(&key.mac_key)
                .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
            mac.update(&iv);
            mac.update(&ct);
            let computed = mac.finalize().into_bytes();
            if computed.as_slice().ct_eq(expected_mac.as_slice()).unwrap_u8() != 1 {
                return Err(VaultError::MacMismatch);
            }

            let iv_arr: [u8; 16] = iv.try_into().expect("checked 16B iv");
            let pt = Aes256CbcDec::new(&key.enc_key.into(), &iv_arr.into())
                .decrypt_padded_vec_mut::<Pkcs7>(&ct)
                .map_err(|_| VaultError::DecryptFailed("aes-cbc padding failure".into()))?;
            Ok(Zeroizing::new(pt))
        }
        other => Err(VaultError::UnsupportedCipherType(other)),
    }
}

pub fn decrypt_enc_string_utf8(enc_string: &str, key: &SymmetricKey64) -> VaultResult<Zeroizing<String>> {
    let bytes = decrypt_enc_string(enc_string, key)?;
    let s = String::from_utf8(bytes.to_vec())
        .map_err(|_| VaultError::DecryptFailed("decrypted field is not valid UTF-8".into()))?;
    Ok(Zeroizing::new(s))
}

/// Unwrap an encrypted 64-byte symmetric key (`UserKey`, per-item `cipher.key`, or `attachment.key`).
pub fn unwrap_symmetric_key(enc_string: &str, wrapping_key: &SymmetricKey64) -> VaultResult<SymmetricKey64> {
    let raw = decrypt_enc_string(enc_string, wrapping_key)?;
    SymmetricKey64::from_bytes(&raw)
}

/// Unwrap an Organization Symmetric Key (`profile.organizations[].key`, Type 3 RSA-OAEP-SHA256
/// or Type 4 RSA-OAEP-SHA1) using the decrypted PKCS#8 DER `profile.privateKey`.
/// Should ONLY be called once at enrollment, then pinned in the Scope Ledger & Keyring!
pub fn unwrap_org_key_rsa(enc_org_key: &str, pkcs8_der: &[u8]) -> VaultResult<SymmetricKey64> {
    let (type_str, rest) = enc_org_key
        .split_once('.')
        .ok_or_else(|| VaultError::MalformedCipher("missing org key type".into()))?;
    let enc_type: u8 = type_str
        .parse()
        .map_err(|_| VaultError::MalformedCipher("invalid org key type".into()))?;
    // Types 3/4 have no MAC segment; 5/6 legacy have `|<mac>` which we take first segment for.
    let ct_b64 = rest.split('|').next().unwrap_or("");
    let ct = B64
        .decode(ct_b64)
        .map_err(|_| VaultError::MalformedCipher("bad org key b64".into()))?;

    let private_key = RsaPrivateKey::from_pkcs8_der(pkcs8_der)
        .map_err(|e| VaultError::RsaFailed(e.to_string()))?;

    let raw = match enc_type {
        3 | 5 => private_key
            .decrypt(Oaep::new::<Sha256>(), &ct)
            .map_err(|e| VaultError::RsaFailed(e.to_string()))?,
        4 | 6 => private_key
            .decrypt(Oaep::new::<Sha1>(), &ct)
            .map_err(|e| VaultError::RsaFailed(e.to_string()))?,
        other => return Err(VaultError::UnsupportedCipherType(other)),
    };
    let raw = Zeroizing::new(raw);
    SymmetricKey64::from_bytes(&raw)
}

/// Decrypt a Bitwarden binary `EncBuffer` attachment (Type 2 only: `0x02 || iv[16] || mac[32] || ct`).
pub fn decrypt_enc_buffer(buf: &[u8], key: &SymmetricKey64) -> VaultResult<Zeroizing<Vec<u8>>> {
    if buf.len() > MAX_ATTACHMENT_BYTES {
        return Err(VaultError::AttachmentTooLarge);
    }
    if buf.is_empty() {
        return Err(VaultError::MalformedCipher("empty attachment buffer".into()));
    }
    match buf[0] {
        0 => Err(VaultError::UnauthenticatedCipherType),
        2 => {
            if buf.len() < 1 + 16 + 32 + 16 {
                return Err(VaultError::MalformedCipher("truncated Type-2 EncBuffer".into()));
            }
            let iv: [u8; 16] = buf[1..17].try_into().expect("16B iv");
            let expected_mac = &buf[17..49];
            let ct = &buf[49..];
            if ct.len() % 16 != 0 {
                return Err(VaultError::MalformedCipher("unaligned attachment ct".into()));
            }
            let mut mac = <HmacSha256 as Mac>::new_from_slice(&key.mac_key)
                .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
            mac.update(&iv);
            mac.update(ct);
            let computed = mac.finalize().into_bytes();
            if computed.as_slice().ct_eq(expected_mac).unwrap_u8() != 1 {
                return Err(VaultError::MacMismatch);
            }
            let pt = Aes256CbcDec::new(&key.enc_key.into(), &iv.into())
                .decrypt_padded_vec_mut::<Pkcs7>(ct)
                .map_err(|_| VaultError::DecryptFailed("attachment padding failure".into()))?;
            Ok(Zeroizing::new(pt))
        }
        other => Err(VaultError::UnsupportedCipherType(other)),
    }
}

/// Compute `ctHash = SHA-256(EncString bytes)` used by the Scope Ledger to detect field swaps/edits.
pub fn ciphertext_hash(enc_string: &str) -> [u8; 32] {
    Sha256::digest(enc_string.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kdf_downgrade_rejected() {
        assert!(matches!(
            derive_master_key("pw", "user@example.com", KdfConfig::Pbkdf2Sha256 { iterations: 100_000 }),
            Err(VaultError::KdfDowngrade(_))
        ));
        assert!(matches!(
            derive_master_key(
                "pw",
                "user@example.com",
                KdfConfig::Argon2id {
                    iterations: 2,
                    memory_mib: 64,
                    parallelism: 4
                }
            ),
            Err(VaultError::KdfDowngrade(_))
        ));
    }

    #[test]
    fn stretch_and_type2_roundtrip_and_mac_tamper() {
        let mk = derive_master_key_unchecked(
            "correct-horse",
            "User@Example.com ",
            KdfConfig::Pbkdf2Sha256 { iterations: 1000 },
        )
        .unwrap();
        let stretched = stretch_master_key(&mk).unwrap();
        let iv = [0x42u8; 16];
        let enc = encrypt_enc_string_type2(b"secret-api-token", &stretched, &iv).unwrap();
        assert!(enc.starts_with("2."));
        let dec = decrypt_enc_string_utf8(&enc, &stretched).unwrap();
        assert_eq!(&*dec, "secret-api-token");

        // Reject Type-0 unauthenticated ciphertexts.
        let type0 = format!("0.{}|{}", B64.encode(iv), B64.encode([0u8; 16]));
        assert!(matches!(
            decrypt_enc_string(&type0, &stretched),
            Err(VaultError::UnauthenticatedCipherType)
        ));

        // Tamper 1 bit in MAC -> MacMismatch before decrypt.
        let mut tampered = enc.clone().into_bytes();
        let last = tampered.len() - 2;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered_str = String::from_utf8(tampered).unwrap();
        assert!(matches!(
            decrypt_enc_string(&tampered_str, &stretched),
            Err(VaultError::MacMismatch)
        ));
    }

    #[test]
    fn argon2id_uses_sha256_email_salt_and_mib_to_kib() {
        // Test with 1 MiB unchecked to verify fast deterministic output & case normalization.
        let k1 = derive_master_key_unchecked(
            "password123",
            "Alice@Example.COM",
            KdfConfig::Argon2id {
                iterations: 1,
                memory_mib: 1,
                parallelism: 1,
            },
        )
        .unwrap();
        let k2 = derive_master_key_unchecked(
            "password123",
            "  alice@example.com ",
            KdfConfig::Argon2id {
                iterations: 1,
                memory_mib: 1,
                parallelism: 1,
            },
        )
        .unwrap();
        assert_eq!(&*k1, &*k2);
    }

    #[test]
    fn enc_buffer_attachment_roundtrip() {
        let key = SymmetricKey64 {
            enc_key: [0x11; 32],
            mac_key: [0x22; 32],
        };
        let iv = [0x33u8; 16];
        let pt = b"-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n";
        let ct = Aes256CbcEnc::new(&key.enc_key.into(), &iv.into()).encrypt_padded_vec_mut::<Pkcs7>(pt);
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&key.mac_key).unwrap();
        mac.update(&iv);
        mac.update(&ct);
        let tag = mac.finalize().into_bytes();

        let mut buf = Vec::new();
        buf.push(2u8);
        buf.extend_from_slice(&iv);
        buf.extend_from_slice(&tag);
        buf.extend_from_slice(&ct);

        let dec = decrypt_enc_buffer(&buf, &key).unwrap();
        assert_eq!(&*dec, pt);
    }
}
