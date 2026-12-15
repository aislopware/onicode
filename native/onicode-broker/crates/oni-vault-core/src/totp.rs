#![forbid(unsafe_code)]

use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use url::Url;
use zeroize::Zeroizing;

use crate::{VaultError, VaultResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TotpAlgorithm {
    Sha1,
    Sha256,
    Sha512,
}

#[derive(Clone)]
pub struct TotpSpec {
    pub secret: Zeroizing<Vec<u8>>,
    pub digits: u32,
    pub period: u64,
    pub algorithm: TotpAlgorithm,
}

/// Parse either an `otpauth://totp/...` URI or a raw Base32 seed string (Bitwarden `login.totp`).
pub fn parse_totp(raw: &str) -> VaultResult<TotpSpec> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(VaultError::InvalidTotp("empty totp field".into()));
    }
    if trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        let url = Url::parse(trimmed).map_err(|e| VaultError::InvalidTotp(e.to_string()))?;
        let mut secret_b32: Option<String> = None;
        let mut digits: u32 = 6;
        let mut period: u64 = 30;
        let mut algorithm = TotpAlgorithm::Sha1;
        for (k, v) in url.query_pairs() {
            match k.as_ref() {
                "secret" => secret_b32 = Some(v.into_owned()),
                "digits" => {
                    digits = v
                        .parse()
                        .map_err(|_| VaultError::InvalidTotp("bad digits".into()))?;
                }
                "period" => {
                    period = v
                        .parse()
                        .map_err(|_| VaultError::InvalidTotp("bad period".into()))?;
                }
                "algorithm" => {
                    algorithm = match v.to_ascii_uppercase().as_str() {
                        "SHA1" => TotpAlgorithm::Sha1,
                        "SHA256" => TotpAlgorithm::Sha256,
                        "SHA512" => TotpAlgorithm::Sha512,
                        other => {
                            return Err(VaultError::InvalidTotp(format!(
                                "unsupported algorithm {other}"
                            )));
                        }
                    };
                }
                _ => {}
            }
        }
        let secret = decode_base32_secret(
            secret_b32
                .as_deref()
                .ok_or_else(|| VaultError::InvalidTotp("missing secret param".into()))?,
        )?;
        validate_totp_params(digits, period)?;
        Ok(TotpSpec {
            secret,
            digits,
            period,
            algorithm,
        })
    } else {
        let secret = decode_base32_secret(trimmed)?;
        Ok(TotpSpec {
            secret,
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        })
    }
}

fn validate_totp_params(digits: u32, period: u64) -> VaultResult<()> {
    if !(6..=8).contains(&digits) || period == 0 || period > 300 {
        return Err(VaultError::InvalidTotp(
            "digits must be 6..8, period 1..300".into(),
        ));
    }
    Ok(())
}

fn decode_base32_secret(raw: &str) -> VaultResult<Zeroizing<Vec<u8>>> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.is_empty() {
        return Err(VaultError::InvalidTotp("empty base32 secret".into()));
    }
    let bytes = BASE32_NOPAD
        .decode(cleaned.as_bytes())
        .map_err(|_| VaultError::InvalidTotp("invalid base32 secret".into()))?;
    Ok(Zeroizing::new(bytes))
}

/// Compute RFC 6238 TOTP code at `unix_time_secs` (never exposes the seed).
pub fn generate_totp(spec: &TotpSpec, unix_time_secs: u64) -> VaultResult<String> {
    validate_totp_params(spec.digits, spec.period)?;
    let counter = (unix_time_secs / spec.period).to_be_bytes();
    let hash: Vec<u8> = match spec.algorithm {
        TotpAlgorithm::Sha1 => {
            let mut mac = <Hmac<Sha1> as KeyInit>::new_from_slice(&spec.secret)
                .map_err(|_| VaultError::InvalidTotp("hmac-sha1 init".into()))?;
            mac.update(&counter);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha256 => {
            let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&spec.secret)
                .map_err(|_| VaultError::InvalidTotp("hmac-sha256 init".into()))?;
            mac.update(&counter);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha512 => {
            let mut mac = <Hmac<Sha512> as KeyInit>::new_from_slice(&spec.secret)
                .map_err(|_| VaultError::InvalidTotp("hmac-sha512 init".into()))?;
            mac.update(&counter);
            mac.finalize().into_bytes().to_vec()
        }
    };
    let offset = (hash[hash.len() - 1] & 0x0f) as usize;
    let bin_code = ((hash[offset] as u32 & 0x7f) << 24)
        | ((hash[offset + 1] as u32) << 16)
        | ((hash[offset + 2] as u32) << 8)
        | (hash[offset + 3] as u32);
    let modulus = 10u32.pow(spec.digits);
    let code = bin_code % modulus;
    Ok(format!("{code:0width$}", width = spec.digits as usize))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_sha1_test_vector() {
        // RFC 6238 Appendix B: ASCII "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        let spec = parse_totp(
            "otpauth://totp/Test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=30&algorithm=SHA1",
        )
        .unwrap();
        assert_eq!(generate_totp(&spec, 59).unwrap(), "94287082");
        assert_eq!(generate_totp(&spec, 1111111109).unwrap(), "07081804");
        assert_eq!(generate_totp(&spec, 1234567890).unwrap(), "89005924");
    }

    #[test]
    fn rfc6238_sha256_and_sha512_test_vectors() {
        // RFC 6238 Appendix B: 32-byte ASCII "12345678901234567890123456789012"
        let secret_sha256 = BASE32_NOPAD.encode(b"12345678901234567890123456789012");
        let spec256 = parse_totp(&format!(
            "otpauth://totp/Test?secret={secret_sha256}&digits=8&period=30&algorithm=SHA256"
        ))
        .unwrap();
        assert_eq!(generate_totp(&spec256, 59).unwrap(), "46119246");
        assert_eq!(generate_totp(&spec256, 1111111109).unwrap(), "68084774");
        assert_eq!(generate_totp(&spec256, 1234567890).unwrap(), "91819424");

        // RFC 6238 Appendix B: 64-byte ASCII "1234567890123456789012345678901234567890123456789012345678901234"
        let secret_sha512 = BASE32_NOPAD
            .encode(b"1234567890123456789012345678901234567890123456789012345678901234");
        let spec512 = parse_totp(&format!(
            "otpauth://totp/Test?secret={secret_sha512}&digits=8&period=30&algorithm=SHA512"
        ))
        .unwrap();
        assert_eq!(generate_totp(&spec512, 59).unwrap(), "90693936");
        assert_eq!(generate_totp(&spec512, 1111111109).unwrap(), "25091201");
        assert_eq!(generate_totp(&spec512, 1234567890).unwrap(), "93441116");
    }
}
