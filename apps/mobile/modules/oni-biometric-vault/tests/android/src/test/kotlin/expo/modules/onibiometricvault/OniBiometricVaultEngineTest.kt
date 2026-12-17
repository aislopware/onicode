package expo.modules.onibiometricvault

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

class OniBiometricVaultEngineTest {
  @get:Rule
  val tempFolder = TemporaryFolder()

  private class FakeVaultSigner : AndroidVaultSigner {
    private var sigPair = generateEcP256()
    private var revokePair = generateEcP256()
    val maintKey = ByteArray(32) { (it + 0x41).toByte() }
    val scopeKey = ByteArray(32) { (it + 0x61).toByte() }
    val stateMacKey = ByteArray(32) { (it + 0x81).toByte() }
    var counterFloor = 0L
    var stateRevFloor = 0L
    var lastTitle: String? = null
    var lastSubtitle: String? = null
    var lastDescription: String? = null
    var cancelBiometric = false
    var keyCreated = false
    var resetCount = 0
    var protectionLevel = AndroidKeyProtectionLevel.STRONGBOX
    var biometryCapability = BiometryCapability(true, "biometric_strong", true)

    private fun generateEcP256() =
      KeyPairGenerator.getInstance("EC")
        .apply { initialize(ECGenParameterSpec("secp256r1")) }
        .generateKeyPair()

    override fun probeBiometry() = biometryCapability

    override fun probeKeyProtection(): AndroidKeyProtectionLevel? =
      if (keyCreated) protectionLevel else null

    override fun publicKeys(): ApproverPublicKeys {
      keyCreated = true
      val sigSec1 = OniVaultCrypto.ecPublicKeyToSec1(sigPair.public as ECPublicKey)
      val revokeSec1 = OniVaultCrypto.ecPublicKeyToSec1(revokePair.public as ECPublicKey)
      return ApproverPublicKeys(
        approverKeyId = OniVaultCrypto.approverKeyId(sigSec1),
        sigPublicKeySec1 = sigSec1,
        revokePublicKeySec1 = revokeSec1,
        keyProtection = protectionLevel
      )
    }

    override fun resetSigningIdentity() {
      sigPair = generateEcP256()
      revokePair = generateEcP256()
      keyCreated = false
      resetCount += 1
    }

    override fun runWithBiometricPresence(
      prompt: BiometricPromptCopy,
      onApproved: () -> Unit,
      onError: (String, String) -> Unit
    ) {
      lastTitle = prompt.title
      lastSubtitle = prompt.subtitle
      lastDescription = prompt.description
      if (cancelBiometric) onError("AUTH_CANCELLED", "Cancelled") else onApproved()
    }

    override fun signWithBiometricSigKey(
      prompt: BiometricPromptCopy,
      prepareMessage: () -> ByteArray,
      onSigned: (SignedHardwareResult) -> Unit,
      onError: (String, String) -> Unit
    ) {
      lastTitle = prompt.title
      lastSubtitle = prompt.subtitle
      lastDescription = prompt.description
      if (cancelBiometric) {
        onError("AUTH_CANCELLED", "Cancelled")
        return
      }
      val message = prepareMessage()
      val sig =
        Signature.getInstance("SHA256withECDSA").apply {
          initSign(sigPair.private)
          update(message)
        }
      val rawLowS = OniVaultCrypto.derToRawLowS(sig.sign())
      val sec1 = OniVaultCrypto.ecPublicKeyToSec1(sigPair.public as ECPublicKey)
      onSigned(
        SignedHardwareResult(
          signatureRawLowS = rawLowS,
          publicKeySec1 = sec1,
          approverKeyId = OniVaultCrypto.approverKeyId(sec1),
          keyProtection = protectionLevel
        )
      )
    }

    override fun signPresenceFreeRevocation(message: ByteArray): SignedHardwareResult {
      val sig =
        Signature.getInstance("SHA256withECDSA").apply {
          initSign(revokePair.private)
          update(message)
        }
      val rawLowS = OniVaultCrypto.derToRawLowS(sig.sign())
      val sec1 = OniVaultCrypto.ecPublicKeyToSec1(revokePair.public as ECPublicKey)
      return SignedHardwareResult(
        signatureRawLowS = rawLowS,
        publicKeySec1 = sec1,
        approverKeyId = OniVaultCrypto.approverKeyId(sec1),
        keyProtection = protectionLevel
      )
    }

    override fun loadOrCreateMaintKey() = maintKey

    override fun loadOrCreateScopeKey() = scopeKey

    override fun loadOrCreateStateMacKey() = stateMacKey

    override fun loadCounterFloor() = counterFloor

    override fun advanceCounterFloor(counter: Long) {
      if (counter > counterFloor) counterFloor = counter
    }

    override fun loadStateRevisionFloor() = stateRevFloor

    override fun advanceStateRevisionFloor(revision: Long) {
      if (revision > stateRevFloor) stateRevFloor = revision
    }
  }

  private class MockVaultTransport(
    private val brokerIdBytes: ByteArray,
    private val boundCipherBytes: ByteArray,
    private val itemUuid: String,
    private val itemName: String
  ) : VaultCoreTransport {
    var itemChangedSincePin: Boolean = false
    var useUnboundDescriptor: Boolean = false
    var expiresAtOverride: Long? = null
    var bitwardenSyncHandler: ((JSONObject) -> String)? = null

    private fun mockScopeItems(): JSONObject {
      val field = JSONObject().put("name", "password").put("secret", true).put("kind", 0)
      val entry =
        JSONObject()
          .put("itemId", itemUuid)
          .put("name", itemName)
          .put("tier", "tier_b")
          .put("hosts", JSONArray().put("api.cloudflare.com"))
          .put("fields", JSONArray().put(field))
          .put("pinned", true)
          .put("changedSincePin", itemChangedSincePin)
      return JSONObject().put("items", JSONArray().put(entry))
    }

    private fun mockVerifySummary(req: JSONObject): JSONObject {
      val names = req.optJSONArray("decrypted_item_names").toStringList()
      val display = names.firstOrNull { it.isNotEmpty() } ?: "unknown"
      val field = JSONObject().put("kind", 0).put("name", "password")
      val cipherArr = if (useUnboundDescriptor) ByteArray(16) else boundCipherBytes
      val item =
        JSONObject()
          .put("vault", 0)
          .put("cipher_id", JSONArray(cipherArr.map { it.toInt() and 0xFF }))
          .put("fields", JSONArray().put(field))
      val descriptor =
        JSONObject()
          .put("broker_id", JSONArray(brokerIdBytes.map { it.toInt() and 0xFF }))
          .put("items", JSONArray().put(item))
      val nowSecs = System.currentTimeMillis() / 1000L
      val expiresAt = expiresAtOverride ?: (nowSecs + 900L)
      return JSONObject()
        .put("desc_hash_hex", "11".repeat(32))
        .put("broker_mode", "managed")
        .put("compact_reason", "Approve $display -> api.cloudflare.com [sealed]")
        .put("verified_items", JSONArray().put(display))
        .put("verified_hosts", JSONArray().put("api.cloudflare.com"))
        .put("exposure_label", "Zero-Exposure Sealed")
        .put("lifetime_label", "Thread")
        .put("unverified_agent_note", "SPOOFED NOTE")
        .put("seal_to_b64", "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")
        .put("created_at", nowSecs)
        .put("expires_at", expiresAt)
        .put("descriptor", descriptor)
    }

    override fun callRaw(op: String, reqJson: String): String {
      val req = JSONObject(reqJson)
      val data =
        when (op) {
          "verify_ed25519" ->
            JSONObject().put("valid", req.optString("domain_tag") == "oni/test/v1")
          "parse_pair_uri" ->
            JSONObject()
              .put("broker_id_hex", OniVaultCrypto.hexEncode(brokerIdBytes))
              .put("broker_ed25519_pk_b64", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
              .put("broker_kem_pk_b64", "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")
              .put("challenge_b64", "CCCCCCCCCCCCCCCCCCCCCC")
              .put("mode", "managed")
          "prepare_pairing" ->
            JSONObject()
              .put("payload_cbor_b64", OniVaultCrypto.base64UrlEncode("pair-cbor".toByteArray()))
              .put("signing_message_b64", OniVaultCrypto.base64UrlEncode("oni/pair".toByteArray()))
              .put("pairing_sas", "482-910")
          "assemble_pairing" -> JSONObject().put("signed_cbor_b64", "signed-pair-cbor")
          "list_scope_items" -> mockScopeItems()
          "verify_and_summarize" -> mockVerifySummary(req)
          "approve_from_scope" ->
            JSONObject()
              .put("desc_hash_hex", "11".repeat(32))
              .put("decision_cbor_b64", OniVaultCrypto.base64UrlEncode("dec".toByteArray()))
              .put("signing_message_b64", OniVaultCrypto.base64UrlEncode("grant".toByteArray()))
              .put("sealed_values_cbor_b64", JSONArray().put("sealed-env-0"))
              .put("resolved_item_name", itemName)
              .put("resolved_field_names", JSONArray().put("password"))
              .put("compact_reason", "Approve $itemName -> api.cloudflare.com [sealed]")
              .put("broker_mode", "managed")
          "assemble_signed_decision" ->
            JSONObject().put("signed_decision_b64", "signed-decision-cbor")
          "prepare_admin_action", "prepare_overnight_pass", "prepare_catalog_publish" ->
            JSONObject()
              .put("payload_cbor_b64", OniVaultCrypto.base64UrlEncode("payload".toByteArray()))
              .put("signing_message_b64", OniVaultCrypto.base64UrlEncode("tag".toByteArray()))
          "assemble_admin_action", "assemble_overnight_pass", "assemble_catalog_publish" ->
            JSONObject().put("signed_cbor_b64", "signed-envelope-cbor")
          "bitwarden_sync" ->
            bitwardenSyncHandler?.let { return it(req) }
              ?: JSONObject()
                .put("sealed_maint_b64", "sealed-maint-gen")
                .put("sealed_scope_b64", "sealed-scope-gen")
                .put("catalog_items", JSONArray())
                .put("organizations", JSONArray())
                .put("warnings", JSONArray())
          else -> return JSONObject().put("ok", false).put("error", "unknown op $op").toString()
        }
      return JSONObject().put("ok", true).put("data", data).toString()
    }
  }

  private fun createPairedHarness(
    folderName: String
  ): Triple<OniBiometricVaultEngine, FakeVaultSigner, String> {
    val dir = tempFolder.newFolder(folderName)
    val signer = FakeVaultSigner()
    val brokerIdBytes = ByteArray(16) { (it + 1).toByte() }
    val brokerIdHex = OniVaultCrypto.hexEncode(brokerIdBytes)
    val boundCipherBytes =
      byteArrayOf(
        0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88.toByte(),
        0x99.toByte(), 0x00, 0xAA.toByte(), 0xBB.toByte(),
        0xCC.toByte(), 0xDD.toByte(), 0xEE.toByte(), 0xFF.toByte()
      )
    val itemUuid = "11223344-5566-7788-9900-aabbccddeeff"
    val transport = MockVaultTransport(brokerIdBytes, boundCipherBytes, itemUuid, "Cloudflare Prod")
    val store =
      OniVaultStateStore(
        stateDir = dir,
        hooks =
          AndroidVaultIntegrityHooks(
            stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
            counterFloorProvider = { signer.loadCounterFloor() },
            counterFloorUpdater = { signer.advanceCounterFloor(it) },
            stateRevFloorProvider = { signer.loadStateRevisionFloor() },
            stateRevFloorUpdater = { signer.advanceStateRevisionFloor(it) }
          )
      )
    val engine =
      OniBiometricVaultEngine(
        signer = signer,
        client = OniVaultCoreClient(transport),
        store = store
      )
    var pairedResult: Map<String, Any?>? = null
    engine.pairBroker(
      uri = "onicode://broker-pair?id=$brokerIdHex&sig=A&kem=B&challenge=C",
      deviceLabel = "Pixel 9 Pro",
      onSuccess = { pairedResult = it },
      onError = { code, msg -> fail("Pair failed: $code $msg") }
    )
    assertNotNull(pairedResult)
    assertEquals("482-910", pairedResult?.get("pairingSas"))
    assertTrue(signer.lastDescription?.contains("482-910") == true)
    store.commitSyncGeneration("maint-1", "scope-1") {
      it.copy(serverUrl = "https://vault.example.com")
    }
    return Triple(engine, signer, brokerIdHex)
  }

  @Test
  fun cryptoLowSAndBase64UrlAndDurationFormatting() {
    val pair =
      KeyPairGenerator.getInstance("EC")
        .apply { initialize(ECGenParameterSpec("secp256r1")) }
        .generateKeyPair()
    val sec1 = OniVaultCrypto.ecPublicKeyToSec1(pair.public as ECPublicKey)
    assertEquals(65, sec1.size)
    assertEquals(0x04.toByte(), sec1[0])
    assertEquals(16, OniVaultCrypto.approverKeyId(sec1).size)

    repeat(10) { idx ->
      val sig =
        Signature.getInstance("SHA256withECDSA").apply {
          initSign(pair.private)
          update("msg-$idx".toByteArray())
        }
      val rawLowS = OniVaultCrypto.derToRawLowS(sig.sign())
      assertEquals(64, rawLowS.size)
      assertTrue(OniVaultCrypto.isLowS(rawLowS))
      val encoded = OniVaultCrypto.base64UrlEncode(rawLowS)
      assertFalse(encoded.contains("+") || encoded.contains("/") || encoded.contains("="))
      assertArrayEquals(rawLowS, OniVaultCrypto.base64UrlDecode(encoded))
    }

    assertEquals("1h 1s", OniVaultCrypto.formatPassDuration(3601L))
    assertEquals("5m", OniVaultCrypto.formatPassDuration(300L))
    assertEquals("45s", OniVaultCrypto.formatPassDuration(45L))
  }

  @Test
  fun stateStoreDetectsHmacTamperAndCounterRollback() {
    val dir = tempFolder.newFolder("vault-state")
    val signer = FakeVaultSigner()
    val store =
      OniVaultStateStore(
        stateDir = dir,
        hooks =
          AndroidVaultIntegrityHooks(
            stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
            counterFloorProvider = { signer.loadCounterFloor() },
            counterFloorUpdater = { signer.advanceCounterFloor(it) },
            stateRevFloorProvider = { signer.loadStateRevisionFloor() },
            stateRevFloorUpdater = { signer.advanceStateRevisionFloor(it) }
          )
      )

    assertEquals(1L, store.nextCounter())
    val stateFile = File(dir, "state.json")
    val snapshotAt1 = stateFile.readBytes()

    assertEquals(2L, store.nextCounter())
    stateFile.writeBytes(snapshotAt1)
    try {
      store.loadState()
      fail("Expected rollback attack rejection")
    } catch (e: MobileVaultEngineException) {
      assertEquals("TAMPERED_STATE", e.code)
    }

    val tampered = String(snapshotAt1).replace("\"payload_b64\": \"", "\"payload_b64\": \"A")
    stateFile.writeText(tampered)
    try {
      store.loadState()
      fail("Expected HMAC tamper rejection")
    } catch (e: MobileVaultEngineException) {
      assertEquals("TAMPERED_STATE", e.code)
    }
  }

  @Test
  fun engineRejectsBoundSpoofingAndPreservesCounterOnCancel() {
    val (engine, signer, brokerIdHex) = createPairedHarness("engine-spoof")

    try {
      engine.approveDescriptor(
        AndroidApproveDescriptorRequest(
          brokerIdHex = brokerIdHex,
          signedDescriptorB64 = "desc-b64",
          verdict = 1,
          selectedCipherId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          selectedFieldNames = null,
          acknowledgeChanged = false
        ),
        onSuccess = { fail("Should reject boundCipherMismatch") },
        onError = { _, _ -> }
      )
      fail("Expected MobileVaultEngineException")
    } catch (e: MobileVaultEngineException) {
      assertEquals("BOUND_CIPHER_MISMATCH", e.code)
    }

    try {
      engine.approveDescriptor(
        AndroidApproveDescriptorRequest(
          brokerIdHex = brokerIdHex,
          signedDescriptorB64 = "desc-b64",
          verdict = 1,
          selectedCipherId = null,
          selectedFieldNames = listOf("totp"),
          acknowledgeChanged = false
        ),
        onSuccess = { fail("Should reject boundFieldMismatch") },
        onError = { _, _ -> }
      )
      fail("Expected MobileVaultEngineException")
    } catch (e: MobileVaultEngineException) {
      assertEquals("BOUND_FIELD_MISMATCH", e.code)
    }

    signer.cancelBiometric = true
    var cancelCode: String? = null
    engine.approveDescriptor(
      AndroidApproveDescriptorRequest(brokerIdHex, "desc-b64", 1, null, null, false),
      onSuccess = { fail("Should not succeed when cancelled") },
      onError = { code, _ -> cancelCode = code }
    )
    assertEquals("AUTH_CANCELLED", cancelCode)
    assertEquals(0L, engine.store.loadState().counter)
  }

  @Test
  fun engineEnforcesWysiwysRevokeRoleAndSyncBiometricGate() {
    val (engine, signer, brokerIdHex) = createPairedHarness("engine-wysiwys")

    var approveResult: Map<String, Any?>? = null
    engine.approveDescriptor(
      AndroidApproveDescriptorRequest(brokerIdHex, "desc-b64", 1, null, null, false),
      onSuccess = { approveResult = it },
      onError = { code, msg -> fail("Approve failed: $code $msg") }
    )
    assertEquals("signed-decision-cbor", approveResult?.get("signedDecisionB64"))
    assertTrue(signer.lastDescription?.contains("Cloudflare Prod") == true)
    assertFalse(signer.lastDescription?.contains("SPOOFED") == true)
    assertEquals(1L, engine.store.loadState().counter)

    signer.lastDescription = null
    var revokeRes: Map<String, Any?>? = null
    engine.signAdminAction(
      AndroidAdminActionRequest(brokerIdHex, "revoke_all", null, useRevokeKey = true),
      onSuccess = { revokeRes = it },
      onError = { code, msg -> fail("Revoke failed: $code $msg") }
    )
    assertEquals(1, revokeRes?.get("keyRole"))
    assertEquals(2L, revokeRes?.get("counter"))
    assertNull(signer.lastDescription)

    var authPairRes: Map<String, Any?>? = null
    engine.signAdminAction(
      AndroidAdminActionRequest(brokerIdHex, "authorize_pairing", "sess-1", useRevokeKey = true),
      onSuccess = { authPairRes = it },
      onError = { code, msg -> fail("authorize_pairing failed: $code $msg") }
    )
    assertEquals(0, authPairRes?.get("keyRole"))
    assertTrue(signer.lastDescription?.contains("authorize_pairing") == true)

    signer.lastDescription = null
    var syncRes: Map<String, Any?>? = null
    val rtAuth = JSONObject().put("email", "a@b.com").put("refresh_token", "rt")
    engine.syncVault(
      AndroidSyncVaultRequest(
        serverUrl = "https://other-vault.example.com",
        authJson = JSONObject().put("RefreshToken", rtAuth),
        deviceName = null,
        collectionPins = null,
        itemPins = null,
        extraCaPem = null,
        publishToBrokerIdHex = null
      ),
      onSuccess = { syncRes = it },
      onError = { code, msg -> fail("syncVault failed: $code $msg") }
    )
    assertNotNull(syncRes)
    assertTrue(signer.lastDescription?.contains("Switch Bitwarden server") == true)
  }

  private fun createUnboundChangedHarness(
    folder: String
  ): Triple<OniBiometricVaultEngine, FakeVaultSigner, Pair<String, MockVaultTransport>> {
    val dir = tempFolder.newFolder(folder)
    val signer = FakeVaultSigner().apply { protectionLevel = AndroidKeyProtectionLevel.TEE }
    val brokerIdBytes = ByteArray(16) { (it + 2).toByte() }
    val brokerIdHex = OniVaultCrypto.hexEncode(brokerIdBytes)
    val itemUuid = "11223344-5566-7788-9900-aabbccddeeff"
    val transport =
      MockVaultTransport(brokerIdBytes, ByteArray(16) { 0x11 }, itemUuid, "Cloudflare Prod").apply {
        itemChangedSincePin = true
        useUnboundDescriptor = true
      }
    val store =
      OniVaultStateStore(
        stateDir = dir,
        hooks =
          AndroidVaultIntegrityHooks(
            stateMacKeyProvider = { signer.loadOrCreateStateMacKey() },
            counterFloorProvider = { signer.loadCounterFloor() },
            counterFloorUpdater = { signer.advanceCounterFloor(it) },
            stateRevFloorProvider = { signer.loadStateRevisionFloor() },
            stateRevFloorUpdater = { signer.advanceStateRevisionFloor(it) }
          )
      )
    val engine = OniBiometricVaultEngine(signer, OniVaultCoreClient(transport), store)
    engine.pairBroker(
      uri = "onicode://broker-pair?id=$brokerIdHex&sig=A&kem=B&challenge=C",
      deviceLabel = "Pixel",
      onSuccess = {},
      onError = { c, m -> fail("pair failed: $c $m") }
    )
    store.commitSyncGeneration("m1", "s1") { it.copy(serverUrl = "https://vault.example.com") }
    return Triple(engine, signer, brokerIdHex to transport)
  }

  @Test
  fun enginePreChecksUnboundChangedAndExpiredBeforeBiometrics() {
    val (engine, signer, meta) = createUnboundChangedHarness("engine-prechecks")
    val (brokerIdHex, transport) = meta
    val itemUuid = "11223344-5566-7788-9900-aabbccddeeff"

    assertTrue(engine.verifyBrokerEd25519("pk", "oni/test/v1", "pay", "sig"))
    assertFalse(engine.verifyBrokerEd25519("pk", "oni/other/v1", "pay", "sig"))
    assertEquals(AndroidKeyProtectionLevel.TEE, engine.store.loadState().initializedKeyProtection)

    signer.lastDescription = null
    try {
      engine.approveDescriptor(
        AndroidApproveDescriptorRequest(brokerIdHex, "desc", 1, null, null, false),
        onSuccess = { fail("expected UNBOUND_SELECTION_REQUIRED") },
        onError = { _, _ -> }
      )
      fail("expected throw")
    } catch (e: MobileVaultEngineException) {
      assertEquals("UNBOUND_SELECTION_REQUIRED", e.code)
      assertNull(signer.lastDescription)
    }

    try {
      engine.approveDescriptor(
        AndroidApproveDescriptorRequest(brokerIdHex, "desc", 1, itemUuid, null, false),
        onSuccess = { fail("expected CHANGED_ITEM_ACK_REQUIRED") },
        onError = { _, _ -> }
      )
      fail("expected throw")
    } catch (e: MobileVaultEngineException) {
      assertEquals("CHANGED_ITEM_ACK_REQUIRED", e.code)
      assertNull(signer.lastDescription)
    }

    var approved: Map<String, Any?>? = null
    engine.approveDescriptor(
      AndroidApproveDescriptorRequest(brokerIdHex, "desc", 1, itemUuid, null, true),
      onSuccess = { approved = it },
      onError = { c, m -> fail("approve failed: $c $m") }
    )
    assertNotNull(approved)
    assertTrue(signer.lastDescription?.startsWith("[CHANGED] ") == true)

    transport.expiresAtOverride = 1_000_000L
    signer.lastDescription = null
    try {
      engine.approveDescriptor(
        AndroidApproveDescriptorRequest(brokerIdHex, "desc", 1, itemUuid, null, true),
        onSuccess = { fail("expected DESCRIPTOR_EXPIRED") },
        onError = { _, _ -> }
      )
      fail("expected throw")
    } catch (e: MobileVaultEngineException) {
      assertEquals("DESCRIPTOR_EXPIRED", e.code)
      assertNull(signer.lastDescription)
    }
  }

  @Test
  fun engineResetIdentityAndBlankUnpinGuard() {
    val (engine, signer, _) = createUnboundChangedHarness("engine-reset")
    assertEquals(1L, engine.store.nextCounter())

    var unpinErr: String? = null
    engine.unpinBroker(
      "  ",
      onSuccess = { fail("expected error") },
      onError = { c, _ -> unpinErr = c }
    )
    assertEquals("INVALID_ARGUMENT", unpinErr)

    var resetResult: Map<String, Any?>? = null
    // Transient biometry failure MUST fail closed without wiping identity.
    signer.biometryCapability =
      BiometryCapability(
        available = false,
        biometryType = "unavailable",
        secureEnclave = true,
        permanentlyUnavailable = false
      )
    var transientErr: String? = null
    engine.resetApproverIdentity(
      onSuccess = { fail("expected BIOMETRY_UNAVAILABLE on transient failure") },
      onError = { c, _ -> transientErr = c }
    )
    assertEquals("BIOMETRY_UNAVAILABLE", transientErr)
    assertEquals(0, signer.resetCount)
    assertFalse(engine.store.loadState().pinnedBrokers.isEmpty())

    // Restoring available biometry allows presence-gated reset.
    signer.biometryCapability = BiometryCapability(true, "biometric_strong", true)
    engine.resetApproverIdentity(
      onSuccess = { resetResult = it },
      onError = { c, m -> fail("reset failed: $c $m") }
    )
    assertNotNull(resetResult)
    assertEquals(1, signer.resetCount)
    assertTrue(engine.store.loadState().pinnedBrokers.isEmpty())
    assertEquals(1L, engine.store.loadState().counter)
    assertEquals(AndroidKeyProtectionLevel.TEE, engine.store.loadState().initializedKeyProtection)

    // Pin validator rejects incomplete ItemScopePin missing field_pins/host_pins/flags_seen.
    val incomplete = mapOf("x" to JSONObject().put("cipher_id", "x").put("pinned_tier", "TierA"))
    try {
      OniVaultPinValidator.validateItemPins(incomplete)
      fail("expected IllegalArgumentException for incomplete ItemScopePin")
    } catch (_: IllegalArgumentException) {
      // expected
    }
    val validPin =
      JSONObject()
        .put("cipher_id", "x")
        .put("pinned_tier", "TierA")
        .put("field_pins", JSONArray())
        .put("host_pins", JSONArray().put("api.example.com"))
        .put(
          "flags_seen",
          JSONObject()
            .put("reprompt", false)
            .put("hide_passwords", false)
            .put("deleted", false)
            .put("frozen", false)
        )
    OniVaultPinValidator.validateItemPins(mapOf("x" to validPin))
  }

  @Test
  fun engineGatesEmailLessApiKeyAccountSwitchAndClearsOldPins() {
    val (engine, signer, meta) = createUnboundChangedHarness("engine-apikey-switch")
    val (_, transport) = meta
    engine.store.commitSyncGeneration("maint-alice", "scope-alice") {
      it.copy(
        serverUrl = "https://vault.example.com",
        vaultEmail = "alice@example.com",
        collectionPins = mapOf("col-alice" to "TierA")
      )
    }

    val seenRequests = mutableListOf<JSONObject>()
    transport.bitwardenSyncHandler = { req ->
      seenRequests.add(req)
      val existingMaint = req.optNullableString("existing_sealed_maint_b64")
      if (existingMaint != null) {
        JSONObject()
          .put("ok", false)
          .put("code", "account_mismatch")
          .put("error", "Bitwarden API key resolved to a different vault account (bob@example.com)")
          .toString()
      } else {
        JSONObject()
          .put("ok", true)
          .put(
            "data",
            JSONObject()
              .put("sealed_maint_b64", "maint-bob")
              .put("sealed_scope_b64", "scope-bob")
              .put("account_email", "bob@example.com")
              .put("catalog_items", JSONArray())
              .put("organizations", JSONArray())
              .put("warnings", JSONArray())
          )
          .toString()
      }
    }

    val apiKeyAuth =
      JSONObject()
        .put(
          "ApiKey",
          JSONObject()
            .put("client_id", "user.bob")
            .put("client_secret", "sec")
            .put("master_password", "pw")
        )

    // 1) Cancelling biometric confirmation preserves Alice's state & pins
    signer.cancelBiometric = true
    signer.lastDescription = null
    var cancelCode: String? = null
    engine.syncVault(
      AndroidSyncVaultRequest(
        serverUrl = "https://vault.example.com",
        authJson = apiKeyAuth,
        deviceName = null,
        collectionPins = null,
        itemPins = null,
        extraCaPem = null,
        publishToBrokerIdHex = null
      ),
      onSuccess = { fail("Expected biometric cancel") },
      onError = { code, _ -> cancelCode = code }
    )
    assertEquals("AUTH_CANCELLED", cancelCode)
    assertEquals("Switch Bitwarden vault account", signer.lastDescription)
    assertEquals("alice@example.com", engine.store.loadState().vaultEmail)
    assertEquals(mapOf("col-alice" to "TierA"), engine.store.loadState().collectionPins)

    // 2) Approving biometric retries without existing keyrings and clears Alice's pins
    seenRequests.clear()
    signer.cancelBiometric = false
    signer.lastDescription = null
    var switchResult: Map<String, Any?>? = null
    engine.syncVault(
      AndroidSyncVaultRequest(
        serverUrl = "https://vault.example.com",
        authJson = apiKeyAuth,
        deviceName = null,
        collectionPins = null,
        itemPins = null,
        extraCaPem = null,
        publishToBrokerIdHex = null
      ),
      onSuccess = { switchResult = it },
      onError = { code, msg -> fail("Switch failed: $code $msg") }
    )
    assertNotNull(switchResult)
    assertEquals("Switch Bitwarden vault account", signer.lastDescription)
    assertEquals(2, seenRequests.size)
    assertEquals("maint-alice", seenRequests[0].optNullableString("existing_sealed_maint_b64"))
    assertNull(seenRequests[1].optNullableString("existing_sealed_maint_b64"))
    assertNull(seenRequests[1].optNullableString("existing_sealed_scope_b64"))
    assertEquals(0, seenRequests[1].getJSONObject("collection_pins").length())
    assertEquals("bob@example.com", engine.store.loadState().vaultEmail)
    assertTrue(engine.store.loadState().collectionPins.isEmpty())

    // 3) Same-account API key with a stale caller email does NOT trigger a spurious switch gate
    seenRequests.clear()
    signer.lastDescription = null
    transport.bitwardenSyncHandler = { req ->
      seenRequests.add(req)
      JSONObject()
        .put("ok", true)
        .put(
          "data",
          JSONObject()
            .put("sealed_maint_b64", "maint-bob-2")
            .put("sealed_scope_b64", "scope-bob-2")
            .put("account_email", "bob@example.com")
            .put("catalog_items", JSONArray())
            .put("organizations", JSONArray())
            .put("warnings", JSONArray())
        )
        .toString()
    }
    var staleEmailRes: Map<String, Any?>? = null
    val staleEmailAuth =
      JSONObject()
        .put(
          "ApiKey",
          JSONObject()
            .put("email", "stale-typo@example.com")
            .put("client_id", "user.bob")
            .put("client_secret", "sec")
            .put("master_password", "pw")
        )
    engine.syncVault(
      AndroidSyncVaultRequest(
        serverUrl = "https://vault.example.com",
        authJson = staleEmailAuth,
        deviceName = null,
        collectionPins = null,
        itemPins = null,
        extraCaPem = null,
        publishToBrokerIdHex = null
      ),
      onSuccess = { staleEmailRes = it },
      onError = { code, msg -> fail("Same-account sync failed: $code $msg") }
    )
    assertNotNull(staleEmailRes)
    assertNull(signer.lastDescription)
    assertEquals(1, seenRequests.size)
    assertEquals("bob@example.com", engine.store.loadState().vaultEmail)
  }
}
