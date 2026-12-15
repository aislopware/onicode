#![forbid(unsafe_code)]

//! Independent Broker -> Push Gateway outbound channel (Break 3 defense):
//! Allows the broker to send Honey Secret critical alerts and circuit-breaker notifications
//! directly to the configured push gateway over HTTPS even if `onicode-server` (`P_user`)
//! attempts to drop alerts.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::{Method, Request};
use http_body_util::Full;
use hyper::client::conn::http1 as hyper_client_h1;
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use url::Url;

use crate::BrokerError;

const PUSH_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushGatewayConfig {
    pub base_url: String,
    pub broker_token: String,
}

impl PushGatewayConfig {
    pub fn from_env() -> Option<Self> {
        let base_url = std::env::var("ONICODE_BROKER_PUSH_URL").ok()?;
        let broker_token = std::env::var("ONICODE_BROKER_PUSH_TOKEN").ok()?;
        if base_url.trim().is_empty() || broker_token.trim().is_empty() {
            return None;
        }
        Some(Self {
            base_url: base_url.trim().trim_end_matches('/').to_string(),
            broker_token: broker_token.trim().to_string(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrokerAlertPayload {
    pub broker_id_hex: String,
    pub severity: String, // "critical" | "warning" | "info"
    pub kind: String, // "honey_secret_tripwire" | "budget_circuit_breaker" | "overnight_activity"
    pub title: String,
    pub body: String,
    pub timestamp: u64,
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

pub fn build_budget_circuit_breaker_alert(
    broker_id: &[u8; 16],
    grant_id: &str,
    reason: &str,
    timestamp: u64,
) -> BrokerAlertPayload {
    BrokerAlertPayload {
        broker_id_hex: hex::encode(broker_id),
        severity: "critical".into(),
        kind: "budget_circuit_breaker".into(),
        title: "Onicode Unattended Budget Circuit Breaker".into(),
        body: format!(
            "Unattended grant '{grant_id}' tripped circuit breaker ({reason}). All unattended grants and overnight passes have been suspended."
        ),
        timestamp,
    }
}

/// Best-effort outbound HTTPS POST alert delivery directly from the broker process.
pub async fn send_broker_alert(
    tls_config: Arc<rustls::ClientConfig>,
    cfg: &PushGatewayConfig,
    payload: &BrokerAlertPayload,
) -> Result<(), BrokerError> {
    let endpoint = format!("{}/v1/broker/alerts", cfg.base_url);
    let parsed = Url::parse(&endpoint)
        .map_err(|e| BrokerError::InvalidRequest(format!("invalid push url: {e}")))?;
    if parsed.scheme() != "https" {
        return Err(BrokerError::PolicyDenied(
            "push gateway URL must use https://".into(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| BrokerError::InvalidRequest("push url missing host".into()))?
        .to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    let path_query = match parsed.query() {
        Some(q) => format!("{}?{q}", parsed.path()),
        None => parsed.path().to_string(),
    };

    let tcp = timeout(PUSH_TIMEOUT, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| BrokerError::Upstream("push gateway connect timeout".into()))?
        .map_err(|e| BrokerError::Upstream(format!("push gateway connect: {e}")))?;
    let sni_host = host.trim_matches(|c| c == '[' || c == ']').to_string();
    let server_name = ServerName::try_from(sni_host)
        .map_err(|_| BrokerError::InvalidRequest(format!("bad push SNI host {host}")))?;
    let tls = timeout(
        PUSH_TIMEOUT,
        TlsConnector::from(tls_config).connect(server_name, tcp),
    )
    .await
    .map_err(|_| BrokerError::Upstream("push gateway tls timeout".into()))?
    .map_err(|e| BrokerError::Upstream(format!("push gateway tls: {e}")))?;

    let (mut sender, conn) = hyper_client_h1::handshake(TokioIo::new(tls))
        .await
        .map_err(|e| BrokerError::Upstream(format!("push h1 handshake: {e}")))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let body_bytes = serde_json::to_vec(payload).map_err(|e| BrokerError::Sys(e.to_string()))?;
    let host_header = if port == 443 {
        host
    } else {
        format!("{host}:{port}")
    };
    let req = Request::builder()
        .method(Method::POST)
        .uri(path_query)
        .header(http::header::HOST, host_header)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(
            http::header::AUTHORIZATION,
            format!("Bearer {}", cfg.broker_token),
        )
        .body(Full::new(Bytes::from(body_bytes)))
        .map_err(|e| BrokerError::Sys(e.to_string()))?;

    let resp = timeout(PUSH_TIMEOUT, sender.send_request(req))
        .await
        .map_err(|_| BrokerError::Upstream("push gateway send timeout".into()))?
        .map_err(|e| BrokerError::Upstream(format!("push gateway send: {e}")))?;
    if !resp.status().is_success() {
        return Err(BrokerError::Upstream(format!(
            "push gateway returned HTTP {}",
            resp.status().as_u16()
        )));
    }
    Ok(())
}
