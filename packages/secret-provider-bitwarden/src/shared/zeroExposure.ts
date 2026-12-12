import type {
  SecretBrokerExposure,
  SecretBrokerLifetime,
  SecretBrokerTier,
} from "@onicode/contracts";

export interface VaultItemMetadataInput {
  readonly name: string;
  readonly folderName?: string | undefined;
  readonly uris?: ReadonlyArray<string> | undefined;
  readonly fields: ReadonlyArray<{
    readonly name: string;
    readonly value?: string | undefined;
    readonly secret: boolean;
  }>;
}

const RESERVED_ENV_NAMES = new Set([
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
]);

const RESERVED_ENV_PREFIXES = ["DYLD_", "LD_", "BASH_FUNC_", "ONICODE_"];

/**
 * Mirrors Rust `oni_vault_core::scope::validate_env_var_name` to reject dangerous env overrides.
 */
export function validateSecretEnvName(name: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  const upper = name.toUpperCase();
  if (RESERVED_ENV_NAMES.has(upper)) return false;
  if (RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return false;
  return true;
}

const PREFIX_HOST_MAP: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["CF_", ["api.cloudflare.com"]],
  ["CLOUDFLARE_", ["api.cloudflare.com"]],
  ["NEW_RELIC_", ["api.newrelic.com", "api.eu.newrelic.com"]],
  ["ATLASSIAN_", ["*.atlassian.net"]],
  ["GITHUB_", ["api.github.com"]],
  ["SENTRY_", ["sentry.io"]],
];

function extractHostname(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname.toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  }
  const withoutCreds = trimmed.includes("@") ? (trimmed.split("@").pop() ?? "") : trimmed;
  const hostOnly = (withoutCreds.split("/")[0] ?? "").split(":")[0]?.trim().toLowerCase();
  return hostOnly && /^[a-z0-9*.-]+$/.test(hostOnly) ? hostOnly : undefined;
}

/** Derives allowed hosts from login URIs, oni:hosts, sibling URL fields, and prefix defaults. */
export function deriveAllowedHosts(item: VaultItemMetadataInput): ReadonlyArray<string> {
  const hosts = new Set<string>();
  for (const uri of item.uris ?? []) {
    const h = extractHostname(uri);
    if (h) hosts.add(h);
  }
  for (const field of item.fields) {
    if (field.secret || !field.value) continue;
    const lowerName = field.name.trim().toLowerCase();
    if (lowerName === "oni:hosts") {
      for (const part of field.value.split(",")) {
        const h = extractHostname(part);
        if (h) hosts.add(h);
      }
    } else if (
      lowerName.endsWith("_url") ||
      lowerName.endsWith("_host") ||
      lowerName.endsWith("_endpoint")
    ) {
      const h = extractHostname(field.value);
      if (h) hosts.add(h);
    }
  }
  if (hosts.size === 0) {
    for (const field of item.fields) {
      const upper = field.name.trim().toUpperCase();
      for (const [prefix, mapped] of PREFIX_HOST_MAP) {
        if (upper.startsWith(prefix)) {
          for (const h of mapped) hosts.add(h);
        }
      }
    }
  }
  return [...hosts];
}

/**
 * Classifies an item as Tier A (per-use biometric, never unattended) vs Tier B.
 */
export function classifyVaultItemTier(item: VaultItemMetadataInput): SecretBrokerTier {
  const folder = (item.folderName ?? "").toLowerCase();
  const name = item.name.toLowerCase();
  if (folder.includes("recovery") || folder.includes("key") || folder.includes("prod")) {
    return "tier_a";
  }
  if (/\bprod(uction)?\b/.test(name) || /\broot\b/.test(name) || /\bsigning\b/.test(name)) {
    return "tier_a";
  }
  for (const field of item.fields) {
    const k = field.name.trim().toLowerCase();
    const v = (field.value ?? "").trim().toLowerCase();
    if (k === "oni:env" && (v === "prod" || v === "production")) return "tier_a";
    if (k === "oni:approval" && v === "every-use") return "tier_a";
  }
  return "tier_b";
}

export interface WysiwysGrantView {
  readonly exposureLabel: string;
  readonly exposureTone: "safe" | "caution" | "danger";
  readonly lifetimeLabel: string;
  readonly hostsLine: string;
  readonly hostCount: number;
  readonly unverifiedAgentNote: string | undefined;
}

export function formatWysiwysGrantView(input: {
  readonly exposure: SecretBrokerExposure;
  readonly lifetime: SecretBrokerLifetime;
  readonly targetHosts: ReadonlyArray<string>;
  readonly agentReason?: string | undefined;
}): WysiwysGrantView {
  const exposureLabel =
    input.exposure === "sealed"
      ? "Zero-Exposure Sealed (broker executes)"
      : input.exposure === "placeholder_mitm"
        ? "Zero-Exposure Proxy (placeholders only)"
        : "Plaintext Release (visible to agent)";
  const exposureTone =
    input.exposure === "sealed"
      ? "safe"
      : input.exposure === "placeholder_mitm"
        ? "caution"
        : "danger";
  const lifetimeLabel =
    input.lifetime === "once"
      ? "Single use (every-use biometric)"
      : input.lifetime === "thread"
        ? "This thread (30m idle)"
        : input.lifetime === "overnight_pass"
          ? "Overnight Pass (auto-shred)"
          : "Standing grant (revocable)";
  const hosts = input.targetHosts.filter((h) => h.trim().length > 0);
  const hostsLine = hosts.length > 0 ? hosts.join(", ") : "No external hosts pinned";
  const trimmedReason = input.agentReason?.trim();
  return {
    exposureLabel,
    exposureTone,
    lifetimeLabel,
    hostsLine,
    hostCount: hosts.length,
    unverifiedAgentNote: trimmedReason && trimmedReason.length > 0 ? trimmedReason : undefined,
  };
}

export function formatRemainingLeaseTtl(expiresAtEpochSecs: number, nowMs: number): string {
  const remainingSecs = Math.floor(expiresAtEpochSecs - nowMs / 1000);
  if (remainingSecs <= 0) return "Expired";
  if (remainingSecs < 60) return "<1m";
  const mins = Math.floor(remainingSecs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}
