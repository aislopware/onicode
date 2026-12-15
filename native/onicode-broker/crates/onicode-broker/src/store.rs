#![forbid(unsafe_code)]

//! Persistent SQLite state (`0600`):
//! - Broker identity keys (Ed25519 signing + static X25519 KEM)
//! - Paired hardware approver public keys (`apprSig`, `apprRevoke`, strictly monotonic counter)
//! - Append-only Scope Ledger (signed, hash-chained, broker-bound)
//! - Standing Grants (SE-signed policy + HPKE-sealed values surviving daily 07:00 restarts)
//! - Pending Approval Requests (persisted ONLY in Isolated mode; ephemeral KEM SK wrapped)
//! - User-configured Honey Items & Frozen Items
//! - Append-only Hash-Chained Audit Log (every entry signed by broker)
//! - Metadata-only Catalog Snapshot (signed by approver)
//! - Persistent broker metadata (`unattended_suspended`)

use std::path::Path;

use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::Aead};
use ed25519_dalek::{
    Signature, Signer, SigningKey as EdSigningKey, Verifier, VerifyingKey as EdVerifyingKey,
};
use oni_proto::crypto::{compute_broker_id, generate_hpke_keypair, sha256};
use rand::{TryRng as _, rngs::SysRng};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::BrokerError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairedApprover {
    pub appr_key_id: Vec<u8>,
    pub device_label: String,
    pub sig_pk_sec1: Vec<u8>,
    pub revoke_pk_sec1: Vec<u8>,
    pub last_counter: u64,
    pub revoked: bool,
    pub paired_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditRow {
    pub seq: u64,
    pub prev_hash: Vec<u8>,
    pub entry_hash: Vec<u8>,
    pub timestamp: u64,
    pub event_kind: String,
    pub facts_json: String,
    pub claimed_json: String,
    pub broker_sig: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredStandingGrant {
    pub grant_id: String,
    pub scheduled_task_id: Option<String>,
    pub item_id: String,
    pub appr_key_id: Vec<u8>,
    pub signed_decision_cbor: Vec<u8>,
    pub signed_descriptor_cbor: Vec<u8>,
    pub expires_at: u64,
    pub revoked: bool,
    pub requests_used: u32,
    pub bytes_used: u64,
    pub distinct_paths_json: String,
    pub last_used_at: u64,
}

#[derive(Debug, Clone)]
pub struct StoredPendingRequest {
    pub request_id_hex: String,
    pub request_id: Vec<u8>,
    pub desc_hash: [u8; 32],
    pub signed_descriptor_cbor: Vec<u8>,
    pub descriptor_cbor: Vec<u8>,
    pub ephemeral_kem_sk: Option<Zeroizing<[u8; 32]>>,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScopeLedgerRow {
    pub seq: u64,
    pub prev_hash: Vec<u8>,
    pub entry_hash: Vec<u8>,
    pub signed_entry_cbor: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoneyItemRow {
    pub cipher_id_hex: String,
    pub label: String,
    pub added_at: u64,
}

pub struct BrokerStore {
    conn: Connection,
    pub ed_signing_key: EdSigningKey,
    pub static_kem_sk: Zeroizing<[u8; 32]>,
    pub static_kem_pk: [u8; 32],
    pub broker_id: [u8; 16],
}

impl BrokerStore {
    pub fn open(state_dir: &Path) -> Result<Self, BrokerError> {
        crate::sys::ensure_private_dir(state_dir)?;
        let db_path = state_dir.join("broker.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| BrokerError::Store(format!("open sqlite {}: {e}", db_path.display())))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600));
        }

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA secure_delete = ON;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS broker_identity (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               ed_sk BLOB NOT NULL,
               kem_sk BLOB NOT NULL,
               kem_pk BLOB NOT NULL
             );
             CREATE TABLE IF NOT EXISTS approvers (
               appr_key_id BLOB PRIMARY KEY,
               device_label TEXT NOT NULL,
               sig_pk_sec1 BLOB NOT NULL,
               revoke_pk_sec1 BLOB NOT NULL,
               last_counter INTEGER NOT NULL DEFAULT 0,
               revoked INTEGER NOT NULL DEFAULT 0,
               paired_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS scope_ledger (
               seq INTEGER PRIMARY KEY,
               prev_hash BLOB NOT NULL,
               entry_hash BLOB NOT NULL,
               signed_entry_cbor BLOB NOT NULL
             );
             CREATE TABLE IF NOT EXISTS standing_grants (
               grant_id TEXT PRIMARY KEY,
               scheduled_task_id TEXT,
               item_id TEXT NOT NULL,
               appr_key_id BLOB NOT NULL DEFAULT X'',
               signed_decision_cbor BLOB NOT NULL,
               signed_descriptor_cbor BLOB NOT NULL,
               expires_at INTEGER NOT NULL,
               revoked INTEGER NOT NULL DEFAULT 0,
               requests_used INTEGER NOT NULL DEFAULT 0,
               bytes_used INTEGER NOT NULL DEFAULT 0,
               distinct_paths_json TEXT NOT NULL DEFAULT '[]',
               last_used_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS pending_requests (
               request_id_hex TEXT PRIMARY KEY,
               request_id BLOB NOT NULL,
               desc_hash BLOB NOT NULL,
               signed_descriptor_cbor BLOB NOT NULL,
               descriptor_cbor BLOB NOT NULL,
               enc_ephemeral_kem_sk BLOB,
               expires_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS honey_items (
               cipher_id_hex TEXT PRIMARY KEY,
               label TEXT NOT NULL,
               added_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS frozen_items (
               cipher_id_hex TEXT PRIMARY KEY,
               frozen_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS broker_meta (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS audit_log (
               seq INTEGER PRIMARY KEY AUTOINCREMENT,
               prev_hash BLOB NOT NULL,
               entry_hash BLOB NOT NULL,
               timestamp INTEGER NOT NULL,
               event_kind TEXT NOT NULL,
               facts_json TEXT NOT NULL,
               claimed_json TEXT NOT NULL,
               broker_sig BLOB NOT NULL
             );
             CREATE TABLE IF NOT EXISTS catalog_snapshot (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               snapshot_json TEXT NOT NULL,
               updated_at INTEGER NOT NULL
             );",
        )
        .map_err(|e| BrokerError::Store(e.to_string()))?;

        // Backwards-compatible migrations for existing DBs created before newer columns.
        for ddl in [
            "ALTER TABLE standing_grants ADD COLUMN appr_key_id BLOB NOT NULL DEFAULT X''",
            "ALTER TABLE standing_grants ADD COLUMN requests_used INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE standing_grants ADD COLUMN bytes_used INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE standing_grants ADD COLUMN distinct_paths_json TEXT NOT NULL DEFAULT '[]'",
            "ALTER TABLE standing_grants ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0",
        ] {
            let _ = conn.execute(ddl, []);
        }

        let existing: Option<(Vec<u8>, Vec<u8>, Vec<u8>)> = conn
            .query_row(
                "SELECT ed_sk, kem_sk, kem_pk FROM broker_identity WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;

        let (ed_signing_key, static_kem_sk, static_kem_pk) = match existing {
            Some((ed_bytes, kem_sk_bytes, kem_pk_bytes)) => {
                let ed_arr: [u8; 32] = ed_bytes
                    .try_into()
                    .map_err(|_| BrokerError::Store("corrupt ed_sk".into()))?;
                let kem_sk_arr: [u8; 32] = kem_sk_bytes
                    .try_into()
                    .map_err(|_| BrokerError::Store("corrupt kem_sk".into()))?;
                let kem_pk_arr: [u8; 32] = kem_pk_bytes
                    .try_into()
                    .map_err(|_| BrokerError::Store("corrupt kem_pk".into()))?;
                (
                    EdSigningKey::from_bytes(&ed_arr),
                    Zeroizing::new(kem_sk_arr),
                    kem_pk_arr,
                )
            }
            None => {
                let mut ed_seed = Zeroizing::new([0u8; 32]);
                SysRng
                    .try_fill_bytes(&mut *ed_seed)
                    .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
                let ed_sk = EdSigningKey::from_bytes(&ed_seed);
                let (kem_sk, kem_pk) = generate_hpke_keypair()?;
                conn.execute(
                    "INSERT INTO broker_identity (id, ed_sk, kem_sk, kem_pk) VALUES (1, ?1, ?2, ?3)",
                    params![
                        ed_sk.to_bytes().as_slice(),
                        kem_sk.as_slice(),
                        kem_pk.as_slice()
                    ],
                )
                .map_err(|e| BrokerError::Store(e.to_string()))?;
                (ed_sk, kem_sk, kem_pk)
            }
        };

        let ed_pk = ed_signing_key.verifying_key().to_bytes();
        let broker_id = compute_broker_id(&ed_pk, &static_kem_pk);

        Ok(Self {
            conn,
            ed_signing_key,
            static_kem_sk,
            static_kem_pk,
            broker_id,
        })
    }

    pub fn ed_verifying_key(&self) -> EdVerifyingKey {
        self.ed_signing_key.verifying_key()
    }

    fn pending_wrap_key(&self) -> Zeroizing<[u8; 32]> {
        let mut pre = Zeroizing::new(Vec::with_capacity(64));
        pre.extend_from_slice(b"oni-broker-pending-kem-wrap-v1\0");
        pre.extend_from_slice(self.static_kem_sk.as_slice());
        Zeroizing::new(sha256(&pre))
    }

    fn wrap_ephemeral_kem_sk(&self, sk: &[u8; 32]) -> Result<Vec<u8>, BrokerError> {
        let k = self.pending_wrap_key();
        let cipher = ChaCha20Poly1305::new_from_slice(k.as_slice())
            .map_err(|_| BrokerError::Crypto("wrap cipher init".into()))?;
        let mut nonce = [0u8; 12];
        SysRng
            .try_fill_bytes(&mut nonce)
            .map_err(|e| BrokerError::Crypto(format!("os rng failed: {e}")))?;
        let ct = cipher
            .encrypt(&Nonce::from(nonce), sk.as_slice())
            .map_err(|_| BrokerError::Crypto("wrap ephemeral kem sk failed".into()))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn unwrap_ephemeral_kem_sk(&self, blob: &[u8]) -> Result<Zeroizing<[u8; 32]>, BrokerError> {
        if blob.len() < 12 + 16 {
            return Err(BrokerError::Store(
                "truncated wrapped ephemeral kem sk".into(),
            ));
        }
        let k = self.pending_wrap_key();
        let cipher = ChaCha20Poly1305::new_from_slice(k.as_slice())
            .map_err(|_| BrokerError::Crypto("unwrap cipher init".into()))?;
        let nonce: [u8; 12] = blob[..12].try_into().expect("checked len");
        let pt = Zeroizing::new(
            cipher
                .decrypt(&Nonce::from(nonce), &blob[12..])
                .map_err(|_| BrokerError::Store("unwrap ephemeral kem sk failed".into()))?,
        );
        let arr: [u8; 32] = pt
            .as_slice()
            .try_into()
            .map_err(|_| BrokerError::Store("unwrapped ephemeral kem sk wrong length".into()))?;
        Ok(Zeroizing::new(arr))
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, BrokerError> {
        self.conn
            .query_row(
                "SELECT value FROM broker_meta WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO broker_meta (key, value) VALUES (?1, ?2)",
                params![key, value],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn is_unattended_suspended(&self) -> Result<bool, BrokerError> {
        Ok(self.get_meta("unattended_suspended")?.as_deref() == Some("1"))
    }

    pub fn set_unattended_suspended(&self, suspended: bool) -> Result<(), BrokerError> {
        self.set_meta("unattended_suspended", if suspended { "1" } else { "0" })
    }

    /// Atomically persist `unattended_suspended = 1` AND revoke all standing grants in one SQLite
    /// transaction so a crash or disk error can never leave suspension unsaved while revocations succeeded.
    pub fn persist_unattended_trip_atomic(&self) -> Result<usize, BrokerError> {
        self.conn
            .execute_batch("BEGIN IMMEDIATE;")
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let res = (|| -> Result<usize, BrokerError> {
            self.conn
                .execute(
                    "INSERT OR REPLACE INTO broker_meta (key, value) VALUES ('unattended_suspended', '1')",
                    [],
                )
                .map_err(|e| BrokerError::Store(e.to_string()))?;
            let revoked = self
                .conn
                .execute(
                    "UPDATE standing_grants SET revoked = 1 WHERE revoked = 0",
                    [],
                )
                .map_err(|e| BrokerError::Store(e.to_string()))?;
            Ok(revoked)
        })();
        match res {
            Ok(n) => {
                self.conn
                    .execute_batch("COMMIT;")
                    .map_err(|e| BrokerError::Store(e.to_string()))?;
                Ok(n)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK;");
                Err(e)
            }
        }
    }

    /// Register a new paired approver. Strictly refuses to overwrite an existing or revoked
    /// `appr_key_id` so re-pairing can NEVER reset `last_counter` or un-revoke a compromised key!
    pub fn register_approver(&self, approver: &PairedApprover) -> Result<(), BrokerError> {
        if let Some(existing) = self.get_approver(&approver.appr_key_id)? {
            if existing.revoked {
                return Err(BrokerError::Unauthorized(
                    "cannot re-register a revoked approver key; generate a new hardware key".into(),
                ));
            }
            return Err(BrokerError::Unauthorized(
                "approver key is already paired (refusing counter reset)".into(),
            ));
        }
        self.conn
            .execute(
                "INSERT INTO approvers
                 (appr_key_id, device_label, sig_pk_sec1, revoke_pk_sec1, last_counter, revoked, paired_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    approver.appr_key_id,
                    approver.device_label,
                    approver.sig_pk_sec1,
                    approver.revoke_pk_sec1,
                    approver.last_counter as i64,
                    if approver.revoked { 1 } else { 0 },
                    approver.paired_at as i64,
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn revoke_approver(&self, appr_key_id: &[u8]) -> Result<bool, BrokerError> {
        let updated = self
            .conn
            .execute(
                "UPDATE approvers SET revoked = 1 WHERE appr_key_id = ?1 AND revoked = 0",
                params![appr_key_id],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(updated > 0)
    }

    pub fn get_approver(&self, appr_key_id: &[u8]) -> Result<Option<PairedApprover>, BrokerError> {
        self.conn
            .query_row(
                "SELECT appr_key_id, device_label, sig_pk_sec1, revoke_pk_sec1, last_counter, revoked, paired_at
                 FROM approvers WHERE appr_key_id = ?1",
                params![appr_key_id],
                |row| {
                    Ok(PairedApprover {
                        appr_key_id: row.get(0)?,
                        device_label: row.get(1)?,
                        sig_pk_sec1: row.get(2)?,
                        revoke_pk_sec1: row.get(3)?,
                        last_counter: row.get::<_, i64>(4)? as u64,
                        revoked: row.get::<_, i64>(5)? != 0,
                        paired_at: row.get::<_, i64>(6)? as u64,
                    })
                },
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))
    }

    pub fn list_approvers(&self) -> Result<Vec<PairedApprover>, BrokerError> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT appr_key_id, device_label, sig_pk_sec1, revoke_pk_sec1, last_counter, revoked, paired_at
                 FROM approvers ORDER BY paired_at ASC",
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PairedApprover {
                    appr_key_id: row.get(0)?,
                    device_label: row.get(1)?,
                    sig_pk_sec1: row.get(2)?,
                    revoke_pk_sec1: row.get(3)?,
                    last_counter: row.get::<_, i64>(4)? as u64,
                    revoked: row.get::<_, i64>(5)? != 0,
                    paired_at: row.get::<_, i64>(6)? as u64,
                })
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| BrokerError::Store(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn advance_approver_counter(
        &self,
        appr_key_id: &[u8],
        new_counter: u64,
    ) -> Result<(), BrokerError> {
        let updated = self
            .conn
            .execute(
                "UPDATE approvers SET last_counter = ?1
                 WHERE appr_key_id = ?2 AND revoked = 0 AND last_counter < ?1",
                params![new_counter as i64, appr_key_id],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        if updated != 1 {
            return Err(BrokerError::Unauthorized(
                "stale or replayed approver counter (or revoked approver)".into(),
            ));
        }
        Ok(())
    }

    pub fn ledger_seq_and_head(&self) -> Result<(u64, [u8; 32]), BrokerError> {
        let row: Option<(i64, Vec<u8>)> = self
            .conn
            .query_row(
                "SELECT seq, entry_hash FROM scope_ledger ORDER BY seq DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        match row {
            Some((seq, bytes)) => {
                let head: [u8; 32] = bytes
                    .try_into()
                    .map_err(|_| BrokerError::Store("corrupt ledger head".into()))?;
                Ok((seq as u64, head))
            }
            None => Ok((0, [0u8; 32])),
        }
    }

    pub fn ledger_head(&self) -> Result<[u8; 32], BrokerError> {
        Ok(self.ledger_seq_and_head()?.1)
    }

    pub fn append_scope_ledger(
        &self,
        seq: u64,
        prev_hash: &[u8; 32],
        entry_hash: &[u8; 32],
        signed_entry_cbor: &[u8],
    ) -> Result<(), BrokerError> {
        let (cur_seq, cur_head) = self.ledger_seq_and_head()?;
        if seq != cur_seq + 1 {
            return Err(BrokerError::Unauthorized(format!(
                "scope ledger seq mismatch: expected {}, got {seq}",
                cur_seq + 1
            )));
        }
        if prev_hash.as_slice() != cur_head.as_slice() {
            return Err(BrokerError::Unauthorized(
                "scope ledger prev_hash does not match current head".into(),
            ));
        }
        self.conn
            .execute(
                "INSERT INTO scope_ledger (seq, prev_hash, entry_hash, signed_entry_cbor)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    seq as i64,
                    prev_hash.as_slice(),
                    entry_hash.as_slice(),
                    signed_entry_cbor
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn list_scope_ledger(&self) -> Result<Vec<ScopeLedgerRow>, BrokerError> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT seq, prev_hash, entry_hash, signed_entry_cbor
                 FROM scope_ledger ORDER BY seq ASC",
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(ScopeLedgerRow {
                    seq: row.get::<_, i64>(0)? as u64,
                    prev_hash: row.get(1)?,
                    entry_hash: row.get(2)?,
                    signed_entry_cbor: row.get(3)?,
                })
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| BrokerError::Store(e.to_string()))?);
        }
        Ok(out)
    }

    /// Persist a pending request (Isolated mode only) so 16-hour Morning Digest approvals survive restarts.
    pub fn save_pending_request(&self, pending: &StoredPendingRequest) -> Result<(), BrokerError> {
        let wrapped_sk: Option<Vec<u8>> = match pending.ephemeral_kem_sk.as_ref() {
            Some(sk) => Some(self.wrap_ephemeral_kem_sk(sk)?),
            None => None,
        };
        self.conn
            .execute(
                "INSERT OR REPLACE INTO pending_requests
                 (request_id_hex, request_id, desc_hash, signed_descriptor_cbor, descriptor_cbor, enc_ephemeral_kem_sk, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    pending.request_id_hex,
                    pending.request_id,
                    pending.desc_hash.as_slice(),
                    pending.signed_descriptor_cbor,
                    pending.descriptor_cbor,
                    wrapped_sk,
                    pending.expires_at as i64,
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn remove_pending_request(&self, request_id_hex: &str) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "DELETE FROM pending_requests WHERE request_id_hex = ?1",
                params![request_id_hex],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        // Truncate WAL after deleting wrapped ephemeral KEM keys to preserve forward secrecy.
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    pub fn sweep_expired_pending_requests(&self, now: u64) -> Result<usize, BrokerError> {
        let deleted = self
            .conn
            .execute(
                "DELETE FROM pending_requests WHERE expires_at <= ?1",
                params![now as i64],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        if deleted > 0 {
            let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        Ok(deleted)
    }

    /// Load active pending requests, skipping & logging any individual corrupt row so one bad row
    /// cannot drop all valid deferred approvals.
    pub fn load_active_pending_requests(
        &self,
        now: u64,
    ) -> Result<Vec<StoredPendingRequest>, BrokerError> {
        let _ = self.sweep_expired_pending_requests(now);
        let mut stmt = self
            .conn
            .prepare(
                "SELECT request_id_hex, request_id, desc_hash, signed_descriptor_cbor, descriptor_cbor, enc_ephemeral_kem_sk, expires_at
                 FROM pending_requests WHERE expires_at > ?1",
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map(params![now as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Option<Vec<u8>>>(5)?,
                    row.get::<_, i64>(6)? as u64,
                ))
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;

        let mut out = Vec::new();
        for row in rows {
            let Ok((req_hex, req_id, dh_vec, signed_desc, desc_cbor, wrapped_opt, expires_at)) =
                row
            else {
                tracing::warn!("skipping unreadable pending_requests row");
                continue;
            };
            let Ok(desc_hash): Result<[u8; 32], _> = dh_vec.try_into() else {
                tracing::warn!(request_id = %req_hex, "skipping corrupt pending_requests desc_hash");
                continue;
            };
            let ephemeral_kem_sk = match wrapped_opt {
                Some(blob) => match self.unwrap_ephemeral_kem_sk(&blob) {
                    Ok(sk) => Some(sk),
                    Err(e) => {
                        tracing::warn!(request_id = %req_hex, error = %e, "skipping corrupt wrapped ephemeral KEM key");
                        continue;
                    }
                },
                None => None,
            };
            out.push(StoredPendingRequest {
                request_id_hex: req_hex,
                request_id: req_id,
                desc_hash,
                signed_descriptor_cbor: signed_desc,
                descriptor_cbor: desc_cbor,
                ephemeral_kem_sk,
                expires_at,
            });
        }
        Ok(out)
    }

    pub fn add_honey_item(
        &self,
        cipher_id_hex: &str,
        label: &str,
        added_at: u64,
    ) -> Result<(), BrokerError> {
        let norm = cipher_id_hex.trim().to_ascii_lowercase();
        self.conn
            .execute(
                "INSERT OR REPLACE INTO honey_items (cipher_id_hex, label, added_at) VALUES (?1, ?2, ?3)",
                params![norm, label, added_at as i64],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn remove_honey_item(&self, cipher_id_hex: &str) -> Result<bool, BrokerError> {
        let norm = cipher_id_hex.trim().to_ascii_lowercase();
        let n = self
            .conn
            .execute(
                "DELETE FROM honey_items WHERE cipher_id_hex = ?1",
                params![norm],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(n > 0)
    }

    pub fn list_honey_items(&self) -> Result<Vec<HoneyItemRow>, BrokerError> {
        let mut stmt = self
            .conn
            .prepare("SELECT cipher_id_hex, label, added_at FROM honey_items ORDER BY added_at ASC")
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(HoneyItemRow {
                    cipher_id_hex: row.get(0)?,
                    label: row.get(1)?,
                    added_at: row.get::<_, i64>(2)? as u64,
                })
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| BrokerError::Store(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn is_honey_cipher_id(&self, cipher_id: &[u8]) -> Result<bool, BrokerError> {
        if cipher_id.is_empty() || cipher_id.iter().all(|&b| b == 0) {
            return Ok(false);
        }
        let hex_id = hex::encode(cipher_id);
        let found: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM honey_items WHERE cipher_id_hex = ?1",
                params![hex_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(found.is_some())
    }

    pub fn freeze_cipher_id(&self, cipher_id_hex: &str, now: u64) -> Result<(), BrokerError> {
        let norm = cipher_id_hex.trim().to_ascii_lowercase();
        self.conn
            .execute(
                "INSERT OR REPLACE INTO frozen_items (cipher_id_hex, frozen_at) VALUES (?1, ?2)",
                params![norm, now as i64],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn is_frozen_cipher_id(&self, cipher_id: &[u8]) -> Result<bool, BrokerError> {
        if cipher_id.is_empty() || cipher_id.iter().all(|&b| b == 0) {
            return Ok(false);
        }
        let hex_id = hex::encode(cipher_id);
        let found: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM frozen_items WHERE cipher_id_hex = ?1",
                params![hex_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(found.is_some())
    }

    pub fn append_audit(
        &self,
        timestamp: u64,
        event_kind: &str,
        facts_json: &str,
        claimed_json: &str,
    ) -> Result<AuditRow, BrokerError> {
        let prev_hash: Vec<u8> = self
            .conn
            .query_row(
                "SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?
            .unwrap_or_else(|| vec![0u8; 32]);

        let mut preimage = Vec::new();
        preimage.extend_from_slice(&prev_hash);
        preimage.extend_from_slice(&timestamp.to_be_bytes());
        preimage.extend_from_slice(event_kind.as_bytes());
        preimage.push(0);
        preimage.extend_from_slice(facts_json.as_bytes());
        preimage.push(0);
        preimage.extend_from_slice(claimed_json.as_bytes());
        let entry_hash = sha256(&preimage).to_vec();
        let sig = self.ed_signing_key.sign(&entry_hash).to_bytes().to_vec();

        self.conn
            .execute(
                "INSERT INTO audit_log (prev_hash, entry_hash, timestamp, event_kind, facts_json, claimed_json, broker_sig)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    prev_hash,
                    entry_hash,
                    timestamp as i64,
                    event_kind,
                    facts_json,
                    claimed_json,
                    sig,
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let seq = self.conn.last_insert_rowid() as u64;

        Ok(AuditRow {
            seq,
            prev_hash,
            entry_hash,
            timestamp,
            event_kind: event_kind.into(),
            facts_json: facts_json.into(),
            claimed_json: claimed_json.into(),
            broker_sig: sig,
        })
    }

    pub fn verify_audit_chain(&self) -> Result<(u64, [u8; 32]), BrokerError> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT seq, prev_hash, entry_hash, timestamp, event_kind, facts_json, claimed_json, broker_sig
                 FROM audit_log ORDER BY seq ASC",
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AuditRow {
                    seq: row.get::<_, i64>(0)? as u64,
                    prev_hash: row.get(1)?,
                    entry_hash: row.get(2)?,
                    timestamp: row.get::<_, i64>(3)? as u64,
                    event_kind: row.get(4)?,
                    facts_json: row.get(5)?,
                    claimed_json: row.get(6)?,
                    broker_sig: row.get(7)?,
                })
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;

        let mut expected_prev = vec![0u8; 32];
        let mut count = 0u64;
        for row in rows {
            let r = row.map_err(|e| BrokerError::Store(e.to_string()))?;
            if r.prev_hash != expected_prev {
                return Err(BrokerError::Store(format!(
                    "audit chain broken at seq {}",
                    r.seq
                )));
            }
            let mut preimage = Vec::new();
            preimage.extend_from_slice(&r.prev_hash);
            preimage.extend_from_slice(&r.timestamp.to_be_bytes());
            preimage.extend_from_slice(r.event_kind.as_bytes());
            preimage.push(0);
            preimage.extend_from_slice(r.facts_json.as_bytes());
            preimage.push(0);
            preimage.extend_from_slice(r.claimed_json.as_bytes());
            let computed = sha256(&preimage);
            if r.entry_hash.as_slice() != computed.as_slice() {
                return Err(BrokerError::Store(format!(
                    "audit hash mismatch at seq {}",
                    r.seq
                )));
            }
            let sig = Signature::from_slice(&r.broker_sig).map_err(|e| {
                BrokerError::Store(format!("bad audit sig len at seq {}: {e}", r.seq))
            })?;
            self.ed_verifying_key()
                .verify(&r.entry_hash, &sig)
                .map_err(|e| {
                    BrokerError::Store(format!("audit signature invalid at seq {}: {e}", r.seq))
                })?;
            expected_prev = r.entry_hash;
            count += 1;
        }
        let head: [u8; 32] = expected_prev
            .try_into()
            .map_err(|_| BrokerError::Store("bad head len".into()))?;
        Ok((count, head))
    }

    pub fn audit_head_fast(&self) -> Result<(u64, [u8; 32]), BrokerError> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM audit_log", [], |r| r.get(0))
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let head: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let head_arr: [u8; 32] = match head {
            Some(bytes) if bytes.len() == 32 => bytes.try_into().unwrap_or([0u8; 32]),
            _ => [0u8; 32],
        };
        Ok((count as u64, head_arr))
    }

    pub fn save_standing_grant(&self, grant: &StoredStandingGrant) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO standing_grants
                 (grant_id, scheduled_task_id, item_id, appr_key_id, signed_decision_cbor, signed_descriptor_cbor, expires_at, revoked, requests_used, bytes_used, distinct_paths_json, last_used_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    grant.grant_id,
                    grant.scheduled_task_id,
                    grant.item_id,
                    grant.appr_key_id,
                    grant.signed_decision_cbor,
                    grant.signed_descriptor_cbor,
                    grant.expires_at as i64,
                    if grant.revoked { 1 } else { 0 },
                    grant.requests_used as i64,
                    grant.bytes_used as i64,
                    grant.distinct_paths_json,
                    grant.last_used_at as i64,
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn update_standing_grant_usage(
        &self,
        grant_id: &str,
        requests_used: u32,
        bytes_used: u64,
        distinct_paths_json: &str,
        last_used_at: u64,
    ) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "UPDATE standing_grants
                 SET requests_used = ?1, bytes_used = ?2, distinct_paths_json = ?3, last_used_at = ?4
                 WHERE grant_id = ?5 AND revoked = 0",
                params![
                    requests_used as i64,
                    bytes_used as i64,
                    distinct_paths_json,
                    last_used_at as i64,
                    grant_id,
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn load_active_standing_grants(
        &self,
        now: u64,
    ) -> Result<Vec<StoredStandingGrant>, BrokerError> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT grant_id, scheduled_task_id, item_id, appr_key_id, signed_decision_cbor, signed_descriptor_cbor, expires_at, revoked, requests_used, bytes_used, distinct_paths_json, last_used_at
                 FROM standing_grants
                 WHERE revoked = 0 AND expires_at > ?1",
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let rows = stmt
            .query_map(params![now as i64], |row| {
                Ok(StoredStandingGrant {
                    grant_id: row.get(0)?,
                    scheduled_task_id: row.get(1)?,
                    item_id: row.get(2)?,
                    appr_key_id: row.get(3)?,
                    signed_decision_cbor: row.get(4)?,
                    signed_descriptor_cbor: row.get(5)?,
                    expires_at: row.get::<_, i64>(6)? as u64,
                    revoked: row.get::<_, i64>(7)? != 0,
                    requests_used: row.get::<_, i64>(8)? as u32,
                    bytes_used: row.get::<_, i64>(9)? as u64,
                    distinct_paths_json: row.get(10)?,
                    last_used_at: row.get::<_, i64>(11)? as u64,
                })
            })
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| BrokerError::Store(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn revoke_standing_grant(&self, grant_id: &str) -> Result<bool, BrokerError> {
        let n = self
            .conn
            .execute(
                "UPDATE standing_grants SET revoked = 1 WHERE grant_id = ?1 AND revoked = 0",
                params![grant_id],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(n > 0)
    }

    pub fn revoke_standing_grants_for_approver(
        &self,
        appr_key_id: &[u8],
    ) -> Result<usize, BrokerError> {
        self.conn
            .execute(
                "UPDATE standing_grants SET revoked = 1 WHERE appr_key_id = ?1 AND revoked = 0",
                params![appr_key_id],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))
    }

    pub fn revoke_all_standing_grants(&self) -> Result<usize, BrokerError> {
        self.conn
            .execute(
                "UPDATE standing_grants SET revoked = 1 WHERE revoked = 0",
                [],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))
    }

    pub fn save_catalog_snapshot(&self, snapshot_json: &str, now: u64) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO catalog_snapshot (id, snapshot_json, updated_at) VALUES (1, ?1, ?2)",
                params![snapshot_json, now as i64],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
    }

    pub fn load_catalog_snapshot(&self) -> Result<Option<String>, BrokerError> {
        self.conn
            .query_row(
                "SELECT snapshot_json FROM catalog_snapshot WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::leases::generate_id;

    #[test]
    fn persists_pending_requests_scope_ledger_honey_items_standing_grants_and_blocks_repair_reset()
    {
        let tmp =
            std::env::temp_dir().join(format!("oni-store-test-{}", generate_id("s").unwrap()));
        let store = BrokerStore::open(&tmp).unwrap();

        // Approver re-registration MUST NOT reset last_counter or un-revoke!
        let appr = PairedApprover {
            appr_key_id: vec![0xaa; 16],
            device_label: "iPhone".into(),
            sig_pk_sec1: vec![4; 65],
            revoke_pk_sec1: vec![4; 65],
            last_counter: 0,
            revoked: false,
            paired_at: 1000,
        };
        store.register_approver(&appr).unwrap();
        store
            .advance_approver_counter(&appr.appr_key_id, 5)
            .unwrap();
        assert!(store.register_approver(&appr).is_err());
        store.revoke_approver(&appr.appr_key_id).unwrap();
        assert!(store.register_approver(&appr).is_err());

        // Pending request with wrapped ephemeral KEM SK survives reopen.
        let sk = Zeroizing::new([0x42u8; 32]);
        store
            .save_pending_request(&StoredPendingRequest {
                request_id_hex: "req1".into(),
                request_id: vec![1; 16],
                desc_hash: [2u8; 32],
                signed_descriptor_cbor: vec![3, 4],
                descriptor_cbor: vec![5, 6],
                ephemeral_kem_sk: Some(sk),
                expires_at: 2000,
            })
            .unwrap();
        let loaded = store.load_active_pending_requests(1000).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(
            loaded[0].ephemeral_kem_sk.as_ref().unwrap().as_slice(),
            &[0x42u8; 32]
        );
        assert!(store.load_active_pending_requests(2500).unwrap().is_empty());

        // Scope ledger enforces strictly sequential hash chaining.
        let h1 = sha256(b"entry1");
        store
            .append_scope_ledger(1, &[0u8; 32], &h1, b"cbor1")
            .unwrap();
        assert!(
            store
                .append_scope_ledger(1, &[0u8; 32], &h1, b"dup")
                .is_err()
        );
        let h2 = sha256(b"entry2");
        store.append_scope_ledger(2, &h1, &h2, b"cbor2").unwrap();
        assert_eq!(store.ledger_seq_and_head().unwrap(), (2, h2));
        assert_eq!(store.list_scope_ledger().unwrap().len(), 2);

        // Honey & frozen items by explicit cipher ID only.
        let cid = [0xabu8; 16];
        assert!(!store.is_honey_cipher_id(&cid).unwrap());
        store
            .add_honey_item(&hex::encode(cid), "Decoy AWS Root", 1000)
            .unwrap();
        assert!(store.is_honey_cipher_id(&cid).unwrap());
        store.freeze_cipher_id(&hex::encode(cid), 1000).unwrap();
        assert!(store.is_frozen_cipher_id(&cid).unwrap());

        // Standing grants reload only active unexpired rows & can be revoked by approver.
        store
            .save_standing_grant(&StoredStandingGrant {
                grant_id: "g_stand".into(),
                scheduled_task_id: Some("sched_1".into()),
                item_id: "env: CI".into(),
                appr_key_id: vec![0xaa; 16],
                signed_decision_cbor: vec![9],
                signed_descriptor_cbor: vec![8],
                expires_at: 5000,
                revoked: false,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths_json: "[]".into(),
                last_used_at: 1000,
            })
            .unwrap();
        assert_eq!(store.load_active_standing_grants(1000).unwrap().len(), 1);
        assert_eq!(
            store
                .revoke_standing_grants_for_approver(&[0xaa; 16])
                .unwrap(),
            1
        );
        assert!(store.load_active_standing_grants(1000).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
