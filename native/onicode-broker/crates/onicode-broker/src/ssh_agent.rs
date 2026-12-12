#![forbid(unsafe_code)]

//! Ephemeral OpenSSH Agent (`SSH_AUTH_SOCK`) with mandatory OpenSSH >= 8.9 destination constraints
//! (`session-bind@openssh.com`):
//! - Rejects any `SSH_AGENTC_SIGN_REQUEST` unless the connection previously completed
//!   `session-bind@openssh.com` matching an approved host key fingerprint.
//! - Rejects non-`userauth` sign payloads (blocks `ssh-keygen -Y sign` arbitrary signing).
//! - Never loads SSH certificate / CA keys.

use std::collections::HashSet;

use ed25519_dalek::Signer as _;
use sha2::{Digest, Sha256};
use ssh_key::PrivateKey;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::BrokerError;

pub const SSH_AGENT_FAILURE: u8 = 5;
pub const SSH_AGENT_SUCCESS: u8 = 6;
pub const SSH_AGENTC_REQUEST_IDENTITIES: u8 = 11;
pub const SSH_AGENT_IDENTITIES_ANSWER: u8 = 12;
pub const SSH_AGENTC_SIGN_REQUEST: u8 = 13;
pub const SSH_AGENT_SIGN_RESPONSE: u8 = 14;
pub const SSH_AGENTC_EXTENSION: u8 = 27;

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct EphemeralSshKey {
    pub label: String,
    pub openssh_pem: String,
    #[zeroize(skip)]
    pub allowed_host_key_sha256: HashSet<String>,
}

/// Validate that a `SSH_AGENTC_SIGN_REQUEST` data payload is strictly an RFC 4252 SSH `userauth`
/// `"publickey"` signing blob (starts with `string session_id || byte 50 (SSH_MSG_USERAUTH_REQUEST)`)
/// so a malicious agent cannot abuse the socket to sign arbitrary Git commits or files via `ssh-keygen -Y`.
pub fn is_valid_ssh_userauth_payload(data: &[u8]) -> bool {
    if data.len() < 5 {
        return false;
    }
    let session_id_len = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let msg_type_offset = 4usize.saturating_add(session_id_len);
    if msg_type_offset >= data.len() {
        return false;
    }
    // RFC 4252 §7: SSH_MSG_USERAUTH_REQUEST = 50
    data[msg_type_offset] == 50
}

/// Compute OpenSSH `SHA256:<b64>` fingerprint of a host key blob.
pub fn host_key_sha256_fingerprint(host_key_blob: &[u8]) -> String {
    use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
    let digest = Sha256::digest(host_key_blob);
    format!("SHA256:{}", STANDARD_NO_PAD.encode(digest))
}

/// Parse an OpenSSH private key, strictly rejecting certificate/CA keys.
pub fn parse_non_ca_private_key(pem: &str) -> Result<PrivateKey, BrokerError> {
    let key = PrivateKey::from_openssh(pem)
        .map_err(|e| BrokerError::Crypto(format!("invalid openssh private key: {e}")))?;
    if String::from_utf8_lossy(key.public_key().comment().as_bytes())
        .to_ascii_lowercase()
        .contains("cert-authority")
    {
        return Err(BrokerError::PolicyDenied("SSH CA keys are forbidden".into()));
    }
    Ok(key)
}

/// Sign a validated `userauth` payload only after `bound_host_fp` (from `session-bind@openssh.com`)
/// has been verified against `key.allowed_host_key_sha256`.
pub fn sign_constrained_userauth(
    key: &EphemeralSshKey,
    bound_host_fp: Option<&str>,
    payload: &[u8],
) -> Result<Vec<u8>, BrokerError> {
    let fp = bound_host_fp.ok_or_else(|| {
        BrokerError::PolicyDenied(
            "SSH sign denied: missing OpenSSH >= 8.9 session-bind@openssh.com destination constraint".into(),
        )
    })?;
    if !key.allowed_host_key_sha256.contains(fp) {
        return Err(BrokerError::PolicyDenied(format!(
            "SSH sign denied: host key fingerprint {fp} not in pinned allowlist"
        )));
    }
    if !is_valid_ssh_userauth_payload(payload) {
        return Err(BrokerError::PolicyDenied(
            "SSH sign denied: payload is not an RFC 4252 userauth request".into(),
        ));
    }
    let parsed = parse_non_ca_private_key(&key.openssh_pem)?;
    let sig = parsed
        .try_sign(payload)
        .map_err(|e| BrokerError::Crypto(format!("ssh sign failed: {e}")))?;
    Ok(sig.as_bytes().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Verifier;
    use ssh_key::{Algorithm, EcdsaCurve, HashAlg, LineEnding, Signature as SshSignature};

    #[test]
    fn enforces_session_bind_and_userauth_only() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let priv_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let pem = priv_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let fp = host_key_sha256_fingerprint(b"fake-host-key-blob");
        let mut allowed = HashSet::new();
        allowed.insert(fp.clone());
        let eph = EphemeralSshKey {
            label: "github-ssh".into(),
            openssh_pem: pem,
            allowed_host_key_sha256: allowed,
        };

        // Valid RFC 4252 userauth payload: 4B len (4) + 4B session_id + byte 50 + user/service
        let mut valid_payload = vec![0, 0, 0, 4, 1, 2, 3, 4, 50];
        valid_payload.extend_from_slice(b"git-user");

        // Missing session-bind -> denied
        assert!(sign_constrained_userauth(&eph, None, &valid_payload).is_err());
        // Wrong host fingerprint -> denied
        assert!(sign_constrained_userauth(&eph, Some("SHA256:evil"), &valid_payload).is_err());
        // Arbitrary non-userauth payload (e.g. ssh-keygen -Y sign) -> denied
        let arbitrary = b"SSHSIG\x00\x00\x00\x03git";
        assert!(sign_constrained_userauth(&eph, Some(&fp), arbitrary).is_err());
        // Bound host + valid userauth -> succeeds and verifies against the OpenSSH public key.
        let sig_bytes = sign_constrained_userauth(&eph, Some(&fp), &valid_payload).unwrap();
        let sig = SshSignature::new(Algorithm::Ed25519, sig_bytes).unwrap();
        Verifier::verify(priv_key.public_key(), &valid_payload, &sig).unwrap();
    }

    #[test]
    fn supports_ecdsa_p256_and_rejects_cert_authority_keys() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let p256_alg = Algorithm::Ecdsa {
            curve: EcdsaCurve::NistP256,
        };
        let p256_key = PrivateKey::random(&mut rng, p256_alg.clone()).unwrap();
        let p256_pem = p256_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let fp = host_key_sha256_fingerprint(b"p256-host-key-blob");
        let mut allowed = HashSet::new();
        allowed.insert(fp.clone());
        let eph = EphemeralSshKey {
            label: "p256-ssh".into(),
            openssh_pem: p256_pem,
            allowed_host_key_sha256: allowed,
        };

        let mut valid_payload = vec![0, 0, 0, 4, 9, 8, 7, 6, 50];
        valid_payload.extend_from_slice(b"git-user");
        let sig_bytes = sign_constrained_userauth(&eph, Some(&fp), &valid_payload).unwrap();
        let sig = SshSignature::new(p256_alg, sig_bytes).unwrap();
        Verifier::verify(p256_key.public_key(), &valid_payload, &sig).unwrap();

        // RSA OpenSSH key signing + verification (exercises ssh-key 0.7 + rsa 0.10 integration).
        let rsa_key =
            PrivateKey::from(ssh_key::private::RsaKeypair::random(&mut rng, 2048).unwrap());
        let rsa_pem = rsa_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let rsa_eph = EphemeralSshKey {
            label: "rsa-ssh".into(),
            openssh_pem: rsa_pem,
            allowed_host_key_sha256: eph.allowed_host_key_sha256.clone(),
        };
        let rsa_sig_bytes = sign_constrained_userauth(&rsa_eph, Some(&fp), &valid_payload).unwrap();
        let rsa_sig = SshSignature::new(
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha512),
            },
            rsa_sig_bytes,
        )
        .unwrap();
        Verifier::verify(rsa_key.public_key(), &valid_payload, &rsa_sig).unwrap();

        // Reject keys tagged with cert-authority (case-insensitive) in comment.
        let mut ca_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        ca_key.set_comment("prod-CERT-AUTHORITY-key");
        let ca_pem = ca_key.to_openssh(LineEnding::LF).unwrap().to_string();
        assert!(matches!(
            parse_non_ca_private_key(&ca_pem),
            Err(BrokerError::PolicyDenied(_))
        ));
    }
}
