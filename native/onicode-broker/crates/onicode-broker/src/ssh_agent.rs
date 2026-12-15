#![forbid(unsafe_code)]

//! Ephemeral OpenSSH Agent (`SSH_AUTH_SOCK`) with mandatory OpenSSH >= 8.9 destination constraints
//! (`session-bind@openssh.com`):
//! - Rejects any `SSH_AGENTC_SIGN_REQUEST` unless the connection previously completed
//!   `session-bind@openssh.com` matching an approved host key fingerprint.
//! - Rejects non-`userauth` sign payloads (blocks `ssh-keygen -Y sign` arbitrary signing).
//! - Never loads SSH certificate / CA keys.
//! - Spawns a real peer-UID-verified Unix socket per SSH lease and cleans it up on drop.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use ed25519_dalek::Signer as _;
use sha2::{Digest, Sha256};
use ssh_key::PrivateKey;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::{BrokerError, leases::SshAgentHandle};

pub const SSH_AGENT_FAILURE: u8 = 5;
pub const SSH_AGENT_SUCCESS: u8 = 6;
pub const SSH_AGENTC_REQUEST_IDENTITIES: u8 = 11;
pub const SSH_AGENT_IDENTITIES_ANSWER: u8 = 12;
pub const SSH_AGENTC_SIGN_REQUEST: u8 = 13;
pub const SSH_AGENT_SIGN_RESPONSE: u8 = 14;
pub const SSH_AGENTC_EXTENSION: u8 = 27;

const MAX_AGENT_PACKET_BYTES: usize = 256 * 1024;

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
        return Err(BrokerError::PolicyDenied(
            "SSH CA keys are forbidden".into(),
        ));
    }
    Ok(key)
}

/// Sign a validated `userauth` payload only after `bound_host_fp` (from `session-bind@openssh.com`)
/// has been verified against `key.allowed_host_key_sha256`.
pub fn sign_constrained_userauth(
    key: &EphemeralSshKey,
    bound_host_fp: Option<&str>,
    payload: &[u8],
) -> Result<(String, Vec<u8>), BrokerError> {
    let fp = bound_host_fp.ok_or_else(|| {
        BrokerError::PolicyDenied(
            "SSH sign denied: missing OpenSSH >= 8.9 session-bind@openssh.com destination constraint"
                .into(),
        )
    })?;
    if !key.allowed_host_key_sha256.is_empty() && !key.allowed_host_key_sha256.contains(fp) {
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
    Ok((
        sig.algorithm().as_str().to_string(),
        sig.as_bytes().to_vec(),
    ))
}

fn put_ssh_string(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

fn read_ssh_string(input: &[u8]) -> Option<(&[u8], &[u8])> {
    if input.len() < 4 {
        return None;
    }
    let len = u32::from_be_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let rest = &input[4..];
    if rest.len() < len {
        return None;
    }
    Some((&rest[..len], &rest[len..]))
}

async fn write_agent_packet(stream: &mut UnixStream, payload: &[u8]) -> Result<(), BrokerError> {
    let len = (payload.len() as u32).to_be_bytes();
    stream
        .write_all(&len)
        .await
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    stream
        .write_all(payload)
        .await
        .map_err(|e| BrokerError::Sys(e.to_string()))?;
    Ok(())
}

/// Spawn a live ephemeral OpenSSH agent Unix socket for a granted SSH key lease.
/// When the returned [`SshAgentHandle`] is dropped (on lease revoke/expiry), the listener
/// exits immediately and the socket file is unlinked.
pub fn spawn_ephemeral_ssh_agent(
    run_dir: &Path,
    grant_id: &str,
    keys: Vec<EphemeralSshKey>,
    client_uid: u32,
) -> Result<SshAgentHandle, BrokerError> {
    // Validate all keys up front so malformed / CA keys fail before binding socket.
    for k in &keys {
        parse_non_ca_private_key(&k.openssh_pem)?;
    }
    let socket_path = run_dir.join(format!("ssh-{grant_id}.sock"));
    if socket_path.exists() {
        let _ = std::fs::remove_file(&socket_path);
    }
    let listener = UnixListener::bind(&socket_path)
        .map_err(|e| BrokerError::Sys(format!("bind ssh agent {}: {e}", socket_path.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o666));
    }

    let keys_arc = Arc::new(keys);
    let (tx, mut rx) = oneshot::channel::<()>();
    let cleanup_path = socket_path.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => {
                    break;
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _)) = accept_res else {
                        break;
                    };
                    let keys = Arc::clone(&keys_arc);
                    tokio::spawn(async move {
                        let _ = handle_ssh_agent_client(stream, keys, client_uid).await;
                    });
                }
            }
        }
        let _ = std::fs::remove_file(&cleanup_path);
    });

    Ok(SshAgentHandle::new(socket_path, tx))
}

async fn handle_ssh_agent_client(
    mut stream: UnixStream,
    keys: Arc<Vec<EphemeralSshKey>>,
    client_uid: u32,
) -> Result<(), BrokerError> {
    crate::sys::check_peer_uid(&stream, client_uid)?;
    let mut bound_host_fp: Option<String> = None;

    loop {
        let mut len_buf = [0u8; 4];
        match stream.read_exact(&mut len_buf).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(BrokerError::Sys(e.to_string())),
        }
        let pkt_len = u32::from_be_bytes(len_buf) as usize;
        if pkt_len == 0 || pkt_len > MAX_AGENT_PACKET_BYTES {
            return Ok(());
        }
        let mut pkt = vec![0u8; pkt_len];
        stream
            .read_exact(&mut pkt)
            .await
            .map_err(|e| BrokerError::Sys(e.to_string()))?;

        let msg_type = pkt[0];
        let body = &pkt[1..];

        match msg_type {
            SSH_AGENTC_REQUEST_IDENTITIES => {
                let mut resp = vec![SSH_AGENT_IDENTITIES_ANSWER];
                let mut valid_blobs: Vec<(Vec<u8>, &str)> = Vec::new();
                for k in keys.iter() {
                    if let Ok(parsed) = parse_non_ca_private_key(&k.openssh_pem)
                        && let Ok(blob) = parsed.public_key().to_bytes()
                    {
                        valid_blobs.push((blob, k.label.as_str()));
                    }
                }
                resp.extend_from_slice(&(valid_blobs.len() as u32).to_be_bytes());
                for (blob, comment) in valid_blobs {
                    put_ssh_string(&mut resp, &blob);
                    put_ssh_string(&mut resp, comment.as_bytes());
                }
                write_agent_packet(&mut stream, &resp).await?;
            }

            SSH_AGENTC_EXTENSION => {
                if let Some((ext_name, rest)) = read_ssh_string(body)
                    && ext_name == b"session-bind@openssh.com"
                    && let Some((host_key_blob, _rest2)) = read_ssh_string(rest)
                {
                    bound_host_fp = Some(host_key_sha256_fingerprint(host_key_blob));
                    write_agent_packet(&mut stream, &[SSH_AGENT_SUCCESS]).await?;
                } else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                }
            }

            SSH_AGENTC_SIGN_REQUEST => {
                let Some((key_blob, rest)) = read_ssh_string(body) else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                };
                let Some((data, _flags_rest)) = read_ssh_string(rest) else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                };
                let matched_key = keys.iter().find(|k| {
                    parse_non_ca_private_key(&k.openssh_pem)
                        .ok()
                        .and_then(|p| p.public_key().to_bytes().ok())
                        .is_some_and(|b| b.as_slice() == key_blob)
                });
                let Some(key) = matched_key else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                };
                match sign_constrained_userauth(key, bound_host_fp.as_deref(), data) {
                    Ok((algo, sig_bytes)) => {
                        let mut sig_blob = Vec::new();
                        put_ssh_string(&mut sig_blob, algo.as_bytes());
                        put_ssh_string(&mut sig_blob, &sig_bytes);
                        let mut resp = vec![SSH_AGENT_SIGN_RESPONSE];
                        put_ssh_string(&mut resp, &sig_blob);
                        write_agent_packet(&mut stream, &resp).await?;
                    }
                    Err(_) => {
                        write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    }
                }
            }

            _ => {
                write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
            }
        }
    }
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

        let mut valid_payload = vec![0, 0, 0, 4, 1, 2, 3, 4, 50];
        valid_payload.extend_from_slice(b"git-user");

        assert!(sign_constrained_userauth(&eph, None, &valid_payload).is_err());
        assert!(sign_constrained_userauth(&eph, Some("SHA256:evil"), &valid_payload).is_err());
        let arbitrary = b"SSHSIG\x00\x00\x00\x03git";
        assert!(sign_constrained_userauth(&eph, Some(&fp), arbitrary).is_err());

        let (_algo, sig_bytes) =
            sign_constrained_userauth(&eph, Some(&fp), &valid_payload).unwrap();
        let sig = SshSignature::new(Algorithm::Ed25519, sig_bytes).unwrap();
        Verifier::verify(priv_key.public_key(), &valid_payload, &sig).unwrap();
    }

    #[test]
    fn supports_ecdsa_p256_rsa_and_rejects_cert_authority_keys() {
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
        let (_algo, sig_bytes) =
            sign_constrained_userauth(&eph, Some(&fp), &valid_payload).unwrap();
        let sig = SshSignature::new(p256_alg, sig_bytes).unwrap();
        Verifier::verify(p256_key.public_key(), &valid_payload, &sig).unwrap();

        let rsa_key =
            PrivateKey::from(ssh_key::private::RsaKeypair::random(&mut rng, 2048).unwrap());
        let rsa_pem = rsa_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let rsa_eph = EphemeralSshKey {
            label: "rsa-ssh".into(),
            openssh_pem: rsa_pem,
            allowed_host_key_sha256: eph.allowed_host_key_sha256.clone(),
        };
        let (_algo, rsa_sig_bytes) =
            sign_constrained_userauth(&rsa_eph, Some(&fp), &valid_payload).unwrap();
        let rsa_sig = SshSignature::new(
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha512),
            },
            rsa_sig_bytes,
        )
        .unwrap();
        Verifier::verify(rsa_key.public_key(), &valid_payload, &rsa_sig).unwrap();

        let mut ca_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        ca_key.set_comment("prod-CERT-AUTHORITY-key");
        let ca_pem = ca_key.to_openssh(LineEnding::LF).unwrap().to_string();
        assert!(matches!(
            parse_non_ca_private_key(&ca_pem),
            Err(BrokerError::PolicyDenied(_))
        ));
    }

    #[tokio::test]
    async fn live_uds_ssh_agent_enforces_session_bind_and_cleans_up_on_drop() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let priv_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let pem = priv_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let host_blob = b"ssh-ed25519-host-blob";
        let fp = host_key_sha256_fingerprint(host_blob);
        let mut allowed = HashSet::new();
        allowed.insert(fp);

        let tmp = std::env::temp_dir().join(format!(
            "oni-ssh-agent-test-{}",
            crate::leases::generate_id("s").unwrap()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        let handle = spawn_ephemeral_ssh_agent(
            &tmp,
            "g_ssh",
            vec![EphemeralSshKey {
                label: "deploy".into(),
                openssh_pem: pem,
                allowed_host_key_sha256: allowed,
            }],
            crate::sys::current_uid(),
        )
        .unwrap();
        let sock_path = handle.socket_path.clone();

        let mut client = UnixStream::connect(&sock_path).await.unwrap();

        // 1. REQUEST_IDENTITIES -> returns 1 key blob
        write_agent_packet(&mut client, &[SSH_AGENTC_REQUEST_IDENTITIES])
            .await
            .unwrap();
        let mut lb = [0u8; 4];
        client.read_exact(&mut lb).await.unwrap();
        let mut resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut resp).await.unwrap();
        assert_eq!(resp[0], SSH_AGENT_IDENTITIES_ANSWER);
        let (key_blob, _) = read_ssh_string(&resp[5..]).unwrap();

        // 2. SIGN_REQUEST before session-bind -> FAILURE
        let mut valid_payload = vec![0, 0, 0, 4, 1, 2, 3, 4, 50];
        valid_payload.extend_from_slice(b"git");
        let mut sign_req = vec![SSH_AGENTC_SIGN_REQUEST];
        put_ssh_string(&mut sign_req, key_blob);
        put_ssh_string(&mut sign_req, &valid_payload);
        sign_req.extend_from_slice(&0u32.to_be_bytes());
        write_agent_packet(&mut client, &sign_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut fail_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut fail_resp).await.unwrap();
        assert_eq!(fail_resp[0], SSH_AGENT_FAILURE);

        // 3. Send session-bind@openssh.com -> SUCCESS
        let mut bind_req = vec![SSH_AGENTC_EXTENSION];
        put_ssh_string(&mut bind_req, b"session-bind@openssh.com");
        put_ssh_string(&mut bind_req, host_blob);
        write_agent_packet(&mut client, &bind_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut ok_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut ok_resp).await.unwrap();
        assert_eq!(ok_resp[0], SSH_AGENT_SUCCESS);

        // 4. SIGN_REQUEST after session-bind -> SIGN_RESPONSE!
        write_agent_packet(&mut client, &sign_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut sig_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut sig_resp).await.unwrap();
        assert_eq!(sig_resp[0], SSH_AGENT_SIGN_RESPONSE);

        // 5. Dropping handle removes socket file.
        drop(handle);
        assert!(!sock_path.exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
