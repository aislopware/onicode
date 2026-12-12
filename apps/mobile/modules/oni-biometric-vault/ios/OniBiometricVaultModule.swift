import CryptoKit
import ExpoModulesCore
import Foundation
import LocalAuthentication
import Security

private enum OniBiometricVaultError: Error, LocalizedError {
  case biometryUnavailable(String)
  case invalidPayload
  case userCancelled
  case signingFailed(String)
  case keyInvalidated

  var errorDescription: String? {
    switch self {
    case .biometryUnavailable(let msg):
      return "Biometric authentication unavailable: \(msg)"
    case .invalidPayload:
      return "Invalid base64url payload."
    case .userCancelled:
      return "Biometric approval was cancelled."
    case .signingFailed(let msg):
      return "Secure Enclave signing failed: \(msg)"
    case .keyInvalidated:
      return "Biometric key was invalidated by enrollment change. Re-pair this device."
    }
  }
}

private enum P256Wire {
  static let curveOrder: [UInt8] = [
    0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00,
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xBC, 0xE6, 0xFA, 0xAD, 0xA7, 0x17, 0x9E, 0x84,
    0xF3, 0xB9, 0xCA, 0xC2, 0xFC, 0x63, 0x25, 0x51,
  ]

  static let halfCurveOrder: [UInt8] = [
    0x7F, 0xFF, 0xFF, 0xFF, 0x80, 0x00, 0x00, 0x00,
    0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xDE, 0x73, 0x7D, 0x56, 0xD3, 0x8B, 0xCF, 0x42,
    0x79, 0xDC, 0xE5, 0x61, 0x7E, 0x31, 0x92, 0xA8,
  ]

  static func normalizeLowS(_ raw64: Data) throws -> Data {
    guard raw64.count == 64 else {
      throw OniBiometricVaultError.signingFailed("Unexpected ECDSA raw signature length")
    }
    let r = Array(raw64[0..<32])
    let s = Array(raw64[32..<64])
    var isHigh = false
    for i in 0..<32 {
      if s[i] > halfCurveOrder[i] { isHigh = true; break }
      if s[i] < halfCurveOrder[i] { break }
    }
    if !isHigh { return raw64 }
    var lowS = [UInt8](repeating: 0, count: 32)
    var borrow = 0
    for i in stride(from: 31, through: 0, by: -1) {
      let diff = Int(curveOrder[i]) - Int(s[i]) - borrow
      if diff < 0 {
        lowS[i] = UInt8(diff + 256)
        borrow = 1
      } else {
        lowS[i] = UInt8(diff)
        borrow = 0
      }
    }
    var out = Data(capacity: 64)
    out.append(contentsOf: r)
    out.append(contentsOf: lowS)
    return out
  }

  static func decodeBase64Url(_ input: String) -> Data? {
    var normalized = input
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let rem = normalized.count % 4
    if rem != 0 {
      normalized.append(String(repeating: "=", count: 4 - rem))
    }
    return Data(base64Encoded: normalized)
  }

  static func encodeBase64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

/// Hardware-backed biometric approver for iOS.
/// - Persists a single Secure Enclave P-256 key (`K_scope`) in Keychain with `.biometryCurrentSet`.
/// - Sets `touchIDAuthenticationAllowableReuseDuration = 0` so unlock biometrics are never reused.
/// - Emits 64-byte raw low-S `r || s`, 65-byte uncompressed SEC1 pubkey, and URL_SAFE_NO_PAD Base64URL.
/// - Never exposes private signing keys or Bitwarden vault keys into the Hermes JS runtime.
public final class OniBiometricVaultModule: Module {
  private static let maxReasonChars = 150
  private static let keychainService = "dev.aislopware.onicode.mobile.approver"
  private static let scopeKeyAccount = "approver.scope.p256"

  private func loadKeychainBlob() -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.scopeKeyAccount,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    guard status == errSecSuccess, let data = result as? Data else {
      return nil
    }
    return data
  }

  private func saveKeychainBlob(_ data: Data) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.scopeKeyAccount,
    ]
    SecItemDelete(query as CFDictionary)
    var add = query
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let status = SecItemAdd(add as CFDictionary, nil)
    guard status == errSecSuccess else {
      throw OniBiometricVaultError.signingFailed("Keychain store failed (\(status))")
    }
  }

  private func deleteKeychainBlob() {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.scopeKeyAccount,
    ]
    SecItemDelete(query as CFDictionary)
  }

  private func signWithPersistedKey(
    messageData: Data,
    context: LAContext
  ) throws -> (rawLowS: Data, publicKeySec1: Data) {
    if SecureEnclave.isAvailable {
      let key = try loadOrCreateSecureEnclaveKey(context: context)
      let sig = try key.signature(for: messageData)
      return (try P256Wire.normalizeLowS(sig.rawRepresentation), key.publicKey.x963Representation)
    }
    let key: P256.Signing.PrivateKey
    if let raw = loadKeychainBlob() {
      key = try P256.Signing.PrivateKey(rawRepresentation: raw)
    } else {
      key = P256.Signing.PrivateKey()
      try saveKeychainBlob(key.rawRepresentation)
    }
    let sig = try key.signature(for: messageData)
    return (try P256Wire.normalizeLowS(sig.rawRepresentation), key.publicKey.x963Representation)
  }

  private func loadOrCreateSecureEnclaveKey(
    context: LAContext
  ) throws -> SecureEnclave.P256.Signing.PrivateKey {
    if let blob = loadKeychainBlob() {
      do {
        return try SecureEnclave.P256.Signing.PrivateKey(
          dataRepresentation: blob,
          authenticationContext: context
        )
      } catch {
        deleteKeychainBlob()
        throw OniBiometricVaultError.keyInvalidated
      }
    }
    var acError: Unmanaged<CFError>?
    guard let ac = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      [.biometryCurrentSet, .privateKeyUsage],
      &acError
    ) else {
      throw OniBiometricVaultError.signingFailed("SecAccessControl creation failed")
    }
    let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: ac, authenticationContext: context)
    try saveKeychainBlob(key.dataRepresentation)
    return key
  }

  public func definition() -> ModuleDefinition {
    Name("OniBiometricVault")

    AsyncFunction("probeBiometry") { () -> [String: Any] in
      let context = LAContext()
      var authError: NSError?
      let available = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError)
      let kind: String
      switch context.biometryType {
      case .faceID:
        kind = "face_id"
      case .touchID:
        kind = "touch_id"
      case .opticID:
        kind = "optic_id"
      default:
        kind = "unavailable"
      }
      return [
        "available": available,
        "biometryType": kind,
        "secureEnclave": SecureEnclave.isAvailable,
      ]
    }

    AsyncFunction("verifyBrokerEd25519") { (brokerPkB64Url: String, domainTag: String, payloadB64Url: String, sigB64Url: String) -> Bool in
      guard
        let pkBytes = P256Wire.decodeBase64Url(brokerPkB64Url),
        let payload = P256Wire.decodeBase64Url(payloadB64Url),
        let sig = P256Wire.decodeBase64Url(sigB64Url),
        let pubKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pkBytes)
      else {
        return false
      }
      var msg = Data(domainTag.utf8)
      msg.append(0x00)
      msg.append(payload)
      return pubKey.isValidSignature(sig, for: msg)
    }

    AsyncFunction("signApprovalDecision") { (requestId: String, verifiedSummary: String, messageB64Url: String) async throws -> [String: Any] in
      guard let messageData = P256Wire.decodeBase64Url(messageB64Url), !messageData.isEmpty else {
        throw OniBiometricVaultError.invalidPayload
      }

      let context = LAContext()
      // Anti-clickjacking: never allow reusing the device unlock scan.
      context.touchIDAuthenticationAllowableReuseDuration = 0
      context.localizedCancelTitle = "Decline"

      var authError: NSError?
      guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) else {
        throw OniBiometricVaultError.biometryUnavailable(authError?.localizedDescription ?? "Unavailable")
      }

      let clampedReason = verifiedSummary.count <= Self.maxReasonChars
        ? verifiedSummary
        : String(verifiedSummary.prefix(Self.maxReasonChars - 1)) + "…"

      do {
        let ok = try await context.evaluatePolicy(
          .deviceOwnerAuthenticationWithBiometrics,
          localizedReason: clampedReason
        )
        if !ok {
          throw OniBiometricVaultError.userCancelled
        }
      } catch let laError as LAError where laError.code == .userCancel || laError.code == .appCancel || laError.code == .systemCancel {
        throw OniBiometricVaultError.userCancelled
      }

      let (rawLowS, publicKeySec1) = try self.signWithPersistedKey(
        messageData: messageData,
        context: context
      )

      let keyId = Data(SHA256.hash(data: publicKeySec1).prefix(16))

      return [
        "requestId": requestId,
        "signatureRawLowSB64Url": P256Wire.encodeBase64Url(rawLowS),
        "publicKeySec1B64Url": P256Wire.encodeBase64Url(publicKeySec1),
        "approverKeyIdB64Url": P256Wire.encodeBase64Url(keyId),
        "biometryType": context.biometryType == .faceID ? "face_id" : "touch_id",
      ]
    }
  }
}
