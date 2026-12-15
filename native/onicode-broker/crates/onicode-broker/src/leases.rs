#![forbid(unsafe_code)]

//! RAM-only Active Secret Lease Store:
//! - Holds zeroizable secret buffers (`Zeroizing<Vec<u8>>`) strictly in RAM
//! - Generates 192-bit random placeholders `oni_sec_v1_<b64url>` independent of secret bytes
//! - Binds each lease to a per-lease 192-bit `caller_token`, `thread_id`, and `appr_key_id`
//! - Enforces idle TTL (Thread leases), max TTL, time windows, request/byte/distinct-path budgets
//! - Tracks `Once` single-use leases atomically across redirect hops & response byte checks
//! - Broadcasts shutdown to ALL open ephemeral SSH agent client connections on revoke/expiry

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::Aead};
use oni_proto::types::{BudgetSpec, LifetimeSpec, RouteRule};
use rand::{TryRng as _, rngs::SysRng};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::BrokerError;

pub const PLACEHOLDER_PREFIX: &str = "oni_sec_v1_";

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn generate_placeholder() -> Result<String, BrokerError> {
    let mut bytes = [0u8; 24]; // 192 bits
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
    Ok(format!("{PLACEHOLDER_PREFIX}{}", B64URL.encode(bytes)))
}

pub fn generate_caller_token() -> Result<String, BrokerError> {
    let mut bytes = [0u8; 24]; // 192 bits
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
    Ok(format!("oni_tok_{}", B64URL.encode(bytes)))
}

pub fn generate_id(prefix: &str) -> Result<String, BrokerError> {
    let mut bytes = [0u8; 12];
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
    Ok(format!("{prefix}_{}", B64URL.encode(bytes)))
}

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct LeaseField {
    pub name: String,
    pub env_name: Option<String>,
    pub placeholder: String,
    pub is_secret: bool,
    #[zeroize(skip)]
    pub kind: u8,
    /// Plaintext bytes (only in RAM; for Overnight Pass sealed under `pass_key`).
    pub value: Vec<u8>,
}

/// Drop guard that broadcasts shutdown to the listener AND every active SSH agent client
/// connection, then unlinks the ephemeral socket file immediately.
pub struct SshAgentHandle {
    pub socket_path: PathBuf,
    shutdown_tx: watch::Sender<bool>,
}

impl SshAgentHandle {
    pub fn new(socket_path: PathBuf, shutdown_tx: watch::Sender<bool>) -> Self {
        Self {
            socket_path,
            shutdown_tx,
        }
    }
}

impl Drop for SshAgentHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

pub struct ActiveLease {
    pub grant_id: String,
    pub item_label: String,
    /// Bound Bitwarden cipher IDs (for `freeze_item` revocation).
    pub cipher_ids: Vec<Vec<u8>>,
    /// Approver key ID that authorized this lease (for `revoke_approver` cascade).
    pub appr_key_id: Vec<u8>,
    pub thread_id: String,
    pub caller_token: String,
    pub scheduled_task_id: Option<String>,
    pub unattended: bool,
    pub pass_id: Option<String>,
    pub routes: Vec<RouteRule>,
    pub lifetime: LifetimeSpec,
    pub budget: BudgetSpec,
    pub created_at: u64,
    pub last_used_at: u64,
    pub expires_at: u64,
    pub requests_used: u32,
    pub bytes_used: u64,
    pub distinct_paths: HashSet<String>,
    /// True while a single-use (`mode == 0`) request is actively in-flight (blocks concurrent 2nd use
    /// while permitting redirect hops and response-byte budget accounting before final revocation).
    pub once_in_flight: bool,
    pub fields: Vec<LeaseField>,
    pub ssh_agent: Option<SshAgentHandle>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseSummary {
    pub grant_id: String,
    pub item_label: String,
    pub thread_id: String,
    pub unattended: bool,
    pub hosts: Vec<String>,
    pub field_names: Vec<String>,
    pub created_at: u64,
    pub expires_at: u64,
    pub requests_used: u32,
    pub max_requests: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_auth_sock: Option<String>,
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct OvernightPassKey {
    pub pass_id: String,
    #[zeroize(skip)]
    pub appr_key_id: Option<Vec<u8>>,
    pub key: [u8; 32],
    pub expires_at: u64,
}

pub struct PendingRequestState {
    pub desc_hash: [u8; 32],
    pub signed_descriptor_cbor: Vec<u8>,
    pub descriptor: oni_proto::types::Descriptor,
    pub ephemeral_kem_sk: Option<Zeroizing<[u8; 32]>>,
}

/// Outcome of a budget check so callers can persist unattended circuit-breaker trips to SQLite/audit/push.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChargeOutcome {
    Allowed,
    UnattendedCircuitBreakerTripped,
}

#[derive(Default)]
pub struct LeaseManager {
    pub leases: HashMap<String, ActiveLease>,
    pub placeholder_index: HashMap<String, (String, usize)>,
    pub pending_requests: HashMap<String, PendingRequestState>,
    pub overnight_passes: HashMap<String, OvernightPassKey>,
    pub unattended_suspended: bool,
}

impl LeaseManager {
    pub fn create_overnight_pass(
        &mut self,
        max_secs: u64,
        appr_key_id: Option<Vec<u8>>,
    ) -> Result<String, BrokerError> {
        let clamped = max_secs.clamp(60, 12 * 3600);
        let pass_id = generate_id("pass")?;
        let mut key = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut key)
            .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
        let expires_at = now_unix_secs() + clamped;
        self.overnight_passes.insert(
            pass_id.clone(),
            OvernightPassKey {
                pass_id: pass_id.clone(),
                appr_key_id,
                key,
                expires_at,
            },
        );
        Ok(pass_id)
    }

    pub fn seal_under_pass(&self, pass_id: &str, plaintext: &[u8]) -> Result<Vec<u8>, BrokerError> {
        let pass = self
            .overnight_passes
            .get(pass_id)
            .ok_or_else(|| BrokerError::LeaseExpired("overnight pass not found".into()))?;
        let cipher = ChaCha20Poly1305::new_from_slice(&pass.key)
            .map_err(|_| BrokerError::Crypto("pass cipher init".into()))?;
        let mut nonce = [0u8; 12];
        SysRng
            .try_fill_bytes(&mut nonce)
            .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
        let ct = cipher
            .encrypt(&Nonce::from(nonce), plaintext)
            .map_err(|_| BrokerError::Crypto("pass seal failed".into()))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    pub fn open_under_pass(
        &self,
        pass_id: &str,
        sealed: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, BrokerError> {
        let now = now_unix_secs();
        let pass = self
            .overnight_passes
            .get(pass_id)
            .filter(|p| p.expires_at > now)
            .ok_or_else(|| {
                BrokerError::LeaseExpired("overnight pass expired or shredded".into())
            })?;
        if sealed.len() < 12 + 16 {
            return Err(BrokerError::Crypto("truncated pass ciphertext".into()));
        }
        let cipher = ChaCha20Poly1305::new_from_slice(&pass.key)
            .map_err(|_| BrokerError::Crypto("pass cipher init".into()))?;
        let nonce: [u8; 12] = sealed[..12].try_into().expect("checked >= 28 bytes");
        let pt = cipher
            .decrypt(&Nonce::from(nonce), &sealed[12..])
            .map_err(|_| BrokerError::Crypto("pass open failed".into()))?;
        Ok(Zeroizing::new(pt))
    }

    pub fn shred_overnight_pass(&mut self, pass_id: &str) -> usize {
        self.overnight_passes.remove(pass_id);
        let to_remove: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, l)| l.pass_id.as_deref() == Some(pass_id))
            .map(|(id, _)| id.clone())
            .collect();
        let count = to_remove.len();
        for id in to_remove {
            self.revoke_lease(&id);
        }
        count
    }

    pub fn insert_lease(&mut self, lease: ActiveLease) {
        let grant_id = lease.grant_id.clone();
        for (idx, field) in lease.fields.iter().enumerate() {
            if field.is_secret {
                self.placeholder_index
                    .insert(field.placeholder.clone(), (grant_id.clone(), idx));
            }
        }
        self.leases.insert(grant_id, lease);
    }

    pub fn revoke_lease(&mut self, grant_id: &str) -> bool {
        if let Some(lease) = self.leases.remove(grant_id) {
            for field in &lease.fields {
                self.placeholder_index.remove(&field.placeholder);
            }
            true
        } else {
            false
        }
    }

    /// Revoke all active RAM leases and overnight passes issued by a revoked approver.
    pub fn revoke_by_approver(&mut self, appr_key_id: &[u8]) -> usize {
        let pass_ids: Vec<String> = self
            .overnight_passes
            .iter()
            .filter(|(_, p)| p.appr_key_id.as_deref() == Some(appr_key_id))
            .map(|(id, _)| id.clone())
            .collect();
        let mut count = 0usize;
        for pid in pass_ids {
            count += self.shred_overnight_pass(&pid);
        }
        let lease_ids: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, l)| l.appr_key_id.as_slice() == appr_key_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in lease_ids {
            if self.revoke_lease(&id) {
                count += 1;
            }
        }
        count
    }

    /// Revoke all active RAM leases referencing a frozen Bitwarden cipher ID.
    pub fn revoke_by_cipher_id(&mut self, cipher_id: &[u8]) -> usize {
        let lease_ids: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, l)| l.cipher_ids.iter().any(|c| c.as_slice() == cipher_id))
            .map(|(id, _)| id.clone())
            .collect();
        let mut count = 0usize;
        for id in lease_ids {
            if self.revoke_lease(&id) {
                count += 1;
            }
        }
        count
    }

    pub fn authorize_lease_caller(
        &self,
        grant_id: &str,
        thread_id: Option<&str>,
        caller_token: Option<&str>,
        scheduled_task_id: Option<&str>,
    ) -> Result<(), BrokerError> {
        let lease = self
            .leases
            .get(grant_id)
            .ok_or_else(|| BrokerError::LeaseExpired(format!("grant {grant_id} not active")))?;

        if let Some(tok) = caller_token
            && !tok.is_empty()
        {
            if subtle::ConstantTimeEq::ct_eq(tok.as_bytes(), lease.caller_token.as_bytes()).into() {
                return Ok(());
            }
            return Err(BrokerError::Unauthorized(
                "invalid callerToken for requested lease".into(),
            ));
        }

        if lease.unattended {
            if let Some(ref pinned_task) = lease.scheduled_task_id
                && scheduled_task_id != Some(pinned_task.as_str())
                && thread_id != Some(lease.thread_id.as_str())
            {
                return Err(BrokerError::Unauthorized(format!(
                    "standing grant {grant_id} is restricted to scheduledTaskId '{pinned_task}'"
                )));
            }
            return Ok(());
        }

        if let Some(tid) = thread_id
            && tid == lease.thread_id
        {
            return Ok(());
        }

        Err(BrokerError::Unauthorized(format!(
            "lease {grant_id} is bound to another thread; supply matching threadId or callerToken"
        )))
    }

    pub fn kill_all_unattended(&mut self) -> usize {
        self.unattended_suspended = true;
        self.overnight_passes.clear();
        let to_remove: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, l)| l.unattended)
            .map(|(id, _)| id.clone())
            .collect();
        let count = to_remove.len();
        for id in to_remove {
            self.revoke_lease(&id);
        }
        count
    }

    pub fn clear_unattended_suspension(&mut self) {
        self.unattended_suspended = false;
    }

    pub fn revoke_all(&mut self) -> usize {
        let count = self.leases.len();
        self.leases.clear();
        self.placeholder_index.clear();
        self.overnight_passes.clear();
        count
    }

    /// Sweep expired leases, passes, and pending approval requests.
    /// Note: Standing (mode 2) and Overnight Pass (mode 3) leases survive idle periods until
    /// `expires_at` so nightly scheduled tasks do not die after a 30-minute idle timeout!
    pub fn sweep_expired(&mut self, now: u64) {
        self.pending_requests
            .retain(|_, p| p.descriptor.expires_at > now);

        let expired_passes: Vec<String> = self
            .overnight_passes
            .iter()
            .filter(|(_, p)| p.expires_at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for pid in expired_passes {
            self.shred_overnight_pass(&pid);
        }

        let expired_leases: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, l)| {
                let idle_expired = !l.unattended
                    && l.lifetime.idle_secs > 0
                    && now.saturating_sub(l.last_used_at) >= l.lifetime.idle_secs;
                l.expires_at <= now || idle_expired
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired_leases {
            self.revoke_lease(&id);
        }
    }

    /// Check lease validity, time window, and deduct budget.
    /// When `is_redirect_hop` is true for a `Once` lease, allows completing the in-flight redirect
    /// chain without double-charging `max_requests` (still checks byte/path budgets).
    pub fn charge_lease_usage(
        &mut self,
        grant_id: &str,
        path: &str,
        bytes: u64,
        now: u64,
        is_redirect_hop: bool,
    ) -> Result<ChargeOutcome, BrokerError> {
        self.sweep_expired(now);
        let is_unattended = self
            .leases
            .get(grant_id)
            .map(|l| l.unattended)
            .ok_or_else(|| BrokerError::LeaseExpired(format!("lease {grant_id} not active")))?;

        if is_unattended && self.unattended_suspended {
            return Err(BrokerError::PolicyDenied(
                "all unattended grants are suspended by circuit breaker".into(),
            ));
        }

        let lease = self
            .leases
            .get_mut(grant_id)
            .ok_or_else(|| BrokerError::LeaseExpired(format!("lease {grant_id} expired")))?;

        if lease.lifetime.mode == 0 && lease.once_in_flight && !is_redirect_hop {
            return Err(BrokerError::LeaseExpired(
                "single-use lease is already in flight or consumed".into(),
            ));
        }

        if !lease.lifetime.windows.is_empty() {
            let minute_of_day = ((now % 86_400) / 60) as u16;
            let in_window = lease.lifetime.windows.iter().any(|w| {
                if w.start_min <= w.end_min {
                    minute_of_day >= w.start_min && minute_of_day <= w.end_min
                } else {
                    minute_of_day >= w.start_min || minute_of_day <= w.end_min
                }
            });
            if !in_window {
                return Err(BrokerError::PolicyDenied(
                    "outside permitted unattended time window".into(),
                ));
            }
        }

        let next_reqs = if is_redirect_hop {
            lease.requests_used
        } else {
            lease.requests_used.saturating_add(1)
        };
        let next_bytes = lease.bytes_used.saturating_add(bytes);
        let new_path = !lease.distinct_paths.contains(path);
        let next_paths = lease.distinct_paths.len() as u32 + u32::from(new_path);

        if next_reqs > lease.budget.max_requests
            || next_bytes > lease.budget.max_bytes
            || next_paths > lease.budget.max_distinct_paths
        {
            if is_unattended {
                self.kill_all_unattended();
                return Ok(ChargeOutcome::UnattendedCircuitBreakerTripped);
            }
            self.revoke_lease(grant_id);
            return Err(BrokerError::PolicyDenied(
                "lease budget exceeded; circuit breaker triggered".into(),
            ));
        }

        lease.requests_used = next_reqs;
        lease.bytes_used = next_bytes;
        lease.distinct_paths.insert(path.to_string());
        lease.last_used_at = now;
        if lease.lifetime.mode == 0 {
            lease.once_in_flight = true;
        }
        Ok(ChargeOutcome::Allowed)
    }

    pub fn charge_response_bytes(
        &mut self,
        grant_id: &str,
        bytes: u64,
    ) -> Result<ChargeOutcome, BrokerError> {
        let Some(lease) = self.leases.get_mut(grant_id) else {
            return Ok(ChargeOutcome::Allowed);
        };
        let is_unattended = lease.unattended;
        let next_bytes = lease.bytes_used.saturating_add(bytes);
        if next_bytes > lease.budget.max_bytes {
            if is_unattended {
                self.kill_all_unattended();
                return Ok(ChargeOutcome::UnattendedCircuitBreakerTripped);
            }
            self.revoke_lease(grant_id);
            return Err(BrokerError::PolicyDenied(
                "response byte budget exceeded; circuit breaker triggered".into(),
            ));
        }
        lease.bytes_used = next_bytes;
        Ok(ChargeOutcome::Allowed)
    }

    /// Consume a single-use (`mode == 0`) lease once its logical request + response accounting ends.
    pub fn finish_request_if_once(&mut self, grant_id: &str) {
        let should_revoke = self
            .leases
            .get(grant_id)
            .is_some_and(|l| l.lifetime.mode == 0 && l.once_in_flight);
        if should_revoke {
            self.revoke_lease(grant_id);
        }
    }

    pub fn active_pass_ids(&self) -> Vec<String> {
        self.overnight_passes.keys().cloned().collect()
    }

    /// Collect secret byte values for active leases granting `host` so passthrough responses can be
    /// scrubbed against cross-request header reflection.
    pub fn active_secrets_for_host(&self, norm_host: &str) -> Vec<Zeroizing<Vec<u8>>> {
        let mut out = Vec::new();
        for lease in self.leases.values() {
            if !lease
                .routes
                .iter()
                .any(|r| r.host.eq_ignore_ascii_case(norm_host))
            {
                continue;
            }
            for f in &lease.fields {
                if !f.is_secret {
                    continue;
                }
                if let Some(ref pid) = lease.pass_id {
                    if let Ok(pt) = self.open_under_pass(pid, &f.value) {
                        out.push(pt);
                    }
                } else {
                    out.push(Zeroizing::new(f.value.clone()));
                }
            }
        }
        out
    }

    pub fn summaries(&self, filter_thread_id: Option<&str>) -> Vec<LeaseSummary> {
        self.leases
            .values()
            .filter(|l| filter_thread_id.is_none_or(|tid| l.thread_id == tid || l.unattended))
            .map(|l| LeaseSummary {
                grant_id: l.grant_id.clone(),
                item_label: l.item_label.clone(),
                thread_id: l.thread_id.clone(),
                unattended: l.unattended,
                hosts: l.routes.iter().map(|r| r.host.clone()).collect(),
                field_names: l.fields.iter().map(|f| f.name.clone()).collect(),
                created_at: l.created_at,
                expires_at: l.expires_at,
                requests_used: l.requests_used,
                max_requests: l.budget.max_requests,
                ssh_auth_sock: l
                    .ssh_agent
                    .as_ref()
                    .map(|h| h.socket_path.to_string_lossy().into_owned()),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_breach_triggers_unattended_circuit_breaker_and_standing_survives_idle() {
        let mut mgr = LeaseManager::default();
        let now = now_unix_secs();
        let pass_id = mgr
            .create_overnight_pass(3600, Some(vec![0x11; 16]))
            .unwrap();
        let sealed = mgr.seal_under_pass(&pass_id, b"dev-token").unwrap();
        mgr.insert_lease(ActiveLease {
            grant_id: "g_night".into(),
            item_label: "env: New Relic (staging)".into(),
            cipher_ids: vec![],
            appr_key_id: vec![0x11; 16],
            thread_id: "t1".into(),
            caller_token: generate_caller_token().unwrap(),
            scheduled_task_id: None,
            unattended: true,
            pass_id: Some(pass_id.clone()),
            routes: vec![],
            lifetime: LifetimeSpec {
                mode: 3,
                idle_secs: 60, // Standing/overnight MUST NOT die after 60s idle!
                max_secs: 28800,
                windows: vec![],
            },
            budget: BudgetSpec {
                max_requests: 2,
                max_bytes: 1000,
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
                name: "NEW_RELIC_API_KEY".into(),
                env_name: Some("NEW_RELIC_API_KEY".into()),
                placeholder: generate_placeholder().unwrap(),
                is_secret: true,
                kind: 3,
                value: sealed,
            }],
            ssh_agent: None,
        });

        // After 120s idle (exceeding idle_secs=60), unattended lease is STILL active!
        mgr.sweep_expired(now + 120);
        assert!(mgr.leases.contains_key("g_night"));

        assert_eq!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now + 120, false)
                .unwrap(),
            ChargeOutcome::Allowed
        );
        assert_eq!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now + 120, false)
                .unwrap(),
            ChargeOutcome::Allowed
        );
        assert_eq!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now + 120, false)
                .unwrap(),
            ChargeOutcome::UnattendedCircuitBreakerTripped
        );
        assert!(mgr.unattended_suspended);
        assert!(mgr.leases.is_empty());
        assert!(mgr.overnight_passes.is_empty());

        mgr.clear_unattended_suspension();
        assert!(!mgr.unattended_suspended);
    }

    #[test]
    fn single_use_lease_survives_redirect_hop_and_checks_response_bytes_before_revoking() {
        let mut mgr = LeaseManager::default();
        let now = now_unix_secs();
        let tok = generate_caller_token().unwrap();
        mgr.insert_lease(ActiveLease {
            grant_id: "g_once".into(),
            item_label: "env: Prod".into(),
            cipher_ids: vec![],
            appr_key_id: vec![0x22; 16],
            thread_id: "t1".into(),
            caller_token: tok.clone(),
            scheduled_task_id: None,
            unattended: false,
            pass_id: None,
            routes: vec![RouteRule {
                host: "api.example.com".into(),
                port: 443,
                methods: vec!["GET".into()],
                path_globs: vec!["/**".into()],
                template: "default".into(),
                tier: 1,
                allow_private_ip: false,
                ssh_host_key_sha256: vec![],
            }],
            lifetime: LifetimeSpec {
                mode: 0,
                idle_secs: 60,
                max_secs: 300,
                windows: vec![],
            },
            budget: BudgetSpec {
                max_requests: 1,
                max_bytes: 1024,
                max_distinct_paths: 2,
            },
            created_at: now,
            last_used_at: now,
            expires_at: now + 300,
            requests_used: 0,
            bytes_used: 0,
            distinct_paths: HashSet::new(),
            once_in_flight: false,
            fields: vec![],
            ssh_agent: None,
        });

        assert!(
            mgr.authorize_lease_caller("g_once", Some("t2"), None, None)
                .is_err()
        );
        assert!(
            mgr.authorize_lease_caller("g_once", None, Some(&tok), None)
                .is_ok()
        );

        // Hop 0 succeeds & marks in-flight
        mgr.charge_lease_usage("g_once", "/v1", 10, now, false)
            .unwrap();
        // Concurrent second independent request is rejected!
        assert!(
            mgr.charge_lease_usage("g_once", "/v1", 10, now, false)
                .is_err()
        );
        // Redirect hop on same logical request succeeds!
        mgr.charge_lease_usage("g_once", "/v2", 0, now, true)
            .unwrap();
        // Response byte budget is still enforced!
        mgr.charge_response_bytes("g_once", 500).unwrap();
        // Finalizing request revokes single-use lease!
        mgr.finish_request_if_once("g_once");
        assert!(!mgr.leases.contains_key("g_once"));
    }
}
