#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H

#ifdef __cplusplus
extern "C" {
#endif

// Verify a broker-signed CBOR descriptor (JSON input) and return a JSON summary string.
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_verify_and_summarize(const char *req_json);

// Derive Bitwarden master key + unwrap UserKey strictly inside Rust (JSON input).
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_unwrap_user_key(const char *req_json);

// Decrypt a Bitwarden cipher field and HPKE-seal it directly to the broker's X25519 public key (JSON input).
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_decrypt_and_seal_field(const char *req_json);

// Build canonical CBOR Decision and domain-separated signing message (JSON input).
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_prepare_decision(const char *req_json);

// Assemble canonical CBOR SignedDecision from decision CBOR, 64B low-S ECDSA signature, and sealed envelopes.
// Caller must free returned pointer with `oni_vault_free_string`.
char *oni_vault_assemble_signed_decision(const char *req_json);

// Free any string returned by `oni_vault_*` functions.
void oni_vault_free_string(char *ptr);

#ifdef __cplusplus
}
#endif

#endif // ONI_VAULT_CORE_H
