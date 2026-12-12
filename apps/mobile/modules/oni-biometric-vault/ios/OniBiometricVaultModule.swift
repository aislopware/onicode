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

  var errorDescription: String? {
    switch self {
    case .biometryUnavailable(let msg):
      return "Biometric authentication unavailable: \(msg)"
    case .invalidPayload:
      return "Invalid base64 descriptor digest."
    case .userCancelled:
      return "Biometric approval was cancelled."
    case .signingFailed(let msg):
      return "Secure Enclave signing failed: \(msg)"
    }
  }
}

/// Hardware-backed biometric approver for iOS.
/// - Enforces `.biometryCurrentSet` (invalidates on Face ID/Touch ID enrollment changes).
/// - Sets `touchIDAuthenticationAllowableReuseDuration = 0` so unlock biometrics are never reused.
/// - Never exposes private signing keys or Bitwarden vault keys into the Hermes JS runtime.
public final class OniBiometricVaultModule: Module {
  private static let maxReasonChars = 150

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

    AsyncFunction("signApprovalDecision") { (requestId: String, verifiedSummary: String, digestB64: String) async throws -> [String: Any] in
      guard let digestData = Data(base64Encoded: digestB64), !digestData.isEmpty else {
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

      let signatureDer: Data
      let publicKeyX963: Data

      if SecureEnclave.isAvailable {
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
        let sig = try key.signature(for: digestData)
        signatureDer = sig.derRepresentation
        publicKeyX963 = key.publicKey.x963Representation
      } else {
        // iOS Simulator fallback (no hardware Secure Enclave).
        let key = P256.Signing.PrivateKey()
        let sig = try key.signature(for: digestData)
        signatureDer = sig.derRepresentation
        publicKeyX963 = key.publicKey.x963Representation
      }

      return [
        "requestId": requestId,
        "signatureDerB64": signatureDer.base64EncodedString(),
        "publicKeyX963B64": publicKeyX963.base64EncodedString(),
        "biometryType": context.biometryType == .faceID ? "face_id" : "touch_id",
      ]
    }
  }
}
