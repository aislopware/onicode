#![forbid(unsafe_code)]

//! Independent Broker -> Push Gateway outbound channel (Break 3 defense):
//! Allows `_onicode-broker` to send Honey Secret critical alerts and Overnight Pass Live Activity
//! updates, and poll signed revocations directly from the Push Gateway even if `onicode-server`
//! (P_user) is compromised or attempts to drop revocation messages.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushGatewayConfig {
    pub base_url: String,
    pub broker_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrokerAlertPayload {
    pub broker_id_hex: String,
    pub severity: String, // "critical" | "warning" | "info"
    pub kind: String,     // "honey_secret_tripwire" | "budget_circuit_breaker" | "overnight_activity"
    pub title: String,
    pub body: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevocationEntry {
    pub grant_id: Option<String>, // None => revoke ALL
    pub appr_key_id_hex: String,
    pub signed_at: u64,
    pub ecdsa_sig_hex: String,
}

pub fn build_honey_secret_alert(
    broker_id: &[u8; 16],
    secret_name: &str,
    timestamp: u64,
) -> BrokerAlertPayload {
    BrokerAlertPayload {
        broker_id_hex: hex::encode(broker_id),
        severity: "critical".into(),
        kind: "honey_secret_tripwire".into(),
        title: "Onicode Security Tripwire".into(),
        body: format!(
            "Honey secret '{secret_name}' was requested. All unattended grants and overnight passes have been revoked."
        ),
        timestamp,
    }
}
