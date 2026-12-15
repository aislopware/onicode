#!/usr/bin/env bash
set -euo pipefail

module_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_dir=$(cd "$module_dir/../../../.." && pwd)
sdk=$(xcrun --sdk macosx --show-sdk-path)
compiler=$(xcrun --find swiftc)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT

MACOSX_DEPLOYMENT_TARGET=14.0 cargo build --locked -p oni-vault-core --manifest-path "$repo_dir/native/onicode-broker/Cargo.toml"

header_dir="$output/COniVaultCore"
mkdir -p "$header_dir"
cat >"$header_dir/oni_vault_core.h" <<'HEADER'
#ifndef ONI_VAULT_CORE_H
#define ONI_VAULT_CORE_H
#ifdef __cplusplus
extern "C" {
#endif
char *oni_vault_call(const char *op, const char *req_json);
void oni_vault_free_string(char *ptr);
#ifdef __cplusplus
}
#endif
#endif
HEADER

cat >"$header_dir/module.modulemap" <<'MODULEMAP'
module COniVaultCore {
    header "oni_vault_core.h"
    export *
}
MODULEMAP

"$compiler" -O \
  -target "$(uname -m)-apple-macosx14.0" \
  -sdk "$sdk" \
  -module-cache-path "$output/module-cache" \
  -I "$header_dir" \
  "$repo_dir/native/onicode-broker/target/debug/liboni_vault_core.a" \
  -framework CryptoKit \
  -framework Foundation \
  -framework LocalAuthentication \
  -framework Security \
  "$module_dir/ios/OniVaultCoreBridge.swift" \
  "$module_dir/ios/OniVaultKeychain.swift" \
  "$module_dir/ios/OniVaultStateStore.swift" \
  "$module_dir/ios/OniBiometricVaultEngine.swift" \
  "$module_dir/tests/ios/main.swift" \
  -o "$output/oni-biometric-vault-ios-tests"

"$output/oni-biometric-vault-ios-tests"
