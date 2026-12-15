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
    public var activeBrokerIdHex: String?
    public var pinnedBrokers: [String: PinnedBroker]
    public var serverUrl: String?
    public var vaultEmail: String?
    public var lastSyncedAt: UInt64?
    public var collectionPins: [String: CollectionScopePin]
    public var itemPins: [String: ItemScopePin]
    public var organizations: [VaultOrgSummary]

    public init(
        version: Int = 1,
        counter: UInt64 = 0,
        deviceIdentifier: String = UUID().uuidString.lowercased(),
        activeBrokerIdHex: String? = nil,
        pinnedBrokers: [String: PinnedBroker] = [:],
        serverUrl: String? = nil,
        vaultEmail: String? = nil,
        lastSyncedAt: UInt64? = nil,
        collectionPins: [String: CollectionScopePin] = [:],
        itemPins: [String: ItemScopePin] = [:],
        organizations: [VaultOrgSummary] = []
    ) {
        self.version = version
        self.counter = counter
        self.deviceIdentifier = deviceIdentifier
        self.activeBrokerIdHex = activeBrokerIdHex
        self.pinnedBrokers = pinnedBrokers
        self.serverUrl = serverUrl
        self.vaultEmail = vaultEmail
        self.lastSyncedAt = lastSyncedAt
        self.collectionPins = collectionPins
        self.itemPins = itemPins
        self.organizations = organizations
    }
}

public enum ApproverStateStoreError: Error, LocalizedError, Sendable {
    case ioFailure(String)
    case corruptedState(String)

    public var errorDescription: String? {
        switch self {
        case .ioFailure(let msg): return "Approver state I/O error: \(msg)"
        case .corruptedState(let msg): return "Approver state is corrupted: \(msg)"
        }
    }
}

/// Persists non-secret metadata (monotonic counter, pinned broker Ed25519/X25519 keys,
/// scope pins) and already-AEAD-sealed keyrings (`sealed_maint.b64`, `sealed_scope.b64`)
/// under a `0700` state directory with `0600` atomic writes.
/// Plaintext secrets and raw vault keys are NEVER written here.
public final class ApproverStateStore: @unchecked Sendable {
    private let stateDir: URL
    private let lock = NSLock()

    public init(stateDir: URL? = nil) {
        if let stateDir {
            self.stateDir = stateDir
        } else if let envDir = ProcessInfo.processInfo.environment["ONICODE_APPROVER_STATE_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
            !envDir.isEmpty
        {
            self.stateDir = URL(fileURLWithPath: envDir, isDirectory: true)
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support", isDirectory: true)
            self.stateDir = appSupport.appendingPathComponent("OnicodeApprover", isDirectory: true)
        }
    }

    public var directoryURL: URL { stateDir }

    private var stateFileURL: URL { stateDir.appendingPathComponent("state.json") }
    private var sealedMaintURL: URL { stateDir.appendingPathComponent("sealed_maint.b64") }
    private var sealedScopeURL: URL { stateDir.appendingPathComponent("sealed_scope.b64") }

    private func ensureDirectoryLocked() throws {
        let fm = FileManager.default
        if !fm.fileExists(atPath: stateDir.path) {
            try fm.createDirectory(at: stateDir, withIntermediateDirectories: true, attributes: [
                .posixPermissions: 0o700,
            ])
        } else {
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stateDir.path)
        }
    }

    private func atomicWriteLocked(data: Data, to url: URL) throws {
        try ensureDirectoryLocked()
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

    private func loadStateLocked() throws -> PersistedApproverState {
        let fm = FileManager.default
        guard fm.fileExists(atPath: stateFileURL.path) else {
            let fresh = PersistedApproverState()
            let data = try encodeState(fresh)
            try atomicWriteLocked(data: data, to: stateFileURL)
            return fresh
        }
        let data = try Data(contentsOf: stateFileURL)
        do {
            return try JSONDecoder().decode(PersistedApproverState.self, from: data)
        } catch {
            throw ApproverStateStoreError.corruptedState(error.localizedDescription)
        }
    }

    private func encodeState(_ state: PersistedApproverState) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(state)
    }

    public func loadState() throws -> PersistedApproverState {
        lock.lock()
        defer { lock.unlock() }
        return try loadStateLocked()
    }

    @discardableResult
    public func mutateState<T>(_ body: (inout PersistedApproverState) throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        var state = try loadStateLocked()
        let result = try body(&state)
        let encoded = try encodeState(state)
        try atomicWriteLocked(data: encoded, to: stateFileURL)
        return result
    }

    /// Atomically increments and durably persists the replay-protection counter before signing.
    public func nextCounter() throws -> UInt64 {
        try mutateState { state in
            state.counter &+= 1
            if state.counter == 0 {
                state.counter = 1
            }
            return state.counter
        }
    }

    public func pinBroker(_ broker: PinnedBroker) throws {
        try mutateState { state in
            state.pinnedBrokers[broker.brokerIdHex] = broker
            state.activeBrokerIdHex = broker.brokerIdHex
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

    public func resolvePinnedBroker(brokerIdHex: String?) throws -> PinnedBroker? {
        let state = try loadState()
        if let id = brokerIdHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty {
            return state.pinnedBrokers[id]
        }
        if let active = state.activeBrokerIdHex {
            return state.pinnedBrokers[active]
        }
        if state.pinnedBrokers.count == 1 {
            return state.pinnedBrokers.values.first
        }
        return nil
    }

    public func saveSealedKeyrings(sealedMaintB64: String, sealedScopeB64: String) throws {
        lock.lock()
        defer { lock.unlock() }
        try atomicWriteLocked(data: Data(sealedMaintB64.utf8), to: sealedMaintURL)
        try atomicWriteLocked(data: Data(sealedScopeB64.utf8), to: sealedScopeURL)
    }

    public func loadSealedMaintB64() throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard FileManager.default.fileExists(atPath: sealedMaintURL.path) else { return nil }
        return try String(contentsOf: sealedMaintURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public func loadSealedScopeB64() throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard FileManager.default.fileExists(atPath: sealedScopeURL.path) else { return nil }
        return try String(contentsOf: sealedScopeURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
