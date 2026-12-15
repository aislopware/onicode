#![forbid(unsafe_code)]

//! RAM-only Active Secret Lease Store:
//! - Holds zeroizable secret buffers (`Zeroizing<Vec<u8>>`) strictly in RAM
//! - Generates 192-bit random placeholders `oni_sec_v1_<b64url>` independent of secret bytes
//! - Binds each lease to a per-lease 192-bit `caller_token` and `thread_id` inside the broker
//! - Enforces idle TTL, max TTL, time windows, request/byte/distinct-path budgets
//! - Overnight Pass uses a per-pass data key that is crypto-shredded on expiry/revoke
//! - Cleans up ephemeral SSH agent Unix sockets automatically on revoke/expiry

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::Aead};
use oni_proto::types::{BudgetSpec, LifetimeSpec, RouteRule};
use rand::{TryRng as _, rngs::SysRng};
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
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
    /// True for hidden/password/SSH fields; false for text fields (e.g. email/account id).
    pub is_secret: bool,
    #[zeroize(skip)]
    pub kind: u8,
    /// Plaintext bytes (only in RAM; for Overnight Pass sealed under `pass_key`).
    pub value: Vec<u8>,
}

/// Drop guard that immediately signals shutdown and removes an ephemeral SSH agent socket file.
pub struct SshAgentHandle {
    pub socket_path: PathBuf,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl SshAgentHandle {
    pub fn new(socket_path: PathBuf, shutdown_tx: oneshot::Sender<()>) -> Self {
        Self {
            socket_path,
            shutdown_tx: Some(shutdown_tx),
        }
    }
}

impl Drop for SshAgentHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

pub struct ActiveLease {
    pub grant_id: String,
    pub item_label: String,
    pub thread_id: String,
    /// 192-bit bearer token bound to the originating thread/server caller.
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
    pub key: [u8; 32],
    pub expires_at: u64,
}

pub struct PendingRequestState {
    pub desc_hash: [u8; 32],
    pub signed_descriptor_cbor: Vec<u8>,
    pub descriptor: oni_proto::types::Descriptor,
    /// Ephemeral X25519 secret key in RAM (for once/thread/pass); None for static standing grants.
    pub ephemeral_kem_sk: Option<Zeroizing<[u8; 32]>>,
}

#[derive(Default)]
pub struct LeaseManager {
    pub leases: HashMap<String, ActiveLease>,
    /// Lookup from `placeholder` -> `(grant_id, field_index)` for O(1) MITM/reverse-proxy substitution.
    pub placeholder_index: HashMap<String, (String, usize)>,
    pub pending_requests: HashMap<String, PendingRequestState>,
    pub overnight_passes: HashMap<String, OvernightPassKey>,
    pub unattended_suspended: bool,
}

impl LeaseManager {
    /// Create an Overnight Pass per-pass encryption key in RAM (crypto-shredded on expiry/revoke).
    pub fn create_overnight_pass(&mut self, max_secs: u64) -> Result<String, BrokerError> {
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

    /// Crypto-shred an Overnight Pass key and remove all leases tied to it.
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
            // ActiveLease drops here -> ZeroizeOnDrop wipes secret bytes & SshAgentHandle closes socket!
            true
        } else {
            false
        }
    }

    /// Authorize a control-plane caller against a lease's `thread_id` and/or `caller_token`.
    /// Standing/unattended grants scoped to a `scheduled_task_id` must match that task when supplied.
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

        // If caller supplies the exact per-lease 192-bit bearer token, always authorize.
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

        // Otherwise enforce thread_id / scheduled_task_id isolation strictly inside broker!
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

    /// Emergency / Honey-Secret kill switch: wipe ALL unattended leases and crypto-shred all Overnight Passes.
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
                l.expires_at <= now
                    || (l.lifetime.idle_secs > 0
                        && now.saturating_sub(l.last_used_at) >= l.lifetime.idle_secs)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired_leases {
            self.revoke_lease(&id);
        }
    }

    /// Check lease validity, time window, and deduct budget.
    /// Returns `(ok, circuit_breaker_tripped)`.
    pub fn charge_lease_usage(
        &mut self,
        grant_id: &str,
        path: &str,
        bytes: u64,
        now: u64,
    ) -> Result<(), BrokerError> {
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

        let next_reqs = lease.requests_used.saturating_add(1);
        let next_bytes = lease.bytes_used.saturating_add(bytes);
        let new_path = !lease.distinct_paths.contains(path);
        let next_paths = lease.distinct_paths.len() as u32 + u32::from(new_path);

        if next_reqs > lease.budget.max_requests
            || next_bytes > lease.budget.max_bytes
            || next_paths > lease.budget.max_distinct_paths
        {
            if is_unattended {
                self.kill_all_unattended();
            } else {
                self.revoke_lease(grant_id);
            }
            return Err(BrokerError::PolicyDenied(
                "lease budget exceeded; circuit breaker triggered".into(),
            ));
        }

        let single_use = lease.lifetime.mode == 0;
        lease.requests_used = next_reqs;
        lease.bytes_used = next_bytes;
        lease.distinct_paths.insert(path.to_string());
        lease.last_used_at = now;
        if single_use {
            self.revoke_lease(grant_id);
        }
        Ok(())
    }

    pub fn charge_response_bytes(&mut self, grant_id: &str, bytes: u64) -> Result<(), BrokerError> {
        let Some(lease) = self.leases.get_mut(grant_id) else {
            return Ok(());
        };
        let is_unattended = lease.unattended;
        let next_bytes = lease.bytes_used.saturating_add(bytes);
        if next_bytes > lease.budget.max_bytes {
            if is_unattended {
                self.kill_all_unattended();
            } else {
                self.revoke_lease(grant_id);
            }
            return Err(BrokerError::PolicyDenied(
                "response byte budget exceeded; circuit breaker triggered".into(),
            ));
        }
        lease.bytes_used = next_bytes;
        Ok(())
    }

    pub fn active_pass_ids(&self) -> Vec<String> {
        self.overnight_passes.keys().cloned().collect()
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
    fn budget_breach_triggers_unattended_circuit_breaker_and_can_clear() {
        let mut mgr = LeaseManager::default();
        let now = now_unix_secs();
        let pass_id = mgr.create_overnight_pass(3600).unwrap();
        let sealed = mgr.seal_under_pass(&pass_id, b"dev-token").unwrap();
        mgr.insert_lease(ActiveLease {
            grant_id: "g_night".into(),
            item_label: "env: New Relic (staging)".into(),
            thread_id: "t1".into(),
            caller_token: generate_caller_token().unwrap(),
            scheduled_task_id: None,
            unattended: true,
            pass_id: Some(pass_id.clone()),
            routes: vec![],
            lifetime: LifetimeSpec {
                mode: 3,
                idle_secs: 3600,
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

        assert!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now)
                .is_ok()
        );
        assert!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now)
                .is_ok()
        );
        assert!(
            mgr.charge_lease_usage("g_night", "/graphql", 100, now)
                .is_err()
        );
        assert!(mgr.unattended_suspended);
        assert!(mgr.leases.is_empty());
        assert!(mgr.overnight_passes.is_empty());

        mgr.clear_unattended_suspension();
        assert!(!mgr.unattended_suspended);
    }

    #[test]
    fn thread_and_caller_token_isolation_enforced_inside_broker() {
        let mut mgr = LeaseManager::default();
        let now = now_unix_secs();
        let tok = generate_caller_token().unwrap();
        mgr.insert_lease(ActiveLease {
            grant_id: "g_once".into(),
            item_label: "env: Prod".into(),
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
                max_distinct_paths: 1,
            },
            created_at: now,
            last_used_at: now,
            expires_at: now + 300,
            requests_used: 0,
            bytes_used: 0,
            distinct_paths: HashSet::new(),
            fields: vec![],
            ssh_agent: None,
        });

        assert!(
            mgr.authorize_lease_caller("g_once", Some("t2"), None, None)
                .is_err()
        );
        assert!(
            mgr.authorize_lease_caller("g_once", None, Some("wrong"), None)
                .is_err()
        );
        assert!(
            mgr.authorize_lease_caller("g_once", Some("t1"), None, None)
                .is_ok()
        );
        assert!(
            mgr.authorize_lease_caller("g_once", None, Some(&tok), None)
                .is_ok()
        );

        let summaries = mgr.summaries(None);
        let json_val = serde_json::to_value(&summaries[0]).unwrap();
        assert_eq!(json_val["grantId"], "g_once");
        assert!(json_val.get("fieldNames").is_some());

        mgr.charge_lease_usage("g_once", "/v1", 10, now).unwrap();
        assert!(!mgr.leases.contains_key("g_once"));
    }
}
