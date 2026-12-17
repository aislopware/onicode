import Foundation

public enum ApproverEngineError: Error, LocalizedError, Sendable {
    case brokerNotPinned(String?)
    case brokerIdMismatch(expected: String, actual: String)
    case boundCipherMismatch(bound: String, selected: String)
    case boundFieldMismatch(bound: [String], selected: [String])
    case boundItemNotInScope(String)
    case missingPairingChallenge
    case missingVaultScope
    case invalidVerdict(UInt8)
    case invalidAdminAction(String)
    case invalidBase64(String)

    public var errorDescription: String? {
        switch self {
        case .brokerNotPinned(let id):
            if let id, !id.isEmpty {
                return "Broker '\(id)' is not pinned on this approver. Pair this broker first."
            }
            return "No pinned broker found (or multiple brokers are pinned and broker_id_hex was omitted)."
        case .brokerIdMismatch(let expected, let actual):
            return "Descriptor broker_id '\(actual)' does not match pinned broker '\(expected)'."
        case .boundCipherMismatch(let bound, let selected):
            return "Selected cipher '\(selected)' conflicts with descriptor-bound cipher '\(bound)'."
        case .boundFieldMismatch(let bound, let selected):
            return "Selected fields \(selected) conflict with descriptor-bound fields \(bound)."
        case .boundItemNotInScope(let uuid):
            return "Descriptor-bound Bitwarden item '\(uuid)' is not present in the local approved scope."
        case .missingPairingChallenge:
            return "Pairing URI is missing required 'challenge' nonce."
        case .missingVaultScope:
            return "No synced Bitwarden vault scope found on this approver. Sync Bitwarden first."
        case .invalidVerdict(let verdict):
            return "Invalid verdict \(verdict) (expected 0=Decline or 1=Approve)."
        case .invalidAdminAction(let msg):
            return "Invalid admin action: \(msg)"
        case .invalidBase64(let field):
            return "Invalid Base64URL data in field '\(field)'."
        }
    }
}

public struct ApproverProbeResult: Sendable, Codable, Equatable {
    public let version: String
    public let abiVersion: Int32
    public let availability: BiometricAvailability
    public let strict: Bool
    public let keyProtection: KeyProtectionLevel
    public let approverKeyIdB64: String?
    public let sigPkSec1B64: String?
    public let revokePkSec1B64: String?
    public let pinnedBrokers: [PinnedBroker]
    public let hasSyncedScope: Bool
    public let scopeItemCount: Int
    public let serverUrl: String?
    public let lastSyncedAt: UInt64?

    enum CodingKeys: String, CodingKey {
        case version
        case abiVersion = "abi_version"
        case availability
        case strict
        case keyProtection = "key_protection"
        case approverKeyIdB64 = "approver_key_id_b64"
        case sigPkSec1B64 = "sig_pk_sec1_b64"
        case revokePkSec1B64 = "revoke_pk_sec1_b64"
        case pinnedBrokers = "pinned_brokers"
        case hasSyncedScope = "has_synced_scope"
        case scopeItemCount = "scope_item_count"
        case serverUrl = "server_url"
        case lastSyncedAt = "last_synced_at"
    }
}

public struct PairBrokerResult: Sendable, Codable, Equatable {
    public let brokerIdHex: String
    public let brokerEd25519PkB64: String
    public let brokerKemPkB64: String
    public let mode: String
    public let pairingSas: String
    public let signedRegistrationB64: String
    public let approverKeyIdB64: String
    public let sigPkSec1B64: String
    public let revokePkSec1B64: String

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case brokerEd25519PkB64 = "broker_ed25519_pk_b64"
        case brokerKemPkB64 = "broker_kem_pk_b64"
        case mode
        case pairingSas = "pairing_sas"
        case signedRegistrationB64 = "signed_registration_b64"
        case approverKeyIdB64 = "approver_key_id_b64"
        case sigPkSec1B64 = "sig_pk_sec1_b64"
        case revokePkSec1B64 = "revoke_pk_sec1_b64"
    }
}

public struct SyncVaultInput: Sendable, Codable {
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

    enum CodingKeys: String, CodingKey {
        case serverUrl = "server_url"
        case auth
        case deviceName = "device_name"
        case collectionPins = "collection_pins"
        case itemPins = "item_pins"
        case extraCaPem = "extra_ca_pem"
        case publishToBrokerIdHex = "publish_to_broker_id_hex"
        case allowLoopbackHttp = "allow_loopback_http"
    }
}

public struct SyncVaultResult: Sendable, Codable, Equatable {
    public let serverUrl: String
    public let syncedAt: UInt64
    public let catalogItems: [CatalogItemSummary]
    public let organizations: [VaultOrgSummary]
    public let warnings: [String]
    public let signedCatalogPublishB64: String?
    public let publishStatus: String

    public init(
        serverUrl: String,
        syncedAt: UInt64,
        catalogItems: [CatalogItemSummary],
        organizations: [VaultOrgSummary],
        warnings: [String],
        signedCatalogPublishB64: String?,
        publishStatus: String = "skipped"
    ) {
        self.serverUrl = serverUrl
        self.syncedAt = syncedAt
        self.catalogItems = catalogItems
        self.organizations = organizations
        self.warnings = warnings
        self.signedCatalogPublishB64 = signedCatalogPublishB64
        self.publishStatus = publishStatus
    }

    enum CodingKeys: String, CodingKey {
        case serverUrl = "server_url"
        case syncedAt = "synced_at"
        case catalogItems = "catalog_items"
        case organizations
        case warnings
        case signedCatalogPublishB64 = "signed_catalog_publish_b64"
        case publishStatus = "publish_status"
    }
}

public struct ApproveDescriptorInput: Sendable, Codable {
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

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case signedDescriptorB64 = "signed_descriptor_b64"
        case verdict
        case selectedCipherId = "selected_cipher_id"
        case selectedFieldNames = "selected_field_names"
        case acknowledgeChanged = "acknowledge_changed"
        case allowDevTag = "allow_dev_tag"
    }
}

public struct ApproveDescriptorResult: Sendable, Codable, Equatable {
    public let verdict: UInt8
    public let descHashHex: String
    public let signedDecisionB64: String
    public let resolvedItemName: String
    public let resolvedFieldNames: [String]
    public let compactReason: String
    public let brokerMode: String
    public let keyProtection: KeyProtectionLevel

    enum CodingKeys: String, CodingKey {
        case verdict
        case descHashHex = "desc_hash_hex"
        case signedDecisionB64 = "signed_decision_b64"
        case resolvedItemName = "resolved_item_name"
        case resolvedFieldNames = "resolved_field_names"
        case compactReason = "compact_reason"
        case brokerMode = "broker_mode"
        case keyProtection = "key_protection"
    }
}

public struct ResolvedApprovalPreview: Sendable, Equatable {
    public let broker: PinnedBroker
    public let verified: VerifyDescriptorResponse
    public let hasBoundItems: Bool
    public let boundItems: [CatalogItemSummary]
    public let anyBoundItemChanged: Bool
}

public struct SignAdminActionInput: Sendable, Codable {
    public let brokerIdHex: String?
    public let action: String
    public let targetId: String?
    public let useRevokeKey: Bool?
    public let displayLabel: String?

    public init(
        brokerIdHex: String? = nil,
        action: String,
        targetId: String? = nil,
        useRevokeKey: Bool? = nil,
        displayLabel: String? = nil
    ) {
        self.brokerIdHex = brokerIdHex
        self.action = action
        self.targetId = targetId
        self.useRevokeKey = useRevokeKey
        self.displayLabel = displayLabel
    }

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case action
        case targetId = "target_id"
        case useRevokeKey = "use_revoke_key"
        case displayLabel = "display_label"
    }
}

public struct SignedEnvelopeResult: Sendable, Codable, Equatable {
    public let brokerIdHex: String
    public let signedCborB64: String
    public let counter: UInt64
    public let keyRole: UInt8

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case signedCborB64 = "signed_cbor_b64"
        case counter
        case keyRole = "key_role"
    }
}

/// Coordinates Keychain-authenticated broker pinning, `liboni_vault_core` FFI calls, persistent
/// monotonic replay counters, and Touch ID / Secure Enclave P-256 signing.
public final class ApproverEngine: Sendable {
    public static let approverVersion = "0.2.0"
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
    ]

    public let signer: any ApproverSigner
    public let bridge: OniVaultCoreBridge
    public let store: ApproverStateStore
    public let strict: Bool

    public init(
        signer: any ApproverSigner,
        bridge: OniVaultCoreBridge = .shared,
        store: ApproverStateStore? = nil,
        strict: Bool = false
    ) {
        self.signer = signer
        self.bridge = bridge
        self.store = store ?? ApproverStateStore(stateMacKeyProvider: { try signer.loadOrCreateStateMacKey() })
        self.strict = strict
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

    public func probe(includePublicKeys: Bool = true) throws -> ApproverProbeResult {
        let availability = signer.probeAvailability()
        let protection = signer.probeKeyProtection()
        let state = try store.loadState()
        let sealedScope = try store.loadSealedScopeB64()
        var scopeCount = 0
        if let sealedScope, !sealedScope.isEmpty {
            if let kScope = try? signer.loadOrCreateScopeKey(),
               let items = try? bridge.listScopeItems(
                   kScopeB64: P256LowS.encodeBase64Url(kScope),
                   sealedScopeB64: sealedScope
               )
            {
                scopeCount = items.count
            }
        }
        let pub = includePublicKeys ? (try? signer.publicKeys()) : signer.existingPublicKeys()
        return ApproverProbeResult(
            version: Self.approverVersion,
            abiVersion: bridge.abiVersion(),
            availability: availability,
            strict: strict,
            keyProtection: protection,
            approverKeyIdB64: pub.map { P256LowS.encodeBase64Url($0.approverKeyId) },
            sigPkSec1B64: pub.map { P256LowS.encodeBase64Url($0.sigPublicKeySec1) },
            revokePkSec1B64: pub.map { P256LowS.encodeBase64Url($0.revokePublicKeySec1) },
            pinnedBrokers: state.pinnedBrokers.values.sorted { $0.pairedAt > $1.pairedAt },
            hasSyncedScope: sealedScope != nil && !(sealedScope?.isEmpty ?? true),
            scopeItemCount: scopeCount,
            serverUrl: state.serverUrl,
            lastSyncedAt: state.lastSyncedAt
        )
    }

    /// Parses and cryptographically verifies `onicode://broker-pair?...`, builds & signs a
    /// `SignedPairingRegistration`, pins the broker's Ed25519 + X25519 keys in Keychain-HMAC-protected
    /// state (without silently overwriting an existing active broker), and returns the 6-digit SAS code.
    public func pair(
        uri: String,
        deviceLabel: String? = nil,
        requireBiometric: Bool = true
    ) async throws -> PairBrokerResult {
        try store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
        let parsed = try bridge.parsePairUri(uri)
        guard let challengeB64 = parsed.challengeB64, !challengeB64.isEmpty else {
            throw ApproverEngineError.missingPairingChallenge
        }
        let keys = try signer.publicKeys()
        let label = deviceLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedLabel = (label?.isEmpty == false)
            ? label!
            : (Host.current().localizedName ?? "Mac Approver")
        let signedAt = nowUnixSecs()

        let prepared = try bridge.preparePairing(
            PreparePairingRequest(
                brokerIdHex: parsed.brokerIdHex,
                brokerEd25519PkB64: parsed.brokerEd25519PkB64,
                brokerKemPkB64: parsed.brokerKemPkB64,
                challengeB64: challengeB64,
                apprKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
                sigPkSec1B64: P256LowS.encodeBase64Url(keys.sigPublicKeySec1),
                revokePkSec1B64: P256LowS.encodeBase64Url(keys.revokePublicKeySec1),
                deviceLabel: resolvedLabel,
                signedAt: signedAt
            )
        )

        guard let signingMessage = P256LowS.decodeBase64Url(prepared.signingMessageB64) else {
            throw ApproverEngineError.invalidBase64("signing_message_b64")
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
            ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS)
        )

        let pinned = PinnedBroker(
            brokerIdHex: parsed.brokerIdHex,
            brokerEd25519PkB64: parsed.brokerEd25519PkB64,
            brokerKemPkB64: parsed.brokerKemPkB64,
            mode: parsed.mode ?? "managed",
            pairedAt: signedAt
        )
        try store.pinBroker(pinned, makeActive: false)

        return PairBrokerResult(
            brokerIdHex: pinned.brokerIdHex,
            brokerEd25519PkB64: pinned.brokerEd25519PkB64,
            brokerKemPkB64: pinned.brokerKemPkB64,
            mode: pinned.mode,
            pairingSas: prepared.pairingSas,
            signedRegistrationB64: registrationB64,
            approverKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
            sigPkSec1B64: P256LowS.encodeBase64Url(keys.sigPublicKeySec1),
            revokePkSec1B64: P256LowS.encodeBase64Url(keys.revokePublicKeySec1)
        )
    }

    /// Unpins a broker from Keychain-authenticated state; requires fresh biometric presence.
    public func unpinBroker(brokerIdHex: String, requireBiometric: Bool = true) async throws {
        let normalized = brokerIdHex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let broker = try store.resolvePinnedBroker(brokerIdHex: normalized) else {
            throw ApproverEngineError.brokerNotPinned(normalized)
        }
        if requireBiometric {
            _ = try await signer.evaluateFreshPresence(
                localizedReason: "Remove pinned Onicode Broker \(broker.brokerIdHex.prefix(8))"
            )
        }
        try store.unpinBroker(brokerIdHex: broker.brokerIdHex)
    }

    /// Verifies a broker-signed descriptor and resolves every descriptor-bound `cipher_id` directly
    /// against `ScopeKeyring` so UI and Touch ID prompts always display true bound item names and
    /// refuse bait-and-switch `selectedCipherId` spoofing.
    public func previewDescriptor(
        brokerIdHex: String? = nil,
        signedDescriptorB64: String,
        selectedCipherId: String? = nil,
        allowDevTag: Bool = false
    ) throws -> ResolvedApprovalPreview {
        guard let broker = try store.resolvePinnedBroker(
            brokerIdHex: brokerIdHex,
            requireExplicitWhenMultiple: true
        ) else {
            throw ApproverEngineError.brokerNotPinned(brokerIdHex)
        }
        let initial = try bridge.verifyAndSummarize(
            brokerEd25519PkB64: broker.brokerEd25519PkB64,
            signedDescriptorB64: signedDescriptorB64,
            decryptedItemNames: [],
            allowDevTag: allowDevTag
        )
        if initial.descriptor.brokerIdHex != broker.brokerIdHex {
            throw ApproverEngineError.brokerIdMismatch(
                expected: broker.brokerIdHex,
                actual: initial.descriptor.brokerIdHex
            )
        }

        let scopeItems = (try? listScopeItems()) ?? []
        var decryptedNames: [String] = []
        var boundItems: [CatalogItemSummary] = []
        var hasBoundItems = false

        for itemReq in initial.descriptor.items {
            if let boundUuid = itemReq.boundCipherUUID {
                hasBoundItems = true
                if let sel = selectedCipherId?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !sel.isEmpty,
                   sel.caseInsensitiveCompare(boundUuid) != .orderedSame
                {
                    throw ApproverEngineError.boundCipherMismatch(bound: boundUuid, selected: sel)
                }
                if let matched = scopeItems.first(where: { $0.itemId.caseInsensitiveCompare(boundUuid) == .orderedSame }) {
                    decryptedNames.append(matched.name)
                    boundItems.append(matched)
                } else {
                    decryptedNames.append("")
                }
            } else if let sel = selectedCipherId?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !sel.isEmpty,
                      let matched = scopeItems.first(where: { $0.itemId.caseInsensitiveCompare(sel) == .orderedSame })
            {
                decryptedNames.append(matched.name)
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
        return ResolvedApprovalPreview(
            broker: broker,
            verified: resolvedSummary,
            hasBoundItems: hasBoundItems,
            boundItems: boundItems,
            anyBoundItemChanged: boundItems.contains(where: { $0.changedSincePin })
        )
    }

    public func verifyDescriptor(
        brokerIdHex: String? = nil,
        signedDescriptorB64: String,
        allowDevTag: Bool = false
    ) throws -> (broker: PinnedBroker, verified: VerifyDescriptorResponse) {
        let preview = try previewDescriptor(
            brokerIdHex: brokerIdHex,
            signedDescriptorB64: signedDescriptorB64,
            selectedCipherId: nil,
            allowDevTag: allowDevTag
        )
        return (preview.broker, preview.verified)
    }

    public func listScopeItems() throws -> [CatalogItemSummary] {
        guard let sealedScope = try store.loadSealedScopeB64(), !sealedScope.isEmpty else {
            return []
        }
        let kScope = try signer.loadOrCreateScopeKey()
        return try bridge.listScopeItems(
            kScopeB64: P256LowS.encodeBase64Url(kScope),
            sealedScopeB64: sealedScope
        )
    }

    /// Updates local collection/item scope pins in Keychain-HMAC-protected state; requires fresh biometric presence.
    public func setScopePins(
        collectionPins: [String: CollectionScopePin]? = nil,
        itemPins: [String: ItemScopePin]? = nil,
        requireBiometric: Bool = true
    ) async throws -> PersistedApproverState {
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
        state: PersistedApproverState,
        input: SyncVaultInput
    ) -> (vaultSwitched: Bool, reason: String?) {
        let serverChanged = state.serverUrl.map { existing in
            !existing.isEmpty && canonicalBitwardenOrigin(existing) != canonicalBitwardenOrigin(input.serverUrl)
        } ?? false
        let incomingExplicitEmail: String
        switch input.auth {
        case .password(let email, _, _), .refreshToken(let email, _):
            incomingExplicitEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        case .apiKey:
            incomingExplicitEmail = ""
        }
        let accountChanged = state.vaultEmail.map { existing in
            !existing.isEmpty && !incomingExplicitEmail.isEmpty
                && existing.caseInsensitiveCompare(incomingExplicitEmail) != .orderedSame
        } ?? false
        let mutatesPins = input.collectionPins != nil || input.itemPins != nil
        if serverChanged {
            let cleanHost = String(input.serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
            return (true, "Switch Bitwarden server to \(cleanHost)")
        }
        if accountChanged {
            return (true, "Switch Bitwarden vault account")
        }
        if mutatesPins {
            return (false, "Update Bitwarden scope pins during vault sync")
        }
        return (false, nil)
    }

    private func executeBitwardenSync(
        state: PersistedApproverState,
        input: SyncVaultInput,
        resolvedDeviceName: String,
        kMaint: Data,
        kScope: Data,
        vaultSwitched: Bool
    ) throws -> (
        syncRes: BitwardenSyncFfiResponse,
        collections: [String: CollectionScopePin],
        items: [String: ItemScopePin]
    ) {
        let existingMaint = vaultSwitched ? nil : try store.loadSealedMaintB64()
        let existingScope = vaultSwitched ? nil : try store.loadSealedScopeB64()
        let effectiveCollections = vaultSwitched
            ? (input.collectionPins ?? [:])
            : (input.collectionPins ?? state.collectionPins)
        let effectiveItems = vaultSwitched
            ? (input.itemPins ?? [:])
            : (input.itemPins ?? state.itemPins)
        let syncRes = try bridge.bitwardenSync(
            serverUrl: input.serverUrl,
            deviceIdentifier: state.deviceIdentifier,
            deviceName: resolvedDeviceName,
            auth: input.auth,
            kMaintB64: P256LowS.encodeBase64Url(kMaint),
            kScopeB64: P256LowS.encodeBase64Url(kScope),
            existingSealedMaintB64: existingMaint,
            existingSealedScopeB64: existingScope,
            collectionPins: effectiveCollections,
            itemPins: effectiveItems,
            extraCaPem: input.extraCaPem,
            allowLoopbackHttp: input.allowLoopbackHttp ?? false
        )
        return (syncRes, effectiveCollections, effectiveItems)
    }

    /// Runs read-only Bitwarden sync strictly inside Rust (`liboni_vault_core.a`), atomically commits
    /// AEAD-sealed `MaintVaultKeyring` + `ScopeKeyring` + metadata as a numbered generation, and
    /// optionally signs a `SignedCatalogPublish` envelope for a pinned broker.
    public func syncVault(
        _ input: SyncVaultInput,
        requireBiometricForPublish: Bool = true
    ) async throws -> SyncVaultResult {
        try store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
        let state = try store.loadState()
        let startPinsRevision = state.pinsRevision
        let (initialVaultSwitched, authReason) = detectSyncVaultSwitch(state: state, input: input)
        if requireBiometricForPublish, let reason = authReason {
            _ = try await signer.evaluateFreshPresence(localizedReason: reason)
        }
        let publishBroker: PinnedBroker?
        if let publishBrokerId = input.publishToBrokerIdHex?.trimmingCharacters(in: .whitespacesAndNewlines),
           !publishBrokerId.isEmpty
        {
            guard let resolved = try store.resolvePinnedBroker(brokerIdHex: publishBrokerId) else {
                throw ApproverEngineError.brokerNotPinned(publishBrokerId)
            }
            publishBroker = resolved
        } else {
            publishBroker = nil
        }

        let kMaint = try signer.loadOrCreateMaintKey()
        let kScope = try signer.loadOrCreateScopeKey()
        let deviceName = input.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDeviceName = (deviceName?.isEmpty == false) ? deviceName! : "Onicode Approver (macOS)"

        var vaultSwitched = initialVaultSwitched
        var syncAttempt: (
            syncRes: BitwardenSyncFfiResponse,
            collections: [String: CollectionScopePin],
            items: [String: ItemScopePin]
        )
        do {
            syncAttempt = try executeBitwardenSync(
                state: state,
                input: input,
                resolvedDeviceName: resolvedDeviceName,
                kMaint: kMaint,
                kScope: kScope,
                vaultSwitched: vaultSwitched
            )
        } catch let vaultErr as VaultCoreError where !vaultSwitched && vaultErr.code == "account_mismatch" {
            if requireBiometricForPublish {
                _ = try await signer.evaluateFreshPresence(localizedReason: "Switch Bitwarden vault account")
            }
            vaultSwitched = true
            syncAttempt = try executeBitwardenSync(
                state: state,
                input: input,
                resolvedDeviceName: resolvedDeviceName,
                kMaint: kMaint,
                kScope: kScope,
                vaultSwitched: true
            )
        }

        let initialServerEmail = syncAttempt.syncRes.accountEmail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !vaultSwitched,
           let existingEmail = state.vaultEmail,
           !existingEmail.isEmpty,
           !initialServerEmail.isEmpty,
           existingEmail.caseInsensitiveCompare(initialServerEmail) != .orderedSame
        {
            if requireBiometricForPublish {
                _ = try await signer.evaluateFreshPresence(localizedReason: "Switch Bitwarden vault account")
            }
            vaultSwitched = true
            syncAttempt = try executeBitwardenSync(
                state: state,
                input: input,
                resolvedDeviceName: resolvedDeviceName,
                kMaint: kMaint,
                kScope: kScope,
                vaultSwitched: true
            )
        }

        let syncRes = syncAttempt.syncRes
        let effectiveCollections = syncAttempt.collections
        let effectiveItems = syncAttempt.items
        let syncedAt = nowUnixSecs()
        let fallbackEmail: String?
        switch input.auth {
        case .password(let email, _, _), .refreshToken(let email, _):
            fallbackEmail = email
        case .apiKey(let email, _, _, _):
            fallbackEmail = email
        }
        let resolvedEmail = syncRes.accountEmail?.trimmingCharacters(in: .whitespacesAndNewlines)
        let vaultEmail = (resolvedEmail?.isEmpty == false)
            ? resolvedEmail
            : fallbackEmail?.trimmingCharacters(in: .whitespacesAndNewlines)
        var warnings = syncRes.warnings
        try store.commitSyncGeneration(
            sealedMaintB64: syncRes.sealedMaintB64,
            sealedScopeB64: syncRes.sealedScopeB64
        ) { s in
            s.serverUrl = input.serverUrl
            if let vaultEmail, !vaultEmail.isEmpty {
                s.vaultEmail = vaultEmail
            } else if vaultSwitched {
                s.vaultEmail = nil
            }
            s.lastSyncedAt = syncedAt
            s.organizations = syncRes.organizations
            if vaultSwitched || input.collectionPins != nil || s.pinsRevision == startPinsRevision {
                s.collectionPins = effectiveCollections
            } else {
                warnings.append("Scope collection pins changed concurrently during sync; kept newer pins (re-sync to apply).")
            }
            if vaultSwitched || input.itemPins != nil || s.pinsRevision == startPinsRevision {
                s.itemPins = effectiveItems
            } else {
                warnings.append("Scope item pins changed concurrently during sync; kept newer pins (re-sync to apply).")
            }
            if vaultSwitched || input.collectionPins != nil || input.itemPins != nil {
                s.pinsRevision &+= 1
            }
        }

        var signedCatalogB64: String? = nil
        var publishStatus = "skipped"
        if let broker = publishBroker {
            do {
                let presence: VerifiedPresenceToken
                if requireBiometricForPublish {
                    presence = try await signer.evaluateFreshPresence(
                        localizedReason: "Publish \(syncRes.catalogItems.count) Bitwarden item names to Onicode Broker"
                    )
                } else {
                    presence = VerifiedPresenceToken(context: nil)
                }
                let catalogData = try JSONEncoder().encode(syncRes.catalogItems)
                let catalogJson = String(data: catalogData, encoding: .utf8) ?? "[]"
                let keys = try signer.publicKeys()
                let counter = try store.nextCounter()
                let prepared = try bridge.prepareCatalogPublish(
                    brokerIdHex: broker.brokerIdHex,
                    apprKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
                    counter: counter,
                    signedAt: syncedAt,
                    catalogJson: catalogJson
                )
                guard let msg = P256LowS.decodeBase64Url(prepared.signingMessageB64) else {
                    throw ApproverEngineError.invalidBase64("signing_message_b64")
                }
                let signed = try signer.signWithSigKey(message: msg, presence: presence)
                signedCatalogB64 = try bridge.assembleCatalogPublish(
                    payloadCborB64: prepared.payloadCborB64,
                    ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS)
                )
                publishStatus = "published"
            } catch ApproverKeychainError.userCancelled {
                publishStatus = "cancelled"
                warnings.append("Vault sync succeeded locally, but catalog publication to broker \(broker.brokerIdHex.prefix(8)) was cancelled.")
            }
        }

        return SyncVaultResult(
            serverUrl: input.serverUrl,
            syncedAt: syncedAt,
            catalogItems: syncRes.catalogItems,
            organizations: syncRes.organizations,
            warnings: warnings,
            signedCatalogPublishB64: signedCatalogB64,
            publishStatus: publishStatus
        )
    }

    /// Full WYSIWYS approval or decline flow:
    /// 1. Validates verdict (`0` or `1`) and Keychain protection tier consistency.
    /// 2. Looks up pinned broker Ed25519 key (requiring explicit `brokerIdHex` when multiple brokers exist)
    ///    and verifies `descriptor.broker_id == broker.brokerIdHex`.
    /// 3. Resolves bound `cipher_id` items strictly from local `ScopeKeyring` (rejecting conflicting
    ///    `selectedCipherId` spoofing) so Touch ID displays true Bitwarden item names.
    /// 4. Evaluates Touch ID / Watch presence BEFORE advancing the monotonic replay counter.
    /// 5. Calls Rust `approve_from_scope` to decrypt inside Rust, HPKE-seal to `desc.seal_to`, and build `Decision`.
    /// 6. Signs `TAG_GRANT || 0x00 || decision_cbor` with hardware `K_sig` and assembles `SignedDecision`.
    public func approveDescriptor(
        _ input: ApproveDescriptorInput,
        requireBiometric: Bool = true
    ) async throws -> ApproveDescriptorResult {
        guard input.verdict == 0 || input.verdict == 1 else {
            throw ApproverEngineError.invalidVerdict(input.verdict)
        }
        try store.verifyOrRecordKeyProtection(signer.probeKeyProtection())

        let preview = try previewDescriptor(
            brokerIdHex: input.brokerIdHex,
            signedDescriptorB64: input.signedDescriptorB64,
            selectedCipherId: input.selectedCipherId,
            allowDevTag: input.allowDevTag ?? false
        )
        let broker = preview.broker
        let verified = preview.verified

        let descriptorFields = verified.descriptor.items
            .flatMap { $0.fields.map(\.name) }
            .filter { !$0.isEmpty }
        if let requestedFields = input.selectedFieldNames, !requestedFields.isEmpty {
            if !descriptorFields.isEmpty {
                let boundSet = Set(descriptorFields)
                let disallowed = requestedFields.filter { !boundSet.contains($0) }
                if !disallowed.isEmpty {
                    throw ApproverEngineError.boundFieldMismatch(
                        bound: descriptorFields,
                        selected: requestedFields
                    )
                }
            }
        }

        let sealedScope: String
        let kScope: Data
        if input.verdict == 1 {
            guard let scope = try store.loadSealedScopeB64(), !scope.isEmpty else {
                throw ApproverEngineError.missingVaultScope
            }
            for itemReq in verified.descriptor.items {
                if let boundUuid = itemReq.boundCipherUUID,
                   !preview.boundItems.contains(where: { $0.itemId.caseInsensitiveCompare(boundUuid) == .orderedSame })
                {
                    throw ApproverEngineError.boundItemNotInScope(boundUuid)
                }
            }
            sealedScope = scope
            kScope = try signer.loadOrCreateScopeKey()
        } else {
            sealedScope = ""
            kScope = Data(repeating: 0, count: 32)
        }

        let presence: VerifiedPresenceToken
        if requireBiometric {
            let reason: String
            if input.verdict == 0 {
                let hostsText = verified.verifiedHosts.isEmpty ? "broker request" : verified.verifiedHosts.joined(separator: ", ")
                reason = String("Decline secret request for \(hostsText)".prefix(WysiwysFormatter.maxLocalizedReasonChars))
            } else {
                let baseReason = verified.compactReason.isEmpty
                    ? "Approve secret lease for \(verified.verifiedHosts.joined(separator: ", "))"
                    : verified.compactReason
                if let requestedFields = input.selectedFieldNames, !requestedFields.isEmpty, descriptorFields.isEmpty {
                    let fieldList = requestedFields.map { sanitizePromptFragment($0, maxChars: 24) }.joined(separator: ",")
                    reason = String("\(baseReason) [\(fieldList)]".prefix(WysiwysFormatter.maxLocalizedReasonChars))
                } else {
                    reason = String(baseReason.prefix(WysiwysFormatter.maxLocalizedReasonChars))
                }
            }
            presence = try await signer.evaluateFreshPresence(localizedReason: reason)
        } else {
            presence = VerifiedPresenceToken(context: nil)
        }

        let keys = try signer.publicKeys()
        let counter = try store.nextCounter()
        let signedAt = nowUnixSecs()

        let prepared = try bridge.approveFromScope(
            brokerEd25519PkB64: broker.brokerEd25519PkB64,
            signedDescriptorB64: input.signedDescriptorB64,
            allowDevTag: input.allowDevTag ?? false,
            kScopeB64: P256LowS.encodeBase64Url(kScope),
            sealedScopeB64: sealedScope,
            apprKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
            counter: counter,
            signedAt: signedAt,
            verdict: input.verdict,
            selectedCipherId: preview.hasBoundItems ? nil : input.selectedCipherId,
            selectedFieldNames: input.selectedFieldNames,
            acknowledgeChanged: input.acknowledgeChanged ?? false
        )

        guard let signingMessage = P256LowS.decodeBase64Url(prepared.signingMessageB64) else {
            throw ApproverEngineError.invalidBase64("signing_message_b64")
        }

        let signed = try signer.signWithSigKey(message: signingMessage, presence: presence)
        let signedDecisionB64 = try bridge.assembleSignedDecision(
            decisionCborB64: prepared.decisionCborB64,
            ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS),
            sealedValuesCborB64: prepared.sealedValuesCborB64
        )

        return ApproveDescriptorResult(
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
        _ input: SignAdminActionInput,
        requireBiometric: Bool = true
    ) async throws -> SignedEnvelopeResult {
        guard Self.allAllowedAdminActions.contains(input.action) else {
            throw ApproverEngineError.invalidAdminAction("unsupported action '\(input.action)'")
        }
        try store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
        guard let broker = try store.resolvePinnedBroker(
            brokerIdHex: input.brokerIdHex,
            requireExplicitWhenMultiple: true
        ) else {
            throw ApproverEngineError.brokerNotPinned(input.brokerIdHex)
        }
        let useRevokeKey = (input.useRevokeKey ?? false) && Self.revokeKeyAllowedActions.contains(input.action)
        let keyRole: UInt8 = useRevokeKey ? 1 : 0

        let presence: VerifiedPresenceToken?
        if useRevokeKey {
            presence = nil
        } else if requireBiometric {
            let reason: String
            if input.action == "authorize_pairing", let rawTarget = input.targetId {
                let parts = rawTarget.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
                let sasPart = parts.count == 3 ? sanitizePromptFragment(String(parts[2]), maxChars: 16) : ""
                let labelPart = input.displayLabel.map { sanitizePromptFragment($0, maxChars: 48) } ?? "new approver"
                if !sasPart.isEmpty {
                    reason = String(
                        "Approve pairing '\(labelPart)' (SAS \(sasPart))"
                            .prefix(WysiwysFormatter.maxLocalizedReasonChars)
                    )
                } else {
                    reason = String(
                        "Approve pairing '\(labelPart)' (\(sanitizePromptFragment(rawTarget, maxChars: 40)))"
                            .prefix(WysiwysFormatter.maxLocalizedReasonChars)
                    )
                }
            } else {
                let safeTarget = input.targetId.map { sanitizePromptFragment($0) }.flatMap { $0.isEmpty ? nil : " (\($0))" } ?? ""
                reason = String(
                    "Authorize Onicode Broker action: \(input.action)\(safeTarget)"
                        .prefix(WysiwysFormatter.maxLocalizedReasonChars)
                )
            }
            presence = try await signer.evaluateFreshPresence(localizedReason: reason)
        } else {
            presence = VerifiedPresenceToken(context: nil)
        }

        let keys = try signer.publicKeys()
        let counter = try store.nextCounter()
        let signedAt = nowUnixSecs()

        let prepared = try bridge.prepareAdminAction(
            brokerIdHex: broker.brokerIdHex,
            apprKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
            counter: counter,
            signedAt: signedAt,
            action: input.action,
            targetId: input.targetId
        )
        guard let msg = P256LowS.decodeBase64Url(prepared.signingMessageB64) else {
            throw ApproverEngineError.invalidBase64("signing_message_b64")
        }

        let signed: SignedHardwareResult
        if useRevokeKey {
            signed = try signer.signPresenceFreeRevocation(message: msg)
        } else {
            signed = try signer.signWithSigKey(message: msg, presence: presence!)
        }

        let envelopeB64 = try bridge.assembleAdminAction(
            payloadCborB64: prepared.payloadCborB64,
            ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS),
            keyRole: keyRole
        )
        return SignedEnvelopeResult(
            brokerIdHex: broker.brokerIdHex,
            signedCborB64: envelopeB64,
            counter: counter,
            keyRole: keyRole
        )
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

    public func createOvernightPass(
        brokerIdHex: String? = nil,
        maxSecs: UInt64,
        requireBiometric: Bool = true
    ) async throws -> SignedEnvelopeResult {
        guard maxSecs >= 60 && maxSecs <= 24 * 3600 else {
            throw ApproverEngineError.invalidAdminAction(
                "overnight pass duration must be between 60 and 86400 seconds (got \(maxSecs))"
            )
        }
        try store.verifyOrRecordKeyProtection(signer.probeKeyProtection())
        guard let broker = try store.resolvePinnedBroker(
            brokerIdHex: brokerIdHex,
            requireExplicitWhenMultiple: true
        ) else {
            throw ApproverEngineError.brokerNotPinned(brokerIdHex)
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
            apprKeyIdB64: P256LowS.encodeBase64Url(keys.approverKeyId),
            counter: counter,
            signedAt: signedAt,
            maxSecs: maxSecs
        )
        guard let msg = P256LowS.decodeBase64Url(prepared.signingMessageB64) else {
            throw ApproverEngineError.invalidBase64("signing_message_b64")
        }
        let signed = try signer.signWithSigKey(message: msg, presence: presence)
        let envelopeB64 = try bridge.assembleOvernightPass(
            payloadCborB64: prepared.payloadCborB64,
            ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS)
        )
        return SignedEnvelopeResult(
            brokerIdHex: broker.brokerIdHex,
            signedCborB64: envelopeB64,
            counter: counter,
            keyRole: 0
        )
    }
}
