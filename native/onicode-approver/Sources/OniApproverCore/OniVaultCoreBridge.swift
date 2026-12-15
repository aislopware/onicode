import COniVaultCore
import Foundation

public struct VaultCoreError: Error, LocalizedError, Sendable, Equatable {
    public let op: String
    public let code: String?
    public let message: String
    public let twoFactorProviders: [UInt8]?

    public init(op: String, code: String? = nil, message: String, twoFactorProviders: [UInt8]? = nil) {
        self.op = op
        self.code = code
        self.message = message
        self.twoFactorProviders = twoFactorProviders
    }

    public var errorDescription: String? {
        if let code, !code.isEmpty {
            return "oni_vault_core[\(op)] (\(code)): \(message)"
        }
        return "oni_vault_core[\(op)]: \(message)"
    }
}

private struct FfiEnvelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T?
    let error: String?
    let code: String?
    let two_factor_providers: [UInt8]?
}

// MARK: - Protocol & Vault DTOs (exact match to native/onicode-broker/crates/oni-vault-core/src/ffi.rs)

public struct ParsedPairUri: Sendable, Codable, Equatable {
    public let brokerIdHex: String
    public let brokerEd25519PkB64: String
    public let brokerKemPkB64: String
    public let challengeB64: String?
    public let mode: String?

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case brokerEd25519PkB64 = "broker_ed25519_pk_b64"
        case brokerKemPkB64 = "broker_kem_pk_b64"
        case challengeB64 = "challenge_b64"
        case mode
    }
}

public struct PreparePairingRequest: Sendable, Encodable {
    public let brokerIdHex: String
    public let brokerEd25519PkB64: String
    public let brokerKemPkB64: String
    public let challengeB64: String
    public let apprKeyIdB64: String
    public let sigPkSec1B64: String
    public let revokePkSec1B64: String
    public let deviceLabel: String
    public let signedAt: UInt64

    enum CodingKeys: String, CodingKey {
        case brokerIdHex = "broker_id_hex"
        case brokerEd25519PkB64 = "broker_ed25519_pk_b64"
        case brokerKemPkB64 = "broker_kem_pk_b64"
        case challengeB64 = "challenge_b64"
        case apprKeyIdB64 = "appr_key_id_b64"
        case sigPkSec1B64 = "sig_pk_sec1_b64"
        case revokePkSec1B64 = "revoke_pk_sec1_b64"
        case deviceLabel = "device_label"
        case signedAt = "signed_at"
    }
}

public struct PreparePairingResponse: Sendable, Codable, Equatable {
    public let payloadCborB64: String
    public let signingMessageB64: String
    public let pairingSas: String

    enum CodingKeys: String, CodingKey {
        case payloadCborB64 = "payload_cbor_b64"
        case signingMessageB64 = "signing_message_b64"
        case pairingSas = "pairing_sas"
    }
}

public struct PreparePayloadResponse: Sendable, Codable, Equatable {
    public let payloadCborB64: String
    public let signingMessageB64: String

    enum CodingKeys: String, CodingKey {
        case payloadCborB64 = "payload_cbor_b64"
        case signingMessageB64 = "signing_message_b64"
    }
}

public struct AssembleSignedEnvelopeResponse: Sendable, Codable, Equatable {
    public let signedCborB64: String

    enum CodingKeys: String, CodingKey {
        case signedCborB64 = "signed_cbor_b64"
    }
}

public struct VerifyDescriptorResponse: Sendable, Codable, Equatable {
    public let descHashHex: String
    public let brokerMode: String
    public let compactReason: String
    public let verifiedItems: [String]
    public let verifiedHosts: [String]
    public let exposureLabel: String
    public let lifetimeLabel: String
    public let unverifiedAgentNote: String?
    public let sealToB64: String
    public let createdAt: UInt64
    public let expiresAt: UInt64

    enum CodingKeys: String, CodingKey {
        case descHashHex = "desc_hash_hex"
        case brokerMode = "broker_mode"
        case compactReason = "compact_reason"
        case verifiedItems = "verified_items"
        case verifiedHosts = "verified_hosts"
        case exposureLabel = "exposure_label"
        case lifetimeLabel = "lifetime_label"
        case unverifiedAgentNote = "unverified_agent_note"
        case sealToB64 = "seal_to_b64"
        case createdAt = "created_at"
        case expiresAt = "expires_at"
    }
}

public struct CatalogFieldSummary: Sendable, Codable, Equatable {
    public let name: String
    public let secret: Bool
    public let kind: UInt8
}

public struct CatalogItemSummary: Sendable, Codable, Equatable {
    public let itemId: String
    public let name: String
    public let folderName: String?
    public let orgId: String?
    public let orgName: String?
    public let tier: String
    public let hosts: [String]
    public let fields: [CatalogFieldSummary]
    public let pinned: Bool
    public let changedSincePin: Bool

    enum CodingKeys: String, CodingKey {
        case itemId = "item_id"
        case name
        case folderName = "folder_name"
        case orgId = "org_id"
        case orgName = "org_name"
        case tier
        case hosts
        case fields
        case pinned
        case changedSincePin = "changed_since_pin"
    }
}

public struct VaultOrgSummary: Sendable, Codable, Equatable {
    public let id: String
    public let name: String
    public let keyAvailable: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case keyAvailable = "key_available"
    }
}

public struct CollectionScopePin: Sendable, Codable, Equatable {
    public let orgId: String?
    public let collectionId: String
    public let tier: String
    public let defaultHosts: [String]

    public init(orgId: String? = nil, collectionId: String, tier: String = "tier_a", defaultHosts: [String] = []) {
        self.orgId = orgId
        self.collectionId = collectionId
        self.tier = tier
        self.defaultHosts = defaultHosts
    }

    enum CodingKeys: String, CodingKey {
        case orgId = "org_id"
        case collectionId = "collection_id"
        case tier
        case defaultHosts = "default_hosts"
    }
}

public struct ItemScopePin: Sendable, Codable, Equatable {
    public let cipherId: String
    public let tier: String
    public let hosts: [String]
    public let pinnedFieldHashes: [String: String]

    public init(
        cipherId: String,
        tier: String = "tier_a",
        hosts: [String] = [],
        pinnedFieldHashes: [String: String] = [:]
    ) {
        self.cipherId = cipherId
        self.tier = tier
        self.hosts = hosts
        self.pinnedFieldHashes = pinnedFieldHashes
    }

    enum CodingKeys: String, CodingKey {
        case cipherId = "cipher_id"
        case tier
        case hosts
        case pinnedFieldHashes = "pinned_field_hashes"
    }
}

public enum BitwardenAuthPayload: Sendable, Codable, Equatable {
    case password(email: String, masterPassword: String, twoFactorProvider: UInt8?, twoFactorToken: String?)
    case apiKey(email: String, masterPassword: String, clientId: String, clientSecret: String)
    case refreshToken(email: String)

    private enum CodingKeys: String, CodingKey {
        case type
        case email
        case masterPassword = "master_password"
        case twoFactorProvider = "two_factor_provider"
        case twoFactorToken = "two_factor_token"
        case clientId = "client_id"
        case clientSecret = "client_secret"
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .password(let email, let masterPassword, let provider, let token):
            try container.encode("password", forKey: .type)
            try container.encode(email, forKey: .email)
            try container.encode(masterPassword, forKey: .masterPassword)
            try container.encodeIfPresent(provider, forKey: .twoFactorProvider)
            try container.encodeIfPresent(token, forKey: .twoFactorToken)
        case .apiKey(let email, let masterPassword, let clientId, let clientSecret):
            try container.encode("api_key", forKey: .type)
            try container.encode(email, forKey: .email)
            try container.encode(masterPassword, forKey: .masterPassword)
            try container.encode(clientId, forKey: .clientId)
            try container.encode(clientSecret, forKey: .clientSecret)
        case .refreshToken(let email):
            try container.encode("refresh_token", forKey: .type)
            try container.encode(email, forKey: .email)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "password":
            self = .password(
                email: try container.decode(String.self, forKey: .email),
                masterPassword: try container.decode(String.self, forKey: .masterPassword),
                twoFactorProvider: try container.decodeIfPresent(UInt8.self, forKey: .twoFactorProvider),
                twoFactorToken: try container.decodeIfPresent(String.self, forKey: .twoFactorToken)
            )
        case "api_key":
            self = .apiKey(
                email: try container.decode(String.self, forKey: .email),
                masterPassword: try container.decode(String.self, forKey: .masterPassword),
                clientId: try container.decode(String.self, forKey: .clientId),
                clientSecret: try container.decode(String.self, forKey: .clientSecret)
            )
        case "refresh_token":
            self = .refreshToken(email: try container.decode(String.self, forKey: .email))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unsupported Bitwarden auth type '\(type)'"
            )
        }
    }
}

public struct BitwardenSyncFfiResponse: Sendable, Codable, Equatable {
    public let sealedMaintB64: String
    public let sealedScopeB64: String
    public let catalogItems: [CatalogItemSummary]
    public let organizations: [VaultOrgSummary]
    public let warnings: [String]

    enum CodingKeys: String, CodingKey {
        case sealedMaintB64 = "sealed_maint_b64"
        case sealedScopeB64 = "sealed_scope_b64"
        case catalogItems = "catalog_items"
        case organizations
        case warnings
    }
}

public struct ApproveFromScopeFfiResponse: Sendable, Codable, Equatable {
    public let descHashHex: String
    public let decisionCborB64: String
    public let signingMessageB64: String
    public let sealedValuesCborB64: [String]
    public let resolvedItemName: String
    public let resolvedFieldNames: [String]
    public let compactReason: String
    public let brokerMode: String

    enum CodingKeys: String, CodingKey {
        case descHashHex = "desc_hash_hex"
        case decisionCborB64 = "decision_cbor_b64"
        case signingMessageB64 = "signing_message_b64"
        case sealedValuesCborB64 = "sealed_values_cbor_b64"
        case resolvedItemName = "resolved_item_name"
        case resolvedFieldNames = "resolved_field_names"
        case compactReason = "compact_reason"
        case brokerMode = "broker_mode"
    }
}

public struct AssembleSignedDecisionResponse: Sendable, Codable, Equatable {
    public let signedDecisionB64: String

    enum CodingKeys: String, CodingKey {
        case signedDecisionB64 = "signed_decision_b64"
    }
}

/// Panic-safe Swift bridge directly into statically linked Rust `liboni_vault_core.a`.
/// All Bitwarden crypto, UserKey/OrgKey unwrapping, and HPKE sealing stay strictly inside Rust memory.
public struct OniVaultCoreBridge: Sendable {
    public static let shared = OniVaultCoreBridge()

    public init() {}

    public func abiVersion() -> Int32 {
        oni_vault_core_abi_version()
    }

    public func callRaw(op: String, requestJSON: String) throws -> Data {
        let ptr: UnsafeMutablePointer<CChar>? = op.withCString { cOp in
            requestJSON.withCString { cReq in
                oni_vault_call(cOp, cReq)
            }
        }
        guard let ptr else {
            throw VaultCoreError(op: op, code: "null_response", message: "oni_vault_call returned null")
        }
        defer { oni_vault_free_string(ptr) }
        return Data(String(cString: ptr).utf8)
    }

    public func call<Req: Encodable, Res: Decodable>(
        op: String,
        request: Req,
        responseType: Res.Type = Res.self
    ) throws -> Res {
        let encoder = JSONEncoder()
        let reqData = try encoder.encode(request)
        guard let reqStr = String(data: reqData, encoding: .utf8) else {
            throw VaultCoreError(op: op, code: "encode_error", message: "Failed to encode JSON request")
        }
        let rawData = try callRaw(op: op, requestJSON: reqStr)
        let envelope = try JSONDecoder().decode(FfiEnvelope<Res>.self, from: rawData)
        if envelope.ok, let data = envelope.data {
            return data
        }
        throw VaultCoreError(
            op: op,
            code: envelope.code,
            message: envelope.error ?? "Unknown oni_vault_core error",
            twoFactorProviders: envelope.two_factor_providers
        )
    }

    // MARK: - Typed Operations

    public func parsePairUri(_ uri: String) throws -> ParsedPairUri {
        struct Req: Encodable { let uri: String }
        return try call(op: "parse_pair_uri", request: Req(uri: uri))
    }

    public func preparePairing(_ req: PreparePairingRequest) throws -> PreparePairingResponse {
        try call(op: "prepare_pairing", request: req)
    }

    public func assemblePairing(payloadCborB64: String, ecdsaSigRawLowSB64: String) throws -> String {
        struct Req: Encodable {
            let payload_cbor_b64: String
            let ecdsa_sig_raw_low_s_b64: String
        }
        let res: AssembleSignedEnvelopeResponse = try call(
            op: "assemble_pairing",
            request: Req(payload_cbor_b64: payloadCborB64, ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64)
        )
        return res.signedCborB64
    }

    public func verifyAndSummarize(
        brokerEd25519PkB64: String,
        signedDescriptorB64: String,
        decryptedItemNames: [String] = [],
        allowDevTag: Bool = false
    ) throws -> VerifyDescriptorResponse {
        struct Req: Encodable {
            let broker_ed25519_pk_b64: String
            let signed_descriptor_b64: String
            let decrypted_item_names: [String]
            let allow_dev_tag: Bool
        }
        return try call(
            op: "verify_and_summarize",
            request: Req(
                broker_ed25519_pk_b64: brokerEd25519PkB64,
                signed_descriptor_b64: signedDescriptorB64,
                decrypted_item_names: decryptedItemNames,
                allow_dev_tag: allowDevTag
            )
        )
    }

    public func bitwardenSync(
        serverUrl: String,
        deviceIdentifier: String,
        deviceName: String,
        auth: BitwardenAuthPayload,
        kMaintB64: String,
        kScopeB64: String,
        existingSealedMaintB64: String?,
        existingSealedScopeB64: String?,
        collectionPins: [String: CollectionScopePin],
        itemPins: [String: ItemScopePin],
        extraCaPem: String? = nil,
        allowLoopbackHttp: Bool = false
    ) throws -> BitwardenSyncFfiResponse {
        struct Req: Encodable {
            let server_url: String
            let device_identifier: String
            let device_name: String
            let auth: BitwardenAuthPayload
            let k_maint_b64: String
            let k_scope_b64: String
            let existing_sealed_maint_b64: String?
            let existing_sealed_scope_b64: String?
            let collection_pins: [String: CollectionScopePin]
            let item_pins: [String: ItemScopePin]
            let extra_ca_pem: String?
            let allow_loopback_http: Bool
        }
        return try call(
            op: "bitwarden_sync",
            request: Req(
                server_url: serverUrl,
                device_identifier: deviceIdentifier,
                device_name: deviceName,
                auth: auth,
                k_maint_b64: kMaintB64,
                k_scope_b64: kScopeB64,
                existing_sealed_maint_b64: existingSealedMaintB64,
                existing_sealed_scope_b64: existingSealedScopeB64,
                collection_pins: collectionPins,
                item_pins: itemPins,
                extra_ca_pem: extraCaPem,
                allow_loopback_http: allowLoopbackHttp
            )
        )
    }

    public func listScopeItems(kScopeB64: String, sealedScopeB64: String) throws -> [CatalogItemSummary] {
        struct Req: Encodable {
            let k_scope_b64: String
            let sealed_scope_b64: String
        }
        struct Res: Decodable {
            let items: [CatalogItemSummary]
        }
        let res: Res = try call(
            op: "list_scope_items",
            request: Req(k_scope_b64: kScopeB64, sealed_scope_b64: sealedScopeB64)
        )
        return res.items
    }

    public func approveFromScope(
        brokerEd25519PkB64: String,
        signedDescriptorB64: String,
        allowDevTag: Bool = false,
        kScopeB64: String,
        sealedScopeB64: String,
        apprKeyIdB64: String,
        counter: UInt64,
        signedAt: UInt64,
        verdict: UInt8,
        selectedCipherId: String? = nil,
        selectedFieldNames: [String]? = nil,
        acknowledgeChanged: Bool = false
    ) throws -> ApproveFromScopeFfiResponse {
        struct Req: Encodable {
            let broker_ed25519_pk_b64: String
            let signed_descriptor_b64: String
            let allow_dev_tag: Bool
            let k_scope_b64: String
            let sealed_scope_b64: String
            let appr_key_id_b64: String
            let counter: UInt64
            let signed_at: UInt64
            let verdict: UInt8
            let selected_cipher_id: String?
            let selected_field_names: [String]?
            let unix_time_secs: UInt64
            let acknowledge_changed: Bool
        }
        return try call(
            op: "approve_from_scope",
            request: Req(
                broker_ed25519_pk_b64: brokerEd25519PkB64,
                signed_descriptor_b64: signedDescriptorB64,
                allow_dev_tag: allowDevTag,
                k_scope_b64: kScopeB64,
                sealed_scope_b64: sealedScopeB64,
                appr_key_id_b64: apprKeyIdB64,
                counter: counter,
                signed_at: signedAt,
                verdict: verdict,
                selected_cipher_id: selectedCipherId,
                selected_field_names: selectedFieldNames,
                unix_time_secs: signedAt,
                acknowledge_changed: acknowledgeChanged
            )
        )
    }

    public func assembleSignedDecision(
        decisionCborB64: String,
        ecdsaSigRawLowSB64: String,
        sealedValuesCborB64: [String]
    ) throws -> String {
        struct Req: Encodable {
            let decision_cbor_b64: String
            let ecdsa_sig_raw_low_s_b64: String
            let sealed_values_cbor_b64: [String]
        }
        let res: AssembleSignedDecisionResponse = try call(
            op: "assemble_signed_decision",
            request: Req(
                decision_cbor_b64: decisionCborB64,
                ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64,
                sealed_values_cbor_b64: sealedValuesCborB64
            )
        )
        return res.signedDecisionB64
    }

    public func prepareCatalogPublish(
        brokerIdHex: String,
        apprKeyIdB64: String,
        counter: UInt64,
        signedAt: UInt64,
        catalogJson: String
    ) throws -> PreparePayloadResponse {
        struct Req: Encodable {
            let broker_id_hex: String
            let appr_key_id_b64: String
            let counter: UInt64
            let signed_at: UInt64
            let catalog_json: String
        }
        return try call(
            op: "prepare_catalog_publish",
            request: Req(
                broker_id_hex: brokerIdHex,
                appr_key_id_b64: apprKeyIdB64,
                counter: counter,
                signed_at: signedAt,
                catalog_json: catalogJson
            )
        )
    }

    public func assembleCatalogPublish(payloadCborB64: String, ecdsaSigRawLowSB64: String) throws -> String {
        struct Req: Encodable {
            let payload_cbor_b64: String
            let ecdsa_sig_raw_low_s_b64: String
        }
        let res: AssembleSignedEnvelopeResponse = try call(
            op: "assemble_catalog_publish",
            request: Req(payload_cbor_b64: payloadCborB64, ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64)
        )
        return res.signedCborB64
    }

    public func prepareOvernightPass(
        brokerIdHex: String,
        apprKeyIdB64: String,
        counter: UInt64,
        signedAt: UInt64,
        maxSecs: UInt64
    ) throws -> PreparePayloadResponse {
        struct Req: Encodable {
            let broker_id_hex: String
            let appr_key_id_b64: String
            let counter: UInt64
            let signed_at: UInt64
            let max_secs: UInt64
        }
        return try call(
            op: "prepare_overnight_pass",
            request: Req(
                broker_id_hex: brokerIdHex,
                appr_key_id_b64: apprKeyIdB64,
                counter: counter,
                signed_at: signedAt,
                max_secs: maxSecs
            )
        )
    }

    public func assembleOvernightPass(payloadCborB64: String, ecdsaSigRawLowSB64: String) throws -> String {
        struct Req: Encodable {
            let payload_cbor_b64: String
            let ecdsa_sig_raw_low_s_b64: String
        }
        let res: AssembleSignedEnvelopeResponse = try call(
            op: "assemble_overnight_pass",
            request: Req(payload_cbor_b64: payloadCborB64, ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64)
        )
        return res.signedCborB64
    }

    public func prepareAdminAction(
        brokerIdHex: String,
        apprKeyIdB64: String,
        counter: UInt64,
        signedAt: UInt64,
        action: String,
        targetId: String? = nil
    ) throws -> PreparePayloadResponse {
        struct Req: Encodable {
            let broker_id_hex: String
            let appr_key_id_b64: String
            let counter: UInt64
            let signed_at: UInt64
            let action: String
            let target_id: String?
        }
        return try call(
            op: "prepare_admin_action",
            request: Req(
                broker_id_hex: brokerIdHex,
                appr_key_id_b64: apprKeyIdB64,
                counter: counter,
                signed_at: signedAt,
                action: action,
                target_id: targetId
            )
        )
    }

    public func assembleAdminAction(
        payloadCborB64: String,
        ecdsaSigRawLowSB64: String,
        keyRole: UInt8
    ) throws -> String {
        struct Req: Encodable {
            let payload_cbor_b64: String
            let ecdsa_sig_raw_low_s_b64: String
            let key_role: UInt8
        }
        let res: AssembleSignedEnvelopeResponse = try call(
            op: "assemble_admin_action",
            request: Req(
                payload_cbor_b64: payloadCborB64,
                ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64,
                key_role: keyRole
            )
        )
        return res.signedCborB64
    }
}
