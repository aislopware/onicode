#![forbid(unsafe_code)]

use aes::Aes256;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use cbc::cipher::{BlockModeDecrypt, BlockModeEncrypt, KeyIvInit, block_padding::Pkcs7};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use pbkdf2::pbkdf2_hmac;
use rsa::{Oaep, PrivateKey as RsaPrivateKey, pkcs8::DecodePrivateKey};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{VaultError, VaultResult};

type Aes256CbcDec = cbc::Decryptor<Aes256>;
type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type HmacSha256 = Hmac<Sha256>;

pub const MIN_PBKDF2_ITERATIONS: u32 = 600_000;
/// Hard reject threshold: legacy Bitwarden Enterprise accounts from 2019-2023 used 100k-500k
/// PBKDF2 iterations, which emit a weak-KDF warning rather than bricking valid enterprise sign-ins.
pub const HARD_MIN_PBKDF2_ITERATIONS: u32 = 100_000;
pub const MAX_PBKDF2_ITERATIONS: u32 = 5_000_000;
pub const MIN_ARGON2_MEMORY_MIB: u32 = 64;
pub const HARD_MIN_ARGON2_MEMORY_MIB: u32 = 16;
pub const MAX_ARGON2_MEMORY_MIB: u32 = 1024;
pub const MIN_ARGON2_ITERATIONS: u32 = 3;
pub const HARD_MIN_ARGON2_ITERATIONS: u32 = 2;
pub const MAX_ARGON2_ITERATIONS: u32 = 32;
pub const MIN_ARGON2_PARALLELISM: u32 = 4;
pub const HARD_MIN_ARGON2_PARALLELISM: u32 = 1;
pub const MAX_ARGON2_PARALLELISM: u32 = 16;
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

/// Derive 32-byte Bitwarden Master Key with strict recommended KDF floor.
pub fn derive_master_key(
    password: &str,
    salt: &str,
    kdf: KdfConfig,
) -> VaultResult<Zeroizing<[u8; 32]>> {
    kdf.validate_floor()?;
    derive_master_key_unchecked(password, salt, kdf)
}

/// Derive 32-byte Bitwarden Master Key with Enterprise compatibility: rejects parameters below
/// hard cryptographic floors (`< 100,000` PBKDF2 or `< 16 MiB` Argon2id), and returns an optional
/// warning string when below the modern Bitwarden recommended floor (`600k` PBKDF2 / `64 MiB` Argon2id).
pub fn derive_master_key_with_policy(
    password: &str,
    salt: &str,
    kdf: KdfConfig,
) -> VaultResult<(Zeroizing<[u8; 32]>, Option<String>)> {
    let warning = match kdf {
        KdfConfig::Pbkdf2Sha256 { iterations } => {
            if iterations < HARD_MIN_PBKDF2_ITERATIONS {
                return Err(VaultError::KdfDowngrade(format!(
                    "PBKDF2 iterations {iterations} < hard minimum {HARD_MIN_PBKDF2_ITERATIONS}"
                )));
            }
            if iterations > MAX_PBKDF2_ITERATIONS {
                return Err(VaultError::KdfDowngrade(format!(
                    "PBKDF2 iterations {iterations} exceeds safe cap {MAX_PBKDF2_ITERATIONS}"
                )));
            }
            if iterations < MIN_PBKDF2_ITERATIONS {
                Some(format!(
                    "Bitwarden account uses legacy PBKDF2 ({iterations} iterations < recommended {MIN_PBKDF2_ITERATIONS}). Upgrade KDF in Bitwarden web vault."
                ))
            } else {
                None
            }
        }
        KdfConfig::Argon2id {
            iterations,
            memory_mib,
            parallelism,
        } => {
            if memory_mib < HARD_MIN_ARGON2_MEMORY_MIB
                || iterations < HARD_MIN_ARGON2_ITERATIONS
                || parallelism < HARD_MIN_ARGON2_PARALLELISM
            {
                return Err(VaultError::KdfDowngrade(format!(
                    "Argon2id m={memory_mib}MiB t={iterations} p={parallelism} below hard floor"
                )));
            }
            if memory_mib > MAX_ARGON2_MEMORY_MIB
                || iterations > MAX_ARGON2_ITERATIONS
                || parallelism > MAX_ARGON2_PARALLELISM
            {
                return Err(VaultError::KdfDowngrade(format!(
                    "Argon2id m={memory_mib}MiB t={iterations} p={parallelism} exceeds safe cap"
                )));
            }
            if memory_mib < MIN_ARGON2_MEMORY_MIB
                || iterations < MIN_ARGON2_ITERATIONS
                || parallelism < MIN_ARGON2_PARALLELISM
            {
                Some(format!(
                    "Bitwarden account uses weaker Argon2id (m={memory_mib}MiB t={iterations} p={parallelism})."
                ))
            } else {
                None
            }
        }
    };
    let mk = derive_master_key_unchecked(password, salt, kdf)?;
    Ok((mk, warning))
}

/// Compute Bitwarden's server authentication Master Password Hash:
/// `Base64(PBKDF2-HMAC-SHA256(key = master_key, salt = password, iterations = 1, dkLen = 32))`.
pub fn compute_master_password_hash(master_key: &[u8; 32], password: &str) -> Zeroizing<String> {
    let mut out = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha256>(master_key, password.as_bytes(), 1, &mut *out);
    Zeroizing::new(B64.encode(out.as_slice()))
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
    let ct =
        Aes256CbcEnc::new(&key.enc_key.into(), iv.into()).encrypt_padded_vec::<Pkcs7>(plaintext);
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&key.mac_key)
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

/// Canonical SHA-256 fingerprint of a Bitwarden `EncString` over decoded `(type, iv, ct, mac)`
/// bytes so syntactic variants (`02.`, `+2.`, base64 padding/whitespace) cannot evade duplicate
/// EncString mix-and-match detection.
pub fn canonical_enc_string_fingerprint(enc_string: &str) -> [u8; 32] {
    let trimmed = enc_string.trim();
    if let Some((type_str, rest)) = trimmed.split_once('.')
        && let Ok(enc_type) = type_str.parse::<u8>()
    {
        let mut hasher = Sha256::new();
        hasher.update(b"oni-enc-fp-v1\0");
        hasher.update([enc_type]);
        for part in rest.split('|') {
            if let Ok(raw) = B64.decode(part.trim()) {
                hasher.update((raw.len() as u32).to_be_bytes());
                hasher.update(&raw);
            } else {
                let raw = part.trim().as_bytes();
                hasher.update((raw.len() as u32).to_be_bytes());
                hasher.update(raw);
            }
        }
        return hasher.finalize().into();
    }
    let mut hasher = Sha256::new();
    hasher.update(b"oni-enc-raw-v1\0");
    hasher.update(trimmed.as_bytes());
    hasher.finalize().into()
}

/// Decrypt a Bitwarden `EncString`.
/// Strictly enforces Type-2 (`AesCbc256_HmacSha256_B64`) with constant-time MAC check BEFORE decrypt.
/// Rejects unauthenticated Type-0 (`AesCbc256_B64`) to prevent padding oracle & malleability attacks.
pub fn decrypt_enc_string(
    enc_string: &str,
    key: &SymmetricKey64,
) -> VaultResult<Zeroizing<Vec<u8>>> {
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

            if iv.len() != 16
                || expected_mac.len() != 32
                || ct.is_empty()
                || !ct.len().is_multiple_of(16)
            {
                return Err(VaultError::MalformedCipher(
                    "invalid iv/ct/mac lengths".into(),
                ));
            }

            let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&key.mac_key)
                .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
            mac.update(&iv);
            mac.update(&ct);
            let computed = mac.finalize().into_bytes();
            if computed
                .as_slice()
                .ct_eq(expected_mac.as_slice())
                .unwrap_u8()
                != 1
            {
                return Err(VaultError::MacMismatch);
            }

            let iv_arr: [u8; 16] = iv.try_into().expect("checked 16B iv");
            let pt = Aes256CbcDec::new(&key.enc_key.into(), &iv_arr.into())
                .decrypt_padded_vec::<Pkcs7>(&ct)
                .map_err(|_| VaultError::DecryptFailed("aes-cbc padding failure".into()))?;
            Ok(Zeroizing::new(pt))
        }
        other => Err(VaultError::UnsupportedCipherType(other)),
    }
}

pub fn decrypt_enc_string_utf8(
    enc_string: &str,
    key: &SymmetricKey64,
) -> VaultResult<Zeroizing<String>> {
    let bytes = decrypt_enc_string(enc_string, key)?;
    let s = std::str::from_utf8(&bytes)
        .map_err(|_| VaultError::DecryptFailed("decrypted field is not valid UTF-8".into()))?
        .to_owned();
    Ok(Zeroizing::new(s))
}

/// Unwrap an encrypted 64-byte symmetric key (`UserKey`, per-item `cipher.key`, or `attachment.key`).
pub fn unwrap_symmetric_key(
    enc_string: &str,
    wrapping_key: &SymmetricKey64,
) -> VaultResult<SymmetricKey64> {
    let raw = decrypt_enc_string(enc_string, wrapping_key)?;
    SymmetricKey64::from_bytes(&raw)
}

/// Unwrap an Organization Symmetric Key (`profile.organizations[].key`, Type 3 RSA-OAEP-SHA256
/// or Type 4 RSA-OAEP-SHA1; legacy Types 5/6 additionally verify HMAC-SHA256 when `mac_key` is provided)
/// using the decrypted PKCS#8 DER `profile.privateKey`.
/// Should ONLY be called once at enrollment, then pinned in the Scope Ledger & Keyring!
pub fn unwrap_org_key_rsa(enc_org_key: &str, pkcs8_der: &[u8]) -> VaultResult<SymmetricKey64> {
    unwrap_org_key_rsa_verified(enc_org_key, pkcs8_der, None)
}

pub fn unwrap_org_key_rsa_verified(
    enc_org_key: &str,
    pkcs8_der: &[u8],
    mac_key: Option<&[u8; 32]>,
) -> VaultResult<SymmetricKey64> {
    let (type_str, rest) = enc_org_key
        .split_once('.')
        .ok_or_else(|| VaultError::MalformedCipher("missing org key type".into()))?;
    let enc_type: u8 = type_str
        .parse()
        .map_err(|_| VaultError::MalformedCipher("invalid org key type".into()))?;
    let mut segs = rest.split('|');
    let ct_b64 = segs.next().unwrap_or("");
    let mac_b64 = segs.next();
    if segs.next().is_some() {
        return Err(VaultError::MalformedCipher(
            "extra pipe segments in org key".into(),
        ));
    }
    let ct = B64
        .decode(ct_b64)
        .map_err(|_| VaultError::MalformedCipher("bad org key b64".into()))?;

    if matches!(enc_type, 5 | 6) {
        let Some(m_b64) = mac_b64 else {
            return Err(VaultError::MalformedCipher(
                "missing MAC on RSA Type 5/6 org key".into(),
            ));
        };
        if let Some(mk) = mac_key {
            let expected_mac = B64
                .decode(m_b64)
                .map_err(|_| VaultError::MalformedCipher("bad org key mac b64".into()))?;
            if expected_mac.len() != 32 {
                return Err(VaultError::MalformedCipher("bad org key mac length".into()));
            }
            let mut mac = <HmacSha256 as KeyInit>::new_from_slice(mk)
                .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
            mac.update(&ct);
            let computed = mac.finalize().into_bytes();
            if computed
                .as_slice()
                .ct_eq(expected_mac.as_slice())
                .unwrap_u8()
                != 1
            {
                return Err(VaultError::MacMismatch);
            }
        }
    }

    let private_key = RsaPrivateKey::from_pkcs8_der(pkcs8_der)
        .map_err(|e| VaultError::RsaFailed(e.to_string()))?;

    let raw = match enc_type {
        3 | 5 => private_key
            .decrypt(Oaep::<Sha256>::new(), &ct)
            .map_err(|e| VaultError::RsaFailed(e.to_string()))?,
        4 | 6 => private_key
            .decrypt(Oaep::<Sha1>::new(), &ct)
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
        return Err(VaultError::MalformedCipher(
            "empty attachment buffer".into(),
        ));
    }
    match buf[0] {
        0 => Err(VaultError::UnauthenticatedCipherType),
        2 => {
            if buf.len() < 1 + 16 + 32 + 16 {
                return Err(VaultError::MalformedCipher(
                    "truncated Type-2 EncBuffer".into(),
                ));
            }
            let iv: [u8; 16] = buf[1..17].try_into().expect("16B iv");
            let expected_mac = &buf[17..49];
            let ct = &buf[49..];
            if !ct.len().is_multiple_of(16) {
                return Err(VaultError::MalformedCipher(
                    "unaligned attachment ct".into(),
                ));
            }
            let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&key.mac_key)
                .map_err(|_| VaultError::DecryptFailed("hmac init".into()))?;
            mac.update(&iv);
            mac.update(ct);
            let computed = mac.finalize().into_bytes();
            if computed.as_slice().ct_eq(expected_mac).unwrap_u8() != 1 {
                return Err(VaultError::MacMismatch);
            }
            let pt = Aes256CbcDec::new(&key.enc_key.into(), &iv.into())
                .decrypt_padded_vec::<Pkcs7>(ct)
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
            derive_master_key(
                "pw",
                "user@example.com",
                KdfConfig::Pbkdf2Sha256 {
                    iterations: 100_000
                }
            ),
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
        // Independently verified against OpenSSL / Node `crypto.argon2Sync("argon2id", ...)`
        // with `nonce = SHA-256("alice@example.com")`, `passes = 1`, `memory = 1024 KiB`, `parallelism = 1`.
        assert_eq!(
            hex::encode(k1.as_slice()),
            "d59d211fac29b91bbef7cb54ccc5d8c935e1f2747fdf0bb62458b821ff7da567"
        );
    }

    #[test]
    fn enc_buffer_attachment_roundtrip() {
        let key = SymmetricKey64 {
            enc_key: [0x11; 32],
            mac_key: [0x22; 32],
        };
        let iv = [0x33u8; 16];
        let pt = b"-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n";
        let ct = Aes256CbcEnc::new(&key.enc_key.into(), &iv.into()).encrypt_padded_vec::<Pkcs7>(pt);
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&key.mac_key).unwrap();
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

    #[test]
    fn pbkdf2_sha256_and_bitwarden_type2_known_answer_vector() {
        // RFC 7914 §11 PBKDF2-HMAC-SHA256 vector (`"passwd"`, `"salt"`, c=1, first 32 bytes)
        let rfc7914 = derive_master_key_unchecked(
            "passwd",
            "salt",
            KdfConfig::Pbkdf2Sha256 { iterations: 1 },
        )
        .unwrap();
        assert_eq!(
            hex::encode(rfc7914.as_slice()),
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc"
        );

        // Standard PBKDF2-HMAC-SHA256 known-answer vectors (independently verified via Python hashlib)
        let dk1 = derive_master_key_unchecked(
            "password",
            "salt",
            KdfConfig::Pbkdf2Sha256 { iterations: 1 },
        )
        .unwrap();
        assert_eq!(
            hex::encode(dk1.as_slice()),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk4096 = derive_master_key_unchecked(
            "password",
            "salt",
            KdfConfig::Pbkdf2Sha256 { iterations: 4096 },
        )
        .unwrap();
        assert_eq!(
            hex::encode(dk4096.as_slice()),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );

        // Independent Python hashlib + OpenSSL AES-256-CBC + HMAC-SHA256 Bitwarden Type-2 vector
        let mk = derive_master_key_unchecked(
            "correct-horse",
            "User@Example.com ",
            KdfConfig::Pbkdf2Sha256 { iterations: 1000 },
        )
        .unwrap();
        assert_eq!(
            hex::encode(mk.as_slice()),
            "340833d92f8e7264543ae733a9e1e2fe73fdd0c68f2a5b7668050b22fa7eff54"
        );
        let stretched = stretch_master_key(&mk).unwrap();
        assert_eq!(
            hex::encode(stretched.enc_key),
            "fde7f30a2c9ec0b396d1a450bbcf772a885002cff5444c93f6f52f1aef1b0ead"
        );
        assert_eq!(
            hex::encode(stretched.mac_key),
            "0291d8e8e842e2c1b77700395ee7c678663b7d9708da4abe738dccadee88b89d"
        );

        let expected_enc = "2.AAECAwQFBgcICQoLDA0ODw==|eN7oXnPooayHX3W26R/UB1xr02Sp88spF8Ge29eKWus=|cy0a79ClSXZFrPBkhohFKfdXD1A/nhzT0rkEIXrRnbY=";
        let iv: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        assert_eq!(
            encrypt_enc_string_type2(b"bitwarden-known-answer-secret", &stretched, &iv).unwrap(),
            expected_enc
        );
        assert_eq!(
            &*decrypt_enc_string_utf8(expected_enc, &stretched).unwrap(),
            "bitwarden-known-answer-secret"
        );
    }

    #[test]
    fn unwrap_org_key_rsa_oaep_sha256_and_sha1() {
        use rand::{rand_core::UnwrapErr, rngs::SysRng};
        use rsa::pkcs8::EncodePrivateKey as _;

        let mut rng = UnwrapErr(SysRng);
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let pub_key = priv_key.to_public_key();
        let pkcs8_der = priv_key.to_pkcs8_der().unwrap();

        let org_key = SymmetricKey64 {
            enc_key: [0x5a; 32],
            mac_key: [0xa5; 32],
        };
        let raw_org_key = org_key.to_bytes();

        // Type 3 (RSA-OAEP-SHA256) and legacy Type 5 (with ignored MAC segment)
        let ct_sha256 = pub_key
            .encrypt(&mut rng, Oaep::<Sha256>::new(), raw_org_key.as_slice())
            .unwrap();
        let type3 = format!("3.{}", B64.encode(&ct_sha256));
        let unwrapped3 = unwrap_org_key_rsa(&type3, pkcs8_der.as_bytes()).unwrap();
        assert_eq!(unwrapped3.enc_key, org_key.enc_key);
        assert_eq!(unwrapped3.mac_key, org_key.mac_key);

        let type5 = format!("5.{}|ignored-legacy-mac", B64.encode(&ct_sha256));
        let unwrapped5 = unwrap_org_key_rsa(&type5, pkcs8_der.as_bytes()).unwrap();
        assert_eq!(unwrapped5.enc_key, org_key.enc_key);
        assert_eq!(unwrapped5.mac_key, org_key.mac_key);

        // Type 4 (RSA-OAEP-SHA1) and legacy Type 6
        let ct_sha1 = pub_key
            .encrypt(&mut rng, Oaep::<Sha1>::new(), raw_org_key.as_slice())
            .unwrap();
        let type4 = format!("4.{}", B64.encode(&ct_sha1));
        let unwrapped4 = unwrap_org_key_rsa(&type4, pkcs8_der.as_bytes()).unwrap();
        assert_eq!(unwrapped4.enc_key, org_key.enc_key);
        assert_eq!(unwrapped4.mac_key, org_key.mac_key);

        let type6 = format!("6.{}|ignored-legacy-mac", B64.encode(&ct_sha1));
        let unwrapped6 = unwrap_org_key_rsa(&type6, pkcs8_der.as_bytes()).unwrap();
        assert_eq!(unwrapped6.enc_key, org_key.enc_key);
        assert_eq!(unwrapped6.mac_key, org_key.mac_key);

        // Mismatched hash type must fail OAEP verification.
        let wrong_type = format!("4.{}", B64.encode(&ct_sha256));
        assert!(matches!(
            unwrap_org_key_rsa(&wrong_type, pkcs8_der.as_bytes()),
            Err(VaultError::RsaFailed(_))
        ));
        assert!(matches!(
            unwrap_org_key_rsa(
                &format!("7.{}", B64.encode(&ct_sha256)),
                pkcs8_der.as_bytes()
            ),
            Err(VaultError::UnsupportedCipherType(7))
        ));
    }
}
