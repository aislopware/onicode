internal import COniVaultCore
import Foundation

public struct VaultCoreError: Error, LocalizedError, Sendable, Equatable {
  public let op: String
  public let code: String?
  public let message: String
  public let twoFactorProviders: [UInt8]?

  public init(
    op: String,
    code: String? = nil,
    message: String,
    twoFactorProviders: [UInt8]? = nil
  ) {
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

// MARK: - Protocol & Vault DTOs (1:1 match with oni-vault-core/src/{ffi,client,scope}.rs)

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

public struct DescriptorFieldRef: Sendable, Codable, Equatable {
  public let kind: UInt8
  public let name: String
}

public struct DescriptorItemReq: Sendable, Codable, Equatable {
  public let vault: UInt8
  public let orgId: [UInt8]?
  public let cipherId: [UInt8]
  public let fields: [DescriptorFieldRef]

  enum CodingKeys: String, CodingKey {
    case vault
    case orgId = "org_id"
    case cipherId = "cipher_id"
    case fields
  }

  /// Lowercase canonical hyphenated UUID when `cipherId` is non-zero 16 bytes; `nil` when unbound.
  public var boundCipherUUID: String? {
    guard cipherId.count == 16, !cipherId.allSatisfy({ $0 == 0 }) else {
      return nil
    }
    let hex = cipherId.map { String(format: "%02x", $0) }.joined()
    let i1 = hex.index(hex.startIndex, offsetBy: 8)
    let i2 = hex.index(i1, offsetBy: 4)
    let i3 = hex.index(i2, offsetBy: 4)
    let i4 = hex.index(i3, offsetBy: 4)
    return "\(hex[..<i1])-\(hex[i1..<i2])-\(hex[i2..<i3])-\(hex[i3..<i4])-\(hex[i4...])"
  }
}

public struct VerifiedDescriptorPayload: Sendable, Codable, Equatable {
  public let brokerId: [UInt8]
  public let items: [DescriptorItemReq]

  enum CodingKeys: String, CodingKey {
    case brokerId = "broker_id"
    case items
  }

  public var brokerIdHex: String {
    brokerId.map { String(format: "%02x", $0) }.joined()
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
  public let descriptor: VerifiedDescriptorPayload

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
    case descriptor
  }
}

public struct CatalogFieldSummary: Sendable, Codable, Equatable {
  public let name: String
  public let secret: Bool
  public let kind: UInt8

  public init(name: String, secret: Bool, kind: UInt8) {
    self.name = name
    self.secret = secret
    self.kind = kind
  }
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

  public init(
    itemId: String,
    name: String,
    folderName: String? = nil,
    orgId: String? = nil,
    orgName: String? = nil,
    tier: String,
    hosts: [String],
    fields: [CatalogFieldSummary],
    pinned: Bool,
    changedSincePin: Bool
  ) {
    self.itemId = itemId
    self.name = name
    self.folderName = folderName
    self.orgId = orgId
    self.orgName = orgName
    self.tier = tier
    self.hosts = hosts
    self.fields = fields
    self.pinned = pinned
    self.changedSincePin = changedSincePin
  }
}

public struct VaultCollectionSummary: Sendable, Codable, Equatable {
  public let collectionId: String
  public let orgId: String
  public let name: String
  public let hidePasswords: Bool

  public init(collectionId: String, orgId: String, name: String, hidePasswords: Bool) {
    self.collectionId = collectionId
    self.orgId = orgId
    self.name = name
    self.hidePasswords = hidePasswords
  }
}

public struct VaultOrgSummary: Sendable, Codable, Equatable {
  public let orgId: String
  public let name: String
  public let keyCommitHex: String
  public let collections: [VaultCollectionSummary]

  public init(
    orgId: String,
    name: String,
    keyCommitHex: String,
    collections: [VaultCollectionSummary] = []
  ) {
    self.orgId = orgId
    self.name = name
    self.keyCommitHex = keyCommitHex
    self.collections = collections
  }
}

public enum CollectionScopePin: String, Sendable, Codable, Equatable {
  case excluded = "Excluded"
  case tierA = "TierA"
  case tierB = "TierB"
}

public enum SecretTierPin: String, Sendable, Codable, Equatable {
  case tierA = "TierA"
  case tierB = "TierB"
}

public struct StickyFlagsPin: Sendable, Codable, Equatable {
  public let reprompt: Bool
  public let hidePasswords: Bool
  public let deleted: Bool
  public let frozen: Bool

  public init(
    reprompt: Bool = false,
    hidePasswords: Bool = false,
    deleted: Bool = false,
    frozen: Bool = false
  ) {
    self.reprompt = reprompt
    self.hidePasswords = hidePasswords
    self.deleted = deleted
    self.frozen = frozen
  }

  enum CodingKeys: String, CodingKey {
    case reprompt
    case hidePasswords = "hide_passwords"
    case deleted
    case frozen
  }
}

public struct FieldScopePin: Sendable, Codable, Equatable {
  public let fieldRef: String
  public let ctHashHex: String
  public let envName: String?

  public init(fieldRef: String, ctHashHex: String, envName: String? = nil) {
    self.fieldRef = fieldRef
    self.ctHashHex = ctHashHex
    self.envName = envName
  }

  enum CodingKeys: String, CodingKey {
    case fieldRef = "field_ref"
    case ctHashHex = "ct_hash_hex"
    case envName = "env_name"
  }
}

public struct ItemScopePin: Sendable, Codable, Equatable {
  public let cipherId: String
  public let orgId: String?
  public let pinnedTier: SecretTierPin
  public let fieldPins: [FieldScopePin]
  public let itemKeyCommitHex: String?
  public let hostPins: [String]
  public let authTemplate: String?
  public let flagsSeen: StickyFlagsPin

  public init(
    cipherId: String,
    orgId: String? = nil,
    pinnedTier: SecretTierPin = .tierA,
    fieldPins: [FieldScopePin] = [],
    itemKeyCommitHex: String? = nil,
    hostPins: [String] = [],
    authTemplate: String? = nil,
    flagsSeen: StickyFlagsPin = StickyFlagsPin()
  ) {
    self.cipherId = cipherId
    self.orgId = orgId
    self.pinnedTier = pinnedTier
    self.fieldPins = fieldPins
    self.itemKeyCommitHex = itemKeyCommitHex
    self.hostPins = hostPins
    self.authTemplate = authTemplate
    self.flagsSeen = flagsSeen
  }

  enum CodingKeys: String, CodingKey {
    case cipherId = "cipher_id"
    case orgId = "org_id"
    case pinnedTier = "pinned_tier"
    case fieldPins = "field_pins"
    case itemKeyCommitHex = "item_key_commit_hex"
    case hostPins = "host_pins"
    case authTemplate = "auth_template"
    case flagsSeen = "flags_seen"
  }
}

public struct TwoFactorAuthPayload: Sendable, Codable, Equatable {
  public let provider: UInt8
  public let token: String

  public init(provider: UInt8, token: String) {
    self.provider = provider
    self.token = token
  }
}

public struct BitwardenPasswordAuth: Sendable, Codable, Equatable {
  public let email: String
  public let vaultPassword: String
  public let twoFactor: TwoFactorAuthPayload?

  public init(email: String, vaultPassword: String, twoFactor: TwoFactorAuthPayload? = nil) {
    self.email = email
    self.vaultPassword = vaultPassword
    self.twoFactor = twoFactor
  }

  enum CodingKeys: String, CodingKey {
    case email
    case vaultPassword = "master_password"
    case twoFactor = "two_factor"
  }
}

public struct BitwardenApiKeyAuth: Sendable, Codable, Equatable {
  public let email: String?
  public let clientId: String
  public let clientSecret: String
  public let vaultPassword: String

  public init(email: String? = nil, clientId: String, clientSecret: String, vaultPassword: String) {
    self.email = email
    self.clientId = clientId
    self.clientSecret = clientSecret
    self.vaultPassword = vaultPassword
  }

  enum CodingKeys: String, CodingKey {
    case email
    case clientId = "client_id"
    case clientSecret = "client_secret"
    case vaultPassword = "master_password"
  }
}

public struct BitwardenRefreshTokenAuth: Sendable, Codable, Equatable {
  public let email: String
  public let refreshToken: String

  public init(email: String, refreshToken: String) {
    self.email = email
    self.refreshToken = refreshToken
  }

  enum CodingKeys: String, CodingKey {
    case email
    case refreshToken = "refresh_token"
  }
}

/// Externally tagged enum matching Rust `client::BitwardenAuthMethod` 1:1.
public enum BitwardenAuthPayload: Sendable, Codable, Equatable {
  case password(BitwardenPasswordAuth)
  case apiKey(BitwardenApiKeyAuth)
  case refreshToken(BitwardenRefreshTokenAuth)

  public var email: String {
    switch self {
    case .password(let body): return body.email
    case .apiKey(let body): return body.email ?? ""
    case .refreshToken(let body): return body.email
    }
  }

  private enum CodingKeys: String, CodingKey {
    case Password
    case ApiKey
    case RefreshToken
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .password(let body):
      try container.encode(body, forKey: .Password)
    case .apiKey(let body):
      try container.encode(body, forKey: .ApiKey)
    case .refreshToken(let body):
      try container.encode(body, forKey: .RefreshToken)
    }
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    if let body = try container.decodeIfPresent(BitwardenPasswordAuth.self, forKey: .Password) {
      self = .password(body)
      return
    }
    if let body = try container.decodeIfPresent(BitwardenApiKeyAuth.self, forKey: .ApiKey) {
      self = .apiKey(body)
      return
    }
    if let body = try container.decodeIfPresent(BitwardenRefreshTokenAuth.self, forKey: .RefreshToken) {
      self = .refreshToken(body)
      return
    }
    throw DecodingError.dataCorrupted(
      DecodingError.Context(
        codingPath: decoder.codingPath,
        debugDescription: "Expected externally tagged BitwardenAuthMethod (Password, ApiKey, or RefreshToken)"
      )
    )
  }
}

public struct BitwardenSyncFfiResponse: Sendable, Codable, Equatable {
  public let accountEmail: String?
  public let sealedMaintB64: String
  public let sealedScopeB64: String
  public let catalogItems: [CatalogItemSummary]
  public let organizations: [VaultOrgSummary]
  public let warnings: [String]

  enum CodingKeys: String, CodingKey {
    case accountEmail = "account_email"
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

public struct BitwardenSyncFfiRequest: Sendable, Encodable {
  public let serverUrl: String
  public let deviceIdentifier: String
  public let deviceName: String
  public let auth: BitwardenAuthPayload
  public let kMaintB64: String
  public let kScopeB64: String
  public let existingSealedMaintB64: String?
  public let existingSealedScopeB64: String?
  public let collectionPins: [String: CollectionScopePin]
  public let itemPins: [String: ItemScopePin]
  public let extraCaPem: String?
  public let allowLoopbackHttp: Bool

  enum CodingKeys: String, CodingKey {
    case serverUrl = "server_url"
    case deviceIdentifier = "device_identifier"
    case deviceName = "device_name"
    case auth
    case kMaintB64 = "k_maint_b64"
    case kScopeB64 = "k_scope_b64"
    case existingSealedMaintB64 = "existing_sealed_maint_b64"
    case existingSealedScopeB64 = "existing_sealed_scope_b64"
    case collectionPins = "collection_pins"
    case itemPins = "item_pins"
    case extraCaPem = "extra_ca_pem"
    case allowLoopbackHttp = "allow_loopback_http"
  }
}

public struct ApproveFromScopeFfiRequest: Sendable, Encodable {
  public let brokerEd25519PkB64: String
  public let signedDescriptorB64: String
  public let allowDevTag: Bool
  public let kScopeB64: String
  public let sealedScopeB64: String
  public let apprKeyIdB64: String
  public let counter: UInt64
  public let signedAt: UInt64
  public let verdict: UInt8
  public let selectedCipherId: String?
  public let selectedFieldNames: [String]?
  public let unixTimeSecs: UInt64
  public let acknowledgeChanged: Bool

  enum CodingKeys: String, CodingKey {
    case brokerEd25519PkB64 = "broker_ed25519_pk_b64"
    case signedDescriptorB64 = "signed_descriptor_b64"
    case allowDevTag = "allow_dev_tag"
    case kScopeB64 = "k_scope_b64"
    case sealedScopeB64 = "sealed_scope_b64"
    case apprKeyIdB64 = "appr_key_id_b64"
    case counter
    case signedAt = "signed_at"
    case verdict
    case selectedCipherId = "selected_cipher_id"
    case selectedFieldNames = "selected_field_names"
    case unixTimeSecs = "unix_time_secs"
    case acknowledgeChanged = "acknowledge_changed"
  }
}

public struct PrepareAdminActionFfiRequest: Sendable, Encodable {
  public let brokerIdHex: String
  public let apprKeyIdB64: String
  public let counter: UInt64
  public let signedAt: UInt64
  public let action: String
  public let targetId: String?

  enum CodingKeys: String, CodingKey {
    case brokerIdHex = "broker_id_hex"
    case apprKeyIdB64 = "appr_key_id_b64"
    case counter
    case signedAt = "signed_at"
    case action
    case targetId = "target_id"
  }
}

public protocol OniVaultCoreTransport: Sendable {
  func callRaw(op: String, requestJSON: String) throws -> Data
}

public struct COniVaultCoreTransport: OniVaultCoreTransport {
  public init() {}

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
}

/// Panic-safe Swift bridge directly into statically linked Rust `liboni_vault_core.a`.
/// All Bitwarden crypto, UserKey/OrgKey unwrapping, and HPKE sealing stay strictly inside Rust memory.
public struct OniVaultCoreBridge: Sendable {
  public static let abiVersion: Int32 = 1
  public static let shared = OniVaultCoreBridge()

  private let transport: any OniVaultCoreTransport

  public init(transport: any OniVaultCoreTransport = COniVaultCoreTransport()) {
    self.transport = transport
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
    let rawData = try transport.callRaw(op: op, requestJSON: reqStr)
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
      request: Req(
        payload_cbor_b64: payloadCborB64,
        ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64
      )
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

  public func bitwardenSync(_ request: BitwardenSyncFfiRequest) throws -> BitwardenSyncFfiResponse {
    try call(op: "bitwarden_sync", request: request)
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

  public func approveFromScope(_ request: ApproveFromScopeFfiRequest) throws -> ApproveFromScopeFfiResponse {
    try call(op: "approve_from_scope", request: request)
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

  public func assembleCatalogPublish(
    payloadCborB64: String,
    ecdsaSigRawLowSB64: String
  ) throws -> String {
    struct Req: Encodable {
      let payload_cbor_b64: String
      let ecdsa_sig_raw_low_s_b64: String
    }
    let res: AssembleSignedEnvelopeResponse = try call(
      op: "assemble_catalog_publish",
      request: Req(
        payload_cbor_b64: payloadCborB64,
        ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64
      )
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

  public func assembleOvernightPass(
    payloadCborB64: String,
    ecdsaSigRawLowSB64: String
  ) throws -> String {
    struct Req: Encodable {
      let payload_cbor_b64: String
      let ecdsa_sig_raw_low_s_b64: String
    }
    let res: AssembleSignedEnvelopeResponse = try call(
      op: "assemble_overnight_pass",
      request: Req(
        payload_cbor_b64: payloadCborB64,
        ecdsa_sig_raw_low_s_b64: ecdsaSigRawLowSB64
      )
    )
    return res.signedCborB64
  }

  public func prepareAdminAction(_ request: PrepareAdminActionFfiRequest) throws -> PreparePayloadResponse {
    try call(op: "prepare_admin_action", request: request)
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

  public func verifyEd25519(
    brokerEd25519PkB64: String,
    domainTag: String,
    payloadB64: String,
    sigB64: String
  ) throws -> Bool {
    struct Req: Encodable {
      let broker_ed25519_pk_b64: String
      let domain_tag: String
      let payload_b64: String
      let sig_b64: String
    }
    struct Res: Decodable {
      let valid: Bool
    }
    let res: Res = try call(
      op: "verify_ed25519",
      request: Req(
        broker_ed25519_pk_b64: brokerEd25519PkB64,
        domain_tag: domainTag,
        payload_b64: payloadB64,
        sig_b64: sigB64
      )
    )
    return res.valid
  }
}
