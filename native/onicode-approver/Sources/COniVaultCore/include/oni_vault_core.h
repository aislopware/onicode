#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H

#ifdef __cplusplus
extern "C" {
#endif

// Static C-ABI version returned by the C shim translation unit.
int oni_vault_core_abi_version(void);

// Generic panic-safe JSON operation dispatcher for all `oni_vault_core` ops:
//   verify_and_summarize, bitwarden_sync, list_scope_items, approve_from_scope,
//   decrypt_and_seal_field, prepare_decision, assemble_signed_decision,
//   prepare_catalog_publish, assemble_catalog_publish, prepare_overnight_pass,
//   assemble_overnight_pass, prepare_admin_action, assemble_admin_action,
//   prepare_pairing, assemble_pairing, parse_pair_uri.
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_call(const char *op, const char *req_json);

// Verify a broker-signed CBOR descriptor (JSON input) and return a JSON summary string.
char *oni_vault_verify_and_summarize(const char *req_json);

// Authenticate + read-only sync against Bitwarden Cloud or Self-Hosted Enterprise strictly inside
// Rust, returning K_maint/K_scope sealed keyrings and metadata-only catalog.
char *oni_vault_bitwarden_sync(const char *req_json);

// Return metadata-only catalog items from an encrypted ScopeKeyring.
char *oni_vault_list_scope_items(const char *req_json);

// Atomic WYSIWYS approval preparation strictly inside Rust: verifies broker signature, opens
// ScopeKeyring under K_scope, HPKE-seals selected fields, and builds canonical Decision signing message.
char *oni_vault_approve_from_scope(const char *req_json);

// Legacy helper: derive Bitwarden master key + unwrap UserKey.
char *oni_vault_unwrap_user_key(const char *req_json);

// Decrypt a single Bitwarden cipher field and HPKE-seal it directly to the broker's X25519 public key.
char *oni_vault_decrypt_and_seal_field(const char *req_json);

// Build canonical CBOR Decision and domain-separated signing message.
char *oni_vault_prepare_decision(const char *req_json);

// Assemble canonical CBOR SignedDecision from decision CBOR, 64B low-S ECDSA signature, and sealed envelopes.
char *oni_vault_assemble_signed_decision(const char *req_json);

// Free any string returned by `oni_vault_*` functions (zeroizes heap buffer first).
void oni_vault_free_string(char *ptr);

#ifdef __cplusplus
}
#endif

#endif // ONI_VAULT_CORE_H
