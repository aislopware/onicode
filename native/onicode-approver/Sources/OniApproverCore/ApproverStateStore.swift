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

public struct PersistedApproverState: Sendable, Codable, Equatable {
    public var version: Int
    public var counter: UInt64
    public var deviceIdentifier: String
    public var initializedKeyProtection: KeyProtectionLevel?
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

    public init(
        version: Int = 2,
        counter: UInt64 = 0,
        deviceIdentifier: String = UUID().uuidString.lowercased(),
        initializedKeyProtection: KeyProtectionLevel? = nil,
        activeBrokerIdHex: String? = nil,
        pinnedBrokers: [String: PinnedBroker] = [:],
        serverUrl: String? = nil,
        vaultEmail: String? = nil,
        lastSyncedAt: UInt64? = nil,
        collectionPins: [String: CollectionScopePin] = [:],
        itemPins: [String: ItemScopePin] = [:],
        organizations: [VaultOrgSummary] = [],
        pinsRevision: UInt64 = 0,
        activeSyncGeneration: UInt64 = 0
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
    }

    private enum CodingKeys: String, CodingKey {
        case version, counter, deviceIdentifier, initializedKeyProtection, activeBrokerIdHex
        case pinnedBrokers, serverUrl, vaultEmail, lastSyncedAt, collectionPins, itemPins
        case organizations, pinsRevision, activeSyncGeneration
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 2
        counter = try c.decodeIfPresent(UInt64.self, forKey: .counter) ?? 0
        deviceIdentifier = try c.decodeIfPresent(String.self, forKey: .deviceIdentifier) ?? UUID().uuidString.lowercased()
        initializedKeyProtection = try c.decodeIfPresent(KeyProtectionLevel.self, forKey: .initializedKeyProtection)
        activeBrokerIdHex = try c.decodeIfPresent(String.self, forKey: .activeBrokerIdHex)
        pinnedBrokers = try c.decodeIfPresent([String: PinnedBroker].self, forKey: .pinnedBrokers) ?? [:]
        serverUrl = try c.decodeIfPresent(String.self, forKey: .serverUrl)
        vaultEmail = try c.decodeIfPresent(String.self, forKey: .vaultEmail)
        lastSyncedAt = try c.decodeIfPresent(UInt64.self, forKey: .lastSyncedAt)
        collectionPins = try c.decodeIfPresent([String: CollectionScopePin].self, forKey: .collectionPins) ?? [:]
        itemPins = try c.decodeIfPresent([String: ItemScopePin].self, forKey: .itemPins) ?? [:]
        organizations = try c.decodeIfPresent([VaultOrgSummary].self, forKey: .organizations) ?? []
        pinsRevision = try c.decodeIfPresent(UInt64.self, forKey: .pinsRevision) ?? 0
        activeSyncGeneration = try c.decodeIfPresent(UInt64.self, forKey: .activeSyncGeneration) ?? 0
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

public enum ApproverStateStoreError: Error, LocalizedError, Sendable {
    case ioFailure(String)
    case insecureStateDirectory(String)
    case corruptedState(String)
    case tamperedState(String)
    case keyProtectionChanged(expected: KeyProtectionLevel, actual: KeyProtectionLevel)

    public var errorDescription: String? {
        switch self {
        case .ioFailure(let msg): return "Approver state I/O error: \(msg)"
        case .insecureStateDirectory(let msg): return "Refusing insecure Approver state directory: \(msg)"
        case .corruptedState(let msg): return "Approver state is corrupted: \(msg)"
        case .tamperedState(let msg): return "Approver state failed Keychain HMAC integrity check: \(msg)"
        case .keyProtectionChanged(let expected, let actual):
            return "Approver Keychain protection tier changed from \(expected.rawValue) to \(actual.rawValue); refusing to silently generate a new identity."
        }
    }
}

/// Persists Keychain-HMAC-authenticated approver state (pinned broker Ed25519/X25519 keys,
/// monotonic counter, scope pins, and initialized key protection tier) alongside already-AEAD-sealed
/// keyrings (`sealed_maint.b64`, `sealed_scope.b64`) under a verified non-symlink `0700` directory
/// protected by cross-process `flock`.
/// Plaintext secrets and raw vault keys are NEVER written here.
public final class ApproverStateStore: @unchecked Sendable {
    private static let hmacDomainTag = Data("onicode/approver-state/v1\u{00}".utf8)

    private let stateDir: URL
    private let stateMacKeyProvider: (@Sendable () throws -> Data)?
    private let lock = NSLock()

    public init(
        stateDir: URL? = nil,
        stateMacKeyProvider: (@Sendable () throws -> Data)? = nil
    ) {
        self.stateMacKeyProvider = stateMacKeyProvider
        if let stateDir {
            self.stateDir = stateDir
        } else {
            #if DEBUG
            if let envDir = ProcessInfo.processInfo.environment["ONICODE_APPROVER_STATE_DIR"]?
                .trimmingCharacters(in: .whitespacesAndNewlines),
                !envDir.isEmpty
            {
                self.stateDir = URL(fileURLWithPath: envDir, isDirectory: true)
                return
            }
            #endif
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support", isDirectory: true)
            self.stateDir = appSupport.appendingPathComponent("OnicodeApprover", isDirectory: true)
        }
    }

    public var directoryURL: URL { stateDir }

    private var stateFileURL: URL { stateDir.appendingPathComponent("state.json") }
    private var lockFileURL: URL { stateDir.appendingPathComponent("state.lock") }
    private var sealedMaintURL: URL { stateDir.appendingPathComponent("sealed_maint.b64") }
    private var sealedScopeURL: URL { stateDir.appendingPathComponent("sealed_scope.b64") }

    private func verifyDirectoryLocked() throws {
        let fm = FileManager.default
        let dirPath = stateDir.path
        var st = stat()
        if lstat(dirPath, &st) != 0 {
            if errno != ENOENT {
                throw ApproverStateStoreError.ioFailure("lstat \(dirPath): errno \(errno)")
            }
            try fm.createDirectory(at: stateDir, withIntermediateDirectories: true, attributes: [
                .posixPermissions: 0o700,
            ])
            guard lstat(dirPath, &st) == 0 else {
                throw ApproverStateStoreError.ioFailure("lstat after mkdir \(dirPath): errno \(errno)")
            }
        }
        let modeType = st.st_mode & S_IFMT
        if modeType == S_IFLNK {
            throw ApproverStateStoreError.insecureStateDirectory("state directory \(dirPath) is a symlink")
        }
        if modeType != S_IFDIR {
            throw ApproverStateStoreError.insecureStateDirectory("state path \(dirPath) is not a directory")
        }
        let euid = geteuid()
        if st.st_uid != euid {
            throw ApproverStateStoreError.insecureStateDirectory(
                "state directory \(dirPath) is owned by uid \(st.st_uid), expected \(euid)"
            )
        }
        if (st.st_mode & 0o777) != 0o700 {
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dirPath)
        }
    }

    private func withFileLock<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        try verifyDirectoryLocked()

        let fd = open(lockFileURL.path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            throw ApproverStateStoreError.ioFailure("open \(lockFileURL.path): errno \(errno)")
        }
        defer {
            _ = flock(fd, LOCK_UN)
            close(fd)
        }
        guard flock(fd, LOCK_EX) == 0 else {
            throw ApproverStateStoreError.ioFailure("flock \(lockFileURL.path): errno \(errno)")
        }
        return try body()
    }

    private func atomicWriteLocked(data: Data, to url: URL) throws {
        try verifyDirectoryLocked()
        let tempURL = url.deletingLastPathComponent()
            .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        let fm = FileManager.default
        guard fm.createFile(atPath: tempURL.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw ApproverStateStoreError.ioFailure("Unable to create temp file \(tempURL.path)")
        }
        do {
            let handle = try FileHandle(forWritingTo: tempURL)
            defer { try? handle.close() }
            try handle.write(contentsOf: data)
            try handle.synchronize()
            try handle.close()
            _ = try fm.replaceItemAt(url, withItemAt: tempURL, backupItemName: nil, options: [])
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            try? fm.removeItem(at: tempURL)
            throw ApproverStateStoreError.ioFailure(error.localizedDescription)
        }
    }

    private func computeMac(for payload: Data, key: Data) -> Data {
        var macInput = Data(capacity: Self.hmacDomainTag.count + payload.count)
        macInput.append(Self.hmacDomainTag)
        macInput.append(payload)
        let symKey = SymmetricKey(data: key)
        return Data(HMAC<SHA256>.authenticationCode(for: macInput, using: symKey))
    }

    private func verifyMac(_ mac: Data, for payload: Data, key: Data) -> Bool {
        var macInput = Data(capacity: Self.hmacDomainTag.count + payload.count)
        macInput.append(Self.hmacDomainTag)
        macInput.append(payload)
        let symKey = SymmetricKey(data: key)
        return HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: macInput, using: symKey)
    }

    private func encodeStateFile(_ state: PersistedApproverState) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let payload = try encoder.encode(state)
        guard let keyProvider = stateMacKeyProvider else {
            return payload
        }
        let macKey = try keyProvider()
        let mac = computeMac(for: payload, key: macKey)
        let envelope = AuthenticatedStateEnvelope(
            payloadB64: P256LowS.encodeBase64Url(payload),
            hmacSha256B64: P256LowS.encodeBase64Url(mac)
        )
        let prettyEncoder = JSONEncoder()
        prettyEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try prettyEncoder.encode(envelope)
    }

    private func decodeStateFile(_ data: Data) throws -> PersistedApproverState {
        if let keyProvider = stateMacKeyProvider {
            let envelope: AuthenticatedStateEnvelope
            do {
                envelope = try JSONDecoder().decode(AuthenticatedStateEnvelope.self, from: data)
            } catch {
                throw ApproverStateStoreError.tamperedState(
                    "state.json is not a valid HMAC-authenticated envelope"
                )
            }
            guard let payload = P256LowS.decodeBase64Url(envelope.payloadB64),
                  let mac = P256LowS.decodeBase64Url(envelope.hmacSha256B64)
            else {
                throw ApproverStateStoreError.tamperedState("malformed base64url in state envelope")
            }
            let macKey = try keyProvider()
            guard verifyMac(mac, for: payload, key: macKey) else {
                throw ApproverStateStoreError.tamperedState(
                    "HMAC mismatch — state.json was modified outside Onicode Approver or copied from another device"
                )
            }
            do {
                return try JSONDecoder().decode(PersistedApproverState.self, from: payload)
            } catch {
                throw ApproverStateStoreError.corruptedState(error.localizedDescription)
            }
        }
        do {
            return try JSONDecoder().decode(PersistedApproverState.self, from: data)
        } catch {
            throw ApproverStateStoreError.corruptedState(error.localizedDescription)
        }
    }

    private func loadStateLocked() throws -> PersistedApproverState {
        let fm = FileManager.default
        guard fm.fileExists(atPath: stateFileURL.path) else {
            let fresh = PersistedApproverState()
            let data = try encodeStateFile(fresh)
            try atomicWriteLocked(data: data, to: stateFileURL)
            return fresh
        }
        var st = stat()
        guard lstat(stateFileURL.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
            throw ApproverStateStoreError.insecureStateDirectory("state.json must be a regular file")
        }
        let data = try Data(contentsOf: stateFileURL)
        return try decodeStateFile(data)
    }

    public func loadState() throws -> PersistedApproverState {
        try withFileLock {
            try loadStateLocked()
        }
    }

    @discardableResult
    public func mutateState<T>(_ body: (inout PersistedApproverState) throws -> T) throws -> T {
        try withFileLock {
            var state = try loadStateLocked()
            let result = try body(&state)
            let encoded = try encodeStateFile(state)
            try atomicWriteLocked(data: encoded, to: stateFileURL)
            return result
        }
    }

    /// Verifies that the Keychain protection tier has not unexpectedly changed since the approver
    /// was initialized, persisting the initial tier on first use.
    public func verifyOrRecordKeyProtection(_ actual: KeyProtectionLevel) throws {
        try mutateState { state in
            if let existing = state.initializedKeyProtection {
                if existing != actual {
                    throw ApproverStateStoreError.keyProtectionChanged(expected: existing, actual: actual)
                }
            } else {
                state.initializedKeyProtection = actual
            }
        }
    }

    /// Atomically increments and durably persists the replay-protection counter under cross-process flock.
    public func nextCounter() throws -> UInt64 {
        try mutateState { state in
            state.counter &+= 1
            if state.counter == 0 {
                state.counter = 1
            }
            return state.counter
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
                state.activeBrokerIdHex = state.pinnedBrokers.keys.sorted().first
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

    private func sealedMaintURL(generation: UInt64) -> URL {
        generation == 0
            ? sealedMaintURL
            : stateDir.appendingPathComponent("sealed_maint.\(generation).b64")
    }

    private func sealedScopeURL(generation: UInt64) -> URL {
        generation == 0
            ? sealedScopeURL
            : stateDir.appendingPathComponent("sealed_scope.\(generation).b64")
    }

    /// Atomically publishes both sealed keyrings and HMAC-authenticated state metadata as a single
    /// numbered generation: stages the new generation's files first, commits `state.json` pointing to
    /// `nextGen`, and removes the superseded generation only after commit succeeds.
    public func commitSyncGeneration(
        sealedMaintB64: String,
        sealedScopeB64: String,
        mutate: (inout PersistedApproverState) throws -> Void
    ) throws {
        try withFileLock {
            var state = try loadStateLocked()
            let prevGen = state.activeSyncGeneration
            let nextGen = prevGen &+ 1
            let nextMaintURL = sealedMaintURL(generation: nextGen)
            let nextScopeURL = sealedScopeURL(generation: nextGen)
            try atomicWriteLocked(data: Data(sealedMaintB64.utf8), to: nextMaintURL)
            try atomicWriteLocked(data: Data(sealedScopeB64.utf8), to: nextScopeURL)
            try mutate(&state)
            state.activeSyncGeneration = nextGen
            let encoded = try encodeStateFile(state)
            try atomicWriteLocked(data: encoded, to: stateFileURL)
            if prevGen > 0 && prevGen != nextGen {
                try? FileManager.default.removeItem(at: sealedMaintURL(generation: prevGen))
                try? FileManager.default.removeItem(at: sealedScopeURL(generation: prevGen))
            }
        }
    }

    public func saveSealedKeyrings(sealedMaintB64: String, sealedScopeB64: String) throws {
        try commitSyncGeneration(sealedMaintB64: sealedMaintB64, sealedScopeB64: sealedScopeB64) { _ in }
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
