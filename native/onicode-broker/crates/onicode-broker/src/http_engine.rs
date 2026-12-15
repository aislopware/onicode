#![forbid(unsafe_code)]

//! 3-Tier Zero-Exposure HTTP/TLS Broker Engine:
//! - Tier 1: Host-side Sealed Fetch (`oni.secrets.fetch`, zero CA, zero MITM, pinned DNS + timeouts)
//! - Tier 2: Same-port Loopback Reverse-Proxy (`/__oni_rev/<grantId>/<host>/<path>` requiring 192-bit placeholder)
//! - Tier 3: SNI-Selective Forward MITM Proxy (ephemeral RAM-only ECDSA CA, full HTTP/1.1 parse &
//!   re-serialize with fresh upstream conn per injected request, header-only allowlisted auth +
//!   case-insensitive Basic Auth substitution, non-secret passthrough on leased hosts with active-lease
//!   response scrubbing, body/query placeholder exfil blocker, multi-encoding scrubber).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1 as hyper_client_h1;
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, IsCa, Issuer, KeyPair, SanType,
};
use rustls::pki_types::{CertificateDer, ServerName, pem::PemObject};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use url::Url;
use zeroize::Zeroizing;

use crate::{
    BrokerError,
    control::UnattendedTripSink,
    leases::{ChargeOutcome, LeaseManager, PLACEHOLDER_PREFIX, now_unix_secs},
    policy::{
        HttpPolicyRequest, PolicyVerdict, evaluate_http_request_with_body,
        find_matching_http_route, is_allowed_secret_header, validate_git_receive_pack,
    },
    scrubber::{SecretScrubber, decode_content_encoding},
};

const MAX_REDIRECTS: usize = 5;
const MAX_HTTP_REQ_BYTES: usize = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_TLS_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const PROXY_READ_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedFetchRequest {
    pub grant_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    /// Optional ordered header pairs (used internally by Tier 2/3 proxy to detect duplicate auth headers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_pairs: Option<Vec<(String, String)>>,
    #[serde(default)]
    pub body_b64: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub caller_token: Option<String>,
    #[serde(default)]
    pub scheduled_task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedFetchResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    /// Multi-value header list (preserves multiple `set-cookie` headers without collapsing).
    #[serde(default)]
    pub header_pairs: Vec<(String, String)>,
    pub body_b64: String,
    pub scrubbed: bool,
}

/// Format host for URL / HTTP `Host` header, bracketing bare IPv6 literals.
fn format_host_authority(host: &str, port: u16, include_default_443: bool) -> String {
    let bare = host.trim_matches(|c| c == '[' || c == ']');
    let host_part = if bare.contains(':') {
        format!("[{bare}]")
    } else {
        bare.to_string()
    };
    if port == 443 && !include_default_443 {
        host_part
    } else {
        format!("{host_part}:{port}")
    }
}

/// Build a `rustls::ClientConfig` combining `webpki-roots`, system CA bundles (for enterprise
/// private CAs such as self-hosted GitLab/Bitwarden), and optional `ONICODE_BROKER_EXTRA_CA_BUNDLE`
/// or inline PEM.
#[allow(deprecated)]
pub fn build_upstream_tls_config_with_extra_pem(
    extra_pem: Option<&str>,
) -> Arc<rustls::ClientConfig> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    for path in [
        "/etc/ssl/cert.pem",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
    ] {
        if let Ok(bytes) = std::fs::read(path) {
            for cert in CertificateDer::pem_slice_iter(&bytes).flatten() {
                let _ = root_store.add(cert);
            }
            break;
        }
    }

    if let Ok(extra_path) = std::env::var("ONICODE_BROKER_EXTRA_CA_BUNDLE")
        && !extra_path.trim().is_empty()
        && let Ok(bytes) = std::fs::read(extra_path.trim())
    {
        for cert in CertificateDer::pem_slice_iter(&bytes).flatten() {
            let _ = root_store.add(cert);
        }
    }

    if let Some(pem) = extra_pem {
        for cert in CertificateDer::pem_slice_iter(pem.as_bytes()).flatten() {
            let _ = root_store.add(cert);
        }
    }

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("safe TLS versions")
        .with_root_certificates(root_store)
        .with_no_client_auth();
    Arc::new(cfg)
}

pub fn build_upstream_tls_config() -> Arc<rustls::ClientConfig> {
    build_upstream_tls_config_with_extra_pem(None)
}

/// Ephemeral RAM-only ECDSA P-256 Root CA for Tier-3 SNI-Selective MITM proxy.
/// The CA private key NEVER touches disk; only the public PEM certificate is written to the CA bundle.
pub struct EphemeralCa {
    issuer: Issuer<'static, KeyPair>,
    pub ca_cert_pem: String,
}

impl EphemeralCa {
    pub fn generate() -> Result<Self, BrokerError> {
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        let mut dn = DistinguishedName::new();
        dn.push(
            rcgen::DnType::CommonName,
            "Onicode Ephemeral Secret Proxy CA",
        );
        params.distinguished_name = dn;
        let ca_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        let ca_cert = params
            .self_signed(&ca_key)
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        let ca_cert_pem = ca_cert.pem();
        let issuer = Issuer::new(params, ca_key);
        Ok(Self {
            issuer,
            ca_cert_pem,
        })
    }

    #[allow(deprecated)]
    pub fn mint_leaf_server_config(
        &self,
        host: &str,
    ) -> Result<Arc<rustls::ServerConfig>, BrokerError> {
        let bare = host.trim_matches(|c| c == '[' || c == ']');
        let mut params = CertificateParams::new(vec![bare.to_string()])
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        let san = if let Ok(ip) = bare.parse::<IpAddr>() {
            SanType::IpAddress(ip)
        } else {
            SanType::DnsName(
                bare.try_into()
                    .map_err(|e: rcgen::Error| BrokerError::Crypto(e.to_string()))?,
            )
        };
        params.subject_alt_names = vec![san];
        let leaf_key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        let leaf_cert = params
            .signed_by(&leaf_key, &self.issuer)
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;

        let cert_der = leaf_cert.der().clone();
        let key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into());
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| BrokerError::Crypto(e.to_string()))?
            .with_no_client_auth()
            .with_single_cert(vec![cert_der], key_der)
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(cfg))
    }
}

/// Validate raw HTTP/1.1 request bytes against smuggling vectors (Red-Team B1):
/// rejects simultaneous `Content-Length` + `Transfer-Encoding`, duplicate `Host`,
/// duplicate `Content-Length`, and obs-fold continuations.
pub fn validate_http1_request_anti_smuggling(raw: &[u8]) -> Result<(), BrokerError> {
    let mut headers = [httparse::EMPTY_HEADER; 128];
    let mut req = httparse::Request::new(&mut headers);
    let status = req
        .parse(raw)
        .map_err(|e| BrokerError::PolicyDenied(format!("malformed HTTP/1.1 request: {e}")))?;
    if !status.is_complete() {
        return Err(BrokerError::PolicyDenied(
            "incomplete HTTP/1.1 headers".into(),
        ));
    }
    let mut host_count = 0usize;
    let mut cl_count = 0usize;
    let mut te_count = 0usize;
    for h in req.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        if name == "host" {
            host_count += 1;
        } else if name == "content-length" {
            cl_count += 1;
        } else if name == "transfer-encoding" {
            te_count += 1;
        } else if name == "upgrade" {
            return Err(BrokerError::PolicyDenied(
                "HTTP Upgrade / WebSocket / h2c forbidden on injected secret leases".into(),
            ));
        }
        if h.value.contains(&b'\r') || h.value.contains(&b'\n') {
            return Err(BrokerError::PolicyDenied(
                "obs-fold header injection denied".into(),
            ));
        }
    }
    if host_count > 1 {
        return Err(BrokerError::PolicyDenied(
            "duplicate Host header denied".into(),
        ));
    }
    if cl_count > 1 {
        return Err(BrokerError::PolicyDenied(
            "duplicate Content-Length denied".into(),
        ));
    }
    if cl_count > 0 && te_count > 0 {
        return Err(BrokerError::PolicyDenied(
            "simultaneous Content-Length and Transfer-Encoding denied (CL/TE smuggling)".into(),
        ));
    }
    Ok(())
}

fn strip_basic_prefix(val: &str) -> Option<&str> {
    let bytes = val.as_bytes();
    if bytes.len() >= 6 && bytes[..6].eq_ignore_ascii_case(b"basic ") {
        Some(val[6..].trim())
    } else {
        None
    }
}

/// Replace placeholders ONLY inside allowlisted HTTP authentication headers for `template`
/// (supporting direct auth headers and case-insensitive `Basic <base64(user:placeholder)>`).
/// Rejects duplicate auth headers, rejects placeholders in non-auth headers, and rejects any
/// placeholder in `url_path_query` or `body` (defeats Allowed-Host Reflection!).
pub fn inject_headers_strict(
    headers: &[(String, String)],
    url_path_query: &str,
    body: &[u8],
    secret_map: &[(String, Zeroizing<Vec<u8>>)],
    template: &str,
    allow_dollar_templates: bool,
) -> Result<HeaderMap, BrokerError> {
    if url_path_query.contains(PLACEHOLDER_PREFIX) {
        return Err(BrokerError::PolicyDenied(
            "secret placeholder detected in URL path/query (header-only injection enforced)".into(),
        ));
    }
    let ph_bytes = PLACEHOLDER_PREFIX.as_bytes();
    if body.windows(ph_bytes.len()).any(|w| w == ph_bytes) {
        return Err(BrokerError::PolicyDenied(
            "secret placeholder detected in request body (allowed-host reflection blocked)".into(),
        ));
    }

    let mut out = HeaderMap::new();
    let mut seen_auth_headers = std::collections::HashSet::new();

    for (k, v) in headers {
        let lower_k = k.to_ascii_lowercase();
        if matches!(
            lower_k.as_str(),
            "x-http-method-override" | "x-http-method" | "x-method-override"
        ) {
            return Err(BrokerError::PolicyDenied(format!(
                "method override header '{k}' is forbidden"
            )));
        }
        if matches!(
            lower_k.as_str(),
            "accept-encoding"
                | "host"
                | "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "content-length"
                | "proxy-connection"
                | "proxy-authorization"
                | "upgrade"
                | "te"
                | "trailer"
        ) {
            continue;
        }

        let header_allowed_for_secrets = is_allowed_secret_header(template, &lower_k);
        if header_allowed_for_secrets && !seen_auth_headers.insert(lower_k.clone()) {
            return Err(BrokerError::PolicyDenied(format!(
                "duplicate authentication header '{k}' denied"
            )));
        }

        let has_direct_placeholder = v.contains(PLACEHOLDER_PREFIX);
        let has_dollar_template = allow_dollar_templates && v.contains("${");

        let mut resolved = Zeroizing::new(v.clone());
        let mut basic_handled = false;
        if let Some(b64_part) = strip_basic_prefix(&resolved)
            && let Ok(decoded_bytes) = B64_STD.decode(b64_part)
            && let Ok(decoded_raw) = String::from_utf8(decoded_bytes)
        {
            let basic_has_ph = decoded_raw.contains(PLACEHOLDER_PREFIX);
            let basic_has_dollar = allow_dollar_templates && decoded_raw.contains("${");
            if basic_has_ph || basic_has_dollar {
                if lower_k != "authorization" {
                    return Err(BrokerError::PolicyDenied(format!(
                        "Basic secret placeholder forbidden in non-Authorization header '{k}'"
                    )));
                }
                let mut decoded_str = Zeroizing::new(decoded_raw);
                for (ph, sec) in secret_map {
                    if decoded_str.contains(ph) {
                        let sec_str = std::str::from_utf8(sec).map_err(|_| {
                            BrokerError::Crypto("non-utf8 secret in Basic header".into())
                        })?;
                        *decoded_str = decoded_str.replace(ph, sec_str);
                    }
                }
                if decoded_str.contains(PLACEHOLDER_PREFIX) {
                    return Err(BrokerError::PolicyDenied(
                        "unresolved or unauthorized secret placeholder in Basic header".into(),
                    ));
                }
                *resolved = format!("Basic {}", B64_STD.encode(decoded_str.as_bytes()));
                basic_handled = true;
            }
        }

        if !basic_handled && (has_direct_placeholder || has_dollar_template) {
            if !header_allowed_for_secrets {
                return Err(BrokerError::PolicyDenied(format!(
                    "secret injection denied in non-auth header '{k}' for template '{template}'"
                )));
            }
            for (ph, sec) in secret_map {
                if resolved.contains(ph) {
                    let sec_str = std::str::from_utf8(sec)
                        .map_err(|_| BrokerError::Crypto("non-utf8 secret in header".into()))?;
                    *resolved = resolved.replace(ph, sec_str);
                }
            }
        }

        if resolved.contains(PLACEHOLDER_PREFIX) {
            return Err(BrokerError::PolicyDenied(
                "unresolved or unauthorized secret placeholder in header".into(),
            ));
        }

        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| BrokerError::InvalidRequest(format!("bad header name {k}: {e}")))?;
        let val = HeaderValue::from_str(&resolved)
            .map_err(|e| BrokerError::InvalidRequest(format!("bad header value: {e}")))?;
        out.append(name, val);
    }
    out.insert(
        http::header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    Ok(out)
}

fn is_hop_by_hop_response_header(name_lower: &str, preserve_content_length: bool) -> bool {
    if preserve_content_length && name_lower == "content-length" {
        return false;
    }
    matches!(
        name_lower,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "content-encoding"
            | "content-length"
    )
}

fn status_reason_phrase(status: u16) -> &'static str {
    StatusCode::from_u16(status)
        .ok()
        .and_then(|s| s.canonical_reason())
        .unwrap_or("Unknown")
}

/// Resolve DNS with timeout and validate EVERY address against SSRF rules.
/// Returns ALL validated addresses so callers can fall back across IPv6/IPv4 dual-stack records.
async fn resolve_pinned_upstream(
    host: &str,
    port: u16,
    allow_private_ip: bool,
) -> Result<Vec<SocketAddr>, BrokerError> {
    let lookup_host = host.trim_matches(|c| c == '[' || c == ']');
    let addrs: Vec<SocketAddr> = timeout(
        UPSTREAM_CONNECT_TIMEOUT,
        tokio::net::lookup_host((lookup_host, port)),
    )
    .await
    .map_err(|_| BrokerError::Upstream(format!("DNS resolution timed out for {host}:{port}")))?
    .map_err(|e| BrokerError::Upstream(format!("DNS resolve {host}:{port}: {e}")))?
    .collect();

    if addrs.is_empty() {
        return Err(BrokerError::Upstream(format!(
            "DNS returned no addresses for {host}:{port}"
        )));
    }
    for addr in &addrs {
        let ip = addr.ip();
        // Loopback & link-local cloud metadata (169.254.169.254 / fe80::) are ALWAYS blocked in
        // production even when `allow_private_ip` is granted for internal RFC1918 enterprise hosts!
        if is_always_forbidden_ip(ip) {
            let test_loopback_ok = cfg!(test) && allow_private_ip && is_loopback_only(ip);
            if !test_loopback_ok {
                return Err(BrokerError::PolicyDenied(format!(
                    "upstream host '{host}' resolved to loopback/link-local/metadata IP {ip} (SSRF blocked)"
                )));
            }
        } else if !allow_private_ip && is_forbidden_ip(ip) {
            return Err(BrokerError::PolicyDenied(format!(
                "upstream host '{host}' resolved to private/special IP {ip} (SSRF blocked)"
            )));
        }
    }
    Ok(addrs)
}

async fn connect_pinned_upstream(
    host: &str,
    port: u16,
    addrs: &[SocketAddr],
) -> Result<TcpStream, BrokerError> {
    let mut last_err = None;
    for addr in addrs {
        match timeout(UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect(*addr)).await {
            Ok(Ok(tcp)) => return Ok(tcp),
            Ok(Err(e)) => last_err = Some(e.to_string()),
            Err(_) => last_err = Some("connect timeout".into()),
        }
    }
    Err(BrokerError::Upstream(format!(
        "connect {host}:{port}: {}",
        last_err.unwrap_or_else(|| "no addresses".into())
    )))
}

/// Tier 1: Execute a Sealed HTTPS Fetch directly from the broker with pinned DNS SSRF protection,
/// explicit timeouts, hop-by-hop redirect allowlist verification, fresh upstream connection,
/// budget charging, `Once` single-use cleanup, multi-value response header preservation,
/// `HEAD` Content-Length preservation, and multi-encoding scrubbing.
pub async fn execute_sealed_fetch(
    leases: &Arc<Mutex<LeaseManager>>,
    tls_config: &Arc<rustls::ClientConfig>,
    req: SealedFetchRequest,
    allow_dollar_templates: bool,
    trip_sink: Option<&UnattendedTripSink>,
) -> Result<SealedFetchResponse, BrokerError> {
    let grant_id = req.grant_id.clone();
    let res =
        execute_sealed_fetch_inner(leases, tls_config, req, allow_dollar_templates, trip_sink)
            .await;
    // Consume `Once` (mode == 0) lease once the logical request (including redirects & response
    // accounting or failure) completes!
    {
        let mut mgr = leases.lock().await;
        mgr.finish_request_if_once(&grant_id);
    }
    res
}

async fn execute_sealed_fetch_inner(
    leases: &Arc<Mutex<LeaseManager>>,
    tls_config: &Arc<rustls::ClientConfig>,
    req: SealedFetchRequest,
    allow_dollar_templates: bool,
    trip_sink: Option<&UnattendedTripSink>,
) -> Result<SealedFetchResponse, BrokerError> {
    let mut body_bytes = match req.body_b64 {
        Some(ref b64) => B64_STD
            .decode(b64)
            .map_err(|e| BrokerError::InvalidRequest(format!("invalid body_b64: {e}")))?,
        None => Vec::new(),
    };
    if body_bytes.len() > MAX_HTTP_REQ_BYTES {
        return Err(BrokerError::InvalidRequest("request body too large".into()));
    }

    let mut current_url = Url::parse(&req.url)
        .map_err(|e| BrokerError::InvalidRequest(format!("invalid url: {e}")))?;
    let mut current_method = req.method.to_ascii_uppercase();
    let mut current_headers: Vec<(String, String)> = match req.header_pairs {
        Some(pairs) => pairs,
        None => req.headers.into_iter().collect(),
    };

    for hop in 0..=MAX_REDIRECTS {
        if current_url.scheme() != "https" {
            return Err(BrokerError::PolicyDenied(
                "refusing plaintext http:// upstream for secret injection".into(),
            ));
        }
        let host = current_url
            .host_str()
            .ok_or_else(|| BrokerError::InvalidRequest("url missing host".into()))?
            .to_string();
        let port = current_url.port_or_known_default().unwrap_or(443);
        let path_and_query = match current_url.query() {
            Some(q) => format!("{}?{q}", current_url.path()),
            None => current_url.path().to_string(),
        };

        struct SealedFetchStepData {
            secret_map: Vec<(String, Zeroizing<Vec<u8>>)>,
            raw_secrets: Vec<Zeroizing<Vec<u8>>>,
            allow_private_ip: bool,
            route_template: String,
            standing_req_snapshot: Option<(u32, u64, std::collections::HashSet<String>, u64)>,
        }
        let mut tripped_unattended = false;
        let step_data: Result<SealedFetchStepData, BrokerError> = {
            let mut mgr = leases.lock().await;
            let now = now_unix_secs();
            mgr.sweep_expired(now);
            let lease = mgr
                .leases
                .get(&req.grant_id)
                .ok_or_else(|| BrokerError::LeaseExpired("lease expired".into()))?;

            let has_content_encoding = current_headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("content-encoding") && !v.trim().is_empty());
            if let PolicyVerdict::Deny(reason) = evaluate_http_request_with_body(
                &lease.routes,
                &HttpPolicyRequest {
                    host: &host,
                    port,
                    method: &current_method,
                    path: current_url.path(),
                    query: current_url.query(),
                    body: Some(&body_bytes),
                    has_content_encoding,
                    unattended: lease.unattended,
                },
            ) {
                return Err(BrokerError::PolicyDenied(reason));
            }

            let canonical_path = crate::policy::canonicalize_path(current_url.path())
                .map_err(BrokerError::PolicyDenied)?;
            // Select the SPECIFIC signed route authorizing `(host, port, method, canonical_path)`
            // so a public-only route never inherits `allow_private_ip` from another route on the same host!
            let matched_route = find_matching_http_route(
                &lease.routes,
                &host,
                port,
                &current_method,
                &canonical_path,
            );
            let allow_priv = matched_route.is_some_and(|r| r.allow_private_ip);
            let route_template = matched_route
                .map(|r| r.template.clone())
                .unwrap_or_else(|| "default".to_string());
            if canonical_path.ends_with("/git-receive-pack") {
                let allowed_refs = if lease.unattended {
                    vec!["refs/heads/agent/".to_string()]
                } else {
                    vec![]
                };
                if let PolicyVerdict::Deny(reason) =
                    validate_git_receive_pack(&body_bytes, &allowed_refs, false)
                {
                    return Err(BrokerError::PolicyDenied(reason));
                }
            }

            let mut pairs: Vec<(String, Zeroizing<Vec<u8>>)> = Vec::new();
            let mut raws: Vec<Zeroizing<Vec<u8>>> = Vec::new();
            for f in &lease.fields {
                if !f.is_secret {
                    continue;
                }
                let val = if let Some(ref pass_id) = lease.pass_id {
                    mgr.open_under_pass(pass_id, &f.value)?
                } else {
                    Zeroizing::new(f.value.clone())
                };
                raws.push(Zeroizing::new(val.to_vec()));
                pairs.push((f.placeholder.clone(), Zeroizing::new(val.to_vec())));
                if allow_dollar_templates {
                    pairs.push((format!("${{{}}}", f.name), val));
                }
            }
            match mgr.charge_lease_usage(
                &req.grant_id,
                current_url.path(),
                body_bytes.len() as u64,
                now,
                hop > 0,
            ) {
                Ok(ChargeOutcome::Allowed) => {
                    let standing_req_snapshot = mgr
                        .leases
                        .get(&req.grant_id)
                        .filter(|l| l.lifetime.mode == 2)
                        .map(|l| {
                            (
                                l.requests_used,
                                l.bytes_used,
                                l.distinct_paths.clone(),
                                l.last_used_at,
                            )
                        });
                    Ok(SealedFetchStepData {
                        secret_map: pairs,
                        raw_secrets: raws,
                        allow_private_ip: allow_priv,
                        route_template,
                        standing_req_snapshot,
                    })
                }
                Ok(ChargeOutcome::UnattendedCircuitBreakerTripped) => {
                    tripped_unattended = true;
                    Err(BrokerError::PolicyDenied(
                        "unattended lease budget exceeded; all unattended grants suspended".into(),
                    ))
                }
                Err(e) => Err(e),
            }
        };

        if tripped_unattended && let Some(sink) = trip_sink {
            sink.persist_trip(&req.grant_id, "request_budget_exceeded")
                .await;
        }
        let SealedFetchStepData {
            secret_map,
            raw_secrets,
            allow_private_ip,
            route_template,
            standing_req_snapshot,
        } = step_data?;
        if let (Some((reqs, bytes, paths, last_used)), Some(sink)) =
            (standing_req_snapshot, trip_sink)
        {
            sink.persist_standing_usage(&req.grant_id, reqs, bytes, &paths, last_used)
                .await;
        }

        let injected_headers = inject_headers_strict(
            &current_headers,
            &path_and_query,
            &body_bytes,
            &secret_map,
            &route_template,
            allow_dollar_templates,
        )?;

        let pinned_addrs = resolve_pinned_upstream(&host, port, allow_private_ip).await?;
        let tcp = connect_pinned_upstream(&host, port, &pinned_addrs).await?;

        let sni_str = host.trim_matches(|c| c == '[' || c == ']').to_string();
        let server_name = ServerName::try_from(sni_str)
            .map_err(|_| BrokerError::InvalidRequest(format!("invalid TLS SNI host {host}")))?;
        let connector = TlsConnector::from(Arc::clone(tls_config));
        let tls = timeout(UPSTREAM_TLS_TIMEOUT, connector.connect(server_name, tcp))
            .await
            .map_err(|_| BrokerError::Upstream(format!("tls handshake timeout {host}")))?
            .map_err(|e| BrokerError::Upstream(format!("tls handshake {host}: {e}")))?;

        let (mut sender, conn) = hyper_client_h1::handshake(TokioIo::new(tls))
            .await
            .map_err(|e| BrokerError::Upstream(format!("h1 handshake: {e}")))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });

        let method = Method::from_bytes(current_method.as_bytes())
            .map_err(|e| BrokerError::InvalidRequest(format!("bad method: {e}")))?;
        let uri: Uri = path_and_query
            .parse()
            .map_err(|e| BrokerError::InvalidRequest(format!("bad path: {e}")))?;

        let host_hdr = format_host_authority(&host, port, false);
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(http::header::HOST, host_hdr);
        for (k, v) in injected_headers.iter() {
            builder = builder.header(k, v);
        }
        let http_req = builder
            .body(Full::new(Bytes::from(body_bytes.clone())))
            .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;

        let resp = timeout(UPSTREAM_REQUEST_TIMEOUT, sender.send_request(http_req))
            .await
            .map_err(|_| BrokerError::Upstream(format!("upstream request timed out for {host}")))?
            .map_err(|e| BrokerError::Upstream(format!("upstream request failed: {e}")))?;
        let status = resp.status().as_u16();
        let resp_headers = resp.headers().clone();

        if matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(loc) = resp_headers
                .get(http::header::LOCATION)
                .and_then(|v| v.to_str().ok())
        {
            let next_url = current_url
                .join(loc)
                .map_err(|e| BrokerError::Upstream(format!("bad redirect url: {e}")))?;
            if next_url.host_str() != current_url.host_str()
                || next_url.port_or_known_default() != current_url.port_or_known_default()
            {
                current_headers.retain(|(k, v)| {
                    let l = k.to_ascii_lowercase();
                    !is_allowed_secret_header(&route_template, &l)
                        && !matches!(l.as_str(), "proxy-authorization" | "cookie")
                        && !v.contains(PLACEHOLDER_PREFIX)
                        && !(allow_dollar_templates && v.contains("${"))
                });
            }
            if status == 303
                || ((status == 301 || status == 302) && current_method.eq_ignore_ascii_case("POST"))
            {
                current_method = "GET".into();
                body_bytes.clear();
            }
            current_url = next_url;
            continue;
        }

        let is_head = current_method == "HEAD";
        if !is_head
            && let Some(cl) = resp_headers
                .get(http::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<usize>().ok())
            && cl > MAX_RESPONSE_BYTES
        {
            return Err(BrokerError::Upstream(format!(
                "upstream response Content-Length {cl} exceeds {MAX_RESPONSE_BYTES} byte cap"
            )));
        }
        let raw_body = if is_head {
            Bytes::new()
        } else {
            timeout(
                UPSTREAM_REQUEST_TIMEOUT,
                http_body_util::Limited::new(resp.into_body(), MAX_RESPONSE_BYTES).collect(),
            )
            .await
            .map_err(|_| BrokerError::Upstream("upstream response body timed out".into()))?
            .map_err(|e| {
                BrokerError::Upstream(format!(
                    "read response body (cap {MAX_RESPONSE_BYTES}B): {e}"
                ))
            })?
            .to_bytes()
        };

        let mut resp_tripped = false;
        let mut standing_snapshot: Option<(u32, u64, std::collections::HashSet<String>, u64)> =
            None;
        let resp_charge_res = {
            let mut mgr = leases.lock().await;
            match mgr.charge_response_bytes(&req.grant_id, raw_body.len() as u64) {
                Ok(ChargeOutcome::Allowed) => {
                    if let Some(l) = mgr.leases.get(&req.grant_id)
                        && l.lifetime.mode == 2
                    {
                        standing_snapshot = Some((
                            l.requests_used,
                            l.bytes_used,
                            l.distinct_paths.clone(),
                            l.last_used_at,
                        ));
                    }
                    Ok(())
                }
                Ok(ChargeOutcome::UnattendedCircuitBreakerTripped) => {
                    resp_tripped = true;
                    Err(BrokerError::PolicyDenied(
                        "unattended response byte budget exceeded; all unattended grants suspended"
                            .into(),
                    ))
                }
                Err(e) => Err(e),
            }
        };
        if resp_tripped && let Some(sink) = trip_sink {
            sink.persist_trip(&req.grant_id, "response_budget_exceeded")
                .await;
        }
        resp_charge_res?;
        if let (Some((reqs, bytes, paths, last_used)), Some(sink)) = (standing_snapshot, trip_sink)
        {
            sink.persist_standing_usage(&req.grant_id, reqs, bytes, &paths, last_used)
                .await;
        }

        let encoding = resp_headers
            .get(http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok());
        let decoded_body = if is_head {
            Vec::new()
        } else {
            decode_content_encoding(encoding, &raw_body)
                .map_err(|e| BrokerError::Upstream(format!("decode response: {e}")))?
        };

        let secret_slices: Vec<&[u8]> = raw_secrets.iter().map(|v| v.as_slice()).collect();
        let scrubber = SecretScrubber::new(&secret_slices);
        let scrubbed_flag = scrubber.contains_secret(&decoded_body);
        let clean_body = scrubber.scrub(&decoded_body);

        let mut out_headers = HashMap::new();
        let mut header_pairs = Vec::new();
        let mut has_cl = false;
        for (k, v) in resp_headers.iter() {
            let ks = k.as_str().to_ascii_lowercase();
            if is_hop_by_hop_response_header(&ks, is_head) {
                continue;
            }
            if ks == "content-length" {
                has_cl = true;
            }
            if let Ok(vs) = v.to_str() {
                let clean_v = String::from_utf8_lossy(&scrubber.scrub(vs.as_bytes())).into_owned();
                header_pairs.push((ks.clone(), clean_v.clone()));
                out_headers.insert(ks, clean_v);
            }
        }
        if !is_head || !has_cl {
            let cl_str = clean_body.len().to_string();
            header_pairs.push(("content-length".into(), cl_str.clone()));
            out_headers.insert("content-length".into(), cl_str);
        }

        return Ok(SealedFetchResponse {
            status,
            headers: out_headers,
            header_pairs,
            body_b64: B64_STD.encode(&clean_body),
            scrubbed: scrubbed_flag,
        });
    }

    Err(BrokerError::Upstream("too many redirects".into()))
}

struct PassthroughHttpsRequest<'a> {
    host: &'a str,
    port: u16,
    method: &'a str,
    path_and_query: &'a str,
    headers: &'a [(String, String)],
    body: &'a [u8],
    allow_private_ip: bool,
    active_host_secrets: &'a [Zeroizing<Vec<u8>>],
}

/// Forward a non-secret HTTP/1.1 request to an upstream TLS server without injecting any secret.
/// Still scrubs responses against `active_host_secrets` to block cross-request secret reflection!
async fn forward_unauthenticated_https(
    tls_config: &Arc<rustls::ClientConfig>,
    req: &PassthroughHttpsRequest<'_>,
) -> Result<(u16, Vec<(String, String)>, Vec<u8>), BrokerError> {
    let host = req.host;
    let port = req.port;
    let method_str = req.method;
    let path_and_query = req.path_and_query;
    let headers = req.headers;
    let body = req.body;
    let allow_private_ip = req.allow_private_ip;

    let pinned_addrs = resolve_pinned_upstream(host, port, allow_private_ip).await?;
    let tcp = connect_pinned_upstream(host, port, &pinned_addrs).await?;

    let sni_str = host.trim_matches(|c| c == '[' || c == ']').to_string();
    let server_name = ServerName::try_from(sni_str)
        .map_err(|_| BrokerError::InvalidRequest(format!("invalid TLS SNI host {host}")))?;
    let connector = TlsConnector::from(Arc::clone(tls_config));
    let tls = timeout(UPSTREAM_TLS_TIMEOUT, connector.connect(server_name, tcp))
        .await
        .map_err(|_| BrokerError::Upstream(format!("tls handshake timeout {host}")))?
        .map_err(|e| BrokerError::Upstream(format!("tls handshake {host}: {e}")))?;

    let (mut sender, conn) = hyper_client_h1::handshake(TokioIo::new(tls))
        .await
        .map_err(|e| BrokerError::Upstream(format!("h1 handshake: {e}")))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let method = Method::from_bytes(method_str.as_bytes())
        .map_err(|e| BrokerError::InvalidRequest(format!("bad method: {e}")))?;
    let uri: Uri = path_and_query
        .parse()
        .map_err(|e| BrokerError::InvalidRequest(format!("bad path: {e}")))?;

    let host_hdr = format_host_authority(host, port, false);
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(http::header::HOST, host_hdr);
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if matches!(
            lk.as_str(),
            "accept-encoding"
                | "host"
                | "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "content-length"
                | "proxy-connection"
                | "proxy-authorization"
                | "upgrade"
                | "te"
                | "trailer"
        ) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(name, val);
        }
    }
    builder = builder.header(
        http::header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    let http_req = builder
        .body(Full::new(Bytes::from(body.to_vec())))
        .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;

    let resp = timeout(UPSTREAM_REQUEST_TIMEOUT, sender.send_request(http_req))
        .await
        .map_err(|_| BrokerError::Upstream("upstream passthrough timed out".into()))?
        .map_err(|e| BrokerError::Upstream(format!("upstream passthrough failed: {e}")))?;
    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let is_head = method_str.eq_ignore_ascii_case("HEAD");
    let raw_body = if is_head {
        Bytes::new()
    } else {
        timeout(
            UPSTREAM_REQUEST_TIMEOUT,
            http_body_util::Limited::new(resp.into_body(), MAX_RESPONSE_BYTES).collect(),
        )
        .await
        .map_err(|_| BrokerError::Upstream("passthrough response body timed out".into()))?
        .map_err(|e| BrokerError::Upstream(format!("passthrough body: {e}")))?
        .to_bytes()
    };

    let encoding = resp_headers
        .get(http::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok());
    let decoded_body = if is_head {
        Vec::new()
    } else {
        decode_content_encoding(encoding, &raw_body)
            .map_err(|e| BrokerError::Upstream(format!("decode passthrough response: {e}")))?
    };

    let slices: Vec<&[u8]> = req
        .active_host_secrets
        .iter()
        .map(|s| s.as_slice())
        .collect();
    let scrubber = SecretScrubber::new(&slices);
    let clean_body = scrubber.scrub(&decoded_body);

    let mut pairs = Vec::new();
    let mut has_cl = false;
    for (k, v) in resp_headers.iter() {
        let ks = k.as_str().to_ascii_lowercase();
        if is_hop_by_hop_response_header(&ks, is_head) {
            continue;
        }
        if ks == "content-length" {
            has_cl = true;
        }
        if let Ok(vs) = v.to_str() {
            let clean_v = String::from_utf8_lossy(&scrubber.scrub(vs.as_bytes())).into_owned();
            pairs.push((ks, clean_v));
        }
    }
    if !is_head || !has_cl {
        pairs.push(("content-length".into(), clean_body.len().to_string()));
    }
    Ok((status, pairs, clean_body))
}

/// Start the loopback SNI-Selective Forward MITM + Reverse-Proxy listener on `127.0.0.1:0`.
pub async fn start_loopback_proxy(
    leases: Arc<Mutex<LeaseManager>>,
    ca: Arc<EphemeralCa>,
    tls_config: Arc<rustls::ClientConfig>,
    trip_sink: Option<UnattendedTripSink>,
) -> Result<u16, BrokerError> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| BrokerError::Sys(format!("bind proxy 127.0.0.1:0: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| BrokerError::Sys(e.to_string()))?
        .port();

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let leases = Arc::clone(&leases);
                    let ca = Arc::clone(&ca);
                    let tls_config = Arc::clone(&tls_config);
                    let sink = trip_sink.clone();
                    tokio::spawn(async move {
                        let _ = handle_proxy_conn(stream, leases, ca, tls_config, sink).await;
                    });
                }
                Err(e) => {
                    tracing::warn!(error = %e, "loopback proxy accept transient error");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    });

    Ok(port)
}

const MAX_PROXY_HEADER_BYTES: usize = 64 * 1024;
const MAX_PROXY_BODY_BYTES: usize = 8 * 1024 * 1024;

fn is_always_forbidden_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || o[0] == 0
}

fn is_forbidden_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    is_always_forbidden_ipv4(v4)
        || v4.is_private()
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10
        || (o[0] == 198 && (o[1] & 0xfe) == 18) // Benchmarking 198.18.0.0/15
        || o[0] >= 240 // Reserved 240.0.0.0/4
        || (o[0] == 192 && o[1] == 0 && o[2] == 2) // TEST-NET-1
        || (o[0] == 198 && o[1] == 51 && o[2] == 100) // TEST-NET-2
        || (o[0] == 203 && o[1] == 0 && o[2] == 113) // TEST-NET-3
}

fn extract_embedded_ipv4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return Some(mapped);
    }
    if let Some(compat) = v6.to_ipv4() {
        return Some(compat);
    }
    let s = v6.segments();
    // NAT64 well-known prefix 64:ff9b::/96
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0 {
        return Some(Ipv4Addr::new(
            (s[6] >> 8) as u8,
            (s[6] & 0xff) as u8,
            (s[7] >> 8) as u8,
            (s[7] & 0xff) as u8,
        ));
    }
    // 6to4 prefix 2002::/16
    if s[0] == 0x2002 {
        return Some(Ipv4Addr::new(
            (s[1] >> 8) as u8,
            (s[1] & 0xff) as u8,
            (s[2] >> 8) as u8,
            (s[2] & 0xff) as u8,
        ));
    }
    None
}

fn is_loopback_only(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || extract_embedded_ipv4(v6).is_some_and(|v4| v4.is_loopback())
        }
    }
}

fn is_always_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_always_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] == 0x2001 && s[1] == 0x0000) // Teredo 2001:0000::/32
                || (s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001)
            // NAT64 local-use
            {
                return true;
            }
            if let Some(v4) = extract_embedded_ipv4(v6) {
                return is_always_forbidden_ipv4(v4);
            }
            false
        }
    }
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    if is_always_forbidden_ip(ip) {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            if (s[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (s[0] == 0x2001 && s[1] == 0x0db8)
            // Documentation 2001:db8::/32
            {
                return true;
            }
            if let Some(v4) = extract_embedded_ipv4(v6) {
                return is_forbidden_ipv4(v4);
            }
            false
        }
    }
}

fn is_forbidden_passthrough_host(host: &str) -> bool {
    let h = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if h.is_empty() || h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return is_forbidden_ip(ip);
    }
    false
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

fn decode_chunked_body(raw: &[u8]) -> Result<Option<Vec<u8>>, BrokerError> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(crlf_rel) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + crlf_rel])
            .map_err(|_| BrokerError::InvalidRequest("invalid chunk size encoding".into()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| BrokerError::InvalidRequest("invalid chunk size hex".into()))?;
        pos += crlf_rel + 2;
        if chunk_len == 0 {
            if raw[pos..].len() < 2 {
                return Ok(None);
            }
            return Ok(Some(out));
        }
        if out.len().saturating_add(chunk_len) > MAX_PROXY_BODY_BYTES {
            return Err(BrokerError::InvalidRequest(
                "chunked request body exceeds cap".into(),
            ));
        }
        if raw.len() < pos + chunk_len + 2 {
            return Ok(None);
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        if &raw[pos + chunk_len..pos + chunk_len + 2] != b"\r\n" {
            return Err(BrokerError::InvalidRequest(
                "malformed chunk terminator".into(),
            ));
        }
        pos += chunk_len + 2;
    }
}

/// Reads a complete HTTP/1.1 request (headers up to 64 KiB + full CL or chunked body up to 8 MiB)
/// with per-read slowloris timeout.
async fn read_full_http1_request<S: tokio::io::AsyncRead + Unpin>(
    stream: &mut S,
    initial: Vec<u8>,
) -> Result<(Vec<u8>, Vec<u8>), BrokerError> {
    let mut buf = initial;
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        if let Some(end) = find_header_end(&buf) {
            break end;
        }
        if buf.len() >= MAX_PROXY_HEADER_BYTES {
            return Err(BrokerError::InvalidRequest(
                "HTTP headers exceed 64 KiB cap".into(),
            ));
        }
        let n = timeout(PROXY_READ_TIMEOUT, stream.read(&mut tmp))
            .await
            .map_err(|_| BrokerError::InvalidRequest("HTTP header read timed out".into()))?
            .map_err(|e| BrokerError::Upstream(e.to_string()))?;
        if n == 0 {
            return Err(BrokerError::InvalidRequest(
                "unexpected EOF reading HTTP headers".into(),
            ));
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    validate_http1_request_anti_smuggling(&buf[..header_end])?;

    let mut hdrs = [httparse::EMPTY_HEADER; 128];
    let mut parsed = httparse::Request::new(&mut hdrs);
    match parsed.parse(&buf[..header_end]) {
        Ok(httparse::Status::Complete(_)) => {}
        _ => {
            return Err(BrokerError::InvalidRequest(
                "incomplete HTTP request headers".into(),
            ));
        }
    }

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    for h in parsed.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        let val = std::str::from_utf8(h.value).unwrap_or("").trim();
        if name == "content-length" {
            let cl = val
                .parse::<usize>()
                .map_err(|_| BrokerError::InvalidRequest("invalid Content-Length".into()))?;
            if cl > MAX_PROXY_BODY_BYTES {
                return Err(BrokerError::InvalidRequest(
                    "request Content-Length exceeds cap".into(),
                ));
            }
            content_length = Some(cl);
        } else if name == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
            is_chunked = true;
        }
    }

    let header_bytes = buf[..header_end].to_vec();
    let mut raw_body = buf[header_end..].to_vec();

    if is_chunked {
        loop {
            if let Some(decoded) = decode_chunked_body(&raw_body)? {
                return Ok((header_bytes, decoded));
            }
            if raw_body.len() >= MAX_PROXY_BODY_BYTES {
                return Err(BrokerError::InvalidRequest(
                    "chunked body exceeds cap".into(),
                ));
            }
            let n = timeout(PROXY_READ_TIMEOUT, stream.read(&mut tmp))
                .await
                .map_err(|_| BrokerError::InvalidRequest("chunked body read timed out".into()))?
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            if n == 0 {
                return Err(BrokerError::InvalidRequest(
                    "unexpected EOF in chunked body".into(),
                ));
            }
            raw_body.extend_from_slice(&tmp[..n]);
        }
    }

    if let Some(cl) = content_length {
        while raw_body.len() < cl {
            let n = timeout(PROXY_READ_TIMEOUT, stream.read(&mut tmp))
                .await
                .map_err(|_| BrokerError::InvalidRequest("request body read timed out".into()))?
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            if n == 0 {
                return Err(BrokerError::InvalidRequest(
                    "unexpected EOF reading body".into(),
                ));
            }
            raw_body.extend_from_slice(&tmp[..n]);
        }
        raw_body.truncate(cl);
    }

    Ok((header_bytes, raw_body))
}

fn headers_contain_any_placeholder(headers: &[(String, String)]) -> bool {
    for (_, val) in headers {
        if val.contains(PLACEHOLDER_PREFIX) {
            return true;
        }
        if let Some(b64_part) = strip_basic_prefix(val)
            && let Ok(decoded_bytes) = B64_STD.decode(b64_part)
            && let Ok(decoded_str) = String::from_utf8(decoded_bytes)
            && decoded_str.contains(PLACEHOLDER_PREFIX)
        {
            return true;
        }
    }
    false
}

fn find_grant_by_placeholder(mgr: &LeaseManager, headers: &[(String, String)]) -> Option<String> {
    for (_, val) in headers {
        for (ph, (grant_id, _)) in &mgr.placeholder_index {
            if val.contains(ph) {
                return Some(grant_id.clone());
            }
        }
        if let Some(b64_part) = strip_basic_prefix(val)
            && let Ok(decoded_bytes) = B64_STD.decode(b64_part)
            && let Ok(decoded_str) = String::from_utf8(decoded_bytes)
        {
            for (ph, (grant_id, _)) in &mgr.placeholder_index {
                if decoded_str.contains(ph) {
                    return Some(grant_id.clone());
                }
            }
        }
    }
    None
}

async fn write_http1_response<S: tokio::io::AsyncWrite + Unpin>(
    stream: &mut S,
    status: u16,
    header_pairs: &[(String, String)],
    body: &[u8],
) {
    let reason = status_reason_phrase(status);
    let mut wire = format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\n");
    for (k, v) in header_pairs {
        wire.push_str(&format!("{k}: {v}\r\n"));
    }
    wire.push_str("\r\n");
    let _ = timeout(PROXY_READ_TIMEOUT, async {
        let _ = stream.write_all(wire.as_bytes()).await;
        let _ = stream.write_all(body).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
    })
    .await;
}

async fn handle_proxy_conn(
    mut stream: TcpStream,
    leases: Arc<Mutex<LeaseManager>>,
    ca: Arc<EphemeralCa>,
    tls_config: Arc<rustls::ClientConfig>,
    trip_sink: Option<UnattendedTripSink>,
) -> Result<(), BrokerError> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(end) = find_header_end(&buf) {
            break end;
        }
        if buf.len() >= MAX_PROXY_HEADER_BYTES {
            return Ok(());
        }
        let n = timeout(PROXY_READ_TIMEOUT, stream.read(&mut tmp))
            .await
            .map_err(|_| BrokerError::InvalidRequest("proxy initial read timed out".into()))?
            .map_err(|e| BrokerError::Upstream(e.to_string()))?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let head = String::from_utf8_lossy(&buf[..header_end]);
    let first_line = head.lines().next().unwrap_or("");
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }

    // Tier 3: CONNECT host:port (SNI-Selective MITM vs public-only raw pass-through!)
    if parts[0].eq_ignore_ascii_case("CONNECT") {
        // RFC 9110 §9.3.6: reject unexpected pipelined bytes after CONNECT headers.
        if buf.len() > header_end {
            let _ = stream
                .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }
        let authority = parts[1];
        let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
            let Some((h, p_part)) = rest.split_once("]:") else {
                let _ = stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                    .await;
                return Ok(());
            };
            let Ok(p) = p_part.parse::<u16>() else {
                let _ = stream
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                    .await;
                return Ok(());
            };
            (h.to_string(), p)
        } else {
            match authority.rsplit_once(':') {
                Some((h, p)) => {
                    let Ok(parsed_port) = p.parse::<u16>() else {
                        let _ = stream
                            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                            .await;
                        return Ok(());
                    };
                    (h.to_string(), parsed_port)
                }
                None => (authority.to_string(), 443),
            }
        };
        let norm_host = host
            .trim()
            .trim_matches(|c| c == '[' || c == ']')
            .trim_end_matches('.')
            .to_ascii_lowercase();

        let (leased_match, allow_private_ip) = {
            let mut mgr = leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            let mut matched = false;
            let mut priv_ok = false;
            for l in mgr.leases.values() {
                for r in &l.routes {
                    if r.host
                        .trim_matches(|c| c == '[' || c == ']')
                        .eq_ignore_ascii_case(&norm_host)
                        && r.port == port
                    {
                        matched = true;
                        if r.allow_private_ip {
                            priv_ok = true;
                        }
                    }
                }
            }
            (matched, priv_ok)
        };

        if !leased_match && (port != 443 || is_forbidden_passthrough_host(&norm_host)) {
            let _ = stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }

        if leased_match {
            stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            let leaf_cfg = ca.mint_leaf_server_config(&norm_host)?;
            let acceptor = TlsAcceptor::from(leaf_cfg);
            let mut tls_stream = timeout(UPSTREAM_TLS_TIMEOUT, acceptor.accept(stream))
                .await
                .map_err(|_| BrokerError::Upstream("mitm tls accept timed out".into()))?
                .map_err(|e| BrokerError::Upstream(format!("mitm tls accept: {e}")))?;

            let (header_bytes, body) =
                match read_full_http1_request(&mut tls_stream, Vec::new()).await {
                    Ok(req) => req,
                    Err(e) => {
                        let body = serde_json::json!({
                            "onicode": "policy_denied",
                            "detail": e.to_string()
                        })
                        .to_string();
                        write_http1_response(
                            &mut tls_stream,
                            400,
                            &[
                                ("content-type".into(), "application/json".into()),
                                ("content-length".into(), body.len().to_string()),
                            ],
                            body.as_bytes(),
                        )
                        .await;
                        return Ok(());
                    }
                };

            let mut hdrs = [httparse::EMPTY_HEADER; 128];
            let mut parsed = httparse::Request::new(&mut hdrs);
            if !matches!(
                parsed.parse(&header_bytes),
                Ok(httparse::Status::Complete(_))
            ) {
                return Ok(());
            }
            let method = parsed.method.unwrap_or("GET").to_string();
            let path = parsed.path.unwrap_or("/").to_string();
            // Strictly require origin-form path starting with `/` (blocks `@evil.com` authority confusion).
            if !path.starts_with('/') {
                let err_body = serde_json::json!({
                    "onicode": "invalid_request_target",
                    "detail": "request target must be origin-form starting with '/'"
                })
                .to_string();
                write_http1_response(
                    &mut tls_stream,
                    400,
                    &[
                        ("content-type".into(), "application/json".into()),
                        ("content-length".into(), err_body.len().to_string()),
                    ],
                    err_body.as_bytes(),
                )
                .await;
                return Ok(());
            }
            let mut header_pairs = Vec::with_capacity(parsed.headers.len());
            for h in parsed.headers.iter() {
                if let Ok(vs) = std::str::from_utf8(h.value) {
                    header_pairs.push((h.name.to_string(), vs.to_string()));
                }
            }

            let ph_bytes = PLACEHOLDER_PREFIX.as_bytes();
            if path.contains(PLACEHOLDER_PREFIX)
                || body.windows(ph_bytes.len()).any(|w| w == ph_bytes)
            {
                let err_body = serde_json::json!({
                    "onicode": "placeholder_reflection_blocked",
                    "host": norm_host,
                    "detail": "secret placeholder detected in URL path/query or request body"
                })
                .to_string();
                write_http1_response(
                    &mut tls_stream,
                    403,
                    &[
                        ("content-type".into(), "application/json".into()),
                        ("content-length".into(), err_body.len().to_string()),
                    ],
                    err_body.as_bytes(),
                )
                .await;
                return Ok(());
            }

            // Non-secret request on leased host -> passthrough WITHOUT injecting secrets,
            // while still scrubbing response against active secrets for this host!
            // SECURITY: Public placeholder-free passthrough NEVER inherits `allow_private_ip` from
            // another caller's lease in production (only cfg(test) allows loopback fixture)!
            if !headers_contain_any_placeholder(&header_pairs) {
                let active_host_secrets = {
                    let mgr = leases.lock().await;
                    mgr.active_secrets_for_host(&norm_host)
                };
                match forward_unauthenticated_https(
                    &tls_config,
                    &PassthroughHttpsRequest {
                        host: &norm_host,
                        port,
                        method: &method,
                        path_and_query: &path,
                        headers: &header_pairs,
                        body: &body,
                        allow_private_ip: cfg!(test) && allow_private_ip,
                        active_host_secrets: &active_host_secrets,
                    },
                )
                .await
                {
                    Ok((status, pairs, resp_body)) => {
                        write_http1_response(&mut tls_stream, status, &pairs, &resp_body).await;
                    }
                    Err(err) => {
                        let err_body = serde_json::json!({
                            "onicode": "upstream_error",
                            "host": norm_host,
                            "detail": err.to_string()
                        })
                        .to_string();
                        write_http1_response(
                            &mut tls_stream,
                            502,
                            &[
                                ("content-type".into(), "application/json".into()),
                                ("content-length".into(), err_body.len().to_string()),
                            ],
                            err_body.as_bytes(),
                        )
                        .await;
                    }
                }
                return Ok(());
            }

            let matched_grant_id = {
                let mgr = leases.lock().await;
                find_grant_by_placeholder(&mgr, &header_pairs)
            };
            let Some(grant_id) = matched_grant_id else {
                let err_body = serde_json::json!({
                    "onicode": "invalid_secret_placeholder",
                    "host": norm_host,
                    "detail": "unrecognized or expired oni_sec_v1_* placeholder in request headers"
                })
                .to_string();
                write_http1_response(
                    &mut tls_stream,
                    403,
                    &[
                        ("content-type".into(), "application/json".into()),
                        ("content-length".into(), err_body.len().to_string()),
                    ],
                    err_body.as_bytes(),
                )
                .await;
                return Ok(());
            };

            let authority_str = format_host_authority(&norm_host, port, true);
            let full_url = format!("https://{authority_str}{path}");
            match execute_sealed_fetch(
                &leases,
                &tls_config,
                SealedFetchRequest {
                    grant_id,
                    method,
                    url: full_url,
                    headers: HashMap::new(),
                    header_pairs: Some(header_pairs),
                    body_b64: if body.is_empty() {
                        None
                    } else {
                        Some(B64_STD.encode(&body))
                    },
                    thread_id: None,
                    caller_token: None,
                    scheduled_task_id: None,
                },
                false,
                trip_sink.as_ref(),
            )
            .await
            {
                Ok(resp) => {
                    let body_raw = B64_STD.decode(&resp.body_b64).unwrap_or_default();
                    write_http1_response(
                        &mut tls_stream,
                        resp.status,
                        &resp.header_pairs,
                        &body_raw,
                    )
                    .await;
                }
                Err(err) => {
                    let err_body = serde_json::json!({
                        "onicode": "host_not_granted",
                        "host": norm_host,
                        "detail": err.to_string()
                    })
                    .to_string();
                    write_http1_response(
                        &mut tls_stream,
                        403,
                        &[
                            ("content-type".into(), "application/json".into()),
                            ("content-length".into(), err_body.len().to_string()),
                        ],
                        err_body.as_bytes(),
                    )
                    .await;
                }
            }
        } else {
            let pinned_addrs = match resolve_pinned_upstream(&norm_host, port, false).await {
                Ok(a) => a,
                Err(BrokerError::PolicyDenied(_)) => {
                    let _ = stream
                        .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                        .await;
                    return Ok(());
                }
                Err(_) => {
                    let _ = stream
                        .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                        .await;
                    return Ok(());
                }
            };
            let mut upstream = connect_pinned_upstream(&norm_host, port, &pinned_addrs).await?;
            stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        }
        return Ok(());
    }

    // Tier 2: Same-port Loopback Reverse-Proxy (`/__oni_rev/<grantId>/<host>/<path>`)
    // SECURITY: Requires a valid 192-bit `oni_sec_v1_*` placeholder belonging to `<grantId>`
    // and disables `${FIELD}` substitution on unauthenticated loopback TCP!
    if parts[1].starts_with("/__oni_rev/") {
        let (header_bytes, body) = match read_full_http1_request(&mut stream, buf).await {
            Ok(req) => req,
            Err(e) => {
                let err_body = serde_json::json!({ "error": e.to_string() }).to_string();
                write_http1_response(
                    &mut stream,
                    400,
                    &[
                        ("content-type".into(), "application/json".into()),
                        ("content-length".into(), err_body.len().to_string()),
                    ],
                    err_body.as_bytes(),
                )
                .await;
                return Ok(());
            }
        };
        let mut hdrs = [httparse::EMPTY_HEADER; 128];
        let mut parsed = httparse::Request::new(&mut hdrs);
        if !matches!(
            parsed.parse(&header_bytes),
            Ok(httparse::Status::Complete(_))
        ) {
            return Ok(());
        }
        let req_method = parsed.method.unwrap_or("GET").to_string();
        let req_path = parsed.path.unwrap_or("");
        let Some(rest) = req_path.strip_prefix("/__oni_rev/") else {
            return Ok(());
        };
        // Split query BEFORE extracting `<grantId>/<host>` so `?query` never sticks to `target_host`!
        let (path_only, query_opt) = match rest.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (rest, None),
        };
        let mut segs = path_only.splitn(3, '/');
        let (Some(grant_id), Some(target_host)) = (segs.next(), segs.next()) else {
            return Ok(());
        };
        if target_host.is_empty()
            || target_host.contains('@')
            || target_host.chars().any(char::is_whitespace)
        {
            let err_body = serde_json::json!({ "error": "invalid reverse proxy host" }).to_string();
            write_http1_response(
                &mut stream,
                400,
                &[
                    ("content-type".into(), "application/json".into()),
                    ("content-length".into(), err_body.len().to_string()),
                ],
                err_body.as_bytes(),
            )
            .await;
            return Ok(());
        }
        let mut target_path = format!("/{}", segs.next().unwrap_or(""));
        if let Some(q) = query_opt {
            target_path.push('?');
            target_path.push_str(q);
        }

        let mut header_pairs = Vec::with_capacity(parsed.headers.len());
        for h in parsed.headers.iter() {
            if let Ok(vs) = std::str::from_utf8(h.value) {
                header_pairs.push((h.name.to_string(), vs.to_string()));
            }
        }

        let matched_grant_id = {
            let mut mgr = leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            find_grant_by_placeholder(&mgr, &header_pairs)
        };
        if matched_grant_id.as_deref() != Some(grant_id) {
            let err_body = serde_json::json!({
                "onicode": "missing_secret_placeholder",
                "host": target_host,
                "detail": "Tier-2 reverse proxy requires a valid 192-bit oni_sec_v1_* placeholder matching grantId"
            })
            .to_string();
            write_http1_response(
                &mut stream,
                403,
                &[
                    ("content-type".into(), "application/json".into()),
                    ("content-length".into(), err_body.len().to_string()),
                ],
                err_body.as_bytes(),
            )
            .await;
            return Ok(());
        }

        let full_url = format!("https://{target_host}{target_path}");
        match execute_sealed_fetch(
            &leases,
            &tls_config,
            SealedFetchRequest {
                grant_id: grant_id.to_string(),
                method: req_method,
                url: full_url,
                headers: HashMap::new(),
                header_pairs: Some(header_pairs),
                body_b64: if body.is_empty() {
                    None
                } else {
                    Some(B64_STD.encode(&body))
                },
                thread_id: None,
                caller_token: None,
                scheduled_task_id: None,
            },
            false,
            trip_sink.as_ref(),
        )
        .await
        {
            Ok(resp) => {
                let body_raw = B64_STD.decode(&resp.body_b64).unwrap_or_default();
                write_http1_response(&mut stream, resp.status, &resp.header_pairs, &body_raw).await;
            }
            Err(err) => {
                let err_body = serde_json::json!({
                    "onicode": "policy_denied",
                    "host": target_host,
                    "detail": err.to_string()
                })
                .to_string();
                write_http1_response(
                    &mut stream,
                    403,
                    &[
                        ("content-type".into(), "application/json".into()),
                        ("content-length".into(), err_body.len().to_string()),
                    ],
                    err_body.as_bytes(),
                )
                .await;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::leases::{ActiveLease, LeaseField, generate_caller_token, generate_placeholder};
    use oni_proto::types::{BudgetSpec, LifetimeSpec, RouteRule};
    use std::collections::HashSet;

    #[test]
    fn anti_smuggling_rejects_cl_te_and_duplicate_host_and_upgrade() {
        let ok = b"GET /api/v4/projects HTTP/1.1\r\nHost: gitlab.example.com\r\nContent-Length: 0\r\n\r\n";
        assert!(validate_http1_request_anti_smuggling(ok).is_ok());

        let cl_te = b"POST /api/v4/issues HTTP/1.1\r\nHost: gitlab.example.com\r\nContent-Length: 10\r\nTransfer-Encoding: chunked\r\n\r\n";
        assert!(validate_http1_request_anti_smuggling(cl_te).is_err());

        let dup_host = b"GET / HTTP/1.1\r\nHost: a.com\r\nHost: evil.com\r\n\r\n";
        assert!(validate_http1_request_anti_smuggling(dup_host).is_err());

        let upgrade = b"GET /ws HTTP/1.1\r\nHost: a.com\r\nUpgrade: websocket\r\n\r\n";
        assert!(validate_http1_request_anti_smuggling(upgrade).is_err());
    }

    #[test]
    fn header_only_injection_enforces_auth_header_allowlist_and_case_insensitive_basic() {
        let ph = format!("{PLACEHOLDER_PREFIX}abc123def456");
        let secrets = vec![(ph.clone(), Zeroizing::new(b"REAL_API_TOKEN".to_vec()))];

        let h = vec![("PRIVATE-TOKEN".to_string(), ph.clone())];
        let out =
            inject_headers_strict(&h, "/api/v4/projects", b"{}", &secrets, "gitlab", true).unwrap();
        assert_eq!(out.get("private-token").unwrap(), "REAL_API_TOKEN");

        // Arbitrary non-auth header carrying placeholder MUST be blocked!
        let bad_h = vec![("X-Custom-Comment".to_string(), ph.clone())];
        assert!(
            inject_headers_strict(&bad_h, "/api/v4/projects", b"{}", &secrets, "gitlab", true)
                .is_err()
        );

        // Duplicate Authorization header MUST be blocked!
        let dup_auth = vec![
            ("Authorization".to_string(), format!("Bearer {ph}")),
            ("authorization".to_string(), "Bearer other".to_string()),
        ];
        assert!(
            inject_headers_strict(&dup_auth, "/api/v4/projects", b"", &secrets, "gitlab", true)
                .is_err()
        );

        // Case-insensitive `BASIC ` auth substitution!
        let hb = vec![(
            "Authorization".to_string(),
            format!("BASIC {}", B64_STD.encode(format!("apikey:{ph}"))),
        )];
        let out_b = inject_headers_strict(&hb, "/api/v3/projects", b"", &secrets, "default", false)
            .unwrap();
        let expected_basic = format!("Basic {}", B64_STD.encode("apikey:REAL_API_TOKEN"));
        assert_eq!(out_b.get("authorization").unwrap(), expected_basic.as_str());

        let body = format!("{{\"description\":\"leak {ph}\"}}");
        assert!(
            inject_headers_strict(
                &h,
                "/api/v4/issues",
                body.as_bytes(),
                &secrets,
                "gitlab",
                true
            )
            .is_err()
        );

        let q = format!("/api/v4/projects?token={ph}");
        assert!(inject_headers_strict(&h, &q, b"", &secrets, "gitlab", true).is_err());

        let h_ovr = vec![("X-HTTP-Method-Override".to_string(), "DELETE".to_string())];
        assert!(
            inject_headers_strict(&h_ovr, "/api/v4/projects/1", b"", &secrets, "gitlab", true)
                .is_err()
        );
    }

    #[test]
    #[allow(deprecated)]
    fn ephemeral_ca_mints_leaf_cert_in_ram() {
        let ca = EphemeralCa::generate().unwrap();
        assert!(ca.ca_cert_pem.contains("BEGIN CERTIFICATE"));
        let server_cfg = ca.mint_leaf_server_config("api.cloudflare.com").unwrap();

        let ca_b64: String = ca
            .ca_cert_pem
            .lines()
            .filter(|l| !l.starts_with("-----"))
            .collect();
        let ca_der = CertificateDer::from(B64_STD.decode(ca_b64).unwrap());
        let mut root_store = rustls::RootCertStore::empty();
        root_store.add(ca_der).unwrap();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let client_cfg = Arc::new(
            rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(root_store)
                .with_no_client_auth(),
        );

        let drive_handshake = |sni: &str| -> Result<(), rustls::Error> {
            let server_name = ServerName::try_from(sni.to_string()).unwrap();
            let mut client = rustls::ClientConnection::new(client_cfg.clone(), server_name)?;
            let mut server = rustls::ServerConnection::new(server_cfg.clone())?;
            let mut buf = Vec::new();
            while client.is_handshaking() || server.is_handshaking() {
                buf.clear();
                client.write_tls(&mut buf).unwrap();
                if !buf.is_empty() {
                    let mut slice = buf.as_slice();
                    server.read_tls(&mut slice).unwrap();
                    server.process_new_packets()?;
                }
                buf.clear();
                server.write_tls(&mut buf).unwrap();
                if !buf.is_empty() {
                    let mut slice = buf.as_slice();
                    client.read_tls(&mut slice).unwrap();
                    client.process_new_packets()?;
                }
            }
            Ok(())
        };

        assert!(drive_handshake("api.cloudflare.com").is_ok());
        assert!(drive_handshake("evil.example.com").is_err());
    }

    #[test]
    fn passthrough_ssrf_guard_blocks_ipv4_mapped_nat64_6to4_and_private_ranges() {
        for forbidden in [
            "localhost",
            "foo.localhost",
            "printer.local",
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.1",
            "100.64.0.1",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "[::1]",
            "::ffff:127.0.0.1",
            "[::ffff:127.0.0.1]",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.5",
            "64:ff9b::169.254.169.254",
            "64:ff9b::127.0.0.1",
            "2002:7f00:0001::1",
            "2001:0::1",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(
                is_forbidden_passthrough_host(forbidden),
                "expected forbidden: {forbidden}"
            );
        }
        assert!(is_always_forbidden_ip("169.254.169.254".parse().unwrap()));
        assert!(is_always_forbidden_ip(
            "64:ff9b::169.254.169.254".parse().unwrap()
        ));
        assert!(!is_forbidden_passthrough_host("1.1.1.1"));
        assert!(!is_forbidden_passthrough_host("registry.npmjs.org"));
    }

    /// Real loopback HTTPS upstream server integration test covering:
    /// - Tier 1 `execute_sealed_fetch` injection, multi `Set-Cookie` preservation, and response scrubbing
    /// - Tier 2 `/__oni_rev/` requiring 192-bit placeholder (rejecting missing placeholder & `${FIELD}`)
    /// - Tier 3 `CONNECT` SNI-MITM injecting on placeholder AND passing through non-secret requests cleanly
    #[tokio::test]
    async fn real_https_upstream_tier1_tier2_tier3_and_passthrough() {
        let upstream_ca = EphemeralCa::generate().unwrap();
        let upstream_leaf = upstream_ca.mint_leaf_server_config("127.0.0.1").unwrap();
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let acceptor = TlsAcceptor::from(upstream_leaf);
            loop {
                let Ok((tcp, _)) = upstream_listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acceptor.accept(tcp).await else {
                        return;
                    };
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = tls.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let has_real_secret = req.contains("Bearer super-secret-upstream-token");
                    let body = if has_real_secret {
                        "authenticated echoed super-secret-upstream-token ok"
                    } else {
                        "public-unauthenticated-ok leaked super-secret-upstream-token"
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = tls.write_all(resp.as_bytes()).await;
                    let _ = tls.shutdown().await;
                });
            }
        });

        let placeholder = generate_placeholder().unwrap();
        let leases = Arc::new(Mutex::new(LeaseManager::default()));
        let now = now_unix_secs();
        {
            let mut mgr = leases.lock().await;
            mgr.insert_lease(ActiveLease {
                grant_id: "g_tls".into(),
                item_label: "env: Test".into(),
                cipher_ids: vec![],
                appr_key_id: vec![0xaa; 16],
                thread_id: "t1".into(),
                caller_token: generate_caller_token().unwrap(),
                scheduled_task_id: None,
                unattended: false,
                pass_id: None,
                routes: vec![RouteRule {
                    host: "127.0.0.1".into(),
                    port: upstream_port,
                    methods: vec!["GET".into()],
                    path_globs: vec!["/**".into()],
                    template: "default".into(),
                    tier: 1,
                    allow_private_ip: true,
                    ssh_host_key_sha256: vec![],
                }],
                lifetime: LifetimeSpec {
                    mode: 1,
                    idle_secs: 600,
                    max_secs: 3600,
                    windows: vec![],
                },
                budget: BudgetSpec {
                    max_requests: 20,
                    max_bytes: 1_000_000,
                    max_distinct_paths: 10,
                },
                created_at: now,
                last_used_at: now,
                expires_at: now + 3600,
                requests_used: 0,
                bytes_used: 0,
                distinct_paths: HashSet::new(),
                once_in_flight: false,
                fields: vec![LeaseField {
                    name: "API_TOKEN".into(),
                    env_name: Some("API_TOKEN".into()),
                    placeholder: placeholder.clone(),
                    is_secret: true,
                    kind: 3,
                    value: b"super-secret-upstream-token".to_vec(),
                }],
                ssh_agent: None,
            });
        }

        let upstream_tls = build_upstream_tls_config_with_extra_pem(Some(&upstream_ca.ca_cert_pem));

        // 1. Tier 1 sealed fetch injects secret, scrubs reflected secret from response, preserves both Set-Cookie headers!
        let mut h = HashMap::new();
        h.insert("Authorization".into(), format!("Bearer {placeholder}"));
        let t1 = execute_sealed_fetch(
            &leases,
            &upstream_tls,
            SealedFetchRequest {
                grant_id: "g_tls".into(),
                method: "GET".into(),
                url: format!("https://127.0.0.1:{upstream_port}/v1/data"),
                headers: h,
                header_pairs: None,
                body_b64: None,
                thread_id: None,
                caller_token: None,
                scheduled_task_id: None,
            },
            true,
            None,
        )
        .await
        .unwrap();
        assert_eq!(t1.status, 200);
        assert!(t1.scrubbed);
        let decoded = String::from_utf8(B64_STD.decode(&t1.body_b64).unwrap()).unwrap();
        assert!(!decoded.contains("super-secret-upstream-token"));
        assert!(decoded.contains("authenticated echoed"));
        let cookie_count = t1
            .header_pairs
            .iter()
            .filter(|(k, _)| k == "set-cookie")
            .count();
        assert_eq!(cookie_count, 2, "must preserve multiple Set-Cookie headers");

        let proxy_ca = Arc::new(EphemeralCa::generate().unwrap());
        let proxy_port = start_loopback_proxy(
            Arc::clone(&leases),
            Arc::clone(&proxy_ca),
            Arc::clone(&upstream_tls),
            None,
        )
        .await
        .unwrap();

        // 2a. Tier 2 reverse proxy WITHOUT placeholder (attempting `${API_TOKEN}` hijack) -> 403!
        let mut s = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let bad_rev = format!(
            "GET /__oni_rev/g_tls/127.0.0.1:{upstream_port}/v1/data HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${{API_TOKEN}}\r\n\r\n"
        );
        s.write_all(bad_rev.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        let out_str = String::from_utf8_lossy(&out);
        assert!(out_str.starts_with("HTTP/1.1 403 Forbidden"), "{out_str}");

        // 2b. Tier 2 reverse proxy WITH valid 192-bit placeholder + query on root path -> 200 scrubbed!
        let mut s = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let good_rev = format!(
            "GET /__oni_rev/g_tls/127.0.0.1:{upstream_port}?k=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {placeholder}\r\n\r\n"
        );
        s.write_all(good_rev.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).await.unwrap();
        let out_str = String::from_utf8_lossy(&out);
        assert!(out_str.starts_with("HTTP/1.1 200 OK"), "{out_str}");
        assert!(!out_str.contains("super-secret-upstream-token"));
        assert!(out_str.contains("authenticated echoed"));

        // 3. Tier 3 CONNECT to leased host WITHOUT placeholder -> passthrough STILL scrubs active host secrets!
        let mut s = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        let connect_req = format!(
            "CONNECT 127.0.0.1:{upstream_port} HTTP/1.1\r\nHost: 127.0.0.1:{upstream_port}\r\n\r\n"
        );
        s.write_all(connect_req.as_bytes()).await.unwrap();
        let mut resp_buf = [0u8; 256];
        let n = s.read(&mut resp_buf).await.unwrap();
        assert!(String::from_utf8_lossy(&resp_buf[..n]).contains("200 Connection Established"));

        let proxy_client_tls =
            build_upstream_tls_config_with_extra_pem(Some(&proxy_ca.ca_cert_pem));
        let connector = TlsConnector::from(proxy_client_tls);
        let mut tls_client = connector
            .connect(ServerName::try_from("127.0.0.1".to_string()).unwrap(), s)
            .await
            .unwrap();
        tls_client
            .write_all(b"GET /public HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut pass_out = Vec::new();
        tls_client.read_to_end(&mut pass_out).await.unwrap();
        let pass_str = String::from_utf8_lossy(&pass_out);
        assert!(pass_str.starts_with("HTTP/1.1 200 OK"), "{pass_str}");
        assert!(pass_str.contains("public-unauthenticated-ok"), "{pass_str}");
        assert!(
            !pass_str.contains("super-secret-upstream-token"),
            "passthrough response on leased host must still scrub active secrets!"
        );
    }
}
