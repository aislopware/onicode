import ExpoModulesCore
import Foundation

private struct VerifiedJsPayload: Encodable {
  let descHashHex: String
  let brokerMode: String
  let compactReason: String
  let verifiedItems: [String]
  let verifiedHosts: [String]
  let exposureLabel: String
  let lifetimeLabel: String
  let unverifiedAgentNote: String?
  let createdAt: UInt64
  let expiresAt: UInt64

  enum CodingKeys: String, CodingKey {
    case descHashHex, brokerMode, compactReason, verifiedItems, verifiedHosts
    case exposureLabel, lifetimeLabel, unverifiedAgentNote, createdAt, expiresAt
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(descHashHex, forKey: .descHashHex)
    try container.encode(brokerMode, forKey: .brokerMode)
    try container.encode(compactReason, forKey: .compactReason)
    try container.encode(verifiedItems, forKey: .verifiedItems)
    try container.encode(verifiedHosts, forKey: .verifiedHosts)
    try container.encode(exposureLabel, forKey: .exposureLabel)
    try container.encode(lifetimeLabel, forKey: .lifetimeLabel)
    try container.encode(unverifiedAgentNote, forKey: .unverifiedAgentNote)
    try container.encode(createdAt, forKey: .createdAt)
    try container.encode(expiresAt, forKey: .expiresAt)
  }
}

private struct PreviewDescriptorJsPayload: Encodable {
  let broker: PinnedBroker
  let verified: VerifiedJsPayload
  let hasBoundItems: Bool
  let boundItems: [CatalogItemSummary]
  let anyBoundItemChanged: Bool

  init(from preview: MobileResolvedApprovalPreview) {
    broker = preview.broker
    verified = VerifiedJsPayload(
      descHashHex: preview.verified.descHashHex,
      brokerMode: preview.verified.brokerMode,
      compactReason: preview.verified.compactReason,
      verifiedItems: preview.verified.verifiedItems,
      verifiedHosts: preview.verified.verifiedHosts,
      exposureLabel: preview.verified.exposureLabel,
      lifetimeLabel: preview.verified.lifetimeLabel,
      unverifiedAgentNote: preview.verified.unverifiedAgentNote,
      createdAt: preview.verified.createdAt,
      expiresAt: preview.verified.expiresAt
    )
    hasBoundItems = preview.hasBoundItems
    boundItems = preview.boundItems
    anyBoundItemChanged = preview.anyBoundItemChanged
  }
}

/// Expo native module exposing hardware-backed zero-exposure Bitwarden vault approval on iOS.
/// - Never signs raw JS-supplied bytes and never displays unverified JS prompt strings in Face ID.
/// - All Bitwarden cryptography, UserKey/OrgKey unwrapping, and HPKE sealing run strictly inside
///   statically linked Rust (`liboni_vault_core.a`).
public final class OniBiometricVaultModule: Module {
  private let engine = OniBiometricVaultEngine()

  private func encodeToJsonObject<T: Encodable>(_ value: T) throws -> Any {
    let data = try JSONEncoder().encode(value)
    return try JSONSerialization.jsonObject(with: data, options: [])
  }

  private func encodeProbeToJs(_ result: MobileVaultProbeResult) throws -> [String: Any] {
    let brokers = try encodeToJsonObject(result.pinnedBrokers)
    return [
      "version": result.version,
      "abiVersion": result.abiVersion,
      "vaultCoreLinked": result.vaultCoreLinked,
      "available": result.available,
      "biometryType": result.biometryType.rawValue,
      "secureEnclave": result.secureEnclave,
      "keyProtection": result.keyProtection?.rawValue ?? NSNull(),
      "approverKeyIdB64": result.approverKeyIdB64 ?? NSNull(),
      "sigPkSec1B64": result.sigPkSec1B64 ?? NSNull(),
      "revokePkSec1B64": result.revokePkSec1B64 ?? NSNull(),
      "pinnedBrokers": brokers,
      "hasSyncedScope": result.hasSyncedScope,
      "scopeItemCount": result.scopeItemCount,
      "serverUrl": result.serverUrl ?? NSNull(),
      "lastSyncedAt": result.lastSyncedAt ?? NSNull(),
    ]
  }

  private func encodeSyncResultToJs(_ result: MobileSyncVaultResult) throws -> [String: Any] {
    return [
      "serverUrl": result.serverUrl,
      "syncedAt": result.syncedAt,
      "catalogItems": try encodeToJsonObject(result.catalogItems),
      "organizations": try encodeToJsonObject(result.organizations),
      "warnings": result.warnings,
      "signedCatalogPublishB64": result.signedCatalogPublishB64 ?? NSNull(),
      "publishStatus": result.publishStatus,
    ]
  }

  private func decodeFromJsonString<T: Decodable>(_ json: String, as type: T.Type) throws -> T {
    guard let data = json.data(using: .utf8) else {
      throw OniBiometricVaultError.invalidPayload("Request JSON is not valid UTF-8")
    }
    return try JSONDecoder().decode(type, from: data)
  }

  private func vaultErrorCode(_ vaultErr: OniBiometricVaultError) -> String {
    switch vaultErr {
    case .userCancelled: return "AUTH_CANCELLED"
    case .keyInvalidated: return "KEY_INVALIDATED"
    case .biometryUnavailable: return "BIOMETRY_UNAVAILABLE"
    case .biometryLockout: return "BIOMETRY_LOCKOUT"
    case .invalidPayload: return "INVALID_JSON"
    case .signingFailed: return "SIGN_FAILED"
    case .keychainFailure, .randomGenerationFailed: return "KEYCHAIN_ERROR"
    }
  }

  private func storeErrorCode(_ storeErr: OniVaultStateStoreError) -> String {
    switch storeErr {
    case .tamperedState: return "TAMPERED_STATE"
    case .keyProtectionChanged: return "KEY_PROTECTION_CHANGED"
    case .insecureStateDirectory: return "INSECURE_STATE_DIR"
    case .corruptedState: return "CORRUPTED_STATE"
    case .ioFailure: return "IO_ERROR"
    }
  }

  private func formatCoreException(_ coreErr: VaultCoreError) -> Exception {
    let code = coreErr.code?.uppercased() ?? "VAULT_CORE_ERROR"
    let suffix: String
    if let providers = coreErr.twoFactorProviders, !providers.isEmpty {
      suffix = " [two_factor_providers=[\(providers.map(String.init).joined(separator: ","))]]"
    } else {
      suffix = ""
    }
    return Exception(
      name: "OniBiometricVaultException",
      description: "\(coreErr.localizedDescription)\(suffix)",
      code: code
    )
  }

  private func mapError(_ error: Error) -> Exception {
    if let existing = error as? Exception {
      return existing
    }
    if let vaultErr = error as? OniBiometricVaultError {
      return Exception(
        name: "OniBiometricVaultException",
        description: vaultErr.localizedDescription,
        code: vaultErrorCode(vaultErr)
      )
    }
    if let engErr = error as? MobileVaultEngineError {
      return Exception(
        name: "OniBiometricVaultException",
        description: engErr.localizedDescription,
        code: engErr.errorCode
      )
    }
    if let storeErr = error as? OniVaultStateStoreError {
      return Exception(
        name: "OniBiometricVaultException",
        description: storeErr.localizedDescription,
        code: storeErrorCode(storeErr)
      )
    }
    if let coreErr = error as? VaultCoreError {
      return formatCoreException(coreErr)
    }
    return Exception(
      name: "OniBiometricVaultException",
      description: error.localizedDescription,
      code: "VAULT_ERROR"
    )
  }

  private func runMapped<T>(_ body: () throws -> T) throws -> T {
    do {
      return try body()
    } catch {
      throw mapError(error)
    }
  }

  private func runMappedAsync<T>(_ body: () async throws -> T) async throws -> T {
    do {
      return try await body()
    } catch {
      throw mapError(error)
    }
  }

  public func definition() -> ModuleDefinition {
    Name("OniBiometricVault")

    AsyncFunction("probeBiometry") { () -> [String: Any] in
      let bio = self.engine.signer.probeBiometry()
      return [
        "available": bio.available,
        "biometryType": bio.biometryType.rawValue,
        "secureEnclave": bio.secureEnclave,
        "vaultCoreLinked": true,
      ]
    }

    AsyncFunction("probeVault") { () throws -> Any in
      try self.runMapped {
        let result = try self.engine.probe(includePublicKeys: true)
        return try self.encodeProbeToJs(result)
      }
    }

    AsyncFunction("verifyBrokerEd25519") { (brokerPkB64Url: String, domainTag: String, payloadB64Url: String, sigB64Url: String) -> Bool in
      self.engine.verifyBrokerEd25519(
        brokerPkB64Url: brokerPkB64Url,
        domainTag: domainTag,
        payloadB64Url: payloadB64Url,
        sigB64Url: sigB64Url
      )
    }

    AsyncFunction("pairBroker") { (uri: String, deviceLabel: String?) async throws -> Any in
      try await self.runMappedAsync {
        let result = try await self.engine.pairBroker(
          uri: uri,
          deviceLabel: deviceLabel,
          requireBiometric: true
        )
        return try self.encodeToJsonObject(result)
      }
    }

    AsyncFunction("unpinBroker") { (brokerIdHex: String) async throws -> Bool in
      try await self.runMappedAsync {
        try await self.engine.unpinBroker(brokerIdHex: brokerIdHex, requireBiometric: true)
        return true
      }
    }

    AsyncFunction("resetApproverIdentity") { () async throws -> Any in
      try await self.runMappedAsync {
        let result = try await self.engine.resetApproverIdentity(requireBiometric: true)
        return try self.encodeProbeToJs(result)
      }
    }

    AsyncFunction("syncVault") { (requestJson: String) async throws -> Any in
      try await self.runMappedAsync {
        let raw = try self.decodeFromJsonString(requestJson, as: MobileSyncVaultInput.self)
        let hardened = MobileSyncVaultInput(
          serverUrl: raw.serverUrl,
          auth: raw.auth,
          deviceName: raw.deviceName,
          collectionPins: raw.collectionPins,
          itemPins: raw.itemPins,
          extraCaPem: raw.extraCaPem,
          publishToBrokerIdHex: raw.publishToBrokerIdHex,
          allowLoopbackHttp: false
        )
        let result = try await self.engine.syncVault(hardened, requireBiometric: true)
        return try self.encodeSyncResultToJs(result)
      }
    }

    AsyncFunction("listScopeItems") { () throws -> Any in
      try self.runMapped {
        let items = try self.engine.listScopeItems()
        return try self.encodeToJsonObject(items)
      }
    }

    AsyncFunction("setScopePins") { (requestJson: String) async throws -> Any in
      try await self.runMappedAsync {
        struct SetPinsPayload: Decodable {
          let collectionPins: [String: CollectionScopePin]?
          let itemPins: [String: ItemScopePin]?
        }
        let payload = try self.decodeFromJsonString(requestJson, as: SetPinsPayload.self)
        let updated = try await self.engine.setScopePins(
          collectionPins: payload.collectionPins,
          itemPins: payload.itemPins,
          requireBiometric: true
        )
        return [
          "pinsRevision": updated.pinsRevision,
          "collectionCount": updated.collectionPins.count,
          "itemCount": updated.itemPins.count,
        ]
      }
    }

    AsyncFunction("previewDescriptor") { (brokerIdHex: String?, signedDescriptorB64: String, selectedCipherId: String?) throws -> Any in
      try self.runMapped {
        let preview = try self.engine.previewDescriptor(
          brokerIdHex: brokerIdHex,
          signedDescriptorB64: signedDescriptorB64,
          selectedCipherId: selectedCipherId,
          allowDevTag: false
        )
        return try self.encodeToJsonObject(PreviewDescriptorJsPayload(from: preview))
      }
    }

    AsyncFunction("approveDescriptor") { (requestJson: String) async throws -> Any in
      try await self.runMappedAsync {
        let raw = try self.decodeFromJsonString(
          requestJson,
          as: MobileApproveDescriptorInput.self
        )
        let hardened = MobileApproveDescriptorInput(
          brokerIdHex: raw.brokerIdHex,
          signedDescriptorB64: raw.signedDescriptorB64,
          verdict: raw.verdict,
          selectedCipherId: raw.selectedCipherId,
          selectedFieldNames: raw.selectedFieldNames,
          acknowledgeChanged: raw.acknowledgeChanged,
          allowDevTag: false
        )
        let result = try await self.engine.approveDescriptor(hardened, requireBiometric: true)
        return try self.encodeToJsonObject(result)
      }
    }

    AsyncFunction("signAdminAction") { (requestJson: String) async throws -> Any in
      try await self.runMappedAsync {
        let input = try self.decodeFromJsonString(requestJson, as: MobileSignAdminActionInput.self)
        let result = try await self.engine.signAdminAction(input, requireBiometric: true)
        return try self.encodeToJsonObject(result)
      }
    }

    AsyncFunction("createOvernightPass") { (brokerIdHex: String?, maxSecs: Int) async throws -> Any in
      try await self.runMappedAsync {
        guard maxSecs > 0 else {
          throw MobileVaultEngineError.invalidAdminAction("maxSecs must be positive")
        }
        let result = try await self.engine.createOvernightPass(
          brokerIdHex: brokerIdHex,
          maxSecs: UInt64(maxSecs),
          requireBiometric: true
        )
        return try self.encodeToJsonObject(result)
      }
    }
  }
}
