import CryptoKit
import Foundation

private func fail(_ message: String, file: StaticString = #file, line: UInt = #line) -> Never {
  fputs("FAIL (\(file):\(line)): \(message)\n", stderr)
  exit(1)
}

private func expect(
  _ condition: @autoclosure () throws -> Bool,
  _ message: String,
  file: StaticString = #file,
  line: UInt = #line
) rethrows {
  if !(try condition()) {
    fail(message, file: file, line: line)
  }
}

private func makeTempStateDir() throws -> URL {
  let dir = FileManager.default.temporaryDirectory
    .appendingPathComponent("oni-mobile-vault-ios-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return dir
}

private func hexEncode(_ data: Data) -> String {
  data.map { String(format: "%02x", $0) }.joined()
}

private func computeBrokerIdBytes(sigPk: Data, kemPk: Data) -> Data {
  var combined = Data()
  combined.append(sigPk)
  combined.append(kemPk)
  return Data(SHA256.hash(data: combined).prefix(16))
}

private final class TestMobileSigner: MobileApproverSigner, @unchecked Sendable {
  var sigKey = P256.Signing.PrivateKey()
  var revokeKey = P256.Signing.PrivateKey()
  let maintKey = Data((0..<32).map { UInt8($0 &+ 0x41) })
  let scopeKey = Data((0..<32).map { UInt8($0 &+ 0x61) })
  let stateMacKey = Data((0..<32).map { UInt8($0 &+ 0x81) })
  var counterFloor: UInt64 = 0
  var stateRevFloor: UInt64 = 0
  var lastEvaluatedReason: String?
  var shouldCancelBiometric = false
  var resetCount = 0

  func probeBiometry() -> BiometryCapability {
    BiometryCapability(available: true, biometryType: .faceId, secureEnclave: true)
  }

  func probeKeyProtection() throws -> MobileKeyProtectionLevel { .secureEnclave }

  func publicKeys() throws -> ApproverPublicKeys {
    let sigSec1 = sigKey.publicKey.x963Representation
    let revokeSec1 = revokeKey.publicKey.x963Representation
    return ApproverPublicKeys(
      approverKeyId: P256Wire.approverKeyId(fromSec1: sigSec1),
      sigPublicKeySec1: sigSec1,
      revokePublicKeySec1: revokeSec1,
      keyProtection: .secureEnclave
    )
  }

  func evaluateFreshPresence(localizedReason: String) async throws -> VerifiedPresenceToken {
    lastEvaluatedReason = localizedReason
    if shouldCancelBiometric {
      throw OniBiometricVaultError.userCancelled
    }
    return VerifiedPresenceToken(context: nil)
  }

  func signWithSigKey(message: Data, presence: VerifiedPresenceToken) throws -> SignedHardwareResult {
    let sig = try sigKey.signature(for: message)
    let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
    let sec1 = sigKey.publicKey.x963Representation
    return SignedHardwareResult(
      signatureRawLowS: lowS,
      publicKeySec1: sec1,
      approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
      keyProtection: .secureEnclave
    )
  }

  func signPresenceFreeRevocation(message: Data) throws -> SignedHardwareResult {
    let sig = try revokeKey.signature(for: message)
    let lowS = try P256Wire.normalizeLowS(sig.rawRepresentation)
    let sec1 = revokeKey.publicKey.x963Representation
    return SignedHardwareResult(
      signatureRawLowS: lowS,
      publicKeySec1: sec1,
      approverKeyId: P256Wire.approverKeyId(fromSec1: sec1),
      keyProtection: .secureEnclave
    )
  }

  func loadOrCreateMaintKey() throws -> Data { maintKey }
  func loadOrCreateScopeKey() throws -> Data { scopeKey }
  func loadOrCreateStateMacKey() throws -> Data { stateMacKey }
  func loadCounterFloor() throws -> UInt64 { counterFloor }
  func advanceCounterFloor(to counter: UInt64) throws {
    if counter > counterFloor {
      counterFloor = counter
    }
  }
  func loadStateRevisionFloor() throws -> UInt64 { stateRevFloor }
  func advanceStateRevisionFloor(to revision: UInt64) throws {
    if revision > stateRevFloor {
      stateRevFloor = revision
    }
  }
  func resetSigningIdentity() throws {
    sigKey = P256.Signing.PrivateKey()
    revokeKey = P256.Signing.PrivateKey()
    resetCount += 1
  }
}

private enum MiniCbor {
  static func uint(_ value: UInt64, major: UInt8 = 0) -> Data {
    let prefix = major << 5
    if value < 24 {
      return Data([prefix | UInt8(value)])
    } else if value <= UInt64(UInt8.max) {
      return Data([prefix | 24, UInt8(value)])
    } else if value <= UInt64(UInt16.max) {
      var val = UInt16(value).bigEndian
      return Data([prefix | 25]) + Data(bytes: &val, count: 2)
    } else if value <= UInt64(UInt32.max) {
      var val = UInt32(value).bigEndian
      return Data([prefix | 26]) + Data(bytes: &val, count: 4)
    } else {
      var val = value.bigEndian
      return Data([prefix | 27]) + Data(bytes: &val, count: 8)
    }
  }

  static func bytes(_ data: Data) -> Data { uint(UInt64(data.count), major: 2) + data }
  static func text(_ str: String) -> Data {
    let utf8 = Data(str.utf8)
    return uint(UInt64(utf8.count), major: 3) + utf8
  }
  static func array(_ items: [Data]) -> Data {
    var out = uint(UInt64(items.count), major: 4)
    for item in items { out.append(item) }
    return out
  }
  static func bool(_ val: Bool) -> Data { Data([val ? 0xF5 : 0xF4]) }
  static func null() -> Data { Data([0xF6]) }
}

private func makeSignedDescriptorB64(
  brokerEd: Curve25519.Signing.PrivateKey,
  brokerKem: Curve25519.KeyAgreement.PrivateKey,
  brokerIdBytes: Data,
  cipherIdBytes: Data,
  fieldName: String = "password",
  host: String = "api.cloudflare.com",
  agentNote: String = "SPOOFED SAFE DEV KEY",
  tag: String = "oni/desc/v1/managed",
  expiresAtOverride: UInt64? = nil
) throws -> String {
  let now = UInt64(Date().timeIntervalSince1970)
  let expiresAt = expiresAtOverride ?? (now + 300)
  let origin = MiniCbor.array([MiniCbor.text("thread-mobile-1"), MiniCbor.text("run-mobile-1")])
  let fieldRef = MiniCbor.array([MiniCbor.uint(0), MiniCbor.text(fieldName)])
  let itemReq = MiniCbor.array([
    MiniCbor.uint(0),
    MiniCbor.null(),
    MiniCbor.bytes(cipherIdBytes),
    MiniCbor.array([fieldRef]),
  ])
  let routeRule = MiniCbor.array([
    MiniCbor.text(host),
    MiniCbor.uint(443),
    MiniCbor.array([MiniCbor.text("GET")]),
    MiniCbor.array([MiniCbor.text("/client/v4/*")]),
    MiniCbor.text("Bearer ${password}"),
    MiniCbor.uint(1),
    MiniCbor.bool(false),
    MiniCbor.array([]),
  ])
  let lifetime = MiniCbor.array([MiniCbor.uint(1), MiniCbor.uint(1800), MiniCbor.uint(28800), MiniCbor.array([])])
  let budget = MiniCbor.array([MiniCbor.uint(20), MiniCbor.uint(1_048_576), MiniCbor.uint(5)])
  let descCbor = MiniCbor.array([
    MiniCbor.text(tag),
    MiniCbor.bytes(brokerIdBytes),
    MiniCbor.bytes(Data(repeating: 0xAA, count: 16)),
    MiniCbor.uint(now),
    MiniCbor.uint(expiresAt),
    MiniCbor.bytes(Data(repeating: 0xBB, count: 16)),
    origin,
    MiniCbor.text(agentNote),
    MiniCbor.array([itemReq]),
    MiniCbor.uint(1),
    MiniCbor.array([routeRule]),
    lifetime,
    budget,
    MiniCbor.bytes(brokerKem.publicKey.rawRepresentation),
    MiniCbor.uint(0),
    MiniCbor.bytes(Data(repeating: 0x00, count: 32)),
  ])
  var signingMsg = Data(tag.utf8)
  signingMsg.append(0x00)
  signingMsg.append(descCbor)
  let sig = try brokerEd.signature(for: signingMsg)
  let signedCbor = MiniCbor.array([MiniCbor.bytes(descCbor), MiniCbor.bytes(sig)])
  return P256Wire.encodeBase64Url(signedCbor)
}

private func runAllTests() async throws {
  // 1. P-256 low-S normalization & Base64URL
  var highS = Data(repeating: 0x11, count: 32)
  highS.append(contentsOf: [
    0xFF, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00,
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xBC, 0xE6, 0xFA, 0xAD, 0xA7, 0x17, 0x9E, 0x84,
    0xF3, 0xB9, 0xCA, 0xC2, 0xFC, 0x63, 0x25, 0x50,
  ])
  expect(!P256Wire.isLowS(highS), "highS should not be low-S")
  let normalized = try P256Wire.normalizeLowS(highS)
  expect(P256Wire.isLowS(normalized), "normalized signature must be low-S")
  expect(Data(normalized[32..<64]) == Data(repeating: 0x00, count: 31) + Data([0x01]), "lowS arithmetic mismatch")

  // 2. Real Rust FFI pairing, SAS, HMAC tamper detection & counter rollback floor
  let dir = try makeTempStateDir()
  defer { try? FileManager.default.removeItem(at: dir) }
  let signer = TestMobileSigner()
  let store = OniVaultStateStore(
    stateDir: dir,
    hooks: MobileVaultIntegrityHooks(
      stateMacKeyProvider: { try signer.loadOrCreateStateMacKey() },
      counterFloorProvider: { try signer.loadCounterFloor() },
      counterFloorUpdater: { try signer.advanceCounterFloor(to: $0) },
      stateRevFloorProvider: { try signer.loadStateRevisionFloor() },
      stateRevFloorUpdater: { try signer.advanceStateRevisionFloor(to: $0) }
    )
  )
  let engine = OniBiometricVaultEngine(signer: signer, bridge: .shared, store: store)

  let brokerEd = Curve25519.Signing.PrivateKey()
  let brokerKem = Curve25519.KeyAgreement.PrivateKey()
  let sigPk = brokerEd.publicKey.rawRepresentation
  let kemPk = brokerKem.publicKey.rawRepresentation
  let brokerIdBytes = computeBrokerIdBytes(sigPk: sigPk, kemPk: kemPk)
  let brokerIdHex = hexEncode(brokerIdBytes)
  let challenge = Data((0..<16).map { UInt8($0 &+ 3) })

  let uri = "onicode://broker-pair?id=\(brokerIdHex)&sig=\(P256Wire.encodeBase64Url(sigPk))&kem=\(P256Wire.encodeBase64Url(kemPk))&challenge=\(P256Wire.encodeBase64Url(challenge))&mode=managed"
  let paired = try await engine.pairBroker(uri: uri, deviceLabel: "iPhone 17 Pro", requireBiometric: true)
  expect(paired.brokerIdHex == brokerIdHex, "paired brokerIdHex mismatch")
  expect(paired.pairingSas.count == 7 && paired.pairingSas.contains("-"), "bad SAS format")
  expect(signer.lastEvaluatedReason?.contains(paired.pairingSas) == true, "Face ID prompt must show SAS")

  let probe = try engine.probe()
  expect(probe.vaultCoreLinked, "probe must report vaultCoreLinked = true")
  expect(probe.pinnedBrokers.count == 1, "expected 1 pinned broker")

  // Tampered pairing URI rejected by Rust
  let badUri = "onicode://broker-pair?id=00000000000000000000000000000000&sig=\(P256Wire.encodeBase64Url(sigPk))&kem=\(P256Wire.encodeBase64Url(kemPk))&challenge=\(P256Wire.encodeBase64Url(challenge))"
  do {
    _ = try await engine.pairBroker(uri: badUri)
    fail("Expected bad pairing URI to throw")
  } catch is VaultCoreError {
    // expected
  }

  // 3. Real Rust ScopeKeyring list + bound-cipher WYSIWYS approve + spoofing rejections + cancel safety
  let cipherUuid = "11223344-5566-7788-9900-aabbccddeeff"
  let cipherIdBytes = Data([
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
    0x99, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
  ])
  let ctHashHex = String(repeating: "ab", count: 32)
  let scopeJson: [String: Any] = [
    "entries": [
      cipherUuid: [
        "cipher_id": cipherUuid,
        "name": "Cloudflare Production API",
        "folder_name": "Infra",
        "org_id": NSNull(),
        "org_name": NSNull(),
        "provenance": 0,
        "tier": "TierB",
        "host_pins": ["api.cloudflare.com"],
        "field_meta": [
          ["name": "password", "secret": true, "kind": 0, "ct_hash_hex": ctHashHex],
        ],
        "pinned": true,
        "changed_since_pin": false,
        "item_key_64": NSNull(),
        "approved_fields": ["password": Array("cf_mobile_secret_99".utf8)],
        "ct_hashes": ["password": ctHashHex],
      ],
    ],
  ]
  let scopePlaintext = try JSONSerialization.data(withJSONObject: scopeJson)
  let sealedBox = try AES.GCM.seal(scopePlaintext, using: SymmetricKey(data: signer.scopeKey))
  guard let combinedSealed = sealedBox.combined else {
    fail("AES.GCM.seal produced nil combined representation")
  }
  try store.commitSyncGeneration(
    sealedMaintB64: "",
    sealedScopeB64: P256Wire.encodeBase64Url(combinedSealed)
  ) { state in
    state.serverUrl = "https://vault.example.com"
  }

  let listed = try engine.listScopeItems()
  expect(listed.count == 1 && listed[0].name == "Cloudflare Production API", "listScopeItems failed")

  let signedDescB64 = try makeSignedDescriptorB64(
    brokerEd: brokerEd,
    brokerKem: brokerKem,
    brokerIdBytes: brokerIdBytes,
    cipherIdBytes: cipherIdBytes
  )
  let preview = try engine.previewDescriptor(brokerIdHex: brokerIdHex, signedDescriptorB64: signedDescB64)
  expect(preview.hasBoundItems, "expected bound item")
  expect(preview.verified.compactReason.contains("Cloudflare Production API"), "WYSIWYS must contain true item name")
  expect(!preview.verified.compactReason.contains("SPOOFED"), "WYSIWYS must exclude unverified agent note")

  // Bait-and-switch selectedCipherId rejected
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescB64,
        verdict: 1,
        selectedCipherId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
      )
    )
    fail("Expected boundCipherMismatch")
  } catch MobileVaultEngineError.boundCipherMismatch {
    // expected
  }

  // Explicit empty selectedFieldNames rejected before biometrics
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescB64,
        verdict: 1,
        selectedFieldNames: []
      )
    )
    fail("Expected invalidFieldSelection")
  } catch MobileVaultEngineError.invalidFieldSelection {
    // expected
  }

  // Case-mismatched explicit selectedFieldNames rejected before biometrics (matches Rust exact name)
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescB64,
        verdict: 1,
        selectedFieldNames: ["Password"]
      )
    )
    fail("Expected boundFieldMismatch on case mismatch")
  } catch MobileVaultEngineError.boundFieldMismatch {
    // expected
  }

  // Conflicting selectedFieldNames rejected
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescB64,
        verdict: 1,
        selectedFieldNames: ["totp"]
      )
    )
    fail("Expected boundFieldMismatch")
  } catch MobileVaultEngineError.boundFieldMismatch {
    // expected
  }

  // Biometric cancel MUST NOT advance counter
  signer.shouldCancelBiometric = true
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: signedDescB64,
        verdict: 1
      )
    )
    fail("Expected userCancelled")
  } catch OniBiometricVaultError.userCancelled {
    // expected
  }
  signer.shouldCancelBiometric = false
  try expect(try store.loadState().counter == 0, "counter must not advance on biometric cancel")

  // Full end-to-end approve -> SignedDecision CBOR + HPKE-sealed Bitwarden value
  let approved = try await engine.approveDescriptor(
    MobileApproveDescriptorInput(
      brokerIdHex: brokerIdHex,
      signedDescriptorB64: signedDescB64,
      verdict: 1
    )
  )
  expect(approved.verdict == 1, "expected verdict 1")
  expect(approved.resolvedItemName == "Cloudflare Production API", "resolved item mismatch")
  expect(approved.resolvedFieldNames == ["password"], "resolved fields mismatch")
  expect(!approved.signedDecisionB64.isEmpty, "signedDecisionB64 must be non-empty")
  expect(!approved.signedDecisionB64.contains("cf_mobile_secret_99"), "plaintext leaked in decision!")
  try expect(try store.loadState().counter == 1, "counter must advance to 1")
  expect(signer.counterFloor == 1, "Keychain counter floor must advance to 1")

  // 4. K_revoke vs K_sig separation & exact overnight pass duration formatting
  signer.lastEvaluatedReason = nil
  let revokeRes = try await engine.signAdminAction(
    MobileSignAdminActionInput(brokerIdHex: brokerIdHex, action: "revoke_all", useRevokeKey: true)
  )
  expect(revokeRes.keyRole == 1 && revokeRes.counter == 2, "revoke_all must use K_revoke")
  expect(signer.lastEvaluatedReason == nil, "presence-free K_revoke must not prompt Face ID")

  let pairAuthRes = try await engine.signAdminAction(
    MobileSignAdminActionInput(
      brokerIdHex: brokerIdHex,
      action: "authorize_pairing",
      targetId: "sess-42",
      useRevokeKey: true
    )
  )
  expect(pairAuthRes.keyRole == 0 && pairAuthRes.counter == 3, "authorize_pairing must force K_sig")
  expect(signer.lastEvaluatedReason?.contains("authorize_pairing") == true, "authorize_pairing must prompt Face ID")

  do {
    _ = try await engine.createOvernightPass(brokerIdHex: brokerIdHex, maxSecs: 30)
    fail("Expected <60s overnight pass rejection")
  } catch MobileVaultEngineError.invalidAdminAction {
    // expected
  }
  signer.lastEvaluatedReason = nil
  let passRes = try await engine.createOvernightPass(brokerIdHex: brokerIdHex, maxSecs: 3601)
  expect(passRes.counter == 4 && passRes.keyRole == 0, "overnight pass failed")
  expect(signer.lastEvaluatedReason?.contains("1h 1s") == true, "exact duration must keep seconds: \(signer.lastEvaluatedReason ?? "nil")")

  // 5. Counter rollback attack detection (restoring older state.json snapshot)
  let stateFile = dir.appendingPathComponent("state.json")
  let snapshotAt4 = try Data(contentsOf: stateFile)
  _ = try store.nextCounter() // counter -> 5, floor -> 5
  try snapshotAt4.write(to: stateFile) // attacker restores valid HMAC state at counter 4
  do {
    _ = try store.loadState()
    fail("Expected rollback detection when state.json counter < Keychain floor")
  } catch OniVaultStateStoreError.tamperedState {
    // expected
  }

  // 6. Rust verify_ed25519, blank unpin rejection, unbound/expired pre-checks & identity reset recovery
  let verifyMsgPayload = Data("hello-ed25519".utf8)
  var edMsg = Data("oni/test/v1".utf8)
  edMsg.append(0x00)
  edMsg.append(verifyMsgPayload)
  let edSig = try brokerEd.signature(for: edMsg)
  expect(
    engine.verifyBrokerEd25519(
      brokerPkB64Url: P256Wire.encodeBase64Url(sigPk),
      domainTag: "oni/test/v1",
      payloadB64Url: P256Wire.encodeBase64Url(verifyMsgPayload),
      sigB64Url: P256Wire.encodeBase64Url(edSig)
    ),
    "verifyBrokerEd25519 via Rust must accept valid signature"
  )
  expect(
    !engine.verifyBrokerEd25519(
      brokerPkB64Url: P256Wire.encodeBase64Url(sigPk),
      domainTag: "oni/wrong/v1",
      payloadB64Url: P256Wire.encodeBase64Url(verifyMsgPayload),
      sigB64Url: P256Wire.encodeBase64Url(edSig)
    ),
    "verifyBrokerEd25519 via Rust must reject wrong domain tag"
  )

  // Reset recovers cleanly from tampered state while preserving counter.floor == 5
  let oldKeyId = try signer.publicKeys().approverKeyId
  let resetProbe = try await engine.resetApproverIdentity(requireBiometric: true)
  expect(signer.resetCount == 1, "expected resetSigningIdentity call")
  expect(resetProbe.pinnedBrokers.isEmpty, "reset must clear pinned brokers")
  try expect(try signer.publicKeys().approverKeyId != oldKeyId, "reset must rotate K_sig")
  try expect(try store.loadState().counter == 5, "reset must preserve monotonic counter floor")

  // Re-pair and verify blank unpinBroker, expired descriptor, and unbound selection pre-checks
  _ = try await engine.pairBroker(uri: uri, deviceLabel: "iPhone 17 Pro", requireBiometric: false)
  do {
    try await engine.unpinBroker(brokerIdHex: "   ", requireBiometric: false)
    fail("Expected invalidBrokerId for blank brokerIdHex")
  } catch MobileVaultEngineError.invalidBrokerId {
    // expected
  }

  let expiredDesc = try makeSignedDescriptorB64(
    brokerEd: brokerEd,
    brokerKem: brokerKem,
    brokerIdBytes: brokerIdBytes,
    cipherIdBytes: cipherIdBytes,
    expiresAtOverride: 1_000_000
  )
  signer.lastEvaluatedReason = nil
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: expiredDesc,
        verdict: 1
      )
    )
    fail("Expected descriptorExpired")
  } catch MobileVaultEngineError.descriptorExpired {
    expect(signer.lastEvaluatedReason == nil, "expired descriptor must reject before biometrics")
  }

  // Unbound descriptor without selectedCipherId must reject before biometrics
  try store.commitSyncGeneration(
    sealedMaintB64: "",
    sealedScopeB64: P256Wire.encodeBase64Url(combinedSealed)
  ) { state in
    state.serverUrl = "https://vault.example.com"
  }
  let unboundDesc = try makeSignedDescriptorB64(
    brokerEd: brokerEd,
    brokerKem: brokerKem,
    brokerIdBytes: brokerIdBytes,
    cipherIdBytes: Data(repeating: 0, count: 16)
  )
  signer.lastEvaluatedReason = nil
  do {
    _ = try await engine.approveDescriptor(
      MobileApproveDescriptorInput(
        brokerIdHex: brokerIdHex,
        signedDescriptorB64: unboundDesc,
        verdict: 1
      )
    )
    fail("Expected unboundSelectionRequired")
  } catch MobileVaultEngineError.unboundSelectionRequired {
    expect(signer.lastEvaluatedReason == nil, "unbound approval must reject before biometrics")
  }

  // 7. BitwardenAuthPayload exact Rust serde schema check
  let kMaintB64 = P256Wire.encodeBase64Url(signer.maintKey)
  let kScopeB64 = P256Wire.encodeBase64Url(signer.scopeKey)
  let auths: [BitwardenAuthPayload] = [
    .password(BitwardenPasswordAuth(email: "a@example.com", vaultPassword: "pw", twoFactor: TwoFactorAuthPayload(provider: 0, token: "123456"))),
    .apiKey(BitwardenApiKeyAuth(email: "a@example.com", clientId: "user.1", clientSecret: "sec", vaultPassword: "pw")),
    .apiKey(BitwardenApiKeyAuth(email: nil, clientId: "user.2", clientSecret: "sec", vaultPassword: "pw")),
    .refreshToken(BitwardenRefreshTokenAuth(email: "a@example.com", refreshToken: "rt_1")),
  ]
  for auth in auths {
    do {
      _ = try OniVaultCoreBridge.shared.bitwardenSync(
        BitwardenSyncFfiRequest(
          serverUrl: "http://example.com",
          deviceIdentifier: "ios-dev-1",
          deviceName: "iPhone Test",
          auth: auth,
          kMaintB64: kMaintB64,
          kScopeB64: kScopeB64,
          existingSealedMaintB64: nil,
          existingSealedScopeB64: nil,
          collectionPins: ["col-1": .tierA],
          itemPins: [:],
          extraCaPem: nil,
          allowLoopbackHttp: false
        )
      )
      fail("Expected HTTP serverUrl rejection")
    } catch let err as VaultCoreError {
      expect(err.message.lowercased().contains("https"), "Unexpected serde error: \(err.message)")
    }
  }

  print("PASS: All oni-biometric-vault iOS Swift <-> Rust FFI tests passed (7 suites).")
}

let semaphore = DispatchSemaphore(value: 0)
Task {
  do {
    try await runAllTests()
  } catch {
    fputs("UNCAUGHT ERROR: \(error)\n", stderr)
    exit(1)
  }
  semaphore.signal()
}
semaphore.wait()
