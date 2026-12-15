import ExpoModulesCore
import Foundation

private struct PreviewDescriptorJsPayload: Encodable {
  struct VerifiedJsPayload: Encodable {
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
  }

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

  private func decodeFromJsonString<T: Decodable>(_ json: String, as type: T.Type) throws -> T {
    guard let data = json.data(using: .utf8) else {
      throw OniBiometricVaultError.invalidPayload("Request JSON is not valid UTF-8")
    }
    return try JSONDecoder().decode(type, from: data)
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
      let result = try self.engine.probe(includePublicKeys: true)
      return try self.encodeToJsonObject(result)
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
      let result = try await self.engine.pairBroker(
        uri: uri,
        deviceLabel: deviceLabel,
        requireBiometric: true
      )
      return try self.encodeToJsonObject(result)
    }

    AsyncFunction("unpinBroker") { (brokerIdHex: String) async throws -> Bool in
      try await self.engine.unpinBroker(brokerIdHex: brokerIdHex, requireBiometric: true)
      return true
    }

    AsyncFunction("syncVault") { (requestJson: String) async throws -> Any in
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
      return try self.encodeToJsonObject(result)
    }

    AsyncFunction("listScopeItems") { () throws -> Any in
      let items = try self.engine.listScopeItems()
      return try self.encodeToJsonObject(items)
    }

    AsyncFunction("setScopePins") { (requestJson: String) async throws -> Any in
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

    AsyncFunction("previewDescriptor") { (brokerIdHex: String?, signedDescriptorB64: String, selectedCipherId: String?) throws -> Any in
      let preview = try self.engine.previewDescriptor(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescriptorB64,
        selectedCipherId: selectedCipherId,
        allowDevTag: false
      )
      return try self.encodeToJsonObject(PreviewDescriptorJsPayload(from: preview))
    }

    AsyncFunction("approveDescriptor") { (requestJson: String) async throws -> Any in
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

    AsyncFunction("signAdminAction") { (requestJson: String) async throws -> Any in
      let input = try self.decodeFromJsonString(requestJson, as: MobileSignAdminActionInput.self)
      let result = try await self.engine.signAdminAction(input, requireBiometric: true)
      return try self.encodeToJsonObject(result)
    }

    AsyncFunction("createOvernightPass") { (brokerIdHex: String?, maxSecs: Int) async throws -> Any in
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
