#![forbid(unsafe_code)]

//! 3-Tier Zero-Exposure HTTP/TLS Broker Engine:
//! - Tier 1: Host-side Sealed Fetch (`oni.secrets.fetch`, zero CA, zero MITM, webpki-roots only)
//! - Tier 2: Same-port Loopback Reverse-Proxy (`/__oni_rev/<grantId>/<host>/<path>` for Go CLIs/kubectl/git/glab)
//! - Tier 3: SNI-Selective Forward MITM Proxy (ephemeral RAM-only ECDSA CA, full HTTP/1.1 parse &
//!   re-serialize with fresh upstream conn per injected request, header-only + Basic Auth substitution,
//!   body/query placeholder exfil blocker, decompression-aware multi-encoding scrubber).

use std::collections::HashMap;
use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Uri};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1 as hyper_client_h1;
use hyper_util::rt::TokioIo;
use rcgen::{BasicConstraints, CertificateParams, DistinguishedName, IsCa, Issuer, KeyPair, SanType};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use url::Url;

use crate::{
    BrokerError,
    leases::{LeaseManager, PLACEHOLDER_PREFIX, now_unix_secs},
    policy::{
        HttpPolicyRequest, PolicyVerdict, evaluate_http_request_with_body,
        validate_git_receive_pack,
    },
    scrubber::{SecretScrubber, decode_content_encoding},
};

const MAX_REDIRECTS: usize = 5;
const MAX_HTTP_REQ_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedFetchRequest {
    pub grant_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body_b64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedFetchResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_b64: String,
    pub scrubbed: bool,
}

/// Build a `rustls::ClientConfig` pinned strictly to `webpki-roots` (ignoring OS store & env proxies).
#[allow(deprecated)]
pub fn build_upstream_tls_config() -> Arc<rustls::ClientConfig> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("safe TLS versions")
        .with_root_certificates(root_store)
        .with_no_client_auth();
    Arc::new(cfg)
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
        dn.push(rcgen::DnType::CommonName, "Onicode Ephemeral Secret Proxy CA");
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
    pub fn mint_leaf_server_config(&self, host: &str) -> Result<Arc<rustls::ServerConfig>, BrokerError> {
        let mut params = CertificateParams::new(vec![host.to_string()])
            .map_err(|e| BrokerError::Crypto(e.to_string()))?;
        params.subject_alt_names = vec![SanType::DnsName(
            host.try_into()
                .map_err(|e: rcgen::Error| BrokerError::Crypto(e.to_string()))?,
        )];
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
        // Negotiate HTTP/1.1 on loopback MITM side for strict re-serialization simplicity.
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
        return Err(BrokerError::PolicyDenied("incomplete HTTP/1.1 headers".into()));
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
        // Reject obs-fold (CR/LF inside header value)
        if h.value.contains(&b'\r') || h.value.contains(&b'\n') {
            return Err(BrokerError::PolicyDenied("obs-fold header injection denied".into()));
        }
    }
    if host_count > 1 {
        return Err(BrokerError::PolicyDenied("duplicate Host header denied".into()));
    }
    if cl_count > 1 {
        return Err(BrokerError::PolicyDenied("duplicate Content-Length denied".into()));
    }
    if cl_count > 0 && te_count > 0 {
        return Err(BrokerError::PolicyDenied(
            "simultaneous Content-Length and Transfer-Encoding denied (CL/TE smuggling)".into(),
        ));
    }
    Ok(())
}

/// Replace placeholders ONLY inside HTTP headers (supporting both direct header values
/// and `Basic <base64(user:placeholder)>` transform-aware auth!).
/// Also verifies NO placeholder appears in `url_path_query` or `body` (defeats Allowed-Host Reflection!).
pub fn inject_headers_strict(
    headers: &HashMap<String, String>,
    url_path_query: &str,
    body: &[u8],
    secret_map: &[(String, Vec<u8>)], // (placeholder, raw_secret)
) -> Result<HeaderMap, BrokerError> {
    // 1. Block Allowed-Host Reflection: placeholder must NEVER appear in URL path/query or raw body bytes.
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

    // 2. Substitute placeholders in HTTP headers (direct, `${FIELD}` template, and Basic base64).
    let mut out = HeaderMap::new();
    for (k, v) in headers {
        let lower_k = k.to_ascii_lowercase();
        // Deny HTTP method-override headers outright (prevents bypassing method allowlists & unattended DELETE ban).
        if matches!(
            lower_k.as_str(),
            "x-http-method-override" | "x-http-method" | "x-method-override"
        ) {
            return Err(BrokerError::PolicyDenied(format!(
                "method override header '{k}' is forbidden"
            )));
        }
        // Strip hop-by-hop & framing headers so hyper sets exact Content-Length without CL+TE smuggling.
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
        ) {
            continue;
        }
        let mut resolved = v.clone();
        if lower_k == "authorization"
            && let Some(b64_part) = resolved.strip_prefix("Basic ").or_else(|| resolved.strip_prefix("basic "))
            && let Ok(decoded_bytes) = B64_STD.decode(b64_part.trim())
            && let Ok(mut decoded_str) = String::from_utf8(decoded_bytes)
            && (decoded_str.contains(PLACEHOLDER_PREFIX) || decoded_str.contains("${"))
        {
            for (ph, sec) in secret_map {
                if decoded_str.contains(ph) {
                    let sec_str = std::str::from_utf8(sec)
                        .map_err(|_| BrokerError::Crypto("non-utf8 secret in Basic header".into()))?;
                    decoded_str = decoded_str.replace(ph, sec_str);
                }
            }
            resolved = format!("Basic {}", B64_STD.encode(decoded_str.as_bytes()));
        } else if resolved.contains(PLACEHOLDER_PREFIX) || resolved.contains("${") {
            for (ph, sec) in secret_map {
                if resolved.contains(ph) {
                    let sec_str = std::str::from_utf8(sec)
                        .map_err(|_| BrokerError::Crypto("non-utf8 secret in header".into()))?;
                    resolved = resolved.replace(ph, sec_str);
                }
            }
        }
        // If an unrecognized placeholder remains, fail closed!
        if resolved.contains(PLACEHOLDER_PREFIX) {
            return Err(BrokerError::PolicyDenied(
                "unresolved or unauthorized secret placeholder in header".into(),
            ));
        }

        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| BrokerError::InvalidRequest(format!("bad header name {k}: {e}")))?;
        let val = HeaderValue::from_str(&resolved)
            .map_err(|e| BrokerError::InvalidRequest(format!("bad header value: {e}")))?;
        out.insert(name, val);
    }
    out.insert(
        http::header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    Ok(out)
}

/// Tier 1: Execute a Sealed HTTPS Fetch directly from `_onicode-broker` with hop-by-hop redirect
/// allowlist verification, fresh upstream connection, budget charging, and multi-encoding scrubbing.
pub async fn execute_sealed_fetch(
    leases: &Arc<Mutex<LeaseManager>>,
    tls_config: &Arc<rustls::ClientConfig>,
    req: SealedFetchRequest,
    allow_dollar_templates: bool,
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
    let mut current_headers = req.headers.clone();

    for _hop in 0..=MAX_REDIRECTS {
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

        // Check lease, policy, git receive-pack guard, extract secret bytes in RAM, then charge usage
        // (charging last ensures single-use `mode == 0` leases deliver their 1 request then vanish immediately).
        let (secret_map, raw_secrets) = {
            let mut mgr = leases.lock().await;
            let now = now_unix_secs();
            mgr.sweep_expired(now);
            let lease = mgr
                .leases
                .get(&req.grant_id)
                .ok_or_else(|| BrokerError::LeaseExpired("lease expired".into()))?;

            if let PolicyVerdict::Deny(reason) = evaluate_http_request_with_body(
                &lease.routes,
                &HttpPolicyRequest {
                    host: &host,
                    port,
                    method: &current_method,
                    path: current_url.path(),
                    query: current_url.query(),
                    body: Some(&body_bytes),
                    unattended: lease.unattended,
                },
            ) {
                return Err(BrokerError::PolicyDenied(reason));
            }

            let canonical_path = crate::policy::canonicalize_path(current_url.path())
                .map_err(BrokerError::PolicyDenied)?;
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

            let mut pairs = Vec::new();
            let mut raws = Vec::new();
            for f in &lease.fields {
                if !f.is_secret {
                    continue;
                }
                let val = if let Some(ref pass_id) = lease.pass_id {
                    mgr.open_under_pass(pass_id, &f.value)?.to_vec()
                } else {
                    f.value.clone()
                };
                raws.push(val.clone());
                pairs.push((f.placeholder.clone(), val.clone()));
                if allow_dollar_templates {
                    pairs.push((format!("${{{}}}", f.name), val));
                }
            }
            mgr.charge_lease_usage(&req.grant_id, current_url.path(), body_bytes.len() as u64, now)?;
            (pairs, raws)
        };

        let injected_headers =
            inject_headers_strict(&current_headers, &path_and_query, &body_bytes, &secret_map)?;

        // Fresh upstream TCP + TLS connection per request (defeats connection-reuse smuggling B1).
        let tcp = TcpStream::connect((host.as_str(), port))
            .await
            .map_err(|e| BrokerError::Upstream(format!("connect {host}:{port}: {e}")))?;
        let server_name = ServerName::try_from(host.clone())
            .map_err(|_| BrokerError::InvalidRequest(format!("invalid TLS SNI host {host}")))?;
        let connector = TlsConnector::from(Arc::clone(tls_config));
        let tls = connector
            .connect(server_name, tcp)
            .await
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

        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(
                http::header::HOST,
                if port == 443 {
                    host.clone()
                } else {
                    format!("{host}:{port}")
                },
            );
        for (k, v) in injected_headers.iter() {
            builder = builder.header(k, v);
        }
        let http_req = builder
            .body(Full::new(Bytes::from(body_bytes.clone())))
            .map_err(|e| BrokerError::InvalidRequest(e.to_string()))?;

        let resp = sender
            .send_request(http_req)
            .await
            .map_err(|e| BrokerError::Upstream(format!("upstream request failed: {e}")))?;
        let status = resp.status().as_u16();
        let resp_headers = resp.headers().clone();

        // Handle 3xx redirect manually: re-check policy on next hop, clear body on GET downgrade,
        // and strip ALL auth/placeholder headers on cross-origin redirect!
        if matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(loc) = resp_headers.get(http::header::LOCATION).and_then(|v| v.to_str().ok())
        {
            let next_url = current_url
                .join(loc)
                .map_err(|e| BrokerError::Upstream(format!("bad redirect url: {e}")))?;
            if next_url.host_str() != current_url.host_str()
                || next_url.port_or_known_default() != current_url.port_or_known_default()
            {
                current_headers.retain(|k, v| {
                    let l = k.to_ascii_lowercase();
                    !matches!(
                        l.as_str(),
                        "authorization"
                            | "proxy-authorization"
                            | "private-token"
                            | "x-auth-key"
                            | "api-key"
                            | "x-api-key"
                            | "cookie"
                    ) && !v.contains(PLACEHOLDER_PREFIX)
                        && !v.contains("${")
                });
            }
            if status == 303 || ((status == 301 || status == 302) && current_method.eq_ignore_ascii_case("POST")) {
                current_method = "GET".into();
                body_bytes.clear();
            }
            current_url = next_url;
            continue;
        }

        // Bounded response collection (max 16 MiB) + charge against lease byte budget.
        const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
        if let Some(cl) = resp_headers
            .get(http::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<usize>().ok())
            && cl > MAX_RESPONSE_BYTES
        {
            return Err(BrokerError::Upstream(format!(
                "upstream response Content-Length {cl} exceeds {MAX_RESPONSE_BYTES} byte cap"
            )));
        }
        let raw_body = http_body_util::Limited::new(resp.into_body(), MAX_RESPONSE_BYTES)
            .collect()
            .await
            .map_err(|e| BrokerError::Upstream(format!("read response body (cap {MAX_RESPONSE_BYTES}B): {e}")))?
            .to_bytes();
        {
            let mut mgr = leases.lock().await;
            mgr.charge_response_bytes(&req.grant_id, raw_body.len() as u64)?;
        }

        let encoding = resp_headers
            .get(http::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok());
        let decoded_body = decode_content_encoding(encoding, &raw_body)
            .map_err(|e| BrokerError::Upstream(format!("decode response: {e}")))?;

        let secret_slices: Vec<&[u8]> = raw_secrets.iter().map(|v| v.as_slice()).collect();
        let scrubber = SecretScrubber::new(&secret_slices);
        let scrubbed_flag = scrubber.contains_secret(&decoded_body);
        let clean_body = scrubber.scrub(&decoded_body);

        let mut out_headers = HashMap::new();
        for (k, v) in resp_headers.iter() {
            let ks = k.as_str().to_ascii_lowercase();
            if ks == "content-encoding" || ks == "content-length" || ks == "transfer-encoding" {
                continue;
            }
            if let Ok(vs) = v.to_str() {
                let clean_v = String::from_utf8_lossy(&scrubber.scrub(vs.as_bytes())).into_owned();
                out_headers.insert(ks, clean_v);
            }
        }
        out_headers.insert("content-length".into(), clean_body.len().to_string());

        return Ok(SealedFetchResponse {
            status,
            headers: out_headers,
            body_b64: B64_STD.encode(&clean_body),
            scrubbed: scrubbed_flag,
        });
    }

    Err(BrokerError::Upstream("too many redirects".into()))
}

/// Start the loopback SNI-Selective Forward MITM + Reverse-Proxy listener on `127.0.0.1:0`.
/// Returns the bound port.
pub async fn start_loopback_proxy(
    leases: Arc<Mutex<LeaseManager>>,
    ca: Arc<EphemeralCa>,
    tls_config: Arc<rustls::ClientConfig>,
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
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let leases = Arc::clone(&leases);
            let ca = Arc::clone(&ca);
            let tls_config = Arc::clone(&tls_config);
            tokio::spawn(async move {
                let _ = handle_proxy_conn(stream, leases, ca, tls_config).await;
            });
        }
    });

    Ok(port)
}

const MAX_PROXY_HEADER_BYTES: usize = 64 * 1024;
const MAX_PROXY_BODY_BYTES: usize = 8 * 1024 * 1024;

fn is_forbidden_ipv4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.octets()[0] == 0 // RFC 1122 0.0.0.0/8
        || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64) // CGNAT / tailnet 100.64.0.0/10
}

fn is_forbidden_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        std::net::IpAddr::V6(v6) => {
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
            {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ipv4(mapped);
            }
            if let Some(compat) = v6.to_ipv4() {
                return is_forbidden_ipv4(compat);
            }
            false
        }
    }
}

fn is_forbidden_passthrough_host(host: &str) -> bool {
    let h = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if h.is_empty() || h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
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
            return Err(BrokerError::InvalidRequest("chunked request body exceeds cap".into()));
        }
        if raw.len() < pos + chunk_len + 2 {
            return Ok(None);
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        if &raw[pos + chunk_len..pos + chunk_len + 2] != b"\r\n" {
            return Err(BrokerError::InvalidRequest("malformed chunk terminator".into()));
        }
        pos += chunk_len + 2;
    }
}

/// Reads a complete HTTP/1.1 request (headers up to 64 KiB + full CL or chunked body up to 8 MiB).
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
            return Err(BrokerError::InvalidRequest("HTTP headers exceed 64 KiB cap".into()));
        }
        let n = stream
            .read(&mut tmp)
            .await
            .map_err(|e| BrokerError::Upstream(e.to_string()))?;
        if n == 0 {
            return Err(BrokerError::InvalidRequest("unexpected EOF reading HTTP headers".into()));
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    validate_http1_request_anti_smuggling(&buf[..header_end])?;

    let mut hdrs = [httparse::EMPTY_HEADER; 128];
    let mut parsed = httparse::Request::new(&mut hdrs);
    match parsed.parse(&buf[..header_end]) {
        Ok(httparse::Status::Complete(_)) => {}
        _ => return Err(BrokerError::InvalidRequest("incomplete HTTP request headers".into())),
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
                return Err(BrokerError::InvalidRequest("request Content-Length exceeds cap".into()));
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
                return Err(BrokerError::InvalidRequest("chunked body exceeds cap".into()));
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            if n == 0 {
                return Err(BrokerError::InvalidRequest("unexpected EOF in chunked body".into()));
            }
            raw_body.extend_from_slice(&tmp[..n]);
        }
    }

    if let Some(cl) = content_length {
        while raw_body.len() < cl {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            if n == 0 {
                return Err(BrokerError::InvalidRequest("unexpected EOF reading body".into()));
            }
            raw_body.extend_from_slice(&tmp[..n]);
        }
        raw_body.truncate(cl);
    }

    Ok((header_bytes, raw_body))
}

fn find_grant_by_placeholder(mgr: &LeaseManager, headers: &HashMap<String, String>) -> Option<String> {
    for val in headers.values() {
        // Direct placeholder in header
        for (ph, (grant_id, _)) in &mgr.placeholder_index {
            if val.contains(ph) {
                return Some(grant_id.clone());
            }
        }
        // Basic auth base64-encoded placeholder
        if let Some(b64_part) = val.strip_prefix("Basic ").or_else(|| val.strip_prefix("basic "))
            && let Ok(decoded_bytes) = B64_STD.decode(b64_part.trim())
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

async fn handle_proxy_conn(
    mut stream: TcpStream,
    leases: Arc<Mutex<LeaseManager>>,
    ca: Arc<EphemeralCa>,
    tls_config: Arc<rustls::ClientConfig>,
) -> Result<(), BrokerError> {
    let mut buf = vec![0u8; 8192];
    let n = stream
        .read(&mut buf)
        .await
        .map_err(|e| BrokerError::Upstream(e.to_string()))?;
    if n == 0 {
        return Ok(());
    }
    buf.truncate(n);
    let head = String::from_utf8_lossy(&buf);
    let first_line = head.lines().next().unwrap_or("");
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }

    // Tier 3: CONNECT host:port (SNI-Selective MITM vs public-only raw pass-through!)
    if parts[0].eq_ignore_ascii_case("CONNECT") {
        let authority = parts[1];
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse::<u16>().unwrap_or(443)),
            None => (authority.to_string(), 443),
        };
        let norm_host = host.trim_end_matches('.').to_ascii_lowercase();

        // Sweep expired leases first and check whether ANY active lease grants this host.
        let fallback_grant: Option<String> = {
            let mut mgr = leases.lock().await;
            mgr.sweep_expired(now_unix_secs());
            mgr.leases
                .values()
                .find(|l| l.routes.iter().any(|r| r.host.to_ascii_lowercase() == norm_host && r.port == port))
                .map(|l| l.grant_id.clone())
        };

        if fallback_grant.is_none() && (port != 443 || is_forbidden_passthrough_host(&norm_host)) {
            let _ = stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }

        if let Some(default_grant_id) = fallback_grant {
            stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            // Terminate TLS with freshly minted ECDSA leaf cert, read full HTTP/1.1 request + body.
            let leaf_cfg = ca.mint_leaf_server_config(&norm_host)?;
            let acceptor = TlsAcceptor::from(leaf_cfg);
            let mut tls_stream = acceptor
                .accept(stream)
                .await
                .map_err(|e| BrokerError::Upstream(format!("mitm tls accept: {e}")))?;

            let (header_bytes, body) = match read_full_http1_request(&mut tls_stream, Vec::new()).await {
                Ok(req) => req,
                Err(e) => {
                    let err_resp = format!(
                        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{{\"onicode\":\"policy_denied\",\"detail\":\"{e}\"}}"
                    );
                    let _ = tls_stream.write_all(err_resp.as_bytes()).await;
                    return Ok(());
                }
            };

            let mut hdrs = [httparse::EMPTY_HEADER; 128];
            let mut parsed = httparse::Request::new(&mut hdrs);
            if !matches!(parsed.parse(&header_bytes), Ok(httparse::Status::Complete(_))) {
                return Ok(());
            }
            let method = parsed.method.unwrap_or("GET").to_string();
            let path = parsed.path.unwrap_or("/").to_string();
            let mut header_map = HashMap::new();
            for h in parsed.headers.iter() {
                if let Ok(vs) = std::str::from_utf8(h.value) {
                    header_map.insert(h.name.to_string(), vs.to_string());
                }
            }

            // Require a 192-bit opaque placeholder (`oni_sec_v1_*`) on the loopback proxy so an
            // unauthenticated local caller cannot guess `${FIELD_NAME}` or use a fallback lease.
            let matched_grant_id = {
                let mgr = leases.lock().await;
                find_grant_by_placeholder(&mgr, &header_map)
            };
            let Some(grant_id) = matched_grant_id else {
                let body = serde_json::json!({
                    "onicode": "missing_secret_placeholder",
                    "host": norm_host,
                    "detail": "loopback CONNECT proxy requires a valid oni_sec_v1_* placeholder in request headers"
                })
                .to_string();
                let wire = format!(
                    "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = tls_stream.write_all(wire.as_bytes()).await;
                let _ = tls_stream.flush().await;
                let _ = tls_stream.shutdown().await;
                return Ok(());
            };
            let _ = default_grant_id;

            let full_url = format!("https://{norm_host}:{port}{path}");
            match execute_sealed_fetch(
                &leases,
                &tls_config,
                SealedFetchRequest {
                    grant_id,
                    method,
                    url: full_url,
                    headers: header_map,
                    body_b64: if body.is_empty() {
                        None
                    } else {
                        Some(B64_STD.encode(&body))
                    },
                },
                false,
            )
            .await
            {
                Ok(resp) => {
                    let body_raw = B64_STD.decode(&resp.body_b64).unwrap_or_default();
                    let mut wire = format!("HTTP/1.1 {} OK\r\nConnection: close\r\n", resp.status);
                    for (k, v) in resp.headers {
                        wire.push_str(&format!("{k}: {v}\r\n"));
                    }
                    wire.push_str("\r\n");
                    let _ = tls_stream.write_all(wire.as_bytes()).await;
                    let _ = tls_stream.write_all(&body_raw).await;
                    let _ = tls_stream.flush().await;
                    let _ = tls_stream.shutdown().await;
                }
                Err(err) => {
                    let body = serde_json::json!({
                        "onicode": "host_not_granted",
                        "host": norm_host,
                        "detail": err.to_string()
                    })
                    .to_string();
                    let wire = format!(
                        "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = tls_stream.write_all(wire.as_bytes()).await;
                    let _ = tls_stream.flush().await;
                    let _ = tls_stream.shutdown().await;
                }
            }
        } else {
            // Public port-443 non-granted host -> resolve DNS, validate EVERY resolved IP is public,
            // and connect directly to the pinned validated SocketAddr (defeats DNS-to-private & rebinding).
            let lookup_host = norm_host.trim_matches(|c| c == '[' || c == ']');
            let resolved: Vec<std::net::SocketAddr> = match tokio::net::lookup_host((lookup_host, port)).await {
                Ok(addrs) => addrs.collect(),
                Err(_) => {
                    let _ = stream
                        .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                        .await;
                    return Ok(());
                }
            };
            if resolved.is_empty() || resolved.iter().any(|a| is_forbidden_ip(a.ip())) {
                let _ = stream
                    .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                    .await;
                return Ok(());
            }
            let mut upstream = TcpStream::connect(resolved[0])
                .await
                .map_err(|e| BrokerError::Upstream(format!("passthrough connect: {e}")))?;
            stream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .map_err(|e| BrokerError::Upstream(e.to_string()))?;
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        }
        return Ok(());
    }

    // Tier 2: Same-port Loopback Reverse-Proxy (`/__oni_rev/<grantId>/<host>/<path>`)
    if parts[1].starts_with("/__oni_rev/") {
        let (header_bytes, body) = match read_full_http1_request(&mut stream, buf).await {
            Ok(req) => req,
            Err(e) => {
                let wire = format!(
                    "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n{{\"error\":\"{e}\"}}"
                );
                let _ = stream.write_all(wire.as_bytes()).await;
                return Ok(());
            }
        };
        let mut hdrs = [httparse::EMPTY_HEADER; 128];
        let mut parsed = httparse::Request::new(&mut hdrs);
        if !matches!(parsed.parse(&header_bytes), Ok(httparse::Status::Complete(_))) {
            return Ok(());
        }
        let req_method = parsed.method.unwrap_or("GET").to_string();
        let req_path = parsed.path.unwrap_or("");
        let Some(rest) = req_path.strip_prefix("/__oni_rev/") else {
            return Ok(());
        };
        let mut segs = rest.splitn(3, '/');
        let (Some(grant_id), Some(target_host)) = (segs.next(), segs.next()) else {
            return Ok(());
        };
        let target_path = format!("/{}", segs.next().unwrap_or(""));
        let mut header_map = HashMap::new();
        for h in parsed.headers.iter() {
            if let Ok(vs) = std::str::from_utf8(h.value) {
                header_map.insert(h.name.to_string(), vs.to_string());
            }
        }
        let full_url = format!("https://{target_host}{target_path}");
        match execute_sealed_fetch(
            &leases,
            &tls_config,
            SealedFetchRequest {
                grant_id: grant_id.to_string(),
                method: req_method,
                url: full_url,
                headers: header_map,
                body_b64: if body.is_empty() {
                    None
                } else {
                    Some(B64_STD.encode(&body))
                },
            },
            true,
        )
        .await
        {
            Ok(resp) => {
                let body_raw = B64_STD.decode(&resp.body_b64).unwrap_or_default();
                let mut wire = format!("HTTP/1.1 {} OK\r\nConnection: close\r\n", resp.status);
                for (k, v) in resp.headers {
                    wire.push_str(&format!("{k}: {v}\r\n"));
                }
                wire.push_str("\r\n");
                let _ = stream.write_all(wire.as_bytes()).await;
                let _ = stream.write_all(&body_raw).await;
            }
            Err(err) => {
                let body = serde_json::json!({
                    "onicode": "policy_denied",
                    "host": target_host,
                    "detail": err.to_string()
                })
                .to_string();
                let wire = format!(
                    "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(wire.as_bytes()).await;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn header_only_injection_blocks_body_and_url_reflection_and_handles_basic_auth() {
        let ph = format!("{PLACEHOLDER_PREFIX}abc123def456");
        let secrets = vec![(ph.clone(), b"REAL_API_TOKEN".to_vec())];

        // Allowed header injection
        let mut h = HashMap::new();
        h.insert("PRIVATE-TOKEN".into(), ph.clone());
        let out = inject_headers_strict(&h, "/api/v4/projects", b"{}", &secrets).unwrap();
        assert_eq!(out.get("private-token").unwrap(), "REAL_API_TOKEN");

        // Transform-aware Basic Auth injection (OpenProject: apikey:<placeholder>)
        let mut hb = HashMap::new();
        hb.insert(
            "Authorization".into(),
            format!("Basic {}", B64_STD.encode(format!("apikey:{ph}"))),
        );
        let out_b = inject_headers_strict(&hb, "/api/v3/projects", b"", &secrets).unwrap();
        let expected_basic = format!("Basic {}", B64_STD.encode("apikey:REAL_API_TOKEN"));
        assert_eq!(out_b.get("authorization").unwrap(), expected_basic.as_str());

        // Allowed-Host Reflection in body -> BLOCKED!
        let body = format!("{{\"description\":\"leak {ph}\"}}");
        assert!(inject_headers_strict(&h, "/api/v4/issues", body.as_bytes(), &secrets).is_err());

        // Placeholder in URL query -> BLOCKED!
        let q = format!("/api/v4/projects?token={ph}");
        assert!(inject_headers_strict(&h, &q, b"", &secrets).is_err());

        // HTTP method-override headers -> BLOCKED!
        let mut h_ovr = HashMap::new();
        h_ovr.insert("X-HTTP-Method-Override".into(), "DELETE".into());
        assert!(inject_headers_strict(&h_ovr, "/api/v4/projects/1", b"", &secrets).is_err());
    }

    #[test]
    #[allow(deprecated)]
    fn ephemeral_ca_mints_leaf_cert_in_ram() {
        let ca = EphemeralCa::generate().unwrap();
        assert!(ca.ca_cert_pem.contains("BEGIN CERTIFICATE"));
        let server_cfg = ca.mint_leaf_server_config("api.cloudflare.com").unwrap();

        // Parse the published PEM CA bundle into a rustls RootCertStore and verify
        // an in-memory TLS handshake succeeds for the minted host and fails on SNI mismatch.
        let ca_b64: String = ca
            .ca_cert_pem
            .lines()
            .filter(|l| !l.starts_with("-----"))
            .collect();
        let ca_der = rustls::pki_types::CertificateDer::from(B64_STD.decode(ca_b64).unwrap());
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

        assert!(
            drive_handshake("api.cloudflare.com").is_ok(),
            "minted leaf cert must validate against published ephemeral CA PEM"
        );
        assert!(
            drive_handshake("evil.example.com").is_err(),
            "minted leaf cert must reject mismatched SNI"
        );
    }

    #[test]
    fn passthrough_ssrf_guard_blocks_ipv4_mapped_ipv6_and_private_ranges() {
        for forbidden in [
            "localhost",
            "foo.localhost",
            "printer.local",
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.1",
            "100.64.0.1",
            "::1",
            "[::1]",
            "::ffff:127.0.0.1",
            "[::ffff:127.0.0.1]",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.5",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(
                is_forbidden_passthrough_host(forbidden),
                "expected forbidden passthrough host: {forbidden}"
            );
        }
        assert!(!is_forbidden_passthrough_host("1.1.1.1"));
        assert!(!is_forbidden_passthrough_host("registry.npmjs.org"));
    }
}
