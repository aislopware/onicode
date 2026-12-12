#![forbid(unsafe_code)]

//! Persistent SQLite state in `/var/db/onicode-broker/broker.db` (`0600 _onicode-broker`):
//! - Broker identity keys (Ed25519 signing + static X25519 KEM)
//! - Paired hardware approver public keys (`apprSig`, `apprRevoke`, strictly monotonic counter)
//! - Append-only Scope Ledger (signed, hash-chained)
//! - Standing Grants (SE-signed policy + HPKE-sealed values surviving daily 07:00 restarts)
//! - Append-only Hash-Chained Audit Log (every entry signed by broker)
//! - Metadata-only Catalog Snapshot (signed by approver)

use std::path::Path;

use ed25519_dalek::{Signature, Signer, SigningKey as EdSigningKey, Verifier, VerifyingKey as EdVerifyingKey};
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
    pub signed_decision_cbor: Vec<u8>,
    pub signed_descriptor_cbor: Vec<u8>,
    pub expires_at: u64,
    pub revoked: bool,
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
               signed_decision_cbor BLOB NOT NULL,
               signed_descriptor_cbor BLOB NOT NULL,
               expires_at INTEGER NOT NULL,
               revoked INTEGER NOT NULL DEFAULT 0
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
                    params![ed_sk.to_bytes().as_slice(), kem_sk.as_slice(), kem_pk.as_slice()],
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

    pub fn register_approver(&self, approver: &PairedApprover) -> Result<(), BrokerError> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO approvers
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

    /// Enforce strictly monotonic approver counter (replay protection).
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

    pub fn ledger_head(&self) -> Result<[u8; 32], BrokerError> {
        let head: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT entry_hash FROM scope_ledger ORDER BY seq DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        match head {
            Some(bytes) => bytes
                .try_into()
                .map_err(|_| BrokerError::Store("corrupt ledger head".into())),
            None => Ok([0u8; 32]),
        }
    }

    /// Append a broker-signed, hash-chained audit entry (tamper-evident).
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
            // Verify broker Ed25519 signature over every audit entry hash.
            let sig = Signature::from_slice(&r.broker_sig)
                .map_err(|e| BrokerError::Store(format!("bad audit sig len at seq {}: {e}", r.seq)))?;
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

    /// O(1) lookup of audit log count and latest entry hash (for status polls without full-chain scan).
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
                 (grant_id, scheduled_task_id, item_id, signed_decision_cbor, signed_descriptor_cbor, expires_at, revoked)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    grant.grant_id,
                    grant.scheduled_task_id,
                    grant.item_id,
                    grant.signed_decision_cbor,
                    grant.signed_descriptor_cbor,
                    grant.expires_at as i64,
                    if grant.revoked { 1 } else { 0 },
                ],
            )
            .map_err(|e| BrokerError::Store(e.to_string()))?;
        Ok(())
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

    pub fn revoke_all_standing_grants(&self) -> Result<usize, BrokerError> {
        self.conn
            .execute("UPDATE standing_grants SET revoked = 1 WHERE revoked = 0", [])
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
