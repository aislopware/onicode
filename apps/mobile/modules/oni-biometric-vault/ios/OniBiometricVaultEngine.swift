import CryptoKit
import Foundation

public enum MobileVaultEngineError: Error, LocalizedError, Sendable {
  case brokerNotPinned(String?)
  case invalidBrokerId
  case brokerIdMismatch(expected: String, actual: String)
  case boundCipherMismatch(bound: String, selected: String)
  case boundFieldMismatch(bound: [String], selected: [String])
  case invalidFieldSelection
  case boundItemNotInScope(String)
  case unboundSelectionRequired
  case changedItemAckRequired
  case descriptorExpired
  case pinsConflict
  case syncConflict(String)
  case missingPairingChallenge
  case missingVaultScope
  case invalidVerdict(UInt8)
  case invalidAdminAction(String)
  case invalidBase64(String)

  public var errorCode: String {
    switch self {
    case .brokerNotPinned: return "BROKER_NOT_PINNED"
    case .invalidBrokerId: return "INVALID_ARGUMENT"
    case .brokerIdMismatch: return "BROKER_ID_MISMATCH"
    case .boundCipherMismatch: return "BOUND_CIPHER_MISMATCH"
    case .boundFieldMismatch: return "BOUND_FIELD_MISMATCH"
    case .invalidFieldSelection: return "INVALID_FIELD_SELECTION"
    case .boundItemNotInScope: return "BOUND_ITEM_NOT_IN_SCOPE"
    case .unboundSelectionRequired: return "UNBOUND_SELECTION_REQUIRED"
    case .changedItemAckRequired: return "CHANGED_ITEM_ACK_REQUIRED"
    case .descriptorExpired: return "DESCRIPTOR_EXPIRED"
    case .pinsConflict: return "PINS_CONFLICT"
    case .syncConflict: return "SYNC_CONFLICT"
    case .missingPairingChallenge: return "MISSING_CHALLENGE"
    case .missingVaultScope: return "MISSING_VAULT_SCOPE"
    case .invalidVerdict: return "INVALID_VERDICT"
    case .invalidAdminAction: return "INVALID_ADMIN_ACTION"
    case .invalidBase64: return "INVALID_BASE64"
    }
  }

  public var errorDescription: String? {
    switch self {
    case .brokerNotPinned(let id):
      if let id, !id.isEmpty {
        return "Broker '\(id)' is not pinned on this device. Pair this broker first."
      }
      return "No pinned broker found (or multiple brokers are pinned and brokerIdHex was omitted)."
    case .invalidBrokerId:
      return "brokerIdHex must not be empty."
    case .brokerIdMismatch(let expected, let actual):
      return "Descriptor broker_id '\(actual)' does not match pinned broker '\(expected)'."
    case .boundCipherMismatch(let bound, let selected):
      return "Selected cipher '\(selected)' conflicts with descriptor-bound cipher '\(bound)'."
    case .boundFieldMismatch(let bound, let selected):
      return "Selected fields \(selected) conflict with descriptor-bound fields \(bound)."
    case .invalidFieldSelection:
      return "selectedFieldNames must name at least one field, or be omitted."
    case .boundItemNotInScope(let uuid):
      return "Descriptor-bound Bitwarden item '\(uuid)' is not present in the local approved scope."
    case .unboundSelectionRequired:
      return "Descriptor has an unbound item; select a scoped Bitwarden item before approving."
    case .changedItemAckRequired:
      return "Selected Bitwarden item changed since pinning; confirm the change before approving."
    case .descriptorExpired:
      return "This secret approval request has expired. Ask the agent to request a fresh lease."
    case .pinsConflict:
      return "Scope pins changed while vault sync was in progress; retry sync to apply updated pins."
    case .syncConflict(let msg):
      return msg
    case .missingPairingChallenge:
      return "Pairing URI is missing required 'challenge' nonce."
    case .missingVaultScope:
      return "No synced Bitwarden vault scope found on this device. Sync Bitwarden first."
    case .invalidVerdict(let verdict):
      return "Invalid verdict \(verdict) (expected 0=Decline or 1=Approve)."
    case .invalidAdminAction(let msg):
      return "Invalid admin action: \(msg)"
    case .invalidBase64(let field):
      return "Invalid Base64URL data in field '\(field)'."
    }
  }
}

public struct MobileVaultProbeResult: Sendable, Codable, Equatable {
  public let version: String
  public let abiVersion: Int32
  public let vaultCoreLinked: Bool
  public let available: Bool
  public let biometryType: MobileBiometryType
  public let secureEnclave: Bool
  public let keyProtection: MobileKeyProtectionLevel?
  public let approverKeyIdB64: String?
  public let sigPkSec1B64: String?
  public let revokePkSec1B64: String?
  public let pinnedBrokers: [PinnedBroker]
  public let hasSyncedScope: Bool
  public let scopeItemCount: Int
  public let serverUrl: String?
  public let lastSyncedAt: UInt64?
}

public struct MobilePairBrokerResult: Sendable, Codable, Equatable {
  public let brokerIdHex: String
  public let brokerEd25519PkB64: String
  public let brokerKemPkB64: String
  public let mode: String
  public let pairingSas: String
  public let signedRegistrationB64: String
  public let approverKeyIdB64: String
  public let sigPkSec1B64: String
  public let revokePkSec1B64: String
}

public struct MobileSyncVaultInput: Sendable, Codable {
  public let serverUrl: String
  public let auth: BitwardenAuthPayload
  public let deviceName: String?
  public let collectionPins: [String: CollectionScopePin]?
  public let itemPins: [String: ItemScopePin]?
  public let extraCaPem: String?
  public let publishToBrokerIdHex: String?
  public let allowLoopbackHttp: Bool?

  public init(
    serverUrl: String,
    auth: BitwardenAuthPayload,
    deviceName: String? = nil,
    collectionPins: [String: CollectionScopePin]? = nil,
    itemPins: [String: ItemScopePin]? = nil,
    extraCaPem: String? = nil,
    publishToBrokerIdHex: String? = nil,
    allowLoopbackHttp: Bool? = nil
  ) {
    self.serverUrl = serverUrl
    self.auth = auth
    self.deviceName = deviceName
    self.collectionPins = collectionPins
    self.itemPins = itemPins
    self.extraCaPem = extraCaPem
    self.publishToBrokerIdHex = publishToBrokerIdHex
    self.allowLoopbackHttp = allowLoopbackHttp
  }
}

public struct MobileSyncVaultResult: Sendable, Codable, Equatable {
  public let serverUrl: String
  public let syncedAt: UInt64
  public let catalogItems: [CatalogItemSummary]
  public let organizations: [VaultOrgSummary]
  public let warnings: [String]
  public let signedCatalogPublishB64: String?
  public let publishStatus: String
}

public struct MobileApproveDescriptorInput: Sendable, Codable {
  public let brokerIdHex: String?
  public let signedDescriptorB64: String
  /// `0 = Decline`, `1 = Approve`
  public let verdict: UInt8
  public let selectedCipherId: String?
  public let selectedFieldNames: [String]?
  public let acknowledgeChanged: Bool?
  public let allowDevTag: Bool?

  public init(
    brokerIdHex: String? = nil,
    signedDescriptorB64: String,
    verdict: UInt8 = 1,
    selectedCipherId: String? = nil,
    selectedFieldNames: [String]? = nil,
    acknowledgeChanged: Bool? = nil,
    allowDevTag: Bool? = nil
  ) {
    self.brokerIdHex = brokerIdHex
    self.signedDescriptorB64 = signedDescriptorB64
    self.verdict = verdict
    self.selectedCipherId = selectedCipherId
    self.selectedFieldNames = selectedFieldNames
    self.acknowledgeChanged = acknowledgeChanged
    self.allowDevTag = allowDevTag
  }
}

public struct MobileApproveDescriptorResult: Sendable, Codable, Equatable {
  public let verdict: UInt8
  public let descHashHex: String
  public let signedDecisionB64: String
  public let resolvedItemName: String
  public let resolvedFieldNames: [String]
  public let compactReason: String
  public let brokerMode: String
  public let keyProtection: MobileKeyProtectionLevel
}

public struct MobileResolvedApprovalPreview: Sendable, Codable, Equatable {
  public let broker: PinnedBroker
  public let verified: VerifyDescriptorResponse
  public let hasBoundItems: Bool
  public let boundItems: [CatalogItemSummary]
  public let anyBoundItemChanged: Bool
}

public struct MobileSignAdminActionInput: Sendable, Codable {
  public let brokerIdHex: String?
  public let action: String
  public let targetId: String?
  public let useRevokeKey: Bool?

  public init(
    brokerIdHex: String? = nil,
    action: String,
    targetId: String? = nil,
    useRevokeKey: Bool? = nil
  ) {
    self.brokerIdHex = brokerIdHex
    self.action = action
    self.targetId = targetId
    self.useRevokeKey = useRevokeKey
  }
}

public struct MobileSignedEnvelopeResult: Sendable, Codable, Equatable {
  public let brokerIdHex: String
  public let signedCborB64: String
  public let counter: UInt64
  public let keyRole: UInt8
}

/// Coordinates iOS Keychain-authenticated broker pinning, statically linked `liboni_vault_core.a`
/// Bitwarden decryption + HPKE sealing, persistent monotonic counters, and Face ID / Touch ID
/// WYSIWYS signing. Plaintext Bitwarden keys and secret values never cross into JS.
public final class OniBiometricVaultEngine: Sendable {
  public static let approverVersion = "0.2.0"
  public static let maxLocalizedReasonChars = 150

  private static let revokeKeyAllowedActions: Set<String> = [
    "revoke_all",
    "revoke_grant",
    "freeze_item",
  ]
  private static let allAllowedAdminActions: Set<String> = [
    "revoke_all",
    "revoke_grant",
    "freeze_item",
    "clear_unattended_suspension",
    "authorize_pairing",
    "revoke_approver",
    "add_honey_item",
    "remove_honey_item",
  ]

  public let signer: any MobileApproverSigner
  public let bridge: OniVaultCoreBridge
  public let store: OniVaultStateStore

  public init(
    signer: any MobileApproverSigner = IosVaultKeychain(),
    bridge: OniVaultCoreBridge = .shared,
    store: OniVaultStateStore? = nil
  ) {
    self.signer = signer
    self.bridge = bridge
    self.store = store ?? OniVaultStateStore(
      hooks: MobileVaultIntegrityHooks(
        stateMacKeyProvider: { try signer.loadOrCreateStateMacKey() },
        counterFloorProvider: { try signer.loadCounterFloor() },
        counterFloorUpdater: { try signer.advanceCounterFloor(to: $0) },
        stateRevFloorProvider: { try signer.loadStateRevisionFloor() },
        stateRevFloorUpdater: { try signer.advanceStateRevisionFloor(to: $0) }
      )
    )
  }

  private func nowUnixSecs() -> UInt64 {
    UInt64(max(0, Int64(Date().timeIntervalSince1970)))
  }

  private func sanitizePromptFragment(_ input: String, maxChars: Int = 48) -> String {
    let filtered = input.unicodeScalars.filter { scalar in
      scalar.value >= 0x20 && scalar.value != 0x7F
    }
    let clean = String(String.UnicodeScalarView(filtered)).trimmingCharacters(in: .whitespaces)
    if clean.count <= maxChars {
      return clean
    }
    return String(clean.prefix(maxChars - 1)) + "…"
  }

  private static func formatPassDuration(_ secs: UInt64) -> String {
    let hours = secs / 3600
    let mins = (secs % 3600) / 60
    let remSecs = secs % 60
    var parts: [String] = []
    if hours > 0 { parts.append("\(hours)h") }
    if mins > 0 { parts.append("\(mins)m") }
    if remSecs > 0 || parts.isEmpty { parts.append("\(remSecs)s") }
    return parts.joined(separator: " ")
  }

  public func verifyBrokerEd25519(
    brokerPkB64Url: String,
    domainTag: String,
    payloadB64Url: String,
    sigB64Url: String
  ) -> Bool {
    (try? bridge.verifyEd25519(
      brokerEd25519PkB64: brokerPkB64Url,
      domainTag: domainTag,
      payloadB64: payloadB64Url,
      sigB64: sigB64Url
    )) ?? false
  }

  public func probe(includePublicKeys: Bool = true) throws -> MobileVaultProbeResult {
    let bio = signer.probeBiometry()
    let protection = try? signer.probeKeyProtection()
    let state = try store.loadState()
    let sealedScope = try store.loadSealedScopeB64()
    var scopeCount = 0
    if let sealedScope, !sealedScope.isEmpty,
      let kScope = try? signer.loadOrCreateScopeKey(),
      let items = try? bridge.listScopeItems(
        kScopeB64: P256Wire.encodeBase64Url(kScope),
        sealedScopeB64: sealedScope
      ) {
      scopeCount = items.count
    }
    let pub = includePublicKeys ? (try? signer.publicKeys()) : nil
    return MobileVaultProbeResult(
      version: Self.approverVersion,
      abiVersion: OniVaultCoreBridge.abiVersion,
      vaultCoreLinked: true,
      available: bio.available,
      biometryType: bio.biometryType,
      secureEnclave: bio.secureEnclave,
      keyProtection: protection,
      approverKeyIdB64: pub.map { P256Wire.encodeBase64Url($0.approverKeyId) },
      sigPkSec1B64: pub.map { P256Wire.encodeBase64Url($0.sigPublicKeySec1) },
      revokePkSec1B64: pub.map { P256Wire.encodeBase64Url($0.revokePublicKeySec1) },
      pinnedBrokers: state.pinnedBrokers.values.sorted { $0.pairedAt > $1.pairedAt },
      hasSyncedScope: sealedScope.map { !$0.isEmpty } ?? false,
      scopeItemCount: scopeCount,
      serverUrl: state.serverUrl,
      lastSyncedAt: state.lastSyncedAt
    )
  }

  public func pairBroker(
    uri: String,
    deviceLabel: String? = nil,
    requireBiometric: Bool = true
  ) async throws -> MobilePairBrokerResult {
    let parsed = try bridge.parsePairUri(uri)
    guard let challengeB64 = parsed.challengeB64, !challengeB64.isEmpty else {
      throw MobileVaultEngineError.missingPairingChallenge
    }
    let keys = try signer.publicKeys()
    try store.verifyOrRecordKeyProtection(keys.keyProtection)
    let trimmedLabel = deviceLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let resolvedLabel = trimmedLabel.isEmpty ? "iPhone Approver" : trimmedLabel
    let signedAt = nowUnixSecs()

    let prepared = try bridge.preparePairing(
      PreparePairingRequest(
        brokerIdHex: parsed.brokerIdHex,
        brokerEd25519PkB64: parsed.brokerEd25519PkB64,
        brokerKemPkB64: parsed.brokerKemPkB64,
        challengeB64: challengeB64,
        apprKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
        sigPkSec1B64: P256Wire.encodeBase64Url(keys.sigPublicKeySec1),
        revokePkSec1B64: P256Wire.encodeBase64Url(keys.revokePublicKeySec1),
        deviceLabel: resolvedLabel,
        signedAt: signedAt
      )
    )

    guard let signingMessage = P256Wire.decodeBase64Url(prepared.signingMessageB64) else {
      throw MobileVaultEngineError.invalidBase64("signing_message_b64")
    }

    let presence: VerifiedPresenceToken
    if requireBiometric {
      let reason = "Pair Onicode Broker \(parsed.brokerIdHex.prefix(8)) (SAS \(prepared.pairingSas))"
      presence = try await signer.evaluateFreshPresence(localizedReason: reason)
    } else {
      presence = VerifiedPresenceToken(context: nil)
    }

    let signed = try signer.signWithSigKey(message: signingMessage, presence: presence)
    let registrationB64 = try bridge.assemblePairing(
      payloadCborB64: prepared.payloadCborB64,
      ecdsaSigRawLowSB64: P256Wire.encodeBase64Url(signed.signatureRawLowS)
    )

    let pinned = PinnedBroker(
      brokerIdHex: parsed.brokerIdHex,
      brokerEd25519PkB64: parsed.brokerEd25519PkB64,
      brokerKemPkB64: parsed.brokerKemPkB64,
      mode: parsed.mode ?? "managed",
      pairedAt: signedAt
    )
    try store.pinBroker(pinned, makeActive: false)

    return MobilePairBrokerResult(
      brokerIdHex: pinned.brokerIdHex,
      brokerEd25519PkB64: pinned.brokerEd25519PkB64,
      brokerKemPkB64: pinned.brokerKemPkB64,
      mode: pinned.mode,
      pairingSas: prepared.pairingSas,
      signedRegistrationB64: registrationB64,
      approverKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
      sigPkSec1B64: P256Wire.encodeBase64Url(keys.sigPublicKeySec1),
      revokePkSec1B64: P256Wire.encodeBase64Url(keys.revokePublicKeySec1)
    )
  }

  public func unpinBroker(brokerIdHex: String, requireBiometric: Bool = true) async throws {
    let normalized = brokerIdHex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !normalized.isEmpty else {
      throw MobileVaultEngineError.invalidBrokerId
    }
    guard let broker = try store.resolvePinnedBroker(brokerIdHex: normalized) else {
      throw MobileVaultEngineError.brokerNotPinned(normalized)
    }
    if requireBiometric {
      _ = try await signer.evaluateFreshPresence(
        localizedReason: "Remove pinned Onicode Broker \(broker.brokerIdHex.prefix(8))"
      )
    }
    try store.unpinBroker(brokerIdHex: broker.brokerIdHex)
  }

  /// Resets the device approver identity (`K_sig` + `K_revoke`) and clears pinned brokers and
  /// local state (for recovery after biometric enrollment invalidation or cross-device backup
  /// restore), while preserving monotonic counter and state-revision floors in Keychain.
  public func resetApproverIdentity(
    requireBiometric: Bool = true
  ) async throws -> MobileVaultProbeResult {
    var biometryAvailable = signer.probeBiometry().available
    if requireBiometric {
      do {
        _ = try await signer.evaluateFreshPresence(
          localizedReason: "Reset Onicode Approver identity and clear pinned brokers"
        )
        biometryAvailable = true
      } catch OniBiometricVaultError.biometryUnavailable {
        // Biometry genuinely not enrolled / unavailable: allow wipe without regenerating keys.
        biometryAvailable = false
      }
    }
    try signer.resetSigningIdentity()
    try store.resetStatePreservingCounterFloor()
    if biometryAvailable {
      let keys = try signer.publicKeys()
      try store.verifyOrRecordKeyProtection(keys.keyProtection)
    }
    return try probe(includePublicKeys: biometryAvailable)
  }

  public func listScopeItems() throws -> [CatalogItemSummary] {
    guard let sealedScope = try store.loadSealedScopeB64(), !sealedScope.isEmpty else {
      return []
    }
    let kScope = try signer.loadOrCreateScopeKey()
    return try bridge.listScopeItems(
      kScopeB64: P256Wire.encodeBase64Url(kScope),
      sealedScopeB64: sealedScope
    )
  }

  public func setScopePins(
    collectionPins: [String: CollectionScopePin]? = nil,
    itemPins: [String: ItemScopePin]? = nil,
    requireBiometric: Bool = true
  ) async throws -> PersistedMobileVaultState {
    if requireBiometric {
      let colCount = collectionPins?.count ?? 0
      let itemCount = itemPins?.count ?? 0
      _ = try await signer.evaluateFreshPresence(
        localizedReason: "Update Bitwarden scope pins (\(colCount) collections, \(itemCount) items)"
      )
    }
    return try store.mutateState { state in
      if let collectionPins {
        state.collectionPins = collectionPins
      }
      if let itemPins {
        state.itemPins = itemPins
      }
      state.pinsRevision &+= 1
      return state
    }
  }

  private func canonicalBitwardenOrigin(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !trimmed.isEmpty else { return "" }
    let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
    guard let comps = URLComponents(string: withScheme), let host = comps.host?.lowercased() else {
      return trimmed.lowercased()
    }
    let scheme = (comps.scheme ?? "https").lowercased()
    let port = comps.port
    let isDefaultPort = port == nil || (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
    if scheme == "https" && isDefaultPort {
      if host == "vault.bitwarden.com" || host == "bitwarden.com" {
        return "https://vault.bitwarden.com"
      }
      if host == "vault.bitwarden.eu" || host == "bitwarden.eu" {
        return "https://vault.bitwarden.eu"
      }
    }
    if let port, !isDefaultPort {
      return "\(scheme)://\(host):\(port)"
    }
    return "\(scheme)://\(host)"
  }

  private func detectSyncVaultSwitch(
    state: PersistedMobileVaultState,
    input: MobileSyncVaultInput
  ) -> (vaultSwitched: Bool, reason: String?) {
    let serverChanged = state.serverUrl.map { existing in
      !existing.isEmpty && canonicalBitwardenOrigin(existing) != canonicalBitwardenOrigin(input.serverUrl)
    } ?? false
    let incomingExplicitEmail: String
    switch input.auth {
    case .password(let body):
      incomingExplicitEmail = body.email.trimmingCharacters(in: .whitespacesAndNewlines)
    case .refreshToken(let body):
      incomingExplicitEmail = body.email.trimmingCharacters(in: .whitespacesAndNewlines)
    case .apiKey:
      incomingExplicitEmail = ""
    }
    let accountChanged = state.vaultEmail.map { existing in
      !existing.isEmpty && !incomingExplicitEmail.isEmpty
        && existing.caseInsensitiveCompare(incomingExplicitEmail) != .orderedSame
    } ?? false
    let mutatesPins = input.collectionPins != nil || input.itemPins != nil
    if serverChanged {
      return (true, "Switch Bitwarden server to \(sanitizePromptFragment(input.serverUrl, maxChars: 64))")
    }
    if accountChanged {
      return (true, "Switch Bitwarden vault account")
    }
    if mutatesPins {
      return (false, "Update Bitwarden scope pins during vault sync")
    }
    return (false, nil)
  }

  private func resolveOptionalPublishBroker(_ brokerIdHex: String?) throws -> PinnedBroker? {
    guard let publishBrokerId = brokerIdHex?.trimmingCharacters(in: .whitespacesAndNewlines),
      !publishBrokerId.isEmpty
    else {
      return nil
    }
    guard let resolved = try store.resolvePinnedBroker(brokerIdHex: publishBrokerId) else {
      throw MobileVaultEngineError.brokerNotPinned(publishBrokerId)
    }
    return resolved
  }

  private func commitSyncedState(
    initialState: PersistedMobileVaultState,
    input: MobileSyncVaultInput,
    syncRes: BitwardenSyncFfiResponse,
    syncedAt: UInt64,
    vaultSwitched: Bool
  ) throws {
    let mergedCollections = vaultSwitched
      ? (input.collectionPins ?? [:])
      : (input.collectionPins ?? initialState.collectionPins)
    let mergedItems = vaultSwitched
      ? (input.itemPins ?? [:])
      : (input.itemPins ?? initialState.itemPins)
    let mutatesPins = vaultSwitched || input.collectionPins != nil || input.itemPins != nil
    try store.commitSyncGeneration(
      sealedMaintB64: syncRes.sealedMaintB64,
      sealedScopeB64: syncRes.sealedScopeB64
    ) { stateRef in
      if stateRef.deviceIdentifier != initialState.deviceIdentifier {
        throw MobileVaultEngineError.syncConflict(
          "Approver identity changed while vault sync was in progress; retry sync."
        )
      }
      if stateRef.pinsRevision != initialState.pinsRevision {
        throw MobileVaultEngineError.pinsConflict
      }
      let currentServer = canonicalBitwardenOrigin(stateRef.serverUrl ?? "")
      let initialServer = canonicalBitwardenOrigin(initialState.serverUrl ?? "")
      if stateRef.activeSyncGeneration != initialState.activeSyncGeneration
        || currentServer != initialServer {
        throw MobileVaultEngineError.syncConflict(
          "Vault state changed while sync was in progress; retry sync."
        )
      }
      stateRef.serverUrl = input.serverUrl
      let serverEmail = syncRes.accountEmail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let incomingEmail = input.auth.email.trimmingCharacters(in: .whitespacesAndNewlines)
      let resolvedEmail = !serverEmail.isEmpty ? serverEmail : incomingEmail
      if !resolvedEmail.isEmpty {
        stateRef.vaultEmail = resolvedEmail
      } else if vaultSwitched {
        stateRef.vaultEmail = nil
      }
      stateRef.lastSyncedAt = syncedAt
      stateRef.organizations = syncRes.organizations
      stateRef.collectionPins = mergedCollections
      stateRef.itemPins = mergedItems
      if mutatesPins {
        stateRef.pinsRevision &+= 1
      }
    }
  }

  private struct CatalogPublishOutcome {
    let signedCatalogB64: String?
    let status: String
    let warning: String?
  }

  private func publishSyncedCatalog(
    broker: PinnedBroker,
    catalogItems: [CatalogItemSummary],
    syncedAt: UInt64,
    requireBiometric: Bool
  ) async -> CatalogPublishOutcome {
    do {
      let presence: VerifiedPresenceToken
      if requireBiometric {
        presence = try await signer.evaluateFreshPresence(
          localizedReason: "Publish \(catalogItems.count) Bitwarden item names to Onicode Broker"
        )
      } else {
        presence = VerifiedPresenceToken(context: nil)
      }
      let catalogData = try JSONEncoder().encode(catalogItems)
      let catalogJson = String(data: catalogData, encoding: .utf8) ?? "[]"
      let keys = try signer.publicKeys()
      let counter = try store.nextCounter()
      let prepared = try bridge.prepareCatalogPublish(
        brokerIdHex: broker.brokerIdHex,
        apprKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
        counter: counter,
        signedAt: syncedAt,
        catalogJson: catalogJson
      )
      guard let msg = P256Wire.decodeBase64Url(prepared.signingMessageB64) else {
        throw MobileVaultEngineError.invalidBase64("signing_message_b64")
      }
      let signed = try signer.signWithSigKey(message: msg, presence: presence)
      let assembled = try bridge.assembleCatalogPublish(
        payloadCborB64: prepared.payloadCborB64,
        ecdsaSigRawLowSB64: P256Wire.encodeBase64Url(signed.signatureRawLowS)
      )
      return CatalogPublishOutcome(signedCatalogB64: assembled, status: "published", warning: nil)
    } catch OniBiometricVaultError.userCancelled {
      let prefix = broker.brokerIdHex.prefix(8)
      return CatalogPublishOutcome(
        signedCatalogB64: nil,
        status: "cancelled",
        warning: "Vault sync succeeded locally, but catalog publication to broker \(prefix) was cancelled."
      )
    } catch {
      let prefix = broker.brokerIdHex.prefix(8)
      return CatalogPublishOutcome(
        signedCatalogB64: nil,
        status: "failed",
        warning: "Vault sync succeeded locally, but catalog publication to broker \(prefix) failed: \(error.localizedDescription)"
      )
    }
  }

  private func executeBitwardenSync(
    state: PersistedMobileVaultState,
    input: MobileSyncVaultInput,
    kMaint: Data,
    kScope: Data,
    vaultSwitched: Bool
  ) async throws -> BitwardenSyncFfiResponse {
    let existingMaint = vaultSwitched ? nil : try store.loadSealedMaintB64()
    let existingScope = vaultSwitched ? nil : try store.loadSealedScopeB64()
    let trimmedName = input.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let syncReq = BitwardenSyncFfiRequest(
      serverUrl: input.serverUrl,
      deviceIdentifier: state.deviceIdentifier,
      deviceName: trimmedName.isEmpty ? "Onicode Mobile (iOS)" : trimmedName,
      auth: input.auth,
      kMaintB64: P256Wire.encodeBase64Url(kMaint),
      kScopeB64: P256Wire.encodeBase64Url(kScope),
      existingSealedMaintB64: existingMaint,
      existingSealedScopeB64: existingScope,
      collectionPins: vaultSwitched ? (input.collectionPins ?? [:]) : (input.collectionPins ?? state.collectionPins),
      itemPins: vaultSwitched ? (input.itemPins ?? [:]) : (input.itemPins ?? state.itemPins),
      extraCaPem: input.extraCaPem,
      allowLoopbackHttp: input.allowLoopbackHttp ?? false
    )
    let bridgeRef = bridge
    return try await withCheckedThrowingContinuation { cont in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          cont.resume(returning: try bridgeRef.bitwardenSync(syncReq))
        } catch {
          cont.resume(throwing: error)
        }
      }
    }
  }

  private func hasResolvedAccountMismatch(
    existingEmail: String?,
    serverEmail: String?
  ) -> Bool {
    guard let existing = existingEmail?.trimmingCharacters(in: .whitespacesAndNewlines),
      !existing.isEmpty,
      let resolved = serverEmail?.trimmingCharacters(in: .whitespacesAndNewlines),
      !resolved.isEmpty
    else {
      return false
    }
    return existing.caseInsensitiveCompare(resolved) != .orderedSame
  }

  public func syncVault(
    _ input: MobileSyncVaultInput,
    requireBiometric: Bool = true
  ) async throws -> MobileSyncVaultResult {
    try store.verifyOrRecordKeyProtection(try signer.probeKeyProtection())
    let state = try store.loadState()
    let (initialVaultSwitched, authReason) = detectSyncVaultSwitch(state: state, input: input)
    if requireBiometric, let reason = authReason {
      _ = try await signer.evaluateFreshPresence(localizedReason: reason)
    }

    let publishBroker = try resolveOptionalPublishBroker(input.publishToBrokerIdHex)
    let kMaint = try signer.loadOrCreateMaintKey()
    let kScope = try signer.loadOrCreateScopeKey()

    var vaultSwitched = initialVaultSwitched
    var syncRes: BitwardenSyncFfiResponse
    do {
      syncRes = try await executeBitwardenSync(
        state: state,
        input: input,
        kMaint: kMaint,
        kScope: kScope,
        vaultSwitched: vaultSwitched
      )
    } catch let vaultErr as VaultCoreError where !vaultSwitched && vaultErr.code == "account_mismatch" {
      if requireBiometric {
        _ = try await signer.evaluateFreshPresence(localizedReason: "Switch Bitwarden vault account")
      }
      vaultSwitched = true
      syncRes = try await executeBitwardenSync(
        state: state,
        input: input,
        kMaint: kMaint,
        kScope: kScope,
        vaultSwitched: true
      )
    }

    if !vaultSwitched && hasResolvedAccountMismatch(existingEmail: state.vaultEmail, serverEmail: syncRes.accountEmail) {
      if requireBiometric {
        _ = try await signer.evaluateFreshPresence(localizedReason: "Switch Bitwarden vault account")
      }
      vaultSwitched = true
      syncRes = try await executeBitwardenSync(
        state: state,
        input: input,
        kMaint: kMaint,
        kScope: kScope,
        vaultSwitched: true
      )
    }

    let syncedAt = nowUnixSecs()
    var warnings = syncRes.warnings
    try commitSyncedState(
      initialState: state,
      input: input,
      syncRes: syncRes,
      syncedAt: syncedAt,
      vaultSwitched: vaultSwitched
    )

    var signedCatalogB64: String?
    var publishStatus = "skipped"
    if let broker = publishBroker {
      let published = await publishSyncedCatalog(
        broker: broker,
        catalogItems: syncRes.catalogItems,
        syncedAt: syncedAt,
        requireBiometric: requireBiometric
      )
      signedCatalogB64 = published.signedCatalogB64
      publishStatus = published.status
      if let warning = published.warning {
        warnings.append(warning)
      }
    }

    return MobileSyncVaultResult(
      serverUrl: input.serverUrl,
      syncedAt: syncedAt,
      catalogItems: syncRes.catalogItems,
      organizations: syncRes.organizations,
      warnings: warnings,
      signedCatalogPublishB64: signedCatalogB64,
      publishStatus: publishStatus
    )
  }

  private func resolveBrokerForDescriptor(
    brokerIdHex: String?,
    signedDescriptorB64: String,
    allowDevTag: Bool
  ) throws -> (broker: PinnedBroker, initial: VerifyDescriptorResponse) {
    let trimmedId = brokerIdHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let explicitId = trimmedId, !explicitId.isEmpty {
      guard let broker = try store.resolvePinnedBroker(brokerIdHex: explicitId) else {
        throw MobileVaultEngineError.brokerNotPinned(explicitId)
      }
      let initial = try bridge.verifyAndSummarize(
        brokerEd25519PkB64: broker.brokerEd25519PkB64,
        signedDescriptorB64: signedDescriptorB64,
        decryptedItemNames: [],
        allowDevTag: allowDevTag
      )
      if initial.descriptor.brokerIdHex != broker.brokerIdHex {
        throw MobileVaultEngineError.brokerIdMismatch(
          expected: broker.brokerIdHex,
          actual: initial.descriptor.brokerIdHex
        )
      }
      return (broker, initial)
    }

    let state = try store.loadState()
    let pinned = Array(state.pinnedBrokers.values)
    guard !pinned.isEmpty else {
      throw MobileVaultEngineError.brokerNotPinned(nil)
    }
    if pinned.count == 1, let sole = pinned.first {
      let initial = try bridge.verifyAndSummarize(
        brokerEd25519PkB64: sole.brokerEd25519PkB64,
        signedDescriptorB64: signedDescriptorB64,
        decryptedItemNames: [],
        allowDevTag: allowDevTag
      )
      if initial.descriptor.brokerIdHex != sole.brokerIdHex {
        throw MobileVaultEngineError.brokerIdMismatch(
          expected: sole.brokerIdHex,
          actual: initial.descriptor.brokerIdHex
        )
      }
      return (sole, initial)
    }

    // Multiple brokers pinned: match strictly by cryptographic Ed25519 signature + broker_id.
    for candidate in pinned {
      if let verified = try? bridge.verifyAndSummarize(
        brokerEd25519PkB64: candidate.brokerEd25519PkB64,
        signedDescriptorB64: signedDescriptorB64,
        decryptedItemNames: [],
        allowDevTag: allowDevTag
      ), verified.descriptor.brokerIdHex == candidate.brokerIdHex {
        return (candidate, verified)
      }
    }
    throw MobileVaultEngineError.brokerNotPinned(nil)
  }

  private struct ScopeSnapshot {
    let sealedScope: String?
    let kScope: Data?
    let items: [CatalogItemSummary]
  }

  private func loadScopeSnapshot(throwOnDecryptError: Bool) throws -> ScopeSnapshot {
    let sealedScopeOpt: String?
    if throwOnDecryptError {
      sealedScopeOpt = try store.loadSealedScopeB64()
    } else {
      sealedScopeOpt = try? store.loadSealedScopeB64()
    }
    guard let sealedScope = sealedScopeOpt, !sealedScope.isEmpty else {
      return ScopeSnapshot(sealedScope: nil, kScope: nil, items: [])
    }
    if throwOnDecryptError {
      let kScope = try signer.loadOrCreateScopeKey()
      let items = try bridge.listScopeItems(
        kScopeB64: P256Wire.encodeBase64Url(kScope),
        sealedScopeB64: sealedScope
      )
      return ScopeSnapshot(sealedScope: sealedScope, kScope: kScope, items: items)
    }
    let kScope = try? signer.loadOrCreateScopeKey()
    let items = kScope.flatMap { key in
      try? bridge.listScopeItems(
        kScopeB64: P256Wire.encodeBase64Url(key),
        sealedScopeB64: sealedScope
      )
    } ?? []
    return ScopeSnapshot(sealedScope: sealedScope, kScope: kScope, items: items)
  }

  public func previewDescriptor(
    brokerIdHex: String? = nil,
    signedDescriptorB64: String,
    selectedCipherId: String? = nil,
    allowDevTag: Bool = false
  ) throws -> MobileResolvedApprovalPreview {
    let snapshot = try loadScopeSnapshot(throwOnDecryptError: false)
    return try previewDescriptorWithScope(
      brokerIdHex: brokerIdHex,
      signedDescriptorB64: signedDescriptorB64,
      selectedCipherId: selectedCipherId,
      allowDevTag: allowDevTag,
      scopeItems: snapshot.items
    )
  }

  private func previewDescriptorWithScope(
    brokerIdHex: String?,
    signedDescriptorB64: String,
    selectedCipherId: String?,
    allowDevTag: Bool,
    scopeItems: [CatalogItemSummary]
  ) throws -> MobileResolvedApprovalPreview {
    let (broker, initial) = try resolveBrokerForDescriptor(
      brokerIdHex: brokerIdHex,
      signedDescriptorB64: signedDescriptorB64,
      allowDevTag: allowDevTag
    )

    let hasAnyUnboundItem = initial.descriptor.items.contains { $0.boundCipherUUID == nil }
    var decryptedNames: [String] = []
    var boundItems: [CatalogItemSummary] = []
    var selectedUnboundChanged = false
    var hasBoundItems = false

    for itemReq in initial.descriptor.items {
      if let boundUuid = itemReq.boundCipherUUID {
        hasBoundItems = true
        if !hasAnyUnboundItem,
          let sel = selectedCipherId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !sel.isEmpty,
          sel.caseInsensitiveCompare(boundUuid) != .orderedSame {
          throw MobileVaultEngineError.boundCipherMismatch(bound: boundUuid, selected: sel)
        }
        if let matched = scopeItems.first(where: {
          $0.itemId.caseInsensitiveCompare(boundUuid) == .orderedSame
        }) {
          decryptedNames.append(matched.name)
          boundItems.append(matched)
        } else {
          decryptedNames.append("")
        }
      } else if let sel = selectedCipherId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !sel.isEmpty,
        let matched = scopeItems.first(where: {
          $0.itemId.caseInsensitiveCompare(sel) == .orderedSame
        }) {
        decryptedNames.append(matched.name)
        if matched.changedSincePin {
          selectedUnboundChanged = true
        }
      } else {
        decryptedNames.append("")
      }
    }

    let resolvedSummary = try bridge.verifyAndSummarize(
      brokerEd25519PkB64: broker.brokerEd25519PkB64,
      signedDescriptorB64: signedDescriptorB64,
      decryptedItemNames: decryptedNames,
      allowDevTag: allowDevTag
    )
    return MobileResolvedApprovalPreview(
      broker: broker,
      verified: resolvedSummary,
      hasBoundItems: hasBoundItems,
      boundItems: boundItems,
      anyBoundItemChanged: boundItems.contains { $0.changedSincePin } || selectedUnboundChanged
    )
  }

  private func asciiEqualIgnoreCase(_ lhs: String, _ rhs: String) -> Bool {
    let leftBytes = Array(lhs.utf8)
    let rightBytes = Array(rhs.utf8)
    guard leftBytes.count == rightBytes.count else { return false }
    for idx in 0..<leftBytes.count {
      let lb = (leftBytes[idx] >= 65 && leftBytes[idx] <= 90) ? leftBytes[idx] &+ 32 : leftBytes[idx]
      let rb = (rightBytes[idx] >= 65 && rightBytes[idx] <= 90) ? rightBytes[idx] &+ 32 : rightBytes[idx]
      if lb != rb { return false }
    }
    return true
  }

  private func validateExactFieldSelection(
    preview: MobileResolvedApprovalPreview,
    targetItems: [CatalogItemSummary],
    normalizedFieldNames: [String]?
  ) throws {
    guard let requestedFields = normalizedFieldNames, !requestedFields.isEmpty else {
      return
    }
    var allowedAcrossItems = Set<Data>()
    for (itemReq, scopeItem) in zip(preview.verified.descriptor.items, targetItems) {
      let reqFields = itemReq.fields.map(\.name).filter { !$0.isEmpty }
      let permittedNames = scopeItem.fields
        .map(\.name)
        .filter { scopeName in
          reqFields.isEmpty || reqFields.contains { asciiEqualIgnoreCase($0, scopeName) }
        }
      let permittedBytes = Set(permittedNames.map { Data($0.utf8) })
      let matched = requestedFields.filter { permittedBytes.contains(Data($0.utf8)) }
      if matched.isEmpty {
        throw MobileVaultEngineError.boundFieldMismatch(
          bound: permittedNames.sorted(),
          selected: requestedFields
        )
      }
      allowedAcrossItems.formUnion(permittedBytes)
    }
    let disallowed = requestedFields.filter { !allowedAcrossItems.contains(Data($0.utf8)) }
    if !disallowed.isEmpty {
      let allowedLabels = allowedAcrossItems.compactMap { String(data: $0, encoding: .utf8) }.sorted()
      throw MobileVaultEngineError.boundFieldMismatch(
        bound: allowedLabels,
        selected: requestedFields
      )
    }
  }

  private func validateApprovalScope(
    input: MobileApproveDescriptorInput,
    preview: MobileResolvedApprovalPreview,
    trimmedCipherId: String?,
    normalizedFieldNames: [String]?,
    snapshot: ScopeSnapshot
  ) throws -> (sealedScope: String, kScope: Data) {
    guard input.verdict == 1 else {
      return ("", Data(repeating: 0, count: 32))
    }
    guard let scope = snapshot.sealedScope, !scope.isEmpty else {
      throw MobileVaultEngineError.missingVaultScope
    }
    let kScope = try snapshot.kScope ?? signer.loadOrCreateScopeKey()
    var targetItems: [CatalogItemSummary] = []
    for itemReq in preview.verified.descriptor.items {
      if let boundUuid = itemReq.boundCipherUUID {
        guard let matched = snapshot.items.first(where: {
          $0.itemId.caseInsensitiveCompare(boundUuid) == .orderedSame
        }) else {
          throw MobileVaultEngineError.boundItemNotInScope(boundUuid)
        }
        targetItems.append(matched)
      } else {
        guard let sel = trimmedCipherId else {
          throw MobileVaultEngineError.unboundSelectionRequired
        }
        guard let matched = snapshot.items.first(where: {
          $0.itemId.caseInsensitiveCompare(sel) == .orderedSame
        }) else {
          throw MobileVaultEngineError.boundItemNotInScope(sel)
        }
        targetItems.append(matched)
      }
    }
    try validateExactFieldSelection(
      preview: preview,
      targetItems: targetItems,
      normalizedFieldNames: normalizedFieldNames
    )
    if preview.anyBoundItemChanged && !(input.acknowledgeChanged ?? false) {
      throw MobileVaultEngineError.changedItemAckRequired
    }
    return (scope, kScope)
  }

  public func approveDescriptor(
    _ input: MobileApproveDescriptorInput,
    requireBiometric: Bool = true
  ) async throws -> MobileApproveDescriptorResult {
    guard input.verdict == 0 || input.verdict == 1 else {
      throw MobileVaultEngineError.invalidVerdict(input.verdict)
    }
    try store.verifyOrRecordKeyProtection(try signer.probeKeyProtection())

    let normalizedFieldNames: [String]?
    if let rawList = input.selectedFieldNames {
      let cleaned = rawList
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      if cleaned.isEmpty {
        throw MobileVaultEngineError.invalidFieldSelection
      }
      normalizedFieldNames = cleaned
    } else {
      normalizedFieldNames = nil
    }
    let trimmedCipherId: String? = input.selectedCipherId?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty

    // Signed declines (verdict == 0) do not depend on the sealed-scope file.
    let snapshot = input.verdict == 1
      ? try loadScopeSnapshot(throwOnDecryptError: true)
      : ScopeSnapshot(sealedScope: nil, kScope: nil, items: [])
    let preview = try previewDescriptorWithScope(
      brokerIdHex: input.brokerIdHex,
      signedDescriptorB64: input.signedDescriptorB64,
      selectedCipherId: trimmedCipherId,
      allowDevTag: input.allowDevTag ?? false,
      scopeItems: snapshot.items
    )
    let broker = preview.broker
    let verified = preview.verified

    if input.verdict == 1 && verified.expiresAt > 0 && nowUnixSecs() > verified.expiresAt {
      throw MobileVaultEngineError.descriptorExpired
    }

    let descriptorFields = verified.descriptor.items
      .flatMap { $0.fields.map(\.name) }
      .filter { !$0.isEmpty }
    let hasUnboundItems = verified.descriptor.items.contains { $0.boundCipherUUID == nil }
    let (sealedScope, kScope) = try validateApprovalScope(
      input: input,
      preview: preview,
      trimmedCipherId: trimmedCipherId,
      normalizedFieldNames: normalizedFieldNames,
      snapshot: snapshot
    )

    let presence: VerifiedPresenceToken
    if requireBiometric {
      let reason = buildApprovalPromptReason(
        verdict: input.verdict,
        preview: preview,
        descriptorFields: descriptorFields,
        selectedFieldNames: normalizedFieldNames
      )
      presence = try await signer.evaluateFreshPresence(localizedReason: reason)
    } else {
      presence = VerifiedPresenceToken(context: nil)
    }

    let keys = try signer.publicKeys()
    let counter = try store.nextCounter()
    let signedAt = nowUnixSecs()

    let prepared = try bridge.approveFromScope(
      ApproveFromScopeFfiRequest(
        brokerEd25519PkB64: broker.brokerEd25519PkB64,
        signedDescriptorB64: input.signedDescriptorB64,
        allowDevTag: input.allowDevTag ?? false,
        kScopeB64: P256Wire.encodeBase64Url(kScope),
        sealedScopeB64: sealedScope,
        apprKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
        counter: counter,
        signedAt: signedAt,
        verdict: input.verdict,
        selectedCipherId: hasUnboundItems ? trimmedCipherId : nil,
        selectedFieldNames: normalizedFieldNames,
        unixTimeSecs: signedAt,
        acknowledgeChanged: input.acknowledgeChanged ?? false
      )
    )

    guard let signingMessage = P256Wire.decodeBase64Url(prepared.signingMessageB64) else {
      throw MobileVaultEngineError.invalidBase64("signing_message_b64")
    }

    let signed = try signer.signWithSigKey(message: signingMessage, presence: presence)
    let signedDecisionB64 = try bridge.assembleSignedDecision(
      decisionCborB64: prepared.decisionCborB64,
      ecdsaSigRawLowSB64: P256Wire.encodeBase64Url(signed.signatureRawLowS),
      sealedValuesCborB64: prepared.sealedValuesCborB64
    )

    return MobileApproveDescriptorResult(
      verdict: input.verdict,
      descHashHex: prepared.descHashHex,
      signedDecisionB64: signedDecisionB64,
      resolvedItemName: prepared.resolvedItemName,
      resolvedFieldNames: prepared.resolvedFieldNames,
      compactReason: prepared.compactReason,
      brokerMode: prepared.brokerMode,
      keyProtection: signed.keyProtection
    )
  }

  public func signAdminAction(
    _ input: MobileSignAdminActionInput,
    requireBiometric: Bool = true
  ) async throws -> MobileSignedEnvelopeResult {
    guard Self.allAllowedAdminActions.contains(input.action) else {
      throw MobileVaultEngineError.invalidAdminAction("unsupported action '\(input.action)'")
    }
    try store.verifyOrRecordKeyProtection(try signer.probeKeyProtection())
    guard let broker = try store.resolvePinnedBroker(
      brokerIdHex: input.brokerIdHex,
      requireExplicitWhenMultiple: true
    ) else {
      throw MobileVaultEngineError.brokerNotPinned(input.brokerIdHex)
    }
    let useRevokeKey = (input.useRevokeKey ?? false)
      && Self.revokeKeyAllowedActions.contains(input.action)
    let keyRole: UInt8 = useRevokeKey ? 1 : 0

    let presence: VerifiedPresenceToken?
    if useRevokeKey {
      presence = nil
    } else if requireBiometric {
      let safeTarget = input.targetId
        .map { sanitizePromptFragment($0) }
        .flatMap { $0.isEmpty ? nil : " (\($0))" } ?? ""
      let reason = String(
        "Authorize Onicode Broker action: \(input.action)\(safeTarget)"
          .prefix(Self.maxLocalizedReasonChars)
      )
      presence = try await signer.evaluateFreshPresence(localizedReason: reason)
    } else {
      presence = VerifiedPresenceToken(context: nil)
    }

    let keys = try signer.publicKeys()
    let counter = try store.nextCounter()
    let signedAt = nowUnixSecs()

    let prepared = try bridge.prepareAdminAction(
      PrepareAdminActionFfiRequest(
        brokerIdHex: broker.brokerIdHex,
        apprKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
        counter: counter,
        signedAt: signedAt,
        action: input.action,
        targetId: input.targetId
      )
    )
    guard let msg = P256Wire.decodeBase64Url(prepared.signingMessageB64) else {
      throw MobileVaultEngineError.invalidBase64("signing_message_b64")
    }

    let signed: SignedHardwareResult
    if useRevokeKey {
      signed = try signer.signPresenceFreeRevocation(message: msg)
    } else if let verifiedPresence = presence {
      signed = try signer.signWithSigKey(message: msg, presence: verifiedPresence)
    } else {
      throw OniBiometricVaultError.biometryUnavailable("Missing verified biometric presence token.")
    }

    let envelopeB64 = try bridge.assembleAdminAction(
      payloadCborB64: prepared.payloadCborB64,
      ecdsaSigRawLowSB64: P256Wire.encodeBase64Url(signed.signatureRawLowS),
      keyRole: keyRole
    )
    return MobileSignedEnvelopeResult(
      brokerIdHex: broker.brokerIdHex,
      signedCborB64: envelopeB64,
      counter: counter,
      keyRole: keyRole
    )
  }

  public func createOvernightPass(
    brokerIdHex: String? = nil,
    maxSecs: UInt64,
    requireBiometric: Bool = true
  ) async throws -> MobileSignedEnvelopeResult {
    guard maxSecs >= 60 && maxSecs <= 24 * 3600 else {
      throw MobileVaultEngineError.invalidAdminAction(
        "overnight pass duration must be between 60 and 86400 seconds (got \(maxSecs))"
      )
    }
    try store.verifyOrRecordKeyProtection(try signer.probeKeyProtection())
    guard let broker = try store.resolvePinnedBroker(
      brokerIdHex: brokerIdHex,
      requireExplicitWhenMultiple: true
    ) else {
      throw MobileVaultEngineError.brokerNotPinned(brokerIdHex)
    }

    let presence: VerifiedPresenceToken
    if requireBiometric {
      let label = Self.formatPassDuration(maxSecs)
      presence = try await signer.evaluateFreshPresence(
        localizedReason: "Create \(label) Onicode Broker Overnight Pass"
      )
    } else {
      presence = VerifiedPresenceToken(context: nil)
    }

    let keys = try signer.publicKeys()
    let counter = try store.nextCounter()
    let signedAt = nowUnixSecs()
    let prepared = try bridge.prepareOvernightPass(
      brokerIdHex: broker.brokerIdHex,
      apprKeyIdB64: P256Wire.encodeBase64Url(keys.approverKeyId),
      counter: counter,
      signedAt: signedAt,
      maxSecs: maxSecs
    )
    guard let msg = P256Wire.decodeBase64Url(prepared.signingMessageB64) else {
      throw MobileVaultEngineError.invalidBase64("signing_message_b64")
    }
    let signed = try signer.signWithSigKey(message: msg, presence: presence)
    let envelopeB64 = try bridge.assembleOvernightPass(
      payloadCborB64: prepared.payloadCborB64,
      ecdsaSigRawLowSB64: P256Wire.encodeBase64Url(signed.signatureRawLowS)
    )
    return MobileSignedEnvelopeResult(
      brokerIdHex: broker.brokerIdHex,
      signedCborB64: envelopeB64,
      counter: counter,
      keyRole: 0
    )
  }

  private func buildApprovalPromptReason(
    verdict: UInt8,
    preview: MobileResolvedApprovalPreview,
    descriptorFields: [String],
    selectedFieldNames: [String]?
  ) -> String {
    let verified = preview.verified
    if verdict == 0 {
      let hostsText = verified.verifiedHosts.isEmpty
        ? "broker request"
        : verified.verifiedHosts.joined(separator: ", ")
      return String("Decline secret request for \(hostsText)".prefix(Self.maxLocalizedReasonChars))
    }
    let changedPrefix = preview.anyBoundItemChanged ? "[CHANGED] " : ""
    let baseReason = verified.compactReason.isEmpty
      ? "Approve secret lease for \(verified.verifiedHosts.joined(separator: ", "))"
      : verified.compactReason
    if let requestedFields = selectedFieldNames, !requestedFields.isEmpty, descriptorFields.isEmpty {
      let fieldList = requestedFields
        .map { sanitizePromptFragment($0, maxChars: 24) }
        .joined(separator: ",")
      return String("\(changedPrefix)\(baseReason) [\(fieldList)]".prefix(Self.maxLocalizedReasonChars))
    }
    return String("\(changedPrefix)\(baseReason)".prefix(Self.maxLocalizedReasonChars))
  }
}

private extension String {
  var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}
