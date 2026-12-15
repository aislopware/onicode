#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H

#ifdef __cplusplus
extern "C" {
#endif

// Generic panic-safe JSON operation dispatcher for all oni-vault-core operations:
//   verify_and_summarize, bitwarden_sync, list_scope_items, approve_from_scope,
//   prepare_decision, assemble_signed_decision, prepare_catalog_publish,
//   assemble_catalog_publish, prepare_overnight_pass, assemble_overnight_pass,
//   prepare_admin_action, assemble_admin_action, prepare_pairing,
//   assemble_pairing, parse_pair_uri.
// Caller must free returned pointer with oni_vault_free_string.
char *oni_vault_call(const char *op, const char *req_json);

char *oni_vault_verify_and_summarize(const char *req_json);
char *oni_vault_bitwarden_sync(const char *req_json);
char *oni_vault_list_scope_items(const char *req_json);
char *oni_vault_approve_from_scope(const char *req_json);
char *oni_vault_prepare_decision(const char *req_json);
char *oni_vault_assemble_signed_decision(const char *req_json);

// Free any string returned by oni_vault_* functions (zeroizes heap buffer first).
void oni_vault_free_string(char *ptr);

#ifdef __cplusplus
}
#endif

#endif // ONI_VAULT_CORE_H
