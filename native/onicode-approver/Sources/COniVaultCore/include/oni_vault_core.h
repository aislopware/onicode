#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Verify a broker-signed CBOR descriptor and return a JSON summary string (caller frees via oni_vault_free_string).
char *oni_vault_verify_and_summarize(
    const uint8_t *signed_desc_ptr,
    size_t signed_desc_len,
    const uint8_t *broker_pk_ptr,
    size_t broker_pk_len,
    int prod_mode
);

// Derive master key + unwrap Bitwarden UserKey inside Rust; returns JSON or NULL on error.
char *oni_vault_unwrap_user_key(
    const char *email_cstr,
    const char *password_cstr,
    uint32_t kdf_type,
    uint32_t iterations,
    uint32_t memory_mib,
    uint32_t parallelism,
    const char *enc_user_key_cstr
);

// Decrypt a Bitwarden cipher field and HPKE-seal it directly to the broker's X25519 public key.
char *oni_vault_decrypt_and_seal_field(
    const uint8_t *user_key_ptr,
    size_t user_key_len,
    const char *enc_field_cstr,
    const uint8_t *broker_kem_pk_ptr,
    size_t broker_kem_pk_len,
    const uint8_t *desc_hash_ptr,
    size_t desc_hash_len,
    uint32_t field_idx,
    const uint8_t *approver_kid_ptr,
    size_t approver_kid_len
);

void oni_vault_free_string(char *ptr);

#ifdef __cplusplus
}
#endif

#endif // ONI_VAULT_CORE_H
