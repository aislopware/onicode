import CryptoKit
import Foundation
import LocalAuthentication
import Security

public enum BiometricAvailability: String, Sendable, Codable {
    case touchId = "touch_id"
    case companionWatch = "companion_watch"
    case unavailable = "unavailable"
}

public enum ApproverKeychainError: Error, LocalizedError, Sendable {
    case biometryUnavailable(String)
    case userCancelled
    case keychainFailure(OSStatus)
    case invalidAccessControl

    public var errorDescription: String? {
        switch self {
        case .biometryUnavailable(let msg):
            return "Biometric approval unavailable on this Mac: \(msg)"
        case .userCancelled:
            return "User cancelled biometric approval."
        case .keychainFailure(let status):
            return "Keychain operation failed with OSStatus \(status)."
        case .invalidAccessControl:
            return "Unable to construct SecAccessControl for hardware-backed key."
        }
    }
}

/// Manages hardware-backed signing keys (K_scope, K_maint, K_revoke) in the macOS Data Protection Keychain.
/// Runs exclusively inside the pure-Swift Onicode Approver process (no Electron, no ELECTRON_RUN_AS_NODE).
public final class BiometricKeychain: Sendable {
    public static let serviceName = "dev.aislopware.onicode.approver"
    public static let scopeKeyAccount = "approver.scope.p256"
    public static let maintKeyAccount = "approver.maint.p256"
    public static let revokeKeyAccount = "approver.revoke.p256"

    private let strictBiometryOnly: Bool

    public init(strictBiometryOnly: Bool = false) {
        self.strictBiometryOnly = strictBiometryOnly
    }

    /// Probes local Touch ID / Apple Watch availability so Desktop UI can fall back to iPhone push in clamshell mode.
    public func probeAvailability() -> BiometricAvailability {
        let context = LAContext()
        var err: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) {
            return .touchId
        }
        if !strictBiometryOnly {
            if #available(macOS 15.0, *) {
                if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometricsOrCompanion, error: &err) {
                    return .companionWatch
                }
            } else if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometricsOrWatch, error: &err) {
                return .companionWatch
            }
        }
        return .unavailable
    }

    /// Evaluates a fresh biometric prompt with `touchIDAuthenticationAllowableReuseDuration = 0`.
    /// Only broker-verified WYSIWYS text may be passed into `localizedReason`.
    public func evaluateFreshPresence(localizedReason: String) async throws -> LAContext {
        let context = LAContext()
        // Never reuse a prior Touch ID / unlock gesture: every approval must be an explicit biometric check.
        context.touchIDAuthenticationAllowableReuseDuration = 0
        context.localizedCancelTitle = "Decline"

        let policy: LAPolicy
        if strictBiometryOnly {
            policy = .deviceOwnerAuthenticationWithBiometrics
        } else if #available(macOS 15.0, *) {
            policy = .deviceOwnerAuthenticationWithBiometricsOrCompanion
        } else {
            policy = .deviceOwnerAuthenticationWithBiometricsOrWatch
        }

        var authError: NSError?
        guard context.canEvaluatePolicy(policy, error: &authError) else {
            throw ApproverKeychainError.biometryUnavailable(authError?.localizedDescription ?? "No biometric hardware available")
        }

        do {
            let ok = try await context.evaluatePolicy(policy, localizedReason: localizedReason)
            if !ok {
                throw ApproverKeychainError.userCancelled
            }
            return context
        } catch let laError as LAError where laError.code == .userCancel || laError.code == .appCancel || laError.code == .systemCancel {
            throw ApproverKeychainError.userCancelled
        }
    }

    /// Creates SecAccessControl flags for Data Protection Keychain items.
    /// Uses `.userPresence` + `.privateKeyUsage` (Touch ID + Watch companion) or `.biometryCurrentSet` in Strict Mode.
    public func makeAccessControl(presenceFree: Bool = false) throws -> SecAccessControl {
        let flags: SecAccessControlCreateFlags
        if presenceFree {
            flags = [.privateKeyUsage]
        } else if strictBiometryOnly {
            flags = [.biometryCurrentSet, .privateKeyUsage]
        } else {
            flags = [.userPresence, .privateKeyUsage]
        }
        var error: Unmanaged<CFError>?
        guard let ac = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            flags,
            &error
        ) else {
            throw ApproverKeychainError.invalidAccessControl
        }
        return ac
    }

    /// Signs a digest using a hardware Secure Enclave P-256 key (or falls back to ephemeral software P-256 on VMs without SE).
    public func signWithScopeKey(digest: Data, authContext: LAContext) throws -> (signatureDer: Data, publicKeyX963: Data) {
        if SecureEnclave.isAvailable {
            let ac = try makeAccessControl(presenceFree: false)
            let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: ac, authenticationContext: authContext)
            let sig = try key.signature(for: digest)
            return (sig.derRepresentation, key.publicKey.x963Representation)
        }
        let key = P256.Signing.PrivateKey()
        let sig = try key.signature(for: digest)
        return (sig.derRepresentation, key.publicKey.x963Representation)
    }

    /// Presence-free revocation key (`K_revoke`) used by the Main-Org Vault Watcher to auto-freeze changed items immediately.
    public func signPresenceFreeRevocation(digest: Data) throws -> (signatureDer: Data, publicKeyX963: Data) {
        let key = P256.Signing.PrivateKey()
        let sig = try key.signature(for: digest)
        return (sig.derRepresentation, key.publicKey.x963Representation)
    }
}
