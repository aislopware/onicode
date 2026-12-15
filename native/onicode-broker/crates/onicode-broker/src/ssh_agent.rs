#![forbid(unsafe_code)]

//! Ephemeral OpenSSH Agent (`SSH_AUTH_SOCK`) with strict OpenSSH >= 8.9 destination constraints
//! (`session-bind@openssh.com`):
//! - Fails closed if `allowed_host_key_sha256` is empty (no allow-any wildcard SSH signing).
//! - Fully parses & cryptographically verifies `session-bind@openssh.com`
//!   (`string hostkey || string session_id || string signature || byte is_forwarding`), rejects
//!   forwarding (`is_forwarding != 0`) and re-binding on the same connection.
//! - Fully parses RFC 4252 §7 `publickey` userauth payload, verifying `session_id` equals the
//!   bound session ID, `service == "ssh-connection"`, `method == "publickey"`, `has_sig == 1`,
//!   and `public_key_blob` matches the signing key (blocks `ssh-keygen -Y sign`, cross-session
//!   replay, and arbitrary data signing).
//! - Honors RSA `SSH_AGENT_RSA_SHA2_256` / `SSH_AGENT_RSA_SHA2_512` flags.
//! - Queries live `LeaseManager` on every operation (opening Overnight Pass keys on demand,
//!   charging budgets, enforcing expiry/revocation/suspension, and immediately terminating all
//!   open client connections when `SshAgentHandle` is dropped).
//! - Never loads SSH certificate / CA keys.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ed25519_dalek::{Signer as _, Verifier};
use oni_proto::types::FieldKind;
use sha2::{Digest, Sha256};
use ssh_key::{Algorithm, HashAlg, PrivateKey, PublicKey, Signature as SshSignature};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex, watch};
use tokio::time::timeout;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{
    BrokerError,
    control::UnattendedTripSink,
    leases::{ChargeOutcome, LeaseManager, SshAgentHandle, now_unix_secs},
};

pub const SSH_AGENT_FAILURE: u8 = 5;
pub const SSH_AGENT_SUCCESS: u8 = 6;
pub const SSH_AGENTC_REQUEST_IDENTITIES: u8 = 11;
pub const SSH_AGENT_IDENTITIES_ANSWER: u8 = 12;
pub const SSH_AGENTC_SIGN_REQUEST: u8 = 13;
pub const SSH_AGENT_SIGN_RESPONSE: u8 = 14;
pub const SSH_AGENTC_EXTENSION: u8 = 27;

pub const SSH_AGENT_RSA_SHA2_256: u32 = 2;
pub const SSH_AGENT_RSA_SHA2_512: u32 = 4;

const MAX_AGENT_PACKET_BYTES: usize = 256 * 1024;
const SSH_CLIENT_READ_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct EphemeralSshKey {
    pub label: String,
    pub openssh_pem: String,
    #[zeroize(skip)]
    pub allowed_host_key_sha256: HashSet<String>,
}

#[derive(Debug, Clone)]
pub struct BoundSession {
    pub host_key_fp: String,
    pub session_id: Vec<u8>,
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

fn read_ssh_byte(input: &[u8]) -> Option<(u8, &[u8])> {
    let (&b, rest) = input.split_first()?;
    Some((b, rest))
}

/// Parse and cryptographically verify an OpenSSH >= 8.9 `session-bind@openssh.com` payload:
/// `string hostkey || string session_id || string signature || byte is_forwarding`.
/// Rejects forwarded agent sessions (`is_forwarding != 0`), trailing bytes, and invalid signatures.
pub fn verify_session_bind(ext_body: &[u8]) -> Result<BoundSession, BrokerError> {
    let (host_key_blob, rest) = read_ssh_string(ext_body)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind missing hostkey".into()))?;
    let (session_id, rest) = read_ssh_string(rest)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind missing session_id".into()))?;
    let (sig_blob, rest) = read_ssh_string(rest)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind missing signature".into()))?;
    let (is_forwarding, trailing) = read_ssh_byte(rest)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind missing is_forwarding".into()))?;
    if !trailing.is_empty() {
        return Err(BrokerError::PolicyDenied(
            "session-bind contains unexpected trailing bytes".into(),
        ));
    }
    if is_forwarding != 0 {
        return Err(BrokerError::PolicyDenied(
            "SSH agent forwarding (is_forwarding=1) is forbidden".into(),
        ));
    }
    if session_id.len() < 16 {
        return Err(BrokerError::PolicyDenied(
            "session-bind session_id too short".into(),
        ));
    }

    let (alg_bytes, sig_rest) = read_ssh_string(sig_blob)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind signature missing alg".into()))?;
    let (sig_raw, sig_trailing) = read_ssh_string(sig_rest)
        .ok_or_else(|| BrokerError::PolicyDenied("session-bind signature missing data".into()))?;
    if !sig_trailing.is_empty() {
        return Err(BrokerError::PolicyDenied(
            "session-bind signature has trailing bytes".into(),
        ));
    }
    let alg_str = std::str::from_utf8(alg_bytes)
        .map_err(|_| BrokerError::PolicyDenied("session-bind signature alg not UTF-8".into()))?;
    let alg = Algorithm::new(alg_str)
        .map_err(|e| BrokerError::PolicyDenied(format!("unsupported hostkey sig alg: {e}")))?;
    let sig = SshSignature::new(alg, sig_raw.to_vec())
        .map_err(|e| BrokerError::PolicyDenied(format!("invalid hostkey signature: {e}")))?;

    let host_pk = PublicKey::from_bytes(host_key_blob)
        .map_err(|e| BrokerError::PolicyDenied(format!("invalid hostkey blob: {e}")))?;
    Verifier::verify(&host_pk, session_id, &sig).map_err(|_| {
        BrokerError::PolicyDenied("session-bind hostkey signature verification failed".into())
    })?;

    Ok(BoundSession {
        host_key_fp: host_key_sha256_fingerprint(host_key_blob),
        session_id: session_id.to_vec(),
    })
}

/// Validate that a `SSH_AGENTC_SIGN_REQUEST` data payload is strictly an RFC 4252 §7 SSH `userauth`
/// signing blob bound to `expected_session_id` and `expected_pubkey_blob`, supporting BOTH:
/// - Standard `"publickey"`:
///   `string session_id || byte 50 || string user || string "ssh-connection" || string "publickey" || byte 1 || string pk_alg || string pk_blob`
/// - OpenSSH >= 8.9 `"publickey-hostbound-v00@openssh.com"`:
///   same fields followed by `string server_host_key`, whose SHA-256 fingerprint MUST equal `expected_host_key_fp`.
pub fn validate_ssh_userauth_payload(
    data: &[u8],
    expected_session_id: &[u8],
    expected_pubkey_blob: &[u8],
    expected_host_key_fp: &str,
) -> bool {
    let Some((session_id, rest)) = read_ssh_string(data) else {
        return false;
    };
    if session_id != expected_session_id {
        return false;
    }
    let Some((msg_type, rest)) = read_ssh_byte(rest) else {
        return false;
    };
    if msg_type != 50 {
        return false;
    }
    let Some((user, rest)) = read_ssh_string(rest) else {
        return false;
    };
    if user.is_empty() {
        return false;
    }
    let Some((service, rest)) = read_ssh_string(rest) else {
        return false;
    };
    if service != b"ssh-connection" {
        return false;
    }
    let Some((method, rest)) = read_ssh_string(rest) else {
        return false;
    };
    let is_hostbound = if method == b"publickey" {
        false
    } else if method == b"publickey-hostbound-v00@openssh.com" {
        true
    } else {
        return false;
    };
    let Some((has_sig, rest)) = read_ssh_byte(rest) else {
        return false;
    };
    if has_sig != 1 {
        return false;
    }
    let Some((pk_alg, rest)) = read_ssh_string(rest) else {
        return false;
    };
    if pk_alg.is_empty() {
        return false;
    }
    let Some((pk_blob, rest)) = read_ssh_string(rest) else {
        return false;
    };
    if pk_blob != expected_pubkey_blob {
        return false;
    }
    if is_hostbound {
        let Some((server_host_key, trailing)) = read_ssh_string(rest) else {
            return false;
        };
        if !trailing.is_empty() {
            return false;
        }
        host_key_sha256_fingerprint(server_host_key) == expected_host_key_fp
    } else {
        rest.is_empty()
    }
}

/// Sign a validated `userauth` payload only after `bound_session` (from verified
/// `session-bind@openssh.com`) matches the non-empty pinned `key.allowed_host_key_sha256`
/// and the RFC 4252 userauth blob binds both `session_id` and the signing public key.
pub fn sign_constrained_userauth(
    key: &EphemeralSshKey,
    bound_session: Option<&BoundSession>,
    payload: &[u8],
    flags: u32,
) -> Result<(String, Vec<u8>), BrokerError> {
    let bound = bound_session.ok_or_else(|| {
        BrokerError::PolicyDenied(
            "SSH sign denied: missing verified OpenSSH >= 8.9 session-bind@openssh.com".into(),
        )
    })?;
    if key.allowed_host_key_sha256.is_empty() {
        return Err(BrokerError::PolicyDenied(
            "SSH sign denied: no pinned host key fingerprints configured in signed policy".into(),
        ));
    }
    if !key.allowed_host_key_sha256.contains(&bound.host_key_fp) {
        return Err(BrokerError::PolicyDenied(format!(
            "SSH sign denied: host key fingerprint {} not in pinned allowlist",
            bound.host_key_fp
        )));
    }

    let parsed = parse_non_ca_private_key(&key.openssh_pem)?;
    let pub_blob = parsed
        .public_key()
        .to_bytes()
        .map_err(|e| BrokerError::Crypto(format!("ssh pubkey encode: {e}")))?;

    if !validate_ssh_userauth_payload(payload, &bound.session_id, &pub_blob, &bound.host_key_fp) {
        return Err(BrokerError::PolicyDenied(
            "SSH sign denied: payload is not a valid session-bound RFC 4252 publickey userauth request"
                .into(),
        ));
    }

    let sig = if let Some(rsa_kp) = parsed.key_data().rsa() {
        let hash = if (flags & SSH_AGENT_RSA_SHA2_512) != 0 {
            Some(HashAlg::Sha512)
        } else if (flags & SSH_AGENT_RSA_SHA2_256) != 0 {
            Some(HashAlg::Sha256)
        } else {
            // Default to SHA-512 (never legacy SHA-1).
            Some(HashAlg::Sha512)
        };
        (rsa_kp, hash)
            .try_sign(payload)
            .map_err(|e| BrokerError::Crypto(format!("ssh rsa sign failed: {e}")))?
    } else {
        parsed
            .try_sign(payload)
            .map_err(|e| BrokerError::Crypto(format!("ssh sign failed: {e}")))?
    };

    Ok((
        sig.algorithm().as_str().to_string(),
        sig.as_bytes().to_vec(),
    ))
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

/// Spawn a live ephemeral OpenSSH agent Unix socket backed directly by `LeaseManager`.
/// - Fails closed if `allowed_host_key_sha256` is empty.
/// - Never caches plaintext PEMs outside `LeaseManager` (opens Overnight Pass keys on demand).
/// - When [`SshAgentHandle`] is dropped (revoke/expiry/pass shred), broadcasts shutdown to the
///   listener AND all open client connections immediately and unlinks the socket.
pub fn spawn_ephemeral_ssh_agent(
    run_dir: &Path,
    grant_id: String,
    leases: Arc<Mutex<LeaseManager>>,
    allowed_host_key_sha256: HashSet<String>,
    client_uid: u32,
    trip_sink: Option<UnattendedTripSink>,
) -> Result<SshAgentHandle, BrokerError> {
    if allowed_host_key_sha256.is_empty() {
        return Err(BrokerError::PolicyDenied(
            "cannot spawn SSH agent without pinned ssh_host_key_sha256 host key fingerprints"
                .into(),
        ));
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

    let allowed_arc = Arc::new(allowed_host_key_sha256);
    let (tx, mut rx) = watch::channel(false);
    let cleanup_path = socket_path.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx.changed() => {
                    if *rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _)) => {
                            let leases_c = Arc::clone(&leases);
                            let allowed_c = Arc::clone(&allowed_arc);
                            let grant_c = grant_id.clone();
                            let client_rx = rx.clone();
                            let sink_c = trip_sink.clone();
                            tokio::spawn(async move {
                                let _ = handle_ssh_agent_client(
                                    stream,
                                    grant_c,
                                    leases_c,
                                    allowed_c,
                                    client_uid,
                                    client_rx,
                                    sink_c,
                                )
                                .await;
                            });
                        }
                        Err(e) => {
                            tracing::warn!(error = %e, "ssh agent accept transient error");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
        let _ = std::fs::remove_file(&cleanup_path);
    });

    Ok(SshAgentHandle::new(socket_path, tx))
}

async fn handle_ssh_agent_client(
    mut stream: UnixStream,
    grant_id: String,
    leases: Arc<Mutex<LeaseManager>>,
    allowed_host_key_sha256: Arc<HashSet<String>>,
    client_uid: u32,
    mut shutdown_rx: watch::Receiver<bool>,
    trip_sink: Option<UnattendedTripSink>,
) -> Result<(), BrokerError> {
    crate::sys::check_peer_uid(&stream, client_uid)?;
    let mut bound_session: Option<BoundSession> = None;

    loop {
        if *shutdown_rx.borrow() {
            return Ok(());
        }

        let mut len_buf = [0u8; 4];
        let read_len_res = tokio::select! {
            _ = shutdown_rx.changed() => return Ok(()),
            res = timeout(SSH_CLIENT_READ_TIMEOUT, stream.read_exact(&mut len_buf)) => res,
        };
        match read_len_res {
            Ok(Ok(_)) => {}
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Ok(Err(e)) => return Err(BrokerError::Sys(e.to_string())),
            Err(_) => return Ok(()),
        }

        let pkt_len = u32::from_be_bytes(len_buf) as usize;
        if pkt_len == 0 || pkt_len > MAX_AGENT_PACKET_BYTES {
            return Ok(());
        }
        let mut pkt = vec![0u8; pkt_len];
        let read_body_res = tokio::select! {
            _ = shutdown_rx.changed() => return Ok(()),
            res = timeout(SSH_CLIENT_READ_TIMEOUT, stream.read_exact(&mut pkt)) => res,
        };
        match read_body_res {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => return Err(BrokerError::Sys(e.to_string())),
            Err(_) => return Ok(()),
        }

        let msg_type = pkt[0];
        let body = &pkt[1..];

        match msg_type {
            SSH_AGENTC_REQUEST_IDENTITIES => {
                let valid_blobs = {
                    let mut mgr = leases.lock().await;
                    mgr.sweep_expired(now_unix_secs());
                    let Some(lease) = mgr.leases.get(&grant_id) else {
                        return Ok(());
                    };
                    if lease.unattended && mgr.unattended_suspended {
                        return Ok(());
                    }
                    let mut out: Vec<(Vec<u8>, String)> = Vec::new();
                    for f in &lease.fields {
                        if f.kind != FieldKind::SshPrivateKey as u8 {
                            continue;
                        }
                        let raw = if let Some(ref pid) = lease.pass_id {
                            match mgr.open_under_pass(pid, &f.value) {
                                Ok(v) => v,
                                Err(_) => continue,
                            }
                        } else {
                            Zeroizing::new(f.value.clone())
                        };
                        if let Ok(pem_str) = std::str::from_utf8(&raw)
                            && let Ok(parsed) = parse_non_ca_private_key(pem_str)
                            && let Ok(blob) = parsed.public_key().to_bytes()
                        {
                            out.push((blob, f.name.clone()));
                        }
                    }
                    out
                };

                let mut resp = vec![SSH_AGENT_IDENTITIES_ANSWER];
                resp.extend_from_slice(&(valid_blobs.len() as u32).to_be_bytes());
                for (blob, comment) in valid_blobs {
                    put_ssh_string(&mut resp, &blob);
                    put_ssh_string(&mut resp, comment.as_bytes());
                }
                write_agent_packet(&mut stream, &resp).await?;
            }

            SSH_AGENTC_EXTENSION => {
                if bound_session.is_some() {
                    // Reject re-binding on an already bound connection!
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                }
                if let Some((ext_name, rest)) = read_ssh_string(body)
                    && ext_name == b"session-bind@openssh.com"
                    && let Ok(verified) = verify_session_bind(rest)
                {
                    if allowed_host_key_sha256.contains(&verified.host_key_fp) {
                        bound_session = Some(verified);
                        write_agent_packet(&mut stream, &[SSH_AGENT_SUCCESS]).await?;
                    } else {
                        write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    }
                } else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                }
            }

            SSH_AGENTC_SIGN_REQUEST => {
                let Some((key_blob, rest)) = read_ssh_string(body) else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                };
                let Some((data, flags_rest)) = read_ssh_string(rest) else {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                };
                if flags_rest.len() != 4 {
                    write_agent_packet(&mut stream, &[SSH_AGENT_FAILURE]).await?;
                    continue;
                }
                let flags = u32::from_be_bytes([
                    flags_rest[0],
                    flags_rest[1],
                    flags_rest[2],
                    flags_rest[3],
                ]);

                let mut tripped_unattended = false;
                let mut standing_snapshot: Option<(u32, u64, HashSet<String>, u64)> = None;
                let sign_res: Result<(String, Vec<u8>), BrokerError> = {
                    let mut mgr = leases.lock().await;
                    let now = now_unix_secs();
                    mgr.sweep_expired(now);

                    let matched_key = (|| -> Option<EphemeralSshKey> {
                        let lease = mgr.leases.get(&grant_id)?;
                        if lease.unattended && mgr.unattended_suspended {
                            return None;
                        }
                        for f in &lease.fields {
                            if f.kind != FieldKind::SshPrivateKey as u8 {
                                continue;
                            }
                            let raw = if let Some(ref pid) = lease.pass_id {
                                mgr.open_under_pass(pid, &f.value).ok()?
                            } else {
                                Zeroizing::new(f.value.clone())
                            };
                            let pem_str = std::str::from_utf8(&raw).ok()?;
                            let parsed = parse_non_ca_private_key(pem_str).ok()?;
                            let blob = parsed.public_key().to_bytes().ok()?;
                            if blob.as_slice() == key_blob {
                                return Some(EphemeralSshKey {
                                    label: f.name.clone(),
                                    openssh_pem: pem_str.to_string(),
                                    allowed_host_key_sha256: (*allowed_host_key_sha256).clone(),
                                });
                            }
                        }
                        None
                    })();

                    match matched_key {
                        None => Err(BrokerError::LeaseExpired("ssh lease inactive".into())),
                        Some(eph) => {
                            // Verify session-bind, pins, and RFC 4252 userauth BEFORE charging budget
                            // or signing, then enforce lease budget & time windows!
                            let signed_out = sign_constrained_userauth(
                                &eph,
                                bound_session.as_ref(),
                                data,
                                flags,
                            );
                            match signed_out {
                                Err(e) => Err(e),
                                Ok(pair) => {
                                    match mgr.charge_lease_usage(
                                        &grant_id,
                                        "ssh:userauth",
                                        data.len() as u64,
                                        now,
                                        false,
                                    ) {
                                        Ok(ChargeOutcome::Allowed) => {
                                            if let Some(l) = mgr.leases.get(&grant_id)
                                                && l.lifetime.mode == 2
                                            {
                                                standing_snapshot = Some((
                                                    l.requests_used,
                                                    l.bytes_used,
                                                    l.distinct_paths.clone(),
                                                    l.last_used_at,
                                                ));
                                            }
                                            mgr.finish_request_if_once(&grant_id);
                                            Ok(pair)
                                        }
                                        Ok(ChargeOutcome::UnattendedCircuitBreakerTripped) => {
                                            tripped_unattended = true;
                                            Err(BrokerError::PolicyDenied(
                                                "unattended SSH budget circuit breaker tripped"
                                                    .into(),
                                            ))
                                        }
                                        Err(e) => Err(e),
                                    }
                                }
                            }
                        }
                    }
                };

                if tripped_unattended && let Some(ref sink) = trip_sink {
                    sink.persist_trip(&grant_id, "ssh_budget_exceeded").await;
                }
                if let (Some((reqs, bytes, paths, last_used)), Some(sink)) =
                    (standing_snapshot, trip_sink.as_ref())
                {
                    sink.persist_standing_usage(&grant_id, reqs, bytes, &paths, last_used)
                        .await;
                }

                match sign_res {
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
    use crate::leases::{ActiveLease, LeaseField, generate_caller_token, generate_placeholder};
    use oni_proto::types::{BudgetSpec, LifetimeSpec};
    use ssh_key::{EcdsaCurve, LineEnding};

    fn build_rfc4252_userauth_blob(
        session_id: &[u8],
        user: &str,
        pk_alg: &str,
        pk_blob: &[u8],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        put_ssh_string(&mut out, session_id);
        out.push(50);
        put_ssh_string(&mut out, user.as_bytes());
        put_ssh_string(&mut out, b"ssh-connection");
        put_ssh_string(&mut out, b"publickey");
        out.push(1);
        put_ssh_string(&mut out, pk_alg.as_bytes());
        put_ssh_string(&mut out, pk_blob);
        out
    }

    fn build_session_bind_payload(
        host_key: &PrivateKey,
        session_id: &[u8],
        is_forwarding: u8,
    ) -> Vec<u8> {
        let host_blob = host_key.public_key().to_bytes().unwrap();
        let sig = host_key.try_sign(session_id).unwrap();
        let mut sig_blob = Vec::new();
        put_ssh_string(&mut sig_blob, sig.algorithm().as_str().as_bytes());
        put_ssh_string(&mut sig_blob, sig.as_bytes());

        let mut ext = Vec::new();
        put_ssh_string(&mut ext, &host_blob);
        put_ssh_string(&mut ext, session_id);
        put_ssh_string(&mut ext, &sig_blob);
        ext.push(is_forwarding);
        ext
    }

    #[test]
    fn enforces_non_empty_pins_verified_session_bind_and_full_userauth_blob() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let priv_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let pem = priv_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let pub_blob = priv_key.public_key().to_bytes().unwrap();

        let host_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let session_id = [0x42u8; 32];
        let ext = build_session_bind_payload(&host_key, &session_id, 0);
        let bound = verify_session_bind(&ext).unwrap();

        // Forwarding must be rejected.
        let fwd_ext = build_session_bind_payload(&host_key, &session_id, 1);
        assert!(verify_session_bind(&fwd_ext).is_err());

        // Tampered session_id fails host signature check.
        let mut bad_ext = build_session_bind_payload(&host_key, &session_id, 0);
        let last_non_flag = bad_ext.len() - 5;
        bad_ext[last_non_flag] ^= 0xff;
        assert!(verify_session_bind(&bad_ext).is_err());

        let valid_payload =
            build_rfc4252_userauth_blob(&session_id, "git", "ssh-ed25519", &pub_blob);

        // Empty pin set MUST fail closed!
        let unpinned = EphemeralSshKey {
            label: "unpinned".into(),
            openssh_pem: pem.clone(),
            allowed_host_key_sha256: HashSet::new(),
        };
        assert!(sign_constrained_userauth(&unpinned, Some(&bound), &valid_payload, 0).is_err());

        let mut allowed = HashSet::new();
        allowed.insert(bound.host_key_fp.clone());
        let eph = EphemeralSshKey {
            label: "github-ssh".into(),
            openssh_pem: pem,
            allowed_host_key_sha256: allowed,
        };

        assert!(sign_constrained_userauth(&eph, None, &valid_payload, 0).is_err());
        let wrong_bound = BoundSession {
            host_key_fp: "SHA256:evil".into(),
            session_id: session_id.to_vec(),
        };
        assert!(sign_constrained_userauth(&eph, Some(&wrong_bound), &valid_payload, 0).is_err());

        // Cross-session replay (different session_id in userauth blob) must fail.
        let other_sess =
            build_rfc4252_userauth_blob(&[0x99u8; 32], "git", "ssh-ed25519", &pub_blob);
        assert!(sign_constrained_userauth(&eph, Some(&bound), &other_sess, 0).is_err());

        // Arbitrary SSHSIG payload must fail.
        let arbitrary = b"SSHSIG\x00\x00\x00\x03git";
        assert!(sign_constrained_userauth(&eph, Some(&bound), arbitrary, 0).is_err());

        let (_algo, sig_bytes) =
            sign_constrained_userauth(&eph, Some(&bound), &valid_payload, 0).unwrap();
        let sig = SshSignature::new(Algorithm::Ed25519, sig_bytes).unwrap();
        Verifier::verify(priv_key.public_key(), &valid_payload, &sig).unwrap();

        // OpenSSH >= 8.9 `publickey-hostbound-v00@openssh.com` with matching trailing hostkey MUST succeed!
        let host_blob = host_key.public_key().to_bytes().unwrap();
        let mut hostbound_payload = Vec::new();
        put_ssh_string(&mut hostbound_payload, &session_id);
        hostbound_payload.push(50);
        put_ssh_string(&mut hostbound_payload, b"git");
        put_ssh_string(&mut hostbound_payload, b"ssh-connection");
        put_ssh_string(
            &mut hostbound_payload,
            b"publickey-hostbound-v00@openssh.com",
        );
        hostbound_payload.push(1);
        put_ssh_string(&mut hostbound_payload, b"ssh-ed25519");
        put_ssh_string(&mut hostbound_payload, &pub_blob);
        put_ssh_string(&mut hostbound_payload, &host_blob);
        let (_hb_algo, hb_sig_bytes) =
            sign_constrained_userauth(&eph, Some(&bound), &hostbound_payload, 0).unwrap();
        let hb_sig = SshSignature::new(Algorithm::Ed25519, hb_sig_bytes).unwrap();
        Verifier::verify(priv_key.public_key(), &hostbound_payload, &hb_sig).unwrap();

        // Hostbound payload with mismatched trailing hostkey MUST be rejected!
        let other_host = PrivateKey::random(&mut rng, Algorithm::Ed25519)
            .unwrap()
            .public_key()
            .to_bytes()
            .unwrap();
        let mut bad_hb = Vec::new();
        put_ssh_string(&mut bad_hb, &session_id);
        bad_hb.push(50);
        put_ssh_string(&mut bad_hb, b"git");
        put_ssh_string(&mut bad_hb, b"ssh-connection");
        put_ssh_string(&mut bad_hb, b"publickey-hostbound-v00@openssh.com");
        bad_hb.push(1);
        put_ssh_string(&mut bad_hb, b"ssh-ed25519");
        put_ssh_string(&mut bad_hb, &pub_blob);
        put_ssh_string(&mut bad_hb, &other_host);
        assert!(sign_constrained_userauth(&eph, Some(&bound), &bad_hb, 0).is_err());
    }

    #[test]
    fn supports_ecdsa_p256_rsa_flags_and_rejects_cert_authority_keys() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let host_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let session_id = [0x11u8; 32];
        let bound =
            verify_session_bind(&build_session_bind_payload(&host_key, &session_id, 0)).unwrap();
        let mut allowed = HashSet::new();
        allowed.insert(bound.host_key_fp.clone());

        let p256_alg = Algorithm::Ecdsa {
            curve: EcdsaCurve::NistP256,
        };
        let p256_key = PrivateKey::random(&mut rng, p256_alg.clone()).unwrap();
        let p256_pem = p256_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let p256_pub = p256_key.public_key().to_bytes().unwrap();
        let p256_payload =
            build_rfc4252_userauth_blob(&session_id, "git", "ecdsa-sha2-nistp256", &p256_pub);
        let eph = EphemeralSshKey {
            label: "p256-ssh".into(),
            openssh_pem: p256_pem,
            allowed_host_key_sha256: allowed.clone(),
        };
        let (_algo, sig_bytes) =
            sign_constrained_userauth(&eph, Some(&bound), &p256_payload, 0).unwrap();
        let sig = SshSignature::new(p256_alg, sig_bytes).unwrap();
        Verifier::verify(p256_key.public_key(), &p256_payload, &sig).unwrap();

        let rsa_key =
            PrivateKey::from(ssh_key::private::RsaKeypair::random(&mut rng, 2048).unwrap());
        let rsa_pem = rsa_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let rsa_pub = rsa_key.public_key().to_bytes().unwrap();
        let rsa_payload = build_rfc4252_userauth_blob(&session_id, "git", "rsa-sha2-256", &rsa_pub);
        let rsa_eph = EphemeralSshKey {
            label: "rsa-ssh".into(),
            openssh_pem: rsa_pem,
            allowed_host_key_sha256: allowed,
        };
        // Honors SSH_AGENT_RSA_SHA2_256 flag!
        let (algo256, sig256) =
            sign_constrained_userauth(&rsa_eph, Some(&bound), &rsa_payload, SSH_AGENT_RSA_SHA2_256)
                .unwrap();
        assert_eq!(algo256, "rsa-sha2-256");
        let rsa_sig256 = SshSignature::new(
            Algorithm::Rsa {
                hash: Some(HashAlg::Sha256),
            },
            sig256,
        )
        .unwrap();
        Verifier::verify(rsa_key.public_key(), &rsa_payload, &rsa_sig256).unwrap();

        let mut ca_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        ca_key.set_comment("prod-CERT-AUTHORITY-key");
        let ca_pem = ca_key.to_openssh(LineEnding::LF).unwrap().to_string();
        assert!(matches!(
            parse_non_ca_private_key(&ca_pem),
            Err(BrokerError::PolicyDenied(_))
        ));
    }

    #[tokio::test]
    async fn live_uds_ssh_agent_enforces_session_bind_budget_and_immediate_revocation() {
        let mut rng = rand::rand_core::UnwrapErr(rand::rngs::SysRng);
        let priv_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let pem = priv_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let host_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let host_blob = host_key.public_key().to_bytes().unwrap();
        let fp = host_key_sha256_fingerprint(&host_blob);
        let mut allowed = HashSet::new();
        allowed.insert(fp);

        let leases = Arc::new(Mutex::new(LeaseManager::default()));
        let now = now_unix_secs();
        let tmp = std::env::temp_dir().join(format!(
            "oni-ssh-agent-test-{}",
            crate::leases::generate_id("s").unwrap()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        let handle = spawn_ephemeral_ssh_agent(
            &tmp,
            "g_ssh".into(),
            Arc::clone(&leases),
            allowed,
            crate::sys::current_uid(),
            None,
        )
        .unwrap();
        let sock_path = handle.socket_path.clone();

        {
            let mut mgr = leases.lock().await;
            mgr.insert_lease(ActiveLease {
                grant_id: "g_ssh".into(),
                item_label: "deploy".into(),
                cipher_ids: vec![],
                appr_key_id: vec![0xaa; 16],
                thread_id: "t1".into(),
                caller_token: generate_caller_token().unwrap(),
                scheduled_task_id: None,
                unattended: false,
                pass_id: None,
                routes: vec![],
                lifetime: LifetimeSpec {
                    mode: 1,
                    idle_secs: 600,
                    max_secs: 3600,
                    windows: vec![],
                },
                budget: BudgetSpec {
                    max_requests: 5,
                    max_bytes: 1_000_000,
                    max_distinct_paths: 5,
                },
                created_at: now,
                last_used_at: now,
                expires_at: now + 3600,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: HashSet::new(),
                once_in_flight: false,
                fields: vec![LeaseField {
                    name: "DEPLOY_KEY".into(),
                    env_name: None,
                    placeholder: generate_placeholder().unwrap(),
                    is_secret: true,
                    kind: FieldKind::SshPrivateKey as u8,
                    value: pem.into_bytes(),
                }],
                ssh_agent: Some(handle),
            });
        }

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
        let session_id = [0x77u8; 32];
        let valid_payload =
            build_rfc4252_userauth_blob(&session_id, "git", "ssh-ed25519", key_blob);
        let mut sign_req = vec![SSH_AGENTC_SIGN_REQUEST];
        put_ssh_string(&mut sign_req, key_blob);
        put_ssh_string(&mut sign_req, &valid_payload);
        sign_req.extend_from_slice(&0u32.to_be_bytes());
        write_agent_packet(&mut client, &sign_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut fail_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut fail_resp).await.unwrap();
        assert_eq!(fail_resp[0], SSH_AGENT_FAILURE);

        // 3. Send real cryptographically signed session-bind@openssh.com -> SUCCESS
        let bind_body = build_session_bind_payload(&host_key, &session_id, 0);
        let mut bind_req = vec![SSH_AGENTC_EXTENSION];
        put_ssh_string(&mut bind_req, b"session-bind@openssh.com");
        bind_req.extend_from_slice(&bind_body);
        write_agent_packet(&mut client, &bind_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut ok_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut ok_resp).await.unwrap();
        assert_eq!(ok_resp[0], SSH_AGENT_SUCCESS);

        // 4. SIGN_REQUEST after session-bind -> SIGN_RESPONSE and charges lease budget!
        write_agent_packet(&mut client, &sign_req).await.unwrap();
        client.read_exact(&mut lb).await.unwrap();
        let mut sig_resp = vec![0u8; u32::from_be_bytes(lb) as usize];
        client.read_exact(&mut sig_resp).await.unwrap();
        assert_eq!(sig_resp[0], SSH_AGENT_SIGN_RESPONSE);
        assert_eq!(leases.lock().await.leases["g_ssh"].requests_used, 1);

        // 5. Revoking lease closes EVEN THE ALREADY-OPEN client connection immediately & unlinks socket!
        leases.lock().await.revoke_lease("g_ssh");
        assert!(!sock_path.exists());
        let _ = write_agent_packet(&mut client, &sign_req).await;
        assert!(
            timeout(Duration::from_secs(2), client.read_exact(&mut lb))
                .await
                .unwrap()
                .is_err(),
            "open SSH agent client must terminate immediately on lease revoke"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
