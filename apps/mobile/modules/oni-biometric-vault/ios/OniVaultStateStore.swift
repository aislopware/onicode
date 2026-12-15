import CryptoKit
import Darwin
import Foundation

public struct PinnedBroker: Sendable, Codable, Equatable {
  public let brokerIdHex: String
  public let brokerEd25519PkB64: String
  public let brokerKemPkB64: String
  public let mode: String
  public let pairedAt: UInt64

  public init(
    brokerIdHex: String,
    brokerEd25519PkB64: String,
    brokerKemPkB64: String,
    mode: String,
    pairedAt: UInt64
  ) {
    self.brokerIdHex = brokerIdHex.lowercased()
    self.brokerEd25519PkB64 = brokerEd25519PkB64
    self.brokerKemPkB64 = brokerKemPkB64
    self.mode = mode
    self.pairedAt = pairedAt
  }
}

public struct PersistedMobileVaultState: Sendable, Codable, Equatable {
  public var version: Int
  public var counter: UInt64
  public var deviceIdentifier: String
  public var initializedKeyProtection: MobileKeyProtectionLevel?
  public var activeBrokerIdHex: String?
  public var pinnedBrokers: [String: PinnedBroker]
  public var serverUrl: String?
  public var vaultEmail: String?
  public var lastSyncedAt: UInt64?
  public var collectionPins: [String: CollectionScopePin]
  public var itemPins: [String: ItemScopePin]
  public var organizations: [VaultOrgSummary]
  public var pinsRevision: UInt64
  public var activeSyncGeneration: UInt64
  public var stateRevision: UInt64

  public init(
    version: Int = 2,
    counter: UInt64 = 0,
    deviceIdentifier: String = UUID().uuidString.lowercased(),
    initializedKeyProtection: MobileKeyProtectionLevel? = nil,
    activeBrokerIdHex: String? = nil,
    pinnedBrokers: [String: PinnedBroker] = [:],
    serverUrl: String? = nil,
    vaultEmail: String? = nil,
    lastSyncedAt: UInt64? = nil,
    collectionPins: [String: CollectionScopePin] = [:],
    itemPins: [String: ItemScopePin] = [:],
    organizations: [VaultOrgSummary] = [],
    pinsRevision: UInt64 = 0,
    activeSyncGeneration: UInt64 = 0,
    stateRevision: UInt64 = 0
  ) {
    self.version = version
    self.counter = counter
    self.deviceIdentifier = deviceIdentifier
    self.initializedKeyProtection = initializedKeyProtection
    self.activeBrokerIdHex = activeBrokerIdHex
    self.pinnedBrokers = pinnedBrokers
    self.serverUrl = serverUrl
    self.vaultEmail = vaultEmail
    self.lastSyncedAt = lastSyncedAt
    self.collectionPins = collectionPins
    self.itemPins = itemPins
    self.organizations = organizations
    self.pinsRevision = pinsRevision
    self.activeSyncGeneration = activeSyncGeneration
    self.stateRevision = stateRevision
  }

  private enum CodingKeys: String, CodingKey {
    case version, counter, deviceIdentifier, initializedKeyProtection, activeBrokerIdHex
    case pinnedBrokers, serverUrl, vaultEmail, lastSyncedAt, collectionPins, itemPins
    case organizations, pinsRevision, activeSyncGeneration, stateRevision
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 2
    counter = try container.decodeIfPresent(UInt64.self, forKey: .counter) ?? 0
    deviceIdentifier = try container.decodeIfPresent(String.self, forKey: .deviceIdentifier)
      ?? UUID().uuidString.lowercased()
    initializedKeyProtection = try container.decodeIfPresent(
      MobileKeyProtectionLevel.self,
      forKey: .initializedKeyProtection
    )
    activeBrokerIdHex = try container.decodeIfPresent(String.self, forKey: .activeBrokerIdHex)
    pinnedBrokers = try container.decodeIfPresent([String: PinnedBroker].self, forKey: .pinnedBrokers) ?? [:]
    serverUrl = try container.decodeIfPresent(String.self, forKey: .serverUrl)
    vaultEmail = try container.decodeIfPresent(String.self, forKey: .vaultEmail)
    lastSyncedAt = try container.decodeIfPresent(UInt64.self, forKey: .lastSyncedAt)
    collectionPins = try container.decodeIfPresent([String: CollectionScopePin].self, forKey: .collectionPins) ?? [:]
    itemPins = try container.decodeIfPresent([String: ItemScopePin].self, forKey: .itemPins) ?? [:]
    organizations = try container.decodeIfPresent([VaultOrgSummary].self, forKey: .organizations) ?? []
    pinsRevision = try container.decodeIfPresent(UInt64.self, forKey: .pinsRevision) ?? 0
    activeSyncGeneration = try container.decodeIfPresent(UInt64.self, forKey: .activeSyncGeneration) ?? 0
    stateRevision = try container.decodeIfPresent(UInt64.self, forKey: .stateRevision) ?? 0
  }
}

private struct AuthenticatedStateEnvelope: Codable {
  let payloadB64: String
  let hmacSha256B64: String

  enum CodingKeys: String, CodingKey {
    case payloadB64 = "payload_b64"
    case hmacSha256B64 = "hmac_sha256_b64"
  }
}

public enum OniVaultStateStoreError: Error, LocalizedError, Sendable {
  case ioFailure(String)
  case insecureStateDirectory(String)
  case corruptedState(String)
  case tamperedState(String)
  case keyProtectionChanged(expected: MobileKeyProtectionLevel, actual: MobileKeyProtectionLevel)

  public var errorDescription: String? {
    switch self {
    case .ioFailure(let msg):
      return "Mobile vault state I/O error: \(msg)"
    case .insecureStateDirectory(let msg):
      return "Refusing insecure mobile vault state directory: \(msg)"
    case .corruptedState(let msg):
      return "Mobile vault state is corrupted: \(msg)"
    case .tamperedState(let msg):
      return "Mobile vault state failed Keychain HMAC integrity check: \(msg)"
    case .keyProtectionChanged(let expected, let actual):
      return "Key protection tier changed from \(expected.rawValue) to \(actual.rawValue); refusing silent identity change."
    }
  }
}

public struct MobileVaultIntegrityHooks: Sendable {
  public let stateMacKeyProvider: (@Sendable () throws -> Data)?
  public let counterFloorProvider: (@Sendable () throws -> UInt64)?
  public let counterFloorUpdater: (@Sendable (UInt64) throws -> Void)?
  public let stateRevFloorProvider: (@Sendable () throws -> UInt64)?
  public let stateRevFloorUpdater: (@Sendable (UInt64) throws -> Void)?

  public init(
    stateMacKeyProvider: (@Sendable () throws -> Data)? = nil,
    counterFloorProvider: (@Sendable () throws -> UInt64)? = nil,
    counterFloorUpdater: (@Sendable (UInt64) throws -> Void)? = nil,
    stateRevFloorProvider: (@Sendable () throws -> UInt64)? = nil,
    stateRevFloorUpdater: (@Sendable (UInt64) throws -> Void)? = nil
  ) {
    self.stateMacKeyProvider = stateMacKeyProvider
    self.counterFloorProvider = counterFloorProvider
    self.counterFloorUpdater = counterFloorUpdater
    self.stateRevFloorProvider = stateRevFloorProvider
    self.stateRevFloorUpdater = stateRevFloorUpdater
  }
}

/// Persists Keychain-HMAC-authenticated mobile approver state alongside AEAD-sealed Bitwarden
/// keyrings (`sealed_maint.<gen>.b64`, `sealed_scope.<gen>.b64`) under a verified non-symlink
/// `0700` directory with cross-process `flock` and atomic numbered sync generations.
public final class OniVaultStateStore: @unchecked Sendable {
  private static let hmacDomainTag = Data("onicode/mobile-approver-state/v1\u{00}".utf8)

  private let stateDir: URL
  private let hooks: MobileVaultIntegrityHooks
  private let lock = NSLock()

  public init(
    stateDir: URL? = nil,
    hooks: MobileVaultIntegrityHooks = MobileVaultIntegrityHooks()
  ) {
    self.hooks = hooks
    if let stateDir {
      self.stateDir = stateDir
    } else {
      let appSupport = FileManager.default
        .urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first
        ?? URL(fileURLWithPath: NSHomeDirectory())
          .appendingPathComponent("Library/Application Support", isDirectory: true)
      self.stateDir = appSupport.appendingPathComponent("OnicodeApprover", isDirectory: true)
    }
  }

  public var directoryURL: URL { stateDir }

  private var stateFileURL: URL { stateDir.appendingPathComponent("state.json") }
  private var lockFileURL: URL { stateDir.appendingPathComponent("state.lock") }

  private func sealedMaintURL(generation: UInt64) -> URL {
    generation == 0
      ? stateDir.appendingPathComponent("sealed_maint.b64")
      : stateDir.appendingPathComponent("sealed_maint.\(generation).b64")
  }

  private func sealedScopeURL(generation: UInt64) -> URL {
    generation == 0
      ? stateDir.appendingPathComponent("sealed_scope.b64")
      : stateDir.appendingPathComponent("sealed_scope.\(generation).b64")
  }

  private func verifyDirectoryLocked() throws {
    let fm = FileManager.default
    let dirPath = stateDir.path
    var st = stat()
    if lstat(dirPath, &st) != 0 {
      if errno != ENOENT {
        throw OniVaultStateStoreError.ioFailure("lstat \(dirPath): errno \(errno)")
      }
      var attrs: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
      #if os(iOS)
      attrs[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
      #endif
      try fm.createDirectory(at: stateDir, withIntermediateDirectories: true, attributes: attrs)
      guard lstat(dirPath, &st) == 0 else {
        throw OniVaultStateStoreError.ioFailure("lstat after mkdir \(dirPath): errno \(errno)")
      }
    }
    let modeType = st.st_mode & S_IFMT
    if modeType == S_IFLNK {
      throw OniVaultStateStoreError.insecureStateDirectory("state directory \(dirPath) is a symlink")
    }
    if modeType != S_IFDIR {
      throw OniVaultStateStoreError.insecureStateDirectory("state path \(dirPath) is not a directory")
    }
    let euid = geteuid()
    if st.st_uid != euid {
      throw OniVaultStateStoreError.insecureStateDirectory(
        "state directory \(dirPath) is owned by uid \(st.st_uid), expected \(euid)"
      )
    }
    if (st.st_mode & 0o777) != 0o700 {
      try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dirPath)
    }
    // Exclude vault state and sealed keyrings from iCloud / iTunes backups so restoring
    // onto another device never leaves behind un-decryptable files or uploads vault data.
    var resourceValues = URLResourceValues()
    resourceValues.isExcludedFromBackup = true
    var dirUrl = stateDir
    try? dirUrl.setResourceValues(resourceValues)
  }

  private func withFileLock<T>(_ body: () throws -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    try verifyDirectoryLocked()

    let fd = open(lockFileURL.path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
    guard fd >= 0 else {
      throw OniVaultStateStoreError.ioFailure("open \(lockFileURL.path): errno \(errno)")
    }
    defer {
      _ = flock(fd, LOCK_UN)
      close(fd)
    }
    guard flock(fd, LOCK_EX) == 0 else {
      throw OniVaultStateStoreError.ioFailure("flock \(lockFileURL.path): errno \(errno)")
    }
    return try body()
  }

  private func atomicWriteLocked(data: Data, to url: URL) throws {
    try verifyDirectoryLocked()
    let tempURL = url.deletingLastPathComponent()
      .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
    let fm = FileManager.default
    var attrs: [FileAttributeKey: Any] = [.posixPermissions: 0o600]
    #if os(iOS)
    attrs[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
    #endif
    guard fm.createFile(atPath: tempURL.path, contents: nil, attributes: attrs) else {
      throw OniVaultStateStoreError.ioFailure("Unable to create temp file \(tempURL.path)")
    }
    do {
      let handle = try FileHandle(forWritingTo: tempURL)
      defer { try? handle.close() }
      try handle.write(contentsOf: data)
      try handle.synchronize()
      try handle.close()
      try fm.setAttributes(attrs, ofItemAtPath: tempURL.path)
      _ = try fm.replaceItemAt(
        url,
        withItemAt: tempURL,
        backupItemName: nil,
        options: [.usingNewMetadataOnly]
      )
    } catch {
      try? fm.removeItem(at: tempURL)
      throw OniVaultStateStoreError.ioFailure(error.localizedDescription)
    }
  }

  private func computeMac(for payload: Data, key: Data) -> Data {
    var macInput = Data(capacity: Self.hmacDomainTag.count + payload.count)
    macInput.append(Self.hmacDomainTag)
    macInput.append(payload)
    return Data(HMAC<SHA256>.authenticationCode(for: macInput, using: SymmetricKey(data: key)))
  }

  private func verifyMac(_ mac: Data, for payload: Data, key: Data) -> Bool {
    var macInput = Data(capacity: Self.hmacDomainTag.count + payload.count)
    macInput.append(Self.hmacDomainTag)
    macInput.append(payload)
    return HMAC<SHA256>.isValidAuthenticationCode(
      mac,
      authenticating: macInput,
      using: SymmetricKey(data: key)
    )
  }

  private func encodeStateFile(_ state: PersistedMobileVaultState) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let payload = try encoder.encode(state)
    guard let keyProvider = hooks.stateMacKeyProvider else {
      return payload
    }
    let macKey = try keyProvider()
    let mac = computeMac(for: payload, key: macKey)
    let envelope = AuthenticatedStateEnvelope(
      payloadB64: P256Wire.encodeBase64Url(payload),
      hmacSha256B64: P256Wire.encodeBase64Url(mac)
    )
    let prettyEncoder = JSONEncoder()
    prettyEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    return try prettyEncoder.encode(envelope)
  }

  private func decodeStateFile(_ data: Data) throws -> PersistedMobileVaultState {
    if let keyProvider = hooks.stateMacKeyProvider {
      let envelope: AuthenticatedStateEnvelope
      do {
        envelope = try JSONDecoder().decode(AuthenticatedStateEnvelope.self, from: data)
      } catch {
        throw OniVaultStateStoreError.tamperedState(
          "state.json is not a valid HMAC-authenticated envelope"
        )
      }
      guard let payload = P256Wire.decodeBase64Url(envelope.payloadB64),
        let mac = P256Wire.decodeBase64Url(envelope.hmacSha256B64)
      else {
        throw OniVaultStateStoreError.tamperedState("malformed base64url in state envelope")
      }
      let macKey = try keyProvider()
      guard verifyMac(mac, for: payload, key: macKey) else {
        throw OniVaultStateStoreError.tamperedState(
          "HMAC mismatch — state.json was modified outside Onicode or restored from another device"
        )
      }
      do {
        return try JSONDecoder().decode(PersistedMobileVaultState.self, from: payload)
      } catch {
        throw OniVaultStateStoreError.corruptedState(error.localizedDescription)
      }
    }
    do {
      return try JSONDecoder().decode(PersistedMobileVaultState.self, from: data)
    } catch {
      throw OniVaultStateStoreError.corruptedState(error.localizedDescription)
    }
  }

  private func loadStateLocked() throws -> PersistedMobileVaultState {
    let fm = FileManager.default
    guard fm.fileExists(atPath: stateFileURL.path) else {
      let floor = try hooks.counterFloorProvider?() ?? 0
      let revFloor = try hooks.stateRevFloorProvider?() ?? 0
      let fresh = PersistedMobileVaultState(counter: floor, stateRevision: revFloor)
      let data = try encodeStateFile(fresh)
      try atomicWriteLocked(data: data, to: stateFileURL)
      return fresh
    }
    var st = stat()
    guard lstat(stateFileURL.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
      throw OniVaultStateStoreError.insecureStateDirectory("state.json must be a regular file")
    }
    let data = try Data(contentsOf: stateFileURL)
    let state = try decodeStateFile(data)
    if let floor = try hooks.counterFloorProvider?(), state.counter < floor {
      throw OniVaultStateStoreError.tamperedState(
        "state.json counter \(state.counter) rolled back behind Keychain floor \(floor)"
      )
    }
    if let revFloor = try hooks.stateRevFloorProvider?(), state.stateRevision < revFloor {
      throw OniVaultStateStoreError.tamperedState(
        "state.json revision \(state.stateRevision) rolled back behind Keychain floor \(revFloor)"
      )
    }
    return state
  }

  private func persistMutatedStateLocked(
    _ state: inout PersistedMobileVaultState,
    onStatePointerCommitted: () -> Void = {}
  ) throws {
    let revFloor = try hooks.stateRevFloorProvider?() ?? 0
    state.stateRevision = max(state.stateRevision, revFloor) &+ 1
    let encoded = try encodeStateFile(state)
    try atomicWriteLocked(data: encoded, to: stateFileURL)
    onStatePointerCommitted()
    try hooks.stateRevFloorUpdater?(state.stateRevision)
  }

  public func loadState() throws -> PersistedMobileVaultState {
    try withFileLock {
      try loadStateLocked()
    }
  }

  @discardableResult
  public func mutateState<T>(_ body: (inout PersistedMobileVaultState) throws -> T) throws -> T {
    try withFileLock {
      var state = try loadStateLocked()
      let result = try body(&state)
      try persistMutatedStateLocked(&state)
      return result
    }
  }

  public func verifyOrRecordKeyProtection(_ actual: MobileKeyProtectionLevel) throws {
    try mutateState { state in
      if let existing = state.initializedKeyProtection {
        if existing != actual {
          throw OniVaultStateStoreError.keyProtectionChanged(expected: existing, actual: actual)
        }
      } else {
        state.initializedKeyProtection = actual
      }
    }
  }

  public func nextCounter() throws -> UInt64 {
    try withFileLock {
      var state = try loadStateLocked()
      let floor = try hooks.counterFloorProvider?() ?? 0
      var next = max(state.counter, floor) &+ 1
      if next == 0 {
        next = 1
      }
      state.counter = next
      try persistMutatedStateLocked(&state)
      try hooks.counterFloorUpdater?(next)
      return next
    }
  }

  public func pinBroker(_ broker: PinnedBroker, makeActive: Bool = false) throws {
    try mutateState { state in
      state.pinnedBrokers[broker.brokerIdHex] = broker
      if makeActive || state.activeBrokerIdHex == nil {
        state.activeBrokerIdHex = broker.brokerIdHex
      }
    }
  }

  public func unpinBroker(brokerIdHex: String) throws {
    let normalized = brokerIdHex.lowercased()
    try mutateState { state in
      state.pinnedBrokers.removeValue(forKey: normalized)
      if state.activeBrokerIdHex == normalized {
        state.activeBrokerIdHex = state.pinnedBrokers.keys.min()
      }
    }
  }

  public func resolvePinnedBroker(
    brokerIdHex: String?,
    requireExplicitWhenMultiple: Bool = true
  ) throws -> PinnedBroker? {
    let state = try loadState()
    if let id = brokerIdHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty {
      return state.pinnedBrokers[id]
    }
    if state.pinnedBrokers.count == 1 {
      return state.pinnedBrokers.values.first
    }
    if !requireExplicitWhenMultiple, let active = state.activeBrokerIdHex {
      return state.pinnedBrokers[active]
    }
    return nil
  }

  public func resetStatePreservingCounterFloor() throws {
    try withFileLock {
      let fm = FileManager.default
      if let entries = try? fm.contentsOfDirectory(
        at: stateDir,
        includingPropertiesForKeys: nil,
        options: []
      ) {
        for entry in entries {
          let name = entry.lastPathComponent
          if name == "state.json"
            || name.hasPrefix("sealed_maint")
            || name.hasPrefix("sealed_scope") {
            try? fm.removeItem(at: entry)
          }
        }
      }
      let floor = try hooks.counterFloorProvider?() ?? 0
      let revFloor = try hooks.stateRevFloorProvider?() ?? 0
      var fresh = PersistedMobileVaultState(counter: floor, stateRevision: revFloor)
      try persistMutatedStateLocked(&fresh)
    }
  }

  public func commitSyncGeneration(
    sealedMaintB64: String,
    sealedScopeB64: String,
    mutate: (inout PersistedMobileVaultState) throws -> Void
  ) throws {
    try withFileLock {
      var state = try loadStateLocked()
      let prevGen = state.activeSyncGeneration
      let nextGen = prevGen &+ 1
      let nextMaintURL = sealedMaintURL(generation: nextGen)
      let nextScopeURL = sealedScopeURL(generation: nextGen)
      try mutate(&state)
      var statePointerInstalled = false
      do {
        try atomicWriteLocked(data: Data(sealedMaintB64.utf8), to: nextMaintURL)
        try atomicWriteLocked(data: Data(sealedScopeB64.utf8), to: nextScopeURL)
        state.activeSyncGeneration = nextGen
        try persistMutatedStateLocked(&state) {
          statePointerInstalled = true
        }
      } catch {
        if !statePointerInstalled {
          try? FileManager.default.removeItem(at: nextMaintURL)
          try? FileManager.default.removeItem(at: nextScopeURL)
        }
        throw error
      }
      if prevGen > 0 && prevGen != nextGen {
        try? FileManager.default.removeItem(at: sealedMaintURL(generation: prevGen))
        try? FileManager.default.removeItem(at: sealedScopeURL(generation: prevGen))
      }
    }
  }

  public func loadSealedMaintB64() throws -> String? {
    try withFileLock {
      let state = try loadStateLocked()
      let url = sealedMaintURL(generation: state.activeSyncGeneration)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try String(contentsOf: url, encoding: .utf8)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }

  public func loadSealedScopeB64() throws -> String? {
    try withFileLock {
      let state = try loadStateLocked()
      let url = sealedScopeURL(generation: state.activeSyncGeneration)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try String(contentsOf: url, encoding: .utf8)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }
}
