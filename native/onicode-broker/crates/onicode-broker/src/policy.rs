#![forbid(unsafe_code)]

//! Strict host, method, path-glob allowlist engine, per-template auth-header allowlist,
//! case-insensitive credential-minting hard denylist, unified env-var RCE guard, and
//! Git receive-pack pkt-line validator.

use oni_proto::types::RouteRule;
use url::Url;

/// Endpoints that mint derivative credentials, escalate privileges, or access secret vaults.
/// ALWAYS denied regardless of lease allowlist (matched case-insensitively, with or without
/// self-hosted relative-root prefixes, `.json`/`.xml` suffixes, and `;` matrix params).
const CREDENTIAL_MINTING_DENY_PATTERNS: &[(&str, &str)] = &[
    // GitLab token / rotation / deploy / impersonation / service-account minting
    ("POST", "/api/v4/user/personal_access_tokens"),
    ("POST", "/api/v4/users/*/personal_access_tokens"),
    ("POST", "/api/v4/users/*/impersonation_tokens"),
    ("POST", "/api/v4/personal_access_tokens/*/rotate"),
    ("POST", "/api/v4/projects/*/access_tokens"),
    ("POST", "/api/v4/projects/*/access_tokens/*/rotate"),
    ("POST", "/api/v4/projects/*/deploy_tokens"),
    ("POST", "/api/v4/projects/*/deploy_keys"),
    ("POST", "/api/v4/groups/*/access_tokens"),
    ("POST", "/api/v4/groups/*/access_tokens/*/rotate"),
    ("POST", "/api/v4/groups/*/deploy_tokens"),
    (
        "POST",
        "/api/v4/groups/*/service_accounts/*/personal_access_tokens",
    ),
    ("POST", "/api/v4/user/keys"),
    // GitHub token / SSH key / Actions secrets / runner registration tokens
    ("POST", "/authorizations"),
    ("POST", "/user/keys"),
    ("POST", "/repos/*/*/keys"),
    ("PUT", "/repos/*/*/actions/secrets/*"),
    ("PUT", "/orgs/*/actions/secrets/*"),
    ("PUT", "/repositories/*/environments/*/secrets/*"),
    ("POST", "/repos/*/*/actions/runners/registration-token"),
    ("POST", "/orgs/*/actions/runners/registration-token"),
    ("POST", "/enterprises/*/actions/runners/registration-token"),
    ("POST", "/app/installations/*/access_tokens"),
    // Cloudflare token minting, mutation & secret rotation / roll
    ("POST", "/client/v4/user/tokens"),
    ("PUT", "/client/v4/user/tokens/*"),
    ("PUT", "/client/v4/user/tokens/*/value"),
    ("POST", "/client/v4/accounts/*/tokens"),
    ("PUT", "/client/v4/accounts/*/tokens/*"),
    ("PUT", "/client/v4/accounts/*/tokens/*/value"),
    ("POST", "/client/v4/accounts/*/members"),
    // AWS IAM / STS
    ("POST", "/"),
    // npm / Sentry / Atlassian / Bitwarden
    ("POST", "/-/npm/v1/tokens"),
    ("POST", "/api/0/api-tokens"),
    ("POST", "/identity/connect/token"),
    ("GET", "/api/sync"),
];

const DESTRUCTIVE_UNATTENDED_METHODS: &[&str] = &["DELETE"];

/// Allowlist of HTTP headers permitted to receive substituted secret bytes.
/// Blocks reflection attacks that stuff a secret placeholder into non-auth headers (e.g.
/// `X-Comment`, `X-Custom-Metadata`) on a granted host and read it back via another request.
pub fn is_allowed_secret_header(template: &str, header_name_lower: &str) -> bool {
    const COMMON: &[&str] = &[
        "authorization",
        "x-api-key",
        "api-key",
        "x-auth-token",
        "x-access-token",
    ];
    if COMMON.contains(&header_name_lower) {
        return true;
    }
    match template.trim().to_ascii_lowercase().as_str() {
        "gitlab" => matches!(header_name_lower, "private-token" | "job-token"),
        "cloudflare" => matches!(
            header_name_lower,
            "x-auth-key" | "x-auth-email" | "x-auth-user-service-key"
        ),
        "github" => matches!(header_name_lower, "x-github-token"),
        "vault" => matches!(header_name_lower, "x-vault-token"),
        "google" | "gcp" => matches!(header_name_lower, "x-goog-api-key"),
        "aws" => matches!(header_name_lower, "x-amz-security-token"),
        "newrelic" => matches!(header_name_lower, "api-key" | "x-insert-key"),
        _ => matches!(
            header_name_lower,
            "private-token"
                | "x-auth-key"
                | "x-auth-email"
                | "x-vault-token"
                | "x-goog-api-key"
                | "x-amz-security-token"
                | "x-insert-key"
        ),
    }
}

/// Validate an environment variable name before returning it in `lease.env` or setting it in `oni-secret`.
/// Unified with `oni-vault-core::scope::validate_env_var_name`: strictly uppercase `^[A-Z][A-Z0-9_]{1,63}$`
/// and blocks all RCE, proxy, CA, git, and runtime loader hijack variables.
pub fn validate_env_var_name(name: &str) -> Result<(), String> {
    let bytes = name.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return Err(format!("invalid env var length: {name}"));
    }
    if !bytes[0].is_ascii_uppercase()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(format!(
            "invalid env var syntax (must be uppercase): {name}"
        ));
    }
    const BLOCKED_EXACT: &[&str] = &[
        "PATH",
        "HOME",
        "SHELL",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "PWD",
        "IFS",
        "ENV",
        "BASH_ENV",
        "ZDOTDIR",
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "BUN_TLS_CA",
        "DENO_CERT",
        "KUBECONFIG",
        "SSH_AUTH_SOCK",
        "SSH_ASKPASS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "AWS_CA_BUNDLE",
        "AWS_SHARED_CREDENTIALS_FILE",
        "AWS_CONFIG_FILE",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "BW_SESSION",
        "BW_CLIENTID",
        "BW_CLIENTSECRET",
        "BW_PASSWORD",
        "CARGO_HTTP_CAINFO",
        "JAVA_TOOL_OPTIONS",
        "RUSTC_WRAPPER",
        "PROMPT_COMMAND",
        "EDITOR",
        "VISUAL",
        "PAGER",
    ];
    const BLOCKED_PREFIX: &[&str] = &[
        "DYLD_",
        "LD_",
        "GIT_",
        "PYTHON",
        "RUBY",
        "PERL",
        "BASH_FUNC_",
        "NPM_CONFIG_",
        "ONICODE_",
        "BITWARDENCLI_",
        "ELECTRON_",
        "GLAB_CONFIG_",
        "SSL_CERT_",
    ];
    const BLOCKED_SUFFIX: &[&str] = &["_PROXY", "_CA_BUNDLE", "_CA_FILE", "_CAINFO", "_CA_CERTS"];
    if BLOCKED_EXACT.contains(&name)
        || BLOCKED_PREFIX.iter().any(|p| name.starts_with(p))
        || BLOCKED_SUFFIX.iter().any(|s| name.ends_with(s))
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

/// Canonicalize a request path before allowlist matching:
/// - Rejects percent-encoded slashes (`%2f`), backslashes (`%5c`), NULs (`%00`), and `..` segments.
/// - Preserves `;` matrix parameters for positive route matching (only stripped for negative denylists!).
/// - Percent-decodes unreserved ASCII bytes so `personal%5faccess%5ftokens` cannot evade denylists.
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
        let base_seg = raw_seg.split(';').next().unwrap_or(raw_seg);
        if raw_seg.is_empty() || raw_seg == "." {
            continue;
        }
        if raw_seg == ".." || base_seg == ".." {
            return Err("path traversal segment '..' forbidden".into());
        }
        segments.push(raw_seg);
    }
    if segments.is_empty() {
        Ok("/".into())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

/// Strip `;` matrix parameters from each path segment strictly for NEGATIVE denylist checks
/// (so `/api/v4/user;foo/personal_access_tokens` still matches the denylist without broadening
/// positive allowlist globs).
fn strip_matrix_params_for_denylist(canonical_lower: &str) -> String {
    let segs: Vec<&str> = canonical_lower
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.split(';').next().unwrap_or(s))
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segs.is_empty() {
        "/".into()
    } else {
        format!("/{}", segs.join("/"))
    }
}

/// Deterministic $O(n \cdot m)$ iterative DP glob matcher (no exponential backtracking ReDoS):
/// `*` matches zero or more non-`/` bytes; `**` matches zero or more of any byte.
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
    glob_dp(trimmed_pat.as_bytes(), trimmed_path.as_bytes())
}

enum GlobTok {
    Lit(u8),
    Star,
    DoubleStar,
}

fn glob_dp(pat: &[u8], txt: &[u8]) -> bool {
    let mut toks = Vec::with_capacity(pat.len());
    let mut i = 0;
    while i < pat.len() {
        if pat[i] == b'*' {
            if pat.get(i + 1) == Some(&b'*') {
                // Collapse consecutive `**`
                if !matches!(toks.last(), Some(GlobTok::DoubleStar)) {
                    toks.push(GlobTok::DoubleStar);
                }
                i += 2;
            } else {
                if !matches!(toks.last(), Some(GlobTok::Star | GlobTok::DoubleStar)) {
                    toks.push(GlobTok::Star);
                }
                i += 1;
            }
        } else {
            toks.push(GlobTok::Lit(pat[i]));
            i += 1;
        }
    }

    let n = txt.len();
    let mut prev = vec![false; n + 1];
    let mut curr = vec![false; n + 1];
    prev[0] = true;

    for tok in &toks {
        curr.fill(false);
        match *tok {
            GlobTok::Lit(b) => {
                for j in 0..n {
                    if prev[j] && txt[j] == b {
                        curr[j + 1] = true;
                    }
                }
            }
            GlobTok::Star => {
                // Matches 0 or more non-'/' chars.
                for j in 0..=n {
                    if prev[j] {
                        curr[j] = true;
                    }
                    if j > 0 && curr[j - 1] && txt[j - 1] != b'/' {
                        curr[j] = true;
                    }
                }
            }
            GlobTok::DoubleStar => {
                // Matches 0 or more of any char.
                let mut seen = false;
                for j in 0..=n {
                    if prev[j] {
                        seen = true;
                    }
                    curr[j] = seen;
                }
            }
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    prev[n]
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

fn text_has_credential_minting_graphql(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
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
        "runnerregistrationtoken",
    ];
    BLOCKED_MUTATIONS.iter().any(|m| lower.contains(m))
}

/// Inspect BOTH decoded JSON `query` strings (so `\u0061` escapes cannot bypass matching)
/// AND raw text / URL-decoded GraphQL query strings.
fn has_credential_minting_graphql(body: Option<&[u8]>, query: Option<&str>) -> bool {
    if let Some(q) = query {
        let decoded = percent_decode_form(q);
        if text_has_credential_minting_graphql(q) || text_has_credential_minting_graphql(&decoded) {
            return true;
        }
    }
    if let Some(b) = body {
        let Ok(s) = std::str::from_utf8(b) else {
            return false;
        };
        if text_has_credential_minting_graphql(s)
            || text_has_credential_minting_graphql(&percent_decode_form(s))
        {
            return true;
        }
        // Parse JSON to resolve `\uXXXX` escapes in `query` / batched array `[{ "query": ... }]`.
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(s) {
            if let Some(q) = val.get("query").and_then(|v| v.as_str())
                && text_has_credential_minting_graphql(q)
            {
                return true;
            }
            if let Some(arr) = val.as_array() {
                for item in arr {
                    if let Some(q) = item.get("query").and_then(|v| v.as_str())
                        && text_has_credential_minting_graphql(q)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn matches_deny_pattern_with_prefix(deny_pattern_lower: &str, path_lower: &str) -> bool {
    if path_glob_matches(deny_pattern_lower, path_lower) {
        return true;
    }
    let prefixed = format!("/**{deny_pattern_lower}");
    path_glob_matches(&prefixed, path_lower)
}

pub struct HttpPolicyRequest<'a> {
    pub host: &'a str,
    pub port: u16,
    pub method: &'a str,
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub body: Option<&'a [u8]>,
    pub has_content_encoding: bool,
    pub unattended: bool,
}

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
            has_content_encoding: false,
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
    let lower_path = clean_path.to_ascii_lowercase();

    if req.unattended && DESTRUCTIVE_UNATTENDED_METHODS.contains(&method_up.as_str()) {
        return PolicyVerdict::Deny(format!(
            "destructive method {method_up} forbidden in unattended mode"
        ));
    }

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

    // GraphQL inspection (case-insensitive, matrix-stripped, AND format-extension-stripped path
    // so `/api/graphql.json` is also inspected; rejects compressed bodies).
    let deny_lower = strip_matrix_params_for_denylist(&lower_path);
    let stripped_lower = strip_format_extension(&deny_lower);
    let is_graphql_path = deny_lower == "/graphql"
        || deny_lower.ends_with("/graphql")
        || stripped_lower == "/graphql"
        || stripped_lower.ends_with("/graphql");
    if is_graphql_path {
        if req.has_content_encoding {
            return PolicyVerdict::Deny(
                "compressed request body forbidden on GraphQL secret-injected endpoint".into(),
            );
        }
        if has_credential_minting_graphql(req.body, req.query) {
            return PolicyVerdict::Deny("credential-minting GraphQL mutation denied".into());
        }
    }

    // Case-insensitive credential-minting denylist (also strips matrix params & format extensions + matches relative roots).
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
            && (matches_deny_pattern_with_prefix(deny_p, &deny_lower)
                || matches_deny_pattern_with_prefix(deny_p, &stripped_lower))
        {
            return PolicyVerdict::Deny(format!(
                "credential-minting endpoint denied: {method_up} {clean_path}"
            ));
        }
    }

    if find_matching_http_route(routes, req.host, req.port, &method_up, &clean_path).is_some() {
        return PolicyVerdict::Allow;
    }

    let norm_host = req.host.trim().trim_end_matches('.').to_ascii_lowercase();
    PolicyVerdict::Deny(format!(
        "route not granted: {method_up} {norm_host}:{}{clean_path}",
        req.port
    ))
}

/// Find the signed [`RouteRule`] authorizing `(host, port, method, canonical_path)`.
pub fn find_matching_http_route<'a>(
    routes: &'a [RouteRule],
    host: &str,
    port: u16,
    method_upper: &str,
    canonical_path: &str,
) -> Option<&'a RouteRule> {
    let norm_host = host
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    routes.iter().find(|route| {
        route
            .host
            .trim_matches(|c| c == '[' || c == ']')
            .eq_ignore_ascii_case(&norm_host)
            && route.port == port
            && route
                .methods
                .iter()
                .any(|m| m.eq_ignore_ascii_case(method_upper))
            && route
                .path_globs
                .iter()
                .any(|g| path_glob_matches(g, canonical_path))
    })
}

/// Parse Git `git-receive-pack` pkt-line commands and deny:
/// 1. Empty / truncated / non-flush-terminated bodies (fail closed!)
/// 2. Any ref deletion (40-zero SHA-1 OR 64-zero SHA-256 OID)
/// 3. Any push to protected branches (`refs/heads/main`, `refs/heads/master`, `refs/heads/release/*`)
///    or outside `allowed_ref_prefixes`.
pub fn validate_git_receive_pack(
    body: &[u8],
    allowed_ref_prefixes: &[String],
    allow_delete: bool,
) -> PolicyVerdict {
    const ZERO_OID_SHA1: &str = "0000000000000000000000000000000000000000";
    const ZERO_OID_SHA256: &str =
        "0000000000000000000000000000000000000000000000000000000000000000";
    if body.len() < 4 {
        return PolicyVerdict::Deny("empty or truncated git-receive-pack body".into());
    }
    let mut pos = 0usize;
    let mut saw_flush = false;
    while pos + 4 <= body.len() {
        let len_hex = match std::str::from_utf8(&body[pos..pos + 4]) {
            Ok(s) => s,
            Err(_) => return PolicyVerdict::Deny("malformed git pkt-line header".into()),
        };
        if len_hex == "0000" {
            saw_flush = true;
            break;
        }
        let pkt_len = match usize::from_str_radix(len_hex, 16) {
            Ok(n) if n >= 4 && pos + n <= body.len() => n,
            _ => return PolicyVerdict::Deny("invalid git pkt-line length".into()),
        };
        let line = &body[pos + 4..pos + pkt_len];
        pos += pkt_len;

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
        if !allow_delete && (new_oid == ZERO_OID_SHA1 || new_oid == ZERO_OID_SHA256) {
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
    if !saw_flush {
        return PolicyVerdict::Deny("git-receive-pack missing 0000 flush packet".into());
    }
    PolicyVerdict::Allow
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_minting_always_blocked_even_under_broad_glob_and_case_or_unicode_bypass() {
        let routes = vec![RouteRule {
            host: "gitlab.example.com".into(),
            port: 443,
            methods: vec!["GET".into(), "POST".into(), "PUT".into(), "DELETE".into()],
            path_globs: vec!["/**".into()],
            template: "gitlab".into(),
            tier: 1,
            allow_private_ip: false,
            ssh_host_key_sha256: vec![],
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
        for (m, p) in [
            ("POST", "/api/v4/user/personal_access_tokens"),
            ("POST", "/API/V4/user/personal_access_tokens"),
            ("POST", "/api/v4/user/personal%5faccess%5ftokens"),
            ("POST", "/api/v4/user/personal_access_tokens.json"),
            ("POST", "/gitlab/api/v4/user/personal_access_tokens"),
            ("POST", "/api/v4/user/personal_access_tokens;v=1"),
            ("POST", "/api/v4/users/42/impersonation_tokens"),
            ("POST", "/repos/org/repo/actions/runners/registration-token"),
            ("PUT", "/client/v4/user/tokens/abc"),
        ] {
            assert!(
                matches!(
                    evaluate_http_request(&routes, "gitlab.example.com", 443, m, p, None, false),
                    PolicyVerdict::Deny(_)
                ),
                "expected deny for {m} {p}"
            );
        }

        // JSON unicode-escaped `mut\u0061tion` GraphQL bypass MUST be blocked!
        let unicode_gql = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/GraphQL",
                query: None,
                body: Some(br#"{"query":"mut\u0061tion { personalAccessTokenCreate { token } }"}"#),
                has_content_encoding: false,
                unattended: false,
            },
        );
        assert!(matches!(unicode_gql, PolicyVerdict::Deny(_)));

        // Compressed body on GraphQL (including `.json` suffix) MUST be blocked!
        let gz_gql = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/graphql.json",
                query: None,
                body: Some(b"gzipped"),
                has_content_encoding: true,
                unattended: false,
            },
        );
        assert!(matches!(gz_gql, PolicyVerdict::Deny(_)));

        // Form-urlencoded percent-escaped GraphQL mutation on `.json` path MUST be blocked!
        let form_gql = evaluate_http_request_with_body(
            &routes,
            &HttpPolicyRequest {
                host: "gitlab.example.com",
                port: 443,
                method: "POST",
                path: "/api/graphql.json",
                query: None,
                body: Some(
                    b"query=mut%61tion%20%7B%20personalAccessTokenCreate%20%7B%20token%20%7D%20%7D",
                ),
                has_content_encoding: false,
                unattended: false,
            },
        );
        assert!(matches!(form_gql, PolicyVerdict::Deny(_)));

        // Matrix-param dot segment `/api/v4/.;foo/user/personal_access_tokens` MUST be blocked!
        let dot_matrix = evaluate_http_request(
            &routes,
            "gitlab.example.com",
            443,
            "POST",
            "/api/v4/.;foo/user/personal_access_tokens",
            None,
            false,
        );
        assert!(matches!(dot_matrix, PolicyVerdict::Deny(_)));
    }

    #[test]
    fn glob_dp_handles_pathological_multi_wildcard_without_redos() {
        let pat = "/**/**/**/**/**/**/**/x";
        let txt = format!("/{}", "a/".repeat(200));
        assert!(!path_glob_matches(pat, &txt));
        assert!(path_glob_matches("/**/x", &format!("{txt}x")));
    }

    #[test]
    fn env_var_guard_blocks_git_config_and_tls_bypass_and_lowercase() {
        assert!(validate_env_var_name("CF_USER_API_KEY").is_ok());
        for bad in [
            "cf_lower",
            "NODE_TLS_REJECT_UNAUTHORIZED",
            "GIT_CONFIG_COUNT",
            "GIT_PAGER",
            "NPM_CONFIG_CAFILE",
            "RUSTC_WRAPPER",
            "PROMPT_COMMAND",
            "ELECTRON_RUN_AS_NODE",
        ] {
            assert!(
                validate_env_var_name(bad).is_err(),
                "expected deny for {bad}"
            );
        }
    }

    #[test]
    fn git_receive_pack_requires_flush_and_blocks_sha256_deletion() {
        assert!(matches!(
            validate_git_receive_pack(b"", &[], false),
            PolicyVerdict::Deny(_)
        ));
        let make_pkt = |s: &str| format!("{:04x}{s}", s.len() + 4);
        let no_flush = make_pkt(
            "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 refs/heads/agent/fix\n",
        );
        assert!(matches!(
            validate_git_receive_pack(no_flush.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));
        let sha256_del = format!(
            "{}0000",
            make_pkt(&format!(
                "{} {} refs/heads/agent/fix\n",
                "a".repeat(64),
                "0".repeat(64)
            ))
        );
        assert!(matches!(
            validate_git_receive_pack(sha256_del.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));
    }
}
