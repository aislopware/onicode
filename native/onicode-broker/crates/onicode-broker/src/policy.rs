#![forbid(unsafe_code)]

//! Strict host, method, path-glob allowlist engine, credential-minting hard denylist,
//! and Git receive-pack pkt-line validator.

use oni_proto::types::RouteRule;
use url::Url;

/// Endpoints that mint derivative credentials, escalate privileges, or access secret vaults.
/// ALWAYS denied regardless of lease allowlist (defeats Red-Team B2 derivative-secret exfil).
/// Matched against both root-relative paths AND relative-root prefixes (e.g. `/gitlab/api/v4/...`).
const CREDENTIAL_MINTING_DENY_PATTERNS: &[(&str, &str)] = &[
    // GitLab token / rotation / deploy key minting
    ("POST", "/api/v4/user/personal_access_tokens"),
    ("POST", "/api/v4/users/*/personal_access_tokens"),
    ("POST", "/api/v4/personal_access_tokens/*/rotate"),
    ("POST", "/api/v4/projects/*/access_tokens"),
    ("POST", "/api/v4/projects/*/access_tokens/*/rotate"),
    ("POST", "/api/v4/projects/*/deploy_tokens"),
    ("POST", "/api/v4/projects/*/deploy_keys"),
    ("POST", "/api/v4/groups/*/access_tokens"),
    ("POST", "/api/v4/groups/*/access_tokens/*/rotate"),
    ("POST", "/api/v4/user/keys"),
    // GitHub token / SSH key / Actions secrets
    ("POST", "/authorizations"),
    ("POST", "/user/keys"),
    ("POST", "/repos/*/*/keys"),
    ("PUT", "/repos/*/*/actions/secrets/*"),
    ("POST", "/app/installations/*/access_tokens"),
    // Cloudflare token minting & secret rotation / roll
    ("POST", "/client/v4/user/tokens"),
    ("PUT", "/client/v4/user/tokens/*/value"),
    ("POST", "/client/v4/accounts/*/tokens"),
    ("PUT", "/client/v4/accounts/*/tokens/*/value"),
    ("POST", "/client/v4/accounts/*/members"),
    // AWS IAM / STS
    ("POST", "/"), // guarded additionally by query/body action check for IAM/STS
    // npm / Sentry / Atlassian / Bitwarden
    ("POST", "/-/npm/v1/tokens"),
    ("POST", "/api/0/api-tokens"),
    ("POST", "/identity/connect/token"),
    ("GET", "/api/sync"),
];

const DESTRUCTIVE_UNATTENDED_METHODS: &[&str] = &["DELETE"];

/// Validate an environment variable name before returning it in `lease.env` or setting it in `oni-secret`.
/// Blocks RCE / proxy / CA / loader hijack variables (`NODE_OPTIONS`, `DYLD_*`, `GIT_SSH_COMMAND`, etc.).
pub fn validate_env_var_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || !name.bytes().enumerate().all(|(i, b)| {
            (i == 0 && (b.is_ascii_alphabetic() || b == b'_'))
                || (i > 0 && (b.is_ascii_alphanumeric() || b == b'_'))
        })
    {
        return Err(format!("invalid env var syntax: {name}"));
    }
    let up = name.to_ascii_uppercase();
    const BLOCKED_EXACT: &[&str] = &[
        "PATH",
        "HOME",
        "SHELL",
        "USER",
        "TMPDIR",
        "IFS",
        "ENV",
        "BASH_ENV",
        "ZDOTDIR",
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "GIT_SSH_COMMAND",
        "GIT_ASKPASS",
        "GIT_EXEC_PATH",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "SSH_AUTH_SOCK",
        "KUBECONFIG",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "AWS_CA_BUNDLE",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "PYTHONSTARTUP",
        "PYTHONPATH",
        "RUBYOPT",
        "PERL5OPT",
        "JAVA_TOOL_OPTIONS",
    ];
    if BLOCKED_EXACT.contains(&up.as_str())
        || up.starts_with("DYLD_")
        || up.starts_with("LD_")
        || up.starts_with("BASH_FUNC_")
        || up.starts_with("ONICODE_")
    {
        return Err(format!("forbidden dangerous env var name: {name}"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyVerdict {
    Allow,
    Deny(String),
}

/// Normalize a hostname to lowercase punycode (via `url::Host::parse`), rejecting wildcards
/// and IP literals unless explicitly pinned.
pub fn normalize_host(raw: &str, allow_ip: bool) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed.contains('*') {
        return Err(format!("invalid or wildcard host: {raw}"));
    }
    let parsed = Url::parse(&format!("https://{trimmed}")).map_err(|e| e.to_string())?;
    match parsed.host() {
        Some(url::Host::Domain(d)) => {
            let norm = d.trim_end_matches('.').to_ascii_lowercase();
            if norm.is_empty() || norm == "localhost" {
                return Err(format!("forbidden host: {raw}"));
            }
            Ok(norm)
        }
        Some(url::Host::Ipv4(ip)) if allow_ip => Ok(ip.to_string()),
        Some(url::Host::Ipv6(ip)) if allow_ip => Ok(ip.to_string()),
        _ => Err(format!("unpinned IP literal or invalid host: {raw}")),
    }
}

/// Canonicalize a request path before denylist & allowlist matching:
/// - Rejects percent-encoded slashes (`%2f`), backslashes (`%5c`), NULs (`%00`), and `..` segments.
/// - Percent-decodes unreserved ASCII bytes so `personal%5faccess%5ftokens` cannot evade denylists.
/// - Collapses repeated `//` and trims trailing `/` (except root `/`).
pub fn canonicalize_path(raw: &str) -> Result<String, String> {
    let path_only = raw.split('?').next().unwrap_or(raw);
    let bytes = path_only.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("malformed percent-encoding in path".into());
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| "non-utf8 percent escape".to_string())?;
            let val = u8::from_str_radix(hex, 16)
                .map_err(|_| "invalid hex in percent escape".to_string())?;
            if val == 0 || val == b'/' || val == b'\\' {
                return Err("forbidden percent-encoded delimiter in path".into());
            }
            decoded.push(val);
            i += 3;
        } else if bytes[i] == 0 || bytes[i] == b'\\' {
            return Err("forbidden byte in path".into());
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    let decoded_str = String::from_utf8(decoded).map_err(|_| "non-utf8 path".to_string())?;
    let mut segments: Vec<&str> = Vec::new();
    for raw_seg in decoded_str.split('/') {
        // Strip matrix/path parameters (`;...`, e.g. `/personal_access_tokens;foo=1`) so
        // reverse proxies / servlet containers cannot route around path denylists.
        let seg = raw_seg.split(';').next().unwrap_or(raw_seg);
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("path traversal segment '..' forbidden".into());
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        Ok("/".into())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

/// Simple deterministic glob matching (`*` matches any segment chars except `/`, `**` matches anything).
pub fn path_glob_matches(pattern: &str, path: &str) -> bool {
    let clean_path = path.split('?').next().unwrap_or(path);
    let trimmed_pat = if pattern.len() > 1 {
        pattern.trim_end_matches('/')
    } else {
        pattern
    };
    let trimmed_path = if clean_path.len() > 1 {
        clean_path.trim_end_matches('/')
    } else {
        clean_path
    };
    glob_rec(trimmed_pat.as_bytes(), trimmed_path.as_bytes())
}

fn glob_rec(pat: &[u8], txt: &[u8]) -> bool {
    match (pat.first(), txt.first()) {
        (None, None) => true,
        (Some(b'*'), _) => {
            if pat.get(1) == Some(&b'*') {
                // `**` matches zero or more of any byte
                glob_rec(&pat[2..], txt) || (!txt.is_empty() && glob_rec(pat, &txt[1..]))
            } else {
                // `*` matches zero or more non-`/` bytes
                glob_rec(&pat[1..], txt)
                    || (!txt.is_empty() && txt[0] != b'/' && glob_rec(pat, &txt[1..]))
            }
        }
        (Some(p), Some(t)) if p == t => glob_rec(&pat[1..], &txt[1..]),
        _ => false,
    }
}

fn percent_decode_form(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Some(val) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|s| u8::from_str_radix(s, 16).ok())
        {
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_format_extension(path: &str) -> String {
    let Some(slash) = path.rfind('/') else {
        return path.to_string();
    };
    let last = &path[slash + 1..];
    if let Some(dot) = last.rfind('.')
        && dot > 0
    {
        return format!("{}{}", &path[..=slash], &last[..dot]);
    }
    path.to_string()
}

fn has_method_override_param(haystack: &str) -> bool {
    let check = |s: &str| {
        s.split('&').any(|pair| {
            let key = pair.split('=').next().unwrap_or("").trim();
            key.eq_ignore_ascii_case("_method")
        })
    };
    if check(haystack) {
        return true;
    }
    let decoded = percent_decode_form(haystack);
    check(&decoded)
}

fn has_credential_minting_aws_action(haystack: &str) -> bool {
    let check = |s: &str| {
        let hl = s.to_ascii_lowercase();
        hl.contains("createaccesskey")
            || hl.contains("updateaccesskey")
            || hl.contains("assumerole")
            || hl.contains("getsessiontoken")
            || hl.contains("getfederationtoken")
            || hl.contains("createloginprofile")
            || hl.contains("createservice")
    };
    if check(haystack) {
        return true;
    }
    let decoded = percent_decode_form(haystack);
    check(&decoded)
}

fn has_credential_minting_graphql(body: &[u8]) -> bool {
    let Ok(s) = std::str::from_utf8(body) else {
        return false;
    };
    let lower = s.to_ascii_lowercase();
    if !lower.contains("mutation") {
        return false;
    }
    const BLOCKED_MUTATIONS: &[&str] = &[
        "personalaccesstoken",
        "createaccesstoken",
        "createtoken",
        "rotatetoken",
        "createdeploykey",
        "createsshkey",
        "addsshkey",
        "createapikey",
        "rotateapikey",
        "impersonationtoken",
    ];
    BLOCKED_MUTATIONS.iter().any(|m| lower.contains(m))
}

fn matches_deny_pattern_with_prefix(deny_pattern: &str, path: &str) -> bool {
    if path_glob_matches(deny_pattern, path) {
        return true;
    }
    // Also catch self-hosted relative-root prefixes (e.g. `/gitlab/api/v4/...`, `/bw/identity/connect/token`).
    let prefixed = format!("/**{deny_pattern}");
    path_glob_matches(&prefixed, path)
}

/// Request attributes checked by [`evaluate_http_request_with_body`].
pub struct HttpPolicyRequest<'a> {
    pub host: &'a str,
    pub port: u16,
    pub method: &'a str,
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub body: Option<&'a [u8]>,
    pub unattended: bool,
}

/// Evaluate whether `(host, port, method, path)` is permitted under `routes`.
/// When `unattended` is true, destructive methods (`DELETE`) are always denied.
#[cfg(test)]
pub fn evaluate_http_request(
    routes: &[RouteRule],
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    query: Option<&str>,
    unattended: bool,
) -> PolicyVerdict {
    evaluate_http_request_with_body(
        routes,
        &HttpPolicyRequest {
            host,
            port,
            method,
            path,
            query,
            body: None,
            unattended,
        },
    )
}

pub fn evaluate_http_request_with_body(
    routes: &[RouteRule],
    req: &HttpPolicyRequest<'_>,
) -> PolicyVerdict {
    let method_up = req.method.to_ascii_uppercase();
    let clean_path = match canonicalize_path(req.path) {
        Ok(p) => p,
        Err(reason) => return PolicyVerdict::Deny(reason),
    };

    if req.unattended && DESTRUCTIVE_UNATTENDED_METHODS.contains(&method_up.as_str()) {
        return PolicyVerdict::Deny(format!(
            "destructive method {method_up} forbidden in unattended mode"
        ));
    }

    // Block `_method=` query/form-body method overrides (e.g., Rails/GitLab method spoofing).
    if let Some(q) = req.query
        && has_method_override_param(q)
    {
        return PolicyVerdict::Deny("query parameter '_method' override is forbidden".into());
    }
    if let Some(b) = req.body
        && let Ok(bs) = std::str::from_utf8(b)
        && has_method_override_param(bs)
    {
        return PolicyVerdict::Deny("form body parameter '_method' override is forbidden".into());
    }

    // Hard block credential-minting endpoints regardless of route allowlist (also strip `.json`/`.xml`
    // suffixes, `;` matrix params, relative-root prefixes, and GraphQL token-minting mutations).
    if let Some(b) = req.body
        && (clean_path.ends_with("/graphql") || clean_path == "/graphql")
        && has_credential_minting_graphql(b)
    {
        return PolicyVerdict::Deny("credential-minting GraphQL mutation denied".into());
    }
    let stripped_path = strip_format_extension(&clean_path);
    for &(deny_m, deny_p) in CREDENTIAL_MINTING_DENY_PATTERNS {
        if deny_p == "/" {
            if let Some(q) = req.query
                && has_credential_minting_aws_action(q)
            {
                return PolicyVerdict::Deny(
                    "credential-minting AWS IAM/STS query action denied".into(),
                );
            }
            if let Some(b) = req.body
                && let Ok(bs) = std::str::from_utf8(b)
                && has_credential_minting_aws_action(bs)
            {
                return PolicyVerdict::Deny(
                    "credential-minting AWS IAM/STS form body action denied".into(),
                );
            }
            continue;
        }
        if deny_m == method_up
            && (matches_deny_pattern_with_prefix(deny_p, &clean_path)
                || matches_deny_pattern_with_prefix(deny_p, &stripped_path))
        {
            return PolicyVerdict::Deny(format!(
                "credential-minting endpoint denied: {method_up} {clean_path}"
            ));
        }
    }

    let norm_host = req.host.trim().trim_end_matches('.').to_ascii_lowercase();
    for route in routes {
        if route.host.to_ascii_lowercase() != norm_host || route.port != req.port {
            continue;
        }
        if !route
            .methods
            .iter()
            .any(|m| m.eq_ignore_ascii_case(&method_up))
        {
            continue;
        }
        if route
            .path_globs
            .iter()
            .any(|g| path_glob_matches(g, &clean_path))
        {
            return PolicyVerdict::Allow;
        }
    }

    PolicyVerdict::Deny(format!(
        "route not granted: {method_up} {norm_host}:{}{clean_path}",
        req.port
    ))
}

/// Parse Git `git-receive-pack` pkt-line commands and deny:
/// 1. Any ref deletion (new_oid == 40 zeros)
/// 2. Any push to protected branches (`refs/heads/main`, `refs/heads/master`, `refs/heads/release/*`)
///    when `allowed_ref_prefixes` is non-empty (e.g. `["refs/heads/agent/"]` in overnight mode).
pub fn validate_git_receive_pack(
    body: &[u8],
    allowed_ref_prefixes: &[String],
    allow_delete: bool,
) -> PolicyVerdict {
    const ZERO_OID: &str = "0000000000000000000000000000000000000000";
    let mut pos = 0usize;
    while pos + 4 <= body.len() {
        let len_hex = match std::str::from_utf8(&body[pos..pos + 4]) {
            Ok(s) => s,
            Err(_) => return PolicyVerdict::Deny("malformed git pkt-line header".into()),
        };
        if len_hex == "0000" {
            // Flush packet ends the command list (packfile follows).
            break;
        }
        let pkt_len = match usize::from_str_radix(len_hex, 16) {
            Ok(n) if n >= 4 && pos + n <= body.len() => n,
            _ => return PolicyVerdict::Deny("invalid git pkt-line length".into()),
        };
        let line = &body[pos + 4..pos + pkt_len];
        pos += pkt_len;

        // First line may contain `\0capabilities`; strip everything from `\0` onward.
        let cmd_bytes = line.split(|&b| b == 0).next().unwrap_or(line);
        let cmd_str = match std::str::from_utf8(cmd_bytes) {
            Ok(s) => s.trim(),
            Err(_) => return PolicyVerdict::Deny("non-utf8 git ref command".into()),
        };
        let parts: Vec<&str> = cmd_str.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let (_old_oid, new_oid, ref_name) = (parts[0], parts[1], parts[2]);
        if !allow_delete && new_oid == ZERO_OID {
            return PolicyVerdict::Deny(format!("git ref deletion denied for {ref_name}"));
        }
        if matches!(ref_name, "refs/heads/main" | "refs/heads/master")
            || ref_name.starts_with("refs/heads/release/")
        {
            return PolicyVerdict::Deny(format!("push to protected ref {ref_name} denied"));
        }
        if !allowed_ref_prefixes.is_empty()
            && !allowed_ref_prefixes.iter().any(|p| ref_name.starts_with(p))
        {
            return PolicyVerdict::Deny(format!("push to ref {ref_name} outside allowed prefixes"));
        }
    }
    PolicyVerdict::Allow
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_minting_always_blocked_even_under_broad_glob() {
        let routes = vec![RouteRule {
            host: "gitlab.example.com".into(),
            port: 443,
            methods: vec!["GET".into(), "POST".into(), "DELETE".into()],
            path_globs: vec!["/api/v4/**".into()],
            template: "gitlab".into(),
            tier: 1,
            allow_private_ip: false,
        }];
        assert_eq!(
            evaluate_http_request(
                &routes,
                "gitlab.example.com",
                443,
                "GET",
                "/api/v4/projects",
                None,
                false
            ),
            PolicyVerdict::Allow
        );
        assert!(matches!(
            evaluate_http_request(
                &routes,
                "gitlab.example.com",
                443,
                "POST",
                "/api/v4/user/personal_access_tokens",
                None,
                false
            ),
            PolicyVerdict::Deny(_)
        ));
        // Unattended blocks DELETE even if route allows it
        assert!(matches!(
            evaluate_http_request(
                &routes,
                "gitlab.example.com",
                443,
                "DELETE",
                "/api/v4/projects/1",
                None,
                true
            ),
            PolicyVerdict::Deny(_)
        ));
    }

    #[test]
    fn git_receive_pack_blocks_main_and_deletions() {
        let make_pkt = |s: &str| format!("{:04x}{s}", s.len() + 4);
        let ok_body = format!(
            "{}0000",
            make_pkt(
                "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 refs/heads/agent/fix\0report-status\n"
            )
        );
        assert_eq!(
            validate_git_receive_pack(ok_body.as_bytes(), &["refs/heads/agent/".into()], false),
            PolicyVerdict::Allow
        );

        let main_body = format!(
            "{}0000",
            make_pkt(
                "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 refs/heads/main\n"
            )
        );
        assert!(matches!(
            validate_git_receive_pack(main_body.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));

        let del_body = format!(
            "{}0000",
            make_pkt(
                "1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 refs/heads/agent/fix\n"
            )
        );
        assert!(matches!(
            validate_git_receive_pack(del_body.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));
    }

    #[test]
    fn blocks_percent_encoded_rotate_and_aws_form_body_minting() {
        let routes = vec![RouteRule {
            host: "gitlab.example.com".into(),
            port: 443,
            methods: vec!["GET".into(), "POST".into(), "PUT".into()],
            path_globs: vec!["/**".into()],
            template: "default".into(),
            tier: 1,
            allow_private_ip: false,
        }];
        for (m, p) in [
            ("POST", "/api/v4/user/personal%5faccess%5ftokens"),
            ("POST", "/api/v4/user/personal_access_tokens.json"),
            ("POST", "/api/v4//user/personal_access_tokens/"),
            ("POST", "/gitlab/api/v4/user/personal_access_tokens"),
            ("POST", "/api/v4/user/personal_access_tokens;v=1"),
            ("POST", "/api/v4/personal_access_tokens/self/rotate"),
            ("PUT", "/client/v4/user/tokens/abc/value"),
        ] {
            let d = evaluate_http_request(&routes, "gitlab.example.com", 443, m, p, None, false);
            assert!(
                matches!(d, PolicyVerdict::Deny(_)),
                "expected deny for {m} {p}"
            );
        }
        let gql_mint = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/graphql",
                query: None,
                body: Some(
                    b"{\"query\":\"mutation { personalAccessTokenCreate(input:{}) { token } }\"}",
                ),
                unattended: false,
            },
        );
        assert!(matches!(gql_mint, PolicyVerdict::Deny(_)));
        // `_method=DELETE` override must be blocked in query or form body.
        let method_override_q = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/v4/projects/1",
                query: Some("_method=DELETE"),
                body: None,
                unattended: true,
            },
        );
        assert!(matches!(method_override_q, PolicyVerdict::Deny(_)));
        let method_override_b = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/v4/projects/1",
                query: None,
                body: Some(b"_method=DELETE"),
                unattended: true,
            },
        );
        assert!(matches!(method_override_b, PolicyVerdict::Deny(_)));
        let aws_deny = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/",
                query: None,
                body: Some(b"Action=CreateAccessKey&Version=2010-05-08"),
                unattended: false,
            },
        );
        assert!(matches!(aws_deny, PolicyVerdict::Deny(_)));

        // Percent-encoded AWS IAM/STS Action values in query or form body must also be blocked.
        let aws_encoded_body = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/",
                query: None,
                body: Some(b"Action=Create%41ccessKey&Version=2010-05-08"),
                unattended: false,
            },
        );
        assert!(matches!(aws_encoded_body, PolicyVerdict::Deny(_)));

        let aws_encoded_query = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "GET",
                path: "/",
                query: Some("Action=Assume%52ole&Version=2011-06-15"),
                body: None,
                unattended: false,
            },
        );
        assert!(matches!(aws_encoded_query, PolicyVerdict::Deny(_)));

        // Canonicalization normalizes trailing slash and percent-encoded unreserved chars on git-receive-pack.
        let canonical_git = canonicalize_path("/org/repo.git/git-receive-%70ack/").unwrap();
        assert!(canonical_git.ends_with("/git-receive-pack"));
    }
}
