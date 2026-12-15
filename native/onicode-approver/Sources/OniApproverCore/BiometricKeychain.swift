import CryptoKit
import Foundation
import LocalAuthentication
import Security

public enum BiometricAvailability: String, Sendable, Codable {
    case touchId = "touch_id"
    case companionWatch = "companion_watch"
    case unavailable = "unavailable"
}

public enum KeyProtectionLevel: String, Sendable, Codable {
    case secureEnclave = "secure_enclave"
    case secureEnclaveLoginKeychain = "secure_enclave_login_keychain"
    case dataProtectionSoftware = "data_protection_software"
    case legacyKeychainDev = "legacy_keychain_dev"

    public var usesHardwareSecureEnclave: Bool {
        self == .secureEnclave || self == .secureEnclaveLoginKeychain
    }

    public var usesDataProtectionKeychain: Bool {
        self == .secureEnclave || self == .dataProtectionSoftware
    }
}

public enum ApproverKeychainError: Error, LocalizedError, Sendable {
    case biometryUnavailable(String)
    case userCancelled
    case keychainFailure(OSStatus)
    case invalidAccessControl
    case invalidSignatureLength
    case randomGenerationFailed(OSStatus)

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
        case .randomGenerationFailed(let status):
            return "SecRandomCopyBytes failed with OSStatus \(status)."
        }
    }
}

/// Proof token returned only after a fresh `LAContext.evaluatePolicy` succeeds with
/// `touchIDAuthenticationAllowableReuseDuration = 0`.
public final class VerifiedPresenceToken: @unchecked Sendable {
    public let context: LAContext?
    public let evaluatedAt: Date

    internal init(context: LAContext?) {
        self.context = context
        self.evaluatedAt = Date()
    }
}

public struct SignedHardwareResult: Sendable, Equatable {
    /// 64-byte raw `r || s` P-256 ECDSA signature normalized to low-S (`s <= n/2`).
    public let signatureRawLowS: Data
    /// 65-byte uncompressed SEC1 public key (`0x04 || X(32) || Y(32)`).
    public let publicKeySec1: Data
    /// 16-byte approver key ID (`SHA-256(publicKeySec1)[0..<16]`).
    public let approverKeyId: Data
    /// Actual protection tier used for this signature (explicitly surfaced; never hidden).
    public let keyProtection: KeyProtectionLevel

    public init(
        signatureRawLowS: Data,
        publicKeySec1: Data,
        approverKeyId: Data,
        keyProtection: KeyProtectionLevel = .secureEnclave
    ) {
        self.signatureRawLowS = signatureRawLowS
        self.publicKeySec1 = publicKeySec1
        self.approverKeyId = approverKeyId
        self.keyProtection = keyProtection
    }
}

public struct ApproverPublicKeys: Sendable, Equatable, Codable {
    public let approverKeyId: Data
    public let sigPublicKeySec1: Data
    public let revokePublicKeySec1: Data
    public let keyProtection: KeyProtectionLevel

    public init(
        approverKeyId: Data,
        sigPublicKeySec1: Data,
        revokePublicKeySec1: Data,
        keyProtection: KeyProtectionLevel
    ) {
        self.approverKeyId = approverKeyId
        self.sigPublicKeySec1 = sigPublicKeySec1
        self.revokePublicKeySec1 = revokePublicKeySec1
        self.keyProtection = keyProtection
    }
}

/// Abstraction over hardware Keychain signing + symmetric keyring/integrity keys
/// (`K_sig`, `K_revoke`, `K_maint`, `K_scope`, `K_state`) so `ApproverEngine` runs
/// identically in production (Touch ID / Secure Enclave) and automated tests.
public protocol ApproverSigner: Sendable {
    func probeAvailability() -> BiometricAvailability
    func probeKeyProtection() -> KeyProtectionLevel
    func publicKeys() throws -> ApproverPublicKeys
    func existingPublicKeys() -> ApproverPublicKeys?
    func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken
    func signWithSigKey(message: Data, presence: VerifiedPresenceToken) throws -> SignedHardwareResult
    func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult
    func loadOrCreateMaintKey() throws -> Data
    func loadOrCreateScopeKey() throws -> Data
    /// 32-byte Keychain-held HMAC key used to authenticate `state.json` (pinned brokers, counters, pins).
    func loadOrCreateStateMacKey() throws -> Data
}

public extension ApproverSigner {
    func existingPublicKeys() -> ApproverPublicKeys? { nil }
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

/// Manages persistent hardware-backed signing keys (`K_sig`, `K_revoke`), keyring encryption keys
/// (`K_maint`, `K_scope`), and state integrity key (`K_state`) in the macOS Keychain.
/// Runs exclusively inside the pure-Swift Onicode Approver process (no Electron, no ELECTRON_RUN_AS_NODE).
public final class BiometricKeychain: ApproverSigner, @unchecked Sendable {
    public static let serviceName = "dev.aislopware.onicode.approver"
    public static let debugServiceName = "dev.aislopware.onicode.approver.debug"
    public static let sigKeyAccount = "approver.sig.p256"
    public static let sigKeyPublicAccount = "approver.sig.p256.pub"
    public static let strictSigKeyAccount = "approver.sig.p256.strict"
    public static let strictSigKeyPublicAccount = "approver.sig.p256.strict.pub"
    public static let revokeKeyAccount = "approver.revoke.p256"
    public static let revokeKeyPublicAccount = "approver.revoke.p256.pub"
    public static let maintKeyAccount = "approver.maint.aes256"
    public static let scopeKeyAccount = "approver.scope.aes256"
    public static let stateMacKeyAccount = "approver.state.hmac256"

    private let strictBiometryOnly: Bool
    private let service: String
    private let lock = NSLock()

    public init(strictBiometryOnly: Bool = false, service: String = BiometricKeychain.serviceName) {
        self.strictBiometryOnly = strictBiometryOnly
        self.service = service
    }

    private var activeSigKeyAccount: String {
        strictBiometryOnly ? Self.strictSigKeyAccount : Self.sigKeyAccount
    }

    private var activeSigKeyPublicAccount: String {
        strictBiometryOnly ? Self.strictSigKeyPublicAccount : Self.sigKeyPublicAccount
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

    /// Inspects this process's own signed code entitlements to determine whether
    /// `kSecUseDataProtectionKeychain` is authorized (requires `com.apple.application-identifier`,
    /// `keychain-access-groups`, or App Sandbox; otherwise `SecItemAdd` fails with `-34018`).
    private func hasDataProtectionEntitlement() -> Bool {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else {
            return false
        }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else {
            return false
        }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(
            staticCode,
            SecCSFlags(rawValue: kSecCSSigningInformation),
            &info
        ) == errSecSuccess,
            let dict = info as? [String: Any],
            let ents = dict[kSecCodeInfoEntitlementsDict as String] as? [String: Any]
        else {
            return false
        }
        if ents["com.apple.application-identifier"] != nil
            || ents["application-identifier"] != nil
            || ents["keychain-access-groups"] != nil
        {
            return true
        }
        if let sandbox = ents["com.apple.security.app-sandbox"] as? Bool, sandbox {
            return true
        }
        return false
    }

    /// Probes whether Data Protection Keychain & Secure Enclave are available to this signed bundle.
    /// Explicitly distinguishes hardware Secure Enclave + Data Protection vs Secure Enclave + Login Keychain
    /// vs software-only fallback; never hides degraded protection.
    public func probeKeyProtection() -> KeyProtectionLevel {
        let hasDataProtection = hasDataProtectionEntitlement()
        if SecureEnclave.isAvailable {
            return hasDataProtection ? .secureEnclave : .secureEnclaveLoginKeychain
        }
        return hasDataProtection ? .dataProtectionSoftware : .legacyKeychainDev
    }

    /// Evaluates a fresh biometric prompt with `touchIDAuthenticationAllowableReuseDuration = 0`.
    /// Only broker-verified WYSIWYS text may be passed into `localizedReason`.
    public func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken {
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
            return VerifiedPresenceToken(context: context)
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

    /// Returns persistent public keys for `K_sig` and `K_revoke`, creating them if absent.
    /// Public keys are non-secret and cached separately so `probe` never triggers a Touch ID prompt.
    public func publicKeys() throws -> ApproverPublicKeys {
        lock.lock()
        defer { lock.unlock() }
        let protection = probeKeyProtection()
        let sigPub = try ensurePublicKey(
            keyAccount: activeSigKeyAccount,
            pubAccount: activeSigKeyPublicAccount,
            presenceFree: false,
            protection: protection
        )
        let revokePub = try ensurePublicKey(
            keyAccount: Self.revokeKeyAccount,
            pubAccount: Self.revokeKeyPublicAccount,
            presenceFree: true,
            protection: protection
        )
        return ApproverPublicKeys(
            approverKeyId: P256LowS.approverKeyId(fromSec1: sigPub),
            sigPublicKeySec1: sigPub,
            revokePublicKeySec1: revokePub,
            keyProtection: protection
        )
    }

    /// Signs `message` with `K_sig`. Always requires a fresh `VerifiedPresenceToken` with an
    /// evaluated `LAContext` on BOTH Secure Enclave and software-key hosts.
    /// Never silently switches between Secure Enclave and software keys.
    public func signWithSigKey(message: Data, presence: VerifiedPresenceToken) throws -> SignedHardwareResult {
        lock.lock()
        defer { lock.unlock() }
        guard let authContext = presence.context else {
            throw ApproverKeychainError.biometryUnavailable(
                "Fresh Touch ID / Watch authentication context is required for K_sig signing."
            )
        }
        let protection = probeKeyProtection()
        if protection.usesHardwareSecureEnclave {
            let key = try loadOrCreateSecureEnclaveKey(
                account: activeSigKeyAccount,
                pubAccount: activeSigKeyPublicAccount,
                presenceFree: false,
                useDataProtection: protection.usesDataProtectionKeychain,
                authContext: authContext
            )
            let sig = try key.signature(for: message)
            let lowS = try P256LowS.normalize(sig.rawRepresentation)
            let sec1 = key.publicKey.x963Representation
            return SignedHardwareResult(
                signatureRawLowS: lowS,
                publicKeySec1: sec1,
                approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
                keyProtection: protection
            )
        }
        let key = try loadOrCreateSoftwareKey(
            account: activeSigKeyAccount,
            pubAccount: activeSigKeyPublicAccount,
            useDataProtection: protection.usesDataProtectionKeychain
        )
        let sig = try key.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = key.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
            keyProtection: protection
        )
    }

    /// Presence-free persistent revocation key (`K_revoke`) used by the Main-Org Vault Watcher
    /// and emergency kill switch to revoke/freeze immediately without prompting the user.
    public func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult {
        lock.lock()
        defer { lock.unlock() }
        let protection = probeKeyProtection()
        if protection.usesHardwareSecureEnclave {
            let key = try loadOrCreateSecureEnclaveKey(
                account: Self.revokeKeyAccount,
                pubAccount: Self.revokeKeyPublicAccount,
                presenceFree: true,
                useDataProtection: protection.usesDataProtectionKeychain,
                authContext: nil
            )
            let sig = try key.signature(for: message)
            let lowS = try P256LowS.normalize(sig.rawRepresentation)
            let sec1 = key.publicKey.x963Representation
            return SignedHardwareResult(
                signatureRawLowS: lowS,
                publicKeySec1: sec1,
                approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
                keyProtection: protection
            )
        }
        let key = try loadOrCreateSoftwareKey(
            account: Self.revokeKeyAccount,
            pubAccount: Self.revokeKeyPublicAccount,
            useDataProtection: protection.usesDataProtectionKeychain
        )
        let sig = try key.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = key.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
            keyProtection: protection
        )
    }

    public func existingPublicKeys() -> ApproverPublicKeys? {
        lock.lock()
        defer { lock.unlock() }
        let protection = probeKeyProtection()
        let useDataProtection = protection.usesDataProtectionKeychain
        guard let sigSec1 = try? loadKeychainBlob(account: activeSigKeyPublicAccount, useDataProtection: useDataProtection),
              sigSec1.count == 65,
              let revSec1 = try? loadKeychainBlob(account: Self.revokeKeyPublicAccount, useDataProtection: useDataProtection),
              revSec1.count == 65
        else {
            return nil
        }
        return ApproverPublicKeys(
            approverKeyId: P256LowS.approverKeyId(fromSec1: sigSec1),
            sigPublicKeySec1: sigSec1,
            revokePublicKeySec1: revSec1,
            keyProtection: protection
        )
    }

    public func loadOrCreateMaintKey() throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let useDataProtection = probeKeyProtection().usesDataProtectionKeychain
        return try loadOrCreateSymmetricKey(account: Self.maintKeyAccount, useDataProtection: useDataProtection)
    }

    public func loadOrCreateScopeKey() throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let useDataProtection = probeKeyProtection().usesDataProtectionKeychain
        return try loadOrCreateSymmetricKey(account: Self.scopeKeyAccount, useDataProtection: useDataProtection)
    }

    public func loadOrCreateStateMacKey() throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let useDataProtection = probeKeyProtection().usesDataProtectionKeychain
        return try loadOrCreateSymmetricKey(account: Self.stateMacKeyAccount, useDataProtection: useDataProtection)
    }

    // MARK: - Internal Keychain Helpers

    private func loadOrCreateSymmetricKey(account: String, useDataProtection: Bool) throws -> Data {
        if let existing = try loadKeychainBlob(account: account, useDataProtection: useDataProtection), existing.count == 32 {
            return existing
        }
        var bytes = Data(count: 32)
        let status = bytes.withUnsafeMutableBytes { buf in
            SecRandomCopyBytes(kSecRandomDefault, 32, buf.baseAddress!)
        }
        guard status == errSecSuccess else {
            throw ApproverKeychainError.randomGenerationFailed(status)
        }
        let added = try addKeychainBlobIfAbsent(bytes, account: account, useDataProtection: useDataProtection)
        if added {
            return bytes
        }
        guard let winner = try loadKeychainBlob(account: account, useDataProtection: useDataProtection),
              winner.count == 32
        else {
            throw ApproverKeychainError.keychainFailure(errSecDecode)
        }
        return winner
    }

    private func ensurePublicKey(
        keyAccount: String,
        pubAccount: String,
        presenceFree: Bool,
        protection: KeyProtectionLevel
    ) throws -> Data {
        let useDataProtection = protection.usesDataProtectionKeychain
        if let cached = try loadKeychainBlob(account: pubAccount, useDataProtection: useDataProtection),
           cached.count == 65
        {
            return cached
        }
        if protection.usesHardwareSecureEnclave {
            let key = try loadOrCreateSecureEnclaveKey(
                account: keyAccount,
                pubAccount: pubAccount,
                presenceFree: presenceFree,
                useDataProtection: useDataProtection,
                authContext: nil
            )
            return key.publicKey.x963Representation
        }
        let key = try loadOrCreateSoftwareKey(
            account: keyAccount,
            pubAccount: pubAccount,
            useDataProtection: useDataProtection
        )
        return key.publicKey.x963Representation
    }

    private func loadKeychainBlob(account: String, useDataProtection: Bool) throws -> Data? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain as String] = true
        }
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

    /// Atomically inserts a Keychain item only if absent (`errSecDuplicateItem` returns `false`),
    /// preventing concurrent processes from overwriting an already-created hardware/symmetric key.
    private func addKeychainBlobIfAbsent(_ data: Data, account: String, useDataProtection: Bool) throws -> Bool {
        var add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        if useDataProtection {
            add[kSecUseDataProtectionKeychain as String] = true
        }
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecSuccess {
            return true
        }
        if status == errSecDuplicateItem {
            return false
        }
        throw ApproverKeychainError.keychainFailure(status)
    }

    private func saveKeychainBlob(_ data: Data, account: String, useDataProtection: Bool) throws {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain as String] = true
        }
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
        pubAccount: String,
        presenceFree: Bool,
        useDataProtection: Bool,
        authContext: LAContext?
    ) throws -> SecureEnclave.P256.Signing.PrivateKey {
        if let blob = try loadKeychainBlob(account: account, useDataProtection: useDataProtection) {
            let key = try SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: blob,
                authenticationContext: authContext
            )
            _ = try? addKeychainBlobIfAbsent(key.publicKey.x963Representation, account: pubAccount, useDataProtection: useDataProtection)
            return key
        }
        let ac = try makeAccessControl(presenceFree: presenceFree)
        let candidate = try SecureEnclave.P256.Signing.PrivateKey(
            accessControl: ac,
            authenticationContext: authContext
        )
        let added = try addKeychainBlobIfAbsent(candidate.dataRepresentation, account: account, useDataProtection: useDataProtection)
        let activeKey: SecureEnclave.P256.Signing.PrivateKey
        if added {
            activeKey = candidate
        } else if let winnerBlob = try loadKeychainBlob(account: account, useDataProtection: useDataProtection) {
            activeKey = try SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: winnerBlob,
                authenticationContext: authContext
            )
        } else {
            throw ApproverKeychainError.keychainFailure(errSecItemNotFound)
        }
        try saveKeychainBlob(activeKey.publicKey.x963Representation, account: pubAccount, useDataProtection: useDataProtection)
        return activeKey
    }

    private func loadOrCreateSoftwareKey(
        account: String,
        pubAccount: String,
        useDataProtection: Bool
    ) throws -> P256.Signing.PrivateKey {
        if let raw = try loadKeychainBlob(account: account, useDataProtection: useDataProtection) {
            let key = try P256.Signing.PrivateKey(rawRepresentation: raw)
            _ = try? addKeychainBlobIfAbsent(key.publicKey.x963Representation, account: pubAccount, useDataProtection: useDataProtection)
            return key
        }
        let candidate = P256.Signing.PrivateKey()
        let added = try addKeychainBlobIfAbsent(candidate.rawRepresentation, account: account, useDataProtection: useDataProtection)
        let activeKey: P256.Signing.PrivateKey
        if added {
            activeKey = candidate
        } else if let winnerRaw = try loadKeychainBlob(account: account, useDataProtection: useDataProtection) {
            activeKey = try P256.Signing.PrivateKey(rawRepresentation: winnerRaw)
        } else {
            throw ApproverKeychainError.keychainFailure(errSecItemNotFound)
        }
        try saveKeychainBlob(activeKey.publicKey.x963Representation, account: pubAccount, useDataProtection: useDataProtection)
        return activeKey
    }
}

/// Deterministic in-memory P-256 + symmetric signer for unit tests (never used by production CLI/UI).
public final class EphemeralTestSigner: ApproverSigner, @unchecked Sendable {
    public let sigKey: P256.Signing.PrivateKey
    public let revokeKey: P256.Signing.PrivateKey
    public let maintKey: Data
    public let scopeKey: Data
    public let stateMacKey: Data
    public var lastEvaluatedReason: String?

    public init(
        sigKey: P256.Signing.PrivateKey = P256.Signing.PrivateKey(),
        revokeKey: P256.Signing.PrivateKey = P256.Signing.PrivateKey(),
        maintKey: Data = Data((0..<32).map { UInt8($0 &+ 0x41) }),
        scopeKey: Data = Data((0..<32).map { UInt8($0 &+ 0x61) }),
        stateMacKey: Data = Data((0..<32).map { UInt8($0 &+ 0x81) })
    ) {
        self.sigKey = sigKey
        self.revokeKey = revokeKey
        self.maintKey = maintKey
        self.scopeKey = scopeKey
        self.stateMacKey = stateMacKey
    }

    public func probeAvailability() -> BiometricAvailability { .touchId }
    public func probeKeyProtection() -> KeyProtectionLevel { .dataProtectionSoftware }

    public func publicKeys() throws -> ApproverPublicKeys {
        let sigPub = sigKey.publicKey.x963Representation
        let revokePub = revokeKey.publicKey.x963Representation
        return ApproverPublicKeys(
            approverKeyId: P256LowS.approverKeyId(fromSec1: sigPub),
            sigPublicKeySec1: sigPub,
            revokePublicKeySec1: revokePub,
            keyProtection: .dataProtectionSoftware
        )
    }

    public func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken {
        lastEvaluatedReason = localizedReason
        return VerifiedPresenceToken(context: nil)
    }

    public func signWithSigKey(message: Data, presence: VerifiedPresenceToken) throws -> SignedHardwareResult {
        let sig = try sigKey.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = sigKey.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
            keyProtection: .dataProtectionSoftware
        )
    }

    public func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult {
        let sig = try revokeKey.signature(for: message)
        let lowS = try P256LowS.normalize(sig.rawRepresentation)
        let sec1 = revokeKey.publicKey.x963Representation
        return SignedHardwareResult(
            signatureRawLowS: lowS,
            publicKeySec1: sec1,
            approverKeyId: P256LowS.approverKeyId(fromSec1: sec1),
            keyProtection: .dataProtectionSoftware
        )
    }

    public func existingPublicKeys() -> ApproverPublicKeys? {
        try? publicKeys()
    }

    public func loadOrCreateMaintKey() throws -> Data { maintKey }
    public func loadOrCreateScopeKey() throws -> Data { scopeKey }
    public func loadOrCreateStateMacKey() throws -> Data { stateMacKey }
}
