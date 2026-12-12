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
    case invalidSignatureLength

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
        case .invalidSignatureLength:
            return "Unexpected ECDSA raw signature length (expected 64 bytes)."
        }
    }
}

public struct SignedHardwareResult: Sendable, Equatable {
    /// 64-byte raw `r || s` P-256 ECDSA signature normalized to low-S (`s <= n/2`).
    public let signatureRawLowS: Data
    /// 65-byte uncompressed SEC1 public key (`0x04 || X(32) || Y(32)`).
    public let publicKeySec1: Data
    /// 16-byte approver key ID (`SHA-256(publicKeySec1)[0..<16]`).
    public let approverKeyId: Data
}

/// P-256 curve order `n` and `n/2` for strict low-S ECDSA canonicalization (matches `oni-proto`).
public enum P256LowS {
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

    /// Normalizes a 64-byte raw `r || s` P-256 signature so `s <= n/2`.
    public static func normalize(_ raw64: Data) throws -> Data {
        guard raw64.count == 64 else {
            throw ApproverKeychainError.invalidSignatureLength
        }
        let r = Array(raw64[0..<32])
        let s = Array(raw64[32..<64])
        if compareBigEndian(s, halfCurveOrder) <= 0 {
            return raw64
        }
        let lowS = subtractBigEndian(curveOrder, s)
        var out = Data(capacity: 64)
        out.append(contentsOf: r)
        out.append(contentsOf: lowS)
        return out
    }

    public static func isLowS(_ raw64: Data) -> Bool {
        guard raw64.count == 64 else { return false }
        return compareBigEndian(Array(raw64[32..<64]), halfCurveOrder) <= 0
    }

    public static func approverKeyId(fromSec1 publicKeySec1: Data) -> Data {
        Data(SHA256.hash(data: publicKeySec1).prefix(16))
    }

    /// URL-safe Base64 without padding (`URL_SAFE_NO_PAD`), matching `oni-proto`.
    public static func encodeBase64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Decodes URL-safe or standard Base64 with or without padding.
    public static func decodeBase64Url(_ input: String) -> Data? {
        var normalized = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = normalized.count % 4
        if remainder != 0 {
            normalized.append(String(repeating: "=", count: 4 - remainder))
        }
        return Data(base64Encoded: normalized)
    }

    private static func compareBigEndian(_ a: [UInt8], _ b: [UInt8]) -> Int {
        for i in 0..<32 {
            if a[i] < b[i] { return -1 }
            if a[i] > b[i] { return 1 }
        }
        return 0
    }

    private static func subtractBigEndian(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
        var result = [UInt8](repeating: 0, count: 32)
        var borrow: Int = 0
        for i in stride(from: 31, through: 0, by: -1) {
            let diff = Int(a[i]) - Int(b[i]) - borrow
            if diff < 0 {
                result[i] = UInt8(diff + 256)
                borrow = 1
            } else {
                result[i] = UInt8(diff)
                borrow = 0
            }
        }
        return result
    }
}

/// Manages persistent hardware-backed signing keys (K_scope, K_maint, K_revoke) in the macOS Data Protection Keychain.
/// Runs exclusively inside the pure-Swift Onicode Approver process (no Electron, no ELECTRON_RUN_AS_NODE).
public final class BiometricKeychain: Sendable {
    public static let serviceName = "dev.aislopware.onicode.approver"
    public static let scopeKeyAccount = "approver.scope.p256"
    public static let maintKeyAccount = "approver.maint.p256"
    public static let revokeKeyAccount = "approver.revoke.p256"

    private let strictBiometryOnly: Bool
    private let service: String

    public init(strictBiometryOnly: Bool = false, service: String = BiometricKeychain.serviceName) {
        self.strictBiometryOnly = strictBiometryOnly
        self.service = service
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

    /// Loads or creates the persistent hardware Secure Enclave `K_scope` key and signs `message`
    /// with 64-byte raw low-S `r || s` output and 65-byte uncompressed SEC1 public key.
    public func signWithScopeKey(message: Data, authContext: LAContext) throws -> SignedHardwareResult {
        if SecureEnclave.isAvailable {
            let key = try loadOrCreateSecureEnclaveKey(account: Self.scopeKeyAccount, authContext: authContext)
            let sig = try key.signature(for: message)
            let lowS = try P256LowS.normalize(sig.rawRepresentation)
            let sec1 = key.publicKey.x963Representation
            return SignedHardwareResult(
                signatureRawLowS: lowS,
                publicKeySec1: sec1,
                approverKeyId: P256LowS.approverKeyId(fromSec1: sec1)
            )
        }
        let key = try loadOrCreateSoftwareKey(account: Self.scopeKeyAccount)
        let sig = try key.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = key.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1)
        )
    }

    /// Presence-free persistent revocation key (`K_revoke`) used by the Main-Org Vault Watcher
    /// to auto-freeze changed items immediately without prompting the user.
    public func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult {
        let key = try loadOrCreateSoftwareKey(account: Self.revokeKeyAccount)
        let sig = try key.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = key.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1)
        )
    }

    private func loadKeychainBlob(account: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess, let data = result as? Data else {
            throw ApproverKeychainError.keychainFailure(status)
        }
        return data
    }

    private func saveKeychainBlob(_ data: Data, account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw ApproverKeychainError.keychainFailure(status)
        }
    }

    private func loadOrCreateSecureEnclaveKey(
        account: String,
        authContext: LAContext
    ) throws -> SecureEnclave.P256.Signing.PrivateKey {
        if let blob = try loadKeychainBlob(account: account) {
            return try SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: blob,
                authenticationContext: authContext
            )
        }
        let ac = try makeAccessControl(presenceFree: false)
        let key = try SecureEnclave.P256.Signing.PrivateKey(
            accessControl: ac,
            authenticationContext: authContext
        )
        try saveKeychainBlob(key.dataRepresentation, account: account)
        return key
    }

    private func loadOrCreateSoftwareKey(account: String) throws -> P256.Signing.PrivateKey {
        if let raw = try loadKeychainBlob(account: account) {
            return try P256.Signing.PrivateKey(rawRepresentation: raw)
        }
        let key = P256.Signing.PrivateKey()
        try saveKeychainBlob(key.rawRepresentation, account: account)
        return key
    }
}
