import CryptoKit
import Foundation
import LocalAuthentication
import Security

public enum MobileBiometryType: String, Sendable, Codable {
  case faceId = "face_id"
  case touchId = "touch_id"
  case opticId = "optic_id"
  case unavailable = "unavailable"
}

public enum MobileKeyProtectionLevel: String, Sendable, Codable {
  case secureEnclave = "secure_enclave"
  case softwareKeychainSimulator = "software_keychain_simulator"
}

public enum OniBiometricVaultError: Error, LocalizedError, Sendable {
  case biometryUnavailable(String)
  case biometryLockout(String)
  case invalidPayload(String)
  case userCancelled
  case signingFailed(String)
  case keyInvalidated
  case keychainFailure(OSStatus)
  case randomGenerationFailed(OSStatus)

  public var errorDescription: String? {
    switch self {
    case .biometryUnavailable(let msg):
      return "Biometric authentication unavailable: \(msg)"
    case .biometryLockout(let msg):
      return "Biometric authentication is locked out: \(msg)"
    case .invalidPayload(let detail):
      return "Invalid payload: \(detail)"
    case .userCancelled:
      return "Biometric approval was cancelled."
    case .signingFailed(let msg):
      return "Secure Enclave signing failed: \(msg)"
    case .keyInvalidated:
      return "Biometric key was invalidated by enrollment change. Reset approver identity and re-pair this device."
    case .keychainFailure(let status):
      return "Keychain operation failed with OSStatus \(status)."
    case .randomGenerationFailed(let status):
      return "SecRandomCopyBytes failed with OSStatus \(status)."
    }
  }
}

public final class VerifiedPresenceToken: @unchecked Sendable {
  public let context: LAContext?
  public let evaluatedAt: Date

  public init(context: LAContext?) {
    self.context = context
    self.evaluatedAt = Date()
  }
}

public struct SignedHardwareResult: Sendable, Equatable {
  public let signatureRawLowS: Data
  public let publicKeySec1: Data
  public let approverKeyId: Data
  public let keyProtection: MobileKeyProtectionLevel

  public init(
    signatureRawLowS: Data,
    publicKeySec1: Data,
    approverKeyId: Data,
    keyProtection: MobileKeyProtectionLevel = .secureEnclave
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
  public let keyProtection: MobileKeyProtectionLevel

  public init(
    approverKeyId: Data,
    sigPublicKeySec1: Data,
    revokePublicKeySec1: Data,
    keyProtection: MobileKeyProtectionLevel
  ) {
    self.approverKeyId = approverKeyId
    self.sigPublicKeySec1 = sigPublicKeySec1
    self.revokePublicKeySec1 = revokePublicKeySec1
    self.keyProtection = keyProtection
  }
}

public struct BiometryCapability: Sendable, Equatable {
  public let available: Bool
  public let biometryType: MobileBiometryType
  public let secureEnclave: Bool
}

public protocol MobileApproverSigner: Sendable {
  func probeBiometry() -> BiometryCapability
  func probeKeyProtection() throws -> MobileKeyProtectionLevel
  func publicKeys() throws -> ApproverPublicKeys
  func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken
  func signWithSigKey(message: Data, presence: VerifiedPresenceToken) throws -> SignedHardwareResult
  func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult
  func loadOrCreateMaintKey() throws -> Data
  func loadOrCreateScopeKey() throws -> Data
  func loadOrCreateStateMacKey() throws -> Data
  func loadCounterFloor() throws -> UInt64
  func advanceCounterFloor(to counter: UInt64) throws
  func loadStateRevisionFloor() throws -> UInt64
  func advanceStateRevisionFloor(to revision: UInt64) throws
  func resetSigningIdentity() throws
}

public enum P256Wire {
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

  public static func normalizeLowS(_ raw64: Data) throws -> Data {
    guard raw64.count == 64 else {
      throw OniBiometricVaultError.signingFailed("Unexpected ECDSA raw signature length")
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

  public static func decodeBase64Url(_ input: String) -> Data? {
    var normalized = input
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let rem = normalized.count % 4
    if rem != 0 {
      normalized.append(String(repeating: "=", count: 4 - rem))
    }
    return Data(base64Encoded: normalized)
  }

  public static func encodeBase64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func compareBigEndian(_ a: [UInt8], _ b: [UInt8]) -> Int {
    for idx in 0..<32 {
      if a[idx] < b[idx] { return -1 }
      if a[idx] > b[idx] { return 1 }
    }
    return 0
  }

  private static func subtractBigEndian(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
    var result = [UInt8](repeating: 0, count: 32)
    var borrow = 0
    for idx in stride(from: 31, through: 0, by: -1) {
      let diff = Int(a[idx]) - Int(b[idx]) - borrow
      if diff < 0 {
        result[idx] = UInt8(diff + 256)
        borrow = 1
      } else {
        result[idx] = UInt8(diff)
        borrow = 0
      }
    }
    return result
  }
}

/// Hardware-backed iOS Keychain & Secure Enclave signer (`K_sig`, `K_revoke`, `K_maint`, `K_scope`, `K_state`).
/// Never deletes `K_sig` on transient failures and fails closed on non-SE physical devices.
public final class IosVaultKeychain: MobileApproverSigner, @unchecked Sendable {
  public static let serviceName = "dev.aislopware.onicode.mobile.approver"
  public static let sigKeyAccount = "approver.sig.p256"
  public static let sigKeyPublicAccount = "approver.sig.p256.pub"
  public static let revokeKeyAccount = "approver.revoke.p256"
  public static let revokeKeyPublicAccount = "approver.revoke.p256.pub"
  public static let maintKeyAccount = "approver.maint.aes256"
  public static let scopeKeyAccount = "approver.scope.aes256"
  public static let stateMacKeyAccount = "approver.state.hmac256"
  public static let counterFloorAccount = "approver.counter.floor"
  public static let stateRevFloorAccount = "approver.state.rev.floor"

  private let service: String
  private let lock = NSLock()

  public init(service: String = IosVaultKeychain.serviceName) {
    self.service = service
  }

  public func probeBiometry() -> BiometryCapability {
    let context = LAContext()
    var authError: NSError?
    let available = context.canEvaluatePolicy(
      .deviceOwnerAuthenticationWithBiometrics,
      error: &authError
    )
    let kind: MobileBiometryType
    switch context.biometryType {
    case .faceID:
      kind = .faceId
    case .touchID:
      kind = .touchId
    case .opticID:
      kind = .opticId
    default:
      kind = .unavailable
    }
    return BiometryCapability(
      available: available,
      biometryType: kind,
      secureEnclave: SecureEnclave.isAvailable
    )
  }

  public func probeKeyProtection() throws -> MobileKeyProtectionLevel {
    if SecureEnclave.isAvailable {
      return .secureEnclave
    }
    #if targetEnvironment(simulator)
    return .softwareKeychainSimulator
    #else
    throw OniBiometricVaultError.biometryUnavailable(
      "Secure Enclave hardware is required on physical iOS devices."
    )
    #endif
  }

  public func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken {
    let context = LAContext()
    // Anti-clickjacking: never allow reusing the device unlock scan or passcode fallback.
    context.touchIDAuthenticationAllowableReuseDuration = 0
    context.localizedFallbackTitle = ""
    context.localizedCancelTitle = "Decline"

    var authError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) else {
      if let laErr = authError, laErr.domain == LAError.errorDomain,
        laErr.code == LAError.biometryLockout.rawValue {
        throw OniBiometricVaultError.biometryLockout(laErr.localizedDescription)
      }
      throw OniBiometricVaultError.biometryUnavailable(
        authError?.localizedDescription ?? "Biometric authentication unavailable"
      )
    }

    do {
      let ok = try await context.evaluatePolicy(
        .deviceOwnerAuthenticationWithBiometrics,
        localizedReason: localizedReason
      )
      if !ok {
        throw OniBiometricVaultError.userCancelled
      }
      return VerifiedPresenceToken(context: context)
    } catch let laError as LAError {
      switch laError.code {
      case .userCancel, .appCancel, .systemCancel, .userFallback:
        throw OniBiometricVaultError.userCancelled
      case .biometryLockout:
        throw OniBiometricVaultError.biometryLockout(laError.localizedDescription)
      case .biometryNotAvailable, .biometryNotEnrolled:
        throw OniBiometricVaultError.biometryUnavailable(laError.localizedDescription)
      default:
        throw OniBiometricVaultError.signingFailed(laError.localizedDescription)
      }
    }
  }

  public func publicKeys() throws -> ApproverPublicKeys {
    lock.lock()
    defer { lock.unlock() }
    let protection = try probeKeyProtection()
    let sigPub = try ensurePublicKey(
      keyAccount: Self.sigKeyAccount,
      pubAccount: Self.sigKeyPublicAccount,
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
      approverKeyId: P256Wire.approverKeyId(fromSec1: sigPub),
      sigPublicKeySec1: sigPub,
      revokePublicKeySec1: revokePub,
      keyProtection: protection
    )
  }

  public func signWithSigKey(
    message: Data,
    presence: VerifiedPresenceToken
  ) throws -> SignedHardwareResult {
    lock.lock()
    defer { lock.unlock() }
    guard let authContext = presence.context else {
      throw OniBiometricVaultError.biometryUnavailable(
        "Fresh Face ID / Touch ID context is required for K_sig signing."
      )
    }
    let protection = try probeKeyProtection()
    if protection == .secureEnclave {
      let key = try loadOrCreateSecureEnclaveKey(
        account: Self.sigKeyAccount,
        pubAccount: Self.sigKeyPublicAccount,
        presenceFree: false,
        authContext: authContext
      )
      do {
        let sig = try key.signature(for: message)
        let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
        let sec1 = key.publicKey.x963Representation
        return SignedHardwareResult(
          signatureRawLowS: lowS,
          publicKeySec1: sec1,
          approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
          keyProtection: protection
        )
      } catch {
        throw classifySecureEnclaveError(error, hadFreshAuth: true)
      }
    }
    let key = try loadOrCreateSimulatorKey(
      account: Self.sigKeyAccount,
      pubAccount: Self.sigKeyPublicAccount
    )
    let sig = try key.signature(for: message)
    let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
    let sec1 = key.publicKey.x963Representation
    return SignedHardwareResult(
      signatureRawLowS: lowS,
      publicKeySec1: sec1,
      approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
      keyProtection: protection
    )
  }

  public func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult {
    lock.lock()
    defer { lock.unlock() }
    let protection = try probeKeyProtection()
    if protection == .secureEnclave {
      let key = try loadOrCreateSecureEnclaveKey(
        account: Self.revokeKeyAccount,
        pubAccount: Self.revokeKeyPublicAccount,
        presenceFree: true,
        authContext: nil
      )
      let sig = try key.signature(for: message)
      let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
      let sec1 = key.publicKey.x963Representation
      return SignedHardwareResult(
        signatureRawLowS: lowS,
        publicKeySec1: sec1,
        approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
        keyProtection: protection
      )
    }
    let key = try loadOrCreateSimulatorKey(
      account: Self.revokeKeyAccount,
      pubAccount: Self.revokeKeyPublicAccount
    )
    let sig = try key.signature(for: message)
    let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
    let sec1 = key.publicKey.x963Representation
    return SignedHardwareResult(
      signatureRawLowS: lowS,
      publicKeySec1: sec1,
      approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
      keyProtection: protection
    )
  }

  public func loadOrCreateMaintKey() throws -> Data {
    lock.lock()
    defer { lock.unlock() }
    return try loadOrCreateSymmetricKey(account: Self.maintKeyAccount)
  }

  public func loadOrCreateScopeKey() throws -> Data {
    lock.lock()
    defer { lock.unlock() }
    return try loadOrCreateSymmetricKey(account: Self.scopeKeyAccount)
  }

  public func loadOrCreateStateMacKey() throws -> Data {
    lock.lock()
    defer { lock.unlock() }
    return try loadOrCreateSymmetricKey(account: Self.stateMacKeyAccount)
  }

  public func loadCounterFloor() throws -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    guard let data = try loadKeychainBlob(account: Self.counterFloorAccount),
      data.count == MemoryLayout<UInt64>.size
    else {
      return 0
    }
    var bigEndian: UInt64 = 0
    _ = withUnsafeMutableBytes(of: &bigEndian) { dst in
      data.copyBytes(to: dst)
    }
    return UInt64(bigEndian: bigEndian)
  }

  public func advanceCounterFloor(to counter: UInt64) throws {
    lock.lock()
    defer { lock.unlock() }
    try advanceUint64FloorUnlocked(counter, account: Self.counterFloorAccount)
  }

  public func loadStateRevisionFloor() throws -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return try loadUint64FloorUnlocked(account: Self.stateRevFloorAccount)
  }

  public func advanceStateRevisionFloor(to revision: UInt64) throws {
    lock.lock()
    defer { lock.unlock() }
    try advanceUint64FloorUnlocked(revision, account: Self.stateRevFloorAccount)
  }

  public func resetSigningIdentity() throws {
    lock.lock()
    defer { lock.unlock() }
    // Delete K_sig, K_revoke, and their cached public keys so a fresh identity can be
    // generated after biometric enrollment invalidation. Never delete counterFloorAccount.
    for account in [
      Self.sigKeyAccount,
      Self.sigKeyPublicAccount,
      Self.revokeKeyAccount,
      Self.revokeKeyPublicAccount,
    ] {
      try deleteKeychainBlob(account: account)
    }
  }

  // MARK: - Keychain Helpers

  private func deleteKeychainBlob(account: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound {
      throw OniBiometricVaultError.keychainFailure(status)
    }
  }

  private func loadUint64FloorUnlocked(account: String) throws -> UInt64 {
    guard let data = try loadKeychainBlob(account: account),
      data.count == MemoryLayout<UInt64>.size
    else {
      return 0
    }
    var bigEndian: UInt64 = 0
    _ = withUnsafeMutableBytes(of: &bigEndian) { dst in
      data.copyBytes(to: dst)
    }
    return UInt64(bigEndian: bigEndian)
  }

  private func advanceUint64FloorUnlocked(_ value: UInt64, account: String) throws {
    let current = try loadUint64FloorUnlocked(account: account)
    guard value > current else { return }
    var bigEndian = value.bigEndian
    let data = Data(bytes: &bigEndian, count: MemoryLayout<UInt64>.size)
    try upsertKeychainBlob(data, account: account)
  }

  private func classifyLAError(
    _ laError: LAError,
    hadFreshAuth: Bool
  ) -> OniBiometricVaultError {
    switch laError.code {
    case .userCancel, .appCancel, .systemCancel, .userFallback:
      return .userCancelled
    case .biometryLockout:
      return .biometryLockout(laError.localizedDescription)
    case .biometryNotAvailable, .biometryNotEnrolled:
      return .biometryUnavailable(laError.localizedDescription)
    case .invalidContext:
      return hadFreshAuth ? .keyInvalidated : .signingFailed(laError.localizedDescription)
    default:
      return .signingFailed(laError.localizedDescription)
    }
  }

  private func classifyOSStatusError(
    _ status: OSStatus,
    description: String,
    hadFreshAuth: Bool
  ) -> OniBiometricVaultError? {
    switch status {
    case errSecUserCanceled:
      return .userCancelled
    case errSecInteractionNotAllowed:
      return .biometryUnavailable("Device must be unlocked to use Secure Enclave key.")
    case errSecItemNotFound:
      return .keyInvalidated
    case errSecAuthFailed:
      return hadFreshAuth ? .keyInvalidated : .signingFailed(description)
    default:
      return nil
    }
  }

  private func classifySecureEnclaveError(
    _ error: Error,
    hadFreshAuth: Bool
  ) -> OniBiometricVaultError {
    if let laError = error as? LAError {
      return classifyLAError(laError, hadFreshAuth: hadFreshAuth)
    }
    let nsError = error as NSError
    if nsError.domain == NSOSStatusErrorDomain,
      let mapped = classifyOSStatusError(
        OSStatus(nsError.code),
        description: error.localizedDescription,
        hadFreshAuth: hadFreshAuth
      ) {
      return mapped
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return classifySecureEnclaveError(underlying, hadFreshAuth: hadFreshAuth)
    }
    return .signingFailed(error.localizedDescription)
  }

  private func loadOrCreateSymmetricKey(account: String) throws -> Data {
    if let existing = try loadKeychainBlob(account: account) {
      guard existing.count == 32 else {
        throw OniBiometricVaultError.keychainFailure(errSecDecode)
      }
      return existing
    }
    var bytes = Data(count: 32)
    let status: OSStatus = bytes.withUnsafeMutableBytes { buf in
      guard let baseAddress = buf.baseAddress else {
        return errSecParam
      }
      return SecRandomCopyBytes(kSecRandomDefault, 32, baseAddress)
    }
    guard status == errSecSuccess else {
      throw OniBiometricVaultError.randomGenerationFailed(status)
    }
    let added = try addKeychainBlobIfAbsent(bytes, account: account)
    if added {
      return bytes
    }
    guard let winner = try loadKeychainBlob(account: account), winner.count == 32 else {
      throw OniBiometricVaultError.keychainFailure(errSecDecode)
    }
    return winner
  }

  private func ensurePublicKey(
    keyAccount: String,
    pubAccount: String,
    presenceFree: Bool,
    protection: MobileKeyProtectionLevel
  ) throws -> Data {
    if let cached = try loadKeychainBlob(account: pubAccount), cached.count == 65 {
      return cached
    }
    if protection == .secureEnclave {
      let key = try loadOrCreateSecureEnclaveKey(
        account: keyAccount,
        pubAccount: pubAccount,
        presenceFree: presenceFree,
        authContext: nil
      )
      return key.publicKey.x963Representation
    }
    let key = try loadOrCreateSimulatorKey(account: keyAccount, pubAccount: pubAccount)
    return key.publicKey.x963Representation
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
      throw OniBiometricVaultError.keychainFailure(status)
    }
    return data
  }

  private func addKeychainBlobIfAbsent(_ data: Data, account: String) throws -> Bool {
    let add: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    let status = SecItemAdd(add as CFDictionary, nil)
    if status == errSecSuccess {
      return true
    }
    if status == errSecDuplicateItem {
      return false
    }
    throw OniBiometricVaultError.keychainFailure(status)
  }

  private func upsertKeychainBlob(_ data: Data, account: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    let update: [String: Any] = [kSecValueData as String: data]
    let status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
    if status == errSecSuccess {
      return
    }
    if status == errSecItemNotFound {
      _ = try addKeychainBlobIfAbsent(data, account: account)
      return
    }
    throw OniBiometricVaultError.keychainFailure(status)
  }

  private func makeAccessControl(presenceFree: Bool) throws -> SecAccessControl {
    let flags: SecAccessControlCreateFlags = presenceFree
      ? [.privateKeyUsage]
      : [.biometryCurrentSet, .privateKeyUsage]
    var acError: Unmanaged<CFError>?
    guard let ac = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      flags,
      &acError
    ) else {
      throw OniBiometricVaultError.signingFailed("SecAccessControl creation failed")
    }
    return ac
  }

  private func loadOrCreateSecureEnclaveKey(
    account: String,
    pubAccount: String,
    presenceFree: Bool,
    authContext: LAContext?
  ) throws -> SecureEnclave.P256.Signing.PrivateKey {
    if let blob = try loadKeychainBlob(account: account) {
      do {
        let key = try SecureEnclave.P256.Signing.PrivateKey(
          dataRepresentation: blob,
          authenticationContext: authContext
        )
        _ = try? addKeychainBlobIfAbsent(key.publicKey.x963Representation, account: pubAccount)
        return key
      } catch {
        // Never silently delete a persisted Secure Enclave key on transient errors.
        throw classifySecureEnclaveError(error, hadFreshAuth: authContext != nil)
      }
    }
    let ac = try makeAccessControl(presenceFree: presenceFree)
    let candidate = try SecureEnclave.P256.Signing.PrivateKey(
      accessControl: ac,
      authenticationContext: authContext
    )
    let added = try addKeychainBlobIfAbsent(candidate.dataRepresentation, account: account)
    let activeKey: SecureEnclave.P256.Signing.PrivateKey
    if added {
      activeKey = candidate
    } else if let winnerBlob = try loadKeychainBlob(account: account) {
      activeKey = try SecureEnclave.P256.Signing.PrivateKey(
        dataRepresentation: winnerBlob,
        authenticationContext: authContext
      )
    } else {
      throw OniBiometricVaultError.keychainFailure(errSecItemNotFound)
    }
    try upsertKeychainBlob(activeKey.publicKey.x963Representation, account: pubAccount)
    return activeKey
  }

  private func loadOrCreateSimulatorKey(
    account: String,
    pubAccount: String
  ) throws -> P256.Signing.PrivateKey {
    if let raw = try loadKeychainBlob(account: account) {
      let key = try P256.Signing.PrivateKey(rawRepresentation: raw)
      _ = try? addKeychainBlobIfAbsent(key.publicKey.x963Representation, account: pubAccount)
      return key
    }
    let candidate = P256.Signing.PrivateKey()
    let added = try addKeychainBlobIfAbsent(candidate.rawRepresentation, account: account)
    let activeKey: P256.Signing.PrivateKey
    if added {
      activeKey = candidate
    } else if let winnerRaw = try loadKeychainBlob(account: account) {
      activeKey = try P256.Signing.PrivateKey(rawRepresentation: winnerRaw)
    } else {
      throw OniBiometricVaultError.keychainFailure(errSecItemNotFound)
    }
    try upsertKeychainBlob(activeKey.publicKey.x963Representation, account: pubAccount)
    return activeKey
  }
}
