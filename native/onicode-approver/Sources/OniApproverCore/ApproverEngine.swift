import Foundation

public enum ApproverEngineError: Error, LocalizedError, Sendable {
    case brokerNotPinned(String?)
    case missingPairingChallenge
    case missingVaultScope
    case invalidAdminAction(String)
    case invalidBase64(String)

    public var errorDescription: String? {
        switch self {
        case .brokerNotPinned(let id):
            if let id, !id.isEmpty {
                return "Broker '\(id)' is not pinned on this approver. Pair this broker first."
            }
            return "No pinned broker found on this approver. Pair a broker first."
        case .missingPairingChallenge:
            return "Pairing URI is missing required 'challenge' nonce."
        case .missingVaultScope:
            return "No synced Bitwarden vault scope found on this approver. Sync Bitwarden first."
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

    enum CodingKeys: String, CodingKey {
        case serverUrl = "server_url"
        case syncedAt = "synced_at"
        case catalogItems = "catalog_items"
        case organizations
        case warnings
        case signedCatalogPublishB64 = "signed_catalog_publish_b64"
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

public struct SignAdminActionInput: Sendable, Codable {
    public let brokerIdHex: String?
    public let action: String
    public let targetId: String?
    public let useRevokeKey: Bool?

    public init(brokerIdHex: String? = nil, action: String, targetId: String? = nil, useRevokeKey: Bool? = nil) {
        self.brokerIdHex = brokerIdHex
        self.action = action
        self.targetId = targetId
        self.useRevokeKey = useRevokeKey
    }

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case action
        case targetId = "target_id"
        case useRevokeKey = "use_revoke_key"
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

/// Coordinates pinned broker verification, `liboni_vault_core` FFI calls, persistent monotonic
/// replay counters, and Touch ID / Secure Enclave P-256 signing.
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
    ]

    public let signer: any ApproverSigner
    public let bridge: OniVaultCoreBridge
    public let store: ApproverStateStore
    public let strict: Bool

    public init(
        signer: any ApproverSigner,
        bridge: OniVaultCoreBridge = .shared,
        store: ApproverStateStore = ApproverStateStore(),
        strict: Bool = false
    ) {
        self.signer = signer
        self.bridge = bridge
        self.store = store
        self.strict = strict
    }

    private func nowUnixSecs() -> UInt64 {
        UInt64(max(0, Int64(Date().timeIntervalSince1970)))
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
        let pub = includePublicKeys ? (try? signer.publicKeys()) : nil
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
    /// `SignedPairingRegistration`, pins the broker's Ed25519 + X25519 keys locally, and returns
    /// the 6-digit SAS code for out-of-band confirmation.
    public func pair(
        uri: String,
        deviceLabel: String? = nil,
        requireBiometric: Bool = true
    ) async throws -> PairBrokerResult {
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
        try store.pinBroker(pinned)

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

    public func verifyDescriptor(
        brokerIdHex: String? = nil,
        signedDescriptorB64: String,
        allowDevTag: Bool = false
    ) throws -> (broker: PinnedBroker, verified: VerifyDescriptorResponse) {
        guard let broker = try store.resolvePinnedBroker(brokerIdHex: brokerIdHex) else {
            throw ApproverEngineError.brokerNotPinned(brokerIdHex)
        }
        let verified = try bridge.verifyAndSummarize(
            brokerEd25519PkB64: broker.brokerEd25519PkB64,
            signedDescriptorB64: signedDescriptorB64,
            decryptedItemNames: [],
            allowDevTag: allowDevTag
        )
        return (broker, verified)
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

    public func setScopePins(
        collectionPins: [String: CollectionScopePin]? = nil,
        itemPins: [String: ItemScopePin]? = nil
    ) throws -> PersistedApproverState {
        try store.mutateState { state in
            if let collectionPins {
                state.collectionPins = collectionPins
            }
            if let itemPins {
                state.itemPins = itemPins
            }
            return state
        }
    }

    /// Runs read-only Bitwarden sync strictly inside Rust (`liboni_vault_core.a`), stores
    /// AEAD-sealed `MaintVaultKeyring` and `ScopeKeyring`, and optionally signs a
    /// `SignedCatalogPublish` envelope for the pinned broker.
    public func syncVault(
        _ input: SyncVaultInput,
        requireBiometricForPublish: Bool = true
    ) async throws -> SyncVaultResult {
        let state = try store.loadState()
        let kMaint = try signer.loadOrCreateMaintKey()
        let kScope = try signer.loadOrCreateScopeKey()
        let existingMaint = try store.loadSealedMaintB64()
        let existingScope = try store.loadSealedScopeB64()

        let mergedCollections = input.collectionPins ?? state.collectionPins
        let mergedItems = input.itemPins ?? state.itemPins
        let deviceName = input.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedDeviceName = (deviceName?.isEmpty == false) ? deviceName! : "Onicode Approver (macOS)"

        let syncRes = try bridge.bitwardenSync(
            serverUrl: input.serverUrl,
            deviceIdentifier: state.deviceIdentifier,
            deviceName: resolvedDeviceName,
            auth: input.auth,
            kMaintB64: P256LowS.encodeBase64Url(kMaint),
            kScopeB64: P256LowS.encodeBase64Url(kScope),
            existingSealedMaintB64: existingMaint,
            existingSealedScopeB64: existingScope,
            collectionPins: mergedCollections,
            itemPins: mergedItems,
            extraCaPem: input.extraCaPem,
            allowLoopbackHttp: input.allowLoopbackHttp ?? false
        )

        try store.saveSealedKeyrings(
            sealedMaintB64: syncRes.sealedMaintB64,
            sealedScopeB64: syncRes.sealedScopeB64
        )
        let syncedAt = nowUnixSecs()
        let vaultEmail: String
        switch input.auth {
        case .password(let email, _, _, _), .apiKey(let email, _, _, _), .refreshToken(let email):
            vaultEmail = email
        }
        try store.mutateState { s in
            s.serverUrl = input.serverUrl
            s.vaultEmail = vaultEmail
            s.lastSyncedAt = syncedAt
            s.collectionPins = mergedCollections
            s.itemPins = mergedItems
            s.organizations = syncRes.organizations
        }

        var signedCatalogB64: String? = nil
        if let publishBrokerId = input.publishToBrokerIdHex,
           let broker = try store.resolvePinnedBroker(brokerIdHex: publishBrokerId)
        {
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
            let presence: VerifiedPresenceToken
            if requireBiometricForPublish {
                presence = try await signer.evaluateFreshPresence(
                    localizedReason: "Publish \(syncRes.catalogItems.count) Bitwarden item names to Onicode Broker"
                )
            } else {
                presence = VerifiedPresenceToken(context: nil)
            }
            let signed = try signer.signWithSigKey(message: msg, presence: presence)
            signedCatalogB64 = try bridge.assembleCatalogPublish(
                payloadCborB64: prepared.payloadCborB64,
                ecdsaSigRawLowSB64: P256LowS.encodeBase64Url(signed.signatureRawLowS)
            )
        }

        return SyncVaultResult(
            serverUrl: input.serverUrl,
            syncedAt: syncedAt,
            catalogItems: syncRes.catalogItems,
            organizations: syncRes.organizations,
            warnings: syncRes.warnings,
            signedCatalogPublishB64: signedCatalogB64
        )
    }

    /// Full WYSIWYS approval or decline flow:
    /// 1. Looks up the pinned broker Ed25519 key (refuses unknown brokers).
    /// 2. Calls Rust `verify_and_summarize` first to derive tamper-proof WYSIWYS facts.
    /// 3. Evaluates Touch ID / Apple Watch presence with strictly verified `compactReason`.
    /// 4. Calls Rust `approve_from_scope` to decrypt inside Rust, HPKE-seal to `desc.seal_to`, and build `Decision`.
    /// 5. Signs `TAG_GRANT || 0x00 || decision_cbor` with hardware `K_sig` (low-S P-256).
    /// 6. Assembles canonical CBOR `SignedDecision`.
    public func approveDescriptor(
        _ input: ApproveDescriptorInput,
        requireBiometric: Bool = true
    ) async throws -> ApproveDescriptorResult {
        guard let broker = try store.resolvePinnedBroker(brokerIdHex: input.brokerIdHex) else {
            throw ApproverEngineError.brokerNotPinned(input.brokerIdHex)
        }
        var decryptedNames: [String] = []
        if let selectedId = input.selectedCipherId, !selectedId.isEmpty,
           let items = try? listScopeItems(),
           let matched = items.first(where: { $0.itemId.caseInsensitiveCompare(selectedId) == .orderedSame })
        {
            decryptedNames = [matched.name]
        }
        let verified = try bridge.verifyAndSummarize(
            brokerEd25519PkB64: broker.brokerEd25519PkB64,
            signedDescriptorB64: input.signedDescriptorB64,
            decryptedItemNames: decryptedNames,
            allowDevTag: input.allowDevTag ?? false
        )

        let sealedScope: String
        let kScope: Data
        if input.verdict == 1 {
            guard let scope = try store.loadSealedScopeB64(), !scope.isEmpty else {
                throw ApproverEngineError.missingVaultScope
            }
            sealedScope = scope
            kScope = try signer.loadOrCreateScopeKey()
        } else {
            sealedScope = ""
            kScope = Data(repeating: 0, count: 32)
        }

        let needsBiometric = requireBiometric && (input.verdict == 1 || signer.probeKeyProtection().usesHardwareSecureEnclave)
        let presence: VerifiedPresenceToken
        if needsBiometric {
            let reason: String
            if input.verdict == 0 {
                let hostsText = verified.verifiedHosts.isEmpty ? "broker request" : verified.verifiedHosts.joined(separator: ", ")
                reason = String("Decline secret request for \(hostsText)".prefix(WysiwysFormatter.maxLocalizedReasonChars))
            } else {
                reason = verified.compactReason.isEmpty
                    ? "Approve secret lease for \(verified.verifiedHosts.joined(separator: ", "))"
                    : String(verified.compactReason.prefix(WysiwysFormatter.maxLocalizedReasonChars))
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
            selectedCipherId: input.selectedCipherId,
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
        guard let broker = try store.resolvePinnedBroker(brokerIdHex: input.brokerIdHex) else {
            throw ApproverEngineError.brokerNotPinned(input.brokerIdHex)
        }
        let useRevokeKey = (input.useRevokeKey ?? false) && Self.revokeKeyAllowedActions.contains(input.action)
        let keyRole: UInt8 = useRevokeKey ? 1 : 0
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
            let presence: VerifiedPresenceToken
            if requireBiometric {
                let targetText = input.targetId.map { " (\($0))" } ?? ""
                presence = try await signer.evaluateFreshPresence(
                    localizedReason: "Authorize Onicode Broker action: \(input.action)\(targetText)"
                )
            } else {
                presence = VerifiedPresenceToken(context: nil)
            }
            signed = try signer.signWithSigKey(message: msg, presence: presence)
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

    public func createOvernightPass(
        brokerIdHex: String? = nil,
        maxSecs: UInt64,
        requireBiometric: Bool = true
    ) async throws -> SignedEnvelopeResult {
        guard let broker = try store.resolvePinnedBroker(brokerIdHex: brokerIdHex) else {
            throw ApproverEngineError.brokerNotPinned(brokerIdHex)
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
        let presence: VerifiedPresenceToken
        if requireBiometric {
            let hours = max(1, Int((maxSecs + 1800) / 3600))
            presence = try await signer.evaluateFreshPresence(
                localizedReason: "Create \(hours)h Onicode Broker Overnight Pass"
            )
        } else {
            presence = VerifiedPresenceToken(context: nil)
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
