#![forbid(unsafe_code)]

//! Strict host, method, path-glob allowlist engine, credential-minting hard denylist,
//! and Git receive-pack pkt-line validator.

use oni_proto::types::RouteRule;
use url::Url;

/// Endpoints that mint derivative credentials, escalate privileges, or access secret vaults.
/// ALWAYS denied regardless of lease allowlist (defeats Red-Team B2 derivative-secret exfil).
const CREDENTIAL_MINTING_DENY_PATTERNS: &[(&str, &str)] = &[
    // GitLab token / deploy key minting
    ("POST", "/api/v4/user/personal_access_tokens"),
    ("POST", "/api/v4/users/*/personal_access_tokens"),
    ("POST", "/api/v4/projects/*/access_tokens"),
    ("POST", "/api/v4/projects/*/deploy_tokens"),
    ("POST", "/api/v4/projects/*/deploy_keys"),
    ("POST", "/api/v4/groups/*/access_tokens"),
    ("POST", "/api/v4/user/keys"),
    // GitHub token / SSH key / Actions secrets
    ("POST", "/authorizations"),
    ("POST", "/user/keys"),
    ("POST", "/repos/*/*/keys"),
    ("PUT", "/repos/*/*/actions/secrets/*"),
    ("POST", "/app/installations/*/access_tokens"),
    // Cloudflare token / account members
    ("POST", "/client/v4/user/tokens"),
    ("POST", "/client/v4/accounts/*/tokens"),
    ("POST", "/client/v4/accounts/*/members"),
    // AWS IAM / STS
    ("POST", "/"), // guarded additionally by query/action check for IAM/STS
    // npm / Sentry / Atlassian / Bitwarden
    ("POST", "/-/npm/v1/tokens"),
    ("POST", "/api/0/api-tokens/"),
    ("POST", "/identity/connect/token"),
    ("GET", "/api/sync"),
];

const DESTRUCTIVE_UNATTENDED_METHODS: &[&str] = &["DELETE"];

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

/// Simple deterministic glob matching (`*` matches any segment chars except `/`, `**` matches anything).
pub fn path_glob_matches(pattern: &str, path: &str) -> bool {
    let clean_path = path.split('?').next().unwrap_or(path);
    glob_rec(pattern.as_bytes(), clean_path.as_bytes())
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

/// Evaluate whether `(host, port, method, path)` is permitted under `routes`.
/// When `unattended` is true, destructive methods (`DELETE`) are always denied.
pub fn evaluate_http_request(
    routes: &[RouteRule],
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    query: Option<&str>,
    unattended: bool,
) -> PolicyVerdict {
    let method_up = method.to_ascii_uppercase();
    let clean_path = path.split('?').next().unwrap_or(path);

    if unattended && DESTRUCTIVE_UNATTENDED_METHODS.contains(&method_up.as_str()) {
        return PolicyVerdict::Deny(format!(
            "destructive method {method_up} forbidden in unattended mode"
        ));
    }

    // Hard block credential-minting endpoints regardless of route allowlist.
    for &(deny_m, deny_p) in CREDENTIAL_MINTING_DENY_PATTERNS {
        if deny_p == "/" {
            // AWS IAM/STS query-action check
            if let Some(q) = query {
                let ql = q.to_ascii_lowercase();
                if ql.contains("createaccesskey")
                    || ql.contains("assumerole")
                    || ql.contains("getfederationtoken")
                    || ql.contains("createservice")
                {
                    return PolicyVerdict::Deny(
                        "credential-minting AWS IAM/STS action denied".into(),
                    );
                }
            }
            continue;
        }
        if deny_m == method_up && path_glob_matches(deny_p, clean_path) {
            return PolicyVerdict::Deny(format!(
                "credential-minting endpoint denied: {method_up} {clean_path}"
            ));
        }
    }

    let norm_host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    for route in routes {
        if route.host.to_ascii_lowercase() != norm_host || route.port != port {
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
            .any(|g| path_glob_matches(g, clean_path))
        {
            return PolicyVerdict::Allow;
        }
    }

    PolicyVerdict::Deny(format!(
        "route not granted: {method_up} {norm_host}:{port}{clean_path}"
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
            return PolicyVerdict::Deny(format!(
                "push to ref {ref_name} outside allowed prefixes"
            ));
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
        }];
        assert_eq!(
            evaluate_http_request(&routes, "gitlab.example.com", 443, "GET", "/api/v4/projects", None, false),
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
            make_pkt("1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 refs/heads/agent/fix\0report-status\n")
        );
        assert_eq!(
            validate_git_receive_pack(ok_body.as_bytes(), &["refs/heads/agent/".into()], false),
            PolicyVerdict::Allow
        );

        let main_body = format!(
            "{}0000",
            make_pkt("1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 refs/heads/main\n")
        );
        assert!(matches!(
            validate_git_receive_pack(main_body.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));

        let del_body = format!(
            "{}0000",
            make_pkt("1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 refs/heads/agent/fix\n")
        );
        assert!(matches!(
            validate_git_receive_pack(del_body.as_bytes(), &[], false),
            PolicyVerdict::Deny(_)
        ));
    }
}
