use crate::types::{Descriptor, TAG_DESCRIPTOR_DEV, TAG_DESCRIPTOR_MANAGED};

pub const MACOS_LOCALIZED_REASON_MAX_CHARS: usize = 150;

/// Structured WYSIWYS approval summary rendered ONLY from broker-signed descriptor fields
/// plus approver-decrypted item labels. Server-claimed `agent_note` is separated and marked unverified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalSummary {
    /// <= 150 char summary suitable for macOS `LAContext.localizedReason` (drawn by coreauthd).
    pub compact_reason: String,
    pub verified_items: Vec<String>,
    pub verified_hosts: Vec<String>,
    pub exposure_label: &'static str,
    pub lifetime_label: String,
    /// Broker isolation mode cryptographically bound by `desc.tag`: `"isolated"`, `"managed"`, or `"dev"`.
    pub broker_mode: &'static str,
    pub unverified_agent_note: Option<String>,
}

pub fn render_summary(desc: &Descriptor, decrypted_item_names: &[String]) -> ApprovalSummary {
    let broker_mode = if desc.tag == TAG_DESCRIPTOR_DEV {
        "dev"
    } else if desc.tag == TAG_DESCRIPTOR_MANAGED {
        "managed"
    } else {
        "isolated"
    };
    let exposure_label = match desc.exposure {
        1 => "Zero-Exposure (Sealed)",
        2 => "Zero-Exposure (Proxy)",
        _ => "WARNING: Plaintext Release",
    };

    let lifetime_label = match desc.lifetime.mode {
        0 => "Single use".to_string(),
        1 => format!(
            "Thread ({}m idle / {}h max)",
            desc.lifetime.idle_secs / 60,
            desc.lifetime.max_secs / 3600
        ),
        2 => format!("Standing ({}d)", desc.lifetime.max_secs / 86_400),
        3 => format!("Overnight Pass ({}h)", desc.lifetime.max_secs / 3600),
        _ => "Unknown".to_string(),
    };

    let verified_items: Vec<String> = desc
        .items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let name = decrypted_item_names
                .get(i)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("<unrecognized item>");
            let field_names: Vec<&str> = item.fields.iter().map(|f| f.name.as_str()).collect();
            format!("{name} [{}]", field_names.join(", "))
        })
        .collect();

    let verified_hosts: Vec<String> = desc
        .routes
        .iter()
        .map(|r| {
            let paths = if r.path_globs.is_empty() {
                "*".to_string()
            } else if r.path_globs.len() == 1 {
                r.path_globs[0].clone()
            } else {
                format!("{} +{} more", r.path_globs[0], r.path_globs.len() - 1)
            };
            let priv_tag = if r.allow_private_ip {
                " [PRIVATE IP]"
            } else {
                ""
            };
            format!(
                "{}:{} ({} {paths}){priv_tag}",
                r.host,
                r.port,
                r.methods.join("/")
            )
        })
        .collect();

    let first_item = verified_items
        .first()
        .map(|s| s.as_str())
        .unwrap_or("secret");
    let item_summary = if verified_items.len() > 1 {
        format!("{first_item} (+{} more)", verified_items.len() - 1)
    } else {
        first_item.to_string()
    };

    let host_summary = match desc.routes.first() {
        Some(r) => {
            let path_part = r
                .path_globs
                .first()
                .map(|p| format!(" {p}"))
                .unwrap_or_default();
            let extra = if desc.routes.len() > 1 {
                format!(" (+{} more)", desc.routes.len() - 1)
            } else {
                String::new()
            };
            let priv_tag = if desc.routes.iter().any(|rt| rt.allow_private_ip) {
                " [PRIVATE IP]"
            } else {
                ""
            };
            format!("{}{path_part}{extra}{priv_tag}", r.host)
        }
        None => "no-network".to_string(),
    };

    let raw_compact =
        format!("Approve {item_summary} -> {host_summary} ({exposure_label}, {lifetime_label})");
    let compact_reason = if raw_compact.chars().count() <= MACOS_LOCALIZED_REASON_MAX_CHARS {
        raw_compact
    } else {
        let truncated: String = raw_compact
            .chars()
            .take(MACOS_LOCALIZED_REASON_MAX_CHARS - 1)
            .collect();
        format!("{truncated}…")
    };

    let unverified_agent_note = {
        let trimmed = desc.agent_note.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };

    ApprovalSummary {
        compact_reason,
        verified_items,
        verified_hosts,
        exposure_label,
        lifetime_label,
        broker_mode,
        unverified_agent_note,
    }
}
